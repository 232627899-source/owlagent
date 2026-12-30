import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * 用量统计（步骤4 / 07 篇 session_usage 雏形）：按用户隔离，落盘到应用数据根。
 * 在「生成作业完成」时记账——即使客户端中途断开/刷新也照常计入（统计真实发生的生成）。
 * 当前记：所用模型、时间、产出字符数、是否出错。精确 token 计费（需引擎吐 usage）后续接。
 */
export interface UsageEvent {
  model: string;
  at: number;
  outChars: number;
  ok: boolean;
  /** T131：这笔账发生在哪个工作区（默认角色＝账号名；r:<id>＝某个角色）。缺省＝老数据/该面尚未接线。 */
  workspaceKey?: string;
  /** T131：来自哪条链路——对话 / 外部通道 / 定时任务 / 对外接口 / 群聊。缺省＝老数据；'bridge' 是历史账本里已有的旧值，只为读得回来，新账不再记它。 */
  source?: 'chat' | 'channel' | 'job' | 'api' | 'bridge' | 'groupchat';
  /** T117 首响三段（毫秒·只记数字绝不记内容）：四路装配耗时。缺省＝老数据或非对话链路。 */
  assembleMs?: number;
  /** T117：起作业耗时（payload 装配 + spawn 递交）。 */
  jobMs?: number;
  /** T117：引擎**首个可见事件**（delta/text/thinking/tool·9/27 起模型开始调工具也算）距作业创建的毫秒。
   *  ★与 T146 的 ttftMs（模型吐首 token）语义不同、必须并存：本列含 spawn + 模型连接 + 预填充，
   *    是「用户等了多久才看见第一个字」；ttftMs 只量模型自己那段。别再加同义列。 */
  firstEventMs?: number;
  /** T146 真 token（**上游真返回才有**；拿不到就整个键不出现——绝不填 0 冒充真值让报表对不上账）。 */
  inTok?: number;
  outTok?: number;
  /** 缓存命中的输入 token（Anthropic cache_read / OpenAI cached_tokens）。 */
  cachedTok?: number;
  /** C16：为**建**缓存多付的输入 token（cache_creation）。缓存读比原价便宜、写比原价贵，
   *  两列并看才答得出「这个月的缓存到底是省钱还是赔钱」——只有命中数是答不出的。 */
  cacheWriteTok?: number;
  /**
   * C16 复核补·口径标：1＝这笔账的 `cachedTok` 与 `inTok` **互不重叠**（引擎在协议出口归一之后的记法）。
   * 缺这一列＝口径不明：2026-09-07 之前落盘的账按 OpenAI 原记法存着（`cachedTok` 是 `inTok` 的**子集**），
   * 两种记法混进同一个分母，命中率就没有意义（同样 80% 的真命中，一种记法算出来是 44.4%）。
   * ★老账一个字节都不动（数据无损铁律）——分辨靠这一列的有无，不靠改写历史。
   */
  cacheSplit?: 1;
  /** 推理（思考）消耗的输出 token。 */
  reasoningTok?: number;
  /** T146：模型吐出第一个 token 的毫秒（本机实测·只量模型自己那段）。 */
  ttftMs?: number;
  /** T146：本轮全部模型调用的耗时合计（毫秒）。 */
  durMs?: number;
  /** T146：这笔账出在回退链第几跳（0＝首选模型；换过家才 >0）。 */
  fallback?: number;
  /** T146：本轮**真模型调用次数**（一轮对话常含多次工具往返，每次都真烧钱）。 */
  modelCalls?: number;
  /** T146：其中**拿到了上游真 token** 的那几次。缺省/0＝这笔全是字符数口径，报表标「估算」。 */
  tokRealCalls?: number;
  /** 2026-09-25 自检 F-22：本轮跑了几次工具 / 共多久（毫秒）/ 几次没成 / 最慢的那个及其毫秒——一次工具都没跑就整列不出现。 */
  toolCalls?: number;
  toolMs?: number;
  toolErr?: number;
  slowTool?: string;
  slowToolMs?: number;
}

