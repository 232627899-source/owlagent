import { ui as uiText } from '../i18n/ui.js';
import type { ApiError } from '../api/client';
import { cloneMessages, type Conversation } from './conversation';
import { diffConversation, mergeMutation, replayMutation, type ConversationMutation } from './conversationSync';

interface ConflictBody {
  deleted?: boolean;
  conversation?: Conversation;
  currentRevision?: number;
}

export interface ConversationWriteTransport {
  get(id: string): Promise<Conversation>;
  put(id: string, conv: Conversation, expectedRevision: number, keepalive: boolean): Promise<{ revision: number }>;
}

export interface ConversationWriteDeps {
  transport: ConversationWriteTransport;
  find(id: string): Conversation | undefined;
  isCurrent(): boolean;
  committed(id: string, conv: Conversation): void;
  failed(id: string, error: unknown): void;
}

function snapshot(conv: Conversation): Conversation {
  return {
    ...conv,
    ...(Array.isArray(conv.messages) ? { messages: cloneMessages(conv.messages) } : {}),
    ...(conv.messageTombstones ? { messageTombstones: conv.messageTombstones.map((item) => ({ ...item })) } : {}),
  };
}

export function createConversationServerWrites(deps: ConversationWriteDeps) {
  const mutations = new Map<string, ConversationMutation>();
  const snapshots = new Map<string, Conversation>();
  const requested = new Map<string, { keepalive: boolean }>();
  const running = new Map<string, Promise<void>>();

  function record(conv: Conversation): void {
    if (!conv.id || !deps.isCurrent()) return;
    const previous = snapshots.get(conv.id);
    const next = snapshot(conv);
    if (!Array.isArray(next.messages) && previous?.messages) next.messages = cloneMessages(previous.messages);
    const operation = diffConversation(previous, next);
    mutations.set(conv.id, mergeMutation(mutations.get(conv.id), operation));
    snapshots.set(conv.id, next);
  }

  function hasPending(id: string): boolean {
    return mutations.has(id) || requested.has(id) || running.has(id);
  }

  function forget(id: string): void {
    mutations.delete(id);
    snapshots.delete(id);
    requested.delete(id);
  }

  async function send(id: string, keepalive: boolean): Promise<void> {
    const initial = snapshots.get(id);
    if (!initial) return;
    let operation = mutations.get(id);
    let submitted = initial;
    let candidate = snapshot(initial);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const result = await deps.transport.put(id, candidate, candidate.revision || 0, keepalive && attempt === 0);
        if (!deps.isCurrent()) return;
        const accepted = { ...candidate, revision: result.revision };
        const latest = snapshots.get(id);
        if (!latest) return;
        let current: Conversation = accepted;
        if (mutations.get(id) === operation) {
          mutations.delete(id);
          requested.delete(id);
        } else {
          // 回执只确认送出的版本。请求期间继续输入或收到的流式正文必须基于新版本保留。
          const pending = diffConversation(submitted, latest);
          mutations.set(id, pending);
          current = replayMutation(accepted, pending);
        }
        snapshots.set(id, current);
        deps.committed(id, current);
        return;
      } catch (error) {
        const apiError = error as ApiError & { data?: ConflictBody };
        if (apiError.status !== 409 && apiError.status !== 428) throw error;
        if (apiError.data?.deleted) {
          mutations.delete(id);
          throw error;
        }
        const remote = apiError.data?.conversation || await deps.transport.get(id);
        if (!deps.isCurrent()) return;
        const latest = snapshots.get(id);
        if (!latest) return;
        // 只重放客户端实际记录的改动。远端新增但本地尚未见过的回复绝不推断为删除。
        submitted = latest;
        operation = mutations.get(id);
        candidate = replayMutation(remote, operation || { upserts: [], deletions: [], order: [] });
      }
    }
    throw new Error(uiText('会话多次被另一端更新，本次修改尚未保存，请稍后重试'));
  }

  async function drain(id: string): Promise<void> {
    const existing = running.get(id);
    if (existing) return existing;
    const task = (async () => {
      try {
        while (requested.has(id)) {
          const request = requested.get(id)!;
          requested.delete(id);
          if (!deps.isCurrent() || !deps.find(id)) {
            forget(id);
            continue;
          }
          try {
            await send(id, request.keepalive);
          } catch (error) {
            if ((error as ApiError & { data?: ConflictBody }).data?.deleted) forget(id);
            else if (deps.isCurrent() && deps.find(id)) requested.set(id, request);
            deps.failed(id, error);
            break; // 等下次保存或恢复联网时再重试，避免断网时循环发请求。
          }
        }
      } finally {
        running.delete(id);
      }
    })();
    running.set(id, task);
    return task;
  }

  function request(id: string, keepalive = false): void {
    requested.set(id, { keepalive });
    void drain(id);
  }

  function flush(id?: string): void {
    if (id) {
      if (requested.has(id) || running.has(id)) void drain(id);
      return;
    }
    for (const key of requested.keys()) void drain(key);
  }

  async function idle(id?: string): Promise<void> {
    if (id) {
      await running.get(id);
      return;
    }
    await Promise.all([...running.values()]);
  }

  return { record, request, flush, idle, hasPending, forget };
}
