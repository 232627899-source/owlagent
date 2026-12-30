// 回放稳定三件套·无头亲验（2026-08-19）：就绪预检 + 步间节奏 + 重试退避。
// 隔离数据根起真服务（绝不碰 ~/.owlagent 真实数据、绝不碰 8787）：
//   安全闸：先把「操作电脑」能力单元在本实例里关掉——desktop 步骤在引擎网关就被秒拒，
//   全程绝不真碰鼠标键盘（这台是用户真机），但授权/预检/节奏/退避/记账全链都是真跑的。
// 断言面：预检口（缺窗点名/窗口齐直跑/分辨率变了提示点偏/已自动启用亮出）→ UI 弹卡「仍然执行」→
//   步间节奏三档实测（600≥550ms·0 紧凑·默认 300）→ 重试退避（1s/2s·节奏写进运行账）→ ⋯菜单「回放节奏」→ 清理全净。
// 退出码：全过 0，失败 1，环境 2。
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
async function waitReady(base, ms = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/rpa/flows'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const GONE_WIN = '绝不存在的窗口甲乙丙12345';
// desktop.click 步：网关已关「操作电脑」→ 秒拒（refused），绝不真动鼠标键盘；window 不存在只影响预检与切窗注记
const dc = (id, win) => ({
  id, kind: 'desktop.click', risk: 'low',
  locator: { absolute: '10,10' },
  params: { action: 'click', ...(win ? { window: win } : {}) },
  success_check: { not_empty: true }, on_error: 'skip',
});

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-stab-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-stab-'));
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

  const SFX = String(Date.now()).slice(-5);
  const ids = [];
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }
    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };
    // 假 provider 绕过首启向导 + 关掉「操作电脑」能力单元（安全闸：desktop 步秒拒·真机零动作）
    await api('POST', '/api/models/providers', { type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] });
    const dis = await api('PUT', '/api/tools/settings', { disabled: ['operate_computer'] });
    ok(dis.status === 200 && (dis.j?.disabled || []).includes('operate_computer'), '安全闸：本实例已关「操作电脑」（desktop 步绝不真动手）');

    const mkFlow = async (name, extra) => {
      const r = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', ...extra });
      const id = r.j?.flow?.id || '';
      if (id) ids.push(id);
      return { id, ok: r.status === 200, err: JSON.stringify(r.j).slice(0, 120) };
    };

    // ── 造流程 ──
    const F1 = await mkFlow(`稳验缺窗${SFX}`, { steps: [dc('a1', GONE_WIN), dc('a2', GONE_WIN)] });
    const F2 = await mkFlow(`稳验纯等待${SFX}`, { steps: [
      { id: 'w1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.1 }, success_check: { not_empty: true }, on_error: 'abort' },
    ] });
    const F3 = await mkFlow(`稳验分辨率${SFX}`, { steps: [dc('c1')], recording_metadata: { screen_w: 640, screen_h: 480, quality_score: 0.5 } });
    const F4 = await mkFlow(`稳验节奏600${SFX}`, { pacing_ms: 600, steps: [dc('p1', GONE_WIN), dc('p2', GONE_WIN)] });
    const F5 = await mkFlow(`稳验节奏0${SFX}`, { pacing_ms: 0, steps: [dc('q1', GONE_WIN), dc('q2', GONE_WIN)] });
    const F6 = await mkFlow(`稳验节奏默认${SFX}`, { steps: [dc('r1', GONE_WIN), dc('r2', GONE_WIN)] });
    const F7 = await mkFlow(`稳验退避${SFX}`, { steps: [{ ...dc('t1', GONE_WIN), on_error: 'retry' }] });
    ok(F1.ok && F2.ok && F3.ok && F4.ok && F5.ok && F6.ok && F7.ok, 'API 造出 7 个验收流程');

    // ── A. 预检口（API）──
    console.log('\n【A】就绪预检·API');
    const p1 = await api('POST', `/api/rpa/flows/${F1.id}/precheck`, {});
    ok(p1.status === 200 && p1.j?.ok === true, 'F1 预检接口 200');
    const iss1 = (p1.j?.issues || []);
    // macOS 没给权限、Linux 不是 X11 桌面时看不到窗口，预检要说清为什么操作不了，不能编造「缺窗口」
    const blind = iss1.some((i) => i.type === 'desktop_unavailable' && String(i.label).length > 10);
    ok(process.platform !== 'win32' && blind || iss1.some((i) => i.type === 'window_missing' && String(i.label).includes(GONE_WIN)), '缺哪个窗口点名哪个；看不到窗口时说清原因');
    ok((p1.j?.granted || []).includes('操作电脑'), '预检报告亮出「已自动启用：操作电脑」（管理员 RPA 默认授权面）');
    const p2 = await api('POST', `/api/rpa/flows/${F2.id}/precheck`, {});
    ok(p2.status === 200 && (p2.j?.issues || []).length === 0, '纯等待流程：无 ⚠ 项（前端将直接开跑不打扰）');
    const p3 = await api('POST', `/api/rpa/flows/${F3.id}/precheck`, {});
    const iss3 = (p3.j?.issues || []);
    const noScreen = process.platform !== 'win32' && !p3.j?.screen?.w; // 显示器休眠时读不到尺寸，不能说变没变
    ok(noScreen || iss3.some((i) => i.type === 'resolution_changed' && String(i.label).includes('点偏')),
      `分辨率变了提示「可能点偏」（issues=${JSON.stringify(iss3).slice(0, 120)}）`);
    ok(p3.j?.screen?.changed === !noScreen && p3.j?.screen?.recorded_w === 640, 'screen 如实报：变了 + 录制时 640');
    const p404 = await api('POST', '/api/rpa/flows/rpa_no_such/precheck', {});
    ok(p404.status === 404, '不存在的流程预检如实 404');

    // ── B. 步间节奏（API 实测运行耗时）──
    console.log('\n【B】步间节奏·实测');
    const run4 = await api('POST', `/api/rpa/flows/${F4.id}/run`, {});
    ok(run4.status === 200 && (run4.j?.run?.duration_ms ?? 0) >= 550, `节奏 600：两个桌面步间隔实测达标（全程 ${run4.j?.run?.duration_ms}ms）`);
    const run5 = await api('POST', `/api/rpa/flows/${F5.id}/run`, {});
    const d5 = run5.j?.run?.duration_ms ?? 99999;
    ok(run5.status === 200 && d5 < 450, `节奏 0（紧凑）：不加等待（全程 ${d5}ms）`);
    const run6 = await api('POST', `/api/rpa/flows/${F6.id}/run`, {});
    const d6 = run6.j?.run?.duration_ms ?? 0;
    ok(run6.status === 200 && d6 >= 240, `默认节奏 300：老流程不设也自带（全程 ${d6}ms）`);
    const det4 = (run4.j?.run?.steps || [])[1]?.detail || '';
    ok(String(det4).includes('步间节奏'), '留了空档的步子运行账里如实注明「步间节奏」');

    // ── C. 重试退避（API）──
    console.log('\n【C】重试退避·实测');
    const run7 = await api('POST', `/api/rpa/flows/${F7.id}/run`, {});
    const det7 = String((run7.j?.run?.steps || [])[0]?.detail || '');
    ok((run7.j?.run?.duration_ms ?? 0) >= 2900, `退避真等了（1s+2s·全程 ${run7.j?.run?.duration_ms}ms）`);
    ok(det7.includes('第 1 次重试前等 1 秒') && det7.includes('第 2 次重试前等 2 秒') && det7.includes('仍失败'),
      '重试节奏如实写进该步运行账');
    const runs7 = await api('GET', `/api/rpa/flows/${F7.id}/runs?n=1`);
    const last7 = (runs7.j?.runs || [])[0] || {};
    ok(String(JSON.stringify(last7)).includes('第 2 次重试前等 2 秒'), '运行历史里也留得住退避账');
    ok((last7.precheck?.issues || []).some((i) => i.type === (blind ? 'desktop_unavailable' : 'window_missing')), '运行账开头带预检结果（无人值守路径不弹卡的替代留痕）');

    // ── D. UI：弹卡/直跑/节奏菜单 ──
    console.log('\n【D】UI·预检弹卡与回放节奏菜单');
    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    page.on('dialog', (d) => void d.accept());
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(700);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(600);
    await page.locator('text=RPA 流程自动化').first().click({ timeout: 45000 });
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
    await page.waitForTimeout(1200);

    // D1：缺窗流程点「执行」→ 预检卡弹出（项+后果+已自动启用+两个按钮）
    const cardF1 = page.locator(`[data-testid="flow-card-稳验缺窗${SFX}"]`).first();
    await cardF1.locator('button:has-text("▶ 执行")').first().click();
    await page.waitForSelector('[data-testid="rpa-precheck-card"]', { timeout: 10000 });
    ok(true, 'F1 点「执行」→ 预检卡弹出（有 ⚠ 才弹）');
    ok((await page.locator('[data-testid="rpa-precheck-issue"]').allTextContents()).join('').includes(blind ? '操作' : GONE_WIN), '预检卡点名缺的窗口，或说清为什么操作不了');
    ok((await page.locator('[data-testid="rpa-precheck-granted"]').first().textContent() || '').includes('操作电脑'), '预检卡亮出「已自动启用：操作电脑」');
    await page.locator('[data-testid="rpa-precheck-go"]').click();
    await page.waitForTimeout(400);
    ok(await page.locator('[data-testid="rpa-precheck-card"]').count() === 0, '「仍然执行」→ 卡收起、真开跑');
    // 等跑完（desktop 步秒拒·失败也是真账），验证账落了
    let runSeen = null;
    for (let i = 0; i < 40; i++) {
      const rr = await api('GET', `/api/rpa/flows/${F1.id}/runs?n=1`);
      runSeen = (rr.j?.runs || [])[0] || null;
      if (runSeen && runSeen.status) break;
      await page.waitForTimeout(500);
    }
    ok(!!runSeen && (runSeen.steps || []).length === 2, `「仍然执行」后真跑并落账（status=${runSeen?.status}·${(runSeen?.steps || []).length} 步）`);

    // D2：无 ⚠ 流程点「执行」→ 不弹卡直跑
    const cardF2 = page.locator(`[data-testid="flow-card-稳验纯等待${SFX}"]`).first();
    await cardF2.locator('button:has-text("▶ 执行")').first().click();
    await page.waitForTimeout(1500);
    ok(await page.locator('[data-testid="rpa-precheck-card"]').count() === 0, 'F2 无 ⚠ 项：不弹卡直接开跑（不打扰）');
    let ok2 = null;
    for (let i = 0; i < 30; i++) {
      const rr = await api('GET', `/api/rpa/flows/${F2.id}/runs?n=1`);
      ok2 = (rr.j?.runs || [])[0] || null;
      if (ok2?.status === 'succeeded') break;
      await page.waitForTimeout(400);
    }
    ok(ok2?.status === 'succeeded', 'F2 真跑成功落账');

    // D3：⋯菜单「回放节奏」三档弹层
    const openCardMenu = async (card, ms = 6000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        await card.locator('button:has-text("⋯")').first().dispatchEvent('click').catch(() => null);
        await page.waitForTimeout(250);
        if (await card.locator('.card-menu').count()) return true;
      }
      return false;
    };
    const cardF4 = page.locator(`[data-testid="flow-card-稳验节奏600${SFX}"]`).first();
    ok(await openCardMenu(cardF4), 'F4 ⋯菜单打开');
    const pacingItem = cardF4.locator('[data-testid="rpa-flow-pacing"]');
    ok((await pacingItem.textContent() || '').includes('回放节奏'), '⋯菜单有「回放节奏」项');
    await pacingItem.click();
    await page.waitForSelector('[data-testid="rpa-pacing-overlay"]', { timeout: 5000 });
    ok(await page.locator('[data-testid="rpa-pacing-0"]').count() === 1
      && await page.locator('[data-testid="rpa-pacing-300"]').count() === 1
      && await page.locator('[data-testid="rpa-pacing-1000"]').count() === 1, '节奏弹层三档齐全（紧凑/默认/稳）');
    await page.locator('[data-testid="rpa-pacing-0"]').click();
    await page.waitForTimeout(1200);
    const f4after = await api('GET', `/api/rpa/flows/${F4.id}`);
    ok(f4after.j?.flow?.pacing_ms === 0, '选「紧凑」真存进流程（pacing_ms=0）');
    await page.screenshot({ path: 'test/_rpa-stability-proof.png' });
    await browser.close();

    // ── E. 清理全净 ──
    console.log('\n【E】清理');
    let cleaned = 0;
    for (const id of ids) {
      const r = await api('DELETE', `/api/rpa/flows/${id}`);
      if (r.status === 200) cleaned++;
    }
    ok(cleaned === ids.length, `7 个验收流程全删净（${cleaned}/${ids.length}）`);
    const left = await api('GET', '/api/rpa/flows');
    ok(((left.j?.flows || []).filter((f) => String(f.name || '').includes(`验`)).length) === 0, '流程列表无残留');

    teardown();
    console.log(`\n通过 ${pass} · 失败 ${fail}`);
    if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
  } catch (e) {
    console.error('环境失败：', e);
    teardown();
    process.exit(2);
  }
}
main();
