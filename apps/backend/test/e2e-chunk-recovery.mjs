// 黑盒报告 OA-20260819-02（升级后旧标签页懒加载 chunk 404）·无头真跑验收（rule 7e）。
//
// 真实现场：构建产物全量内容哈希、升级包 /MIR 清掉旧 chunk——旧标签页打开设置动态 import 撞 404，
//   普通刷新一度救不回（index.html 被缓存仍指旧入口）。修法三件套，本脚本逐条真验：
//   ① index.html 响应头带 Cache-Control: no-store（普通刷新必拿新入口）；
//   ② 旧标签页点懒加载面板 → 不静默死掉：出温和提示「系统已更新，正在恢复…」+ 只自动重载一次；
//   ③ 重载后（新入口）面板真能打开；且绝不重载第二次（无循环）。
//
// 环境：隔离实例（临时数据根 + 空闲端口 + 静态令牌 + 假 provider 绕首启向导）；
//   OWLAGENT_FRONTEND_DIST 指向临时目录：先铺「旧版 dist」，旧标签页加载后就地换成「新版 dist」
//   （入口与 SettingsPanel 懒加载块一致改名——模拟升级后旧 chunk 被清）。绝不碰 8787 与 ~/.owlagent。
// 跑法：前端 dist 已构建 + 后端已 build，再 `node test/e2e-chunk-recovery.mjs`。
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, renameSync, writeFileSync as wfs } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { registerSmokeCleanup, waitKill } from './_smoke-teardown.mjs';
import { copyDirSync } from './_copy-dir.mjs';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const FRONTEND_DIST = path.resolve(BACKEND_ROOT, '../frontend/dist');

let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref(); srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, ms = 40000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/models/state'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}
function clearDir(dir) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); }

