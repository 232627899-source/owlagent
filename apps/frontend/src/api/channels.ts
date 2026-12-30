import { apiGet, apiPost, apiPut, apiDelete } from './client';

/** 外部通道（05 篇模块 9 / 权限 channels）：把 AI 接入微信/企业微信等外部聊天平台。 */
export type ChannelAuthMethod = 'scan' | 'credentials';
export type ChannelStatus = 'unconfigured' | 'configured' | 'connecting' | 'connected' | 'error';

export interface CredentialField {
  key: string;
  label: string;
  secret: boolean;
  placeholder?: string;
}
export interface PlatformMeta {
  platform: string;
  label: string;
  authMethod: ChannelAuthMethod;
  credentialFields: CredentialField[];
  note: string;
}
export interface Channel {
  id: string;
  platform: string;
  platformLabel: string;
  authMethod: ChannelAuthMethod;
  name: string;
  profileId?: string;
  status: ChannelStatus;
  enabled: boolean;
  hasCredentials: boolean;
  credentialFingerprint?: string;
  requireMention: boolean;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
  /** 实时断线状态（2026-09-18）：已经连续 2 分钟以上连不上服务器时才有——since＝从什么时候开始连不上。
   *  通道记录里存的 status 断网时不会变，这一项才是真实情况。 */
  outage?: { since: number };
}
export interface ChannelList {
  channels: Channel[];
}
export interface ChannelInput {
  platform?: string;
  name?: string;
  profileId?: string;
  requireMention?: boolean;
  credentials?: Record<string, string>;
}

export function listChannels() {
  return apiGet<ChannelList>('/api/channels');
}
export function listPlatforms() {
  return apiGet<{ platforms: PlatformMeta[] }>('/api/channels/platforms');
}
export function createChannel(input: ChannelInput) {
  return apiPost<{ ok: boolean; channel: Channel } & ChannelList>('/api/channels', input);
}
export function updateChannel(id: string, patch: ChannelInput) {
  return apiPut<{ ok: boolean; channel: Channel } & ChannelList>(`/api/channels/${encodeURIComponent(id)}`, patch);
}
export function setChannelEnabled(id: string, enabled: boolean) {
  return apiPost<{ ok: boolean; channel: Channel } & ChannelList>(`/api/channels/${encodeURIComponent(id)}/enabled`, { enabled });
}
export function removeChannel(id: string) {
  return apiDelete<{ ok: boolean } & ChannelList>(`/api/channels/${encodeURIComponent(id)}`);
}
export function getChannelQrcode(id: string) {
  return apiGet<{ ready: boolean; qrcode?: string | null; qrcodeUrl?: string; reason?: string; error?: string }>(`/api/channels/${encodeURIComponent(id)}/qrcode`);
}
export type WeixinLoginPhase = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error';
export function getChannelLoginStatus(id: string, qrcode: string) {
  return apiGet<{ phase: WeixinLoginPhase; nickname?: string }>(`/api/channels/${encodeURIComponent(id)}/login-status?qrcode=${encodeURIComponent(qrcode)}`);
}

