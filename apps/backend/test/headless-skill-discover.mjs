import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// 技能成效账 + 自动发现该存成技能的事（优化清单第 6 条·2026-09-21）真浏览器验收（隔离环境）：
//   ① 接口：把三个会话里反复出现的同一类请求写进会话（PUT）→ 跑发现 → 出一条候选（隔离环境的模型连不上 → 草稿只带触发词、如实备注）；
//   ② 面板：「该存成技能的事」卡在、点「找找看」出回执与候选、填上做法说明后「采纳·建成技能」→ 技能列表里多了它、候选收掉；
//   ③ 设置分页「自动调用记录」里成效账那块在、一句人话如实（还没有记录）；④ 几何：候选里的按钮不溢出卡片。退出码：全过 0，失败 1，环境 2。
const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const ACT_MS = Number(process.env.OWL_MEM_ACT_MS || 8000);
const MARK = '验收发现·把客户需求调研表整理成汇报PPT';

let pass = 0;
let fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); } else { fail++; fails.push(label); console.log('  FAIL', label); }
}
async function api(pathname, token, init = {}) {
  const r = await fetch(BASE + pathname, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}
const inside = (outer, b) => !!outer && !!b && b.width > 0 && b.height > 0 && b.x >= outer.x - 1 && b.x + b.width <= outer.x + outer.width + 1 && b.y >= outer.y - 1 && b.y + b.height <= outer.y + outer.height + 1;

async function openSkillsPanel(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
  const skip = page.locator('button.skip:has-text("跳过")');
  if (await skip.count() > 0) {
    await skip.first().click();
    await page.locator('button.skip:has-text("跳过")').first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
  }
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('.cp-input').first();
  await input.waitFor({ state: 'visible', timeout: ACT_MS });
  await input.fill('技能', { timeout: ACT_MS });
  const hit = page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: /^技能$/ }) }).first();
  await hit.waitFor({ state: 'visible', timeout: ACT_MS });
  await hit.click({ timeout: ACT_MS });
  await page.locator('.overlay').first().waitFor({ state: 'visible', timeout: ACT_MS });
  await page.locator('.overlay [data-testid="skill-discover"]').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
}

