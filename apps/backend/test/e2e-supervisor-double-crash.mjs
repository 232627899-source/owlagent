// X-02 瞬崩停拉·隔离验收驱动（2026-09-13）——不改不动真实例，临时副本+假后端跑五个场景共 12 轮。
// 场景：A fail-fast 二连瞬崩→停拉（x3）/ B 首发瞬崩后自愈→照拉不误（x3）/ C 配置错 78→停手（x2）/ D 正常秒退（x2）
//   / E 启动输出体量封顶（2026-09-20 x2）：超 3MB 拉起新后端时留尾 2MB、没超一个字节不动→退避照拉（x2）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts');

// 「原生层崩溃」在各系统上长得不一样：Windows 是退出码 3221226505，macOS / Linux 是被信号结束（退出码为空）。
//   Linux 上假后端真的 abort。macOS 上真崩一次，系统就往当前用户的主目录里写一份崩溃报告（不看 HOME），跑一趟攒 9 份，
//   所以平时让假后端以 134（128 + SIGABRT）退出，由下面的垫片把退出事件换成系统真崩时给的样子；持续集成的机器上照样真崩。
const CRASH = process.platform === 'win32' ? 'process.exit(3221226505)'
  : process.platform === 'linux' || process.env.CI ? 'process.abort()'
    : 'process.exit(134)';
const AS_SIGNAL = `
import { ChildProcess } from 'node:child_process';
const emit = ChildProcess.prototype.emit;
ChildProcess.prototype.emit = function (event, ...args) {
  if ((event === 'exit' || event === 'close') && args[0] === 134 && !args[1]) return emit.call(this, event, null, 'SIGABRT');
  return emit.call(this, event, ...args);
};
`;

const FAKE_BACKEND = `
const fs = require('node:fs');
const path = require('node:path');
const mode = process.env.FAKE_MODE || '';
const data = process.env.OWLAGENT_APP_DATA;
const cntFile = path.join(data, 'fake-count.txt');
const n = (fs.existsSync(cntFile) ? Number(fs.readFileSync(cntFile, 'utf8')) : 0) + 1;
fs.writeFileSync(cntFile, String(n));
const stopFlag = path.join(data, 'backend.stop');
if (mode === 'double-crash') { ${CRASH}; }
if (mode === 'first-crash-then-live') {
  if (n === 1) ${CRASH};
  setTimeout(() => { fs.writeFileSync(stopFlag, 'stop'); process.exit(0); }, 400);
} else if (mode === 'config-78') { process.exit(78); }
else if (mode === 'quick-exit') {
  if (n >= 2) { fs.writeFileSync(stopFlag, 'stop'); }
  setTimeout(() => process.exit(n >= 2 ? 0 : 1), 300);
}
`;

function buildIsolated(mode, prep) {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-x02-'));
  fs.mkdirSync(path.join(fx, 'scripts'), { recursive: true });
  for (const f of ['supervisor.mjs', 'supervisor-policy.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs']) {
    fs.copyFileSync(path.join(REPO_SCRIPTS, f), path.join(fx, 'scripts', f));
  }
  fs.mkdirSync(path.join(fx, 'apps', 'backend', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(fx, 'apps', 'backend', 'dist', 'index.js'), FAKE_BACKEND, 'utf8');
  const data = path.join(fx, 'data');
  fs.mkdirSync(path.join(data, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(data, 'diagnostics'), { recursive: true });
  if (prep) prep(data); // 起监督器之前先把现场摆好（如：预先塞一份很大的启动输出）
  const env = { ...process.env, OWLAGENT_APP_DATA: data, OWLAGENT_PORT: '0', FAKE_MODE: mode, OWLAGENT_LAUNCHER: 'x02-isolated-acceptance', OWLAGENT_SUP_DETACHED: '1', OWLAGENT_WER_DUMPS: '0' };
  const shim = [];
  if (CRASH === 'process.exit(134)') {
    const file = path.join(fx, 'as-signal.mjs');
    fs.writeFileSync(file, AS_SIGNAL, 'utf8');
    shim.push('--import', pathToFileURL(file).href); // 只垫给监督器这一个进程，监督器自己的代码一个字不动
  }
  const r = spawnSync(process.execPath, [...shim, path.join(fx, 'scripts', 'supervisor.mjs')], { env, encoding: 'utf8', timeout: 60_000 });
  const supLog = fs.existsSync(path.join(data, 'logs', 'supervisor.log')) ? fs.readFileSync(path.join(data, 'logs', 'supervisor.log'), 'utf8') : '';
  const diags = fs.existsSync(path.join(data, 'diagnostics')) ? fs.readdirSync(path.join(data, 'diagnostics')).filter((d) => d !== 'last-exit.json') : [];
  const alerts = fs.existsSync(path.join(data, 'logs', 'alerts-queue.ndjson')) ? fs.readFileSync(path.join(data, 'logs', 'alerts-queue.ndjson'), 'utf8') : '';
  const bootOutPath = path.join(data, 'logs', 'backend-boot.out');
  const bootOut = fs.existsSync(bootOutPath) ? fs.readFileSync(bootOutPath, 'utf8') : '';
  const out = { fx, data, bootOut, status: r.status, signal: r.signal, supLog, diags, alerts, spawnCount: fs.existsSync(path.join(data, 'fake-count.txt')) ? Number(fs.readFileSync(path.join(data, 'fake-count.txt'), 'utf8')) : 0 };
  return out;
}

let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; console.log('  PASS', label); } else { fail++; console.log('  FAIL', label); } };
const cleanups = [];
function run(mode, label, judge, prep) {
  const r = buildIsolated(mode, prep);
  cleanups.push(r.fx);
  try { judge(r); } finally { }
  console.log(`  [${label}] status=${r.status} spawns=${r.spawnCount} diags=${r.diags.length}`);
}

