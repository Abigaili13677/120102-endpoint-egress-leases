'use strict';

// 本机隔离的模拟传输端。
// 只用项目里的合成地址与进程内通道，不解析域名、不打开套接字、不向 Internet 请求或传输。
// 一个地址可以同时驻留多个服务实例；只有出示该服务在该地址上的身份，通道才建立。

function normalizePieces(list) {
  if (!Array.isArray(list)) throw new Error('已接收片段应为数组');
  const pieces = new Set();
  for (const item of list) {
    if (!Number.isInteger(item) || item < 1) throw new Error('已接收片段应为正整数');
    if (pieces.has(item)) throw new Error('已接收片段重复');
    pieces.add(item);
  }
  return [...pieces].sort((a, b) => a - b);
}

function rangesOf(pieces) {
  const sorted = normalizePieces(pieces);
  const ranges = [];
  for (const piece of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === piece) last[1] = piece + 1;
    else ranges.push([piece, piece + 1]);
  }
  return ranges;
}

class SimulatedReceiver {
  #received = new Map(); // transfer -> Map(piece -> content)
  #log = [];

  constructor({ service, address, identity, up = [[0, 1440]], rules = [], prior = [] }) {
    for (const value of [service, address, identity]) {
      if (typeof value !== 'string' || value.length === 0) throw new Error('接收端需要服务、地址与身份');
    }
    this.service = service;
    this.address = address;
    this.identity = identity;
    this.up = up;
    this.rules = rules;
    for (const item of prior) this.#save(item.transfer, item.piece, item.content, 'prior');
  }

  reachable(minute) {
    if (!Number.isInteger(minute) || minute < 0) return false;
    return this.up.some(([from, to]) => minute >= from && minute < to);
  }

  #save(transfer, piece, content, via, minute = null) {
    if (typeof transfer !== 'string' || transfer.length === 0) throw new Error('传输名无效');
    if (!Number.isInteger(piece) || piece < 1) throw new Error('片段序号无效');
    if (typeof content !== 'string') throw new Error('接收内容应为合成字符串');
    if (!this.#received.has(transfer)) this.#received.set(transfer, new Map());
    const slots = this.#received.get(transfer);
    if (!slots.has(piece)) slots.set(piece, content);
    this.#log.push({ transfer, piece, via, minute });
  }

  // 一次写入的三种结果：
  // commit    已保存并回执；
  // uncertain 已写入但回执未知（通道在确认前中断）；
  // drop      写出之前中断，未保存。
  deliver(segment, minute) {
    if (!this.reachable(minute)) throw new Error('接收端不可达');
    const { transfer, piece, text, task } = segment;
    const rule = this.rules.find((item) => item.task === task && item.piece === piece
      && (!item.valid || (minute >= item.valid[0] && minute < item.valid[1])));
    const outcome = rule?.outcome ?? 'commit';
    if (outcome === 'drop') return { status: 'not-delivered', via: this.#stamp(), minute };
    this.#save(transfer, piece, text, outcome, minute);
    return { status: outcome === 'commit' ? 'committed' : 'uncertain', via: this.#stamp(), minute };
  }

  #stamp() {
    return { service: this.service, address: this.address, identity: this.identity };
  }

  inspect(transfer) {
    const slots = this.#received.get(transfer);
    if (!slots) return { pieces: [], ranges: [], contents: {} };
    const pieces = [...slots.keys()].sort((a, b) => a - b);
    return {
      pieces,
      ranges: rangesOf(pieces),
      contents: Object.fromEntries(pieces.map((piece) => [piece, slots.get(piece)])),
    };
  }

  inspectAll() {
    return {
      service: this.service,
      address: this.address,
      identity: this.identity,
      transfers: Object.fromEntries([...this.#received.keys()].sort().map((name) => [name, this.inspect(name)])),
    };
  }
}

class SimulatedConnection {
  #open = true;
  constructor(network, receiver, trace, minute) {
    this.network = network;
    this.receiver = receiver;
    this.trace = trace;
    this.minute = minute;
    this.peer = { service: receiver.service, address: receiver.address, identity: receiver.identity };
  }

  get isOpen() {
    return this.#open;
  }

  write(segment) {
    if (!this.#open) return { status: 'not-delivered', reason: '通道已关闭' };
    if (typeof segment?.text !== 'string' || typeof segment?.task !== 'string') {
      throw new Error('写入内容应为合成片段');
    }
    this.trace.push({ kind: 'write', at: this.minute, target: this.peer, transfer: segment.transfer, piece: segment.piece });
    const result = this.receiver.deliver(segment, this.minute);
    this.trace.push({ kind: 'result', at: this.minute, target: this.peer, transfer: segment.transfer, piece: segment.piece, status: result.status });
    return result;
  }

  close(minute = this.minute) {
    if (!this.#open) return;
    this.#open = false;
    this.trace.push({ kind: 'close', at: minute, target: this.peer });
  }
}

class SimulatedNetwork {
  constructor({ receivers = [] } = {}) {
    this.receivers = receivers;
    this.trace = [];
  }

  addReceiver(receiver) {
    this.receivers.push(receiver);
    return receiver;
  }

  find({ service, address, identity }) {
    return this.receivers.find((receiver) => receiver.service === service
      && receiver.address === address && receiver.identity === identity) ?? null;
  }

  // 握手的唯一依据是接收端能出示的身份，而不是地址本身。
  open({ service, address, identity, minute }) {
    const receiver = this.find({ service, address, identity });
    if (!receiver) {
      this.trace.push({ kind: 'refused', at: minute, reason: 'identity', service, address, identity });
      return { ok: false, reason: `${address} 未出示 ${service} 的 ${identity} 身份` };
    }
    if (!receiver.reachable(minute)) {
      this.trace.push({ kind: 'refused', at: minute, reason: 'unreachable', service, address, identity });
      return { ok: false, reason: `${address} 上的 ${identity} 不可达` };
    }
    this.trace.push({ kind: 'open', at: minute, service, address, identity });
    return { ok: true, connection: new SimulatedConnection(this, receiver, this.trace, minute) };
  }

  // 本地回执查询：同样先做身份核对，返回接收端实际保存的片段范围。
  queryReceipts({ service, address, identity, minute, transfer }) {
    const opened = this.open({ service, address, identity, minute });
    if (!opened.ok) return { ok: false, reason: opened.reason };
    const { connection } = opened;
    connection.close();
    const inspected = connection.receiver.inspect(transfer);
    this.trace.push({ kind: 'receipt', at: minute, target: connection.peer, transfer, pieces: inspected.pieces });
    return { ok: true, ...inspected, via: connection.peer };
  }

  inspection() {
    return this.receivers.map((receiver) => receiver.inspectAll());
  }
}

module.exports = { SimulatedNetwork, SimulatedReceiver, rangesOf };
