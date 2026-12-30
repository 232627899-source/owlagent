/**
 * 流式正文「攒一帧再刷」合并器（08 篇性能·流式渲染热路径）。
 *
 * 背景：消息列表模板里正在写的那条 `v-html="renderMarkdownCached(m.content)"`，每来一个 token 就 `content += tk`
 * 触发重渲染、把**已累积的整段全文重新解析一遍**。短回复无所谓，但十万字长报告流式时这是 O(n²)——越写越卡。
 * （renderMarkdownCached 的 LRU 只救得了「没变的旧消息」，救不了「正在变的这条」本身。）
 *
 * 本合并器把陆续到达的 token 先**攒起来**，最多每一帧（requestAnimationFrame）才把攒下的一次性写进 content：
 *   · 慢速流（token 比帧还慢）→ 每个 token 各占一帧，逐字仍逐字，打字手感零损失；
 *   · 快速长输出（token 比帧快得多）→ 一帧内的多个 token 合并成一次写入，把「每 token 一次解析」降到「每帧一次」，不再卡。
 *
 * 关键安全点（这条流式主链路有过「串到别的对话」的历史坑，故格外讲究）：
 *   ① **per-message 实例、绝不共享模块级状态**：每条流各 new 一个，apply 闭包只写自己那条消息 → 天然不会把 A 的字串到 B；
 *   ② **收尾必 flush，绝不丢字**：正常结束 / 出错 / 用户停止三种收尾都会经过上层 `finally → onDone`，在那里（以及 onError
 *      追加错误提示之前）调一次 `flush()`，把最后攒着的不到一帧的 token 立刻写出——绝不让结尾丢掉几个字、也保证错误提示
 *      永远排在正文之后而不会插队到中间。
 *
 * 纯逻辑（攒/刷/不丢/顺序）与调度器解耦：默认用 rAF，但 schedule/cancel 可注入，便于单测真跑校验（而非测副本）。
 */
type ScheduleFn = (cb: () => void) => number;
type CancelFn = (handle: number) => void;

const defaultSchedule: ScheduleFn = (cb) =>
  typeof requestAnimationFrame !== 'undefined'
    ? requestAnimationFrame(cb)
    : (setTimeout(cb, 16) as unknown as number);
const defaultCancel: CancelFn = (h) => {
  if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(h);
  else clearTimeout(h);
};

export class StreamingTextBuffer {
  private pending = '';
  private handle: number | null = null;

  constructor(
    private readonly apply: (text: string) => void,
    private readonly schedule: ScheduleFn = defaultSchedule,
    private readonly cancel: CancelFn = defaultCancel,
  ) {}

  /** 收到一段增量：攒进缓冲，并保证「这一帧结束前会被刷出去一次」（已排程则复用同一帧、不重复排）。 */
  push(tk: string): void {
    if (!tk) return;
    this.pending += tk;
    if (this.handle === null) {
      this.handle = this.schedule(() => {
        this.handle = null;
        this.emit();
      });
    }
  }

  /** 立刻把攒着的全部写出（收尾 onDone / 出错 onError·追加错误前必调）：取消待执行的那一帧，同步刷净，绝不丢字。 */
  flush(): void {
    if (this.handle !== null) {
      this.cancel(this.handle);
      this.handle = null;
    }
    this.emit();
  }

  /** 丢弃攒着未刷的增量并取消待刷帧（Z-01·快通道升级重跑：作废已发出的半截话术）。
   *  只清「还没写进正文」的缓冲；已写进消息的由调用方自己重置 content。 */
  clear(): void {
    if (this.handle !== null) {
      this.cancel(this.handle);
      this.handle = null;
    }
    this.pending = '';
  }

  private emit(): void {
    if (!this.pending) return;
    const text = this.pending;
    this.pending = ''; // 先清再 apply：apply 内若再触发 push 也不会把这批重复写出
    this.apply(text);
  }
}
