/**
 * 对话区保留完整消息数组，ChatThread 用 visibleMessageRows 只渲染已展开的一段。
 * 这样用户在第一帧发送、编辑或切换对话时，仍能读到全文和原始下标。
 *
 * applyInTwoChunks 保留给能够接受临时片段的独立展示逻辑。它会在让出主线程后
 * 再交付原数组，因此不能把它的中间结果写进发送、存盘或流式回复使用的会话状态。
 */

/** 这次装载的结局：一次性装完 / 真的分了两段 / 让出期间作废了后半段。 */
export type TwoChunkOutcome = 'one-shot' | 'two-stage' | 'aborted';

/** 只遍历已展开的消息。沿用原对象和完整会话下标，流式更新、右键操作和定位都指向同一条。 */
export function visibleMessageRows<T>(messages: readonly T[], foldFrom: number): { m: T; i: number }[] {
  return messages.slice(foldFrom).map((m, offset) => ({ m, i: foldFrom + offset }));
}

export interface TwoChunkHooks<T> {
  /** 把这一段真装上去（ChatHome 里就是 `messages.value = arr` 并顺手停到底部）。会被调用 1~2 次。 */
  assign: (arr: T[]) => void;
  /** 让出一次主线程；缺省用宏任务。测试可注入可观测的让出点。 */
  yieldOnce?: () => Promise<void>;
  /** 让出回来后这次装载还算不算数（ChatHome 里＝用户没切走、也没重开过）。返回 false 就此打住。 */
  stillValid?: () => boolean;
}

/**
 * 末尾那段从哪个下标起（＝前段有多长）。
 * 返回 0 表示「没有前段可分」——总数不足一窗、或压根没给有效窗口，都按一次性装载走。
 */
export function tailChunkStart(total: number, tailCount: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(tailCount) || tailCount <= 0) return 0; // 没有有效窗口就别分段，免得把整份当「前段」推迟
  return Math.max(0, Math.floor(total) - Math.floor(tailCount));
}

/** 让出一次宏任务（浏览器与 Node 都有 setTimeout，无需分环境）。 */
export function nextMacroTask(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * 两段式装载：先装末尾 `tailCount` 条 → 让出一次主线程 → 再把整份补齐。
 *
 * 第一段是**同步**装上去的（本函数第一个 await 之前），所以调用方即便不 await，
 * 界面也已经拿到了可见的那一屏——这正是「点开立刻出来」那一下。
 */
export async function applyInTwoChunks<T>(
  all: T[],
  tailCount: number,
  hooks: TwoChunkHooks<T>,
): Promise<TwoChunkOutcome> {
  const list = Array.isArray(all) ? all : [];
  const cut = tailChunkStart(list.length, tailCount);
  if (cut <= 0) {
    hooks.assign(list); // 短对话：与改造前逐字一致（同一份数组、同一次赋值）
    return 'one-shot';
  }
  hooks.assign(list.slice(cut)); // 第一段＝睁眼就能看见的末尾一屏
  await (hooks.yieldOnce ? hooks.yieldOnce() : nextMacroTask());
  if (hooks.stillValid && !hooks.stillValid()) return 'aborted'; // 这条已经不是眼前这条了 → 绝不把旧内容盖回去
  hooks.assign(list); // 第二段：整份原数组本身（元素同一批对象、顺序原样）
  return 'two-stage';
}
