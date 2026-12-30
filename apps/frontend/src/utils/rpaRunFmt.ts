import { ui as uiText } from '../i18n/ui.js';
// RPA 面板·运行账的「人话层」（2026-09-10 从 RpaPanel.vue 拆出·延续 utils/rpaformat 的路子）：
// 耗时/时刻/相对时间格式化、成本一行、历史区成功率摘要、待核对与已核对计数、干跑报告文本、
// 批量运行的三句人话、审计一行，以及「同一流程两次运行并排对比」的全部数学。
//
// 为什么拆：这一族全是**纯计算**——给它同样的运行账，它必吐同样的字，不碰 ref、不碰 DOM、不发请求。
// 留在四千行组件里只能靠真机点一遍才知道对不对（老账缺字段该显示「—」、停止不许算失败、
// 「这轮明显变慢」的阈值是 2 倍且 >1 秒……这些口径全靠人记）。搬出来之后能逐条离线钉死。
// 组件侧照原名 import 回去用，模板写法一字未改；读 ref 的那几个仍留在组件里做薄包装。
import { RUN_STATUS_LABEL, AUDIT_ACTION_LABEL } from './rpaOptions';

// ── 时间与成本 ────────────────────────────────────────────────────────────
/** 两位补零（日历/日期串共用）。 */
export function pad2(n: number): string { return String(n).padStart(2, '0'); }

