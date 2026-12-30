// 内置浏览器·「分段人手节奏滚动」（#503）→ 真浏览器端到端自检（rule 7e「build→跑编译后的 dist 代码→真开浏览器·真验」）。
//
// 做的真事：无限滚动列表（抖音 / 企业名录 / 动态）靠 scroll 事件 / IntersectionObserver 触发「加载更多」。旧 scrollBy 是**一记大跳**，
//   常被视口裁在**当前这一屏**的底部、只触发一批就到头；新 scrollBy **分几段、每段之间留一小会儿**滚——页面边滚边把新内容补进来，
//   后面的段就能滚进新长出来的区域、在**一次 scroll 里连着触发好几批**。这正是「抓包自现」要的：页面自己多发几拨已签名请求、我们多接几拨。
//   分段 + 微抖动也更像真人手滚、少被强反自动化站点盯上。
//
// 为什么单独有这一支、且不塞进 `npm test`：只有**真开一个浏览器、让一张真页面真的边滚边懒加载**才验得到「分段滚比大跳多触发几批」
//   （快测刻意不拉浏览器）。这里起一个本地 http 站当「被抓的无限滚动站」：一滚到底就长高一截 + fetch 自家 /api/more 接口（当作页面自发的
//   已签名请求，供「抓包自现」旁听）。直接 import 编译后的 dist/browser/manager.js（不是 tsx 跑源码），落实 7e。全程只连本地 127.0.0.1、
//   绝不联网；隔离在系统临时目录里的专属 profile，绝不碰用户真实数据根。
//
// 核心断言＝A/B 对照：同一张页、从顶端出发，**单次大跳 wheel(0,BIG)** 只触发 1 批；**分段 scrollBy(BIG)** 触发**更多**批（骑着长高的页面连着触发）。
//
// 跑法：先 `npm run build`，再 `node test/e2e-browser-scroll.mjs`（已封装成 `npm run e2e:browserscroll`，内部先 build）。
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

/** 起一个本地 http 服务当「被抓的无限滚动站」：
 *  GET /               → HTML：初始只比一屏高一点点；每次滚到接近底部就**同步长高一截**（下一段便能滚进新区域接着触发）
 *                        并 fetch('/api/more?page=N')（当作页面自发的已签名请求）；window.__se 记滚动事件数、window.__pages 记触发批数。
 *  GET /api/more?page=N → application/json，body 里埋独特标记「滚动自现第N页」（供「抓包自现」接住后数清连着触发了几批）。
 *  GET /favicon.ico    → 204（免噪声）。 */
