'use strict';

const { inInterval } = require('./dossier.cjs');

// 任务是否在 minute 这一分钟仍可外联。
// 撤权记录在达到 at 的分钟生效：minute >= at 即已撤权。
function taskClock(dossier, program, minute) {
  if (!Number.isInteger(minute) || minute < 0) return { ok: false, reason: '无效时间' };
  const revokes = dossier.workloads.revokes.filter((item) => item.program === program).sort((a, b) => a.at - b.at);
  const effective = revokes.find((item) => minute >= item.at);
  if (effective) return { ok: false, reason: `任务已撤权（${effective.id} 自第 ${effective.at} 分钟）`, revoke: effective };
  return { ok: true, nextRevoke: revokes.find((item) => item.at > minute) ?? null };
}

// 许可：任务自带的类别与目标必须被一条 allow 三元组完整覆盖；目标是登记的允许服务。
// 只有任务自己的程序、服务、类别三者同时命中才算获准，与其它用途的服务共用地址不影响判断。
function authorize(dossier, taskId, minute) {
  const task = dossier.workloads.tasks.get(taskId);
  if (!task) return { ok: false, reason: `未登记的任务 ${taskId}` };
  const clock = taskClock(dossier, task.program, minute);
  if (!clock.ok) return clock;
  const match = dossier.workloads.policies.some(({ rules }) => rules.some((rule) => (
    rule.program === task.program && rule.service === task.service && rule.category === task.category
  )));
  if (!match) {
    return { ok: false, reason: `没有 ${task.program} 向 ${task.service} 发送 ${task.category} 的许可` };
  }
  return { ok: true, task };
}

// 解析：某服务在 minute 的登记映射。返回空数组表示没有有效解析。
function resolve(dossier, service, minute) {
  if (!Number.isInteger(minute) || minute < 0) return [];
  return dossier.resolutions.entries
    .filter((entry) => entry.kind === 'mapping' && entry.service === service && inInterval(entry.valid, minute))
    .sort((a, b) => a.order - b.order);
}

// 连接端可验证的身份：在某地址上提出某服务的通道，必须出示该服务在当前解析有效时段的标识。
// 未证实指定服务身份的通道不能发送；无有效时段的登记记录不能作为证据。
function verifyEndpoint(dossier, { service, address, identity, minute }) {
  if (!Number.isInteger(minute) || minute < 0) return { ok: false, reason: '无效时间' };
  if (resolve(dossier, service, minute).length === 0) {
    return { ok: false, reason: `第 ${minute} 分钟 ${service} 没有有效解析，接收方身份未证实` };
  }
  const matches = dossier.resolutions.entries.filter((entry) => (
    entry.kind === 'mapping'
    && entry.service === service
    && entry.address === address
    && entry.identity === identity
    && inInterval(entry.valid, minute)
  ));
  if (matches.length !== 1) {
    return { ok: false, reason: `${address} 上的 ${identity} 不是第 ${minute} 分钟 ${service} 的有效身份` };
  }
  return { ok: true, entry: matches[0] };
}

module.exports = { authorize, resolve, taskClock, verifyEndpoint };
