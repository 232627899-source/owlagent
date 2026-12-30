// 会话日志里「模型调用」写成人话、看得出哪个工具最慢·无头真跑验收（2026-09-25·自检 F-22）
//
// 背景：会话日志原先把每次模型调用整段 JSON 摆出来，看不出这一步花在哪；报告要「每轮在哪一层最耗、哪个工具最慢」。
// 验什么：隔离实例里一条对话的日志带着一条模型调用记录（首字 / 共多久 / token / 固定说明字数 / 这之前跑的三个工具）——
//   从对话列表右键打开「会话日志」，那一条写成一行人话：各工具花了多久、没成的标出来、点名最慢的那个；绝不是整段 JSON。
//   一轮最后几件工具之后没再调模型（问了澄清问题）时引擎收尾补带的那条，另成一条「工具耗时」、同样写成人话。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-journal-tool-times.mjs`。
import { freePort } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const { journalName } = await import(pathToFileURL(path.join(BACKEND_ROOT, 'dist', 'core', 'strbits.js')).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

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
  const TOKEN = 'e2e-jtools-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-jtools-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(path.join(appData, 'journals'), { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const CONV = 'conv-jtools-1';
  const t0 = Date.now() - 60_000;
  const lines = [
    { ts: t0, seq: 1, kind: 'user_input', source: '用户输入', data: { text: '查一下行情再画张图' } },
    { ts: t0 + 5000, seq: 2, kind: 'model_call', source: '模型调用', data: {
      model: 'deepseek-chat', ttftMs: 820, totalMs: 4200, inTok: 12000, outTok: 350, cachedTok: 9000, sysChars: 18000, toolChars: 22000,
      tools: [{ name: 'web_fetch', ms: 3200, ok: true }, { name: 'make_image', ms: 41500, ok: true }, { name: 'read_file', ms: 90, ok: false }],
    } },
    // 这一轮最后几件工具之后没再调模型（问了澄清问题）：引擎收尾补带，日志里另成一条「工具耗时」
    { ts: t0 + 9000, seq: 3, kind: 'tool_times', source: '工具耗时', data: { tools: [{ name: 'make_video', ms: 95000, ok: true }, { name: 'clarify', ms: 5, ok: true }] } },
  ];
  // 日志文件按「账号 + 对话」取名（同名对话在不同账号之间不串），名字由产品自己的函数算
  writeFileSync(path.join(appData, 'journals', `${journalName('admin', CONV)}.ndjson`), lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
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
    const api = async (m, p, b) => (await fetch(BASE + p, { method: m, headers: auth, body: b ? JSON.stringify(b) : undefined })).json().catch(() => ({}));
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'fake', models: ['chat-x'] });
    if (!pr?.provider?.id) throw new Error('夹具失效：服务商没配上');
    await api('POST', '/api/models/default', { providerId: pr.provider.id, model: 'chat-x' });
    await api('PUT', `/api/chat/conversations/${CONV}`, { id: CONV, title: '查行情画图', updatedAt: Date.now(),
      messages: [{ role: 'user', content: '查一下行情再画张图', at: t0 }, { role: 'assistant', content: '好的，图画好了。', at: t0 + 50_000 }] });
    const j = await api('GET', `/api/chat/journal?convId=${CONV}`);
    if (!(j?.events || []).some((e) => e.kind === 'model_call')) throw new Error('夹具失效：日志文件没被读到');

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const sk = page.locator('button.skip:has-text("稍后设置")');
    if (await sk.count() > 0) { await sk.first().click(); await sleep(600); }
    const item = page.locator(`.cs-item[data-id="${CONV}"]`);
    if (await item.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await item.first().waitFor({ timeout: 15000 });
    await item.first().click({ button: 'right' });
    await sleep(500);
    const menu = page.locator('text=会话日志（按来源查看 / 分叉）').first();
    ok(await menu.count() > 0, '右键菜单里有「会话日志」');
    await menu.click();
    await page.locator('.ev').first().waitFor({ timeout: 15000 });
    await sleep(600);
    const body = await page.locator('.ev', { hasText: '模型调用' }).first().locator('.ev-body').innerText();
    for (const want of ['deepseek-chat', '首字 820 毫秒', '共 4.2 秒', '缓存命中 9000', 'web_fetch 3.2 秒', 'make_image 42 秒', 'read_file 90 毫秒（没成）', '最慢的是 make_image']) {
      ok(body.includes(want), `模型调用那一条写着「${want}」`);
    }
    ok(!body.trim().startsWith('{'), '不再是整段 JSON');
    // 2026-12-13 起查看器不再按种类配图标，每条改标来源（依据见 regression-storage.test.ts「P1批：会话日志补记最终正文与产物」）
    const kind = await page.locator('.ev', { hasText: '模型调用' }).first().locator('.ev-kind').innerText();
    ok(kind.trim() === '模型调用', `模型调用那条标着自己的来源（实际「${kind}」）`);
    const tail = page.locator('.ev', { hasText: '工具耗时' }).first();
    ok(await tail.count() > 0, '收尾补带的工具耗时另成一条');
    const tailBody = await tail.locator('.ev-body').innerText();
    ok(tailBody.includes('这一轮最后跑的工具：make_video 95 秒、clarify 5 毫秒——最慢的是 make_video'), `「工具耗时」那一条写成人话（实际：${tailBody.slice(0, 80)}）`);
    const tailKind = await tail.locator('.ev-kind').innerText();
    ok(tailKind.trim() === '工具耗时', `工具耗时那条标着自己的来源（实际「${tailKind}」）`);
    if (process.env.OWL_PROOF_PNG) await page.screenshot({ path: process.env.OWL_PROOF_PNG }); // 要看图时给个落点（缺省不留文件）
  } catch (e) {
    console.error('E2E_ERROR', e);
    fail++;
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) console.log('失败项：', fails.join(' | '));
  return finishSmoke(fail ? 1 : 0, [server], [dataRoot]);
}

main();
