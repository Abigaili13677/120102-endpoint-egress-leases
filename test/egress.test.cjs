'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadDossier } = require('../lib/dossier.cjs');
const { EgressController, transferName } = require('../lib/egress.cjs');
const { SimulatedNetwork, SimulatedReceiver } = require('../lib/simulation.cjs');
const { buildScenario } = require('../lib/drill.cjs');

const directory = require('node:path').join(__dirname, '..', 'records');
const dossier = loadDossier(directory);

function setup() {
  const scenario = buildScenario(dossier);
  const controller = new EgressController({ dossier, network: scenario.network });
  return { ...scenario, controller };
}

test('同一传输名来自任务与内容，换目标不换传输', () => {
  const dispatch = dossier.workloads.tasks.get('dispatch');
  assert.equal(transferName(dispatch), transferName({ ...dispatch }));
  assert.notEqual(transferName(dispatch), transferName({ ...dispatch, content: 'other' }));
  assert.match(transferName(dispatch), /^xfer-dispatch-[0-9a-f]{8}$/);
});

test('发送前核对解析范围与可验证身份，二者缺一不发', () => {
  // 192.0.2.8 上只有出示 status-key 的状态服务，解析却指向 act-old：身份不符，不发。
  const network = new SimulatedNetwork();
  const status = network.addReceiver(new SimulatedReceiver({
    service: 'status-feed', address: '192.0.2.8', identity: 'status-key',
  }));
  const controller = new EgressController({ dossier, network });

  const refused = controller.send('dispatch', { pieces: [1], minute: 10 });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /可验证/);
  assert.deepEqual(status.inspect(transferName(dossier.workloads.tasks.get('dispatch'))).pieces, []);
  assert.ok(!network.trace.some((event) => event.kind === 'write'));

  // 解析到期的分钟同样不发：30 分钟以后没有有效解析。
  const expired = controller.send('health', { pieces: [1], minute: 30 });
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /第 30 分钟 status-feed 没有有效解析/);

  const allowed = controller.send('health', { pieces: [1], minute: 6 });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.target.identity, 'status-key');
  assert.ok(network.trace.some((event) => event.kind === 'open' && event.identity === 'status-key'));
});

test('已撤权的任务不再发送，既未发出也不建立发送记录', () => {
  const { controller, network } = setup();
  const refused = controller.send('dispatch', { pieces: [4], minute: 14 });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /撤权/);
  assert.equal(controller.report(transferName(dossier.workloads.tasks.get('dispatch'))).pieces.length, 0);
  assert.ok(!network.trace.some((event) => event.kind === 'write' && event.piece === 4));
});

test('回执未知与确实未送出的片段分开记录', () => {
  const { controller } = setup();
  const result = controller.send('dispatch', { pieces: [1, 2, 3], minute: 10 });
  const byPiece = Object.fromEntries(result.pieces.map((item) => [item.piece, item.status]));
  assert.deepEqual(byPiece, { 1: 'uncertain', 2: 'not-delivered', 3: 'committed' });

  const synced = controller.sync('dispatch', { minute: 11 });
  assert.deepEqual(synced.received, [1, 3]);
  assert.deepEqual(synced.missing, [2]);
});

test('解析切换后停住未发片段，但不切断同地址上独立获准的状态连接', () => {
  const { controller, network } = setup();
  const activity = controller.send('dispatch', { pieces: [3], minute: 10 });
  assert.equal(activity.ok, true);

  const statusLink = network.open({ service: 'status-feed', address: '192.0.2.8', identity: 'status-key', minute: 6 });
  const activityLink = network.open({ service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 8 });

  const record = controller.recordFor('dispatch');
  const activityResult = controller.revalidate(record, 12, { connection: activityLink.connection });
  assert.equal(activityResult.ok, false);
  assert.equal(activityLink.connection.isOpen, false);

  const statusResult = controller.revalidate(controller.recordFor('health'), 12, { connection: statusLink.connection });
  assert.equal(statusResult.ok, true);
  assert.equal(statusLink.connection.isOpen, true);
});

