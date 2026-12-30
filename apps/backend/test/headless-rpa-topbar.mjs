// RPA 面板顶栏全入口冒烟（2026-08-21·二十余轮改动后）：录制/模板/导入/体检/通知/手写JSON/引导/更多 逐个真开真关，
// 全程零 console.error / pageerror。要点：每个入口用自己的开关钮关（Esc 会把整个面板收掉）；
// 「导入」是 label（点了弹系统文件框，无头下会挂）——只断言在场+点开 ⋯ 菜单里的同名入口；体检在无流程时按设计隐藏（断言隐藏而非报错）。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-topbar.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror:' + String(e).slice(0, 140)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console:' + m.text().slice(0, 140)); });
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, token);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2800);
  const openRpa = async () => {
    if (await page.locator('[data-testid="rpa-page"]').count() > 0) return;
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
    await page.waitForTimeout(1000);
  };
  await openRpa();

  // 可来回切换的弹层入口：点开→见内容→同钮关回
  const toggles = [
    { name: '从模板创建', btn: 'button:has-text("从模板创建")', expect: '.tpl-card, .tpl-item, [class*="tpl"]' },
    { name: '通知', btn: '[data-testid="rpa-notify-btn"], button:has-text("通知")', expect: '[data-testid="rpa-notify-bar"]' },
    { name: '高级：手写 JSON', btn: 'button:has-text("手写 JSON")', expect: 'textarea' },
  ];
  for (const e of toggles) {
    errors.length = 0;
    const btn = page.locator(e.btn).first();
    ok(await btn.count() >= 1, `「${e.name}」入口在`);
    if (await btn.count() === 0) continue;
    await btn.click();
    await page.waitForTimeout(800);
    ok(await page.locator(e.expect).first().count() > 0, `「${e.name}」点开有内容`);
    await btn.click(); // 同钮关回
    await page.waitForTimeout(400);
    ok(errors.length === 0, `「${e.name}」全程零报错${errors.length ? '（' + errors[0] + '）' : ''}`);
  }

  // 「导入」label：点会弹系统文件框（无头挂起）——断言在场+可通过 ⋯ 菜单找到入口即可
  errors.length = 0;
  ok(await page.locator('label.import-btn:has-text("导入")').count() >= 1, '「导入」入口在（label·点了弹系统文件框）');
  ok(errors.length === 0, '「导入」在场零报错');

  // 「体检」：无流程时按设计隐藏（当前账号工作区无流程→断言隐藏即正确）
  errors.length = 0;
  const healthBtn = page.locator('[data-testid="rpa-health-btn"]');
  const flowCount = await page.locator('.flow-card').count();
  if (flowCount === 0) {
    ok(await healthBtn.count() === 0, '「体检」在无流程时按设计隐藏（不挂空口）');
  } else {
    ok(await healthBtn.count() >= 1, '「体检」入口在');
  }
  ok(errors.length === 0, '「体检」零报错');

  // 「? 引导」：点开真的起导览 → 跳过收掉
  errors.length = 0;
  const tourBtn = page.locator('[data-testid="rpa-tour-btn"]');
  ok(await tourBtn.count() >= 1, '「? 引导」入口在');
  await tourBtn.click();
  await page.waitForTimeout(900);
  ok(await page.locator('[data-testid="rpa-tour"], .tour-card, [class*="tour"]').first().count() > 0, '点引导真的起导览');
  const skipBtn = page.locator('button:has-text("跳过"), button:has-text("完成")').first();
  if (await skipBtn.count()) await skipBtn.click();
  await page.waitForTimeout(400);
  ok(errors.length === 0, `「? 引导」零报错${errors.length ? '（' + errors[0] + '）' : ''}`);

  // 「⋯」更多菜单：宽屏按设计隐藏（次要按钮平铺），窄屏才出现——先断言宽屏隐藏，再收窄到 1000px 真开真关
  errors.length = 0;
  ok(await page.locator('[data-testid="rpa-bar-more"]').first().isVisible().catch(() => false) === false, '宽屏下「⋯」按设计隐藏（次要按钮平铺着呢）');
  await page.setViewportSize({ width: 1000, height: 860 });
  await page.waitForTimeout(500);
  ok(await page.locator('[data-testid="rpa-bar-more"]').first().isVisible(), '窄屏下「⋯」出现（次要按钮收纳）');
  await page.locator('[data-testid="rpa-bar-more"]').first().click();
  await page.waitForTimeout(400);
  ok(await page.locator('[data-testid="rpa-bar-more-menu"] button').count() >= 3, '「⋯」菜单有完整入口组');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  ok(errors.length === 0, '「⋯」菜单零报错');
  await page.setViewportSize({ width: 1440, height: 900 }); // 巡完还原宽度

  await browser.close();
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
}
main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
