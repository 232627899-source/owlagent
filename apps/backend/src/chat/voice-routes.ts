import { Router, type Response } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { ModelStore } from '../models/store.js';
import {
  ttsSpeak as localTtsSpeak,
  ttsStatus as localTtsStatus,
  ttsClone as localTtsClone,
  ensureAsrUp as localEnsureAsrUp,
  transcribeBytes as localTranscribeBytes,
} from '../media/local-multimodal.js';
import { installHint } from '../media/tool-paths.js';
import { synthEdge, listEdgeVoices } from '../media/edge-tts.js';
import { cleanAsrText } from './asr-hallucination.js';
import { runEngineTts, runEngineAsr, runEngineTtsVoices, runEngineTtsClone } from '../core/engine-run.js';
import { resolveSpeechGen, resolveAsrGen } from './routes.js';

/**
 * 语音路由族（/tts/* + /asr/*）——2026-08-22 从 chat/routes.ts 等价拆出（方案 7.7「按变化边界拆分巨型路由」第一片）：
 * 朗读/音色/克隆/本地语音/语音转写/预热 10 个端点整块平移、逐字节未动；
 * chat/routes.ts 按 /tts、/asr 路径按需加载此路由，挂载顺序保持不变。
 */
async function respondLocal(res: Response, text: string, voice: string | undefined, fallback = false) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  try {
    const out = await localTtsSpeak(text, voice, undefined, { signal: controller.signal, user: getAuth(res)!.username });
    if (res.destroyed || controller.signal.aborted) return;
    if (out.ok && out.audio) {
      res.setHeader('Content-Type', out.mime || 'audio/wav');
      res.setHeader('Content-Length', String(out.audio.length));
      if (out.voice) res.setHeader('X-TTS-Voice', out.voice);
      res.end(out.audio);
    } else if (out.notReady && fallback) {
      res.json({ noModel: true });
    } else {
      if (out.busy) res.setHeader('Retry-After', '3');
      res.status(out.busy ? 429 : out.notReady ? 503 : 502).json({ error: out.error || '本地语音合成失败' });
    }
  } finally {
    res.off('close', cancel);
  }
}

