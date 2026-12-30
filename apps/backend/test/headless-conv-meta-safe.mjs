// 没打开过的对话，改名 / 置顶 / 旧缓存迁移都绝不清掉它在服务端的消息·无头真跑验收（2026-09-17）
//
// 背景（T55 懒加载后的漏网路径）：侧栏里没打开过的对话在内存里只有目录、没有消息体。服务端的约定是
//   「不带 messages 字段＝只改元数据（改名 / 置顶），原消息保留」「带空数组＝有意清空」——
//   而前端改名 / 置顶走的逐条推送、旧版全局缓存迁移走的整批覆盖，都把「没加载」序列化成了空数组：
//   服务端当成「有意清空」，这条对话在服务端的消息就没了。本机缓存里还留着全文、当场看不出来；
//   换电脑 / 换浏览器 / 清缓存后打开，才发现对话是空的（违「换机换浏览器清缓存都不丢」）。
// 验什么：
//   ① 只打开 A，不碰 B（全程没有取过 B 的消息）→ 侧栏给 B 改名 → 服务端 B 的消息原样都在、标题已改；
//   ② 再给 B 置顶 → 服务端 B 的消息仍原样都在、置顶已生效；
//   ③ 浏览器里留着老版本的全局缓存（有一条比服务端新的 C）→ 首次加载做迁移 → 服务端上没打开过的 S 消息原样都在、
//      C 的本地新内容照样补传到服务端（迁移本来要做的事不打折）；
//   ④ 自愈：旧版已经把服务端清空（同版本·0 条）、本机缓存还留着全文的对话 W → 打开应用时用本机全文补传回服务端。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-conv-meta-safe.mjs`。
import { freePort } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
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

