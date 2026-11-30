'use strict';

// 本机外联管控。
// 每次发送是一次传输：传输名派生自 任务/服务/程序/类别/内容，因此同一份内容换一个有效目标仍是同一个传输，
// 接收端的已收片段范围由传输名决定。发送器不会在另一有效目标上再办一次已交收的资料。

const { authorize, resolve, taskClock, verifyEndpoint } = require('./policy.cjs');
const { rangesOf } = require('./simulation.cjs');

function digest(text) {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(text, 'utf8')) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function transferName(task) {
  return `xfer-${task.id}-${digest([task.program, task.service, task.category, task.content].join('\u001f'))}`;
}

// 普通操作记录：只落拒绝原因与资料类别，不保存原数据或片段内容。
class OperationalLog {
  #entries = [];
  record({ at, task, outcome, reason }) {
    this.#entries.push({ at, outcome, reason: reason ?? null, category: task?.category ?? null, task: task?.id ?? null });
  }
  entries() {
    return this.#entries.map((entry) => ({ ...entry }));
  }
}

class EgressController {
  #transfers = new Map();
  #held = [];

  constructor({ dossier, network, log = new OperationalLog() }) {
    this.dossier = dossier;
    this.network = network;
    this.log = log;
  }

  // 登记一次传输，尚未发出。
  plan(taskId, { transfer = null } = {}) {
    const task = this.dossier.workloads.tasks.get(taskId);
    if (!task) throw new Error(`未登记的任务 ${taskId}`);
    const name = transfer ?? transferName(task);
    if (!this.#transfers.has(name)) {
      this.#transfers.set(name, {
        transfer: name,
        task,
        pieces: new Map(),
        lastTarget: null,
      });
    }
    const record = this.#transfers.get(name);
    if (record.task.id !== task.id || record.task.program !== task.program
      || record.task.category !== task.category || record.task.service !== task.service) {
      throw new Error(`传输 ${name} 已属于另一任务`);
    }
    return record;
  }

  planMissing(taskId, pieces, options) {
    const record = this.plan(taskId, options);
    for (const piece of pieces) this.#addPiece(record, piece);
    return record;
  }

  #addPiece(record, piece) {
    if (!Number.isInteger(piece) || piece < 1) throw new Error('片段序号应为正整数');
    if (!record.pieces.has(piece)) {
      record.pieces.set(piece, {
        piece,
        text: `${record.task.content}#${piece}`,
        state: 'planned',
        attempts: [],
        lastResult: null,
        sentTarget: null,
      });
    }
    return record.pieces.get(piece);
  }

  #setState(entry, state, extra = {}) {
    if (!['planned', 'sending', 'confirmed', 'uncertain', 'held', 'aborted'].includes(state)) {
      throw new Error(`无效的片段状态 ${state}`);
    }
    entry.state = state;
    Object.assign(entry, extra);
  }

  #scope(task, minute) {
    const clock = taskClock(this.dossier, task.program, minute);
    if (!clock.ok) return clock;
    return authorize(this.dossier, task.id, minute);
  }

  // 既看登记的解析范围，也要求接收方在本地通道上能出示该服务的身份；返回全部可验证的候选。
  #verifiedCandidates(task, minute) {
    const entries = resolve(this.dossier, task.service, minute);
    if (entries.length === 0) {
      return { verified: [], failures: [`第 ${minute} 分钟 ${task.service} 没有有效解析`] };
    }
    const failures = [];
    const verified = [];
    for (const entry of entries) {
      const proof = verifyEndpoint(this.dossier, {
        service: task.service,
        address: entry.address,
        identity: entry.identity,
        minute,
      });
      if (!proof.ok) {
        failures.push(`${entry.id}: ${proof.reason}`);
        continue;
      }
      if (!this.network.find({ service: task.service, address: entry.address, identity: entry.identity })) {
        failures.push(`${entry.id}: ${entry.address} 上没有出示 ${entry.identity} 的接收端`);
        continue;
      }
      verified.push(entry);
    }
    return { verified, failures };
  }

  #hold(task, minute, reason, record, pieces) {
    this.#held.push({
      at: minute,
      task: task.id,
      category: task.category,
      reason,
      transfer: record?.transfer ?? null,
      pieces: [...pieces],
    });
    this.log.record({ at: minute, task, outcome: 'held', reason });
    return this.#held[this.#held.length - 1];
  }

  #stopPending(record, pending, minute, reason) {
    for (const item of pending) this.#setState(item, 'held');
    return this.#hold(record.task, minute, reason, record, pending.map((item) => item.piece));
  }

  // 授权范围本身失效（撤权、无许可）：不发送，把该传输里尚未发出的片段停住，并记下拒绝原因。
  #refuse(record, minute, reason) {
    const planned = [...record.pieces.values()].filter((item) => item.state === 'planned');
    for (const item of planned) this.#setState(item, 'held');
    if (planned.length > 0) {
      this.#hold(record.task, minute, reason, record, planned.map((item) => item.piece));
    }
    this.log.record({ at: minute, task: record.task, outcome: 'refused', reason });
    return { ok: false, at: minute, reason, pieces: [] };
  }

  // 发送一段或多段。返回 JSON 可序列化的结果，不包含片段原文。
  send(taskId, { pieces, minute, transfer = null } = {}) {
    const listed = Array.isArray(pieces) ? pieces : [pieces];
    if (listed.length === 0 || listed.some((piece) => !Number.isInteger(piece) || piece < 1)) {
      throw new Error('片段序号应为正整数');
    }
    const record = this.plan(taskId, transfer ? { transfer } : {});
    const task = record.task;
    // 先核授权再看片段：授权已失效时不为新片段建立任何发送记录，只把原未发片段停住。
    const scope = this.#scope(task, minute);
    if (!scope.ok) return this.#refuse(record, minute, scope.reason);

    for (const piece of listed) this.#addPiece(record, piece);
    const pending = listed
      .map((piece) => record.pieces.get(piece))
      .filter((item) => item.state === 'planned' || item.state === 'held');
    if (pending.length === 0) {
      return { ok: true, at: minute, pieces: [], note: '没有待发片段' };
    }

    const { verified, failures } = this.#verifiedCandidates(task, minute);
    if (verified.length === 0) {
      const reason = `第 ${minute} 分钟没有可验证的 ${task.service} 接收方：${failures.join('；')}`;
      const held = this.#stopPending(record, pending, minute, reason);
      return { ok: false, at: minute, reason, pieces: [], held };
    }

    const entry = verified[0];
    const opened = this.network.open({
      service: task.service, address: entry.address, identity: entry.identity, minute,
    });
    if (!opened.ok) {
      const held = this.#stopPending(record, pending, minute, opened.reason);
      return { ok: false, at: minute, reason: opened.reason, pieces: [], held };
    }

    const { connection } = opened;
    const results = [];
    try {
      for (const item of pending) {
        this.#setState(item, 'sending', { attempts: [...item.attempts, { at: minute, target: { ...connection.peer }, resolution: entry.id }] });
        const result = connection.write({ transfer: record.transfer, piece: item.piece, text: item.text, task: task.id });
        item.lastResult = result.status;
        if (result.status === 'committed') {
          this.#setState(item, 'confirmed', { sentTarget: { ...connection.peer, resolution: entry.id } });
        } else if (result.status === 'uncertain') {
          this.#setState(item, 'uncertain', { sentTarget: { ...connection.peer, resolution: entry.id } });
        } else {
          this.#setState(item, 'planned');
        }
        results.push({ piece: item.piece, status: result.status });
      }
    } finally {
      connection.close();
    }
    record.lastTarget = { ...connection.peer, resolution: entry.id };
    this.log.record({ at: minute, task, outcome: 'sent', reason: null });
    return { ok: true, at: minute, target: record.lastTarget, pieces: results };
  }

  // 从接收方本地核对已收范围（同样先核对身份），只补齐确实未交收的片段。
  // 核对全范围（登记的与新发现的），因此换节点后能指出“先前在别处已收、这里没有”的片段。
  // 已确认的片段不会因为换了有效目标而重发；同一传输的已收范围随接收方保存。
  sync(taskId, { minute, transfer = null } = {}) {
    const record = this.plan(taskId, transfer ? { transfer } : {});
    const task = record.task;
    const scope = this.#scope(task, minute);
    if (!scope.ok) return this.#refuse(record, minute, scope.reason);

    // 先按登记的解析范围筛选身份；解析到时点为止的部分边界由 verifyEndpoint 处理。
    const { verified, failures } = this.#verifiedCandidates(task, minute);
    if (verified.length === 0) {
      const reason = `第 ${minute} 分钟无法核对 ${record.transfer}：${failures.join('；')}`;
      const pending = [...record.pieces.values()]
        .filter((item) => item.state === 'planned' || item.state === 'held');
      if (pending.length > 0) this.#stopPending(record, pending, minute, reason);
      else this.#hold(task, minute, reason, record, []);
      return { ok: false, at: minute, reason };
    }
    const entry = verified[0];
    const reply = this.network.queryReceipts({
      service: task.service, address: entry.address, identity: entry.identity, minute, transfer: record.transfer,
    });
    if (!reply.ok) {
      this.#hold(task, minute, reply.reason, record, []);
      return { ok: false, at: minute, reason: reply.reason };
    }

    const report = this.reconcile(record, {
      pieces: reply.pieces, contents: reply.contents ?? {}, target: reply.via, minute,
    });
    const missing = [...new Set([
      ...[...record.pieces.values()].map((item) => item.piece),
      ...reply.pieces,
    ])].sort((a, b) => a - b).filter((piece) => record.pieces.get(piece)?.state !== 'confirmed');
    return {
      ok: true,
      at: minute,
      via: reply.via,
      received: reply.pieces,
      ranges: report.received,
      rejected: report.rejected,
      missing,
    };
  }

  // 接收方实测量的已收范围回灌发送器状态；不发送任何内容。
  // 接收方保存的内容与本地传输不符的片段不确认为交收。
  reconcile(record, { pieces = [], contents = {}, target = null, minute = null } = {}) {
    const received = rangesOf(pieces);
    const rejected = [];
    for (const piece of pieces) {
      const entry = this.#addPiece(record, piece);
      const actual = contents[piece];
      if (actual !== undefined && actual !== entry.text) {
        this.#setState(entry, 'aborted', { lastResult: 'content-mismatch' });
        this.log.record({ at: minute, task: record.task, outcome: 'mismatch', reason: `第 ${piece} 段内容与传输不一致` });
        rejected.push(piece);
        continue;
      }
      if (entry.state !== 'confirmed') {
        this.#setState(entry, 'confirmed', { lastResult: 'receiver-reported', sentTarget: target });
      }
    }
    return { received, rejected };
  }

  // 使用接收方保存的片段与内容恢复：这是接收方事实，不是发送端的宣称。
  restoreReceived(record, { pieces, contents = {}, minute }) {
    const report = this.reconcile(record, { pieces, contents, minute });
    if (report.rejected.length > 0) {
      throw new Error(`接收端保存的第 ${report.rejected.join('、')} 段内容与本地传输不一致`);
    }
    this.log.record({ at: minute, task: record.task, outcome: 'reconciled', reason: null });
    return this.report(record.transfer);
  }

  // 连接被切断、解析到期或身份更换后的事件检查：把尚未发出的受限片段停住。
  // 已登记的既有连接只在它证明的身份仍属当前解析时才可继续；同地址上独立获准的任务
  // （例如仅报设备状态的程序）各有自己的传输与身份，不受影响。
  revalidate(record, minute, { connection = null } = {}) {
    const task = record.task;
    const scope = this.#scope(task, minute);
    const pending = [...record.pieces.values()].filter((item) => item.state === 'planned' || item.state === 'held');
    if (!scope.ok) {
      if (pending.length > 0) this.#stopPending(record, pending, minute, scope.reason);
      if (connection) connection.close(minute);
      return { ok: false, reason: scope.reason, heldPieces: pending.map((item) => item.piece) };
    }

    let proof;
    if (connection) {
      // 既有连接必须自证：出示的身份在本次分钟仍属该服务的有效解析。
      proof = verifyEndpoint(this.dossier, {
        service: task.service,
        address: connection.peer.address,
        identity: connection.peer.identity,
        minute,
      });
    } else {
      // 没有待复核的连接时，按当前解析与本地可验证身份重新选择，不受旧目标牵制。
      const { verified, failures } = this.#verifiedCandidates(task, minute);
      proof = verified.length > 0 ? { ok: true } : { ok: false, reason: failures.join('；') };
    }
    if (!proof.ok) {
      if (pending.length > 0) this.#stopPending(record, pending, minute, proof.reason);
      if (connection) connection.close(minute);
      return { ok: false, reason: proof.reason, heldPieces: pending.map((item) => item.piece) };
    }
    return { ok: true, heldPieces: pending.map((item) => item.piece) };
  }

  report(transferNameValue) {
    const record = this.#transfers.get(transferNameValue);
    if (!record) throw new Error(`未登记的传输 ${transferNameValue}`);
    const pieces = [...record.pieces.values()].sort((a, b) => a.piece - b.piece).map((item) => ({
      piece: item.piece,
      state: item.state,
      target: item.sentTarget,
      lastResult: item.lastResult,
    }));
    return {
      transfer: record.transfer,
      task: record.task.id,
      service: record.task.service,
      category: record.task.category,
      pieces,
      confirmed: pieces.filter((item) => item.state === 'confirmed').map((item) => item.piece),
      outstanding: pieces.filter((item) => item.state !== 'confirmed').map((item) => item.piece),
    };
  }

  reports() {
    return [...this.#transfers.keys()].sort().map((name) => this.report(name));
  }

  held() {
    return this.#held.map((entry) => ({ ...entry, pieces: [...entry.pieces] }));
  }

  inFlight() {
    return [...this.#transfers.values()];
  }

  recordFor(taskId, options) {
    return this.plan(taskId, options);
  }
}

module.exports = { EgressController, OperationalLog, digest, transferName };
