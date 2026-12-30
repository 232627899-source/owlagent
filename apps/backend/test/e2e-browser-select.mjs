// 内置浏览器·操作原生下拉框（selects 发现 + chooseOption 选中）→ 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验 DOM」）。
//
// 补的真死角（#511）：原生 <select> 展开后的 <option> 由**操作系统层**绘制、**不在网页 DOM 的可点/可填集里**——
//   现有的 action=click（按文字点·getByText / getByRole）根本够不着那些选项，action=type 也打不进（它不是文本框）。
//   于是"省份 / 城市 / 行业 / 排序"这类原生下拉筛选对 AI 是**真死角**：看得见却选不动（B2B / 企业名录 / 目录站上到处都是、
//   正是抓客户线索最常撞见的一类筛选）。新增 selects()（对应 /selects、action=selects：列出下拉框标签 + 各自选项）与
//   chooseOption()（对应 /choose、action=choose：按选项文字选中、Playwright selectOption 走真实 change 事件）像 links/fields
//   之于点 / 填一样补上这半——**列得出＝选得到**。
//
// 这支专验（快测 regression.test.ts 刻意不拉浏览器、也验不到原生 <select> 的系统层行为）：直接 import 编译后的
//   dist/browser/manager.js（不是 tsx 跑源码），对着一张带多个 <select> 的 data: 页真跑，钉死：
//     · selects() 把可见可用的下拉框连同选项列全（禁用占位项、隐藏下拉框、禁用下拉框都不列；没标签的排序框也列得出）；
//     · chooseOption() 真把选项选中、select.value 真变、**change 事件真派发**（受控表单才认）；
//     · into 能在"多个下拉框都有同名选项"时精准锁定是哪一个；不给 into 也能只按选项文字选中没标签的那个框；
//     · ★RED 基线：老的 clickText（按文字点）根本操作不了原生下拉框的选项——证明这个能力缺口是真的、非重复造轮子。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-select.mjs`（已封装成 `npm run e2e:browserselect`，内部先 build）。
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
 * 造一张「多个原生下拉框」测试页（验 selects 发现 + chooseOption 选中 + into 锁定 + RED 基线）：
 *   · sel-prov：靠**关联 <label for>** 命名「省份」；首项是**禁用的占位「请选择」**（不该被列进选项）；含「全部/北京/上海/广东」；
 *   · sel-ind ：靠 **aria-label** 命名「行业」；含「全部/互联网/制造/金融」（与省份都有「全部」——用来验 into 锁定是哪一个）；
 *   · sel-sort：**没有标签**的排序框；含「升序/降序」（用来验：不给 into 也能只按选项文字选中没标签的那个）；
 *   · sel-hidden：display:none 的隐藏下拉框（不该被列，模拟响应式里藏起来的那份）；
 *   · sel-disabled：disabled 的禁用下拉框（选不了、不该被列）。
 * 每个框都挂 change 计数（window.__chg[id]），供验证 chooseOption 真派发了 change 事件（受控表单才认）。
 */
function selectsPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>selecttest</title></head>
<body>
<label for="sel-prov">省份</label>
<select id="sel-prov" style="font-size:18px;display:block">
  <option value="" disabled selected>请选择</option>
  <option value="all">全部</option>
  <option value="bj">北京</option>
  <option value="sh">上海</option>
  <option value="gd">广东</option>
</select>
<select id="sel-ind" aria-label="行业" style="font-size:18px;display:block">
  <option value="all">全部</option>
  <option value="it">互联网</option>
  <option value="mfg">制造</option>
  <option value="fin">金融</option>
</select>
<select id="sel-sort" style="font-size:18px;display:block">
  <option value="asc">升序</option>
  <option value="desc">降序</option>
</select>
<select id="sel-hidden" aria-label="隐藏筛选" style="display:none">
  <option value="a">甲</option>
  <option value="b">乙</option>
</select>
<select id="sel-disabled" aria-label="停用筛选" disabled style="font-size:18px;display:block">
  <option value="c">丙</option>
  <option value="d">丁</option>
</select>
<label>城市<select id="sel-city" style="font-size:18px;display:block">
  <option value="nj">南京</option>
  <option value="wh">武汉</option>
