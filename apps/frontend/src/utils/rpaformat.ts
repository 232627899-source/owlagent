// RPA 面板·纯逻辑（2026-08-23 从 RpaPanel.vue 拆出·方案 7.8 延伸）：流程分组/筛选数学（组折叠·组 chip·中文排序）、
// 版本对比 diff 核心（按新版顺序对齐·增/改/删/未变保序可读）、字段格式化、回放节奏标签——纯函数，可独立单测。
// 组件保留薄包装（同名·模板零改动），状态与 API 调用全留组件。

/** 未分组的键（空/纯空白 group 都归这里；''＝全部、UNGROUPED＝未分组、其余＝组名）。 */
export const UNGROUPED = '__未分组__';

/** 流程卡最小结构（分组/筛选只看这几个字段）。 */
export interface FlowLike {
  id: string;
  name: string;
  status?: string;
  group?: string;
  pacing_ms?: number;
}

/** 一个流程属于哪个组：空/纯空白 → 未分组。 */
export function groupKeyOf(f: { group?: string }): string {
  return (f.group || '').trim() || UNGROUPED;
}

/** 按关键词（名+id 不区分大小写）/ 状态 / 组过滤流程（空条件＝不过滤）。 */
export function filterFlows(flows: readonly FlowLike[], q: string, status: string, group: string): FlowLike[] {
  const kw = (q || '').trim().toLowerCase();
  return flows.filter((f) => {
    if (status && f.status !== status) return false;
    if (kw && !((f.name + f.id) as string).toLowerCase().includes(kw)) return false;
    if (group && groupKeyOf(f) !== group) return false;
    return true;
  });
}

/** 顶栏组筛选 chip：全部 → 未分组（若有）→ 具名组（中文排序）。 */
export function buildGroupChips(flows: readonly FlowLike[]): Array<{ key: string; label: string; count: number }> {
  const counts = new Map<string, number>();
  for (const f of flows) counts.set(groupKeyOf(f), (counts.get(groupKeyOf(f)) || 0) + 1);
  const named = [...counts.keys()].filter((g) => g !== UNGROUPED).sort((a, b) => a.localeCompare(b, 'zh'));
  const out = [{ key: '', label: '全部', count: flows.length }];
  if (counts.has(UNGROUPED)) out.push({ key: UNGROUPED, label: '未分组', count: counts.get(UNGROUPED) || 0 });
  for (const g of named) out.push({ key: g, label: g, count: counts.get(g) || 0 });
  return out;
}

/** 把（已过滤的）流程按组归拢：具名组中文排序在前、未分组殿后；组内保持传入顺序。 */
export function buildFlowGroups(filtered: readonly FlowLike[]): Array<{ key: string; label: string; flows: FlowLike[] }> {
  const order: string[] = [];
  const by = new Map<string, FlowLike[]>();
  for (const f of filtered) {
    const g = groupKeyOf(f);
    if (!by.has(g)) { by.set(g, []); order.push(g); }
    by.get(g)!.push(f);
  }
  const named = order.filter((g) => g !== UNGROUPED).sort((a, b) => a.localeCompare(b, 'zh'));
  if (by.has(UNGROUPED)) named.push(UNGROUPED);
  return named.map((g) => ({ key: g, label: g === UNGROUPED ? '未分组' : g, flows: by.get(g) || [] }));
}

