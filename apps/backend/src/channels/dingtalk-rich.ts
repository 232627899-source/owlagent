/**
 * 钉钉「富内容直推」（净室裸实现·零第三方 SDK）：让企业内部应用机器人把生成的图片/文件**直接显示在对话里**，
 * 对齐飞书/个人微信体验（不再只给一句"图已存网页端"）。
 *
 * 为何另起一文件：dingtalk-stream.ts 只管 Stream 协议（收发帧/ACK/ping，纯函数可离线测）；本文件管「出站富内容」——
 * 走官方 HTTP API（需 access_token + 媒体上传 + 互动消息），与协议层职责分明。
 *
 * 官方链路（已真机验证 media/upload 拿到 media_id）：
 *  1) access_token：POST https://api.dingtalk.com/v1.0/oauth2/accessToken {appKey,appSecret} → accessToken（缓存 ~2h）。
 *  2) 上传媒体：POST https://oapi.dingtalk.com/media/upload?access_token=X&type=image|file（multipart 字段名 media）→ media_id。
 *  3) 发消息：
 *     · 群聊(conversationType=2)：POST https://api.dingtalk.com/v1.0/robot/groupMessages/send
 *         {robotCode, openConversationId, msgKey:'sampleImageMsg'|'sampleFile', msgParam}
 *     · 单聊(conversationType=1)：POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend
 *         {robotCode, userIds:[senderStaffId], msgKey, msgParam}
 *     图片 msgParam = {"photoURL": <media_id>}；文件 msgParam = {"mediaId":<media_id>,"fileName":..,"fileType":ext}。
 *
 * 钉钉为国产域名 → 全局 fetch 直连（合血泪：国产域名强制直连，不经系统代理）。
 * 安全：appSecret 只用于换 token、绝不落日志；token 仅驻内存缓存。
 */
import { sniffImageMime } from './channel-products.js'; // 图片魔数→MIME 一处真源（与各网关共用·绝不各抄一份）
import { readDingtalkJson } from './dingtalk-stream.js'; // 钉钉 JSON 回包一处读（压缩体没标也能解·2026-09-25）

const TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken';
const UPLOAD_URL = 'https://oapi.dingtalk.com/media/upload';
const GROUP_SEND_URL = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send';
const OTO_SEND_URL = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend';

/** 钉钉 sampleFile 支持的文件类型（其余类型直推会被拒，回退网页端取）。 */
const SAMPLE_FILE_TYPES = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf', 'zip', 'rar']);

/** access_token 内存缓存（按 appKey 隔离；提前 5 分钟过期，避免边界失效）。 */
const tokenCache = new Map<string, { token: string; expireAt: number }>();

/** 收到的机器人消息里、发富内容要用到的寻址字段（来自 Stream 帧解析）。 */
export interface DingtalkTarget {
  conversationType?: string; // '1' 单聊 / '2' 群聊
  conversationId?: string; // 群聊用作 openConversationId
  senderStaffId?: string; // 单聊用作 userIds
  robotCode?: string; // 优先用收到的 robotCode，否则用 appKey
}

/** 换取 access_token（带缓存）。失败抛错（不带 appSecret）。 */
export async function getAccessToken(appKey: string, appSecret: string): Promise<string> {
  const hit = tokenCache.get(appKey);
  if (hit && hit.expireAt > Date.now()) return hit.token;
  const res = await fetch(TOKEN_URL, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appKey, appSecret }),
  });
  const j = await readDingtalkJson<{ accessToken?: string; expireIn?: number; message?: string }>(res);
  if (!j.accessToken) throw new Error(`钉钉取 token 失败：${j.message || res.status}`);
  const ttl = Math.max(60, (j.expireIn || 7200) - 300) * 1000;
  tokenCache.set(appKey, { token: j.accessToken, expireAt: Date.now() + ttl });
  return j.accessToken;
}

/** 上传媒体拿 media_id（type='image'|'file'；multipart 字段名 media）。失败抛错。 */
export async function uploadMedia(
  token: string,
  buf: Buffer,
  type: 'image' | 'file',
  filename: string,
  mime?: string,
): Promise<string> {
  const fd = new FormData();
  const bytes = buf.buffer instanceof ArrayBuffer
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);
  fd.append('media', new Blob([bytes], { type: mime || 'application/octet-stream' }), filename);
  const res = await fetch(`${UPLOAD_URL}?access_token=${encodeURIComponent(token)}&type=${type}`, {
      signal: AbortSignal.timeout(120000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    body: fd,
  });
  const j = await readDingtalkJson<{ errcode?: number; media_id?: string; errmsg?: string }>(res);
  if (j.errcode !== 0 || !j.media_id) throw new Error(`钉钉媒体上传失败：${j.errmsg || j.errcode}`);
  return j.media_id;
}

