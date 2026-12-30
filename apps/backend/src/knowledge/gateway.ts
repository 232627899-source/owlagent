/**
 * 统一知识网关（《知识库能力升级与优化方案》远景架构落地·阶段1「事实地基」第一刀，用户 2026-08-23 明令开工）。
 *
 * 文档§5.1：「所有入口只调用这一套查询、摄取和写入契约，禁止入口自行拼装知识上下文」；
 * 文档§11.1：「每次摄取、查询、写入都使用同一个执行作用域对象……内部接口禁止接收含义不清的裸字符串作为所有权依据」。
 *
 * 本模块是这两条的第一块基石：
 *  · KnowledgeScope＝**执行作用域**强类型对象：账号身份（account·共享订阅/治理跟人走）、角色空间（workspaceKey·知识归属与检索键）、
 *    入口通道（channel·审计/诊断口径，绝不影响召回结果）。七路入口不再各传一把裸字符串。
 *  · gatewayAssemble＝**唯一查询装配契约**：把「sharedKeyFor 判定共享库 + pickKnowledgeForChat 装配」这对固定搭档收进**这一处**——
 *    此前七路入口（网页/接口/群聊/个人微信/外部通道/定时任务/创作台）各自抄一遍同一对调用，正是文档点名的「入口级补丁漂移」温床。
 *
 * 铁律：本刀只做**收口**、不改行为——网关内部仍调 assemble.ts 的同一份实现，七路迁移后注入内容逐字节零回归（有真跑行为测试钉死）。
 * 后续阶段（事实仓库/修订/知识单元/诊断）都挂在这层契约之下演进，入口侧不再改动。
 */
import { MAX_CONTENT, type KnowledgeStore, type KnowledgeEntry, type KnowledgeChunk } from './store.js';
import type { KnowledgeVectorIndex } from './vector-store.js';
import { VEC_FILE_UNREADABLE } from './vector-core.js';
import { randomUUID } from 'node:crypto';
import { chunkByLinesDetailed, sha256 } from '../core/strbits.js';
import type { KnowledgeFactStore } from './fact-store.js';
import { pickKnowledgeForChat, sharedKeyFor, traceKnowledgeGather, knowledgeTopN, type KnowledgeProvenanceItem, type KnowledgeRouteHit, type KnowledgeRetrievalNote } from './assemble.js';
import { indexTextOf } from './chunk-core.js'; // 建向量正文＝标题前缀 + 正文（2026-09-21·所有入口同一处）
import { createLogger } from '../core/logger.js';
import { enterBackground } from '../runtime/inflight.js';

const log = createLogger('knowledge-gateway');

// 事实仓库（阶段2·精确引用锚点）：bootstrap 单点绑定；七路入口经网关自动获得「条目#第几版」来源锚点，
//   入口侧零改动（这正是网关契约的价值——锚点增强只改网关一处）。未绑定→来源清单维持老形状（零回归）。
let factStore: KnowledgeFactStore | undefined;
/** 绑定事实仓库（bootstrap 启动时调一次；测试可传 undefined 解绑）。 */
export function setKnowledgeFactStore(f: KnowledgeFactStore | undefined): void {
  factStore = f;
}

/** 入口通道（审计/诊断口径；绝不参与召回排序——同一身份同一问题，任何通道得到同一候选集）。 */
export type KnowledgeChannel = 'web' | 'api' | 'groupchat' | 'wechat' | 'channels' | 'job' | 'studio' | 'kbtask' | 'chatlog' | 'kbcompile';

/** 执行作用域：一次知识操作的强类型上下文（文档§11.1）。 */
export interface KnowledgeScope {
  /** 账号身份：共享标准库订阅、治理与审计跟人走（跨其所有角色一致）。 */
  account: string;
  /** 角色空间：知识归属与检索的工作区键（各角色只读自己工作区·不串味）。 */
  workspaceKey: string;
  /** 入口通道：审计/诊断口径（绝不影响召回结果）。 */
  channel: KnowledgeChannel;
  /** C16：本轮那条回退链的上下文窗口（token·取链上最小非零值）。不传/0＝按现状条数（逐字节零回归）。 */
  ctxWindow?: number;
}

