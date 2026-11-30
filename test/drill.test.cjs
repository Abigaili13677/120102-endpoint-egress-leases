'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runDrill } = require('../lib/drill.cjs');
const { loadDossier } = require('../lib/dossier.cjs');
const { runSteps } = require('../cli.cjs');
const { join } = require('node:path');

const directory = join(__dirname, '..', 'records');

test('完整演练的每一项检查都通过', () => {
  const drill = runDrill(loadDossier(directory));
  const failed = drill.checks.filter((item) => !item.pass);
  assert.deepEqual(failed, []);
  assert.ok(drill.checks.length >= 20);
});

test('演练把批准、拒绝、连接、切断与接收范围分开列出', () => {
  const drill = runDrill(loadDossier(directory));
  assert.ok(drill.policy.some((rule) => rule.program === 'dispatch' && rule.service === 'activity-feed'));
  assert.ok(drill.policy.some((rule) => rule.program === 'health-watch' && rule.category === 'heartbeat'));
  assert.ok(drill.held.some((entry) => entry.reason.includes('有效身份')));
  assert.ok(drill.trace.some((event) => event.kind === 'refused' && event.reason === 'unreachable'));
  assert.ok(drill.trace.some((event) => event.kind === 'refused' && event.reason === 'identity'));
  assert.ok(drill.trace.some((event) => event.kind === 'close'));
  assert.deepEqual(drill.receivers['activity-feed@192.0.2.9/act-new'].received, [2, 3]);
  assert.deepEqual(drill.receivers['activity-feed@192.0.2.8/act-old'].received, [1, 3]);
});

test('演练不输出资料原文到操作记录，但接收端可核对内容', () => {
  const drill = runDrill(loadDossier(directory));
  const serialized = JSON.stringify(drill.log);
  assert.equal(serialized.includes('synthetic activity details'), false);
  assert.equal(serialized.includes('synthetic uptime'), false);
  assert.equal(drill.receivers['activity-feed@192.0.2.9/act-new'].contents[2], 'synthetic activity details#2');
  const outcomes = new Set(drill.log.map((entry) => entry.outcome));
  assert.deepEqual([...outcomes].sort(), ['held', 'refused', 'sent']);
});

test('维护人员可在同一会话里发起多路连接与发送并复核', () => {
  const result = runSteps(loadDossier(directory), [
    'open:status-feed:192.0.2.8:status-key:6',
    'open:activity-feed:192.0.2.8:act-old:8',
    'send:health:6:1',
    'send:dispatch:10:1,2,3',
    'switch:12',
    'send:health:13:2',
    'send:dispatch:13:2',
    'receipts',
  ]);
  const byStep = Object.fromEntries(result.steps.map((item) => [item.step, item.result]));

  assert.equal(byStep['open:activity-feed:192.0.2.8:act-old:8'].ok, true);
  assert.deepEqual(byStep['send:dispatch:10:1,2,3'].pieces.map((item) => item.status), ['uncertain', 'not-delivered', 'committed']);
  assert.equal(byStep['send:health:6:1'].ok, true);

  const switched = byStep['switch:12'];
  const activity = switched.find((item) => item.task === 'dispatch');
  const status = switched.find((item) => item.task === 'health');
  assert.equal(activity.ok, false);
  assert.deepEqual(activity.heldPieces, [2]);
  assert.equal(status.ok, true);

  assert.equal(byStep['send:health:13:2'].ok, true);
  assert.equal(byStep['send:dispatch:13:2'].target.identity, 'act-new');
  assert.ok(result.trace.some((event) => event.kind === 'close' && event.at === 12
    && event.target.identity === 'act-old'));

  const newReceipts = byStep.receipts.find((item) => item.address === '192.0.2.9');
  assert.deepEqual(newReceipts.transfers['xfer-dispatch-afc9a2ab'].received, [2, 3]);
  assert.deepEqual(newReceipts.transfers['xfer-dispatch-afc9a2ab'].missing, [1]);

  const oldReceipts = byStep.receipts.find((item) => item.address === '192.0.2.8' && item.identity === 'act-old');
  assert.deepEqual(oldReceipts.transfers['xfer-dispatch-afc9a2ab'].received, [1, 3]);
  assert.deepEqual(oldReceipts.transfers['xfer-dispatch-afc9a2ab'].missing, [2]);

  const statusReceipts = byStep.receipts.find((item) => item.service === 'status-feed');
  assert.deepEqual(Object.values(statusReceipts.transfers)[0].received, [1, 2]);
});

test('未知步骤会报错而不是静默跳过', () => {
  assert.throws(() => runSteps(loadDossier(directory), ['teleport:now']), /未知步骤/);
});
