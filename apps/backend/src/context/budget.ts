/**
 * 全局上下文预算仲裁（开发文档第六章·预算一 / 需求文档第六章·P0「骨架」）
 * ---------------------------------------------------------------------------
 * 目标：把「记忆 / 知识 / 技能 / 人设 / 历史」各子系统**已渲染好**的注入块，按统一优先级
 *   （人设 > 当轮相关技能 > 相关知识 > 相关记忆 > 历史）在一个**总预算**内统一取舍，替代
 *   「各自封顶后简单拼接、叠加起来整体过长」（开发文档 §2.1 结论②：三者各自算好按层拼接、
 *   引擎侧没有全局预算仲裁——这是本文件要补的地基）。
 *
 * 通道无关（DRY 收口，开发文档第七/十三章）：网页端(chat/routes.ts)、官方网关(gateway-reply.ts)、
 *   个人微信(wechat-gateway.ts) 共用**同一处** arbitrateContextBudget，杜绝两套实现再次漂移。
 *
 * P0 定位＝「骨架」，三条硬约束：
 *   ① 默认预算 DEFAULT_CONTEXT_BUDGET_CHARS 定得**足够宽松**（远超各子系统封顶后的现实叠加量），
 *      正常对话一律 passthrough——各块**原样返回、逐字节零回归**（需求文档第九章「老用户零回归」硬约束）。
 *   ② 仅当各块**叠加**真的超出总预算（极端长场景）才裁剪：从**最低优先级**（历史→记忆→知识→技能）
 *      依次让位；**恒注入项（人设/身份/协议、用户画像）永不裁剪**（开发文档第六章优先级表）。
 *   ③ 任何异常 → 原样返回全部候选（绝不成为新的单点故障，开发文档第六章「实现注意」/第十三章「失败兜底」）。
 *
 * 显示即注入（铁律）：P0 默认宽松 → 生产环境不裁剪 → 来源标注与真注入仍逐字节一致。真正「收紧预算 +
 *   候选级相关度取舍 + 来源随之重挂」在 P2（技能二超大专属库渐进披露 / 知识三知识纳入预算）落地，
 *   那时预算才在生产环境真正咬合。此处如实标注：当前为**非干预骨架**，绝不假装已在生产收紧。
 */

/** 五级优先级（开发文档第六章优先级表）。数字越小＝优先级越高＝越先保障、越晚让位。 */
export type BudgetTier = 'persona' | 'skills' | 'knowledge' | 'memory' | 'history';

/** 优先级排位：人设最高（且恒注入），历史最低（预算紧张最先让位）。 */
const TIER_RANK: Record<BudgetTier, number> = {
  persona: 0, // 人设 / 身份 / 协议（稳定层）——恒注入，不参与裁剪
  skills: 1, // 当轮强相关技能——优先保障（超预算的细粒度三段式降级由技能子系统在 P2 承接）
  knowledge: 2, // 当轮相关知识——中高
  memory: 3, // 当轮相关记忆 + 画像——中（画像恒注入的细分在 P1 记忆重构时承接）
  history: 4, // 历史 / 附带状态——低，最先让位
};

/**
 * 各子系统缺省相对相关度（归一到 0..1，同一量纲跨子系统可比，开发文档第六章「相关度可比」）。
 * 候选可用 relevance 覆盖；**P0 骨架按 tier 优先级裁剪，不依赖 relevance 改变裁剪顺序**——
 * relevance 字段是为 P2「候选级取舍」预留的入参，此处只作同优先级内的次级排序。
 */
const TIER_DEFAULT_RELEVANCE: Record<BudgetTier, number> = {
  persona: 1,
  skills: 0.8,
  knowledge: 0.6,
  memory: 0.4,
  history: 0.2,
};