const msgs = (tag) => [
  { role: 'user', content: `${tag} 的第一个问题`, at: 1 },
  { role: 'assistant', content: `${tag} 的第一条回答`, at: 2 },
  { role: 'user', content: `${tag} 的第二个问题`, at: 3 },
  { role: 'assistant', content: `${tag} 的第二条回答`, at: 4 },
];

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
  const TOKEN = 'e2e-convmeta-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-convmeta-'));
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
    const serverConv = async (id) => ((await (await api('GET', `/api/chat/conversations/${id}`)).json().catch(() => ({}))).conversation || null);
    const put = async (c) => {
      const r = await api('PUT', `/api/chat/conversations/${c.id}`, c);
      if (!r.ok) throw new Error(`夹具写入 ${c.id} 失败：HTTP ${r.status} ${await r.text()}`);
    };

    const now = Date.now();
    await put({ id: 'conv-a', title: '正在看的 A', updatedAt: now - 1000, messages: msgs('A') });
    await put({ id: 'conv-b', title: '没打开过的 B', updatedAt: now - 60000, messages: msgs('B') });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });

    // ══ ①② 侧栏改名 / 置顶一条没打开过的对话 ══
    console.log('\n【①②】侧栏改名 / 置顶没打开过的对话');
    const ctx1 = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page = await ctx1.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    let bBodyFetched = 0;
    page.on('request', (r) => { if (r.method() === 'GET' && /\/api\/chat\/conversations\/conv-b(\?|$)/.test(r.url())) bBodyFetched++; });
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const skip = page.locator('button.skip:has-text("稍后设置")');
    if (await skip.count() > 0) { await skip.first().click(); await sleep(600); }
    const itemB = page.locator('.cs-item[data-id="conv-b"]');
    if (await itemB.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await itemB.first().waitFor({ timeout: 8000 });
    if (bBodyFetched !== 0) throw new Error('夹具失效：B 的消息体已被取过（不再是「没打开过」的场景，下面的断言会空转）');

    await itemB.first().hover();
    await itemB.first().locator('.cs-op[title="重命名"]').click();
    const rename = page.locator('.cs-rename').first();
    await rename.waitFor({ timeout: 4000 });
    await rename.fill('B 改了个名');
    await rename.press('Enter');
    await sleep(1500);
    const b1 = await serverConv('conv-b');
    ok(b1?.title === 'B 改了个名', `① 服务端 B 的标题已改（${b1?.title}）`);
    ok((b1?.messages || []).length === 4 && b1.messages[3].content === 'B 的第二条回答', `① 服务端 B 的 4 条消息原样都在（实际 ${(b1?.messages || []).length} 条）`);

    await itemB.first().click({ button: 'right' }); // 置顶在右键操作菜单里
    const pinBtn = page.locator('.cs-ctx .cs-ctx-item', { hasText: '置顶' }).first();
    if (await pinBtn.count() === 0) throw new Error('找不到「置顶」菜单项（选择器与界面对不上，下面的断言会空转）');
    await pinBtn.click();
    await sleep(1500);
    const b2 = await serverConv('conv-b');
    ok(b2?.pinned === true, `② 服务端 B 已置顶（pinned=${b2?.pinned}）`);
    ok((b2?.messages || []).length === 4, `② 置顶后服务端 B 的 4 条消息仍原样都在（实际 ${(b2?.messages || []).length} 条）`);
    ok(bBodyFetched === 0, `①② 全程没打开过 B（取 B 消息体的请求 ${bBodyFetched} 次）——验的正是「没加载」那条路径`);
    await ctx1.close();

    // ══ ③ 老版本全局缓存迁移 ══
    console.log('\n【③】老版本全局缓存迁移');
    await put({ id: 'conv-s', title: '服务端上的 S', updatedAt: now - 30000, messages: msgs('S') });
    await put({ id: 'conv-c', title: '服务端旧版 C', updatedAt: now - 50000, messages: msgs('C 旧') });
    const legacy = [{ id: 'conv-c', title: '本地新版 C', updatedAt: now - 20000, messages: [...msgs('C 新'), { role: 'user', content: '本地多写的一句', at: 5 }] }];
    const ctx2 = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page2 = await ctx2.newPage();
    page2.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page2.addInitScript(([t, lg]) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.tourDone', '1');
      if (!window.localStorage.getItem('e2e-legacy-seeded')) { // 只在首次载入种一次（迁移完会清掉，别让刷新又种回去）
        window.localStorage.setItem('owlagent-conversations', lg);
        window.localStorage.setItem('e2e-legacy-seeded', '1');
      }
    }, [TOKEN, JSON.stringify(legacy)]);
    await page2.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const skip2 = page2.locator('button.skip:has-text("稍后设置")'); // 新环境没配模型会先出新手引导，跳过才进对话页（迁移在对话页加载时做）
    if (await skip2.count() > 0) { await skip2.first().click(); await sleep(600); }
    await page2.locator('.cs-item').first().waitFor({ timeout: 10000 });
    await sleep(2500);
    const s = await serverConv('conv-s');
    ok((s?.messages || []).length === 4 && s.messages[3].content === 'S 的第二条回答', `③ 迁移后服务端上没打开过的 S 消息原样都在（实际 ${(s?.messages || []).length} 条）`);
    const c = await serverConv('conv-c');
    ok((c?.messages || []).some((m) => m.content === '本地多写的一句') && c?.title === '本地新版 C', `③ 本地更新的 C 照样补传到服务端（${c?.title}·${(c?.messages || []).length} 条）`);
    const legacyLeft = await page2.evaluate(() => window.localStorage.getItem('owlagent-conversations'));
    ok(!legacyLeft, '③ 迁移完老版本全局缓存已清掉（不会每次打开都再迁一遍）');
    await ctx2.close();

    // ══ ④ 自愈：旧版已经被清空的对话，本机缓存还有全文 → 打开应用时补传回服务端 ══
    console.log('\n【④】旧版已被清空的对话自愈');
    const tw = now - 40000;
    // 直接复现旧版留下的终态；不能用新版「全文 → 空数组」制造，那代表明确删除并留下删除账。
    await put({ id: 'conv-w', title: '被清空过的 W', updatedAt: tw, messages: [] });
    const emptyW = await serverConv('conv-w');
    if (!emptyW || emptyW.messages.length !== 0 || Object.keys(emptyW.messageTombstones || {}).length !== 0) {
      throw new Error('夹具失效：「服务端 0 条」必须存在且没有新版删除账');
    }
    const ctx3 = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page3 = await ctx3.newPage();
    page3.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page3.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); }, TOKEN);
    const enter3 = async () => {
      await sleep(2500);
      const sk = page3.locator('button.skip:has-text("稍后设置")');
      if (await sk.count() > 0) { await sk.first().click(); await sleep(600); }
      await page3.locator('.cs-item').first().waitFor({ timeout: 10000 });
      await sleep(1500);
    };
    await page3.goto(BASE, { waitUntil: 'domcontentloaded' });
    await enter3();
    // 本机缓存里放上 W 的全文（与服务端同版本）——就是「旧版清空了服务端、本机缓存还留着全文」的样子
    const cacheKey = await page3.evaluate(async (w) => {
      const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const db = await req(indexedDB.open('owlagent', 3));
      const keys = await req(db.transaction('kv', 'readonly').objectStore('kv').getAllKeys());
      const key = keys.find((k) => String(k).startsWith('owlagent-conv:'));
      if (!key) { db.close(); return ''; }
      const arr = (await req(db.transaction('kv', 'readonly').objectStore('kv').get(key))) || [];
      const next = arr.filter((c) => c && c.id !== w.id).concat([w]);
      await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(next, key); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
      db.close();
      return String(key);
    }, { id: 'conv-w', title: '被清空过的 W', updatedAt: tw, renamed: false, pinned: false, messages: msgs('W') });
    if (!cacheKey) throw new Error('夹具失效：找不到本机对话缓存');
    await page3.reload({ waitUntil: 'domcontentloaded' });
    await enter3();
    await sleep(1500);
    const w = await serverConv('conv-w');
    ok((w?.messages || []).length === 4 && w.messages[3].content === 'W 的第二条回答', `④ 打开应用后，服务端 W 被本机全文补回（实际 ${(w?.messages || []).length} 条）`);
    await ctx3.close();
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