/** 今天的本地日期串（YYYY-MM-DD）。now 可注入——离线测试不用等到明天才验得了跨天。 */
export function todayStr(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** 时间戳 → 本地日期串（YYYY-MM-DD·按本地时区，绝不用 UTC 切天）。 */
export function localDateStr(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// ── 运行成本台账展示（2026-08-18）：真测出来的计量才显示；老记录没有的字段一律「—」（兼容不迁移）──
export function fmtMs(ms?: number): string {
  if (ms === undefined || ms === null || ms < 0) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return uiText('{0}秒', [(ms / 1000).toFixed(1)]);
  const m = Math.floor(ms / 60000); const s = Math.round((ms % 60000) / 1000);
  return uiText('{0}分{1}秒', [m, s]);
}

/** 起止时刻 → 耗时；缺一头或倒序（老账/异常账）就空着，绝不硬算出负数。 */
export function fmtDur(start?: number, end?: number): string {
  if (!start || !end || end < start) return '';
  return fmtMs(end - start);
}

/** 一次运行的成本一行：耗时 · 步数 · 识图次数（老账没有的字段显示「—」）。 */
export function costLine(c: { duration_ms?: number; step_count?: number; vision_calls?: number } | undefined | null): string {
  if (!c) return '';
  return uiText('{0} · {1} 步 · 识图 {2} 次', [fmtMs(c.duration_ms), c.step_count ?? '—', c.vision_calls ?? '—']);
}

/** 时间戳 → 「MM-DD HH:mm」（历史列表、审计行）。 */
export function fmtRunTime(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 相对时间（刚刚/N 分钟前/N 小时前，超过一天回落到具体时刻）。now 可注入便于离线测试。 */
export function relTime(ms?: number, now: number = Date.now()): string {
  if (!ms) return '';
  const d = now - ms;
  if (d < 60_000) return uiText('刚刚');
  if (d < 3600_000) return uiText('{0} 分钟前', [Math.floor(d / 60000)]);
  if (d < 86400_000) return uiText('{0} 小时前', [Math.floor(d / 3600000)]);
  return fmtRunTime(ms);
}

// ── 运行账摘要 ────────────────────────────────────────────────────────────
/** 一条运行账里这一族只关心的字段（组件的 RunRecord 结构上就满足它）。 */
export interface RunLike {
  status?: string; started_at?: number; finished_at?: number; duration_ms?: number;
  step_count?: number; vision_calls?: number; verified?: number; steps?: unknown[];
}

/** 历史区成功率（近 N 次）+ 顶部一行成本汇总（最近一次·真计量，老账没有显示「—」）。 */
export function runsSummaryOf(runs: readonly RunLike[]): string {
  const rs = runs;
  if (!rs.length) return '';
  const ok = rs.filter((x) => x.status === 'succeeded').length;
  const waiting = rs.filter((x) => x.status === 'waiting').length;
  const last = rs[0];
  return uiText('近 {0} 次：成功 {1} · 失败 {2} · 暂停 {3} · 上次运行 {4}', [rs.length, ok, rs.length - ok - waiting, waiting, costLine(last)]);
}

/** 最近一次真跑起来过的运行，能接着跑的只有它（与引擎 latest_run 同一口径）。runs 按接口给的顺序，新的在后。 */
export function latestRanOf<R extends { not_started?: boolean }>(runs: readonly R[]): R | undefined {
  return [...runs].reverse().find((r) => !r.not_started);
}

/** 接着跑之前要请用户重新填的凭据名。
 *  given＝这次已经带上的内容（刚在结果栏里填的 input）：有值的不再问一遍，口径与引擎续跑前的检查一致。 */
export function refillNamesOf(runs: ReadonlyArray<{ status?: string; not_started?: boolean; resume_refill?: string[] }>, given: Record<string, unknown> = {}): string[] {
  const last = latestRanOf(runs);
  const names = last && last.status === 'waiting' ? last.resume_refill || [] : [];
  return names.filter((n) => (given[n] ?? '') === '');
}

/** 填参卡上一项变量的声明（与 Flow.variables 的每一项同形）。 */
export interface RunVarSpec { desc?: string; type?: string; default?: string }

/** 续跑前重新填的几项，填参卡怎么显示：流程声明过类型的照原类型填（列表填完还是列表），没声明过的按密码填。 */
export function refillSpecsOf(names: readonly string[], declared: Record<string, RunVarSpec> | undefined): Record<string, RunVarSpec> {
  return Object.fromEntries(names.map((n) => [n, { ...declared?.[n], type: declared?.[n]?.type || 'credential' }]));
}

/** 续跑前的填参卡。屏幕上已经开着别的卡（cardOpen）就不弹，返回要告诉用户的话：盖掉会丢了他填到一半的内容，
 *  两个流程有同名变量时，还会把那个流程的密码接着填进这张卡。 */
export function refillCardOf<F extends { name: string; variables?: Record<string, RunVarSpec> }>(
  flow: F, names: readonly string[], resume: Record<string, unknown>, cardOpen: boolean,
): (F & { resume: Record<string, unknown>; variables: Record<string, RunVarSpec> }) | string {
  if (cardOpen) return uiText('「{0}」还没有继续：它有内容要重新填。请先处理完打开着的这张卡，再点一次「{1}」的继续', [flow.name, flow.name]);
  return { ...flow, resume, variables: refillSpecsOf(names, flow.variables) };
}

/** 填参卡上填的文字 → 运行变量：列表按行或逗号拆开；留空用默认值，没有默认值就不带。 */
export function runVarsOf(specs: Record<string, RunVarSpec>, typed: Record<string, string>): Record<string, unknown> {
  const vars: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(specs)) {
    const raw = (typed[k] || '').trim() || String(spec?.default || '').trim();
    if (!raw) continue;
    vars[k] = spec?.type === 'list' ? raw.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean) : raw;
  }
  return vars;
}

/** 成功后自动触发的那几个流程各自怎么样了，先跑的在前。没跑、没跑成的带上原因；连是哪个流程都没查到的，只有原因。 */
export function chainText(chain: ReadonlyArray<{ flow_name?: string; status?: string; reason?: string }>): string {
  return chain.map((c) => !c.flow_name ? c.reason || '' : `「${c.flow_name}」${c.status === 'skipped' ? uiText('没有跑') : RUN_STATUS_LABEL[c.status || ''] || c.status || ''}${c.reason ? `（${c.reason}）` : ''}`).join(' → ');
}

/** 做好了却没能保存下来的文件，合成一句话；都保存好了就是空串。 */
export function lostFilesText(files: ReadonlyArray<{ name?: string; url?: string; error?: string }> | undefined): string {
  const lost = (files || []).filter((f) => !f.url);
  return lost.length ? uiText('有 {0} 个做好的文件没有保存下来：{1}', [lost.length, lost.map((f) => `「${f.name || '文件'}」${f.error ? `（${f.error}）` : ''}`).join('、')]) : '';
}

/** 这批运行账里还有多少步「待核对」（批量确认的分母）。 */
export function pendingVerifyCountOf(runs: readonly RunLike[]): number {
  return runs.reduce((n, rr) => n + ((rr.steps as Array<{ status?: string }> | undefined) || [])
    .filter((s) => s.status === 'pending_check').length, 0);
}

/** 这批运行账里已核对多少步：账上有汇总数就用汇总数，没有就逐步数（老账兼容不迁移）。 */
export function verifiedCountOf(runs: readonly RunLike[]): number {
  return runs.reduce((n, rr) => n + (rr.verified || ((rr.steps as Array<{ status?: string }> | undefined) || [])
    .filter((s) => s.status === 'verified').length), 0);
}

/** 审计一行：时刻 + 谁 + 动作中文 +「流程名」+ 摘要（动作没登记就回显原文，绝不空着）。 */
export interface AuditEntry { at: number; user: string; action: string; flow: string; summary: string }
export function auditLine(e: AuditEntry): string {
  return `${fmtRunTime(e.at)}　${e.user}　${AUDIT_ACTION_LABEL[e.action] || e.action}「${e.flow}」　${e.summary}`;
}

// ── 干跑报告文本（复制到剪贴板的那一份）────────────────────────────────────
export interface DryStep { index: number; id: string; kind: string; risk: string; status: 'passed' | 'problem'; notes: string[]; params_brief?: string }
export interface DryReport { flow_name?: string; steps?: DryStep[]; total?: number; issues?: number }
/** 干跑报告 → 纯文本（第二行那句「不真执行/不联网」是话术口径，别在别处另写一份）。 */
export function dryReportText(d: DryReport | null): string {
  if (!d) return '';
  const lines = [uiText('干跑报告：{0}（{1} 步 · {2} 处问题）', [d.flow_name || '', d.total || 0, d.issues || 0])];
  lines.push(uiText('（干跑=按执行顺序推演，不真执行任何动作、不联网）'));
  for (const s of d.steps || []) {
    lines.push(`${s.status === 'problem' ? '✗' : '✓'} ${s.index + 1}. ${s.kind}${s.params_brief ? `（${s.params_brief}）` : ''}${s.notes.length ? '——' + s.notes.join('；') : ''}`);
  }
  return lines.join('\n');
}

// ── 批量运行的三句人话 ────────────────────────────────────────────────────
/** 预演确认页里那条「变量默认值」摘要：最多列 4 个，超了如实说共几个（绝不静默截断）。 */
export function batchVarsBrief(f: { variables?: Record<string, { default?: string } | undefined> }): string {
  const ents = Object.entries(f.variables || {});
  if (!ents.length) return '—';
  return ents.slice(0, 4).map(([k, spec]) => {
    const dv = String(spec?.default || '').trim();
    return `${k}${dv ? '=' + dv.slice(0, 12) : ''}`;
  }).join(' · ') + (ents.length > 4 ? (' ' + uiText('…共{0}个', [ents.length])) : '');
}

/** 预演确认页顶部一句风险汇总：几个含高危、几个定位器易碎；都没有就明说可以放心跑。 */
export function batchConfirmSummary(rows: ReadonlyArray<{ highRisk: number; fragile: number }>): string {
  const high = rows.filter((r) => r.highRisk > 0).length;
  const frag = rows.filter((r) => r.fragile > 0).length;
  const bits: string[] = [];
  if (high) bits.push(uiText('{0} 个含高危步骤', [high]));
  if (frag) bits.push(uiText('{0} 个定位器易碎', [frag]));
  return bits.length ? uiText('其中 {0}——跑之前心里有数', [bits.join(' · ')]) : uiText('{0} 个流程都没有高危步骤和易碎定位，可以放心跑', [rows.length]);
}

/** 批量跑完的汇总一行：成/败分开数，暂停与停止归「其他」（绝不并进失败），没收到结果的单列，提前结束的写明原因。 */
export function batchSummaryOf(
  b: { items: ReadonlyArray<{ status: string }>; startedAt: number; stoppedByFail: boolean; n?: number; quit?: boolean } | null,
  now: number = Date.now(),
): string {
  if (!b) return '';
  const okN = b.items.filter((x) => x.status === 'succeeded').length;
  const failN = b.items.filter((x) => x.status === 'failed').length;
  const lostN = b.items.filter((x) => x.status === 'lost').length;
  const otherN = b.items.length - okN - failN - lostN;
  const bits = [uiText('批量跑完：{0} 个 · 成 {1} · 败 {2}', [b.items.length, okN, failN])];
  if (otherN > 0) bits.push(uiText('其他（暂停/停止）{0}', [otherN]));
  if (lostN > 0) bits.push(uiText('没收到结果 {0}', [lostN]));
  bits.push(uiText('总耗时 {0}', [fmtMs(now - b.startedAt)]));
  if (b.stoppedByFail) bits.push(uiText('（失败即停：后面的没再跑）'));
  else if (b.quit && (b.n || 0) > b.items.length) bits.push(uiText('（您选了不再往下跑：还有 {0} 个没跑）', [(b.n || 0) - b.items.length]));
  return bits.join(' · ');
}

// ── 同一流程两次运行并排对比（2026-08-18·纯前端）────────────────────────────
export interface CmpStep { kind?: string; status?: string; detail?: string; duration_ms?: number }
export interface CmpRow { i: number; a?: CmpStep; b?: CmpStep; diff: boolean; worse: boolean; slower: boolean }

/** 勾中的两条运行账 → 按开始时刻排序的（旧, 新）。不是恰好两条就返回空对（界面不出对比）。 */
export function pickCmpPair<T extends RunLike>(runs: readonly T[], sel: ReadonlySet<number>): { a?: T; b?: T } {
  const idx = [...sel];
  if (idx.length !== 2) return {};
  const [x, y] = idx.map((i) => runs[i]).sort((p, q) => (p?.started_at || 0) - (q?.started_at || 0));
  return { a: x, b: y };
}

/** 逐步并排：按下标对齐，缺的那边算「（无此步）」；差异/变糟/明显变慢三个标记各自独立。 */
export function buildCmpRows(a?: RunLike, b?: RunLike): CmpRow[] {
  const as = (a?.steps || []) as CmpStep[];
  const bs = (b?.steps || []) as CmpStep[];
  const n = Math.max(as.length, bs.length);
  const rows: CmpRow[] = [];
  for (let i = 0; i < n; i++) {
    const pa = as[i]; const pb = bs[i];
    const sa = pa?.status || uiText('（无此步）');
    const sb = pb?.status || uiText('（无此步）');
    // 逐步耗时（2026-08-18）：这轮比上轮慢得多（>2 倍且 >1 秒·老记录没有耗时不算）→ 点名
    const slower = pa?.duration_ms !== undefined && pb?.duration_ms !== undefined
      && pb.duration_ms > pa.duration_ms * 2 && pb.duration_ms - pa.duration_ms > 1000;
    rows.push({ i, a: pa, b: pb, diff: sa !== sb, worse: sb === 'failed' && sa !== 'failed', slower });
  }
  return rows;
}

/** 单步耗时给人看（老账没有耗时就「—」）。 */
export function cmpDur(s?: CmpStep): string {
  return s?.duration_ms !== undefined ? fmtMs(s.duration_ms) : '—';
}

/** 对比头一行：两次运行各自的时刻（状态·耗时）。 */
export function cmpSummaryText(a?: RunLike, b?: RunLike): string {
  if (!a || !b) return '';
  const f = (r: RunLike | undefined) => `${RUN_STATUS_LABEL[r?.status || ''] || r?.status || ''}${fmtDur(r?.started_at, r?.finished_at) ? '·' + fmtDur(r?.started_at, r?.finished_at) : ''}`;
  return uiText('{0}（{1}）　对比　{2}（{3}）', [fmtRunTime(a.started_at), f(a), fmtRunTime(b.started_at), f(b)]);
}

/** 对比结论一句：多了几个失败步、哪几步明显变慢、整轮是不是变长；都没有就明说两轮一致。 */
export function cmpDiffNoteText(rows: readonly CmpRow[], a?: RunLike, b?: RunLike): string {
  const worse = rows.filter((r) => r.worse).length;
  const slower = (() => {
    if (!a?.duration_ms || !b?.duration_ms) return false;
    return b.duration_ms > a.duration_ms * 1.5 && b.duration_ms - a.duration_ms > 5000;
  })();
  const bits: string[] = [];
  if (worse) bits.push(uiText('这轮多了 {0} 个失败步', [worse]));
  const slowSteps = rows.filter((r) => r.slower);
  if (slowSteps.length) bits.push(uiText('第 {0} 步这轮明显变慢', [slowSteps.map((r) => r.i + 1).join('、')]));
  if (slower) bits.push(uiText('这轮耗时明显变长'));
  if (!bits.length) bits.push(uiText('两轮逐步骤状态一致'));
  return bits.join('；');
}
