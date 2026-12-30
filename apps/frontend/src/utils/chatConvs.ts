import { ui as uiText } from '../i18n/ui.js';
// T52 会话持久化组合式（2026-09-03 自 ChatHome.vue 下沉·函数体逐字节未动）：加载/保存/写库/推服务端/
// 删除对账/图片归一/丢失图片自愈/按会话落库/服务端同步整族。自由状态经 deps 注入（顶部解构、体内零改动）。
import type { Ref } from 'vue';
import { createHistoryDirectory, type HistoryPage } from './conversationHistory';
import { apiFetch, apiGet, apiPost, type ApiError } from '../api/client';
import { serializeConv, serializeConvMeta, cloneMessages, isEmptyAssistantMessage, type Conversation, type ViewMessage } from './conversation';
import { ensureConversationMessageIds } from './conversationSync';
import { createConversationServerWrites } from './conversationServerWrites';
import { idbGet, idbSet } from './idb';

export interface ConvStoreDeps {
  auth: ReturnType<typeof import('../stores/auth').useAuthStore>;
  messages: Ref<ViewMessage[]>;
  conversations: Ref<Conversation[]>;
  saveError: Ref<string>;
  inflight: Record<string, boolean>;
  liveArrays: Map<string, ViewMessage[]>;
  activeJobs: Map<string, string>;
  LEGACY_CONV_KEY: string;
  LIVE_KEY: () => string;
  MAX_CONVERSATIONS: number;
  convKey: () => string;
  prependConv: (c: Conversation, max: number) => void;
  writePendingNewDraft: (d: import('./drafts').DraftPayload) => void;
}




/** 页面藏起 / 关掉时要推的那份（最新建的对话页）；只挂一次监听（对话页重挂不越挂越多）。 */
let flushOnHide: ((keepalive: boolean) => void) | null = null;
/** 页面藏起时先把攒着的本地库写落一次（由 createConvStore 接管；顶层只留一个钩子）。 */
let flushWritesOnHide: (() => void) | null = null;
let flushOnReconnect: (() => void) | null = null;
let pageHideHooked = false;
function hookPageHide(): void {
  if (pageHideHooked || typeof window === 'undefined' || typeof document === 'undefined') return;
  pageHideHooked = true;
  const go = (): void => {
    try {
      flushWritesOnHide?.(); // 先把攒着的本地库写落一次
      flushOnHide?.(true);
    } catch {
      /* 兜底推送出岔绝不影响关页 */
    }
  };
  window.addEventListener('pagehide', go);
  window.addEventListener('online', () => flushOnReconnect?.());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') go();
  });
}

/**
 * 本机缓存正文与服务端目录报的条数对得上（2026-09-25）：同一版本号、条数却对不上＝这份缓存是旧版正文被标成了新版本号
 * （旧版 writeConversations 把旧正文拼上服务端的新版本号写回过），不能当最新全文用——点开要从服务端取。
 * 服务端没报条数（老后端）、或明说 0 条（旧版改名 / 置顶清空的痕迹，由加载时的自愈补传）不在这里拦。
 */
function countMatches(body: ViewMessage[] | undefined, meta: Conversation | undefined): boolean {
  const n = (meta as (Conversation & { messagesCount?: number }) | undefined)?.messagesCount;
  return n === undefined || n === 0 || (Array.isArray(body) && body.length === n);
}

// 同毫秒的多次保存、改名、置顶可以共用 updatedAt，不能拿旧正文配新版本号。
// 旧版写的缓存没有版本号，服务端把没有版本号的老对话报成 0。没有就按 0 比，否则老对话永远对不上。
function sameVersion(cached: Conversation, current: Conversation): boolean {
  return current.revision === undefined || (cached.revision ?? 0) === current.revision;
}

