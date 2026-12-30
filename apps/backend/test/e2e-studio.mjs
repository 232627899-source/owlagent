// 智能录屏创作系统（OwlAgent Studio·C1–C8 的 AI 编排层）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：regression.test.ts 里的 studio 测试是直调 createStudioRouter + runRoute/callHandler——**绕过了真正的 dist 产物与 HTTP 栈**。
//   「路由到底有没有编译进 dist、有没有被 bootstrap 挂上 /api/studio、鉴权守卫在真 HTTP 请求里到底放不放行」这些只被源码门禁(正则)钉着，
//   从没被真跑起来执行过（tsx 单测＝绿，但≠真能用）。血泪：加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404。
//   本脚本：建临时数据根 + 写静态令牌（本地模式认它＝管理员身份）→ spawn 真正的 dist/index.js → 轮询起活 → fetch 真打各端点断言。
//
// 断言口径（全程 hermetic·不配任何大模型·绝不 spawn 引擎·绝不联网·秒回）：
//   ① 无令牌打 22 个 POST 端点 → 全 401：证路由真编译进 dist、真挂在 /api/studio、且都有鉴权守卫（破"旧 dist 没路由→404"陷阱）。
//   ①b/①c 能力探测 GET /capabilities（无令牌 401 / 带令牌 200 且诚实空态·不泄密钥）；①d/①e 操作留痕 GET /audit（无令牌 401 / 带令牌 200 且 entries 空·2.6）。
//   ② 封面缺标题 → 400（标题闸）；③ 封面有标题但没配生图模型 → 如实 400（提「生图/模型」·绝不 spawn 绝不假装出图）。
//   ④ 海报同 ③。⑤ 字幕两个来源都没有 → 400（提「字幕来源/segments/audioB64」）；⑥ 只给录音但没配语音识别模型 → 400（提「语音识别」）。
//   ⑦ 分析三种素材全无 → 400（提「素材/durationMs/frames/asrSentences」）；⑧ 剪辑 totalMs 非法 → 400（提「totalMs」）。
//   （这些「如实 400」全部发生在 spawn 之前，故无需任何模型/引擎、绝不挂起——正是 hermetic e2e 最该钉死的「诚实边界真的守得住」。）
//   注：403（有登录但没 studio 权限）已被 regression 里真跑 requirePermission 中间件链钉死；此处静态令牌是管理员身份，专攻「路由在 dist 里、诚实边界走 HTTP 真的守得住」。
//
// 跑法：先 `npm run build`，再 `node test/e2e-studio.mjs`。退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根。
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

