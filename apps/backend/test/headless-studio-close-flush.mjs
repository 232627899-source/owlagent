// T172 剪辑器「关闭不吞改动」·无头真跑验收（2026-09-10）：改动 → 点 ✕ → 自动保存被**冲刷落盘**；
//   还没存过工程时 ✕ 不硬关而是亮一条行内确认；脏态期间挂着浏览器级关闭守卫、存回去就摘掉。
// 卡面（docs/upgrade-plan.md · T172「补测试」）点名的四条断言，逐条在真浏览器里量：
//   ① 改动后 0.5s 点 ✕ → 抓到 /api/studio/projects/<id>/autosave 请求发出，且请求体工程内容里**含那笔改动**；
//   ② 从改动到那次自动保存成功之前，顶栏徽标文案 =「已保存」的采样 **0 次**（每 100ms 采一次·绝不谎报已保存）；
//   ③ 未存过工程点 ✕ → 出现行内确认条 1 条、剪辑器**未卸载**（改动还在）；
//   ④ 脏态时 window.onbeforeunload 非空；保存成功后归 null（两态各一条）。
//
// 为什么另起一支、不并进 headless-studio-parity.mjs：那支喂的是**本机文件**（blob: 源），
//   剪辑器的 canPersistSource 为假 → 自动保存在那条路上**永不触发**（存了下次打不开画面，这是既有的诚实拦截），
//   卡面这四条一条也量不出来。本支改从「我的录像」进剪辑器（同源 /api 地址＝存得回），才走得到冲刷那条路。
// 录像用 POST /api/studio/recordings 预先种一段真 mp4（就是 parity 那支在用的 4 秒测试片），
//   不靠真录屏——无头环境拿不到屏幕共享，且录屏与本卡要验的关闭链无关。
// 经 _run-rpa-isolated.mjs 跑（临时数据根 + 空闲端口 + 假 provider），绝不碰 8787 与真实数据根。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || '.', '.token'), 'utf8').trim();
const CLIP = readFileSync(path.join('test', 'fixtures', 'studio-parity-clip.mp4'));

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

/** 顶栏徽标当前文案（剪辑器已卸载→null）。 */
async function chipText(page) {
  const n = await page.locator('.se-save-chip').count();
  return n ? (await page.locator('.se-save-chip').first().innerText()).trim() : null;
}
/** 页面上此刻挂没挂浏览器级关闭守卫（utils/unloadGuard 那只）。 */
function unloadGuardMounted(page) {
  return page.evaluate(() => typeof window.onbeforeunload === 'function');
}
/** 改工程名＝一笔确定性的用户改动：@change 一触即 scheduleAutosave（见 StudioEditor.onProjectRenamed）。 */
async function renameProject(page, name) {
  const input = page.locator('.se-proj-name').first();
  await input.fill(name);
  await input.press('Enter'); // @keydown.enter → blur → @change → scheduleAutosave
  await page.waitForTimeout(120);
}

// —— ① 先种一段「我的录像」（同源地址＝剪辑器认得、存得回工程）——
const planted = await fetch(`${BASE}/api/studio/recordings?name=${encodeURIComponent('关闭冲刷验收片')}&ext=mp4`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
  body: CLIP,
});
const plantedJson = await planted.json().catch(() => null);
if (!planted.ok || !plantedJson?.url) {
  console.error('环境失败：种录像没成功', planted.status, JSON.stringify(plantedJson));
  process.exit(2);
}
console.log(`  [种子] 已存入「我的录像」：${plantedJson.name}（${plantedJson.bytes} 字节）`);

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, TOKEN);

// 自动保存请求台账：URL + 请求体 + 响应落地时刻（②的时间基准就取它）。
const autosaves = [];
page.on('request', (req) => {
  if (req.method() === 'POST' && /\/api\/studio\/projects\/[^/]+\/autosave$/.test(req.url())) {
    autosaves.push({ url: req.url(), body: req.postData() || '', doneAt: 0, status: 0 });
  }
});
page.on('response', (resp) => {
  if (/\/api\/studio\/projects\/[^/]+\/autosave$/.test(resp.url())) {
    const rec = autosaves.filter((x) => x.url === resp.url() && !x.doneAt).pop();
    if (rec) { rec.doneAt = Date.now(); rec.status = resp.status(); }
  }
});

