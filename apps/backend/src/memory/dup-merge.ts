/**
 * 记忆去重方向族（T174·2026-09-05 从 memory/store.ts 拆出·纯函数零依赖）：
 *   add() 判「这条和库里哪条是同一件事」用的归一与包含关系，只在这里定义一处。
 *   拆成独立文件而不是堆进 store.ts：store.ts 是热点文件、有超大文件门禁封顶
 *   （与 memory/delivery-pref.ts、memory/brandstyle.ts 同款做法）。
 */

/** 归一文本用于「近似重复」判定：小写化 + 去所有空白。add()（交互去重）与导入（identical 判定）共用一处。 */
export function normText(s: string): string {
  return (s || '').toLowerCase().replace(/\s+/g, '');
}

/** 两条归一文本的包含关系。none＝互不覆盖（不是重复）。 */
export type DupDirection = 'same' | 'incoming-superset' | 'existing-superset' | 'none';

/**
 * 判定方向（与改造前 `a === key || a.includes(key) || key.includes(a)` **命中集合完全相同**，只是把三种情形分开）：
 *   same              既有 == 新来
 *   existing-superset 既有 ⊇ 新来（先记「张三 138xxxx 周二联系」再记「张三」）——**保留既有那句长的**，绝不用短句盖掉
 *   incoming-superset 新来 ⊇ 既有（先记「张三」再记「张三 138xxxx 周二联系」）——替换成更全的那句
 */
export function dupDirection(existingNorm: string, incomingNorm: string): DupDirection {
  if (existingNorm === incomingNorm) return 'same';
  if (existingNorm.includes(incomingNorm)) return 'existing-superset';
  if (incomingNorm.includes(existingNorm)) return 'incoming-superset';
  return 'none';
}

/** 这次去重要不要改写既有条目的正文（旧⊇新时＝否，那是本卡的核心：信息只增不减、绝不丢字）。 */
export function overwritesText(d: DupDirection): boolean {
  return d === 'same' || d === 'incoming-superset';
}
