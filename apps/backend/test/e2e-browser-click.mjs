// 内置浏览器·按可见文字点击（clickText）→ 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验 DOM」）。
//
// 修的真死角：AI「操控浏览器」按文字点「下一页 / 加载更多 / 展开」时，原来用 getByText(t).first() 取**DOM 顺序第一个**。
//   可**响应式站点常把同一个按钮渲染两份**（手机版 + 桌面版，其中一份被 CSS `display:none` 隐藏），若第一份正是隐藏的那份，
//   Playwright 的 click 会一直等它"可交互"→ 5 秒后超时抛错——**明明页面上另有个可见的能点**。而「下一页 / 加载更多 / 展开」
//   正是 AI 抓取时最常点的目标，这个死角会真误伤（AI 收到「没点成」，其实按钮就在眼前）。
//   修法：clickText 先在**可见**元素里点（getByText(t).filter({ visible:true })），有可见匹配就点可见的第一个；
//   没有可见匹配才退回原行为（.first()，含隐藏、由 click 自身 auto-wait）——常见页零回归、还多救回一类超时。
//
// 同一张陷阱页还顺带验 clickables()「列可点清单」（#496）：那份列表也必须只列**可见**元素的文字、不把 display:none 的
//   隐藏幽灵也列出来——否则 AI 会看到一个其实点不了的项照着去点白费一次。这与 clickText「按可见文字点」是同一个"可点"
//   概念的两半，必须一致（#496 补齐 #492）。页里特设一个文字独一无二的隐藏按钮「仅隐藏·幽灵按钮」，断言它**不在**清单里。
//
// 这一版再加验「拟人化点击」（#505·对付强反自动化站点）：AI 按文字点按钮若**瞬间**就点、点击前没有任何 mousemove 轨迹，
//   是很多风控一眼认定机器人的特征（真人是先把指针移过去、再落点）。改成落点前先分几步把指针移到目标框内（多次 mousemove
//   形成轨迹 + 到位略停），且全程 best-effort——拿不到位置/不在视口就跳过预移动、最终仍走 locator.click 完整校验（零回归）。
//   末尾两条断言真开浏览器：点「联系我们」仍稳稳点中，且点击前 window.__mm（mousemove 计数）确实涨了多次（瞬点只会有 1 次左右）。
//
// 这一版再加验「图标按钮按标签点」（#506）：真实站点一大类按钮是**图标**（放大镜=搜索、箭头=下一页、X=关闭、汉堡=菜单），
//   **没有可见文字**、标签只在 aria-label / title 里。AI 自然按「搜索 / 下一页」这类标签去点，可「按文字点」的 getByText
//   认的是文字内容、天生找不到它们（clickables 也会把这类无字图标漏成空、列不出来）→ AI 既看不到、也点不了一大类图标按钮。
//   修法：clickText 在「没有可见文字匹配」时再按无障碍名（getByRole button/link {name}·含 aria-label/title）找一层；
//   clickables 在「可见文字为空」时回退取 aria-label/title。两半一致（列得出＝点得到），且有可见文字的元素分毫不受影响（零回归）。
//   末尾两条断言真开浏览器：放一个只有 aria-label、内部是空 svg（无可见文字）的图标按钮，clickText 按标签点中它、clickables 也按标签列出它。
//
// 这一版再加验「表单按钮型 input 按 value 点/列」（#507·补齐 #506 的"列得出＝点得到"）：搜索/登录表单大量用 <input type=submit value="搜索/提交">，
//   它**没有可见文字**、标签在 value 里。#506 已让 clickText 能按 value（无障碍名）点中它，但 clickables 当时还没把这类 input 列出来——
//   本版给 clickables 补上 input[type=submit/button/reset]、可见文字为空时回退取 value。末尾两条断言：放一个 <input type=submit value="提交表单">，
//   clickText 按 value 点中它、clickables 也按 value 列出它（两半彻底一致；仅对 INPUT 取 value、普通按钮不受影响）。
//
// 这一版再加验「图标型 标签页/菜单项 按标签点」（#508·彻底闭合 #506/#507 的"列得出＝点得到"）：clickables 枚举的可点角色是
//   button / link / tab / menuitem（+ a、input 按钮），无可见文字时按 aria-label/title 列出；但此前 clickText 的**无障碍标签回退**只认
//   button / link 两个角色——于是**图标型的 role=tab / role=menuitem**（工具栏「网格/列表视图」切换、菜单「导出表格」这类只有图标+aria-label
//   的项）会**列得出、却点不到**：AI 在清单里看到「网格视图」照着去点却点不动（本文件旧版真跑就在这超时抛错），恰是 #506/#507 要消灭的
//   自相矛盾死角在这两个角色上复活。修法：给 clickText 的 getByRole 回退再 .or() 上 tab / menuitem，与 clickables 枚举的角色集合**完全对齐**。
//   末尾四条断言：放 role=tab（网格视图）、role=menuitem（导出表格）两个只有 aria-label 的图标控件，clickText 按标签点中它们、clickables 也列出它们。
//
// 为什么单独有这一支、且不塞进 `npm test`：这条修复的要害只有**真开一个浏览器、对着真 DOM（含被 CSS 隐藏的重复元素）去点/去列**
//   才验得到（快测 regression.test.ts 刻意不拉浏览器）。这里直接 import 编译后的 dist/browser/manager.js（不是 tsx 跑源码），
//   对着一个"隐藏副本在前、可见按钮在后"的 data: 页真跑 clickText / clickables，断言"点中/列出的是可见那份"，落实 7e。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-click.mjs`（已封装成 `npm run e2e:browserclick`，内部先 build）。
// 退出码：全过 0；有断言失败 1；浏览器起不来/环境异常 2（与其它 e2e 一致：环境问题不算功能失败）。
//   全程隔离在系统临时目录里的专属 profile，绝不碰用户真实数据根，也绝不联网（只开本地 data: 页）。
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANAGER_ENTRY = path.join(BACKEND_ROOT, 'dist', 'browser', 'manager.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

/**
 * 造一张"响应式陷阱"页：
 *   · 一个**隐藏**的「下一页」按钮（display:none·排在 DOM 里**最前**，模拟手机版菜单里那份被 CSS 藏起来的副本）；
 *   · 一个**可见**的「下一页」按钮（排在后面，桌面版真正能点的那份）；
 *   · 一个普通**单个可见**的「加载更多」按钮（验常见页零回归）；
 *   · 两个文字**独一无二**的**隐藏**幽灵按钮，专为验 clickables() 列表侧（它们的文字别处都没有，
 *     只有当"列可点清单"错误地把隐藏元素也捞进来时才会冒出来）：
 *       — 「仅隐藏·幽灵按钮」display:none（没有渲染盒）；
 *       — 「看不见·幽灵按钮」visibility:hidden（**有**渲染盒、只是不可见）——这一份专防"只按包围盒判、漏判 visibility"的回归。
 * 各自 onclick 记下"是谁被点了"，供读回断言。旧代码 .first() 会锁到最前那份隐藏按钮→click 超时抛错；修好后点的是可见那份。
 */
function testPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>clicktest</title></head>
<body>
<button id="next-hidden" style="display:none" onclick="window.__clicked='hidden'">下一页</button>
<button id="next-visible" style="font-size:20px" onclick="window.__clicked='visible'">下一页</button>
<button id="more" style="font-size:20px" onclick="window.__more=true">加载更多</button>
<button id="ghost" style="display:none">仅隐藏·幽灵按钮</button>
<button id="ghost2" style="visibility:hidden">看不见·幽灵按钮</button>
<button id="contact" style="font-size:20px" onclick="window.__contact=true">联系我们</button>
<button id="icon-search" aria-label="放大镜搜索" style="width:40px;height:40px" onclick="window.__iconclicked=true"><svg width="16" height="16"></svg></button>
<input id="submit-btn" type="submit" value="提交表单" style="font-size:20px" onclick="window.__submitclicked=true">
<div id="icon-tab" role="tab" aria-label="网格视图" style="width:40px;height:40px" onclick="window.__tabclicked=true"><svg width="16" height="16"></svg></div>
<div id="icon-menuitem" role="menuitem" aria-label="导出表格" style="width:40px;height:40px" onclick="window.__menuclicked=true"><svg width="16" height="16"></svg></div>
<script>
window.__clicked = '';
window.__more = false;
window.__contact = false;
window.__iconclicked = false;                                      // 图标按钮（只有 aria-label、无可见文字）是否被点中（#506）
window.__submitclicked = false;                                    // 表单按钮型 input（标签在 value 里、无可见文字）是否被点中（#507）
window.__tabclicked = false;                                       // 图标型标签页（role=tab·只有 aria-label·无可见文字）是否被点中（#508）
window.__menuclicked = false;                                      // 图标型菜单项（role=menuitem·只有 aria-label·无可见文字）是否被点中（#508）
window.__mm = 0;                                                    // 点击前的 mousemove 计数（验「先移过去再点」的轨迹·#505）
document.addEventListener('mousemove', function () { window.__mm++; }, { passive: true });
</script>
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bclick-'));
  const appData = path.join(dataRoot, 'app');
  mkdirSync(appData, { recursive: true });

  const cleanup = () => { try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ } };

  let mgr = null;
  try {
    const mod = await import(pathToFileURL(MANAGER_ENTRY).href);
    const BrowserManager = mod.BrowserManager;
    if (typeof BrowserManager !== 'function') { console.error('NO_BROWSER_MANAGER_EXPORT'); cleanup(); process.exit(2); }
    mgr = new BrowserManager(appData);

    // 真开浏览器（系统 Edge → 回落 Chromium）。起不来算环境问题（exit 2），不算功能失败。
    try {
      await mgr.navigate(testPageUrl());
    } catch (e) {
      console.error('BROWSER_LAUNCH_FAILED', (e && e.message) ? e.message.split('\n')[0] : e);
      try { await mgr.close(); } catch { /* ignore */ }
      cleanup();
      process.exit(2);
    }

    const evalStr = async (code) => {
      const r = await mgr.evalJs(code);
      return r && r.ok ? r.result : `(读值失败:${r && r.error})`;
    };

    console.log('\n【内置浏览器·按可见文字点击 clickText·真浏览器】只点可见那份、不撞隐藏副本');

    // 前置：确认陷阱确实布好——最前那份「下一页」是隐藏的（display:none），可见那份在后面。否则后面验的是空气。
    const hiddenIsNone = await evalStr("getComputedStyle(document.getElementById('next-hidden')).display");
    const visibleShown = await evalStr("getComputedStyle(document.getElementById('next-visible')).display");
    ok(hiddenIsNone === 'none', `① 前置：DOM 里最前的「下一页」是隐藏的（display=${hiddenIsNone}·模拟响应式里被藏的副本）`);
    ok(visibleShown !== 'none', `② 前置：靠后的「下一页」是可见的（display=${visibleShown}·真正能点的那份）`);

    // ★核心：按文字点「下一页」→ 应点中**可见**那份，而不是 DOM 里最前的**隐藏**副本（旧代码 .first() 会锁隐藏那份→click 超时抛错）。
    await mgr.clickText('下一页');
    {
      const who = await evalStr('window.__clicked');
      ok(who === 'visible', `③ ★点「下一页」点中的是**可见**那份、不是隐藏副本（实际点了「${who}」·旧代码会锁到隐藏的 .first() 然后超时点不成）`);
    }

    // 常见页零回归：普通**单个可见**按钮「加载更多」照常点得到。
    await mgr.clickText('加载更多');
    {
      const clicked = await evalStr('String(window.__more)');
      ok(clicked === 'true', `④ 普通单个可见按钮「加载更多」照常点得到（window.__more=${clicked}·证明常见页零回归）`);
    }

    // ★clickables()「列可点清单」也必须只列**可见**那份、不列隐藏幽灵——与上面 clickText「按可见文字点」两半一致（#496 补齐 #492）。
    //   坑（真踩过）：不能靠 innerText 空判滤隐藏——元素自身 display:none 时 innerText 按规范回退成纯文本、不是空串；
    //   必须**显式判可见**（渲染盒 + computed display/visibility）。这里对上面那张陷阱页真跑 clickables()，断言：
    //   可见按钮的文字在（下一页 / 加载更多），两个文字独一无二的隐藏幽灵（display:none 的「仅隐藏」+ visibility:hidden 的「看不见」）都**不在**。
    console.log('\n【内置浏览器·列可点清单 clickables·真浏览器】只列可见的、不列隐藏幽灵（#496 补齐 #492）');
    {
      const clk = await mgr.clickables();
      const list = Array.isArray(clk) ? clk : [];
      const shown = JSON.stringify(list);
      ok(list.includes('下一页'), `⑤ 可见的「下一页」在可点清单里（清单=${shown}）`);
      ok(list.includes('加载更多'), `⑥ 可见的「加载更多」在可点清单里`);
      ok(!list.includes('仅隐藏·幽灵按钮'), `⑦ ★display:none 的隐藏幽灵按钮「仅隐藏·幽灵按钮」**不在**清单里（没有渲染盒·修好后摘掉；清单=${shown}）`);
      ok(!list.includes('看不见·幽灵按钮'), `⑧ ★visibility:hidden 的隐藏幽灵按钮「看不见·幽灵按钮」**不在**清单里（**有**渲染盒但不可见·专防只按包围盒判漏掉 visibility；清单=${shown}）`);
    }

    // ★拟人化点击（#505·对付强反自动化站点）：落点前先像真人一样把指针「移过去」（有轨迹的多次 mousemove），而不是瞬间就点。
    console.log('\n【内置浏览器·拟人化点击·真浏览器】点击前先移过去、别瞬点（少被强反自动化站点一眼当机器人）');
    await mgr.evalJs('window.__mm = 0'); // 只数这一次点击前后的 mousemove（把之前几次点击/操作的计数清零）
    await mgr.clickText('联系我们');
    {
      const clicked = await evalStr('String(window.__contact)');
      const mm = Number(await evalStr('window.__mm')) || 0;
      ok(clicked === 'true', `⑨ 拟人化点击仍稳稳点中目标「联系我们」（window.__contact=${clicked}·证明加了预移动也零回归）`);
      ok(mm >= 3, `⑩ 点击前确有「移过去」的轨迹：触发了多次 mousemove（${mm} 次·瞬间点只会有 1 次左右·真人是先移动指针再落点）`);
    }

    // ★图标按钮按标签点（#506）：真实站点一大类按钮是**图标**（放大镜=搜索、箭头=下一页、X=关闭），**没有可见文字**、
    //   标签只在 aria-label 里。AI 自然按「放大镜搜索」这类标签去点，可「按文字点」的 getByText 认的是文字内容、天生找不到它们。
    //   页里那个 #icon-search 只有 aria-label、内部是空 svg（innerText 为空）。断言：clickText 现在能按它的标签点中它、
    //   且 clickables「列可点清单」也把它按标签列出来（列得出＝点得到、两半一致）。
    console.log('\n【内置浏览器·图标按钮按标签点 clickText/clickables·真浏览器】没有可见文字、只有 aria-label 的图标按钮也点得到、也列得出（#506）');
    await mgr.clickText('放大镜搜索');
    {
      const clicked = await evalStr('String(window.__iconclicked)');
      ok(clicked === 'true', `⑪ ★按 aria-label「放大镜搜索」点中了没有可见文字的图标按钮（window.__iconclicked=${clicked}·旧代码只认可见文字、这类图标按钮根本点不到）`);
    }
    {
      const clk = await mgr.clickables();
      const list = Array.isArray(clk) ? clk : [];
      ok(list.includes('放大镜搜索'), `⑫ ★无可见文字的图标按钮按其 aria-label 标签列进了可点清单（清单=${JSON.stringify(list)}）`);
    }

    // ★表单按钮型 input 也点得到、也列得出（#507·补齐 #506 的"列得出＝点得到"）：搜索/登录表单大量用 <input type=submit value="搜索/提交">，
    //   它没有可见文字、标签在 value 里。#506 已让 clickText 能按 value 点中它；这里再断言 clickables 也把它按 value 列出来（两半彻底一致）。
    console.log('\n【内置浏览器·表单按钮型 input 按 value 点/列·真浏览器】<input type=submit value=…> 也点得到、也列得出（#507）');
    await mgr.clickText('提交表单');
    {
      const clicked = await evalStr('String(window.__submitclicked)');
      ok(clicked === 'true', `⑬ 按 value「提交表单」点中了表单按钮型 input（window.__submitclicked=${clicked}·input 的 value 不是文字内容、只认可见文字的旧代码找不到它）`);
    }
    {
      const clk = await mgr.clickables();
      const list = Array.isArray(clk) ? clk : [];
      ok(list.includes('提交表单'), `⑭ ★表单按钮型 input 按其 value 标签列进了可点清单（清单=${JSON.stringify(list)}）`);
    }

    // ★图标型 标签页/菜单项 按标签点（#508·彻底闭合 #506/#507 的"列得出＝点得到"）：clickables「列可点清单」枚举的角色集合是
    //   button / link / tab / menuitem（+ a、input 按钮），无可见文字时按 aria-label/title 列出；但此前 clickText 的**无障碍标签回退**只认
    //   button / link 两个角色——于是**图标型的 role=tab / role=menuitem**（工具栏切「网格/列表视图」、菜单里「导出表格」这类只有图标+aria-label
    //   的项）会**列得出、却点不到**：AI 在清单里看到「网格视图」照着 action=click 却点不动，恰是 #506/#507 要消灭的自相矛盾死角在这两个角色上复活。
    //   修法：给 clickText 的 getByRole 回退再 .or() 上 tab / menuitem 两个角色，与 clickables 枚举的角色集合**完全对齐**。
    //   页里 #icon-tab（role=tab）、#icon-menuitem（role=menuitem）都只有 aria-label、内部空 svg（innerText 为空）。断言：clickText 现在
    //   按标签点得中它们，且 clickables 也把它们按标签列出来（列得出＝点得到，四个角色一致）。零回归：有可见文字时上一步已命中、根本走不到这层。
    console.log('\n【内置浏览器·图标型 标签页/菜单项 按标签点 clickText/clickables·真浏览器】role=tab / role=menuitem 只有 aria-label 时也点得到、也列得出（#508 闭合"列得出＝点得到"）');
    await mgr.clickText('网格视图');
    {
      const clicked = await evalStr('String(window.__tabclicked)');
      ok(clicked === 'true', `⑮ ★按 aria-label「网格视图」点中了没有可见文字的图标型标签页 role=tab（window.__tabclicked=${clicked}·此前 clickText 的标签回退只认 button/link、role=tab 列得出却点不到）`);
    }
    await mgr.clickText('导出表格');
    {
      const clicked = await evalStr('String(window.__menuclicked)');
      ok(clicked === 'true', `⑯ ★按 aria-label「导出表格」点中了没有可见文字的图标型菜单项 role=menuitem（window.__menuclicked=${clicked}）`);
    }
    {
      const clk = await mgr.clickables();
      const list = Array.isArray(clk) ? clk : [];
      ok(list.includes('网格视图'), `⑰ role=tab 图标按其 aria-label 标签列进了可点清单（清单=${JSON.stringify(list)}）`);
      ok(list.includes('导出表格'), `⑱ role=menuitem 图标按其 aria-label 标签列进了可点清单`);
    }

    console.log(`\n==== 内置浏览器点击·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));

    try { await mgr.close(); } catch { /* ignore */ }
    cleanup();
    process.exitCode = fail ? 1 : 0;
    // 兜底：Playwright 浏览器进程若没利索退出，别让测试进程吊着（unref：正常情况下事件循环空了会先自然退出）。
    setTimeout(() => process.exit(process.exitCode || 0), 4000).unref();
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    try { if (mgr) await mgr.close(); } catch { /* ignore */ }
    cleanup();
    process.exit(2);
  }
}

main();
