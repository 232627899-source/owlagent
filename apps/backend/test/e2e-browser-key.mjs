// 内置浏览器·面板键盘转发（key）→ 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验 DOM」）。
//
// 修的真 bug：面板把人工键盘如实转发给内置浏览器时，manager.key 里"拼组合键"的分支**只认 ctrl/alt/meta**，
//   把"只按 Shift"的**具名键**组合漏成了裸键——于是 Shift+Tab 退化成普通 Tab（焦点往前而非往后）、
//   Shift+方向 / Shift+Home/End 的**键盘选区完全选不动**、Shift+Enter 也带不上 Shift。面板（BrowserPanel）确实会
//   在 SPECIAL 名单（Tab / Arrow* / Home / End / PageUp/Down / Enter…）上带 shift:e.shiftKey 发过来，故这是条真走到的路。
//   修法：具名键分支里，只按 Shift 时显式补上 'Shift+' 前缀；单字符与 ctrl/alt/meta 组合分支分毫不动（零回归）。
//
// 为什么单独有这一支、且不塞进 `npm test`：Shift+Tab 反向切焦点、Shift+方向选区都是**浏览器原生行为**，
//   只有**真开一个浏览器、对着真 DOM 按键再读回 activeElement / selectionStart-End** 才验得到（快测刻意不拉浏览器）。
//   这里直接 import 编译后的 dist/browser/manager.js（不是 tsx 跑源码），落实 7e。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-key.mjs`（已封装成 `npm run e2e:browserkey`，内部先 build）。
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

/** 造一张验键盘的测试页：三个可聚焦输入框 a/b/c（验 Tab / Shift+Tab 焦点走向）+ 一个预填「hello」的框（验键盘选区）。 */
function testPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>keytest</title></head>
<body>
<input id="a" style="font-size:18px">
<input id="b" style="font-size:18px">
<input id="c" style="font-size:18px">
<input id="txt" value="hello" style="font-size:18px;width:300px">
</body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bkey-'));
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
    // 聚焦某个框并把光标放到指定位置（selStart/selEnd 省略＝放到末尾）；返回当前聚焦元素 id 供核对。
    const focus = async (id, s, e) =>
      evalStr(`(()=>{const el=document.getElementById('${id}');el.focus();` +
        (s === undefined ? '' : `el.setSelectionRange(${s},${e === undefined ? s : e});`) +
        `return document.activeElement?document.activeElement.id:'';})()`);
    const activeId = async () => evalStr("document.activeElement?document.activeElement.id:''");
    const sel = async (id) => evalStr(`(()=>{const el=document.getElementById('${id}');return el.selectionStart+','+el.selectionEnd;})()`);

    console.log('\n【内置浏览器·面板键盘转发 key·真浏览器】只按 Shift 的具名键组合也要带上 Shift');

    // ★核心一：Shift+Tab 反向切焦点。聚焦中间的 b → Shift+Tab → 焦点应回到**前一个** a（旧 bug 会漏成普通 Tab → 跑到后一个 c）。
    ok((await focus('b')) === 'b', `① 前置：已聚焦中间输入框 b（实际「${await activeId()}」）`);
    await mgr.key('Tab', { shift: true });
    {
      const who = await activeId();
      ok(who === 'a', `② ★Shift+Tab 把焦点切到**前一个** a（实际「${who}」·旧 bug 漏掉 Shift → 变普通 Tab 跑到后一个 c）`);
    }

    // 零回归：不带 Shift 的普通 Tab 仍往**后**切。聚焦 b → Tab → 应到后一个 c。
    await focus('b');
    await mgr.key('Tab');
    {
      const who = await activeId();
      ok(who === 'c', `③ 普通 Tab（不带 Shift）仍往后切到 c（实际「${who}」·证明具名键裸按零回归）`);
    }

    // ★核心二：Shift+方向键做**键盘选区**。聚焦「hello」框、光标放到最前 → Shift+→ 两下 → 应选中前两个字「he」（选区长度 2）。
    await focus('txt', 0, 0);
    await mgr.key('ArrowRight', { shift: true });
    await mgr.key('ArrowRight', { shift: true });
    {
      const s = await sel('txt');
      ok(s === '0,2', `④ ★Shift+→ 两下选中前两字「he」（selectionStart,End=${s}·旧 bug 漏 Shift → 只挪光标不选、会是 2,2）`);
    }

    // ★核心三：Shift+Home 选到行首。光标放到末尾(5) → Shift+Home → 应从 0 选到 5（整串）。
    await focus('txt', 5, 5);
    await mgr.key('Home', { shift: true });
    {
      const s = await sel('txt');
      ok(s === '0,5', `⑤ ★Shift+Home 从末尾选到行首整串（selectionStart,End=${s}·旧 bug 漏 Shift → 只把光标移到行首、会是 0,0）`);
    }

    // 零回归：ctrl 组合分支照旧好用。聚焦「hello」框 → Ctrl+A 全选 → 应 0,5（这条走的是本就带 Shift 逻辑的组合分支，验它没被动坏）。
    await focus('txt', 2, 2);
    await mgr.key('a', process.platform === 'darwin' ? { meta: true } : { ctrl: true }); // Mac 上全选是 ⌘A，Ctrl+A 是跳到行首
    {
      const s = await sel('txt');
      ok(s === '0,5', `⑥ Ctrl+A 全选照旧（selectionStart,End=${s}·证明 ctrl/alt/meta 组合分支零回归）`);
    }

    console.log(`\n==== 内置浏览器键盘·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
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
