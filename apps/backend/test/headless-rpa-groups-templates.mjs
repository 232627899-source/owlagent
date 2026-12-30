// RPA 流程分组 + 一键存为模板·无头浏览器亲验（2026-08-18）：
// 隔离数据根起真服务（新 dist + 新引擎）→ 造两个流程（一个带凭据变量）→
// 卡⋯菜单「移动到分组」分别归入「竞品采集」「客户归档」→ 列表按组折叠展示、组头带数量 →
// 顶栏组筛选 chip（选中只看该组·未分组）→ 折叠/展开组 → 「存为模板」→「从模板创建」列表出现（团队标记）→
// 模板详情凭据默认值为空（绝密不进模板）→ 用模板创建成草稿 → 「删除模板」原流程仍在 → 全程清理。
// 退出码：全过 0，失败 1，环境 2。绝不碰 ~/.owlagent/app/rpa/recording 真实录制数据（数据根全程隔离在临时目录）。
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

const stepsOf = () => ([
  { id: 's1', kind: 'browser.navigate', risk: 'low', params: { url: 'https://example.com' },
    success_check: { not_empty: true }, on_error: 'retry' },
  { id: 's2', kind: 'browser.scroll', risk: 'low', locator: { stable_id: '#page' },
    params: { direction: 'down', amount: 600 }, success_check: { not_empty: true }, on_error: 'retry' },
]);

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-grp-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-grp-'));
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
    const NAME_A = '无头分组验收A' + SFX;   // 带凭据变量（存模板时验证凭据不进模板）
    const NAME_B = '无头分组验收B' + SFX;
    const createdA = await api('POST', '/api/rpa/flows', {
      name: NAME_A, risk_level: 'low',
      variables: {
        密码: { type: 'credential', desc: '登录密码', default: 'p@ss绝密不能进模板' },
        网址: { type: 'text', desc: '目标网址', default: 'https://example.com' },
      },
      steps: stepsOf(),
    });
    const createdB = await api('POST', '/api/rpa/flows', { name: NAME_B, risk_level: 'low', steps: stepsOf() });
    ok(createdA.status === 200 && createdA.j.flow?.id, 'API 造流程A（带凭据变量）成功');
    ok(createdB.status === 200 && createdB.j.flow?.id, 'API 造流程B成功');
    const ID_A = createdA.j.flow.id, ID_B = createdB.j.flow.id;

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
    await page.waitForSelector(`[data-testid="flow-card-${NAME_A}"]`, { timeout: 10000 });

    // ── 一、移动到分组：两个流程分别归入两组 ──
    console.log('\n【一】移动到分组');
    async function moveGroup(cardName, groupName) {
      await page.locator(`[data-testid="flow-card-${cardName}"] .menu-wrap button.mini`).first().click();
      await page.waitForSelector('.card-menu', { timeout: 5000 });
      await page.locator('.card-menu button:has-text("移动到分组")').click();
      await page.waitForSelector('[data-testid="rpa-move-group"]', { timeout: 5000 });
      await page.locator('[data-testid="rpa-move-group-input"]').fill(groupName);
      await page.locator('[data-testid="rpa-move-group-ok"]').click();
      // 原来是固定睡 800ms。面板的实际做法是两趟服务端往返：PUT 回来才关弹层，接着再走一次 list（又一个引擎子进程）
      // 才重排列表——并行门禁下（双 Chrome + 双引擎抢机器）这两趟常超 800ms，「组头数量变 2 / 卡挂在组里 / 空组不再占列表」
      // 就随机红（2026-09-05 修偏·8 路并发压测复现同类）。改成等两件真事，等不到就交给后面的断言逐条报清楚。
      const sect = groupName ? `section[data-group="${groupName}"]` : 'section[data-group="__未分组__"]';
      try {
        await page.waitForSelector('[data-testid="rpa-move-group"]', { state: 'detached', timeout: 60000 }); // ① PUT 回来了
        await page.waitForSelector(`${sect} [data-testid="flow-card-${cardName}"]`, { timeout: 60000 });     // ② 列表已刷到位
      } catch { /* 等不到＝真出问题，别在这儿抛，让下面的断言把哪一条不对报出来 */ }
    }
    await moveGroup(NAME_A, '竞品采集');
    await moveGroup(NAME_B, '客户归档');
    let headA = false, headB = false;
    try { await page.waitForSelector('[data-testid="rpa-group-head-竞品采集"]', { timeout: 30000 }); headA = true; } catch { /* 没出现 */ }
    try { await page.waitForSelector('[data-testid="rpa-group-head-客户归档"]', { timeout: 30000 }); headB = true; } catch { /* 没出现 */ }
    ok(headA, '组头「竞品采集」出现');
    ok(headB, '组头「客户归档」出现');
    ok(await page.locator('[data-testid="rpa-group-head-竞品采集"]').textContent().then((t) => t.includes('1')), '组头「竞品采集」显示数量 1');
    ok(await page.locator('[data-testid="rpa-group-head-客户归档"]').textContent().then((t) => t.includes('1')), '组头「客户归档」显示数量 1');
    // 组头下面挂着对的流程卡
    const grpA = page.locator('section[data-group="竞品采集"]');
    ok(await grpA.locator(`[data-testid="flow-card-${NAME_A}"]`).count() === 1, '流程A挂在「竞品采集」组里');
    ok(await grpA.locator(`[data-testid="flow-card-${NAME_B}"]`).count() === 0, '流程B不在「竞品采集」组里');

    // ── 二、组筛选 chip ──
    console.log('\n【二】组筛选');
    await page.waitForSelector('[data-testid="rpa-group-chips"]', { timeout: 5000 });
    ok(true, '顶栏组筛选 chip 行出现');
    ok(await page.locator('[data-testid="gchip-全部"]').count() === 1, '「全部」chip 在');
    await page.locator('[data-testid="gchip-竞品采集"]').click();
    await page.waitForTimeout(400);
    ok(await page.locator(`[data-testid="flow-card-${NAME_A}"]`).count() === 1, '选「竞品采集」只见流程A');
    ok(await page.locator(`[data-testid="flow-card-${NAME_B}"]`).count() === 0, '选「竞品采集」不见流程B');
    ok((await page.locator('[data-testid="gchip-竞品采集"]').getAttribute('class') || '').includes('on'), '选中态清晰（on 类）');
    await page.locator('[data-testid="gchip-全部"]').click();
    await page.waitForTimeout(400);
    ok(await page.locator(`[data-testid="flow-card-${NAME_B}"]`).count() === 1, '回「全部」两个流程都见');

    // ── 三、折叠/展开组 ──
    console.log('\n【三】折叠展开');
    await page.locator('[data-testid="rpa-group-head-竞品采集"]').click();
    await page.waitForTimeout(400);
    ok(await page.locator('section[data-group="竞品采集"] [data-testid^="flow-card-"]').count() === 0, '点组头后组内卡收起');
    ok(await page.locator(`[data-testid="flow-card-${NAME_B}"]`).count() === 1, '折叠A组不影响B组');
    await page.locator('[data-testid="rpa-group-head-竞品采集"]').click();
    await page.waitForTimeout(400);
    ok(await page.locator(`[data-testid="flow-card-${NAME_A}"]`).count() === 1, '再点组头重新展开');

    // ── 四、移动组（B 从「客户归档」挪到「竞品采集」→ 再挪回未分组） ──
    console.log('\n【四】再移动组');
    await moveGroup(NAME_B, '竞品采集');
    ok(await page.locator('[data-testid="rpa-group-head-竞品采集"]').textContent().then((t) => t.includes('2')), 'B 挪进「竞品采集」后组头数量变 2');
    ok(await page.locator('section[data-group="竞品采集"]').locator(`[data-testid="flow-card-${NAME_B}"]`).count() === 1, 'B 卡挂在「竞品采集」组里');
    ok(await page.locator('[data-testid="rpa-group-head-客户归档"]').count() === 0, '空组「客户归档」不再占列表');
    await moveGroup(NAME_B, '');
    await page.waitForSelector('[data-testid="rpa-group-head-未分组"]', { timeout: 5000 });
    ok(await page.locator('section[data-group="__未分组__"]').locator(`[data-testid="flow-card-${NAME_B}"]`).count() === 1, '留空移动＝回「未分组」');

    // ── 五、存为模板（凭据默认值绝不进模板） ──
    console.log('\n【五】存为模板');
    await page.locator(`[data-testid="flow-card-${NAME_A}"] .menu-wrap button.mini`).first().click();
    await page.waitForSelector('.card-menu', { timeout: 5000 });
    await page.locator('.card-menu button:has-text("存为模板")').click();
    // 2026-08-19 起存模板出小弹层（管理员可勾「仅管理员可见」）——默认全员，直接确认即可
    await page.waitForSelector('[data-testid="rpa-save-tpl"]', { timeout: 5000 });
    await page.locator('[data-testid="rpa-save-tpl-ok"]').click();
    // 同上：存模板也是「请求回来 + 列表再拉一次」，固定睡 1200ms 在并发门禁下不够用。轮询到真落库为止（最多 ~15s）。
    let custom = null;
    for (let i = 0; i < 25 && !custom; i++) {
      const tpls = await api('GET', '/api/rpa/templates');
      custom = ((tpls.j && tpls.j.templates) || []).find((t) => t.name === NAME_A && t.custom) || null;
      if (!custom) await new Promise((r2) => setTimeout(r2, 600));
    }
    ok(!!custom, `「从模板创建」列表出现团队模板「${NAME_A}」`);
    const TPL_ID = custom?.id || '';
    const detail = await api('GET', `/api/rpa/templates/${TPL_ID}`);
    ok(detail.status === 200 && detail.j.template?.steps?.length === 2, '模板详情含 2 步（名字+变量+步骤齐）');
    ok(detail.j.template?.variables?.密码?.default === '', '凭据变量默认值没进模板（绝密不沉淀）');
    ok(String(detail.j.template?.variables?.密码?.desc || '').includes('不随模板保存'), '凭据说明注明默认值不随模板保存');
    ok(detail.j.template?.variables?.网址?.default === 'https://example.com', '普通变量默认值照常进模板');

    // ── 六、用模板创建成草稿 ──
    console.log('\n【六】实例化');
    await page.locator('button:has-text("从模板创建")').first().click();
    await page.waitForSelector(`[data-testid="tpl-card-${NAME_A}"]`, { timeout: 30000 });
    ok(await page.locator(`[data-testid="tpl-card-${NAME_A}"]`).textContent().then((t) => t.includes('团队')), '模板卡带「团队」标记');
    await page.locator(`[data-testid="tpl-card-${NAME_A}"]`).click();
    await page.waitForTimeout(600);
    await page.locator('button:has-text("用这个模板创建")').click();
    await page.waitForTimeout(1200);
    let draft = null;
    for (let i = 0; i < 6 && !draft; i++) {
      await new Promise((r2) => setTimeout(r2, 600));
      const list2 = await api('GET', '/api/rpa/flows');
      draft = ((list2.j && list2.j.flows) || []).find((f) => f.name === NAME_A && f.id !== ID_A);
    }
    ok(!!draft && draft.status === 'draft', '从模板实例化成新草稿（draft）');
    ok(draft?.variables?.密码?.default === '' && draft?.variables?.网址?.default === 'https://example.com',
      '草稿里凭据默认为空、普通默认保留');

    // ── 七、删模板：只删模板、原流程仍在 ──
    console.log('\n【七】删模板');
    await page.locator('button:has-text("从模板创建")').first().click();
    await page.waitForSelector(`[data-testid="tpl-card-${NAME_A}"]`, { timeout: 30000 });
    await page.locator(`[data-testid="tpl-card-${NAME_A}"] button:has-text("删除模板")`).click();
    // 同上：删完还要再拉一次模板列表才重排。固定睡 1000ms 在 8 路并发压测里已实测挂过（2026-09-05）。
    try { await page.waitForSelector(`[data-testid="tpl-card-${NAME_A}"]`, { state: 'detached', timeout: 60000 }); } catch { /* 交给下面的断言报 */ }
    ok(await page.locator(`[data-testid="tpl-card-${NAME_A}"]`).count() === 0, '删除后模板卡从列表消失');
    const still = await api('GET', `/api/rpa/flows/${ID_A}`);
    ok(still.status === 200 && still.j.flow?.name === NAME_A, '删模板后原流程A原封不动');
    const tpls2 = await api('GET', '/api/rpa/templates');
    ok(!((tpls2.j && tpls2.j.templates) || []).some((t) => t.id === TPL_ID), '模板接口里该模板已不在');

    // ── 清理（数据根本来也整体删，这里按铁律测完即清） ──
    for (const id of [ID_A, ID_B, draft?.id].filter(Boolean)) {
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
