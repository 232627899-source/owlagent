/**
 * RPA 使用周报文本（2026-08-18）：把引擎 weekly-stats 的真计量结果排成一份中文简报。
 * 口径与 notify.ts 同风格：只用真算出来的数字，老账没有的字段如实「—」，绝不编造。
 */
export interface WeeklyStats {
  start?: number;
  end?: number;
  total?: number;
  ok?: number;
  failed?: number;
  other?: number;
  success_rate?: number | null;
  vision_calls?: number;
  flows_reported?: number;
  flows_total?: number;
  top?: Array<{ name?: string; count?: number; ok?: number }>;
  most_failed?: { name?: string; count?: number; reason?: string } | null;
}

function fmtDate(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 展示用结束日（2026-08-20 黑盒 OA-20260819-04）：引擎窗口是半开 [上周一, 本周一)，
 *  直接拿 end（本周一零点）显示就把「周一到周日」写成 8 天——展示端一律减一天，显示上周日。 */
function fmtEndDay(endMs?: number): string {
  return typeof endMs === 'number' && Number.isFinite(endMs) ? fmtDate(endMs - 86400000) : '—';
}

/** 一份中文周报（多行）：运行 N 次·成功率·最常跑 TOP3·失败最多+原因·识图次数。 */
export function buildWeeklyText(s: WeeklyStats): string {
  if (!s || !s.total) {
    return `【RPA 周报】${fmtDate(s?.start)}～${fmtEndDay(s?.end)}：上周没有 RPA 运行记录——跑起来这里就有账。`;
  }
  const rate = typeof s.success_rate === 'number' ? `${s.success_rate}%` : '—';
  const lines: string[] = [
    `【RPA 周报】${fmtDate(s.start)}～${fmtEndDay(s.end)}（周一到周日）`,
    `运行 ${s.total} 次 · 成功 ${s.ok ?? 0} · 失败/被停 ${s.failed ?? 0} · 成功率 ${rate} · 识图调用 ${s.vision_calls ?? 0} 次`,
  ];
  if (s.top?.length) {
    lines.push(`最常跑 TOP${s.top.length}：` + s.top.map((t, i) => `${i + 1}.${t.name}（${t.count} 次·成 ${t.ok ?? 0}）`).join(' · '));
  }
  if (s.most_failed?.name) {
    lines.push(`失败最多：「${s.most_failed.name}」败 ${s.most_failed.count} 次${s.most_failed.reason ? `——最近原因：${s.most_failed.reason}` : ''}`);
  }
  return lines.join('\n');
}
