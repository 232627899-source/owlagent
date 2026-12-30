// 删除/编辑按钮可达性验收（2026-08-19 用户真机反馈「这个测试的流程怎么没有删除按钮…包括编辑按钮也没有」）：
// 根因＝已停用（disabled）态的流程卡把两个按钮都藏了。修复口径：编辑全状态可见；删除除 published 外一步可达
// （published 保「先停用再删」两步·防误删正在定时/链式跑的正式流程）；删除＝干净删除（运行账+版本底一并清）。
// 隔离数据根起真服务（绝不碰 ~/.owlagent 真机数据）→ API 造流程走完整生命周期 → UI 逐态断言按钮 → 真点删除。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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

// 纯内置原语步骤：不碰外网不碰模型
const builtinSteps = () => ([
  { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.2 }, success_check: { not_empty: true }, on_error: 'abort' },
]);

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-del-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-del-'));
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
    // 配一个假 provider：全新实例首启有「配置大模型」五步向导拦路（同 cost-stars 验收的做法）
    await api('POST', '/api/models/providers', { type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] });
    const mkFlow = async (name) => {
      const r = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', steps: builtinSteps() });
      return { id: r.j?.flow?.id || '', ok: r.status === 200, err: JSON.stringify(r.j).slice(0, 100) };
    };
    const to = async (id, sts) => {
      for (const st of sts) {
        const r = await api('POST', `/api/rpa/flows/${id}/transition`, { status: st });
        if (r.status !== 200) console.log('  [transition]', st, r.status, JSON.stringify(r.j).slice(0, 90));
      }
      return (await api('GET', `/api/rpa/flows/${id}`)).j?.flow?.status;
    };

    // 造好三张卡：A→disabled（用户真机实况）·B→published ·C 留草稿
    const SFX = String(Date.now()).slice(-5);
    const A = await mkFlow('删验停用态' + SFX);
    const B = await mkFlow('删验发布态' + SFX);
    const C = await mkFlow('删验草稿态' + SFX);
    ok(A.ok && B.ok && C.ok, 'API 造出三张流程卡（' + (A.ok && B.ok && C.ok ? 'ok' : A.err + B.err + C.err) + '）');
    ok(await to(A.id, ['testing', 'review', 'published', 'disabled']) === 'disabled', '流程A 走完整生命周期到 disabled（真机实况复刻）');
    ok(await to(B.id, ['testing', 'review', 'published']) === 'published', '流程B 到 published');

    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 160)); });
    page.on('dialog', (d) => void d.accept());
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, TOKEN);
    const openRpa = async () => {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.locator('main.stage').waitFor({ state: 'visible' });
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByRole('searchbox', { name: '搜索设置与工具' }).fill('RPA');
      await page.locator('text=RPA 流程自动化').first().click({ timeout: 45000 });
      await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
    };
    await openRpa();

    // 先等本次删除的真实响应，再核对页面刷新和服务端状态，慢请求不会被提前判为删除失败。
    const deleteCard = async (card, id, label) => {
      const expected = new URL('/api/rpa/flows/' + encodeURIComponent(id), BASE);
      const [response] = await Promise.all([
        page.waitForResponse((r) => {
          const url = new URL(r.url());
          return r.request().method() === 'DELETE'
            && url.origin === expected.origin && url.pathname === expected.pathname;
        }, { timeout: 30000 }),
        card.locator('.flow-actions button:has-text("删除")').first().click(),
      ]);
      ok(response.status() === 200, label + ' 删除响应为 200（实际 ' + response.status() + '）');
      if (response.status() === 200) await card.waitFor({ state: 'detached', timeout: 30000 });
    };

    // ── 场景A：disabled 态——编辑+删除都该在（修复前全藏·用户找不到的正主）──
    console.log('\n【A】停用态（真机实况）');
    const cardA = page.locator(`[data-testid="flow-card-删验停用态${SFX}"]`).first();
    await cardA.waitFor({ state: 'visible', timeout: 10000 });
    ok(await cardA.count() === 1, 'A 卡片在列表里');
    ok(await cardA.locator('.flow-actions button:has-text("编辑")').count() === 1, '停用态：编辑按钮在（修复前藏）');
    ok(await cardA.locator('.flow-actions button:has-text("删除")').count() === 1, '停用态：删除按钮在（修复前藏）');
    await deleteCard(cardA, A.id, 'A');
    const dumpCards = async (tag) => {
      const names = await page.locator('.flow-card strong').allTextContents();
      const empty = await page.locator('.empty, .onboard').count();
      console.log(`  [dump@${tag}] cards=${JSON.stringify(names)} empty/onboard=${empty}`);
    };
    await dumpCards('A删后');
    ok(await page.locator(`[data-testid="flow-card-删验停用态${SFX}"]`).count() === 0, '点了删除：卡片真消失');
    ok((await api('GET', `/api/rpa/flows/${A.id}`)).status === 404, 'API 复核：A 已删净（404）');

    // ── 场景B：published 保两步——无删除·有停用指路；停用后删除出现 ──
    console.log('\n【B】发布态（两步守卫）');
    const cardB = page.locator(`[data-testid="flow-card-删验发布态${SFX}"]`).first();
    // 卡片按钮渲染到位再断言（2026-08-21：重载下列表刷新慢，固定睡后的瞬时 count 会偶发漏检）
    await cardB.locator('.flow-actions button').first().waitFor({ state: 'visible', timeout: 10000 });
    ok(await cardB.count() === 1, 'B 卡片在列表里');
    ok(await cardB.locator('.flow-actions button:has-text("删除")').count() === 0, '发布态：没有删除按钮（防误删正在定时/链式跑的正式流程）');
    ok(await cardB.locator('.flow-actions button:has-text("编辑")').count() === 1, '发布态：编辑也在（版本底兜着·改坏可回滚）');
    ok(await cardB.locator('.flow-actions button:has-text("停用")').count() === 1, '发布态：给「停用」指第一步');
    await cardB.locator('.flow-actions button:has-text("停用")').first().click();
    await page.locator(`[data-testid="flow-card-删验发布态${SFX}"] .flow-actions button:has-text("删除")`).first()
      .waitFor({ state: 'visible', timeout: 10000 });
    const cardB2 = page.locator(`[data-testid="flow-card-删验发布态${SFX}"]`).first();
    ok(await cardB2.locator('.flow-actions button:has-text("删除")').count() === 1, '停用后：删除按钮出现（两步守卫兑现）');
    await deleteCard(cardB2, B.id, 'B');
    ok(await cardB2.count() === 0, '停用后删除：B 卡片真消失');
    ok((await api('GET', `/api/rpa/flows/${B.id}`)).status === 404, 'B 也删净');

    // ── 场景C：草稿态照旧两按钮都在（不回退既有能力）──
    console.log('\n【C】草稿态（回归）');
    await page.locator(`[data-testid="flow-card-删验草稿态${SFX}"]`).first().waitFor({ state: 'visible', timeout: 10000 });
    const cardC = page.locator(`[data-testid="flow-card-删验草稿态${SFX}"]`).first();
    ok(await cardC.locator('.flow-actions button:has-text("删除")').count() === 1
      && await cardC.locator('.flow-actions button:has-text("编辑")').count() === 1, '草稿态：删除+编辑照旧都在');
    ok((await api('DELETE', `/api/rpa/flows/${C.id}`)).status === 200, 'C 清理（草稿删·按钮路径 A/B 已真点过）');

    await page.screenshot({ path: 'test/_rpa-delany-proof.png' });
    await browser.close();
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
