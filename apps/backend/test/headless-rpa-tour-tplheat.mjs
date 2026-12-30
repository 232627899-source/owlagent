// RPA 新手聚光引导 + 概览模板热度·无头浏览器亲验（用户「我自己验收」规则）。
// 1) 引导：清标记→进面板自动起 5 步导览（①录制②流程卡③搭建④概览⑤求助）→逐步下一步走完→标记写入不再自起
//    →「? 引导」手动重起→跳过可用→窄屏（390）清标记不自起。
// 2) 模板热度：先读基线→实例化模板A两次·模板B一次→概览出现「模板热度」块·A 的次数=基线+2·A 排在 B 前→流程全清。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-tour-tplheat.mjs`；打真机 8787 加 `--live`。测完流程全清（审计账是真使用记录·保留）。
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
const created = [];
async function instantiate(tplId) {
  const { body } = await api('POST', `/api/rpa/templates/${tplId}/instantiate`, { variables: {} });
  if (body.flow?.id) created.push({ id: body.flow.id, name: body.flow.name });
  return body;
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
  // 顶栏会「长个儿」：流程清单拉回来才冒出「体检」按钮（v-if 带 flows.length），整排次要按钮被推着往左挪 50 多像素。
  // 清单走引擎冷路径能到 2.4s，所以必须等它真到位再往下量，否则量到的是搬家途中的坐标（2026-09-05 门禁修偏）。
  await page.waitForSelector('[data-testid="rpa-health-btn"]', { timeout: 30000 });
  await page.waitForTimeout(600);
}

/** 等「顶栏不动了 且 聚光圈也停了」——圈带 .25s 位移动画，追上目标途中读到的是中间值。
 *  连续两次读数一致才算稳；产品要是真不跟随目标，稳下来的就是「圈停在旧位置」＝照样当场红，只是不再随机红。 */
async function waitRingSettled(page) {
  try { await page.evaluate(() => document.fonts?.ready); } catch { /* 没有 FontFaceSet 就靠下面的稳定轮询 */ }
  let prev = '';
  for (let i = 0; i < 40; i++) {
    const now = await page.evaluate(() => {
      const box = (s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.x * 10), Math.round(r.y * 10)]; };
      return JSON.stringify([box('[data-testid="rpa-rec-btn"]'), box('[data-testid="rpa-tour-ring"]')]);
    });
    if (now === prev) return;
    prev = now;
    await page.waitForTimeout(120);
  }
}