/** 据会话类型选 API + 寻址，发一条互动消息（sampleImageMsg / sampleFile）。失败抛错。 */
async function sendInteractive(
  token: string,
  appKey: string,
  t: DingtalkTarget,
  msgKey: string,
  msgParam: Record<string, string>,
): Promise<void> {
  const robotCode = t.robotCode || appKey;
  const isGroup = t.conversationType === '2';
  const url = isGroup ? GROUP_SEND_URL : OTO_SEND_URL;
  const body: Record<string, unknown> = { robotCode, msgKey, msgParam: JSON.stringify(msgParam) };
  if (isGroup) {
    if (!t.conversationId) throw new Error('缺 conversationId（群聊无法直推）');
    body.openConversationId = t.conversationId;
  } else {
    if (!t.senderStaffId) throw new Error('缺 senderStaffId（单聊无法直推）');
    body.userIds = [t.senderStaffId];
  }
  const res = await fetch(url, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = JSON.stringify(await readDingtalkJson(res)).slice(0, 200);
    } catch {
      /* 忽略 */
    }
    throw new Error(`钉钉发${msgKey}失败：HTTP ${res.status} ${detail}`);
  }
}

/** 发一张图片到对话（上传 → sampleImageMsg）。失败抛错由上层兜底。 */
export async function pushImage(
  appKey: string,
  appSecret: string,
  t: DingtalkTarget,
  buf: Buffer,
  mime?: string,
): Promise<void> {
  const token = await getAccessToken(appKey, appSecret);
  const mediaId = await uploadMedia(token, buf, 'image', 'image.png', mime || 'image/png');
  await sendInteractive(token, appKey, t, 'sampleImageMsg', { photoURL: mediaId });
}

/**
 * 发一个文件到对话（上传 → sampleFile）。
 * @returns true=已直推；false=类型不被钉钉支持(应回退网页端取)。其它失败抛错。
 */
export async function pushFile(
  appKey: string,
  appSecret: string,
  t: DingtalkTarget,
  buf: Buffer,
  fileName: string,
  ext?: string,
  mime?: string,
): Promise<boolean> {
  const fileType = (ext || fileName.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!SAMPLE_FILE_TYPES.has(fileType)) return false; // 不支持的类型：让上层回退网页端
  const token = await getAccessToken(appKey, appSecret);
  const mediaId = await uploadMedia(token, buf, 'file', fileName, mime || 'application/octet-stream');
  await sendInteractive(token, appKey, t, 'sampleFile', { mediaId, fileName, fileType });
  return true;
}

const MESSAGE_FILES_URL = 'https://api.dingtalk.com/v1.0/robot/messageFiles';

/**
 * ★机器人收到的图片 → dataUrl（2026-08-29·官方公开 API，净室合规）：
 *  ① POST /v1.0/robot/messageFiles {robotCode, downloadCode, conversationId}（带 access_token 头）→ {downloadUrl}（带时效）；
 *  ② GET downloadUrl → 字节 → 按魔数认 MIME → dataUrl。
 * robotCode＝机器人 AppKey（钉钉机器人 code 即应用 AppKey）。任何一步失败返回 ''（上层如实回·绝不静默）。
 */
/**
 * ★机器人收到的文件 → dataUrl（2026-08-29 第十一轮·与图片同一 messageFiles API）：
 * 引擎侧 enrich_attachments_in_messages 进主循环前就地抽字（PDF/Word/Excel 等）。失败返回 ''。
 */
export async function fetchRobotFileAsDataUrl(
  appKey: string,
  appSecret: string,
  robotCode: string,
  downloadCode: string,
  conversationId: string,
  fileName: string,
): Promise<string> {
  try {
    const token = await getAccessToken(appKey, appSecret);
    const res = await fetch(MESSAGE_FILES_URL, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify({ robotCode, downloadCode, conversationId }),
    });
    if (!res.ok) throw new Error(`换下载地址失败(${res.status})`);
    const j = await readDingtalkJson<{ downloadUrl?: string }>(res);
    if (!j.downloadUrl) throw new Error('未返回 downloadUrl');
    const f = await fetch(j.downloadUrl, { signal: AbortSignal.timeout(60000) }); // ★超时兜底（文件下载·防挂起）
    if (!f.ok) throw new Error(`下载文件失败(${f.status})`);
    const buf = Buffer.from(await f.arrayBuffer());
    if (buf.length < 16 || buf.length > 24 * 1024 * 1024) throw new Error('文件为空或超限');
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    const mime = ext === 'pdf' ? 'application/pdf'
      : ext === 'docx' || ext === 'doc' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : ext === 'xlsx' || ext === 'xls' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : ext === 'pptx' || ext === 'ppt' ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      : 'application/octet-stream';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

export async function fetchRobotImageAsDataUrl(
  appKey: string,
  appSecret: string,
  robotCode: string,
  downloadCode: string,
  conversationId: string,
): Promise<string> {
  try {
    const token = await getAccessToken(appKey, appSecret);
    const res = await fetch(MESSAGE_FILES_URL, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify({ robotCode, downloadCode, conversationId }),
    });
    if (!res.ok) throw new Error(`换下载地址失败(${res.status})`);
    const j = await readDingtalkJson<{ downloadUrl?: string }>(res);
    if (!j.downloadUrl) throw new Error('未返回 downloadUrl');
    const img = await fetch(j.downloadUrl, { signal: AbortSignal.timeout(60000) }); // ★超时兜底（图片下载·防挂起）
    if (!img.ok) throw new Error(`下载图片失败(${img.status})`);
    const buf = Buffer.from(await img.arrayBuffer());
    if (buf.length < 64) throw new Error('图片内容为空');
    const mime = sniffImageMime(buf) || 'image/png'; // 按魔数认 MIME·认不出按 png 兜底（引擎识图兼容）
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (e) {
    return '';
  }
}
