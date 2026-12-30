// 朗读默认走「配置的语音合成大模型」·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 用户 2026-07-02：前端「朗读」按钮**默认用配置的语音合成大模型**（POST /api/chat/tts），
//   没配语音模型时后端回 {noModel:true} → 前端**退回浏览器内置嗓音**（绝不假装出声、绝不哑火）。
//
// 为什么单独有这一支：这条契约里最要命的一步——「没配语音模型 → noModel 信号」是前端能否优雅降级的开关，
//   只有真 spawn dist 才验得到「路由真注册进 dist（破『加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404』陷阱）、
//   401 守卫、空文字 400、无语音模型时 200{noModel:true}」。合成本身（真出 mp3）需真实 MiniMax 密钥，由引擎侧
//   test_minimax_tts（含 cmd_tts 8 条）+ 已验证的 runEngineTts spawn 模式覆盖；本脚本专攻 HTTP 契约与降级信号。
//
// 用户 2026-07-03：新增「朗读语音」第三档——本地语音合成(Kokoro-82M，本地多模态包)。本脚本同样只攻 HTTP 契约：
//   /api/chat/tts/local/status 与 /api/chat/tts/local 的**路由注册、401 守卫、空文字 400、本地服务没起时 up:false + 503 优雅降级**
//   （把 OWLAGENT_TTS_URL 指向必拒端口来确定性触发降级）。真出人声 WAV 由「本地多模态\\engines\\tts_server.py」真跑 /speak 覆盖。
//
// 用户 2026-07-08：新增「朗读语音」第四档——微软在线嗓音(Edge 神经嗓音·免费·联网)。Chrome 网页只能拿 3 个系统嗓音、
//   机械音（浏览器硬限制），神经嗓音只能后端联网合成回传。本脚本攻**跨机器不变量**：/api/chat/tts/edge/voices 的路由注册+
//   401 守卫+嗓音清单永不空（联网 live / 拉不到 builtin 兜底）；/api/chat/tts/edge 的 401 守卫+空文字 400+真文字要么 200 音频
//   （家庭网络真出人声）、要么 502 诚实报错（数据中心 IP 被微软反爬挡）——绝不 404/挂起/假装。真人声 MP3 需真实家庭网络出口验证。
//
// 跑法：先 `npm run build`，再 `node test/e2e-tts.mjs`（已封装成 `npm run e2e:tts`，内部会先 build）。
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
  const TOKEN = 'e2e-tts-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-tts-'));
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
      OWLAGENT_AUTOSTART_MM: '0', // 测试里别拉起本地多模态子进程（ASR/TTS）
      OWLAGENT_TTS_URL: 'http://127.0.0.1:1', // 指向必拒端口 → 确定性验证「本地语音合成没起 → 优雅降级」这条契约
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

    console.log('\n【朗读·默认走配置的语音合成大模型 / 无模型退回浏览器嗓音】真 HTTP 契约');
    {
      const noTok = await fetch(BASE + '/api/chat/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '你好' }) });
      ok(noTok.status === 401, `① 无令牌 POST /api/chat/tts → 401（路由已注册进 dist 且守卫·非 404·破"旧 dist 没路由"陷阱·实际 ${noTok.status}）`);

      const empty = await api('POST', '/api/chat/tts', { text: '   ' });
      ok(empty.status === 400, `② 带令牌但空文字 → 400（真走到处理逻辑·实际 ${empty.status}）`);

      const noText = await api('POST', '/api/chat/tts', {});
      ok(noText.status === 400, `③ 带令牌但没给 text → 400（实际 ${noText.status}）`);

      // ★核心：隔离 harness 没配任何语音模型 → resolveSpeechGen 必为 null → 200{noModel:true}（前端据此退回浏览器嗓音）
      const noModel = await api('POST', '/api/chat/tts', { text: '你好，用户，这是一段用来测试朗读的文字。' });
      ok(noModel.status === 200, `④ 带令牌+真文字+没配语音模型 → 200（实际 ${noModel.status}）`);
      ok(noModel.j && noModel.j.noModel === true, `⑤ ★回 {noModel:true}——前端据此**退回浏览器内置嗓音**（绝不假装出声·绝不哑火）`);
      ok((noModel.ct || '').includes('application/json'), `   响应是 JSON（非音频字节）——正确表达"没模型"而非误传空音频`);
    }

    console.log('\n【使用体验页·"朗读用语音合成大模型 / 浏览器嗓音"开关的诚实依据】GET /api/chat/tts/status');
    {
      // 前端「使用体验」页选「语音合成大模型」时，靠这个接口如实显示**到底配没配**语音模型——
      //   配了才敢说"用真人级嗓音"，没配就提示会先退回浏览器嗓音（不让用户选了大模型却听见浏览器嗓音一头雾水）。
      const noTok = await fetch(BASE + '/api/chat/tts/status');
      ok(noTok.status === 401, `⑥ 无令牌 GET /api/chat/tts/status → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok.status}）`);

      const st = await api('GET', '/api/chat/tts/status');
      ok(st.status === 200, `⑦ 带令牌 → 200（实际 ${st.status}）`);
      ok(st.j && st.j.configured === false, `⑧ ★隔离 harness 没配语音模型 → {configured:false}——前端据此提示"还没配、会先用浏览器嗓音"（诚实·实际 ${JSON.stringify(st.j)}）`);
    }

    console.log('\n【朗读第三档·本地语音合成(Kokoro-82M)·没起时优雅降级】GET /api/chat/tts/local/status + POST /api/chat/tts/local');
    {
      // 用户 2026-07-03：本地多模态里装了 Kokoro-82M，作为「朗读语音」第三档。这里把 TTS_URL 指向必拒端口，
      //   确定性地验证「本地服务没起来 → 状态如实回 up:false、朗读回 503（前端据此退回浏览器嗓音）」——绝不 404、绝不哑火。
      //   （真出人声 WAV 需 728MB 模型，由「本地多模态\\engines\\tts_server.py」真跑 /speak 覆盖，不塞进本 HTTP 契约测试。）
      const noTok = await fetch(BASE + '/api/chat/tts/local/status');
      ok(noTok.status === 401, `⑨ 无令牌 GET /api/chat/tts/local/status → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok.status}）`);

      const lst = await api('GET', '/api/chat/tts/local/status');
      ok(lst.status === 200, `⑩ 带令牌 → 200（实际 ${lst.status}）`);
      ok(lst.j && lst.j.up === false && lst.j.modelLoaded === false, `⑪ ★本地服务没起 → {up:false,modelLoaded:false}——前端据此知道「本地语音合成」不可选（诚实·实际 ${JSON.stringify(lst.j)}）`);

      const noTok2 = await fetch(BASE + '/api/chat/tts/local', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '你好' }) });
      ok(noTok2.status === 401, `⑫ 无令牌 POST /api/chat/tts/local → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok2.status}）`);

      const empty = await api('POST', '/api/chat/tts/local', { text: '   ' });
      ok(empty.status === 400, `⑬ 带令牌但空文字 → 400（真走到处理逻辑·实际 ${empty.status}）`);

      // ★核心：本地服务没起（TTS_URL 指向必拒端口）→ ttsSpeak 连不上 → notReady → 503（前端据此退回浏览器嗓音·绝不假装出声）
      const down = await api('POST', '/api/chat/tts/local', { text: '你好，用户，这是一段用来测试本地语音合成的文字。' });
      ok(down.status === 503, `⑭ ★本地服务没起 → 503（notReady·前端退回浏览器嗓音·非 404 非 502·实际 ${down.status}）`);
      ok(down.j && typeof down.j.error === 'string', `⑮ 503 体里带 {error} 人话原因（实际 ${JSON.stringify(down.j)}）`);
    }

    console.log('\n【大模型档音色下拉的数据源】GET /api/chat/tts/voices');
    {
      // 用户 2026-07-03「使用体验里可选大模型朗读音色」：下拉列表靠这个接口（MiniMax＝官方系统音色榜单、
      //   灵刻＝问平台该模型的参数定义、其它厂商＝空列表）。隔离 harness 没配语音模型 → 必须如实回
      //   {configured:false, voices:[]}（前端据此隐藏下拉，绝不编造音色）。列表拿不到绝不挡朗读本身。
      const noTok = await fetch(BASE + '/api/chat/tts/voices');
      ok(noTok.status === 401, `⑯ 无令牌 GET /api/chat/tts/voices → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok.status}）`);

      const vs = await api('GET', '/api/chat/tts/voices');
      ok(vs.status === 200, `⑰ 带令牌 → 200（实际 ${vs.status}）`);
      ok(vs.j && vs.j.configured === false && Array.isArray(vs.j.voices) && vs.j.voices.length === 0,
        `⑱ ★没配语音模型 → {configured:false, voices:[]}——前端据此隐藏音色下拉（诚实·实际 ${JSON.stringify(vs.j)}）`);
    }

    console.log('\n【声音克隆·HTTP 契约】POST /api/chat/tts/clone');
    {
      // 用户 2026-07-03「声音克隆按钮，按了开麦克风，说够时长就把用户音色克隆下来」。
      //   真克隆需 MiniMax 真密钥+真录音（引擎侧 test_minimax_tts 克隆 15 条已钉死上传/绑定/硬约束）；
      //   本脚本专攻 HTTP 契约：路由注册进 dist、401 守卫、空/坏录音 400 早拦、没配语音模型 400 如实指路。
      const noTok = await fetch(BASE + '/api/chat/tts/clone', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: 'AAAA' }) });
      ok(noTok.status === 401, `⑲ 无令牌 POST /api/chat/tts/clone → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok.status}）`);

      const empty = await api('POST', '/api/chat/tts/clone', {});
      ok(empty.status === 400, `⑳ 带令牌但没给录音 → 400（实际 ${empty.status}）`);

      const notWav = await api('POST', '/api/chat/tts/clone', { audio: Buffer.from('definitely not a wav file at all').toString('base64') });
      ok(notWav.status === 400 && notWav.j && /WAV/i.test(notWav.j.error || ''), `㉑ 非 WAV 字节 → 400 且说清"不是有效的 WAV"（坏数据早拦·绝不带垃圾去请求平台·实际 ${notWav.status} ${JSON.stringify(notWav.j)}）`);

      // 拼一个最小合法 WAV 头（RIFF/WAVE）：能过格式关，卡在「没配语音合成大模型」这一步 → 400 如实指路
      const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(64)]);
      const noModel = await api('POST', '/api/chat/tts/clone', { audio: 'data:audio/wav;base64,' + wav.toString('base64') });
      ok(noModel.status === 400 && noModel.j && /语音合成/.test(noModel.j.error || ''),
        `㉒ ★真 WAV 但没配语音模型 → 400 且指路「先配 MiniMax」（data: 前缀正确剥掉·诚实不假装·实际 ${noModel.status} ${JSON.stringify(noModel.j)}）`);

      // ★本地克隆分路（用户 2026-07-03「本地语音合成也能克隆」）：engine:'local' **不需要配任何语音模型**（离线免费）——
      //   同样没配模型的 harness 里，local 分路绝不能撞上面那条「先配 MiniMax」的 400；
      //   本地服务没起（TTS_URL 指必拒端口）→ 503 notReady（前端如实提示"本地语音模型未就位"）。任何机器上都确定性成立。
      const localDown = await api('POST', '/api/chat/tts/clone', { audio: wav.toString('base64'), engine: 'local' });
      ok(localDown.status === 503, `㉓ ★engine:'local' + 本地服务没起 → 503（走本地分路·不要求配模型·非"先配 MiniMax"400·实际 ${localDown.status}）`);
      ok(localDown.j && typeof localDown.j.error === 'string' && !/MiniMax/i.test(localDown.j.error || ''),
        `㉔ 503 体里带人话原因且不再指路 MiniMax（本地克隆与平台无关·实际 ${JSON.stringify(localDown.j)}）`);

      // 坏字节 + engine:'local' → 同样被 WAV 早拦（400），格式闸对两条分路一视同仁
      const localBad = await api('POST', '/api/chat/tts/clone', { audio: Buffer.from('still not a wav').toString('base64'), engine: 'local' });
      ok(localBad.status === 400 && localBad.j && /WAV/i.test(localBad.j.error || ''), `㉕ engine:'local' 坏字节 → 400 WAV 早拦（实际 ${localBad.status}）`);
    }

    console.log('\n【朗读第四档·微软在线嗓音(Edge 神经嗓音)·到不了微软时诚实 502 → 前端退回浏览器嗓音】GET /api/chat/tts/edge/voices + POST /api/chat/tts/edge');
    {
      // 用户 2026-07-08：Chrome 网页里系统嗓音只有 3 个（机械音·浏览器硬限制），要真人级神经嗓音只能后端联网走
      //   微软 Edge「大声朗读」合成 MP3 回传。这里只攻**任何机器上都确定性成立**的 HTTP 契约：
      //   ① 嗓音清单接口：401 守卫 + 带令牌 200 且**永不空清单**（联网拉不到就返回内置中文清单兜底，source:'live'|'builtin'）；
      //   ② 合成接口：401 守卫 + 空文字 400；真文字这一步结果**跟网络走**——用户家庭/公司网络出真 MP3(audio/mpeg)，
      //      而 CI/数据中心 IP 被微软反爬闸挡(握手 403) → 后端诚实回 502{error}。两种都对，唯独绝不能 404/挂起/假装出声。
      //      故这里断言的是**跨机器不变量**：路由已注册进 dist、要么 200+音频、要么 502+人话错误，前端据此自动退回浏览器嗓音。
      const noTokV = await fetch(BASE + '/api/chat/tts/edge/voices');
      ok(noTokV.status === 401, `㉖ 无令牌 GET /api/chat/tts/edge/voices → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTokV.status}）`);

      const vs = await api('GET', '/api/chat/tts/edge/voices');
      ok(vs.status === 200, `㉗ 带令牌 → 200（实际 ${vs.status}）`);
      ok(vs.j && vs.j.ok === true && Array.isArray(vs.j.voices) && vs.j.voices.length >= 1 && (vs.j.source === 'live' || vs.j.source === 'builtin'),
        `㉘ ★嗓音清单永不空——联网拿到＝live、拿不到＝内置清单兜底 builtin（下拉绝不空着·实际 source=${vs.j && vs.j.source} 个数=${vs.j && vs.j.voices && vs.j.voices.length}）`);

      const noTokS = await fetch(BASE + '/api/chat/tts/edge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '你好' }) });
      ok(noTokS.status === 401, `㉙ 无令牌 POST /api/chat/tts/edge → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTokS.status}）`);

      const empty = await api('POST', '/api/chat/tts/edge', { text: '   ' });
      ok(empty.status === 400, `㉚ 带令牌但空文字 → 400（真走到处理逻辑·实际 ${empty.status}）`);

      // 真文字：跨机器不变量——要么 200+audio/mpeg（家庭网络真出人声），要么 502+{error}（数据中心被反爬挡·诚实报错让前端退回浏览器嗓音）；绝不 404/401/空。
      const synR = await fetch(BASE + '/api/chat/tts/edge', { method: 'POST', headers: H, body: JSON.stringify({ text: '你好，用户，这是一段用来测试微软在线嗓音的文字。', rate: 1 }) });
      const synCt = synR.headers.get('content-type') || '';
      let synErr = null; if (synCt.includes('application/json')) { try { synErr = (await synR.json()).error; } catch { /* 非 JSON */ } }
      const gotAudio = synR.status === 200 && synCt.includes('audio/');
      const gotHonest502 = synR.status === 502 && typeof synErr === 'string' && synErr.length > 0;
      ok(gotAudio || gotHonest502,
        `㉛ ★真文字合成：要么 200+音频（家庭网络真出人声）、要么 502+人话错误（数据中心被反爬挡·前端退回浏览器嗓音）——绝不 404/挂起/假装（实际 ${synR.status} ${synCt}${synErr ? ' ' + synErr : ''}）`);
    }

    console.log(`\n==== 朗读·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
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
