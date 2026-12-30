// 云端版：一次发多张图 + 一份文档，模型真能收到·无头真跑验收（2026-09-23）
//
// 背景（用户云端真机）：发了 5 张图 + 1 份提示词文档，AI 两次都回「只收到提示词文本，没看到图1—图5，请补传」。
//   本机按云端条件（公开模式·普通用户·真网页界面）逐段查过：浏览器→后端→引擎→模型这条链一张不丢；
//   真凶是模型线路——有的中转站线路收到图不报错、图却被悄悄丢掉（实测 glm-5.3），模型只能叫用户重传。
//   引擎新增「看图自检」（visioncheck）：线路第一次带图先实测一次，收不到图就如实说明、绝不再让用户重传。
// 验什么：
//   ① 能看图的线路：5 张图 + md 一起发 → 模型收到的最后一条用户消息里 5 张图全是内联图、md 正文也在；
//   ② 第二轮只发 5 张图（不打字）→ 模型收到 10 张（上一轮 5 张从媒体库内联回来 + 本轮 5 张），没有一张是本机相对地址；
//   ③ 换成「收不到图」的线路（桩模型对自检回「看不到图片」）→ 引擎先发了一次自检；正式请求不再带图，
//      写给模型的说明里点明「图确实传了、不用重新上传、请换能看图的模型」；
//   ④ 每一轮浏览器只把新图转存一次（以前每张传两遍），推会话给服务端时绝不连原图推（以前一轮推 4 次、每次带全部原图）。
// 环境：隔离的云端模式实例（OWLAGENT_PUBLIC_MODE=1·临时数据根·空闲端口）+ 桩模型 + 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-cloud-multi-image.mjs`。
import { freePort, artifactsDir } from './_iso-guard.mjs'; // 必须是第一条 import：守卫是 import 即生效的副作用件
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MD_MARK = 'MD正文标记-JS-U0050';
const PROBE_ASK = '这张图片里有一个三位数'; // 引擎看图自检的问法（visioncheck._USER 开头）
const BLIND_MODEL = 'glm-5.3';

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

