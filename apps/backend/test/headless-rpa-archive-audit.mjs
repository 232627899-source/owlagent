// RPA 流程归档 + 操作审计·无头浏览器亲验（用户「我自己验收」规则）。
// 1) 归档：造流程 → 卡⋯菜单「归档（从列表收起）」→ 主列表消失 → 顶栏「已归档」chip 里可见 → 恢复一键回主列表。
// 2) 链式防线：B 归档后把 A 链到 B 被拒（中文提示先恢复或换目标）；A 链着 C 时归档 C 被拒（先解链或换目标）。
// 3) 审计：概览「操作记录」小卡（管理员可见）出现 创建/更新/归档/恢复 各一条且含操作人；一键复制可用。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-archive-audit.mjs`；打真机 8787 加 `--live`。测完流程全清（审计账是真实留痕·保留）。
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
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
async function api(method, url, body) {
  const r = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const step = (id, kind, params) => ({ id, kind, risk: 'low', params, success_check: { not_empty: true }, on_error: 'retry' });
const created = [];
async function mkFlow(name) {
  const { body } = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', steps: [step('s1', 'wait.timeout', { seconds: 0.2 })] });
  if (body.flow?.id) created.push(body.flow.id);
  return body.flow;
}
async function cleanup() {
  for (const id of created) await api('DELETE', `/api/rpa/flows/${encodeURIComponent(id)}`);
}

async function main() {
  const TAG = String(Date.now()).slice(-6);
  const A = `档A好${TAG}`, B = `档B好${TAG}`, C = `档C好${TAG}`;
  const fa = await mkFlow(A), fb = await mkFlow(B), fc = await mkFlow(C);
  ok(!!fa && !!fb && !!fc, `造 A/B/C 三个流程`);
  const me = (await api('GET', '/api/auth/me')).body;
  const who = String(me?.user?.username || me?.username || '');

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept()); // confirm 全放行（归档/恢复确认框）
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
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
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForSelector('.flow-card', { timeout: 30000 });

  // ── 一、⋯菜单归档 A → 主列表消失 ──
  await page.locator(`.flow-card:has-text("${A}")`).first().locator('button.mini:has-text("⋯")').first().click();
  await page.waitForTimeout(400);
  await page.locator('[data-testid="rpa-flow-archive"]').click();
  await page.waitForTimeout(300);
  await page.waitForSelector(`.flow-card:has-text("${A}")`, { state: 'detached', timeout: 10_000 }).catch(() => {});
  ok((await page.locator('.flow-card').allTextContents()).join('|').indexOf(A) < 0, `归档后「${A}」从主列表消失`);
  await page.waitForSelector('.flow-card', { timeout: 30000 });
  ok((await page.locator('.flow-card').allTextContents()).join('|').includes(B), '未归档的 B 仍在主列表');

  // 主列表口径：API ?archived 缺省也不含 A、含 B
  const mainList = (await api('GET', '/api/rpa/flows')).body.flows || [];
  ok(!mainList.some((f) => f.name === A) && mainList.some((f) => f.name === B), '后端主列表不含 A、含 B（引擎侧闸）');
  // 运行闸：归档流程不能执行
  const runArch = await api('POST', `/api/rpa/flows/${encodeURIComponent(fa.id)}/run`, {});
  ok(runArch.status === 400 && String(runArch.body.error || '').includes('归档'), `归档流程执行被拒（${String(runArch.body.error || '').slice(0, 30)}…）`);

  // ── 二、顶栏「已归档」chip → 可见可恢复 ──
  await page.locator('[data-testid="rpa-arch-chip"]').click();
  await page.waitForSelector('[data-testid="rpa-archived-box"]', { timeout: 30000 });
  await page.waitForSelector(`[data-testid="rpa-arch-row-${A}"]`, { timeout: 30000 });
  ok(true, `「已归档」chip 里看到「${A}」`);
  // 链式指向归档流程：A 已归档，把 B 链到 A 被拒
  const linkArch = await api('PUT', `/api/rpa/flows/${encodeURIComponent(fb.id)}`, { on_success_flow: fa.id });
  ok(linkArch.status === 400 && String(linkArch.body.error || '').includes('已归档'), `链式指向归档流程被拒（${String(linkArch.body.error || '').slice(0, 36)}…）`);
  // 被链指的流程归档被拒：B 链到 C，归档 C 拒
  const linkOk = await api('PUT', `/api/rpa/flows/${encodeURIComponent(fb.id)}`, { on_success_flow: fc.id });
  ok(linkOk.status === 200, 'B 链到 C 设置成功（对照组）');
  const archChained = await api('POST', `/api/rpa/flows/${encodeURIComponent(fc.id)}/archive`, {});
  ok(archChained.status === 400 && String(archChained.body.error || '').includes('链式指向'), `被链指的 C 归档被拒（先解链或换目标）`);
  await api('PUT', `/api/rpa/flows/${encodeURIComponent(fb.id)}`, { on_success_flow: '' }); // 解链还原

  // 恢复 A → 一键回主列表（恢复后留在「已归档」视图，点「全部」回主列表看它真回来了）
  await page.locator(`[data-testid="rpa-arch-row-${A}"] [data-testid="rpa-arch-restore"]`).click();
  await page.waitForTimeout(400);
  await page.waitForSelector(`[data-testid="rpa-arch-row-${A}"]`, { state: 'detached', timeout: 10_000 }).catch(() => {});
  ok(!(await page.locator('[data-testid="rpa-archived-box"]').allTextContents()).join('|').includes(A), '已归档区不再有 A');
  await page.locator('[data-testid="gchip-全部"]').click();
  await page.waitForSelector(`.flow-card:has-text("${A}")`, { timeout: 10_000 });
  ok(true, `「${A}」恢复回主列表`);

  // ── 三、概览·操作记录（管理员）：创建/更新/归档/恢复 各一条·含操作人·复制可用 ──
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForSelector('[data-testid="rpa-ov-audit"]', { timeout: 10_000 });
  await page.waitForTimeout(800); // 等审计条渲染
  const auditText = (await page.locator('[data-testid="rpa-ov-audit"]').allTextContents()).join('|');
  const auditApi = (await api('GET', '/api/rpa/audit')).body.entries || [];
  const recent = auditApi.filter((e) => [A, B, C].includes(e.flow));
  for (const act of ['create', 'update', 'archive', 'unarchive']) {
    ok(recent.some((e) => e.action === act), `审计账里有 ${act} 一条`);
  }
  ok(recent.every((e) => e.user && (!who || e.user === who)), `每条审计都带操作人（${recent[0]?.user || '?'}）`);
  ok(auditText.includes('创建') && auditText.includes('归档') && auditText.includes('恢复'), '审计卡文本露出 创建/归档/恢复');
  ok(auditText.includes(who || '管理'), `审计卡含操作人「${who}」`);
  // 复制可用：点复制 → 按钮变「已复制 ✓」·剪贴板真有内容
  await page.locator('[data-testid="rpa-audit-copy"]').click();
  await page.waitForTimeout(500);
  ok((await page.locator('[data-testid="rpa-audit-copy"]').textContent())?.includes('已复制'), '一键复制按钮反馈「已复制 ✓」');
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
  ok(String(clip).includes(A), '剪贴板里真复制到了含流程名的记录');

  // 只读接口对普通用户拒（拿管理员 token 冒充不了普通用户，改用 403 语义核对：无 token 401）
  const noAuth = await fetch(BASE + '/api/rpa/audit');
  ok(noAuth.status === 401, '未登录查审计被拒（401）');

  await browser.close();
  await cleanup();
  // 清干净：主列表与已归档都不再有三个验收流程
  const after = [ (await api('GET', '/api/rpa/flows')).body.flows || [], (await api('GET', '/api/rpa/flows?archived=1')).body.flows || [] ].flat();
  ok(!after.some((f) => [A, B, C].includes(f.name)), '验收流程全清（主列表+已归档都不留）');

  console.log(`\n${'='.repeat(50)}\n归档+审计无头验收：${pass} 过 / ${fail} 败`);
  if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
}

main().catch(async (e) => {
  console.error('跑挂了：', e);
  await cleanup();
  process.exit(1);
});
