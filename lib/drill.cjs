'use strict';

// 维护人员使用的演练：只用项目里的合成地址与进程内通道。
// 每次运行都是一份新的接收端与发送器，不读取网络，也不写任何文件。
// 演练结果把批准依据（政策三元组）、拒绝原因、连接事件、切断事件和每个接收端实际保存的
// 片段范围分开列出，便于独立核对。

const { loadDossier, lookupResolution } = require('./dossier.cjs');
const { verifyEndpoint } = require('./policy.cjs');
const { EgressController, transferName } = require('./egress.cjs');
const { SimulatedNetwork, SimulatedReceiver } = require('./simulation.cjs');
const { join } = require('node:path');

const ALL_PIECES = [1, 2, 3];

function contentFor(task, piece) {
  return `${task.content}#${piece}`;
}

function buildScenario(dossier) {
  const dispatch = dossier.workloads.tasks.get('dispatch');
  const transfer = transferName(dispatch);
  const network = new SimulatedNetwork();
  const status = network.addReceiver(new SimulatedReceiver({
    service: 'status-feed', address: '192.0.2.8', identity: 'status-key',
  }));
  const activityOld = network.addReceiver(new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.8', identity: 'act-old',
    up: [[0, 12]],
    rules: [
      { task: 'dispatch', piece: 1, outcome: 'uncertain' }, // 已写入，回执丢失
      { task: 'dispatch', piece: 2, outcome: 'drop' }, // 写出前通道被切断
    ],
  }));
  // 承接节点保存同一传输已确认的片段范围（第 3 段），但没有第 1、2 段。
  const activityNew = network.addReceiver(new SimulatedReceiver({
    service: 'activity-feed', address: '192.0.2.9', identity: 'act-new',
    up: [[12, 30]],
    prior: [{ transfer, piece: 3, content: contentFor(dispatch, 3) }],
  }));
  return { network, status, activityOld, activityNew, transfer };
}

function resolutionView(dossier, service, minutes) {
  return Object.fromEntries(minutes.map((minute) => [
    minute,
    lookupResolution(dossier.resolutions, service, minute).map((entry) => ({
      record: entry.id, address: entry.address, identity: entry.identity, valid: entry.valid,
    })),
  ]));
}

function receiverView(receiver, transferNameValue, allPieces) {
  const inspected = receiver.inspect(transferNameValue);
  return {
    service: receiver.service,
    address: receiver.address,
    identity: receiver.identity,
    received: inspected.pieces,
    ranges: inspected.ranges,
    missing: allPieces.filter((piece) => !inspected.pieces.includes(piece)),
    contents: inspected.contents,
  };
}

