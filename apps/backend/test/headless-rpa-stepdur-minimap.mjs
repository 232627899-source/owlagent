// RPA 逐步耗时记账 + 编排器画布小地图·无头浏览器亲验（用户「我自己验收」规则）。
// 真跑 8787 上的新 dist：登录态注入 → 1) 搭 15 步流程验小地图出现/块数对/点第 13 块定位高亮/≤12 步消失；
// 2) 存一个小流程跑两次 → 历史单条逐步账出耗时胶囊（等待步 ≥2 秒）→ 勾两次运行开对比弹层出逐步耗时列。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-stepdur-minimap.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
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
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);
  page.on('dialog', (d) => void d.accept());

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  ok((await page.locator('input[type="password"]').count()) === 0, '登录态进主界面');

  // ── 一、画布小地图（纯前端·不落库不碰真实数据）──
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  ok((await page.locator('[data-testid="rpa-minimap"]').count()) === 0, '空画布不出小地图');
  // 双击「等待 N 秒」×15（不填参数也行——小地图只看卡片数，这轮不保存不校验）
  const waitMod = page.locator('.pmod:has-text("等待 N 秒")').first();
  for (let i = 0; i < 15; i++) { await waitMod.dblclick(); await page.waitForTimeout(90); }
  await page.waitForTimeout(400);
  const mm = page.locator('[data-testid="rpa-minimap"]');
  ok((await mm.count()) === 1, '15 步长流程 → 小地图出现');
  const blocks = await page.locator('[data-testid="rpa-minimap"] .mm-block').count();
  ok(blocks === 15, `小地图块数与步骤一致（实际 ${blocks}）`);
  // 压低视口高（420px）让 15 张卡必然溢出——第 13 张才能真正「滚出视口再被小地图找回来」
  await page.setViewportSize({ width: 1280, height: 420 });
  // 先滚回顶让第 13 张卡出视口（底端只会看到末尾几张），再点第 13 块 → 卡进视口并高亮
  await page.locator('.steps').evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(300);
  const card13Before = await page.evaluate(() => {
    const cards = document.querySelectorAll('.scard');
    const c = cards[12];
    const r = c.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  });
  ok(!card13Before, '点小地图前第 13 张卡不在视口内');
  await page.locator('[data-testid="rpa-mm-block-12"]').click();
  await page.waitForTimeout(900); // smooth 滚动
  const after = await page.evaluate(() => {
    const c = document.querySelectorAll('.scard')[12];
    const r = c.getBoundingClientRect();
    return { inView: r.top >= 0 && r.bottom <= window.innerHeight, flash: c.classList.contains('mm-flash') };
  });
  ok(after.inView, '点第 13 块 → 主画布该卡滚入视口');
  ok(after.flash, '定位到的卡正在高亮（mm-flash）');
  await page.waitForTimeout(1800);
  ok(!(await page.evaluate(() => document.querySelectorAll('.scard')[12].classList.contains('mm-flash'))), '高亮 1.6 秒后自动消退');
  await page.setViewportSize({ width: 1280, height: 860 }); // 恢复
  // 删掉 3 张 → 12 步 → 小地图消失（≤12 不显示）
  for (let i = 0; i < 3; i++) {
    await page.locator('.scard .sclose[title="删除这一步"]').last().dispatchEvent('click');
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(300);
  ok((await page.locator('[data-testid="rpa-minimap"]').count()) === 0, '删到 12 步 → 小地图收起（别过度设计）');
  await page.locator('.builder-head button:has-text("收起")').click(); // 脏提醒 dialog 自动接受
  await page.waitForTimeout(400);

  // ── 二、逐步耗时：存小流程（等待 2 秒 + 校验）跑两次 → 历史耗时胶囊 + 对比耗时列 ──
  const NAME = '耗时验收' + String(Date.now()).slice(-6);
  await page.locator('button:has-text("可视化搭建")').first().click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForTimeout(800);
  await page.locator('.pmod:has-text("等待 N 秒")').first().dblclick();
  await page.locator('.pmod:has-text("校验：文本包含")').first().dblclick();
  await page.waitForTimeout(300);
  // 展开填参
  const hs = await page.locator('.scard:not(.expanded) .scard-head').elementHandles();
  for (const h of hs) await h.click();
  await page.waitForTimeout(250);
  const waitCard = page.locator('.scard:has-text("等待 N 秒")').first();
  await waitCard.locator('input[type="number"]').first().fill('2');
  const assertCard = page.locator('.scard:has-text("校验：文本包含")').first();
  await assertCard.locator('input[type="text"]').nth(0).fill('好');
  await assertCard.locator('textarea').first().fill('这一步很好');
  await page.locator('.builder-head input').fill(NAME);
  await page.locator('.builder-head button:has-text("保存为草稿")').click();
  await page.waitForSelector(`.flow-head:has-text("${NAME}")`, { timeout: 45000 }).catch(() => null);
  ok((await page.locator(`.flow-head:has-text("${NAME}")`).count()) > 0, '流程已保存');
  const flowCard = page.locator(`.flow-card:has-text("${NAME}")`).first();
  // T56（2026-09-04）：运行完成改按 API 轮真账——run-pane 徽标是「替换制」（二跑后仍 1 枚），DOM 态等不出新增。
  const authH = { Authorization: `Bearer ${token}` };
  const flowsJ = await (await fetch(`${BASE}/api/rpa/flows`, { headers: authH })).json();
  const fid = ((flowsJ.flows || []).find((f) => f.name === NAME) || {}).id;
  const runsN = async () => fid
    ? (((await (await fetch(`${BASE}/api/rpa/flows/${encodeURIComponent(fid)}/runs?n=5`, { headers: authH })).json()).runs) || []).length
    : -1;
  for (let run = 0; run < 2; run++) {
    await flowCard.locator('button:has-text("▶ 执行")').click();
    const t0 = Date.now();
    while ((await runsN()) < run + 1 && Date.now() - t0 < 30000) await page.waitForTimeout(500);
    ok((await runsN()) >= run + 1, `第 ${run + 1} 次跑完成功（账上 ${await runsN()} 条）`);
    await page.waitForTimeout(500);
  }
  // 历史区：两次运行 → 点开第一行的逐步账 → 耗时胶囊
  await flowCard.locator('button:has-text("历史")').click();
  await page.waitForSelector('.run-line', { timeout: 30000 });
  const runLines = await page.locator('.run-line').count();
  ok(runLines === 2, `历史账记了两条（实际 ${runLines}）`);
  await page.locator('.run-line').first().click();
  await page.waitForTimeout(500);
  const durChips = await page.locator('.run-detail-line .dur-chip').count();
  ok(durChips === 2, `逐步账两条都有耗时胶囊（实际 ${durChips}）`);
  const waitDur = (await page.locator('.run-detail-line .dur-chip').first().innerText()).trim();
  const waitMs = parseFloat(waitDur);
  ok(!Number.isNaN(waitMs) && waitMs >= 1.8, `等待 2 秒步的耗时如实 ≥1.8 秒（显示 ${waitDur}）`);
  // 对比弹层：勾两条运行 → 打开 → 逐步耗时列出现（含「—」老记录兼容口径）
  await page.locator('.cmp-chk').nth(0).check();
  await page.locator('.cmp-chk').nth(1).check();
  await page.locator('button:has-text("对比")').last().click();
  await page.waitForSelector('[data-testid="rpa-cmp-report"]', { timeout: 30000 });
  const cmpDurs = await page.locator('.cmp-row .cmp-dur').count();
  ok(cmpDurs >= 4, `对比弹层逐步耗时列出齐（实际 ${cmpDurs} 格）`);
  const rowDur = (await page.locator('[data-testid="rpa-cmp-row-0"] .cmp-dur').first().innerText()).trim();
  ok(rowDur !== '' && rowDur !== '—', `对比行耗时有值（第 1 步=${rowDur}）`);
  await page.locator('.cmp-card button:has-text("关闭")').click();
  await page.waitForSelector('.cmp-card', { state: 'detached', timeout: 5000 }).catch(() => null); // T56：等弹层真散（残影盖住 ⋯ 会 click 死等 30s）
  await page.waitForTimeout(300);
  // 清理：删流程 + 清运行历史（⋯ 改 dispatchEvent 直派·防背后残层遮挡）
  { const _c = page.locator('button:has-text("⋯")'); if (await _c.count()) { await _c.first().dispatchEvent('click'); await page.waitForTimeout(200); } }
  await flowCard.locator('button:has-text("删除")').dispatchEvent('click');
  await page.waitForSelector(`.flow-head:has-text("${NAME}")`, { state: 'detached', timeout: 30000 }).catch(() => null);
  ok((await page.locator(`.flow-head:has-text("${NAME}")`).count()) === 0, '验收流程已清理');
  await page.screenshot({ path: 'test/_rpa-stepdur-proof.png', fullPage: false });
  console.log('  [截图] test/_rpa-stepdur-proof.png');
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
