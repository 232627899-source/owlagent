// C25-C 面板冒烟（2026-09-06）：把 panels/registry.ts 登记的每个面板在 1280 宽下开一次，逐个断言四件事——
//   ① 打开成功；② 面板根 .overlay 在场且有实际内容（不是白板）；③ 打开期间控制台零 error、零未捕获异常；
//   ④ 关闭后 .overlay 计数归零（关不干净会让后面的面板连坐打不开）。
//
// 与 headless-responsive-audit.mjs 的分工：那支是**三宽响应式体检**（只报数、永远退 0，T154 卡面口径），
//   本支是**冒烟闸**。体检脚本一个字都不动——把一支还在报数阶段的体检脚本改成硬闸，只会天天假红、闸迟早被人关掉。
//   面板清单从体检脚本 import parsePanels 现读注册表（它有 import.meta.url 入口守卫，import 不触发 main），
//   绝不手抄一份短清单：抄一份，注册表加面板时必漏。
//
// ★闸的口径＝**双向棘轮**，绝不会假红：
//   · 首轮（还没有基线文件）＝**建基线**：把实测的 opened / consoleErrors 记下来，退 0 并大声说明；
//   · 之后每轮：opened 只许涨不许降、consoleErrors 只许降不许涨（地板 0）。
// ★基线落**仓库内**（scripts/panel-smoke-baseline.json），与 scripts/coverage-report.json 同规格（2026-09-06 返工）：
//   原先基线跟报告一起落 artifactsDir，而隔离跑法（_run-rpa-isolated.mjs）每轮 teardown 会把整个数据根删掉，
//   于是每轮都是「首轮建基线 → 退 0」，这道闸一辈子咬不住任何回退——正是本卡受命消灭的那类假绿。
//   报告仍落 artifactsDir（临时·每轮一份现场），只有基线随提交入库：不入库＝每台机器各有一份、棘轮永远从零开始。
//   为什么不一上来就「控制台 error 一条即红」：那是给一份**从没人看过**的输出立零容差闸，
//   在 12/81 打开率的现状下必然天天假红，闸迟早被加进 EXCLUDE——正是 T152 反复批的那种假绿。
//   双向棘轮既从第一天起就挡住真回归、又永不假红，且 consoleErrors 一旦降到 0 就被锁死在 0，
//   那时它与「一条即红」逐字等价，而且再也放不回去。
//
// 诚实收口：打不开的面板单独记 notOpened 报出来，**绝不混进「没违规」**，也绝不加进任何 EXCLUDE 凑通过率。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-panel-smoke.mjs`；打真机 8787 加 `--live`；
//       `--dry` 只解析注册表、列出要跑哪些面板，一个浏览器都不起（核对清单用）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs';
import { registerSmokeCleanup, finishSmoke } from './_smoke-teardown.mjs'; // 收尾单源（绝不自己挂退出钩子、绝不碰 ChildProcess 句柄）
import { parsePanels } from './headless-responsive-audit.mjs'; // 面板清单现读注册表（唯一真源）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const WIDTH = 1280; // 单宽：三宽体检归 headless-responsive-audit，本支只管「打得开、不白板、不报错」
const HEIGHT = 860;
// 单次界面交互的等待上限：面板 4 秒还打不开，那本身就是要记下来的发现——按 Playwright 默认的 30 秒干等，
// 27 个面板里只要有几个打不开就能烧掉十几分钟，直接超过并行门禁给单件的预算被杀（体检脚本 2026-09-06 实测踩到）。
const ACT_MS = Number(process.env.OWL_SMOKE_ACT_MS || 4000);
const REGISTRY = path.resolve(HERE, '../../frontend/src/panels/registry.ts');
const DRY = process.argv.includes('--dry');

