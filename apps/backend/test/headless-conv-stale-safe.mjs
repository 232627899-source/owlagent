// 对话正文「没取到 / 本机那份是旧的」绝不冒充全文·无头真跑验收（2026-09-25）
//
// 背景（T55 懒加载后的三条漏网路径·都会把服务端历史冲掉）：
//   ① 另一台设备上接着聊过（服务端比本机缓存新）：写本机缓存时把旧正文拼上了服务端的新版本号——
//      点开拿旧正文当最新，接着说一句，服务端新增的消息就被冲掉；
//   ② 换电脑 / 换浏览器首次打开：启动时的图片对账上报为空、服务端回全部对话的图，给没打开过的对话造出「只有图」的正文；
//   ③ 点开时服务端这一下没取到（重启 / 网络抖）：界面当成空对话，接着说一句，推上去的正文只有这一句。
// 验什么：
//   ① 本机缓存里放一份旧版 X（2 条）、服务端是新版（4 条）→ 打开应用后缓存不被标成新版本；点开看到的是服务端新版；接着发一句 → 服务端历史全在；
//   ② 全新浏览器（无缓存）、服务端给 Y 记过一张生成图 → 打开应用后 Y 在本机缓存里没有被造出「只有图」的正文；点开是完整六条；
//   ③ 点 Z 时服务端取正文失败 → 有明确提示；这时发送被拦下、输入框内容还在、服务端 Z 一条不少、没推过不全的正文；
//      服务端恢复后再发 → 在完整历史后面接着写（能力一点不少）。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 本地假模型服务 + 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-conv-stale-safe.mjs`。
import { freePort } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import http from 'node:http';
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

const msgs = (tag, n = 4) => Array.from({ length: n }, (_, i) => (i % 2 === 0
  ? { role: 'user', content: `${tag} 的第${i / 2 + 1}个问题`, at: i + 1 }
  : { role: 'assistant', content: `${tag} 的第${(i + 1) / 2}条回答`, at: i + 1 }));

