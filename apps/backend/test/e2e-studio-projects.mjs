// 视频创作台·工程存档（POST 新建 / GET 列举·打开 / PUT 保存 / POST autosave / DELETE 删）·真服务端到端自检
//   （rule 7e「build→dist→隔离启动→真打接口」）。设计文档 §7.4 自动保存与恢复；开发计划一期 1.6/1.7。
//
// 为什么单独有这一支：regression.test.ts 里的 StudioProjectStore 测试是直调 store（验落盘/副本/隔离等算法），
//   **绕过了真正的 dist 产物、HTTP 栈、鉴权链、路由挂载顺序**。「/api/studio/projects 到底有没有真进 dist 且被 studio 权限守卫、
//   挂在 /api/studio 之前有没有被前者抢路由、新建的工程 GET 得回来吗、保存只传部分字段会不会把没传的悄悄清空、
//   保存到已删的 id 会不会把它复活」——这些只有真 spawn dist、真打 HTTP 才验得到。
//
// 断言口径（全程 hermetic·不配任何大模型·绝不 spawn 引擎·绝不联网·秒回；静态令牌＝管理员身份）：
//   ① 无令牌 POST/GET/PUT/DELETE /api/studio/projects → 全 401（四条路由真进 dist 且被 studio 权限守卫·破"旧 dist 没路由→404"陷阱）。
//   ② 带令牌 POST 新建 → 201 且回 {project}：有 id、缺省画布＝横版(landscape/contain)、空轨道/空字幕。
//   ③ GET 列举 → 200 且列出刚建这个。
//   ④ GET /:id 打开 → 200 且和新建的对得上。
//   ⑤ PUT 保存完整状态(改名+竖版画布+一条轨道+一条字幕+参数) → 200 {project,savedAt}，字段真更新、createdAt 不变、updatedAt≥createdAt。
//   ⑥ GET /:id → 反映刚保存的内容（竖版、轨道条数、字幕条数）＋★重新打开时素材来源引用(srcUrl/时长/有无声)仍在（前端据它把源视频喂回剪辑器）。
//   ⑦ ★PUT 只传 name（不传轨道/字幕）→ 名字变了、但轨道/字幕/素材来源引用**保持不变**（绝不把没提交的字段悄悄清空·§7.4 兜底）。
//   ⑧ POST /:id/autosave → 200 {autosaved:true,savedAt}（与手动保存同一落盘）。
//   ⑨ ★PUT 到一个不存在的 id → 404（已删工程绝不"复活"）。
//   ⑩ DELETE /:id → 200 {ok:true,deleted:true}。
//   ⑪ ★GET 已删 /:id → 404（工程真没了）。
//   ⑫ DELETE 再删一次 → 200 {deleted:false}（幂等·不报错）。
//   ⑬ GET 列举 → 又空了。
//
// 跑法：先 `npm run build`，再 `node test/e2e-studio-projects.mjs`。退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根。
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
  const TOKEN = 'e2e-proj-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-proj-'));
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

    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const jfetch = async (p, method, body) => {
      const r = await fetch(BASE + p, {
        method,
        headers: auth,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    console.log('\n【视频创作台·工程存档·真 HTTP 端到端】路由在 dist + 401 守卫 + 新建/打开/保存/自动保存/列举/删除全链（不 spawn·不联网）');

    // ① 无令牌打四条路由 → 全 401（证路由真进 dist 且被 studio 权限守卫·非 404）
    {
      const noPost = await fetch(BASE + '/api/studio/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(noPost.status === 401, `① 无令牌 POST /api/studio/projects → 401（路由已进 dist 且守卫·非 404·实际 ${noPost.status}）`);
      const noGet = await fetch(BASE + '/api/studio/projects');
      ok(noGet.status === 401, `① 无令牌 GET /api/studio/projects → 401（实际 ${noGet.status}）`);
      const noPut = await fetch(BASE + '/api/studio/projects/x', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(noPut.status === 401, `① 无令牌 PUT /api/studio/projects/:id → 401（实际 ${noPut.status}）`);
      const noDel = await fetch(BASE + '/api/studio/projects/x', { method: 'DELETE' });
      ok(noDel.status === 401, `① 无令牌 DELETE /api/studio/projects/:id → 401（实际 ${noDel.status}）`);
    }

    // ② 新建 → 201 + {project}：有 id、缺省横版画布、空轨道/字幕
    let id = '';
    {
      const r = await jfetch('/api/studio/projects', 'POST', { name: '我的第一个工程' });
      const p = r.j && r.j.project;
      id = (p && p.id) || '';
      ok(r.status === 201 && p && typeof p.id === 'string' && p.id.length > 0, `② 新建 → 201 且回带 id 的工程（实际 ${r.status}·id=${id}）`);
      ok(p && p.name === '我的第一个工程', `② 名字用传入的（实际 ${p && p.name}）`);
      ok(p && p.canvas && p.canvas.kind === 'landscape' && p.canvas.fit === 'contain', `② 缺省画布＝横版 landscape/contain（实际 ${JSON.stringify(p && p.canvas)}）`);
      ok(p && Array.isArray(p.tracks) && p.tracks.length === 0 && Array.isArray(p.subtitles) && p.subtitles.length === 0, `② 空轨道 + 空字幕（实际 tracks=${p && p.tracks && p.tracks.length}·subtitles=${p && p.subtitles && p.subtitles.length}）`);
    }

    // ③ 列举 → 200 且列出刚建这个
    {
      const r = await jfetch('/api/studio/projects', 'GET');
      const list = (r.j && r.j.projects) || [];
      const item = list.find((x) => x.id === id);
      ok(r.status === 200 && list.length === 1 && item, `③ 列举 → 200 且列出刚建这个（实际 ${r.status}·条数 ${list.length}）`);
      ok(item && item.name === '我的第一个工程' && item.bytes > 0, `③ 列表项 name/bytes 都对（实际 name=${item && item.name}·bytes=${item && item.bytes}）`);
    }

    // ④ 打开 → 200 且对得上
    let createdAt = 0;
    {
      const r = await jfetch('/api/studio/projects/' + id, 'GET');
      const p = r.j && r.j.project;
      createdAt = (p && p.createdAt) || 0;
      ok(r.status === 200 && p && p.id === id && p.name === '我的第一个工程', `④ 打开 /:id → 200 且对得上（实际 ${r.status}·id=${p && p.id}）`);
    }

    // ⑤ 保存完整状态（改名 + 竖版画布 + 一条轨道 + 一条字幕 + 参数）→ 200，字段更新、createdAt 不变、updatedAt≥createdAt
    {
      const body = {
        name: '改好的工程',
        canvas: { kind: 'portrait', fit: 'cover', width: 1080, height: 1920 },
        tracks: [{ id: 't1', type: 'video', clips: [{ id: 'c1', start: 0, duration: 3 }] }],
        subtitles: [{ id: 's1', start: 0, end: 2, text: '你好世界' }],
        // ★素材来源引用 + 字幕样式：前端把它们塞进不透明 params，靠它「打开工程」时把源视频重新喂回剪辑器
        params: { fps: 30, subColor: 'yellow', subPos: 'top', srcW: 1920, srcH: 1080, srcUrl: '/api/studio/recordings/rec-1/file', srcDurSec: 8.5, hasAudio: true },
      };
      const r = await jfetch('/api/studio/projects/' + id, 'PUT', body);
      const p = r.j && r.j.project;
      ok(r.status === 200 && p && p.name === '改好的工程' && r.j.savedAt === p.updatedAt, `⑤ 保存 → 200 {project,savedAt}（实际 ${r.status}·savedAt=${r.j && r.j.savedAt}）`);
      ok(p && p.canvas.kind === 'portrait' && p.tracks.length === 1 && p.subtitles.length === 1 && p.params.fps === 30, `⑤ 完整状态真落盘（竖版/1轨/1字幕/fps30·实际 kind=${p && p.canvas && p.canvas.kind}）`);
      ok(p && p.params && p.params.srcUrl === '/api/studio/recordings/rec-1/file' && p.params.srcDurSec === 8.5 && p.params.hasAudio === true && p.params.subColor === 'yellow' && p.params.subPos === 'top', `⑤ ★素材来源引用(srcUrl/srcDurSec/hasAudio)+字幕样式随不透明 params 原样落盘（前端编解码纯核靠它开回存档·实际 srcUrl=${p && p.params && p.params.srcUrl}）`);
      ok(p && p.createdAt === createdAt && p.updatedAt >= createdAt, `⑤ createdAt 不变、updatedAt≥createdAt（实际 createdAt=${p && p.createdAt}·updatedAt=${p && p.updatedAt}）`);
    }

    // ⑥ 打开 → 反映刚保存的内容
    {
      const r = await jfetch('/api/studio/projects/' + id, 'GET');
      const p = r.j && r.j.project;
      ok(r.status === 200 && p && p.canvas.kind === 'portrait' && p.tracks.length === 1 && p.subtitles.length === 1, `⑥ 打开 → 反映竖版/1轨/1字幕（实际 kind=${p && p.canvas && p.canvas.kind}·tracks=${p && p.tracks && p.tracks.length}）`);
      ok(p && p.params && p.params.srcUrl === '/api/studio/recordings/rec-1/file' && p.params.srcDurSec === 8.5 && p.params.hasAudio === true, `⑥ ★重新打开时素材来源引用仍在（前端据它把源视频重新喂回剪辑器·实际 srcUrl=${p && p.params && p.params.srcUrl}·hasAudio=${p && p.params && p.params.hasAudio}）`);
    }

    // ⑦ ★只传 name 保存 → 名字变、轨道/字幕保持不变（绝不把没提交的字段悄悄清空）
    {
      const r = await jfetch('/api/studio/projects/' + id, 'PUT', { name: '又改了个名' });
      const p = r.j && r.j.project;
      ok(r.status === 200 && p && p.name === '又改了个名', `⑦ 只传 name → 名字变（实际 ${p && p.name}）`);
      ok(p && p.tracks.length === 1 && p.subtitles.length === 1 && p.canvas.kind === 'portrait', `⑦ ★没提交的轨道/字幕/画布保持不变（绝不悄悄清空·实际 tracks=${p && p.tracks && p.tracks.length}·kind=${p && p.canvas && p.canvas.kind}）`);
      ok(p && p.params && p.params.srcUrl === '/api/studio/recordings/rec-1/file' && p.params.srcDurSec === 8.5, `⑦ ★没提交的素材来源引用也保持不变（改个名不该把源丢了·实际 srcUrl=${p && p.params && p.params.srcUrl}）`);
    }

    // ⑧ 自动保存 → 200 {autosaved:true,savedAt}
    {
      const r = await jfetch('/api/studio/projects/' + id + '/autosave', 'POST', { params: { fps: 60 } });
      const p = r.j && r.j.project;
      ok(r.status === 200 && r.j && r.j.autosaved === true && typeof r.j.savedAt === 'number' && p && p.params.fps === 60, `⑧ 自动保存 → 200 autosaved:true 且落盘（实际 ${r.status}·autosaved=${r.j && r.j.autosaved}·fps=${p && p.params && p.params.fps}）`);
    }

    // ⑨ ★保存到不存在的 id → 404（已删/不存在工程绝不"复活"）
    {
      const r = await jfetch('/api/studio/projects/nonexistent-id-123', 'PUT', { name: 'x', tracks: [] });
      ok(r.status === 404 && r.j && r.j.code === 'not_found', `⑨ ★PUT 到不存在的 id → 404 not_found（不复活·实际 ${r.status}·code=${r.j && r.j.code}）`);
    }

    // ⑩ 删除 → 200 {ok:true,deleted:true}
    {
      const r = await jfetch('/api/studio/projects/' + id, 'DELETE');
      ok(r.status === 200 && r.j && r.j.ok === true && r.j.deleted === true, `⑩ 删除 → 200 ok/deleted=true（实际 ${r.status}·${JSON.stringify(r.j)}）`);
    }

    // ⑪ ★打开已删的 → 404
    {
      const r = await jfetch('/api/studio/projects/' + id, 'GET');
      ok(r.status === 404, `⑪ ★打开已删工程 → 404（真没了·实际 ${r.status}）`);
    }

    // ⑫ 再删一次 → 200 {deleted:false}（幂等）
    {
      const r = await jfetch('/api/studio/projects/' + id, 'DELETE');
      ok(r.status === 200 && r.j && r.j.deleted === false, `⑫ 幂等再删 → 200 deleted:false（不报错·实际 ${r.status}·deleted=${r.j && r.j.deleted}）`);
    }

    // ⑬ 列举 → 又空了
    {
      const r = await jfetch('/api/studio/projects', 'GET');
      ok(r.status === 200 && r.j && Array.isArray(r.j.projects) && r.j.projects.length === 0, `⑬ 删后列举 → 又空了（实际 ${r.status}·条数 ${r.j && r.j.projects && r.j.projects.length}）`);
    }

    console.log(`\n==== 视频创作台·工程存档·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    finish(fail ? 1 : 0);
  } catch (e) {
    console.error('STUDIO_PROJ_E2E_ERROR', e);
    finish(2);
  }
}

main();
