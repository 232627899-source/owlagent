/**
 * 微软 Edge 在线语音合成（朗读第四档「微软在线嗓音」·免费·联网·神经嗓音）。
 *
 * 由来（用户 2026-07-08）：「朗读用的浏览器嗓音，也把所有的 edge tts 嗓音都加进去，
 * 现在只有三个太少了，而且这三个的真实度很低。」——Chrome 网页里的 speechSynthesis 只能拿到本机
 * 三个系统嗓音（Huihui/Kangkang/Yaoyao，机械音），这是浏览器的硬限制、加不进神经嗓音。要用微软
 * Edge「大声朗读」那套真人级神经嗓音，音频只能由后端联网合成、再把音频回传给前端播放。本模块即做这件事。
 *
 * 协议（与微软 Edge 浏览器「大声朗读」同款服务）：
 *   · 目录：GET speech.platform.bing.com/.../voices/list（普通 HTTPS，拿全部嗓音清单）；
 *   · 合成：WSS speech.platform.bing.com/.../edge/v1，URL 带反爬令牌 Sec-MS-GEC；连上后先发一帧
 *     speech.config（要 MP3），再发一帧 SSML；服务端把 MP3 分片以**二进制帧**回传，收到 Path:turn.end
 *     文本帧即合成完毕。二进制帧的接收由净室 RawWebSocket 承接（不引第三方 ws 依赖）。
 *
 * 诚实边界：微软这条合成端点对**数据中心 IP** 有反爬闸（我在测试机实测握手 403）；在用户本机这种
 * 家庭/公司网络上是 Edge 浏览器每天在用的正常服务、可用。万一本机网络到不了微软，合成会失败——前端
 * 会**自动退回浏览器系统嗓音**把这句念完，朗读绝不哑火（与语音合成大模型/本地语音合成两档同样的兜底）。
 */
import crypto from 'node:crypto';
import { RawWebSocket } from '../channels/raw-ws.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('edge-tts');

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const SEC_MS_GEC_VERSION = '1-130.0.2849.68';
const SYNTH_ORIGIN = 'speech.platform.bing.com';
const SYNTH_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const VOICES_URL = `https://${SYNTH_ORIGIN}/consumer/speech/synthesize/readaloud/voices/list`;
const AUDIO_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';

/** 合成/目录请求共用的 Edge 浏览器伪装头（与微软官方「大声朗读」握手一致）。 */
function edgeHeaders(): Record<string, string> {
  return {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: 'chrome-extension://jdiccldimpahkfhgcbeahhmjcakjlbcm',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    'User-Agent': CHROME_UA,
  };
}

// —————————————————————— 纯函数（便于离线门禁逐字节钉死）——————————————————————

/**
 * Sec-MS-GEC 反爬令牌：把 Unix 秒换成 Windows 100 纳秒时钟（1601 纪元起）、按 5 分钟向下取整，
 * 拼上信任令牌做 SHA-256、取大写十六进制。与微软 Edge 客户端算法一致（每 5 分钟一变）。
 */
export function secMsGec(nowMs: number): string {
  let sec = Math.floor(nowMs / 1000) + 11644473600; // 1970→1601 纪元偏移（秒）
  sec -= sec % 300; // 5 分钟向下取整
  const ticks = BigInt(sec) * 10000000n; // 秒 → 100ns 计（×1e7）
  return crypto.createHash('sha256').update(ticks.toString() + TRUSTED_CLIENT_TOKEN, 'ascii').digest('hex').toUpperCase();
}

/** 语速倍率(0.5~2.0) → SSML rate 百分比串：1.0→+0%、1.5→+50%、0.5→-50%，夹在 -50%~+100%。 */
export function rateToPercent(mult: number): string {
  const m = typeof mult === 'number' && isFinite(mult) ? mult : 1;
  let pct = Math.round((Math.min(2, Math.max(0.5, m)) - 1) * 100);
  pct = Math.min(100, Math.max(-50, pct));
  return (pct >= 0 ? '+' : '') + pct + '%';
}

/** 转义 XML/SSML 里的 & < > " '，防注入、防坏掉 XML。 */
export function escapeSsml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 从嗓音 ShortName 取语言标签：zh-CN-XiaoxiaoNeural → zh-CN；取不到回退 zh-CN。 */
export function langOfVoice(voice: string): string {
  const m = /^([a-z]{2,3}-[A-Za-z]{2,})/.exec(String(voice || ''));
  return m ? m[1] : 'zh-CN';
}

