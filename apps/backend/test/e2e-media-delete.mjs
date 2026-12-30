// 我的交付物「批量删除」+ 对话删除清文件（用户②）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：删除是**破坏性**动作，必须证到「路由真注册进 dist、401 守卫、缺 urls→400、
//   删自己的文件真从磁盘消失（GET 前 200 / 删后 404）、幂等、越权 URL 进 failed 不误删」。
//   这些只有真 spawn dist、真上传一份文件、再真删、再真 GET 才验得到——npm test 的单元测跑的是 TS 源码、
//   不产 dist、也不过 HTTP 守卫链（破「加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404」陷阱）。
//
// 跑法：先 `npm run build`，再 `node test/e2e-media-delete.mjs`（已封装成 `npm run e2e:media`，内部会先 build）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根（全程隔离在系统临时目录）。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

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
      const r = await fetch(base + '/api/chat/conversations');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-del-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-del-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8'); // 静态令牌（本地模式鉴权链认它）

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  // 收摊：先**等子进程真正退出**再让父进程结束——否则 Windows 下 libuv 在子进程句柄关闭中途被父进程强杀，
  //   会触发 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` 断言崩溃（测试全过却以非零码退出，误报失败）。
  const teardown = () => new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve();
    };
    if (childExited) { done(); return; }
    child.once('exit', done);
    setTimeout(done, 3000); // 兜底：3s 内没退也别卡死
    try { child.kill(); } catch { done(); }
  });

  try {
    const ready = await waitReady(BASE);
    if (!ready) { console.error('SERVER_NOT_READY'); await teardown(); process.exit(2); }

    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      const ct = r.headers.get('content-type') || '';
      let j = null; if (ct.includes('application/json')) { try { j = await r.json(); } catch { /* 非 JSON */ } }
      return { status: r.status, j, ct };
    };

    console.log('\n【我的交付物·删除 / 对话删清文件】真 HTTP 契约');
    {
      const noTok = await fetch(BASE + '/api/media/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [] }) });
      ok(noTok.status === 401, `① 无令牌 POST /api/media/delete → 401（路由已注册进 dist 且守卫·非 404·破"旧 dist 没路由"陷阱·实际 ${noTok.status}）`);

      const noUrls = await api('POST', '/api/media/delete', {});
      ok(noUrls.status === 400, `② 带令牌但没给 urls → 400（真走到处理逻辑·实际 ${noUrls.status}）`);

      // 真上传一份图片（≥1024 字节过空图门槛）→ 拿到真实同源 URL、磁盘上真有这份文件
      const bytes = Buffer.alloc(2048, 7).toString('base64');
      const up = await api('POST', '/api/media/upload', { dataUrl: `data:image/png;base64,${bytes}` });
      const url = up.j && up.j.url;
      ok(up.status === 200 && typeof url === 'string' && /^\/api\/media\/[^/]+\/images\/.+\.png$/.test(url), `③ 先上传一份真图片拿到同源 URL（实际 ${up.status} ${url || ''}）`);

      // 删前 GET → 200（文件真在）
      const before = await fetch(BASE + url);
      ok(before.status === 200, `④ 删除前 GET 该文件 → 200（磁盘上真有·实际 ${before.status}）`);

      // 越权 URL：把用户段换成一个必不相同的段 → deleteByUrl ok:false → 进 failed，绝不误删别处
      const seg = url.split('/')[3]; // /api/media/<seg>/images/<file>
      const alienUrl = url.replace(`/${seg}/`, `/${seg}-not-me/`);
      const del = await api('POST', '/api/media/delete', { urls: [url, alienUrl, '/etc/passwd'] });
      ok(del.status === 200 && del.j && del.j.ok === true, `⑤ 删自己的 + 越权 + 非媒体 URL 混着删 → 200 ok（实际 ${del.status}）`);
      ok(del.j && del.j.deleted === 1, `⑥ 只删掉自己那 1 份（deleted=1·实际 ${del.j && del.j.deleted}）`);
      ok(del.j && Array.isArray(del.j.failed) && del.j.failed.includes(alienUrl) && del.j.failed.includes('/etc/passwd'), `⑦ 越权/非法 URL 落进 failed、绝不误删别处（实际 ${JSON.stringify(del.j && del.j.failed)}）`);

      // 删后 GET → 404（文件真从磁盘消失，不留长期占盘）
      const after = await fetch(BASE + url);
      ok(after.status === 404, `⑧ ★删除后 GET 该文件 → 404（文件真从磁盘消失·实际 ${after.status}）`);

      // 幂等：再删一次已不在的 → 200 ok、deleted=0（绝不报错）
      const again = await api('POST', '/api/media/delete', { urls: [url] });
      ok(again.status === 200 && again.j && again.j.ok === true && again.j.deleted === 0, `⑨ 再删已不在的文件 → 幂等 200 ok/deleted=0（实际 ${again.status} deleted=${again.j && again.j.deleted}）`);
    }

    console.log(`\n==== 交付物删除·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    await teardown();
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    // 设退出码后让事件循环自然排空（子进程已确认退出）——不硬调 process.exit()，避免 Windows libuv 句柄关闭中途被强杀的断言崩溃。
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    await teardown();
    process.exitCode = 2;
  }
}

main();
