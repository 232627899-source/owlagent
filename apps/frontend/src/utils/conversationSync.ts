import { cloneMessages, isEmptyAssistantMessage, type Conversation, type MessageTombstone, type ViewMessage } from './conversation';

export interface ConversationMutation {
  upserts: ViewMessage[];
  deletions: MessageTombstone[];
  order: string[];
  metadata?: Pick<Conversation, 'title' | 'renamed' | 'pinned' | 'updatedAt'>;
}

let idSequence = 0;
function hashText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function freshMessageId(): string {
  idSequence += 1;
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ? `m-${uuid}` : `m-${Date.now().toString(36)}-${idSequence.toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export function ensureConversationMessageIds(conv: Pick<Conversation, 'id' | 'messages'>): void {
  if (!Array.isArray(conv.messages)) return;
  const used = new Set<string>();
  conv.messages.forEach((message, index) => {
    if (message.id && message.id.length <= 256 && !used.has(message.id)) {
      used.add(message.id);
      return;
    }
    let id = `m-legacy-${hashText(conv.id)}-${index.toString(36)}-${hashText(`${message.role}:${message.at ?? ''}:${message.jobId || ''}`)}`;
    while (used.has(id)) id = freshMessageId();
    message.id = id;
    used.add(id);
  });
}

function sameMessage(a: ViewMessage | undefined, b: ViewMessage): boolean {
  return !!a && JSON.stringify(a) === JSON.stringify(b);
}

function tombstone(message: ViewMessage, deletedAt: number): MessageTombstone {
  return {
    id: message.id!,
    ...(message.jobId ? { jobId: message.jobId } : {}),
    role: message.role,
    ...(message.at !== undefined ? { at: message.at } : {}),
    deletedAt,
  };
}

export function diffConversation(base: Conversation | undefined, next: Conversation, now = Date.now()): ConversationMutation {
  if (base) ensureConversationMessageIds(base);
  ensureConversationMessageIds(next);
  const previous = new Map((base?.messages || []).map((message) => [message.id, message]));
  const hasBody = Array.isArray(next.messages);
  const nextMessages = next.messages || base?.messages || [];
  // 同一作业可能由服务端先落盘，消息 ID 和浏览器占位 ID 不同。
  const current = new Set(nextMessages.map((message) => message.id));
  const currentJobs = new Set(nextMessages.map((message) => message.jobId).filter(Boolean));
  const upserts = hasBody ? nextMessages.filter((message) => !sameMessage(previous.get(message.id), message)) : [];
  const deletions = hasBody ? (base?.messages || [])
    .filter((message) => !current.has(message.id) && !(message.jobId && currentJobs.has(message.jobId)))
    .map((message) => tombstone(message, now)) : [];
  const metadata = !base || base.title !== next.title || base.renamed !== next.renamed || base.pinned !== next.pinned || base.updatedAt !== next.updatedAt
    ? { title: next.title, renamed: next.renamed, pinned: next.pinned, updatedAt: next.updatedAt }
    : undefined;
  return { upserts, deletions, order: nextMessages.map((message) => message.id!), metadata };
}

export function mergeMutation(previous: ConversationMutation | undefined, next: ConversationMutation): ConversationMutation {
  if (!previous) return next;
  const deleted = new Map(previous.deletions.map((item) => [item.id, item]));
  for (const item of next.deletions) {
    const old = deleted.get(item.id);
    deleted.set(item.id, old ? { ...item, deletedAt: Math.max(old.deletedAt, item.deletedAt) } : item);
  }
  const upserts = new Map(previous.upserts.filter((item) => !deleted.has(item.id!)).map((item) => [item.id, item]));
  for (const item of next.upserts) if (!deleted.has(item.id!)) upserts.set(item.id, item);
  return {
    upserts: [...upserts.values()],
    deletions: [...deleted.values()],
    order: next.order,
    metadata: next.metadata || previous.metadata,
  };
}

function matchPendingAssistant(remote: ViewMessage, update: ViewMessage): boolean {
  return remote.role === 'assistant'
    && update.role === 'assistant'
    && !!remote.jobId
    && (update.jobId ? remote.jobId === update.jobId : update.at !== undefined && remote.at === update.at)
    && isEmptyAssistantMessage(update);
}

export function replayMutation(remote: Conversation, mutation: ConversationMutation): Conversation {
  const messages = cloneMessages(remote.messages || []);
  for (const tomb of mutation.deletions) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.id === tomb.id || (tomb.jobId && message.jobId === tomb.jobId)) messages.splice(i, 1);
    }
  }
  const removedIds = new Set(remote.messageTombstones?.map(t => t.id));
  const removedJobs = new Set(remote.messageTombstones?.map(t => t.jobId).filter(Boolean));
  for (const update of cloneMessages(mutation.upserts)) {
    if ((update.id && removedIds.has(update.id)) || (update.jobId && removedJobs.has(update.jobId))) continue;
    const index = messages.findIndex((message) => message.id === update.id
      || (update.jobId && message.jobId === update.jobId)
      || matchPendingAssistant(message, update)
      || (update.id?.startsWith('m-legacy-') && !(message.jobId && update.jobId) && update.at !== undefined && message.at === update.at && message.role === update.role));
    if (index >= 0) {
      const existing = messages[index];
      messages[index] = matchPendingAssistant(existing, update)
        ? { ...existing, id: update.id, minimal: update.minimal ?? existing.minimal }
        : { ...existing, ...update };
    } else messages.push(update);
  }
  if (messages.every((message) => typeof message.at === 'number')) {
    messages.sort((a, b) => (a.at || 0) - (b.at || 0));
  }
  // 远端可能只落了后面几轮。没有时间戳的旧提问也要跟原答复配对，保留其他窗口独有的消息位置。
  const byId = new Map(messages.map(m => [m.id, m]));
  const ordered = mutation.order.map(id => byId.get(id)).filter((m): m is ViewMessage => !!m);
  const local = new Set(ordered);
  let slot = 0;
  for (let i = 0; i < messages.length; i++) {
    if (local.has(messages[i])) messages[i] = ordered[slot++];
  }
  const tombstones = new Map((remote.messageTombstones || []).map((item) => [item.id, item]));
  for (const item of mutation.deletions) {
    const old = tombstones.get(item.id);
    tombstones.set(item.id, old ? { ...item, deletedAt: Math.max(old.deletedAt, item.deletedAt) } : item);
  }
  return {
    ...remote,
    ...(mutation.metadata || {}),
    updatedAt: Math.max(remote.updatedAt || 0, mutation.metadata?.updatedAt || 0),
    revision: remote.revision,
    messages,
    ...(tombstones.size ? { messageTombstones: [...tombstones.values()] } : {}),
  };
}
