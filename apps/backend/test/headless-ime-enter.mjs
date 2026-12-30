// 中文输入法「回车上屏」不再误提交·无头真跑验收（2026-09-17）
//
// 背景：用拼音输入法时，回车是「把正在拼的字（或字母）上屏」，不是提交。浏览器给的事件顺序是：
//   keydown（isComposing=true·keyCode 229；Windows 上 key 报 "Process"、macOS 上报 "Enter"）→ compositionend
//   → keyup（key=Enter·keyCode 13·isComposing=false——两个平台都一样）。
//   所以「松开回车才提交」（@keyup.enter）的输入框，哪怕套了输入法守卫也拦不住——keyup 那一下已经不算「正在拼字」（Windows 真机就踩这条）；
//   「按下回车就提交」又没守卫的，在 macOS 上上屏那一下就提交了。正确写法只有一种：按下回车时判断，正在拼字就交给输入法。
//   下面发的是更严的 macOS 式三连（keydown 也报 Enter），一次把两种坏法都兜住。
// 这里挑三处有代表性的真点真验（其余同一写法）：
//   ① 方案选择卡「或自己写一句要怎么做」：上屏的回车不提交这一步；正常回车照常提交（卡片落定成「自定义：…」）；
//   ② 侧栏对话改名：上屏的回车不结束改名；正常回车照常改好（服务端标题跟着变）；
//   ③ 命令面板：打拼音字母搜命令（如 moxing）时上屏的回车不执行命令；正常回车照常执行。
// 每处都按上面那个真实顺序把三个事件依次发给输入框，再断言「没有提交」；之后再真按一次回车，断言「照常提交」（守卫不误伤）。
//
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-ime-enter.mjs`。
import { freePort, artifactsDir } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

/** 按浏览器真实顺序发「输入法回车上屏」三连：keydown(拼字中·229) → compositionend → keyup(Enter·13·已不算拼字)。 */
async function imeCommitEnter(locator) {
  await locator.evaluate((el) => {
    const down = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true });
    Object.defineProperty(down, 'keyCode', { get: () => 229 });
    el.dispatchEvent(down);
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '', bubbles: true }));
    const up = new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', isComposing: false, bubbles: true, cancelable: true });
    Object.defineProperty(up, 'keyCode', { get: () => 13 });
    el.dispatchEvent(up);
  });
  await sleep(600);
}

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-imeenter-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-imeenter-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); return finishSmoke(2, [server], [dataRoot]); }
    const auth = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
    const api = (m, p, b) => fetch(BASE + p, { method: m, headers: auth, body: b ? JSON.stringify(b) : undefined });

    // 种子：一条挂着「方案选择卡」（单步·还没选·倒计时 10 分钟，测试期间绝不会自己按推荐补齐）的回复
    const now = Date.now();
    const convId = 'ime-enter-conv';
    const items = [{ title: '方案一', detail: '先出一版简版' }, { title: '方案二', detail: '一步做全' }];
    await api('PUT', `/api/chat/conversations/${convId}`, { id: convId, title: '输入法验收', updatedAt: now, messages: [
      { role: 'user', content: '帮我规划一下', at: now - 5000 },
      { role: 'assistant', content: '有两种做法，你选一个：', at: now - 4000,
        plans: { question: '选哪种做法？', items, recommended: 0,
          steps: [{ question: '选哪种做法？', items, recommended: 0, answer: '' }],
          current: 0, done: '', auto: false, at: now - 4000, timeoutMs: 600000, deadline: now + 600000 } },
    ] });
    const titleOf = async () => {
      const r = await (await api('GET', `/api/chat/conversations/${convId}`)).json().catch(() => ({}));
      return r?.conversation?.title || '';
    };

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.tourDone', '1');
    }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const skip = page.locator('button.skip:has-text("稍后设置")');
    if (await skip.count() > 0) { await skip.first().click(); await sleep(600); }
    const item = page.locator(`.cs-item[data-id="${convId}"]`);
    if (await item.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await item.first().click();
    await sleep(2000);

    // ══ ① 方案选择卡·自己写一句 ══
    console.log('\n【①】方案选择卡「或自己写一句要怎么做」');
    const custom = page.locator('.plans-card .plans-custom input').first();
    if (await custom.count() === 0) throw new Error('方案卡没渲染出来（夹具失效，下面的断言会空转）');
    await custom.fill('先做一版简版 OwlAgent');
    await imeCommitEnter(custom);
    const cardWaiting = await page.locator('.plans-card').count() === 1 && await page.locator('.plans-done').count() === 0;
    ok(cardWaiting, '① 输入法上屏的回车不提交这一步（卡片还在等选）');
    if (cardWaiting) {
      await custom.press('Enter');
      await sleep(800);
      const doneText = (await page.locator('.plans-done').first().textContent().catch(() => '')) || '';
      ok(doneText.includes('自定义') && doneText.includes('先做一版简版'), `① 正常回车照常提交（${doneText.replace(/\s+/g, ' ').slice(0, 40)}）`);
    } else {
      ok(false, '① 正常回车照常提交（这一步已被上屏的回车提前提交，无从验）');
    }

    // ══ ② 侧栏对话改名 ══
    console.log('\n【②】侧栏对话改名');
    const before = await titleOf();
    await item.first().hover();
    await item.first().locator('.cs-op[title="重命名"]').click();
    const rename = page.locator('.cs-rename').first();
    await rename.waitFor({ timeout: 4000 });
    await rename.fill('周报 OwlAgent');
    await imeCommitEnter(rename);
    const stillEditing = await page.locator('.cs-rename').count() === 1;
    ok(stillEditing && (await titleOf()) === before, '② 输入法上屏的回车不结束改名（输入框还在、标题没被改成半截）');
    if (stillEditing) {
      await rename.press('Enter');
      await sleep(800);
      ok(await page.locator('.cs-rename').count() === 0 && (await titleOf()) === '周报 OwlAgent', `② 正常回车照常改好（服务端标题：${await titleOf()}）`);
    } else {
      ok(false, '② 正常回车照常改好（改名已被上屏的回车提前结束，无从验）');
    }

    // ══ ③ 命令面板 ══
    console.log('\n【③】命令面板（打拼音字母搜命令）');
    await page.keyboard.press('ControlOrMeta+k');
    const cp = page.locator('.cp-input').first();
    await cp.waitFor({ timeout: 4000 });
    await cp.fill('moxing');
    await sleep(300);
    await imeCommitEnter(cp);
    const paletteOpen = await page.locator('.cp-input').count() === 1;
    ok(paletteOpen, '③ 输入法上屏的回车不执行命令（面板还开着）');
    if (paletteOpen) {
      await cp.press('Enter');
      await sleep(800);
      ok(await page.locator('.cp-input').count() === 0, '③ 正常回车照常执行（面板收起）');
    } else {
      ok(false, '③ 正常回车照常执行（命令已被上屏的回车提前执行，无从验）');
    }

    const shot = path.join(artifactsDir('headless-ime-enter'), 'ime-enter-proof.png');
    await page.screenshot({ path: shot, fullPage: false });
    console.log('  现场截图：' + shot);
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
