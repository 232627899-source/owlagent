/** 管理页、选择器、自动分配与实际请求共用的纯函数。不要从这里导入文件、密钥或网络模块。 */
import { firstRanked } from './model-order.js';
import { relayCat, mediaInputs } from './relay-catalog.js';
import { isZeroTokenBase, zeroTokenRoles } from './zero-token-catalog.js';

/** 用途：对话/编程＝通用大模型；生图/生视频/生3D/语音合成/语音识别/音乐/向量＝各自专用模型。 */
export type UsageRole = 'chat' | 'coding' | 'image' | 'video' | 'threed' | 'voice' | 'asr' | 'music' | 'embedding' | 'translate';

// —— 各用途「能干这活」的模型名识别（前后端并集，最全口径）——
/** 生图模型：OpenAI(image/dall-e) + 火山方舟/豆包(seedream/seededit) + flux/SD 系 + midjourney/imagen 等。 */
export const IMG_RE = /image(?![-_. ]?(?:chat|understanding|qa|analysis|caption)(?:$|[-_. ]|\d))|dall[\s.-]?e|seedream|seededit|flux|stable.?diffusion|sdxl|gpt-image|midjourney|imagen|生图|绘图|绘画|(?:图像|图片)(?:生成|编辑)|生成(?:图像|图片)/i;
/** 视频模型：seedance/sora/kling(可灵)/runway/veo/wanx/hailuo(海螺)/即梦 + t2v/i2v/s2v 等。 */
export const VIDEO_RE = /video(?![-_. ]?(?:chat|understanding|qa|analysis|caption)(?:$|[-_. ]|\d))|seedance|sora|kling|runway|veo|wan[\s.-]?x|hailuo|海螺|可灵|即梦|t2v|i2v|s2v|生视频|视频生成|生成视频/i;
/** 生3D 模型：火山方舟 seed3d/hyper3d/hitem3d + tripo3d/hunyuan3d 等，及名字里带独立「3d」的（如 xxx-3d）。
 *  刻意不认中文「立体/三维」——「立体」会撞语音的「立体声」，「三维」太泛易误伤；这三个真身型号靠 seed3d/hyper3d/hitem3d 稳命中。 */
export const THREED_RE = /seed3d|hyper3d|hitem3d|tripo3d|hunyuan3d|\b3d\b|三维(?:模型)?生成|三维建模|生成三维/i;
/** 语音合成(TTS)模型：tts/speech/seed-tts/cosyvoice/sambert/t2a/配音/朗读 等。 */
export const VOICE_RE = /tts|voice|speech|seed-tts|cosy[\s.-]?voice|sambert|t2a|配音|语音合成|朗读|(?:文字|文本)转语音/i;
/** 语音识别(ASR)模型：asr/seed-asr/whisper/sensevoice/paraformer/听写/转写 等——与语音合成分家（doubao-seed-asr-2.0 归此，doubao-seed-tts-2.0 归 VOICE_RE）。 */
export const ASR_RE = /\basr\b|seed-asr|whisper|sensevoice|paraformer|语音识别|录音识别|听写|转写|(?:语音|录音)转(?:文字|文本)|speech[-_. ]?to[-_. ]?text|\bstt\b/i;
/** 音乐生成模型：music/song/音乐/歌曲/乐曲/suno/udio 等。 */
export const MUSIC_RE = /music|song|音乐|歌曲|唱歌|写歌|作曲|乐曲|配乐|suno|(?:^|[^a-z])udio(?=$|[^a-z])/i;
/** 向量模型：只做嵌入、不能聊天/写代码（系统走内置本地中文向量，远程 embedding 不混入对话/媒体）。 */
export const EMBED_RE = /^(?!.*(?:rerank|重排)).*(?:embed|向量|bge)/i;
/** 重排模型：只给检索结果打分排序，不能聊天/写代码。 */
export const RERANK_RE = /rerank|重排/i;

const TEXT_ROLES: readonly UsageRole[] = ['chat', 'coding', 'translate'];
const ARK_TRANSLATE = /^(?:doubao-)?seed-translation(?:-|$)/i;

