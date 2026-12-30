// T53 SkillsPanel 拆分·无头对照验收（2026-09-03）：隔离实例驱动 /setup 向导第 5 步打开技能面板，
//   预置 1 条技能，采集十个状态（四分页 + 新建表单/清单/复盘/管理员/复制到角色/导入冲突六弹窗）的
//   DOM 骨架几何+关键样式 JSON 与截图。s10 用真导出包改一条 prompt 制造同名冲突。
//   拆分前后各跑一次（OWL_PARITY_OUT 指不同目录），逐字段对比 = 交互零差异的证据。
//   ⚠对比必须「背靠背同场次」采（先基线后术后连着跑）：跨场次（隔一小时/跑过别的重活）采的 s10 曾出现
//   4460px/delta172 的批次行填充差——同版连采零差、跨版背靠背零差，坐实是采集侧机器态漂移，与构建无关。
//   经 _run-rpa-isolated.mjs 跑（临时数据根+空闲端口+假 provider），绝不碰 8787 与真实数据根。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || '.', '.token'), 'utf8').trim();
const OUT = process.env.OWL_PARITY_OUT || path.join(tmpdir(), 'owl-skills-parity');
mkdirSync(OUT, { recursive: true });
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

const PROBES = [
  '.overlay', '.overlay .panel', '.overlay .ph', '.skill-tabs', '.skill-tab.active', '.skill-search-wrap',
  '.group', '.list .item', '.ihead', '.empty',
  '.sub-overlay', '.skill-edit-card', '.skill-edit-card .ph', '.frow2', '.skill-edit-card .ta', '.ta-count', '.cap-grid',
  '.mf-card', '.rv-card', '.adm-card', '.copy-card', '.conf-card',
  '.io-bar', '.bk-sec', '.at-sec',
  '.skill-edit-card .ph', '.skill-edit-card .hint', '.skill-edit-card .frow2', '.skill-edit-card .fcol',
  '.skill-edit-card .fcol label', '.skill-edit-card .frow label', '.skill-edit-card .in',
  // T53 第二刀起：清单/复盘/管理员三弹窗的真选择器（s6/s7/s8 态）
  '.mf-gen', '.mf-gen-badge', '.mf-sec-h', '.mf-id', '.mf-layers', '.mf-layer', '.mf-foot', '.mf-tip',
  '.rv-summary', '.rv-stats', '.rv-stat', '.rv-finding', '.evo', '.evo-intro', '.evo-actions',
  '.adm-modes', '.adm-list', '.adm-pick', '.adm-user', '.adm-user-h', '.adm-role', '.adm-peek-btn', '.adm-peek', '.adm-results', '.adm-msg',
  '.batch-row', '.copy-sec-h', '.empty.sm',
  // T53 第三刀起：导入冲突/复制到角色两弹窗的真选择器（s9/s10 态）
  '.prev-counts', '.pc', '.conf-list', '.conf-item', '.conf-top', '.conf-name', '.conf-ops', '.ro', '.role-pick', '.role-name',
];
const STYLE_KEYS = ['display', 'position', 'visibility', 'width', 'height', 'top', 'left', 'right', 'bottom',
  'margin-top', 'padding', 'font-size', 'font-weight', 'line-height', 'color', 'background-color',
  'border-radius', 'border-top-width', 'box-shadow', 'z-index', 'overflow', 'opacity', 'flex-direction', 'gap'];

async function domOutline(page) {
  return page.evaluate(({ probes, styleKeys }) => {
    const out = {};
    const getStyle = (el) => {
      const cs = getComputedStyle(el); const s = {};
      for (const k of styleKeys) s[k] = cs.getPropertyValue(k);
      return s;
    };
    for (const sel of probes) {
      const el = document.querySelector(sel);
      if (!el) { out[sel] = null; continue; }
      const r = el.getBoundingClientRect();
      out[sel] = { rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, styles: getStyle(el) };
    }
    return out;
  }, { probes: PROBES, styleKeys: STYLE_KEYS });
}

async function snap(page, name) {
  const outline = await domOutline(page);
  writeFileSync(path.join(OUT, `outline-${name}.json`), JSON.stringify(outline, null, 1), 'utf8');
  await page.screenshot({ path: path.join(OUT, `shot-${name}.png`) });
  console.log(`  [snap] ${name}`);
  return outline;
}

// —— ① 预置一条技能（API 直造，界面零依赖） ——
{
  const r = await fetch(`${BASE}/api/skills`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ name: '对照技能甲', prompt: '这是对照验收用技能指令：把内容整理成纪要。', category: '对照', triggers: '纪要, 会议纪要', desc: '对照验收用' }),
  });
  ok(r.ok, `预置技能（POST /api/skills → ${r.status}）`);
}

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 160)));
await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, TOKEN);

