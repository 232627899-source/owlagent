// ★入站消息「落网页记录」公共件（T54·2026-09-03 四网关抽基座）：收到的消息/来图/来文件落一条 in 记录
// （网页端「外部通道记录」直接看到对方说了什么、发了什么）。此前主记录装配在企微/钉钉/飞书三份近逐字抄、
// 多图循环两份逐字抄——改一处漏两处。字节级校验/解密等平台校准细节留在各网关（差异大·强行合并必漂移）。

import { randomUUID } from 'node:crypto';
import type { ChannelMessagesStore } from './messages-store.js';
import type { MediaStore } from '../media/store.js';

/** 落一条入站记录（正文 + 可选图片卡/文件卡——卡 url 由调用方先落媒体库拿同源 URL）。 */
export function appendInboundRecord(
  messages: ChannelMessagesStore,
  workspaceKey: string,
  channelId: string,
  o: {
    text: string;
    fromName: string;
    image?: { url: string; mime?: string };
    file?: { url: string; name: string; mime?: string };
  },
): void {
  messages.append(workspaceKey, channelId, {
    id: randomUUID(),
    direction: 'in',
    text: o.text,
    ts: Date.now(),
    fromName: o.fromName,
    ...(o.image ? { kind: 'image' as const, url: o.image.url, mime: o.image.mime } : {}),
    ...(o.file ? { kind: 'file' as const, url: o.file.url, fileName: o.file.name, mime: o.file.mime } : {}),
  });
}

/** 多图消息第 2 张起：各落媒体库一张 in 图片卡（记录层一条一图·网页端逐张可见）。单张落盘失败不连累其余。 */
export function appendInboundImageCards(
  messages: ChannelMessagesStore,
  media: MediaStore | undefined,
  workspaceKey: string,
  channelId: string,
  fromName: string,
  extraImages: string[],
  mimeOf: (dataUrl: string) => string = () => 'image/png',
): void {
  for (const ex of extraImages) {
    try {
      const exUrl = media ? media.save(workspaceKey, ex.split(',')[1] || '', mimeOf(ex)) : '';
      if (exUrl) {
        messages.append(workspaceKey, channelId, {
          id: randomUUID(), direction: 'in', text: '[图片]', ts: Date.now(),
          fromName, kind: 'image' as const, url: exUrl, mime: mimeOf(ex),
        });
      }
    } catch { /* 单张落盘失败不连累其余 */ }
  }
}
