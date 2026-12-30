/**
 * 角色工作原则（2026-09-24 自检 P07）：出厂给品牌角色定的做事原则，种子里以【怎么想】【怎么做】【怎么说】【长期记住】【不做】开头
 * 存成「重要事实」记忆（build_seed.py 统一加的前缀）。它们每轮都注入，却一直混在「已知事实」里——应答协议又说注入的是用户自己的资料，
 * 模型会把规则当成用户的事实。这里只管「怎么认、放哪一段」：条目原文一字不动、照样全量注入，只是单列一段、写明是原则不是事实。
 * 2026-09-27 第三份本机自检 F-07：用户自己照这个格式写的规矩（如「【不做】文档只保留目录与正文…」）也在这一段，标题不再说「出厂」——
 *   写成「出厂」，模型会把用户亲手定的规矩当成可让路的默认；和默认做法冲突时听谁的，由引擎那张先后表一处定（④ 与长期记忆里的偏好同档）。
 */
export const PRINCIPLES_HEADING = '角色工作原则（给这个角色定的做事原则——照着做；它们不是用户的事实资料）：';

const PRINCIPLE_RE = /^【(?:怎么想|怎么做|怎么说|长期记住|不做)】/;

/** 这条记忆是不是角色工作原则（按种子统一加的前缀认，用户照这个格式写的也算；前缀被截掉的超长条目认不出就照旧算事实，不猜）。 */
export function isRolePrinciple(text: string | undefined): boolean {
  return PRINCIPLE_RE.test((text || '').trim());
}

/** 把事实条目分成「角色工作原则」与「真正的事实」两拨（保序）；没有原则时原样返回同一个数组（零回归）。 */
export function splitPrinciples<T extends { text: string }>(facts: T[]): { principles: T[]; facts: T[] } {
  if (!facts.some((it) => isRolePrinciple(it.text))) return { principles: [], facts };
  return { principles: facts.filter((it) => isRolePrinciple(it.text)), facts: facts.filter((it) => !isRolePrinciple(it.text)) };
}

/** 注入块里「角色工作原则」+「已知事实：」两段的唯一渲染处（memory/store.assembleBlock 调）：原则段排在事实前；
 *  没有原则条目时只出「已知事实：」一段，与旧写法逐字节相同；只有原则时不出空的「已知事实：」标题。 */
export function pushFactSections<T extends { text: string }>(lines: string[], items: T[], render: (it: T) => string): void {
  const { principles, facts } = splitPrinciples(items);
  for (const [heading, group] of [[PRINCIPLES_HEADING, principles], ['已知事实：', facts]] as const) {
    if (!group.length) continue;
    if (lines.length) lines.push(''); // 与上一段隔一空行
    lines.push(heading);
    for (const it of group) lines.push('- ' + render(it));
  }
}
