import { ui as uiText } from '../i18n/ui.js';
/**
 * 同流程录两遍·自动取更稳定定位（2026-08-18）：录制预览「和上次录制对比」的纯对比逻辑。
 * 输入＝本次预览事件 + 上次保存的流程步骤；输出＝逐行对齐结果（定位器两版对照/徽标/参数差异）。
 * 绝不静默丢差异：参数值不同逐条列出；数量对不齐就如实说没法逐一对齐。
 * 事件→kind 的映射镜像 engine/owlagent_engine/rpa/recorder.py 的 events_to_dsl_steps（同一逻辑只留一处·改引擎记得同步这里）。
 */

export interface RecEventLike {
  type?: string;
  value?: string;
  window?: string;
  target?: { label?: string; window?: string; x?: number; y?: number } | string;
}
export interface PrevStepLike {
  id?: string;
  kind?: string;
  params?: Record<string, unknown>;
  locator?: Record<string, unknown>;
  locator_candidates?: Array<Record<string, unknown>>;
}

export type RecCmpBadge = 'stable' | 'taken' | 'both-abs' | 'diff' | 'mismatch';

export interface RecCmpRow {
  index: number;          // 对齐后的行号（第几步）
  kind: string;           // 本次事件对应的动作 kind（browser.click / desktop.type…）
  curText: string;        // 本次这步的定位文字（空＝只有绝对坐标/没有）
  prevText: string;       // 上次这步的定位文字
  badge: RecCmpBadge;     // stable=两版一致 / taken=已自动取上次的文字定位 / both-abs=两遍都是绝对坐标 / diff=两版定位不同 / mismatch=动作对不上
  note: string;           // 给用户看的一句话说明
  paramDiffs: string[];   // 参数值差异（输入值/网址/按键…逐条列出）
}

export interface RecCmpResult {
  ok: boolean;            // 能否逐一对齐
  note: string;           // 对齐结论（对不齐时如实说明差几步）
  flowName: string;       // 和哪个流程比
  rows: RecCmpRow[];
}

// —— 事件→kind（镜像 recorder.py；桌面/浏览器按 target 形态分流）——
const BROWSER_KIND: Record<string, string> = {
  click: 'browser.click', dblclick: 'browser.click', input: 'browser.input',
  select: 'browser.select', navigate: 'browser.navigate', scroll: 'browser.scroll', hotkey: 'browser.hotkey',
};
const DESKTOP_KIND: Record<string, string> = {
  click: 'desktop.click', dblclick: 'desktop.click', input: 'desktop.type', hotkey: 'desktop.hotkey',
};
function isDesktopEvent(ev: RecEventLike): boolean {
  const t = ev.target;
  if (typeof t !== 'object' || t === null) return false; // 浏览器事件 target 是字符串选择器
  return !!(t.window || ev.window || (t.x !== undefined && t.y !== undefined));
}
/** 单个录制事件 → DSL kind；不属于录制动作族（如桌面切窗口）返回 ''（对比时跳过，与生成草稿同口径）。 */
export function recEventKind(ev: RecEventLike): string {
  const t = ev.type || '';
  if (isDesktopEvent(ev)) {
    if (t === 'navigate') return ''; // 桌面窗口切换是上下文噪声，不成步骤
    return DESKTOP_KIND[t] || '';
  }
  return BROWSER_KIND[t] || '';
}