/** 一个子系统产出的候选块（已由该子系统按现状封顶后渲染成文本）。 */
export interface BudgetCandidate {
  tier: BudgetTier;
  /** 已渲染的注入块文本（可能为空串）。 */
  text: string;
  /** 恒注入·不参与裁剪（人设/身份/协议、用户画像）。 */
  pinned?: boolean;
  /**
   * T121·档内恒注入前缀：这一档文本**开头这一段**永不裁剪（其余部分照常按优先级让位）。
   * 与整档 pinned 的区别：pinned 让整档挤占预算、极端超长时可能把技能/知识全挤掉；pinnedText 只保住这一小段。
   * 契约：pinnedText + text === 该档原始整块（passthrough 时逐字节还原，零回归）。
   */
  pinnedText?: string;
  /** 相关度（可选·0..1）；缺省取 tier 默认。P2 候选级取舍用，P0 不改裁剪顺序。 */
  relevance?: number;
}

/** 单个 tier 的仲裁结果（审计明细）。 */
export interface BudgetTierResult {
  tier: BudgetTier;
  text: string; // 仲裁后（可能被截断/清空）的文本
  originalChars: number;
  keptChars: number;
  trimmed: boolean; // 是否被截断（保留了部分）
  dropped: boolean; // 是否被整块丢弃（原本非空却一字未留）
}

/** 仲裁产物。调用方按**原有拼接逻辑**用 byTier 重组，passthrough 时逐字节等同现状。 */
export interface BudgetOutcome {
  /** 每个 tier 仲裁后的文本（缺省空串）。 */
  byTier: Record<BudgetTier, string>;
  /** 审计明细（每个传入候选一条）。 */
  results: BudgetTierResult[];
  /** 仲裁后总字符数。 */
  totalChars: number;
  /** 本次采用的总预算。 */
  budget: number;
  /** 仲裁后是否在预算内（正常应恒 true）。 */
  withinBudget: boolean;
  /** 是否发生了实际裁剪（false＝passthrough·逐字节零回归）。 */
  arbitrated: boolean;
}

/**
 * 默认总预算（字符）：定得远超各子系统封顶后的现实叠加量——技能自动块 SKILL_INJECT_BUDGET=16000
 *   + 记忆 ~16000 + 知识 + 人设 + 历史，且给单条超大专属库技能（最多 20 万字·100% 全量注入）留足空间。
 *   ≈ 40 万字符 ≈ 20 万+ token，已超绝大多数模型上下文窗口，此值只作**极端病态叠加**的安全上限，
 *   正常对话一律 passthrough。P2 收紧预算 + 候选级取舍时再下调此值 / 按模型上下文窗口动态设定。
 */
export const DEFAULT_CONTEXT_BUDGET_CHARS = 400000;

/**
 * 病态叠加的**绝对天花板**（字符）。这不是能力上限，是护栏：
 * 上面那段说得很清楚，40 万是「极端病态叠加的安全上限」；C16 把预算改成按窗口现算之后，
 * 用户在模型面板里能把 contextWindow 填到 1000 万（models/routes.ts 的入参上限），
 * 按窗口现算就是几百万字符——一份几 MB 的 payload 要 JSON 序列化、要过进程管道，
 * 前端首响与内存都会出事，而「把小窗模型的窗口填大」这种配置失误也没有任何东西兜着。
 * 所以护栏本身留着，只是从 40 万抬到 200 万。
 * ★如实说清（C16 复核·发现 8）：**抬这个数今天不改变任何一次真实装配的结果**——
 *   本文件是「非干预骨架」，各子系统封顶后的现实叠加量远在 40 万之下，正常对话一律 passthrough。
 *   它只在「真到预算咬合的那天」才起作用，别把它当成一项用户此刻能感觉到的改动。
 * 要再抬随时可以，但请在这里写清理由——别把它当成可以随手删掉的东西。
 */
export const MAX_CONTEXT_BUDGET_CHARS = 2000000;

