// 录屏创作「我的录像」库（POST 存 / GET 列 / DELETE 删）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：regression.test.ts 里的录像端点测试是源码正则门禁 + 直调 handler——**绕过了真正的 dist 产物、
//   HTTP 栈、以及媒体下载安全闸(guard.ts SERVABLE_CATEGORIES)**。「recordings 这个新类目到底有没有被 guard 放行对外托管、
//   POST 落盘的那份录像 GET 得回来吗、DELETE 后真从磁盘消失吗」这些只有真 spawn dist、真上传字节、真 GET、真删才验得到。
//   血泪：加了 recordings 类目只跑 npm test 没 build→旧 dist 没这类目→真机存了却 404 打不开（第三道白名单静默拦下）。
//
// 断言口径（全程 hermetic·不配任何大模型·绝不 spawn 引擎·绝不联网·秒回；静态令牌＝管理员身份）：
//   ① 无令牌 POST/GET/DELETE /api/studio/recordings → 全 401（三条路由真进 dist 且守卫·破"旧 dist 没路由→404"陷阱）。
//   ② 带令牌 GET → 200 且 recordings 为空、folder 是一个以 recordings 结尾的真实磁盘路径（告诉用户录像存哪）。
//   ③ POST 空录像体 → 400 提「录像数据」（发生在落盘 0 字节被清掉后·绝不在库里留空壳）。
//   ④ POST 真字节(?name=演示&ext=webm) → 200 且回 {url:/api/media/<seg>/recordings/<uuid>.webm, name:演示.webm, bytes}。
//   ⑤ ★GET 那个同源 url → 200：证 guard.ts 把 recordings 类目放行对外托管 + express.static 真发文件 + 磁盘上真有。
//   ⑥ GET /api/studio/recordings → 200 且列出刚存这段（url/name/bytes>0/savedAt>0 都对得上）。
//   ⑦ DELETE ?url= → 200 {ok:true, deleted:true}；⑧ ★再 GET 那个 url → 404（文件真从磁盘消失·不留占盘）。
//   ⑨ GET 列表 → 又空了；⑩ DELETE 不带 url → 400 提「删除的录像地址」（缺参诚实拦）。
//
// 跑法：先 `npm run build`，再 `node test/e2e-studio-recordings.mjs`。退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根。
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
      const r = await fetch(base + '/api/models/providers');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rec-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rec-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8'); // 静态令牌（本地模式鉴权链认它＝管理员）

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '', // 本地模式：静态令牌生效
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  // 清场用「设 process.exitCode + 等子进程真退出后再删临时根」而非 process.exit()——
  //   Windows 上 child.kill() 紧跟 process.exit() 会撞 libuv「关闭中的句柄又被关」断言(abort)，误判失败。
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

    const jget = async (p) => {
      const r = await fetch(BASE + p, { headers: { Authorization: `Bearer ${TOKEN}` } });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    console.log('\n【录屏创作·我的录像库·真 HTTP 端到端】路由在 dist + 401 守卫 + 存/列/删/托管全链（不 spawn·不联网）');

    // ① 无令牌打三条路由 → 全 401（证路由真进 dist 且守卫）
    {
      const noPost = await fetch(BASE + '/api/studio/recordings', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(8) });
      ok(noPost.status === 401, `① 无令牌 POST /api/studio/recordings → 401（路由已进 dist 且守卫·非 404·实际 ${noPost.status}）`);
      const noGet = await fetch(BASE + '/api/studio/recordings');
      ok(noGet.status === 401, `① 无令牌 GET /api/studio/recordings → 401（实际 ${noGet.status}）`);
      const noDel = await fetch(BASE + '/api/studio/recordings?url=/x', { method: 'DELETE' });
      ok(noDel.status === 401, `① 无令牌 DELETE /api/studio/recordings → 401（实际 ${noDel.status}）`);
    }

    // ② 带令牌 GET → 200、空列表、folder 以 recordings 结尾（真实磁盘路径·告诉用户录像存哪）
    {
      const r = await jget('/api/studio/recordings');
      const okShape = r.status === 200 && r.j && Array.isArray(r.j.recordings) && r.j.recordings.length === 0 && typeof r.j.folder === 'string' && /recordings$/.test(r.j.folder.replace(/[\\/]+$/, ''));
      ok(okShape, `② 带令牌 GET → 200 空列表 + folder 以 recordings 结尾（实际 ${r.status}·folder=${r.j && r.j.folder}）`);
    }

    // ③ POST 空录像体 → 400 提「录像数据」（0 字节空壳被清掉·绝不留垃圾）
    {
      const r = await fetch(BASE + '/api/studio/recordings', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` }, body: new Uint8Array(0) });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据/.test(j?.error || ''), `③ POST 空录像体 → 400 提「录像数据」（不留空壳·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ④ POST 真字节(?name=演示&ext=webm) → 200 + {url 命中 recordings 类目, name=演示.webm, bytes}
    let recUrl = '';
    {
      const body = new Uint8Array(4096).fill(0x1a); // 任意字节即可（存储只流式落盘·不校验内容）
      const r = await fetch(BASE + `/api/studio/recordings?name=${encodeURIComponent('演示')}&ext=webm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body,
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      recUrl = (j && j.url) || '';
      const urlOk = typeof recUrl === 'string' && /^\/api\/media\/[^/]+\/recordings\/[^/]+\.webm$/.test(recUrl);
      ok(r.status === 200 && urlOk, `④ POST 真录像 → 200 且 url 落进 recordings 类目（实际 ${r.status}·${recUrl}）`);
      ok(j && j.name === '演示.webm', `④ 显示名用前端传的人话名 演示.webm（实际 ${j && j.name}）`);
      ok(j && j.bytes === 4096, `④ bytes 如实回 4096（实际 ${j && j.bytes}）`);
    }

    // ⑤ ★GET 那个同源 url → 200：证 guard 放行 recordings 类目对外托管 + express.static 真发 + 磁盘上真有
    {
      const r = await fetch(BASE + recUrl);
      ok(r.status === 200, `⑤ ★GET 录像同源 url → 200（guard 放行 recordings + 静态托管 + 磁盘真有·实际 ${r.status}）`);
    }

    // ⑥ GET 列表 → 200 且列出刚存这段（url/name/bytes/savedAt 全对得上）
    {
      const r = await jget('/api/studio/recordings');
      const list = (r.j && r.j.recordings) || [];
      const item = list.find((x) => x.url === recUrl);
      ok(r.status === 200 && list.length === 1 && item, `⑥ GET 列表 → 200 且列出刚存这段（实际 ${r.status}·条数 ${list.length}）`);
      ok(item && item.name === '演示.webm' && item.bytes === 4096 && item.savedAt > 0, `⑥ 列表项 name/bytes/savedAt 都对（实际 name=${item && item.name}·bytes=${item && item.bytes}·savedAt=${item && item.savedAt}）`);
    }

    // ⑦ DELETE ?url= → 200 {ok:true, deleted:true}
    {
      const r = await fetch(BASE + `/api/studio/recordings?url=${encodeURIComponent(recUrl)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 200 && j && j.ok === true && j.deleted === true, `⑦ DELETE 自己的录像 → 200 ok/deleted=true（实际 ${r.status}·${JSON.stringify(j)}）`);
    }

    // ⑧ ★再 GET 那个 url → 404（文件真从磁盘消失·不留占盘）
    {
      const r = await fetch(BASE + recUrl);
      ok(r.status === 404, `⑧ ★删除后 GET 录像 url → 404（文件真从磁盘消失·实际 ${r.status}）`);
    }

    // ⑨ GET 列表 → 又空了
    {
      const r = await jget('/api/studio/recordings');
      ok(r.status === 200 && r.j && Array.isArray(r.j.recordings) && r.j.recordings.length === 0, `⑨ 删后 GET 列表 → 又空了（实际 ${r.status}·条数 ${r.j && r.j.recordings && r.j.recordings.length}）`);
    }

    // ⑩ DELETE 不带 url → 400（缺参诚实拦）
    {
      const r = await fetch(BASE + '/api/studio/recordings', { method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /删除的录像地址|地址/.test(j?.error || ''), `⑩ DELETE 不带 url → 400 提「删除的录像地址」（实际 ${r.status}·${j?.error || ''}）`);
    }

    console.log(`\n==== 录屏创作·我的录像库·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    finish(fail ? 1 : 0);
  } catch (e) {
    console.error('STUDIO_REC_E2E_ERROR', e);
    finish(2);
  }
}

main();