export function createVoiceRouter(store: ModelStore): Router {
  const r = Router();

  /**
   * 朗读引擎状态（用户 2026-07-02「使用体验里可勾选语音合成大模型」）：只告诉前端**当前是否配了语音合成大模型**、
   * 配的是哪个模型名——好让「使用体验 → 朗读语音」如实显示：配了能用真人级嗓音、没配会用浏览器嗓音，
   * 免得用户勾了「语音合成大模型」却听到机器音还一头雾水。只查解析、不合成、只回模型名（绝不外发密钥）。
   */
  r.get('/tts/status', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    // 语音用途钉到「本地」时如实说是本地语音合成（据本机 Kokoro 就位与否判 configured），免得面板说没配却出本地声。
    if (store.isLocalRole(a.workspaceKey, 'voice')) {
      const st = await localTtsStatus();
      res.json({ configured: !!(st.modelLoaded || st.startable), model: '本地语音合成', local: true });
      return;
    }
    const speechGen = resolveSpeechGen(store, a.workspaceKey);
    res.json({ configured: !!speechGen, model: speechGen?.model });
  });
  /**
   * 朗读音色列表（用户 2026-07-03「语音合成大模型朗读，也要能像本地/浏览器那样在使用体验里选嗓音音色」）：
   * 列出**当前生效语音合成大模型**可选的音色，给「使用体验 → 朗读语音 → 语音合成大模型」的音色下拉。
   * 引擎按厂商如实取：MiniMax＝官方系统音色榜单（离线秒回）、灵刻＝问平台该模型的参数定义、其它厂商＝空列表。
   * 列不出只回空数组（前端如实显示"该模型没有可选音色列表"）——音色下拉是锦上添花，绝不因它影响朗读。
   * 只回音色名，绝不外发密钥。
   */
  r.get('/tts/voices', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    // 语音用途钉到「本地」时，音色下拉列本机 Kokoro 的内置音色（与「本地语音合成」那档同源）。
    if (store.isLocalRole(a.workspaceKey, 'voice')) {
      const st = await localTtsStatus();
      const ready = !!(st.modelLoaded || st.startable);
      const voices = ready && Array.isArray(st.voiceDetails)
        ? st.voiceDetails.map((d) => ({ id: d.voice, label: d.display_name || d.voice, default: d.voice === st.voice }))
        : [];
      res.json({ configured: ready, model: '本地语音合成', source: 'local', voices });
      return;
    }
    const speechGen = resolveSpeechGen(store, a.workspaceKey);
    if (!speechGen) {
      res.json({ configured: false, voices: [] });
      return;
    }
    const { data } = await runEngineTtsVoices({ speechGen }, { client: res, owner: a.username });
    const voices = Array.isArray(data?.voices)
      ? data!.voices!
          .filter((v) => v && typeof v.id === 'string' && v.id)
          .map((v) => ({ id: String(v.id), label: String(v.label || v.id), default: !!v.default }))
      : [];
    res.json({ configured: true, model: speechGen.model, source: data?.source || 'none', voices });
  });
  /**
   * 朗读 / 文字转语音（用户 2026-07-02）：前端「朗读」按钮**默认用配置的语音合成大模型**把这条回复念出来。
   * 解析当前生效的语音模型（resolveSpeechGen，同 make_speech 那口）：
   *   没配语音模型 → 回 {noModel:true}（HTTP 200）→ 前端据此**退回浏览器内置嗓音**（绝不假装出声）；
   *   配了 → 引擎 tts 用它合成 mp3，成功回音频字节、失败回 502{error}（前端可再退回浏览器嗓音兜底）。
   * 复用引擎 tts.generate_speech（长文自动分段·绝不截断丢字），与对话里的 make_speech 同一套实现。
   */
  r.post('/tts', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { text?: string; voiceId?: string; speed?: number };
    const text = String(body.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: '没有可朗读的文字' });
      return;
    }
    // 语音用途钉到「本地」：直接走本机 Kokoro 合成（纯离线不花钱）。没就位 → 回 {noModel:true} 让前端退回浏览器嗓音，
    // 与「无云端语音模型」同一优雅降级；真合成失败 → 502。**绝不再扫云端语音模型**（用户明确选了本地）。
    if (store.isLocalRole(a.workspaceKey, 'voice')) {
      const voice = String(body.voiceId ?? '').trim() || undefined;
      return respondLocal(res, text, voice, true);
    }
    const speechGen = resolveSpeechGen(store, a.workspaceKey);
    if (!speechGen) {
      res.json({ noModel: true }); // 无语音模型 → 前端退回浏览器内置嗓音
      return;
    }
    const voiceId = String(body.voiceId ?? '').trim() || undefined;
    const speed = typeof body.speed === 'number' && isFinite(body.speed) ? body.speed : undefined;
    const { data, error } = await runEngineTts({ speechGen, text, voiceId, speed }, { client: res, owner: a.username });
    if (data?.b64) {
      const buf = Buffer.from(data.b64, 'base64');
      res.setHeader('Content-Type', data.mime || 'audio/mpeg');
      res.setHeader('Content-Length', String(buf.length));
      res.end(buf);
    } else {
      res.status(502).json({ error: error || '语音合成失败' });
    }
  });

  /**
   * 微软在线嗓音·嗓音清单（用户 2026-07-08「把所有 edge tts 嗓音都加进去」）：
   * 前端「朗读用 → 微软在线嗓音」的下拉从这里取全部神经嗓音；优先联网拉微软目录（后端缓存 1 小时），
   * 拉不到就返回内置中文清单兜底（source:'builtin'），下拉绝不空着。纯只读、不外发用户数据。
   */
  r.get('/tts/edge/voices', requireAuth, requirePermission('chat'), async (_req, res) => {
    const { voices, source } = await listEdgeVoices();
    res.json({ ok: true, source, voices });
  });
  /**
   * 微软在线嗓音·朗读 / 文字转语音（用户 2026-07-08）：把这条回复交给微软 Edge「大声朗读」那套
   * 真人级神经嗓音在线合成成 MP3（免费、无需任何密钥；Chrome 网页里的系统嗓音只有 3 个且机械，故靠联网补齐）。
   *   合成成功 → 回 audio/mpeg 字节；
   *   握手 403（数据中心/受限网络出口的反爬闸）/ 网络到不了微软 / 超时 → 回 502{error}
   *     （前端据此**自动退回浏览器系统嗓音**把这句念完，朗读绝不哑火）。
   */
  r.post('/tts/edge', requireAuth, requirePermission('chat'), async (req, res) => {
    const body = (req.body ?? {}) as { text?: string; voice?: string; rate?: number };
    const text = String(body.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: '没有可朗读的文字' });
      return;
    }
    const voice = String(body.voice ?? '').trim() || undefined;
    const rate = typeof body.rate === 'number' && isFinite(body.rate) ? body.rate : undefined;
    const out = await synthEdge(text, voice || 'zh-CN-XiaoxiaoNeural', { rate });
    if (out.ok && out.audio && out.audio.length) {
      res.setHeader('Content-Type', out.mime || 'audio/mpeg');
      res.setHeader('Content-Length', String(out.audio.length));
      res.end(out.audio);
    } else {
      res.status(502).json({ error: out.error || '微软在线语音合成失败' });
    }
  });

  /**
   * 声音克隆（用户 2026-07-03「有个声音克隆按钮，按了就开麦克风，说够时长就把用户的音色克隆下来」）：
   * 收 {audio}＝麦克风录的 WAV（base64，可带 data: 前缀），按 engine 分两路：
   *   engine='local' → 本机 Kokoro 不支持声音克隆（它没有参考音频编码能力，旧 MOSS 克隆音色已随旧模型移除）——
   *     本地服务会如实回 400 人话，这里原样透传给用户；
   *   其余（默认）→ 引擎 tts-clone 上传到 MiniMax 平台克隆（平台硬约束如实执行：≥10 秒、<20MB；
   *     克隆免费、克隆音色首次合成平台收一次性使用费约 ¥9.9——前端如实告知）→ 回 {voiceId}。
   */
  r.post('/tts/clone', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { audio?: string; voiceId?: string; engine?: string };
    let b64 = String(body.audio ?? '').trim();
    if (!b64) {
      res.status(400).json({ error: '没有收到录音数据' });
      return;
    }
    if (b64.includes(',')) b64 = b64.slice(b64.indexOf(',') + 1); // 剥掉 data:audio/wav;base64, 前缀
    let buf: Buffer;
    try {
      buf = Buffer.from(b64, 'base64');
    } catch {
      res.status(400).json({ error: '录音数据格式不对' });
      return;
    }
    // 必须是真 WAV（前端 wavenc 出的就是 RIFF/WAVE）：坏字节早拦，绝不带着垃圾去请求平台/本地模型。
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      res.status(400).json({ error: '录音数据不是有效的 WAV（请用麦克风重录）' });
      return;
    }
    if (buf.length > 20 * (1 << 20)) {
      res.status(400).json({ error: '录音超过 20MB（平台上限），请缩短录音后重试' });
      return;
    }
    if (String(body.engine ?? '').trim() === 'local') {
      // 本地克隆：不需要任何模型配置（离线免费）；录音不合规回 400 带人话、模型没就位回 503（前端如实提示）。
      const out = await localTtsClone(buf);
      if (out.ok && out.voice) {
        res.json({ voiceId: out.voice, label: out.displayName || out.voice });
      } else if (out.notReady) {
        res.status(503).json({ error: out.error || '本地语音合成模型未就位' });
      } else {
        res.status(out.badInput ? 400 : 502).json({ error: out.error || '本地声音克隆失败' });
      }
      return;
    }
    const speechGen = resolveSpeechGen(store, a.workspaceKey);
    if (!speechGen) {
      res.status(400).json({ error: '还没配置语音合成大模型——请先在「模型 → 声音 → 语音合成」配好 MiniMax 再来克隆' });
      return;
    }
    const voiceId = String(body.voiceId ?? '').trim() || undefined;
    const { data, error } = await runEngineTtsClone({ speechGen, audioB64: buf.toString('base64'), voiceId }, { client: res, owner: a.username });
    if (data?.voiceId) {
      res.json({ voiceId: data.voiceId });
    } else {
      res.status(502).json({ error: error || '声音克隆失败' });
    }
  });

  /**
   * 本地语音合成状态（用户 2026-07-03「本地多模态里的语音合成作为朗读语音第三档」；2026-07-21 起为 Kokoro-82M）：
   * 只探本机 38086 那口在不在、模型加载好没、有哪些内置音色——好让「使用体验 → 朗读语音」如实显示
   * 「本地语音合成」这一档能不能选。全程本机直连、不外发，纯只读探活。
   */
  r.get('/tts/local/status', requireAuth, requirePermission('chat'), async (_req, res) => {
    res.json(await localTtsStatus());
  });
  /**
   * 本地朗读 / 文字转语音（用户 2026-07-03）：把这条回复交给本机 Kokoro 念成人声 WAV（纯 CPU 离线、不花钱、不出网）。
   *   模型没就位 / 服务没起 → 回 503{error}（前端据此退回浏览器内置嗓音，绝不假装出声）；
   *   合成成功 → 回 audio/wav 字节；失败 → 回 502{error}。
   * 长文由本地服务按句切分再拼接（绝不截断丢字），与云端语音合成大模型那档并列、互不影响。
   */
  r.post('/tts/local', requireAuth, requirePermission('chat'), async (req, res) => {
    const body = (req.body ?? {}) as { text?: string; voice?: string };
    const text = String(body.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: '没有可朗读的文字' });
      return;
    }
    const voice = String(body.voice ?? '').trim() || undefined;
    return respondLocal(res, text, voice);
  });

  /**
   * 麦克风语音输入 → 文字（用户 2026-07-03 起，2026-07-08 加云端识别）：把浏览器录的一小段 WAV 转成文字回填到输入框。
   *   收 {audio}＝ base64 的 WAV（可带 data:audio/wav;base64, 前缀，会自动剥掉）；
   *   校验必须是真 WAV（RIFF/WAVE 头，避免把 webm/其它格式塞给只吃 PCM WAV 的 ASR）；
   *   **优先走配置的云端语音识别大模型**（火山方舟豆包 doubao-seed-asr-2.0，填好方舟密钥即自动配好）；
   *   配了云端就**一路走云端**：识别失败如实上浮（502），绝不偷偷拉起本机兜底、连预热都不做
   *   （用户 2026-07-08 明令：选云就是图不占本机内存、并发不挤本机）；没配云端才用本机免费识别(SenseVoice)兜底；
   *   两条都不通才如实报错（503 本机没就位 / 502 都失败）；成功 → {text, engine:'cloud'|'local'}。
   */
  r.post('/asr', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { audio?: string };
    let b64 = String(body.audio ?? '').trim();
    if (!b64) {
      res.status(400).json({ error: '没有收到语音数据' });
      return;
    }
    if (b64.includes(',')) b64 = b64.slice(b64.indexOf(',') + 1); // 剥掉 data:audio/wav;base64, 前缀
    let buf: Buffer;
    try {
      buf = Buffer.from(b64, 'base64');
    } catch {
      res.status(400).json({ error: '语音数据格式不对' });
      return;
    }
    // 必须是真 WAV：本机 SenseVoice 用 Python wave.open 读 PCM WAV；火山极速版也收 WAV。喂 webm/其它格式一律早拦。
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      res.status(400).json({ error: '语音数据不是有效的 WAV（请用麦克风重录）' });
      return;
    }
    // ① 选了云端语音识别，就**只走云端**：填好方舟密钥会自动把 doubao-seed-asr-2.0 配成「语音识别」用途，这里解析得到即认定"用户要云端"。
    //    用户 2026-07-08：选云模型的本意就是**不占本地内存**、且几百人并发时本地会排队——所以选了云端，本机语音识别一步都不碰
    //    （不预热、不兜底、不唤醒）。这段没出字＝当没听清丢掉；云端真报错＝如实上浮(502)，绝不偷偷把本机拉起来顶上（那会白占内存）。
    const asrGen = resolveAsrGen(store, a.workspaceKey);
    if (asrGen) {
      const { data, error } = await runEngineAsr({ asrGen, audioB64: buf.toString('base64'), format: 'wav' }, { client: res, owner: a.username });
      // 静音/杂音幻觉过滤：整段只是英文口水词(The/Yeah/Okay/I…)或纯标点就当没听清，绝不把用户没说的词回填。
      const text = cleanAsrText(data?.text || '');
      if (text) {
        res.json({ text, engine: 'cloud' });
        return;
      }
      // 配了云端但这段没出字：真出错→如实上浮；只是这段没人声/被判口水词→回空串当没听清（继续录下一段）。都绝不落本机。
      if (error) {
        res.status(502).json({ error: `云端语音识别未成功：${error}` });
      } else {
        res.json({ text: '', engine: 'cloud' });
      }
      return;
    }
    // ② 没配云端语音识别，才用本机免费识别兜底（按需自启，实测约 3.4 秒）：麦克风绝不哑；拉不起（没装包/云端精简包）才 503。
    if (!(await localEnsureAsrUp())) {
      res.status(503).json({
        error: `本机语音识别没能就位：${installHint('voice', '请确认已安装「本地多模态」包（含语音识别模型）；')}装好后说话时会自动启动、不用手动开`,
      });
      return;
    }
    const out = await localTranscribeBytes(buf);
    if (out.ok) {
      // 本机识别同样过滤静音/杂音幻觉：只有口水词/纯标点就回空串，前端当「没听清」不上屏。
      res.json({ text: cleanAsrText(out.text || ''), engine: 'local' });
    } else {
      res.status(502).json({ error: out.error || '语音识别失败' });
    }
  });

  /**
   * 语音识别预热（按需启停配套）：前端一按下麦克风就打这一枪，后台先把本机语音识别拉起来——
   * 启动的 3~5 秒藏进用户说话的时间里，说完第一段时服务已就绪，几乎无感。
   * 打了就回（fire-and-forget），绝不让按下麦克风这一下等启动。
   * **只在「没配云端语音识别」时才预热本机**（用户 2026-07-08）：选了云端语音识别，本机连热身都不做——
   * 免得白占电脑内存；几百人并发也不必挤本机（那会排队），一律走云端。
   */
  r.post('/asr/prewarm', requireAuth, requirePermission('chat'), (_req, res) => {
    const a = getAuth(res)!;
    if (!resolveAsrGen(store, a.workspaceKey)) {
      void localEnsureAsrUp().catch(() => {});
    }
    res.json({ ok: true });
  });

  return r;
}
