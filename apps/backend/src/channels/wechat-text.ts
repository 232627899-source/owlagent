// 微信文本/回复装配族（2026-08-23 从 channels/wechat-gateway.ts 拆出）：iLink 协议头(ilinkHeaders/baseInfo)、
// 引擎失败人话回复、消息文本抽取(extractText/hasVoice)、Markdown→纯文本(markdownToPlain·先剥思考块)、
// 长文分段(chunkText·按字节边界不截断多字节字符)——纯函数族；另有一处进程内登记：各账号的业务服务地址（按口令摘要记）。
// gateway.ts 保留网关类（收发/重连/媒体）并再导出。
import { createHash, randomBytes } from 'node:crypto';
import { stripThink } from '../core/text-clean.js';

// 渠道协议版本与机器人标识（baseInfo 上报用·改版本要过门禁）
export const CHANNEL_VERSION = '2.4.4';
export const BOT_AGENT = 'OwlAgent';

export function wechatEngineFailureReply(error?: string): string {
  void error; // 刻意忽略：绝不把内部错误原文回传给个人微信好友（对面是真实客户）；原因只进服务端日志
  return '抱歉，这条消息我暂时没能处理好，请稍后再发一次试试。';
}

// ——————————————————— iLink 协议封装 ———————————————————

/** iLink 服务基地址（2026-08-30 从 wechat-gateway 挪来：协议常量与协议头一族·消除 wechat-gateway ↔ wechat-media 互引）。 */
export const ILINK_BASE = 'https://ilinkai.weixin.qq.com';

/** 腾讯自家的 https 地址（微信的服务 / 文件节点）——账号服务地址与上传被转走时都只认它，别的一律不认（不把口令和文件往外头送）。 */
export function isTencentHost(u: URL): boolean {
  const h = u.hostname.toLowerCase();
  return u.protocol === 'https:' && (h === 'qq.com' || h.endsWith('.qq.com') || h.endsWith('.wechat.com') || h.endsWith('.weixin.com'));
}

/**
 * 扫码登录成功时平台给的「业务服务地址」（baseurl）。协议约定：与默认地址不同时，之后的请求（收发消息、要上传地址）以平台给的为准——
 * 官方插件照此记下、之后都用它；此前本产品一律连默认地址（2026-09-26 云端：换了个微信号，文字能通、文件上传却回「成功」而什么都不给）。
 * 只认腾讯自家的 https 地址、不许带账号口令段；认不出回空串（＝仍用默认地址）。查询串、末尾斜杠去掉。
 */
export function acceptIlinkBase(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (!isTencentHost(u) || u.username || u.password) return '';
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

/**
 * 各账号的业务服务地址：按口令的摘要记（不拿口令本身当键）。值为空串＝登录时核过、平台没给别的地址；
 * 没登记过＝此前版本的登录（没核过，用默认地址；重新扫码登录一次就会核）。
 */
const accountBase = new Map<string, string>();
const baseKey = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 32);

/** 登记某账号的业务服务地址——每次取登录会话时顺手调。checked＝那次登录核过平台有没有给地址（本版起的登录都核）；认不出的地址当没给。 */
export function rememberIlinkBase(token: string, raw?: unknown, checked = false): void {
  if (!token) return;
  const base = acceptIlinkBase(raw);
  if (base || checked) accountBase.set(baseKey(token), base);
  else accountBase.delete(baseKey(token));
}

/** 这个账号该连的业务服务地址：平台给过就用它，否则默认地址。 */
export function ilinkBaseFor(token: string): string {
  return (token && accountBase.get(baseKey(token))) || ILINK_BASE;
}

/** 这个账号的服务地址从哪来：given＝登录时平台给的；none＝登录时核过、平台没给别的；unknown＝此前版本的登录没核过。 */
export function ilinkBaseSource(token: string): 'given' | 'none' | 'unknown' {
  if (!token || !accountBase.has(baseKey(token))) return 'unknown';
  return accountBase.get(baseKey(token)) ? 'given' : 'none';
}

