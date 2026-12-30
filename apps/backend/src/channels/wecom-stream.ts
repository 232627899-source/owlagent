/**
 * 企业微信·智能机器人长连接协议客户端（官方 openws.work.weixin.qq.com，净室裸实现·零依赖）。
 *
 * 照企业微信官方「智能机器人长连接」协议直接调用（Node 22 内置 WebSocket，纯标准库，与个人微信 iLink / 钉钉 Stream 同风格）。
 * 用官方机器人的 bot_id + secret 订阅一条长连接：收用户消息(aibot_msg_callback) → 调引擎 → 流式/文本回复(aibot_respond_msg)。
 *
 * 官方协议（developer.work.weixin.qq.com/document/path/101463）：
 *  1) 连 wss://openws.work.weixin.qq.com，发订阅 {cmd:'aibot_subscribe', headers:{req_id}, body:{bot_id, secret}} → 回 {errcode:0}
 *     （每机器人仅一条有效连接，新连踢旧）。
 *  2) 心跳 {cmd:'ping', headers:{req_id}}，建议每 30s。
 *  3) 收消息 {cmd:'aibot_msg_callback', body:{msgid, aibotid, chatid, chattype:'single|group', from:{userid}, msgtype, text:{content}}}
 *     （msgid 排重；多媒体 v1 暂不取正文）。
 *  4) 回复 {cmd:'aibot_respond_msg', body:{msgtype:'text', text:{content}}}（或 stream 流式、finish=true 结束）；收到回调后 24h 内可回。
 *  5) 事件 {cmd:'aibot_event_callback', ...} —— v1 仅识别、不处理。
 * 无显式 ACK：用对应 respond 应答即可。企业微信为国产域名 → 全局 WebSocket 直连。secret 绝不落日志。
 */
import { randomBytes, createHash } from 'node:crypto';

export const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com';

/** 收到的帧（统一信封）。 */
export interface WecomFrame {
  cmd?: string;
  headers?: { req_id?: string };
  errcode?: number;
  errmsg?: string;
  body?: Record<string, unknown>;
}

/** 解析出的机器人消息（仅取本期需要字段）。 */
export interface WecomBotMessage {
  msgid?: string;
  aibotid?: string;
  chatid?: string;
  chattype?: string; // single | group
  fromUserId?: string;
  msgtype?: string; // text | image | voice | file | video | mixed
  text?: string; // msgtype=text 时的正文
  voiceText?: string; // msgtype=voice 时企微自带语音识别的文字（结构未知→多字段兜底探取；探不到为空）
  /** ★msgtype=image 时探到的图片直链（aibot 协议无官方字段文档→多字段兜底探取 image.url/image_url/url；探不到为空·真机一张即校准）。 */
  imageUrl?: string;
  /** ★图文混排/单图消息的全部图片（官方 100719：mixed.msg_item 可含多张图——全收·此前只取第一张是弱化）。 */
  imageUrls?: Array<{ url: string; aesKey?: string }>;
  /** ★msgtype=image 时 image 对象的字段名清单（只记键名·不记正文/链接），供网关打字段校准日志。 */
  imageKeys?: string;
  /** ★msgtype=image/file 时探到的 AES 解密密钥（企微 CDN 图片/文件是加密的·真机日志已确认 image{url,aeskey}）。 */
  imageAesKey?: string;
  /** ★msgtype=file 时探到的文件 URL。 */
  fileUrl?: string;
  /** ★msgtype=file 时探到的文件 AES 密钥。 */
  fileAesKey?: string;
  /** ★msgtype=video 时探到的视频 URL（官方文档 path/100719：video{url}·长连接模式带 aeskey·100MB 内）。 */
  videoUrl?: string;
  /** ★msgtype=video 时探到的视频 AES 密钥。 */
  videoAesKey?: string;
  /** ★引用消息摘要（官方文档 path/100719：quote{msgtype,text|image|...}——用户引用了一条消息回复时给出·拼进上下文）。 */
  quoteText?: string;
  /** ★引用的图片（quote{msgtype:'image',image{url[,aeskey]}}·官方 100719 引用结构体）：下载解密后随附件进引擎——引用图追问时 AI 看得见那张图。 */
  quoteImage?: { url: string; aesKey?: string };
}

