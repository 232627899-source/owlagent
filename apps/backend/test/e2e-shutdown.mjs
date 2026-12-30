// T94 · 关停接口 + 关停前先落盘·隔离真跑验收（照 e2e-autostart.mjs 隔离范式：随机空闲端口 + 临时数据根，
// 绝不碰 8787 与真实数据根）。验：非回环/坏令牌一律 403 且进程不退；写会话 200ms 内请求关停 → 3 秒内退出 →
// 用同一数据根重起能把新值读回来；graceful 空载同样 ≤3s；回执字段形状齐全。
// 退出码：全过 0，失败 1，环境 2。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 默认跑正式 dist；OWLAGENT_E2E_ENTRY 可指向另一份编译产物（并行验收时各用各的 outDir，互不抢 dist）。
const DIST_ENTRY = process.env.OWLAGENT_E2E_ENTRY || path.join(BACKEND_ROOT, 'dist', 'index.js');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN = 'e2e-shutdown-' + Math.random().toString(16).slice(2);
const root = mkdtempSync(path.join(tmpdir(), 'owl-e2e-shutdown-'));
const appData = path.join(root, 'app');
const agentData = path.join(root, 'agent');
mkdirSync(appData, { recursive: true });
mkdirSync(agentData, { recursive: true });
writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

let current = null; // { proc, port, base, exited, exitedAt }

function startBackend(port) {
  const proc = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(port),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_ENGINE_ORPHAN_SWEEP: '0', // 隔离验收不去翻真实机器的进程表
    },
    stdio: 'ignore',
  });
  trackBackend(proc);
  const state = { proc, port, base: `http://127.0.0.1:${port}`, exited: false, exitedAt: 0, code: null };
  proc.on('exit', (c) => { state.exited = true; state.exitedAt = Date.now(); state.code = c; });
  return state;
}

// 多次重启逐一登记，退出钩只向仍在运行的实例发信号。
const trackBackend = registerSmokeCleanup([], root);
// 正常/异常收尾：等当前实例真退出再删目录（活着就删会留根；null/已退 waitKill 自己认得）
const teardown = async () => {
  await waitKill(current && current.proc);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
};

async function waitReady(state) {
  const t0 = Date.now();
  for (;;) {
    if (state.exited) return false;
    try { const r = await fetch(state.base + '/api/health'); if (r.status) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > 30000) return false;
    await sleep(300);
  }
}
const api = async (state, m, p, b, headers = {}) => {
  const r = await fetch(state.base + p, {
    method: m,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...headers },
    body: b === undefined ? undefined : JSON.stringify(b),
  });
  let j = null; try { j = await r.json(); } catch { /* 无体 */ }
  return { status: r.status, j };
};
/** 关停接口不走登录令牌，走机器级守卫令牌——这里刻意不带 Authorization。 */
const shutdownReq = (state, body, guardToken) =>
  fetch(state.base + '/api/chat/system/shutdown', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(guardToken === undefined ? {} : { 'X-Guard-Token': guardToken }) },
    body: JSON.stringify(body),
  });
const waitExit = async (state, ms) => {
  const t0 = Date.now();
  while (!state.exited && Date.now() - t0 < ms) await sleep(50);
  return state.exited ? Date.now() - t0 : -1;
};