/** X-WECHAT-UIN = base64(随机 uint32 的十进制字符串)（与官方端一致）。 */
function randomUin(): string {
  const n = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), 'utf-8').toString('base64');
}

export function ilinkHeaders(token: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomUin(),
    Authorization: `Bearer ${token}`,
  };
}

export function baseInfo(): Record<string, string> {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

export interface IlinkMsgItem {
  type?: number;
  text_item?: { text?: string };
  /** 语音项（item.type===3）：微信服务端自带的语音转文字结果在 voice_item.text（silk 语音附带；可能为空）。 */
  voice_item?: { text?: string; encode_type?: number; playtime?: number };
  /** ★图片项（item.type===2·2026-08-29）：ilink 协议无官方文档→[key: string]: unknown 全收+字段探取校准。 */
  image_item?: { url?: string; thumb_url?: string; md5?: string; file_size?: number; width?: number; height?: number; [key: string]: unknown };
  /** ★文件项（item.type===4·2026-08-29）：同上·全收+校准。 */
  file_item?: { url?: string; file_name?: string; file_size?: number; md5?: string; [key: string]: unknown };
  /** ★视频项（item.type===5·2026-08-29 第十三轮·对齐企微六类）：同上·全收+校准。 */
  video_item?: { url?: string; thumb_url?: string; file_size?: number; md5?: string; playtime?: number; [key: string]: unknown };
}
export interface IlinkMsg {
  from_user_id?: string;
  to_user_id?: string;
  message_id?: number | string;
  message_type?: number;
  context_token?: string;
  item_list?: IlinkMsgItem[];
}
export interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: IlinkMsg[];
  get_updates_buf?: string;
}

/**
 * 提取一条消息的可读正文：文本项 text_item.text + 语音项 voice_item.text。
 * 语音的文字来自微信服务端内置 ASR（silk 语音附带转写），直接可用——无需下载音频、无需第三方转写。
 */
export function extractText(msg: IlinkMsg): string {
  const parts: string[] = [];
  for (const it of msg.item_list || []) {
    const t = it.text_item?.text;
    if (typeof t === 'string' && t.trim()) parts.push(t.trim());
    const v = it.voice_item?.text;
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  }
  return parts.join('\n').trim();
}

/** 消息是否含语音项（item.type===3 或带 voice_item）——用于「语音但微信没转出文字」时友好兜底。 */
export function hasVoice(msg: IlinkMsg): boolean {
  return (msg.item_list || []).some((it) => it.type === 3 || it.voice_item != null);
}

/**
 * Markdown → 微信友好纯文本：微信不渲染 Markdown，原样的 #/**``/| 等记号既难看、复制还带特殊字符
 * （用户 2026-06）。这里去标记、保留可读结构（换行、· 项目符号、有序数字），读起来像真人聊天。
 * 纯标准库正则，不引第三方。先剥离 <think> 思考过程（防御性兜底：任何未在源头剥的调用方也不会漏）。
 */
