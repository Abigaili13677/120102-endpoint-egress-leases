'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { loadDossier, lookupResolution } = require('../lib/dossier.cjs');
const { authorize, resolve, taskClock, verifyEndpoint } = require('../lib/policy.cjs');

const directory = join(__dirname, '..', 'records');
const dossier = loadDossier(directory);

function withDossier(overrides) {
  const temporary = mkdtempSync(join(tmpdir(), 'dossier-'));
  const files = {
    'workloads.json': dossierDirectoryFile('workloads.json'),
    'resolutions.json': dossierDirectoryFile('resolutions.json'),
    'exchange.json': dossierDirectoryFile('exchange.json'),
    ...overrides,
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(temporary, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return { directory: temporary, cleanup: () => rmSync(temporary, { recursive: true }) };
}

function dossierDirectoryFile(name) {
  return readFileSync(join(directory, name), 'utf8');
}

test('解析区间含起始、不含结束，两个节点的切换在结束分钟完成', () => {
  assert.deepEqual(lookupResolution(dossier.resolutions, 'activity-feed', 11).map((entry) => entry.id), ['activity-old']);
  assert.deepEqual(lookupResolution(dossier.resolutions, 'activity-feed', 12).map((entry) => entry.id), ['activity-new']);
  assert.deepEqual(lookupResolution(dossier.resolutions, 'activity-feed', 30), []);
  assert.deepEqual(lookupResolution(dossier.resolutions, 'status-feed', 29).map((entry) => entry.id), ['status-map']);
});

test('没有有效时段的记录不构成解析', () => {
  assert.deepEqual(resolve(dossier, 'activity-feed', 5).map((entry) => entry.id), ['activity-old']);
  assert.ok(!resolve(dossier, 'activity-feed', 5).some((entry) => entry.id === 'mismatched-proof'));
});

test('许可约束指定任务、服务与类别三者同时匹配', () => {
  assert.equal(authorize(dossier, 'health', 5).ok, true);
  assert.equal(authorize(dossier, 'dispatch', 5).ok, true);
  assert.equal(authorize(dossier, 'missing', 5).ok, false);

  const { directory: other, cleanup } = withDossier({
    'workloads.json': [{
      id: 'health', program: 'health-watch', service: 'status-feed', category: 'restricted', content: 'synthetic',
    }, {
      id: 'rules', allow: [['health-watch', 'status-feed', 'heartbeat']],
    }],
    'exchange.json': [],
  });
  try {
    const strict = loadDossier(other);
    // 同一程序、同一服务，但类别不同：不获准。
    assert.equal(authorize(strict, 'health', 5).ok, false);
  } finally {
    cleanup();
  }
});

test('撤权在达到 at 的分钟生效，分钟不能倒退', () => {
  assert.equal(taskClock(dossier, 'dispatch', 13).ok, true);
  assert.equal(taskClock(dossier, 'dispatch', 14).ok, false);
  const refused = authorize(dossier, 'dispatch', 14);
  assert.match(refused.reason, /撤权/);
  assert.equal(taskClock(dossier, 'dispatch', 0).nextRevoke.at, 14);
  assert.equal(taskClock(dossier, 'missing-program', 5).ok, true);
});

test('解析有效不等于身份已证实', () => {
  // 同地址同服务，但出示的是状态服务的标识。
  const wrong = verifyEndpoint(dossier, {
    service: 'activity-feed', address: '192.0.2.8', identity: 'status-key', minute: 5,
  });
  assert.equal(wrong.ok, false);

  const right = verifyEndpoint(dossier, {
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 5,
  });
  assert.equal(right.ok, true);

  // 旧身份在切换后失效。
  assert.equal(verifyEndpoint(dossier, {
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 12,
  }).ok, false);
});

test('登记资料：重复编号、无效时间与错误引用会报错', () => {
  const { directory: other, cleanup } = withDossier({
    'resolutions.json': [{ id: 'same', service: 's', address: '192.0.2.1', identity: 'k', valid: [0, 10] },
      { id: 'same', service: 's', address: '192.0.2.1', identity: 'k', valid: [0, 10] }],
  });
  try {
    assert.throws(() => loadDossier(other), /重复/);
  } finally {
    cleanup();
  }

  const { directory: third, cleanup: cleanupThird } = withDossier({
    'resolutions.json': [{ id: 'a', service: 's', address: '192.0.2.1', identity: 'k', valid: [10, 10] }],
  });
  try {
    assert.throws(() => loadDossier(third), /valid/);
  } finally {
    cleanupThird();
  }

  const { directory: fourth, cleanup: cleanupFourth } = withDossier({
    'exchange.json': [{ id: 'x', task: 'missing', piece: 1, after_write: false }],
  });
  try {
    assert.throws(() => loadDossier(fourth), /未登记的任务/);
  } finally {
    cleanupFourth();
  }
});
