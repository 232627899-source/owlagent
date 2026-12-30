/**
 * 运行收尾·计划终态收口（黑盒报告 OA-20260819-01·用户 2026-08-20）。
 *
 * 病根：回复正文、计划卡、计时器各看各的状态源——模型正文里已宣布完成、验证条也写「读回核对通过」，
 *   但计划末步没被 coding_plan 打卡收口，永远停在 doing：步骤卡一直转圈、耗时从 2 分钟涨到 7 分钟，
 *   刷新前后终态还不一致（刷新后读到的是最后一次快照，仍是 doing）。
 *
 * 收口口径：作业收尾（成功 / 失败 / 被用户停止三态共用「emit end 之前」这一闸口）时，
 *   把本轮最后一份计划快照落定终态——
 *   · 已 done/failed/skip 的步骤**照实保留**（绝不把真完成的改没，也绝不把没做完的假装完成）；
 *   · 仍 doing/pending 的一律落成 unchecked「未完成·需核对」（绝不无限旋转）；
 *   · 落 ended_at（秒）持久化——前端计时据此冻结，刷新/切换会话后读持久化终态、不回退。
 *
 * 注意边界：这里只动「发给前端/落盘的事件流」，绝不动引擎工作区里的 coding_plan.json——
 *   那份是跨作业断点续做的依据，用户说「继续」时引擎还要照它接着做。
 */

/** 收尾时仍 doing/pending 的步骤统一落成的终态。 */
export const PLAN_UNCHECKED_STATUS = 'unchecked';
/** unchecked 步骤的默认补注（步骤自带 note 时不覆盖，状态本身已传达「需核对」）。 */
export const PLAN_UNCHECKED_NOTE = '未完成·需核对';

/**
 * 把最后一份 coding_plan 计划快照落定终态（纯函数，便于单测钉死）。
 * 返回收口后的新事件对象；没有可收口的（不是 coding_plan / 无 steps / 已带 ended_at）返回 null（幂等）。
 */
export function closePlanSnapshot(
  ev: Record<string, unknown>,
  endedAtSec: number,
): Record<string, unknown> | null {
  if (!ev || ev.type !== 'coding_plan' || !Array.isArray(ev.steps)) return null;
  if (typeof ev.ended_at === 'number') return null; // 幂等：已收口过的快照不再动（重放/补写不叠加）
  const steps = (ev.steps as Array<Record<string, unknown>>).map((s) => {
    const st = String(s?.status || 'pending');
    if (st === 'doing' || st === 'pending') {
      const out: Record<string, unknown> = { ...s, status: PLAN_UNCHECKED_STATUS };
      delete out.doing_since; // 摘掉进行时间戳：前端「已 N 分钟」只对 doing 渲染，终态绝不重启计时
      if (!String(s?.note || '').trim()) out.note = PLAN_UNCHECKED_NOTE;
      return out;
    }
    return { ...s }; // done/failed/skip 照实保留
  });
  return { ...ev, steps, ended_at: endedAtSec };
}