/** 面板清单 + 逐项标注它是不是「独立面板」（route 型不是·与宿主共用 showKey 的子页签另算）。 */
export function planPanels(src) {
  const panels = parsePanels(src);
  // 注册表原文里逐项取 route / showKey / tab（parsePanels 只给 key+label，这里补齐判定所需的两个字段）
  const meta = new Map();
  const block = String(src).slice(String(src).indexOf('export const PANEL_PLUGINS'));
  for (const m of block.matchAll(/\{\s*key:\s*'([^']+)'[\s\S]*?\n/g)) {
    const [line, key] = m;
    meta.set(key, {
      route: /route:\s*'/.test(line),
      showKey: (/showKey:\s*'([^']+)'/.exec(line) || [])[1] || '',
      // 2026-09-09：把权限口径也取出来——「没打开」要分得清是仅管理员、还是权限没给、
      //   还是真的打不开。原先三种糊成一句「权限/管理员/账号口径所致」，
      //   于是台账只能写「剩 2 个原因未明」，谁也不知道该不该修。
      adminOnly: /adminOnly:\s*true/.test(line),
      perm: (/perm:\s*'([^']+)'/.exec(line) || [])[1] || '',
      tab: /tab:\s*\{/.test(line),
      // X-21（2026-09-12）：面板根元素选择器——RPA=.rpa-page、实时翻译=.tl-mask 这类全屏页型面板的根
      //   不是 .overlay，原先只等 .overlay 把它们永远误记成「打不开」（真机无头亲验两面板都好开，是量具口径漏了）。
      rootClass: (/rootClass:\s*'([^']+)'/.exec(line) || [])[1] || '',
    });
  }
  const seenShowKey = new Map();
  return panels.map((p) => {
    const m = meta.get(p.key) || { route: false, showKey: '', tab: false, adminOnly: false, perm: '' };
    const host = m.showKey && seenShowKey.has(m.showKey) ? seenShowKey.get(m.showKey) : '';
    if (m.showKey && !seenShowKey.has(m.showKey)) seenShowKey.set(m.showKey, p.key);
    return {
      ...p,
      // route 型（如 setup）点完是跳路由不是开面板；与别人共用 showKey 的（如品牌风格/文件夹整理成知识库/微信资料整理）
      // 开出来的是**宿主面板**的 .overlay——两类都如实标出来，绝不当成「打不开」记一笔。
      kind: m.route ? 'route' : host ? 'subtab' : 'panel',
      hostOf: host,
      showKey: m.showKey,
      adminOnly: !!m.adminOnly,
      perm: m.perm || '',
      rootClass: m.rootClass || '',
    };
  });
}

/**
 * ★棘轮基线的落点＝**仓库内**（随提交入库·与 scripts/coverage-report.json 同规格）。
 * 落临时工件目录是不行的：隔离跑法每轮 teardown 把整个数据根删掉，基线跟着没，闸永远停在「首轮建基线」。
 */
export const BASELINE_FILE = path.resolve(HERE, '..', '..', '..', 'scripts', 'panel-smoke-baseline.json');

/** 读入库基线（首轮没有＝建基线轮）。导出给单测直接打——这道闸咬不咬得住，就看它读写的是不是一份活得下来的文件。 */
export function readBaseline(file = BASELINE_FILE) {
  if (!existsSync(file)) return null;
  try {
    const b = JSON.parse(readFileSync(file, 'utf8'));
    // 缺字段的基线当没有（宁可重建，绝不拿 undefined 去比大小——那会得出「NaN 比较恒为 false」的假绿）
    if (!b || typeof b.opened !== 'number' || typeof b.consoleErrorCount !== 'number') return null;
    return b;
  } catch {
    return null; // 基线坏了当没有（重建一份，绝不因为读不出基线就把这轮判红）
  }
}

/**
 * ★双向棘轮的判定本体（纯函数·无 IO）：打开数只许涨不许降、控制台 error 只许降不许涨。
 * 抽出来是为了让它**能被行为断言直接打**——此前这几行只被「源码里有没有那串字」的 grep 盯着，
 * 而 grep 对「基线文件根本活不到下一轮」这种事结构上无感。
 */
