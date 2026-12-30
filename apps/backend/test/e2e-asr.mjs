// 麦克风语音输入 → 文字·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 用户 2026-07-03：「使用体验」页加语音输入开关（默认关），开启后对话输入框出现麦克风按钮，
//   说话经本机 SenseVoice 转成文字回填输入框。后端新增 POST /api/chat/asr：收 base64 的 WAV，
//   校验是真 WAV → 本机 ASR 没起回 503（前端提示先启动本地多模态、绝不假装识别）→ 起了就转写回 {text}。
//
// 为什么单独有这一支：这条契约里最要命的几步——「路由真注册进 dist（破『加了路由只跑 npm test 没 build→旧 dist
//   没路由→真机 404』陷阱）、401 守卫、空/非 WAV 数据 400、ASR 没起时 503 优雅降级」——只有真 spawn dist 才验得到。
//   把 OWLAGENT_ASR_URL 指向必拒端口来**确定性**触发「ASR 没起→503」（不依赖机器上是否恰好开着 SenseVoice）。
//   真出文字（真跑 SenseVoice 转写一段真语音）由「本地多模态\\engines\\asr_gpu_server.py」真跑 /transcribe 覆盖，
//   不塞进本 HTTP 契约测试（那需 GPU/模型常驻，非确定性）。
//
// 跑法：先 `npm run build`，再 `node test/e2e-asr.mjs`（已封装成 `npm run e2e:asr`，内部会先 build）。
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

/** 造一段最小的合法 16bit 单声道 PCM WAV（静音即可——这里只验「格式合法 + ASR 没起→503」，不验真转写）。 */
function tinyWav(ms = 200, sampleRate = 16000) {
  const nSamples = Math.round((sampleRate * ms) / 1000);
  const dataLen = nSamples * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk 长度
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // 单声道
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // 字节率
  buf.writeUInt16LE(2, 32); // 块对齐
  buf.writeUInt16LE(16, 34); // 位深
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  // data 段留静音（全零）即可
  return buf;
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-asr-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-asr-'));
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
      OWLAGENT_AUTOSTART_MM: '0', // 测试里别拉起本地多模态子进程
      OWLAGENT_ASR_URL: 'http://127.0.0.1:1', // 指向必拒端口 → 确定性验证「本机语音识别没起 → 503 优雅降级」这条契约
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

    console.log('\n【麦克风语音输入 → 文字·POST /api/chat/asr】真 HTTP 契约');
    {
      const wavB64 = tinyWav().toString('base64');

      const noTok = await fetch(BASE + '/api/chat/asr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: wavB64 }) });
      ok(noTok.status === 401, `① 无令牌 POST /api/chat/asr → 401（路由已注册进 dist 且守卫·非 404·破"旧 dist 没路由"陷阱·实际 ${noTok.status}）`);

      const noAudio = await api('POST', '/api/chat/asr', {});
      ok(noAudio.status === 400, `② 带令牌但没给 audio → 400（真走到处理逻辑·实际 ${noAudio.status}）`);

      const empty = await api('POST', '/api/chat/asr', { audio: '   ' });
      ok(empty.status === 400, `③ 带令牌但 audio 为空 → 400（实际 ${empty.status}）`);

      // 非 WAV（把一段普通文字当 base64 传）→ RIFF/WAVE 头校验不过 → 400（挡住 webm/其它格式，SenseVoice 只吃 PCM WAV）
      const notWav = await api('POST', '/api/chat/asr', { audio: Buffer.from('这不是WAV而是一段普通文字随便凑够长度不至于太短', 'utf8').toString('base64') });
      ok(notWav.status === 400, `④ 带令牌但不是有效 WAV → 400（RIFF/WAVE 头校验挡住·实际 ${notWav.status}）`);
      ok(notWav.j && typeof notWav.j.error === 'string', `⑤ 400 体里带 {error} 人话原因（实际 ${JSON.stringify(notWav.j)}）`);

      // ★核心：合法 WAV，但本机 ASR 没起（ASR_URL 指向必拒端口 + OWLAGENT_AUTOSTART_MM=0 关掉按需拉起）
      //   → ensureAsrUp=false → 503（前端提示装本地多模态·绝不假装识别·非 404 非 502）
      const down = await api('POST', '/api/chat/asr', { audio: 'data:audio/wav;base64,' + wavB64 });
      ok(down.status === 503, `⑥ ★合法 WAV + 本机语音识别没起且不许拉起 → 503（ensureAsrUp=false·非 404 非 502·实际 ${down.status}）`);
      ok(down.j && typeof down.j.error === 'string', `⑦ 503 体里带 {error} 人话原因（实际 ${JSON.stringify(down.j)}）`);
      // 顺带证明「data:audio/wav;base64, 前缀会被自动剥掉」：带前缀仍走到 503 而非 400（前缀没被当进正文致 WAV 头错位）
      ok(down.status !== 400, `⑧ 带 data:audio/wav;base64, 前缀不被误判为坏 WAV（前缀已剥·实际 ${down.status}）`);

      // 按需启停配套（用户 2026-07-03）：录音一开始就打 /asr/prewarm 预热——启动藏进说话时间里。
      const pwNoTok = await fetch(BASE + '/api/chat/asr/prewarm', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      ok(pwNoTok.status === 401, `⑨ 无令牌 POST /api/chat/asr/prewarm → 401（路由已注册进 dist 且守卫·实际 ${pwNoTok.status}）`);
      const pw = await api('POST', '/api/chat/asr/prewarm');
      ok(pw.status === 200 && pw.j && pw.j.ok === true, `⑩ 带令牌预热 → 200 {ok:true} 秒回（fire-and-forget·测试环境 AUTOSTART=0 绝不真拉进程·实际 ${pw.status} ${JSON.stringify(pw.j)}）`);
    }

    console.log(`\n==== 语音输入·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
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