/** 上次步骤里「非绝对坐标」的定位文字：locator 主定位优先，其次候选链里第一个非 absolute 的。 */
function prevLocatorText(step: PrevStepLike): string {
  const loc = step.locator || {};
  for (const [k, v] of Object.entries(loc)) {
    if (k !== 'absolute' && typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const c of step.locator_candidates || []) {
    const t = (c as { type?: unknown })?.type;
    const val = (c as { value?: unknown })?.value;
    if (t && t !== 'absolute' && typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}
/** 本次事件里已有的文字定位（浏览器选择器 / AI 认回的 label）；只有坐标/全空返回 ''。 */
function curLocatorText(ev: RecEventLike): string {
  const t = ev.target;
  if (typeof t === 'string') return t.trim();
  if (t && typeof t === 'object' && typeof t.label === 'string' && t.label.trim()) return t.label.trim();
  return '';
}
function isAbsoluteOnly(ev: RecEventLike): boolean {
  const t = ev.target;
  return !curLocatorText(ev) && typeof t === 'object' && t !== null && t.x !== undefined && t.y !== undefined;
}
/** 参数差异：输入值 / 网址 / 按键——本次 vs 上次逐条列出（绝不静默吞掉）。 */
function paramDiffsOf(ev: RecEventLike, step: PrevStepLike): string[] {
  const diffs: string[] = [];
  const p = step.params || {};
  const cur = (ev.value || '').trim();
  const pairs: Array<[string, string, string]> = [
    [uiText('输入值'), cur, typeof p.value === 'string' ? p.value.trim() : ''],
    [uiText('网址'), cur, typeof p.url === 'string' ? p.url.trim() : ''],
    [uiText('按键'), cur, typeof p.keys === 'string' ? p.keys.trim() : ''],
  ];
  for (const [label, a, b] of pairs) {
    if (b && a !== b) diffs.push(uiText('{0}：本次「{1}」 vs 上次「{2}」', [label, a || '（空）', b]));
  }
  return diffs;
}

/**
 * 核心对比：按顺序 + kind 把本次事件与上次步骤一一对齐。
 * alignable=true 时才出 rows；本次只有绝对坐标而上次有文字定位的行，直接改写 ev.target（自动采上次的文字定位填回本次）。
 */
export function compareRecording(
  events: RecEventLike[],
  prevSteps: PrevStepLike[],
  flowName: string,
): RecCmpResult {
  const cur = events.map(ev => ({ ev, kind: recEventKind(ev) })).filter(x => x.kind);
  const prev = (prevSteps || []).filter(s => s && s.kind);
  if (!cur.length || !prev.length) {
    return { ok: false, note: uiText('本次或上次没有可对比的动作步骤'), flowName, rows: [] };
  }
  if (cur.length !== prev.length) {
    return {
      ok: false,
      note: uiText('步骤数对不上：本次 {0} 步、上次 {1} 步——没法逐一对齐（先核对哪边多了/少了操作，或改名后再录一遍）', [cur.length, prev.length]),
      flowName, rows: [],
    };
  }
  const rows: RecCmpRow[] = [];
  cur.forEach(({ ev, kind }, i) => {
    const step = prev[i];
    const prevKind = step.kind || '';
    const paramDiffs = paramDiffsOf(ev, step);
    if (kind !== prevKind) {
      rows.push({ index: i + 1, kind, curText: curLocatorText(ev), prevText: prevLocatorText(step),
        badge: 'mismatch', note: uiText('动作对不上：本次 {0}、上次 {1}（中间可能多了/少了一步）', [kind, prevKind]), paramDiffs });
      return;
    }
    const curText = curLocatorText(ev);
    const prevText = prevLocatorText(step);
    // navigate 这类无定位器的步骤：只要参数一致就视为稳定
    if (!prevText && !isAbsoluteOnly(ev)) {
      rows.push({ index: i + 1, kind, curText, prevText, badge: 'stable',
        note: paramDiffs.length ? uiText('动作一致（参数有差异，见下）') : uiText('动作一致'), paramDiffs });
      return;
    }
    if (curText && prevText && curText === prevText) {
      rows.push({ index: i + 1, kind, curText, prevText, badge: 'stable', note: uiText('两遍定位一致（稳定）'), paramDiffs });
      return;
    }
    if (!curText && prevText) {
      // 本次只有绝对坐标（或空）、上次有文字定位 → 自动采上次的文字定位填回本次（更稳）
      const t = ev.target;
      if (typeof t === 'object' && t !== null) t.label = prevText;
      else ev.target = { label: prevText };
      rows.push({ index: i + 1, kind, curText: prevText, prevText, badge: 'taken',
        note: uiText('已取上次的文字定位（更稳）：{0}', [prevText]), paramDiffs });
      return;
    }
    if (!curText && !prevText) {
      rows.push({ index: i + 1, kind, curText, prevText, badge: 'both-abs',
        note: uiText('两遍都是绝对坐标·建议 AI 认元素（分辨率/布局一变就易失效）'), paramDiffs });
      return;
    }
    rows.push({ index: i + 1, kind, curText, prevText, badge: 'diff',
      note: uiText('两版定位不同：本次「{0}」 vs 上次「{1}」——请核对哪个才是这次真正点的元素', [curText, prevText]), paramDiffs });
  });
  return { ok: true, note: uiText('两遍都是 {0} 步，已逐一对齐', [cur.length]), flowName, rows };
}

/** 挑「上次」的对比基准：先找同名流程（最新改动的），再退到任意录制生成的流程。找不到返回 null。 */
export function pickPrevFlow<F extends { name: string; updated_at: number; recording_metadata?: unknown }>(
  flows: F[], recName: string,
): F | null {
  const name = (recName || '').trim();
  const same = flows.filter(f => f.name === name).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  if (same.length) return same[0];
  const recorded = flows.filter(f => f.recording_metadata).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return recorded[0] || null;
}
