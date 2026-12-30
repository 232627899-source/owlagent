// RPA 默认全权授权 + 右侧试跑面板排版·无头真跑验收（2026-08-19 用户真机两 bug）：
// Bug1：API 造一个 desktop.type（合成安全拦截） + browser.navigate(死端口) 组合流程 → 管理员执行 →
//       断言回执带「已按 RPA 默认授权」标注（浏览器/操作电脑）、步骤不再被权限闸拒（到执行层才失败）。
// Bug2：同一失败流程在右栏 run-pane 呈现失败态 → 深浅两主题 × 1280/1024 两宽度，
//       boundingBox 逐项断言（不重叠/不溢出视口/滚动区不被撑破）+ 截图留证。测完删流程清理。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const overlap = (a, b) => a && b && a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;

async function main() {
  const token = readFileSync(`${process.env.OWLAGENT_APP_DATA || homedir() + '/.owlagent/app'}/.token`, 'utf8').trim();
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const NAME = '无头授权排版验收' + String(Date.now()).slice(-6);

  // ── Bug1：API 造组合流程 → 管理员执行 → 权限不再拦路 ──
  const flowBody = {
    name: NAME,
    variables: {},
    steps: [
      // 本件验默认授权与失败排版，低风险才能进入执行层；高危人工审批由独立合同测试覆盖。
      // 合成测试卡号只触发输入安全闸，不会真打字；不用真实点击桌面来验证授权。
      { id: 'd1', kind: 'desktop.type', risk: 'low', on_error: 'skip', idempotency_key: 'headless-autogrant-1',
        params: { value: '4242 4242 4242 4242' },
        success_check: { not_empty: true } },
      { id: 'b1', kind: 'browser.navigate', risk: 'low', on_error: 'skip',
        params: { url: 'http://127.0.0.1:9/headless-dead' },
        success_check: { not_empty: true } },
    ],
  };
  const created = await (await fetch(`${BASE}/api/rpa/flows`, { method: 'POST', headers: H, body: JSON.stringify(flowBody) })).json();
  if (!created.ok) { console.log('环境问题：流程创建失败', created.error); process.exit(2); }
  const flowId = created.flow.id;
  console.log('① API 造组合流程成功 → 管理员执行（JSON 路径）');
  const runRes = await (await fetch(`${BASE}/api/rpa/flows/${flowId}/run`, { method: 'POST', headers: H, body: '{}' })).json();
  ok(runRes.ok === true && !!runRes.run, '执行接口回执成形状（run 对象在）');
  const run = runRes.run || {};
  ok(Array.isArray(run.rpa_granted) && run.rpa_granted.includes('操作电脑'), `回执如实标注「已按 RPA 默认授权」：操作电脑（当前 ${JSON.stringify(run.rpa_granted)}）`);
  ok(Array.isArray(run.rpa_granted) && run.rpa_granted.includes('浏览器'), '回执标注包含：浏览器');
  ok(!Array.isArray(run.rpa_missing) || run.rpa_missing.length === 0, '管理员不缺权（rpa_missing 空）');
  const steps = run.steps || [];
  console.log('① 执行终态：' + JSON.stringify({ status: run.status, steps: steps.map((s) => ({ id: s.id, status: s.status, detail: s.detail })) }));
  ok(run.status === 'failed' && steps.length === 2, `两步均进入执行层并落成失败终态（status=${run.status}·steps=${steps.length}）`);
  const d = String((steps.find((s) => s.id === 'd1') || {}).detail || '');
  const b = String((steps.find((s) => s.id === 'b1') || {}).detail || '');
  ok(steps.length >= 1 && !d.includes('未开启或未授权'), `desktop 步骤不再被权限闸拒（到执行层·detail=${d.slice(0, 60)}）`);
  ok(!b.includes('未开启或未授权') && !b.includes('未授权'), `browser 步骤不再被权限拒（死端口属执行层失败·detail=${b.slice(0, 60)}）`);

  // ── Bug2：UI 里跑同一失败流程 → 右栏失败态排版逐项断言（深浅 × 1280/1024）──
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.setItem('owlagent.rpa.tourDone', '1');
  }, token);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForTimeout(800);

  // 这台电脑没给「操作电脑」的权限时（macOS 常见），执行前会先弹预检卡，点「仍然执行」才真跑
  const goOn = async () => { const go = page.locator('[data-testid="rpa-precheck-go"]'); await go.or(page.locator('.run-pane [data-testid="rpa-run-granted"]')).first().waitFor({ timeout: 60_000 }); if (await go.isVisible()) await go.click(); };
  const card = page.locator(`.flow-card:has-text("${NAME}")`).first();
  await card.locator('button:has-text("▶ 执行")').first().click();
  await goOn();
  await page.waitForSelector('[data-testid="rpa-run-granted"]', { timeout: 60_000 });
  await page.waitForTimeout(2500); // 等 SSE done 落定失败态

  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => {
      window.localStorage.setItem('owlagent.theme', t);
      window.dispatchEvent(new Event('storage'));
    }, theme);
    await page.evaluate((t) => { document.documentElement.dataset.forcedTheme = t; }, theme);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
    // 直接复跑：右栏出现（上轮账已够，重新点执行拿失败态）
    const card2 = page.locator(`.flow-card:has-text("${NAME}")`).first();
    await card2.locator('button:has-text("▶ 执行")').first().click();
    await goOn();
    await page.waitForSelector('.run-pane', { timeout: 60_000 });
    await page.waitForSelector('[data-testid="rpa-run-granted"]', { timeout: 60_000 });
    await page.waitForTimeout(2000);
    for (const width of [1280, 1024]) {
      await page.setViewportSize({ width, height: 860 });
      await page.waitForTimeout(600);
      // ≤1080 窄屏：试跑栏收成抽屉（2026-08-18 设计）——先点开抽屉再断言（不点开它就在屏外，属设计而非排版 bug）
      const drawerBtn = page.locator('[data-testid="rpa-drawer-runpane"]');
      if (await drawerBtn.count()) {
        const vis = await drawerBtn.first().isVisible().catch(() => false);
        if (vis) await drawerBtn.first().click().catch(() => {});
        await page.waitForTimeout(500);
      }
      const tag = `${theme}/${width}`;
      const pane = await page.locator('.run-pane').first().boundingBox();
      const vw = width, vh = 860;
      ok(!!pane, `[${tag}] 右栏试跑面板在屏`);
      if (!pane) continue;
      ok(pane.x + pane.width <= vw + 1, `[${tag}] 面板不出右屏（右缘 ${Math.round(pane.x + pane.width)} ≤ 视口 ${vw}）`);
      const burst = await page.locator('.run-pane').first().evaluate((el) => el.scrollWidth - el.clientWidth);
      ok(burst <= 2, `[${tag}] 滚动区不被内容撑破（scrollWidth-clientWidth=${burst}）`);
      const grantedBox = await page.locator('[data-testid="rpa-run-granted"]').first().boundingBox();
      ok(!!grantedBox && grantedBox.x + grantedBox.width <= pane.x + pane.width + 1, `[${tag}] 「已按 RPA 默认授权」标注完整在面板内`);
      // run-head 各胶囊不重叠
      const headBoxes = [];
      for (const el of await page.locator('.run-head > *').all()) headBoxes.push(await el.boundingBox());
      const headOk = headBoxes.filter(Boolean).every((bx, i) => headBoxes.filter(Boolean).every((by, j) => j <= i || !overlap(bx, by)));
      ok(headOk, `[${tag}] 状态/耗时胶囊不互相重叠`);
      // 步骤行不超出面板
      const rows = await page.locator('.run-step').all();
      let rowsOk = rows.length > 0;
      for (const row of rows) {
        const rb = await row.boundingBox();
        if (!rb || rb.x + rb.width > pane.x + pane.width + 2) rowsOk = false;
      }
      ok(rowsOk, `[${tag}] ${rows.length} 个步骤行都在面板内（长错误文本换行不溢出）`);
      // 按钮都在视口内
      const btns = await page.locator('.run-actions button').all();
      let btnsOk = btns.length > 0;
      for (const bEl of btns) {
        const bb = await bEl.boundingBox();
        if (!bb || bb.x + bb.width > vw + 1 || bb.y > vh + 200) btnsOk = false; // 纵向允许滚动到底再判，横向必须不出屏
      }
      ok(btnsOk, `[${tag}] 操作按钮（${btns.length} 个）不出屏`);
      await page.screenshot({ path: fileURLToPath(new URL(`./_rpa-autogrant-${theme}-${width}.png`, import.meta.url)), fullPage: false });
    }
  }
  await browser.close();

  // ── 清理 ──
  const del = await fetch(`${BASE}/api/rpa/flows/${flowId}`, { method: 'DELETE', headers: H });
  ok(del.ok, '清理：删除验收流程');

  console.log(`\n结果：${pass} 过 / ${fail} 败${fails.length ? '\n失败项：' + fails.join('；') : ''}`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('环境异常：', e); process.exit(2); });