// 桩模型：记下每次请求里「每条用户消息带了几张图、是什么形态」+ 末条用户消息的文字；自检请求按线路回话。
const seen = [];
function sseChunk(delta, finish) {
  return `data: ${JSON.stringify({ id: 'cmpl-mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}
const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'tt-5.6-luna' }, { id: BLIND_MODEL }] })); return; }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) { res.writeHead(404); res.end(); return; }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 坏体按空处理 */ }
    const msgs = Array.isArray(j.messages) ? j.messages : [];
    const users = msgs.filter((m) => m.role === 'user');
    const kinds = users.map((m) => (Array.isArray(m.content) ? m.content : [])
      .filter((p) => p && p.type === 'image_url').map((p) => String(p.image_url?.url || ''))
      .map((u) => (u.startsWith('data:image/') ? 'data' : u.startsWith('/api/media') ? 'media' : 'other')));
    const last = users[users.length - 1];
    const lastText = !last ? '' : typeof last.content === 'string' ? last.content
      : (last.content || []).filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
    const probe = !j.stream && lastText.includes(PROBE_ASK);
    seen.push({ model: j.model, tools: Array.isArray(j.tools) ? j.tools.length : 0, probe, kinds, lastText });
    const text = probe ? (j.model === BLIND_MODEL ? '看不到图片' : '好的')
      : `桩回答：本次共收到 ${kinds.reduce((n, k) => n + k.length, 0)} 张图`;
    if (j.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sseChunk({ role: 'assistant', content: text }, null));
      res.write(sseChunk({}, 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
    }
  });
});

async function waitReady(base, ms = 90000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/bootstrap/state'); if (r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}

async function main() {
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-cloudmulti-'));
  const appData = path.join(dataRoot, 'app');
  mkdirSync(appData, { recursive: true });
  mkdirSync(path.join(dataRoot, 'agent'), { recursive: true });
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: path.join(dataRoot, 'agent'),
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '1', OWLAGENT_AUTOSTART_MM: '0',
      OWLAGENT_ALLOW_PRIVATE_ENDPOINTS: '1',
      OWLAGENT_VISION_CHECK: '1' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);
  const teardown = (code) => { try { mock.close(); } catch { /* ignore */ } return finishSmoke(code, [server], [dataRoot]); };

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); return teardown(2); }
    const post = (p, body, token) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const login = async (username, password) => (await (await post('/api/auth/login', { username, password })).json()).token || '';
    // 管理员（首登用初始密码、先改密）→ 建普通用户 alice → alice 自己配中转站（桩）
    const initFile = path.join(appData, 'initial-admin-password.txt');
    if (!existsSync(initFile)) throw new Error('夹具失效：云端模式没写出初始密码文件');
    const initPwd = (readFileSync(initFile, 'utf8').match(/：(\S+)/) || [])[1] || '';
    const tAdmin0 = await login('admin', initPwd);
    await fetch(`${BASE}/api/users/admin`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tAdmin0}` }, body: JSON.stringify({ password: 'Admin#Cloud2026' }) });
    const tAdmin = await login('admin', 'Admin#Cloud2026');
    const cu = await post('/api/users', { username: 'alice', password: 'User#Cloud2026', role: 'user', roleIds: [] }, tAdmin);
    if (cu.status !== 200) throw new Error('夹具失效：建用户失败 ' + cu.status);
    const tAlice = await login('alice', 'User#Cloud2026');
    if (!tAlice) throw new Error('夹具失效：普通用户登录失败');
    const pr = await (await post('/api/models/providers', { type: 'openai-compatible', name: '中转站', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['tt-5.6-luna', BLIND_MODEL] }, tAlice)).json();
    const pid = pr?.provider?.id;
    if (!pid) throw new Error('夹具失效：配模型失败 ' + JSON.stringify(pr).slice(0, 200));
    await post('/api/models/default', { providerId: pid, model: 'tt-5.6-luna' }, tAlice);

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    const net = []; // 浏览器发出的大件请求：转存图 / 推会话（推会话记下体里带没带原图）
    page.on('request', (rq) => {
      const u = rq.url().replace(BASE, '');
      if (rq.method() === 'POST' && u === '/api/media/upload') net.push({ kind: 'upload' });
      else if (rq.method() === 'PUT' && u.startsWith('/api/chat/conversations/')) net.push({ kind: 'put', inline: (rq.postData() || '').includes('data:image') });
    });
    await page.addInitScript((t) => {
      if (!window.sessionStorage.getItem('e2e-seeded')) {
        window.localStorage.setItem('owlagent.token', t);
        window.localStorage.setItem('owlagent.tourDone', '1');
        window.localStorage.setItem('owlagent.rpa.tourDone', '1');
        window.sessionStorage.setItem('e2e-seeded', '1');
      }
    }, tAlice);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.composer-input', { timeout: 60000 });
    await sleep(1500);
    const skip = page.locator('button.skip:has-text("稍后设置")');
    if (await skip.count() > 0) { await skip.first().click(); await sleep(600); }

    // 现编 5 张互不相同、真能解码的 PNG（浏览器画布出图），作为「用户选的文件」
    const pngs = await page.evaluate(() => [0, 1, 2, 3, 4].map((i) => {
      const c = document.createElement('canvas'); c.width = 240; c.height = 160;
      const x = c.getContext('2d');
      x.fillStyle = ['#c33', '#3a3', '#36c', '#e90', '#93c'][i]; x.fillRect(0, 0, 240, 160);
      x.fillStyle = '#fff'; x.font = 'bold 72px sans-serif'; x.fillText(String(i + 1), 90, 110);
      return c.toDataURL('image/png').split(',')[1];
    }));
    const imgFiles = pngs.map((b64, i) => ({ name: `图${i + 1}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') }));
    const mdFile = { name: 'JS-U0050-DLP-AI-Prompts.md', mimeType: 'text/markdown', buffer: Buffer.from(`# 提示词\n\n${MD_MARK}\n\n## 图1\n白底产品主图\n`, 'utf8') };

    const send = async (files, text) => {
      const n0 = seen.length;
      const k0 = net.length;
      await page.setInputFiles('input[type="file"][multiple]', files);
      for (let k = 0; k < 80; k++) { await sleep(150); if (await page.locator('.attach-strip .attach-thumb').count() >= files.length) break; }
      await page.locator('.composer-input').last().fill(text);
      await page.locator('.composer-input').last().press('Enter');
      const t0 = Date.now();
      while (!seen.slice(n0).some((e) => e.tools > 0) && Date.now() - t0 < 90000) await sleep(200);
      await page.locator('text=桩回答').last().waitFor({ timeout: 30000 }).catch(() => {});
      const nImg = files.filter((f) => f.mimeType.startsWith('image/')).length;
      const t1 = Date.now(); // 等这一轮的转存与推会话落定（转存在后台排队跑）
      while (Date.now() - t1 < 15000 && !(net.slice(k0).filter((x) => x.kind === 'upload').length >= nImg
        && net.slice(k0).some((x) => x.kind === 'put'))) await sleep(200);
      await sleep(1500);
      rounds.push({ nImg, net: net.slice(k0) });
      return seen.slice(n0);
    };
    const rounds = [];

    console.log('\n【①】能看图的线路：5 张图 + md 一起发');
    const r1 = await send([...imgFiles, mdFile], '帮我生成5张电商主图，图1-图3为产品实物，图4图5是参考视觉，根据文档中的提示词生成图片');
    const main1 = r1.find((e) => e.tools > 0);
    ok(!!main1, '模型收到了正式请求');
    const last1 = main1 ? main1.kinds[main1.kinds.length - 1] : [];
    ok(last1.length === 5 && last1.every((k) => k === 'data'), `最后一条用户消息带着 5 张内联图（实际 ${JSON.stringify(last1)}）`);
    ok(!!main1 && main1.lastText.includes(MD_MARK), 'md 正文也一起送到了模型');

    console.log('\n【②】第二轮只发 5 张图（不打字）');
    const r2 = await send(imgFiles, '');
    const main2 = r2.find((e) => e.tools > 0);
    const all2 = main2 ? main2.kinds.flat() : [];
    ok(all2.length === 10, `模型收到 10 张（上一轮 5 张 + 本轮 5 张；实际 ${all2.length}）`);
    ok(all2.length > 0 && all2.every((k) => k === 'data'), '历史图从媒体库内联回来了，没有一张是本机相对地址');
    ok(!!main2 && (main2.kinds[main2.kinds.length - 1] || []).length === 5, '本轮那条消息自己带着 5 张');

    console.log('\n【③】换成「收不到图」的线路（桩对自检回「看不到图片」）');
    // 在输入框旁边的模型选择器里换，和用户一样。绕开页面直接改服务端设置的话，页面会认出模型被别处改过，
    //   消息不发、先请用户核对（这是有意的保护），就验不到后面的看图自检了
    await page.locator('[data-testid="model-chip"]').click();
    await page.locator('[data-testid="model-menu"] button', { hasText: BLIND_MODEL }).first().click();
    await page.locator('[data-testid="model-chip"]', { hasText: BLIND_MODEL }).waitFor({ timeout: 10000 });
    await page.keyboard.press('Escape');
    const r3 = await send(imgFiles, '再看看这5张图');
    const probes = r3.filter((e) => e.probe && e.model === BLIND_MODEL);
    ok(probes.length >= 1, `引擎先对 ${BLIND_MODEL} 做了一次看图自检（${probes.length} 次）`);
    const main3 = r3.find((e) => e.tools > 0 && e.model === BLIND_MODEL);
    ok(!!main3 && main3.kinds.flat().length === 0, '确认收不到图后，正式请求不再带图（免得模型叫用户重传）');
    const t3 = main3 ? main3.lastText : '';
    ok(t3.includes('确实附带了 5 张图片') && t3.includes('不用重新上传') && t3.includes('换一个能看图的模型'),
      '写给模型的说明点明：图确实传了、不用重新上传、请换能看图的模型');
    ok(t3.includes('再看看这5张图'), '用户原话一字不少');

    console.log('\n【④】浏览器这边：新图只转存一次、推会话不带原图');
    rounds.forEach((r, i) => {
      const ups = r.net.filter((x) => x.kind === 'upload').length;
      const puts = r.net.filter((x) => x.kind === 'put');
      ok(ups === r.nImg, `第 ${i + 1} 轮：${r.nImg} 张新图各转存一次（实际 ${ups} 次）`);
      ok(puts.length >= 1 && puts.every((x) => !x.inline), `第 ${i + 1} 轮：推会话 ${puts.length} 次、没有一次连原图推`);
    });

    const shot = path.join(artifactsDir('headless-cloud-multi-image'), 'cloud-multi-image.png');
    await page.screenshot({ path: shot, fullPage: false });
    console.log('  截图：', shot);
  } catch (e) {
    fail++;
    fails.push('异常：' + String(e?.message || e).slice(0, 200));
    console.log('  FAIL 异常', e);
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
  }
  console.log(`\n结果：通过 ${pass} · 失败 ${fail}`);
  if (fail) console.log('失败项：\n  ' + fails.join('\n  '));
  return teardown(fail ? 1 : 0);
}
main();
