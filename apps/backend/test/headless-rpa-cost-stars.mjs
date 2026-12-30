// RPA 运行成本台账 + 模板收藏置顶·无头浏览器亲验（2026-08-18）：
// 隔离数据根起真服务 → 造一个纯内置原语流程真跑一次（wait/assert 不碰外网）→
// 运行账带 duration_ms/step_count/vision_calls/model_calls（真计量·识图 0 如实 0）→
// 流程卡出现「上次运行 X · N 步 · 识图 M 次」→ 历史区顶部一行汇总同口径 →
// 直接往运行账文件追加一条老口径记录（没有成本字段）→ 老记录显示「—」不迁移 →
// 「从模板创建」收藏两张（☆→★）→ 收藏置顶且 localStorage 落 key → 取消收藏顺序复原 → 清理。
// 退出码：全过 0，失败 1，环境 2。绝不碰 ~/.owlagent/app/rpa/recording 真实录制数据（数据根全程隔离在临时目录）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/rpa/flows'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// 纯内置原语步骤：真跑不用任何外部工具/模型（成本台账照样真计时真计数）
const builtinSteps = () => ([
  { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.3 }, success_check: { not_empty: true }, on_error: 'abort' },
  { id: 's2', kind: 'assert.state', risk: 'low', params: { expected: 'ok', actual: 'ok' }, success_check: { not_empty: true }, on_error: 'abort' },
  { id: 's3', kind: 'checkpoint', risk: 'low', success_check: { not_empty: true } },
]);

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-cost-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-cost-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const fs = await import('node:fs');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '' },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  const teardown = () => {
    try { if (!childExited) child.kill(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }
    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    await api('POST', '/api/models/providers', { type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] });
    const SFX = String(Date.now()).slice(-6);
    const NAME_NEW = '无头成本台账' + SFX;   // 新口径：真跑一次
    const NAME_OLD = '无头老账兼容' + SFX;   // 老口径：手写一条没有成本字段的运行账
    const c1 = await api('POST', '/api/rpa/flows', { name: NAME_NEW, risk_level: 'low', steps: builtinSteps() });
    const c2 = await api('POST', '/api/rpa/flows', { name: NAME_OLD, risk_level: 'low', steps: builtinSteps() });
    ok(c1.status === 200 && c1.j.flow?.id, 'API 造流程（新口径）成功');
    ok(c2.status === 200 && c2.j.flow?.id, 'API 造流程（老口径）成功');
    const ID_NEW = c1.j.flow.id, ID_OLD = c2.j.flow.id;

    // ── 一、真跑一次：运行账必须带四个成本计量 ──
    console.log('\n【一】真跑落账');
    const runRes = await api('POST', `/api/rpa/flows/${ID_NEW}/run`, {});
    ok(runRes.status === 200, '流程真跑成功（纯内置原语·不碰外网）');
    const runs = await api('GET', `/api/rpa/flows/${ID_NEW}/runs?n=5`);
    const last = ((runs.j && runs.j.runs) || []).slice(-1)[0];
    ok(!!last, '运行历史读到刚跑的这条账');
    ok(last.status === 'succeeded', '运行整单成功');
    ok(typeof last.duration_ms === 'number' && last.duration_ms >= 0, `总耗时真计时落账（duration_ms=${last.duration_ms}）`);
    ok(last.step_count === 3, `步骤数=3（实记 ${last.step_count}）`);
    ok(last.vision_calls === 0, '识图 0 次如实记 0（没调模型绝不编数）');
    ok(last.model_calls === 0, '模型调用步数 0（纯内置原语）');

    // ── 二、老口径账：直接往运行账文件追加一条没有成本字段的记录 ──
    console.log('\n【二】老账兼容');
    const runsFile = path.join(appData, 'rpa', 'runs', `${ID_OLD}.json`);
    const oldRec = { flow_id: ID_OLD, flow_name: NAME_OLD, status: 'succeeded', steps: [],
      started_at: 1000, finished_at: 73000, error: '' };
    writeFileSync(runsFile, JSON.stringify([oldRec]), 'utf8');
    const flowsAfter = await api('GET', '/api/rpa/flows');
    const oldFlow = ((flowsAfter.j && flowsAfter.j.flows) || []).find((f) => f.id === ID_OLD);
    ok(!!oldFlow?.last_run, '老账流程带出 last_run 摘要');
    ok(oldFlow?.last_run?.duration_ms === undefined && oldFlow?.last_run?.step_count === undefined,
      '老记录没有成本字段就不补写（兼容不迁移·界面显示「—」）');

    // ── 三、界面亲验 ──
    console.log('\n【三】无头浏览器');
    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200)); });
    page.on('dialog', (d) => void d.accept());
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, TOKEN);

    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
    await page.waitForSelector(`[data-testid="flow-card-${NAME_NEW}"]`, { timeout: 10000 });

    const chipNew = page.locator(`[data-testid="flow-card-${NAME_NEW}"] [data-testid="flow-cost-chip"]`);
    const chipTxt = await chipNew.textContent();
    ok(!!chipTxt && chipTxt.includes('3 步') && chipTxt.includes('识图 0 次'), `新账流程卡显示「${(chipTxt || '').trim()}」`);
    ok(!!chipTxt && !chipTxt.includes('—'), '新账每个计量都有真值（没有「—」）');
    const chipOld = page.locator(`[data-testid="flow-card-${NAME_OLD}"] [data-testid="flow-cost-chip"]`);
    const chipOldTxt = await chipOld.textContent();
    ok(!!chipOldTxt && chipOldTxt.includes('— 步') && chipOldTxt.includes('识图 — 次'), `老账流程卡显示「—」占位（${(chipOldTxt || '').trim()}）`);

    // 历史区顶部一行汇总
    await page.locator(`[data-testid="flow-card-${NAME_NEW}"] button:has-text("历史")`).click();
    await page.waitForTimeout(1200);
    const summary = await page.locator(`[data-testid="flow-card-${NAME_NEW}"] .run-summary`).textContent();
    ok(!!summary && summary.includes('上次运行') && summary.includes('3 步') && summary.includes('识图 0 次'),
      `历史顶部汇总行含成本口径（${String(summary || '').trim()}）`);

    // ── 四、模板收藏置顶 ──
    console.log('\n【四】模板收藏置顶');
    await page.locator('button:has-text("从模板创建")').first().click();
    await page.waitForSelector('.tpl-card', { timeout: 30000 });
    const cardNames = async () => page.locator('.tpl-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') || ''));
    const before = await cardNames();
    ok(before.length >= 3, `模板列表有 ${before.length} 张（内置+团队）`);
    const starBtn = (nm) => page.locator(`.tpl-card[data-testid="tpl-card-${nm}"] button[data-testid="tpl-star-${nm}"]`);
    // 收藏第一张和最后一张（中间保持原位——验证只把收藏的提到最前）
    const star1 = before[0].replace('tpl-card-', '');
    const star2 = before[before.length - 1].replace('tpl-card-', '');
    await starBtn(star1).click();
    await starBtn(star2).click();
    await page.waitForTimeout(400);
    const after = await cardNames();
    ok(after[0] === `tpl-card-${star1}` && after[1] === `tpl-card-${star2}`, '收藏的两张置顶且按收藏先后排最前');
    ok(after.length === before.length && new Set(after).size === before.length, '其余模板全保留·一张不丢');
    const midKept = before.slice(1, -1).every((nm) => after.includes(nm));
    ok(midKept, '中间未收藏的模板都还在');
    const starTxt = await starBtn(star1).textContent();
    ok(!!starTxt && starTxt.includes('★'), '收藏后按钮变 ★ 已收藏');
    const ls = await page.evaluate(() => window.localStorage.getItem('owlagent.rpa.tplStars'));
    let ids = [];
    try { ids = JSON.parse(ls || '[]'); } catch { /* 坏 JSON */ }
    ok(ids.length === 2, `localStorage key owlagent.rpa.tplStars 存了 2 个收藏`);
    // 取消收藏 → 顺序复原
    await starBtn(star1).click();
    await starBtn(star2).click();
    await page.waitForTimeout(400);
    const restored = await cardNames();
    ok(JSON.stringify(restored) === JSON.stringify(before), '取消两张收藏后顺序完全复原');

    // ── 清理 ──
    for (const id of [ID_NEW, ID_OLD]) {
      const d = await api('DELETE', `/api/rpa/flows/${id}`);
      ok(d.status === 200, `清理：流程 ${id} 已删`);
    }
    await page.evaluate(() => window.localStorage.removeItem('owlagent.rpa.tplStars'));
    await browser.close();
    teardown();
    console.log(`\n结果：${pass} 过 / ${fail} 败`);
    if (fails.length) { console.log('失败项：' + fails.join('；')); process.exit(1); }
    process.exit(0);
  } catch (e) {
    console.error('HEADLESS_ERROR', e);
    teardown();
    process.exit(1);
  }
}

main();
