export const ZERO_TOKEN_BASE_URL = 'https://zzq.si/v1';

export type ZeroTokenCatalogRole = 'chat' | 'image' | 'video' | 'threed' | 'voice' | 'asr' | 'music' | 'embedding';
export interface ZeroTokenModel {
  id: string;
  roles: ZeroTokenCatalogRole[];
}

// https://zzq.si/models 公开目录，2026-12-30 核对。只用于识别能力和预设入口。
// 具体可用的 ID 由当前密钥的 GET /v1/models 决定。路由别名不计入公开型号。
export const ZERO_TOKEN_MODELS: ZeroTokenModel[] = [
  { id: 'claude-opus-5-6', roles: ['chat'] },
  { id: 'claude-sonnet-5-6', roles: ['chat'] },
  { id: 'gpt-6.3-astra', roles: ['chat'] },
  { id: 'gpt-6.2-sol', roles: ['chat'] },
  { id: 'gpt-6.2-astra', roles: ['chat'] },
  { id: 'gpt-6.1-terra', roles: ['chat'] },
  { id: 'claude-fable-5-2', roles: ['chat'] },
  { id: 'claude-mythos-5-2', roles: ['chat'] },
  { id: 'claude-opus-5-5', roles: ['chat'] },
  { id: 'claude-sonnet-5-5', roles: ['chat'] },
  { id: 'gpt-6.1-sol', roles: ['chat'] },
  { id: 'claude-sonnet-5', roles: ['chat'] },
  { id: 'claude-haiku-5-5', roles: ['chat'] },
  { id: 'gpt-6-astra', roles: ['chat'] },
  { id: 'claude-opus-5', roles: ['chat'] },
  { id: 'claude-fable-5-1', roles: ['chat'] },
  { id: 'claude-opus-4-8', roles: ['chat'] },
  { id: 'claude-sonnet-4-6', roles: ['chat'] },
  { id: 'claude-opus-4-6', roles: ['chat'] },
  { id: 'gpt-6-luna', roles: ['chat'] },
  { id: 'claude-opus-4-7', roles: ['chat'] },
  { id: 'claude-fable-5', roles: ['chat'] },
  { id: 'gpt-6-sol', roles: ['chat'] },
  { id: 'gpt-5.6-sol', roles: ['chat'] },
  { id: 'gpt-5.6-luna', roles: ['chat'] },
  { id: 'codex-auto-review', roles: ['chat'] },
  { id: 'gpt-5.6-terra', roles: ['chat'] },
  { id: 'claude-haiku-4-5-20251001', roles: ['chat'] },
  { id: 'claude-opus-4-5-20251101', roles: ['chat'] },
  { id: 'gpt-5.6', roles: ['chat'] },
  { id: 'claude-sonnet-4-5-20250929', roles: ['chat'] },
  { id: 'gpt-6', roles: ['chat'] },
  { id: 'gpt-5.4-mini', roles: ['chat'] },
  { id: 'gpt-5.4', roles: ['chat'] },
  { id: 'gpt-5.3-codex-spark', roles: ['chat'] },
  { id: 'gpt-5.2', roles: ['chat', 'image'] },
  { id: 'gpt-5.2-pro', roles: ['chat'] },
  { id: 'gpt-5.2-chat-latest', roles: ['chat'] },
  { id: 'deepseek-v4.1-flash-1017', roles: ['chat'] },
  { id: 'deepseek-v4.1-flash', roles: ['chat'] },
  { id: 'minimax-m3.1-flash', roles: ['chat'] },
  { id: 'glm-5.3-flash', roles: ['chat'] },
  { id: 'deepseek-v4-flash', roles: ['chat'] },
  { id: 'deepseek-v4-flash-0731', roles: ['chat'] },
  { id: 'deepseek-v4-pro', roles: ['chat'] },
  { id: 'deepseek/deepseek-flash', roles: ['chat'] },
  { id: 'deepseek-v4-pro-0813', roles: ['chat'] },
  { id: 'deepseek/deepseek-v4-flash-vision-exp', roles: ['chat'] },
  { id: 'hy4-preview', roles: ['chat'] },
  { id: 'glm-5.3', roles: ['chat'] },
  { id: 'mimo-v2.6-flash', roles: ['chat'] },
  { id: 'mimo-v2.6-pro', roles: ['chat'] },
  { id: 'glm-5.3-flashx', roles: ['chat'] },
  { id: 'step-5-preview', roles: ['chat'] },
  { id: 'kimi-k3', roles: ['chat'] },
  { id: 'hy3', roles: ['chat'] },
  { id: 'glm-5.2', roles: ['chat'] },
  { id: 'kimi-k2.7-code', roles: ['chat'] },
  { id: 'minimax-m3', roles: ['chat'] },
  { id: 'kimi-k2.6', roles: ['chat'] },
  { id: 'glm-5.1', roles: ['chat'] },
  { id: 'glm-5v-turbo', roles: ['chat'] },
  { id: 'minimax-m2.7', roles: ['chat'] },
  { id: 'glm-5-turbo', roles: ['chat'] },
  { id: 'glm-5', roles: ['chat'] },
  { id: 'gpt-4o-audio-preview', roles: ['chat'] },
  { id: 'gpt-4o-realtime-preview', roles: ['chat'] },
  { id: 'hunyuan-role-latest', roles: ['chat'] },
  { id: 'hunyuan-t1-vision-20250916', roles: ['chat'] },
  { id: 'hunyuan-turbos-vision-video-20250728', roles: ['chat'] },
  { id: 'hy-3d-3.0', roles: ['threed'] },
  { id: 'hy-3d-3.1', roles: ['threed'] },
  { id: 'hy-3d-component', roles: ['threed'] },
  { id: 'hy-3d-express', roles: ['threed'] },
  { id: 'hy-3d-format', roles: ['threed'] },
  { id: 'hy-3d-motion', roles: ['threed'] },
  { id: 'hy-3d-retopology', roles: ['threed'] },
  { id: 'hy-3d-rigging', roles: ['threed'] },
  { id: 'hy-3d-texture', roles: ['threed'] },
  { id: 'hy-3d-uv', roles: ['threed'] },
  { id: 'hy-asr-3.0-preview', roles: ['asr'] },
  { id: 'hy-mt2-lite', roles: ['chat'] },
  { id: 'hy-mt2-plus', roles: ['chat'] },
  { id: 'hy-mt2-pro', roles: ['chat'] },
  { id: 'hy-role', roles: ['chat'] },
  { id: 'hy-vision-2.0-instruct', roles: ['chat'] },
  { id: 'hy-world2-scene', roles: ['threed'] },
  { id: 'kimi-k2.7-code-highspeed', roles: ['chat'] },
  { id: 'kimi-k2.8-preview', roles: ['chat'] },
  { id: 'mimo-v2.5-pro', roles: ['chat'] },
  { id: 'tripo-3d-3.1', roles: ['threed'] },
  { id: 'tripo-3d-animation', roles: ['threed'] },
  { id: 'tripo-3d-format', roles: ['threed'] },
  { id: 'tripo-3d-p1', roles: ['threed'] },
  { id: 'tripo-3d-rigging', roles: ['threed'] },
  { id: 'tripo-3d-rigging-check', roles: ['threed'] },
  { id: 'wand-asr-v1', roles: ['asr'] },
  { id: 'wand-dubbing-clone-v1', roles: ['chat', 'voice'] },
  { id: 'wand-dubbing-clone-v2', roles: ['chat', 'voice'] },
  { id: 'wand-dubbing-sts-v1', roles: ['chat', 'voice'] },
  { id: 'youtu-vita', roles: ['chat'] },
  { id: 'gpt-image-2.6-sunburst', roles: ['image'] },
  { id: 'gpt-image-2.6-flare', roles: ['image'] },
  { id: 'gpt-image-2', roles: ['image'] },
  { id: 'gpt-image-2.5-sunburst', roles: ['image'] },
  { id: 'gpt-image-2.5-flare', roles: ['image'] },
  { id: 'gpt-image-1', roles: ['image'] },
  { id: 'gpt-image-1.5', roles: ['image'] },
  { id: 'hy-image-v3', roles: ['image'] },
  { id: 'hy-image-v3.5-preview', roles: ['image'] },
  { id: 'hy-world2-panorama', roles: ['image'] },
  { id: 'kling-image-o1', roles: ['image'] },
  { id: 'kling-image-v3', roles: ['image'] },
  { id: 'kling-image-v3-omni', roles: ['image'] },
  { id: 'seedream-image-v5.0-flash', roles: ['image'] },
  { id: 'seedream-image-v5.0-lite', roles: ['image'] },
  { id: 'seedream-image-v5.0-pro', roles: ['image'] },
  { id: 'vidu-image-q2', roles: ['image'] },
  { id: 'wand-vega-image-1.5-pro', roles: ['image'] },
  { id: 'wand-vega-image-flash', roles: ['image'] },
  { id: 'wand-vega-image-lite', roles: ['image'] },
  { id: 'wand-vega-image-pro', roles: ['image'] },
  { id: 'hy-video-v1.5', roles: ['video'] },
  { id: 'kling-video-motion-control-v2.6', roles: ['video'] },
  { id: 'kling-video-motion-control-v3.0', roles: ['video'] },
  { id: 'kling-video-o1', roles: ['video'] },
  { id: 'kling-video-v2.5-turbo', roles: ['video'] },
  { id: 'kling-video-v2.6', roles: ['video'] },
  { id: 'kling-video-v3', roles: ['video'] },
  { id: 'kling-video-v3-omni', roles: ['video'] },
  { id: 'kling-video-v3-turbo', roles: ['video'] },
  { id: 'kling-video-v4', roles: ['video'] },
  { id: 'minimax-video-h3', roles: ['video'] },
  { id: 'minimax-video-h3-max', roles: ['video'] },
  { id: 'minimax-video-v2.3', roles: ['video'] },
  { id: 'minimax-video-v2.3-fast', roles: ['video'] },
  { id: 'pixverse-video-c1', roles: ['video'] },
  { id: 'pixverse-video-v5.6', roles: ['video'] },
  { id: 'pixverse-video-v6.0', roles: ['video'] },
  { id: 'vidu-video-q2', roles: ['video'] },
  { id: 'vidu-video-q2-pro', roles: ['video'] },
  { id: 'vidu-video-q2-turbo', roles: ['video'] },
  { id: 'vidu-video-q3', roles: ['video'] },
  { id: 'vidu-video-q3-pro', roles: ['video'] },
  { id: 'vidu-video-q3-turbo', roles: ['video'] },
  { id: 'vidu-video-q4-preview', roles: ['video'] },
  { id: 'wand-vega-video-1.0-lite', roles: ['video'] },
  { id: 'yt-video-humanactor', roles: ['video'] },
  { id: 'indextts-2', roles: ['voice'] },
  { id: 'minimax-music-v2.6', roles: ['music'] },
  { id: 'minimax-music-v3.0', roles: ['music'] },
  { id: 'minimax-speech-02-hd', roles: ['voice'] },
  { id: 'minimax-speech-02-turbo', roles: ['voice'] },
  { id: 'minimax-speech-2.6-hd', roles: ['voice'] },
  { id: 'minimax-speech-2.6-turbo', roles: ['voice'] },
  { id: 'minimax-speech-2.8-hd', roles: ['voice'] },
  { id: 'minimax-speech-2.8-turbo', roles: ['voice'] },
  { id: 'minimax-voice-clone', roles: ['voice'] },
  { id: 'minimax-voice-design', roles: ['voice'] },
  { id: 'mureka-music-v9', roles: ['music'] },
  { id: 'kinfra-text-embedding-0.6b', roles: ['embedding'] },
  { id: 'kinfra-text-embedding-4b', roles: ['embedding'] },
  { id: 'kinfra-vl-embedding-2b', roles: ['embedding'] },
  { id: 'kinfra-vl-embedding-8b', roles: ['embedding'] },
];

