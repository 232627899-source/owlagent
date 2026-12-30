/**
 * PPT 在线编辑「撤销 / 重做」的纯栈转移（零 DOM/pinia·可离线自验）。
 *
 * 用户「继续优化 PPT·在线编辑」：编辑器早有「返回上一步」(撤销)，但撤多了一步却没法「重做」找回——这是撤销/重做这对
 * 标准动作里缺的另一半。这里把两条栈（past＝可回退的旧快照、future＝被撤销掉、可重做回去的快照）的进出算术抽成纯函数逐条钉死，
 * 面板只管「拿这几个函数换栈 + 回放算出来的那份快照」。快照本身是不透明字符串（面板那边 JSON.stringify 出来的编辑态），本模块不解读。
 *
 * 标准语义铁律（都由门禁真跑钉死）：
 *   ① 撤销＝从 past 顶弹出一份成为当前，**当前正离开的这份压进 future**（好让重做原路返回）。past 空＝无可撤销、返回 null。
 *   ② 重做＝从 future 顶弹出一份成为当前，**当前正离开的这份压回 past**（好让再撤销一次）。future 空＝无可重做、返回 null。
 *   ③ 一有「新改动落定」就把旧基线压进 past、并**清空 future**——另走一条路后，原来的重做链就作废了（绝不让重做跳回已分叉的旧未来）。
 *   ④ past 有容量上限（防超长编辑无限积累），压栈时从**最旧**端裁掉溢出的。
 * 三个函数都返回**新数组**（绝不就地改传入的栈），便于面板用 ref 直接替换、触发响应式且不留副作用。
 */

/** 撤销/重做各算一步的结果：换过的两条栈 + 要回放到界面的那份快照。 */
export interface StackStep {
  /** 操作后的 past 栈（新数组）。 */
  past: string[];
  /** 操作后的 future 栈（新数组）。 */
  future: string[];
  /** 要回放到编辑态的那份快照（撤销＝past 顶、重做＝future 顶）。 */
  applied: string;
}

/**
 * 一次「新改动落定」：把旧基线 prevCommitted 压进 past、清空 future（铁律③）、并按容量上限从最旧端裁掉溢出（铁律④）。
 * 返回新的 past（future 由调用方一并清空——语义上二者同属这一步，函数只算 past 这条）。
 * @param cap past 栈最多留多少份（含本次压入后）。cap<=0 视作至少留 1（不至于压完即空）。
 */
export function pushCommit(past: readonly string[], prevCommitted: string, cap: number): string[] {
  const np = past.concat(prevCommitted);
  const limit = Math.max(1, Math.floor(cap));
  while (np.length > limit) np.shift(); // 超出上限：从最旧端（栈底）丢
  return np;
}

/**
 * 撤销一步（铁律①）：past 空＝返回 null（无可撤销）。否则弹出 past 顶当作要回放的 applied，
 * 把「当前正离开的这份」leaving 压进 future（好让重做原路返回）。
 * @param leaving 当前界面上、这一步正要离开的快照（撤销后能靠重做回到它）。
 */
export function popUndo(past: readonly string[], future: readonly string[], leaving: string): StackStep | null {
  if (!past.length) return null;
  const np = past.slice();
  const applied = np.pop() as string;
  return { past: np, future: future.concat(leaving), applied };
}

/**
 * 重做一步（铁律②）：future 空＝返回 null（无可重做）。否则弹出 future 顶当作要回放的 applied，
 * 把「当前正离开的这份」leaving 压回 past（好让再撤销一次）。
 * @param leaving 当前界面上、这一步正要离开的快照（重做后能靠撤销回到它）。
 */
export function popRedo(past: readonly string[], future: readonly string[], leaving: string): StackStep | null {
  if (!future.length) return null;
  const nf = future.slice();
  const applied = nf.pop() as string;
  return { past: past.concat(leaving), future: nf, applied };
}