/** 网关依赖（由 bootstrap 装配注入；缺 knowledge＝本部署没开知识库，一切调用回空、零影响）。 */
export interface KnowledgeDeps {
  knowledge?: KnowledgeStore;
  vectorIndex?: KnowledgeVectorIndex;
}

/** 查询装配结果：注入块 + 来源清单（kb-own/kb-shared + 相关度）+ 截断标记（与 pickKnowledgeForChat 同形·逐字节同内容）。 */
export interface KnowledgeAssembleResult {
  block: string;
  items: KnowledgeProvenanceItem[];
  truncated: boolean;
}

const EMPTY_RESULT: KnowledgeAssembleResult = { block: '', items: [], truncated: false };

/**
 * 统一查询装配（七路入口唯一契约）：按作用域检索当前角色空间（+账号订阅的共享标准库），
 * 产出注入块与来源清单。内部就是 assemble.ts 那份唯一实现；sharedKeyFor/pickKnowledgeForChat 这对搭档**只在这里出现一次**。
 * 任何异常一律回空（检索是增强、绝不成单点故障）：知识库没配/没命中/检索出错 → 空块，该入口问答照常。
 */
export async function gatewayAssemble(
  deps: KnowledgeDeps,
  scope: KnowledgeScope,
  query: string,
  retrieval?: KnowledgeRetrievalNote, // 2026-09-24：中途查知识库要如实回报「语义检索这会儿不可用」时传；不传＝一字不变
): Promise<KnowledgeAssembleResult> {
  if (!deps.knowledge) return EMPTY_RESULT;
  try {
    const sharedKey = sharedKeyFor(deps.knowledge, scope.account);
    for (const key of [scope.workspaceKey, sharedKey]) if (key) void indexMissed(deps, key);
    return await pickKnowledgeForChat(
      deps.knowledge,
      deps.vectorIndex,
      scope.workspaceKey,
      query,
      [],
      sharedKey,
      factStore, // 精确引用锚点（未绑定→undefined·老形状零回归）
      scope.ctxWindow, // C16 注入条数随窗口（只涨不降）；入口不传＝逐字节现状
      retrieval,
    );
  } catch {
    return EMPTY_RESULT; // 网关是可靠性边界：检索任何意外都不击穿到该入口的问答
  }
}

/** 写入契约的输入（与 KnowledgeStore.create 同形；标题/正文/标签/来源）。 */
export interface GatewayCreateInput {
  title: string;
  content: string;
  tags?: string[];
  source?: string;
  /** 这条是同一个库里哪条旧条目的新版（对话里改口径·2026-09-27 本机自检 F-15）：旧的不删，标「已被取代」。 */
  supersedes?: string;
  /** 引擎先定好的条目号（2026-09-28 本机自检 F-15：回执里当场给出，改口径不用再查一次）；不合法 / 撞号由落库那一层另发。 */
  id?: string;
  chunk?: KnowledgeChunk;
}

/** 说了取代谁却没对上（条目号不对，或那条在共享库里）：新条目照常存好、旧的没动——各面同一句话如实补上（F-15）。没这回事＝空串。 */
export function supersedeMissNote(input: GatewayCreateInput, entry: KnowledgeEntry | null): string {
  return entry && input.supersedes && !entry.supersedes
    ? `「${entry.title}」已存好，但没找到要取代的那条旧资料（条目号对不上，或它在共享库里——共享库要管理员在「知识库」面板里改），旧的那条没动。`
    : '';
}