export function markdownToPlain(md: string): string {
  let s = stripThink(String(md ?? '')).replace(/\r\n/g, '\n');
  // 代码块 ```lang … ``` 或 ~~~lang … ~~~ → 仅留内容（去围栏）。两种围栏 markdown 都合法，引擎
  // clean_for_speech / 前端预览 / 朗读断句器都同时认 ``` 和 ~~~；此处只认 ``` 会漏掉 ~~~：其代码会连同
  // ~~~ 记号原样发给真人，还会被下方「删除线 ~~…~~」啃掉两个波浪号、把语言标签也留下（乱码）。故两种一并去。
  const stripFence = (_m: string, code: string) => code.replace(/\n+$/, '');
  s = s.replace(/```[^\n]*\n?([\s\S]*?)```/g, stripFence);
  s = s.replace(/~~~[^\n]*\n?([\s\S]*?)~~~/g, stripFence);
  // 块级（逐行）。
  s = s
    .split('\n')
    .map((line) => {
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) return ''; // 分隔线 ---/***/___
      if (line.includes('|') && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line)) return ''; // 表格分隔行
      let l = line;
      l = l.replace(/^\s{0,3}#{1,6}\s+/, ''); // 标题 #
      l = l.replace(/^\s{0,3}>\s?/, ''); // 引用 >
      l = l.replace(/^(\s*)[-*+]\s+/, '$1· '); // 无序列表 → ·
      if (l.includes('|')) l = l.replace(/^\s*\|\s*|\s*\|\s*$/g, '').replace(/\s*\|\s*/g, '  '); // 表格行 → 空格分隔
      return l;
    })
    .join('\n');
  // 行内。
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1'); // 图片 ![alt](url) → alt
  s = s.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (_m, t: string, u: string) => (t.trim() ? `${t} ${u}` : u)); // 链接 → 文字 + 裸链接
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1'); // 粗体
  s = s.replace(/\*([^*\n]+)\*/g, '$1'); // 斜体 *
  s = s.replace(/(^|[^a-zA-Z0-9_])_([^_\n]+)_(?![a-zA-Z0-9_])/g, '$1$2'); // 斜体 _（避 snake_case）
  s = s.replace(/~~([^~]+)~~/g, '$1'); // 删除线
  s = s.replace(/`([^`]+)`/g, '$1'); // 行内代码
  // 收尾：去行尾空白 + 压缩多余空行。
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 按长度切分回复（尽量按换行/句界，避免硬切）。 */
export function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max; // 没有合适换行点就硬切
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

// ——————————————————— 网关 ———————————————————

export interface LoopCtx {
  username: string;
  channelId: string;
  controller: AbortController;
  /** 循环拉起时间（网关管理「库存状态 vs 真在线」如实分层用·OA-20260819-03）。 */
  connectedAt?: number;
  /** 最近一轮成功轮询的时间（收发循环的"心跳"：轮得动＝在线；有就真值，没有就不给）。 */
  lastHeartbeat?: number;
}


/** ★是否含图片消息（item.type===2 或有 image_item）——供网关分支判定。纯函数。 */
export function hasImage(msg: IlinkMsg): boolean {
  return (msg.item_list || []).some((it) => it.type === 2 || (it.image_item != null));
}

/** ★从图片项探取图片直链（url / thumb_url / 任意值为 http 的字段·全收探取）。纯函数。 */
export function extractImageUrl(msg: IlinkMsg): string {
  for (const it of msg.item_list || []) {
    if (it.type !== 2 && !it.image_item) continue;
    const img = it.image_item || {};
    if (typeof img.url === 'string' && img.url.startsWith('http')) return img.url;
    if (typeof img.thumb_url === 'string' && img.thumb_url.startsWith('http')) return img.thumb_url;
    for (const v of Object.values(img)) {
      if (typeof v === 'string' && v.startsWith('http') && (v.includes('image') || v.includes('img') || v.includes('pic'))) return v;
    }
  }
  return '';
}

/** ★是否含文件消息（item.type===4 或有 file_item）。纯函数。 */
export function hasFile(msg: IlinkMsg): boolean {
  return (msg.item_list || []).some((it) => it.type === 4 || (it.file_item != null));
}

/** ★是否含视频消息（item.type===5 或有 video_item·2026-08-29 第十三轮对齐企微六类）。纯函数。 */
export function hasVideo(msg: IlinkMsg): boolean {
  return (msg.item_list || []).some((it) => it.type === 5 || (it.video_item != null));
}

/** ★从视频项探取视频直链（url / thumb_url / 任意值为 http 的字段·与图片同款全收探取）。纯函数。 */
export function extractVideoUrl(msg: IlinkMsg): string {
  for (const it of msg.item_list || []) {
    if (it.type !== 5 && !it.video_item) continue;
    const v = it.video_item || {};
    if (typeof v.url === 'string' && v.url.startsWith('http')) return v.url;
    if (typeof v.thumb_url === 'string' && v.thumb_url.startsWith('http')) return v.thumb_url;
    for (const x of Object.values(v)) {
      if (typeof x === 'string' && x.startsWith('http') && (x.includes('video') || x.includes('download'))) return x;
    }
  }
  return '';
}