/** 已有的具名组清单（去空去重·中文排序）——「移动到分组」的候选。 */
export function existingGroupsOf(flows: readonly FlowLike[]): string[] {
  return [...new Set(flows.map((f) => (f.group || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'));
}

/** 回放节奏标签：认得出的档位用配置名、认不出如实回显毫秒数。 */
export function pacingLabelFor(pacingMs: unknown, options: ReadonlyArray<{ ms: number; label: string }>): string {
  const ms = typeof pacingMs === 'number' ? pacingMs : 300;
  return options.find((o) => o.ms === ms)?.label || `${ms}ms`;
}

// —— 版本对比（第十四轮 2026-08-17）——
/** 版本对比盯的字段（类型/定位器/参数/风险级别）——改动判定与逐字段展示同用这一份。 */
export const VER_FIELD_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['kind', '类型'], ['locator', '定位器'], ['params', '参数'], ['risk', '风险级别'],
];

/** 字段值给人看：空值显「（空）」、对象缩进 JSON、其余 String。 */
export function fmtVerField(v: unknown): string {
  if (v === undefined || v === null || v === '') return '（空）';
  return typeof v === 'object' ? JSON.stringify(v, null, 1) : String(v);
}

/** 两个版本里某一步是否变了（盯的四字段任一序列化不同即变）。 */
export function stepChanged(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return VER_FIELD_KEYS.some(([k]) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
}

/** 版本对比的一行：same=未变 / add=新版新增 / del=新版删除 / mod=有改动（fields 逐字段列旧新值）。 */
export interface VerDiffField { label: string; av: string; bv: string }
export interface VerDiffRow { t: 'same' | 'add' | 'del' | 'mod'; ai: number; bi: number; kind: string; fields: VerDiffField[] }

/**
 * 版本对比 diff 核心（纯函数）：按「新版顺序」对齐——新增/修改/未变穿插原位，删除步挂在它旧邻居之后（保序可读）。
 * aSteps=旧版步骤、bSteps=新版步骤；返回逐行对齐结果与 add/mod/del 计数。
 */
export function buildVerDiff(
  aSteps: ReadonlyArray<Record<string, unknown>>,
  bSteps: ReadonlyArray<Record<string, unknown>>,
): { rows: VerDiffRow[]; add: number; mod: number; del: number } {
  const aMap = new Map(aSteps.map((s, i) => [String(s.id), { s, i }]));
  const bMap = new Map(bSteps.map((s, i) => [String(s.id), { s, i }]));
  const rows: VerDiffRow[] = [];
  let add = 0; let mod = 0; let del = 0;
  const consumed = new Set<string>();
  bSteps.forEach((b, bi) => {
    const id = String(b.id);
    const hit = aMap.get(id);
    if (!hit) { rows.push({ t: 'add', ai: -1, bi, kind: String(b.kind), fields: [] }); add += 1; return; }
    consumed.add(id);
    if (stepChanged(hit.s, b)) {
      const fields: VerDiffField[] = [];
      for (const [k, label] of VER_FIELD_KEYS) {
        if (JSON.stringify(hit.s[k] ?? null) !== JSON.stringify(b[k] ?? null)) fields.push({ label, av: fmtVerField(hit.s[k]), bv: fmtVerField(b[k]) });
      }
      rows.push({ t: 'mod', ai: hit.i, bi, kind: String(b.kind), fields }); mod += 1;
    } else rows.push({ t: 'same', ai: hit.i, bi, kind: String(b.kind), fields: [] });
  });
  aSteps.forEach((a, ai) => {
    const id = String(a.id);
    if (!consumed.has(id) && !bMap.has(id)) { rows.push({ t: 'del', ai, bi: -1, kind: String(a.kind), fields: [] }); del += 1; }
  });
  return { rows, add, mod, del };
}

/** 组色调色板：按组名稳定取色，同组同色。 */
export const GROUP_PALETTE = ['#5b7cfa', '#2f855a', '#b45309', '#8b5cf6', '#0e9494', '#be185d'];
/** 「未分组」的圆点色：中性灰，**刻意不在 GROUP_PALETTE 里**——理由见 groupColor。 */
export const UNGROUPED_DOT = '#9aa3b2';

/** 组名 → 圆点色。同组恒同色；未分组恒为中性灰，绝不与任何真实分组撞色。
 *
 * 为什么要把未分组单独拎出来（2026-09-06）：原来它跟别的组名走同一套哈希，而 '__未分组__' 正好
 * 落在调色板第 0 色 (#5b7cfa) 上——于是**任意一个真实组名有 1/6 的概率跟「未分组」拿到同一种颜色**
 * （实测约 17%）。圆点的全部意义就是「同色＝同组」，撞上那一下它就在说谎：用户会以为一条没分组的
 * 流程属于某个组。顺带治好了链路图那支验收「上一轮绿这一轮红」的抖动——它每跑一次换一个随机组名，
 * 撞上就红，红的是真缺陷不是测试写坏了。
 */
export function groupColor(g: string): string {
  if (!g || g === UNGROUPED) return UNGROUPED_DOT;
  let h = 0;
  for (let i = 0; i < g.length; i++) h = (h * 31 + g.charCodeAt(i)) >>> 0;
  return GROUP_PALETTE[h % GROUP_PALETTE.length];
}
