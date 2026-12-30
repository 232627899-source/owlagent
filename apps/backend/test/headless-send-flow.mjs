// T52 发送链无头真跑验收（2026-09-03）：隔离实例 + 桩模型（SSE 秒回）+ 真点发送 → 断言
//   ①桩捕获到主链请求 ②回复正文渲染进消息流 ③第二轮照常（发送→流式→落库链全程真跑）。
//   供 T52 拆分（ChatComposer/ChatThread 等子组件化）前后各跑一次对照——发送行为零差异的硬证据。
//   与 e2e-minimal-mode 的差别：桩对**所有** /chat/completions 都抓（不依赖 coding_plan 字样），更稳。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { artifactsDir } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, openSync, closeSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, ms = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const captured = [];
const questions = ['第一问：链路通吗', '第二问：再发一次', '第三问：服务端先交付时仍只留一条回复'];
function received(index, question) {
  const last = captured[index] && JSON.parse(captured[index]).messages?.at(-1);
  return last?.role === 'user' && typeof last.content === 'string' && last.content.endsWith(question);
}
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
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    // 后台也会调用同一接口。非流式请求可能先于用户的下一轮提问到达，按协议分别回答。
    if (JSON.parse(body).stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'aux', object: 'chat.completion', choices: [
        { index: 0, message: { role: 'assistant', content: '发送检查' }, finish_reason: 'stop' },
      ] }));
      return;
    }
    captured.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseChunk({ role: 'assistant', content: '发送链验收桩回答：收到，链路通畅。' }, null));
    res.write(sseChunk({}, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-sendflow-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-sendflow-'));
  const evidenceRoot = artifactsDir('headless-send-flow');
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  console.log('[send-flow] 启动隔离后端');
  const bootOut = path.join(dataRoot, 'backend-boot.out');
  const bootFd = openSync(bootOut, 'w');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' },
    stdio: ['ignore', bootFd, bootFd],
  });
  closeSync(bootFd);
  let serverExit = null;
  let serverError = '';
  server.on('exit', (code, signal) => {
    serverExit = { code, signal, at: new Date().toISOString() };
  });
  server.on('error', (error) => { serverError = String(error); });
  // 收尾走共用件（_smoke-teardown.mjs）：exit 兜底只按 pid 发信号、绝不碰 ChildProcess 句柄
  // （libuv 拆台时刻碰句柄＝uv 断言 0xC0000409，五支客户冒烟 9/05 栽过）；正常路径 waitKill 等真退出再删目录。
  registerSmokeCleanup(server, dataRoot);
  const teardown = async () => {
    await waitKill(server);
    try { mock.close(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  const keepEvidence = (testExitCode) => {
    try {
      if (existsSync(bootOut)) copyFileSync(bootOut, path.join(evidenceRoot, 'backend-boot.out'));
      writeFileSync(path.join(evidenceRoot, 'backend-exit.json'), JSON.stringify({
        testExitCode, backendPid: server.pid, backendExit: serverExit, backendError: serverError,
        dataRoot, recordedAt: new Date().toISOString(),
      }, null, 2), 'utf8');
      console.log('[send-flow] 隔离后端输出与退出记录：' + evidenceRoot);
    } catch (e) { console.log('[send-flow] 现场留存不完整：' + String(e)); }
  };

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); keepEvidence(2); await teardown(); process.exit(2); }
    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 无体 */ }
      return { status: r.status, j };
    };
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头发送链桩', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] });
    const pid = pr.j?.provider?.id;
    if (!pid) { console.error('PROVIDER_SETUP_FAILED', JSON.stringify(pr.j).slice(0, 200)); keepEvidence(2); await teardown(); process.exit(2); }
    await api('POST', '/api/models/default', { providerId: pid, model: 'test-model' });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => { fail++; fails.push('pageerror: ' + String(e).slice(0, 120)); console.log('  [pageerror]', String(e).slice(0, 200)); });
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.composer-input', { timeout: 60000 });
    await page.waitForTimeout(1500);
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(600); }

    // ① 首屏输入框：Enter 发送
    const n0 = captured.length;
    await page.locator('.composer-input').first().fill(questions[0]);
    await page.locator('.composer-input').first().press('Enter');
    let t0 = Date.now();
    while (captured.length === n0 && Date.now() - t0 < 20000) await page.waitForTimeout(200);
    ok(captured.length === n0 + 1 && received(n0, questions[0]), '① Enter 发送 → 桩捕获到主链请求');
    // ② 回复渲染进消息流
    await page.locator('text=发送链验收桩回答').first().waitFor({ timeout: 45000 }).then(() => ok(true, '② 桩回复正文渲染进消息流')).catch(() => ok(false, '② 桩回复正文渲染进消息流'));
    await page.waitForTimeout(800);
    ok(await page.locator('.msg').count() >= 2, '② 用户+助手两条消息在场');

    // ③ 第二轮：进入对话态后（底栏输入框）再发一问——发送/流式/落库全链二连
    const n1 = captured.length;
    await page.locator('.composer-input').last().fill(questions[1]);
    await page.locator('.composer-dock .send').click().catch(async () => { await page.locator('.composer-input').last().press('Enter'); });
    t0 = Date.now();
    // 请求抵达不等于浏览器已画出回复。两件事共用原来的 20 秒时限。
    const answers = page.locator('.msg.assistant').filter({ hasText: '发送链验收桩回答' });
    while (Date.now() - t0 < 20000 && (captured.length === n1 || await answers.count() < 2)) await page.waitForTimeout(200);
    ok(captured.length === n1 + 1, '③ 对话态二连发送 → 桩再次捕获');
    const replies = await answers.count();
    ok(replies === 2, `③ 第二条回复渲染（共 ${replies} 条）`);
    ok(received(n1, questions[1]), '③ 后端收到的是本轮第二问');

    // ④ 刷新页面：对话自动恢复、消息仍在（持久化链）
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    const after = await page.locator('.msg').count();
    ok(after === 4, `④ 刷新后两轮一问一答都在（${after} 条）`);

    // ⑤ 服务端先交付、浏览器稍后才收到作业号：空占位不能与同一轮回合拆成两条回复。
    const readServerMessages = async () => {
      const r = await fetch(BASE + '/api/chat/conversations', { headers: { Authorization: `Bearer ${TOKEN}` } });
      const data = await r.json();
      return data.conversations?.[0]?.messages || [];
    };
    const serverBefore = await readServerMessages();
    ok(serverBefore.filter((m) => m.role === 'user').length === 2, '⑤ 前两轮提问在服务端完整保留');
    const usersBefore = await page.locator('.msg.user').count();
    const assistantsBefore = await page.locator('.msg.assistant').count();
    await page.evaluate(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        if (String(input) === '/api/chat' && (init?.method || 'GET') === 'POST') await new Promise((r) => setTimeout(r, 4000));
        return response;
      };
    });
    const n2 = captured.length;
    await page.locator('.composer-input').last().fill(questions[2]);
    await page.locator('.composer-dock .send').click().catch(async () => { await page.locator('.composer-input').last().press('Enter'); });
    t0 = Date.now();
    while (captured.length === n2 && Date.now() - t0 < 20000) await page.waitForTimeout(200);
    ok(captured.length === n2 + 1 && received(n2, questions[2]), '⑤ 服务端已交付而浏览器延迟接收作业号，原命令只调用一次');
    await page.locator('text=发送链验收桩回答').nth(assistantsBefore).waitFor({ timeout: 45000 });
    await page.waitForTimeout(1200);
    const usersNow = await page.locator('.msg.user').count();
    const assistantsNow = await page.locator('.msg.assistant').count();
    ok(usersNow === usersBefore + 1 && assistantsNow === assistantsBefore + 1, `⑤ 同轮回合不拆卡：用户 ${usersBefore}→${usersNow}，助手 ${assistantsBefore}→${assistantsNow}`);
    await page.screenshot({ path: path.join(evidenceRoot, 'send-flow-first-response-race.png'), fullPage: true });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    const usersAfterReload = await page.locator('.msg.user').count();
    const assistantsAfterReload = await page.locator('.msg.assistant').count();
    ok(usersAfterReload === usersNow && assistantsAfterReload === assistantsNow, `⑥ 刷新前后消息一致：用户 ${usersAfterReload} 条，助手 ${assistantsAfterReload} 条`);
    const serverAfter = await readServerMessages();
    ok(captured.length === questions.length && questions.every((q, i) => received(i, q)),
      '⑥ 刷新后核对三轮流式请求的内容和顺序，每一问只发一次');
    ok(serverAfter.filter((m) => m.role === 'user').length === usersNow && serverAfter.filter((m) => m.role === 'assistant').length === assistantsNow, '⑥ 服务端消息数量与页面一致');

    console.log(`\n结果：${pass} 过 / ${fail} 败`);
    if (fail) console.log('失败项：', fails.join(' | '));
    keepEvidence(fail ? 1 : 0);
    process.exit(fail ? 1 : 0);
  } catch (e) {
    console.error('环境失败：', e);
    keepEvidence(2);
    await teardown();
    process.exit(2);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await teardown();
  }
}

main();
