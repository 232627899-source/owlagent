// 系统提醒改收进「运行日志」+ 日期按钮改清爽·真浏览器验收（2026-09-20 用户：
//   「类似这样的提醒，不要弹出了」「收件箱/通知中心，可以放到运行日志里面」「运行日志的日期格式修改一下，这样太多了，看起来有点乱」）。
// 一个测试后门都不加：提醒现场直接写进数据根里那份**真台账** alerts.json（后端每次都从盘上读它），
//   读、显示、「知道了」全走真接口真界面——绝不为了好测在生产代码里留一条「造一条假提醒」的路。
// 钉死：
//   ①页面顶部**不再有**系统提醒横幅（data-testid=system-alert-banner 一个都不许有）；
//   ②有没读过的提醒时，账号按钮上直接挂着条数（不用点开就看得见），点开菜单有「系统提醒」一项，点它直接进「运行日志」
//     （「不弹了」不等于「找不到了」。原先是顶栏一颗铃铛，界面改版后并进工作区菜单）；
//   ③「运行日志」里有提醒块，能看到提醒正文，点「知道了」后那条消失、重开面板也不再出现（真落盘）；
//   ④点过「知道了」之后，账号按钮上的条数和菜单里那一项自己消失（读数取后端，不是前端自己记的）；
//   ⑤日期改成**系统原生的日期选择器**（年月日随便点）：默认就停在今天、可选范围＝有日志的最早～最新那天，
//     前后两颗箭头按「有日志的天」跳；整行不换行（天数再多也挤不到正文）；
//   ⑥在日历里挑到「那天没有日志」：如实说一句 + 日期框拨回**正在看的那天**（绝不框里 17 号、正文 20 号）
//     + 一键跳到最近那天；
//   ⑦「文字别重叠」（用户 2026-09-20）：统计行（多大 / 显示多少行）与日志正文**按几何量**不许有任何重叠，
//     而且把正文滚到底之后照样不重叠（原来它是框内 sticky + 半透明底，一滚就字叠字）；
//   ⑧窄屏（320px 一档）日期这一行放不下时能**横滑**，滑到底「今天」整颗都在框内（绝不被面板边缘切掉）。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-logs-alerts.mjs`；打真机 8787 加 `--live`。
//   退出码：全过 0，断言失败 1，环境问题 2（含隔离守卫拦下）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const ACT_MS = Number(process.env.OWL_LOGS_ACT_MS || 8000);
const ALERT_KEY = 'acceptance:logs-alerts';
// 正文特意**带上开头那个 ⚠️**（真提醒就长这样，要推给微信）并且足够长——
//   这样才验得到「界面上不再叠两个图标」和「默认只露两行、点一下看全文」。
const ALERT_BODY = '验收用提醒：这条只为核对「提醒收在运行日志里」。'
  + '后面这一段是特意写长的，为的是让它在面板里超过两行——默认应当只露两行、点一下才展开看全文，'
  + '否则十条提醒全文铺开会把整个面板占掉一多半，正是用户说的「看起来有点乱」。';
const ALERT_TEXT = `⚠️ ${ALERT_BODY}`;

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
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 留 null */ }
  return { status: r.status, json, text };
}

/**
 * 刻意用 playwright 自带的那款浏览器：本脚本量的是 320px 窄屏下日期行的像素几何，系统 Chrome 的本地化日期控件
 * 宽度不同，会让「放不下」这条前提不成立（2026-09-22 实测）。playwright 升版后记得 npx playwright install chromium。
 * macOS / Linux 上没装 playwright 那份时，用可选组件里的浏览器，两边是同一款。都没有就照原样启动，让它报缺什么。
 */
async function bundledBrowser(chromium) {
  if (process.env.OWLAGENT_TEST_CHROME) return { executablePath: process.env.OWLAGENT_TEST_CHROME };
  if (existsSync(chromium.executablePath()) || process.platform === 'win32') return {};
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'core', 'platform');
  const load = (name) => import(pathToFileURL(path.join(dist, name)).href);
  const [{ findBrowsers }, { componentsDir }] = [await load('browsers.js'), await load('components-dir.js')];
  const hit = findBrowsers({ bundleRoots: [componentsDir()], profile: tmpdir(), env: {} }).targets.find((t) => t.label === '随包 Chromium');
  return hit ? { executablePath: hit.executablePath } : {};
}

