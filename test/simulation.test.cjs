'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SimulatedNetwork, SimulatedReceiver, rangesOf } = require('../lib/simulation.cjs');

test('已收片段范围按连续区间合并', () => {
  assert.deepEqual(rangesOf([]), []);
  assert.deepEqual(rangesOf([3, 1, 2]), [[1, 4]]);
  assert.deepEqual(rangesOf([1, 3, 4, 7]), [[1, 2], [3, 5], [7, 8]]);
  assert.throws(() => rangesOf([1, 1]), /重复/);
  assert.throws(() => rangesOf([0]), /正整数/);
});

test('握手只认接收端能出示的身份，不认地址本身', () => {
  const network = new SimulatedNetwork();
  network.addReceiver(new SimulatedReceiver({
    service: 'status-feed', address: '192.0.2.8', identity: 'status-key',
  }));
  network.addReceiver(new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', up: [[0, 12]],
  }));

  assert.equal(network.open({
    service: 'activity-feed', address: '192.0.2.8', identity: 'status-key', minute: 5,
  }).ok, false);
  assert.equal(network.open({
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 5,
  }).ok, true);
  assert.equal(network.open({
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 12,
  }).ok, false);

  assert.ok(network.trace.some((event) => event.kind === 'refused' && event.reason === 'identity'));
  assert.ok(network.trace.some((event) => event.kind === 'refused' && event.reason === 'unreachable'));
});

test('同一地址可驻留多个服务实例，回执按服务与身份分别保存', () => {
  const network = new SimulatedNetwork();
  const status = network.addReceiver(new SimulatedReceiver({
    service: 'status-feed', address: '192.0.2.8', identity: 'status-key',
  }));
  const activity = network.addReceiver(new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old',
  }));

  const opened = network.open({
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 3,
  });
  opened.connection.write({
    transfer: 'xfer-1', piece: 1, task: 'dispatch', text: 'synthetic activity details#1',
  });
  opened.connection.close();

  assert.deepEqual(activity.inspect('xfer-1').pieces, [1]);
  assert.deepEqual(status.inspect('xfer-1').pieces, []);
  assert.deepEqual(network.queryReceipts({
    service: 'status-feed', address: '192.0.2.8', identity: 'status-key', minute: 3, transfer: 'xfer-1',
  }).pieces, []);
});

test('写入结果区分已保存、回执未知与未写出', () => {
  const receiver = new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new',
    rules: [
      { task: 'dispatch', piece: 1, outcome: 'uncertain' },
      { task: 'dispatch', piece: 2, outcome: 'drop' },
    ],
  });
  const network = new SimulatedNetwork({ receivers: [receiver] });
  const { connection } = network.open({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new', minute: 13,
  });
  assert.equal(connection.write({ transfer: 't', piece: 1, task: 'dispatch', text: 'a#1' }).status, 'uncertain');
  assert.equal(connection.write({ transfer: 't', piece: 2, task: 'dispatch', text: 'a#2' }).status, 'not-delivered');
  assert.equal(connection.write({ transfer: 't', piece: 3, task: 'dispatch', text: 'a#3' }).status, 'committed');
  connection.close();

  assert.deepEqual(receiver.inspect('t').pieces, [1, 3]);
  assert.equal(receiver.inspect('t').contents[1], 'a#1');
  assert.equal(receiver.inspect('t').contents[3], 'a#3');
});

test('接收方预置的片段是事实测量，不会把新一轮写入当作另一份', () => {
  const receiver = new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new',
    prior: [{ transfer: 't', piece: 3, content: 'a#3' }],
  });
  const network = new SimulatedNetwork({ receivers: [receiver] });
  const { connection } = network.open({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new', minute: 13,
  });
  connection.write({ transfer: 't', piece: 3, task: 'dispatch', text: 'a#3' });
  connection.close();
  assert.deepEqual(receiver.inspect('t').pieces, [3]);
  assert.deepEqual(receiver.inspect('t').contents, { 3: 'a#3' });
});

test('关闭后的通道不再写入', () => {
  const receiver = new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new',
  });
  const network = new SimulatedNetwork({ receivers: [receiver] });
  const { connection } = network.open({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new', minute: 13,
  });
  connection.close(20);
  assert.equal(connection.isOpen, false);
  assert.equal(connection.write({ transfer: 't', piece: 1, task: 'dispatch', text: 'a#1' }).status, 'not-delivered');
  assert.deepEqual(receiver.inspect('t').pieces, []);
  assert.equal(network.trace.at(-1).at, 20);
});
