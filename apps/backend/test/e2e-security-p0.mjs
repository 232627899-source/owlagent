// P0 安全修复负向验收（黑盒报告 2026-08-16·BUG-16/17/18/19/30/33）：
// 隔离实例真打 HTTP——跨界/越权/路径逃逸一律确定性 fail-closed；合法操作照常（零 UX 回归）。
// 跑法：node test/e2e-security-p0.mjs（自起隔离后端，不碰 8787）。
import { freePort } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, writeFileSync as wf, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

// 空闲端口（原来写死 8894/8895）：这支在并行档里跑，残留实例占住那两个号就假红/假绿。
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'e2e-secp0-' + Math.random().toString(16).slice(2);
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'owl-secp0-'));
const appData = path.join(dataRoot, 'app');
mkdirSync(appData, { recursive: true });
writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

const child = spawn(process.execPath, ['dist/index.js'], {
  cwd: process.cwd(),
  env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: path.join(dataRoot, 'agent'), OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '' },
  stdio: 'ignore',
});
// 收尾登记册：第二段公开模式实例（child2）此前不在 teardown 里，中途退出会把它漏成孤儿进程、
// 占着临时端口不放。改成登记制——起一个登记一个，收尾一个不落。
const spawned = [child];
const teardown = (code) => {
  for (const c of spawned) { try { c.kill(); } catch { /* ignore */ } }
  try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：', fails.join(' / '));
  process.exit(code);
};

/** 等就绪：起来了回 true，24 秒还没起来回 false（照 e2e-autostart.mjs:47 的写法）。 */
async function waitReady(base, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

// 就绪失败必须当场收工：原来循环走完没有失败分支，后端根本没起来时后面每条断言都走「fetch 抛错」那条路，
// 归因全错（可能一片 PASS 也可能一片 FAIL，两种都不是真话）。退 2 ＝环境码，不冒充测试失败。
if (!await waitReady(BASE)) {
  console.error('✖ 隔离后端 24s 未就绪（dist/index.js 没构建？端口被占？）——本次未验，不是通过也不是失败');
  teardown(2);
}

const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: H, body: JSON.stringify(body) });

// ── BUG-16：steer 跨用户/路径逃逸 ──
{
  // 路径逃逸形态 jobId：绝不写文件
  const r = await post('/api/chat/steer', { jobId: '../../evil_probe', text: 'x' });
  const j = await r.json();
  ok(j.ok === false, 'steer 路径形态 jobId 被拒');
  ok(!existsSync(path.join(appData, 'evil_probe.jsonl')), '路径逃逸文件没落盘');
  // 合法形态但不存在的 jobId（非属主=无此作业）：ok:false 且不写
  const r2 = await post('/api/chat/steer', { jobId: 'abcdef123456', text: 'x' });
  const j2 = await r2.json();
  ok(j2.ok === false && j2.alive === false, 'steer 无此作业（非属主同形）拒写');
  ok(!existsSync(path.join(appData, 'steers', 'abcdef123456.jsonl')), '无属主作业不落 steer 文件');
}

// ── BUG-18：revert-file / file-diff 红线 ──
{
  const r = await post('/api/chat/revert-file', { backup: 'D:/x/覆盖前备份.txt', target: 'C:/Windows/System32/drivers/etc/hosts' });
  ok(r.status === 404 || r.status === 403, 'revert 目标系统目录被拒（备份不存在先 404 也算拦下）');
  // 造一个真备份文件，target 指系统目录 → 必须 403
  const bak = path.join(dataRoot, '测试.覆盖前备份.txt');
  wf(bak, 'backup content', 'utf8');
  const r2 = await post('/api/chat/revert-file', { backup: bak, target: 'C:/Windows/System32/owlagent-probe.txt' });
  ok(r2.status === 403, 'revert 写系统目录 403');
  ok(!existsSync('C:/Windows/System32/owlagent-probe.txt'), '系统目录没真被写');
  // 合法回退（数据根内）照常
  const tgt = path.join(dataRoot, '正常文件.txt');
  wf(tgt, 'new content', 'utf8');
  const r3 = await post('/api/chat/revert-file', { backup: bak, target: tgt });
  ok(r3.status === 200, '合法回退照常（UX 零回归）');
  // file-diff 读敏感文件被拒
  const envFile = path.join(dataRoot, '.env');
  wf(envFile, 'SECRET=1', 'utf8');
  const r4 = await fetch(`${BASE}/api/chat/file-diff?backup=${encodeURIComponent(bak)}&target=${encodeURIComponent(envFile)}`, { headers: H });
  ok(r4.status === 403, 'file-diff 读 .env 403');
}

