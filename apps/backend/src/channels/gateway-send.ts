// ★分段回发公共件（T54·2026-09-03 四网关抽基座第三件）：钉钉/飞书的「markdown 优先 → 失败退纯文本」
// 回发骨架此前两份逐字同（只差卡片名/段长/判停）；收口一处。企微（流式全量替换）与个人微信（纯文本直发）
// 形态不同、不并入。段间发送失败即停（不刷乱序后续段），绝不丢已发内容；返回实际走出的形态（供日志/统计）。

import type { createLogger } from '../core/logger.js';
import { chunkText } from './wechat-text.js';

export interface ChunkedMarkdownReplyOpts {
  /** markdown 原文（空串＝直接走纯文本）。 */
  raw: string;
  /** 拍平的纯文本（markdown 发送失败时的退路）。 */
  plain: string;
  /** markdown 段长上限（钉钉/飞书均 3500）。 */
  markdownMax: number;
  /** 纯文本段长上限（平台限流口径不同：钉钉 1800 / 飞书 4000）。 */
  plainMax: number;
  sendMarkdown: (chunk: string) => Promise<void>;
  sendPlain: (chunk: string) => Promise<void>;
  /** 段间判停（连接已断/进程停 → 停发剩余段；飞书用）。 */
  stopped?: () => boolean;
  /** 平台中文名（warn 日志）。 */
  label: string;
  /** markdown 形态名（日志区分：钉钉「markdown」/飞书「markdown卡片」）。 */
  markdownLabel: string;
  log: ReturnType<typeof createLogger>;
}

/** markdown 分段优先发送；任一段失败 → 整体退纯文本分段发送（段间失败即停）。 */
export async function sendChunkedMarkdownReply(o: ChunkedMarkdownReplyOpts): Promise<'markdown' | 'plain'> {
  const raw = o.raw.trim();
  if (raw) {
    let sent = false;
    for (const chunk of chunkText(raw, o.markdownMax)) {
      if (o.stopped?.()) break;
      try {
        await o.sendMarkdown(chunk);
        sent = true;
      } catch (e) {
        o.log.warn(`${o.label}回复(${o.markdownLabel})发送失败：${(e as Error).message}（退回纯文本）`);
        break;
      }
    }
    if (sent) return 'markdown';
  }
  for (const chunk of chunkText(o.plain, o.plainMax)) {
    if (o.stopped?.()) break;
    try {
      await o.sendPlain(chunk);
    } catch (e) {
      o.log.warn(`${o.label}回复发送失败：${(e as Error).message}`);
      break;
    }
  }
  return 'plain';
}