/**
 * 统一写入契约（文档§5.1「摄取和写入」同收口·阶段1 第二刀）：所有运行时入库只经这一个函数——
 * 落库（按作用域的角色空间）＋ 开了向量检索就自动后台建索引（此前四条摄取链各自抄一遍「create + isVectorEnabled + indexEntry」，同一逻辑只留一处）。
 * 索引一律按**实际落库的正文**建（entry.content——含截断打标后的真值，绝不索引"没存进去"的内容）。
 * 返回落库条目；没配知识库/落库失败（超上限/为空）→ null（调用方按既有口径如实回报）。
 * 索引失败只记后台、绝不影响已落库条目（与各链既有容错同口径）。
 */
export function gatewayCreateEntry(deps: KnowledgeDeps, scope: KnowledgeScope, input: GatewayCreateInput): KnowledgeEntry | null {
  if (!deps.knowledge) return null;
  const entry = deps.knowledge.create(scope.workspaceKey, {
    title: input.title,
    content: input.content,
    tags: input.tags,
    source: input.source,
  }, input.supersedes || input.id || input.chunk ? { supersedes: input.supersedes, id: input.id, chunk: input.chunk } : undefined); // 改口径：取代同一个库里哪条旧的；条目号用引擎定好的（F-15）
  if (entry) indexInBackground(deps, scope, entry);
  return entry;
}

/** 开了向量检索就在后台给这一条建索引；没建成不影响已经存好的条目。 */
function indexInBackground(deps: KnowledgeDeps, scope: KnowledgeScope, entry: KnowledgeEntry): void {
  if (deps.vectorIndex && deps.knowledge?.isVectorEnabled(scope.workspaceKey)) {
    const leave = enterBackground(); // 大文档要建几分钟，这时重启就只建了一半
    void deps.vectorIndex.indexEntry(scope.workspaceKey, entry.id, indexTextOf(entry.title, entry.content)).catch(() => {}).finally(leave); // 标题前缀进向量正文（2026-09-21）
  }
}

const STARTED_AT = Date.now();
const caughtUp = new WeakMap<KnowledgeVectorIndex, Set<string>>();

