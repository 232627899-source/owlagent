import { ui as uiText, uiLocale } from '../i18n/ui.js';
/**
 * RPA 流程健康体检（2026-08-18）：纯前端统计——易碎定位器 / 未使用·未声明变量 / 高危步骤 / 绝对坐标占比。
 * 从流程卡徽章时代就把「易碎判定」收在这里**只留一份**（流程卡徽章与「体检」报告同源，绝不复制两份逻辑）。
 */

export interface HealthStep {
  id: string;
  kind: string;
  risk: string;
  locator?: Record<string, unknown>;
  locator_candidates?: Array<Record<string, unknown>>;
  params?: Record<string, unknown>;
}

export interface FlowLike {
  name: string;
  steps?: HealthStep[];
  variables?: Record<string, { desc?: string; type?: string; default?: string }>;
}

/** 内置变量：不算「未声明引用」（${date} 这类系统随时给值）。 */
export const BUILTIN_VARS: Array<[string, string]> = [
  ['last_output', '上一步的输出'],
  ['page_text', '当前页面文本'],
  ['date', '今天（YYYY-MM-DD）'],
  ['time', '现在（HH:MM:SS）'],
  ['timestamp', '当前时间戳'],
];

/** 易碎定位器步骤数：locator 只剩 absolute、或候选链里除了绝对坐标外没别的可退——换分辨率/布局就点不准。 */
export function fragileStepCount(f: FlowLike): number {
  let n = 0;
  for (const st of f.steps || []) {
    const loc = st.locator || null;
    const cands = st.locator_candidates || null;
    const locOnlyAbs = !!loc && Object.keys(loc).length > 0 && Object.keys(loc).every((k) => k === 'absolute');
    const candsOnlyAbs = !!cands && cands.length > 0 && cands.every((c) => c.type === 'absolute' || Number(c.level) >= 7);
    if (locOnlyAbs || candsOnlyAbs) n++;
  }
  return n;
}

/** 该步骤是否用了绝对坐标定位器（主定位是 absolute）。 */
function usesAbsolute(st: HealthStep): boolean {
  const loc = st.locator;
  return !!loc && (loc.type === 'absolute' || Object.keys(loc).length === 1 && loc.absolute !== undefined);
}

/** 收集一个流程全部步骤参数里引用的 ${变量} 名。 */
function collectRefs(steps: HealthStep[]): Set<string> {
  const refs = new Set<string>();
  for (const st of steps) {
    for (const v of Object.values(st.params || {})) {
      const s = typeof v === 'string' ? v : '';
      for (const m of s.matchAll(/\$\{([^}]+)\}/g)) refs.add(m[1].trim()); // 不只认英文——中文变量名同样是引用
    }
  }
  return refs;
}

export interface FlowHealth {
  name: string;
  stepCount: number;
  fragile: number; // 易碎定位器步骤数
  highRisk: number; // high/irreversible 步骤数
  absSteps: number; // 用绝对坐标的步骤数
  absPct: number; // 绝对坐标步骤占比（0-100）
  unusedVars: string[]; // 声明了却没被任何步骤引用
  undeclaredRefs: string[]; // 步骤里引用了但既没声明也不是内置变量
}

/** 单流程体检。 */
export function checkFlow(f: FlowLike): FlowHealth {
  const steps = f.steps || [];
  const declared = new Set(Object.keys(f.variables || {}));
  const refs = collectRefs(steps);
  const builtin = new Set(BUILTIN_VARS.map(([n]) => n));
  const unusedVars = [...declared].filter((n) => !refs.has(n));
  const undeclaredRefs = [...refs].filter((n) => !declared.has(n) && !builtin.has(n));
  const absSteps = steps.filter(usesAbsolute).length;
  return {
    name: f.name,
    stepCount: steps.length,
    fragile: fragileStepCount(f),
    highRisk: steps.filter((st) => st.risk === 'high' || st.risk === 'irreversible').length,
    absSteps,
    absPct: steps.length ? Math.round((absSteps / steps.length) * 100) : 0,
    unusedVars,
    undeclaredRefs,
  };
}

/** 全量体检报告：每流程一行 + 顶部汇总（N 个流程·M 处易碎·K 处高危）与一句建议。 */
export function buildHealthReport(flows: FlowLike[]): { lines: FlowHealth[]; total: { flows: number; fragile: number; high: number }; advice: string } {
  const lines = flows.map(checkFlow);
  const total = {
    flows: lines.length,
    fragile: lines.reduce((s, l) => s + l.fragile, 0),
    high: lines.reduce((s, l) => s + l.highRisk, 0),
  };
  let advice = uiText('整体状况良好，继续保持——新步骤尽量用文字定位、高危动作前留审批。');
  if (total.high > 0 && total.fragile > 0) advice = uiText('建议优先处理：先给高危步骤配上人工审批，再把易碎的绝对坐标换成文字定位（编排器里可用 AI 认元素）。');
  else if (total.high > 0) advice = uiText('建议给高危步骤前插入「人工审批」，跑得更放心。');
  else if (total.fragile > 0) advice = uiText('建议把绝对坐标定位换成文字定位（编排器里可用 AI 认元素），换分辨率才不怕点不准。');
  return { lines, total, advice };
}

/** 体检报告转成可复制的纯文本。 */
export function healthReportText(r: ReturnType<typeof buildHealthReport>): string {
  const out: string[] = [uiText('RPA 流程体检报告（{0}）', [new Date().toLocaleString(uiLocale.value)])];
  out.push(uiText('共 {0} 个流程 · {1} 处易碎 · {2} 处高危', [r.total.flows, r.total.fragile, r.total.high]));
  out.push(uiText('建议：{0}', [r.advice]));
  for (const l of r.lines) {
    const bits: string[] = [];
    if (l.fragile) bits.push(uiText('易碎定位 {0} 处', [l.fragile]));
    if (l.highRisk) bits.push(uiText('高危 {0} 步', [l.highRisk]));
    if (l.absPct > 0) bits.push(uiText('绝对坐标占 {0}%', [l.absPct]));
    if (l.unusedVars.length) bits.push(uiText('未使用变量：{0}', [l.unusedVars.join('、')]));
    if (l.undeclaredRefs.length) bits.push(uiText('引用了未声明变量：{0}', [l.undeclaredRefs.join('、')]));
    out.push(uiText('· {0}（{1} 步）{2}', [l.name, l.stepCount, bits.length ? '：' + bits.join('；') : '——无风险项']));
  }
  return out.join('\n');
}