async function main() {
  // ── 造数（先做，面板首次打开就有流程卡可指）──
  const base = await api('GET', '/api/rpa/template-stats');
  const baseTop = (base.body.top || []);
  const bA = baseTop.find((t) => t.name === '每日数据报表')?.count || 0;
  const bB = baseTop.find((t) => t.name === '竞品价格采集')?.count || 0;
  console.log(`  基线：每日数据报表=${bA} 竞品价格采集=${bB}`);
  const i1 = await instantiate('tpl_daily_report');
  const i2 = await instantiate('tpl_daily_report');
  const i3 = await instantiate('tpl_competitor_check');
  ok(!!i1.flow && !!i2.flow && !!i3.flow, '实例化 每日数据报表×2 + 竞品价格采集×1（走真实 instantiate 落账链）');
  const aud = await api('GET', '/api/rpa/audit');
  const inst = (aud.body.entries || []).filter((e) => e.action === 'instantiate');
  ok(inst.some((e) => e.flow === '每日数据报表'), '审计账真出现 instantiate 记录（对象=模板名）');

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    // 只在没立「保留标记」哨兵时清 tourDone——走完导览后立哨兵，重开页面验证「不再自起」时标记不被误清
    if (window.localStorage.getItem('owlagent.rpa.tour.testKeep') === null) window.localStorage.removeItem('owlagent.rpa.tourDone');
  }, TOKEN);
  await openRpa(page);

  // ── 1) 聚光引导 ──
  const tour = page.locator('[data-testid="rpa-tour"]');
  ok(await tour.count() > 0, '清标记后进面板：5 步导览自动起（宽屏 1280）');
  let title = await page.locator('[data-testid="rpa-tour-title"]').textContent();
  ok(title.includes('①') && title.includes('录'), `第 1 步指「录制」（实际：「${title}」）`);
  await waitRingSettled(page);
  const rec = await page.locator('[data-testid="rpa-rec-btn"]').boundingBox();
  const ring = await page.locator('[data-testid="rpa-tour-ring"]').boundingBox();
  ok(!!ring && !!rec && Math.abs(ring.x - rec.x) < 24 && Math.abs(ring.y - rec.y) < 24,
    `聚光圈真套住「● 录制」按钮（实际 圈 x=${ring?.x ?? '无'} / 钮 x=${rec?.x ?? '无'}）`);
  // ★ 导览开着时顶栏**事后**重排，圈必须跟着挪（2026-09-05 加）：真机上最常见的一种是「流程清单拉回来才冒出
  //   体检按钮」——整排次要按钮左移 50 多像素；只在 nextTick/定时各量一次的实现在这儿必然掉队，圈就停在旧位置。
  //   这里注入样式把页签 chip 撑宽来复现同一种重排（不触发 resize 事件，真考「跟不跟随」而不是「有没有兜底」）。
  //   顶栏整体右对齐：只有把「● 录制」**右边**的东西撑宽，它才会被推着往左挪（跟「体检」冒出来那次同向）。
  await page.addStyleTag({ content: '#tour-reflow-probe, [data-testid="rpa-tour-btn"] { padding-left: 40px !important; padding-right: 40px !important; }' });
  await waitRingSettled(page);
  const rec2 = await page.locator('[data-testid="rpa-rec-btn"]').boundingBox();
  const ring2 = await page.locator('[data-testid="rpa-tour-ring"]').boundingBox();
  ok(!!rec2 && !!rec && Math.abs(rec2.x - rec.x) > 24, `重排探针真让顶栏挪了位（钮 x ${rec?.x ?? '无'} → ${rec2?.x ?? '无'}·不然下一条断言等于没断）`);
  ok(!!ring2 && !!rec2 && Math.abs(ring2.x - rec2.x) < 24 && Math.abs(ring2.y - rec2.y) < 24,
    `顶栏事后重排·聚光圈跟着挪（实际 圈 x=${ring2?.x ?? '无'} / 钮 x=${rec2?.x ?? '无'}）`);
  await page.evaluate(() => { for (const s of document.querySelectorAll('style')) if (s.textContent?.includes('#tour-reflow-probe')) s.remove(); });
  await waitRingSettled(page);
  const stepTitles = [];
  for (let i = 0; i < 4; i++) {
    await page.locator('[data-testid="rpa-tour-next"]').click();
    await page.waitForTimeout(320);
    stepTitles.push(await page.locator('[data-testid="rpa-tour-title"]').textContent());
  }
  ok(stepTitles[0].includes('②') && stepTitles[1].includes('③') && stepTitles[2].includes('④') && stepTitles[3].includes('⑤'),
    `②流程卡 ③搭建 ④概览 ⑤求助 逐步走对（实际：${stepTitles.join(' / ')}）`);
  ok(await page.locator('[data-testid="rpa-tour-prev"]').count() > 0, '中途有「上一步」');
  await page.locator('[data-testid="rpa-tour-next"]').click(); // 最后一步＝完成
  await page.waitForTimeout(320);
  ok(await tour.count() === 0, '点「完成」导览收起');
  const marker = await page.evaluate(() => window.localStorage.getItem('owlagent.rpa.tourDone'));
  ok(marker === '1', '标记写入 localStorage（不再自起）');
  await page.evaluate(() => window.localStorage.setItem('owlagent.rpa.tour.testKeep', '1')); // 立哨兵：重开时保住标记
  await openRpa(page); // 重开面板（刷新回到主界面·标记已在 localStorage）
  ok(await page.locator('[data-testid="rpa-tour"]').count() === 0, '标记后再进面板不再自动起');
  await page.locator('[data-testid="rpa-tour-btn"]').click();
  await page.waitForTimeout(320);
  ok(await page.locator('[data-testid="rpa-tour"]').count() > 0, '顶栏「? 引导」手动重起导览');
  await page.locator('[data-testid="rpa-tour-skip"]').click();
  await page.waitForTimeout(200);
  ok(await page.locator('[data-testid="rpa-tour"]').count() === 0, '「跳过」可随时退出（标记保留）');

  // ── 2) 模板热度（概览页签）──
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForSelector('[data-testid="rpa-overview"]', { timeout: 30000 });
  await page.waitForSelector('[data-testid="rpa-ov-tplheat"]', { timeout: 30000 });
  ok(true, '概览出现「模板热度」块（有真实实例化记录）');
  const rows = await page.locator('[data-testid="rpa-ov-tplheat"] .heat-row').allTextContents();
  const rowA = rows.findIndex((r) => r.includes('每日数据报表'));
  const rowB = rows.findIndex((r) => r.includes('竞品价格采集'));
  ok(rowA >= 0 && rows[rowA].includes(`用了 ${bA + 2} 次`), `每日数据报表模板次数=${bA + 2}（真账实算·实际行：「${rows[rowA] || '无'}」）`);
  // 排序正确＝整列从上到下次数不增（不依赖谁多谁少——环境里别的测试可能已给某模板加过计数）
  const cnt = rows.map((r) => Number((r.match(/用了 (\d+) 次/) || [])[1] || 0));
  ok(cnt.every((c, i) => i === 0 || cnt[i - 1] >= c), `热度按次数降序（实际：${cnt.join('/')}）`);
  const badgeA = await page.locator('[data-testid="rpa-tplheat-' + rowA + '"] .badge').first().textContent();
  ok(!!badgeA && badgeA.includes('内置'), `内置徽标正确（实际：「${badgeA}」）`);

  // 窄屏：清标记也不自起（手机上没意义）
  const mob = await browser.newPage({ viewport: { width: 390, height: 844 } } );
  await mob.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.removeItem('owlagent.rpa.tourDone');
  }, TOKEN);
  await mob.goto(BASE, { waitUntil: 'domcontentloaded' });
  await mob.waitForTimeout(2500);
  await mob.keyboard.press('ControlOrMeta+k');
  await mob.waitForTimeout(600);
  await mob.keyboard.type('RPA');
  await mob.waitForTimeout(500);
  await mob.locator('text=RPA 流程自动化').first().click();
  await mob.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await mob.waitForTimeout(700);
  ok(await mob.locator('[data-testid="rpa-tour"]').count() === 0, '窄屏 390：清标记也不自动起导览');

  // ── 清理：验收流程全清（审计账是真记录，保留）──
  for (const f of created) await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}`);
  let left = 0;
  const after = await api('GET', '/api/rpa/flows');
  for (const f of created) if ((after.body.flows || []).some((x) => x.id === f.id)) left++;
  ok(left === 0, '验收流程全清');

  await browser.close();
  console.log(`\n结果：${pass} 过 / ${fail} 败`);
  if (fail) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
}

main().catch((e) => { console.error('跑挂了：', e); process.exit(1); });