export function modelPurposes(model: string, type: string, baseURL?: string): UsageRole[] {
  if (!model?.trim()) return [];
  const id = model.trim().normalize('NFKC').toLowerCase();
  const leaf = id.slice(id.lastIndexOf('/') + 1) || id;
  if (RERANK_RE.test(leaf) || /(?:^|[-_.])(?:realtime|moderation)(?:[-_.]|$)|^computer-use-/.test(leaf)) return [];
  if (ARK_TRANSLATE.test(leaf)) {
    try {
      const host = new URL(baseURL || '').hostname;
      return type === 'openai-compatible' && /(?:^|\.)(?:volces\.com|bytepluses\.com)$/.test(host) ? ['translate'] : [];
    } catch { return []; }
  }
  if (/^(?:hy-mt\d|hunyuan-mt|qwen-mt-)/.test(leaf)) return ['translate'];
  const isZero = isZeroTokenBase(baseURL);
  if (isZero) {
    const roles = zeroTokenRoles(id);
    if (roles.length) {
      const purposes = roles.includes('chat') ? [...TEXT_ROLES, ...roles.filter(r => r !== 'chat')] : [...roles];
      return purposes.filter(k => k !== 'embedding' || type === 'openai-compatible') as UsageRole[];
    }
  }
  const catalog = relayCat(id);
  if (catalog) return [catalog];
  if (EMBED_RE.test(leaf)) return type === 'openai-compatible' ? ['embedding'] : [];
  if (ASR_RE.test(leaf) || /(?:^|[-_.])transcribe(?:[-_.]|$)/.test(leaf)) return ['asr'];
  if (VOICE_RE.test(leaf) || /(?:^|[-_.])dubbing(?:[-_.]|$)/.test(leaf)) return ['voice'];
  if (MUSIC_RE.test(leaf)) return ['music'];
  if (THREED_RE.test(leaf)) return ['threed'];
  if (/(?:^|[-_.])(?:t2v|i2v|s2v|image-to-video)(?:[-_.]|$)/.test(leaf)) return ['video'];
  if (IMG_RE.test(leaf)) return ['image'];
  if (VIDEO_RE.test(leaf)) return ['video'];
  // 零词元的未知 ID 不当作可用的对话接口，其他自定义接入保留文本别名。
  return isZero ? [] : [...TEXT_ROLES];
}

export function modelFitsRole(model: string, type: string, role: UsageRole, baseURL?: string): boolean {
  return modelPurposes(model, type, baseURL).includes(role);
}

// 方舟第八至十批已下线的旧快照。限官方直连及精确 ID，兼容网关和自定义别名不受影响。
// https://docs.volcengine.com/docs/ark/model-deprecation-notice?lang=zh
const retiredArk = new Set([
  'doubao-seedance-1-0-lite-i2v-250428', 'doubao-seedance-1-0-lite-t2v-250428',
  'kimi-k2-250905', 'kimi-k2-thinking-251104', 'kimi-k2-5-260127', 'glm-4-7-251222',
  'deepseek-v4-flash-260425', 'deepseek-v3-2-251201', 'doubao-seed-code-preview-251028',
  'doubao-seed-1-8-251228', 'doubao-seed-1-6-vision-250815', 'doubao-seed-1-6-250615',
  'doubao-seed-1-6-251015', 'doubao-seed-1-6-flash-250828', 'doubao-seed-1-6-flash-250615',
  'doubao-1-5-lite-32k-250115', 'doubao-1-5-vision-pro-32k-250115', 'doubao-1-5-pro-32k-250115',
  'doubao-1-5-pro-32k-character-250715', 'doubao-seedance-1-5-pro-251215',
  'doubao-seed-2-0-lite-260215', 'doubao-seed-2-0-mini-260215', 'doubao-seedance-1-0-pro-250528',
  'doubao-seed-2-0-code-preview-260215', 'doubao-seedream-4-0-250828', 'doubao-seedream-4-5-251128',
  'doubao-seedream-5-0-lite-260128', 'doubao-seedream-5-0-260128', 'glm-5-1-260428', 'deepseek-v4-pro-260425',
]);

