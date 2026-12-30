/**
 * 回复反馈的状态迁移（2026-10-19 从 ChatHome.setFeedback 抽出）：纯函数，把「再点一次＝撤销」「原因只跟踩走」两条规矩钉住。
 *
 * 规矩来源（13 篇五·显式反馈）：
 *   · 同一条再点同一个评价 → 撤销（feedback 清空），不是重复点赞；
 *   · 从「踩」切到「赞」→ **原因不带过去**（赞不展示原因）；
 *   · 从「赞」切到「踩」→ 原有原因保留（用户之前写的字不能因为切一下就没）；
 *   · 时间戳每次落定都更新（用于排序与排查）。
 */
export interface FeedbackState {
  rating: 'up' | 'down';
  reason?: string;
  at: number;
}

/** 算出点一次之后的新状态；返回 undefined＝撤销。 */
export function nextFeedback(
  current: FeedbackState | undefined,
  rating: 'up' | 'down',
  now: number,
): FeedbackState | undefined {
  if (current?.rating === rating) return undefined; // 再点同一个＝撤销
  const keepReason = rating === 'down' ? current?.reason : undefined; // 原因只属于「踩」
  return { rating, ...(keepReason ? { reason: keepReason } : {}), at: now };
}

/** 提交/编辑原因：只改原因，不动评级与时间戳语义（rating 缺失或没内容就不写）。 */
export function withFeedbackReason(current: FeedbackState | undefined, reason: string): FeedbackState | undefined {
  if (!current) return current;
  const r = String(reason || '').trim();
  return { ...current, reason: r || undefined };
}