/** 生成请求 id（关联请求/响应）。 */
export function genReqId(): string {
  return randomBytes(8).toString('hex');
}

/** 订阅帧（建连后立即发，用 bot_id+secret 鉴权）。 */
export function buildSubscribe(botId: string, secret: string, reqId: string = genReqId()): string {
  return JSON.stringify({ cmd: 'aibot_subscribe', headers: { req_id: reqId }, body: { bot_id: botId, secret } });
}

/** 心跳帧。 */
export function buildPing(reqId: string = genReqId()): string {
  return JSON.stringify({ cmd: 'ping', headers: { req_id: reqId } });
}

/**
 * 回复帧（aibot_respond_msg）——企业微信智能机器人长连接**必须用 stream 流式格式**
 * （据官方文档 path/101463 + OpenClaw-Wechat 参考实现校准）：
 *   body = { msgtype:'stream', stream:{ id, content, finish } }
 *   · content 为**全量**内容，每次发送替换上一次显示；finish=true 表示本条回复结束。
 *   · 同一条回复的占位帧与最终帧用**同一 streamId** 关联；req_id 用收到回调里的（企微据此关联会话路由）。
 * ⚠️ 旧版用 { msgtype:'text', text:{content} } 是错的——企微收到但**直接丢弃不投递**
 *   （用户真机：网页记录里有、手机企微收不到）。这是关键修复点。
 * streamId 不传则自动生成（一次性回复用）；finish 默认 true。
 */
export function buildRespondText(
  content: string,
  reqId: string = genReqId(),
  streamId?: string,
  finish = true,
  msgItem?: WecomMsgItem[],
  feedbackId?: string,
): string {
  const sid = streamId || 'owlagent_' + randomBytes(8).toString('hex');
  const stream: Record<string, unknown> = { id: sid, content, finish };
  // msg_item：随流式帧内联的图片（参考 OpenClaw-Wechat：stream.msg_item 支持 base64 图片，无需 media_id 上传）。
  if (msgItem && msgItem.length) stream.msg_item = msgItem;
  // ★feedback.id（2026-08-30·官方 101463：挂上后用户可对这条回复点「有用/没用」，反馈经 feedback_event 回调回来）——
  //   通道质量信号就此开通（此前回复没带 id，企微端根本不显示反馈入口，feedback_event 永远是零）。
  if (feedbackId) stream.feedback = { id: feedbackId };
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: { msgtype: 'stream', stream },
  });
}

/** 流式帧内联媒体项（v1 仅图片：jpg/png、≤2MB、base64 内联 + md5）。 */
export interface WecomMsgItem {
  msgtype: 'image';
  image: { base64: string; md5: string };
}

/** ★解析出的事件回调（官方 101463：enter_chat 进会话 / template_card_event 卡片 / feedback_event 反馈 / disconnected_event 踢线）。 */
export interface WecomBotEvent {
  eventtype?: string;
  fromUserId?: string;
  chattype?: string;
}

/** 从事件回调帧提取事件对象（非事件回调返回 null）。纯函数。 */
export function parseBotEvent(frame: WecomFrame): WecomBotEvent | null {  if (!isEventCallback(frame) || !frame.body || typeof frame.body !== 'object') return null;
  const b = frame.body as Record<string, unknown>;
  const ev = (b.event && typeof b.event === 'object' ? b.event : {}) as Record<string, unknown>;
  const from = (b.from && typeof b.from === 'object' ? b.from : {}) as Record<string, unknown>;
  return {
    eventtype: typeof ev.eventtype === 'string' ? ev.eventtype : undefined,
    fromUserId: typeof from.userid === 'string' ? from.userid : undefined,
    chattype: typeof b.chattype === 'string' ? b.chattype : undefined,
  };
}

