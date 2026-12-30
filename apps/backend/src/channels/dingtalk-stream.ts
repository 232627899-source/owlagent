/**
 * 钉钉 Stream 模式协议客户端（官方 api.dingtalk.com，净室裸实现·零依赖）。
 *
 * 用官方应用 ClientId(AppKey) / ClientSecret 建立 Stream 长连接收发机器人消息——
 * 照官方 Stream HTTP/WebSocket 协议直接调用，不依赖任何第三方 SDK（Node 22 内置 WebSocket + 全局 fetch）。
 * 与个人微信 iLink 同风格（纯标准库、净室干净）。WebSocket 生命周期在 dingtalk-gateway 里，本文件只管：
 * 连接握手(open) / 帧解析 / ACK / ping 识别 / sessionWebhook 回复，且把纯函数(parse/ack/ping)做成可离线单测。
 *
 * 官方流程：
 *  1) POST https://api.dingtalk.com/v1.0/gateway/connections/open
 *       body {clientId, clientSecret, subscriptions:[{type:'CALLBACK', topic:'/v1.0/im/bot/messages/get'}], ua, localIp}
 *       → {endpoint, ticket}
 *  2) WebSocket 连 `${endpoint}?ticket=<ticket>`
 *  3) 收帧 {specVersion, type, headers:{topic, messageId, contentType, time}, data}
 *       · type=SYSTEM topic='ping'      → 原样回 pong（data 回填）
 *       · type=SYSTEM topic='disconnect'→ 服务端要求重连
 *       · type=CALLBACK topic='/v1.0/im/bot/messages/get' → data 是机器人消息 JSON
 *  4) 每帧都要 ACK：回 {code:200, headers:{contentType:'application/json', messageId}, message:'OK', data:'{}'}
 *  5) 回复：POST 消息里的 sessionWebhook，body {msgtype:'text', text:{content}}
 *
 * 钉钉为国产域名 → 全局 fetch 直连（不经系统代理，合血泪 08#3 国产域名强制直连）。
 * 安全：ClientSecret 绝不落日志；本文件不持久化任何凭据。
 */

import { gunzipSync } from 'node:zlib';

const OPEN_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open';
const ROBOT_TOPIC = '/v1.0/im/bot/messages/get';

/**
 * 读钉钉开放接口的 JSON 回包（2026-09-25·真机日志查出）：9/23 起本机钉钉通道「取长连接地址」连续失败六百多次——
 * 建连口回的是 gzip 压缩体、却没标 Content-Encoding，Node 的 fetch 只按响应头解压，拿到的是压缩字节，
 * JSON 解析报「Unexpected token '\x1f'」，通道从此连不上。认出 gzip 魔数（1f 8b）就自己解压；其余原样解析；
 * 真解析不了就如实报 HTTP 状态和开头几个字节（不只丢一句 Unexpected token）。只给 JSON 接口用——文件下载本身不碰（真 .gz 文件也是这个魔数）。
 */
export async function readDingtalkJson<T = unknown>(res: Response): Promise<T> {
  const buf = Buffer.from(await res.arrayBuffer());
  let body = buf;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      body = gunzipSync(buf);
    } catch {
      /* 解不开就按原样解析，下面如实报 */
    }
  }
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw new Error(`钉钉返回的不是 JSON（HTTP ${res.status}·开头 ${body.subarray(0, 12).toString('hex')}）`);
  }
}

/** open 接口返回：WebSocket 接入点 + 一次性票据。 */
export interface DingtalkConnection {
  endpoint: string;
  ticket: string;
}

/** 收到的 Stream 帧（统一信封）。 */
export interface DingtalkFrame {
  specVersion?: string;
  type?: string; // SYSTEM | CALLBACK | EVENT
  headers?: { topic?: string; messageId?: string; contentType?: string; time?: string };
  data?: string; // JSON 字符串
}

/** 机器人消息（frame.data 解析后；仅取本期需要的字段）。 */
export interface DingtalkBotMessage {
  msgtype?: string; // text / richText / audio / ...
  text?: { content?: string };
  /** 语音消息：钉钉自带语音识别，recognition 即转写文字（无需我们再转，"用钉钉接口自带的"）。 */
  content?: { recognition?: string; downloadCode?: string; duration?: number };
  senderStaffId?: string;
  senderNick?: string;
  /** 回复地址（带时效），POST 它即回到该会话。 */
  sessionWebhook?: string;
  conversationType?: string; // '1' 单聊 / '2' 群聊
  conversationId?: string;
  robotCode?: string;
  msgId?: string;
}

/**
 * 建立 Stream 连接：拿到 WebSocket endpoint + ticket。
 * 失败抛错（含 HTTP 状态/错误码，但绝不带 clientSecret）。
 */
