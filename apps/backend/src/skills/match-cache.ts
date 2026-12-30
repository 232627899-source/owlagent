import fs from 'node:fs';
import { createLogger } from '../core/logger.js';
import { writeJsonAtomic } from '../core/safe-store.js';
import { sha } from './match-core.js';

/**
 * 技能匹配·判定侧的「进程级小状态」族（T117·2026-09-05 从 skills/store.ts 拆出）：
 *  ① 首响预算常量：让技能判定**不阻塞首个字**（超预算先起跑，模型结论晚到照旧补注——判定一次不落）；
 *  ② 判定结果缓存：同一句话 / 同一技能目录 / 同一模型，60 秒内不重复问模型（⚡菜单开一次 + 发送同句 ＝ 1 次调用）；
 *  ③ 对话模型法熔断（滑窗）：最近若干次判定里出现 FAILS 次失败即熔断，到点半开放 1 次探测；
 *  ④ 连着慢就少等（2026-09-24）：同一模型连着两次没在预算内判完 → 网页对话这一面先只等 1.5 秒（晚到照旧补注）；
 *  ⑤ ④ 与 ③ 的状态跨重启保留（2026-09-27）：落一个只记工作区键 / 次数 / 时刻的小文件，重启后不用再先白等满 5 秒才重新认出「它慢」。
 *  ⑥ 按「连着几次」算、不看隔多久（2026-09-27 第三份本机自检 F-01）：真实用法是隔十几分钟到几小时说一句，
 *     原先「两次慢要在 10 分钟内」「两次失败要在 10 分钟内」永远凑不齐——每轮照样先干等 5 秒、再白跑一次注定超时的调用。
 *     现在：连着慢两次就少等（记 7 天，判得快一次立刻清零）；连着 3 次都没判出来就先停用 30 分钟、到点再试一次（一次判出来立刻恢复）。
 *
 * ★铁律 0（绝不弱化能力）三条自检：
 *  · 预算只决定「本轮先不先等」，**绝不取消判定**——超预算的那次 LLM 调用照旧跑完，结论进缓存 + 当轮补注；
 *  · 缓存不改变任何一次判定的**结论**，技能一改 / 换角色 / 换模型 / 换问法都立刻失效（键里全带着）；
 *  · 熔断只把「每次白等 20s 再回落」换成「立刻回落」，向量/关键词级联一行不动；且滑窗**仍带时效**
 *    （超过 MAX_AGE 的陈年旧败一律不算数），绝不让「今天一次、下月一次」把最准的 LLM 判定白白掐掉。
 */
const log = createLogger('skills-match-cache');

/** 本轮技能判定的「首响预算」（毫秒）：到点就先按向量/关键词起跑，LLM 继续跑、结论晚到再补注。
 *  ★与 SKILL_LLM_TIMEOUT_MS（20s·判定**超时**上限）是两码事，绝不合并：一个决定「等不等它」，一个决定「它最多跑多久」。 */
export const SKILL_TURN_BUDGET_MS = 5000;

// ════════════════════════ ① 判定结果缓存（只缓存「模型真答上来」的那次结论） ════════════════════════

/** 判定结论的缓存寿命（毫秒）：同一句话在这段时间内不重复问模型。 */
export const SKILL_OVERRIDE_TTL_MS = 60_000;
/** 缓存条目上限（进程级·内存有界）：超出按最旧淘汰。 */
const MAX_OVERRIDE_ENTRIES = 200;

/** 相关度覆盖表（与 skills/store.ts 的 OverrideMap 同形；结构类型，互相可赋值）。 */
export type SkillOverrideMap = Map<string, { score: number; reason: string }>;

interface CacheEntry { at: number; v: SkillOverrideMap }
const overrideCache = new Map<string, CacheEntry>();
/** 在途判定（同键并发去重）：⚡菜单与发送同一瞬间打过来，只真问模型一次。 */
const overrideInflight = new Map<string, Promise<SkillOverrideMap | null>>();

/**
 * 缓存键：**影响判定结论的因子一个都不能少**，少一个就会串味。
 *  workspaceKey（谁的技能库）+ 问题哈希 + 匹配方式 + 判定用的模型键 + 技能目录签名（mtime:size，技能一改即变）。
 * 灵敏度阈值 / 嵌入源不入键：它们不参与「模型判定该用哪几条」这一步（阈值在下游折算、嵌入源只影响向量那一级）。
 */
export function overrideCacheKey(parts: { workspaceKey: string; q: string; method: string; modelKey: string; listSig: string }): string {
  return [parts.workspaceKey, parts.method, parts.modelKey, parts.listSig, sha(parts.q)].join('|');
}