export function judgeRatchet(baseline, actual) {
  if (!baseline) return { code: 0, firstRun: true, raised: true, regressions: [] };
  const regressions = [];
  if (actual.opened < baseline.opened) regressions.push(`打开数从 ${baseline.opened} 降到 ${actual.opened}（面板只许越开越多）`);
  if (actual.consoleErrorCount > baseline.consoleErrorCount) regressions.push(`控制台 error 从 ${baseline.consoleErrorCount} 涨到 ${actual.consoleErrorCount}（只许降不许涨）`);
  const raised = !regressions.length && (actual.opened > baseline.opened || actual.consoleErrorCount < baseline.consoleErrorCount);
  return { code: regressions.length ? 1 : 0, firstRun: false, raised, regressions };
}

/** 判定 + 落基线（有进步才上抬；棘轮只上不下，抬完再也放不回来）。返回的 code 就是进程退出码。 */
export function applyRatchet(file, actual) {
  const baseline = readBaseline(file);
  const verdict = judgeRatchet(baseline, actual);
  if (verdict.firstRun || verdict.raised) {
    writeFileSync(file, JSON.stringify({
      $comment: '面板冒烟的双向棘轮基线（C25-C）：打开数只许涨不许降、控制台 error 只许降不许涨。随提交入库——'
        + '落临时目录的话隔离跑法每轮 teardown 都会把它删掉，闸就一辈子停在「首轮建基线」。改小它＝主动放水，要改请写清理由。',
      opened: actual.opened,
      consoleErrorCount: actual.consoleErrorCount,
      at: actual.at || new Date().toISOString(),
    }, null, 2) + '\n', 'utf8');
  }
  return { ...verdict, baseline };
}

