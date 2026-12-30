/**
 * 模型上下文窗口（C16）：后端侧的「模型名 → 上下文窗口（token）」镜像表 + 取值口径。
 *
 * 真源在引擎 `engine/owlagent_engine/agentcompress.py` 的 `_CTX_WINDOW_TABLE`（压缩阈值按它算）。
 * 后端要在**装配阶段**就知道这一轮能塞多少（知识条数、上下文预算），而装配发生在 spawn 引擎之前，
 * 拿不到引擎的判断，只能在这一侧同样知道一份。两份表必然漂移——所以配了一条
 * **整表相等**的行为闸（apps/backend/test/unit/context-window.test.ts）：正则把 py 那张表整个抠出来，
 * 与下面这张比长度、比顺序、比每一项的键值；谁多一行少一行都红。
 *
 * 口径：`contextWindow` 显式填了就照配（用户/部署一票），没填才按模型名子串猜；
 * 表里认不出的按**默认百万**算（用户 2026-09-20：「现在的大模型都是百万上下文窗口了，是标配」）——
 * 只有名字自带小窗标记（8k / 32k…）、没有模型名、显式值两边解不一致这三种回 0＝「不知道」（维持现状）。
 * 「显式填了」这件事两边怎么解析**不完全一样**（TS 的 Number 认 '1e6'、Python 的 int 不认），
 * 所以下面 resolveContextWindow 只认两种形状、其余回「不知道」；哪些写法两边真的同解，
 * 由那条真跑引擎的对账用例说了算（context-window.test.ts），不写在注释里当结论。
 */

/** 已知模型名（小写子串）→ 上下文窗口（token）。**与引擎 _CTX_WINDOW_TABLE 同序同值**（有整表相等闸钉死）。 */
export const CTX_WINDOW_TABLE: ReadonlyArray<readonly [string, number]> = [
  ['gpt-4.1', 1000000], ['gpt-4o', 128000], ['gpt-5', 400000],
  ['glm-5', 1000000], ['glm-4', 128000], ['gemini', 1000000],
  ['claude', 200000], ['sonnet', 200000], ['opus', 200000], ['haiku', 200000],
  ['kimi', 256000], ['deepseek', 128000], ['qwen', 128000], ['doubao', 256000],
  ['o3', 200000], ['o4', 200000],
];

/**
 * 表里认不出的模型按多大算（用户 2026-09-20 口径：「现在的大模型都是百万上下文窗口了，是标配」）。
 * 此前认不出一律回 0＝整条链按现状保守值——他常用的几家名字不在表里，于是一直吃不到大窗增益、也没人告诉他。
 * 兜底三道：①显式填了窗口永远照填的算；②名字自带小窗标记（下面 SMALL_WINDOW_MARK）回 0；
 * ③真超了窗，引擎有 ctx_rescuer 就地压缩重发。**与引擎 agentcompress._CTX_DEFAULT_WINDOW / _CTX_SMALL_MARK 同口径**
 * （context-window.test.ts 有真跑引擎的对账用例，拿同一批模型名比两边猜出来的数）。
 */
export const DEFAULT_CONTEXT_WINDOW = 1000000;
/** 名字里自带的小窗标记：8k / 32k 这种（前后不许紧挨字母数字——'64kb'、'k3' 都不算）。与引擎同一条正则。 */
export const SMALL_WINDOW_MARK = /(?<![0-9a-z])(?:2|4|8|16|32|64)k(?![0-9a-z])/;

/** 这个窗口数是怎么来的：表里认出的 / 按默认百万算的 / 说不清（0）。 */
export type WindowBasis = 'table' | 'default' | 'unknown';

/** 按模型名猜窗口，连同「怎么来的」一起回（报日志要分得清「认出的」和「按默认算的」）。 */
export function guessContextWindowDetail(model?: unknown): { window: number; basis: WindowBasis } {
  const m = typeof model === 'string' ? model.toLowerCase() : '';
  if (!m) return { window: 0, basis: 'unknown' };
  for (const [key, win] of CTX_WINDOW_TABLE) if (m.includes(key)) return { window: win, basis: 'table' };
  if (SMALL_WINDOW_MARK.test(m)) return { window: 0, basis: 'unknown' };
  return { window: DEFAULT_CONTEXT_WINDOW, basis: 'default' };
}

/** 按模型名猜窗口（token）：表里认得出按表、带小窗标记或没名字回 0、其余按默认百万。与引擎 _guess_window 同口径。 */
export function guessContextWindow(model?: unknown): number {
  return guessContextWindowDetail(model).window;
}

/** 一条 provider 里我们要的两个字段（结构类型：引擎 provider 对象天然满足）。 */
export interface ContextWindowSource {
  model?: unknown;
  contextWindow?: unknown;
}

