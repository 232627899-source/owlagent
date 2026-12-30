// 技能面板·纯表单逻辑（2026-08-23 从 SkillsPanel.vue 拆出·方案 7.8 延伸）：
// 触发词/示例的小标签拆分（与后端 splitTriggers 同口径）、编排层步骤行拆分（与后端 sanitizeSteps 同口径）、
// 技能专属知识库多文档合并（分段标头 + 上限截断如实回执）——纯函数，可独立单测。
// 输入上限常量（5e 串接对齐）留在组件（门禁钉在面板源码处），本模块按参数收上限。

/** 把触发词 / 示例问法串拆成一条条短语（与后端 splitTriggers 同口径：逗号/换行/顿号/分号/竖线分隔，去空白去空项），
 *  供技能行展示成小标签。触发词与示例问法同为「逗号/换行分隔的一串」、拆分口径完全一致，故共用此一处（同一逻辑只留一处）。 */
export function triggerChips(triggers?: string): string[] {
  return (triggers || '').split(/[\n,，、;；|]+/).map((t) => t.trim()).filter(Boolean);
}

/** 编排层：把编辑器里的「一行一步」文本拆成非空步骤数组（与后端 sanitizeSteps 同口径：按换行拆、去空白去空项）。 */
export function stepLinesOf(stepsText: string): string[] {
  return (stepsText || '').split('\n').map((x) => x.trim()).filter(Boolean);
}

/** 一份待并入技能专属知识库的文档抽取结果：text=null 表示没读进来（err 给人话原因；缺省「格式不支持」由调用方补）。 */
export interface KnowledgeDocResult {
  name: string;
  text: string | null;
  err?: string;
}

/**
 * 把多份文档的抽取结果合并进技能专属知识库（纯函数）：
 *  - 多文档时每份加「# 文件名」分段标头（便于区分来源）、单文档直接追加；空知识库直接落块。
 *  - 空文本/没读进来的如实跳过（调用方据 skipped 拼提示，绝不假装全成功）。
 *  - 合并后超 cap 上限截断保留前段、truncated=true（与单条上限对齐·5e：超出部分截断并如实告知）。
 */
export function mergeKnowledgeDocs(
  current: string,
  docs: readonly KnowledgeDocResult[],
  cap: number,
): { next: string; added: string[]; skipped: string[]; truncated: boolean } {
  const added: string[] = [];
  const skipped: string[] = [];
  let next = (current || '').trim();
  for (const d of docs) {
    const text = (d.text || '').trim();
    if (d.text === null || d.text === undefined) {
      skipped.push(`${d.name}（${d.err || '格式不支持，请粘贴正文'}）`);
      continue;
    }
    if (!text) {
      skipped.push(`${d.name}（没提取到文字，可能是扫描件/空文档/文本框）`);
      continue;
    }
    const block = docs.length > 1 ? `# ${d.name}\n\n${text}` : text;
    next = next ? `${next}\n\n${block}` : block;
    added.push(d.name);
  }
  let truncated = false;
  if (next.length > cap) {
    next = next.slice(0, cap); // 与单条上限对齐（5e）：超出部分截断、由调用方如实告知
    truncated = true;
  }
  return { next, added, skipped, truncated };
}

/** 技能 → 包内条目投影（与后端 package.toPackItem 同口径——富层六层一个不落；体量估算/装齐打包共用这一处，绝不各写一份）。 */
export function toSkillPackItem(s: {
  name: string;
  category?: string;
  description?: string;
  triggers?: string;
  examples?: string;
  knowledge?: string;
  templates?: string;
  capabilities?: string[];
  steps?: string[];
  prompt: string;
  enabled: boolean;
  pinned?: boolean;
}): Record<string, unknown> {
  return {
    name: s.name,
    ...(s.category ? { category: s.category } : {}),
    ...(s.description ? { description: s.description } : {}),
    ...(s.triggers ? { triggers: s.triggers } : {}),
    ...(s.examples ? { examples: s.examples } : {}),
    ...(s.knowledge ? { knowledge: s.knowledge } : {}),
    ...(s.templates ? { templates: s.templates } : {}),
    ...(s.capabilities?.length ? { capabilities: s.capabilities } : {}),
    ...(s.steps?.length ? { steps: s.steps } : {}),
    prompt: s.prompt,
    enabled: s.enabled,
    ...(s.pinned ? { pinned: true } : {}),
  };
}

/** 技能包外壳（kind/version 与后端 SKILLS_PKG_KIND/VERSION 同口径——前端唯一一处，体量估算与装齐共用）。 */
export const SKILL_PKG_KIND = 'owlagent-skills-package';
export const SKILL_PKG_VERSION = 1;
export function skillPackageOf(items: Record<string, unknown>[]): { kind: string; version: number; exportedAt: number; count: number; items: Record<string, unknown>[] } {
  return { kind: SKILL_PKG_KIND, version: SKILL_PKG_VERSION, exportedAt: 0, count: items.length, items };
}
