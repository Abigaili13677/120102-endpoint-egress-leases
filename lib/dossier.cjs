'use strict';

// 登记资料的读取与核对。
// 本模块只解析项目目录下的合成 JSON，不访问网络，也不写入任何文件。
// 时间统一为相对分钟：区间 [start, end) 含起始、不含结束；资格取消在达到 at 的那一分钟生效。

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ADDRESS = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function invalid(message) {
  throw new Error(`登记资料无效：${message}`);
}

function requireArray(records, source) {
  if (!Array.isArray(records)) invalid(`${source} 应包含记录数组`);
  return records;
}

function requireId(record, source) {
  if (typeof record?.id !== 'string' || !ID.test(record.id)) {
    invalid(`${source} 中有无效编号`);
  }
  return record.id;
}

function requireToken(record, field, source) {
  if (typeof record[field] !== 'string' || !ID.test(record[field])) {
    invalid(`${source}:${record.id} 的 ${field} 无效`);
  }
  return record[field];
}

function requireMinute(record, field, source) {
  const value = record[field];
  if (!Number.isInteger(value) || value < 0) {
    invalid(`${source}:${record.id} 的 ${field} 应为非负整数分钟`);
  }
  return value;
}

function requireAddress(record, field, source) {
  const value = record[field];
  if (typeof value !== 'string' || !ADDRESS.test(value)) {
    invalid(`${source}:${record.id} 的 ${field} 无效`);
  }
  return value;
}

function requireInterval(record, source) {
  const { valid } = record;
  if (!Array.isArray(valid) || valid.length !== 2
    || !Number.isInteger(valid[0]) || !Number.isInteger(valid[1])
    || valid[0] < 0 || valid[1] <= valid[0]) {
    invalid(`${source}:${record.id} 的 valid 应为 [起始, 结束) 的非负整数分钟`);
  }
  return [valid[0], valid[1]];
}

function inInterval(interval, minute) {
  return Number.isInteger(minute) && minute >= interval[0] && minute < interval[1];
}

function uniqueBy(records, source, field) {
  const seen = new Set();
  for (const record of records) {
    const value = record[field];
    if (seen.has(value)) invalid(`${source} 中 ${field} 重复：${value}`);
    seen.add(value);
  }
}

function readJson(path, source) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    invalid(`${source} 无法读取：${error.message}`);
  }
  return requireArray(parsed, source);
}

function buildWorkloads(records, source) {
  uniqueBy(records, source, 'id');
  const tasks = new Map();
  const policies = [];
  const revokes = [];
  for (const record of records) {
    requireId(record, source);
    if (Array.isArray(record.allow)) {
      const rules = record.allow.map((rule) => {
        if (!Array.isArray(rule) || rule.length !== 3) invalid(`${source}:${record.id} 的 allow 项应为三元组`);
        for (const item of rule) if (typeof item !== 'string' || !ID.test(item)) invalid(`${source}:${record.id} 的 allow 项无效`);
        const [program, service, category] = rule;
        return { program, service, category };
      });
      policies.push({ id: record.id, rules });
    } else if (record.at !== undefined) {
      const program = requireToken(record, 'program', source);
      revokes.push({ id: record.id, program, at: requireMinute(record, 'at', source) });
    } else {
      const task = {
        id: record.id,
        program: requireToken(record, 'program', source),
        service: requireToken(record, 'service', source),
        category: requireToken(record, 'category', source),
        content: record.content,
      };
      if (typeof task.content !== 'string' || task.content.length === 0) {
        invalid(`${source}:${record.id} 的 content 应为非空字符串`);
      }
      tasks.set(task.id, task);
    }
  }
  return { tasks, policies, revokes };
}

function buildResolutions(records, source) {
  uniqueBy(records, source, 'id');
  const entries = records.map((record, order) => {
    const base = {
      id: requireId(record, source),
      service: requireToken(record, 'service', source),
      address: requireAddress(record, 'address', source),
    };
    if (record.valid === undefined) {
      // 没有有效时段：只能作为某条通道出示身份的记录，永远不能构成解析。
      return {
        ...base,
        kind: 'aperiodic',
        identity: 'identity' in record ? requireToken(record, 'identity', source) : null,
        order,
      };
    }
    return {
      ...base,
      kind: 'mapping',
      identity: requireToken(record, 'identity', source),
      valid: requireInterval(record, source),
      order,
    };
  });
  return { source, entries };
}

function buildExchange(records, source) {
  uniqueBy(records, source, 'id');
  const connections = [];
  const pieces = [];
  for (const record of records) {
    requireId(record, source);
    if (record.state !== undefined) {
      if (record.state !== 'connected' && record.state !== 'closed') invalid(`${source}:${record.id} 的 state 无效`);
      connections.push({
        id: record.id,
        service: requireToken(record, 'service', source),
        state: record.state,
        at: requireMinute(record, 'at', source),
      });
      continue;
    }
    const piece = {
      id: record.id,
      task: requireToken(record, 'task', source),
      piece: (() => {
        if (!Number.isInteger(record.piece) || record.piece < 1) invalid(`${source}:${record.id} 的 piece 应为正整数`);
        return record.piece;
      })(),
      afterWrite: record.after_write,
      receipt: record.receipt,
    };
    if (typeof piece.afterWrite !== 'boolean') invalid(`${source}:${record.id} 的 after_write 应为布尔值`);
    if (piece.afterWrite && piece.receipt !== 'unknown') invalid(`${source}:${record.id} 写完后的回执应为未知`);
    if (!piece.afterWrite && 'receipt' in record) invalid(`${source}:${record.id} 未写出时不应带回执`);
    pieces.push(piece);
  }
  uniqueBy(pieces.map(({ task, piece }) => ({ id: `${task}#${piece}` })), source, 'id');
  return { connections, pieces };
}

function loadDossier(directory) {
  const workloads = buildWorkloads(readJson(join(directory, 'workloads.json'), 'workloads.json'), 'workloads.json');
  const resolutions = buildResolutions(readJson(join(directory, 'resolutions.json'), 'resolutions.json'), 'resolutions.json');
  const exchange = buildExchange(readJson(join(directory, 'exchange.json'), 'exchange.json'), 'exchange.json');
  for (const piece of exchange.pieces) {
    if (!workloads.tasks.has(piece.task)) invalid(`exchange.json:${piece.id} 引用了未登记的任务`);
  }
  return { directory, workloads, resolutions, exchange };
}

// 解析：同一服务在同一分钟可以有多条区间记录（如切换前后），按资料顺序全部返回。
function lookupResolution({ entries }, service, minute) {
  return entries.filter((entry) => entry.service === service && entry.kind === 'mapping' && inInterval(entry.valid, minute));
}

// 时间线：把开销录里明确到分钟的事件（任务被撤权、既有连接状态）排成可复现的事件序列。
function timeline(dossier) {
  const events = [];
  for (const revoke of dossier.workloads.revokes) {
    events.push({ kind: 'revoke', at: revoke.at, record: revoke });
  }
  for (const connection of dossier.exchange.connections) {
    events.push({ kind: 'connection', at: connection.at, record: connection });
  }
  events.sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind) || a.record.id.localeCompare(b.record.id));
  return events;
}

module.exports = {
  ID,
  inInterval,
  loadDossier,
  lookupResolution,
  timeline,
};
