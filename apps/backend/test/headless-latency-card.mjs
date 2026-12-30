// X-20 首响耗时卡 UI 真机验收（2026-09-12）：隔离实例 + 无头 Chrome——
//   先往 usage.json 里真写几笔带三段计时的用量账（秒级粒度、落盘即真源），再开「用户分析」面板：
//   首响卡必须出现、数字必须与种子账算出的 p50 一致。样本 <100 时「样本还少，先看趋势」话术必须在。
// 跑法：node test/_run-rpa-isolated.mjs headless-latency-card.mjs
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.OWL_UI_BASE;
const appData = process.env.OWLAGENT_APP_DATA;
const artifacts = process.env.OWL_TEST_ARTIFACTS || process.cwd();
const TOKEN = readFileSync(path.join(appData, '.token'), 'utf8').trim();
const fail = (msg) => { console.error('✖ ' + msg); process.exit(1); };
const ok = (msg) => console.log('✔ ' + msg);

// ① 种子账：admin 名下 5 笔（firstEventMs 1000/2000/3000/4000/5000 → p50=3000）；
//    其中三笔带「本轮最慢的工具」（2026-09-25 自检 F-22）：make_image 40s / 36s、web_search 0.8s，另两笔没跑工具
const usageFile = path.join(appData, 'usage.json');
const now = Date.now();
const SLOW = [['make_image', 40000], ['make_image', 36000], ['web_search', 800]];
const events = [1000, 2000, 3000, 4000, 5000].map((ms, i) => ({
  model: 'test-model', at: now - i * 60_000, outChars: 100, ok: true,
  workspaceKey: 'admin', source: 'chat',
  assembleMs: 100 + i * 50, jobMs: 200 + i * 50, firstEventMs: ms,
  ...(SLOW[i] ? { toolCalls: 1, toolMs: SLOW[i][1], slowTool: SLOW[i][0], slowToolMs: SLOW[i][1] } : {}),
}));
writeFileSync(usageFile, JSON.stringify({ users: { admin: events } }, null, 2), 'utf8');
utimesSync(usageFile, new Date(), new Date()); // mtime 顶到现在——UsageStore 按 mtime 判重读，确保被看见
ok('usage.json 已种 5 笔（首事件 p50 应为 3.0s）');

// ② 直接对 API 口径核一次（后端真算）
const r = await fetch(`${BASE}/api/usage/latency?days=7`, { headers: { Authorization: `Bearer ${TOKEN}` } });
const j = await r.json();
if (!j.ok || j.samples !== 5) fail(`API 口径不对：${JSON.stringify(j).slice(0, 200)}`);
if (j.firstEvent.p50 !== 3000) fail(`p50 应为 3000，实际 ${j.firstEvent.p50}`);
if (j.trend !== true) fail('样本 5 <100 → trend 必须 true（只报趋势）');
ok(`API 真算：首事件 p50=${j.firstEvent.p50}ms p95=${j.firstEvent.p95}ms samples=5 trend=true`);
const st = j.slowTools || [];
if (st.map((t) => t.name).join(',') !== 'make_image,web_search' || st[0].rounds !== 2 || st[0].p50Ms !== 38000) fail(`最拖时间的工具口径不对：${JSON.stringify(st)}`);
ok('API 真算：最拖时间的工具 make_image（2 轮·中位 38s）> web_search');

// ③ 界面：开「用户分析」面板，首响卡必须在、数字必须对上
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.setItem('owlagent.rpa.tourDone', '1');
  }, TOKEN);
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: 45000 });
  await page.keyboard.press('ControlOrMeta+k');
  await page.locator('.cp-input').first().fill('用户分析');
  await page.locator('.cp-item', { hasText: '用户分析' }).first().click();
  await page.locator('.overlay').first().waitFor({ state: 'visible', timeout: 30000 });
  const card = page.locator('.pp-lat').first();
  await card.waitFor({ state: 'visible', timeout: 30000 });
  const txt = await card.innerText();
  if (!txt.includes('首响 3.0s')) fail(`卡上首响 p50 应为 3.0s，实际文案：${txt}`);
  if (!txt.includes('样本还少，先看趋势')) fail(`趋势话术不在：${txt}`);
  if (!txt.includes('5 次')) fail(`样本数不在：${txt}`);
  if (!txt.includes('最拖时间的工具 make_image（2 轮最慢·中位 38.0s）')) fail(`卡上没点名最拖时间的工具：${txt}`);
  if (txt.includes('web_search')) fail(`卡上一行只点名第一个（其余悬停看）：${txt}`);
  const tip = (await card.getAttribute('title')) || '';
  if (!tip.includes('make_image（2 轮最慢·中位 38.0s）、web_search（1 轮最慢·中位 800ms）')) fail(`悬停说明里没有前几名：${tip}`);
  ok(`首响卡真渲染：「${txt.replace(/\n/g, ' ')}」`);
  await page.screenshot({ path: path.join(artifacts, 'latency-card.png') });
} finally {
  await browser.close();
}

console.log('\nX-20 首响耗时卡全链验收通过：种子账 → API 真算 p50 → 界面卡数字一致。');
process.exit(0);