/**
 * 「显式配的窗口」解析：**只认「数字」与「纯十进制整数字符串」两种形状**，其余一律回「不知道」。
 *
 * 为什么不用 `Number(raw)`（C16 复核·发现 7 实测）：引擎那边是 `int(p.get("contextWindow") or 0)`。
 *   · `'1e6'`：TS 的 Number 得 1000000，Python 的 int 抛 ValueError → 回落猜测 200000；
 *   · `'0x100000'`：TS 得 1048576，Python 得 0。
 * 真走到这一步就是「后端按 1M 装配、引擎按 200k 压缩」，而三条压缩从不裁 system——那是会溢出的。
 * 所以这里只认两种形状（数字、纯十进制整数字符串），其余形状回 `unsure`＝**不知道**
 * （见 resolveContextWindow：不知道就走现值，绝不退而求其次去猜模型名——猜出来的往往比引擎解出来的大，
 * 按大的装配就是超窗）。Python 的 `int()` 还认下划线（'1_000'）、非 ASCII 数字等写法，这边一律不猜。
 * ★别把这两种形状读成「已证明两边全等」：能证的只有真跑过的那批输入——
 *   context-window.test.ts 那条 parity 用例真起引擎逐个比，样本就写在用例里，要加写法就往那儿加一条。
 * 面板路径本来就把它归一成数字（models/routes.ts），够得着这些写法的是手改配置文件 / 导入模型包。
 */
type ExplicitWindow =
  | { kind: 'none' }              // 没配（两边都会回落去猜模型名）
  | { kind: 'value'; n: number }  // 配了，且是「数字 / 纯十进制整数字符串」这两种形状（对账用例真跑过的那批）
  | { kind: 'unsure' };           // 配了，但两边未必解出同一个数 → 整条链按「不知道」处理
function explicitWindow(raw: unknown): ExplicitWindow {
  if (raw === undefined || raw === null) return { kind: 'none' };
  if (typeof raw === 'number') {
    // 非有限数：Python 的 int(nan/inf) 抛 → 回落去猜，这边同解。≤0 两边都当没配。
    if (!Number.isFinite(raw) || raw <= 0) return { kind: 'none' };
    return { kind: 'value', n: Math.floor(raw) };
  }
  if (typeof raw !== 'string') return { kind: 'unsure' }; // 布尔：Python 的 int(True)=1（真会变成窗口 1），这边绝不跟着猜
  const s = raw.trim();
  if (!s) return { kind: 'none' };                        // '' / 全空白：两边都当没配
  if (!/^[+-]?\d+$/.test(s)) return { kind: 'unsure' };   // '1e6' / '0x100000' / '1_000' / '12.5'：解法两边不一致
  const n = Number(s);
  if (!Number.isFinite(n)) return { kind: 'unsure' };
  return n > 0 ? { kind: 'value', n: Math.floor(n) } : { kind: 'none' };
}

/**
 * 取一条 provider 的上下文窗口：**显式优先**（面板里填了就照填的算），否则按模型名猜；都没有回 0。
 * 与引擎 configure_limits 的取值分支同形（`explicit if explicit > 0 else _guess_window(model)`），
 * 其中「explicit 怎么解析出来」按上面 explicitWindow 的收窄口径。两边到底同不同解**不靠嘴说**：
 * context-window.test.ts 里有一条真跑引擎 configure_limits 的对账用例，逐个输入比它算出来的阈值。
 */
export function resolveContextWindow(p: ContextWindowSource | undefined | null): number {
  if (!p || typeof p !== 'object') return 0;
  const explicit = explicitWindow((p as { contextWindow?: unknown }).contextWindow);
  if (explicit.kind === 'value') return explicit.n;
  // ★'unsure'＝这条配置在两边会解出不同的数 → 回 0「不知道」，**绝不退而求其次去猜模型名**：
  //   猜出来的往往比引擎解出来的大（'1_000' 那边是窗口 1000，这边猜 claude 就是 200000），
  //   按大的装配就是超窗。不知道就走现值，这是唯一安全的方向。
  if (explicit.kind === 'unsure') return 0;
  return guessContextWindow((p as { model?: unknown }).model);
}

/** 整条回退链的窗口结论 + 「哪几家说不清 / 哪几家按默认百万算」这两条事实（绝不悄悄发生）。 */
export interface ChainWindow {
  /** 可安全据以装配的窗口（token）。0＝**不知道** → 调用方维持现状（知识条数走地板、总预算走默认值）。 */
  window: number;
  /** 链上说不清窗口的那几家（带小窗标记 / 显式值两边解不一致 / 连模型名都取不到的记 '(未填模型名)'）。 */
  unknown: string[];
  /** 链上表里没有、按默认百万算的那几家（2026-09-20 起）——要如实报出来，哪家实际没这么大就去填窗口。 */
  assumed: string[];
}

