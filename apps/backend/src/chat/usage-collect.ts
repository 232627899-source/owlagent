/**
 * 模型调用维度台账·采集族（T146·2026-09-05）。
 *
 * 引擎每完成一次模型调用就吐一条 `{"type":"usage", …}` 事件（三条协议同一把尺，见 engine/agentusage.py）。
 * 一轮对话/一个作业常含**多次**模型调用（工具往返、回退换家、子代理），这里把它们逐条累加成一笔账。
 *
 * 命门：**采集不到就不许编。**
 *   · 引擎给了 token 才累加，没给的那次只进 `modelCalls` 分母、`tokRealCalls` 一分不加；
 *   · 一整笔账里一次真 token 都没有 → `toRecord()` **一个 token 列都不落**（不是 0），
 *     报表据此把这一行标「估算（字符数）」——账本哪几行准、哪几行估，一眼分得清。
 *   · ttftMs / durMs / fallback 是本机与引擎实测的真数，与有没有 token 无关，恒记。
 *
 * 五面记账点（对话 / 通道 / 定时任务 / 对外接口 / 群聊）共用本族，绝不各写一份各漏一截。
 */

/** 引擎一条 usage 事件里我们要的部分（其余字段一概不认，避免形状漂移）。 */
export interface UsageBits {
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** C16：为**建**缓存多付的那部分输入 token（引擎 cache_write_tokens）。没有它就看不出缓存是省钱还是赔钱。 */
  cacheWriteTokens?: number;
  /**
   * C16 复核补：这一次的 token **记法**是不是已归一（引擎事件里的 `cache_scope==='exclusive'`）——
   * 即 `inputTokens` 与 `cachedTokens` 互不重叠。两家协议的原始记法本来是打架的
   * （OpenAI：cached 是 prompt 的子集；Anthropic：两者并列），2026-09-07 起引擎在协议出口折成同一种。
   * 引擎没写这个标（更早版本的引擎 / 别处喂进来的事件）→ false＝**口径不明**，下游据此不出命中率比值。
   */
  cacheScopeExclusive?: boolean;
  reasoningTokens?: number;
  ttftMs?: number;
  totalMs?: number;
  fallbackHop?: number;
  /** OBS-01（2026-09-23）：这一次请求里固定说明有多长——系统说明字数 / 工具定义字数（引擎量到才有）。 */
  sysChars?: number;
  toolChars?: number;
  /** F-05（2026-09-27）：工具定义 + 系统说明的指纹——同一轮两次调用指纹一样却没命中缓存＝上游没接上；变了＝前缀里有东西在变。 */
  prefixHash?: string;
  /** F-22（2026-09-25）：上一次记账之后跑过的工具各花多久、成没成（引擎 run_tool 实测）。 */
  tools?: ToolTime[];
  /** F-22：一轮收尾时补带的工具耗时（最后几件工具之后没再调模型）——**不是一次模型调用**，只进工具列。 */
  toolsOnly?: true;
  /** 这一次有没有拿到上游真 token。 */
  real: boolean;
}

/** 一次工具执行的耗时（引擎实测）。 */
export interface ToolTime {
  name: string;
  ms: number;
  ok: boolean;
}

