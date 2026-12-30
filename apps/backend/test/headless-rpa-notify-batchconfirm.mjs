// RPA 运行结果通知 + 批量预演确认·无头浏览器亲验（用户「我自己验收」规则）。
// 1) 通知设置：默认关 → 开启+选「钉钉」（钉钉不支持主动推 → 只进待补发队列·当场清理·绝不真发外部消息）→
//    跑一个必失败流程 → 运行结果页如实露「通知未送达+一句中文汇总」（流程名·失败·失败在第几步·耗时）；发送失败绝不影响运行结果本身。
// 2) 批量预演确认：勾 4 个（1 个高危·1 个易碎）→「顺序运行」先弹确认页（逐行·风险汇总）→ 取消不跑 → 撤选高危再确认真跑 3 个。
// 3) 通知设置测完恢复原值；待补发队列里的验收条目当场清掉；流程测完全删。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-notify-batchconfirm.mjs`；打真机 8787 加 `--live`。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync } from 'node:fs';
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
async function mkFlow(name, steps, variables) {
  const r = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', steps, variables });
  if (r.flow?.id) created.push({ id: r.flow.id, name });
  return r.flow;
}

async function main() {
  const TAG = String(Date.now()).slice(-6);
  const orig = await api('GET', '/api/rpa/notify-settings'); // 先存原设置，测完恢复（绝不弄丢用户的配置）
  await api('PUT', '/api/rpa/notify-settings', { enabled: false, channel: '', onSuccess: false }); // 从「关」起验（原值测完恢复）
  const MUST_FAIL = `通知失败验收${TAG}`;
  const OK1 = `通知批量好A${TAG}`;
  const OK2 = `通知批量好B${TAG}`;
  const HIGHBAD = `通知高危易碎${TAG}`;
  // ── 造数：必失败流程（第 2 步断言必败·低风险不卡审批）+ 两个小流程（OK1 带易碎绝对坐标定位）+ 高危易碎流程（只验确认页·不真跑）──
  await mkFlow(MUST_FAIL, [
    step('s1', 'wait.timeout', { seconds: 1 }),
    step('s2', 'assert.text', { expected: '必好无疑', actual: '这一步不好' }),
  ], { 城市: { desc: '示例变量', type: 'string', default: '无锡' } });
  await mkFlow(OK1, [
    step('s1', 'wait.timeout', { seconds: 1 }, { locator: { absolute: { x: 120, y: 80 } } }),
  ]);
  await mkFlow(OK2, [step('s1', 'wait.timeout', { seconds: 1 })]);
  await mkFlow(HIGHBAD, [
    step('s1', 'browser.click', { text: '删除' }, { risk: 'high', idempotency_key: 'notify_verify_once' }),
  ]);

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

  // ── 一、通知设置：默认关 → 开 → 选「钉钉」（钉钉不支持主动推→只排队·不真发·测完清）──
  await page.locator('[data-testid="rpa-notify-btn"]').click();
  await page.waitForSelector('[data-testid="rpa-notify-bar"]', { timeout: 30000 });
  ok((await page.locator('[data-testid="rpa-notify-channel"]').count()) === 0, '默认关时不露渠道选择（安静极简）');
  await page.locator('[data-testid="rpa-notify-enabled"]').check();
  await page.waitForTimeout(600);
  ok((await page.locator('[data-testid="rpa-notify-channel"]').count()) === 1, '开启后露出渠道选择');
  await page.locator('[data-testid="rpa-notify-channel"]').selectOption('钉钉');
  await page.waitForTimeout(600);
  const saved = await api('GET', '/api/rpa/notify-settings');
  ok(saved.enabled === true && saved.channel === '钉钉' && saved.onSuccess === false, `设置已落库（渠道=${saved.channel}·成功不通知）`);
  ok((await page.locator('[data-testid="rpa-notify-bar"]').innerText()).includes('失败必通知'), '设置条如实注明「失败必通知·成功静默」');

  // ── 二、跑必失败流程 → 通知文本断言（钉钉只进待补发队列·不真发；失败不影响运行结果）──
  await page.locator(`.flow-card:has-text("${MUST_FAIL}")`).first().locator('button:has-text("执行")').click();
  await page.locator('.runvars-actions button:has-text("开始执行")').click(); // 声明了输入变量 → 填参弹层按默认值开跑
  await page.waitForSelector('[data-testid^="rpa-run-notify-"]', { timeout: 60000 });
  const note = (await page.locator('[data-testid^="rpa-run-notify-"]').first().innerText()).trim();
  ok(note.includes('未送达'), `未连通道如实报「未送达」（${note.slice(0, 40)}…）`);
  ok(note.includes(MUST_FAIL) && note.includes('失败'), `通知文本带流程名+成败（${note.slice(0, 60)}…）`);
  ok(/失败在第 2 步/.test(note), `通知文本报失败在第几步（含「失败在第 2 步」）`);
  ok(/耗时 [\d.]+秒|耗时 \d+分/.test(note), '通知文本带耗时');
  const stBadge = (await page.locator('.run-pane .run-head .badge').first().innerText()).trim();
  ok(stBadge.includes('失败'), `运行结果本身仍是失败（badge=${stBadge}·通知环节没伤运行）`);
  await page.locator('.run-head .pane-x').click();
  await page.waitForTimeout(400);

  // ── 三、批量预演确认页 ──
  await page.locator('[data-testid="rpa-batch-toggle"]').click();
  await page.waitForTimeout(400);
  for (const n of [MUST_FAIL, OK1, OK2, HIGHBAD]) await page.locator(`[data-testid="rpa-batch-chk-${n}"]`).check();
  await page.locator('[data-testid="rpa-batch-run"]').click();
  await page.waitForSelector('[data-testid="rpa-batch-confirm"]', { timeout: 30000 });
  ok((await page.locator('[data-testid^="rpa-bc-row-"]').count()) === 4, '确认页逐个列出 4 个将跑流程');
  const row0 = (await page.locator('[data-testid="rpa-bc-row-0"]').innerText()).trim();
  ok(row0.includes(MUST_FAIL) && row0.includes('未分组'), `首行带流程名+组（${row0.slice(0, 40)}…）`);
  ok(row0.includes('变量 城市=无锡'), '首行带变量默认值摘要');
  const highRow = page.locator(`.bc-row:has-text("${HIGHBAD}")`);
  ok((await highRow.locator('.badge.danger').count()) === 1, `高危步骤数如实点名（${HIGHBAD}·高危 1 步）`);
  const row1 = (await page.locator(`.bc-row:has-text("${OK1}")`).innerText()).trim();
  ok(row1.includes('易碎 1 处'), `易碎定位器数如实点名（${row1.slice(0, 50)}…）`);
  const bcSum = (await page.locator('[data-testid="rpa-batch-confirm"]').innerText()).trim();
  ok(bcSum.includes('1 个含高危步骤') && bcSum.includes('1 个定位器易碎'), `顶部风险汇总一句（${bcSum.split('\n')[1] || ''}）`);
  // 取消：绝不开跑
  await page.locator('[data-testid="rpa-bc-cancel"]').click();
  await page.waitForTimeout(600);
  ok((await page.locator('[data-testid="rpa-batch-card"]').count()) === 0, '「再想想」取消后绝不开跑');
  // 高危那个撤选（真跑留低风险的三个），确认：真跑
  await page.locator(`[data-testid="rpa-batch-chk-${HIGHBAD}"]`).uncheck();
  await page.locator('[data-testid="rpa-batch-run"]').click();
  await page.waitForSelector('[data-testid="rpa-batch-confirm"]', { timeout: 30000 });
  await page.locator('[data-testid="rpa-bc-go"]').click();
  await page.waitForSelector('[data-testid="rpa-batch-summary"]', { timeout: 90000 });
  const sum = (await page.locator('[data-testid="rpa-batch-summary"]').innerText()).trim();
  ok(sum.includes('成 2') && sum.includes('败 1'), `确认后真跑·汇总成 2 败 1（${sum}）`);
  await page.locator('[data-testid="rpa-batch-card"] .sclose').click();
  await page.locator('[data-testid="rpa-batch-toggle"]').click();

  // ── 清理：恢复通知设置 + 清待补发队列里的验收条目（绝不真发出去）+ 删验收流程 ──
  await api('PUT', '/api/rpa/notify-settings', orig && typeof orig === 'object' ? orig : { enabled: false });
  const restored = await api('GET', '/api/rpa/notify-settings');
  ok(!!restored.enabled === !!orig.enabled && (restored.channel || '') === (orig.channel || ''), `通知设置恢复原值（enabled=${restored.enabled}·channel=${restored.channel}）`);
  try {
    const pendFile = path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'pending-delivery.json');
    const pend = JSON.parse(readFileSync(pendFile, 'utf8'));
    let removed = 0;
    for (const k of Object.keys(pend.queues || {})) {
      const before = (pend.queues[k] || []).length;
      pend.queues[k] = (pend.queues[k] || []).filter((it) => !String(it?.text || '').includes(TAG));
      removed += before - pend.queues[k].length;
    }
    if (removed) writeFileSync(pendFile, JSON.stringify(pend, null, 2), 'utf8');
    ok(true, `待补发队列验收条目已清（清 ${removed} 条·绝不真发）`);
  } catch (e) {
    ok(false, `清待补发队列失败：${String(e).slice(0, 80)}`);
  }
  let cleaned = 0;
  for (const f of created) { await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}`); cleaned++; }
  const left = await api('GET', '/api/rpa/flows');
  const remain = (left.flows || []).filter((f) => f.name.includes(TAG)).length;
  ok(cleaned === created.length && remain === 0, `验收流程全清理（删 ${cleaned} 个·残留 ${remain}）`);
  await page.screenshot({ path: 'test/_rpa-notify-batchconfirm-proof.png', fullPage: false });
  console.log('  [截图] test/_rpa-notify-batchconfirm-proof.png');
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
