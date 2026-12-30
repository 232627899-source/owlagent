// 记忆「时效 / 情境」面板验收（2026-09-21·用户「很多信息是及时性的……不能张冠李戴」）：从**真接口**一路验到**真 DOM**——
//   ① 接口：手动新增能带时效（长期 / 一事一议 / 有时限），列表里带回 validity / topic / validUntil；
//   ② 面板：每条记忆右侧的时效标签——长期只留一颗淡淡的「时效」小字（不抢眼）、一事一议写「一事一议·那件事」、
//      过期的写「已过期（到 哪天）」且灰掉；标签不许溢出所在那一行；
//   ③ 改时效：点标签 → 三选一 → 一事一议填「关于哪件事」、有时限填日期 → 「好」→ 标签当场变、接口里真改了；改回长期 → 字段真清掉；
//   ④ 「按时效整理旧记忆」：带「本周五前」的旧条目被标成有时限（按记下那天算）、注记列出改了哪几条；再点一次＝没有需要改的（幂等）。
// 判据一个字不放松：显示的必须等于接口里存的；「一条没删」用条数核。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-memory-validity.mjs`；打真机 8787 加 `--live`（会往真记忆里写四条测试记忆，跑完自己删）。
//   退出码：全过 0，断言失败 1，环境问题 2（含隔离守卫拦下）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs';
import { seenContrast } from './_contrast.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const ACT_MS = Number(process.env.OWL_MEM_ACT_MS || 8000);
const BADGE = '[data-testid="mem-span"]';
const SEL = '[data-testid="mem-span-select"]';
// 正文要够独特：面板里可能躺着别的记忆，行定位靠正文过滤
const T_DURABLE = '验收·老板姓王';
const T_SIT = '验收·张总这单要蓝色主色';
const T_EXPIRED = '验收·本周促销价八折';
const T_OLD = '验收·本周五前把方案发给张总';

let pass = 0;
let fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); } else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const dayOf = (ms) => {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

async function api(pathname, token, init = {}) {
  const r = await fetch(BASE + pathname, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 留 null */ }
  return { status: r.status, json, text };
}
const findFact = (list, text) => (list?.facts || []).find((f) => f.text === text);

/** 开「我的记忆」面板并等到我们那几条真的渲染出来（列表异步拉回来，不等就会量到空面板）。 */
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
  await page.locator('.overlay .item').filter({ hasText: T_DURABLE }).first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
}
const row = (page, text) => page.locator('.overlay .item').filter({ hasText: text }).first();

