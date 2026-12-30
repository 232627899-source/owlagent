// 内置浏览器·指纹「正常化」→ 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验」）。
//
// 做的真事：无头浏览器天生一批**机器人痕迹**——navigator.webdriver 为真、插件表为空、WebGL 渲染器叫 "SwiftShader/Google"、
//   window.outerWidth 为 0、通知权限自相矛盾（permissions.query 报 prompt 但 Notification.permission 是 denied）…
//   强反自动化站点（抖音等）一进门就靠这些把访客判成机器人→直接甩验证码/空白页。manager.ts 的 addInitScript 在页面脚本
//   跑之前把这些**公开已知**的破绽补成"真实浏览器的样子"，让这类站至少肯把内容渲染出来（随后 read/collect/看画面才有东西可抓）。
//
// 为什么单独有这一支、且不塞进 `npm test`：这些痕迹只有**真开一个浏览器、在真页面里读回 navigator/WebGL/window** 才验得到
//   （快测刻意不拉浏览器）。这里直接 import 编译后的 dist/browser/manager.js（不是 tsx 跑源码），落实 7e。
//   还专门验一条**零回归**：WebGL 只改两个"未遮罩"调试参数，其余（如 VERSION）必须原样透传、真实渲染绝不被连累。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-stealth.mjs`（已封装成 `npm run e2e:browserstealth`，内部先 build）。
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

/** 一张最普通的测试页（带个可聚焦框，纯粹给浏览器一个真实文档上下文去读 navigator/WebGL/window）。 */
function testPageUrl() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>stealthtest</title></head>
<body><input id="a" style="font-size:18px"><canvas id="c" width="64" height="64"></canvas></body></html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bstealth-'));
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

    console.log('\n【内置浏览器·指纹正常化·真浏览器】无头的机器人痕迹已补成真浏览器的样子');

    // ① navigator.webdriver：无头默认为 true（强特征）→ 应被抹成 false / 不为 true。
    {
      const v = await evalStr('String(navigator.webdriver)');
      ok(v !== 'true', `① navigator.webdriver 不为 true（实际「${v}」·旧无头会是 true = 一眼机器人）`);
    }

    // ② navigator.languages：中文站点期待中文优先。
    {
      const v = await evalStr("navigator.languages.join(',')");
      ok(v === 'zh-CN,zh', `② navigator.languages=zh-CN,zh（实际「${v}」）`);
    }

    // ③ 插件表非空：真浏览器至少带内置 PDF 查看器；无头常为空（length=0 是经典特征）。
    {
      const v = await evalStr('String(navigator.plugins.length)');
      ok(Number(v) > 0, `③ navigator.plugins 非空（length=${v}·旧无头常为 0）`);
    }

    // ④ CPU 核数是个正常值（无头有时报 0）。
    {
      const v = await evalStr('String(navigator.hardwareConcurrency)');
      ok(Number(v) >= 2, `④ navigator.hardwareConcurrency 正常（=${v}·至少 2）`);
    }

    // ⑤ 窗口外框尺寸不为 0（无头 outerWidth/outerHeight 常为 0，真窗口 outer≥inner）。
    {
      const w = await evalStr('String(window.outerWidth)');
      const h = await evalStr('String(window.outerHeight)');
      ok(Number(w) > 0 && Number(h) > 0, `⑤ window.outer 尺寸不为 0（${w}×${h}·旧无头常是 0×0）`);
    }

    // ⑥ 通知权限自洽：permissions.query 的 state 必须与 Notification.permission 一致（无头经典破绽是两者对不上）。
    {
      const v = await evalStr(
        "(async()=>{try{const p=await navigator.permissions.query({name:'notifications'});return p.state+'|'+Notification.permission;}catch(e){return 'ERR:'+e.message;}})()"
      );
      const parts = String(v).split('|');
      ok(parts.length === 2 && parts[0] === parts[1], `⑥ 通知权限自洽：query.state 与 Notification.permission 一致（「${v}」·旧无头常是 prompt|denied 对不上）`);
    }

    // ⑦ WebGL 渲染器不再暴露 "SwiftShader"（无头软件渲染的强特征）；改成常见真实显卡串。
    // 同页顺带验**零回归**：只改两个"未遮罩"调试参数，普通参数 VERSION 必须原样透传（真实 WebGL 版本、非空）。
    {
      const raw = await evalStr(
        "(()=>{try{const c=document.getElementById('c')||document.createElement('canvas');" +
        "const gl=c.getContext('webgl')||c.getContext('experimental-webgl');if(!gl)return 'NO_GL';" +
        "const dbg=gl.getExtension('WEBGL_debug_renderer_info');" +
        "const rend=dbg?String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)):'(no-ext)';" +
        "const ver=String(gl.getParameter(gl.VERSION)||'');" +
        "return JSON.stringify({rend,ver});}catch(e){return 'GL_ERR:'+e.message;}})()"
      );
      if (raw === 'NO_GL' || String(raw).startsWith('GL_ERR')) {
        // 环境没有 WebGL（个别无头配置）→ 不当功能失败，只记一条说明、跳过这两项。
        console.log(`  SKIP ⑦⑧ 本环境无 WebGL（${raw}），跳过渲染器伪装与透传验证（不算失败）`);
      } else {
        let obj = null;
        try { obj = JSON.parse(raw); } catch { /* ignore */ }
        const rend = obj ? String(obj.rend) : '';
        const ver = obj ? String(obj.ver) : '';
        ok(rend && !/swiftshader/i.test(rend), `⑦ WebGL 渲染器不再是 SwiftShader（实际「${rend}」·旧无头软件渲染=一眼机器人）`);
        ok(!!ver && /webgl/i.test(ver), `⑧ 零回归：普通参数 VERSION 原样透传、真实非空（「${ver}」·证明只改了两个调试参数、真实渲染没被连累）`);
      }
    }

    console.log(`\n==== 内置浏览器指纹正常化·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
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