export function createConvStore(deps: ConvStoreDeps) {
  const myIdentity = { username: deps.auth.user?.username || '', token: deps.auth.token || '' };
  function isMySession(): boolean {
    return (deps.auth.token || '') === myIdentity.token && (deps.auth.user?.username || '') === myIdentity.username;
  }

  const { messages, conversations, saveError, inflight, liveArrays, activeJobs, LEGACY_CONV_KEY, LIVE_KEY, MAX_CONVERSATIONS, convKey, prependConv, writePendingNewDraft } = deps;

const directory = createHistoryDirectory();
const history = directory.state;
const scopedKey = (key: string) => history.customRole && history.scope ? key + ':' + history.scope : key;
const cacheKey = () => scopedKey(convKey());
const liveKey = () => scopedKey(LIVE_KEY());
const removedHere = new Set<string>();

/** 从搜索、目录翻页或资料面板登记历史，只补缺项，不替换正在编辑的内容。 */
function rememberHistory(rows: Conversation[]): void {
  if (!isMySession()) return;
  const known = new Set(conversations.value.map(c => c.id));
  const fresh: Conversation[] = [];
  for (const c of rows) {
    if (!c?.id || removedHere.has(c.id) || known.has(c.id)) continue;
    fresh.push(c);
    known.add(c.id);
  }
  if (fresh.length) conversations.value = [...conversations.value, ...fresh].sort((a, b) => b.updatedAt - a.updatedAt);
}

async function loadEarlier() {
  if (!history.next || history.loading || !isMySession()) return;
  history.loading = true;
  history.error = false;
  try {
    const page = await directory.fetchPage(history.next);
    if (!isMySession()) return;
    rememberHistory(page.conversations);
    directory.accept(page, true);
  } catch {
    history.error = true;
  } finally {
    history.loading = false;
  }
}

async function loadConversations(include = '') {
  let page: HistoryPage | null = null;
  try {
    page = await directory.fetchPage('', include);
    if (!isMySession()) return;
    directory.accept(page);
  } catch { /* 离线时保留本机缓存 */ }
  if (!isMySession()) return;
  // 离线首次进入也沿用本标签页最后核对过的工作区，避免自定义角色误读默认角色缓存。
  const lastScopeKey = 'owlagent.history.scope:' + myIdentity.username;
  try {
    if (page?.scope) sessionStorage.setItem(lastScopeKey, JSON.stringify({ scope: history.scope, customRole: history.customRole }));
    else if (!page) {
      const remembered = JSON.parse(sessionStorage.getItem(lastScopeKey) || '{}') as Partial<HistoryPage>;
      if (remembered.scope && /^[a-f0-9]{24}$/.test(remembered.scope)) {
        history.scope = remembered.scope;
        history.customRole = !!remembered.customRole;
      }
    }
  } catch { /* 禁用本地存储时仍可在线读取 */ }
  for (const id of readPendingDeletes()) removedHere.add(id);
  if (page) await flushPendingDeletes();
  if (!isMySession()) return;
  // 入口处先捕获当前用户的缓存键（防代登 race 串号·用户 2026-07-25 真机）：整程用同一把 key。
  const myKey = cacheKey();
  // —— 本地缓存（全量含消息体）：本用户命名空间键 + 旧全局键一次并入 ——
  const userCache = (await idbGet<Conversation[]>(myKey)) || [];
  let legacy = (history.customRole ? [] : await idbGet<Conversation[]>(LEGACY_CONV_KEY)) || [];
  if (!history.customRole && (!Array.isArray(legacy) || !legacy.length)) {
    try {
      const old = JSON.parse(localStorage.getItem(LEGACY_CONV_KEY) || '[]');
      legacy = Array.isArray(old) ? old : [];
    } catch {
      legacy = [];
    }
  }
  const localById = new Map<string, Conversation>();
  for (const c of legacy) if (c?.id) localById.set(c.id, c);
  for (const c of userCache) if (c?.id) localById.set(c.id, c);
  if (!isMySession()) return;
  const localArr = [...localById.values()].filter(c => !removedHere.has(c.id));
  const serverArr = page?.conversations.filter(c => !removedHere.has(c.id)) ?? null;
  const legacyIds = new Set(legacy.map(c => c?.id));
  const oldestRecent = page?.nextCursor ? serverArr?.filter(c => !c.pinned).at(-1)?.updatedAt ?? 0 : 0;

  const toUpload: Conversation[] = []; // 本地独有 / 本地更新、要补传服务端的那几条（都带全量消息）
  const toHeal: Conversation[] = []; // 服务端被旧版改名 / 置顶清空、本机缓存还有全文的那几条（见合并处「自愈」）
  if (serverArr === null) {
    conversations.value = localArr; // 离线/服务端不可达 → 本地缓存兜底（全量）
  } else {
    // 合并：服务端打底；本地更新的独有条并入（首启迁移 + 多浏览器合并，绝不丢老数据）。
    // T55 关键：服务端 meta 条目不带消息体——若本地缓存里恰有同版本（updatedAt 相同）的全量体，就地挂上（热缓存秒开）。
    const byId = new Map<string, Conversation>();
    for (const c of serverArr) if (c?.id) byId.set(c.id, c);
    for (const c of localArr) {
      if (!c?.id) continue;
      const ex = byId.get(c.id);
      if (!ex) {
        // 页面外的缓存或别处已删除的记录不能当成本地新对话补传。
        if (page?.scope && !legacyIds.has(c.id) && !serverWrites.hasPending(c.id) &&
            (c.revision || !c.messages?.length || c.updatedAt < oldestRecent)) continue;
        byId.set(c.id, c); // 服务端没有的本地独有条（保留全量）
        toUpload.push(c);
        continue;
      }
      if (serverWrites.hasPending(c.id)) {
        byId.set(c.id, c);
        toUpload.push(c);
      } else if ((Number(c.updatedAt) || 0) > (Number(ex.updatedAt) || 0) &&
          ((c.revision ?? 0) >= (ex.revision ?? 0) || (!c.revision && !!c.messages?.length && legacyIds.has(c.id)))) {
        // 本地更新 → 本地全量为准。老版本全局缓存没有版本号，只能按时间比；迁移完它就被清掉，这里不收下，本地多写的内容就没了。
        // 补传带着版本核对：服务端也有新内容时两边合并，不会互相覆盖。
        byId.set(c.id, c);
        toUpload.push(c);
      } else if ((Number(c.updatedAt) || 0) === (Number(ex.updatedAt) || 0) && Array.isArray(c.messages) && !Array.isArray(ex.messages)) {
        // 自愈（2026-09-17）：更新时间相同、服务端却一条消息都没有、本机缓存里有全文——这是旧版「给没打开过的对话改名 / 置顶」
        //   把服务端清空留下的痕迹（改名 / 置顶不动更新时间；正常操作存不出空对话：persistConv 空列表不落、
        //   每次落都刷新时间）→ 用本机全文补传回去，换机 / 清缓存后不再是空对话。只认服务端明确报 0 条（老后端不报条数就不动）。
        //   旧版缓存没有版本号，清空之后服务端可能又因改名涨过版本，所以没有版本号的也算。标题、置顶以服务端为准，只补正文。
        const { messagesCount, ...meta } = ex as Conversation & { messagesCount?: number };
        if (c.messages.length > 0 && messagesCount === 0 && (!c.revision || sameVersion(c, ex))) {
          const healed: Conversation = { ...meta, messages: c.messages };
          byId.set(c.id, healed);
          toHeal.push(healed);
        } else if (sameVersion(c, ex) && countMatches(c.messages, ex)) {
          byId.set(c.id, c); // 同版本：本地有热缓存全量 → 挂上（懒加载的秒开路径）；条数对不上＝被标错版本的旧正文，留目录、点开从服务端取
        }
      }
    }
    conversations.value = [...byId.values()].sort(
      (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0),
    );
  }

  // ⚡ 同步快照兜底：若"最近活跃对话"因异步落库没来得及而不在列表里，从快照捞回（在飞作业能被重连）。
  try {
    const raw = localStorage.getItem(liveKey());
    if (raw) {
      const live = JSON.parse(raw) as Conversation;
      if (live?.id && !removedHere.has(live.id) && !conversations.value.some(c => c.id === live.id) &&
          (!page?.scope || (!live.revision && live.updatedAt >= oldestRecent))) {
        conversations.value = [live, ...conversations.value];
      }
    }
  } catch {
    /* 快照不可用 → 忽略 */
  }

  // 老消息没有生成时间(at)：用对话的更新时间回填（只回填已加载的；未加载的等 ensureConvLoaded 时回填）。
  for (const c of conversations.value) {
    ensureConversationMessageIds(c);
    if (!c.updatedAt) continue;
    for (const m of c.messages || []) {
      if (m.role === 'assistant' && !m.at) m.at = c.updatedAt;
    }
  }

  // —— 落地：写回"本用户命名空间"缓存。T55 起为读改写合并：内存里未加载的会话用缓存里已有的
  //    全量体补齐后再写——本地缓存始终全量（离线兜底不降级），内存始终轻。
  await writeConversations();
  for (const c of toHeal) pushConvToServer(c); // 自愈：把被清空的那几条用本机全文补传回服务端
  if (legacy.length && toUpload.length) {
    // 老版本全局缓存迁移：只把本地独有 / 本地更新的那几条逐条补传（服务端逐条 upsert·都带全量消息）。
    //   绝不整批覆盖——T55 起列表里没打开过的会话只有目录，整批覆盖会把它们在服务端的消息清成空（2026-09-17 修）。
    for (const c of toUpload) pushConvToServer(c);
  }
  if (legacy.length && !saveError.value) {
    void idbSet(LEGACY_CONV_KEY, []);
    try {
      localStorage.removeItem(LEGACY_CONV_KEY);
    } catch {
      /* localStorage 不可用时忽略即可 */
    }
  }
}

// —— T55 懒加载核心：确保某条会话的消息体在内存（idb 热缓存→服务端；都没有→null）——
// 幂等 + 并发去重；加载后顺手做「at 回填 + 图片对账」，保证懒加载路径与老的全量路径同待遇。
const loadingConvs = new Map<string, Promise<Conversation | null>>();
async function ensureConvLoaded(convId: string): Promise<Conversation | null> {
  if (!isMySession() || removedHere.has(convId)) return null;
  const conv = conversations.value.find((c) => c.id === convId);
  if (!conv) return null;
  if (Array.isArray(conv.messages)) return conv; // 已加载
  const inflightLoad = loadingConvs.get(convId);
  if (inflightLoad) return inflightLoad;
  const task = (async (): Promise<Conversation | null> => {
    // ① idb 热缓存：同版本（updatedAt 相同）直接用——本地后端下近乎秒开
    try {
      const cached = (await idbGet<Conversation[]>(cacheKey())) || [];
      const hit = cached.find((c) => c?.id === convId);
      if (!isMySession() || removedHere.has(convId) || !conversations.value.includes(conv)) return null;
      if (hit && sameVersion(hit, conv) && Array.isArray(hit.messages) && hit.messages.length > 0 && (Number(hit.updatedAt) || 0) === (Number(conv.updatedAt) || 0) && countMatches(hit.messages, conv)) {
        conv.messages = cloneMessages(hit.messages);
        afterLoadFixups(conv);
        return conv;
      }
    } catch {
      /* 缓存不可用 → 走服务端 */
    }
    // ② 服务端权威单取
    try {
      const r = await apiGet<{ conversation?: Conversation; revision?: number }>(`/api/chat/conversations/${encodeURIComponent(convId)}`, { headers: directory.headers() });
      if (!isMySession() || removedHere.has(convId) || !conversations.value.includes(conv)) return null;
      if (r.conversation?.id === convId && Array.isArray(r.conversation.messages)) {
        conv.messages = cloneMessages(r.conversation.messages);
        if (!serverWrites.hasPending(convId)) {
          conv.title = r.conversation.title || conv.title;
          conv.renamed = r.conversation.renamed;
          conv.pinned = r.conversation.pinned;
        }
        conv.updatedAt = r.conversation.updatedAt;
        conv.messageTombstones = r.conversation.messageTombstones;
        conv.revision = r.revision ?? r.conversation.revision ?? conv.revision ?? 0;
        ensureConversationMessageIds(conv);
        afterLoadFixups(conv);
        return conv;
      }
    } catch {
      /* 服务端取不到 → 如实返回取不到。本机旧版正文另由 peekCachedBody 拿去**只给看**，绝不挂上当全文（2026-09-25：
         原先这里把旧版正文挂上，接着说一句就把服务端比它新的消息冲掉） */
    }
    return null;
  })().finally(() => loadingConvs.delete(convId));
  loadingConvs.set(convId, task);
  return task;
}
/**
 * 本机缓存里这条对话的正文（不论版本）——服务端这会儿取不到时拿来**给人看**（有旧正文好过空白）。
 * 只读：绝不挂到会话上当全文（会话仍按「没加载」对待，发送前会先重取全文，取不到不让接着写）。
 */
async function peekCachedBody(convId: string): Promise<ViewMessage[] | null> {
  if (!isMySession() || removedHere.has(convId)) return null;
  try {
    const cached = (await idbGet<Conversation[]>(cacheKey())) || [];
    if (!isMySession() || removedHere.has(convId)) return null;
    const hit = cached.find((c) => c?.id === convId);
    return hit && Array.isArray(hit.messages) ? cloneMessages(hit.messages) : null;
  } catch {
    return null;
  }
}
/** 懒加载后的两件待遇补齐（与老全量路径一致）：at 回填 + 该会话的图片对账（异步不阻塞打开）。 */
function afterLoadFixups(conv: Conversation): void {
  if (conv.updatedAt) {
    for (const m of conv.messages || []) if (m.role === 'assistant' && !m.at) m.at = conv.updatedAt;
  }
  void reconcileLostImages(conv.id);
  scheduleWriteConversations();
}
/** 确保全部会话体在内存（用户分析/交付物面板打开时用；全量接口一次拉齐）。并发去重。 */
let ensureAllTask: Promise<void> | null = null;
async function ensureAllLoaded(): Promise<void> {
  if (ensureAllTask) return ensureAllTask;
  ensureAllTask = (async () => {
    const missing = conversations.value.filter((c) => !Array.isArray(c.messages));
    if (!missing.length && conversations.value.length >= history.total) return;
    try {
      const r = await apiGet<{ conversations?: Conversation[] }>('/api/chat/conversations', { headers: directory.headers() });
      if (!isMySession()) return;
      const full = Array.isArray(r.conversations) ? r.conversations : [];
      const fullById = new Map<string, Conversation>();
      for (const c of full) if (c?.id) fullById.set(c.id, c);
      rememberHistory(full);
      for (const c of missing) {
        const f = fullById.get(c.id);
        // 只补缺失的消息体；元数据以内存现值（可能更新）为准
        if (f && Array.isArray(f.messages)) {
          c.messages = cloneMessages(f.messages);
          c.revision = f.revision ?? c.revision ?? 0;
          ensureConversationMessageIds(c);
        }
      }
    } catch {
      /* 拉不到 → 面板按已加载的部分展示（不拦打开） */
    }
  })().finally(() => { ensureAllTask = null; });
  return ensureAllTask;
}

async function uploadImage(dataUrl: string): Promise<string | null> {
  try {
    const r = await apiPost<{ url?: string }>('/api/media/upload', { dataUrl });
    return r.url || null;
  } catch {
    return null;
  }
}
// 跨趟上传记忆（2026-09-23·云端真机：一次发 5 张图，每张被传了两遍）：发送后 persistConv 会连着触发好几次保存、
//   每次都排一趟下面的「大图转存」；前一趟还在传时，后一趟克隆出来的会话条目里仍是同一批大图——单趟去重管不到，
//   同一张图就被再传一遍、服务器上也多存一份。这里记住「这串图 → 已传好的地址」：键就是那串 data URL 本身（只是引用、
//   不另复制内容）；整条保存链排空就清掉，绝不长期攥着大图字符串。
const uploadedInBurst = new Map<string, string>();
let normalizePending = 0;
// 还带着没转存大图的会话先不推服务端（2026-09-23·云端真机：发 5 张大图时每次保存都把整段对话连同原图推一遍，
//   一轮推了 4 次、每次 30 多兆，全堵在用户的上行带宽上）：等同一条保存链把图转存成链接后再推，只推一次、只带链接。
//   转存失败的照旧连原图推（服务端落库前会自己转存），绝不因为省流量丢图；作业收尾服务端本来就会权威落库一次。
const deferredPush = new Set<string>();
function hasInlineImages(c: Conversation): boolean {
  return (c.messages || []).some((m) => Array.isArray(m.images) && m.images.some((s) => typeof s === 'string' && s.startsWith('data:image')));
}
function flushDeferredPushes(): void {
  for (const id of [...deferredPush]) {
    const c = conversations.value.find((x) => x.id === id);
    // 这趟转存途中又存进来的新副本还是原图、后面还排着转存趟 → 留给后面那趟换好链接再推（别连原图推）；
    //   已是最后一趟还带原图＝真传不上去 → 照旧连原图推（服务端会自己转存，绝不丢图）
    if (c && hasInlineImages(c) && normalizePending > 1) continue;
    deferredPush.delete(id);
    pushConvToServer(c); // 删掉了的对话找不到＝不推（绝不把删掉的推回去）
  }
}
/**
 * 把会话里任何 base64 大图就地上传到硬盘、换成同源小 URL（/api/media/...）。
 * ⭐ 本地库永远不存大图：每次保存前都跑一遍，保证写入本地库的对话始终"只含小链接"，
 * 写入又小又快又可靠——根治"刷新后图片丢失 / 删除改名不持久化"（大 base64 撑爆单条记录→写入失败）。
 * 串行执行（normalizeChain）避免并发把同一张大图重复上传。
 * 同时归一"当前打开对话"的实时数组(messages.value)——否则它仍留 base64，下次 persistConv 又把大图克隆回库。
 * 单趟内用 cache 去重：同一张大图（库里+当前对话里两份）只上传一次，不产生重复硬盘文件；
 * 一阵连着的保存之间再用 uploadedInBurst 去重（前一趟传过的，后一趟直接换链接）。
 */
async function normalizeImagesToDisk(): Promise<boolean> {
  const cache = new Map<string, string>(); // base64 → 已上传的 URL，去重
  let changed = false;
  const normalizeArray = async (msgs: ViewMessage[]) => {
    for (const m of msgs) {
      if (!m.images?.length) continue;
      for (let i = 0; i < m.images.length; i++) {
        const src = m.images[i];
        if (typeof src === 'string' && src.startsWith('data:image')) {
          const hit = cache.get(src) ?? uploadedInBurst.get(src);
          if (hit) {
            m.images[i] = hit;
            changed = true;
            continue;
          }
          const url = await uploadImage(src);
          if (url) {
            cache.set(src, url);
            uploadedInBurst.set(src, url);
            m.images[i] = url;
            changed = true;
          } // 上传失败保留原图，下次保存再试
        }
      }
    }
  };
  for (const conv of conversations.value) if (conv.messages) await normalizeArray(conv.messages); // T55：只归一已加载会话
  await normalizeArray(messages.value); // 当前打开的对话（独立深拷贝数组）也一并归一
  if (normalizePending === 0) uploadedInBurst.clear(); // 保存链之外的直接调用（如「发我微信」前）：用完即清
  return changed;
}
let normalizeChain: Promise<void> = Promise.resolve();
/**
 * 本地库写入防抖（2026-10-18 审查 P1-12）：
 * 流式过程中每个小事件（改文件/跑命令/技能标识…）都会 saveConversations → 原先每次都把**全部会话**读出来再整表写回 IndexedDB。
 * 一条长对话＋多工具事件时，主线程反复做 O(全部会话) 的序列化与写入，表现就是流式卡顿。
 * 现在合并 200ms 内的多次请求为一次写（写的是**调用那一刻**的最新状态，不会用旧数据盖新数据）；
 * 实时快照（localStorage）照旧每次同步写——刷新/崩溃仍丢不了，页面藏起来时也强制冲刷一次。
 */
const WRITE_COALESCE_MS = 200;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let writeChain: Promise<void> = Promise.resolve();
let writeWanted = false;
function scheduleWriteConversations(): void {
  writeWanted = true;
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    flushConversationWrites();
  }, WRITE_COALESCE_MS);
}
/** 立刻把攒着的写落一次（页面藏起/关掉、测试收尾用）。串行排队，绝不并发写同一份缓存。 */
function flushConversationWrites(): void {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  if (!writeWanted) return;
  writeWanted = false;
  writeChain = writeChain.then(() => writeConversations()).catch(() => { /* 写失败已由 saveError 报过，绝不连累后续 */ });
}
flushWritesOnHide = flushConversationWrites; // 页面藏起时由顶层钩子调