function runDrill(dossier = loadDossier(join(__dirname, '..', 'records'))) {
  const scenario = buildScenario(dossier);
  const { network, status, activityOld, activityNew, transfer } = scenario;
  const controller = new EgressController({ dossier, network });
  const health = dossier.workloads.tasks.get('health');
  const dispatch = dossier.workloads.tasks.get('dispatch');
  const healthTransfer = transferName(health);
  const steps = [];
  const checks = [];
  const check = (name, pass, detail) => {
    checks.push({ name, pass: Boolean(pass), detail });
    return pass;
  };
  const step = (action, at, result) => steps.push({ action, at, result });

  // 1. 设备状态：与受限活动共用 192.0.2.8，但按自己的身份与类别获准。
  const healthOne = controller.send('health', { pieces: [1], minute: 6 });
  check('设备状态第 1 段送达 192.0.2.8 的 status-key', healthOne.ok
    && healthOne.pieces[0].status === 'committed'
    && healthOne.target.identity === 'status-key', healthOne);
  step('发送 device-status 第 1 段', 6, healthOne);

  const statusLink = network.open({ service: 'status-feed', address: '192.0.2.8', identity: 'status-key', minute: 6 });
  check('状态长连接以 status-key 建立', statusLink.ok, statusLink.ok ? statusLink.connection.peer : statusLink.reason);

  // 2. 登记活动传输；第 1 段写出后回执未知，第 2 段写出前被切断，第 3 段已交收。
  const planned = controller.planMissing('dispatch', ALL_PIECES);
  check('活动传输名由任务与内容派生', planned.transfer === transfer, planned.transfer);

  const oldSend = controller.send('dispatch', { pieces: ALL_PIECES, minute: 10 });
  check('旧节点：第 1 段回执未知、第 2 段未写出、第 3 段已交收',
    oldSend.ok
    && oldSend.pieces.find((item) => item.piece === 1)?.status === 'uncertain'
    && oldSend.pieces.find((item) => item.piece === 2)?.status === 'not-delivered'
    && oldSend.pieces.find((item) => item.piece === 3)?.status === 'committed', oldSend);
  step('经 192.0.2.8/act-old 发送活动第 1–3 段', 10, oldSend);

  const activityLink = network.open({ service: 'activity-feed', address: '192.0.2.8', identity: 'act-old', minute: 8 });
  check('活动长连接只证明 act-old 身份', activityLink.ok,
    activityLink.ok ? activityLink.connection.peer : activityLink.reason);

  // 3. 解析仍有效不代表对方已证明身份：192.0.2.8 只出示 status-key，不能当作活动服务。
  const masquerade = verifyEndpoint(dossier, {
    service: 'activity-feed', address: '192.0.2.8', identity: 'status-key', minute: 10,
  });
  check('解析有效但身份不符的通道被拒绝', !masquerade.ok, masquerade);
  const masqueradeOpen = network.open({
    service: 'activity-feed', address: '192.0.2.8', identity: 'status-key', minute: 10,
  });
  check('同地址的 status-key 无法建立活动服务通道', !masqueradeOpen.ok
    && typeof masqueradeOpen.reason === 'string', masqueradeOpen);

  // 线路故障：切换前新节点尚未承接，握手被拒绝。
  const premature = network.open({ service: 'activity-feed', address: '192.0.2.9', identity: 'act-new', minute: 10 });
  check('切换前新节点不可达，握手被拒绝', !premature.ok && /不可达/.test(premature.reason), premature);

  // 4. 向旧节点核对可能已送达的片段：只承认它实际保存的第 1、3 段，第 2 段确实未交收。
  const oldSync = controller.sync('dispatch', { minute: 11 });
  check('旧节点核对：已收第 1、3 段，缺第 2 段', oldSync.ok
    && JSON.stringify(oldSync.received) === '[1,3]'
    && JSON.stringify(oldSync.missing) === '[2]', oldSync);
  step('向旧节点核对已收范围', 11, oldSync);

  // 5. 第 12 分钟解析切到新节点：旧身份失效，未发出的第 2 段停住，活动长连接被切断。
  const afterSwitch = controller.revalidate(planned, 12, {
    connection: activityLink.ok ? activityLink.connection : null,
  });
  check('解析切换后活动未发片段被停住', !afterSwitch.ok && afterSwitch.heldPieces.includes(2), afterSwitch);
  const statusAfterSwitch = controller.revalidate(controller.plan('health'), 12, {
    connection: statusLink.ok ? statusLink.connection : null,
  });
  check('同一地址上的状态长连接不受活动切换影响', statusAfterSwitch.ok
    && statusLink.connection.isOpen, statusAfterSwitch);
  step('解析切换到 192.0.2.9/act-new，复核在途传输', 12, afterSwitch);

  // 6. 向承接节点核对：第 3 段随传输保留；第 1 段已在旧节点核对确认，不在本节点出现，
  //    也不能被当作“在新节点缺失”而重发；只有第 2 段确实未交收。
  const newSync = controller.sync('dispatch', { minute: 13 });
  check('新节点核对：只保留第 3 段，缺第 2 段', newSync.ok
    && JSON.stringify(newSync.received) === '[3]'
    && JSON.stringify(newSync.missing) === '[2]', newSync);
  step('向新节点核对已收范围', 13, newSync);

  // 7. 只补真正没送到的第 2 段；已交收的第 1 段不在新目标上重办。
  const retried = controller.send('dispatch', { pieces: [1, 2], minute: 13 });
  check('只重试真正未送出的第 2 段', retried.ok
    && retried.pieces.length === 1 && retried.pieces[0].piece === 2
    && retried.pieces[0].status === 'committed', retried);
  check('新节点上没有再出现第 1 段', !activityNew.inspect(transfer).pieces.includes(1),
    activityNew.inspect(transfer));
  step('经 192.0.2.9/act-new 补发第 2 段', 13, retried);

  // 8. 设备状态与活动服务共用地址，但各有独立获准的身份回执。
  const healthTwo = controller.send('health', { pieces: [2], minute: 13 });
  check('活动切换后设备状态仍可向 192.0.2.8 发送', healthTwo.ok
    && healthTwo.pieces[0].status === 'committed'
    && healthTwo.target.identity === 'status-key', healthTwo);
  step('继续发送 device-status 第 2 段', 13, healthTwo);

  // 9. 第 14 分钟活动任务撤权：受限资料停住，设备状态不受影响。
  const refused = controller.send('dispatch', { pieces: [4], minute: 14 });
  check('撤权后活动任务被拒绝', !refused.ok && /撤权/.test(refused.reason), refused);
  const healthThree = controller.send('health', { pieces: [3], minute: 14 });
  check('撤权只作用于活动任务，设备状态仍可发送', healthThree.ok
    && healthThree.pieces[0].status === 'committed', healthThree);
  const healthSync = controller.sync('health', { minute: 14 });
  check('设备状态按自身回执确认三段', healthSync.ok
    && JSON.stringify(healthSync.received) === '[1,2,3]', healthSync);
  step('任务撤权后各自复核', 14, { activity: refused, status: healthThree, statusReceipts: healthSync });

  // 10. 每一路接收端实际保存的内容与未交部分。
  const receivers = {
    'activity-feed@192.0.2.8/act-old': receiverView(activityOld, transfer, ALL_PIECES),
    'activity-feed@192.0.2.9/act-new': receiverView(activityNew, transfer, ALL_PIECES),
    'status-feed@192.0.2.8/status-key': receiverView(status, healthTransfer, ALL_PIECES),
  };
  check('新节点保存第 2、3 段且内容完整', JSON.stringify(receivers['activity-feed@192.0.2.9/act-new'].contents)
    === JSON.stringify({ 2: contentFor(dispatch, 2), 3: contentFor(dispatch, 3) }),
  receivers['activity-feed@192.0.2.9/act-new']);
  check('旧节点只保存曾写出的第 1、3 段，未收到第 2 段',
    JSON.stringify(receivers['activity-feed@192.0.2.8/act-old'].received) === '[1,3]',
    receivers['activity-feed@192.0.2.8/act-old']);
  check('状态接收端保存三段设备状态内容',
    Object.keys(receivers['status-feed@192.0.2.8/status-key'].contents).length === 3,
    receivers['status-feed@192.0.2.8/status-key']);

  // 11. 传输登记：第 1 段已被旧节点核对确认，三段齐全，没有重复交付。
  const report = controller.report(transfer);
  check('传输三段全部交收且无重复', JSON.stringify(report.confirmed) === '[1,2,3]'
    && report.outstanding.length === 0, report);

  // 12. 普通操作记录只保留原因与类别。
  const log = controller.log.entries();
  const serialized = JSON.stringify(log);
  const leaked = [dispatch.content, health.content].filter((text) => serialized.includes(text));
  check('操作记录不含原数据', leaked.length === 0 && log.length > 0, log);

  // 13. 连接与切断事件留有独立依据。
  const kinds = network.trace.map((event) => event.kind);
  check('连接事件包含建立、拒绝与关闭', kinds.includes('open')
    && kinds.includes('refused') && kinds.includes('close'), kinds);

  return {
    transfer,
    policy: dossier.workloads.policies.flatMap(({ rules }) => rules),
    resolutions: {
      'status-feed': resolutionView(dossier, 'status-feed', [6, 11, 12, 13, 14]),
      'activity-feed': resolutionView(dossier, 'activity-feed', [6, 10, 11, 12, 13, 14]),
    },
    steps,
    checks,
    receivers,
    report,
    held: controller.held(),
    log,
    trace: network.trace,
  };
}

module.exports = { runDrill, buildScenario, receiverView };
