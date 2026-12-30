/**
 * 通道消息聚合器（2026-08-31 用户真机痛点）：「发一张图+一段文字说怎么改」在 IM 里是分批到的——
 * 文字先到、图片/文档（要上传）十几秒后才到。原先按到达顺序逐条处理：AI 先收到「帮我修改这张图」
 * 抢答「你还没发图」，十几秒后图到了又单跑一轮——体验割裂。
 *
 * 正解＝**指代感知合并**（不一刀切延迟）：
 *   · 文字里带附件指代（这张图/这个文档/刚发的…）→ 进「待附件」缓冲，附件（图/文件/视频）到达即
 *     **合并成一轮**（文字+附件一起进引擎）；超时（默认 20s）没等到 → 按纯文字处理（AI 照实说没收到）。
 *   · 附件先到 → 小窗（默认 4s）等文字说明，来了一并处理；没来就直接处理附件。
 *   · 无指代的普通文字 → 立即处理（零延迟·零回归）。多条纯文字不合并（连发碎片照旧各回各的）。
 *
 * 负载泛型：网关把原消息对象原样存入，凑齐/到点时整组取回自行合并（各网关消息形态不同·合并不上收）。
 * 纯标准库；定时器到点自清（进程退出无残留）；同会话多组并发安全（各 key 独立）。
 */

import type { WecomBotMessage } from './wecom-stream.js';
import type { DingtalkBotMessage } from './dingtalk-stream.js';
import { extractText, type IlinkMsg, type IlinkMsgItem } from './wechat-text.js';

/** 附件指代词（中文 IM 真实语料）：命中即认为这条文字「在等一个附件」。 */
const ATTACHMENT_CUES = [
  '这张图', '这个图', '这张图片', '这个图片', '这张照', '这张截图', '刚发的图', '上面的图', '改这张图',
  '这个文件', '这个文档', '这份文件', '这份文档', '刚发的文件', '刚发的文档',
  '这个表格', '这份表格', '这个excel', '这个ppt', '这个pdf', '这个word', '刚发的表格',
  '这个视频', '这段视频', '这个音频', '这段录音', '这段音频', '刚发的录音',
  '刚发的', '刚传', '附件里', '如下图', '如图', '见图', '按图', '照着图', '参考图',
  '这个logo', '这张海报', '这张名片', '这个包装', '这个样品', '这个封面',
];

/** 该文字是否在「等附件」（附件指代命中）。纯函数·可测。 */
export function hasAttachmentCue(text: string): boolean {
  const t = (text || '').toLowerCase();
  if (!t.trim()) return false;
  return ATTACHMENT_CUES.some((cue) => t.includes(cue.toLowerCase()));
}

interface PendingGroup<T> {
  items: T[];
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 聚合器：每会话（key）一条 pending。fire(key, items) 由调用方实现（把合并后的组交给原有处理流水线）。
 * opts: waitTextMs（文字等附件上限·默认 20000）、waitAttachmentMs（附件等文字小窗·默认 4000）。
 */
export class MessageBatcher<T> {
  private readonly pending = new Map<string, PendingGroup<T>>();
  constructor(
    private readonly fire: (key: string, items: T[]) => void,
    private readonly opts: { waitTextMs?: number; waitAttachmentMs?: number } = {},
  ) {}

  /** 文字到达：有附件指代 → 等附件（附件来即合并/超时单发）；无指代 → 立即单发。 */
  ingestText(key: string, item: T): void {
    if (this.pending.has(key)) {
      // 有附件在小窗等文字 → 立即合并
      const p = this.pending.get(key)!;
      p.items.push(item);
      this.flush(key);
      return;
    }
    this.pending.set(key, {
      items: [item],
      timer: setTimeout(() => this.flush(key), this.opts.waitTextMs ?? 20_000),
    });
  }

  /** 附件到达（图片/文件/视频/mixed）：有 pending 文字 → 合并发；否则小窗等文字说明。 */
  ingestAttachment(key: string, item: T): void {
    if (this.pending.has(key)) {
      const p = this.pending.get(key)!;
      p.items.push(item);
      this.flush(key); // 文字已等到附件 → 合并发
      return;
    }
    this.pending.set(key, {
      items: [item],
      timer: setTimeout(() => this.flush(key), this.opts.waitAttachmentMs ?? 4_000),
    });
  }

  /** 无指代的普通文字：立即处理（零延迟·调用方自己判过指代后直接调 fire 也行）。 */
  fireNow(key: string, item: T): void {
    this.fire(key, [item]);
  }

