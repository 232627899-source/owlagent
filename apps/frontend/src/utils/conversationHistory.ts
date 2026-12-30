import { ui as uiText } from '../i18n/ui.js';
import { reactive, ref, watch, onScopeDispose, type Ref } from 'vue';
import { apiGet } from '../api/client';
import type { Conversation } from './conversation';

/** 只翻译缺省标题。用户命名的标题即使与界面文案相同，也必须保留原文。 */
export function conversationLabel(title: string | null | undefined): string {
  return title || uiText('新对话');
}

export const RECENT_COUNT = 60;
export interface HistoryPage {
  conversations: Conversation[];
  total?: number;
  nextCursor?: string;
  scope?: string;
  customRole?: boolean;
}
export type HistoryHit = Omit<Conversation, 'messages'> & { where?: 'content' | 'title'; snippet?: string };

export function historyHeaders(scope?: string): Record<string, string> {
  return scope ? { 'X-Owl-Conversation-Scope': scope } : {};
}

export function createHistoryDirectory() {
  const state = reactive({ scope: '', customRole: false, next: '', loading: false, error: false, total: 0, limit: RECENT_COUNT });
  const headers = () => historyHeaders(state.scope);
  async function fetchPage(cursor = '', include = ''): Promise<HistoryPage> {
    const params = new URLSearchParams({ meta: '1', limit: String(RECENT_COUNT) });
    if (cursor) params.set('cursor', cursor);
    if (include) params.set('include', include);
    const page = await apiGet<HistoryPage>('/api/chat/conversations?' + params, { headers: headers() });
    if (!Array.isArray(page.conversations) || (state.scope && page.scope !== state.scope)) {
      throw new Error(uiText('无法核对当前工作区的对话，请刷新后重试'));
    }
    return page;
  }
  function accept(page: HistoryPage, more = false) {
    state.scope = page.scope || '';
    state.customRole = !!page.customRole;
    state.next = page.nextCursor || '';
    state.total = page.total ?? page.conversations.length;
    state.limit = more ? state.limit + RECENT_COUNT : RECENT_COUNT;
    state.error = false;
  }
  return { state, headers, fetchPage, accept };
}

// 标题和当前已打开的内容即时匹配。服务端另搜完整工作区，只为命中的记录返回摘要。
export function useHistorySearch(query: Ref<string>, scope: () => string) {
  const hits = ref(new Map<string, HistoryHit>());
  const busy = ref(false);
  const failed = ref(false);
  const next = ref('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  function cancel() {
    clearTimeout(timer);
    pending?.abort();
    pending = undefined;
  }
  async function fetchResults() {
    const q = query.value.trim();
    if (!q || pending) return;
    const controller = new AbortController();
    pending = controller;
    busy.value = true;
    failed.value = false;
    const params = new URLSearchParams({ q, page: '1', limit: '40' });
    if (next.value) params.set('cursor', next.value);
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const page = await apiGet<{ hits: HistoryHit[]; nextCursor?: string; scope?: string }>(
        '/api/chat/conversations/search?' + params, { signal: controller.signal, headers: historyHeaders(scope()) },
      );
      if (pending !== controller) return;
      if (!Array.isArray(page.hits) || (scope() && page.scope !== scope())) throw new Error(uiText('搜索未完成'));
      for (const h of page.hits) if (h.id) hits.value.set(h.id, h);
      next.value = page.nextCursor || '';
    } catch {
      if (pending === controller) failed.value = true;
    } finally {
      clearTimeout(timeout);
      if (pending === controller) {
        pending = undefined;
        busy.value = false;
      }
    }
  }
  watch([() => query.value.trim(), scope], ([q]) => {
    cancel();
    hits.value.clear();
    next.value = '';
    busy.value = !!q;
    failed.value = false;
    if (q) timer = setTimeout(fetchResults, 220);
  }, { flush: 'sync' });
  onScopeDispose(cancel);
  return { hits, busy, next, failed, fetchResults };
}