/** T117：首响某一段的分位数（毫秒）。 */
export interface LatencyStat {
  p50: number;
  p95: number;
}
/** T117：最近 N 天首响三段的分位数 + 样本数（样本 <100 时调用方标「趋势」）。 */
export interface LatencyReport {
  samples: number;
  assemble: LatencyStat;
  job: LatencyStat;
  firstEvent: LatencyStat;
  /** F-22：最拖时间的工具（按它当「本轮最慢」时累计花掉的时间排·前 3）；没跑过工具＝空数组。 */
  slowTools: Array<{ name: string; rounds: number; p50Ms: number; totalMs: number }>;
}

/** 分位数（线性插值·空样本回 0）。样本已排序。 */
function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return Math.round(sorted[0]);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}
interface UsageFile {
  users: Record<string, UsageEvent[]>;
}

const MAX_EVENTS = 5000; // 每用户保留最近 N 条，超出按最旧淘汰，避免无限增长

// 北京时间（UTC+8）的 y-m-d（血泪第 44 条：统一北京时间，避免跨时区错位）。
function beijingDay(at: number): { key: string; label: string } {
  const d = new Date(at + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  return { key: `${y}-${m}-${day}`, label: `${m}/${day}` };
}

/** T146：一组事件的 token 合计 + 「其中几次是真 token」——`tokRealCalls < modelCalls` 即该组含估算行。 */
export interface TokenAgg {
  inTok: number;
  outTok: number;
  cachedTok: number;
  cacheWriteTok: number;
  reasoningTok: number;
  /** 真模型调用次数（缺列的老行按 1 次算——它确实发生过一次调用）。 */
  modelCalls: number;
  /** 其中拿到真 token 的次数。 */
  tokRealCalls: number;
  /**
   * C16 复核补：这一组里**带着缓存命中数、却说不清口径**的调用次数（老账没有 `cacheSplit` 标）。
   * >0 就意味着命中量与输入量来自两种互相打架的记法，这一行的命中率**算不出真数**——
   * 展示侧据此给 `—`，而不是拿混口径的分子分母硬除出一个看着像事实的百分比。
   * 没有命中量的行不算进来：它没有可被误算的东西（这条是分母该怎么选的关键，别扩大成「所有老行」）。
   */
  cacheUnknownCalls: number;
}

/** T146：把一批事件折成 token 合计（缺列的行不当 0 算进「真 token 覆盖」，只进 modelCalls 分母）。 */
export function aggregateTokens(list: UsageEvent[]): TokenAgg {
  const a: TokenAgg = { inTok: 0, outTok: 0, cachedTok: 0, cacheWriteTok: 0, reasoningTok: 0, modelCalls: 0, tokRealCalls: 0, cacheUnknownCalls: 0 };
  for (const e of list) {
    a.inTok += e.inTok || 0;
    a.outTok += e.outTok || 0;
    a.cachedTok += e.cachedTok || 0;
    a.cacheWriteTok += e.cacheWriteTok || 0;
    a.reasoningTok += e.reasoningTok || 0;
    a.modelCalls += e.modelCalls != null ? e.modelCalls : 1;
    a.tokRealCalls += e.tokRealCalls || 0;
    // 口径不明的判据是**这一行有没有命中量 + 有没有口径标**，不是「这行是不是老行」——
    // 老行里没有命中量的那些，口径无从打架，照样能进比值。
    if ((e.cachedTok || 0) > 0 && e.cacheSplit !== 1) a.cacheUnknownCalls += e.modelCalls != null ? e.modelCalls : 1;
  }
  return a;
}

/**
 * 记一笔账的入参——**五面记账点（对话/通道/定时任务/对外接口/群聊）共用的唯一一把尺**。
 * 以后要加列只改这一处：各处路由/网关按 UsageRecorder 结构接线，绝不各写一份各漏一截。
 */
export interface UsageRecordInput {
  model: string;
  outChars: number;
  ok: boolean;
  workspaceKey?: string;
  source?: UsageEvent['source'];
  /** T117 首响三段（毫秒）：没量到就别传——不传就不落该列，老数据形态一字不变。 */
  assembleMs?: number;
  jobMs?: number;
  firstEventMs?: number;
  /** T146 真 token 与调用维度：**采集不到就别传**——不传就不落该列，绝不用 0 冒充真值。 */
  inTok?: number;
  outTok?: number;
  cachedTok?: number;
  cacheWriteTok?: number;
  /** C16 复核补：口径标（只在能证明「命中量与输入量互不重叠」时传 1；说不清就别传）。 */
  cacheSplit?: 1;
  reasoningTok?: number;
  ttftMs?: number;
  durMs?: number;
  fallback?: number;
  modelCalls?: number;
  tokRealCalls?: number;
  /** F-22 工具耗时（同上：没跑工具就别传）。 */
  toolCalls?: number;
  toolMs?: number;
  toolErr?: number;
  slowTool?: string;
  slowToolMs?: number;
}

/** 「能记一笔账」的最小依赖面：各记账点只认这个结构（免得为一行记账把整个 UsageStore 拖进去/互相成环）。 */
export interface UsageRecorder {
  record(username: string, ev: UsageRecordInput): void;
}

export interface UsageSummary {
  total: { count: number; ok: number; outChars: number } & TokenAgg;
  byModel: Array<{ model: string; count: number; outChars: number } & TokenAgg>;
  byDay: Array<{ day: string; count: number; outChars: number }>;
}

export class UsageStore {
  private readonly file: string;
  /** mtime+size 读缓存（2026-08-30·与技能/人设/记忆库同款已验优化）：每轮对话记账都读整库——
   *  文件真变才重读解析，写后即刻刷新缓存。 */
  private ioCache: { mtimeMs: number; size: number; data: UsageFile } | null = null;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'usage.json');
  }

  private load(): UsageFile {
    try {
      const st = fs.statSync(this.file);
      if (this.ioCache && st.mtimeMs === this.ioCache.mtimeMs && st.size === this.ioCache.size) return this.ioCache.data;
    } catch {
      /* 文件不存在：走 readJsonSafe 回空库 */
    }
    const data = readJsonSafe<UsageFile>(this.file, { users: {} });
    try {
      const st = fs.statSync(this.file);
      this.ioCache = { mtimeMs: st.mtimeMs, size: st.size, data };
    } catch {
      this.ioCache = null;
    }
    return data;
  }
  private save(d: UsageFile): void {
    writeJsonAtomic(this.file, d);
    try {
      const st = fs.statSync(this.file);
      this.ioCache = { mtimeMs: st.mtimeMs, size: st.size, data: d }; // 写后真实 stat 刷新（写后读零重读）
    } catch {
      this.ioCache = null;
    }
  }

  /**
   * 记一笔用量（生成作业完成时调用）。失败不抛，绝不影响对话主流程。
   * T131：username 一律传**账号名**（分账/月报要落到人头上）；工作区键与来源另存两列可选字段——
   * 没传就不落该字段，新旧 usage.json 逐字节同形、老行一字不动（T146 在此基础上补 token 列）。
   */
  record(username: string, ev: UsageRecordInput): void {
    const d = this.load();
    const list = (d.users[username] ||= []);
    list.push({
      model: ev.model || '(未知)',
      at: Date.now(),
      outChars: Math.max(0, ev.outChars | 0),
      ok: ev.ok,
      ...(ev.workspaceKey ? { workspaceKey: ev.workspaceKey } : {}),
      ...(ev.source ? { source: ev.source } : {}),
      ...(ev.assembleMs != null ? { assembleMs: Math.max(0, Math.round(ev.assembleMs)) } : {}),
      ...(ev.jobMs != null ? { jobMs: Math.max(0, Math.round(ev.jobMs)) } : {}),
      ...(ev.firstEventMs != null ? { firstEventMs: Math.max(0, Math.round(ev.firstEventMs)) } : {}),
      // T146：一列一列地「有才落」——上游没给的 token **整个键都不出现**（不是 0）。
      //   这是本卡的命门：0 会被下游当成「真的用了 0 个 token」，报表一相加就跟服务商账单对不上。
      ...(ev.inTok != null ? { inTok: Math.max(0, Math.round(ev.inTok)) } : {}),
      ...(ev.outTok != null ? { outTok: Math.max(0, Math.round(ev.outTok)) } : {}),
      ...(ev.cachedTok != null ? { cachedTok: Math.max(0, Math.round(ev.cachedTok)) } : {}),
      ...(ev.cacheWriteTok != null ? { cacheWriteTok: Math.max(0, Math.round(ev.cacheWriteTok)) } : {}),
      // 口径标同样「有才落」：说不清就一个键都不写，读侧看到没标就当口径不明（绝不默认按新口径算）。
      ...(ev.cacheSplit === 1 ? { cacheSplit: 1 as const } : {}),
      ...(ev.reasoningTok != null ? { reasoningTok: Math.max(0, Math.round(ev.reasoningTok)) } : {}),
      ...(ev.ttftMs != null ? { ttftMs: Math.max(0, Math.round(ev.ttftMs)) } : {}),
      ...(ev.durMs != null ? { durMs: Math.max(0, Math.round(ev.durMs)) } : {}),
      ...(ev.fallback != null ? { fallback: Math.max(0, Math.round(ev.fallback)) } : {}),
      ...(ev.modelCalls != null ? { modelCalls: Math.max(0, Math.round(ev.modelCalls)) } : {}),
      ...(ev.tokRealCalls != null ? { tokRealCalls: Math.max(0, Math.round(ev.tokRealCalls)) } : {}),
      // F-22 工具耗时：同样有才落——各面的记账点都把整份 toRecord() 摊进来，这里是唯一的落盘口。
      ...(ev.toolCalls != null ? { toolCalls: Math.max(0, Math.round(ev.toolCalls)) } : {}),
      ...(ev.toolMs != null ? { toolMs: Math.max(0, Math.round(ev.toolMs)) } : {}),
      ...(ev.toolErr != null ? { toolErr: Math.max(0, Math.round(ev.toolErr)) } : {}),
      ...(ev.slowTool && ev.slowToolMs != null ? { slowTool: String(ev.slowTool).slice(0, 60), slowToolMs: Math.max(0, Math.round(ev.slowToolMs)) } : {}),
    });
    if (list.length > MAX_EVENTS) list.splice(0, list.length - MAX_EVENTS);
    this.save(d);
  }

  /** 某用户在指定月（北京时间年月）的事件切片（月度成本报表用·只读）。 */
  monthEvents(username: string, year: number, month: number): UsageEvent[] {
    const list = this.load().users[username] || [];
    return list.filter((e) => {
      const d = new Date(e.at + 8 * 3600_000);
      return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month;
    });
  }

  /** T131：多键合并的月切片（月度成本报表按账号出行用；单键时逐项等同 monthEvents）。 */
  monthEventsOf(keys: string[], year: number, month: number): UsageEvent[] {
    return (keys || []).flatMap((k) => this.monthEvents(k, year, month));
  }

  /**
   * T117：最近 N 天首响三段的 p50/p95 + 样本数（样本 <100 时调用方标「趋势」，别拿几条就当分布说事）。
   * ★缺值行不当 0 统计——老数据/非对话链路没量过首响，把它算成 0ms 会把 p50 生生拉低成假象。
   * samples ＝ 三段里**量到最多**的那段的样本数（三段本就同生同灭，取最大即这批可用样本量）。
   */
  latencyOf(keys: string[], days: number, now = Date.now()): LatencyReport {
    const since = now - Math.max(1, days) * 86400000;
    const d = this.load();
    const assemble: number[] = [];
    const job: number[] = [];
    const firstEvent: number[] = [];
    const slow = new Map<string, number[]>(); // F-22：各轮「最慢的那个工具」→ 它当最慢时的毫秒
    for (const k of keys || []) {
      for (const e of d.users[k] || []) {
        if (e.at < since) continue;
        if (e.assembleMs != null) assemble.push(e.assembleMs);
        if (e.jobMs != null) job.push(e.jobMs);
        if (e.firstEventMs != null) firstEvent.push(e.firstEventMs);
        if (e.slowTool && e.slowToolMs != null) {
          const arr = slow.get(e.slowTool);
          if (arr) arr.push(e.slowToolMs);
          else slow.set(e.slowTool, [e.slowToolMs]);
        }
      }
    }
    const stat = (arr: number[]): LatencyStat => {
      const s = arr.slice().sort((a, b) => a - b);
      return { p50: quantile(s, 0.5), p95: quantile(s, 0.95) };
    };
    const slowTools = [...slow].map(([name, arr]) => ({ name, rounds: arr.length, p50Ms: stat(arr).p50, totalMs: arr.reduce((a, b) => a + b, 0) }))
      .sort((a, b) => b.totalMs - a.totalMs || b.rounds - a.rounds).slice(0, 3);
    return {
      samples: Math.max(assemble.length, job.length, firstEvent.length),
      assemble: stat(assemble),
      job: stat(job),
      firstEvent: stat(firstEvent),
      slowTools,
    };
  }

  /**
   * T131：按「拥有者账号」把记账键分组——本卡之前通道的账落的是**工作区键**（r:<id>），
   * 折算后这些老账自动归到正确的客户名下，管理员分账/月报与服务商账单对得上。
   * ★绝不过滤：反查不到拥有者的键（角色已删）**保留成它自己那一组**——诚实露出、可人工核，绝不丢账。
   * resolve 由调用方注入（usernameForWorkspaceKey 的绑定版），本 store 不认识 personas。
   */
  keysByAccount(resolve: (key: string) => string): Map<string, string[]> {
    const m = new Map<string, string[]>();
    for (const k of this.usernames()) {
      const owner = resolve(k) || k;
      const arr = m.get(owner) || [];
      arr.push(k);
      m.set(owner, arr);
    }
    return m;
  }

  /** 汇总：总计 + 按模型 + 最近 14 天（北京时间）。 */
  /** 有用量记录的全部用户名（管理员「按客户分账」用·只读）。 */
  usernames(): string[] {
    try {
      return Object.keys(this.load().users || {});
    } catch {
      return [];
    }
  }

  /** 某账号的汇总（薄壳：与 summaryOf([username]) 逐项等同——同一逻辑只留一处）。 */
  summary(username: string): UsageSummary {
    return this.summaryOf([username]);
  }

  /**
   * T131：多键合并汇总（与 summary 同形）。管理员分账/本人自查都走它——
   * 一个账号名下可能同时有账号键与若干角色键（老通道账），合并后才是这位客户真实的消耗。
   */
  summaryOf(keys: string[]): UsageSummary {
    const d = this.load();
    const list: UsageEvent[] = [];
    for (const k of keys || []) list.push(...(d.users[k] || []));
    const total = { count: list.length, ok: 0, outChars: 0, ...aggregateTokens(list) };
    const byModelMap = new Map<string, { count: number; outChars: number; evs: UsageEvent[] }>();
    const byDayMap = new Map<string, { count: number; outChars: number }>();
    for (const e of list) {
      total.outChars += e.outChars;
      if (e.ok) total.ok++;
      const m = byModelMap.get(e.model) || { count: 0, outChars: 0, evs: [] };
      m.count++;
      m.outChars += e.outChars;
      m.evs.push(e); // T146：按模型的 token 合计走同一把尺（aggregateTokens），绝不各写一份各漏一截
      byModelMap.set(e.model, m);
      const { key } = beijingDay(e.at);
      const dd = byDayMap.get(key) || { count: 0, outChars: 0 };
      dd.count++;
      dd.outChars += e.outChars;
      byDayMap.set(key, dd);
    }
    const byModel = [...byModelMap.entries()]
      .map(([model, v]) => ({ model, count: v.count, outChars: v.outChars, ...aggregateTokens(v.evs) }))
      .sort((a, b) => b.count - a.count);
    // 最近 14 天（含今天，北京时间），缺的天补 0
    const byDay: UsageSummary['byDay'] = [];
    const todayMs = Date.now();
    for (let i = 13; i >= 0; i--) {
      const { key, label } = beijingDay(todayMs - i * 86400000);
      const v = byDayMap.get(key) || { count: 0, outChars: 0 };
      byDay.push({ day: label, ...v });
    }
    return { total, byModel, byDay };
  }
}
