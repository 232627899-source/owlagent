import { readJsonStrict } from '../storage/revision-store.js';

export function readReferenceJson(file: string, fallback: unknown): unknown {
  return readJsonStrict<unknown>(file, fallback);
}

export function referenceObject(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`清理引用数据不完整：${where} 不是对象`);
  return value as Record<string, unknown>;
}

export function referenceArray(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`清理引用数据不完整：${where} 不是数组`);
  return value;
}

export function referenceUrl(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new Error(`清理引用数据不完整：${where} 的 URL 不是字符串`);
  return value;
}

export function conversationMediaUrls(users: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [username, rawList] of Object.entries(referenceObject(users, '会话 users'))) {
    for (const [index, rawConv] of referenceArray(rawList, `会话 ${username}`).entries()) {
      const conv = referenceObject(rawConv, `会话 ${username}[${index}]`);
      for (const [messageIndex, rawMessage] of referenceArray(conv.messages, `会话消息 ${username}[${index}]`).entries()) {
        const message = referenceObject(rawMessage, `会话消息 ${username}[${index}][${messageIndex}]`);
        for (const field of ['images', 'videos'] as const) {
          for (const url of referenceArray(message[field] ?? [], `会话 ${field}`)) out.push(referenceUrl(url, `会话 ${field}`));
        }
        for (const rawDoc of referenceArray(message.docs ?? [], '会话文档')) {
          const doc = referenceObject(rawDoc, '会话文档');
          if (doc.url !== undefined) out.push(referenceUrl(doc.url, '会话文档'));
        }
      }
    }
  }
  return out;
}
