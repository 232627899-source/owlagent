// 内置浏览器·「抓包自现」网络响应捕获 → 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验」）。
//
// 做的真事：抖音/快手这类站每次请求都带它自家脚本**现算的加密签名**，我们凑不出；但页面自己加载评论/列表时会**亲自发**
//   这些带签名的请求——manager 在 context 上挂一次 response 监听，只在旁边把页面自己**收到的响应体**悄悄接住（不重发、不破签名、
//   不改动响应），随后 capture_read 读回、从 JSON 里解析结构化数据。这一层比"页内注入 fetch 拦截"更稳：它在页面 JS 够不着的
//   Playwright 层，从第一条请求就能接、页面也无法把它解钩。
//
// 为什么单独有这一支、且不塞进 `npm test`：只有**真开一个浏览器、让一张真页面真的 fetch 一个接口**才验得到"响应被旁听接住"
//   （快测刻意不拉浏览器）。这里起一个本地 http 服务当"被抓的站"：首页脚本一加载就 fetch 自家 /api/leads 接口拿 JSON、还带
//   一张 .css 和一张 .png（用来验证**只接接口响应、绝不接样式/图片**）。直接 import 编译后的 dist/browser/manager.js（不是 tsx
//   跑源码），落实 7e。全程只连本地 127.0.0.1、绝不联网；隔离在系统临时目录里的专属 profile，绝不碰用户真实数据根。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-capture.mjs`（已封装成 `npm run e2e:browsercapture`，内部先 build）。
// 退出码：全过 0；有断言失败 1；浏览器起不来/环境异常 2（与其它 e2e 一致：环境问题不算功能失败）。
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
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

/** 起一个本地 http 服务当"被抓的站"：
 *  GET /               → HTML：一加载就 fetch('/api/leads?cursor=0') 拿 JSON；带 window.loadMore() 再 fetch cursor=1；含一张 .css 和一张 .png。
 *  GET /api/leads?cursor=N → application/json，body 里埋了独特公司名 + 11 位手机号（供断言"响应体真被接住"）。
 *  GET /s.css / /p.png → 样式 / 图片（用来验证 capture **绝不接**它们）。
 *  GET /favicon.ico    → 204（免噪声）。 */
