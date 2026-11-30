'use strict';

// 维护人员演练入口。仅使用项目里的合成资料与本机模拟端，不访问 Internet，也不写文件。
//
//   node cli.cjs drill
//       运行完整演练，输出每一步结果、各接收端实际保存的内容、操作记录与检查项。
//
//   node cli.cjs run --step <步骤> [--step <步骤> ...]
//       在同一个进程内按顺序演示几路模拟连接与发送，步骤之间共享状态：
//         open:<服务>:<地址>:<身份>:<分钟>   建立一条模拟长连接
//         send:<任务>:<分钟>:<片段,片段>     登记并发送片段
//         sync:<任务>:<分钟>                 向当前有效接收方核对已收范围
//         switch:<分钟>                      登记解析切换：复核在途传输与长连接
//         receipts                           列出每条接收端实际保存的片段与内容
//         report                             列出传输登记中的已交收与未交部分
// 例：
//   node cli.cjs run \
//     --step open:activity-feed:192.0.2.8:act-old:8 \
//     --step send:dispatch:10:1,2,3 \
//     --step sync:dispatch:11 \
//     --step switch:12 \
//     --step send:dispatch:13:2 \
//     --step sync:dispatch:13 \
//     --step receipts
//
// 退出码：0 全部通过；1 演练有检查失败；2 输入或登记资料错误。

const { loadDossier } = require('./lib/dossier.cjs');
const { EgressController } = require('./lib/egress.cjs');
const { runDrill, buildScenario } = require('./lib/drill.cjs');
const { parseArgs } = require('node:util');
const { join } = require('node:path');

const RECORDS = join(__dirname, 'records');

function parsePieces(value) {
  const pieces = String(value).split(',').map((item) => item.trim()).filter(Boolean).map(Number);
  if (pieces.length === 0 || pieces.some((item) => !Number.isInteger(item) || item < 1)) {
    throw new Error('片段应为逗号分隔的正整数');
  }
  return pieces;
}

function parseMinute(value) {
  const minute = Number(value);
  if (!Number.isInteger(minute) || minute < 0) throw new Error('分钟应为非负整数');
  return minute;
}

function buildReceipts(network, controller) {
  const reports = controller.reports();
  return network.inspection().map((view) => ({
    ...view,
    transfers: Object.fromEntries(Object.entries(view.transfers).map(([name, inspected]) => {
      const report = reports.find((item) => item.transfer === name);
      const pieces = report ? report.pieces.map((item) => item.piece) : inspected.pieces;
      return [name, {
        received: inspected.pieces,
        ranges: inspected.ranges,
        missing: pieces.filter((piece) => !inspected.pieces.includes(piece)),
        contents: inspected.contents,
      }];
    })),
  }));
}

function runSteps(dossier, steps) {
  const scenario = buildScenario(dossier);
  const controller = new EgressController({ dossier, network: scenario.network });
  const connections = new Map();
  const results = [];

  for (const raw of steps) {
    const [action, ...args] = raw.split(':');
    if (action === 'open') {
      const [service, address, identity, minute] = args;
      const opened = scenario.network.open({
        service, address, identity, minute: parseMinute(minute),
      });
      if (opened.ok) connections.set(`${service}:${address}:${identity}`, opened.connection);
      results.push({ step: raw, result: opened.ok ? { ok: true, peer: opened.connection.peer } : opened });
      continue;
    }
    if (action === 'send') {
      const [task, minute, pieces] = args;
      results.push({
        step: raw,
        result: controller.send(task, { pieces: parsePieces(pieces), minute: parseMinute(minute) }),
      });
      continue;
    }
    if (action === 'sync') {
      const [task, minute] = args;
      results.push({ step: raw, result: controller.sync(task, { minute: parseMinute(minute) }) });
      continue;
    }
    if (action === 'switch') {
      const minute = parseMinute(args[0]);
      const report = [];
      for (const record of controller.inFlight()) {
        const link = [...connections.entries()].find(([key, connection]) => (
          key.startsWith(`${record.task.service}:`) && connection.isOpen
        ));
        const outcome = controller.revalidate(record, minute, { connection: link?.[1] ?? null });
        report.push({ transfer: record.transfer, task: record.task.id, ...outcome });
        if (!link?.[1]?.isOpen) connections.delete(link?.[0]);
      }
      results.push({ step: raw, result: report });
      continue;
    }
    if (action === 'receipts') {
      results.push({ step: raw, result: buildReceipts(scenario.network, controller) });
      continue;
    }
    if (action === 'report') {
      results.push({ step: raw, result: controller.reports() });
      continue;
    }
    throw new Error(`未知步骤 ${raw}`);
  }

  return {
    steps: results,
    report: controller.reports(),
    held: controller.held(),
    log: controller.log.entries(),
    receipts: buildReceipts(scenario.network, controller),
    trace: scenario.network.trace,
  };
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'drill') {
    const drill = runDrill(loadDossier(RECORDS));
    console.log(JSON.stringify(drill, null, 2));
    const failed = drill.checks.filter((item) => !item.pass);
    if (failed.length > 0) {
      console.error(`演练有 ${failed.length} 项未通过：${failed.map((item) => item.name).join('；')}`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === 'run') {
    const { values } = parseArgs({
      args: rest,
      options: {
        step: { type: 'string', multiple: true },
        directory: { type: 'string', default: RECORDS },
      },
    });
    if (!values.step || values.step.length === 0) throw new Error('需要至少一个 --step');
    console.log(JSON.stringify(runSteps(loadDossier(values.directory), values.step), null, 2));
    return;
  }
  console.error('用法：node cli.cjs drill | node cli.cjs run --step <步骤> [--step <步骤> ...]');
  process.exitCode = 2;
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { main, parsePieces, runSteps };
