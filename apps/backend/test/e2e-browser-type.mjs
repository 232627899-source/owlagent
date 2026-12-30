// 内置浏览器·往输入框打字（typeText）→ 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验 DOM」）。
//
// 修的真 bug：AI「操控浏览器」往搜索框打字时，原来用 insertText 直接追加、**从不先清空**。
//   于是同一个搜索框第二次搜（搜完「苹果公司」再搜「华为公司」）会拼成「苹果公司华为公司」，结果全错——
//   而「搜 A → 搜 B → 搜 C…」多次搜索抓取是抓取常态，这是个会**悄悄污染每一次后续搜索**的隐形 bug。
//   修法：typeText 用 into 定位并聚焦到某个具体输入框后，先 Control+A 全选 + Delete 清空，再 insertText。
//   只在「确实聚焦到了具体框」时清；没给 into / 落到当前焦点时绝不乱清（保持 append 原行为）。
//
// 同一张陷阱页还顺带验 typeText **定位躲隐藏副本**（承 #496 clickText 同款修复）：响应式站点常把同一个搜索框渲染两份
//   （手机版 + 桌面版·其一被 CSS 隐藏），旧代码四个定位都用 .first() 取 DOM 顺序第一个 → 若最前那份正是隐藏副本，
//   click 会一直等它可交互→2.5 秒超时，四个定位挨个白等约十秒，最后一个都没聚焦成 → 落回「往当前焦点输入」且**不清空**
//   → 上面那个「苹果公司华为公司」拼接 bug 借这个死角复活。修法＝每个定位都 .filter({ visible:true }) 先取可见那份。
//   这里对「隐藏副本在前、可见框在后」的 data: 页真跑 typeText，断言打进的是可见那份、隐藏副本纹丝不动、也没白等超时。
//
// 这一版再加验「拟人化输入节奏」（#504·对付强反自动化站点）：AI 往搜索框打字若一次性 insertText 整串，所有字符**同一瞬间**冒出来，
//   是强反自动化站点一眼能认的机器人特征（真人是一个字一个字敲、横跨一两秒）。改成**按码点切成 1~2 字小片、片间留 55~145ms 人手节奏**
//   逐片 insertText（仍输入法友好、对中文安全）；长文本（>40 字）则按真人「粘贴」整段一次插入、不硬拆逐片。末尾几条断言真开浏览器、
//   读回「敲了几片、横跨多久」验到位（逐片敲触发多次 input 事件且横跨 >150ms；长文本整段插入只 1 次、不逐字拖慢）。
//
// 这一版还加验「先看清有哪些框能填、别瞎猜 into」（#509·配 clickables 的 links 是同一套思路的两半）：AI 往输入框打字只能靠 typeText 的
//   into 定位，而 into 得**猜** placeholder / 名字——偏偏 clickText 又点不中纯文本输入框（它没文字、角色是 textbox 不在 clickText 的角色集里），
//   于是"猜错 into"时 AI 会真卡住。新增 fillables()（对应 /fields、action=fields）像 clickables 之于点击一样：把本页**能填的**输入框
//   按 typeText 的 into 真能命中的那种标签（placeholder → 无障碍名 aria-label / 关联 <label> / title）一一列出。末尾几条断言真开浏览器验
//   **列得出＝填得到**：列出的每个标签都真能当 into 把字打进对应那个框；隐藏副本、勾选框这类非文本录入框绝不误列。
//
// 为什么单独有这一支、且不塞进 `npm test`：这条修复的要害只有**真开一个浏览器、对着真 DOM 打字再读回 value**
//   才验得到（快测 regression.test.ts 刻意不拉浏览器）。这里直接 import 编译后的 dist/browser/manager.js
//   （不是 tsx 跑源码），对着一个自带预填值的 data: 页真跑 typeText，断言「替换而非追加」，落实 7e。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-type.mjs`（已封装成 `npm run e2e:browsertype`，内部先 build）。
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

