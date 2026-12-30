// RPA 面板·编排器的纯小件（2026-09-10 从 RpaPanel.vue 拆出·延续 utils/rpaformat 的路子）：
// 表单值归一、路径型字段判定、步骤参数胶囊文案、步骤禁用判定、画布小地图的色块分类、
// 循环缩进层数、能力模块表单的必填/更多分区、模块库搜索过滤。
//
// 为什么拆：这几件都是**同一份判据被好几处共用**的小逻辑（比如「这一步是不是被禁用」，
// 保存 DSL、小地图变淡、手册注记三处都要问它；「这个字段该不该出📂浏览按钮」模板与脚本都要问），
// 散在四千行里改一处很容易漏另一处。搬成一份真源后可独立单测，组件侧照原名 import 回去，
// 模板写法一字未改；读 ref 的两个（loopDepth / filteredModules）仍留在组件里做薄包装。

/** 表单值归一：数字原样、布尔存 'true'/'false' 串、对象/数组存 JSON 串、空值成空串（保存时按 schema 还原）。 */
export function coerceVal(v: unknown): string | number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** 这个参数是不是「路径型」（是就给它配📂浏览按钮）——常见英文键名整词命中，或键名里带路径类字样。 */
export function isPathField(key: string): boolean {
  return /^(path|source|dest|source_path|file|folder|dir|output_path)$/i.test(key) || /path|路径|目录|文件夹/.test(key);
}

/** 执行中步骤的参数胶囊：最多摘 3 个参数、每个值截 30 字；一个参数都没有就回显 kind（绝不空着）。 */
export function stepTagTip(s: Record<string, unknown>): string {
  const params = (s.params || {}) as Record<string, unknown>;
  const brief = Object.entries(params).slice(0, 3).map(([k, v]) => `${k}=${String(v).slice(0, 30)}`).join('　');
  return brief || String(s.kind || '');
}

/** 步骤卡里这一族只关心的字段（组件的 BuilderStep 结构上就满足它）。 */
export interface StepCardLike { kind: string; risk: string; values: Record<string, string | number> }

/** 这一步当前是不是「禁用」（调试时临时注释·不删步骤）——保存、小地图、手册注记三处同一把尺。 */
export function isDisabled(s: Pick<StepCardLike, 'values'>): boolean { return s.values.__disabled === 'true'; }

/** 小地图色块按 kind 归类（浏览器/等待与断言/控制流/AI/人工/其他）。 */
export function mmKindClass(kind: string): string {
  if (kind.startsWith('browser.')) return 'browser';
  if (kind.startsWith('wait.') || kind.startsWith('assert.')) return 'wait';
  if (kind.startsWith('loop.') || kind.startsWith('condition.') || kind.startsWith('subprocess.')) return 'logic';
  if (kind === 'ai.generate') return 'ai';
  if (kind === 'approval.request' || kind === 'input.request') return 'human';
  return 'other';
}

/** 小地图一个色块的 class 表：高危描红边、禁用变淡、其余按 kind 上色。 */
export function mmBlockClass(s: StepCardLike): Record<string, boolean> {
  return {
    high: s.risk === 'high' || s.risk === 'irreversible',
    off: isDisabled(s),
    ['k-' + mmKindClass(s.kind)]: true,
  };
}

/** 第 i 步该缩进几层：扁平约定下 loop.forEach 作用于其后所有同级步骤——数它前面有几个活着的循环。 */
export function loopDepthAt(steps: ReadonlyArray<{ kind: string }>, i: number): number {
  let d = 0;
  for (let k = 0; k < i; k++) if (steps[k].kind === 'loop.forEach') d++;
  return d;
}

/** 能力模块 args schema 里一个参数的形状。 */
export interface ArgsSchemaProp { type?: string; description?: string; enum?: unknown[]; default?: unknown }
/** 能力模块表单分区：必填平铺（requiredOnly=true）· 其余收进「更多参数」（requiredOnly=false）。 */
export function schemaProps(
  mod: { argsSchema?: { properties?: Record<string, ArgsSchemaProp>; required?: string[] } } | null,
  requiredOnly: boolean,
): Array<[string, ArgsSchemaProp]> {
  const props = mod?.argsSchema?.properties || {};
  const req = mod?.argsSchema?.required || [];
  return Object.entries(props).filter(([k]) => (requiredOnly ? req.includes(k) : !req.includes(k)));
}

/** 模块库搜索：名字/说明/工具名/kind 四处任一命中即留（不区分大小写）；关键词为空＝不过滤。 */
export function filterModules<T extends { label: string; desc: string; kind: string; tool?: string }>(
  g: { modules: T[] },
  q: string,
): T[] {
  const kw = (q || '').trim().toLowerCase();
  if (!kw) return g.modules;
  return g.modules.filter((m) =>
    (m.label + m.desc + (m.tool || '') + m.kind).toLowerCase().includes(kw));
}