async function main() {
  const appData = process.env.OWLAGENT_APP_DATA || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.owlagent', 'app');
  let token = '';
  try { token = readFileSync(path.join(appData, '.token'), 'utf8').trim(); } catch {
    console.error(`✖ 读不到令牌 ${path.join(appData, '.token')}，环境问题`);
    process.exit(2);
  }
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    console.error('✖ 没有 playwright，环境问题（不当违规判）');
    process.exit(2);
  }
  const OUT = artifactsDir('skill-discover');
  let browser;
  const convIds = [];
  try {
    // ── ① 三个会话里各一次同一类请求（正文略有差异，靠文字判等聚成一簇）────────────────
    const variants = [`${MARK}`, `${MARK}，要有封面`, `帮我${MARK}，分三页`];
    for (let i = 0; i < variants.length; i++) {
      const id = `verify-discover-${Date.now().toString(36)}-${i}`;
      const now = Date.now() - (3 - i) * 60_000;
      const r = await api(`/api/chat/conversations/${id}`, token, { method: 'PUT', body: JSON.stringify({ id, title: '验收·自动发现', messages: [{ role: 'user', content: variants[i], at: now }, { role: 'assistant', content: '好的，已整理。', at: now + 1000 }], updatedAt: now + 1000 }) });
      if (r.status !== 200) { console.error(`✖ 写会话失败（HTTP ${r.status}）：${r.text.slice(0, 200)}——环境问题`); process.exit(2); }
      convIds.push(id);
    }
    const run = await api('/api/skills/discover/run', token, { method: 'POST', body: '{}' });
    ok(run.status === 200 && Array.isArray(run.json?.suggestions), `接口：跑发现回 200（${run.status}）`);
    const found = (run.json?.suggestions || []).find((s) => s.samples.some((t) => t.includes('调研表')));
    ok(!!found && found.count === 3 && found.convs === 3, `接口：三个会话里的同一类请求聚成一条候选（实得 ${found ? found.count + '次/' + found.convs + '会话' : '没找到'}）`);
    ok(!!found && (found.drafted === 'model' || (found.drafted === 'triggers-only' && found.draft.triggers.length >= 1 && /没配模型|草稿没让模型写成/.test(found.note || ''))), `接口：草稿要么模型写的、要么只带触发词并如实备注（实得 ${found && found.drafted}·${found && (found.note || '').slice(0, 30)}）`);

    // ── ② 面板：卡在 → 找找看 → 候选 → 填做法 → 采纳建成技能 ────────────────────────────
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); window.localStorage.setItem('owlagent.rpa.tourDone', '1'); }, token);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    await openSkillsPanel(page);
    const card = page.locator('.overlay [data-testid="skill-discover"]').first();
    await card.locator('[data-testid="skill-discover-run"]').click({ timeout: ACT_MS });
    const note = card.locator('[data-testid="skill-discover-note"]');
    await note.filter({ hasText: /发现 \d+ 类|没发现|还没有可以分析|草稿没让模型写成|没接上/ }).first().waitFor({ state: 'visible', timeout: ACT_MS * 12 });
    const items = card.locator('[data-testid="skill-discover-item"]');
    await items.first().waitFor({ state: 'visible', timeout: ACT_MS });
    ok((await items.count()) >= 1, `面板：找找看之后列出候选（${await items.count()} 条）`);
    const item = items.first();
    ok((await item.innerText()).includes('调研表'), '面板：候选里能看到样例原话');
    const cb = await card.boundingBox();
    const bb = await item.locator('button', { hasText: '采纳' }).boundingBox();
    ok(inside(cb, bb), '面板：候选的按钮不溢出卡片');
    await page.screenshot({ path: path.join(OUT, 'discover-list.png') });
    const nameIn = item.locator('input.discover-in').nth(0);
    const promptTa = item.locator('textarea.discover-ta');
    if (!(await nameIn.inputValue()).trim()) await nameIn.fill('调研表转汇报PPT');
    if (!(await promptTa.inputValue()).trim()) await promptTa.fill('读调研表 → 按客户/需求/方案分页 → 出汇报 PPT，带封面。');
    const before = (await api('/api/skills', token)).json?.skills?.length || 0;
    await item.locator('button', { hasText: '采纳' }).click({ timeout: ACT_MS });
    await note.filter({ hasText: /已建成技能/ }).first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
    const after = (await api('/api/skills', token)).json?.skills || [];
    ok(after.length === before + 1 && after.some((s) => /调研表/.test(s.name || '')), `面板采纳：技能列表多了一条（${before} → ${after.length}）`);
    ok((await items.count()) === 0 || !(await items.first().innerText()).includes('调研表'), '面板采纳：这条候选收掉');
    const dis = (await api('/api/skills/discover', token)).json;
    ok(dis && dis.handled >= 1, `接口：采纳过的进 handled（${dis && dis.handled}）`);

    // ── ②b 技能带东西（第 7 条）：编辑刚建成的技能 → 「带东西」一节在 → 附一份文件真传上去 → 卡片出现 📎 小标签 ───────
    const card2 = page.locator('.overlay .item').filter({ hasText: '调研表' }).first();
    await card2.locator('button', { hasText: /^编辑$/ }).first().click({ timeout: ACT_MS });
    const assetsRow = page.locator('.overlay [data-testid="skill-assets"]');
    await assetsRow.first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
    ok((await assetsRow.locator('label.asset-add').count()) === 1, '编辑已保存的技能：「附一份文件」在');
    const tmpFile = path.join(OUT, '验收范本.txt');
    (await import('node:fs')).writeFileSync(tmpFile, '这是验收用的范本文件', 'utf8');
    await assetsRow.locator('label.asset-add input[type=file]').setInputFiles(tmpFile);
    await assetsRow.locator('.asset-chip').filter({ hasText: '验收范本.txt' }).first().waitFor({ state: 'visible', timeout: ACT_MS * 3 });
    const skWith = ((await api('/api/skills', token)).json?.skills || []).find((s) => /调研表/.test(s.name || ''));
    ok(!!skWith && (skWith.assets || []).some((a) => a.name === '验收范本.txt' && a.path), `接口：技能记下了附带文件与磁盘路径（${skWith && (skWith.assets || []).map((a) => a.name).join('/')}）`);
    await page.locator('.overlay button', { hasText: /^取消$/ }).first().click({ timeout: ACT_MS }).catch(() => {});
    ok((await card2.locator('.itrig-chip').filter({ hasText: '验收范本.txt' }).count()) === 1, '卡片：带东西小标签出现 📎 验收范本.txt');

    // ── ③ 设置分页「自动调用记录」里的成效账 ────────────────────────────────────────────
    await page.locator('.overlay button.skill-tab').nth(2).click({ timeout: ACT_MS });
    await page.locator('.overlay button.mini', { hasText: '自动调用记录' }).first().click({ timeout: ACT_MS });
    const fx = page.locator('.overlay [data-testid="skill-effect"]');
    await fx.first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
    const fxText = (await fx.first().innerText()).trim();
    ok(/还没有自动调用记录|轮自动调用/.test(fxText), `设置分页：成效账那块在、一句人话如实（「${fxText.slice(0, 30)}」）`);
    await page.screenshot({ path: path.join(OUT, 'effect.png') });
  } catch (e) {
    fail++;
    fails.push('脚本异常：' + String(e && e.stack || e).slice(0, 400));
    console.log('  FAIL 脚本异常', String(e && e.stack || e).slice(0, 400));
  } finally {
    if (browser) await browser.close().catch(() => {});
    try {
      for (const id of convIds) await api(`/api/chat/conversations/${id}`, token, { method: 'DELETE' }).catch(() => {});
      const skills = (await api('/api/skills', token)).json?.skills || [];
      for (const s of skills) if (/调研表/.test(s.name || '')) await api(`/api/skills/${s.id}`, token, { method: 'DELETE' }).catch(() => {});
    } catch { /* 收拾失败不影响判定 */ }
  }
  console.log(`\n[skill-discover] PASS ${pass} · FAIL ${fail}${fail ? '\n  失败项：\n  - ' + fails.join('\n  - ') : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('✖ 脚本异常：', e && e.stack || e); process.exit(2); });