  /** 到点/凑齐 → 发出并清理。 */
  private flush(key: string): void {
    const p = this.pending.get(key);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(key);
    this.fire(key, p.items);
  }
}

/**
 * 钉钉批次合并（纯函数·可测·2026-08-31 与企微同款「图+文分批到」痛点修法）：
 *   · 文字+语音 → 保持 audio 形态，指令前置到 recognition 转写文本前；
 *   · 文字+图/文件 → 保持附件形态（picture/file 分支要的 downloadCode 等字段原样保留），
 *     指令文字注入 text.content（handleMessage 对非 text 类型也取该字段·配套一行改动）；
 *   · 单条 → 原样返回（零变化）。
 */
export function mergeDingtalkBatch<T extends { msg: DingtalkBotMessage }>(items: T[]): T {
  if (items.length === 1) return items[0];
  const textItem = items.find((i) => i.msg.msgtype === 'text' && (i.msg.text?.content || '').trim());
  const cue = (textItem?.msg.text?.content || '').trim();
  const batchId = 'batch-' + items.map((i) => i.msg.msgId || '').filter(Boolean).join('+');
  const audioItem = items.find((i) => i.msg.msgtype === 'audio');
  if (audioItem) {
    const rec = (audioItem.msg.content?.recognition || '').trim();
    return {
      ...audioItem,
      msg: {
        ...audioItem.msg,
        msgId: batchId,
        content: { ...audioItem.msg.content, recognition: cue ? `${cue}\n${rec}` : rec },
      },
    };
  }
  const att = items.find((i) => i.msg.msgtype === 'picture' || i.msg.msgtype === 'file') || items[items.length - 1];
  return { ...att, msg: { ...att.msg, msgId: batchId, text: { content: cue || att.msg.text?.content || '' } } };
}
/**
 * 飞书批次合并（纯函数·可测·2026-08-31 同款）：以附件事件为底（保留下载所需的 message_id/content），
 * 把指令文字注入 content.text（handleMessage 对非 text 类型也先取它·配套预解析）；
 * 语音场景指令也在 content.text——转写结果随后**附加**在其后（指令在前·内容在后）。单条原样返回。
 */
export function mergeFeishuBatch<T extends { data: unknown }>(items: T[]): T {
  if (items.length === 1) return items[0];
  const msgOf = (d: unknown): Record<string, unknown> => ((d as { message?: Record<string, unknown> }).message || {});
  const contentOf = (d: unknown): Record<string, unknown> => {
    try {
      return JSON.parse(typeof msgOf(d).content === 'string' ? (msgOf(d).content as string) : '{}') as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const textItem = items.find((i) => msgOf(i.data).message_type === 'text');
  const cue = typeof contentOf(textItem?.data ?? {}).text === 'string' ? (contentOf(textItem?.data ?? {}).text as string).trim() : '';
  const attItem = items.find((i) => ['image', 'file', 'audio', 'post', 'media'].includes(String(msgOf(i.data).message_type))) || items[items.length - 1];
  const attMsg = { ...msgOf(attItem.data) };
  const mergedContent = { ...contentOf(attItem.data) };
  if (cue) mergedContent.text = cue;
  attMsg.content = JSON.stringify(mergedContent);
  attMsg.message_id = 'batch-' + items.map((i) => String(msgOf(i.data).message_id || '')).filter(Boolean).join('+');
  return { ...attItem, data: { ...(attItem.data as Record<string, unknown>), message: attMsg } };
}
/**
 * 个人微信批次合并（纯函数·可测·2026-08-31 同款）：item_list 天然支持「指令+附件」拼接——
 * 指令文字合成一个 text_item 放在最前，附件 items（图/文件/视频/语音）原样跟在其后；
 * 引擎看到的就是「一句话+一堆附件」一条消息（handleMessage 零改动）。单条原样返回。
 */
export function mergeWechatBatch<T extends { msg: IlinkMsg }>(items: T[]): T {
  if (items.length === 1) return items[0];
  const textItem = items.find((i) => extractText(i.msg));
  const cue = textItem ? extractText(textItem.msg) : '';
  const attItems = items.flatMap((i) => (i === textItem ? [] : i.msg.item_list || []));
  const base = items.find((i) => i !== textItem && (i.msg.item_list || []).length) || items[items.length - 1];
  const cueItem: IlinkMsgItem[] = cue ? [{ text_item: { text: cue } }] : [];
  return { ...base, msg: { ...base.msg, item_list: [...cueItem, ...attItems] } };
}
/**
 * 企微批次合并（纯函数·可测）：把一组 {msg} 合成一条「文字+附件同轮」的消息——
 *   · 文字+语音 → 保持 voice 形态，指令文字前置于转写文本（引擎一眼看到「指令+内容」，handleMessage 零改动）；
 *   · 文字+文件/视频 → mixed 形态并带上 fileUrl/videoUrl（handleMessage 文件/视频分支按 mixed 放行）；
 *   · 文字+图(含 mixed) → mixed 形态，图片并集（≤8 与引擎附件口径一致）；
 *   · 单条 → 原样返回（零变化）。
 */
export function mergeWecomBatch<T extends { msg: WecomBotMessage; reqId?: string }>(items: T[]): T {
  if (items.length === 1) return items[0];
  const textItem = items.find((i) => i.msg.msgtype === 'text' && (i.msg.text || '').trim());
  const cue = (textItem?.msg.text || '').trim();
  const voiceItem = items.find((i) => i.msg.msgtype === 'voice' || i.msg.msgtype === 'audio');
  const base = textItem || items[0];
  if (voiceItem) {
    const vt = (voiceItem.msg.voiceText || '').trim();
    return {
      ...voiceItem,
      msg: { ...voiceItem.msg, msgid: 'batch-' + items.map((i) => i.msg.msgid || '').filter(Boolean).join('+'), voiceText: cue ? `${cue}\n${vt}` : vt },
    };
  }
  const fileItem = items.find((i) => i.msg.msgtype === 'file');
  const videoItem = items.find((i) => i.msg.msgtype === 'video');
  const imageUrls = items
    .flatMap((i) => i.msg.imageUrls || (i.msg.imageUrl ? [{ url: i.msg.imageUrl, aesKey: i.msg.imageAesKey }] : []))
    .slice(0, 8);
  const synth: WecomBotMessage = {
    ...base.msg,
    msgid: 'batch-' + items.map((i) => i.msg.msgid || '').filter(Boolean).join('+'),
    msgtype: 'mixed',
    text: cue || base.msg.text || '',
    imageUrls: imageUrls.length ? imageUrls : undefined,
    fileUrl: fileItem?.msg.fileUrl,
    fileAesKey: fileItem?.msg.fileAesKey,
    videoUrl: videoItem?.msg.videoUrl,
    videoAesKey: videoItem?.msg.videoAesKey,
  };
  return { ...base, msg: synth };
}
