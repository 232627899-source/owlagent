// 云端版：看图凭证跟着登录走 + 「退出登录」真能退出·无头真跑验收（2026-09-17）
//
// 背景（用户真机：云端普通用户有时看不到自己发的 / 生成的图，管理员代登却看得见）：
//   页面上的图片由浏览器直接按地址去取、带不了登录令牌，服务端靠一枚「看图 cookie」认人；这枚 cookie 此前只在密码登录那一刻发、
//   固定 7 天过期，登录状态却边用边续——满 7 天后页面照常能用，图片全部 401。界面上也根本没有「退出登录」让人重新登录一次。
// 验什么：
//   ① 复现「登录还在、看图 cookie 已经没了」的浏览器（令牌在、cookie 空）→ 打开网页后自己对话里的图照常显示（服务端顺手补回 cookie）；
//   ② 设置的账号与权限里有「退出登录」→ 点了、确认 → 回到登录页、本地登录态清掉、旧令牌在服务端作废（401）、看图 cookie 也清掉；
//   另：属主闸不放松——另一个普通账号拿自己的 cookie 仍看不了这张图（403）。
// 环境：隔离的云端模式实例（OWLAGENT_PUBLIC_MODE=1·临时数据根·空闲端口）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-cloud-image-cookie.mjs`。
import { freePort, artifactsDir } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const COOKIE = 'oa_media_sess';

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/bootstrap/state'); if (r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-cloudimg-'));
  const appData = path.join(dataRoot, 'app');
  mkdirSync(appData, { recursive: true });
  mkdirSync(path.join(dataRoot, 'agent'), { recursive: true });
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: path.join(dataRoot, 'agent'),
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '1', OWLAGENT_AUTOSTART_MM: '0' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); return finishSmoke(2, [server], [dataRoot]); }
    const post = (p, body, token) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const login = async (username, password) => (await (await post('/api/auth/login', { username, password })).json()).token || '';

    // 管理员（首登用初始密码、先改密）→ 建两个普通用户
    const initFile = path.join(appData, 'initial-admin-password.txt');
    if (!existsSync(initFile)) throw new Error('夹具失效：云端模式没写出初始密码文件');
    const initPwd = (readFileSync(initFile, 'utf8').match(/：(\S+)/) || [])[1] || '';
    const tAdmin0 = await login('admin', initPwd);
    await fetch(`${BASE}/api/users/admin`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tAdmin0}` }, body: JSON.stringify({ password: 'Admin#Cloud2026' }) });
    const tAdmin = await login('admin', 'Admin#Cloud2026');
    for (const u of ['alice', 'bob']) {
      const r = await post('/api/users', { username: u, password: 'User#Cloud2026', role: 'user', roleIds: [] }, tAdmin);
      if (r.status !== 200) throw new Error('夹具失效：建用户 ' + u + ' 失败 ' + r.status);
    }
    const tAlice = await login('alice', 'User#Cloud2026');
    const tBob = await login('bob', 'User#Cloud2026');
    if (!tAlice || !tBob) throw new Error('夹具失效：普通用户登录失败');

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    // 现编一张真能显示的 PNG（浏览器画布出图）→ 以 alice 身份上传，挂进她的一条对话
    const scratch = await browser.newPage();
    await scratch.goto('about:blank');
    const dataUrl = await scratch.evaluate(() => { const c = document.createElement('canvas'); c.width = 320; c.height = 200; const x = c.getContext('2d'); x.fillStyle = '#36c'; x.fillRect(0, 0, 320, 200); x.fillStyle = '#fff'; x.fillRect(40, 40, 120, 80); return c.toDataURL('image/png'); });
    await scratch.close();
    const up = await (await post('/api/media/upload', { dataUrl }, tAlice)).json();
    if (!up.url) throw new Error('夹具失效：上传图片没拿到地址');
    const now = Date.now();
    const convId = 'cloud-img-conv';
    const stored = await fetch(`${BASE}/api/chat/conversations/${convId}`, { method: 'PUT', headers: { 'If-Match': '"0"', 'Content-Type': 'application/json', Authorization: `Bearer ${tAlice}` },
      body: JSON.stringify({ id: convId, title: '云端看图', updatedAt: now, messages: [
        { role: 'user', content: '画一张图', at: now - 5000 },
        { role: 'assistant', content: '图来了', images: [up.url], at: now - 4000 },
      ] }) });
    if (!stored.ok) throw new Error('夹具对话创建失败 ' + stored.status + ' ' + (await stored.text()).slice(0, 140));
    const bobSees = await fetch(BASE + up.url, { headers: { Cookie: `${COOKIE}=${tBob}` } });
    ok(bobSees.status === 403, `属主闸不放松：bob 拿自己的 cookie 看 alice 的图仍被拒（${bobSees.status}）`);

    // ══ ① 登录还在、看图 cookie 已经没了（满 7 天被浏览器丢掉的样子）══
    console.log('\n【①】登录还在、看图 cookie 没了 → 打开网页后图照常显示');
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => {
      if (!window.sessionStorage.getItem('e2e-seeded')) { // 只在首次载入种令牌（退出登录后整页重载，别再种回去）
        window.localStorage.setItem('owlagent.token', t);
        window.localStorage.setItem('owlagent.tourDone', '1');
        window.sessionStorage.setItem('e2e-seeded', '1');
      }
    }, tAlice);
    ok((await ctx.cookies()).every((c) => c.name !== COOKIE), '起点：浏览器里没有看图 cookie（复现「满 7 天后」）');
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.locator('.workspace-trigger, .cs-item, .boot-retry, .login, button.skip').first().waitFor({ timeout: 15000 });
    const skip = page.getByRole('button', { name: '稍后设置', exact: true });
    if (await skip.isVisible()) {
      await skip.click();
      await page.waitForURL(url => !url.hash.includes('/setup'));
    }
    const item = page.locator('.cs-item[data-id="' + convId + '"]');
    await item.click({ timeout: 15000 });
    let loaded = false;
    for (let k = 0; k < 20 && !loaded; k++) {
      await sleep(300);
      loaded = await page.evaluate(() => [...document.querySelectorAll('.msg.assistant .img-card img')].some((im) => im.complete && im.naturalWidth > 0));
    }
    ok(loaded, '自己对话里的图照常显示（不再「登录着却看不到图」）');
    ok((await ctx.cookies()).some((c) => c.name === COOKIE && c.value === tAlice && c.httpOnly), '看图 cookie 已自动补回（仍是 httpOnly）');

    // ══ ② 设置的账号与权限里的「退出登录」══
    console.log('\n【②】设置的账号与权限里的「退出登录」');
    await page.locator('.workspace-trigger').click();
    await page.locator('.gear-btn').click();
    await page.locator('.category[data-page=accounts]').click();
    const logoutItem = page.locator('.cp-logout', { hasText: '退出登录' });
    await logoutItem.first().waitFor({ timeout: 4000 }).catch(() => {});
    ok(await logoutItem.count() === 1, '云端版设置的账号与权限里有「退出登录」');
    await page.screenshot({ path: path.join(artifactsDir('headless-cloud-image-cookie'), 'tools-logout.png'), fullPage: false });
    if (await logoutItem.count() === 1) {
      page.once('dialog', (d) => { void d.accept(); });
      await logoutItem.first().click();
      await page.waitForURL(/#\/login/, { timeout: 15000 }).catch(() => {});
      await sleep(1500);
      ok(await page.locator('.login input[autocomplete="username"]').count() === 1, '退出后回到登录页');
      ok(!(await page.evaluate(() => window.localStorage.getItem('owlagent.token'))), '本地登录态已清掉');
      const me = await fetch(BASE + '/api/auth/me', { headers: { Authorization: `Bearer ${tAlice}` } });
      ok(me.status === 401, `旧令牌在服务端已作废（/api/auth/me → ${me.status}）`);
      ok((await ctx.cookies()).every((c) => c.name !== COOKIE), '看图 cookie 也清掉了');
    }
    const shot = path.join(artifactsDir('headless-cloud-image-cookie'), 'cloud-logout-proof.png');
    await page.screenshot({ path: shot, fullPage: false });
    console.log('  现场截图：' + shot);
    await ctx.close();
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