const BY_ID = new Map(ZERO_TOKEN_MODELS.map((m) => [m.id, m]));

export function isZeroTokenBase(baseURL?: string): boolean {
  try {
    const url = new URL(baseURL || '');
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return host === 'zzq.si' || host.endsWith('.zzq.si');
  } catch {
    return false;
  }
}

// https://zzq.si/docs/features/auto-router 只有这四种模式，不能将任意 auto-* 视为对话。
const AUTO_ROUTE = /^auto(?:-economy|-quality|-reasoning)?$/;
// 仅在分类时取末段和小写。服务商的命名空间、大小写和版本号应原样保存和发送。
function modelLeaf(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1).trim().toLowerCase();
}

/** 供应商的原始目录有时将配音、专用翻译也归在 chat。这里按实际调用类型拆分。 */
export function zeroTokenRoles(model: string): readonly string[] {
  const id = model.trim().toLowerCase();
  const leaf = modelLeaf(id);
  if (AUTO_ROUTE.test(leaf)) return ['chat'];
  if (/^wand-dubbing-/.test(leaf)) return ['voice'];
  if (/^(?:hy-mt\d|hunyuan-mt|qwen-mt-)/.test(leaf)) return ['translate'];
  if (/(?:^|[-_.])(?:realtime|moderation|rerank)(?:[-_.]|$)|^computer-use-/.test(leaf)) return [];
  const known = BY_ID.get(id) ?? BY_ID.get(leaf);
  if (known) return known.roles;
  if (/^(?:dall-e-|gpt-image-|grok-(?:imagine-|\d-)?image(?:-|$)|imagen-|qwen-image(?:-|$))/.test(leaf)) return ['image'];
  if (/^(?:sora-|veo-|grok-imagine-video(?:-|$))/.test(leaf)) return ['video'];
  if (/(?:^|-)tts(?:-|$)/.test(leaf)) return ['voice'];
  if (/^whisper-|(?:^|-)(?:asr|transcribe)(?:-|$)/.test(leaf)) return ['asr'];
  if (/(?:^|-)embedding(?:-|$)/.test(leaf)) return ['embedding'];
  // 新版、日期快照和带命名空间的别名不能只靠发布时的静态列表。
  if (/(?:^|[-_.])(?:image|3d|video|tts|asr|voice|speech|dubbing|music|audio|embedding|rerank|transcribe|i2v|t2v|t2i)(?:[-_.]|$)/.test(leaf)) return [];
  if (/^(?:chatgpt-|o[134](?:-|$)|gpt-\d|claude-(?:[a-z]+-)?\d|gemini-\d|grok-\d)/.test(leaf)) return ['chat'];
  // https://zzq.si/docs/models/chinese-models 的示例还包含目录外的稳定别名。
  if (/^(?:deepseek-(?:v?\d|r\d|chat|reasoner|flash|coder)|glm-\d|kimi-k\d|moonshot-v\d|qwen(?:\d|-(?:max|plus|turbo|long|coder|vl)(?:-|$))|minimax-m\d|mimo-v\d|doubao-seed-\d|hy\d|hunyuan(?:-|$)|(?:ernie|baichuan|yi|step|spark|sensechat)(?:-|\d|$))/.test(leaf)) return ['chat'];
  return [];
}