function retiredModel(model: string, baseURL?: string): string | undefined {
  if (!baseURL || !(retiredArk.has(model) || model === 'music-1.5')) return;
  try {
    const url = new URL(baseURL);
    const path = url.pathname.replace(/\/+$/, '');
    if (retiredArk.has(model) && url.host === 'ark.cn-beijing.volces.com' && path === '/api/v3') {
      return '火山方舟已下线此版本，请选择其他型号。';
    }
    if (model === 'music-1.5' && ['api.minimaxi.com', 'api.minimax.io'].includes(url.host) &&
        (!path || path === '/v1' || path === '/v1/music_generation')) {
      return 'MiniMax 已停止提供此音乐版本，请选择已开通的音乐模型。';
    }
  } catch { /* 不能单凭别名判断第三方网关的服务状态。 */ }
}

/** 分类描述厂商提供的能力，分配还要检查本机是否实现了相应输入协议。 */
export function modelRouteIssue(model: string, role: UsageRole, baseURL?: string): string | undefined {
  const retired = retiredModel(model, baseURL);
  if (retired) return retired;
  if ((role === 'image' || role === 'voice') && /^(?:gpt-|dall-e)/i.test(model)) {
    try {
      if (/(?:^|\.)(?:minimaxi\.com|minimax\.(?:cn|io|chat))$/.test(new URL(baseURL || '').hostname)) {
        return '当前 MiniMax 接口不支持此型号，请选择与服务商匹配的模型。';
      }
    } catch { /* 地址由服务商表单单独检查。 */ }
  }
  const leaf = model.slice(model.lastIndexOf('/') + 1).toLowerCase();
  if (role === 'video' && leaf === 'yt-video-humanactor') {
    return '这是人像驱动接口，需要专用音频和人物素材，不能用于通用视频生成。';
  }
  if (role === 'threed' && leaf === 'hy-world2-scene') {
    return '这是漫游场景接口，输出点云或场景文件，不能直接生成单个三维物体。';
  }
  if (role === 'threed' && /-(?:rigging|retopology|component|texture|uv|format|motion|animation)(?:-|$)/i.test(model)) {
    return '这是三维后处理接口，需要已有模型文件，不能直接用于生成三维模型。';
  }
  if (role === 'music' && model === 'music-cover') {
    return '此型号需要已有音频，不能直接从文字生成音乐。';
  }
  if (role === 'voice' && mediaInputs(model)) {
    return '此型号需要' + mediaInputs(model) + '，不能直接朗读文字。请选择文字转语音模型。';
  }
  if (role === 'voice' && /-(?:dubbing|voice-clone|voice-design)(?:-|$)/i.test(model)) {
    return '此型号用于配音转换或音色制作，不能直接朗读文字。';
  }
  if ((role === 'voice' || role === 'asr' || role === 'music') && isZeroTokenBase(baseURL)) {
    // 与引擎 tokenhub.supports 一致。音频协议按完整型号匹配，不能擅自去掉命名空间。
    const id = model.toLowerCase();
    if (role === 'asr' && id === 'wand-asr-v1') return;
    if (role === 'music' && /^(?:minimax-music-v(?:2\.6|3\.0)|mureka-music-v9(?:\.5)?)$/.test(id)) return;
    if (role === 'voice' && /^minimax-speech-(?:02|2\.[68])-(?:hd|turbo)$/.test(id)) return;
    return '此型号需要单独的音频接口，请选用其他已支持的型号。';
  }
  return undefined;
}

/** model-kinds 只认结构（不耦合 ProviderConfig，杜绝与 store.ts 的循环依赖）。 */
interface ProviderLike {
  type: string;
  baseURL?: string;
  models: string[];
}

export function canRouteModel(model: string, type: string, role: UsageRole, baseURL?: string): boolean {
  return modelFitsRole(model, type, role, baseURL) && !modelRouteIssue(model, role, baseURL);
}

