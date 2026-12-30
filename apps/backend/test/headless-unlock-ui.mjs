// security-14 UI 真机验收（2026-09-12）：隔离实例 + 无头 Chrome 走完整链——
//   建一个普通账号 → 连续 8 次错密码把它锁了 → 管理员开「用户管理」看到「已锁定」徽标 → 点「解锁」→ 徽标消失 + 该账号当场能登录。
// 跑法：node test/_run-rpa-isolated.mjs headless-unlock-ui.mjs（隔离壳起好后端/前端 dist 与令牌，本脚本只管真点真验）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.OWL_UI_BASE;
const appData = process.env.OWLAGENT_APP_DATA;
const artifacts = process.env.OWL_TEST_ARTIFACTS || process.cwd();
const TOKEN = readFileSync(path.join(appData, '.token'), 'utf8').trim();
const fail = (msg) => { console.error('✖ ' + msg); process.exit(1); };
const ok = (msg) => console.log('✔ ' + msg);

const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

// ① 建普通账号 lockme（走真 API）
const cu = await fetch(`${BASE}/api/users`, {
  method: 'POST', headers: H,
  body: JSON.stringify({ username: 'lockme', password: 'lockme-pass-9', role: 'user' }),
});
if (!cu.ok) fail(`建账号失败 HTTP ${cu.status}`);
ok('普通账号 lockme 已建');

// ② 连续 8 次错密码 → 第 8 次后账号应在锁（真走登录路由的 LoginLock）
for (let i = 0; i < 8; i++) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'lockme', password: 'wrong-password' }),
  });
  if (i < 7 && r.status !== 401) fail(`第 ${i + 1} 次错密码应 401，实际 ${r.status}`);
  if (i === 7 && r.status !== 401 && r.status !== 423) fail(`第 8 次应 401/423，实际 ${r.status}`);
}
// 第 9 次必 423，且话术要报剩余分钟与解锁路径（X-14 同款诚实话术）
const locked = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'lockme', password: 'lockme-pass-9' }),
});
if (locked.status !== 423) fail(`锁定后再登录应 423，实际 ${locked.status}`);
const lockMsg = (await locked.json()).error || '';
if (!/约 \d+ 分钟后自动解锁/.test(lockMsg)) fail(`423 话术没报剩余分钟：${lockMsg}`);
if (!lockMsg.includes('用户管理')) fail(`423 话术没指解锁路径：${lockMsg}`);
ok(`账号已锁，423 话术如实：「${lockMsg}」`);

// ③ 管理员令牌开「用户管理」：徽标必须在
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.setItem('owlagent.rpa.tourDone', '1');
  }, TOKEN);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: 45000 });
  // 命令面板开「用户管理」
  await page.keyboard.press('ControlOrMeta+k');
  await page.locator('.cp-input').first().fill('用户管理');
  await page.locator('.cp-item', { hasText: '用户管理' }).first().click();
  const overlay = page.locator('.overlay').first();
  await overlay.waitFor({ state: 'visible', timeout: 30000 });
  const lockBadge = overlay.locator('.badge.lock', { hasText: '已锁定' });
  await lockBadge.waitFor({ state: 'visible', timeout: 30000 });
  const badgeText = await lockBadge.innerText();
  if (!/约剩 \d+ 分钟/.test(badgeText)) fail(`徽标没带剩余分钟：${badgeText}`);
  ok(`「用户管理」里 lockme 行出现徽标：「${badgeText.trim()}」`);
  await page.screenshot({ path: path.join(artifacts, 'unlock-badge.png') });

  // ④ 点该行「更多」→「解锁」→ 徽标消失（徽标的悬停说明要指对地方）
  const row = overlay.locator('.item', { hasText: 'lockme' }).first();
  const tip = (await lockBadge.getAttribute('title')) || '';
  if (!tip.includes('「更多」里的「解锁」')) fail(`徽标的说明没指对解锁按钮在哪：${tip}`);
  await row.locator('button.op', { hasText: '更多' }).click();
  await row.locator('button.op', { hasText: '解锁' }).click();
  await lockBadge.waitFor({ state: 'detached', timeout: 30000 });
  ok('点「解锁」后徽标消失');
  await page.screenshot({ path: path.join(artifacts, 'unlock-done.png') });
} finally {
  await browser.close();
}

// ⑤ 解锁后该账号当场能真登录（解锁不是只清了界面——LoginLock 真清了账）
const relogin = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'lockme', password: 'lockme-pass-9' }),
});
if (relogin.status !== 200) fail(`解锁后真登录应 200，实际 ${relogin.status}`);
ok('解锁后 lockme 用真密码登录成功（200）');

console.log('\nsecurity-14 UI 全链验收通过：锁 → 徽标 → 解锁 → 能登录。');
process.exit(0);