/** 一条通道对话记录（只含文本/产物引用，绝不含 token/凭据）。 */
export interface ChannelMessage {
  id: string;
  direction: 'in' | 'out';
  text: string;
  ts: number;
  fromName?: string;
  /** 产物类型：缺省/'text'＝文本气泡；'image'＝展示图片；'file'＝文档卡片（查看/下载）。 */
  kind?: 'text' | 'image' | 'file';
  /** 产物同源相对 URL（/api/media/...），<img>/<a> 直接引用。 */
  url?: string;
  /** 文件原始名（file 类型用作下载名与卡片标题）。 */
  fileName?: string;
  /** 产物 MIME（可选）。 */
  mime?: string;
  /** ★过程可见（2026-08-27）：本条回复的运行过程包——think 深度思考/toolCalls 工具轨迹/statuses 运行阶段/skills 技能/mcpStatus。仅 out 新消息带。 */
  envelope?: {
    think?: string;
    toolCalls?: Array<{ name: string; args?: unknown; summary?: string }>;
    statuses?: string[];
    skills?: Array<{ name?: string; prompt?: string; category?: string; description?: string }>;
    mcpStatus?: Array<{ id?: string; ok?: boolean; toolCount?: number; error?: string }>;
    /** ★极简角标（与主对话 minimal-badge 同款）：极简态发出的回复带 ⚡「极简」标识。 */
    minimal?: boolean;
    /** ★依据来源（2026-08-29 第十三轮·模块H）：本轮真注入的本地检索来源（mem 记忆/kb-own|kb-shared 知识库/skill 技能）。 */
    sources?: Array<{ source: string; ref: string; score?: number; note?: string }>;
    /** ★错误差异化（第十三轮 → T147 扩容）：错误类别单源＝后端 gateway-common.ChannelErrorKind——前端给一行直达指引。 */
    errorKind?: 'no-model' | 'relogin' | 'vision-reject' | 'network' | 'engine-crash' | 'other';
    /** ★T147：原始错误全文（后端截 2000 字）——只在网页端「详情」里展开给管理员排障，IM 端永远只有人话。 */
    rawError?: string;
    /** ★方案选择卡（第十六轮·propose_plans）：编号方案点选即答（网页端点选/IM 端打数字同语义）。 */
    plans?: { question?: string; steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }> };
    /** ★任务计划卡（2026-08-29 第二十一轮·coding_plan）：步骤打勾卡快照（与主对话任务工作台同款观感）。 */
    codingPlan?: { kind?: string; steps: Array<{ text: string; status: string; note?: string }> };
  };
  /** ★回复反馈（2026-08-28·与主对话同款）：👍/👎 + 踩的可选原因；随消息持久化。 */
  feedback?: { rating: 'up' | 'down'; reason?: string; at: number };
}
export function getChannelMessages(id: string) {
  return apiGet<{ messages: ChannelMessage[] }>(`/api/channels/${encodeURIComponent(id)}/messages`);
}

/** ★实时流式：通道长任务的全量直播数据（{active, generating?, text?, think?, toolCalls?, statuses?}）。 */
export async function getChannelProgress(id: string): Promise<{ active: boolean; generating?: boolean; text?: string; think?: string; toolCalls?: Array<{ name: string; args?: string; summary?: string }>; statuses?: string[] }> {
  const r = await apiGet<{ active: boolean; generating?: boolean; text?: string; think?: string; toolCalls?: Array<{ name: string; args?: string; summary?: string }>; statuses?: string[] }>(`/api/channels/${encodeURIComponent(id)}/progress`);
  return r && typeof r === 'object' ? r : { active: false };
}
export function clearChannelMessages(id: string) {
  return apiDelete<{ ok: boolean }>(`/api/channels/${encodeURIComponent(id)}/messages`);
}
/** 删除某通道里的一条记录（右键单独删除）。 */
export function deleteChannelMessage(id: string, msgId: string) {
  return apiDelete<{ ok: boolean }>(
    `/api/channels/${encodeURIComponent(id)}/messages/${encodeURIComponent(msgId)}`,
  );
}
/** ★网页输入框附件（与主对话同款）：images＝图片 dataUrl；files＝文档（text 已提取文字 / dataUrl 原始字节 / mediaUrl 音视频转写引用）。 */
export interface ChannelReplyAttachments {
  images?: string[];
  files?: Array<{ name?: string; mime?: string; text?: string; dataUrl?: string; mediaUrl?: string }>;
}
/** 网页端「外部通道」输入框：发一条 → 引擎生成回复 → 同步发到微信 + 落记录（网页端靠实时刷新看回复）。附件随当轮进引擎；minimal＝极简模式；skillIds＝手动点名技能。 */
export function replyToChannel(id: string, text: string, attachments?: ChannelReplyAttachments, minimal?: boolean, skillIds?: string[]) {
  return apiPost<{ ok: boolean; error?: string }>(
    `/api/channels/${encodeURIComponent(id)}/reply`,
    { text, ...(attachments?.images?.length ? { images: attachments.images } : {}), ...(attachments?.files?.length ? { files: attachments.files } : {}), ...(minimal ? { minimal: true } : {}), ...(skillIds?.length ? { skillIds } : {}) },
  );
}
/** ★文档产物落库（PPT 在线编辑等）：落文件库+记一条 out 文件卡。走同一 image-save 端点（第十二轮泛化·mime 分流）。 */
export function saveChannelFile(id: string, b64: string, mime: string, fileName: string, note?: string) {
  return apiPost<{ ok: boolean; url?: string }>(
    `/api/channels/${encodeURIComponent(id)}/image-save`,
    { b64, mime, fileName, ...(note ? { note } : {}) },
  );
}
/** ★画布改图产物落库（与主对话画布同款能力的通道侧收尾）：改后的图落媒体库+记一条 out 图片消息。 */
export function saveChannelImage(id: string, b64: string, mime: string, note?: string) {
  return apiPost<{ ok: boolean; url?: string }>(
    `/api/channels/${encodeURIComponent(id)}/image-save`,
    { b64, mime, ...(note ? { note } : {}) },
  );
}
/** ★停止生成（与主对话停止键同款）：杀掉该通道在跑的引擎子进程；已生成部分照常保留（幂等·fire-and-forget）。 */
export function cancelChannelReply(id: string) {
  return apiPost<{ ok: boolean; stopped?: boolean }>(
    `/api/channels/${encodeURIComponent(id)}/cancel`,
    {},
  );
}
/** ★重新生成（与主对话 ↻ 同款）：从指定 out（缺省＝最后一条）起截断，取截断后最后一条用户输入重跑。 */
export function regenerateChannelReply(id: string, msgId?: string) {
  return apiPost<{ ok: boolean; error?: string }>(
    `/api/channels/${encodeURIComponent(id)}/regenerate`,
    msgId ? { msgId } : {},
  );
}
/** ★编辑并重发（与主对话右键同款）：从指定 in 起截断、落改写后的新 in（保留来源标识）、重跑。 */
export function editResendChannelReply(id: string, msgId: string, text: string) {
  return apiPost<{ ok: boolean; error?: string }>(
    `/api/channels/${encodeURIComponent(id)}/edit-resend`,
    { msgId, text },
  );
}
/** ★回复反馈（与主对话同款）：👍/👎+踩的可选原因随消息持久化；rating 空串＝撤销。 */
export function setChannelMessageFeedback(id: string, msgId: string, rating: 'up' | 'down' | '', reason?: string) {
  return apiPost<{ ok: boolean }>(
    `/api/channels/${encodeURIComponent(id)}/messages/${encodeURIComponent(msgId)}/feedback`,
    { rating, reason },
  );
}