/** 首选适合通用生成的版本。带来源素材要求的编辑接口只允许明确指定。 */
// 同一清单在每轮对话、编程和备用通道中会反复排名。只记候选型号，不存凭据、分配或运行状态。
// liveFirst 会复制外层对象，因此以型号数组为弱键。原地改名、增删或排序时也必须丢弃旧结果。
const rolePicks = new WeakMap<string[], {
  type: string; baseURL?: string; models: string[]; results: Map<UsageRole, string | undefined>;
}>();

export function pickRoleModel(provider: ProviderLike, role: UsageRole): string | undefined {
  const { type, baseURL, models } = provider;
  if (!models.length) return;
  let cache = rolePicks.get(models);
  if (!cache || cache.type !== type || cache.baseURL !== baseURL || cache.models.length !== models.length ||
      !cache.models.every((m, i) => m === models[i])) {
    cache = { type, baseURL, models: models.slice(), results: new Map() };
    rolePicks.set(models, cache);
  }
  if (!cache.results.has(role)) cache.results.set(role, rankRoleModel(provider, role));
  return cache.results.get(role);
}

function rankRoleModel(provider: ProviderLike, role: UsageRole): string | undefined {
  const eligible = provider.models.filter(m => canRouteModel(m, provider.type, role, provider.baseURL));
  const withoutUpload = (role === 'video' || role === 'voice' || role === 'threed' || role === 'image')
    ? eligible.filter(m => !mediaInputs(m)) : eligible;
  const candidates = withoutUpload.length ? withoutUpload : eligible;
  if (role === 'image' && isZeroTokenBase(provider.baseURL)) {
    // 同代优先 Sunburst，代际仍由实际列表决定，原始 ID 用于请求。
    const images = candidates.filter(m => /(?:^|\/)gpt-image-/i.test(m));
    if (images.length) return firstRanked(images.sort((a, b) => Number(/-sunburst$/i.test(b)) - Number(/-sunburst$/i.test(a))));
  }
  if (role === 'image') {
    const dedicated = candidates.filter(m => !modelFitsRole(m, provider.type, 'chat', provider.baseURL));
    if (dedicated.length) return firstRanked(dedicated);
  }
  if (role === 'embedding') {
    const text = candidates.filter(m => /text/i.test(m));
    if (text.length) return firstRanked(text);
  }
  if (role === 'translate' || !withoutUpload.length) return firstRanked(candidates);
  return firstRanked(candidates.filter(m =>
    !/(?:^|[-_.])(?:dubbing|clone|design|format|motion|rigging|retopology|component|texture|uv|erase|i2v|s2v|edit|fanpei|fengui|cankaosheng|xuxie)(?:[-_.]|$)/i.test(m)));
}

/**
 * 给「生成」挑生图模型（chat/routes、wechat-gateway 共用，去掉两处重复）：
 *   名字命中 IMG_RE 优先；都没有但 baseURL 是 openai.com → 兜底 gpt-image-1（OpenAI 官方默认生图模型）。
 * 与 pickRoleModel('image') 的区别：生成侧保留 openai.com 兜底。
 */
export function pickGenImageModel(provider: { baseURL: string; models: string[] }): string | undefined {
  const known = pickRoleModel({ ...provider, type: 'openai-compatible' }, 'image');
  if (isZeroTokenBase(provider.baseURL)) return known;
  if (known) return known;
  try {
    const host = new URL(provider.baseURL).hostname;
    if (host === 'openai.com' || host.endsWith('.openai.com')) return 'gpt-image-1';
  } catch { /* 自定义服务地址不推断平台或模型 */ }
  return undefined;
}

export function hasRoleModel(p: ProviderLike, model: string, role: UsageRole): boolean {
  return p.models.includes(model) && canRouteModel(model, p.type, role, p.baseURL);
}

/** 引擎只接收调用所需字段，禁止把服务商设置、加密凭据或共享配置整份下发。 */
export function modelConnection(p: import('./types.js').ProviderConfig, model: string, apiKey?: string) {
  return { type: p.type, baseURL: p.baseURL, apiKey, model, providerId: p.id };
}

