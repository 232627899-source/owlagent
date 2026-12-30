// RPA 团队模板可见性·无头真跑（2026-08-19「一键存为团队模板（管理员可设可见性）」兑现轮）：
// 隔离数据根起真服务 → 管理员造流程 → 面板⋯「存为模板」弹层勾「仅管理员可见」真存 →
// 模板卡「仅管理员」徽标 → 一键切回全员 → 造普通用户真登录 →
// 普通用户模板列表里 admin 模板整条不出现 → 切回全员后出现 → 猜 ID 实例化 403 →
// 实例化全员模板成功（流程落自己工作区）→ 改可见性口 403 → 热度榜隐藏 admin 行 → 清理全净。
// 退出码：全过 0，失败 1，环境 2。绝不碰 ~/.owlagent 真实数据（数据根全程隔离在临时目录）·绝不碰 8787。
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
const steps = () => ([{ id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.1 }, success_check: { not_empty: true } }]);

async function openRpa(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForTimeout(600);
}

let BASE = '';
async function main() {
  const PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-tplvis-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-tplvis-'));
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
    const api = async (m, p, b, tok = TOKEN) => {
      const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };
    await api('POST', '/api/models/providers', { type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] });

    // ── 一、管理员造流程 + 面板存模板（勾仅管理员可见）──
    console.log('\n【一】管理员·存模板弹层');
    const SFX = String(Date.now()).slice(-6);
    const NAME = '无头可见性' + SFX;
    const c = await api('POST', '/api/rpa/flows', { name: NAME, risk_level: 'low', steps: steps() });
    ok(c.status === 200 && c.j.flow?.id, '管理员造流程成功');
    const FID = c.j.flow.id;

    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    await page.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, TOKEN);
    await openRpa(page);
    const card = page.locator('.flow-card', { hasText: NAME }).first();
    await card.locator('.menu-wrap button', { hasText: '⋯' }).click();
    await page.locator('.card-menu button', { hasText: '存为模板（留团队）' }).click();
    await page.waitForSelector('[data-testid="rpa-save-tpl"]', { timeout: 30000 });
    ok(true, '「存为模板」出小弹层（管理员）');
    ok(await page.locator('[data-testid="rpa-save-tpl-adminonly"]').count() === 1, '管理员弹层里有「仅管理员可见」勾选（默认不勾）');
    const checked = await page.locator('[data-testid="rpa-save-tpl-adminonly"]').isChecked();
    ok(checked === false, '勾选默认不勾（极简基调：能默认别勾选）');
    await page.locator('[data-testid="rpa-save-tpl-adminonly"]').check();
    await page.locator('[data-testid="rpa-save-tpl-ok"]').click();
    await page.waitForTimeout(800);
    const list1 = await api('GET', '/api/rpa/templates');
    const adm1 = (list1.j.templates || []).find((t) => t.name === NAME);
    ok(!!adm1 && adm1.visibility === 'admin', `模板真落成仅管理员可见（visibility=${adm1?.visibility}）`);
    const TID = adm1.id;

    // ── 二、管理员模板卡：「仅管理员」徽标 + 一键切换 ──
    console.log('\n【二】管理员·徽标与一键切换');
    await page.locator('[data-testid="rpa-bar-more"], .btn', { hasText: '从模板创建' }).first().click().catch(async () => {
      await page.locator('button', { hasText: '从模板创建' }).first().click();
    });
    await page.waitForSelector('.tpl-card', { timeout: 30000 });
    const tplCard = page.locator('.tpl-card', { hasText: NAME }).first();
    ok(await tplCard.locator('[data-testid="tpl-vis-badge"]').count() === 1, '模板卡带「仅管理员」徽标');
    const visBtn = page.locator(`[data-testid="tpl-vis-btn-${NAME}"]`);
    ok(await visBtn.count() === 1 && (await visBtn.textContent()).includes('切为全员'), '管理员模板卡有一键「切为全员可见」按钮');
    page.once('dialog', (d) => d.accept());
    await visBtn.click();
    await page.waitForTimeout(800);
    const list2 = await api('GET', '/api/rpa/templates');
    ok((list2.j.templates || []).find((t) => t.id === TID)?.visibility === 'all', '一键切回全员真落盘');
    page.once('dialog', (d) => d.accept());
    await page.locator(`[data-testid="tpl-vis-btn-${NAME}"]`).click(); // 再切回仅管理员（供普通用户侧验证）
    await page.waitForTimeout(800);
    ok((await api('GET', '/api/rpa/templates')).j.templates.find((t) => t.id === TID)?.visibility === 'admin', '再一键切回仅管理员');

    // ── 三、普通用户：列表不出现·猜 ID 拒·实例化全员成功·403·热度榜隐藏 ──
    console.log('\n【三】普通用户·越权防线');
    const uc = await api('POST', '/api/users', { username: 'tplvis_bob', password: 'pw123456' });
    ok(uc.status === 200, '管理员建普通用户成功');
    const login = await api('POST', '/api/auth/login', { username: 'tplvis_bob', password: 'pw123456' }, '');
    const BOB = login.j?.token;
    ok(!!BOB, '普通用户真登录拿到令牌');
    const bobList = (await api('GET', '/api/rpa/templates', undefined, BOB)).j.templates || [];
    ok(!bobList.some((t) => t.id === TID), '普通用户模板列表里 admin 模板整条不出现（不是灰掉）');
    const g1 = await api('POST', `/api/rpa/templates/${TID}/instantiate`, {}, BOB);
    ok(g1.status === 403, `普通用户猜 ID 实例化 admin 模板 → 403（实际 ${g1.status}）`);
    ok(String(g1.j?.error || '').includes('仅管理员可见'), '错误中文如实告知');
    const g2 = await api('GET', `/api/rpa/templates/${TID}`, undefined, BOB);
    ok(g2.status === 403, '普通用户拿 ID 看详情同样 403');
    const v1 = await api('PUT', `/api/rpa/templates/${TID}/visibility`, { visibility: 'all' }, BOB);
    ok(v1.status === 403, '普通用户改可见性 → 403');
    const s1 = await api('POST', `/api/rpa/flows/${FID}/save-template`, { visibility: 'admin' }, BOB);
    ok(s1.status === 400 && String(s1.j?.error || '').includes('仅管理员可设'), '普通用户存模板传 admin → 400 中文指路');

    // 切回全员：普通用户立刻见 + 实例化成功（流程落自己工作区）
    const v2 = await api('PUT', `/api/rpa/templates/${TID}/visibility`, { visibility: 'all' });
    ok(v2.status === 200, '管理员切回全员成功');
    const bobList2 = (await api('GET', '/api/rpa/templates', undefined, BOB)).j.templates || [];
    ok(bobList2.some((t) => t.id === TID), '切回全员后普通用户立刻可见');
    const i1 = await api('POST', `/api/rpa/templates/${TID}/instantiate`, {}, BOB);
    ok(i1.status === 200, '普通用户实例化全员模板成功');
    const bobFlows = (await api('GET', '/api/rpa/flows', undefined, BOB)).j.flows || [];
    ok(bobFlows.some((f) => f.id === i1.j.flow.id), '实例化出的流程落在普通用户自己工作区');

    // 热度榜：先把模板切回 admin 并让管理员真用一次
    await api('PUT', `/api/rpa/templates/${TID}/visibility`, { visibility: 'admin' });
    await api('POST', `/api/rpa/templates/${TID}/instantiate`, {});
    const heatAdm = (await api('GET', '/api/rpa/template-stats')).j.top || [];
    const heatBob = (await api('GET', '/api/rpa/template-stats', undefined, BOB)).j.top || [];
    ok(heatAdm.some((h) => h.name === NAME), '管理员热度榜看全量');
    ok(!heatBob.some((h) => h.name === NAME), '普通用户热度榜不见 admin 模板行');

    // ── 四、普通用户面板亲验：模板卡在列（全员态）·无切换钮·无徽标 ──
    console.log('\n【四】普通用户·界面亲验');
    const v3 = await api('PUT', `/api/rpa/templates/${TID}/visibility`, { visibility: 'all' }); // 全员态下看得到卡
    ok(v3.status === 200, '先切回全员（普通用户界面亲验用）');
    const bobPage = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    bobPage.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    await api('POST', '/api/models/providers', { type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] }, BOB); // 给 bob 也配一个假 provider，防首启向导拦路
    await bobPage.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, BOB);
    await openRpa(bobPage);
    await bobPage.locator('button', { hasText: '从模板创建' }).first().click();
    await bobPage.waitForSelector('.tpl-card', { timeout: 30000 });
    const bobCard = bobPage.locator('.tpl-card', { hasText: NAME }).first();
    ok(await bobCard.count() === 1, '全员态普通用户模板卡在列');
    ok(await bobCard.locator('[data-testid="tpl-vis-badge"]').count() === 0, '普通用户看不到「仅管理员」徽标口径');
    ok(await bobCard.locator('[data-testid="tpl-vis-btn-' + NAME + '"]').count() === 0, '普通用户模板卡没有切换可见性按钮');
    // 切回 admin 后普通用户界面整卡消失（重开面板=重取列表）
    await api('PUT', `/api/rpa/templates/${TID}/visibility`, { visibility: 'admin' });
    await openRpa(bobPage);
    await bobPage.locator('button', { hasText: '从模板创建' }).first().click();
    await bobPage.waitForSelector('.tpl-card', { timeout: 30000 });
    ok(await bobPage.locator('.tpl-card', { hasText: NAME }).count() === 0, '切回仅管理员后普通用户界面整卡消失');

    // ── 五、留证截图（深浅两主题·gitignored）──
    await page.locator('button', { hasText: '从模板创建' }).first().click().catch(() => {});
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(BACKEND_ROOT, 'test', '_rpa-tplvis-light.png'), fullPage: false });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(BACKEND_ROOT, 'test', '_rpa-tplvis-dark.png'), fullPage: false });
    ok(true, '深浅两主题截图留证（test/_rpa-tplvis-*.png）');

    // ── 六、验收数据全清 ──
    console.log('\n【五】清理');
    await api('DELETE', `/api/rpa/templates/${TID}`);
    const left = ((await api('GET', '/api/rpa/templates')).j.templates || []).filter((t) => t.name === NAME);
    ok(left.length === 0, '验收模板删净');
    for (const f of bobFlows) await api('DELETE', `/api/rpa/flows/${f.id}`, undefined, BOB).catch(() => {});
    const bobLeft = ((await api('GET', '/api/rpa/flows', undefined, BOB)).j.flows || []).length;
    await api('DELETE', `/api/rpa/flows/${FID}`);
    const admLeft = ((await api('GET', '/api/rpa/flows')).j.flows || []).filter((f) => f.id === FID).length;
    ok(bobLeft === 0 && admLeft === 0, '验收流程删净（管理员+普通用户两边）');
    const ud = await api('DELETE', '/api/users/tplvis_bob');
    ok(ud.status === 200, '测试用户删净');
    await browser.close();
  } finally {
    teardown();
  }

  console.log(`\n结果：${pass} 过 / ${fail} 败`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