/**
 * 整条回退链能安全用的窗口。
 *
 * 为什么要看整条链（这是本卡最容易踩的一条铁律 0 陷阱）：引擎 `_run_one` 对回退链上**每一家**复用同一份
 * system_text（知识/技能/记忆都在里面），而三条压缩只裁 messages、从不裁 system。若按首选那家的 1M 窗口
 * 装配出超长上下文，回退到 128k 那家时必然上下文溢出 4xx，链上每一家同样炸 →
 * 「首选挂了还能换家答」这个既有能力当场报废。
 *
 * ★链上只要有**一家认不出窗口**，整条链一律回 0（C16 复核·发现 4 实测改）。
 *   改动前是「认不出的那家不参与取最小」——于是 `[glm-5, 某个自建 8k 模型]` 得 1,000,000，
 *   知识按 1M 装、总预算按 1M 算，换到那家 8k 模型时必炸，正好落进本函数要防的那个坑。
 *   表里没有的家不是少数（yi / minimax / ernie / hunyuan / spark / baichuan / 自建模型名…），
 *   而「认不出」按定义是列不完的，所以判据反过来写：**拿不出证据说明整条链都放得下，就按不知道处理**。
 *   回 0 不弱化任何能力——两个消费方（knowledgeTopN / contextBudgetFor）拿到 0 就是**今天的现值**
 *   （单库 4 条 / 聚合 6 条 / 总预算 40 万字符），与 C16 之前逐字节一致。
 */
export function chainContextWindowDetail(providers: unknown): ChainWindow {
  if (!Array.isArray(providers) || !providers.length) return { window: 0, unknown: [], assumed: [] };
  let min = 0;
  const unknown: string[] = [];
  const assumed: string[] = [];
  for (const p of providers) {
    const w = resolveContextWindow(p as ContextWindowSource);
    const name = p && typeof p === 'object' ? (p as { model?: unknown }).model : undefined;
    const label = typeof name === 'string' && name ? name : '(未填模型名)';
    if (w > 0) {
      if (min === 0 || w < min) min = w;
      // 没显式填、表里也没有 → 这个数是按默认百万算出来的：照用，但点名报出来
      const explicit = explicitWindow((p as { contextWindow?: unknown }).contextWindow);
      if (explicit.kind === 'none' && guessContextWindowDetail(name).basis === 'default') assumed.push(label);
      continue;
    }
    unknown.push(label);
  }
  return { window: unknown.length ? 0 : min, unknown, assumed };
}

/**
 * 上面那条结论的数字（四个装配点直接用它）。
 * `warn` 给了就顺手把「哪几家认不出」报出去（见 noteUnknownContextWindow：同名本进程只报一次）——
 * 保守取值必须看得见，但不该逼每个调用点多写两行、把本来就长的装配函数再撑长一截。
 */
export function chainContextWindow(providers: unknown, warn?: (msg: string) => void): number {
  const d = chainContextWindowDetail(providers);
  if (warn) noteUnknownContextWindow(d, warn);
  return d.window;
}

/**
 * 把「链上有家认不出、所以整条链按保守值算」这件事**说出来**——同一个模型名本进程只报一次
 * （四个装配点都在热路径上，每轮刷一行日志既吵又没有新信息）。
 * 不在本文件里直接取 logger：这层是纯表 + 纯函数，调用方把自己的 log.info 递进来即可。
 */
const NOTED_UNKNOWN = new Set<string>();
export function noteUnknownContextWindow(d: ChainWindow, warn: (msg: string) => void): void {
  const fresh = d.unknown.filter((m) => !NOTED_UNKNOWN.has(m));
  const freshAssumed = (d.assumed || []).filter((m) => !NOTED_UNKNOWN.has(`assumed:${m}`));
  for (const m of fresh) NOTED_UNKNOWN.add(m);
  for (const m of freshAssumed) NOTED_UNKNOWN.add(`assumed:${m}`);
  try {
    if (fresh.length) {
      warn(`上下文窗口说不清这几家模型：${fresh.join('、')}——本轮整条链按「不知道」处理（知识条数与上下文预算走现值）。`
        + '要吃满大窗增益就在模型里填「上下文窗口」。');
    }
    if (freshAssumed.length) {
      warn(`这几家模型不在已知表里，按默认百万上下文算：${freshAssumed.join('、')}（现在的大模型基本都是百万级）。`
        + '哪家实际没这么大，就在模型里填「上下文窗口」——填了永远照填的算。');
    }
  } catch { /* 报个信而已，绝不连累装配 */ }
}

/** 仅测试用：清空「已报过」的记忆（进程级 memo 会让第二条用例看不到日志）。 */
export function resetUnknownContextWindowNotes(): void {
  NOTED_UNKNOWN.clear();
}
