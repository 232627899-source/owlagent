// RPA 版本对比（任选两版）+ 仪表盘概览·无头浏览器亲验（2026-08-18）：
// 隔离数据根起真服务 → 造流程改两版（v1→v2：改 1 步·增 1 步·删 1 步）→ 界面版本历史勾两版 → 对比弹层汇总数与行高亮/字段中文对照逐一对上 →
// 仪表盘：另造一流程真跑 2 次（1 成 1 败）→ 概览页签今日数/成功率/趋势柱（失败红叠层）/常跑榜与真跑记录一致 → 清理。
// 退出码：全过 0，失败 1，环境 2。绝不碰 ~/.owlagent/app/rpa/recording 真实录制数据（数据根全程隔离在临时目录）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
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

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-verov-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-verov-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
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
    const NAME_V = '无头版对比' + SFX;
    const NAME_D = '无头概览' + SFX;

    // ── 一、版本对比素材：造流程（v1）→ 改两处落 v2（改 s2 参数·增 s4·删 s3） ──
    console.log('\n【一】API 造两版流程');
    const v1Steps = () => ([
      { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.2 }, success_check: { not_empty: true }, on_error: 'abort' },
      { id: 's2', kind: 'assert.state', risk: 'low', params: { expected: 'ok', actual: 'ok' }, success_check: { not_empty: true }, on_error: 'skip' },
      { id: 's3', kind: 'checkpoint', risk: 'low', success_check: { not_empty: true } },
    ]);
    const v2Steps = () => ([
      { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.2 }, success_check: { not_empty: true }, on_error: 'abort' },
      { id: 's2', kind: 'assert.state', risk: 'low', params: { expected: 'ok', actual: 'good' }, success_check: { not_empty: true }, on_error: 'skip' },
      { id: 's4', kind: 'checkpoint', risk: 'low', success_check: { not_empty: true } },
    ]);
    const c1 = await api('POST', '/api/rpa/flows', { name: NAME_V, risk_level: 'low', steps: v1Steps() });
    ok(c1.status === 200 && c1.j.flow?.id, 'API 造流程 v1 成功');
    const ID_V = c1.j.flow.id;
    // 先按 v1 真跑一次（成功）再改版——v2 的断言是故意不匹配的（改字段才看得出 diff）
    const rv = await api('POST', `/api/rpa/flows/${ID_V}/run`, {});
    ok(rv.status === 200 && rv.j.run?.status === 'succeeded', '版对比流程真跑成功');
    const u1 = await api('PUT', `/api/rpa/flows/${ID_V}`, { steps: v2Steps() });
    ok(u1.status === 200 && u1.j.flow?.version === 2, `保存后落成 v2（实得 v${u1.j.flow?.version}）`);
    const gv = await api('GET', `/api/rpa/flows/${ID_V}/versions/1`);
    ok(gv.status === 200 && (gv.j.flow?.steps || []).length === 3, '只读取指定版本端点拿得到 v1 全文（3 步）');

    // ── 二、仪表盘素材：该流程真跑 1 次（成功）+ 另一流程真跑 2 次（成 1 败 1） ──
    console.log('\n【二】真跑落账');
    const dSteps = (failIt) => ([
      { id: 'd1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.2 }, success_check: { not_empty: true }, on_error: 'abort' },
      { id: 'd2', kind: 'assert.state', risk: 'low', params: { expected: 'ok', actual: failIt ? 'bad' : 'ok' }, success_check: { not_empty: true }, on_error: 'abort' },
    ]);
    const c2 = await api('POST', '/api/rpa/flows', { name: NAME_D, risk_level: 'low', steps: dSteps(false) });
    const ID_D = c2.j.flow.id;
    ok(c2.status === 200 && ID_D, 'API 造概览流程成功');
    const rd1 = await api('POST', `/api/rpa/flows/${ID_D}/run`, {});
    ok(rd1.status === 200 && rd1.j.run?.status === 'succeeded', '概览流程第一次真跑成功');
    await api('PUT', `/api/rpa/flows/${ID_D}`, { steps: dSteps(true) });
    const rd2 = await api('POST', `/api/rpa/flows/${ID_D}/run`, {});
    ok(rd2.status === 200 && rd2.j.run?.status === 'failed', '概览流程第二次真跑失败');
    const runsD = await api('GET', `/api/rpa/flows/${ID_D}/runs?n=20`);
    const okDur = (runsD.j.runs || []).every((r) => typeof r.duration_ms === 'number' && r.duration_ms > 0);
    ok(okDur, '运行账真计量 duration_ms 都在（概览总耗时有据可依）');

    // ── 三、界面亲验：版本对比 ──
    console.log('\n【三】无头浏览器·版本对比');
    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await ctx.newPage();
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
    await page.waitForSelector(`[data-testid="flow-card-${NAME_V}"]`, { timeout: 10000 });

    await page.locator(`[data-testid="flow-card-${NAME_V}"] button:has-text("⋯")`).click();
    await page.locator(`[data-testid="flow-card-${NAME_V}"] .cmenu-item:has-text("版本历史")`).click();
    await page.waitForSelector('[data-testid="rpa-vercmp-chk-1"]', { timeout: 30000 });
    const verLines = await page.locator('.version-line').count();
    ok(verLines >= 2, `版本历史列出两版（实得 ${verLines} 行）`);
    await page.locator('[data-testid="rpa-vercmp-chk-1"]').check();
    await page.waitForTimeout(200);
    const tip1 = await page.locator('.ver-cmp-tip').textContent();
    ok(!!tip1 && tip1.includes('1/2'), '勾 1 版时提示「已选 1/2」');
    await page.locator('[data-testid="rpa-vercmp-chk-2"]').check();
    await page.locator('[data-testid="rpa-vercmp-btn"]').click();
    await page.waitForSelector('[data-testid="rpa-verdiff"]', { timeout: 10000 });
    const sum = (await page.locator('[data-testid="rpa-verdiff-sum"]').textContent() || '').trim();
    ok(sum.includes('＋1 步') && sum.includes('改 1 步') && sum.includes('删 1 步'), `顶部汇总「v1 → v2：${sum}」三项全对`);
    ok(sum.includes('v1') && sum.includes('v2'), '汇总标注了版本号方向');
    let rows = page.locator('[data-testid="rpa-verdiff-row-0"]');
    const rowCnt = await page.locator('.verdiff-row').count();
    ok(rowCnt === 4, `并排展示 4 行（3 未变/改中的实排·含增删，实得 ${rowCnt}）`);
    const clsOf = async (i) => (await page.locator(`[data-testid="rpa-verdiff-row-${i}"]`).getAttribute('class')) || '';
    const rowsSeq = [];
    for (let i = 0; i < rowCnt; i++) rowsSeq.push(await clsOf(i));
    ok(rowsSeq.filter((c) => c.includes('mod')).length === 1, '恰 1 行「≈修改」高亮');
    ok(rowsSeq.filter((c) => c.includes('add')).length === 1, '恰 1 行「＋新增」高亮');
    ok(rowsSeq.filter((c) => c.includes('del')).length === 1, '恰 1 行「－删除」高亮');
    ok(rowsSeq.filter((c) => c.includes('same')).length === 1, '其余 1 行未变不高亮');
    const modIdx = rowsSeq.findIndex((c) => c.includes('mod'));
    const modTxt = await page.locator(`[data-testid="rpa-verdiff-row-${modIdx}"]`).textContent();
    ok(!!modTxt && modTxt.includes('参数'), '修改步展开按字段中文对照（点名「参数」）');
    ok(!!modTxt && modTxt.includes('ok') && modTxt.includes('good'), '参数字段并排旧值→新值');
    const addIdx = rowsSeq.findIndex((c) => c.includes('add'));
    const addTxt = await page.locator(`[data-testid="rpa-verdiff-row-${addIdx}"]`).textContent();
    ok(!!addTxt && addTxt.includes('checkpoint') && addTxt.includes('—'), '新增步旧侧标「—」新侧列类型');
    void rows;
    await page.locator('[data-testid="rpa-verdiff"] button:has-text("收起对比")').click();
    await page.waitForTimeout(300);

    // ── 四、界面亲验：仪表盘概览 ──
    console.log('\n【四】无头浏览器·仪表盘概览');
    await page.locator('[data-testid="rpa-ov-tab"]').click();
    await page.waitForSelector('[data-testid="rpa-overview"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="rpa-ov-top"]', { timeout: 10000 });
    const cnt = (await page.locator('[data-testid="rpa-ov-count"]').textContent() || '').trim();
    ok(cnt === '3', `今日运行次数 3（实得 ${cnt}）`);
    const rate = (await page.locator('[data-testid="rpa-ov-rate"]').textContent() || '').trim();
    ok(rate === '67%', `今日成功率 67%（成 2/3·实得 ${rate}）`);
    const dur = (await page.locator('[data-testid="rpa-ov-dur"]').textContent() || '').trim();
    ok(dur !== '—' && /秒|ms/.test(dur), `今日总耗时真计量（实得 ${dur}）`);
    const vision = (await page.locator('[data-testid="rpa-ov-vision"]').textContent() || '').trim();
    ok(vision === '—', `今日识图调用没有就如实「—」（实得 ${vision}）`);
    const bars = await page.locator('[data-testid="rpa-ov-trend"] .ov-bar-col').count();
    ok(bars === 14, `近 14 天趋势 14 根柱（实得 ${bars}）`);
    const lastBar = page.locator('[data-testid="rpa-ov-trend"] .ov-bar-col').nth(13);
    ok((await lastBar.getAttribute('data-total')) === '3', '今天那根柱=3 次');
    ok((await lastBar.getAttribute('data-fail')) === '1', '今天那根柱失败叠层=1');
    const failBars = await page.locator('[data-testid="rpa-ov-trend"] .ov-bar-fail').count();
    ok(failBars === 1, `全趋势恰 1 根红失败叠层（实得 ${failBars}）`);
    const emptyBar = page.locator('[data-testid="rpa-ov-trend"] .ov-bar-col').nth(0);
    ok((await emptyBar.getAttribute('data-total')) === '0', '没数据的天空着不编造（首日=0）');
    const topTxt = (await page.locator('[data-testid="rpa-ov-top"]').textContent() || '').trim();
    ok(topTxt.includes(NAME_D) && topTxt.includes('2 次') && topTxt.includes('最近失败'), `常跑榜第 1 名概览流程（2 次·最近失败）`);
    ok(topTxt.includes(NAME_V) && topTxt.includes('1 次') && topTxt.includes('最近成功'), `常跑榜第 2 名版对比流程（1 次·最近成功）`);

    // ── 清理 ──
    for (const id of [ID_V, ID_D]) {
      const d = await api('DELETE', `/api/rpa/flows/${id}`);
      ok(d.status === 200, `清理：流程 ${id} 已删`);
    }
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