export async function openDingtalkStream(clientId: string, clientSecret: string): Promise<DingtalkConnection> {
  const res = await fetch(OPEN_URL, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId,
      clientSecret,
      subscriptions: [{ type: 'CALLBACK', topic: ROBOT_TOPIC }],
      ua: 'owlagent-dingtalk/1.0',
      localIp: '127.0.0.1',
    }),
  });
  if (!res.ok) {
    throw new Error(`钉钉建连失败：HTTP ${res.status}`);
  }
  const data = await readDingtalkJson<{ endpoint?: string; ticket?: string; code?: string; message?: string }>(res);
  if (!data.endpoint || !data.ticket) {
    throw new Error(`钉钉建连失败：${data.message || data.code || '响应缺少 endpoint/ticket'}`);
  }
  return { endpoint: data.endpoint, ticket: data.ticket };
}

/** 拼 WebSocket 连接 URL（endpoint + ticket）。 */
export function streamWsUrl(conn: DingtalkConnection): string {
  const sep = conn.endpoint.includes('?') ? '&' : '?';
  return `${conn.endpoint}${sep}ticket=${encodeURIComponent(conn.ticket)}`;
}

/** 解析一帧（坏 JSON 返回 null）。纯函数，可离线测。 */
export function parseFrame(raw: string): DingtalkFrame | null {
  try {
    return JSON.parse(raw) as DingtalkFrame;
  } catch {
    return null;
  }
}

/** 是否为系统 ping 帧（需回 pong 保活）。纯函数。 */
export function isPing(frame: DingtalkFrame): boolean {
  return frame.type === 'SYSTEM' && frame.headers?.topic === 'ping';
}

/** 是否为服务端要求断开（应重连）。纯函数。 */
export function isDisconnect(frame: DingtalkFrame): boolean {
  return frame.type === 'SYSTEM' && frame.headers?.topic === 'disconnect';
}

/** 是否为机器人消息帧。纯函数。 */
export function isRobotMessage(frame: DingtalkFrame): boolean {
  return frame.headers?.topic === ROBOT_TOPIC;
}

/** 构造 ACK 应答帧（每收一帧都要回，避免服务端重投）。纯函数。 */
export function buildAck(messageId: string | undefined, payload: unknown = {}): string {
  return JSON.stringify({
    code: 200,
    headers: { contentType: 'application/json', messageId: messageId ?? '' },
    message: 'OK',
    data: JSON.stringify(payload ?? {}),
  });
}

/** 构造 ping 的 pong 应答（原样回 data，messageId 回填）。纯函数。 */
export function buildPong(frame: DingtalkFrame): string {
  return buildAck(frame.headers?.messageId, frame.data ? safeParse(frame.data) : {});
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

/** 从机器人消息帧取出消息对象（坏数据返回 null）。纯函数。 */
export function parseBotMessage(frame: DingtalkFrame): DingtalkBotMessage | null {
  if (!isRobotMessage(frame) || !frame.data) return null;
  const m = parseFrame(frame.data) as DingtalkBotMessage | null;
  return m && typeof m === 'object' ? m : null;
}

/**
 * 取消息正文：text 类型→text.content；**audio 语音→content.recognition（钉钉自带语音识别的转写文字）**。
 * 其它类型返回空串，由上层决定如何处理。纯函数。
 */
export function botMessageText(m: DingtalkBotMessage): string {
  if (m.msgtype === 'text') return (m.text?.content || '').trim();
  if (m.msgtype === 'audio') return (m.content?.recognition || '').trim();
  return '';
}

/** 是否语音消息（用于"钉钉没转出文字"时的友好兜底判断）。纯函数。 */
export function isAudioMessage(m: DingtalkBotMessage): boolean {
  return m.msgtype === 'audio';
}

/**
 * 通过 sessionWebhook 回复一条文本。失败抛错（不带敏感信息）。
 * sessionWebhook 有时效，过期会失败——上层据此提示/记录即可。
 */
export async function replyToSession(sessionWebhook: string, content: string): Promise<void> {
  const res = await fetch(sessionWebhook, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'text', text: { content } }),
  });
  if (!res.ok) {
    throw new Error(`钉钉回复失败：HTTP ${res.status}`);
  }
}

/**
 * ★通过 sessionWebhook 回复一条 markdown 卡片（2026-08-29·AI 主回复带格式）：钉钉手机端原生渲染标题/加粗/
 * 列表/代码块——比拍平的纯文本可读性高一截（此前 markdownToPlain 把格式全去了）。title 取正文首行（卡片标题）。
 * 失败抛错；上层可退回纯文本重发（绝不因 markdown 失败丢回复）。
 */
export async function replyMarkdownToSession(sessionWebhook: string, markdown: string): Promise<void> {
  const text = (markdown || '').trim();
  const title = (text.split('\n').find((l) => l.trim()) || '回复').replace(/[#*`>\-\s]+/g, '').slice(0, 20) || '回复';
  const res = await fetch(sessionWebhook, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
  });
  if (!res.ok) {
    throw new Error(`钉钉回复(markdown)失败：HTTP ${res.status}`);
  }
}