/** 这个库这次启动后还没查过漏建，就登记上并返回 true。整库重建的也来登记：它会把每一条都建一遍，不用再查漏。 */
export function claimIndexCheck(vectorIndex: KnowledgeVectorIndex, key: string): boolean {
  let seen = caughtUp.get(vectorIndex);
  if (!seen) caughtUp.set(vectorIndex, (seen = new Set<string>()));
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

/**
 * 一条一条建索引时用：轮到哪条才去取哪条。前面的大文档要建好几分钟，这期间后面的可能改了、删了，智能检索也可能关了；
 * 照开头的名单建，删掉的正文会写回硬盘，关了还在花钱。
 */
export function* stillToIndex(knowledge: KnowledgeStore, key: string, ids: readonly string[]): Generator<KnowledgeEntry, void> {
  for (const id of ids) {
    if (!knowledge.isVectorEnabled(key)) return;
    const e = knowledge.get(key, id);
    if (e) yield e;
  }
}

/**
 * 上次没建完索引就退出的条目（重启、断电），这次启动后第一次查这个库时在后台补上。没补完之前，关键词检索照常搜得到。
 * 向量文件这会儿读不出来，就分不清哪些建过：停下，下次查这个库时再来，不能把整个库重建一遍。
 */
async function indexMissed({ knowledge, vectorIndex }: KnowledgeDeps, key: string): Promise<void> {
  if (!knowledge || !vectorIndex) return;
  const leave = enterBackground();
  const due = (e: KnowledgeEntry): boolean => e.enabled && e.updatedAt < STARTED_AT; // 启动以后存的、改的，那时就已经在建了
  try {
    if (!knowledge.isVectorEnabled(key) || !claimIndexCheck(vectorIndex, key)) return;
    const built = await vectorIndex.indexedEntryIds(key);
    const missed = knowledge.list(key).entries.filter((e) => due(e) && !built.has(e.id)).map((e) => e.id);
    let done = 0;
    for (const e of stillToIndex(knowledge, key, missed)) {
      if (!due(e)) continue;
      try {
        await vectorIndex.indexEntry(key, e.id, indexTextOf(e.title, e.content));
        done += 1;
      } catch (err) {
        if ((err as Error).message.includes(VEC_FILE_UNREADABLE)) throw err;
      }
    }
    if (missed.length) log.info(`补建语义检索索引：${key}，漏了 ${missed.length} 条，补上 ${done} 条`);
  } catch (e) {
    caughtUp.get(vectorIndex)?.delete(key);
    log.warn(`这次没能补建漏掉的索引，下次查这个库时再来：${(e as Error).message}`);
  } finally {
    leave();
  }
}

export interface GatewayCreateBatchOptions {
  batchId?: string;
  maxChars?: number;
}

export interface GatewayCreateBatchResult {
  complete: boolean;
  entries: KnowledgeEntry[];
  created: number;
  total: number;
  failedPart?: number;
  /** edited / removed 只有 gatewayReplaceEntries 会给：上次写的条目被用户改过 / 删掉了，一条都没动。 */
  reason?: 'invalid' | 'unavailable' | 'conflict' | 'write_failed' | 'edited' | 'removed';
}

export function gatewayCreateFailureNote(input: GatewayCreateInput, result: GatewayCreateBatchResult): string {
  if (result.reason === 'invalid') return `知识库这条没存成：「${input.title}」，标题或正文为空，请修改后再存`;
  return `知识库「${input.title}」没有完整存好：已写入 ${result.entries.length}/${result.total} 块${result.failedPart ? `，第 ${result.failedPart} 块未完成` : ''}。请重试，已成功的块不会重复写入`;
}

export function gatewayCreateBatchId(runId: string, input: GatewayCreateInput): string {
  return sha256(JSON.stringify([runId, input.id || '', input.title, input.content, input.supersedes || '']));
}

function batchPartId(workspaceKey: string, batchId: string, index: number): string {
  const hex = sha256(`${workspaceKey}\0${batchId}\0${index}`).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/** 一篇正文按上限切成几条，每条的条目号、标题和分块信息都在这里定。 */
function planParts(scope: KnowledgeScope, input: GatewayCreateInput, batchId: string, maxChars = Math.max(1, MAX_CONTENT - 50_000)) {
  const chunks = chunkByLinesDetailed(input.content, maxChars);
  const total = chunks.length;
  return chunks.map((part, offset) => {
    const index = offset + 1;
    const chunk: KnowledgeChunk = { ...part, batchId, index, total };
    return {
      id: index === 1 && input.id ? input.id : batchPartId(scope.workspaceKey, batchId, index),
      title: total > 1 ? `${input.title}（第 ${index}/${total} 部分）` : input.title,
      content: part.content,
      supersedes: index === 1 ? input.supersedes : undefined,
      chunk,
    };
  });
}

export function gatewayCreateEntries(
  deps: KnowledgeDeps,
  scope: KnowledgeScope,
  input: GatewayCreateInput,
  options: GatewayCreateBatchOptions = {},
): GatewayCreateBatchResult {
  if (typeof input.title !== 'string' || !input.title.trim() || typeof input.content !== 'string' || !input.content.trim()) {
    return { complete: false, entries: [], created: 0, total: 1, failedPart: 1, reason: 'invalid' };
  }
  const batchId = options.batchId || randomUUID();
  const expected = planParts(scope, input, batchId, options.maxChars);
  const total = expected.length;
  if (!deps.knowledge) return { complete: false, entries: [], created: 0, total, reason: 'unavailable' };
  if (expected.some((part) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(part.id))) {
    return { complete: false, entries: [], created: 0, total, reason: 'conflict' };
  }

  const existing = new Map<string, KnowledgeEntry>();
  for (const [offset, part] of expected.entries()) {
    const old = deps.knowledge.get(scope.workspaceKey, part.id);
    if (!old) continue;
    const same = old.title === part.title && old.content === part.content && old.supersedes === part.supersedes
      && old.chunk?.batchId === batchId && old.chunk.index === offset + 1 && old.chunk.total === total
      && old.chunk.separatorBefore === part.chunk.separatorBefore;
    if (!same) return { complete: false, entries: [], created: 0, total, failedPart: offset + 1, reason: 'conflict' };
    existing.set(part.id, old);
  }

  const entries: KnowledgeEntry[] = [];
  let created = 0;
  for (const [offset, part] of expected.entries()) {
    const old = existing.get(part.id);
    if (old) {
      entries.push(old);
      continue;
    }
    const entry = gatewayCreateEntry(deps, scope, {
      id: part.id,
      title: part.title,
      content: part.content,
      tags: input.tags,
      source: input.source,
      supersedes: part.supersedes,
      chunk: part.chunk,
    });
    if (!entry) return { complete: false, entries, created, total, failedPart: offset + 1, reason: 'write_failed' };
    if (entry.id !== part.id || entry.content !== part.content) {
      return { complete: false, entries, created, total, failedPart: offset + 1, reason: 'conflict' };
    }
    entries.push(entry);
    created += 1;
  }
  return { complete: true, entries, created, total };
}

/** 任务写进知识库的一条：条目号，加上当时标题和正文的指纹。以后要换掉它，先拿指纹看用户有没有动过。 */
export interface GatewayWritten {
  id: string;
  sig: string;
}

const writtenSig = (e: { title: string; content: string }): string => sha256(`${e.title}\0${e.content}`);

export function gatewayWrittenOf(entries: readonly KnowledgeEntry[]): GatewayWritten[] {
  return entries.map((e) => ({ id: e.id, sig: writtenSig(e) }));
}

/** 上次写的这几条，用户有没有动过：标题或正文变了算 edited，少了任何一条算 removed。只改标签、启停不算，换内容时那些原样留着。 */
export function gatewayWrittenChange(deps: KnowledgeDeps, scope: KnowledgeScope, written: readonly GatewayWritten[]): 'edited' | 'removed' | undefined {
  const now = written.map((w) => deps.knowledge?.get(scope.workspaceKey, w.id));
  if (now.some((e) => !e)) return 'removed';
  return now.some((e, i) => e && writtenSig(e) !== written[i].sig) ? 'edited' : undefined;
}

/**
 * 同一个任务重做之后，换掉它自己上次写的那几条（批量整理知识库「续跑」用）。沿用原来的条目号就地换标题和正文，
 * 新稿条数多了就补，少了就删掉多出来的，所以不会多出一篇。上次写的被用户改过或删掉，就一条都不动，由 reason 说明。
 * 一次落盘：要么全是新稿，要么还是旧稿。上次换完、没来得及记账就退出的，再来一次认得出来，只补建索引，不会当成用户改过。
 */
export function gatewayReplaceEntries(
  deps: KnowledgeDeps,
  scope: KnowledgeScope,
  input: GatewayCreateInput,
  written: readonly GatewayWritten[],
  options: { batchId: string; maxChars?: number },
): GatewayCreateBatchResult {
  const { knowledge } = deps;
  const parts = planParts(scope, input, options.batchId, options.maxChars).map((part, i) => ({ ...part, id: written[i]?.id ?? part.id }));
  const total = parts.length;
  if (!knowledge) return { complete: false, entries: [], created: 0, total, reason: 'unavailable' };
  const drop = written.slice(total).map((w) => w.id);
  let entries = parts.map((part) => knowledge.get(scope.workspaceKey, part.id)).filter((e): e is KnowledgeEntry => !!e);
  const already = entries.length === total && entries.every((e, i) => e.content === parts[i].content && e.chunk?.total === total);
  if (!already) {
    const change = gatewayWrittenChange(deps, scope, written);
    if (change) return { complete: false, entries: [], created: 0, total, reason: change };
    entries = knowledge.replaceBatch(
      scope.workspaceKey,
      parts.map(({ id, title, content, chunk }) => ({ id, title, content, chunk, tags: input.tags, source: input.source })),
      drop,
    );
  }
  for (const e of entries) indexInBackground(deps, scope, e);
  if (drop.length) void deps.vectorIndex?.removeEntries(scope.workspaceKey, drop).catch(() => {});
  return { complete: true, entries, created: already ? 0 : Math.max(0, total - written.length), total };
}

/** 检索诊断报告（§15.1「输入问题→展示各召回路线、过滤原因、候选融合、最终注入」+§9.2「覆盖状态必须可见」）。 */
export interface KnowledgeDiagnosis {
  scope: KnowledgeScope;
  query: string;
  /** 本轮装配路径（fused / keyword-only / empty）。 */
  path: string;
  /** 语义路命中（过滤停用/残留、同条目限流后）。 */
  semanticHits: KnowledgeRouteHit[];
  /** 关键词路命中。 */
  keywordHits: KnowledgeRouteHit[];
  /** 最终真注入（带条目 id + 修订号锚点；显示==真注入）。 */
  injected: { entryId?: string; ref: string; score: number; revSeq?: number }[];
  /** 有相关条目因条数预算被截断。 */
  truncated: boolean;
  /** 索引覆盖率（indexedEntries=null＝覆盖率接口不可用，如实标注）。 */
  coverage: { enabledEntries: number; indexedEntries: number | null };
}

/**
 * 统一检索诊断（阶段2 第六刀）：按作用域跑**同一条**装配 + 同一路收集逻辑，
 * 把「两路各命中什么 / 最终真注入什么 / 索引覆盖多少」一次带回——诊断所见＝真注入所经（绝不另算一份）。
 * 任何异常回空报告（诊断是观测面、绝不成故障点）。
 */
export async function gatewayDiagnose(deps: KnowledgeDeps, scope: KnowledgeScope, query: string): Promise<KnowledgeDiagnosis> {
  const empty: KnowledgeDiagnosis = {
    scope,
    query,
    path: 'empty',
    semanticHits: [],
    keywordHits: [],
    injected: [],
    truncated: false,
    coverage: { enabledEntries: 0, indexedEntries: null },
  };
  if (!deps.knowledge) return empty;
  try {
    const [asm, traced] = await Promise.all([
      gatewayAssemble(deps, scope, query),
      // C16：诊断收集的条数必须跟着真注入的条数走。窗口放开后 TOP 变成 24、诊断还按 6 收集，
      //   本文件上面那条契约「诊断所见＝真注入所经（绝不另算一份）」当场变成假话——可信诊断本身也是一项能力。
      traceKnowledgeGather(deps.knowledge, deps.vectorIndex, scope.workspaceKey, query, knowledgeTopN(scope.ctxWindow || 0, 6)),
    ]);
    let indexedEntries: number | null = null;
    if (deps.vectorIndex) {
      try {
        indexedEntries = (await deps.vectorIndex.indexedEntryIds(scope.workspaceKey)).size;
      } catch {
        /* 覆盖率接口不可用 → null 如实标注 */
      }
    }
    const enabledEntries = deps.knowledge.list(scope.workspaceKey).entries.filter((e) => e.enabled).length;
    return {
      scope,
      query,
      path: traced.trace.path,
      semanticHits: traced.trace.semanticHits,
      keywordHits: traced.trace.keywordHits,
      injected: asm.items.map((i) => ({ entryId: i.entryId, ref: i.ref, score: i.score, revSeq: i.revSeq })),
      truncated: asm.truncated,
      coverage: { enabledEntries, indexedEntries },
    };
  } catch {
    return empty;
  }
}