/**
 * 本层（system 侧注入：人设/技能/知识/记忆/附带状态）在整扇窗口里占的份额。
 *
 * 为什么是 0.25 而不是 0.6（C16 复核·发现 8 实测）：引擎 configure_limits 给 **messages** 的压缩触发阈值
 * 本身就是窗口的 60%（`soft = 窗口×2×0.6` 字符），而三条压缩**从不裁 system**。
 * 若这一层也按 60% 算，1M 窗口下就是 system 1.2M 字符 + messages 触发阈值 1.2M 字符 ＝ 窗口的 120%，
 * 两边各自"合规"、加起来必然溢出——这个交叉点是 C16 新引入的（改动前是固定 40 万＝1M 窗口的 20%，20%+60%=80%）。
 * 0.25 取引擎压缩后的**保留**比例（`keep = 窗口×2×0.25`）：system 25% + messages 触发阈值 60% ＝ 85%，
 * 留 15% 给输出与协议开销。
 * ★这个 85% 的算式**只在预算真按窗口现算的那一段成立**，也就是窗口 ≥ 800k 之后（C16 第二轮复核·实测补前提）：
 *   在那之下 contextBudgetFor 走的是 40 万字符的**地板**，与份额无关——
 *   实测窗口 200k 时预算 40 万 ＝ 窗口字符数（20 万×2）的 **100%**，叠上引擎 60% ＝ 160%；
 *   窗口 128k 时是 156% + 60%。这个交叉点**不是 C16 引入的**（40 万是改动前就有的常量，
 *   而地板本身是铁律 0 要的：照份额走会让小窗模型比现状更早裁掉用户的资料）。
 *   所以这句话的正确读法是：C16 新引入的「按窗口现算」那一段没有把交叉点推到 100% 以上；
 *   地板段那 100%~156% 是既有现状，knowledge-budget.test.ts 把它显式排除并写了理由。
 * ★这不是「保证不溢出」的证明——真正兜住溢出的仍是引擎压缩与接口报错那两道；
 *   这里只保证 C16 没把**离开地板段之后**的交叉点推到 100% 以上。context-window.test.ts 里有一条真跑引擎
 *   configure_limits 的用例，按当天两边的真实数字核这条不等式。
 */
const SYSTEM_SHARE_OF_WINDOW = 0.25;

/**
 * 按本轮真正要跑的那条链的上下文窗口算总预算（字符）——**只涨不降**。
 *
 * 地板恒为 DEFAULT_CONTEXT_BUDGET_CHARS：小窗模型上算出来会低于 40 万（128k 窗口 ≈ 6.4 万），
 * 照那个数走就等于「现在 passthrough 的对话开始被裁」＝比现状更早裁掉用户的资料，那是弱化能力。
 * 天花板见 MAX_CONTEXT_BUDGET_CHARS。窗口传 0（猜不出/链上有认不出的家）→ 原样回默认值，逐字节零回归。
 *
 * `×2` 是引擎既有的「字符 ≈ token×2」口径（中英混排实测）；份额见 SYSTEM_SHARE_OF_WINDOW。
 */
export function contextBudgetFor(ctxWindow: number): number {
  if (!(ctxWindow > 0)) return DEFAULT_CONTEXT_BUDGET_CHARS;
  const calc = Math.round(ctxWindow * 2 * SYSTEM_SHARE_OF_WINDOW);
  return Math.min(MAX_CONTEXT_BUDGET_CHARS, Math.max(DEFAULT_CONTEXT_BUDGET_CHARS, calc));
}

/** 被预算截断时在末尾追加，便于模型与审计识别「此处因预算截断」。 */
const TRUNCATE_MARK = '\n…（内容因上下文预算已截断）';

/** 尽量在换行/句读边界收口截断，不打散一句话；回退不超过 200 字，给截断标记留位。 */
function truncateToBudget(text: string, room: number): string {
  if (room <= 0) return '';
  if (room <= TRUNCATE_MARK.length) return text.slice(0, room); // 空间极小：硬截、不加标记
  const hardCap = room - TRUNCATE_MARK.length;
  let cut = text.slice(0, hardCap);
  const boundary = Math.max(
    cut.lastIndexOf('\n'),
    cut.lastIndexOf('。'),
    cut.lastIndexOf('；'),
    cut.lastIndexOf('！'),
    cut.lastIndexOf('？'),
  );
  if (boundary > 0 && boundary >= hardCap - 200) cut = cut.slice(0, boundary + 1);
  return cut + TRUNCATE_MARK;
}

