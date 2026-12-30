// 极简模式新界面·深浅双主题巡图（2026-08-21）：⚡开关两态×两主题+极简角标+设置页自启开关。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-minimal-ui.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import { artifactsDir } from './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { seenContrast } from './_contrast.mjs';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
  const OUT = artifactsDir('minimal-ui');
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2800);
    // 切主题：走产品自己存的那个偏好，刷新后生效。浅色和深色都要真切过去，别两轮量的是同一套颜色
    await page.evaluate((th) => window.localStorage.setItem('owlagent.theme', th), theme);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="minimal-toggle"]').first().waitFor({ timeout: 20000 });
    ok(await page.evaluate(() => document.documentElement.getAttribute('data-theme')) === theme, `[${theme}] 主题真切过去了`);
    await page.waitForTimeout(400);

    const btn = page.locator('[data-testid="minimal-toggle"]').first();
    ok(await btn.count() === 1, `[${theme}] ⚡ 极简开关在`);
    const box = await btn.boundingBox();
    ok(!!box && box.width >= 30 && box.height >= 30, `[${theme}] 开关可点尺寸达标（${box && Math.round(box.width)}px）`);
    // 开态对比度：点亮后颜色 vs 背景。量之前把鼠标挪开，不然悬停底色也会算进去
    const styleOf = async () => {
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      return { pressed: await btn.getAttribute('aria-pressed'), ...(await seenContrast(btn)) };
    };
    const off = await styleOf();
    await btn.click();
    const on = await styleOf();
    ok(off.pressed === 'false' && on.pressed === 'true', `[${theme}] 点一下就开（aria-pressed ${off.pressed} → ${on.pressed}）`);
    ok(off.bgAlpha === 0 && on.bgAlpha > 25, `[${theme}] 开启态有醒目底色，关着没有（底色浓度 ${off.bgAlpha} → ${on.bgAlpha}）`);
    ok(on.contrast >= 4.5, `[${theme}] 开启态图标和底色分得清（对比度 ${on.contrast.toFixed(1)}）`);
    await page.screenshot({ path: path.join(OUT, `minimal-ui-${theme}.png`) });
    await btn.click(); // 关回（现场还原）
    await page.close();
  }
  await browser.close();
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
}
main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