export function zeroTokenFitsRole(model: string, role: string, baseURL?: string): boolean {
  if (!isZeroTokenBase(baseURL)) return false;
  const roles = zeroTokenRoles(model);
  return roles.includes(role) || ((role === 'coding' || role === 'translate') && roles.includes('chat'));
}

export function zeroTokenModelIds(): string[] {
  return ZERO_TOKEN_MODELS.map((m) => m.id);
}

export type ZeroTokenGroup = 'claude' | 'openai' | 'cn' | 'google' | 'grok' | 'auto' | 'other';
export type ZeroTokenScope = ZeroTokenGroup | 'all';

export const ZERO_TOKEN_GROUP_LABELS: Record<ZeroTokenScope, string> = {
  claude: 'claude',
  openai: 'openai',
  cn: '国产模型',
  google: 'Google',
  grok: 'Grok',
  auto: '智能路由',
  other: '其他模型',
  all: '组合分组',
};

export function zeroTokenModelGroup(model: string): ZeroTokenGroup {
  const id = model.trim().toLowerCase();
  const leaf = modelLeaf(id);
  if (AUTO_ROUTE.test(leaf)) return 'auto';
  if (/^claude(?:-|$)/.test(leaf) || /^(?:anthropic|claude)\//.test(id)) return 'claude';
  if (/^(?:gpt-|codex-|chatgpt-|o[134](?:-|$)|dall-e-|tts-|whisper-|sora-|text-embedding-|text-moderation-|omni-moderation-|computer-use-)/.test(leaf) || id.startsWith('openai/')) return 'openai';
  if (/^(?:gemini-|imagen-|veo-)/.test(leaf) || /^(?:google|gemini)\//.test(id)) return 'google';
  if (/^grok-/.test(leaf) || /^(?:xai|grok)\//.test(id)) return 'grok';
  if (BY_ID.has(id) || BY_ID.has(leaf) || /^(?:deepseek|qwen|glm|kimi|moonshot|doubao|minimax|mimo|hunyuan|hy|ernie|baichuan|yi|step|spark|sensechat|kling|seedream|vidu|wand|tripo|kinfra|mureka|pixverse)(?:-|\d|$)/.test(leaf)) return 'cn';
  return 'other';
}

export function zeroTokenGroupFromModels(models: string[]): ZeroTokenGroup | undefined {
  if (!models.length) return undefined;
  const group = zeroTokenModelGroup(models[0]);
  return models.every((id) => zeroTokenModelGroup(id) === group) ? group : undefined;
}

/** 组合密钥归在单独一组。空清单不能推断所属分组。 */
export function zeroTokenScope(models: string[], combined?: boolean): ZeroTokenScope | undefined {
  if (combined) return 'all';
  return models.length ? zeroTokenGroupFromModels(models) ?? 'all' : undefined;
}

export function zeroTokenProviderName(group: ZeroTokenScope): string {
  return `零词元大模型-${ZERO_TOKEN_GROUP_LABELS[group]}`;
}

export function zeroTokenGroupModels(models: string[], group: ZeroTokenScope): string[] {
  if (group === 'all') return [...models];
  return models.filter((id) => zeroTokenModelGroup(id) === group);
}