try {
  // ── 第一条命：坏令牌不生效 + 写会话后立刻关停 ──────────────────────────────────────
  current = startBackend(await freePort());
  if (!await waitReady(current)) { console.error('SERVER_NOT_READY'); process.exit(2); }

  // 守卫令牌每条命一换（release 时删档案、下次 acquire 重写）——每次都现读，绝不拿上一条命的旧令牌。
  const guardToken = () => JSON.parse(readFileSync(path.join(appData, 'backend-guard.json'), 'utf8')).token;
  const guard = { token: guardToken() };
  ok(typeof guard.token === 'string' && guard.token.length >= 16, '守卫档案里有机器级令牌（关停接口的门槛）');

  const noToken = await shutdownReq(current, { mode: 'now' }, undefined);
  ok(noToken.status === 403, '不带守卫令牌 → 403');
  const badToken = await shutdownReq(current, { mode: 'now' }, '0'.repeat(guard.token.length));
  ok(badToken.status === 403, '坏守卫令牌（等长错值）→ 403');
  const shortToken = await shutdownReq(current, { mode: 'now' }, 'x');
  ok(shortToken.status === 403, '长度不同的令牌 → 403');
  await sleep(400);
  ok(!current.exited, '三次非法关停请求之后，后端仍然活着（绝不被外人停掉）');

  // 写一条会话，200ms 内就请求关停——这正是从前「save 后几毫秒退出丢最后一次持久化」的窗口。
  const convId = 'e2e-shutdown-conv';
  const marker = '关停前最后一句-' + Math.random().toString(16).slice(2);
  const put = await api(current, 'PUT', `/api/chat/conversations/${convId}`, {
    id: convId,
    title: '关停落盘验收',
    updatedAt: Date.now(),
    messages: [{ role: 'user', content: marker }],
  });
  ok(put.status === 200, 'PUT 会话成功');

  const t0 = Date.now();
  const resp = await shutdownReq(current, { mode: 'now' }, guard.token);
  const body = await resp.json();
  ok(resp.status === 200, '带对令牌的回环关停请求 → 200');
  ok(body.ok === true && typeof body.running === 'number' && body.mode === 'now' && typeof body.note === 'string',
    `回执四件套齐全（ok/running/mode/note）：${JSON.stringify(body)}`);
  ok(body.running === 0, '空载时如实回「0 个作业在跑」');
  ok(Date.now() - t0 < 1500, '关停接口立刻应答（不吊着调用方）');

  const took = await waitExit(current, 8000);
  ok(took >= 0, '后端确实自己退出了（关停接口真管用）');
  ok(took >= 0 && took <= 3000, `退出耗时 ≤3s（实测 ${took}ms）`);

  // ── 第二条命：同一数据根重起，刚才那句必须读得回来 ────────────────────────────────
  current = startBackend(await freePort());
  if (!await waitReady(current)) { console.error('SERVER_NOT_READY(2)'); process.exit(2); }
  ok(guardToken() !== guard.token, '新一条命换了新的守卫令牌（旧令牌不再通用）');
  const got = await api(current, 'GET', `/api/chat/conversations/${convId}`);
  ok(got.status === 200, '重起后能取到那条会话');
  ok(JSON.stringify(got.j || {}).includes(marker), '关停前 200ms 写的那句原样读回（关停前先落盘·一个字没丢）');

  // graceful 空载：同样 ≤3s 退出，回执带 waitMs
  const g0 = Date.now();
  const gResp = await shutdownReq(current, { mode: 'graceful', waitMs: 600000 }, guardToken());
  const gBody = await gResp.json();
  ok(gResp.status === 200 && gBody.ok === true && gBody.mode === 'graceful', 'graceful 关停请求被受理');
  ok(gBody.running === 0 && gBody.waitMs === 600000, `graceful 回执报明「0 个作业在跑·最多等 ${gBody.waitMs}ms」`);
  const gTook = await waitExit(current, 8000);
  ok(gTook >= 0 && gTook <= 3000, `空载 graceful 退出耗时 ≤3s（实测 ${gTook}ms·绝不白等 10 分钟）`);
  ok(Date.now() - g0 < 8000, 'graceful 全程没有吊住调用方');

  // ── 第三条命：一键重启走同一条流程，退出码必须是 71（T11 专属码；0 会让监督器不再拉起＝一键重启变一键停机）──
  current = startBackend(await freePort());
  if (!await waitReady(current)) { console.error('SERVER_NOT_READY(3)'); process.exit(2); }
  const marker2 = '重启前最后一句-' + Math.random().toString(16).slice(2);
  const beforeRestartWrite = await api(current, 'GET', `/api/chat/conversations/${convId}`);
  ok(beforeRestartWrite.status === 200 && Number.isSafeInteger(beforeRestartWrite.j?.revision), '重启前读取当前 revision 成功');
  const put2 = await api(current, 'PUT', `/api/chat/conversations/${convId}`, {
    id: convId,
    title: '重启落盘验收',
    updatedAt: Date.now(),
    messages: [{ role: 'user', content: marker2 }],
  }, { 'If-Match': String(beforeRestartWrite.j?.revision) });
  ok(put2.status === 200, '重启前 PUT 会话成功');
  // 看护不在时，一键重启会先把监督器拉起来。这里摆一把活着的锁，不让它真起（起了没人收，一直留在后台）
  writeFileSync(path.join(appData, 'supervisor.lock'), JSON.stringify({ pid: process.pid, heartbeatAt: Date.now(), launcher: 'test' }));
  const restart = await api(current, 'POST', '/api/chat/system/restart-backend', {});
  ok(restart.status === 200 && restart.j?.ok === true, `一键重启被受理：${JSON.stringify(restart.j)}`);
  ok(typeof restart.j?.running === 'number', '一键重启回执如实报「几个作业在跑」');
  const rTook = await waitExit(current, 12000);
  ok(rTook >= 0, '一键重启后进程确实退出了');
  // T11：由 1 改专属码 71——1 与 Windows 强杀（事件循环卡死）撞码，监督器分不清是谁；
  //   71 让它一眼认出「用户自己按的重启」：现场照归档留证，但绝不当异常告警去打扰人。
  ok(current.code === 71, `一键重启的退出码必须是 71（实测 ${current.code}）——0 会让监督器不再拉起＝一键重启变一键停机`);

  // ── 第四条命：重启前那句也要一个字不丢 ────────────────────────────────────────────
  current = startBackend(await freePort());
  if (!await waitReady(current)) { console.error('SERVER_NOT_READY(4)'); process.exit(2); }
  const got2 = await api(current, 'GET', `/api/chat/conversations/${convId}`);
  ok(JSON.stringify(got2.j || {}).includes(marker2), '一键重启前写的那句原样读回（重启也不丢最后一次持久化）');
  try { current.proc.kill(); } catch { /* ignore */ }

  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
  await teardown();
  process.exit(0);
} catch (e) {
  console.error('环境失败：', e);
  await teardown();
  process.exit(2);
}