/** 取缓存：undefined＝未命中（含过期）；命中回一份**拷贝**（防调用方顺手改坏共享的那张表）。 */
export function overrideCacheGet(key: string, now = Date.now()): SkillOverrideMap | undefined {
  const e = overrideCache.get(key);
  if (!e) return undefined;
  if (now - e.at > SKILL_OVERRIDE_TTL_MS) {
    overrideCache.delete(key);
    return undefined;
  }
  return new Map(e.v);
}

/** 写缓存（存拷贝）：超上限按最旧淘汰。 */
export function overrideCachePut(key: string, v: SkillOverrideMap, now = Date.now()): void {
  overrideCache.set(key, { at: now, v: new Map(v) });
  while (overrideCache.size > MAX_OVERRIDE_ENTRIES) {
    let oldestKey = '';
    let oldestAt = Infinity;
    for (const [k, e] of overrideCache) {
      if (e.at < oldestAt) { oldestAt = e.at; oldestKey = k; }
    }
    if (!oldestKey) break;
    overrideCache.delete(oldestKey);
  }
}

/** 同键在途判定（并发去重）：有就复用那条 promise，没有就登记并在 settle 后自动摘掉。 */
export function overrideInflightGet(key: string): Promise<SkillOverrideMap | null> | undefined {
  return overrideInflight.get(key);
}
export function overrideInflightPut(key: string, p: Promise<SkillOverrideMap | null>): void {
  overrideInflight.set(key, p);
  void p.then(
    () => overrideInflight.delete(key),
    () => overrideInflight.delete(key),
  );
}

/** 仅供测试重置判定缓存（生产代码绝不调用）。 */
export function _resetOverrideCacheForTest(): void {
  overrideCache.clear();
  overrideInflight.clear();
  slowStreak.clear();
}

// ════════════════════════ ①b 连着慢就少等（2026-09-24 自检 v2·N5） ════════════════════════

/** 「连着慢」时这一轮只等这么久（毫秒）：同一模型最近 SKILL_SLOW_STREAK 次判定都没在整份预算内判完。 */
export const SKILL_TURN_BUDGET_SLOW_MS = 1500;
/** 连着几次没在整份预算内判完，才缩短等待。 */
export const SKILL_SLOW_STREAK = 2;
/** 「慢」的记录留多久（毫秒）：按**连着几次**算、不看两次隔多久（2026-09-27 第三份本机自检 F-01：
 *  原先两次慢要在 10 分钟内才累加，隔十几分钟说一句就永远只数到 1）；期间又慢一次就续上，
 *  哪次在整份预算内判出来了立刻清零——模型一变快，下一轮就回到等满（判定每轮照常在后台跑完，快没快得出来）。 */
export const SKILL_SLOW_MEMORY_MS = 7 * 24 * 60 * 60 * 1000;

/** 各模型键「连着慢」的计数（进程级·有界：键只随用户的模型键增长）。 */
const slowStreak = new Map<string, { n: number; at: number }>();

/**
 * 记一次判定耗时（只记真正发起的那次调用；缓存命中 / 复用在途不算）。
 *  · 没在整份预算内判完（含 20 秒超时）＝慢一次；连着几次就是几次，不看隔多久（上一次慢超过 SKILL_SLOW_MEMORY_MS 才从头数）；
 *  · 在整份预算内真判出来了＝整条清零（模型一恢复，下一轮就回到等满整份）；
 *  · 很快就失败（没判出来、也没拖）＝不算快也不算慢，计数原样。
 */
export function noteJudgeSpeed(slowKey: string, ms: number, ok: boolean, budgetMs: number, now = Date.now()): void {
  if (ms <= budgetMs) {
    if (ok && slowStreak.delete(slowKey)) scheduleJudgeStateSave();
    return;
  }
  const st = slowStreak.get(slowKey);
  const n = st && now - st.at <= SKILL_SLOW_MEMORY_MS ? st.n + 1 : 1;
  slowStreak.set(slowKey, { n, at: now });
  scheduleJudgeStateSave();
  if (n === SKILL_SLOW_STREAK) {
    log.info(
      `技能匹配·对话模型法连着 ${n} 次没在 ${budgetMs / 1000} 秒内判完：网页对话先只等 ${SKILL_TURN_BUDGET_SLOW_MS / 1000} 秒就起跑——` +
        '判定照常跑完、晚到当轮补注；哪次判得快了自动恢复等满',
    );
  }
}