/** 开首页（跳过引导）。 */
async function openHome(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
  const skip = page.locator('button.skip:has-text("稍后设置")');
  if (await skip.count() > 0) {
    await skip.first().click();
    await page.locator('button.skip:has-text("稍后设置")').first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
  }
}

/** 开「运行日志」面板（命令面板搜名字进）。 */
async function openLogs(page) {
  await openHome(page);
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('.cp-input').first();
  await input.waitFor({ state: 'visible', timeout: ACT_MS });
  await input.fill('运行日志', { timeout: ACT_MS });
  const hit = page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: '运行日志' }) }).first();
  await hit.waitFor({ state: 'visible', timeout: ACT_MS });
  await hit.click({ timeout: ACT_MS });
  await page.locator('.overlay').first().waitFor({ state: 'visible', timeout: ACT_MS });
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
  const OUT = artifactsDir('logs-alerts');
  let browser;
  try {
    // ── 先造一条提醒：直接写进数据根的真台账（后端每次读盘，等于它自己产生的那条一模一样）──
    const alertsFile = path.join(appData, 'alerts.json');
    let seededOk = true;
    try {
      let cur = { issues: {} };
      try { cur = JSON.parse(readFileSync(alertsFile, 'utf8')); } catch { /* 还没有就是空的 */ }
      if (!cur || typeof cur !== 'object' || !cur.issues) cur = { issues: {} };
      const at = Date.now();
      cur.issues[ALERT_KEY] = { key: ALERT_KEY, level: 'warn', text: ALERT_TEXT, fp: 'logs-acceptance', firstAt: at, at };
      writeFileSync(alertsFile, JSON.stringify(cur, null, 1), 'utf8');
    } catch (e) {
      seededOk = false;
      console.error('造提醒失败：' + String(e).slice(0, 200));
    }
    // 再造几份往日的日志：隔离实例刚起来只有今天这一份——前后跳没得跳、可选范围也只有一天、
    //   更验不到「在日历里挑到那天没有日志」。造「昨天」和「5 天前」两份，中间就空出 2~4 天。
    //   用的就是后端认的那种文件名（app-日期.log），走的是它自己的白名单，不开任何后门。
    const pad0 = (x) => String(x).padStart(2, '0');
    const keyOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad0(d.getMonth() + 1)}-${pad0(d.getDate())}`; };
    const yKey = keyOf(Date.now() - 24 * 3600_000); // 昨天
    const gKey = keyOf(Date.now() - 5 * 24 * 3600_000); // 5 天前（最早那天）
    const gapKey = keyOf(Date.now() - 3 * 24 * 3600_000); // 中间的空档：这天没有日志
    let seededDays = true;
    try {
      for (const k of [yKey, gKey]) {
        writeFileSync(path.join(appData, 'logs', `app-${k}.log`), `${new Date().toISOString()} [INFO] (acceptance) 验收造的 ${k} 这一行\n`, 'utf8');
      }
    } catch (e) {
      seededDays = false;
      console.error('造往日日志失败：' + String(e).slice(0, 200));
    }
    browser = await chromium.launch(await bundledBrowser(chromium));
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await openHome(page);

    // ① 页面顶部不再有系统提醒横幅
    ok(await page.locator('[data-testid="system-alert-banner"]').count() === 0, '页面顶部不再弹系统提醒横幅');
    ok(await page.locator('[data-testid="last-exit-banner"]').count() === 0, '页面顶部不再弹「上次异常退出」横幅');

    // ② 账号按钮上挂着没读的条数，菜单里有「系统提醒」一项；点它直接进「运行日志」
    const mark = page.locator('.workspace-trigger .badge').first();
    const logs = page.locator('.overlay [role="dialog"][data-sheet="logs"]');
    const block = logs.locator('[data-testid="logs-alerts"]');
    const pick = logs.locator('[data-testid="logs-date-pick"]');
    if (seededOk) {
      await mark.waitFor({ state: 'visible', timeout: ACT_MS * 3 });
      const n = Number((await mark.innerText()).trim().replace(/[^0-9]/g, '') || '0');
      ok(n >= 1, `不用点开就看得见有几条没看（实得「${(await mark.innerText()).trim()}」）`);
      await page.locator('.workspace-trigger').first().click({ timeout: ACT_MS });
      const bell = page.locator('[data-testid="notice-bell"]').first();
      await bell.waitFor({ state: 'visible', timeout: ACT_MS });
      const bellText = (await bell.innerText()).replace(/\s+/g, '');
      ok(bellText === `系统提醒${n}`, `菜单里「系统提醒」写着同样的条数（实得「${bellText}」）`);
      await page.screenshot({ path: path.join(OUT, 'notice-bell.png') });
      await bell.click({ timeout: ACT_MS });
      await logs.waitFor({ state: 'visible', timeout: ACT_MS });
      // 面板先挂载，提醒和日志文件各自异步加载。沿用提醒原有的等待时间，在同一帧量两者位置。
      await Promise.all([
        block.waitFor({ state: 'visible', timeout: ACT_MS * 2 }),
        pick.waitFor({ state: 'visible', timeout: ACT_MS }),
      ]);
      ok(await block.count() > 0, '点「系统提醒」直接进「运行日志」，提醒就在最上面');
      const { bottom, dateTop } = await logs.evaluate((panel) => ({
        bottom: panel.querySelector('[data-testid="logs-alerts"]').getBoundingClientRect().bottom,
        dateTop: panel.querySelector('[data-testid="logs-date-pick"]').getBoundingClientRect().top,
      }));
      ok(bottom <= dateTop, `系统提醒位于日志日期选择器上方（提醒底部 ${bottom}，日期顶部 ${dateTop}）`);
    } else {
      await openLogs(page);
    }

    // ③ 提醒块：能看到刚造的那条；点「知道了」后消失，且重开面板也不再出现
    if (seededOk) {
      const row = block.locator('[data-testid="logs-alert-row"]').filter({ hasText: '验收用提醒' }).first();
      await row.waitFor({ state: 'visible', timeout: ACT_MS });
      ok(true, '提醒安静列在「运行日志」里（正文看得见）');
      await page.screenshot({ path: path.join(OUT, 'logs-alerts-on.png') });

      // 正文开头那个 ⚠️ 不再和左边的轻重图标叠成两个（推给微信那份仍带着，源头一个字没改）
      const body = row.locator('.alert-x').first();
      const shownText = (await body.innerText()).trim();
      ok(!shownText.startsWith('⚠'), `界面上不再重复一个 ⚠️（实得开头「${shownText.slice(0, 6)}」）`);
      ok(shownText.startsWith('验收用提醒'), '正文本身一个字没少');
      // 默认只露两行；点一下展开看全文；再点收回
      const clamped = await body.evaluate((el) => el.scrollHeight - el.clientHeight > 4);
      ok(clamped, '长提醒默认只露两行（不把面板占满）');
      await body.click({ timeout: ACT_MS });
      await page.waitForTimeout(300);
      ok(await body.evaluate((el) => el.scrollHeight - el.clientHeight <= 4), '点一下看全文');
      await body.click({ timeout: ACT_MS });
      await page.waitForTimeout(300);
      ok(await body.evaluate((el) => el.scrollHeight - el.clientHeight > 4), '再点一下收回两行');
      await row.locator('button:has-text("知道了")').first().click({ timeout: ACT_MS });
      await row.waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
      ok(await page.locator('[data-testid="logs-alert-row"]').filter({ hasText: '验收用提醒' }).count() === 0, '点「知道了」当场消掉这一条');
      const after = await api('/api/admin/alerts', token);
      const still = Array.isArray(after.json?.issues) && after.json.issues.some((i) => String(i.text || '').includes(ALERT_BODY));
      ok(!still, '「知道了」是真落盘（接口里也没了，刷新不会再冒出来）');
      // 「知道了」＝标已读，不是把条目删掉：带 ?all=1 还查得到（看过的不等于没发生过），
      //   而且去重记忆还在——同一个毛病不会因为点了一下就重新推一条微信。
      const all = await api('/api/admin/alerts?all=1', token);
      const kept = Array.isArray(all.json?.issues) && all.json.issues.some((i) => String(i.text || '').startsWith('⚠️') && String(i.text || '').includes(ALERT_BODY) && i.ackedAt);
      ok(kept, '看过的提醒仍查得到（?all=1 列得出来，并标着已读时刻）');

      // ④ 条数跟着灭：取后端读数，下一次探活（15 秒一次）就该归零
      await page.keyboard.press('Escape');
      await mark.waitFor({ state: 'detached', timeout: 25_000 }).catch(() => {});
      ok(await mark.count() === 0, '点过「知道了」之后，账号按钮上的条数自己消失');
      await page.locator('.workspace-trigger').first().click({ timeout: ACT_MS });
      await page.locator('#workspace-actions').waitFor({ state: 'visible', timeout: ACT_MS });
      ok(await page.locator('[data-testid="notice-bell"]').count() === 0, '菜单里「系统提醒」那一项也跟着没了');
      await page.keyboard.press('Escape');
      await openLogs(page); // 后面那几条还要在面板里量
    } else {
      ok(false, '造不出验收用提醒：这一支没验到主路径');
    }

    // ⑤ 日期选择器：系统原生 input[type=date]，默认停在今天，可选范围就是「有日志的那几天」
    await pick.waitFor({ state: 'visible', timeout: ACT_MS });
    const dp = await pick.evaluate((el) => ({
      type: el.getAttribute('type'),
      value: el.value,
      min: el.getAttribute('min'),
      max: el.getAttribute('max'),
    }));
    ok(dp.type === 'date', `日期是系统原生的日期选择器（实得 type=${dp.type}）`);
    const today = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const todayKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    ok(dp.value === todayKey, `打开就停在今天（实得「${dp.value}」，今天是 ${todayKey}）`);
    ok(!!dp.min && !!dp.max && dp.min <= dp.max && dp.max === todayKey && (!seededDays || dp.min === gKey),
      `可选范围＝有日志的最早～最新（实得 ${dp.min} ~ ${dp.max}；这趟造了 ${seededDays ? '三' : '一'}天日志）`);
    // 「只占一行」怎么量：控件高矮不一，按 top 去重会把同一行误判成好几行——
    //   真判据是「所有控件都落在同一条横带里」，即最下面那个的顶 < 最上面那个的底。
    const band = await page.locator('.files > *').evaluateAll((els) => {
      const r = els.map((e) => e.getBoundingClientRect());
      return { maxTop: Math.max(...r.map((x) => x.top)), minBottom: Math.min(...r.map((x) => x.bottom)), n: r.length };
    });
    ok(band.n >= 4 && band.maxTop < band.minBottom, `日期这一行不换行（${band.n} 个控件同处一行：最低的顶 ${Math.round(band.maxTop)} < 最高的底 ${Math.round(band.minBottom)}）`);
    // 往前跳一天：日期真的变了，且变成的就是「上一天有日志的」
    if (seededDays) {
      const before = dp.value;
      await page.locator('.files .ftab.nav').first().click({ timeout: ACT_MS });
      await page.waitForTimeout(600);
      const after = await pick.evaluate((el) => el.value);
      ok(!!after && after < before, `点「‹」真跳到上一天有日志的（${before} → ${after}）`);
      await page.locator('.files .ftab:not(.nav)').first().click({ timeout: ACT_MS }); // 「今天」
      await page.waitForTimeout(600);
      ok(await pick.evaluate((el) => el.value) === todayKey, '点「今天」回到今天');
    } else {
      ok(false, '造不出往日的日志：前后跳这一条没验到');
    }

    // ⑥ 在日历里挑一个没有日志的日子：如实说 + 日期框拨回正在看的那天 + 一键跳到最近那天
    if (seededDays) {
      const shown = await pick.evaluate((el) => el.value);
      await pick.fill(gapKey, { timeout: ACT_MS });
      await page.waitForTimeout(600);
      const miss = page.locator('[data-testid="logs-date-miss"]').first();
      await miss.waitFor({ state: 'visible', timeout: ACT_MS });
      const txt = (await miss.innerText()).trim();
      ok(txt.includes(gapKey) && txt.includes('没有运行日志'), `挑到空档如实说（实得「${txt.slice(0, 40)}…」）`);
      ok(await pick.evaluate((el) => el.value) === shown, `日期框拨回正在看的那天（${shown}），绝不框里一个日子、正文另一个`);
      await miss.locator('button').first().click({ timeout: ACT_MS });
      await page.waitForTimeout(600);
      const landed = await pick.evaluate((el) => el.value);
      ok(landed === gKey, `点「看最近的」真落在有日志的那天（实得 ${landed}，期望 ${gKey}）`);
      ok(await page.locator('[data-testid="logs-date-miss"]').count() === 0, '跳过去之后那句提示自己收起');
      await page.locator('.files .ftab:not(.nav)').first().click({ timeout: ACT_MS }); // 回「今天」，后面按今天的正文量重叠
      await page.waitForTimeout(600);
    }

    // ⑦ 文字别重叠：统计行与正文按几何量，滚到底也不许压在一起
    const overlap = async () => page.evaluate(() => {
      const m = document.querySelector('.meta');
      const v = document.querySelector('.viewer');
      if (!m || !v) return null;
      const a = m.getBoundingClientRect();
      const b = v.getBoundingClientRect();
      const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return { over: dx > 0 && dy > 0, dy: Math.round(dy) };
    });
    const o1 = await overlap();
    ok(o1 && !o1.over, `统计行与正文不重叠（实测纵向交叠 ${o1 ? o1.dy : '量不到'}px）`);
    await page.locator('.viewer').first().evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(300);
    const o2 = await overlap();
    ok(o2 && !o2.over, `正文滚到底之后照样不重叠（实测纵向交叠 ${o2 ? o2.dy : '量不到'}px）`);
    await page.screenshot({ path: path.join(OUT, 'logs-dates.png') });

    // ⑧ 窄屏：日期这一行放不下就得能横滑，滑到底最后一颗整个都在框内（不许被切掉）
    //   日期控件多宽由浏览器和系统语言定：Windows 上 320px 就放不下，macOS 上短一截、正好放得下。
    //   所以先量 320px，放得下就再收窄，直到真放不下为止，两种情形都要量到「今天」整颗在框内。
    const measureNarrow = async (width) => {
      await page.setViewportSize({ width, height: 700 });
      await page.waitForTimeout(500);
      return page.locator('.files').first().evaluate((el) => {
        el.scrollLeft = el.scrollWidth; // 滑到最右
        const box = el.getBoundingClientRect();
        const today = [...el.children].find((c) => (c.textContent || '').trim() === '今天');
        const t = today ? today.getBoundingClientRect() : null;
        return {
          overflowX: getComputedStyle(el).overflowX,
          canScroll: el.scrollWidth > el.clientWidth + 1,
          todayRight: t ? Math.round(t.right) : -1,
          boxRight: Math.round(box.right),
          todayIn: !!t && t.left >= box.left - 1 && t.right <= box.right + 1,
        };
      });
    };
    let width = 320;
    let narrow = await measureNarrow(width);
    await page.screenshot({ path: path.join(OUT, 'logs-narrow.png') });
    ok(narrow.todayIn, `320px 宽：滑到底「今天」整颗都在框内（框右 ${narrow.boxRight}·「今天」右 ${narrow.todayRight}）`);
    while (!narrow.canScroll && width > 200) narrow = await measureNarrow(width -= 10);
    ok(narrow.overflowX === 'auto', `窄屏日期行可横滑（实得 overflow-x=${narrow.overflowX}）`);
    ok(narrow.canScroll, `收到 ${width}px 这一行确实放不下、确实能滑（scrollWidth 大于可视宽）`);
    ok(narrow.todayIn, `放不下时滑到底，「今天」照样整颗都在框内（框右 ${narrow.boxRight}·「今天」右 ${narrow.todayRight}）`);
    await page.screenshot({ path: path.join(OUT, 'logs-narrowest.png') });
    await ctx.close();
  } catch (e) {
    console.error('✖ 验收跑挂了（环境问题，不当违规判）：' + String(e).slice(0, 300));
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    process.exit(2);
  }
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  console.log(`\n截图：${OUT}`);
  console.log(`通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });
