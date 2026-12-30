/**
 * 导入·同名冲突裁决（FR9 §11.4）的**通用**类型与归一函数——技能 / 知识库 / 记忆三处导入共用一套口径（同一逻辑只留一处）。
 *
 * 「同名冲突」＝待导入条目与既有条目「名字相同（技能＝技能名、知识＝标题、记忆画像＝单值项）但内容不同」。
 * 用户对每个冲突可选：覆盖 overwrite（旧版先备份/可回滚，再就地替换）/ 跳过 skip（不导、保留现有）/ 都留 keep（新建一份副本、两者都留）。
 * 内容完全相同的自动略过（identical，无需处理）；单值项（如用户画像）无「都留」语义，keep 退化为「保留现有」。
 */

/** 单个同名冲突的处置：覆盖既有 / 跳过不导 / 两者都留（新建副本，不动既有）。 */
export type ConflictResolution = 'overwrite' | 'skip' | 'keep';

/** 用户对冲突的裁决：default＝对未单独指定的冲突的整批默认；perName＝按名字（技能名/标题/画像键）逐条覆盖默认。 */
export interface ImportResolution {
  default?: ConflictResolution;
  perName?: Record<string, ConflictResolution>;
}

/**
 * 把请求体里的冲突裁决归一成安全结构（只认 overwrite/skip/keep，其余忽略），防脏数据进 store。
 * 既无有效 default 也无有效 perName → 返回 undefined（＝按各 store 的缺省策略处理）。
 */
export function parseResolution(raw: unknown): ImportResolution | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { default?: unknown; perName?: unknown };
  const norm = (v: unknown): ConflictResolution | undefined =>
    v === 'overwrite' || v === 'skip' || v === 'keep' ? v : undefined;
  const out: ImportResolution = {};
  const def = norm(r.default);
  if (def) out.default = def;
  if (r.perName && typeof r.perName === 'object') {
    const perName: Record<string, ConflictResolution> = {};
    for (const [k, v] of Object.entries(r.perName as Record<string, unknown>)) {
      const n = norm(v);
      if (n) perName[k] = n;
    }
    if (Object.keys(perName).length) out.perName = perName;
  }
  return out.default || out.perName ? out : undefined;
}