/** speech.config 首帧：告诉服务端要 MP3、不要多余的词/句边界元数据。 */
export function buildConfigMessage(now: Date = new Date()): string {
  const cfg = {
    context: {
      synthesis: {
        audio: {
          metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
          outputFormat: AUDIO_FORMAT,
        },
      },
    },
  };
  return `X-Timestamp:${now.toString()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${JSON.stringify(cfg)}`;
}

/** SSML 合成帧：voice＝ShortName（如 zh-CN-XiaoxiaoNeural），ratePct＝rateToPercent 的结果。 */
export function buildSsmlMessage(
  reqId: string,
  text: string,
  voice: string,
  ratePct: string,
  now: Date = new Date(),
): string {
  const lang = langOfVoice(voice);
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>` +
    `<voice name='${voice}'><prosody pitch='+0Hz' rate='${ratePct}' volume='+0%'>${escapeSsml(text)}</prosody></voice></speak>`;
  return `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${now.toString()}Z\r\nPath:ssml\r\n\r\n${ssml}`;
}

/**
 * 解析一段二进制音频帧：微软的二进制帧格式＝前 2 字节大端头长 + 头文本 + 音频体。
 * 头里 Path:audio 才是音频分片；返回音频切片，非音频帧/残帧回 null。
 */
export function parseAudioFrame(payload: Buffer): Buffer | null {
  if (!payload || payload.length < 2) return null;
  const headerLen = payload.readUInt16BE(0);
  const headerEnd = 2 + headerLen;
  if (headerEnd > payload.length) return null;
  const header = payload.toString('utf-8', 2, headerEnd);
  if (!/Path:\s*audio/i.test(header)) return null;
  return payload.subarray(headerEnd);
}

// —————————————————————— 语音目录 ——————————————————————

export interface EdgeVoice {
  id: string; // ShortName，如 zh-CN-XiaoxiaoNeural（合成时当 voice 用）
  label: string; // 面板里显示的友好名
  lang: string; // Locale，如 zh-CN
  gender: string; // Female | Male
}

/** 常见中文嗓音的友好中文名（微软 Edge 神经嗓音的通用译名）。取不到的用罗马名兜底。 */
const ZH_FRIENDLY: Record<string, string> = {
  'zh-CN-XiaoxiaoNeural': '晓晓（女·普通话）',
  'zh-CN-XiaoyiNeural': '晓伊（女·普通话）',
  'zh-CN-YunjianNeural': '云健（男·普通话）',
  'zh-CN-YunxiNeural': '云希（男·普通话）',
  'zh-CN-YunxiaNeural': '云夏（男·普通话）',
  'zh-CN-YunyangNeural': '云扬（男·普通话·新闻）',
  'zh-CN-liaoning-XiaobeiNeural': '晓北（女·东北官话）',
  'zh-CN-shaanxi-XiaoniNeural': '晓妮（女·陕西话）',
  'zh-HK-HiuGaaiNeural': '曉佳（女·粤语·香港）',
  'zh-HK-HiuMaanNeural': '曉曼（女·粤语·香港）',
  'zh-HK-WanLungNeural': '雲龍（男·粤语·香港）',
  'zh-TW-HsiaoChenNeural': '曉臻（女·台湾）',
  'zh-TW-HsiaoYuNeural': '曉雨（女·台湾）',
  'zh-TW-YunJheNeural': '雲哲（男·台湾）',
};

/** 微软目录里几种中文 Locale 的更贴切叫法（普通话/粤语/台湾比"中文·中国"更准）。其余语言走 Intl 现取。 */
const LOCALE_CN: Record<string, string> = {
  'zh-CN': '中文·普通话',
  'zh-HK': '中文·粤语（香港）',
  'zh-TW': '中文·台湾',
};

/**
 * Locale（如 en-US）→「语言·地区」中文名（英语·美国）：语言与地区都走运行环境内置 Intl.DisplayNames
 * （Chrome/Edge/Node 都带·覆盖全部语言与地区、无需手维护映射表），取不到就优雅回退语言/地区代码大写。
 * 中文几种地区用更贴切的 LOCALE_CN（普通话/粤语/台湾）。让 300+ 外语嗓音在下拉里对中文用户可读（en-US→英语·美国）。
 */
function localeNameZh(locale: string): string {
  const raw = String(locale || '').trim();
  if (LOCALE_CN[raw]) return LOCALE_CN[raw];
  const parts = raw.split('-');
  const base = (parts[0] || '').toLowerCase();
  const region = (parts[1] || '').toUpperCase();
  let langName = base ? base.toUpperCase() : raw;
  try {
    const n = new Intl.DisplayNames(['zh'], { type: 'language' }).of(base);
    if (n && n.toLowerCase() !== base) langName = n;
  } catch {
    /* 老环境没有 Intl.DisplayNames，回退语言代码 */
  }
  if (!region) return langName;
  let regionName = region;
  try {
    const n = new Intl.DisplayNames(['zh'], { type: 'region' }).of(region);
    if (n && n.toUpperCase() !== region) regionName = n;
  } catch {
    /* 回退地区代码 */
  }
  return `${langName}·${regionName}`;
}

/** 目录/内置列表：中文嗓音排最前（zh-CN → zh-HK → zh-TW），其余按 Locale 字母序。 */
function sortVoices(list: EdgeVoice[]): EdgeVoice[] {
  const zhRank = (l: string): number => (l === 'zh-CN' ? 0 : l === 'zh-HK' ? 1 : l === 'zh-TW' ? 2 : 99);
  return list.slice().sort((a, b) => {
    const za = a.lang.startsWith('zh') ? zhRank(a.lang) : 100;
    const zb = b.lang.startsWith('zh') ? zhRank(b.lang) : 100;
    if (za !== zb) return za - zb;
    if (a.lang !== b.lang) return a.lang.localeCompare(b.lang);
    return a.id.localeCompare(b.id);
  });
}

/** 内置兜底列表（取不到微软目录时用）：全部中文神经嗓音 + 两个常用英文嗓音。 */
export const BUILTIN_EDGE_VOICES: EdgeVoice[] = sortVoices(
  [
    ...Object.keys(ZH_FRIENDLY).map((id) => ({ id, label: ZH_FRIENDLY[id], lang: langOfVoice(id), gender: /女|Hiu|Xiao|Hsiao/.test(ZH_FRIENDLY[id]) ? 'Female' : 'Male' })),
    { id: 'en-US-AriaNeural', label: 'Aria（女·英语·美国）', lang: 'en-US', gender: 'Female' },
    { id: 'en-US-GuyNeural', label: 'Guy（男·英语·美国）', lang: 'en-US', gender: 'Male' },
  ],
);

/** 给一条嗓音编友好名：中文用译名表；其它语言＝ShortName 末段人名 +「语言·地区」中文名（Aria（女·英语·美国））。 */
function labelFor(shortName: string, locale: string, gender: string): string {
  if (ZH_FRIENDLY[shortName]) return ZH_FRIENDLY[shortName];
  const person = shortName.replace(/Neural$/, '').split('-').pop() || shortName;
  const g = gender === 'Female' ? '女' : gender === 'Male' ? '男' : '';
  const loc = localeNameZh(locale);
  return g ? `${person}（${g}·${loc}）` : `${person}（${loc}）`;
}

/** 把微软目录 JSON 映射成我们用的列表；坏数据一律跳过、绝不炸。 */
export function mapVoices(raw: unknown): EdgeVoice[] {
  if (!Array.isArray(raw)) return [];
  const out: EdgeVoice[] = [];
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue;
    const rec = v as Record<string, unknown>;
    const id = String(rec.ShortName ?? '').trim();
    if (!id) continue;
    const locale = String(rec.Locale ?? langOfVoice(id)).trim();
    const gender = String(rec.Gender ?? '').trim();
    out.push({ id, label: labelFor(id, locale, gender), lang: locale, gender });
  }
  return sortVoices(out);
}

let voicesCache: { at: number; voices: EdgeVoice[]; source: 'live' | 'builtin' } | null = null;
const VOICES_TTL_MS = 60 * 60 * 1000; // 目录基本不变，缓存 1 小时，别每次开面板都打微软

/** 取全部 Edge 嗓音：优先联网拉微软目录（缓存 1 小时）；拉不到用内置中文清单兜底，绝不空面板。 */
export async function listEdgeVoices(): Promise<{ voices: EdgeVoice[]; source: 'live' | 'builtin' }> {
  const now = Date.now();
  if (voicesCache && now - voicesCache.at < VOICES_TTL_MS && voicesCache.voices.length) {
    return { voices: voicesCache.voices, source: voicesCache.source };
  }
  try {
    const gec = secMsGec(now);
    const url = `${VOICES_URL}?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15000);
    let voices: EdgeVoice[] = [];
    try {
      const resp = await fetch(url, { headers: edgeHeaders(), signal: ac.signal });
      if (resp.ok) voices = mapVoices(await resp.json());
    } finally {
      clearTimeout(timer);
    }
    if (voices.length) {
      voicesCache = { at: now, voices, source: 'live' };
      return { voices, source: 'live' };
    }
  } catch (e) {
    log.warn('拉取微软嗓音目录失败，用内置清单兜底：%s', (e as Error)?.message || e);
  }
  // 联网拿不到 → 内置中文清单兜底（短缓存，网络恢复后下次再试联网）
  voicesCache = { at: now - (VOICES_TTL_MS - 60 * 1000), voices: BUILTIN_EDGE_VOICES, source: 'builtin' };
  return { voices: BUILTIN_EDGE_VOICES, source: 'builtin' };
}