// ── BUG-19：asset-preview 敏感名拒 + 根外正常图放行（本机文件全权口径） ──
{
  const img = path.join(dataRoot, 'normal.png');
  wf(img, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000000000000000', 'hex'), 'binary');
  const r1 = await fetch(`${BASE}/api/chat/asset-preview?path=${encodeURIComponent(img)}`, { headers: H });
  ok(r1.status === 200, '根外正常图片可预览（全权口径）');
  const keyImg = path.join(dataRoot, 'id_rsa.png');
  wf(keyImg, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000000000000000', 'hex'), 'binary');
  const r2 = await fetch(`${BASE}/api/chat/asset-preview?path=${encodeURIComponent(keyImg)}`, { headers: H });
  ok(r2.status === 403, '敏感名图片（id_rsa.png）403');
}

// ── BUG-30：媒体预处理属主边界 + 没处理完绝不删源（2026-08-20 复证补强：真文件攻击样本）──
{
  const filesRoot = path.join(appData, 'files'); // 隔离实例未设 OWLAGENT_FILES_ROOT → <appData>/files
  // ① 别人目录里**真实存在**的文件：必须 403（不是找不到的 400），且对方的文件一个字节都不能少
  const otherDir = path.join(filesRoot, '别人目录', 'video');
  mkdirSync(otherDir, { recursive: true });
  const otherFile = path.join(otherDir, 'x.mp4');
  wf(otherFile, Buffer.from('000000186674797069736f6d', 'hex')); // 几字节假 mp4 头即可（存在性攻击样本）
  const r0 = await post('/api/media/preprocess', { url: '/api/media/别人目录/video/x.mp4', type: 'video/mp4' });
  ok(r0.status === 403, '他人真实媒体文件预处理 403（属主边界·不是同形 400）');
  ok(existsSync(otherFile), '越权预处理没碰别人的源文件');
  // ② 自己的垃圾视频：预处理注定转不成（降级/失败），源文件必须留着等重试——绝不能「没抛错就删源」
  const ownDir = path.join(filesRoot, 'default', 'video');
  mkdirSync(ownDir, { recursive: true });
  const ownFile = path.join(ownDir, 'broken.mp4');
  wf(ownFile, Buffer.from('这不是真视频注定转写失败', 'utf8'));
  const r1 = await post('/api/media/preprocess', { url: '/api/media/default/video/broken.mp4', type: 'video/mp4' });
  await r1.text(); // 读干 SSE 流（末条 end 后服务端才收尾）
  ok(existsSync(ownFile), '预处理失败/降级后自己的源文件还在（没处理完绝不删源）');
}

// ── BUG-33：知识整理先验权再动手 ──
{
  const r = await post('/api/kb-compile/不存在的任务id/cancel', {});
  ok(r.status !== 500, 'cancel 不存在任务不炸（先验权同形拒）');
}

// ── T102：公开模式（云服务器）内置管理员首登强制改密 ──
//    另起一个**完全隔离**的实例（新数据根 / 新端口 / OWLAGENT_PUBLIC_MODE=1），上面那台一动不动、6 组断言零回归。
//    公开模式禁用静态令牌 → 必须真走一次登录：从初始密码文件里读出明文口令登录 → state.mustChangePassword===true
//    → PATCH 改密 → 再查为 false，且初始密码文件已被清除（明文门卡不再留在服务器上）。
{
  const PORT2 = await freePort();
  const BASE2 = `http://127.0.0.1:${PORT2}`;
  const dataRoot2 = mkdtempSync(path.join(os.tmpdir(), 'owl-secp0-pub-'));
  const appData2 = path.join(dataRoot2, 'app');
  mkdirSync(appData2, { recursive: true });
  const child2 = spawn(process.execPath, ['dist/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, OWLAGENT_APP_DATA: appData2, OWLAGENT_AGENT_DATA: path.join(dataRoot2, 'agent'), OWLAGENT_PORT: String(PORT2), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '1' },
    stdio: 'ignore',
  });
  spawned.push(child2); // 起一个登记一个：中途退出也不会把它漏成孤儿
  try {
    if (!await waitReady(BASE2)) {
      console.error('✖ 公开模式隔离实例 24s 未就绪——本次未验，不是通过也不是失败');
      teardown(2);
    }
    const initFile = path.join(appData2, 'initial-admin-password.txt');
    ok(existsSync(initFile), '公开模式首启写出初始密码文件');
    const pwd = (readFileSync(initFile, 'utf8').match(/：(\S+)/) || [])[1] || '';
    ok(!!pwd, '能从初始密码文件里读出明文初始口令');
    const login = await fetch(`${BASE2}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: pwd }),
    });
    const lj = await login.json();
    ok(login.status === 200 && !!lj.token, '公开模式用初始密码登录成功（静态令牌已禁用，只能真登录）');
    const H2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${lj.token}` };
    const s1 = await (await fetch(`${BASE2}/api/models/state`, { headers: H2 })).json();
    ok(s1.mustChangePassword === true, '公开模式 admin 首登须改密（mustChangePassword=true）');
    const pr = await fetch(`${BASE2}/api/users/admin`, { method: 'PATCH', headers: H2, body: JSON.stringify({ password: '新密码12345678' }) });
    ok(pr.status === 200, '改密请求 200');
    const s2 = await (await fetch(`${BASE2}/api/models/state`, { headers: H2 })).json();
    ok(s2.mustChangePassword === false, '改密后不再强制（mustChangePassword=false）');
    ok(!existsSync(initFile), '改密后初始密码文件已删除（明文门卡不再留在服务器上）');
  } finally {
    try { child2.kill(); } catch { /* ignore */ }
    try { rmSync(dataRoot2, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── T104：未登录公开入口体闸 + 按 IP 登录节流（真打）──
//    放在最后一段：这里会把 127.0.0.1 的登录令牌桶打空，之后再有别的用例打 /api/auth/login 会连带 429。
//    本机模式下 /api/auth/login 依然可达（createAuthRouter 无公开模式前置条件），故 429 验收在这台实例上成立。
{
  const big = JSON.stringify({ username: 'a', password: 'b', pad: 'x'.repeat(10 * 1024 * 1024) });
  const r413 = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
  ok(r413.status === 413, `未登录 10MB 登录体 → 413（实际 ${r413.status}）`);
  // 已登录大体照常：100MB 上限路由不受影响。挑 /api/chat/steer（本文件 BUG-16 段已在用）——
  // 传个不存在的合法形态 jobId，它只回 ok:false、什么都不写，拿来验“5MB 体不被 413”最干净。
  const okBig = await post('/api/chat/steer', { jobId: 'abcdef123456', text: 'x'.repeat(5 * 1024 * 1024) });
  ok(okBig.status !== 413, `已登录路由 5MB 体不被 413（实际 ${okBig.status}）`);
  // 同 IP 连打登录：超阈值必 429 且带 Retry-After（默认 60 次/分钟，循环 80 次必撞墙）
  let got429 = null;
  for (let i = 0; i < 80; i++) {
    const rr = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'nobody', password: 'wrong' }) });
    if (rr.status === 429) { got429 = rr; break; }
  }
  ok(!!got429, '同 IP 连打登录超阈值 → 429');
  ok(!!got429 && !!got429.headers.get('retry-after'), '429 必须带 Retry-After');
  // 已登录请求不经过 IP 限速：紧接着用静态令牌打受保护路由照常
  const after = await fetch(BASE + '/api/models/state', { headers: H });
  ok(after.status !== 429, `已登录请求不受 IP 限速影响（实际 ${after.status}）`);
}

teardown(fail ? 1 : 0);