/** The same provider representatives drive both expert selection and removal protection. */
export function expertRepresentatives(cfg: import('./types.js').ModelsConfig) {
  const head = resolveChatDefault(cfg);
  if (!head) return [];
  const ordered = [head.provider, ...cfg.providers.filter(p => p.id !== head.provider.id)];
  return ordered.flatMap(provider => {
    const model = provider.id === head.provider.id ? head.model : pickRoleModel(provider, 'chat');
    return model ? [{ provider, model }] : [];
  });
}


export function blockedChatChoice(cfg: import('./types.js').ModelsConfig) {
  const provider = cfg.providers.find(p => p.id === cfg.defaultProvider);
  const model = cfg.defaultModel;
  if (!provider || !model) return;
  const reason = retiredModel(model, provider.baseURL);
  if (!reason) return;
  const mini = 'doubao-seed-2-0-mini-260428';
  const suggestion = model === 'doubao-1-5-lite-32k-250115' && hasRoleModel(provider, mini, 'chat')
    ? mini : replacementSnapshot(provider, model, 'chat') || pickRoleModel(provider, 'chat');
  return { providerId: provider.id, model, reason, suggestion };
}

/** 当前指定失效时，先在同一服务商找对话模型。只读选择，不改共享来源或用户配置。 */
export function resolveChatDefault(cfg: import('./types.js').ModelsConfig) {
  const preferred = cfg.providers.find(p => p.id === cfg.defaultProvider);
  if (preferred) {
    const m = cfg.defaultModel;
    if (m && hasRoleModel(preferred, m, 'chat')) {
      return { provider: preferred, model: m };
    }
    // 明确指定的版本已停服时由用户选定替代型号，避免跨平台或换价位后直接发出请求。
    if (m && retiredModel(m, preferred.baseURL)) return null;
    const model = pickRoleModel(preferred, 'chat');
    if (model) return { provider: preferred, model };
  }
  for (const provider of cfg.providers) {
    if (provider === preferred) continue;
    const model = pickRoleModel(provider, 'chat');
    if (model) return { provider, model };
  }
  return null;
}

/** 已配置的旧别名只能匹配同一服务商、同一变体的日期快照，不跨系列猜测。 */
function replacementSnapshot(provider: ProviderLike, name: string, role: UsageRole) {
  const canonical = (id: string) => id.toLowerCase().replace(/(\d)[._](?=\d)/g, '$1-')
    .replace(/-(?:20)?2\d-?(?:0[1-9]|1[0-2])-?(?:0[1-9]|[12]\d|3[01])$/, '');
  const key = canonical(name);
  return firstRanked(provider.models.filter(m => canonical(m) === key &&
    canRouteModel(m, provider.type, role, provider.baseURL)));
}

/** 明确指定优先，找不到时优先查同服务商的快照，再查轻量文本模型。 */
export function resolveTranslationDefault<P extends ProviderLike & { id: string }>(cfg: {
  providers: P[];
  roles?: Partial<Record<UsageRole, { providerId: string; model: string }>>;
}) {
  const selected = cfg.roles?.translate;
  const preferred = cfg.providers.find(p => p.id === selected?.providerId);
  if (preferred && selected?.model) {
    if (hasRoleModel(preferred, selected.model, 'translate')) return { provider: preferred, model: selected.model };
    const snapshot = replacementSnapshot(preferred, selected.model, 'translate');
    if (snapshot) return { provider: preferred, model: snapshot };
  }
  const providers = preferred ? [preferred, ...cfg.providers.filter(p => p !== preferred)] : cfg.providers;
  for (const provider of providers) {
    const model = firstRanked(provider.models.filter(m =>
      /(?:^|[-_./])(?:flashx?|lite|mini|nano|air)(?:$|[-_.\d])/i.test(m) &&
      !/thinking|reasoner|(?:^|[-_.])r1(?:$|[-_.])|深思|推理/i.test(m) &&
      canRouteModel(m, provider.type, 'translate', provider.baseURL)));
    if (model) return { provider, model };
  }
  return null;
}