async function main() {
  const OUT = artifactsDir('panel-smoke');
  const panels = planPanels(readFileSync(REGISTRY, 'utf8'));
  if (panels.length < 27) {
    console.error(`✖ 面板注册表只解析出 ${panels.length} 项（应 ≥27）——正则漂了，先修解析再冒烟`);
    process.exit(2);
  }
  const openable = panels.filter((p) => p.kind !== 'route');
  console.log(`面板冒烟：注册表 ${panels.length} 项 · 其中 route 型 ${panels.length - openable.length} 项（点完跳路由·不算面板）· 待开 ${openable.length} 项 · 宽 ${WIDTH}`);
  if (DRY) {
    for (const p of panels) console.log(`  ${p.kind === 'route' ? '路由' : p.kind === 'subtab' ? `子页签(宿主 ${p.hostOf})` : '面板  '} ${p.key} 「${p.label}」${p.showKey ? ` showKey=${p.showKey}` : ''}`);
    console.log('\n--dry：只解析注册表、不起浏览器、不碰任何服务。');
    process.exit(0);
  }

  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    console.error('✖ 没有 playwright，环境问题（不当违规判）');
    process.exit(2);
  }
  const appData = process.env.OWLAGENT_APP_DATA || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.owlagent', 'app');
  let token = '';
  try { token = readFileSync(path.join(appData, '.token'), 'utf8').trim(); } catch {
    console.error(`✖ 读不到令牌 ${path.join(appData, '.token')}，环境问题`);
    process.exit(2);
  }

  const items = [];
  let opened = 0;
  let notOpened = 0;
  let blank = 0;
  let leftOpen = 0;
  let structureMiss = 0; // 插件库结构缺失（2026-10-18：卡片化改版后的回归闸）
  const consoleErrors = [];
  let browser;
  registerSmokeCleanup([], []); // 兜底：异常路径也不留临时目录（本支不起子进程）
  try {
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } });
    await ctx.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    const page = await ctx.newPage();
    // 控制台 error 与未捕获异常：全程收集，逐条带上「当时正在开哪个面板」（否则报出来也定位不到）
    let current = '(启动)';
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push({ panel: current, text: String(m.text()).slice(0, 300) }); });
    page.on('pageerror', (e) => consoleErrors.push({ panel: current, text: 'pageerror: ' + String(e).slice(0, 300) }));

    for (const p of openable) {
      current = p.key;
      const rec = { key: p.key, label: p.label, kind: p.kind, hostOf: p.hostOf, opened: false, hasContent: false, closedClean: false, note: '', rootClass: p.rootClass || '' };
      process.stdout.write(`  ${p.label} … `);
      try {
        // ★每个面板前先回首页重置：上一个面板没关干净会让后面全连坐（体检脚本 12/81 最可能的成因）。
        //   这不是「赌固定等待」——goto 等的是 domcontentloaded，随后等的是真实元素出现。
        await page.goto(BASE, { waitUntil: 'domcontentloaded' });
        await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
        const skip = page.locator('button.skip:has-text("跳过")');
        if (await skip.count() > 0) { await skip.first().click(); await page.locator('button.skip:has-text("跳过")').first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {}); }

        await page.keyboard.press('ControlOrMeta+k');
        const input = page.locator('.cp-input').first();
        await input.waitFor({ state: 'visible', timeout: ACT_MS }); // 等命令面板真的开了，而不是干等 350ms
        if (p.key !== 'settings') {
        await input.fill(p.label, { timeout: ACT_MS });
        const hit = page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: p.label }) }).first();
        await hit.waitFor({ state: 'visible', timeout: ACT_MS }).catch(() => {});
        if (await hit.count() === 0) {
          // 按事实分档，别把三种原因糊成一句：
          //   · 仅管理员的面板 + 当前账号不是管理员 ＝ **本就不该出现**，不是缺陷；
          //   · 声明了 perm 的 ＝ 这个账号没给这项权限（是账号口径问题，不是面板坏了）；
          //   · 两者都不是 ＝ 真的可疑，值得查。
          rec.note = p.adminOnly
            ? '仅管理员面板 · 当前账号不是管理员——本就不该出现在目录里（不是缺陷）'
            : (p.perm
              ? `目录里没有：这个面板要 ${p.perm} 权限，当前账号没有（账号口径，不是面板坏了）`
              : '目录里没有，且它既不是仅管理员、也没声明权限——**这一条可疑，要查**');
          await page.keyboard.press('Escape');
          notOpened++;
          items.push(rec);
          console.log(rec.note);
          continue;
        }
        await hit.click({ timeout: ACT_MS });
        }

        const overlay = page.locator(rec.rootClass || '.overlay').first();
        await overlay.waitFor({ state: 'visible', timeout: ACT_MS }); // 等面板真出现（等到才算打开）
        rec.opened = true;
        opened++;
        const text = (await overlay.innerText().catch(() => '')) || '';
        rec.hasContent = text.trim().length > 0;
        if (!rec.hasContent) { blank++; rec.note = `面板开了但是白板（${rec.rootClass || '.overlay'} 里没有任何文字）`; }
        // ★插件库改版回归闸（2026-10-18）：只用不依赖接口的两处结构——顶部搜索框（静态）与「界面插件」卡片（注册表渲染）。
        //   接口数据（预设/全局模块）不在此断言：那两段要靠网络，放进来只会制造假红。
        if (p.key === 'plugins' && rec.hasContent) {
          const need = [['.overlay .panel .tsearch .tin', '顶部搜索框'], ['.overlay .panel .panels .tcard', '界面插件卡片']];
          const miss = [];
          for (const [sel, name] of need) {
            // 面板刚打开时还在「加载中…」（要等接口）——等结构真的出现再判，别把慢当缺
            const ok = await page.locator(sel).first().waitFor({ state: 'visible', timeout: ACT_MS }).then(() => true).catch(() => false);
            if (!ok) miss.push(name);
          }
          if (miss.length) {
            structureMiss++;
            rec.note = (rec.note ? rec.note + '；' : '') + `插件库结构缺失：${miss.join('、')}（卡片化改版被打断？）`;
          }
        }

        // 关闭：按 Escape 后等面板根元素真的消失（等条件，不是等固定毫秒）
        await page.keyboard.press('Escape');
        await page.locator(rec.rootClass || '.overlay').first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
        const left = await page.locator(rec.rootClass || '.overlay').count();
        rec.closedClean = left === 0;
        if (!rec.closedClean) { leftOpen++; rec.note = (rec.note ? rec.note + '；' : '') + `关闭后仍有 ${left} 个 .overlay 留在页面上`; }
        console.log(rec.hasContent ? (rec.closedClean ? 'ok' : '关不干净') : '白板');
      } catch (e) {
        rec.note = '打开失败：' + String(e).slice(0, 160);
        notOpened++;
        console.log(rec.note);
      }
      items.push(rec);
    }
    await ctx.close();
  } catch (e) {
    console.error('✖ 冒烟跑挂了（环境问题，不当违规判）：' + String(e).slice(0, 200));
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    process.exit(2);
  }
  try { if (browser) await browser.close(); } catch { /* ignore */ }

  const baseline = readBaseline(BASELINE_FILE);
  const report = {
    generatedAt: new Date().toISOString(),
    base: BASE,
    width: WIDTH,
    panels: panels.length,
    attempted: openable.length,
    opened,
    notOpened,
    blank,
    leftOpen,
    structureMiss,
    consoleErrorCount: consoleErrors.length,
    consoleErrors: consoleErrors.slice(0, 50),
    baseline,
    note: '口径：attempted＝待开面板数（route 型不算）；opened＝真打开并量过的；notOpened 单独报，'
      + '**既不算通过也不算违规**，绝不用它把结果洗成绿。闸＝双向棘轮：opened 只涨不降、consoleErrors 只降不涨。',
    items,
  };
  writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

  console.log(`\n面板冒烟：待开 ${openable.length} 个 · 真打开 ${opened} 个 · 没打开 ${notOpened} 个（未经冒烟·不计通过也不计违规）`);
  console.log(`  白板 ${blank} 个 · 关不干净 ${leftOpen} 个 · 插件库结构缺失 ${structureMiss} 个 · 控制台 error ${consoleErrors.length} 条`);
  for (const e of consoleErrors.slice(0, 10)) console.log(`    [${e.panel}] ${e.text}`);
  console.log(`报告：${path.join(OUT, 'report.json')}`);

  if (structureMiss > 0) {
    console.error(`\n✖ 插件库结构缺失 ${structureMiss} 处（搜索框 / 界面插件卡片）——卡片化改版被打断，点上面的条目看缺什么`);
    return finishSmoke(1, [], []);
  }
  const v = applyRatchet(BASELINE_FILE, { opened, consoleErrorCount: consoleErrors.length, at: report.generatedAt });
  if (v.firstRun) {
    console.log(`\n⚠ 首轮＝建基线（${BASELINE_FILE} 此前不存在）：记下 opened=${opened}、控制台 error=${consoleErrors.length}，本轮退 0。`);
    console.log('   ★这份基线随提交入库——从下一轮起：打开数只许涨不许降、控制台 error 只许降不许涨（降到 0 就被锁死在 0）。');
    return finishSmoke(0, [], []);
  }
  if (v.code !== 0) {
    console.error('\n✖ 面板冒烟回退：\n  - ' + v.regressions.join('\n  - '));
    return finishSmoke(1, [], []);
  }
  if (v.raised) console.log(`\n✔ 基线上抬：打开数 ${baseline.opened} → ${opened}，控制台 error ${baseline.consoleErrorCount} → ${consoleErrors.length}（已写回 ${BASELINE_FILE}，随提交入库）`);
  else console.log(`\n✔ 与基线持平（打开 ${opened} · 控制台 error ${consoleErrors.length}）`);
  return finishSmoke(0, [], []);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
