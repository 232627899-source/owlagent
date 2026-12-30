// RPA 干跑 + 运行结果对比·无头浏览器亲验（2026-08-18）：
// 隔离数据根起真服务 → 造一个含「未传变量」步骤的流程 → API 干跑报告 N 步·M 处问题对上 →
// 界面：流程卡⋯菜单「干跑」→ 弹层逐步骤标「干跑通过/干跑发现问题」+ 复制 → 编排器「干跑」按钮同样出报告 →
// 对比：另一个流程真跑两次（第二次改个必失败步骤）→ 历史勾两次运行 → 对比弹层并排逐步骤状态、失败差异行高亮 → 清理。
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
  const TOKEN = 'e2e-rpa-dry-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-dry-'));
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
    const NAME_DRY = '无头干跑' + SFX;
    const NAME_CMP = '无头对比' + SFX;

    // 干跑流程：3 步——第 2 步带一个没传的 ${变量}（结构合法能存，干跑才能提前发现问题）
    const drySteps = () => ([
      { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.2 }, success_check: { not_empty: true }, on_error: 'abort' },
      { id: 's2', kind: 'assert.state', risk: 'low', params: { expected: '${缺失变量}', actual: 'ok' }, success_check: { not_empty: true }, on_error: 'abort' },
      { id: 's3', kind: 'checkpoint', risk: 'low', success_check: { not_empty: true } },
    ]);
    const c1 = await api('POST', '/api/rpa/flows', { name: NAME_DRY, risk_level: 'low', steps: drySteps() });
    ok(c1.status === 200 && c1.j.flow?.id, 'API 造干跑流程成功');
    const ID_DRY = c1.j.flow.id;

    // ── 一、API 干跑 ──
    console.log('\n【一】API 干跑');
    const dry1 = await api('POST', '/api/rpa/dry-run', { id: ID_DRY });
    ok(dry1.status === 200 && dry1.j.ok, 'POST /api/rpa/dry-run（按 id）成功');
    const rep = dry1.j.report || {};
    ok(rep.total === 3, `干跑推演出 3 步（实得 ${rep.total}）`);
    ok(rep.issues === 1, `发现 1 处问题（实得 ${rep.issues}）`);
    const bad = (rep.steps || []).find((s) => s.status === 'problem');
    ok(!!bad && bad.notes.some((n) => String(n).includes('缺失变量') && String(n).includes('没有值')), '问题步的中文原因点名了没值的变量');
    const dry2 = await api('POST', '/api/rpa/dry-run', { flow: { name: '内联草稿', risk_level: 'low', steps: drySteps() } });
    ok(dry2.status === 200 && dry2.j.report?.issues === 1, '干跑也吃未保存的内联 flow（编排器即时干跑）');
    const dryNoArg = await api('POST', '/api/rpa/dry-run', {});
    ok(dryNoArg.status === 400, '既没 id 也没 flow → 400 中文报错');

    // ── 二、对比素材：真跑两次（第二次改个必失败步骤） ──
    console.log('\n【二】真跑两次');
    const cmpSteps = (failIt) => ([
      { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.2 }, success_check: { not_empty: true }, on_error: 'abort' },
      { id: 's2', kind: 'assert.state', risk: 'low', params: { expected: 'ok', actual: failIt ? 'bad' : 'ok' }, success_check: { not_empty: true }, on_error: 'skip' },
      { id: 's3', kind: 'checkpoint', risk: 'low', success_check: { not_empty: true } },
    ]);
    const c2 = await api('POST', '/api/rpa/flows', { name: NAME_CMP, risk_level: 'low', steps: cmpSteps(false) });
    const ID_CMP = c2.j.flow.id;
    ok(c2.status === 200 && ID_CMP, 'API 造对比流程成功');
    const r1 = await api('POST', `/api/rpa/flows/${ID_CMP}/run`, {});
    ok(r1.status === 200 && r1.j.run?.status === 'succeeded', '第一次真跑成功');
    await api('PUT', `/api/rpa/flows/${ID_CMP}`, { steps: cmpSteps(true) });
    const r2 = await api('POST', `/api/rpa/flows/${ID_CMP}/run`, {});
    ok(r2.status === 200 && r2.j.run?.status === 'failed', '改必失败步骤后第二次真跑失败');

    // ── 三、界面亲验 ──
    console.log('\n【三】无头浏览器');
    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });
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
    await page.waitForSelector(`[data-testid="flow-card-${NAME_DRY}"]`, { timeout: 10000 });

    // 流程卡⋯菜单 → 干跑 → 报告弹层
    await page.locator(`[data-testid="flow-card-${NAME_DRY}"] button:has-text("⋯")`).click();
    await page.locator(`[data-testid="flow-card-${NAME_DRY}"] .cmenu-item:has-text("干跑")`).click();
    await page.waitForSelector('[data-testid="rpa-dry-report"]', { timeout: 45000 });
    const totalTxt = await page.locator('[data-testid="rpa-dry-total"]').textContent();
    ok(!!totalTxt && totalTxt.includes('3 步') && totalTxt.includes('1 处问题'), `弹层汇总「${(totalTxt || '').trim()}」`);
    const probLine = page.locator('[data-testid="rpa-dry-line-1"]');
    const probTxt = await probLine.textContent();
    ok(!!probTxt && probTxt.includes('干跑发现问题') && probTxt.includes('缺失变量'), '第 2 步旁标「干跑发现问题」并点名变量');
    const okLine = await page.locator('[data-testid="rpa-dry-line-0"]').textContent();
    ok(!!okLine && okLine.includes('干跑通过'), '其余步骤标「干跑通过」');
    const explain = await page.locator('.dry-explain').textContent();
    ok(!!explain && explain.includes('不真执行任何动作') && explain.includes('校验'), '弹层话术讲清与「校验」的区别');
    await page.locator('[data-testid="rpa-dry-copy"]').click();
    await page.waitForTimeout(500);
    const cpTxt = await page.locator('[data-testid="rpa-dry-copy"]').textContent();
    ok(!!cpTxt && cpTxt.includes('已复制'), '一键复制报告文本');
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    ok(clip.includes('干跑报告') && clip.includes('缺失变量'), '剪贴板文本含报告头与问题原因');
    await page.locator('[data-testid="rpa-dry-report"] button:has-text("关闭")').click();

    // 编排器「干跑」按钮（未保存草稿也能跑）
    await page.locator(`[data-testid="flow-card-${NAME_DRY}"] button:has-text("编辑")`).click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 10000 });
    await page.waitForTimeout(1200); // 等步骤卡反解完
    await page.locator('[data-testid="rpa-builder-dryrun"]').click();
    await page.waitForSelector('[data-testid="rpa-dry-report"]', { timeout: 45000 });
    const total2 = await page.locator('[data-testid="rpa-dry-total"]').textContent();
    ok(!!total2 && total2.includes('1 处问题'), `编排器干跑同样出报告（${(total2 || '').trim()}）`);
    await page.locator('[data-testid="rpa-dry-report"] button:has-text("关闭")').click();
    await page.locator('.builder-head button:has-text("收起")').click();
    page.once('dialog', (d) => void d.accept());
    await page.waitForTimeout(400);

    // 运行历史勾两次 → 对比
    await page.waitForSelector(`[data-testid="flow-card-${NAME_CMP}"]`, { timeout: 10000 });
    await page.locator(`[data-testid="flow-card-${NAME_CMP}"] button:has-text("历史")`).click();
    await page.waitForSelector(`[data-testid="rpa-cmp-chk-0"]`, { timeout: 30000 });
    await page.locator('[data-testid="rpa-cmp-chk-0"]').check();
    await page.waitForTimeout(200);
    const hint1 = await page.locator('.run-summary').textContent();
    ok(!!hint1 && hint1.includes('1/2'), '勾 1 次时出现「再勾一次」提示');
    await page.locator('[data-testid="rpa-cmp-chk-1"]').check();
    await page.locator('[data-testid="rpa-cmp-btn"]').click();
    await page.waitForSelector('[data-testid="rpa-cmp-report"]', { timeout: 10000 });
    const note = await page.locator('[data-testid="rpa-cmp-note"]').textContent();
    ok(!!note && note.includes('多了 1 个失败步'), `差异提示「${(note || '').trim()}」`);
    const rowCls = await page.locator('[data-testid="rpa-cmp-row-1"]').getAttribute('class');
    ok(!!rowCls && rowCls.includes('diff') && rowCls.includes('worse'), '失败差异行高亮（diff+worse）');
    const rowTxt = await page.locator('[data-testid="rpa-cmp-row-1"]').textContent();
    ok(!!rowTxt && rowTxt.includes('完成') && rowTxt.includes('失败'), '并排列出两轮该步状态（完成 vs 失败）');
    const row0Txt = await page.locator('[data-testid="rpa-cmp-row-0"]').textContent();
    ok(!!row0Txt && row0Txt.includes('完成'), '一致行不高亮（两侧都完成）');
    const cls0 = await page.locator('[data-testid="rpa-cmp-row-0"]').getAttribute('class');
    ok(!cls0.includes('diff'), '一致行无 diff 类');
    const summaryTxt = await page.locator('[data-testid="rpa-cmp-summary"]').textContent();
    ok(!!summaryTxt && summaryTxt.includes('对比'), '对比头列出两次运行的时间与整单状态');

    // ── 清理 ──
    await page.locator('[data-testid="rpa-cmp-report"] button:has-text("关闭")').click();
    for (const id of [ID_DRY, ID_CMP]) {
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