/** 造一张自带预填值的测试页：一个 placeholder=「搜索」、value=「苹果公司」的输入框；记录是否按过回车、供读回 value。 */
function testPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>typetest</title></head>
<body>
<input id="q" placeholder="搜索" value="苹果公司" style="width:420px;font-size:20px">
<script>
window.__entered = false;
document.getElementById('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') { window.__entered = true; } });
</script>
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

/**
 * 造一张"响应式陷阱"页（承 #496 clickText 同款修复、这回验 typeText 定位）：
 *   · 一个**隐藏**的同 placeholder「搜索」框（display:none·排在 DOM 里**最前**，模拟手机版被 CSS 藏起来的副本，预填「幽灵值」）；
 *   · 一个**可见**的「搜索」框（排在后面·桌面版真正能打字的那份，预填「苹果公司」）。
 * 旧代码 typeText 里四个定位都用 .first() 取 DOM 顺序第一个 → 锁到最前那份**隐藏**框 → click 一直等它可交互→2.5 秒超时，
 * 四个定位挨个超时白等约十秒，最后一个都没聚焦成 → 落回「往当前焦点输入」且**不清空** → 又拼成「苹果公司华为公司」。
 * 修好后每个定位都 .filter({ visible:true }) 先取可见那份 → 稳稳打进可见框、替换成功、隐藏副本纹丝不动、也不白等超时。
 */
function trapPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>typetrap</title></head>
<body>
<input id="q-hidden" placeholder="搜索" value="幽灵值" style="display:none">
<input id="q-visible" placeholder="搜索" value="苹果公司" style="width:420px;font-size:20px">
<script>
window.__entered = false;
document.getElementById('q-visible').addEventListener('keydown', function (e) { if (e.key === 'Enter') { window.__entered = true; } });
</script>
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

/** 造一张「记录每次 input 事件时刻」的测试页（验拟人化输入节奏 #504）：一个空的「搜索」框，
 *  每触发一次 input 事件就往 window.__t 里推一个 performance.now() 时刻——供读回后数「敲了几片、横跨多久」。 */
function rhythmPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>typerhythm</title></head>
<body>
<input id="r" placeholder="搜索" style="width:520px;font-size:20px">
<script>
window.__t = [];
document.getElementById('r').addEventListener('input', function () { window.__t.push(performance.now()); });
</script>
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

/**
 * 造一张「各类可辨识标签的输入框」测试页（验 fillables 发现 + 列得出＝填得到 #509）：
 *   · f-lab：靠**关联 <label for>** 命名（无 placeholder / aria-label）→ typeText 的 into 走 getByRole textbox 名字命中；
 *   · f-ph：靠 **placeholder** 命名 → into 走 getByPlaceholder 命中；
 *   · f-aria：靠 **aria-label** 命名 → into 走 getByRole textbox 名字命中；
 *   · f-title：只有 **title** 兜底命名 → into 走 getByRole textbox 名字（title 进无障碍名）命中；
 *   · f-ta：**textarea** 靠 placeholder 命名；
 *   · f-hidden：display:none 的隐藏副本（不该被列，模拟响应式里藏起来的那份）；
 *   · f-check：checkbox（非文本录入，不该被列进「能填的框」）；
 *   · f-nolabel：一个既无 placeholder 又无名的文本框（没有可当 into 的把手 → 不该被列）。
 * 每个能填的框都给了独立 id，供读回它自己的 value，坐实「列出的那个标签正好把字打进对应那个框」。
 */
function fieldsPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>fieldsdiscover</title></head>
<body>
<label for="f-lab">联系手机</label>
<input id="f-lab" style="width:360px;font-size:18px;display:block">
<input id="f-ph" placeholder="公司名称" style="width:360px;font-size:18px;display:block">
<input id="f-aria" aria-label="所在城市" style="width:360px;font-size:18px;display:block">
<input id="f-title" title="备注说明" style="width:360px;font-size:18px;display:block">
<textarea id="f-ta" placeholder="需求描述" style="width:360px;font-size:18px;display:block"></textarea>
<input id="f-hidden" placeholder="隐藏搜索框" style="display:none">
<input id="f-check" type="checkbox" aria-label="同意条款">
<input id="f-nolabel" style="width:360px;font-size:18px;display:block">
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-btype-'));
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

    // 读回输入框当前 value 的小工具（走 typeText 同一个 page，经 evalJs 求值）。
    const valueOf = async () => {
      const r = await mgr.evalJs("document.getElementById('q').value");
      return r && r.ok ? r.result : `(读值失败:${r && r.error})`;
    };

    console.log('\n【内置浏览器·往输入框打字 typeText·真浏览器】替换而非追加');

    // 前置：确认页面确实带着预填值「苹果公司」（否则后面「替换」验的是空气）。
    ok((await valueOf()) === '苹果公司', `① 页面预填 value=「苹果公司」（实际「${await valueOf()}」）`);

    // ★核心：往搜索框打「华为公司」→ 应**替换**掉预填的「苹果公司」，而不是拼成「苹果公司华为公司」。
    await mgr.typeText('华为公司', { into: '搜索' });
    {
      const v = await valueOf();
      ok(v === '华为公司', `② ★往有值的搜索框打字 → 替换为「华为公司」而非追加（实际「${v}」·旧 bug 会是「苹果公司华为公司」）`);
    }

    // ★真实抓取常态：同一个搜索框接着搜「小米公司」→ 仍应替换、不该累积成「华为公司小米公司」。
    await mgr.typeText('小米公司', { into: '搜索' });
    {
      const v = await valueOf();
      ok(v === '小米公司', `③ ★同一搜索框第二次搜 → 替换为「小米公司」而非累积（实际「${v}」·这正是会悄悄污染后续每次搜索的那个 bug）`);
    }

    // 回车仍要照常触发（清空+输入+回车整条链没被改动破坏）：打「比亚迪」并回车。
    await mgr.typeText('比亚迪', { into: '搜索', enter: true });
    {
      const v = await valueOf();
      ok(v === '比亚迪', `④ 带回车打字仍先替换（实际「${v}」）`);
      const en = await mgr.evalJs('String(!!window.__entered)');
      ok(en && en.ok && en.result === 'true', `⑤ enter=true 时回车事件仍照常触发（window.__entered=${en && en.result}）`);
    }

    // 反向守门（防过度清空）：**没给 into** 时保持原「追加」语义——绝不乱清用户/前一步已在框里的内容。
    // 先把值重置为「原有」、聚焦并把光标移到末尾，再不带 into 打「追加」→ 应得「原有追加」。
    await mgr.evalJs("(()=>{const e=document.getElementById('q'); e.value='原有'; e.focus(); e.setSelectionRange(e.value.length, e.value.length); return e.value;})()");
    await mgr.typeText('追加'); // 无 into：往当前焦点输入、不清空
    {
      const v = await valueOf();
      ok(v === '原有追加', `⑥ 不给 into 时保持追加原行为、绝不乱清（实际「${v}」·证明修复是精准的、只在定位到具体框时才清）`);
    }

    // ★响应式双份搜索框：只打**可见**那份、别锁到 DOM 最前的隐藏副本（承 #496 clickText 同款修复，这回验 typeText 定位）。
    console.log('\n【内置浏览器·打字定位躲隐藏副本·真浏览器】响应式双份搜索框只打可见那份（承 #496 clickText 同款修复）');
    await mgr.navigate(trapPageUrl());
    const evalStr = async (code) => { const r = await mgr.evalJs(code); return r && r.ok ? r.result : `(读值失败:${r && r.error})`; };
    const valOf = async (id) => evalStr(`document.getElementById('${id}').value`);
    // 前置：确认陷阱确实布好——最前那份「搜索」框是隐藏的（display:none），可见那份在后面且预填「苹果公司」。否则后面验的是空气。
    ok((await evalStr("getComputedStyle(document.getElementById('q-hidden')).display")) === 'none',
      `⑦ 前置：DOM 里最前的「搜索」框是隐藏的（display:none·模拟响应式里被藏的副本）`);
    ok((await valOf('q-visible')) === '苹果公司', `⑧ 前置：靠后的可见「搜索」框预填「苹果公司」（实际「${await valOf('q-visible')}」）`);
    // ★核心：往「搜索」框打「华为公司」→ 应打进**可见**那份并替换、隐藏那份纹丝不动，且没有白等隐藏副本的超时。
    const t0 = Date.now();
    await mgr.typeText('华为公司', { into: '搜索' });
    const dt = Date.now() - t0;
    ok((await valOf('q-visible')) === '华为公司',
      `⑨ ★打进**可见**搜索框并替换为「华为公司」（实际「${await valOf('q-visible')}」·旧代码会锁到隐藏副本→超时→落回不清空的当前焦点拼成「苹果公司华为公司」）`);
    ok((await valOf('q-hidden')) === '幽灵值',
      `⑩ 隐藏副本纹丝不动、没被误当目标（实际「${await valOf('q-hidden')}」）`);
    ok(dt < 2000,
      `⑪ 没有白等隐藏副本的超时（本次定位+打字共耗时 ${dt}ms·旧代码光第一个隐藏定位就要等满 2500ms 才轮到下一个）`);

    // ★拟人化输入节奏（#504·对付强反自动化站点）：逐片带人手节奏地敲、别一次糊上整串（同一瞬间冒出全串是机器人特征）。
    console.log('\n【内置浏览器·拟人化输入节奏·真浏览器】逐片带节奏地敲、别一次糊上整串（少被强反自动化站点一眼当机器人）');
    await mgr.navigate(rhythmPageUrl());
    await mgr.evalJs("document.getElementById('r').focus()"); // 走无 into 路径纯测打字节奏（不掺清空事件）
    await mgr.evalJs('window.__t = []');
    const readTimes = async () => { try { const a = JSON.parse(await evalStr('window.__t')); return Array.isArray(a) ? a : []; } catch { return []; } };
    await mgr.typeText('华为技术有限公司'); // 8 字中文（验输入法友好路径下的拟人化节奏）
    {
      const v = await evalStr("document.getElementById('r').value");
      ok(v === '华为技术有限公司', `⑫ 拟人化逐片输入后文本精确无误（中文·输入法友好路径·实际「${v}」）`);
      const t = await readTimes();
      ok(t.length >= 3, `⑬ 确是「逐片敲」：8 个字分成多片输入、触发多次输入事件（${t.length} 次·一次糊上整串只会有 1 次）`);
      const span = t.length >= 2 ? Math.round(t[t.length - 1] - t[0]) : 0;
      ok(span > 150, `⑭ 片与片之间留了人手节奏的停顿（整串输入横跨 ${span}ms·瞬间糊上是 0ms·机器人特征就是同一瞬间冒出来）`);
    }

    // 长文本按真人「粘贴」处理：整段一次插入、不硬拆逐片（既不慢死、也符合真人粘贴的行为、不弄巧成拙）。
    const longText = '一二三四五六七八九十'.repeat(5); // 50 字
    await mgr.evalJs("(()=>{const e=document.getElementById('r'); e.value=''; e.focus(); window.__t=[]; return true;})()");
    await mgr.typeText(longText);
    {
      const v = await evalStr("document.getElementById('r').value");
      ok(v === longText, `⑮ 长文本（50 字）整段粘贴、内容精确无误（实际长度 ${v.length}）`);
      const t = await readTimes();
      ok(t.length <= 2, `⑯ 长文本按真人粘贴处理·整段一次插入不逐字拖慢（触发 ${t.length} 次输入事件·没有拆成逐片）`);
    }

    // ★先看清有哪些框能填、别瞎猜 into（#509·配 links 的两半）：fillables() 把本页能填的框按 typeText 的 into 真能命中的标签列出。
    console.log('\n【内置浏览器·先看清有哪些框能填 fillables·真浏览器】列得出＝填得到（配 links 的两半·别瞎猜 into）');
    await mgr.navigate(fieldsPageUrl());
    const fields = await mgr.fillables();
    const has = (label) => Array.isArray(fields) && fields.includes(label);
    // 四类可辨识标签都要列出来（placeholder / aria-label / 关联 <label> / title——正是 typeText 的 into 能命中的那几种）。
    ok(has('公司名称'), `⑰ 列出 placeholder 标签「公司名称」（实际清单：${JSON.stringify(fields)}）`);
    ok(has('所在城市'), `⑱ 列出 aria-label 标签「所在城市」`);
    ok(has('联系手机'), `⑲ 列出关联 <label> 标签「联系手机」`);
    ok(has('需求描述'), `⑳ 列出 textarea 的 placeholder 标签「需求描述」`);
    ok(has('备注说明'), `㉑ 列出 title 兜底标签「备注说明」`);
    // 不该列的绝不列：隐藏副本（display:none）、勾选框这类非文本录入 input。
    ok(!has('隐藏搜索框'), `㉒ 隐藏（display:none）的输入框绝不列进来`);
    ok(!has('同意条款'), `㉓ 勾选框（checkbox·非文本录入）绝不列进「能填的框」`);
    // ★列得出＝填得到：列出的每个标签都真能当 into 把字打进**对应那个**框（这才是把它列出来的意义所在）。
    const fillVal = async (id) => evalStr(`document.getElementById('${id}').value`);
    await mgr.typeText('甲值', { into: '公司名称' });
    ok((await fillVal('f-ph')) === '甲值', `㉔ ★列得出＝填得到：into=「公司名称」（placeholder）把字打进对应框（实际「${await fillVal('f-ph')}」）`);
    await mgr.typeText('乙值', { into: '所在城市' });
    ok((await fillVal('f-aria')) === '乙值', `㉕ ★列得出＝填得到：into=「所在城市」（aria-label）打进对应框（实际「${await fillVal('f-aria')}」）`);
    await mgr.typeText('丙值', { into: '联系手机' });
    ok((await fillVal('f-lab')) === '丙值', `㉖ ★列得出＝填得到：into=「联系手机」（关联 <label>）打进对应框（实际「${await fillVal('f-lab')}」）`);
    await mgr.typeText('丁值', { into: '需求描述' });
    ok((await fillVal('f-ta')) === '丁值', `㉗ ★列得出＝填得到：into=「需求描述」打进对应 textarea（实际「${await fillVal('f-ta')}」）`);
    await mgr.typeText('戊值', { into: '备注说明' });
    ok((await fillVal('f-title')) === '戊值', `㉘ ★列得出＝填得到：into=「备注说明」（title 兜底名）打进对应框（实际「${await fillVal('f-title')}」）`);

    // ★输进了哪个框要说得出（2026-09-27 本机自检 F-18）：按名字对上 / 没对上落到了别的框 / 没给 into，回执据它写明。
    console.log('\n【内置浏览器·输进了哪个框·真浏览器】对上的写框名；没对上时标明落到了哪个框');
    const t1 = await mgr.typeText('己值', { into: '公司名称' });
    ok(t1 && t1.how === 'placeholder' && t1.label === '公司名称' && t1.matches === 1,
      `㉙ 按提示文字对上：how=placeholder、框名「公司名称」、对得上 1 个（实际 ${JSON.stringify(t1)}）`);
    const t2 = await mgr.typeText('庚值', { into: '根本没有这个框' });
    ok(t2 && (t2.how === 'first' || t2.how === 'searchbox') && !!t2.label,
      `㉚ 没对上：如实标成落到了搜索框 / 第一个可填的框，并带上那个框的名字（实际 ${JSON.stringify(t2)}）`);
    const t3 = await mgr.typeText('辛值');
    ok(t3 && t3.how === 'focus', `㉛ 没给 into：标成「往当前光标所在的框输」（实际 ${JSON.stringify(t3)}）`);

    console.log(`\n==== 内置浏览器打字·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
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
