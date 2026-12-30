// 2026-08-18 RPA 流程健康体检·无头浏览器亲验（用户「我自己验收」规则）：
// API 造一个含 absolute 定位器＋未声明变量引用＋高危步骤＋未使用变量的流程 → 点顶栏「体检」→
// 弹层报告各计数正确（汇总 N 流程·M 易碎·K 高危；单流程行内易碎/高危/占比/未声明/未使用逐一对上）→
// 复制按钮可用（剪贴板里真有报告文本）→ 关闭 → 清理测试流程。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-health.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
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
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    // 记下 writeText 的实参（剪贴板真写 + 可回读，双保险验内容）
    const w = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (x) => { (window).__clipText = String(x); return w(x); };
  }, token);

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  ok(await page.locator('input[type="password"]').count() === 0, '登录态进主界面');

  // 造验收流程：1 处纯绝对坐标（易碎）＋1 步高危＋引用未声明变量 ${幽灵}＋声明却没用的变量「未用甲」
  const SICK = '体检验收' + String(Date.now()).slice(-6);
  // 先清掉历史验收/调试轮的同前缀残留（体检汇总是全量口径，别让旧数据顶乱计数）
  await page.evaluate(async () => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows', { headers: { Authorization: 'Bearer ' + t } });
    for (const f of ((await r.json()).flows || []).filter((x) => /^体检验收/.test(x.name))) {
      for (const st of ['disabled', 'archived']) await fetch('/api/rpa/flows/' + f.id + '/transition', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: st }) });
      await fetch('/api/rpa/flows/' + f.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
    }
  });
  await page.evaluate(async ([payload]) => {
    const t = localStorage.getItem('owlagent.token');
    await fetch('/api/rpa/flows', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  }, [{
    name: SICK, status: 'draft', risk_level: 'low', version: 1,
    variables: { 未用甲: { desc: '声明了但没人用' } },
    steps: [
      { id: 's1', kind: 'browser.click', risk: 'low', locator: { absolute: '120,340' }, locator_candidates: [{ level: 7, type: 'absolute', value: '120,340' }], params: {}, success_check: { not_empty: true }, on_error: 'retry' },
      { id: 's2', kind: 'file.write', risk: 'high', idempotency_key: 'healthcheck-demo', params: { path: 'C:/tmp/x.txt', text: '你好${幽灵}' }, success_check: { not_empty: true }, on_error: 'retry' },
      { id: 's3', kind: 'browser.click', risk: 'low', locator: { nearby_text: '确定' }, params: {}, success_check: { not_empty: true }, on_error: 'retry' },
    ],
  }]);

  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForSelector(`.flow-card:has-text("${SICK}")`, { timeout: 30000 });

  // 顶栏「体检」按钮 → 报告弹层
  const btn = page.locator('[data-testid="rpa-health-btn"]');
  ok(await btn.count() === 1, '顶栏出现「体检」按钮');
  await btn.click();
  await page.waitForSelector('[data-testid="rpa-health-report"]', { timeout: 30000 });
  const totalTxt = (await page.locator('[data-testid="rpa-health-total"]').innerText()).trim();
  { // 汇总口径：易碎/高危只该来自我们的验收流程（工作区里的既有流程不该被多算）
    const m = /(\d+) 个流程/.exec(totalTxt);
    ok(!!m && Number(m[1]) >= 1 && /1 处易碎/.test(totalTxt) && /1 处高危/.test(totalTxt), `汇总计数正确（现=${totalTxt}）`);
  }
  const advice = (await page.locator('[data-testid="rpa-health-advice"]').innerText()).trim();
  ok(advice.includes('高危') && advice.includes('绝对坐标') && advice.includes('文字定位'), `一句建议点明高危与易碎的出路（现=${advice.slice(0, 30)}…）`);
  const line = page.locator('.health-line', { hasText: SICK }).first();
  ok(await line.count() === 1, '报告里有这个流程的行');
  const lt = await line.innerText();
  ok(lt.includes('易碎定位 1'), `易碎定位计数=1（现=${lt.replace(/\s+/g, ' ')}）`);
  ok(lt.includes('高危 1'), '高危步骤计数=1');
  ok(lt.includes('绝对坐标占 33%'), '绝对坐标步骤占比=33%（1/3 步）');
  ok(lt.includes('未使用变量：未用甲'), '点名未使用变量');
  ok(lt.includes('引用了未声明变量：幽灵'), '点名引用了未声明的变量');
  ok(lt.includes('3 步'), '步骤数列出');

  // 复制报告文本（剪贴板真有货）
  await page.locator('[data-testid="rpa-health-copy"]').click();
  await page.waitForTimeout(400);
  const copied = await page.evaluate(async () => String(window.__clipText || '') || await navigator.clipboard.readText().catch(() => ''));
  ok(copied.includes('RPA 流程体检报告') && copied.includes(SICK) && copied.includes('未使用变量：未用甲') && copied.includes('幽灵'),
    '复制出的纯文本报告完整（含标题/流程名/变量项）');
  ok(((await page.locator('[data-testid="rpa-health-copy"]').textContent()) || '').includes('已复制'), '复制后按钮反馈「已复制」');

  // 关闭弹层
  await page.locator('[data-testid="rpa-health-report"]').locator('button:has-text("关闭")').click();
  await page.waitForTimeout(300);
  ok(await page.locator('[data-testid="rpa-health-report"]').count() === 0, '关闭弹层收起');

  // 清理测试流程
  const n = await page.evaluate(async (pat) => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows', { headers: { Authorization: 'Bearer ' + t } });
    const flows = ((await r.json()).flows || []).filter((f) => pat.test(f.name));
    for (const f of flows) {
      for (const st of ['disabled', 'archived']) await fetch('/api/rpa/flows/' + f.id + '/transition', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: st }) });
      await fetch('/api/rpa/flows/' + f.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
    }
    return flows.length;
  }, new RegExp('^' + SICK + '$'));
  ok(n === 1, '验收流程已清理（不留测试数据）');

  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
