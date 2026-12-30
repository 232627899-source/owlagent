import { ui as uiText } from '../i18n/ui.js';
// RPA 面板·概览页签与日历的聚合数学（2026-09-10 从 RpaPanel.vue 拆出·延续 utils/rpaformat 的路子）：
// 顶部一行流程统计、月历格子（周一开头·前后补空）、今日卡片 + 近 14 天趋势 + 最常跑的 5 个、链路图连线。
//
// 为什么拆：这一族全是「拿到手的账怎么算」——取数（逐流程拉运行账、并发节流、进度回报）留在组件里，
// 算数搬到这里。它们的口径都很讲究：14 天窗口之外的账**不硬凑**、没有 duration_ms 的老账按没有计、
// 断链（目标流程被删）要如实画出来、环要兜底不许死循环。留在四千行组件里这些只能靠真机点；
// 搬出来后能拿构造好的账逐条钉死，且永远不会因为界面改版而被顺手改坏。
// 组件侧照原名 import 回去用，读 ref 的几个仍留在组件里做薄包装。
import { localDateStr, pad2, todayStr } from './rpaRunFmt';

/** 顶部一行：共几个流程，上次执行的成/败/暂停各几个（一个都没跑过就只报总数）。 */
export function overviewStatsOf(flows: ReadonlyArray<{ last_run?: { status?: string } }>): string {
  const total = flows.length;
  let ok = 0, failed = 0, waiting = 0;
  for (const f of flows) {
    const s = f.last_run?.status;
    if (s === 'succeeded') ok++;
    else if (s === 'failed') failed++;
    else if (s === 'waiting') waiting++;
  }
  const parts = [uiText('共 {0} 个流程', [total])];
  if (ok || failed || waiting) parts.push(uiText('上次执行：✓{0} ✗{1} ⏸{2}', [ok, failed, waiting]));
  return parts.join('　');
}

