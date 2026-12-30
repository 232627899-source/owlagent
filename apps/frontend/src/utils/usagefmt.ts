import { ui as uiText } from '../i18n/ui.js';
/**
 * 用量台账的展示口径（C16）——**唯一真源**，月报导出与用户分析详情页共用这一处。
 *
 * 命门沿用 T146：拿不到真 token 的调用一个 token 都不编。
 *
 * 「缓存命中率」这个比值按**正向前提**给（下面 cacheHitRate 里逐条写着）：三条前提**全部**拿得出证据才出数，
 * 任何一条给不出就回 `—`。写成正向前提，而不是「把我想得到的假情形列一遍再特判」——上一轮的教训正在这里：
 * 当时列了「分母为 0」「这行含估算调用」两种，漏掉的第三种（两家协议对同一件事的记法不同、混进同一个分母）
 * 照样渲染出一个看着像事实的百分比：实测同为 80% 的真命中，OpenAI 兼容口那一路显示 44.4%。
 * 这类漏洞按定义是列不完的，所以判据反过来写：**证明不了就不显示**。
 *
 * ★这条「证明不了就不显示」有多大，要说实话（C16 第二轮复核实测，别再高估它）：
 *   `cacheUnknownCalls === 0` 这一列**只**证明「命中量与输入量不重叠」这一件事，
 *   它**证明不了分母的项数是对的**——上一轮分母漏掉「建缓存多付的输入量」，这一列照样是 0，
 *   于是照样渲染出一个看着像事实的 97.6%。所以「分母是哪几项」不能靠这道正向前提兜着，
 *   只能靠 totalInputTok 那一处真源 + 跨端真跑的闸（前端 usagefmt.test.ts、后端 usage-store.test.ts
 *   那条真起引擎的用例，两边都拿 write>0 的真样本量）。
 *
 * 与后端的接口约定（口径不明这件事**必须由数据自己说清**）：
 *   · `cacheUnknownCalls` 是后端 aggregateTokens 恒出的一列＝「带着命中量却说不清口径的调用次数」；
 *   · 这一列**没送过来**同样算「证明不了」——少送一列就悄悄恢复出比值，那就等于把闸的输入集改小了。
 */

/** 一行台账里与展示有关的那几列（后端 aggregateTokens 的形状；缺列一律按「没有」处理）。 */
export interface UsageTokRow {
  inTok?: number;
  outTok?: number;
  cachedTok?: number;
  cacheWriteTok?: number;
  reasoningTok?: number;
  modelCalls?: number;
  tokRealCalls?: number;
  /**
   * C16 复核补：这一行里「带着缓存命中量、却说不清口径」的调用次数（后端 aggregateTokens 恒出这一列）。
   * 0＝这一行的命中量与输入量确实是同一把尺量的；>0 或**这一列压根没送来** → 命中率证明不了，显示 `—`。
   */
  cacheUnknownCalls?: number;
  /** 后端 /report 直接给的标注；没给就按 modelCalls / tokRealCalls 现算（见 isEstimatedRow）。 */
  estimated?: boolean;
}

/** 这一行是不是含「没拿到真 token」的调用。后端给了标注就用它，没给就按两个计数现算——同一把尺。 */
export function isEstimatedRow(x: UsageTokRow): boolean {
  if (typeof x.estimated === 'boolean') return x.estimated;
  return (x.tokRealCalls || 0) < (x.modelCalls || 0);
}

/**
 * 这一行的缓存口径**能不能被证明**：要求数据自己报了「口径不明的调用数」且为 0。
 * 缺这一列＝拿不出证据（不是「默认没问题」）——判据是**证据在不在**，不是「我有没有想到这种坏情形」。
 */
export function cacheCaliberKnown(x: UsageTokRow): boolean {
  return typeof x.cacheUnknownCalls === 'number' && x.cacheUnknownCalls === 0;
}