async function saveConversations(): Promise<void> {
  // ⭐ 立即写盘：把当前状态（含刚到的图片"小链接"）马上落本地库，绝不等上传——
  // 缩到最小的"丢链接窗口"（刷新/关页前就已写盘）。生成态图片本就是小 URL，写入又小又快。
  scheduleWriteConversations();
  // 再在后台把任何遗留 base64 大图归一成小 URL（串行化去重）；若有变化再写一次。
  // 然后把「带着大图、先压着没推服务端」的那几条推上去（这时图已换成链接；转存失败的照旧连原图推）。
  normalizePending++;
  normalizeChain = normalizeChain
    .then(
      async () => {
        try {
          if (await normalizeImagesToDisk()) scheduleWriteConversations();
        } finally {
          flushDeferredPushes();
        }
      },
      () => {},
    )
    .finally(() => {
      if (--normalizePending === 0) uploadedInBurst.clear(); // 这阵保存全落定：放掉大图字符串
    });
}
async function writeConversations(): Promise<void> {
  if (!isMySession()) return; // 身份已切 → 丢弃这次写 IDB，绝不把老身份对话写到新身份缓存（用户 2026-07-25 真机）
  // 入口处先捕获当前用户的缓存键（防代登 race 串号）：整程用同一把 key，绝不被中途切身份污染。
  const myKey = cacheKey();
  // T55 读改写合并：内存里未加载（无 messages）的会话，用缓存里已有的全量体补齐后再写——
  // 本地缓存始终全量（离线兜底/旧版本回滚都不丢消息），内存始终轻。
  const prev = (await idbGet<Conversation[]>(myKey)) || [];
  const prevById = new Map<string, Conversation>();
  for (const c of prev) if (c?.id) prevById.set(c.id, c);
  let data: unknown;
  try {
    // 只限制本机热缓存。分页、搜索和继续对话都以服务端历史为准。
    data = conversations.value.filter((c, i) => i < MAX_CONVERSATIONS || c.pinned || !c.revision ||
      serverWrites.hasPending(c.id) || liveArrays.has(c.id) || activeJobs.has(c.id)).map((c) => {
      if (Array.isArray(c.messages) || !c?.id) return serializeConv(c);
      const cached = prevById.get(c.id);
      // 缓存正文只有与目录同一版本才拼得上（2026-09-25）：服务端比缓存新（另一台设备上接着聊过）时拼上新版本号＝谎称「这就是最新全文」——
      //   下次点开拿旧正文当最新，接着说一句就把服务端新增的消息冲掉。旧版原样留着、版本号也照旧：离线时照样有得看。
      if (cached && Array.isArray(cached.messages)) {
        return sameVersion(cached, c) && (Number(cached.updatedAt) || 0) === (Number(c.updatedAt) || 0) ? serializeConv({ ...c, messages: cached.messages }) : serializeConv(cached);
      }
      // 内存是未加载桩且缓存无体：写「无 messages 字段」的元数据条目（缺位＝未加载，≠空对话）
      return serializeConvMeta(c);
    });
  } catch (e) {
    saveError.value = uiText('整理待保存数据时出错：') + ((e as Error)?.message || String(e));
    return;
  }
  if (!isMySession()) return;
  const err = await idbSet(myKey, data);
  saveError.value = err
    ? uiText('本地保存失败：') + err + uiText('——你最新的对话刷新后可能丢失，请把这条提示截图发我。')
    : '';
}
// —— 会话历史服务端同步（服务器为准，浏览器只缓存；失败静默兜底，绝不影响本地使用）——
// 同一对话串行写、带 revision；冲突后重读权威版本，只重放本端实际做过的修改。
const serverWrites = createConversationServerWrites({
  find: (id) => conversations.value.find((c) => c.id === id),
  isCurrent: isMySession,
  transport: {
    async get(id) {
      const r = await apiGet<{ conversation: Conversation; revision?: number }>(`/api/chat/conversations/${encodeURIComponent(id)}`, { headers: directory.headers() });
      const conv = { ...r.conversation, revision: r.revision ?? r.conversation.revision ?? 0 };
      ensureConversationMessageIds(conv);
      return conv;
    },
    async put(id, conv, expectedRevision, keepalive) {
      const hasBody = Array.isArray(conv.messages);
      return apiFetch<{ revision: number }>(`/api/chat/conversations/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { ...directory.headers(), 'If-Match': `"${expectedRevision}"` },
        body: JSON.stringify(hasBody ? serializeConv(conv) : serializeConvMeta(conv)),
        ...(keepalive ? { keepalive: true } : {}),
      });
    },
  },
  committed(id, accepted) {
    const current = conversations.value.find((c) => c.id === id);
    if (!current) return;
    current.revision = accepted.revision;
    // 首次发送时快照没有版本号。等这条对话的连续写回都结束才清理，防止别处删除后又从快照出现。
    void serverWrites.idle(id).then(() => {
      if (!isMySession() || serverWrites.hasPending(id) || deferredPush.has(id)) return;
      try {
        const raw = localStorage.getItem(liveKey());
        if (!raw) return;
        const saved = JSON.parse(raw) as Conversation;
        if (saved.id === id && saved.updatedAt <= accepted.updatedAt) localStorage.removeItem(liveKey());
      } catch { /* 禁用本地存储时仍可在线保存 */ }
    });
    current.messageTombstones = accepted.messageTombstones;
    const mergeVisible = (target: ViewMessage[] | undefined): void => {
      if (!target) return;
      // 保存回执通常包含整段历史。已有的非空 ID 在合并时不会改变，命中即可跳过。
      // 其余消息仍查当前数组，兼顾刚补入的消息、作业号和待认领的空占位。
      const knownIds = new Set(accepted.messages?.length ? target.map(m => m.id) : []);
      for (const message of accepted.messages || []) {
        if (message.id && knownIds.has(message.id)) continue;
        if (target.some((m) => m.id === message.id || (message.jobId && m.jobId === message.jobId))) continue;
        const pending = message.role === 'assistant' && message.jobId && typeof message.at === 'number'
          ? target.find((m) => m.role === 'assistant' && !m.id && !m.jobId && m.at === message.at && isEmptyAssistantMessage(m))
          : undefined;
        if (pending) {
          if (message.id) pending.id = message.id;
          pending.jobId = message.jobId;
        } else target.push(cloneMessages([message])[0]);
      }
      if (target.every((m) => typeof m.at === 'number')) target.sort((a, b) => (a.at || 0) - (b.at || 0));
    };
    mergeVisible(liveArrays.get(id));
    if (current.messages !== liveArrays.get(id)) mergeVisible(current.messages);
    void writeConversations();
  },
  failed(id, error) {
    const deleted = !!(error as ApiError & { data?: { deleted?: boolean } }).data?.deleted;
    saveError.value = deleted
      ? uiText('这条会话已在另一端删除，本端修改没有覆盖或复活它。')
      : uiText('会话 {0} 尚未同步到服务端：{1}。本端修改仍保留，将在下次保存或联网时重试。', [id.slice(0, 8), (error as Error).message]);
  },
});
const PUSH_QUIET_MS = 300;
const PUSH_MAX_WAIT_MS = 2000;
const pendingPush = new Map<string, { timer: ReturnType<typeof setTimeout>; firstAt: number; msgs?: ViewMessage[] }>();
function pushConvToServer(c: Conversation | undefined): void {
  if (!c?.id || !isMySession()) return;
  serverWrites.record(c);
  const id = c.id;
  const now = Date.now();
  const prev = pendingPush.get(id);
  if (prev) clearTimeout(prev.timer);
  const firstAt = prev ? prev.firstAt : now;
  const wait = Math.max(0, Math.min(PUSH_QUIET_MS, firstAt + PUSH_MAX_WAIT_MS - now));
  const msgs = Array.isArray(c.messages) ? c.messages : prev?.msgs;
  pendingPush.set(id, { timer: setTimeout(() => flushPush(id), wait), firstAt, msgs });
}
function flushPush(id: string, keepaliveRoom = 0): number {
  const p = pendingPush.get(id);
  if (!p) return 0;
  clearTimeout(p.timer);
  pendingPush.delete(id);
  if (!isMySession()) return 0;
  const cur = conversations.value.find((x) => x.id === id);
  if (!cur) return 0;
  const c: Conversation = Array.isArray(cur.messages) || !p.msgs ? cur : { ...cur, messages: p.msgs };
  if (hasInlineImages(c) && normalizePending > 0) {
    deferredPush.add(id);
    return 0;
  }
  const body = JSON.stringify(Array.isArray(c.messages) ? serializeConv(c) : serializeConvMeta(c));
  const bytes = keepaliveRoom > 0 ? new TextEncoder().encode(body).byteLength : 0;
  const ka = keepaliveRoom > 0 && bytes <= keepaliveRoom;
  serverWrites.request(id, ka);
  return ka ? bytes : 0;
}
/** 攒着的推送立刻全推出去（页面藏起 / 关掉时）：keepalive 额度几条合计，留出余量取 6 万字节。 */
function flushAllPushes(keepalive = false): void {
  let room = keepalive ? 60_000 : 0;
  for (const id of [...pendingPush.keys()]) room -= flushPush(id, room);
  serverWrites.flush();
}
flushOnHide = flushAllPushes; // 同一时刻只有一个对话页：最新建的这份接管「页面藏起就推」
hookPageHide();
flushOnReconnect = () => { void flushPendingDeletes(); flushAllPushes(); };
/** 待重试的删除（2026-10-18 审查 P1-14）：删对话原来 fire-and-forget，断网/5xx 时本地已移除、服务端还在，
 *  下次加载以服务端打底合并 → 「删了又复活」。这里把失败的 id 记进 localStorage，下次加载前 / 网络恢复时重放。 */
// 老版未标明所有者的删除队列不能安全重放到当前账号。
const pendingKey = () => 'owlagent.convs.pendingDelete:' + (history.scope || ('user:' + myIdentity.username));
function readPendingDeletes(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(pendingKey()) || '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && !!x) : [];
  } catch {
    return [];
  }
}
function writePendingDeletes(ids: string[]): void {
  try {
    if (ids.length) localStorage.setItem(pendingKey(), JSON.stringify([...new Set(ids)]));
    else localStorage.removeItem(pendingKey());
  } catch {
    /* 存不进去也不影响本次删除 */
  }
}
function markPendingDelete(ids: string[]): void {
  writePendingDeletes([...readPendingDeletes(), ...ids]);
}
/** 重放攒着的删除；成功即清空，失败留到下次（绝不因为一次失败就把「删过」这件事忘了）。 */
async function flushPendingDeletes(): Promise<void> {
  if (!isMySession()) return;
  const ids = readPendingDeletes();
  if (!ids.length) return;
  try {
    await apiPost('/api/chat/conversations/delete', { ids }, { headers: directory.headers() });
    const done = new Set(ids);
    writePendingDeletes(readPendingDeletes().filter(id => !done.has(id)));
  } catch {
    /* 还是不通：留着，下次加载/联网再试 */
  }
}
function deleteConvsOnServer(ids: string[]): void {
  if (!ids.length || !isMySession()) return;
  for (const id of ids) {
    removedHere.add(id);
    serverWrites.forget(id);
  }
  const done = new Set(ids);
  markPendingDelete(ids);
  apiPost('/api/chat/conversations/delete', { ids }, { headers: directory.headers() })
    .then(() => {
      // 成功：把以前攒下的同批 id 也一并从待重试里删掉
      const rest = readPendingDeletes().filter((x) => !done.has(x));
      writePendingDeletes(rest);
    })
    .catch(() => {}); // 请求前已记录，断网或关闭页面后仍可重放
}
/**
 * 删除对话后，若 localStorage「实时快照」(LIVE_KEY) 指向的正是被删的那条，必须把快照一并清掉。
 * 那个快照只为一种情况兜底：「刚发出、异步还没落库就刷新」时把活对话捞回来；
 * 它**不知道对话已被删**——于是 loadConversations 会把刚删的对话当“漏落库的活对话”从快照里捞回来，
 * 刷新后“删了又复活”，而且复活后还会被写回本地缓存→变成永久复活（用户实机踩坑的真凶）。
 * 删除即让快照失效：只在快照 id 正好被删时清，绝不误伤“新建未落库”的活对话快照。
 */
function dropLiveSnapshotIfRemoved(removed: Set<string>): void {
  try {
    const raw = localStorage.getItem(liveKey());
    if (!raw) return;
    const live = JSON.parse(raw) as { id?: string };
    if (live?.id && removed.has(live.id)) localStorage.removeItem(liveKey());
  } catch {
    /* 快照解析失败 / 本地库不可用 → 忽略，绝不影响删除主流程 */
  }
}
/**
 * ⭐ 与服务端对账生成图（双向自愈，根治"刷新/更新后图片不见、其实图在硬盘上"）：
 *  ① 上报本地仍持有的「对话↔图」链接 → 服务端补记（这样即便本地库被清/换机/换浏览器，也能再恢复）；
 *  ② 取回服务端权威的「每对话已生成图」 → 把本地"丢了链接"的图按时间就近补回对应的空助手消息。
 * 保守：只填"空的助手消息"(无正文/无图/无轨迹)、其余补到末尾；绝不覆盖已有内容、不重复已在的图。
 */
async function reconcileLostImages(onlyId?: string): Promise<void> {
  if (!isMySession()) return;
  // 只对账已加载的对话（2026-09-25）：没打开过的只有目录，给它补一条「只有图」的消息就成了它的全部正文——写进本机缓存，
  //   点开只剩几张图，接着说一句整段历史被冲掉（换电脑 / 换浏览器首次打开时上报为空，服务端回的是全部对话的图，必中）。
  //   没加载的等它被打开（ensureConvLoaded → afterLoadFixups）时再对账。
  const convs = conversations.value.filter((c) => c.id && (!onlyId || onlyId === c.id) && Array.isArray(c.messages));
  if (!convs.length) return;
  // 组装本地已知链接上报后端（顺带把"图属于哪条消息的时间"带上，便于回填就近匹配）。
  const payload: Record<string, Array<{ url: string; at?: number }>> = Object.create(null);
  for (const c of convs) {
    const items: Array<{ url: string; at?: number }> = [];
    for (const m of c.messages || []) {
      for (const s of m.images || []) {
        if (typeof s === 'string' && s.startsWith('/api/media/')) items.push({ url: s, at: m.at });
      }
    }
    // 保留空数组以检索本地完全丢失链接的对话。空对象会让老服务端返回整库图片。
    payload[c.id] = items;
  }
  let outputs: Record<string, Array<{ url: string; at?: number }>> = {};
  try {
    const r = await apiPost<{ outputs?: Record<string, Array<{ url: string; at?: number }>> }>(
      '/api/chat/outputs',
      { convs: payload }, { headers: directory.headers() },
    );
    if (!isMySession()) return;
    outputs = r.outputs || {};
  } catch {
    return; // 对账失败不影响正常使用
  }
  let changed = false;
  for (const conv of convs) {
    if (removedHere.has(conv.id)) continue;
    const known = outputs[conv.id];
    if (!known?.length) continue;
    const present = new Set<string>();
    for (const m of conv.messages || []) for (const s of m.images || []) present.add(s);
    const missing = known
      .filter((k) => k.url && !present.has(k.url))
      .sort((a, b) => (a.at || 0) - (b.at || 0));
    if (!missing.length) continue;
    // "空的助手消息"——正是显示"此回复没有可显示内容"的那种：按时间就近认领一张丢失的图。
    const holes = (conv.messages || [])
      .filter(
        (m) => m.role === 'assistant' && !m.content?.trim() && !m.images?.length && !m.tools?.length,
      )
      .sort((a, b) => (a.at || 0) - (b.at || 0));
    let mi = 0;
    for (const hole of holes) {
      if (mi >= missing.length) break;
      hole.images = [missing[mi].url];
      if (!hole.at) hole.at = missing[mi].at;
      mi++;
      changed = true;
    }
    // 仍有剩余（图比空洞多）：补到最后一条助手消息；没有就在末尾新建一条只含图的助手消息。
    if (mi < missing.length) {
      let last: ViewMessage | undefined;
      const msgsNow = conv.messages || [];
      for (let i = msgsNow.length - 1; i >= 0; i--) {
        if (msgsNow[i].role === 'assistant') {
          last = msgsNow[i];
          break;
        }
      }
      if (!last) {
        last = { role: 'assistant', content: '', images: [], at: missing[mi].at };
        conv.messages = [...(conv.messages || []), last];
      }
      last.images = [...(last.images || [])];
      for (; mi < missing.length; mi++) last.images.push(missing[mi].url);
      changed = true;
    }
  }
  if (changed) scheduleWriteConversations(); // 补回的都是小 URL，攒进下一批落盘
}
/** 把某个对话的消息快照写入记录并持久化。按 id 定位（不依赖"当前对话"）——流式期间切换对话也不会串图。 */
function persistConv(convId: string, msgs: ViewMessage[]) {
  if (!msgs.length) return;
  if (!isMySession()) return; // 身份已切（代登退出/切换）→ 丢弃这次持久化（LIVE_KEY/localStorage/IDB/服务端四条路径全封死），绝不污染新身份
  const existing = conversations.value.find((c) => c.id === convId);
  // 这条对话在列表里、正文却还没取到（只有目录）：手里这份只是新说的这几句（或本机旧版），不是全文——当全文存、推上服务端，
  //   原有历史就被冲掉（2026-09-25）。先不存、如实说；发送前会自动重取全文，取到后照常存。服务端明说一条都没有的空对话不拦。
  if (existing && !Array.isArray(existing.messages) && (existing as Conversation & { messagesCount?: number }).messagesCount !== 0) {
    saveError.value = uiText('这条对话的历史还没取到，刚才这一下先没保存（免得把原有记录冲掉）——稍后重新打开这条对话再试。');
    return;
  }
  // 全新对话刚发出首条消息（列表里原本没有它）→ 它不再是"待发新对话"，清掉那个专槽，
  // 免得刚发出去的话又冒回到下一个新对话里。（发过消息的老对话 existing 有值，不受影响。）
  if (!existing) writePendingNewDraft({});
  // 用户手动改过名的，保留其标题；否则用首条用户消息自动生成。
  const firstUser = msgs.find((m) => m.role === 'user');
  const title =
    existing?.renamed && existing.title
      ? existing.title
      : (firstUser?.content || '新对话').slice(0, 24);
  const entry: Conversation = {
    id: convId,
    title,
    renamed: existing?.renamed,
    pinned: existing?.pinned, // 保留置顶状态（新消息不应把置顶弄丢）
    messages: cloneMessages(msgs),
    updatedAt: Date.now(),
    revision: existing?.revision,
    messageTombstones: existing?.messageTombstones,
  };
  ensureConversationMessageIds(entry);
  prependConv(entry, conversations.value.length + 1);
  // ⚡ 同步快照：localStorage 写是同步的、刷新前必落盘——治"发出后极快刷新，对话还没异步落库就丢"。
  // 异步落库（IndexedDB/服务端）照常进行；加载时若该对话已在列表则忽略快照，只在"丢了"时用它捞回。
  try {
    localStorage.setItem(liveKey(), JSON.stringify(serializeConv(entry)));
  } catch {
    /* 本地库不可用/超限 → 忽略，不影响主流程 */
  }
  saveConversations();
  // 同步到服务端（权威），换机/换浏览器/清缓存都不丢；还带着没转存的大图就先压着，等上面那趟转存完只推链接（见 flushDeferredPushes）
  if (hasInlineImages(entry)) deferredPush.add(convId);
  else pushConvToServer(entry);
}

// —— 协同旁观·让普通用户实时看到 AI 干活过程（用户 2026-07-05）——
//   管理员免密代登某普通用户后，是以「该普通用户」身份在后台跑作业（作业按用户名登记）；定时任务到点也以该用户身份跑。
//   于是这个普通用户**自己**的网页端，每隔几秒问一下后台「我名下这几条对话有没有 AI 在跑」，一发现有就自动接上那一路，
//   把实时过程（正文/工具轨迹/图文…）原样播到眼前——既能看又不打断，两边都还能继续打字。挑「哪几路该接」的纯逻辑在 utils/coopWatch。
/**
 * 协同旁观·与服务端「轻量对齐」一次对话列表：另一端（代登管理员 / 定时任务）刚把「用户那句 + 空的助手占位」写进了权威会话库。
 * 只做加法 / 择新：按 id 把服务端更新过的对话并进本地列表；**绝不动本端正在驱动 / 已接上的对话**（那些有本地实时数组、服务端反是旧副本，盖了就把实时进度冲没）。
 * 失败静默（拿不到就这轮不对齐，下个 tick 再来）。返回实际换新的会话 ID，供调用方按需取权威全文。
 */
async function syncConvsFromServer(currentId?: string, stillCurrent?: () => boolean): Promise<string[]> {
  // T55：协同旁观对齐改用 meta 轻量列表（高频轮询不再拖全量消息体）。
  let serverArr: Conversation[];
  try {
    const page = await directory.fetchPage('', currentId);
    if (!isMySession()) return [];
    serverArr = page.conversations;
    history.total = page.total ?? serverArr.length;
    if (!history.next && history.total > conversations.value.length && page.nextCursor) history.next = page.nextCursor;
  } catch {
    return [];
  }
  const advanced: string[] = [];
  const byId = new Map<string, Conversation>();
  for (const c of conversations.value) if (c?.id) byId.set(c.id, c);
  for (const s of serverArr) {
    if (!s?.id || removedHere.has(s.id)) continue;
    // 本端正在驱动 / 已接上的对话（有实时数组）以本端为准，绝不用服务端旧副本盖掉进行中的实时进度。
    if (liveArrays.has(s.id) || inflight[s.id] || activeJobs.has(s.id) || serverWrites.hasPending(s.id)) continue;
    const local = byId.get(s.id);
    if (!local) byId.set(s.id, s); // 新对话 → meta 桩（打开时懒加载）
    else if ((s.revision ?? 0) > (local.revision ?? 0) || ((s.revision ?? 0) === (local.revision ?? 0) && (Number(s.updatedAt) || 0) > (Number(local.updatedAt) || 0))) {
      byId.set(s.id, s); // 服务端更新 → 换新桩（旧体作废），由调用方按需取回权威全文
      advanced.push(s.id);
    }
    // 同版本 → 留本地（已加载的带体，未加载的保持桩，都不动）
  }
  conversations.value = [...byId.values()].sort(
    (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0),
  );
  if (currentId && (advanced.includes(currentId) || !Array.isArray(conversations.value.find((c) => c.id === currentId)?.messages))) {
    const loaded = await ensureConvLoaded(currentId);
    const current = conversations.value.find((c) => c.id === currentId);
    const busy = liveArrays.has(currentId) || inflight[currentId] || activeJobs.has(currentId) || serverWrites.hasPending(currentId);
    if (loaded && current === loaded && !busy && stillCurrent?.() !== false) {
      messages.value = cloneMessages(loaded.messages || []);
      await saveConversations();
    }
  }
  return advanced;
}
  async function fetchLinkedConversation(id: string): Promise<boolean> {
    if (!isMySession() || !id || removedHere.has(id)) return false;
    try {
      const r = await apiGet<{ conversation?: Conversation }>('/api/chat/conversations/' + encodeURIComponent(id), { headers: directory.headers() });
      if (!isMySession() || removedHere.has(id) || r.conversation?.id !== id || !Array.isArray(r.conversation.messages)) return false;
      const conv = r.conversation;
      ensureConversationMessageIds(conv);
      rememberHistory([conv]);
      afterLoadFixups(conv);
      return true;
    } catch { return false; }
  }
  async function allConversationIds(): Promise<string[]> {
    if (!isMySession()) return [];
    const r = await apiGet<HistoryPage>('/api/chat/conversations?meta=1', { headers: directory.headers() });
    if (!isMySession() || !Array.isArray(r.conversations)) return [];
    return [...new Set([...r.conversations, ...conversations.value].map(c => c.id))].filter(id => !removedHere.has(id));
  }
  return { history, loadEarlier, rememberHistory, fetchLinkedConversation, allConversationIds, loadConversations, ensureConvLoaded, peekCachedBody, ensureAllLoaded, uploadImage, normalizeImagesToDisk, saveConversations, writeConversations, pushConvToServer, deleteConvsOnServer, dropLiveSnapshotIfRemoved, reconcileLostImages, persistConv, syncConvsFromServer };
}
