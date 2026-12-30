// 2026-08-18 RPA 双新功能·无头浏览器亲验（用户「我自己验收」规则）：
// 1) 变量引用插入器：编排器里声明一个变量 → 步骤文本框输 ${ → 输入框正下方弹下拉（含声明的变量名+说明 title）→
//    点选 → 框内出现 ${变量名}（光标处替换·不是只认串尾）。
// 2) 流程卡健康徽章：API 造一个含 absolute 定位器的流程 → 列表卡出现「⚠ N 处绝对坐标·易碎」徽章（title 讲清后果）→ 删除清理。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-varsug-badge.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);

  // ── 功能 1：变量引用插入器 ──
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  ok(await page.locator('input[type="password"]').count() === 0, '登录态进主界面');
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);

  // 先声明一个变量（下拉候选以「已声明的变量排最前」）
  await page.locator('button:has-text("输入变量")').first().click();
  await page.waitForTimeout(300);
  await page.locator('.vars-box button:has-text("加一个变量")').click();
  await page.waitForTimeout(200);
  const varLine = page.locator('.vars-box .var-line').first(); // 编排器变量区（非运行填参区）
  await varLine.locator('input').nth(0).fill('客户名');
  await varLine.locator('input').nth(1).fill('要问候的客户名字');

  // 加「写文件」模块 → 展开卡 → 在文字参数框输 ${
  await page.locator('.pgroup-title:has-text("本机文件")').click();
  await page.waitForTimeout(300);
  await page.locator('.pmod:has-text("写文件")').first().dblclick();
  await page.waitForTimeout(400);
  const card = page.locator('.scard').first();
  await card.locator('.scard-head').click();
  await page.waitForTimeout(300);
  const frow = card.locator('.frow').filter({ has: card.locator('textarea') }).first();
  const ta = card.locator('textarea').first();
  await ta.fill('你好，${');
  await page.waitForTimeout(300);
  const sug = page.locator('.varsug');
  ok(await sug.count() === 1, '输 ${ 弹出变量插入器下拉');
  ok(await sug.locator('.varsug-item:has-text("客户名")').count() === 1, '下拉里有已声明的变量「客户名」');
  const sugItem = sug.locator('.varsug-item').first();
  ok((await sugItem.getAttribute('title'))?.includes('客户名字'), '候选带变量说明（title=声明时填的描述）');
  // 几何断言：下拉浮层贴在那一行输入框正下方（top 距行底 ≤ 12px·绝对定位生效）
  const geo = await page.evaluate(() => {
    const f = document.querySelector('.frow:has(textarea)');
    const s = document.querySelector('.varsug');
    if (!f || !s) return null;
    const fr = f.getBoundingClientRect(), sr = s.getBoundingClientRect();
    const cs = getComputedStyle(s);
    return { gap: sr.top - fr.bottom, pos: cs.position, left: sr.left - fr.left };
  });
  ok(!!geo && geo.pos === 'absolute' && geo.gap >= 0 && geo.gap <= 12 && geo.left >= 150,
    `下拉贴输入框正下方（absolute·gap=${geo ? Math.round(geo.gap) : 'n/a'}px）`);
  // 点选声明的变量 → 框内出现 ${客户名}（含前置文字·光标处拼接没丢）
  await sug.locator('.varsug-item:has-text("客户名")').click();
  await page.waitForTimeout(200);
  const filled = await ta.inputValue();
  ok(filled.includes('你好，${客户名}'), `点选后插入（现=${filled}）`);
  ok(await page.locator('.varsug').count() === 0, '点选后下拉收起');
  // 收起编排器（有脏改动·confirm 自动接受）
  await page.locator('.builder-head button:has-text("收起")').click();
  await page.waitForTimeout(400);

  // ── 功能 2：流程卡健康徽章 ──
  const FRAG = '易碎徽章验收' + String(Date.now()).slice(-6);
  const CLEAN = '干净徽章验收' + String(Date.now()).slice(-6);
  await page.evaluate(async ([payloads]) => {
    const t = localStorage.getItem('owlagent.token');
    for (const p of payloads) await fetch('/api/rpa/flows', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
  }, [[
    { name: FRAG, status: 'draft', risk_level: 'low', version: 1, variables: {}, steps: [
      { id: 's1', kind: 'browser.click', risk: 'low', locator: { absolute: '120,340' }, locator_candidates: [{ level: 7, type: 'absolute', value: '120,340' }], params: {}, success_check: { not_empty: true }, on_error: 'retry' },
      { id: 's2', kind: 'browser.click', risk: 'low', locator: { nearby_text: '登录' }, locator_candidates: [{ level: 4, type: 'nearby_text', value: '登录' }], params: {}, success_check: { not_empty: true }, on_error: 'retry' },
      { id: 's3', kind: 'desktop.click', risk: 'low', locator: { absolute: '10,20' }, params: {}, success_check: { not_empty: true }, on_error: 'retry' },
    ] },
    { name: CLEAN, status: 'draft', risk_level: 'low', version: 1, variables: {}, steps: [
      { id: 's1', kind: 'browser.click', risk: 'low', locator: { nearby_text: '登录' }, params: {}, success_check: { not_empty: true }, on_error: 'retry' },
    ] },
  ]]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  // reload 回的是主界面——重新开 RPA 面板再看列表
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForSelector(`.flow-card:has-text("${FRAG}")`, { timeout: 30000 });
  const fragCard = page.locator(`.flow-card:has-text("${FRAG}")`).first();
  const badge = fragCard.locator('.badge.fragile');
  ok(await badge.count() === 1, '含绝对坐标的流程卡出现健康徽章');
  const btxt = (await badge.innerText().catch(() => '')).trim();
  ok(btxt.includes('2') && btxt.includes('易碎'), `徽章点名 2 处（现=${btxt}·只算纯 absolute·文字定位的不算）`);
  const btitle = (await badge.getAttribute('title')) || '';
  ok(btitle.includes('分辨率') && btitle.includes('AI 认元素'), '徽章 title 讲清后果与出路');
  const cleanCard = page.locator(`.flow-card:has-text("${CLEAN}")`).first();
  ok(await cleanCard.locator('.badge.fragile').count() === 0, '纯文字定位的流程不误报');
  // 清理：先停用+归档才能删（按 API 查删·DOM 列表不会自己刷新）
  const cleanup = async (namePat) => {
    const ids = await page.evaluate(async (pat) => {
      const t = localStorage.getItem('owlagent.token');
      const r = await fetch('/api/rpa/flows', { headers: { Authorization: 'Bearer ' + t } });
      return ((await r.json()).flows || []).filter((f) => pat.test(f.name)).map((f) => f.id);
    }, namePat);
    for (const fid of ids) {
      await page.evaluate(async (id) => {
        const t = localStorage.getItem('owlagent.token');
        for (const st of ['disabled', 'archived']) await fetch('/api/rpa/flows/' + id + '/transition', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: st }) });
        await fetch('/api/rpa/flows/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
      }, fid);
    }
    return ids.length;
  };
  const n1 = await cleanup(new RegExp('^' + FRAG + '$'));
  const n2 = await cleanup(new RegExp('^' + CLEAN + '$'));
  await cleanup(/^易碎徽章验收\d+$|^干净徽章验收\d+$|^node验收测试\d+$/); // 早前调试轮的残留一并清走
  ok(n1 === 1 && n2 === 1, '验收流程已清理（不留测试数据）');

  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