/** 标签得在它那一行的框里（不溢出、不叠到别的行上）。 */
async function insideRow(page, text) {
  const r = row(page, text);
  const rb = await r.boundingBox();
  const bb = await r.locator(BADGE).first().boundingBox();
  if (!rb || !bb) return false;
  return bb.width > 0 && bb.height > 0 && bb.x >= rb.x - 1 && bb.x + bb.width <= rb.x + rb.width + 1 && bb.y >= rb.y - 1 && bb.y + bb.height <= rb.y + rb.height + 1;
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
  const OUT = artifactsDir('memory-validity');
  let browser;
  const added = [];
  try {
    // ── ① 接口：新增四条（长期 / 一事一议 / 有时限已过期 / 旧式带日期口吻） ────────────────
    const posts = [
      { kind: 'fact', text: T_DURABLE },
      { kind: 'fact', text: T_SIT, validity: 'situational', topic: '张总这单' },
      { kind: 'fact', text: T_EXPIRED, validity: 'temporal', validUntil: '2020-01-01' },
      { kind: 'fact', text: T_OLD },
    ];
    let list = null;
    for (const body of posts) {
      const r = await api('/api/memory', token, { method: 'POST', body: JSON.stringify(body) });
      if (r.status !== 200 || !r.json?.ok) { console.error(`✖ 新增记忆失败（HTTP ${r.status}）：${r.text.slice(0, 200)}——环境问题`); process.exit(2); }
      list = r.json.list;
      added.push(body.text);
    }
    const sit = findFact(list, T_SIT);
    const exp = findFact(list, T_EXPIRED);
    ok(findFact(list, T_DURABLE) && findFact(list, T_DURABLE).validity === undefined, '接口：不带时效新增＝长期（列表里没有 validity 字段）');
    ok(sit && sit.validity === 'situational' && sit.topic === '张总这单', `接口：一事一议带回 validity/topic（实得 ${sit && sit.validity}/${sit && sit.topic}）`);
    ok(exp && exp.validity === 'temporal' && typeof exp.validUntil === 'number' && dayOf(exp.validUntil) === '2020-01-01', `接口：有时限的到期解析成时间戳（实得 ${exp && exp.validUntil}）`);
    const bad = await api('/api/memory', token, { method: 'POST', body: JSON.stringify({ kind: 'fact', text: '验收·说不清到期', validity: 'temporal', validUntil: '随便什么时候' }) });
    added.push('验收·说不清到期');
    const badIt = findFact(bad.json?.list, '验收·说不清到期');
    ok(badIt && badIt.validity === undefined && badIt.validUntil === undefined, '接口：到期认不出 → 不编日期、按长期落（条目照样在）');
    const before = (bad.json?.list?.facts || []).length;

    // ── ② 面板：标签形态 ───────────────────────────────────────────────────────
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    await openMemoryPanel(page);

    const badgeText = async (text) => (await row(page, text).locator(BADGE).first().innerText()).trim();
    const badgeClass = async (text) => (await row(page, text).locator(BADGE).first().getAttribute('class')) || '';
    ok((await badgeText(T_DURABLE)) === '时效' && /\bblank\b/.test(await badgeClass(T_DURABLE)), '面板：长期条目只留一颗淡淡的「时效」小字');
    // 淡不淡按看到的效果量：小字和底色的对比度不到正文的七成，没有底色也没有边框；但也不能淡到看不清（至少 4.5）。
    //   原先是调低透明度，现在换成浅一档的字色，两种做法都按算出来的颜色判。
    const badgeSeen = await seenContrast(row(page, T_DURABLE).locator(BADGE).first());
    const textSeen = await seenContrast(row(page, T_DURABLE).locator('.txt').first());
    ok(badgeSeen.contrast < textSeen.contrast * 0.7 && badgeSeen.contrast >= 4.5 && badgeSeen.bgAlpha === 0 && badgeSeen.borderAlpha === 0,
      `面板：长期那颗小字真是淡的，又看得清（对比度 ${badgeSeen.contrast.toFixed(1)}，正文 ${textSeen.contrast.toFixed(1)}·底色和边框透明度 ${badgeSeen.bgAlpha}/${badgeSeen.borderAlpha}）`);
    ok((await badgeText(T_SIT)) === '一事一议·张总这单' && !/\bblank\b/.test(await badgeClass(T_SIT)), `面板：一事一议写明关于哪件事（实得「${await badgeText(T_SIT)}」）`);
    ok((await badgeText(T_EXPIRED)) === '已过期（到 2020-01-01）' && /\bexpired\b/.test(await badgeClass(T_EXPIRED)), `面板：过期的标「已过期（到 哪天）」（实得「${await badgeText(T_EXPIRED)}」）`);
    ok((await insideRow(page, T_SIT)) && (await insideRow(page, T_EXPIRED)) && (await insideRow(page, T_DURABLE)), '面板：三种标签都没溢出所在那一行');
    await page.screenshot({ path: path.join(OUT, 'badges.png') });

    // ── ③ 改时效：长期 → 一事一议（填话题）→ 长期 ────────────────────────────
    await row(page, T_DURABLE).locator(BADGE).first().click({ timeout: ACT_MS });
    const sel = row(page, T_DURABLE).locator(SEL);
    await sel.waitFor({ state: 'visible', timeout: ACT_MS });
    await sel.selectOption('situational');
    // 排版（2026-09-21 用户真机截图：改时效时正文被压成一个字一行、编辑 / 删除被顶出卡片）：
    //   正文宽度至少占行宽一半、高度不超过三行；最右的按钮不越出卡片；控件组在正文下面一行。
    const geo = await row(page, T_DURABLE).evaluate((li) => {
      const r = li.getBoundingClientRect();
      const t = li.querySelector('.txt').getBoundingClientRect();
      const btns = [...li.querySelectorAll('button.mini')].map((b) => b.getBoundingClientRect().right);
      const e = li.querySelector('[data-testid="mem-span-edit"]').getBoundingClientRect();
      return { rowW: r.width, rowRight: r.right, txtW: t.width, txtH: t.height, txtBottom: t.bottom, btnRight: Math.max(...btns), editTop: e.top };
    });
    ok(geo.txtW >= geo.rowW * 0.5, `改时效时正文被挤扁了：正文宽 ${geo.txtW} / 行宽 ${geo.rowW}`);
    ok(geo.txtH <= 66, `改时效时正文被压成一个字一行：高 ${geo.txtH}px`);
    ok(geo.btnRight <= geo.rowRight + 1, `按钮越出卡片：${geo.btnRight} > ${geo.rowRight}`);
    ok(geo.editTop >= geo.txtBottom - 2, `改时效控件没有独占一行：控件顶 ${geo.editTop} / 正文底 ${geo.txtBottom}`);
    const topicIn = row(page, T_DURABLE).locator('input.span-in');
    await topicIn.waitFor({ state: 'visible', timeout: ACT_MS });
    await topicIn.fill('李总合同');
    await row(page, T_DURABLE).locator('button.mini.ok', { hasText: '好' }).click({ timeout: ACT_MS });
    await row(page, T_DURABLE).locator(BADGE).filter({ hasText: '一事一议·李总合同' }).first().waitFor({ state: 'visible', timeout: ACT_MS });
    let cur = findFact((await api('/api/memory', token)).json, T_DURABLE);
    ok(cur && cur.validity === 'situational' && cur.topic === '李总合同', `改时效：面板改成一事一议后接口里真改了（${cur && cur.validity}/${cur && cur.topic}）`);
    await page.screenshot({ path: path.join(OUT, 'span-edit.png') });
    // 一事一议不填话题 → 面板拦下（不发请求）
    await row(page, T_SIT).locator(BADGE).first().click({ timeout: ACT_MS });
    await row(page, T_SIT).locator(SEL).waitFor({ state: 'visible', timeout: ACT_MS });
    await row(page, T_SIT).locator('input.span-in').fill('');
    await row(page, T_SIT).locator('button.mini.ok', { hasText: '好' }).click({ timeout: ACT_MS });
    const err = page.locator('.overlay .err, .overlay .error').first();
    await err.waitFor({ state: 'visible', timeout: ACT_MS }).catch(() => {});
    const errText = (await err.count()) ? (await err.innerText()).trim() : '';
    ok(/关于哪件事/.test(errText), `改时效：一事一议没写话题被拦下并说明（实得「${errText.slice(0, 40)}」）`);
    cur = findFact((await api('/api/memory', token)).json, T_SIT);
    ok(cur && cur.topic === '张总这单', '改时效：被拦下的那次没有动接口里的话题');
    await row(page, T_SIT).locator('button.mini', { hasText: '取消' }).click({ timeout: ACT_MS });
    // 改回长期 → 字段清掉、小字回到「时效」
    await row(page, T_DURABLE).locator(BADGE).first().click({ timeout: ACT_MS });
    await row(page, T_DURABLE).locator(SEL).waitFor({ state: 'visible', timeout: ACT_MS });
    await row(page, T_DURABLE).locator(SEL).selectOption('durable');
    await row(page, T_DURABLE).locator('button.mini.ok', { hasText: '好' }).click({ timeout: ACT_MS });
    await row(page, T_DURABLE).locator(BADGE).filter({ hasText: '时效' }).first().waitFor({ state: 'visible', timeout: ACT_MS });
    cur = findFact((await api('/api/memory', token)).json, T_DURABLE);
    ok(cur && cur.validity === undefined && cur.topic === undefined, '改时效：改回长期后接口里字段真清掉了');
    // 一事一议 → 有时限（填日期）
    await row(page, T_SIT).locator(BADGE).first().click({ timeout: ACT_MS });
    await row(page, T_SIT).locator(SEL).waitFor({ state: 'visible', timeout: ACT_MS });
    await row(page, T_SIT).locator(SEL).selectOption('temporal');
    const dateIn = row(page, T_SIT).locator('input.span-in[type="date"]');
    await dateIn.waitFor({ state: 'visible', timeout: ACT_MS });
    await dateIn.fill('2099-12-31');
    await row(page, T_SIT).locator('button.mini.ok', { hasText: '好' }).click({ timeout: ACT_MS });
    await row(page, T_SIT).locator(BADGE).filter({ hasText: '有效到 2099-12-31' }).first().waitFor({ state: 'visible', timeout: ACT_MS });
    cur = findFact((await api('/api/memory', token)).json, T_SIT);
    ok(cur && cur.validity === 'temporal' && typeof cur.validUntil === 'number' && dayOf(cur.validUntil) === '2099-12-31', `改时效：有时限填了日期后接口里是时间戳（${cur && cur.validUntil}）`);

    // ── ④ 按时效整理旧记忆：只标不删、幂等 ───────────────────────────────────
    //   这个按钮收在「记忆设置与整理」里，平时折叠，先点开
    await page.locator('.overlay details.memory-tools > summary').click({ timeout: ACT_MS });
    await page.locator('[data-testid="mem-reclassify"]').first().click({ timeout: ACT_MS });
    const note = page.locator('[data-testid="mem-reclass-note"]').first();
    await note.waitFor({ state: 'visible', timeout: ACT_MS });
    let noteText = (await note.innerText()).trim();
    ok(/整理了 1 条/.test(noteText) && noteText.includes('本周五前') && /有效到 \d{4}-\d{2}-\d{2}/.test(noteText), `整理：注记列出改了哪一条、改成什么（实得「${noteText.slice(0, 80)}」）`);
    const after = (await api('/api/memory', token)).json;
    const old = findFact(after, T_OLD);
    ok((after?.facts || []).length === before, `整理：一条没删（${before} → ${(after?.facts || []).length}）`);
    ok(old && old.validity === 'temporal' && typeof old.validUntil === 'number' && dayOf(old.validUntil) === dayOf(parseFriday(old.at)), `整理：「本周五前」按记下那天的周五算（${old && dayOf(old.validUntil)}）`);
    ok((await badgeText(T_OLD)).startsWith('有效到 ') || (await badgeText(T_OLD)).startsWith('已过期'), `整理：面板那条的标签跟着变（「${await badgeText(T_OLD)}」）`);
    await page.locator('[data-testid="mem-reclassify"]').first().click({ timeout: ACT_MS });
    await page.locator('[data-testid="mem-reclass-note"]').filter({ hasText: '没有需要改的' }).first().waitFor({ state: 'visible', timeout: ACT_MS }).catch(() => {});
    noteText = (await note.innerText()).trim();
    ok(/没有需要改的/.test(noteText), `整理：再点一次＝没有需要改的（幂等·实得「${noteText.slice(0, 40)}」）`);
    await page.screenshot({ path: path.join(OUT, 'reclassified.png') });
  } finally {
    if (browser) await browser.close().catch(() => {});
    // 打真机时别把四条测试记忆留在用户的记忆里
    for (const text of added) {
      const cur = findFact((await api('/api/memory', token)).json, text);
      if (cur) await api(`/api/memory/fact/${cur.at}`, token, { method: 'DELETE', body: JSON.stringify({ text }) }).catch(() => {});
    }
  }
  console.log(`\n[memory-validity] PASS ${pass} · FAIL ${fail}${fail ? '\n  失败项：\n  - ' + fails.join('\n  - ') : ''}`);
  process.exit(fail ? 1 : 0);
}
/** 记下那天所在周还没到的周五（今天就是周五＝今天），与后端解析同口径。 */
function parseFriday(at) {
  const d = new Date(at);
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const delta = (5 - today.getDay() + 7) % 7;
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() + delta).getTime();
}

main().catch((e) => { console.error('✖ 脚本异常：', e && e.stack || e); process.exit(2); });