test('承接节点只补真正缺失的片段，已交收片段不重办', () => {
  const { controller, activityNew, transfer } = setup();
  controller.send('dispatch', { pieces: [1, 2, 3], minute: 10 });
  controller.sync('dispatch', { minute: 11 });
  controller.revalidate(controller.recordFor('dispatch'), 12);

  // 核对全范围：第 3 段随传输保留，第 1 段已在旧节点确认；只有第 2 段确实未交收。
  const synced = controller.sync('dispatch', { minute: 13 });
  assert.deepEqual(synced.received, [3]);
  assert.deepEqual(synced.missing, [2]);

  const retried = controller.send('dispatch', { pieces: [1, 2], minute: 13 });
  assert.deepEqual(retried.pieces.map((item) => item.piece), [2]);
  assert.deepEqual(activityNew.inspect(transfer).pieces, [2, 3]);
});

test('接收方按传输名保存的片段可与本地传输逐段核对', () => {
  const network = new SimulatedNetwork();
  const receiver = network.addReceiver(new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new', up: [[0, 100]],
  }));
  const controller = new EgressController({ dossier, network });
  const task = dossier.workloads.tasks.get('dispatch');
  const record = controller.plan('dispatch');
  assert.equal(record.transfer, transferName(task));

  controller.send('dispatch', { pieces: [1], minute: 13 });
  assert.deepEqual(receiver.inspect(record.transfer).pieces, [1]);
  const restored = controller.restoreReceived(record, {
    pieces: [1], contents: receiver.inspect(record.transfer).contents, minute: 13,
  });
  assert.deepEqual(restored.confirmed, [1]);
});

test('接收方保存的片段内容不符时拒绝恢复', () => {
  const { controller } = setup();
  const record = controller.plan('dispatch');
  assert.throws(() => controller.restoreReceived(record, {
    pieces: [1], contents: { 1: 'tampered' }, minute: 13,
  }), /不一致/);
});

test('解析到期或任务撤权时停在途片段，且不切断独立获准的另一路', () => {
  const { controller, network, status, activityNew } = setup();
  controller.send('dispatch', { pieces: [1, 2, 3], minute: 13 });

  // 状态解析在 30 分钟到期；到期后没有有效解析，既不发送也不牵动活动服务。
  const statusExpired = controller.revalidate(controller.recordFor('health'), 30);
  assert.equal(statusExpired.ok, false);
  assert.match(statusExpired.reason, /没有有效解析/);
  assert.deepEqual(status.inspect(transferName(dossier.workloads.tasks.get('health'))).pieces, []);
  assert.deepEqual(activityNew.inspect(transferName(dossier.workloads.tasks.get('dispatch'))).pieces, [1, 2, 3]);

  // 活动任务在第 14 分钟撤权；已到达应用层但未发出的片段停住。
  const revoked = controller.revalidate(controller.recordFor('dispatch'), 14);
  assert.equal(revoked.ok, false);
  assert.match(revoked.reason, /撤权/);
  assert.ok(network.trace.length > 0);
});

test('核对时接收方保存的内容与本地传输不符的片段不确认为交收', () => {
  const network = new SimulatedNetwork();
  network.addReceiver(new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new',
    up: [[12, 30]],
    prior: [{ transfer: transferName(dossier.workloads.tasks.get('dispatch')), piece: 1, content: 'forged#1' }],
  }));
  const controller = new EgressController({ dossier, network });
  controller.plan('dispatch');
  const synced = controller.sync('dispatch', { minute: 13 });
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.rejected, [1]);
  assert.deepEqual(synced.missing, [1]);
  assert.equal(controller.report(controller.recordFor('dispatch').transfer).pieces[0].state, 'aborted');
});

test('操作记录只有原因与类别，不含资料原文', () => {
  const { controller } = setup();
  controller.send('dispatch', { pieces: [1, 2, 3], minute: 10 });
  controller.revalidate(controller.recordFor('dispatch'), 12);
  controller.send('dispatch', { pieces: [4], minute: 14 });
  controller.send('health', { pieces: [1], minute: 6 });

  const log = controller.log.entries();
  const serialized = JSON.stringify(log);
  for (const task of dossier.workloads.tasks.values()) {
    assert.equal(serialized.includes(task.content), false);
  }
  for (const entry of log) {
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'category', 'outcome', 'reason', 'task']);
  }
  assert.ok(log.some((entry) => entry.outcome === 'held' && entry.category === 'restricted'));
  assert.ok(log.some((entry) => entry.outcome === 'refused' && /撤权/.test(entry.reason)));
});
