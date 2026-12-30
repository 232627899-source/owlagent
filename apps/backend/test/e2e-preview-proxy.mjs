// 剪辑器「预览轻量代理」真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：regression.test.ts 只验缓存路径/新鲜度纯函数 + 源码接线正则——**绕过了真正的 dist 产物、HTTP 栈、
//   以及后台真转码**。只有真 spawn dist、真传一条 ffmpeg 造出来的视频、真打 GET/POST，才验得到
//   「缓存没好 302 放原片绝不等待 → 后台真转出 720p H.264 → 转好后再 GET 真发轻量片（带 Range 拖放秒定位）」整条链。
//
// 断言口径（hermetic·不配大模型·不联网·ffmpeg 用包内或可选组件里那把；静态令牌＝管理员）：
//   ① 无令牌 GET /preview-proxy 与 POST /preview-proxy/prepare → 全 401（路由真进 dist 且守卫）。
//   ② 带令牌 GET ?src=外部地址/越界地址 → 400（只认同源媒体·防穿越）。
//   ③ 真造一条 2 秒 webm 传进「我的录像」→ GET 代理 → 302 到原片（缓存还没好·第一次绝不等待）+ 顺手起后台转码。
//   ④ POST prepare → 200 JSON（ready 字段如实）。
//   ⑤ ★轮询 GET 代理直到 200：Content-Type=video/mp4 且字节数 >0（后台真转出了轻量片）——Range 请求 bytes=0- → 206（拖放秒定位）。
//   ⑥ 轻量片落盘在媒体根 .preview-cache 隐藏夹（绝不混进「我的录像」列表）。
//   ⑦ 非视频（png）走代理 → 302 直通原片（不转）。
//   ⑧ GET 列表 → 录像列表里只有原片一条（缓存绝不污染列表）。
//
// 跑法：先 `npm run build`，再 `node test/e2e-preview-proxy.mjs`。退出码：全过 0；有失败 1；起服务/环境异常 2。
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
// 造片和后台转码沿用同一查找顺序，包括显式位置、随包组件和系统 PATH。
const FFMPEG = (await import(pathToFileURL(path.join(BACKEND_ROOT, 'dist', 'media', 'tool-paths.js')).href)).ffmpegPath();

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitReady(base, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(base + '/api/models/providers');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  try {
    execFileSync(FFMPEG, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
  } catch (error) {
    console.error('NO_FFMPEG', FFMPEG, '无法运行 ffmpeg，请检查可选组件或 OWLAGENT_FFMPEG_BIN。', error.message);
    process.exitCode = 2;
    return;
  }
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-pp-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-pp-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_AUTOSTART_MM: '0', // 本地大模型不自动拉起（本测不用）
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  const finish = (code) => {
    const done = () => {
      try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      process.exitCode = code;
    };
    if (childExited) { done(); return; }
    child.once('exit', done);
    try { child.kill(); } catch { done(); }
  };

  try {
    const ready = await waitReady(BASE);
    if (!ready) { console.error('SERVER_NOT_READY'); finish(2); return; }

    const auth = { Authorization: `Bearer ${TOKEN}` };
    console.log('\n【剪辑器·预览轻量代理·真 HTTP 端到端】401 守卫 + 防穿越 + 302 不等待 + 后台真转码 + Range + 不污染录像列表（不联网）');

    // ① 无令牌：GET 在本地模式照 /api/media 同口径**不拦**（<video> 无从带令牌·单机可信）——坏地址落到 400 而非 401；
    //    POST prepare 是 fetch 专用（前端带令牌），无令牌仍须 401。
    {
      const g = await fetch(BASE + '/api/studio/preview-proxy?src=/api/media/x/y/z.webm');
      ok(g.status === 400, `① 无令牌 GET /preview-proxy（本地模式）→ 不拦·坏地址 400（<video> 带不了令牌·401 会黑屏·实际 ${g.status}）`);
      const p = await fetch(BASE + '/api/studio/preview-proxy/prepare', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(p.status === 401, `① 无令牌 POST /preview-proxy/prepare → 401（fetch 专用·实际 ${p.status}）`);
    }

    // ② 越界/外部地址 → 400（只认同源媒体·防穿越）
    {
      const g = await fetch(BASE + '/api/studio/preview-proxy?src=' + encodeURIComponent('https://evil.example.com/x.webm'), { headers: auth });
      ok(g.status === 400, `② 外部地址 → 400 防穿越（实际 ${g.status}）`);
      const g2 = await fetch(BASE + '/api/studio/preview-proxy?src=' + encodeURIComponent('/api/media/../../etc/passwd.webm'), { headers: auth });
      ok(g2.status === 400, `② 越界地址 → 400 防穿越（实际 ${g2.status}）`);
    }

    // ③ 真造一条 2 秒 webm 传进「我的录像」→ GET 代理（**不带令牌·与 <video> 元素行为一模一样**）→ 302 到原片（缓存没好·绝不等待）
    const srcWebm = path.join(dataRoot, 'src.webm');
    execFileSync(FFMPEG, ['-y', '-f', 'lavfi', '-i', 'color=c=0x224488:size=640x360:duration=2:rate=24', '-pix_fmt', 'yuv420p', srcWebm], { stdio: 'ignore', windowsHide: true });
    const up = await fetch(BASE + '/api/studio/recordings?name=' + encodeURIComponent('代理测试') + '&ext=webm', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...auth }, body: new Uint8Array(await import('node:fs').then((m) => m.readFileSync(srcWebm))),
    });
    const upJ = await up.json();
    const recUrl = upJ.url || '';
    ok(up.status === 200 && /^\/api\/media\/[^/]+\/recordings\/[^/]+\.webm$/.test(recUrl), `③ 真 webm 传进录像库（实际 ${up.status}·${recUrl}）`);
    {
      const g = await fetch(BASE + '/api/studio/preview-proxy?src=' + encodeURIComponent(recUrl), { redirect: 'manual' });
      const loc = g.headers.get('location') || '';
      ok(g.status === 302 && loc === recUrl, `③ 缓存没好 → 无令牌（<video> 同款）302 放原片绝不等待（实际 ${g.status}·location=${loc}）`);
    }

    // ④ POST prepare → 200 JSON 带 ready 字段
    {
      const p = await fetch(BASE + '/api/studio/preview-proxy/prepare', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify({ src: recUrl }) });
      const j = await p.json().catch(() => null);
      ok(p.status === 200 && j && typeof j.ready === 'boolean', `④ prepare → 200 JSON 带 ready（实际 ${p.status}·${JSON.stringify(j)}）`);
    }

    // ⑤ ★轮询 GET（无令牌·<video> 同款）直到 200：后台真转出 720p H.264 轻量片（2 秒片几秒就该转好·给足 60s 兜底）；Range → 206
    {
      let served = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 60000) {
        const g = await fetch(BASE + '/api/studio/preview-proxy?src=' + encodeURIComponent(recUrl), { redirect: 'manual' });
        if (g.status === 200) { served = g; break; }
        await new Promise((r) => setTimeout(r, 500));
      }
      ok(!!served, `⑤ ★后台真转出轻量片后无令牌 GET → 200（60s 内·${served ? '已成' : '超时未成'}）`);
      if (served) {
        const ct = served.headers.get('content-type') || '';
        const buf = await served.arrayBuffer();
        ok(/video\/mp4/.test(ct) && buf.byteLength > 0, `⑤ 轻量片＝video/mp4 且非空（实际 ${ct}·${buf.byteLength}B）`);
        const rg = await fetch(BASE + '/api/studio/preview-proxy?src=' + encodeURIComponent(recUrl), { headers: { Range: 'bytes=0-99' } });
        ok(rg.status === 206, `⑤ Range 请求（无令牌）→ 206（拖放秒定位·实际 ${rg.status}）`);
      }
    }

    // ⑥ 轻量片落在媒体根 .preview-cache 隐藏夹
    {
      // 媒体根＝OWLAGENT_FILES_ROOT 缺省 <appData>/files（与 MediaStore 同口径）
      const cacheDir = path.join(appData, 'files', '.preview-cache');
      const files = existsSync(cacheDir) ? readdirSync(cacheDir).filter((f) => f.endsWith('.mp4')) : [];
      ok(files.length >= 1, `⑥ 轻量片落 .preview-cache 隐藏夹（实际 ${files.length} 个 mp4）`);
    }

    // ⑦ 非视频（png）走代理 → 302 直通原片（不转）
    {
      const up2 = await fetch(BASE + '/api/studio/materials?mime=' + encodeURIComponent('image/png'), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...auth }, body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
      });
      const j2 = await up2.json().catch(() => null);
      const pngUrl = (j2 && j2.url) || '';
      if (up2.status === 200 && pngUrl) {
        const g = await fetch(BASE + '/api/studio/preview-proxy?src=' + encodeURIComponent(pngUrl), { redirect: 'manual' });
        ok(g.status === 302 && (g.headers.get('location') || '') === pngUrl, `⑦ 非视频 → 302 直通原片不转（无令牌·实际 ${g.status}）`);
      } else {
        ok(false, `⑦ 上传 png 素材失败（实际 ${up2.status}）`);
      }
    }

    // ⑧ 「我的录像」列表仍只有原片一条（缓存绝不污染列表）
    {
      const r = await fetch(BASE + '/api/studio/recordings', { headers: auth });
      const j = await r.json().catch(() => null);
      const list = (j && j.recordings) || [];
      ok(r.status === 200 && list.length === 1 && list[0].url === recUrl, `⑧ 录像列表仍只原片一条·缓存不污染（实际 ${list.length} 条）`);
    }

    console.log(`\n==== 剪辑器·预览轻量代理·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    finish(fail ? 1 : 0);
  } catch (e) {
    console.error('PREVIEW_PROXY_E2E_ERROR', e);
    finish(2);
  }
}

main();
