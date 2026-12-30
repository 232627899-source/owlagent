/**
 * 计划终态·前端兜底收口（2026-10-19 从 ChatHome.settlePlanTerminal 抽出）：纯函数 + 可测。
 *
 * 场景（黑盒 OA-20260819-01）：流结束（完成/出错/被用户停止）时计划里还有 doing/pending——
 *   多半是后端收口事件没到（点「停止」时流被主动掐断，end 前的收口事件收不到）。
 * 口径（与后端 closePlanSnapshot 逐字一致）：
 *   · 只把 doing/pending 落成 unchecked「未完成·需核对」，摘掉 doing_since（计时冻结）；
 *   · done/failed/skip 一个都不动（绝不把真完成的改没）；
 *   · 没有开放步骤 → 返回 false、不动 endedAt（幂等：后端已收口的再来一次不重复落）；
 *   · 落 endedAt（秒）供刷新后冻结计时；已有就不覆盖。
 */

export interface PlanStepLike {
  text: string;
  status: string;
  note?: string;
  doing_since?: number;
}

export interface PlanCarrier {
  codingPlan?: PlanStepLike[];
  codingPlanEndedAt?: number;
}

const OPEN = new Set(['doing', 'pending']);

/** 就地收口；返回是否真的改动了（调用方据此决定要不要落盘）。 */
export function settlePlanTerminal(m: PlanCarrier, nowSec: number | null = Date.now() / 1000): boolean {
  if (!m?.codingPlan?.length) return false;
  if (!m.codingPlan.some((s) => OPEN.has(s.status))) return false;
  m.codingPlan = m.codingPlan.map((s) => {
    if (!OPEN.has(s.status)) return { ...s };
    const out: PlanStepLike = { text: s.text, status: 'unchecked', note: s.note || '未完成·需核对' };
    return out; // 不复制 doing_since：终态绝不重启计时
  });
  if (!m.codingPlanEndedAt && nowSec !== null) m.codingPlanEndedAt = nowSec;
  return true;
}

/**
 * 从服务端读回来的消息里，把「还挂着 doing/pending 且没有 endedAt」的计划就地收口（2026-10-19·P1-4 兜底②）。
 * 为什么需要：真机见过落库里仍停在 doing/pending 的计划卡——刷新后一直转圈。收口理由与运行时那一半完全相同
 *   （同一条口径、同一措辞），只是触发点从「流结束」挪到「打开对话」。
 * 只动助手消息；返回改了几条（调用方据此决定要不要写回）。
 */
export function settleLoadedPlans(messages: Array<PlanCarrier & { role?: string }>): number {
  let n = 0;
  for (const m of messages || []) {
    if (m?.role === 'user') continue;
    if (!m?.codingPlan?.length) continue;
    if (m.codingPlanEndedAt) continue; // 已收口过的不再碰
    // 重开时间不能当作任务的结束时间。缺失终态的旧消息只修正步骤。
    if (settlePlanTerminal(m, null)) n += 1;
  }
  return n;
}