/**
 * 这一轮实际等多久。只有「晚到还能当轮补注」的调用方（带 onLate＝网页对话）才缩短：模型已知连着慢，
 * 干等 5 秒多半也等不到，不如先起跑、结论到了照旧补注。
 * 补不了的那几面（定时任务 / 外部通道 / 群聊 / 接口服务）照旧等满整份预算——判定精度一分不让（铁律 0）。
 */
export function effectiveBudgetMs(budgetMs: number, slowKey: string | undefined, canTakeLate: boolean, now = Date.now()): number {
  if (!slowKey || !canTakeLate || budgetMs <= SKILL_TURN_BUDGET_SLOW_MS) return budgetMs;
  const st = slowStreak.get(slowKey);
  if (!st || st.n < SKILL_SLOW_STREAK || now - st.at > SKILL_SLOW_MEMORY_MS) return budgetMs;
  return SKILL_TURN_BUDGET_SLOW_MS;
}

/**
 * 「缓存 + 同键并发去重 + 首响预算」三合一外壳（对话模型法这一级的总编排·store 只负责把 run 传进来）。
 *  · 缓存命中（同句/同目录/同模型·TTL 内）→ **0 次**模型调用，结论与上次逐字一致；
 *  · 同键在途（⚡菜单开着又按发送）→ 复用同一条 promise，仍只问模型 1 次；
 *  · 超预算 → 本轮返回 null（＝与「模型失败」完全同一条回落链），但那次调用**照旧跑完**：
 *    结论进缓存（下轮命中）+ 经 onLate 通知调用方当轮补注。**绝不因为提速就少判一次、少注一条。**
 *  · 失败（run 回 null）绝不缓存——一时的降级不冻住一整个 TTL。
 */
export async function judgeWithCacheAndBudget(
  ck: string,
  run: () => Promise<SkillOverrideMap | null>,
  opts?: { budgetMs?: number; slowKey?: string; onLate?: () => void; onBudgetExceeded?: (budgetMs: number) => void },
): Promise<SkillOverrideMap | null> {
  const hit = overrideCacheGet(ck);
  if (hit !== undefined) return hit;
  const nominal = Math.max(0, Number(opts?.budgetMs) || 0);
  let full = overrideInflightGet(ck);
  if (!full) {
    full = (async () => {
      const t0 = Date.now();
      const r = await run();
      if (r !== null) overrideCachePut(ck, r);
      if (opts?.slowKey) noteJudgeSpeed(opts.slowKey, Date.now() - t0, r !== null, nominal || SKILL_TURN_BUDGET_MS);
      return r;
    })();
    overrideInflightPut(ck, full);
  }
  if (nominal <= 0) return await full;
  const budgetMs = effectiveBudgetMs(nominal, opts?.slowKey, !!opts?.onLate);
  const TIMED_OUT = Symbol('skill-judge-budget');
  const winner = await Promise.race([full, sleepUnref(budgetMs).then(() => TIMED_OUT)]);
  if (winner !== TIMED_OUT) return winner as SkillOverrideMap | null;
  void full.then(
    (late) => { if (late !== null) opts?.onLate?.(); },
    () => { /* 失败已由 run 自己如实记过日志；这里绝不再抛（不能让未处理拒绝掀翻进程） */ },
  );
  opts?.onBudgetExceeded?.(budgetMs);
  return null;
}

/**
 * 匹配判定的可选参数（computeOverride / autoTriggeredResolved / autoInjectAggregated 共用一处定义）。
 * · modelKey：对话模型法用哪个工作区的对话大模型（默认 username）。
 * · budgetMs（T117）：本轮「首响预算」——到点仍没判完就先按向量/关键词起跑；**不传＝无预算**，
 *   /recall、一键补齐、创作台等全走原路径（逐字节零回归）。
 * · onLate（T117）：超预算后模型结论晚到时回调一次（调用方据此当轮补注）。★结论本身照旧算完、进缓存，绝不丢弃。
 */
export interface SkillMatchOpts {
  modelKey?: string;
  budgetMs?: number;
  onLate?: () => void;
}

// ════════════════════════ ② 对话模型法熔断（最近 N 次结果滑窗） ════════════════════════