const emptyByTier = (): Record<BudgetTier, string> => ({
  persona: '',
  skills: '',
  knowledge: '',
  memory: '',
  history: '',
});

/**
 * 仲裁后重组引擎 memory 字段（阶段2·§10.3「不把知识并入记忆层」落地后的配套）：引擎无独立 knowledge/history 入参，
 *   各通道把仲裁后的「记忆 + 知识 + 附带状态」三档按**原有次序**（记忆→知识→附带状态）重组回一个 memory 字段——
 *   passthrough 时逐字节等同旧复合块（memoryWithKb/…Block 拼接顺序不变·零回归）；极端超长仲裁时才体现独立优先级
 *   （知识档优先于记忆档保留、附带状态最先让位）。五路通道共用本函数（同一逻辑只留一处）。
 */
/**
 * T121·交付口径注入段的段首标记（记忆档内的恒注入段）。**唯一真源**：
 *   写端＝memory/store.ts assembleBlock（把交付口径类偏好排在块首、以本标记起头）；
 *   读端＝下面的 splitPinnedMemoryBlock（预算仲裁据此切出永不裁的那一段）。
 * 放在本文件（纯函数无依赖）而不是 store.ts，是为了让 memory → context 单向依赖、绝不成环。
 */
export const DELIVERY_PIN_HEADING = '【交付口径·必须遵守】';

/**
 * 把记忆块切成「恒注入段 + 可裁段」。契约：返回的 pinned + rest **逐字节等于**入参（拼回去一字不差）。
 * 没有交付口径段（存量用户的常态）→ pinned='' 、rest=整块 → 与升级前逐字节等同（零回归）。
 */
export function splitPinnedMemoryBlock(block: string): { pinned: string; rest: string } {
  const b = block || '';
  if (!b.startsWith(DELIVERY_PIN_HEADING)) return { pinned: '', rest: b };
  const i = b.indexOf('\n\n');
  if (i < 0) return { pinned: b, rest: '' };
  return { pinned: b.slice(0, i + 2), rest: b.slice(i + 2) };
}

/**
 * T121·四路（网页/通道/定时/接口）装配记忆候选的**唯一入口**：交付口径段进档内恒注入、其余照常可裁。
 * 四处调用点各改一行即可，杜绝「改一处漏三处」。
 */
export function memoryCandidate(memoryBlock: string | undefined): BudgetCandidate {
  const { pinned, rest } = splitPinnedMemoryBlock(memoryBlock || '');
  return pinned ? { tier: 'memory', text: rest, pinnedText: pinned } : { tier: 'memory', text: rest };
}

export function recombineMemoryTiers(byTier: Record<BudgetTier, string>): string {
  return [byTier.memory, byTier.knowledge, byTier.history].filter(Boolean).join('\n\n');
}

/**
 * 全局上下文预算仲裁（纯函数·通道无关）。
 *
 * @param candidates 各子系统的候选块（约定：每个 tier 至多一条；同 tier 多条则后者覆盖前者）。
 * @param budget 总预算（字符）；缺省 DEFAULT_CONTEXT_BUDGET_CHARS（宽松→passthrough）。
 * @returns byTier 重组文本 + 审计明细；**任何异常都原样返回候选、绝不抛**（不成新单点故障）。
 */