// 本地假模型：所有 /chat/completions 都回一句固定的话（让「发送」真能跑通）
function sseChunk(delta, finish) {
  return `data: ${JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}
const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    return;
  }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return; }
  req.on('data', () => {});
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseChunk({ role: 'assistant', content: '收到，接着这条对话往下说。' }, null));
    res.write(sseChunk({}, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function waitReady(base, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-convstale-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-convstale-'));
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
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); try { mock.close(); } catch { /* ignore */ } return finishSmoke(2, [server], [dataRoot]); }
    const auth = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
    const api = (m, p, b) => fetch(BASE + p, { method: m, headers: auth, body: b ? JSON.stringify(b) : undefined });
    const serverConv = async (id) => ((await (await api('GET', `/api/chat/conversations/${id}`)).json().catch(() => ({}))).conversation || null);
    const put = (c) => api('PUT', `/api/chat/conversations/${c.id}`, c);
    const pr = await (await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] })).json().catch(() => ({}));
    const pid = pr?.provider?.id;
    if (!pid) throw new Error('夹具失效：假模型服务商没配上');
    await api('POST', '/api/models/default', { providerId: pid, model: 'test-model' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const openPage = async () => {
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
      await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
      return { ctx, page };
    };
    const enter = async (page) => {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await sleep(2500);
      const sk = page.locator('button.skip:has-text("跳过")');
      if (await sk.count() > 0) { await sk.first().click(); await sleep(600); }
      await page.locator('.cs-item').first().waitFor({ timeout: 15000 });
      await sleep(2000); // 启动那一串（加载列表 → 图片对账 → 写本机缓存）落定
    };
    const openItem = async (page, id) => {
      const item = page.locator(`.cs-item[data-id="${id}"]`);
      if (await item.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
      await item.first().waitFor({ timeout: 8000 });
      await item.first().click();
      await sleep(1500);
    };
    // 读本机缓存里某条对话（没有缓存键 / 没有这条 → null）
    const cachedConv = (page, id) => page.evaluate(async (cid) => {
      const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const db = await req(indexedDB.open('owlagent', 3));
      const keys = await req(db.transaction('kv', 'readonly').objectStore('kv').getAllKeys());
      const key = keys.find((k) => String(k).startsWith('owlagent-conv:'));
      const arr = key ? (await req(db.transaction('kv', 'readonly').objectStore('kv').get(key))) || [] : [];
      db.close();
      return arr.find((c) => c && c.id === cid) || null;
    }, id);
    const waitServer = async (id, cond, ms = 20000) => {
      const t0 = Date.now();
      for (;;) {
        const c = await serverConv(id);
        if (cond(c)) return c;
        if (Date.now() - t0 > ms) return c;
        await sleep(400);
      }
    };
    const send = async (page, text) => {
      const box = page.locator('.composer-input').last();
      await box.fill(text);
      await box.press('Enter');
    };

    // ══ ① 另一台设备上接着聊过：本机缓存是旧版 ══
    console.log('\n【①】本机缓存比服务端旧（另一台设备上接着聊过）');
    const now = Date.now();
    const vOld = now - 120000, vNew = now - 60000;
    await put({ id: 'conv-x', title: '多设备 X', updatedAt: vNew, messages: [...msgs('X', 2), { role: 'user', content: '另一台设备上的第二问', at: 3 }, { role: 'assistant', content: '另一台设备上的第二答', at: 4 }] });
    const { ctx: ctx1, page: page1 } = await openPage();
    await enter(page1);
    // 本机缓存里放一份旧版 X（2 条、旧版本号）——就是「这台设备上次看它时」的样子
    const seeded = await page1.evaluate(async (x) => {
      const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const db = await req(indexedDB.open('owlagent', 3));
      const keys = await req(db.transaction('kv', 'readonly').objectStore('kv').getAllKeys());
      const key = keys.find((k) => String(k).startsWith('owlagent-conv:'));
      if (!key) { db.close(); return false; }
      const arr = (await req(db.transaction('kv', 'readonly').objectStore('kv').get(key))) || [];
      const next = arr.filter((c) => c && c.id !== x.id).concat([x]);
      await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(next, key); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
      db.close();
      return true;
    }, { id: 'conv-x', title: '多设备 X', updatedAt: vOld, renamed: false, pinned: false, messages: msgs('X', 2) });
    if (!seeded) throw new Error('夹具失效：找不到本机对话缓存');
    await enter(page1); // 重新打开应用（就是「第二天在这台设备上打开」）
    const cx = await cachedConv(page1, 'conv-x');
    ok(!(cx && cx.updatedAt === vNew && Array.isArray(cx.messages) && cx.messages.length === 2), `① 本机缓存里的旧正文没被标成服务端的新版本号（缓存：版本${cx?.updatedAt === vNew ? '新' : '旧'}·${Array.isArray(cx?.messages) ? cx.messages.length + ' 条' : '无正文'}）`);
    await openItem(page1, 'conv-x');
    ok(await page1.locator('text=另一台设备上的第二问').count() > 0, '① 点开看到的是服务端新版（有另一台设备上的第二问）');
    await send(page1, '① 在这台设备上接着说');
    const x2 = await waitServer('conv-x', (c) => (c?.messages || []).length >= 6);
    const xs = (x2?.messages || []).map((m) => m.content);
    ok(xs.includes('另一台设备上的第二问') && xs.includes('X 的第1个问题') && xs.includes('① 在这台设备上接着说'), `① 接着发一句后，服务端历史全在、新话接在后面（${xs.length} 条）`);
    await ctx1.close();

    // ══ ② 换电脑首次打开：图片对账不给没打开过的对话造正文 ══
    console.log('\n【②】换电脑 / 换浏览器首次打开');
    await put({ id: 'conv-y', title: '海报 Y', updatedAt: now - 30000, messages: msgs('Y', 6) });
    await api('POST', '/api/chat/outputs', { convs: { 'conv-y': [{ url: '/api/media/e2e/poster-y.png', at: 4 }] } });
    const { ctx: ctx2, page: page2 } = await openPage();
    await enter(page2);
    const cy = await cachedConv(page2, 'conv-y');
    ok(!(Array.isArray(cy?.messages) && cy.messages.length < 6), `② 没打开过的 Y 没被造出「只有图」的正文（缓存：${Array.isArray(cy?.messages) ? cy.messages.length + ' 条' : '只有目录'}）`);
    await openItem(page2, 'conv-y');
    ok(await page2.locator('text=Y 的第2个问题').count() > 0, '② 点开 Y 是完整历史（有中间那句「Y 的第2个问题」）');
    await ctx2.close();

    // ══ ③ 点开时服务端没取到正文 ══
    console.log('\n【③】点开时服务端取正文失败');
    await put({ id: 'conv-z', title: '合同 Z', updatedAt: now - 20000, messages: msgs('Z') });
    const { ctx: ctx3, page: page3 } = await openPage();
    const zPuts = [];
    page3.on('request', (r) => {
      if (r.method() === 'PUT' && /\/api\/chat\/conversations\/conv-z$/.test(r.url())) {
        try { zPuts.push((JSON.parse(r.postData() || '{}').messages || null)); } catch { zPuts.push(null); }
      }
    });
    const zRoute = '**/api/chat/conversations/conv-z';
    await page3.route(zRoute, (route) => (route.request().method() === 'GET'
      ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"服务暂时不可用"}' })
      : route.continue()));
    await enter(page3);
    await openItem(page3, 'conv-z');
    const t1 = (await page3.locator('.toast').allInnerTexts()).join(' ');
    ok(/这会儿没取到/.test(t1), `③ 点开取不到时有明确提示（${t1.slice(0, 40)}）`);
    await send(page3, '③ 在这里接着说');
    await sleep(1500);
    const t2 = (await page3.locator('.toast').allInnerTexts()).join(' ');
    ok(/为免把原有记录冲掉先没发/.test(t2), `③ 取不到全文时发送被拦下并说明原因（${t2.slice(0, 40)}）`);
    ok((await page3.locator('.composer-input').last().inputValue()) === '③ 在这里接着说', '③ 输入框里的话还在（没丢）');
    const z1 = await serverConv('conv-z');
    ok((z1?.messages || []).length === 4, `③ 服务端 Z 的 4 条一条不少（实际 ${(z1?.messages || []).length} 条）`);
    ok(!zPuts.some((m) => Array.isArray(m) && m.length < 4), `③ 从没推过比服务端少的正文（Z 的推送 ${zPuts.length} 次）`);
    await page3.unroute(zRoute); // 服务端恢复
    await page3.locator('.composer-input').last().press('Enter');
    const z2 = await waitServer('conv-z', (c) => (c?.messages || []).length >= 6);
    const zs = (z2?.messages || []).map((m) => m.content);
    ok(zs.includes('Z 的第1个问题') && zs.includes('③ 在这里接着说'), `③ 服务端恢复后再发：在完整历史后面接着写（${zs.length} 条）`);
    await ctx3.close();
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try { mock.close(); } catch { /* ignore */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