// —————————————————————— 合成 ——————————————————————

export interface EdgeSynthResult {
  ok: boolean;
  audio?: Buffer;
  mime?: string;
  error?: string;
}

/**
 * 联网合成一段文字为 MP3（走微软 Edge「大声朗读」WSS）。
 *   成功 → { ok:true, audio, mime:'audio/mpeg' }；
 *   失败（握手 403 反爬 / 网络不通 / 超时 / 没回音频）→ { ok:false, error }（前端据此退回浏览器系统嗓音）。
 */
export async function synthEdge(
  text: string,
  voice: string,
  opts: { rate?: number; timeoutMs?: number } = {},
): Promise<EdgeSynthResult> {
  const clean = String(text ?? '').trim();
  if (!clean) return { ok: false, error: '没有可朗读的文字' };
  const shortName = String(voice ?? '').trim() || 'zh-CN-XiaoxiaoNeural';
  const timeoutMs = opts.timeoutMs ?? 20000;
  const ratePct = rateToPercent(opts.rate ?? 1);

  const gec = secMsGec(Date.now());
  const connId = crypto.randomUUID().replace(/-/g, '');
  const url =
    `wss://${SYNTH_ORIGIN}${SYNTH_PATH}` +
    `?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${gec}` +
    `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;

  return await new Promise<EdgeSynthResult>((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let ws: RawWebSocket | null = null;
    const finish = (r: EdgeSynthResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch { /* ignore */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: '语音合成超时（本机到微软的网络可能不通）' }), timeoutMs);

    try {
      ws = new RawWebSocket(url, { headers: edgeHeaders(), timeoutMs });
    } catch (e) {
      finish({ ok: false, error: `无法连接微软在线语音：${(e as Error)?.message || e}` });
      return;
    }
    ws.addEventListener('open', () => {
      try {
        ws!.send(buildConfigMessage());
        ws!.send(buildSsmlMessage(connId, clean, shortName, ratePct));
      } catch (e) {
        finish({ ok: false, error: `发送合成请求失败：${(e as Error)?.message || e}` });
      }
    });
    ws.addEventListener('message', (ev) => {
      const m = ev as { data?: string | Buffer; binary?: boolean };
      if (m.binary && Buffer.isBuffer(m.data)) {
        const audio = parseAudioFrame(m.data);
        if (audio && audio.length) chunks.push(audio);
      } else if (typeof m.data === 'string' && /Path:\s*turn\.end/i.test(m.data)) {
        if (chunks.length) finish({ ok: true, audio: Buffer.concat(chunks), mime: 'audio/mpeg' });
        else finish({ ok: false, error: '微软没有回传音频（可能是嗓音名不对或该嗓音暂不可用）' });
      }
    });
    ws.addEventListener('error', (ev) => {
      const msg = String((ev as { message?: string }).message || '连接出错');
      // 握手 403＝微软对该网络出口的反爬闸（数据中心 IP 常见）；家庭/公司网络一般正常，如实提示 + 兜底
      const hint = /403|握手被拒/.test(msg)
        ? '微软在线语音这次没放行（多为数据中心/受限网络出口）——已自动退回系统嗓音；换到能上外网的普通网络即可用'
        : msg;
      finish({ ok: false, error: hint });
    });
    ws.addEventListener('close', () => {
      if (settled) return;
      if (chunks.length) finish({ ok: true, audio: Buffer.concat(chunks), mime: 'audio/mpeg' });
      else finish({ ok: false, error: '连接在合成完成前关闭了' });
    });
  });
}