/** 记账时展开进 usage.record 的那几列（**只含真拿到的**，缺的键压根不出现）。 */
export interface UsageRecordBits {
  inTok?: number;
  outTok?: number;
  cachedTok?: number;
  cacheWriteTok?: number;
  reasoningTok?: number;
  ttftMs?: number;
  durMs?: number;
  fallback?: number;
  modelCalls?: number;
  tokRealCalls?: number;
  /**
   * C16 复核补：1＝这笔账里**凡是带缓存命中数的那几次调用**，口径都已归一（cachedTok 与 inTok 互不重叠）。
   * 缺这一列＝口径不明（归一之前落盘的老账就是这样），报表/面板据此不出命中率比值。
   * 只在能证明时才落 1，绝不落 0 冒充「已确认」——与 T146「拿不到就一个键都不落」同一条规矩。
   */
  cacheSplit?: 1;
  /** 真正跑的那个模型（回退换家后不是首选那家了）——要和服务商账单对得上。 */
  model?: string;
  /** F-22：这笔账里跑了几次工具、一共多久、几次没成、最慢的是哪个（一次工具都没跑＝这几列都不出现）。 */
  toolCalls?: number;
  toolMs?: number;
  toolErr?: number;
  slowTool?: string;
  slowToolMs?: number;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** 事件里的工具耗时：名字、毫秒、成没成三样齐全才收；一条都认不出＝没有。 */
function toolTimesOf(v: unknown): ToolTime[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ToolTime[] = [];
  for (const x of v.slice(0, 200)) {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const ms = num(o.ms);
    if (typeof o.name === 'string' && o.name && ms != null && ms >= 0 && typeof o.ok === 'boolean') out.push({ name: o.name.slice(0, 60), ms, ok: o.ok });
  }
  return out.length ? out : undefined;
}

/**
 * 解析一条引擎事件（已 JSON.parse 的对象）→ UsageBits；不是 usage 事件回 null。
 * 上游没给的 token 字段**保持 undefined**，绝不补 0。
 */
export function parseUsageEvent(ev: unknown): UsageBits | null {
  if (!ev || typeof ev !== 'object') return null;
  const o = ev as Record<string, unknown>;
  if (o.type !== 'usage') return null;
  const inputTokens = num(o.input_tokens);
  const outputTokens = num(o.output_tokens);
  return {
    model: typeof o.model === 'string' && o.model ? o.model : undefined,
    provider: typeof o.provider === 'string' && o.provider ? o.provider : undefined,
    inputTokens,
    outputTokens,
    cachedTokens: num(o.cached_tokens),
    cacheWriteTokens: num(o.cache_write_tokens),
    // 口径按**事件自己声明的事实**认，不按「这条应该是新引擎发的」去推——推错一次就是一个假百分比。
    cacheScopeExclusive: o.cache_scope === 'exclusive',
    reasoningTokens: num(o.reasoning_tokens),
    ttftMs: num(o.ttft_ms),
    totalMs: num(o.total_ms),
    fallbackHop: num(o.fallback_hop),
    sysChars: num(o.sys_chars),
    toolChars: num(o.tool_chars),
    prefixHash: typeof o.prefix_hash === 'string' && /^[0-9a-f]{6,40}$/.test(o.prefix_hash) ? o.prefix_hash : undefined,
    tools: toolTimesOf(o.tools),
    ...(o.tools_only === true ? { toolsOnly: true as const } : {}),
    real: o.usage_present === true || inputTokens != null || outputTokens != null,
  };
}

/** 便捷：直接喂一行 JSON 文本（非 JSON / 非 usage 行回 null，绝不抛）。 */
export function parseUsageLine(line: string): UsageBits | null {
  if (!line || line.indexOf('"usage"') < 0) return null; // 快筛：绝大多数事件行连碰都不碰
  try {
    return parseUsageEvent(JSON.parse(line));
  } catch {
    return null;
  }
}

/**
 * 一笔账的累加器：一轮对话/一个作业里的**每一次**模型调用都 add 一条。
 * 重试轮、回退换家轮、子代理轮都算——它们都真烧了模型额度，漏记就是少算钱。
 */
export class UsageAcc {
  private inTok = 0;
  private outTok = 0;
  private cachedTok = 0;
  private cacheWriteTok = 0;
  private reasoningTok = 0;
  private durMs = 0;
  private ttftMs: number | undefined;
  private fallback = 0;
  private calls = 0;
  private realCalls = 0;
  /** 带了缓存命中数的调用次数，以及其中**口径已归一**的次数——两者相等才敢说这笔账的命中率算得准。 */
  private cachedCalls = 0;
  private cachedCallsExclusive = 0;
  private lastModel: string | undefined;
  // 仅主对话会带引擎标记的实际通道序号。不能用上一次请求或当前选择器反推历史回复。
  private answer?: { model: string; hop: number };
  get lastAnswer() { return this.answer; }
  private toolCalls = 0;
  private toolMs = 0;
  private toolErr = 0;
  private slow: ToolTime | undefined;

