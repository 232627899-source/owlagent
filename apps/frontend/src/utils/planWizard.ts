/**
 * 「方案卡」向导的四条纯规则（2026-10-19 从 ChatHome 抽出）：翻步夹取、下一个未答、已答回执、超时按推荐补齐。
 *
 * 这些规则原来散在 goStepTo/goStep/advanceWizard/closeWizard 里，没有测试；抽出来钉住，行为一字不变。
 */

export interface WizardStep {
  title?: string;
  items?: Array<{ title?: string }>;
  answer?: string;
  recommended?: number;
}

/** 翻到第 idx 步：夹在 [0, steps.length-1]（越界不报错、不跳空）。 */
export function clampStepIndex(stepsLength: number, idx: number): number {
  if (stepsLength <= 0) return 0;
  return Math.min(stepsLength - 1, Math.max(0, idx));
}

/** 下一个还没答的步骤下标；全答完返回 -1（调用方据此收口）。 */
export function nextUnanswered(steps: WizardStep[]): number {
  return (steps || []).findIndex((s) => !s?.answer);
}

/** 已答步骤的回执（点它跳回那步改选）：只列有答案、且不是当前步的。 */
export function answeredChips(steps: WizardStep[], current: number): Array<{ idx: number; answer: string }> {
  return (steps || [])
    .map((s, idx) => ({ idx, answer: String(s?.answer || '') }))
    .filter((c) => c.answer && c.idx !== current);
}

/** ✕ 不等了 / 超时自动补齐：只给**没答**的步骤填它自己的推荐项；已答的一个字不动。
 *  返回实际补了几步（0＝本来就齐）。没有推荐项时填空串（与原来一致，绝不编一个答案）。 */
export function fillMissingWithRecommended(steps: WizardStep[]): number {
  let filled = 0;
  for (const s of steps || []) {
    if (s?.answer) continue;
    const rec = Array.isArray(s?.items) ? s.items[Number(s?.recommended) || 0] : undefined;
    s.answer = rec?.title || '';
    filled += 1;
  }
  return filled;
}