try {
  // —— ② 进录屏创作面板 → 从「我的录像」进剪辑器 ——
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.composer-input', { timeout: 60000 });
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForSelector('.cp-input', { timeout: 30000 });
  await page.fill('.cp-input', '录屏');
  await page.locator('[data-command=studio]').click();
  await page.waitForSelector('.recrow', { timeout: 10000 });
  await page.waitForSelector('.recitem', { timeout: 10000 });
  await page.locator('.recitem').first().locator('button', { hasText: '进入剪辑器' }).click();
  await page.waitForSelector('.studio-editor', { timeout: 45000 });
  await page.waitForSelector('.se-timeline', { timeout: 45000 });
  await page.waitForTimeout(1800); // 视频元数据/首帧/时间线装配
  ok((await page.locator('.se-clip').count()) >= 1, '从「我的录像」进剪辑器，时间线已装上片段');
  ok(await chipText(page) === '未保存', `刚进来·还没存过：徽标「未保存」（实际「${await chipText(page)}」）`);
  ok((await unloadGuardMounted(page)) === false, '刚进来·没改动：window.onbeforeunload 是空的（不无故拦人）');

  // ══════ ③ 未存过工程 + 有改动 → 点 ✕ 不硬关，亮一条行内确认条 ══════
  console.log('\n【一】未存过工程：改一笔 → 点 ✕ → 行内确认条拦下，剪辑器不卸载');
  await renameProject(page, '关闭守卫·未存过工程');
  // 没存过的工程不会自动保存，徽标就不能许诺「稍后自动保存」，要直说让人先存一次；存过的工程才写「等待自动保存」（见【三】）
  ok(await chipText(page) === '请先保存工程', `没存过又有改动：徽标如实说「请先保存工程」（实际「${await chipText(page)}」）`);
  await page.waitForTimeout(2200); // 等过自动保存的防抖时间（1.5 秒）
  ok(autosaves.length === 0, '   没存过的工程确实不会自动保存（徽标没说错）');
  ok((await unloadGuardMounted(page)) === true, '★卡面④上半：脏态时 window.onbeforeunload 非空（误按 Ctrl+W / F5 会先弹原生确认）');
  await page.locator('.se-close').first().click();
  await page.waitForTimeout(400);
  ok((await page.locator('.cgbar').count()) === 1, '★卡面③：未存过工程点 ✕ → 行内确认条恰好 1 条');
  ok((await page.locator('.studio-editor').count()) === 1, '★卡面③：剪辑器**未卸载**（这一版改动还在台面上）');
  ok((await page.locator('.se-proj-name').first().inputValue()) === '关闭守卫·未存过工程', '   条亮着时那笔改动一个字没丢');
  await page.locator('.cgbar button', { hasText: '取消' }).first().click();
  await page.waitForTimeout(250);
  ok((await page.locator('.cgbar').count()) === 0 && (await page.locator('.studio-editor').count()) === 1, '   点「取消」收条、留在剪辑器里接着改');

  // ══════ ④ 手动保存一次 → 守卫摘掉 ══════
  console.log('\n【二】手动保存一次：徽标转「已保存」、浏览器级守卫归 null');
  await page.locator('.se-proj-btn', { hasText: '保存工程' }).first().click();
  await page.waitForFunction(
    () => (document.querySelector('.se-save-chip')?.textContent || '').trim() === '已保存',
    undefined,
    { timeout: 60000 },
  ).catch(() => { /* 下一条断言会如实报出实际文案 */ });
  ok(await chipText(page) === '已保存', `保存成功后徽标「已保存」（实际「${await chipText(page)}」）`);
  ok((await unloadGuardMounted(page)) === false, '★卡面④下半：保存成功后 window.onbeforeunload 归 null（不再拦人）');

  // ══════ ⑤ 已存过工程：改一笔 → 0.5s 点 ✕ → 自动保存被冲刷出去且带着这笔改动 ══════
  console.log('\n【三】已存过工程：改一笔 → 0.5s 点 ✕ → 冲刷落盘（请求体含这笔改动）+ 全程不谎报「已保存」');
  const MARK = '关闭冲刷·改动标记-' + Date.now().toString(36);
  const beforeN = autosaves.length;
  // 采样器：每 100ms 记一次徽标文案 + 时刻（时刻用同一台机器的挂钟，与 Node 侧的 doneAt 可比）。
  await page.evaluate(() => {
    window.__chipSamples = [];
    // 改动「真的提交进页面」那一刻（改名框 Enter → blur → change，自动保存就从这里排上）：只有这之后、落盘成功之前的采样才算数——
    //   之前那几拍采到的是上一步真存好了的「已保存」（2026-09-26 完整质检并发档：机器一忙 fill 慢了，采样器先跑了一拍，冤红一次）。
    window.__editAt = 0;
    document.querySelector('.se-proj-name')?.addEventListener('change', () => { if (!window.__editAt) window.__editAt = Date.now(); }, { once: true });
    window.__chipTimer = setInterval(() => {
      const el = document.querySelector('.se-save-chip');
      window.__chipSamples.push({ t: Date.now(), text: el ? (el.textContent || '').trim() : null });
    }, 100);
  });
  await renameProject(page, MARK);
  await page.waitForTimeout(500); // 卡面口径：改动后 0.5s 就点 ✕（防抖 1.5s 还没到点，全靠冲刷把它逼出去）
  ok(await chipText(page) === '等待自动保存', `   存过的工程又改了一笔：徽标写「等待自动保存」（实际「${await chipText(page)}」）`);
  ok(autosaves.length === beforeN, '   0.5s 时防抖还没到点：此刻自动保存一次都还没发（冲刷是被 ✕ 逼出来的，不是碰巧到点）');
  await page.locator('.se-close').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.studio-editor').length === 0, undefined, { timeout: 60000 })
    .catch(() => { /* 下一条断言会如实报出实际状态 */ });
  await page.evaluate(() => { clearInterval(window.__chipTimer); });
  const samples = await page.evaluate(() => window.__chipSamples || []);

  const flushed = autosaves.slice(beforeN);
  ok(flushed.length >= 1, `★卡面①：点 ✕ 后真发出了自动保存请求（${flushed.length} 次）`);
  const carried = flushed.find((x) => x.body.includes(MARK));
  ok(!!carried, `★卡面①：请求体工程内容里**含那笔改动**（工程名「${MARK}」）`);
  ok(!!carried && carried.status === 200, `   那次自动保存服务端真收下了（HTTP ${carried?.status ?? '—'}）`);
  ok((await page.locator('.studio-editor').count()) === 0, '   冲刷成功后才真关掉剪辑器（不是「先关了再说」）');

  const doneAt = carried?.doneAt || 0;
  const editAt = await page.evaluate(() => window.__editAt || 0).catch(() => 0);
  ok(editAt > 0, '   页面真收到了这笔改动（改名框的 change 事件）——窗口从这一刻算起');
  const before = samples.filter((s) => s.t >= editAt && s.t <= doneAt);
  const liedTimes = before.filter((s) => s.text === '已保存').length;
  ok(before.length >= 3, `   采样有效（落盘前共采到 ${before.length} 次·每 100ms 一次）`);
  ok(liedTimes === 0, `★卡面②：从改动到落盘成功之前，徽标说「已保存」的采样 ${liedTimes} 次（应为 0）`);
  console.log(`    [采样] 落盘前文案分布：${JSON.stringify([...new Set(before.map((s) => s.text))])}`);

  // ══════ ⑥ 反向零回归：没改动时 ✕ 一点就关，绝不平白拦人 ══════
  console.log('\n【四】零回归：没改动时 ✕ 一点就关（守卫绝不矫枉过正）');
  await page.locator('.recitem').first().locator('button', { hasText: '进入剪辑器' }).click();
  await page.waitForSelector('.studio-editor', { timeout: 45000 });
  await page.waitForTimeout(1500);
  await page.locator('.se-close').first().click();
  await page.waitForTimeout(500);
  ok((await page.locator('.cgbar').count()) === 0, '   没改动：不弹确认条');
  ok((await page.locator('.studio-editor').count()) === 0, '   没改动：一点 ✕ 就退出（与加守卫之前逐字一致）');
} catch (e) {
  console.error('HARNESS_ERROR', e);
  await browser.close().catch(() => {});
  process.exit(2);
}

await browser.close();
console.log(`\n小结：PASS ${pass} / FAIL ${fail}`);
if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
process.exit(0);
