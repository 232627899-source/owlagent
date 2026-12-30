// 2026-08-18 RPA 失败步骤修复闭环·无头浏览器亲验（用户「我自己验收」规则）：
// 造一个必失败的流程（读一个不存在的文件）→ 面板点「执行」→ 真跑真失败 → 点「🔧 AI 修复」→
// 差异对照出现（原/新按字段并排·改了的行高亮）→ 点「采纳」落成新版本（版本号+1·步骤真被替换）→ 清理。
// 说明：repair-step 的模型环节在引擎单测里已钉死安全闸与 DSL 拒收；这里 UI 闭环对 repair-step 接口
// 打桩返回一个合法修复版（不烧真实模型额度），其余（建流程/执行/失败/采纳/版本落库）全部真打后端。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-repair.mjs`；打真机 8787 加 `--live`。退出码：全过 0，失败 1，环境 2（含隔离守卫拦下）。
import { artifactsDir } from './_iso-guard.mjs'; // T152：隔离守卫 + 截图统一落临时工件目录
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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
  // 修复版指向的「真实存在的文件」（修复前路径不存在 → 必失败；修复后路径存在 → 差异一眼看清）
  const goodFile = path.join(tmpdir(), 'owlagent-repair-loop-ok.txt');
  writeFileSync(goodFile, '修复闭环验收用', 'utf8');
  const NAME = '修复闭环验收' + String(Date.now()).slice(-6);
  const BAD = 'Z:/owlagent-fix-loop-definitely-missing.txt';

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('dialog', (d) => void d.accept());
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);

  // repair-step 接口打桩：返回一个合法修复版（同 id·参数改为存在的文件·带一条保护字段警告验真展示）
  await page.route('**/api/rpa/flows/*/repair-step', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        warnings: ['字段「idempotency_key」是高危/幂等保护字段，AI 的改动被拒收，已沿用原值'],
        step: {
          id: 's1', kind: 'file.read', risk: 'low',
          params: { path: goodFile },
          success_check: { not_empty: true }, on_error: 'retry',
        },
      }),
    });
  });

  // ① 先进主界面（localStorage 才可用），再 API 造必失败流程（file.read 不存在的路径 → 真跑必失败·不烧模型）
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const created = await page.evaluate(async ([payload]) => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return (await r.json()).flow;
  }, [{
    name: NAME, status: 'draft', risk_level: 'low', version: 1, variables: {}, steps: [
      { id: 's1', kind: 'file.read', risk: 'low', params: { path: BAD }, success_check: { not_empty: true }, on_error: 'retry' },
    ],
  }]);
  ok(!!created?.id, 'API 造出必失败流程');
  const flowId = created.id;

  // ② 开 RPA 面板 → 点「执行」→ 真跑真失败
  ok(await page.locator('input[type="password"]').count() === 0, '登录态进主界面');
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  const card = page.locator(`.flow-card:has-text("${NAME}")`).first();
  await card.waitFor({ timeout: 30000 });
  await card.locator('button:has-text("执行")').first().click();
  const repairBtn = page.locator('.run-actions button:has-text("AI 修复")');
  await repairBtn.waitFor({ timeout: 60000 }); // 失败落定后才出现（run-actions 只在非 running 时渲染全部按钮）
  ok(true, '流程真跑失败（「AI 修复」入口出现）');
  ok((await page.locator('.run-head .badge').first().innerText()).includes('失败'), '状态徽章标「失败」');
  ok(await page.locator('.run-actions button:has-text("问 AI 分析")').count() === 1, '「问 AI 分析」入口仍在（分析链路未动）');

  // ③ 点「AI 修复」→ 差异对照出现
  await repairBtn.click();
  const box = page.locator('.repair-box');
  await box.waitFor({ timeout: 30000 });
  ok(true, '差异对照卡出现（修复版未直接覆盖）');
  ok((await box.locator('.repair-title').innerText()).includes('还未生效'), '标题明示「未生效·采纳才落」');
  ok(await box.locator('.repair-warn:has-text("idempotency_key")').count() === 1, '保护字段警告如实展示');
  const paramsRow = box.locator('tr:has(td.fl:text-is("参数"))');
  ok(await paramsRow.locator('td.new:has-text("owlagent-repair-loop-ok")').count() === 1, '修复后的参数列指向存在的文件');
  ok((await paramsRow.getAttribute('class') || '').includes('changed'), '改了的字段行高亮（changed）');
  const riskRow = box.locator('tr:has(td.fl:text-is("风险级别"))');
  ok(!(await riskRow.getAttribute('class') || '').includes('changed'), '没改的字段行不高亮');
  ok(await box.locator('button:has-text("丢弃")').count() === 1, '「丢弃」按钮在');
  const shot = path.join(artifactsDir('headless-rpa-repair'), '_rpa-repair-proof.png');
  await page.screenshot({ path: shot, fullPage: false }); // 留证：差异对照卡
  console.log('  [截图] ' + shot); // 打绝对路径：证据图挪出工作树也一眼找得到

  // ④ 点「采纳」→ 落成新版本（版本号+1·步骤真被替换）
  await box.locator('button:has-text("采纳")').click();
  await page.waitForTimeout(1500);
  const after = await page.evaluate(async (id) => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows/' + id, { headers: { Authorization: 'Bearer ' + t } });
    return (await r.json()).flow;
  }, flowId);
  ok(after.version === (created.version || 1) + 1, `版本号 +1（${created.version || 1} → ${after.version}·走既有版本链路）`);
  ok(after.steps[0].params.path === goodFile, '失败步骤已被修复版替换（参数真改过来）');
  ok(after.steps[0].id === 's1', '步骤 id 原位保留');
  const versions = await page.evaluate(async (id) => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows/' + id + '/versions', { headers: { Authorization: 'Bearer ' + t } });
    return (await r.json()).versions || [];
  }, flowId);
  ok(versions.length >= 2, `版本历史留了底（${versions.length} 版·可回滚）`);
  ok(await page.locator('.repair-box').count() === 0, '采纳后差异卡收起');

  // ⑤ 清理：停用+归档+删流程；删临时文件
  await page.evaluate(async (id) => {
    const t = localStorage.getItem('owlagent.token');
    for (const st of ['disabled', 'archived']) await fetch('/api/rpa/flows/' + id + '/transition', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: st }) });
    await fetch('/api/rpa/flows/' + id + '/runs', { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
    await fetch('/api/rpa/flows/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
  }, flowId);
  const still = await page.evaluate(async (name) => {
    const t = localStorage.getItem('owlagent.token');
    const r = await fetch('/api/rpa/flows', { headers: { Authorization: 'Bearer ' + t } });
    return ((await r.json()).flows || []).some((f) => f.name === name);
  }, NAME);
  ok(!still, '验收流程与运行历史已清理（不留测试数据）');
  try { unlinkSync(goodFile); } catch { /* 已不在就算删干净 */ }
  let gone = true;
  try { readFileSync(goodFile, 'utf8'); gone = false; } catch { gone = true; }
  ok(gone, '临时文件已删');
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