/** —— 网关访问闸（06 篇 §五「配对/审批」）：决定某平台上「谁能驱动本角色机器人」，防陌生人白嫖额度 —— */
export type GatewayAccessMode = 'all' | 'allowlist';
/** 被拦下的陌生人登记（供拥有者审阅、一键放行）。 */
export interface SeenStranger {
  id: string;
  name?: string;
  firstAt: number;
  lastAt: number;
  count: number;
  lastText?: string;
}
export interface GatewayAccessState {
  mode: GatewayAccessMode;
  allowed: string[];
  seen: SeenStranger[];
}
/** 读取某平台访问闸现状：模式 + 白名单 + 求聊清单。 */
export function getGatewayAccess(platform: string) {
  return apiGet<GatewayAccessState>(`/api/channels/access/${encodeURIComponent(platform)}`);
}
/** 切换模式：all（全放行·默认）/ allowlist（仅白名单可聊）。 */
export function setGatewayAccessMode(platform: string, mode: GatewayAccessMode) {
  return apiPut<GatewayAccessState>(`/api/channels/access/${encodeURIComponent(platform)}/mode`, { mode });
}
/** 放行某发信人（加入白名单，并从求聊清单移除）。 */
export function allowGatewaySender(platform: string, senderId: string) {
  return apiPost<{ added: boolean } & GatewayAccessState>(
    `/api/channels/access/${encodeURIComponent(platform)}/allow`,
    { senderId },
  );
}
/** 移出白名单（不再放行）。 */
export function disallowGatewaySender(platform: string, senderId: string) {
  return apiPost<{ removed: boolean } & GatewayAccessState>(
    `/api/channels/access/${encodeURIComponent(platform)}/disallow`,
    { senderId },
  );
}
/** 清空求聊清单（senderId 省略＝清全部；指定＝只清那一个）。 */
export function clearGatewaySeen(platform: string, senderId?: string) {
  return apiPost<GatewayAccessState>(
    `/api/channels/access/${encodeURIComponent(platform)}/clear-seen`,
    senderId ? { senderId } : {},
  );
}
