// 对话工作台上的步数看得清（2026-09-26 本机自检 F-18：「3/11」一个字符一行，看着像「3 / 1 1」）·无头真跑验收。
//   那时步数写在首页右侧的竖条上。界面改版后没有竖条了（具体哪天换的没有留下记录）：宽屏时工作台停靠在右侧，收起后顶栏留一个「工作台」按钮，
//   步数写在面板「当前任务」那一行。要守的还是同一件事：几步做完、一共几步，一眼看清，不拆行、不出框。
//
// 验什么：隔离实例里一条回复带 11 步计划（做完 3 步）——
//   ① 步数写成「3 / 11 步完成」，已完成在前、总步数在后，数字横着写成一行；
//   ② 步数在任务卡里面、不撑出去；③「工作台」按钮的字也是一行；④ 进度条报的是「已完成步骤 3，共 11」，读屏也听得到。
//   宽屏停靠和窄屏抽屉两种摆法都量。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-wb-badge.mjs`；OWL_PROOF_PNG＝把工作台截图存到这里（两种宽度各一张）。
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

const PLAN = Array.from({ length: 11 }, (_, i) => ({ text: `第 ${i + 1} 步`, status: i < 3 ? 'done' : 'pending' }));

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
  const TOKEN = 'e2e-wbbadge-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-wbbadge-'));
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
    const api = async (m, p, b) => (await fetch(BASE + p, { method: m, headers: auth, body: b ? JSON.stringify(b) : undefined })).json().catch(() => ({}));
    const pr = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '无头桩', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'fake', models: ['chat-x'] });
    if (!pr?.provider?.id) throw new Error('夹具失效：服务商没配上');
    await api('POST', '/api/models/default', { providerId: pr.provider.id, model: 'chat-x' });
    const CONV = 'conv-wbbadge-1';
    const t0 = Date.now() - 60_000;
    await api('PUT', `/api/chat/conversations/${CONV}`, { id: CONV, title: '工作台步数验收', updatedAt: Date.now(),
      messages: [{ role: 'user', content: '按计划做一份方案', at: t0 }, { role: 'assistant', content: '正在按计划做。', at: t0 + 5000, codingPlan: PLAN }] });

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 950 } })).newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.tourDone', '1'); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    const sk = page.locator('button.skip:has-text("稍后设置")');
    if (await sk.count() > 0) { await sk.first().click(); await sleep(600); }
    const item = page.locator(`.cs-item[data-id="${CONV}"]`);
    if (await item.count() === 0) { const h = page.locator('.cs-handle'); if (await h.count() > 0) { await h.first().click(); await sleep(400); } }
    await item.first().waitFor({ timeout: 15000 });
    await item.first().click();
    const panel = page.locator('#session-details');
    const entry = page.locator('.show-workbench');
    // 量文字真正占的行：一行字只有一个行框
    const lineCount = (locator) => locator.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top + r.height / 2))).size;
    });
    for (const [name, width] of [['宽屏停靠', 1400], ['窄屏抽屉', 390]]) {
      await page.setViewportSize({ width, height: 950 });
      await sleep(400);
      if (await panel.count()) await panel.locator('.wb-close').click();
      await entry.waitFor({ timeout: 15000 });
      const entryText = (await entry.innerText()).trim();
      ok(entryText === '工作台' && (await lineCount(entry)) === 1, `${name}：入口按钮的「工作台」写成一行（实际「${entryText}」）`);
      await entry.click();
      await panel.waitFor({ timeout: 15000 });
      await sleep(400); // 等抽屉滑到位再量

      const meter = panel.locator('.task-box .meter');
      const text = (await meter.innerText()).replace(/\s+/g, ' ').trim();
      ok(text === '3 / 11 步完成', `${name}：已完成在前、总步数在后（实际「${text}」）`);
      const [mBox, boxBox, pBox] = [await meter.boundingBox(), await panel.locator('.task-box').boundingBox(), await panel.boundingBox()];
      const fontPx = parseFloat(await meter.evaluate((el) => getComputedStyle(el).fontSize)) || 11;
      const horizontal = (await meter.evaluate((el) => getComputedStyle(el).writingMode)) === 'horizontal-tb';
      ok(horizontal && (await lineCount(meter)) === 1 && mBox.width > fontPx * 5, `${name}：步数横着写成一行（高 ${Math.round(mBox.height)}px、宽 ${Math.round(mBox.width)}px，字号 ${fontPx}px）`);
      ok(mBox.x >= boxBox.x - 0.5 && mBox.x + mBox.width <= boxBox.x + boxBox.width + 0.5 && pBox.x + pBox.width <= width + 0.5, `${name}：步数在任务卡里面、不撑出去`);
      const bar = panel.locator('.task-box progress');
      const told = await bar.evaluate((el) => `${el.getAttribute('aria-label')} ${el.value}/${el.max}`);
      ok(told === '已完成步骤 3/11', `${name}：进度条有完整说法（「${told}」）`);
      ok((await panel.locator('.wb-step').count()) === 11 && (await panel.locator('.wb-step.done').count()) === 3, `${name}：下面列出全部 11 步，打勾的正好 3 步`);
      if (process.env.OWL_PROOF_PNG) await panel.screenshot({ path: process.env.OWL_PROOF_PNG.replace(/\.png$/, `-${width}.png`) });
    }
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
