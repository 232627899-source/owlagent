/**
 * PPT 在线编辑「正在处理」提示要不要弹、弹哪一种（纯函数·零 DOM/pinia·可离线自验）。
 *
 * 用户 2026-07-10：换版式 / 另存为要等好几秒，中间没反应，用户会以为卡死——得让他一眼看到「在忙、不是死机」。
 *
 * 三态决策（**顺序即语义**，从上到下先命中先返回）：
 *  - 'save'   ＝正在另存为新的 PPT（busy）——最优先：另存为期间整个面板都在等这件事，压过一切；
 *  - 'preview'＝换版式 / 加·删·移·复制页 这类**离散点按**触发的「整份重排」正在进行（bigWait 且确有一次重渲在跑或在排队）；
 *  - ''       ＝不弹大遮罩。
 *
 * 【关键分寸·本函数存在的全部理由】**连续打字改文字绝不弹大遮罩**。
 * 打字也会置 previewPending（要重渲预览），但它不是「点一下→等整份重排」那种最像卡死的动作；
 * 若光凭 previewPending 就弹大遮罩，会变成「每敲一个字预览就被盖住、还把『已等待 N 秒』越数越吓人」。
 * 所以只有 **bigWait**（仅由离散动作置起）时才返回 'preview'；光有 previewPending（打字）一律返回 ''——
 * 打字仍即改即见、只用顶部一颗小圆点轻提示。
 *
 * previewing 与 previewPending 任一为真都认「确有一次重渲在进行 / 在 600ms 防抖里排队」——
 * 好让提示从**点下那一刻**就在（把最像卡死的防抖空窗也盖住），一旦这一轮重渲真正结束（两者都归假）即自动收掉。
 */
export type PptWaitKind = '' | 'save' | 'preview';

export interface PptWaitState {
  /** 正在另存为新的 PPT（另存为按钮点下到出结果） */
  busy: boolean;
  /** 本次重渲是「离散点按」触发的（换版式 / 加删移复制页 / 切模式 / 撤销）——只有它才弹正中大遮罩 */
  bigWait: boolean;
  /** 从编辑动作那一刻起就为真、直到这一轮预览重渲完成（含 600ms 防抖空窗） */
  previewPending: boolean;
  /** 预览重渲的后端请求正在飞行中 */
  previewing: boolean;
}

export function pptWaitKind(s: PptWaitState): PptWaitKind {
  if (s.busy) return 'save';
  if (s.bigWait && (s.previewPending || s.previewing)) return 'preview';
  return '';
}