// ★对话模型法熔断器（2026-08-30 真机日志审计：超时 80 次/月、近期每天 1~2 次，每次让该条消息**白等 20s** 才回落向量/关键词）。
//   T117 起由「60s 固定窗内连败」改成「最近 SLOTS 次结果滑窗」：窗内任意 FAILS 次失败 → 熔断 COOLDOWN，
//   期间后续消息**直接**走向量/关键词（立省每次 20s 干等），到点半开放 1 次探测，成功即清零。
//   绝不永久禁用、绝不换模型（用户明令「判定永远用用户配置的模型链」）。
/** 滑窗长度：只看最近这几次判定结果。 */
export const SKILL_LLM_BREAKER_SLOTS = 5;
/** 滑窗内出现几次失败即熔断。 */
export const SKILL_LLM_BREAKER_FAILS = 2;
/** 熔断时长（毫秒·过后半开重试）。 */
export const SKILL_LLM_BREAKER_COOLDOWN_MS = 120_000;
/**
 * ★铁律 0 护栏：滑窗**仍带时效**——比这个岁数还老的失败样本一律不算数。
 * 没有它，「上午失败一次、下午再失败一次」也会开闸，等于把 LLM 这条最准的判定路白白掐掉＝弱化能力。
 * 10 分钟＝「两次超时间隔 <10 分钟即熔断」的那把尺。
 */
export const SKILL_LLM_BREAKER_MAX_AGE_MS = 600_000;
/** 旧的「连败计数窗口」常量：已被滑窗取代、不再参与判定，仅为既有门禁/调用方留名（值不变）。 */
export const SKILL_LLM_BREAKER_WINDOW_MS = 60_000;
/**
 * 连着失败几次（中间一次成功都没有，不看隔多久）就停用一阵（2026-09-27 第三份本机自检 F-01）：
 * 滑窗那条只管「10 分钟内连败」，隔一阵说一句的真实用法永远触发不了——每轮都白跑一次注定超时的 20 秒调用。
 * 停用只是省掉注定失败的那次调用：判定照走向量 / 关键词，到点放 1 次探测，一次判出来立刻恢复；绝不换模型。
 */
export const SKILL_LLM_STREAK_FAILS = 3;
/** 连着失败停用多久（毫秒）：到点放 1 次探测，又失败就再停这么久。 */
export const SKILL_LLM_STREAK_COOLDOWN_MS = 30 * 60_000;

interface BreakerState {
  /** 最近若干次**失败**样本（成功一次即整条清零，故窗里只会留失败）。 */
  slots: Array<{ ok: boolean; at: number }>;
  /** 熔断到期时间戳（0＝没在熔断）。 */
  until: number;
  /** 半开中：已放 1 次探测出去，这次再失败就立刻重新开闸。 */
  halfOpen: boolean;
  /** 连着失败了几次（中间一次成功都没有·不看隔多久）；成功一次整条清零。 */
  streak?: number;
}
const llmBreaker = new Map<string, BreakerState>();

/** 熔断中且未到半开时刻 → true（本次判定直接回落）。到点则置半开并**放行 1 次探测**。 */
export function breakerShouldSkip(modelKey: string, now = Date.now()): boolean {
  const st = llmBreaker.get(modelKey);
  if (!st || st.until <= 0) return false;
  if (now < st.until) return true;
  st.until = 0;
  st.halfOpen = true; // 到点：放 1 次探测过去（模型一恢复即回准）
  return false;
}

/** 记一次判定结果。成功＝整条清零；失败＝进滑窗（半开态下的失败立刻重新开闸）。返回是否**本次**开闸（调用方据此只播报一次）。 */
export function breakerNote(modelKey: string, ok: boolean, now = Date.now()): { opened: boolean } {
  if (ok) {
    if (llmBreaker.delete(modelKey)) scheduleJudgeStateSave(); // 成功＝模型健康：滑窗清零（含半开探测成功）
    return { opened: false };
  }
  const st = llmBreaker.get(modelKey) || { slots: [], until: 0, halfOpen: false };
  llmBreaker.set(modelKey, st);
  st.streak = (st.streak || 0) + 1;
  const cool = st.streak >= SKILL_LLM_STREAK_FAILS ? SKILL_LLM_STREAK_COOLDOWN_MS : SKILL_LLM_BREAKER_COOLDOWN_MS;
  if (st.halfOpen) {
    st.halfOpen = false;
    st.slots = [{ ok: false, at: now }];
    st.until = now + cool; // 半开探测又失败：立刻重新开闸（连着失败够数的，停得更久）
    scheduleJudgeStateSave();
    return { opened: true };
  }
  st.slots.push({ ok: false, at: now });
  // 双重裁剪：先按时效（陈年旧败不算数），再按滑窗长度（只看最近 SLOTS 次）。
  st.slots = st.slots.filter((s) => now - s.at <= SKILL_LLM_BREAKER_MAX_AGE_MS).slice(-SKILL_LLM_BREAKER_SLOTS);
  if (st.until > 0) return { opened: false }; // 已在熔断中：不重复播报
  if (st.streak >= SKILL_LLM_STREAK_FAILS || st.slots.filter((s) => !s.ok).length >= SKILL_LLM_BREAKER_FAILS) {
    st.until = now + cool;
    scheduleJudgeStateSave();
    return { opened: true };
  }
  scheduleJudgeStateSave(); // 连着失败的次数也要记住（重启后接着数）
  return { opened: false };
}