function startSite() {
  const server = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u === '/' || u.startsWith('/?')) {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>captest</title>
<link rel="stylesheet" href="/s.css">
<script>
  window.__loaded = fetch('/api/leads?cursor=0').then(r=>r.json()).then(j=>{window.__b0=j;});
  window.loadMore = function(){ return fetch('/api/leads?cursor=1').then(r=>r.json()).then(j=>{window.__b1=j;}); };
</script></head>
<body><h1>抓包自现测试页</h1><img src="/p.png" width="8" height="8"><div id="list">loading…</div></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (u.startsWith('/api/leads')) {
      const cursor = /cursor=(\d+)/.exec(u)?.[1] || '0';
      const body = JSON.stringify({
        leads: [
          { company: `抓包测试科技(第${cursor}批)`, mobile: `1380000000${cursor}`, city: '深圳' },
          { company: `旁听样例有限公司(第${cursor}批)`, mobile: `1390000000${cursor}`, city: '广州' },
        ],
        cursor: Number(cursor),
        has_more: cursor === '0',
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }
    if (u === '/s.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end('body{font-family:sans-serif}');
      return;
    }
    if (u === '/p.png') {
      // 1×1 透明 PNG。
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(png);
      return;
    }
    if (u === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** 轮询等某条件成立（response.text() 是异步的，导航返回后还要给监听器一点时间把 body 收进缓冲）。 */
async function waitFor(fn, timeoutMs = 6000, stepMs = 150) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bcap-'));
  const appData = path.join(dataRoot, 'app');
  mkdirSync(appData, { recursive: true });

  const { server, port } = await startSite();
  const SITE = `http://127.0.0.1:${port}/`;
  const cleanup = () => {
    try { server.close(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  let mgr = null;
  try {
    const mod = await import(pathToFileURL(MANAGER_ENTRY).href);
    const BrowserManager = mod.BrowserManager;
    if (typeof BrowserManager !== 'function') { console.error('NO_BROWSER_MANAGER_EXPORT'); cleanup(); process.exit(2); }
    mgr = new BrowserManager(appData);

    console.log('\n【内置浏览器·抓包自现·真浏览器】把页面自己发的接口响应悄悄接住（不破签名·只旁听）');

    // 真开浏览器（系统 Edge → 回落 Chromium）。起不来算环境问题（exit 2），不算功能失败。
    try {
      await mgr.netCaptureStart('/api/leads'); // 先开抓包（只接 leads 接口）——务必在 navigate 之前，才接得到"一加载就发"的那条
      await mgr.navigate(SITE);
    } catch (e) {
      console.error('BROWSER_LAUNCH_FAILED', (e && e.message) ? e.message.split('\n')[0] : e);
      try { await mgr.close(); } catch { /* ignore */ }
      cleanup();
      process.exit(2);
    }

    // ①②③ 页面一加载就自己 fetch 的 /api/leads?cursor=0 响应，应被接住：body 里有我埋的公司名 + 手机号、HTTP 200、URL 含过滤子串。
    const got0 = await waitFor(async () => {
      const r = await mgr.netCaptureRead('/api/leads', 50);
      return (r.items || []).find((it) => (it.body || '').includes('抓包测试科技(第0批)')) ? r : null;
    });
    ok(!!got0, '① 接住了页面**自己发**的 /api/leads 接口响应（等到含「抓包测试科技(第0批)」的那条·抓包自现的核心）');
    if (got0) {
      const hit = got0.items.find((it) => (it.body || '').includes('抓包测试科技(第0批)'));
      ok(!!hit && (hit.body || '').includes('13800000000'), `② 响应体**完整**接住（含 11 位手机号 13800000000·body 长度 ${hit ? hit.body.length : 0}）`);
      ok(!!hit && hit.status === 200 && got0.items.every((it) => (it.url || '').includes('/api/leads')),
        `③ url_includes 过滤生效：只接含「/api/leads」的响应、状态 200（本轮接住 ${got0.items.length} 条、无一条越界）`);
    } else {
      ok(false, '② 响应体完整接住（前置未接到、跳过）');
      ok(false, '③ url_includes 过滤生效（前置未接到、跳过）');
    }

    // ④ 累积：让**页面自己**再发一次（cursor=1，等同点「加载更多」触发页面自有 fetch）→ 缓冲增长、第 1 批也在。
    await mgr.evalJs('(async()=>{ if(window.loadMore) await window.loadMore(); return "triggered"; })()');
    const got1 = await waitFor(async () => {
      const r = await mgr.netCaptureRead('/api/leads', 50);
      return (r.items || []).some((it) => (it.body || '').includes('抓包测试科技(第1批)')) ? r : null;
    });
    ok(!!got1 && got1.total >= 2, `④ 累积接住页面后续自发请求（第 1 批也在·共 ${got1 ? got1.total : 0} 条·边收边读不丢）`);

    // ⑤ 重新 start 会**清空**缓冲：新一轮开始、还没发新请求前，立即读应为空（证明 start 干净起步、不串上一轮）。
    await mgr.netCaptureStart(); // 这次不带过滤（接所有接口响应）
    const fresh = await mgr.netCaptureRead(undefined, 50);
    ok((fresh.items || []).length === 0 && fresh.total === 0, `⑤ 重新开始「抓包自现」清空了旧缓冲（立即读 = 0 条·实际 ${fresh.total}）`);

    // ⑥ 零噪声：无过滤时**也绝不接**样式/图片——reload 让页面重新加载（会请求 /api/leads + /s.css + /p.png），只应接到接口 JSON。
    await mgr.reload();
    const all = await waitFor(async () => {
      const r = await mgr.netCaptureRead(undefined, 50);
      return (r.items || []).some((it) => (it.body || '').includes('抓包测试科技')) ? r : null;
    });
    const hasLeads = !!all && all.items.some((it) => (it.url || '').includes('/api/leads'));
    const hasNoise = !!all && all.items.some((it) => /\.css(\?|$)/.test(it.url || '') || /\.png(\?|$)/.test(it.url || ''));
    ok(hasLeads && !hasNoise, `⑥ 零噪声：只接接口 JSON、绝不接样式/图片（接住 ${all ? all.items.length : 0} 条·无 .css/.png 混入）`);

    // ⑦ stop 返回缓冲条数、且停后不再新增：停止后触发一次新 fetch，条数不变（capOn=false 立即返回、真的停了）。
    const stopped = await mgr.netCaptureStop();
    const totalAtStop = stopped.total;
    await mgr.evalJs('(async()=>{ await fetch("/api/leads?cursor=9").catch(()=>{}); return "after-stop"; })()');
    await new Promise((r) => setTimeout(r, 600));
    const afterStop = await mgr.netCaptureRead(undefined, 50);
    ok(typeof totalAtStop === 'number' && afterStop.total === totalAtStop && afterStop.on === false,
      `⑦ stop 真停：返回条数 ${totalAtStop}、停止后再发请求也不再新增（停后 ${afterStop.total} 条·on=${afterStop.on}）`);

    console.log(`\n==== 内置浏览器抓包自现·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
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
