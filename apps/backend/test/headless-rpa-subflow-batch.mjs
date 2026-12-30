// RPA 子流程可视化跳转 + 批量顺序运行·无头浏览器亲验（用户「我自己验收」规则）。
// 1) 主流程（subprocess.call）编排器点「查看子流程」→ 进入子流程编排视图 + 面包屑 → 点面包屑逐级返回；子流程不存在如实提示。
// 2) 3 个小流程（1 个必失败）→ 批量顺序跑 → 右下进度卡逐个成败 + 汇总成 2 败 1；勾「失败即停」再跑 → 提前停 + 如实标注。
// 流程用后端 API 直接造（草稿），测完全删。跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-subflow-batch.mjs`；打真机 8787 加 `--live`。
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
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
async function api(method, url, body) {
  const r = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return await r.json().catch(() => ({}));
}
const step = (id, kind, params, extra = {}) => ({
  id, kind, risk: 'low', params, success_check: { not_empty: true }, on_error: 'retry', ...extra,
});
const created = [];
async function mkFlow(name, steps) {
  const r = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', steps });
  if (r.flow?.id) created.push({ id: r.flow.id, name });
  return r.flow;
}

async function main() {
  const TAG = String(Date.now()).slice(-6);
  const SUB = `子流程验收${TAG}`;
  const MAIN = `主流程验收${TAG}`;
  const MISSING = `断链主流程${TAG}`;
  const A = `批量A${TAG}`, B = `批量B${TAG}`, C = `批量C${TAG}`;
  // ── 造数（API·草稿）──
  await mkFlow(SUB, [step('s1', 'wait.timeout', { seconds: 1 })]);
  await mkFlow(MAIN, [step('s1', 'subprocess.call', { flow: SUB })]);
  await mkFlow(MISSING, [step('s1', 'subprocess.call', { flow: `不存在流程${TAG}` })]);
  await mkFlow(A, [step('s1', 'wait.timeout', { seconds: 1 })]);
  await mkFlow(B, [
    step('s1', 'wait.timeout', { seconds: 1 }),
    step('s2', 'assert.text', { expected: '必好无疑', actual: '这一步不好' }),
  ]);
  await mkFlow(C, [step('s1', 'wait.timeout', { seconds: 1 })]);

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, TOKEN);
  page.on('dialog', (d) => void d.accept(true));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  ok((await page.locator('input[type="password"]').count()) === 0, '登录态进主界面');

  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForSelector('.flow-card', { timeout: 30000 });

  // ── 一、子流程可视化跳转 ──
  await page.locator(`.flow-card:has-text("${MAIN}")`).first().locator('button:has-text("编辑")').click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  // ★等步骤卡真渲染（2026-09-13·原固定 900ms 是空机口径）：openBuilder 要等模块库 fetch 回来才反解步骤卡
  //   （RpaPanel.openBuilder: loadModules().then(stepToCard)）——冷实例/高负载下 900ms 不够，「查看子流程」钮
  //   会被冤判成不存在（verify-2029 档真红过一次·单机复跑两连红）。改成等卡出现，超时才算真缺。
  await page.waitForSelector('.scard', { timeout: 30000 });
  const jumpBtn = page.locator('[data-testid="rpa-view-subflow"]');
  ok((await jumpBtn.count()) === 1, `「调用子流程」卡上出现「查看子流程」钮（实际 ${await jumpBtn.count()}）`);
  await jumpBtn.click();
  await page.waitForTimeout(1200);
  const nameVal = await page.locator('.builder-head input').inputValue();
  ok(nameVal === SUB, `点开后进入子流程编排视图（标题=${nameVal}）`);
  ok((await page.locator('[data-testid="rpa-subflow-crumb"]').count()) === 1, '顶部出现面包屑');
  const crumbTxt = (await page.locator('[data-testid="rpa-subflow-crumb"]').innerText()).trim();
  ok(crumbTxt.includes(MAIN) && crumbTxt.includes(SUB), `面包屑「主流程 / 子流程名」都在（${crumbTxt.slice(0, 60)}…）`);
  await page.locator('[data-testid="rpa-crumb-0"]').click();
  await page.waitForTimeout(1200);
  const backVal = await page.locator('.builder-head input').inputValue();
  ok(backVal === MAIN, `点面包屑逐级返回主流程（标题=${backVal}）`);
  // 断链：子流程不存在 → 如实提示
  await page.locator('.builder-head button:has-text("收起")').click();
  await page.waitForTimeout(500);
  await page.locator(`.flow-card:has-text("${MISSING}")`).first().locator('button:has-text("编辑")').click();
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  await page.waitForSelector('.scard', { timeout: 30000 }); // 同上：等步骤卡真渲染，不按固定毫秒猜
  await page.locator('[data-testid="rpa-view-subflow"]').click();
  await page.waitForTimeout(800);
  const missErr = (await page.locator('.builder p.err').first().innerText().catch(() => '')).trim();
  ok(missErr.includes('不存在'), `子流程缺失时如实提示（${missErr.slice(0, 50)}）`);
  await page.locator('.builder-head button:has-text("收起")').click();
  await page.waitForTimeout(500);

  // ── 二、批量顺序运行 ──
  await page.locator('[data-testid="rpa-batch-toggle"]').click();
  await page.waitForTimeout(400);
  ok((await page.locator('[data-testid="rpa-batch-bar"]').count()) === 1, '顶栏「批量」开关出多选条');
  for (const n of [A, B, C]) await page.locator(`[data-testid="rpa-batch-chk-${n}"]`).check();
  const runBtn = page.locator('[data-testid="rpa-batch-run"]');
  ok(((await runBtn.innerText()).includes('3')), `选中 3 个后出「顺序运行 3 个」（${await runBtn.innerText()}）`);
  await runBtn.click();
  // 2026-08-18 批量加预演确认页：先核对将跑清单，确认了才真开跑
  await page.waitForSelector('[data-testid="rpa-batch-confirm"]', { timeout: 30000 });
  ok((await page.locator('[data-testid^="rpa-bc-row-"]').count()) === 3, '预演确认页逐个列出 3 个流程');
  await page.locator('[data-testid="rpa-bc-go"]').click();
  await page.waitForSelector('[data-testid="rpa-batch-card"]', { timeout: 30000 });
  const prog1 = (await page.locator('[data-testid="rpa-batch-progress"]').innerText().catch(() => '')).trim();
  ok(/第 \d+\/3 个/.test(prog1), `进度条报第 k/N 个（${prog1}）`);
  await page.waitForSelector('[data-testid="rpa-batch-summary"]', { timeout: 60000 });
  const sum1 = (await page.locator('[data-testid="rpa-batch-summary"]').innerText()).trim();
  ok(sum1.includes('成 2') && sum1.includes('败 1'), `默认跑完全部·汇总成 2 败 1（${sum1}）`);
  ok(!sum1.includes('失败即停'), '默认不带失败即停');
  const items1 = await page.locator('[data-testid^="rpa-batch-item-"]').count();
  ok(items1 === 3, `逐个成败点数 3 条（实际 ${items1}）`);
  const failItems = await page.locator('[data-testid^="rpa-batch-item-"] .step-st.failed').count();
  ok(failItems === 1, `失败的那个如实标红（实际 ${failItems}）`);
  // 勾「失败即停」再跑：到失败那个就停、汇总如实标注
  await page.locator('[data-testid="rpa-batch-stopfail"]').check();
  await page.locator('[data-testid="rpa-batch-run"]').click();
  await page.locator('[data-testid="rpa-bc-go"]').click();
  await page.waitForSelector('[data-testid="rpa-batch-card"]', { timeout: 30000 });
  await page.waitForSelector('[data-testid="rpa-batch-summary"]', { timeout: 60000 });
  const sum2 = (await page.locator('[data-testid="rpa-batch-summary"]').innerText()).trim();
  const items2 = await page.locator('[data-testid^="rpa-batch-item-"]').count();
  ok(sum2.includes('失败即停'), `勾选后失败即停且汇总标注（${sum2}）`);
  ok(items2 < 3, `后面的没再跑（本轮只跑了 ${items2} 个）`);
  ok(sum2.includes('败 1'), `失败那个被如实记上（${sum2}）`);
  // 退出批量收干净
  await page.locator('[data-testid="rpa-batch-card"] .sclose').click();
  await page.locator('[data-testid="rpa-batch-toggle"]').click();
  await page.waitForTimeout(400);
  ok((await page.locator('.batch-chk').count()) === 0, '退出批量后复选框收起');

  // ── 清理 ──
  let cleaned = 0;
  for (const f of created) { await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}`); cleaned++; }
  const left = await api('GET', '/api/rpa/flows');
  const remain = (left.flows || []).filter((f) => f.name.includes(TAG)).length;
  ok(cleaned === created.length && remain === 0, `验收流程全清理（删 ${cleaned} 个·残留 ${remain}）`);
  await page.screenshot({ path: 'test/_rpa-subflow-batch-proof.png', fullPage: false });
  console.log('  [截图] test/_rpa-subflow-batch-proof.png');
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
