// RPA 链路图 + 窄屏/平板适配·无头浏览器亲验（用户「我自己验收」规则）。
// 1) 链路图：造 A→B→C 链 + 一条断链（D→已删的 E）→ 概览出图（节点/箭头/组色/易碎缩写/断链虚线红字）
//    → 点节点跳到流程卡 → 无链式流程时整块不显示（环境里本就有别的链时如实跳过此项）。
// 2) 适配：1024×768 与 820×1180 关键元素可见不溢出、顶栏次要按钮收进「⋯」、模块库成抽屉可开合；
//    390×844 编排器出「请在电脑上编排」友好提示；1280 桌面回归不变形。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-chaingraph-narrow.mjs`；打真机 8787 加 `--live`。测完流程/账全清。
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
const step = (id, kind, params, extra = {}) => ({
  id, kind, risk: 'low', params, success_check: { not_empty: true }, on_error: 'retry', ...extra,
});
const created = [];
async function mkFlow(name, steps) {
  const { body } = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', steps });
  if (body.flow?.id) created.push({ id: body.flow.id, name });
  return body.flow;
}
/** 元素 boundingBox 是否完整落在视口内（不出屏不溢出）。 */
async function inViewport(page, sel) {
  const el = page.locator(sel).first();
  if (!(await el.count())) return false;
  const b = await el.boundingBox();
  if (!b) return false;
  const vw = page.viewportSize().width, vh = page.viewportSize().height;
  return b.x >= -1 && b.y >= -1 && b.x + b.width <= vw + 1 && b.y + b.height <= vh + 1;
}
async function openRpa(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForSelector('.flow-card', { timeout: 30000 });
}