/** ★反馈事件宽松解析（官方 101463：回复带 feedback.id 后，用户点「有用/没用」触发 feedback_event 回调回来）。
 *  事件字段官方未详列——按已见形态解析（event.feedback / body.feedback 的 id + 评价字段），
 *  评价字段拿不准正负时返回 null（宁缺毋错·调用方记校准日志，真机第一条到了就有真字段名可钉死）。 */
export function extractFeedbackEvent(frame: WecomFrame): { id: string; rating: 'up' | 'down' } | null {
  if (!frame.body || typeof frame.body !== 'object') return null;
  const b = frame.body as Record<string, unknown>;
  const ev = (b.event && typeof b.event === 'object' ? b.event : {}) as Record<string, unknown>;
  // feedback 对象可能在 event.feedback 或 body.feedback
  const fb = [ev.feedback, b.feedback].find((x) => x && typeof x === 'object') as Record<string, unknown> | undefined;
  if (!fb) return null;
  const id = typeof fb.id === 'string' ? fb.id : undefined;
  if (!id) return null;
  // 评价字段候选：rating/score/result/type/option/action——按关键词判正负
  const raw = ['rating', 'score', 'result', 'type', 'option', 'action', 'value']
    .map((k) => fb[k])
    .find((v) => v !== undefined);
  const s = String(raw ?? '').toLowerCase();
  if (/^(up|like|useful|good|有用|赞|👍|positive|1|true)$/.test(s)) return { id, rating: 'up' };
  if (/^(down|dislike|useless|bad|没用|无用|踩|👎|negative|0|false)$/.test(s)) return { id, rating: 'down' };
  return null; // 字段形态未见过 → 交给调用方记校准日志，绝不硬猜褒贬
}

// ══════════ 方案选择模板卡片（2026-08-30·官方 101463 模板卡片 button_interaction·用户「全面发挥企微功能」）══════════

/** 方案选择卡帧（aibot_respond_msg·msgtype=template_card）：button_interaction 型——主标题+按钮组，
 *  点按钮触发 template_card_event（带 task_id+按钮 key 回调）；task_id 关联「哪张待决卡」。 */
export function buildRespondPlanCard(
  reqId: string,
  taskId: string,
  question: string,
  items: Array<{ title: string; recommended?: boolean }>,
): string {
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: {
      msgtype: 'template_card',
      template_card: {
        card_type: 'button_interaction',
        main_title: { title: (question || '请选择一个方案').slice(0, 60), desc: '点一个即按它继续' },
        button_list: items.slice(0, 6).map((it, i) => ({
          text: (it.title || `方案 ${i + 1}`).slice(0, 16),
          style: it.recommended ? 1 : 2, // 推荐项高亮
          key: String(i),
        })),
        task_id: taskId,
      },
    },
  });
}

/** 点选后的卡片原地更新帧（aibot_respond_update_msg·事件回调后 **5 秒内**有效·透传事件 req_id）：
 *  按钮组收成一枚「已选：xxx」，防重复点。 */
export function buildRespondUpdateCard(reqId: string, taskId: string, question: string, chosenTitle: string): string {
  return JSON.stringify({
    cmd: 'aibot_respond_update_msg',
    headers: { req_id: reqId },
    body: {
      response_type: 'update_template_card',
      template_card: {
        card_type: 'button_interaction',
        main_title: { title: (question || '方案选择').slice(0, 60), desc: '已完成选择' },
        button_list: [{ text: `已选：${chosenTitle}`.slice(0, 20), style: 1, key: 'done' }],
        task_id: taskId,
      },
    },
  });
}