// 本 harness 负责的「所有 studio POST 路由」全量清单（录像/项目另有 e2e-studio-recordings/-projects 专测，故此处不含 recordings）。
//   ★这份清单必须与 src/studio/routes.ts 里真实注册的 r.post 一一对齐——少一条就意味着「有路由没被真 HTTP 验证过」，多一条（指向已删的旧端点）
//     就会像历史上那样：端点早被重构合并进 /oneclick + 时间线导出，清单却还留着旧名 → 401 循环撞 404 而没人发现（因为脚本一度是孤儿、没进 npm script）。
//   分组：①AI 生图（封面/海报/配图/图生视频）②字幕（识别/烧录/自动字幕）③分析·剪辑 ④单素材工具（转码/GIF/裁剪/截帧/压缩/概览图/竖屏/自动剪辑）
//     ⑤素材导入 ⑥一键成片 + 按时间线导出（单素材/多素材拼接/画中画合成）——即主流剪辑式非破坏叠层编辑器真正的成片出口。
const STUDIO_EPS = [
  'cover', 'poster', 'illustrate', 'image-to-video',
  'subtitle', 'subtitle-burn', 'auto-subtitle',
  'analyze', 'edit',
  'autocut', 'transcode', 'gif', 'trim', 'frame', 'compress', 'storyboard', 'vertical',
  'materials',
  'jobs', 'timeline-export', 'timeline-export-multi', 'timeline-export-composite', // oneclick 已并为 /jobs 的 kind（非独立路由·2026 效果层重构）
];

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-studio-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-studio-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  // 写静态令牌（本地模式鉴权链认它＝管理员）——必须在 spawn 之前落到 <appData>/.token
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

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
  //   Windows 上 child.kill() 紧跟 process.exit() 会撞 libuv「关闭中的句柄又被关」断言(abort)，
  //   即便 12 条断言全过，进程也会以脏退出码收场、当门禁用就会误判失败。改为让事件循环自然排空后带 exitCode 退出。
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

    const api = async (p, b) => {
      const r = await fetch(BASE + p, { method: 'POST', headers: H, body: JSON.stringify(b ?? {}) });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    console.log('\n【智能录屏创作系统 Studio·真 HTTP 端到端】22 端点在 dist 里挂着 + 无令牌 401 + 诚实 400 边界（不 spawn·不假装·不联网）');

    // ① 无令牌打 22 个端点 → 全 401：证路由真编译进 dist 且挂在 /api/studio、有鉴权守卫（破"旧 dist 没路由→404"陷阱）
    for (const ep of STUDIO_EPS) {
      const r = await fetch(BASE + `/api/studio/${ep}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(r.status === 401, `无令牌 POST /api/studio/${ep} → 401（路由已进 dist 且守卫·非 404·实际 ${r.status}）`);
    }

    // ①b 能力探测(2.1)·无令牌 GET → 401：证 GET /api/studio/capabilities 也真编译进 dist 且有鉴权守卫（非 404）
    {
      const r = await fetch(BASE + '/api/studio/capabilities');
      ok(r.status === 401, `无令牌 GET /api/studio/capabilities → 401（路由已进 dist 且守卫·非 404·实际 ${r.status}）`);
    }

    // ①c 能力探测(2.1)·带令牌 GET → 200 且结构如实：hermetic 环境一个模型都没配，故六用途全「未就绪」、各功能开关全关；
    //     且返回体绝不含任何密钥字段（apiKey/key/token），视觉理解如实标注 ridesOnDialogue。这证「探测真能跑通 HTTP + 诚实边界守得住」。
    {
      const r = await fetch(BASE + '/api/studio/capabilities', { headers: { Authorization: `Bearer ${TOKEN}` } });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      const roles = Array.isArray(j?.roles) ? j.roles : [];
      const keys = roles.map((x) => x?.key);
      const allUnready = roles.length === 6 && roles.every((x) => x?.ready === false && x?.label && x?.unlocks && x?.hint);
      const featsAllOff = j?.features && Object.values(j.features).every((v) => v === false);
      const vision = roles.find((x) => x?.key === 'vision');
      const dump = JSON.stringify(j || {});
      // 密钥泄漏红线：只认「真正装密钥的字段名/值」——刻意不匹配本 schema 合法的 role.key（'dialogue'/'vision'…是用途标识不是密钥）。
      const noKeyLeak = !/apiKey|api_key|secretKey|accessToken|access_token|"authorization"|Bearer\s|sk-[A-Za-z0-9]/i.test(dump);
      ok(
        r.status === 200 &&
          JSON.stringify(keys) === JSON.stringify(['dialogue', 'vision', 'asr', 'voice', 'image', 'music']) &&
          allUnready &&
          featsAllOff &&
          vision?.ridesOnDialogue === true &&
          noKeyLeak,
        `带令牌 GET /api/studio/capabilities → 200 且六用途全未就绪/功能全关/不泄密钥/视觉随对话（实际 ${r.status}·keys=${JSON.stringify(keys)}）`,
      );
    }

    // ①d 操作留痕(2.6)·无令牌 GET → 401：证 GET /api/studio/audit 也真编译进 dist 且有鉴权守卫（非 404）
    {
      const r = await fetch(BASE + '/api/studio/audit');
      ok(r.status === 401, `无令牌 GET /api/studio/audit → 401（路由已进 dist 且守卫·非 404·实际 ${r.status}）`);
    }

    // ①e 操作留痕(2.6)·带令牌 GET → 200 且 entries 为空数组：hermetic 环境从没做过任何高消耗动作，故留痕本就该是空的。
    //     这证「留痕读取端真跑通 HTTP + 工作区隔离下没有别人的痕迹泄漏进来」。
    {
      const r = await fetch(BASE + '/api/studio/audit', { headers: { Authorization: `Bearer ${TOKEN}` } });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(
        r.status === 200 && Array.isArray(j?.entries) && j.entries.length === 0,
        `带令牌 GET /api/studio/audit → 200 且 entries 为空（未做过高消耗动作·实际 ${r.status}·entries=${JSON.stringify(j?.entries)}）`,
      );
    }

    // ② 封面缺标题 → 400（标题闸·连生图模型都不用查就先拦）
    {
      const r = await api('/api/studio/cover', {});
      ok(r.status === 400 && /标题/.test(r.j?.error || ''), `封面缺标题 → 400 且提「标题」（实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ③ 封面有标题但没配生图模型 → 如实 400（提「生图/模型」·绝不 spawn·绝不假装出图）
    {
      const r = await api('/api/studio/cover', { title: '演示视频' });
      ok(r.status === 400 && /生图|模型/.test(r.j?.error || ''), `封面·没生图模型 → 如实 400 提「生图/模型」（不 spawn 不假装·实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ④ 海报有标题但没配生图模型 → 同 ③ 如实 400
    {
      const r = await api('/api/studio/poster', { title: '产品发布会' });
      ok(r.status === 400 && /生图|模型/.test(r.j?.error || ''), `海报·没生图模型 → 如实 400 提「生图/模型」（实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ⑤ 字幕两个来源都没有 → 400（提「字幕来源/segments/audioB64」）
    {
      const r = await api('/api/studio/subtitle', {});
      ok(r.status === 400 && /(字幕来源|segments|audioB64)/.test(r.j?.error || ''), `字幕·无来源 → 400 提「字幕来源/segments/audioB64」（实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ⑥ 字幕只给录音但没配语音识别模型 → 400（提「语音识别」·绝不 spawn）
    {
      const r = await api('/api/studio/subtitle', { audioB64: 'AAAA' });
      ok(r.status === 400 && /语音识别/.test(r.j?.error || ''), `字幕·只给录音但没 ASR 模型 → 400 提「语音识别」（不 spawn·实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ⑦ 分析三种素材全无 → 400（提「素材/durationMs/frames/asrSentences」）
    {
      const r = await api('/api/studio/analyze', {});
      ok(r.status === 400 && /(素材|durationMs|frames|asrSentences)/.test(r.j?.error || ''), `分析·无素材 → 400 提「素材/durationMs/frames/asrSentences」（实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ⑧ 剪辑 totalMs 非法 → 400（提「totalMs」·连引擎都不 spawn）
    {
      const r = await api('/api/studio/edit', { totalMs: 0 });
      ok(r.status === 400 && /totalMs/.test(r.j?.error || ''), `剪辑·totalMs 非法 → 400 提「totalMs」（不 spawn·实际 ${r.status}·${r.j?.error || ''}）`);
    }

    // ⑨ 自动剪辑·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   录像走原始 octet-stream 请求体；带管理员令牌但体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不假装剪过。
    {
      const r = await fetch(BASE + '/api/studio/autocut', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|录制/.test(j?.error || ''), `自动剪辑·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑩ 转成 MP4·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不假装转过。
    {
      const r = await fetch(BASE + '/api/studio/transcode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|录制/.test(j?.error || ''), `转成 MP4·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑪ 转成 GIF·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨⑩ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不假装转过。
    {
      const r = await fetch(BASE + '/api/studio/gif', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|录制/.test(j?.error || ''), `转成 GIF·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑬ 裁片头片尾·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨⑩⑪ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不假装裁过。
    {
      const r = await fetch(BASE + '/api/studio/trim?head=1&tail=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|录制/.test(j?.error || ''), `裁片头片尾·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑭ 变速已转「时间线效果层」（无独立 /speed 端点了）——校验它确实不在（防悄悄复活出第二个变速入口·同一逻辑只留一处）
    {
      const r = await fetch(BASE + '/api/studio/speed?speed=2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      ok(r.status === 404, `变速独立端点已并入时间线效果层（/speed 应 404·实际 ${r.status}）`);
    }

    // ⑮ 截取封面图·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨~⑭ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不产一张空图假装截过。
    {
      const r = await fetch(BASE + '/api/studio/frame?atSec=2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|录制/.test(j?.error || ''), `截取封面图·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑯ 压缩变小·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨~⑮ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不产半截假文件假装压过。
    {
      const r = await fetch(BASE + '/api/studio/compress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|录制/.test(j?.error || ''), `压缩变小·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑰ 视频概览图·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨~⑯ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不产半张空图假装抽过帧。
    {
      const r = await fetch(BASE + '/api/studio/storyboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|概览图/.test(j?.error || ''), `视频概览图·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    // ⑲ 淡入淡出已转「时间线效果层」（无独立 /fade 端点）——校验 404 防悄悄复活第二入口
    {
      const r = await fetch(BASE + '/api/studio/fade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      ok(r.status === 404, `淡入淡出独立端点已并入效果层（/fade 应 404·实际 ${r.status}）`);
    }

    // ㉒ 去黑边已转「时间线效果层」（无独立 /autocrop 端点）——校验 404 防悄悄复活第二入口
    {
      const r = await fetch(BASE + '/api/studio/autocrop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      ok(r.status === 404, `去黑边独立端点已并入效果层（/autocrop 应 404·实际 ${r.status}）`);
    }

    // ㉓ 转竖屏·空录像体 → 400（提「录像数据」·发生在 spawn/ffmpeg 之前·hermetic）
    //   与 ⑨~㉒ 同理：带管理员令牌但 octet-stream 体为空 → bytes===0 → 如实 400，绝不 spawn 引擎、绝不产空 MP4 假装转过竖屏。
    {
      const r = await fetch(BASE + '/api/studio/vertical', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${TOKEN}` },
        body: new Uint8Array(0),
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      ok(r.status === 400 && /录像数据|竖屏/.test(j?.error || ''), `转竖屏·空录像体 → 400 提「录像数据」（不 spawn·实际 ${r.status}·${j?.error || ''}）`);
    }

    console.log(`\n==== 智能录屏创作系统 Studio·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    finish(fail ? 1 : 0);
  } catch (e) {
    console.error('STUDIO_E2E_ERROR', e);
    finish(2);
  }
}

main();