/**
 * 缓存命中率＝命中 ÷ **本次总输入量**。
 *
 * 分母是**三项之和**：命中（cachedTok）+ 没走缓存的输入（inTok）+ 为建缓存多付的输入（cacheWriteTok）。
 * 这不是选择，是照抄引擎写在协议出口的归一契约（engine/owlagent_engine/agentusage.py `_split_cached_from_input`）：
 * 那三项**互不重叠**，总输入量恒＝三者之和。少算一项，比例就必然被抬高。
 * ★为什么这条曾经错了整整一轮（C16 第二轮复核实测）：分母原先写成「命中 + 没走缓存的输入」，
 *   而「建缓存多付的那一截」同样是这次真发上去、真按输入价计费、**没有走缓存**的量。
 *   真事一件——本次总输入 10,000、其中 8,000 从缓存读回（真命中 80%）——旧分母下：
 *     · anthropic 记法（input 200 / cache_read 8000 / cache_creation 1800）→ 渲染 97.6%
 *     · openai 记法（prompt 10000 / cached 8000，出口折成 input 2000 / cached 8000）→ 渲染 80%
 *     · 两行混进合计 → 87.9%，哪一家都不是。
 *   而 cache_creation 只有 anthropic 协议会报、提示缓存断点也只打在那条通道上，所以「被抬高」
 *   恰恰是这项功能**唯一真正生效的那条通道上的常态**，不是极端情形。
 *
 * 三条**正向前提**全满足才出数，否则一律 `—`（绝不用 0% 或一个看着像真的百分比冒充）：
 *   ① 口径可证：这一行报了「口径不明的调用数」且为 0（见 cacheCaliberKnown）；
 *   ② 这一行的每一次调用都拿到了上游真 token（含估算行时，命中数与输入量各自只覆盖一部分调用）；
 *   ③ 分母非 0（压根没有可比的输入量）。
 */
export function cacheHitRate(x: UsageTokRow): string {
  if (!cacheCaliberKnown(x)) return '—';
  if (isEstimatedRow(x)) return '—';
  const denom = totalInputTok(x);
  if (!denom) return '—';
  return `${Math.round(((x.cachedTok || 0) / denom) * 1000) / 10}%`;
}

/**
 * 本次**总输入量**＝命中 + 没走缓存的输入 + 为建缓存多付的输入（引擎归一契约：三项互不重叠）。
 * 单独出一支函数，是为了让「命中率的分母」这件事**只有一处真源**：谁要再算一次比值、
 * 或者报表要多出一列「总输入」，都从这里取，绝不各写一份各漏一项（漏一项就是上一轮那个 97.6%）。
 */
export function totalInputTok(x: UsageTokRow): number {
  return (x.cachedTok || 0) + (x.inTok || 0) + (x.cacheWriteTok || 0);
}

/** 后端 /report 的 `cacheHit` 段原样（read＝命中、write＝建缓存多付、in＝没走缓存的输入）。 */
export interface CacheHitPayload {
  read?: number;
  write?: number;
  in?: number;
  unknownCalls?: number;
}

/**
 * 把后端 `cacheHit` 那一段折成一行台账——**这一处折法只此一份**。
 *
 * 为什么要有这个函数（C16 第二轮复核的第二处伤）：月报的「缓存账」页原先在调用点手搭那一行，
 * 手搭时漏掉了 `write` 这一桶 → 同一页上明明列着「命中 / 建缓存多付 / 未走缓存」三个数，
 * 算出来的百分比却只用了其中两个，自己跟自己打架。折法收进这里之后，调用点想漏也没得漏。
 */
export function rowFromCacheHit(ch: CacheHitPayload | undefined | null, estimated?: boolean): UsageTokRow {
  const c = ch || {};
  return { cachedTok: c.read, inTok: c.in, cacheWriteTok: c.write, cacheUnknownCalls: c.unknownCalls, estimated };
}

/** 口径说明（悬停可见）：这一行的几次调用里有几次拿到了上游真 token，以及命中率为什么不给数。 */
export function tokenScopeNote(x: UsageTokRow): string {
  const calls = x.modelCalls || 0;
  const real = x.tokRealCalls || 0;
  const head = uiText('{0} 次模型调用中 {1} 次拿到上游真 token；', [calls, real]);
  if (isEstimatedRow(x)) return head + uiText('含未返回 token 的调用，命中率不可当事实用，故显示 —');
  if (!cacheCaliberKnown(x)) {
    const n = x.cacheUnknownCalls;
    return head + (typeof n === 'number'
      ? uiText('其中 {0} 次的缓存计数来自旧口径（命中量与输入量不是同一把尺量的），故命中率显示 —', [n])
      : uiText('这一行没报缓存口径，证明不了命中率是真的，故显示 —'));
  }
  return head + uiText('本行全是真 token');
}