/** 仅供测试重置熔断态（生产代码绝不调用）。 */
export function _resetLlmBreakerForTest(): void {
  llmBreaker.clear();
  slowStreak.clear();
  stateFile = '';
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

// ════════════════════════ ⑤ 「连着慢」与熔断状态跨重启保留（2026-09-27 本机自检 F-04） ════════════════════════
//   这两份原先只在内存里：明知道这个模型判得慢，后端一重启就忘了，头几轮照样先干等满 5 秒才重新认出来。
//   现在落一个小文件——只记工作区键、次数、时刻（不记任何对话内容）；启动时只读回仍在时效内的部分，
//   过期的、读坏的一律当没有（只是少记一点「它慢」，判定本身一次不少）。写盘防抖 1 秒、写失败只记一笔调试日志。
let stateFile = '';
let saveTimer: NodeJS.Timeout | null = null;

/** 启动时调一次：记下状态文件的位置，并把仍在时效内的「连着慢」/ 熔断读回来（内存里已有的以内存为准）。 */
export function persistJudgeStateTo(file: string, now = Date.now()): void {
  stateFile = file;
  let raw: { slow?: Record<string, { n?: unknown; at?: unknown }>; breaker?: Record<string, { until?: unknown; streak?: unknown }> };
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return; // 没有 / 读坏了：从空开始
  }
  for (const [k, v] of Object.entries(raw?.slow || {})) {
    const n = Number(v?.n);
    const at = Number(v?.at);
    if (!slowStreak.has(k) && n >= 1 && at > 0 && at <= now && now - at <= SKILL_SLOW_MEMORY_MS) slowStreak.set(k, { n: Math.floor(n), at });
  }
  for (const [k, v] of Object.entries(raw?.breaker || {})) {
    const until = Number(v?.until);
    const streak = Math.max(0, Math.floor(Number(v?.streak) || 0));
    if (llmBreaker.has(k) || (!(until > now) && !streak)) continue;
    const cap = streak >= SKILL_LLM_STREAK_FAILS ? SKILL_LLM_STREAK_COOLDOWN_MS : SKILL_LLM_BREAKER_COOLDOWN_MS;
    llmBreaker.set(k, { slots: [], until: until > now ? Math.min(until, now + cap) : 0, halfOpen: false, streak });
  }
}

function scheduleJudgeStateSave(): void {
  if (!stateFile || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const breaker: Record<string, { until: number; streak?: number }> = {};
      for (const [k, v] of llmBreaker) if (v.until > 0 || v.streak) breaker[k] = { until: v.until, ...(v.streak ? { streak: v.streak } : {}) };
      writeJsonAtomic(stateFile, { slow: Object.fromEntries(slowStreak), breaker });
    } catch (e) {
      log.debug('技能判定状态落盘失败（不影响判定）：' + (e as Error).message);
    }
  }, 1000);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

/** 定时器带 unref 的 sleep：判定预算用它计时，**绝不因为一个待定的计时器拖住进程退出**（测试进程要能正常结束）。 */
export function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/** 熔断开闸时的统一播报（同一句话只在 opened 那一次打，绝不每条消息刷屏）。modelKey 给了就看它连着失败了几次（够数的走「停用 30 分钟」那句）。 */
export function logBreakerOpened(timeoutMs: number, modelKey = ''): void {
  const streak = llmBreaker.get(modelKey)?.streak || 0;
  if (streak >= SKILL_LLM_STREAK_FAILS) {
    log.warn(
      `技能匹配·对话模型法连着 ${streak} 次都没判出来（多半每次都超过 ${timeoutMs / 1000}s）：先停用 ${SKILL_LLM_STREAK_COOLDOWN_MS / 60_000} 分钟，` +
        '期间技能匹配走向量/关键词（省掉注定失败的那次调用）；到点再试一次，一次判出来立刻恢复（没换模型）',
    );
    return;
  }
  log.warn(
    `技能匹配·对话模型法最近 ${SKILL_LLM_BREAKER_SLOTS} 次判定里出现 ${SKILL_LLM_BREAKER_FAILS} 次失败（模型超时/出错）：已熔断 ${SKILL_LLM_BREAKER_COOLDOWN_MS / 1000}s——` +
      `期间技能匹配直接走向量/关键词（不再每次白等 ${timeoutMs / 1000}s），到点自动半开重试对话模型`,
  );
}
