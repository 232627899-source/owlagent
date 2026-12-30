import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// 记忆·满了归档不淘汰 + 整并（优化清单第 5 条·2026-09-21）真浏览器验收（隔离环境·数据根是临时的）：
//   ① 接口：记满 200 条再记一条 → 在册 200、归档 1（最旧那条），一条不丢；
//   ② 面板：「归档与整并」卡在、点「查看归档」列出那条、点「恢复」它回在册（接口核对 201 条）；再挤出两条、「彻底删除」二次确认只删点的那条；
//   ③ 「整并相似记忆」在没配模型的环境里如实说「一条都没动」（绝不假装合并）；④ 几何：按钮不溢出卡片。
//   跑完把本脚本加的条目清掉（隔离环境本就临时；--live 真机跑时靠这段收拾）。退出码：全过 0，失败 1，环境 2。
const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const ACT_MS = Number(process.env.OWL_MEM_ACT_MS || 8000);
const MARK = '验收归档·第';
const CAP = 200;

let pass = 0;
let fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); } else { fail++; fails.push(label); console.log('  FAIL', label); }
}
async function api(pathname, token, init = {}) {
  const r = await fetch(BASE + pathname, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}
const inside = (outer, b) => !!outer && !!b && b.width > 0 && b.height > 0 && b.x >= outer.x - 1 && b.x + b.width <= outer.x + outer.width + 1 && b.y >= outer.y - 1 && b.y + b.height <= outer.y + outer.height + 1;

async function openMemoryPanel(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
  const skip = page.locator('button.skip:has-text("稍后设置")');
  if (await skip.count() > 0) {
    await skip.first().click();
    await page.locator('button.skip:has-text("稍后设置")').first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
  }
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('.cp-input').first();
  await input.waitFor({ state: 'visible', timeout: ACT_MS });
  await input.fill('我的记忆', { timeout: ACT_MS });
  const hit = page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: '我的记忆' }) }).first();
  await hit.waitFor({ state: 'visible', timeout: ACT_MS });
  await hit.click({ timeout: ACT_MS });
  await page.locator('.overlay').first().waitFor({ state: 'visible', timeout: ACT_MS });
  // 归档和整并收在「记忆设置与整理」里，平时折叠，先点开
  await page.locator('.overlay details.memory-tools > summary').click({ timeout: ACT_MS * 2 });
  await page.locator('.overlay [data-testid="mem-archived"]').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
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
  const OUT = artifactsDir('memory-archive');
  let browser;
  try {
    // ── ① 接口：记满 200 条再记一条（正文互不包含，避开确定性去重）────────────────────────
    const base = (await api('/api/memory', token)).json?.facts?.length || 0;
    const need = CAP - base + 1; // 让在册刚好溢出一条
    for (let i = 0; i < need; i++) {
      const r = await api('/api/memory', token, { method: 'POST', body: JSON.stringify({ kind: 'fact', text: `${MARK} ${i} 号完` }) });
      if (r.status !== 200 || !r.json?.ok) { console.error(`✖ 新增记忆失败（HTTP ${r.status}）：${r.text.slice(0, 200)}——环境问题`); process.exit(2); }
    }
    const list1 = (await api('/api/memory', token)).json;
    const ar1 = (await api('/api/memory/archived', token)).json;
    ok(list1?.facts?.length === CAP, `接口：在册封顶 ${CAP} 条（实得 ${list1?.facts?.length}）`);
    ok(Array.isArray(ar1?.items) && ar1.items.length >= 1 && ar1.items.every((e) => e.reason === 'overflow'), `接口：挤出去的进了归档、原因＝溢出（实得 ${ar1?.items?.length} 条）`);
    const first = ar1?.items?.[0];
    ok(first && (list1.facts.length + ar1.items.length) === base + need, '接口：在册 + 归档 = 原有 + 新增，一条不丢');

    // ── ② 面板：看归档 → 恢复 ───────────────────────────────────────────────────────
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    await openMemoryPanel(page);
    const card = page.locator('.overlay [data-testid="mem-archived"]').first();
    await card.locator('[data-testid="mem-archived-run"]').click({ timeout: ACT_MS });
    const items = card.locator('[data-testid="mem-archived-item"]');
    await items.first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
    ok((await items.count()) === ar1.items.length, `面板：归档列表条数与接口一致（${await items.count()}）`);
    const row0 = items.first();
    ok((await row0.innerText()).includes(first.text.slice(0, 12)), '面板：列出的正文就是接口里那条');
    const cb = await card.boundingBox();
    const rb = await row0.locator('[data-testid="mem-archived-restore"]').boundingBox();
    ok(inside(cb, rb), '面板：「恢复」按钮落在卡片框内（不溢出）');
    await page.screenshot({ path: path.join(OUT, 'archived-list.png') });
    await row0.locator('[data-testid="mem-archived-restore"]').click({ timeout: ACT_MS });
    await page.locator('[data-testid="mem-archived-note"]').filter({ hasText: '已恢复' }).first().waitFor({ state: 'visible', timeout: ACT_MS });
    const list2 = (await api('/api/memory', token)).json;
    const ar2 = (await api('/api/memory/archived', token)).json;
    ok(list2?.facts?.length === CAP + 1 && ar2?.items?.length === ar1.items.length - 1, `面板恢复：在册 ${list2?.facts?.length}（201）、归档 ${ar2?.items?.length}（少一条）——恢复不拿别的条目垫`);
    ok(list2.facts.some((f) => f.text === first.text), '面板恢复：那条真回到了在册');

    // ── ③ 再挤两条 → 彻底删除二次确认，只删点的那条 ───────────────────────────────────
    await api('/api/memory', token, { method: 'POST', body: JSON.stringify({ kind: 'fact', text: `${MARK}再挤一条完` }) });
    const ar3 = (await api('/api/memory/archived', token)).json;
    ok(ar3?.items?.length === ar2.items.length + 2, `接口：在册 202 → 挤出两条进归档（实得 ${ar3?.items?.length}）`);
    await card.locator('[data-testid="mem-archived-run"]').click({ timeout: ACT_MS });
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="mem-archived-item"]').length === n, ar3.items.length, { timeout: ACT_MS });
    const victim = card.locator('[data-testid="mem-archived-item"]').first();
    const victimText = (await victim.locator('.nd-txt').innerText()).trim();
    await victim.locator('button', { hasText: /^彻底删除$/ }).click({ timeout: ACT_MS });
    ok((await victim.locator('.confirm-q').count()) === 1, '面板：彻底删除先问一句（二次确认）');
    await victim.locator('button', { hasText: /^确认删除$/ }).click({ timeout: ACT_MS });
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="mem-archived-item"]').length === n, ar3.items.length - 1, { timeout: ACT_MS });
    const ar4 = (await api('/api/memory/archived', token)).json;
    ok(ar4?.items?.length === ar3.items.length - 1 && !ar4.items.some((e) => e.text === victimText), '面板彻底删：只删了点的那条，别的还在');

    // ── ④ 整并：没配模型的环境里如实说「一条都没动」───────────────────────────────────
    const before5 = (await api('/api/memory', token)).json?.facts?.length;
    await card.locator('[data-testid="mem-consolidate"]').click({ timeout: ACT_MS });
    const note = page.locator('[data-testid="mem-archived-note"]');
    // 隔离环境挂的是个连不上的本地模型：引擎按值守重试链试满才认输（后端给整并的模型调用 90s 上限，比前端 120s 止损短），
    //   这里等到 120s——等的是「如实说没答上来」那句回执，不是等它成功
    await note.filter({ hasText: /一条都没动|不需要整并|没答上来|读不出结果/ }).first().waitFor({ state: 'visible', timeout: ACT_MS * 15 });
    const noteText = (await note.first().innerText()).trim();
    const list5 = (await api('/api/memory', token)).json;
    ok(/一条都没动|不需要整并/.test(noteText) && list5?.facts?.length === before5, `整并：没模型时如实说、一条不动（在册 ${before5} → ${list5?.facts?.length}；回执「${noteText.slice(0, 40)}…」）`);
    await page.screenshot({ path: path.join(OUT, 'consolidate-note.png') });
  } catch (e) {
    fail++;
    fails.push('脚本异常：' + String(e && e.stack || e).slice(0, 400));
    console.log('  FAIL 脚本异常', String(e && e.stack || e).slice(0, 400));
  } finally {
    if (browser) await browser.close().catch(() => {});
    // 收拾：本脚本加的在册条目 + 归档条目（隔离环境本就临时；真机 --live 跑时靠这段）
    try {
      const cur = (await api('/api/memory', token)).json;
      for (const f of cur?.facts || []) if (f.text.startsWith(MARK)) await api(`/api/memory/fact/${f.at}`, token, { method: 'DELETE', body: JSON.stringify({ text: f.text }) }).catch(() => {});
      const ar = (await api('/api/memory/archived', token)).json;
      for (const e of ar?.items || []) if (e.text.startsWith(MARK)) await api(`/api/memory/archived/${e.at}?text=${encodeURIComponent(e.text)}`, token, { method: 'DELETE' }).catch(() => {});
    } catch { /* 收拾失败不影响判定 */ }
  }
  console.log(`\n[memory-archive] PASS ${pass} · FAIL ${fail}${fail ? '\n  失败项：\n  - ' + fails.join('\n  - ') : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('✖ 脚本异常：', e && e.stack || e); process.exit(2); });