// ── 运行日历（2026-08-18·只读预览）────────────────────────────────────────
/** 月历格子：周一开头，月首前面补空、末尾补到整周；每格带当天的任务条数。 */
export function buildCalCells(
  cursor: Date,
  days: Record<string, readonly unknown[] | undefined>,
): Array<{ date: string; day: number; count: number } | null> {
  const y = cursor.getFullYear();
  const mo = cursor.getMonth();
  const lead = (new Date(y, mo, 1).getDay() + 6) % 7; // 周一开头
  const daysInMonth = new Date(y, mo + 1, 0).getDate();
  const cells: Array<{ date: string; day: number; count: number } | null> = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${y}-${pad2(mo + 1)}-${pad2(d)}`;
    cells.push({ date, day: d, count: (days[date] || []).length });
  }
  while (cells.length % 7) cells.push(null);
  return cells;
}

// ── 仪表盘·概览聚合 ──────────────────────────────────────────────────────
/** 聚合只关心的运行账字段（数据缺就如实空着，绝不编造；老账没有 duration_ms/vision_calls 的按没有计）。 */
export interface OvRunRec { status?: string; started_at?: number; duration_ms?: number; vision_calls?: number; flow_name?: string }
export interface OvTopFlow { name: string; count: number; lastOk: boolean | null }
export interface OvTrendDay { date: string; label: string; total: number; fail: number }
export interface OvToday { count: number; ok: number; fail: number; totalMs: number; vision: number }
export interface OvSummary { today: OvToday; trend: OvTrendDay[]; top: OvTopFlow[] }

/**
 * 全部运行账 → 今日卡片 + 近 14 天趋势 + 最常跑的 5 个。
 * now 可注入：离线测试用固定「今天」构造账，不用等到明天才验得了跨天。
 * 口径原样保留：14 天窗口之外的账不硬凑进趋势；「最近一次」＝按开始时刻排序后落在最后那条。
 */
export function summarizeOverview(all: readonly OvRunRec[], now: Date = new Date()): OvSummary {
  const todayKey = todayStr(now);
  const todayRuns = all.filter((r) => r.started_at && localDateStr(r.started_at) === todayKey);
  const today: OvToday = {
    count: todayRuns.length,
    ok: todayRuns.filter((r) => r.status === 'succeeded').length,
    fail: todayRuns.filter((r) => r.status === 'failed').length,
    totalMs: todayRuns.reduce((n, r) => n + (r.duration_ms || 0), 0),
    vision: todayRuns.reduce((n, r) => n + (r.vision_calls || 0), 0),
  };
  const trend: OvTrendDay[] = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getTime()); d.setDate(d.getDate() - i);
    trend.push({ date: localDateStr(d.getTime()), label: `${d.getMonth() + 1}/${d.getDate()}`, total: 0, fail: 0 });
  }
  const byDate = new Map(trend.map((d) => [d.date, d]));
  for (const r of all) {
    if (!r.started_at) continue;
    const d = byDate.get(localDateStr(r.started_at));
    if (!d) continue; // 14 天窗口之外不硬凑
    d.total += 1;
    if (r.status === 'failed') d.fail += 1;
  }
  // 最常跑的 5 个：按 started_at 排序后逐条计，最后一条即「最近一次」
  const sorted = [...all].sort((x, y) => (x.started_at || 0) - (y.started_at || 0));
  const perFlow = new Map<string, { count: number; last: OvRunRec | null }>();
  for (const r of sorted) {
    const key = r.flow_name || uiText('（未命名）');
    const e = perFlow.get(key) || { count: 0, last: null };
    e.count += 1; e.last = r;
    perFlow.set(key, e);
  }
  const top = [...perFlow.entries()]
    .map(([name, e]) => ({ name, count: e.count, lastOk: e.last ? e.last.status === 'succeeded' : null }))
    .sort((x, y) => y.count - x.count).slice(0, 5);
  return { today, trend, top };
}

/** 趋势柱的高度基准（至少 1——全零时不许出现除以 0 的柱子）。 */
export function ovTrendMaxOf(trend: ReadonlyArray<{ total: number }>): number {
  return Math.max(1, ...trend.map((d) => d.total));
}

// ── 链路图（2026-08-18）：把设了链式触发的流程画成 A → B → C 横向线 ──────────
/** 连线只关心的字段（组件的 Flow 结构上就满足它）。 */
export interface ChainFlowLike { id: string; on_success_flow?: string }

/**
 * 逐条画链：从「链头」（自己不是任何链的目标）起走，走到没有下家为止。
 * 目标流程已删 → 如实补一个 broken 节点画断链；成环 → seen 兜底防死循环（引擎已拒环，这里只是保险），
 * 最后再补画一遍「有链却没被画到的」，绝不漏。
 */
export function buildChainLines<T extends ChainFlowLike>(flows: readonly T[]): Array<{ id: string; nodes: Array<{ flow?: T; broken?: boolean }> }> {
  const byId = new Map(flows.map((f) => [f.id, f]));
  const targeted = new Set<string>();
  for (const f of flows) if (f.on_success_flow) targeted.add(f.on_success_flow);
  const lines: Array<{ id: string; nodes: Array<{ flow?: T; broken?: boolean }> }> = [];
  const drawn = new Set<string>();
  const walk = (start: T): void => {
    const nodes: Array<{ flow?: T; broken?: boolean }> = [];
    const seen = new Set<string>(); // 引擎已拒循环链，这里只做兜底防死循环
    let cur: T | undefined = start;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id); drawn.add(cur.id);
      nodes.push({ flow: cur });
      if (!cur.on_success_flow) break;
      const nxt = byId.get(cur.on_success_flow);
      if (!nxt) { nodes.push({ broken: true }); break; } // 目标流程已删——如实画断链
      cur = nxt;
    }
    lines.push({ id: start.id, nodes });
  };
  for (const f of flows) if (f.on_success_flow && !targeted.has(f.id)) walk(f); // 链头：自己不是任何链的目标
  for (const f of flows) if (f.on_success_flow && !drawn.has(f.id)) walk(f); // 环兜底：没画到的一律补画
  return lines;
}