</select></label>
<script>
window.__chg = {};
['sel-prov','sel-ind','sel-sort','sel-hidden','sel-disabled'].forEach(function (id) {
  var el = document.getElementById(id);
  if (el) el.addEventListener('change', function () { window.__chg[id] = (window.__chg[id] || 0) + 1; });
});
</script>
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bsel-'));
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
      await mgr.navigate(selectsPageUrl());
    } catch (e) {
      console.error('BROWSER_LAUNCH_FAILED', (e && e.message) ? e.message.split('\n')[0] : e);
      try { await mgr.close(); } catch { /* ignore */ }
      cleanup();
      process.exit(2);
    }

    const evalStr = async (code) => { const r = await mgr.evalJs(code); return r && r.ok ? r.result : `(读值失败:${r && r.error})`; };
    // 读某下拉框「当前选中项的文字」（比读 value 更直观，且验的是"选中了哪一项"）。
    const selTextOf = async (id) => evalStr(`(()=>{const e=document.getElementById('${id}');return e&&e.selectedIndex>=0?e.options[e.selectedIndex].text:'';})()`);
    const chgOf = async (id) => evalStr(`String((window.__chg&&window.__chg['${id}'])||0)`);

    console.log('\n【内置浏览器·发现原生下拉框 selects·真浏览器】列全可见可用的 <select> 及其选项（禁用占位/隐藏/禁用框都不列）');

    const sels = await mgr.selects();
    ok(Array.isArray(sels), `① selects() 返回数组（实际类型 ${typeof sels}）`);
    const byLabel = (lab) => (Array.isArray(sels) ? sels.find((s) => s && s.label === lab) : undefined);
    const prov = byLabel('省份');
    const ind = byLabel('行业');
    // 没标签的排序框：label 为空串、靠它含「降序」认出来。
    const sort = Array.isArray(sels) ? sels.find((s) => s && Array.isArray(s.options) && s.options.includes('降序')) : undefined;

    ok(!!prov, `② 列出关联 <label> 命名的下拉框「省份」（实际清单：${JSON.stringify(sels)}）`);
    ok(!!ind, `③ 列出 aria-label 命名的下拉框「行业」`);
    ok(!!sort, `④ 列出**没有标签**的排序下拉框（靠选项「降序」认出·chooseOption 可只按选项文字选它）`);
    ok(!!sort && sort.label === '', `⑤ 没标签的下拉框 label 是空串（实际「${sort && sort.label}」）`);

    // ★禁用的占位项「请选择」不该被列进选项（它是 disabled·选不了）。
    ok(!!prov && Array.isArray(prov.options) && !prov.options.includes('请选择'),
      `⑥ ★禁用占位项「请选择」不列进选项（省份选项：${JSON.stringify(prov && prov.options)}）`);
    // 省份真正能选的四项都在，且 total 与之相符。
    ok(!!prov && ['全部', '北京', '上海', '广东'].every((o) => prov.options.includes(o)),
      `⑦ 省份把能选的「全部/北京/上海/广东」都列出（实际：${JSON.stringify(prov && prov.options)}）`);
    ok(!!prov && prov.total === 4, `⑧ 省份 total=4（禁用占位不计入·实际 ${prov && prov.total}）`);

    // 隐藏 / 禁用的下拉框绝不列（它们的独有选项「甲」「丙」都不该出现在任何一条里）。
    const allOpts = Array.isArray(sels) ? sels.flatMap((s) => (s && s.options) || []) : [];
    ok(!allOpts.includes('甲'), `⑨ 隐藏（display:none）的下拉框绝不列（其独有项「甲」没出现）`);
    ok(!allOpts.includes('丙'), `⑩ 禁用（disabled）的下拉框绝不列（其独有项「丙」没出现）`);
    // ★2026-09-27 本机自检 F-19：<label> 直接包着下拉框时，标签曾把选项文字也拼进去（「城市 南京 武汉」）。
    const city = Array.isArray(sels) ? sels.find((s) => s && Array.isArray(s.options) && s.options.includes('武汉')) : undefined;
    ok(!!city && city.label === '城市', `⑩b ★<label> 包着下拉框：标签只取「城市」、不拼选项文字（实际「${city && city.label}」）`);

    console.log('\n【内置浏览器·选中下拉框选项 chooseOption·真浏览器】真选中·select.value 真变·change 事件真派发');

    // ★核心：往「省份」选「广东」→ 选中项变「广东」、且 change 事件真派发（受控表单才认）。
    const rGd = await mgr.chooseOption('省份', '广东');
    ok((await selTextOf('sel-prov')) === '广东', `⑪ ★into=「省份」选「广东」→ 选中项变「广东」（实际「${await selTextOf('sel-prov')}」）`);
    ok(Number(await chgOf('sel-prov')) >= 1, `⑫ ★选中真派发了 change 事件（省份 change 次数=${await chgOf('sel-prov')}·React/Vue 受控表单靠它才更新）`);
    ok(!!rGd && rGd.picked === '广东', `⑬ chooseOption 回执 picked=「广东」（实际「${rGd && rGd.picked}」）`);
    ok(!!rGd && String(rGd.label).includes('省份'), `⑭ chooseOption 回执 label 含「省份」（实际「${rGd && rGd.label}」）`);

    // ★不给 into 也能只按选项文字选中「没标签」的那个排序框（option-only 定位）。
    const rDesc = await mgr.chooseOption('', '降序');
    ok((await selTextOf('sel-sort')) === '降序', `⑮ ★不给 into·只按选项文字「降序」→ 选中了没标签的排序框（实际「${await selTextOf('sel-sort')}」）`);
    ok(Number(await chgOf('sel-sort')) >= 1, `⑯ 排序框也真派发 change（次数=${await chgOf('sel-sort')}）`);

    // ★into 在"多个下拉框都有『全部』"时精准锁定：into=「行业」选「全部」→ 只行业变、省份纹丝不动（仍是刚选的「广东」）。
    const rAll = await mgr.chooseOption('行业', '全部');
    ok((await selTextOf('sel-ind')) === '全部', `⑰ ★into=「行业」选「全部」→ 行业变「全部」（省份也有「全部」·实际行业「${await selTextOf('sel-ind')}」）`);
    ok((await selTextOf('sel-prov')) === '广东', `⑱ ★into 精准锁定：省份纹丝不动、仍是「广东」（没被同名「全部」串到·实际「${await selTextOf('sel-prov')}」）`);
    ok(!!rAll && String(rAll.label).includes('行业'), `⑲ chooseOption 回执 label 含「行业」（实际「${rAll && rAll.label}」）`);

    const rCity = await mgr.chooseOption('城市', '武汉');
    ok((await selTextOf('sel-city')) === '武汉' && !!rCity && rCity.label === '城市',
      `⑲b ★into=「城市」选「武汉」照样选得中、回执标签只是「城市」（实际选中「${await selTextOf('sel-city')}」·标签「${rCity && rCity.label}」）`);

    // 选一个不存在的选项 → 抛错（供上层转成"先 action=selects 看清"的兜底话术）。
    let threw = false;
    try { await mgr.chooseOption('省份', '火星省'); } catch { threw = true; }
    ok(threw, `⑳ 选不存在的选项「火星省」→ 抛错（上层据此给出"先 action=selects 看清"的提示）`);

    console.log('\n【内置浏览器·RED 基线·真浏览器】老的 clickText（按文字点）根本操作不了原生下拉框选项（证明这缺口是真的）');
    // 把排序框先复位到「升序」，再用老的 clickText 尝试点「降序」——原生 <select> 的选项在系统层、按文字点够不着，
    // 选中项应**纹丝不动仍是「升序」**（无论 clickText 是抛错还是静默无效，都不该把它选成「降序」）。这坐实：
    // 不是重复造轮子——没有 chooseOption 这条路，AI 真就操作不了这类下拉筛选。
    await mgr.evalJs("(()=>{const e=document.getElementById('sel-sort'); e.selectedIndex=0; window.__chg['sel-sort']=0; return e.options[e.selectedIndex].text;})()");
    ok((await selTextOf('sel-sort')) === '升序', `㉑ 前置：排序框已复位到「升序」（实际「${await selTextOf('sel-sort')}」）`);
    let clickThrew = false;
    try { await mgr.clickText('降序'); } catch { clickThrew = true; }
    ok((await selTextOf('sel-sort')) !== '降序',
      `㉒ ★RED：clickText「降序」操作不了原生下拉框（选中项仍非「降序」、实际「${await selTextOf('sel-sort')}」；clickText ${clickThrew ? '抛错' : '静默无效'}）——这正是 chooseOption 补的缺口`);

    console.log(`\n==== 内置浏览器原生下拉框·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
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