/** 模板卡片点击事件宽松解析（task_id + 选中按钮 key；字段名官方未详列→多候选探取，探不到 null 由调用方记校准日志）。 */
export function extractCardEvent(frame: WecomFrame): { taskId: string; key: string } | null {
  if (!frame.body || typeof frame.body !== 'object') return null;
  const b = frame.body as Record<string, unknown>;
  const ev = (b.event && typeof b.event === 'object' ? b.event : {}) as Record<string, unknown>;
  const taskId = [ev.task_id, b.task_id].find((v): v is string => typeof v === 'string' && !!v);
  const key = [ev.key, ev.event_key, ev.selected_key, ev.button_key, ev.button, b.key]
    .map((v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined))
    .find((v): v is string => !!v);
  if (!taskId || key === undefined) return null;
  // key 若是对象形态（如 {key:'1'}）再兜一层
  return { taskId, key };
}



/**
 * ★欢迎语帧（aibot_respond_welcome_msg·官方 101463）：仅在收到 enter_chat 事件后 **5 秒内**可发，
 *   且必须透传事件回调的 req_id（与 aibot_respond_msg 不同·这条是纯 text 体、非 stream）。
 */
export function buildRespondWelcome(content: string, reqId: string): string {
  return JSON.stringify({
    cmd: 'aibot_respond_welcome_msg',
    headers: { req_id: reqId },
    body: { msgtype: 'text', text: { content } },
  });
}

const MSG_ITEM_IMG_MAX_BYTES = 2 * 1024 * 1024;
const MSG_ITEM_MAX = 10;

/**
 * 把引擎产出的图片（base64）转成企微 stream.msg_item 图片项——**仅内联 b64 图**（扫码 aibot 无媒体上传能力，
 * 故 http/url 图无法发）；只收 jpg/png、单图 ≤2MB、最多 10 张。供 buildRespondText 的 msgItem 参数用。
 */
export function buildImageMsgItems(
  images: Array<{ b64?: string; mime?: string; url?: string }> | undefined,
): WecomMsgItem[] {
  const items: WecomMsgItem[] = [];
  for (const im of images || []) {
    if (items.length >= MSG_ITEM_MAX) break;
    if (!im || !im.b64) continue; // 只发内联 b64 图
    let buf: Buffer;
    try {
      buf = Buffer.from(im.b64, 'base64');
    } catch {
      continue;
    }
    if (buf.length === 0 || buf.length > MSG_ITEM_IMG_MAX_BYTES) continue;
    const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng =
      buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!isJpeg && !isPng) continue; // 企微 msg_item 图片仅支持 jpg/png
    items.push({ msgtype: 'image', image: { base64: im.b64, md5: createHash('md5').update(buf).digest('hex') } });
  }
  return items;
}

// —— 临时素材分片上传（aibot 长连接 WS 命令，官方 path/101463）：init→chunk→finish 拿 media_id，再发 file 消息。——
//    文件 ≤20MB、≤100 分片；用 bot 订阅鉴权（扫码 bot 可用，无需 corp 凭据）。

/** 上传初始化帧 → 响应回 upload_id。type 如 'file'/'image'/'voice'/'video'。 */
export function buildUploadInit(
  reqId: string,
  type: string,
  filename: string,
  totalSize: number,
  totalChunks: number,
  md5: string,
): string {
  return JSON.stringify({
    cmd: 'aibot_upload_media_init',
    headers: { req_id: reqId },
    body: { type, filename, total_size: totalSize, total_chunks: totalChunks, md5 },
  });
}

/** 上传分片帧（base64 数据）。chunk_index 默认 0 基（真机若需 1 基由调用方+1）。 */
export function buildUploadChunk(reqId: string, uploadId: string, chunkIndex: number, base64Data: string): string {
  return JSON.stringify({
    cmd: 'aibot_upload_media_chunk',
    headers: { req_id: reqId },
    body: { upload_id: uploadId, chunk_index: chunkIndex, base64_data: base64Data },
  });
}