  add(bits: UsageBits | null | undefined): void {
    if (!bits) return;
    for (const t of bits.tools || []) { // F-22：按轮累加工具耗时，记下最慢的那个
      this.toolCalls += 1;
      this.toolMs += t.ms;
      if (!t.ok) this.toolErr += 1;
      if (!this.slow || t.ms > this.slow.ms) this.slow = t;
    }
    if (bits.toolsOnly) return; // 收尾补带的工具耗时不是一次模型调用：只进工具列，调用次数与 token 一概不动
    this.calls += 1;
    if (bits.real) this.realCalls += 1;
    if (bits.cachedTokens) {
      this.cachedCalls += 1;
      if (bits.cacheScopeExclusive) this.cachedCallsExclusive += 1;
    }
    this.inTok += bits.inputTokens || 0;
    this.outTok += bits.outputTokens || 0;
    this.cachedTok += bits.cachedTokens || 0;
    this.cacheWriteTok += bits.cacheWriteTokens || 0;
    this.reasoningTok += bits.reasoningTokens || 0;
    this.durMs += bits.totalMs || 0;
    if (this.ttftMs == null && bits.ttftMs != null) this.ttftMs = bits.ttftMs; // 首字取**第一次调用**那次
    if (bits.fallbackHop != null && Number.isInteger(bits.fallbackHop) && bits.model) {
      this.answer = { model: bits.model, hop: bits.fallbackHop };
    }
    if (bits.fallbackHop != null && bits.fallbackHop > this.fallback) this.fallback = bits.fallbackHop;
    if (bits.model) this.lastModel = bits.model; // 真正跑的那家（换过家就是后面那家）
  }

  /** 有没有收到过任何一条 usage 事件（没有＝这条链路的引擎还没吐，按老口径记账即可）。 */
  get any(): boolean {
    return this.calls > 0;
  }

  /** 真正跑的那个模型（回退换家后与 providers[0] 不同）；没采到就 undefined、由调用方沿用原口径。 */
  get model(): string | undefined {
    return this.lastModel;
  }

  /**
   * 折成 usage.record 的那几列。**一列一列地「有才落」**：
   * 一次真 token 都没拿到时，四个 token 列一个都不出现（绝不用 0 冒充真值）。
   */
  toRecord(): UsageRecordBits {
    if (!this.calls) return {};
    const out: UsageRecordBits = { modelCalls: this.calls, tokRealCalls: this.realCalls };
    if (this.realCalls > 0) {
      out.inTok = this.inTok;
      out.outTok = this.outTok;
      if (this.cachedTok) out.cachedTok = this.cachedTok;
      // 口径标只在**每一次带命中数的调用都自称已归一**时才落——只要有一次说不清，这笔账就算口径不明。
      if (this.cachedCalls > 0 && this.cachedCalls === this.cachedCallsExclusive) out.cacheSplit = 1;
      if (this.cacheWriteTok) out.cacheWriteTok = this.cacheWriteTok;
      if (this.reasoningTok) out.reasoningTok = this.reasoningTok;
    }
    if (this.ttftMs != null) out.ttftMs = this.ttftMs;
    if (this.durMs) out.durMs = this.durMs;
    if (this.fallback) out.fallback = this.fallback;
    if (this.lastModel) out.model = this.lastModel;
    if (this.toolCalls) {
      out.toolCalls = this.toolCalls;
      out.toolMs = Math.round(this.toolMs);
      if (this.toolErr) out.toolErr = this.toolErr;
      if (this.slow) { out.slowTool = this.slow.name; out.slowToolMs = Math.round(this.slow.ms); }
    }
    return out;
  }
}

/**
 * 合并两轮的账（外部通道「瞬时失败整轮自动重试」：每一轮都真烧了模型额度，只留最后一轮就是少算钱）。
 * token/耗时/调用次数**逐列相加**；首字取**第一轮第一次**那个；回退跳数取最深的；model 以最后跑的那家为准。
 * 两边都没有某列 → 结果里**这一列压根不出现**（绝不因为合并凭空补出 0）。
 */
export function mergeUsageBits(a?: UsageRecordBits, b?: UsageRecordBits): UsageRecordBits | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: UsageRecordBits = {};
  for (const k of ['inTok', 'outTok', 'cachedTok', 'cacheWriteTok', 'reasoningTok', 'durMs', 'modelCalls', 'tokRealCalls', 'toolCalls', 'toolMs', 'toolErr'] as const) {
    if (a[k] != null || b[k] != null) out[k] = (a[k] || 0) + (b[k] || 0);
  }
  // 口径标：**两边都说得清才敢说得清**——某一轮带着命中数却没标口径，合并后这笔账就是口径不明。
  //   （没带命中数的那一侧不影响结论：它压根没有可被误算的命中量。）
  const calSide = (x: UsageRecordBits): boolean => !x.cachedTok || x.cacheSplit === 1;
  if (calSide(a) && calSide(b) && (a.cachedTok || b.cachedTok)) out.cacheSplit = 1;
  const ttft = a.ttftMs != null ? a.ttftMs : b.ttftMs;
  if (ttft != null) out.ttftMs = ttft;
  if (a.fallback != null || b.fallback != null) out.fallback = Math.max(a.fallback || 0, b.fallback || 0);
  const model = b.model || a.model;
  if (model) out.model = model;
  const slow = (b.slowToolMs ?? -1) > (a.slowToolMs ?? -1) ? b : a; // 最慢的工具：两轮里更慢的那个
  if (slow.slowTool && slow.slowToolMs != null) { out.slowTool = slow.slowTool; out.slowToolMs = slow.slowToolMs; }
  return out;
}

