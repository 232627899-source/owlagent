// 「依据来源」里记忆的时效小标签真显示出来·普通对话与外部通道记录页对齐（2026-09-25）·无头真跑验收
//
// 背景：后端 2026-09-21 起给记忆来源带上时效小标签（「一事一议·某事」「有效到某天」），界面也会画——但对话流解析、存会话、
//   外部通道记录三处都把它丢了，小标签从没显示过；外部通道记录页还把内部相关度分数露给用户、联网来源点不开，和普通对话不一样。
// 验什么：隔离实例里一条普通对话 + 一条外部通道记录都带着「记忆（带小标签）+ 联网（带标题）+ 知识库（带分数）」三条来源——
//   ① 普通对话展开「依据来源」：看得见小标签、联网来源是能点开的标题链接；
//   ② 外部通道记录页展开「依据来源」：同样看得见小标签、联网来源是标题链接，**不再露出分数**。
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌）+ 无头 Chrome，绝不碰 8787 与真实数据。
// 跑法：先 `npm run build`（前端 dist + 后端 dist），再 `node test/headless-sources-note.mjs`。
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

const SOURCES = [
  { source: 'mem', ref: '张总报价按含税算', score: 9999, note: '一事一议·张总报价' },
  { source: 'web', ref: 'https://www.gov.cn/zhengce/1.htm', title: '政策原文' },
  { source: 'kb-own', ref: '销售手册', score: 0.83 },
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
  const TOKEN = 'e2e-srcnote-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-srcnote-'));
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
    // ① 普通对话：一条带三种来源的回复
    const CONV = 'conv-srcnote-1';
    const t0 = Date.now() - 60_000;
    await api('PUT', `/api/chat/conversations/${CONV}`, { id: CONV, title: '张总报价', updatedAt: Date.now(),
      messages: [{ role: 'user', content: '张总那单怎么报价', at: t0 }, { role: 'assistant', content: '按含税报。', at: t0 + 5000, sources: SOURCES }] });
    const got = await api('GET', `/api/chat/conversations/${CONV}`);
    const srv = (got?.conversation?.messages || got?.messages || [])[1]?.sources || [];
    ok(srv[0]?.note === '一事一议·张总报价', '服务端存下的会话里小标签还在（存会话那一环）');
    // ② 外部通道：建一条通道、记录里一条带同样三种来源的回复
    const cr = await api('POST', '/api/channels', { platform: 'dingtalk', name: '验收钉钉通道', credentials: { client_id: 'x', client_secret: 'y' } });
    const ch = cr.channel || cr;
    if (!ch?.id) throw new Error('夹具失效：通道没建上');
    const now = Date.now();
    writeFileSync(path.join(appData, 'channel-messages.json'), JSON.stringify({ users: { admin: { channels: { [ch.id]: [
      { id: 'in-1', direction: 'in', text: '张总那单怎么报价', ts: now - 5000 },
      { id: 'out-1', direction: 'out', text: '按含税报。', ts: now - 4000, envelope: { sources: SOURCES } },
    ] } } } }), 'utf8');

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
    await page.locator('.src-head').first().waitFor({ timeout: 15000 });
    await page.locator('.src-head').first().click();
    await page.locator('.src-body').first().waitFor({ timeout: 5000 });
    // 2026-10-19（审查 P1-3）：记忆不再混进「依据来源」的计数与检索分组里——单独折叠成一行「🧠 已加载 N 条长期记忆」。
    //   小标签仍在，只是要展开那一行才看得到（信息没丢，层级更准：记忆不是本轮检索到的证据）。
    const memFold = page.locator('.src-mem summary', { hasText: '长期记忆' }).first();
    ok((await memFold.count()) === 1, '普通对话：记忆单独折叠成一行（不再混进依据来源计数）');
    if (await memFold.count()) { await memFold.click(); await sleep(300); }
    const body = await page.locator('.src-panel').first().innerText();
    ok(body.includes('一事一议·张总报价'), '普通对话：展开记忆后看得见时效小标签');
    ok((await page.locator('.src-body a.src-link', { hasText: '政策原文' }).count()) === 1, '普通对话：联网来源是能点开的标题链接');
    if (process.env.OWL_PROOF_PNG) await page.screenshot({ path: process.env.OWL_PROOF_PNG.replace(/\.png$/, '-chat.png') });

    await page.locator('.cs-channels').first().click({ timeout: 15000 });
    // 通道记录和普通对话一样，引用来源与长期记忆各折一行，平时收起，点开才看得到明细
    const fold = (name) => page.locator('.cr-source-groups details', { has: page.locator('summary', { hasText: name }) }).first();
    await fold('引用来源').waitFor({ timeout: 20000 });
    const heads = (await page.locator('.cr-source-groups').first().locator('summary').allInnerTexts()).map((t) => t.trim());
    ok(JSON.stringify(heads) === JSON.stringify(['引用来源 · 2', '长期记忆 · 1']), `外部通道记录：记忆单独折叠成一行，不混进来源计数（实际 ${heads.join(' | ')}）`);
    for (const name of ['引用来源', '长期记忆']) await fold(name).locator('summary').click();
    await fold('长期记忆').locator('.cr-src-body').waitFor({ timeout: 5000 });
    const cbody = await page.locator('.cr-source-groups').first().innerText();
    ok(cbody.includes('一事一议·张总报价'), '外部通道记录：看得见记忆的时效小标签');
    ok((await page.locator('.cr-src-body a.cr-src-link', { hasText: '政策原文' }).count()) === 1, '外部通道记录：联网来源是能点开的标题链接');
    ok(!cbody.includes('0.83'), '外部通道记录：不再露出内部相关度分数（与普通对话一致）');
    if (process.env.OWL_PROOF_PNG) await page.screenshot({ path: process.env.OWL_PROOF_PNG.replace(/\.png$/, '-channel.png') });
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