/** 上传结束帧 → 响应回 media_id。 */
export function buildUploadFinish(reqId: string, uploadId: string): string {
  return JSON.stringify({
    cmd: 'aibot_upload_media_finish',
    headers: { req_id: reqId },
    body: { upload_id: uploadId },
  });
}

/** 文件消息帧（用上传拿到的 media_id 回发文件，如 Word/Excel/PPT/PDF）。 */
export function buildRespondFile(reqId: string, mediaId: string): string {
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: { msgtype: 'file', file: { media_id: mediaId } },
  });
}

/** ★视频消息帧（官方 101463：video{media_id,title?,description?}·上传 type=video·≤10MB）——手机端点开即播（比文件形态体验好）。 */
export function buildRespondVideo(reqId: string, mediaId: string, title?: string): string {
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: { msgtype: 'video', video: { media_id: mediaId, ...(title ? { title: title.slice(0, 60) } : {}) } },
  });
}

/** ★主动推送帧（官方 101463「主动推送消息」：cmd=aibot_send_msg·无需消息回调触发）：单聊 chatid=用户 userid、
 *  chat_type=1；仅支持 markdown / 模板卡片（图片/文件不支持主动推——产物仍走"下次说话补发"队列）。
 *  前提：用户在会话中给机器人**发过消息**（网关记录最近会话·重启后等用户再发一条即恢复）。频率同 30 条/分钟。
 *  markdown content 上限 20480 字节（官方）——超长由调用方分段。 */
export function buildSendMarkdown(chatid: string, content: string, reqId: string = genReqId(), feedbackId?: string): string {
  return JSON.stringify({
    cmd: 'aibot_send_msg',
    headers: { req_id: reqId },
    body: {
      chatid, chat_type: 1, msgtype: 'markdown',
      markdown: { content, ...(feedbackId ? { feedback: { id: feedbackId } } : {}) }, // 定时任务推送也可被赞/踩（官方 markdown.feedback.id）
    },
  });
}

/** 图片消息帧（用上传拿到的 media_id 回发图片）。注：stream.msg_item 内联 base64 实测企微不投递，故图片也走上传→media_id。 */
export function buildRespondImage(reqId: string, mediaId: string): string {
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: { msgtype: 'image', image: { media_id: mediaId } },
  });
}

/** ★语音消息帧（2026-08-31·官方 101463 voice msgtype）：语音条形态——手机端点开即播（比文件形态体验好）。
 *  media_id 由分片上传 type=voice 取得（官方：语音文件仅 amr、≤2MB）。 */
export function buildRespondVoice(reqId: string, mediaId: string): string {
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: { msgtype: 'voice', voice: { media_id: mediaId } },
  });
}