await page.goto(`${BASE}/#/setup`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.steps-bar', { timeout: 60000 });
// 向导 1→5：第 1 步有「下一步」(.next)，2~4 也有；点到第 5 步后开面板
for (let i = 0; i < 4; i++) {
  await page.click('button.next');
  await page.waitForTimeout(120);
}
await page.click('.cfg-btn');
await page.waitForSelector('.overlay .panel .skill-tabs', { timeout: 60000 });
await page.waitForTimeout(600); // 技能清单加载

// —— S1 默认分页（在用技能·含预置卡片） ——
await snap(page, 's1-inuse');
ok(await page.locator('.list .item').count() >= 1, 'S1 预置技能卡片在列');

// —— S2 岗位推荐 ——
await page.locator('.skill-tab', { hasText: '岗位推荐技能' }).click();
await page.waitForTimeout(250);
await snap(page, 's2-recommend');

// —— S3 技能自动触发 ——
await page.locator('.skill-tab', { hasText: '技能自动触发' }).click();
await page.waitForTimeout(250);
await snap(page, 's3-settings');

// —— S4 导入导出与备份（io-bar + 备份区） ——
await page.locator('.skill-tab', { hasText: '导入导出与备份' }).click();
await page.waitForTimeout(350);
await snap(page, 's4-packages');

// —— S5 新建技能表单弹窗 ——
await page.locator('.skill-tab', { hasText: '在用技能' }).click();
await page.waitForTimeout(200);
await page.click('button.add');
await page.waitForSelector('.skill-edit-card', { timeout: 30000 });
await page.waitForTimeout(300);
await snap(page, 's5-form');
await page.click('.skill-edit-card .x'); // 关表单
await page.waitForTimeout(250);

/** 点预置卡片「更多」里的某个操作（清单 / 复盘 / 复制到角色平时收在「更多」里），等对应弹窗真出来。 */
async function openFromMore(label, dialogName) {
  const card = page.locator('.list .item', { hasText: '对照技能甲' }).first();
  if (!await card.locator('.skill-actions').count()) await card.locator('.mini', { hasText: '更多' }).click();
  await card.locator('.skill-actions .mini', { hasText: label }).first().click();
  const dialog = page.locator(`.sub-overlay [role=dialog][aria-label="${dialogName}"]`);
  await dialog.waitFor({ timeout: 30000 });
  ok(await dialog.isVisible() && (await dialog.innerText()).includes('对照技能甲'), `「${label}」打开的是这条技能的${dialogName}`);
}

// —— S6 清单弹窗（预置卡片第一条的「清单」） ——
await openFromMore('清单', '技能清单');
await page.waitForTimeout(400);
await snap(page, 's6-manifest');
await page.locator('.sub-overlay .x').last().click();
await page.waitForTimeout(250);

// —— S7 复盘弹窗 ——
await openFromMore('复盘', '技能复盘');
await page.waitForTimeout(900);
await snap(page, 's7-review');
const subX = page.locator('.sub-overlay .x');
if (await subX.count()) { await subX.last().click(); await page.waitForTimeout(250); }

// —— S8 管理员下发弹窗（packages 分页 io-bar 的「下发给同事」） ——
await page.locator('.skill-tab', { hasText: '导入导出与备份' }).click();
await page.waitForTimeout(250);
const adm = page.locator('button.mini', { hasText: '下发给同事' });
if (await adm.count()) {
  await adm.click();
  await page.waitForTimeout(700);
  await snap(page, 's8-admin');
  const admX = page.locator('.sub-overlay .x');
  if (await admX.count()) { await admX.last().click(); await page.waitForTimeout(250); }
} else {
  console.log('  [skip] 管理员按钮不可见（isAdmin=false）');
}

// —— S9 复制到角色弹窗（在用技能卡片 mini 按钮） ——
await page.locator('.skill-tab', { hasText: '在用技能' }).click();
await page.waitForTimeout(200);
await openFromMore('复制到角色', '复制到其他角色');
await page.waitForTimeout(600); // 拉取可复制角色清单
await snap(page, 's9-copy');
const s9x = page.locator('.sub-overlay .x');
if (await s9x.count()) { await s9x.last().click(); await page.waitForTimeout(250); }

// —— S10 导入冲突弹窗（真导出包改一条 prompt 制造同名冲突 → 预扫描弹裁决框） ——
const exp = await (await fetch(`${BASE}/api/skills/export`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
exp.items = (exp.items || []).map((s) => (s.name === '对照技能甲' ? { ...s, prompt: '冲突版指令：内容不同才构成同名冲突。' } : s));
await page.locator('.skill-tab', { hasText: '导入导出与备份' }).click();
await page.waitForTimeout(300);
await page.setInputFiles('input[accept=".json,application/json"]', {
  name: 'conflict-pkg.json', mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify(exp), 'utf8'),
});
await page.waitForSelector('.sub-overlay .ph', { timeout: 30000 });
await page.waitForTimeout(1100); // 弹窗开启动画收尾后再拍（500ms 时偶拍在动画尾巴上→假差）
await snap(page, 's10-conflict');
console.log('  [s10-state]', JSON.stringify(await page.evaluate(() => ({
  batch: [...document.querySelectorAll('.batch-row button')].map((b) => b.textContent + ':' + b.className),
  ro: [...document.querySelectorAll('.conf-ops .ro')].map((l) => l.className),
}))));

await browser.close();
console.log(`\n小结：PASS ${pass} / FAIL ${fail}；工件目录 ${OUT}`);
if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
process.exit(0);