function startSite() {
  const server = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u === '/' || u.startsWith('/?')) {
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>scrolltest</title></head>
<body style="margin:0">
<div id="log">page-0</div>
<div id="sink" style="height:1400px;background:linear-gradient(#fff,#eee)"></div>
<script>
  window.__se = 0;      // 滚动事件计数（验「一次滚动连着触发好几批懒加载」——页面视角的效果）
  window.__we = 0;      // **滚轮事件**计数：我们每发一段就是一次 wheel，所以它＝「分段了几段」的直接凭据
  window.addEventListener('wheel', function(){ window.__we++; }, { passive: true });
  window.__pages = 0;   // 触发「加载更多」的批数（验「一次滚动连着触发好几批」）
  function maybeLoad(){
    if (window.__pages >= 30) return;
    var nearBottom = (window.innerHeight + window.scrollY) >= (document.body.scrollHeight - 150);
    if (!nearBottom) return;                 // 长高一截后 nearBottom 立即变 false → 每「滚到底」只触发一批、不重复
    var p = ++window.__pages;
    document.getElementById('sink').style.height = (1400 + p*1400) + 'px'; // 同步长高（+1400 > 一屏），把底部推远
    document.getElementById('log').textContent = 'page-' + p;
    fetch('/api/more?page=' + p).catch(function(){});  // 页面**自己**发的请求——供「抓包自现」旁听
  }
  window.addEventListener('scroll', function(){ window.__se++; maybeLoad(); }, { passive: true });
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (u.startsWith('/api/more')) {
      const page = /page=(\d+)/.exec(u)?.[1] || '0';
      const body = JSON.stringify({
        page: Number(page),
        marker: `滚动自现第${page}页`,
        leads: [{ company: `第${page}批科技`, mobile: `1380000${page.padStart(4, '0')}` }],
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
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

/** 轮询等某条件成立（response.text() 是异步的，滚动触发的 fetch 返回后还要给监听器一点时间把 body 收进缓冲）。 */
async function waitFor(fn, timeoutMs = 5000, stepMs = 120) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** 数一轮里「抓包自现」到底接住了几个**不同批次**（第N页），返回 Set<number>。 */
function distinctPages(items) {
  const s = new Set();
  for (const it of items || []) {
    const m = /滚动自现第(\d+)页/.exec(it.body || '');
    if (m) s.add(Number(m[1]));
  }
  return s;
}

async function main() {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-bscroll-'));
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

    console.log('\n【内置浏览器·分段人手节奏滚动·真浏览器】一次滚动连着触发多批懒加载（骑着长高的页面·比一记大跳多接几拨）');

    // 真开浏览器（系统 Edge → 回落 Chromium）。起不来算环境问题（exit 2），不算功能失败。
    try {
      await mgr.navigate(SITE);
    } catch (e) {
      console.error('BROWSER_LAUNCH_FAILED', (e && e.message) ? e.message.split('\n')[0] : e);
      try { await mgr.close(); } catch { /* ignore */ }
      cleanup();
      process.exit(2);
    }

    const BIG = 5000;

    // ——【对照组·单次大跳】导航复位回顶 → 开抓包 → 一记 wheel(0,BIG)（旧行为）→ 只该触发 1 批。
    await mgr.navigate(SITE); // 用**全新导航**（而非 reload）复位：新文档 scrollY=0、计数器清零、绝不触发 reload 的「滚动位置还原」污染起点
    await mgr.netCaptureStart('/api/more'); // 清空旧缓冲、只接 /api/more
    await mgr.wheel(0, BIG);                 // 单次大跳（manager.wheel＝一记原始 wheel，等于旧 scrollBy 的效果）
    const ctrl = await waitFor(async () => {
      const r = await mgr.netCaptureRead('/api/more', 50);
      return (r.items || []).length ? r : null;
    });
    const ctrlPages = distinctPages(ctrl && ctrl.items);
    ok(ctrlPages.size >= 1, `① 对照：单次大跳至少触发 1 批懒加载（接住 ${ctrlPages.size} 批·证明测试页懒加载确实在工作）`);

    // ——【实验组·分段滚】导航复位回顶 → 开抓包 → 一次 scrollBy(BIG)（新行为·分段带节奏）→ 应触发**更多**批。
    await mgr.navigate(SITE); // 用**全新导航**（而非 reload）复位：新文档 scrollY=0、计数器清零、绝不触发 reload 的「滚动位置还原」污染起点
    await mgr.netCaptureStart('/api/more'); // 重新开始（清空）
    await mgr.scrollBy(BIG);                  // 分段人手节奏滚动（骑着长高的页面连着触发）
    const tBigRet = Date.now();
    const yBigRet = Number(await mgr.evalJs('window.scrollY').then((r) => r.result).catch(() => '-1'));
    const step = await waitFor(async () => {
      const r = await mgr.netCaptureRead('/api/more', 50);
      const d = distinctPages(r.items);
      return d.size > ctrlPages.size ? r : null; // 等到确实比对照组多，再收（给异步 fetch 收进缓冲的时间）
    }, 6000);
    const stepPages = distinctPages(step && step.items);
    ok(stepPages.size > ctrlPages.size,
      `② 核心：分段滚动比单次大跳**多触发**懒加载（分段 ${stepPages.size} 批 > 大跳 ${ctrlPages.size} 批·一次滚动连着触发好几批）`);
    ok(stepPages.size >= 2, `③ 分段滚动一次就接住了多批页面自发请求（共 ${stepPages.size} 批·抓包自现的产出随之翻几倍）`);

    // ④ 分段的实锤：一次大 scrollBy 发了**多记滚轮**（不是一记大跳）。
    //   量 wheel 而不是量 scroll：我们每分一段就发一次 wheel，wheel 数＝分了几段，是**我们自己的行为**；
    //   而 scroll 事件是浏览器把一记 wheel 摊成平滑动画后发的，条数由机器忙闲决定，量它就是在量噪声（见 ⑥）。
    const we = Number(await mgr.evalJs('window.__we').then((r) => r.result).catch(() => '0')) || 0;
    const se = Number(await mgr.evalJs('window.__se').then((r) => r.result).catch(() => '0')) || 0;
    ok(we >= 3, `④ 确是「分段滚」：一次 scrollBy 发了 ${we} 记滚轮（匀速大跳只有 1 记；页面侧共收到 ${se} 次滚动事件）`);

    // ④b 返回即落定（scrollBy 的契约：返回时这一轮滚动已经滚完）。2026-09-15 实证：滚轮顶到当时的页底、页面随即长高时，浏览器会停顿约
    //   0.2 秒再把余下那截补滚完；旧判停「scrollY 连续两拍不变」在停顿里就交了——返回后页面还自己再滚约 900px，残余还会被带进紧接着打开的
    //   下一张页面，⑤ 的小滚 300 因此偶发滚出 465~550。这里从返回那一刻起等足 0.8 秒再读：返回之后页面不该再自己动。
    const settleWait = 800 - (Date.now() - tBigRet);
    if (settleWait > 0) await new Promise((r) => setTimeout(r, settleWait));
    const yBigLater = Number(await mgr.evalJs('window.scrollY').then((r) => r.result).catch(() => '-2'));
    ok(yBigLater === yBigRet, `④b 返回即落定：scrollBy 返回时 scrollY=${yBigRet}，0.8 秒后仍是 ${yBigLater}（返回之后页面不再自己补滚）`);

    // ⑤ 零回归·小滚动一次到位：不足一段（≤500）直接一记 wheel、位移就是 dy，且不该细分成多段。
    await mgr.navigate(SITE); // 用**全新导航**（而非 reload）复位：新文档 scrollY=0、计数器清零、绝不触发 reload 的「滚动位置还原」污染起点
    await mgr.scrollBy(300);
    const y1 = Number(await mgr.evalJs('window.scrollY').then((r) => r.result).catch(() => '0')) || 0;
    const we1 = Number(await mgr.evalJs('window.__we').then((r) => r.result).catch(() => '0')) || 0;
    const se1 = Number(await mgr.evalJs('window.__se').then((r) => r.result).catch(() => '0')) || 0;
    ok(y1 >= 200 && y1 <= 400, `⑤ 零回归·小滚动一次到位：scrollBy(300) 后 scrollY≈300（实际 ${y1}）`);
    // ⑥ 原来量的是页面收到几次 scroll 事件（曾写死 ≤2）——那是**浏览器**把一记 wheel 摊成平滑滚动后的产物：
    //   机器空闲时合并成 1 次、并行门禁下两路同跑时能摊成 22 次，于是把「机器忙」判成「产品瞎细分」
    //   （2026-09-06 实测：单跑 7/0 且此处为 1 次，门禁下同一支报 22 次）。
    //   现在量我们自己发了几记滚轮：≤500px 那条路只发 1 记，真被人改成分段就会变成多记，当场红。
    ok(we1 === 1, `⑥ 小滚动不瞎细分：只发了 ${we1} 记滚轮（≤500px 走一次到位那条；页面侧收到 ${se1} 次滚动事件，条数由浏览器合并策略决定、不作判据）`);

    // ⑦ 方向正确：负 dy 往上滚（先滚到较下方，再 scrollBy(-N) 应减小 scrollY）。
    await mgr.scrollBy(1200);
    const yDown = Number(await mgr.evalJs('window.scrollY').then((r) => r.result).catch(() => '0')) || 0;
    await mgr.scrollBy(-800);
    const yUp = Number(await mgr.evalJs('window.scrollY').then((r) => r.result).catch(() => '0')) || 0;
    ok(yUp < yDown, `⑦ 方向正确：负 dy 往上滚（下滚到 ${yDown} → 上滚回 ${yUp}）`);

    console.log(`\n==== 内置浏览器分段滚动·真浏览器E2E：${pass} 通过 / ${fail} 失败 ====`);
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