/** 从响应帧多处（顶层/body/data/result）按多字段名兜底取字符串（真机校准上传响应字段名）。 */
function deepPickStr(frame: WecomFrame | null, keys: string[]): string | undefined {
  if (!frame) return undefined;
  const f = frame as unknown as Record<string, unknown>;
  const sources: Array<Record<string, unknown>> = [f];
  for (const key of ['body', 'data', 'result']) {
    const v = f[key];
    if (v && typeof v === 'object') sources.push(v as Record<string, unknown>);
  }
  for (const src of sources) for (const k of keys) {
    const v = src[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

/** 上传初始化响应里的 upload_id（多字段兜底）。 */
export function pickUploadId(frame: WecomFrame | null): string | undefined {
  return deepPickStr(frame, ['upload_id', 'uploadId', 'uploadid', 'uploadID']);
}

/** 上传结束响应里的 media_id（多字段兜底）。 */
export function pickMediaId(frame: WecomFrame | null): string | undefined {
  return deepPickStr(frame, ['media_id', 'mediaId', 'mediaid', 'mediaID']);
}

/** 解析一帧（坏 JSON 返回 null）。纯函数。 */
export function parseFrame(raw: string): WecomFrame | null {
  try {
    return JSON.parse(raw) as WecomFrame;
  } catch {
    return null;
  }
}

/** 是否订阅成功响应（errcode===0 且无 cmd，或带订阅相关）。纯函数。 */
export function isSubscribeOk(frame: WecomFrame): boolean {
  return frame.errcode === 0 && !frame.cmd;
}

/** 是否机器人消息回调。纯函数。 */
export function isMsgCallback(frame: WecomFrame): boolean {
  return frame.cmd === 'aibot_msg_callback';
}

/** 是否事件回调（进入会话/卡片点击/反馈）。纯函数。 */
export function isEventCallback(frame: WecomFrame): boolean {
  return frame.cmd === 'aibot_event_callback';
}

/**
 * 尽力探取企微「语音识别文字」（企微若自带语音转文字，文字一般在 voice/audio 子对象的 content/text/recognition）。
 * 企微 aibot 语音回调结构无公开规范→多层多字段兜底；探不到返回 ''（上层友好兜底 + 已有结构校准日志会记下真机字段）。
 */
function pickVoiceText(b: Record<string, unknown>): string {
  const subs: Array<Record<string, unknown>> = [];
  for (const k of ['voice', 'audio']) {
    const v = b[k];
    if (v && typeof v === 'object') subs.push(v as Record<string, unknown>);
  }
  for (const src of subs)
    for (const k of ['recognition', 'content', 'text', 'asr', 'speech_text']) {
      const v = src[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  // 顶层不易混淆的识别字段（避免误取 text 消息体）。
  for (const k of ['recognition', 'asr', 'speech_text']) {
    const v = b[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** 从消息回调帧提取机器人消息对象（非回调或坏数据返回 null）。纯函数。 */
export function parseBotMessage(frame: WecomFrame): WecomBotMessage | null {
  if (!isMsgCallback(frame) || !frame.body || typeof frame.body !== 'object') return null;
  const b = frame.body as Record<string, unknown>;
  const from = (b.from && typeof b.from === 'object' ? (b.from as Record<string, unknown>) : {}) as Record<string, unknown>;
  const textObj = (b.text && typeof b.text === 'object' ? (b.text as Record<string, unknown>) : {}) as Record<string, unknown>;
  const msgtype = typeof b.msgtype === 'string' ? b.msgtype : undefined;
  // ★图文混排（官方文档 path/100719：mixed{msg_item:[{msgtype:'text',text:{content}}|{msgtype:'image',image:{url[,aeskey]}}]}）
  //   → 文本段拼进正文、**全部**图片段都收（官方可多图·2026-08-29 补齐：此前只取第一张是弱化）。
  const mixed = msgtype === 'mixed' ? pickMixed(b) : null;
  // 单图消息也归一成列表（网关同一条环线下载解密识图·最多 8 张与引擎附件口径一致）。
  const imageList: Array<{ url: string; aesKey?: string }> = [];
  if (msgtype === 'image') {
    const u = pickImageUrl(b);
    if (u) imageList.push({ url: u, aesKey: pickAesKey(b, 'image') });
  } else if (mixed?.images?.length) {
    imageList.push(...mixed.images.slice(0, 8));
  }
  return {
    msgid: typeof b.msgid === 'string' ? b.msgid : undefined,
    aibotid: typeof b.aibotid === 'string' ? b.aibotid : undefined,
    chatid: typeof b.chatid === 'string' ? b.chatid : undefined,
    chattype: typeof b.chattype === 'string' ? b.chattype : undefined,
    fromUserId: typeof from.userid === 'string' ? from.userid : undefined,
    msgtype,
    text: typeof textObj.content === 'string' ? textObj.content : (mixed?.text || undefined),
    voiceText: msgtype === 'voice' || msgtype === 'audio' ? pickVoiceText(b) : undefined,
    // ★图片直链探取（2026-08-29·多字段兜底·与 pickVoiceText 同做法）：企微 aibot 图片字段无官方文档。
    imageUrl: imageList[0]?.url,
    imageUrls: imageList.length ? imageList : undefined,
    imageAesKey: imageList[0]?.aesKey,
    fileUrl: msgtype === 'file' ? (typeof b.file === 'object' && b.file ? String((b.file as Record<string, unknown>).url || '') : '') : undefined,
    fileAesKey: msgtype === 'file' ? pickAesKey(b, 'file') : undefined,
    // ★视频（官方 path/100719：video{url}·长连接模式带 aeskey）——下载+解密后走文件路径。
    videoUrl: msgtype === 'video' ? objUrl(b, 'video') : undefined,
    videoAesKey: msgtype === 'video' ? objField(b, 'video', ['aeskey', 'aes_key', 'key']) : undefined,
    // ★引用摘要（quote{msgtype,text|image|mixed|voice|file|video}）——用户引用某条消息再回复时给出。
    quoteText: quoteSummary(b),
    quoteImage: pickQuoteImage(b),
    imageKeys: msgtype === 'image' ? (b.image && typeof b.image === 'object' ? Object.keys(b.image as object).join(',') : '(无 image 对象)') : undefined,
  };
}

/** ★取子对象里的 http(s) 直链 url（image/file/video 共用·只认 http 开头）。纯函数。 */
function objUrl(b: Record<string, unknown>, field: string): string | undefined {
  const o = b[field];
  if (!o || typeof o !== 'object') return undefined;
  const u = (o as Record<string, unknown>).url;
  if (typeof u === 'string' && (u.startsWith('http://') || u.startsWith('https://'))) return u;
  return undefined;
}

/** ★取子对象里指定候选键的字符串值。纯函数。 */
function objField(b: Record<string, unknown>, field: string, keys: string[]): string | undefined {
  const o = b[field];
  if (!o || typeof o !== 'object') return undefined;
  for (const k of keys) {
    const v = (o as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.length >= 16) return v;
  }
  return undefined;
}

/** ★图文混排解析（官方 path/100719：mixed.msg_item 数组·text 段取 content·**全部** image 段都收·≤8 张）。纯函数。 */
function pickMixed(b: Record<string, unknown>): { text?: string; images?: Array<{ url: string; aesKey?: string }> } | null {
  const m = b.mixed;
  if (!m || typeof m !== 'object') return null;
  const items = (m as Record<string, unknown>).msg_item;
  if (!Array.isArray(items)) return null;
  const texts: string[] = [];
  const images: Array<{ url: string; aesKey?: string }> = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const item = it as Record<string, unknown>;
    if (item.msgtype === 'text' && item.text && typeof item.text === 'object') {
      const c = (item.text as Record<string, unknown>).content;
      if (typeof c === 'string' && c.trim()) texts.push(c.trim());
    } else if (item.msgtype === 'image') {
      const img = item.image && typeof item.image === 'object' ? (item.image as Record<string, unknown>) : undefined;
      const u = img?.url;
      if (typeof u === 'string' && (u.startsWith('http://') || u.startsWith('https://'))) {
        const k = img?.aeskey ?? img?.aes_key;
        images.push({ url: u, ...(typeof k === 'string' && k.length >= 16 ? { aesKey: k } : {}) });
      }
    }
  }
  if (!texts.length && !images.length) return null;
  return { text: texts.join('\n') || undefined, images };
}

/** ★引用消息摘要（官方 path/100719：quote{msgtype, text|image|mixed|voice|file|video}——文本直取·其余给类型名）。纯函数。 */
/** ★引用的图片（quote.msgtype='image' → quote.image{url[,aeskey]}）：取不到返回 undefined。纯函数。 */
function pickQuoteImage(b: Record<string, unknown>): { url: string; aesKey?: string } | undefined {
  const q = b.quote;
  if (!q || typeof q !== 'object') return undefined;
  const qq = q as Record<string, unknown>;
  if (qq.msgtype !== 'image') return undefined;
  const img = qq.image && typeof qq.image === 'object' ? (qq.image as Record<string, unknown>) : undefined;
  const u = img?.url;
  if (typeof u !== 'string' || !(u.startsWith('http://') || u.startsWith('https://'))) return undefined;
  const k = img?.aeskey ?? img?.aes_key;
  return { url: u, ...(typeof k === 'string' && k.length >= 16 ? { aesKey: k } : {}) };
}

function quoteSummary(b: Record<string, unknown>): string | undefined {
  const q = b.quote;
  if (!q || typeof q !== 'object') return undefined;
  const qq = q as Record<string, unknown>;
  const type = typeof qq.msgtype === 'string' ? qq.msgtype : '';
  const t = qq.text && typeof qq.text === 'object' ? (qq.text as Record<string, unknown>).content : undefined;
  if (typeof t === 'string' && t.trim()) return t.trim().slice(0, 200);
  const v = qq.voice && typeof qq.voice === 'object' ? (qq.voice as Record<string, unknown>).content : undefined;
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200);
  // mixed 引用：文本段拼接
  const mx = qq.mixed && typeof qq.mixed === 'object' ? pickMixed({ mixed: qq.mixed }) : null;
  if (mx?.text) return mx.text.slice(0, 200);
  const label = type === 'image' ? '一张图片' : type === 'file' ? '一份文件' : type === 'video' ? '一段视频' : type === 'voice' ? '一条语音' : '一条消息';
  return label;
}

/**
 * 取纯文本内容：text 类型→正文；**voice/audio 语音→企微自带识别的文字（探到才有）**。其它类型空串，由上层决定。纯函数。
 */
/** ★探图片直链（2026-08-29·aibot 协议无官方字段文档→多字段兜底）：image.url / image_url / url / image.image_url，
 *  只认 http(s) 直链（media_id 形态需另接下载 API·先不硬猜）。探不到为空，上层打字段校准日志。纯函数。 */
function pickImageUrl(b: Record<string, unknown>): string | undefined {
  const img = b.image && typeof b.image === 'object' ? (b.image as Record<string, unknown>) : {};
  const cands = [img.url, img.image_url, b.image_url, b.url];
  for (const c of cands) {
    if (typeof c === 'string' && (c.startsWith('http://') || c.startsWith('https://'))) return c;
  }
  return undefined;
}

/** ★探取 AES 密钥（企微 CDN 图片/文件加密·image/file 对象的 aeskey 字段）。纯函数。 */
function pickAesKey(b: Record<string, unknown>, field: 'image' | 'file'): string | undefined {
  const obj = b[field] && typeof b[field] === 'object' ? (b[field] as Record<string, unknown>) : {};
  const cands = [obj.aeskey, obj.aes_key, obj.key, b.aeskey];
  for (const c of cands) {
    if (typeof c === 'string' && c.length >= 16) return c;
  }
  return undefined;
}

export function botMessageText(m: WecomBotMessage): string {
  if (m.msgtype === 'text') return (m.text || '').trim();
  if (m.msgtype === 'voice' || m.msgtype === 'audio') return (m.voiceText || '').trim();
  if (m.msgtype === 'mixed') return (m.text || '').trim(); // ★图文混排的文本段（图片段走 inboundImage）
  return '';
}

/** 是否语音消息（用于"企微没给识别文字"时的友好兜底判断）。纯函数。 */
export function isVoiceMessage(m: WecomBotMessage): boolean {
  return m.msgtype === 'voice' || m.msgtype === 'audio';
}

/**
 * 是否群聊消息（用户「只回一对一好友、排除群信息」）。纯函数。
 * 企微回调 chattype='single'|'group'：含 group 视为群聊（一律不自动回）；'single' 或缺省（私聊）视为一对一。
 */
export function isGroupChat(chattype?: string): boolean {
  return String(chattype || '').toLowerCase().includes('group');
}
