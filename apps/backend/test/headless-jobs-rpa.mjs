// 定时任务面板「RPA 流程」直选·无头亲验（第十八轮反向打通）。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-jobs-rpa.mjs`；打真机 8787 加 `--live`。也可自设 OWL_UI_BASE + OWL_TOKEN 指到别的实例。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, token);
await page.goto(BASE, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
// 全新数据根会先弹「配置大模型」五步引导——有就跳过（不挡命令面板）
const skip = page.locator('button.skip:has-text("跳过")');
if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(1200); }
await page.keyboard.press('ControlOrMeta+k');
await page.waitForTimeout(600);
await page.keyboard.type('定时任务');
await page.waitForTimeout(500);
await page.locator('.cp-input').fill('定时任务');
await page.locator('[data-command=jobs]').click();
await page.waitForTimeout(1500);

// 新建任务表单 → 任务类型 RPA 流程
const addBtn = page.locator('button.add-job').first();
await addBtn.click();
await page.waitForTimeout(800);
const kindBtn = page.locator('.jp-kind .chip:has-text("RPA 流程")');
ok(await kindBtn.count() === 1, '任务类型有「RPA 流程」选项');
await kindBtn.click();
await page.waitForTimeout(1200);
const flowSel = page.locator('.frow select').last();
const optCount = await flowSel.locator('option').count();
ok(optCount >= 2, `流程下拉拉到清单（${optCount - 1} 个流程可选）`);
await browser.close();
console.log(`\n通过 ${pass} · 失败 ${fail}`);
process.exit(fail ? 1 : 0);