async function main() {
  const TAG = String(Date.now()).slice(-6);
  const A = `图A${TAG}`, B = `图B${TAG}`, C = `图C${TAG}`, D = `图D${TAG}`, E = `图E${TAG}`;

  // ── 造数：A→B→C 链（B 带一处纯绝对坐标=易碎；A/C 同组带组色）＋ D→E 断链（E 随即删掉） ──
  const fragStep = step('f1', 'browser.click', { url: 'about:blank' }, { locator: { absolute: { x: 10, y: 10 } } });
  const fa = await mkFlow(A, [step('s1', 'wait.timeout', { seconds: 0 })]);
  const fb = await mkFlow(B, [step('s1', 'wait.timeout', { seconds: 0 }), fragStep]);
  const fc = await mkFlow(C, [step('s1', 'wait.timeout', { seconds: 0 })]);
  const fd = await mkFlow(D, [step('s1', 'wait.timeout', { seconds: 0 })]);
  const fe = await mkFlow(E, [step('s1', 'wait.timeout', { seconds: 0 })]);
  ok(!!fa && !!fb && !!fc && !!fd && !!fe, '造 A/B/C/D/E 五个验收流程');
  for (const f of [fa, fc]) await api('PUT', `/api/rpa/flows/${encodeURIComponent(f.id)}`, { group: `图组${TAG}` });
  await api('PUT', `/api/rpa/flows/${encodeURIComponent(fa.id)}`, { on_success_flow: fb.id });
  await api('PUT', `/api/rpa/flows/${encodeURIComponent(fb.id)}`, { on_success_flow: fc.id });
  await api('PUT', `/api/rpa/flows/${encodeURIComponent(fd.id)}`, { on_success_flow: fe.id });
  await api('DELETE', `/api/rpa/flows/${encodeURIComponent(fe.id)}`); // 删目标 → D 断链
  created.splice(created.findIndex((x) => x.id === fe.id), 1);

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, TOKEN);
  await openRpa(page);

  // ── 一、概览出链路图：A→B→C 一条线（三节点两箭头·B 带易碎缩写·组色圆点）＋ D 断链 ──
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForSelector('[data-testid="rpa-ov-chain"]', { timeout: 30000 });
  ok(true, '概览页签亮出「链路图」整块（有链式流程才显示）');
  const line = page.locator(`[data-testid="rpa-chain-line-${fa.id}"]`);
  ok((await line.count()) === 1, `A→B→C 画成一条线（按链头定位）`);
  ok((await line.locator('.chain-node:not(.chain-broken)').count()) === 3, '线上 3 个流程节点（A·B·C）');
  ok((await line.locator('.chain-arrow:not(.broken)').count()) === 2, '节点间 2 个实线箭头');
  const dotA = await line.locator(`[data-testid="rpa-chain-node-${A}"] .chain-dot`).evaluate((el) => getComputedStyle(el).backgroundColor);
  const dotC = await line.locator(`[data-testid="rpa-chain-node-${C}"] .chain-dot`).evaluate((el) => getComputedStyle(el).backgroundColor);
  const dotB = await line.locator(`[data-testid="rpa-chain-node-${B}"] .chain-dot`).evaluate((el) => getComputedStyle(el).backgroundColor);
  ok(dotA === dotC && dotA !== dotB, `组色稳定（A/C 同组同色「${dotA}」·B 未分组另色「${dotB}」）`);
  ok((await line.locator(`[data-testid="rpa-chain-node-${B}"] .chain-frag`).innerText()) === '碎1', 'B 节点带易碎徽标缩写「碎1」');
  // 断链：D 线上一节点的虚线箭头 + 红字「断链」
  const lineD = page.locator(`[data-testid="rpa-chain-line-${fd.id}"]`);
  ok((await lineD.count()) === 1, '断链的 D 也画成一条线');
  const brokenArrowStyle = await lineD.locator('.chain-arrow.broken').evaluate((el) => getComputedStyle(el).borderTopStyle);
  ok(brokenArrowStyle === 'dashed', `断链箭头是虚线（border-top-style=${brokenArrowStyle}）`);
  ok((await lineD.locator('[data-testid="rpa-chain-broken"] .chain-broken-tag').innerText()) === '断链', '断链处红字「断链」如实标出');

  // ── 二、点节点跳到流程卡 ──
  await page.locator(`[data-testid="rpa-chain-node-${B}"]`).click();
  await page.waitForTimeout(900);
  ok((await page.locator(`[data-flowid="${fb.id}"]`).count()) === 1, `点 B 节点跳到流程页签、B 流程卡在场`);
  const hl = await page.locator(`[data-flowid="${fb.id}"]`).evaluate((el) => el.classList.contains('hl'));
  ok(hl, '跳过去还带高亮（jumpToFlow 同一条既有链路）');

  // ── 三、无链式流程时整块不显示（环境本就有别的链则如实跳过） ──
  for (const f of [fa, fb]) await api('PUT', `/api/rpa/flows/${encodeURIComponent(f.id)}`, { on_success_flow: '' });
  await api('DELETE', `/api/rpa/flows/${encodeURIComponent(fd.id)}`);
  created.splice(created.findIndex((x) => x.id === fd.id), 1);
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForTimeout(600);
  const anyChainLeft = ((await api('GET', '/api/rpa/flows')).body.flows || []).some((f) => f.on_success_flow);
  if (anyChainLeft) console.log('  SKIP 环境里本就有别的链式流程，「无链不显示」改由代码路径保证（v-if）');
  else {
    await page.reload({ waitUntil: 'domcontentloaded' }); // 面板里的流程数据是打开时拉的——重开面板看真实效果
    await page.waitForTimeout(2000);
    await openRpa(page);
    await page.locator('[data-testid="rpa-ov-tab"]').click();
    await page.waitForTimeout(800);
    ok((await page.locator('[data-testid="rpa-ov-chain"]').count()) === 0, '一个链式流程都没有时链路图整块不显示');
  }

  // ── 四、平板横屏 1024×768：顶栏收纳 + 抽屉 + 关键元素不溢出 ──
  await page.locator('button.chip:has-text("流程")').first().click();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(500);
  ok(await inViewport(page, '[data-testid="rpa-page"]'), '1024 宽：整页不出屏');
  ok((await page.locator('[data-testid="rpa-bar-more"]').isVisible()) === true, '1024 宽：次要按钮收进「⋯」入口可见');
  ok((await page.locator('.bar-secondary').isVisible()) === false, '1024 宽：顶栏次要按钮组已收纳（不再平铺）');
  await page.locator('[data-testid="rpa-bar-more"]').click();
  await page.waitForTimeout(300);
  ok(await inViewport(page, '[data-testid="rpa-bar-more-menu"]'), '1024 宽：「⋯」菜单弹出且在视口内');
  ok((await page.locator('[data-testid="rpa-bar-more-menu"] button:has-text("从模板创建")').count()) === 1, '「⋯」菜单里有收纳的操作（从模板创建）');
  await page.locator('[data-testid="rpa-page"]').click({ position: { x: 5, y: 400 } });
  await page.waitForTimeout(300);
  ok((await page.locator('[data-testid="rpa-bar-more-menu"]').count()) === 0, '点空白处「⋯」菜单收起');
  ok(await inViewport(page, '.flow-card'), '1024 宽：流程卡可见不溢出');
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForTimeout(400);
  ok(await inViewport(page, '[data-testid="rpa-ov-count"]'), '1024 宽：概览今日卡片在视口内');
  // 编排器抽屉
  await page.locator('button.chip:has-text("流程")').first().click();
  await page.locator('.page-bar button:has-text("可视化搭建")').click();
  await page.waitForSelector('[data-testid="rpa-drawer-palette"]', { timeout: 30000 });
  ok(await inViewport(page, '[data-testid="rpa-builder"]'), '1024 宽：编排器在场不溢出');
  const palHidden = await page.locator('.palette').evaluate((el) => { const cs = getComputedStyle(el), r = el.getBoundingClientRect(); return cs.display === 'none' || r.right <= 0; }); // 收起时整块不显示，或移到屏外
  ok(palHidden, '1024 宽：模块库默认收起（抽屉藏到屏外）');
  await page.locator('[data-testid="rpa-drawer-palette"]').click();
  await page.waitForTimeout(500);
  ok(await inViewport(page, '.palette'), '1024 宽：点「🧩 模块库」抽屉滑出且完整在视口内');
  await page.locator('[data-testid="rpa-drawer-palette-close"]').click(); // 抽屉盖住了原按钮——用它自己的 ✕ 收
  await page.waitForTimeout(500);

  // ── 五、平板竖屏 820×1180 ──
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.waitForTimeout(500);
  if (await page.locator('[data-testid="rpa-builder"]').count()) {
    await page.locator('.builder-head button:has-text("收起")').first().click(); // 收起编排器再验列表
    await page.waitForTimeout(500);
  }
  await page.locator('button.chip:has-text("流程")').first().click();
  await page.waitForTimeout(400);
  ok(await inViewport(page, '[data-testid="rpa-page"]'), '820 宽：整页不出屏');
  ok(await inViewport(page, '.flow-card'), '820 宽：流程卡可见不溢出');
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForTimeout(400);
  ok(await inViewport(page, '[data-testid="rpa-ov-count"]'), '820 宽：概览今日卡片在视口内');
  const noHScroll = await page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  ok(noHScroll, '820 宽：无横向溢出（scrollWidth 不超视口）');

  // ── 六、手机竖屏 390×844：能看能查，编排器也打得开 ──
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('button.chip:has-text("流程")').first().click();
  await page.waitForTimeout(400);
  ok(await inViewport(page, '.flow-card'), '390 宽：流程列表仍可看');
  await page.locator('.page-bar button:has-text("可视化搭建")').click();
  // 早先这里是「请在电脑上编排」的提示；现在手机上也能打开编排器，那就要真的用得了：工具条、步骤区都在屏内，两侧栏收成抽屉
  await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 30000 });
  ok(await inViewport(page, '.builder-head'), '390 宽：编排工具条在屏内');
  const cut = await page.evaluate(() => [...document.querySelectorAll('.builder-head button')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.left < -1 || r.right > window.innerWidth + 1); }).map((el) => el.textContent.trim()));
  ok(cut.length === 0, `390 宽：工具条按钮没有跑出屏幕${cut.length ? '：' + cut.join('、') : ''}`);
  ok(await page.locator('[data-testid="rpa-drawer-palette"]').isVisible() && await page.locator('[data-testid="rpa-drawer-runpane"]').isVisible(), '390 宽：模块库和试跑面板的抽屉按钮都在');
  const noHScroll2 = await page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  ok(noHScroll2, '390 宽：无横向溢出');

  // ── 七、桌面 1280 回归 ──
  await page.setViewportSize({ width: 1280, height: 860 }); // 先回桌面宽（工具条随之回来），再收起编排器
  await page.waitForTimeout(600);
  if (await page.locator('[data-testid="rpa-builder"]').count()) {
    await page.locator('.builder-head button:has-text("收起")').first().click();
    await page.waitForTimeout(600);
  }
  await page.locator('button.chip:has-text("流程")').first().click();
  await page.waitForTimeout(400);
  ok((await page.locator('.bar-secondary').isVisible()) === true, '1280 宽回归：顶栏次要按钮照常平铺');
  ok((await page.locator('[data-testid="rpa-bar-more"]').isVisible()) === false, '1280 宽回归：「⋯」收纳入口隐藏');
  ok(await inViewport(page, '.flow-card'), '1280 宽回归：流程卡布局不变形');
  const noHScroll3 = await page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  ok(noHScroll3, '1280 宽回归：无横向溢出');
  await page.screenshot({ path: 'test/_rpa-chaingraph-narrow-proof.png' });

  // ── 清理：删验收流程与账 ──
  for (const f of created) {
    await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}/runs`);
    await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}`);
  }
  const left = (await api('GET', '/api/rpa/flows')).body.flows || [];
  ok(!left.some((f) => String(f.name).includes(TAG)), '验收流程全清理');
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });
