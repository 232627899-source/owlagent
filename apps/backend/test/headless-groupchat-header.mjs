// 群聊房间顶栏·五宽不压字不撑屏（2026-09-18·隔离实例 + 桩模型 + 无头 Chrome·进 e2e 并行门禁）。
//
// 为什么单独有这一支：三宽响应式体检（headless-responsive-audit）只开到面板那一层、只出报告不拦，
//   量不到房间里的顶栏——修之前 390 宽时「清空记录」就压在「1 个 AI · 0 人」上，长房间名把右侧按钮挤出屏外，
//   点了清空确认更是整行撑出去，那支体检照样 0 违规。本脚本进到一个长名字的房间里量：
//   ① 桌面 1280 / 横屏 568 / 手机 390、360、320 五个宽度，平常与「确认清空」两个状态，页面与顶栏都不横向溢出；
//   ② 顶栏每个看得见的控件都在屏内、两两不重叠；房间名完整显示；
//   ③ 手机上只留左上「←」一个关闭入口（读屏仍念「返回」），窄屏成员和操作在第二排；桌面上「← 返回」与右上 ✕ 照旧都在；
//   ④ 确认清空那一排（提示 + 确认清空 + 取消）三样都看得见；整页无报错；
//   ⑤ 底部输入框的提示字一行放得下、不被截掉（2026-09-18：完整那句在手机上会折成两三行被截半截）——手机上用短提示，电脑上照旧完整那句。
// 跑法：先 `npm run build`（前后端 dist），再 `node test/headless-groupchat-header.mjs`。
//   退出码：全过 0，有失败 1，环境起不来 2。绝不碰 8787、绝不碰 ~/.owlagent 真实数据。
// T152 隔离守卫必须是第一条 import（本脚本自起后端、自足·自动放行）；顺带取 freePort 与 artifactsDir（截图落临时目录）。
import { freePort, artifactsDir } from './_iso-guard.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const LONG_NAME = '华东区第三季度经营复盘与下季度重点工作讨论组';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const ok = (c, l) => { if (c) { pass++; console.log('  PASS', l); } else { fail++; console.log('  FAIL', l); } };

// 桩模型：成员回复只要一句话（本脚本只量界面，不考模型）
const mock = http.createServer((req, res) => {
  if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); return; }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body); } catch { /* 坏体按空处理 */ }
    const t = '好的，我先说说我的看法。';
    if (j.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const c of [{ delta: { role: 'assistant', content: t }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, ...c }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }] }));
  });
});

/** 量一次顶栏：每个看得见的控件的框、互相重叠的对、出屏的控件、几行（按垂直中线聚类）。 */
async function measure(page) {
  return page.evaluate(() => {
    const vis = (el) => !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
    const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
    const top = document.querySelector('.gr-top');
    const title = document.querySelector('.gr-title');
    const named = [
      ['返回', document.querySelector('.gr-back')],
      ['房间名', title],
      ['成员数', document.querySelector('.gr-members')],
      ...[...document.querySelectorAll('.gr-top-actions > *')].map((el) => [el.textContent.trim() || el.getAttribute('aria-label') || el.className, el]),
    ].filter(([, el]) => vis(el)).map(([n, el]) => ({ n, ...box(el) }));
    const overlaps = [];
    for (let i = 0; i < named.length; i++) {
      for (let k = i + 1; k < named.length; k++) {
        const a = named[i];
        const b = named[k];
        if (a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5) overlaps.push(`${a.n}×${b.n}`);
      }
    }
    const centers = named.map((x) => (x.t + x.b) / 2).sort((a, b) => a - b);
    return {
      docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      topOverflow: top.scrollWidth > top.clientWidth + 1,
      outOfView: named.filter((x) => x.l < -0.5 || x.r > window.innerWidth + 0.5).map((x) => x.n),
      overlaps,
      titleEllipsized: title.scrollWidth > title.clientWidth + 1,
      titleClipped: title.scrollHeight > title.clientHeight + 1,
      titleTip: title.getAttribute('title'),
      xVisible: vis(document.querySelector('.gr-x')),
      backTextVisible: vis(document.querySelector('.gr-back-text')),
      backAria: document.querySelector('.gr-back')?.getAttribute('aria-label'),
      rows: centers.reduce((acc, c, i) => acc + (i > 0 && c - centers[i - 1] > 12 ? 1 : 0), centers.length ? 1 : 0),
      names: named.map((x) => x.n),
    };
  });
}

async function main() {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    console.error('✖ 没有 playwright，环境问题（不当失败判）');
    process.exit(2);
  }
  const mockPort = await freePort();
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-grhead-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-group-header-'));
  const appData = path.join(dataRoot, 'app');
  mkdirSync(appData, { recursive: true });
  mkdirSync(path.join(dataRoot, 'agent'), { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: path.join(dataRoot, 'agent'), OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0' },
    stdio: 'ignore',
  });
  registerSmokeCleanup([server], [dataRoot]);
  const teardown = (code) => { try { mock.close(); } catch { /* ignore */ } return finishSmoke(code, [server], [dataRoot]); };

  const api = async (m, p, b) => {
    const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: b ? JSON.stringify(b) : undefined });
    let j = null;
    try { j = await r.json(); } catch { /* 无体 */ }
    return j;
  };
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(BASE + '/api/models/state', { headers: { Authorization: `Bearer ${TOKEN}` } }); if (r.status === 200) break; } catch { /* 未起 */ }
    if (Date.now() - t0 > 60000) { console.error('SERVER_NOT_READY'); return teardown(2); }
    await sleep(300);
  }

  let browser;
  const errs = [];
  const shots = artifactsDir('headless-groupchat-header');
  try {
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '桩模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['test-model'] });
    await api('POST', '/api/models/default', { providerId: pr?.provider?.id, model: 'test-model' });
    const per = await api('POST', '/api/personas', { name: '顾问甲', prompt: '你是经营顾问。' });
    await api('POST', '/api/personas/deactivate', {});
    const room = (await api('POST', '/api/groupchat', { name: LONG_NAME }))?.room;
    ok(!!room?.id, '建好一个长名字的房间');
    await api('POST', `/api/groupchat/${room?.id}/ai-members`, { profileId: per?.persona?.id, name: '顾问甲' });
    await api('POST', `/api/groupchat/${room?.id}/messages`, { text: '大家好' });
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      if (((await api('GET', `/api/groupchat/${room?.id}/messages`))?.messages || []).some((m) => m.sender?.kind === 'ai')) break;
    }

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 200)); });
    await page.addInitScript((t) => { localStorage.setItem('owlagent.token', t); localStorage.setItem('owlagent.tourDone', '1'); localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count()) { await skip.first().click(); await sleep(500); }
    await page.keyboard.press('ControlOrMeta+k');
    await page.locator('.cp-input').first().fill('工作组');
    await page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: '工作组' }) }).first().click();
    await page.locator('button.mini.ok', { hasText: '进入群聊' }).first().click();
    await page.locator('.gr-top').first().waitFor({ timeout: 15000 });
    await sleep(800);

    for (const [w, h] of [[1280, 900], [568, 320], [390, 844], [360, 740], [320, 540]]) {
      console.log(`\n【${w} 宽】`);
      await page.setViewportSize({ width: w, height: h });
      await sleep(600);
      const m = await measure(page);
      ok(!m.docOverflow && !m.topOverflow, `${w}：页面与顶栏都没有横向溢出`);
      ok(m.outOfView.length === 0, `${w}：顶栏每个控件都在屏内（${m.outOfView.join('、') || '全在'}）`);
      ok(m.overlaps.length === 0, `${w}：顶栏控件互不重叠（${m.overlaps.join('、') || '无重叠'}）`);
      ok(!m.titleEllipsized && !m.titleClipped && m.titleTip === LONG_NAME, `${w}：房间名可以换行，完整显示`);
      if (w <= 640) {
        ok(!m.xVisible && !m.backTextVisible && m.backAria === '返回', `${w}：手机上只留「←」一个关闭入口（读屏仍念「返回」）`);
        ok(m.rows === (w <= 480 ? 2 : 1), `${w}：窄屏成员和操作在第二排（${m.rows} 行）`);
      } else {
        ok(m.xVisible && m.backTextVisible, `${w}：桌面上「← 返回」与右上 ✕ 照旧都在`);
      }
      await page.screenshot({ path: path.join(shots, `group-header-${w}.png`) });
      const ph = await page.evaluate(() => {
        const t = document.querySelector('.gr-input-box');
        if (!(t instanceof HTMLTextAreaElement)) return null;
        const placeholder = t.getAttribute('placeholder') || '';
        const prev = t.value;
        t.value = placeholder; // 拿提示字本身量一下：放不放得进这一行高的输入框
        const fits = t.scrollHeight <= t.clientHeight + 1;
        t.value = prev;
        return { placeholder, fits };
      });
      ok(!!ph && ph.fits, `${w}：输入框的提示字一行放得下，不被截掉（${ph?.placeholder || '（没找到输入框）'}）`);
      if (w <= 640) ok(!!ph && !/Enter 发送/.test(ph.placeholder), `${w}：手机上用短提示（不提键盘回车）`);
      else ok(!!ph && /Enter 发送，Shift\+Enter 换行/.test(ph.placeholder), `${w}：电脑上照旧是完整提示`);
      await page.locator('.gr-top-actions button', { hasText: '清空记录' }).first().click();
      await sleep(400);
      const c = await measure(page);
      ok(!c.docOverflow && !c.topOverflow && c.outOfView.length === 0, `${w}·确认清空：不溢出、控件都在屏内（${c.outOfView.join('、') || '全在'}）`);
      ok(c.overlaps.length === 0, `${w}·确认清空：互不重叠（${c.overlaps.join('、') || '无重叠'}）`);
      ok(c.names.some((n) => /清空全部记录/.test(n)) && c.names.includes('确认清空') && c.names.includes('取消'), `${w}·确认清空：提示 + 确认 + 取消都看得见（${c.names.join(' / ')}）`);
      await page.screenshot({ path: path.join(shots, `group-header-${w}-confirm.png`) });
      await page.locator('.gr-top-actions button', { hasText: '取消' }).first().click();
      await sleep(300);
    }
    ok(errs.length === 0, `整页无报错（${errs.join(' | ') || '无'}）`);
    console.log(`  截图：${shots}`);
  } catch (e) {
    console.error('E2E_ERROR', e);
    fail++;
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
  }
  console.log(`\n${fail ? '✖' : '✓'} ${pass}/${pass + fail}`);
  return teardown(fail ? 1 : 0);
}

main();
