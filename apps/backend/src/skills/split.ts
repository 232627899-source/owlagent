/**
 * 技能提示词的「不变式 / 领域」两段切分（Harness² 借鉴·2026-10-19）。
 *
 * 为什么：一个技能里往往混着两类话——
 *   · **不变式**：不管这次做什么都必须守的（输出格式、工具纪律、红线、口径）；
 *   · **领域**：这次任务专属的做法（这单客户要什么、这版材料的重点）。
 * 混在一起写，模型容易把「这单特有」当成「永远如此」，也容易在长提示里丢掉硬约束。
 *
 * 约定（**可选**，不写标记＝完全按老样子渲染，零影响）：
 *   ## 不变式        / ## Invariants
 *   ## 领域          / ## Domain
 * 两段都写了才切分；只写一段＝不切（避免半截结构更乱）。
 */
export interface SplitSkillPrompt {
  invariants: string;
  domain: string;
}

const INVARIANT_HEAD = /^(?:#{2,3}\s*|【)(?:不变式|硬约束|Invariants?)(?:】|\s*$)/i;
const DOMAIN_HEAD = /^(?:#{2,3}\s*|【)(?:领域|本题|Domain)(?:】|\s*$)/i;

/** 切成两段；没有同时出现两个段头 → null（调用方按老路渲染，绝不改格式）。 */
export function splitSkillPrompt(prompt: string): SplitSkillPrompt | null {
  const lines = String(prompt || '').split(/\r?\n/);
  let invAt = -1;
  let domAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (invAt < 0 && INVARIANT_HEAD.test(t)) { invAt = i; continue; }
    if (domAt < 0 && DOMAIN_HEAD.test(t)) domAt = i;
  }
  if (invAt < 0 || domAt < 0) return null;
  const seg = (from: number, to: number) => lines.slice(from + 1, to).join('\n').trim();
  const invBody = invAt < domAt ? seg(invAt, domAt) : seg(invAt, lines.length);
  const domBody = domAt < invAt ? seg(domAt, invAt) : seg(domAt, lines.length);
  if (!invBody || !domBody) return null; // 某段是空的 → 不切（不制造空标题）
  return { invariants: invBody, domain: domBody };
}

/** 渲染成注入行（缩进两格、与既有技能行同款）；调用方负责预算。 */
export function renderSplitSkillBody(p: SplitSkillPrompt): string[] {
  const out: string[] = [];
  out.push('  【不变式·必须始终遵守】');
  for (const l of p.invariants.split(/\r?\n/)) if (l.trim()) out.push('    ' + l.trim());
  out.push('  【领域·本题专属】');
  for (const l of p.domain.split(/\r?\n/)) if (l.trim()) out.push('    ' + l.trim());
  return out;
}