/** takeUsageLine 用到的作业字段（结构类型：ChatJob 天然满足，免得两个模块互相 import 成环）。 */
export interface UsageAccJob {
  model: string;
  /** 镜像作业：用量已由真实执行链归属，日志也由那边留痕，这里只累加不重复写日志。 */
  external?: boolean;
  usageAcc?: UsageAcc;
}

/**
 * 拦下一条**模型调用记账事件**行：累进作业的账本 + 会话日志补一条 model_call；返回 true 表示这行已被吃掉。
 *
 * 为什么必须「吃掉」而不是照常转发（T146·0-D）：它是纯服务端信号——转发前端等于给前端一串它不认识的事件，
 * 进 job.lines 等于把它落进对话库（库白白变胖、刷新重放还会**重复计账**）。与 heartbeat 同款处置。
 * model_call 日志每次模型调用一条、恒带 ttft；**拿不到真 token 就一个 token 键都不写**（不是 0）并注明口径。
 */
export function takeUsageLine(
  line: string,
  job: UsageAccJob,
  journal: (kind: string, source: string, data: unknown) => void,
): boolean {
  const bits = parseUsageLine(line);
  if (!bits) return false;
  (job.usageAcc ||= new UsageAcc()).add(bits);
  if (!job.external) {
    try {
      if (bits.toolsOnly) { // F-22：这一轮最后跑的工具（之后没再调模型）——单独一条，不冒充模型调用
        if (bits.tools) journal('tool_times', '工具耗时', { tools: bits.tools });
        return true;
      }
      journal('model_call', '模型调用', {
        model: bits.model || job.model,
        provider: bits.provider,
        ttftMs: bits.ttftMs,
        totalMs: bits.totalMs,
        fallbackHop: bits.fallbackHop,
        sysChars: bits.sysChars,
        toolChars: bits.toolChars,
        ...(bits.prefixHash ? { prefixHash: bits.prefixHash } : {}), // F-05：前缀指纹（缓存没命中时分得清是谁的原因）
        ...(bits.tools ? { tools: bits.tools } : {}), // F-22：这之前跑的工具各花多久（会话日志里写成人话）
        ...(bits.real
          ? { inTok: bits.inputTokens, outTok: bits.outputTokens, cachedTok: bits.cachedTokens, cacheWriteTok: bits.cacheWriteTokens, reasoningTok: bits.reasoningTokens }
          : { tokenNote: '本次上游未返回 token，按字符数口径记账' }),
      });
    } catch { /* 日志失败绝不连累对话 */ }
  }
  return true;
}

/** 统一的「end」事件行（所有收尾路径经 emitEnd 发它——一处定义，门禁可钉「无人绕过闸口」）。 */
export const END_EVENT_LINE = JSON.stringify({ type: 'end' });
export const isEndLine = (line: string) => line === END_EVENT_LINE || line.startsWith('{"type":"end","replyModel":');

// 撤回模型权限后重连一个早前作业，同样不返回服务商和型号。
export function visibleJobLine(line: string, showSource: boolean): string {
  return !showSource && isEndLine(line) ? END_EVENT_LINE : line;
}