// A ×3：fail-fast 二连瞬崩 → 第二连停拉、不再起第三次、现场两份、告警写「停止自动重拉」
for (let i = 1; i <= 3; i++) {
  run('double-crash', `A${i}`, (r) => {
    ok(r.spawnCount === 2, `A${i}：瞬崩二连后绝不再起第三次（实起 ${r.spawnCount} 次）`);
    ok(r.supLog.includes('fail-fast 二连瞬崩') && r.supLog.includes('停止自动重拉'), `A${i}：日志写明停拉原因与手动路`);
    ok(r.diags.filter((d) => d.includes('fail-fast')).length === 2, `A${i}：两份 fail-fast 现场都归了档（实得 ${r.diags.join(',')}）`);
    const mark = process.platform === 'win32' ? 'exit-3221226505-' : 'exit-SIGABRT-';
    ok(r.diags.filter((d) => d.startsWith(mark)).length === 2, `A${i}：现场目录名写明是怎么崩的（${mark}…）`);
    ok(r.alerts.includes('已停止自动重拉'), `A${i}：告警尾巴写「已停止自动重拉」（绝不照旧说已重启）`);
  });
}
// B ×3：首发瞬崩 → 照拉（第二回活着干净退），绝不冤枉
for (let i = 1; i <= 3; i++) {
  run('first-crash-then-live', `B${i}`, (r) => {
    ok(r.spawnCount >= 2, `B${i}：首发瞬崩必须照拉不误（实起 ${r.spawnCount} 次）`);
    ok(!r.supLog.includes('停止自动重拉'), `B${i}：一回瞬崩绝不许触发停拉`);
    ok(r.diags.filter((d) => d.includes('fail-fast')).length === 1, `B${i}：首发那份现场归档（实得 ${r.diags.join(',')}）`);
  });
}
// C ×2：配置错 78 → 停手（既有行为不回归）
for (let i = 1; i <= 2; i++) {
  run('config-78', `C${i}`, (r) => {
    ok(r.spawnCount === 1, `C${i}：78 停手不反复拉（实起 ${r.spawnCount} 次）`);
    ok(r.supLog.includes('配置错误'), `C${i}：78 人话原因照旧`);
  });
}
// D ×2：秒退(1) → 退避照拉、不许被新规则误伤（自愈不削）
for (let i = 1; i <= 2; i++) {
  run('quick-exit', `D${i}`, (r) => {
    ok(r.spawnCount >= 2, `D${i}：普通秒退照拉不误（实起 ${r.spawnCount} 次）`);
    ok(!r.supLog.includes('fail-fast 二连瞬崩'), `D${i}：普通秒退绝不吃新规则`);
  });
}

// E ×2：启动输出体量封顶（2026-09-20）——超了就留尾轮转、没超一个字节不动
const BIG_LINE = 'x'.repeat(200);
for (let i = 1; i <= 2; i++) {
  const oldest = `最老的一行-${i}`;
  const newest = `最新的一行-${i}`;
  const big = i === 1;
  run('quick-exit', `E${i}`, (r) => {
    const size = Buffer.byteLength(r.bootOut, 'utf8');
    if (big) {
      ok(size < 2.4 * 1024 * 1024, `E${i}：超 3MB 的启动输出已留尾轮转（实剩 ${Math.round(size / 1024 / 1024 * 10) / 10}MB）`);
      ok(r.bootOut.includes(newest), `E${i}：最近那段原样留着`);
      ok(!r.bootOut.includes(oldest), `E${i}：更早的按封顶清掉`);
      ok(r.bootOut.includes('启动输出超过'), `E${i}：留一行说明「为什么少了」`);
      ok(r.supLog.includes('启动输出已轮转'), `E${i}：监督器日志如实记一笔`);
    } else {
      ok(r.bootOut.includes(oldest) && r.bootOut.includes(newest), `E${i}：没超封顶一个字节不动`);
      ok(!r.supLog.includes('启动输出已轮转'), `E${i}：没超就别轮转`);
    }
    ok(r.spawnCount >= 1, `E${i}：轮转不挡启动（实起 ${r.spawnCount} 次）`);
  }, (data) => {
    const f = path.join(data, 'logs', 'backend-boot.out');
    const lines = [oldest];
    const want = big ? 4 * 1024 * 1024 : 64 * 1024;
    for (let n = 0; n * 201 < want; n++) lines.push(BIG_LINE);
    lines.push(newest);
    fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  });
}

for (const fx of cleanups) { try { fs.rmSync(fx, { recursive: true, force: true }); } catch { /* 占用就留着 */ } }
console.log(`\n隔离验收：${pass} 过 / ${fail} 败（共 ${pass + fail} 项断言·12 轮场景）`);
process.exit(fail ? 1 : 0);