/** 造「新版 dist」：与旧版内容一致，但入口与 SettingsPanel 懒加载块**一致改名**（模拟升级：新 hash、旧 chunk 被清）。 */
function makeUpgradedDist(src, dst) {
  copyDirSync(src, dst, { recursive: true });
  const assets = path.join(dst, 'assets');
  const htmlPath = path.join(dst, 'index.html');
  let html = readFileSync(htmlPath, 'utf8');
  // ① 入口改名（index-XXXX.js → index-NEW2026.js），index.html 里的引用同步改
  const entryMatch = html.match(/assets\/(index-[^"]+\.js)/);
  if (!entryMatch) throw new Error('index.html 里没找到入口 js');
  const entryOld = entryMatch[1];
  const entryNew = 'index-NEW2026.js';
  renameSync(path.join(assets, entryOld), path.join(assets, entryNew));
  html = html.split(entryOld).join(entryNew);
  wfs(htmlPath, html, 'utf8');
  // ② 懒加载块改名（SettingsPanel-OLD.js → SettingsPanel-NEW2026.js）
  const chunkOld = readdirSync(assets).find((f) => /^SettingsPanel-.*\.js$/.test(f));
  if (!chunkOld) throw new Error('assets 里没找到 SettingsPanel 懒加载块');
  const chunkNew = 'SettingsPanel-NEW2026.js';
  renameSync(path.join(assets, chunkOld), path.join(assets, chunkNew));
  // ③ 全量一致改写：所有 js 里的旧文件名引用（含 vite 预加载依赖表里嵌的入口名）同步换成新名——
  //    漏一处就造出「新版内部互相引用旧文件」的假 404（真实重构建是所有哈希一起变、天然一致）。
  for (const f of readdirSync(assets).filter((f) => f.endsWith('.js'))) {
    const fp = path.join(assets, f);
    const c = readFileSync(fp, 'utf8');
    if (c.includes(chunkOld) || c.includes(entryOld)) wfs(fp, c.split(chunkOld).join(chunkNew).split(entryOld).join(entryNew), 'utf8');
  }
  return { entryNew, chunkNew };
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-chunk-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-chunk-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const serveDir = path.join(dataRoot, 'dist-serve'); // 后端实际托管的目录（就地被换＝模拟升级）
  const distNew = path.join(dataRoot, 'dist-new');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  // 旧版＝当前 dist 原样；新版＝入口与懒加载块一致改名
  copyDirSync(FRONTEND_DIST, serveDir, { recursive: true });
  const { chunkNew } = makeUpgradedDist(FRONTEND_DIST, distNew);

  const server = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '', OWLAGENT_AUTOSTART_MM: '0',
      OWLAGENT_FRONTEND_DIST: serveDir },
    stdio: 'ignore',
  });
  // 收尾走共用件（_smoke-teardown.mjs）：exit 兜底只按 pid 发信号、绝不碰 ChildProcess 句柄
  // （libuv 拆台时刻碰句柄＝uv 断言 0xC0000409，五支客户冒烟 9/05 栽过）；正常路径 waitKill 等真退出再删目录。
  registerSmokeCleanup(server, dataRoot);
  const teardown = async () => { await waitKill(server); try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ } };

  let browser;
  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); await teardown(); process.exit(2); }
    // 假 provider 绕首启向导（不真聊天，指一个不会真调的地址即可）
    await fetch(BASE + '/api/models/providers', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] }) });

    // ① index.html 必须 no-store
    const idx = await fetch(BASE + '/');
    const cc = idx.headers.get('cache-control') || '';
    ok(/no-store/.test(cc), `① index.html 响应头 Cache-Control 带 no-store（实际：${cc || '(无)'}）`);
    const spa = await fetch(BASE + '/some/spa/route');
    const cc2 = spa.headers.get('cache-control') || '';
    ok(/no-store/.test(cc2), `① SPA 回退（也是 index.html）同样 no-store（实际：${cc2 || '(无)'}）`);
    // 带 hash 的静态资产照旧可长缓存（不许被 no-store 误伤成不缓存）
    const assetName = readdirSync(path.join(serveDir, 'assets')).find((f) => f.endsWith('.css'));
    const ar = await fetch(BASE + '/assets/' + assetName);
    ok(ar.status === 200, '① 带 hash 的静态资产照常可拿到');

    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    let docLoads = 0; // 真·整页加载次数（document 级请求）：首次 1 + 恢复重载 1 = 2，再多就是循环
    page.on('response', (r) => { if (r.request().resourceType() === 'document') { docLoads++; console.log('  [doc#' + docLoads + ']', r.url(), 'cc=', r.headers()['cache-control']); } });
    page.on('response', (r) => { if (r.status() >= 400) console.log('  [http', r.status() + ']', r.url().slice(0, 110)); });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    page.on('console', (m) => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 160)); });
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, TOKEN);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(800); }
    await page.waitForSelector('.composer-input', { timeout: 20000 });

    // —— 就地升级：旧标签页不动，托管目录换成新版（旧懒加载块被清）——
    clearDir(serveDir);
    copyDirSync(distNew, serveDir, { recursive: true });
    console.log('  [iso] 已就地换新版 dist（旧 chunk 被清，新版懒加载块：' + chunkNew + '）');

    // ② 旧标签页打开设置→ 懒加载旧 chunk 404 → 温和提示 + 自动重载一次
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForSelector('#owl-chunk-recovery', { timeout: 20000 });
    const banner = await page.locator('#owl-chunk-recovery').textContent();
    ok((banner || '').includes('系统已更新'), `② 出温和提示（实际：${banner}）`);
    // 等自动重载发生（提示后 ~900ms reload）
    await page.waitForFunction(() => !document.getElementById('owl-chunk-recovery'), null, { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2500);
    ok(docLoads === 2, `② 只自动重载一次（整页加载次数=${docLoads}，首次 1 + 恢复 1）`);

    // ③ 重载后（新入口）面板真能打开；且之后绝不再自动重载
    if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(800); }
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForSelector('.settings-dialog[open] [data-entry=theme]', { timeout: 15000 });
    ok(true, '③ 恢复后「设置」面板真能打开（新版 chunk 正常加载）');
    await page.waitForTimeout(3000);
    ok(docLoads === 2, `③ 恢复后绝不再自动重载（整页加载次数仍=${docLoads}，无循环）`);
  } catch (e) {
    console.error('E2E 异常：', e);
    fail++; fails.push('异常中断：' + (e && e.message));
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    await teardown();
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fails.length) console.log('失败项：\n - ' + fails.join('\n - '));
  process.exit(fail ? 1 : 0);
}

main();