export function arbitrateContextBudget(
  candidates: BudgetCandidate[],
  budget: number = DEFAULT_CONTEXT_BUDGET_CHARS,
): BudgetOutcome {
  try {
    const items = (candidates || [])
      .filter((c): c is BudgetCandidate => !!c && typeof c.tier === 'string' && c.tier in TIER_RANK)
      .map((c) => ({
        tier: c.tier,
        text: typeof c.text === 'string' ? c.text : '',
        pinnedText: typeof c.pinnedText === 'string' ? c.pinnedText : '', // T121·档内恒注入前缀（缺省空串＝退化成旧式候选）
        pinned: !!c.pinned,
        relevance: typeof c.relevance === 'number' ? c.relevance : TIER_DEFAULT_RELEVANCE[c.tier],
      }));
    const totalRaw = items.reduce((n, it) => n + it.pinnedText.length + it.text.length, 0);
    const byTier = emptyByTier();

    // —— 快速路径：总量已在预算内 → 逐字节 passthrough（零回归）。生产环境的常态。
    if (totalRaw <= budget) {
      for (const it of items) byTier[it.tier] = it.pinnedText + it.text;
      const results = items.map<BudgetTierResult>((it) => ({
        tier: it.tier,
        text: it.pinnedText + it.text,
        originalChars: it.pinnedText.length + it.text.length,
        keptChars: it.pinnedText.length + it.text.length,
        trimmed: false,
        dropped: false,
      }));
      return { byTier, results, totalChars: totalRaw, budget, withinBudget: true, arbitrated: false };
    }

    // —— 预算不足：先无条件放入恒注入项（不占「可裁剪」名额但计入已用量），
    //    再把可裁剪项按优先级从高到低塞进剩余预算，装不下就截断、再装不下就整块让位。
    const results: BudgetTierResult[] = [];
    let used = 0;
    const pinnedItems = items.filter((it) => it.pinned);
    const flexItems = items
      .filter((it) => !it.pinned)
      .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.relevance - a.relevance);

    for (const it of pinnedItems) {
      const whole = it.pinnedText + it.text;
      byTier[it.tier] = whole; // 恒注入·永不裁剪
      used += whole.length;
      results.push({ tier: it.tier, text: whole, originalChars: whole.length, keptChars: whole.length, trimmed: false, dropped: false });
    }
    for (const it of flexItems) {
      // T121：档内恒注入前缀（交付口径段）先无条件落位并记账——它永不裁；剩下的才是可裁部分。
      byTier[it.tier] = it.pinnedText;
      used += it.pinnedText.length;
      const room = budget - used;
      const orig = it.pinnedText.length + it.text.length;
      if (it.text.length === 0) {
        results.push({ tier: it.tier, text: it.pinnedText, originalChars: orig, keptChars: it.pinnedText.length, trimmed: false, dropped: false });
        continue;
      }
      if (room <= 0) {
        // 可裁部分整块让位（恒注入前缀保留）
        results.push({ tier: it.tier, text: it.pinnedText, originalChars: orig, keptChars: it.pinnedText.length, trimmed: false, dropped: true });
      } else if (it.text.length <= room) {
        byTier[it.tier] = it.pinnedText + it.text;
        used += it.text.length;
        results.push({ tier: it.tier, text: byTier[it.tier], originalChars: orig, keptChars: byTier[it.tier].length, trimmed: false, dropped: false });
      } else {
        const kept = truncateToBudget(it.text, room);
        byTier[it.tier] = it.pinnedText + kept;
        used += kept.length;
        results.push({ tier: it.tier, text: byTier[it.tier], originalChars: orig, keptChars: byTier[it.tier].length, trimmed: true, dropped: false });
      }
    }
    const totalChars = Object.values(byTier).reduce((n, t) => n + t.length, 0);
    return { byTier, results, totalChars, budget, withinBudget: totalChars <= budget, arbitrated: true };
  } catch {
    // 兜底：任何异常都原样返回候选（退回各子系统现状独立封顶后的拼接·绝不连累主对话）。
    const byTier = emptyByTier();
    try {
      for (const c of candidates || [])
        if (c && typeof c.text === 'string' && c.tier in TIER_RANK)
          byTier[c.tier] = (typeof c.pinnedText === 'string' ? c.pinnedText : '') + c.text; // T121：兜底也要把恒注入前缀带上
    } catch {
      /* 连兜底重组都异常也不抛 */
    }
    const totalChars = Object.values(byTier).reduce((n, t) => n + t.length, 0);
    return { byTier, results: [], totalChars, budget, withinBudget: true, arbitrated: false };
  }
}
