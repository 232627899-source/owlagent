<script setup lang="ts">
import { ui } from '../i18n/ui';
/**
 * RPA 流程自动化面板（第十大类插件·用户 2026-08-16）。
 * 流程列表 + 创建 + 状态转移 + 手动执行 + 录制事件转换。
 */
import { ref, onMounted, onBeforeUnmount, watch, computed, nextTick, provide } from 'vue';
import { downloadJsonFile, saveBlob } from '../utils/textfile';
import { copyText } from '../utils/clipboard';
import { apiGet, apiPost, apiDelete, apiPut, NETWORK_ERR } from '../api/client';
import { useAuthStore } from '../stores/auth';
import { fragileStepCount, buildHealthReport, healthReportText, BUILTIN_VARS as HEALTH_BUILTIN_VARS } from '../utils/rpaHealth';
import { groupKeyOf, filterFlows, buildGroupChips, buildFlowGroups, existingGroupsOf, pacingLabelFor, buildVerDiff } from '../utils/rpaformat';
import { desktopCard, isDeleteKey, keyLabel, type DesktopCard, type DesktopStatus } from '../utils/rpaDesktop';
import { compareRecording, pickPrevFlow, type RecCmpResult } from '../utils/rpaRecCompare';
// 下面六份都是 2026-09-10 从本文件拆出的纯逻辑（同 rpaformat 的路子）：组件只留状态、取数与薄包装，
// 数学/文案/校验全在 utils 里独立可测；名字一律沿用原名，模板写法一字未改。
import { RUN_STATUS_LABEL, STEP_STATUS_LABEL, PACING_OPTIONS, NOTIFY_CHANNEL_OPTIONS } from '../utils/rpaOptions';
import { fmtDur, runsSummaryOf, refillNamesOf, refillCardOf, runVarsOf, pendingVerifyCountOf, verifiedCountOf, auditLine, dryReportText, batchVarsBrief, batchSummaryOf, pickCmpPair, buildCmpRows, cmpSummaryText, cmpDiffNoteText, type AuditEntry, type DryReport, type CmpRow } from '../utils/rpaRunFmt';
import { cardToManualRow, recEventToManualRow, recNoteOf, buildManualMarkdown, withLabel, type RecPreviewEvent, type ManualRow } from '../utils/rpaRecView';
import { kindLabelIn, tplRiskSummaryOf, type TplPreviewStep } from '../utils/rpaTplVars';
import { overviewStatsOf, buildCalCells, summarizeOverview, ovTrendMaxOf, buildChainLines, type OvRunRec, type OvTopFlow } from '../utils/rpaOverview';
import { coerceVal, isDisabled, loopDepthAt, filterModules } from '../utils/rpaBuilderBits';
// C21 拆分（2026-09-22）：模板与样式按区域搬进 rpa/*.vue，脚本留在这里、经 provide 注入同名状态 / 函数；类型搬到 rpa/types.ts。
import RpaTopBar from './rpa/RpaTopBar.vue';
import RpaPalette from './rpa/RpaPalette.vue';
import RpaBuilder from './rpa/RpaBuilder.vue';
import RpaCalendarOverview from './rpa/RpaCalendarOverview.vue';
import RpaFlowList from './rpa/RpaFlowList.vue';
import RpaOverlays from './rpa/RpaOverlays.vue';
import RpaRunPane from './rpa/RpaRunPane.vue';
import { RPA_TOP_BAR_CTX, RPA_PALETTE_CTX, RPA_BUILDER_CTX, RPA_CALENDAR_OVERVIEW_CTX, RPA_FLOW_LIST_CTX, RPA_OVERLAYS_CTX, RPA_RUN_PANE_CTX } from './rpa/ctx';
import type { Flow, RunResult, PrecheckReport, FlowVersion, VerDiff, CalItem, TplHeatRow, TplSummary, TplDetail, BuilderField, RpaModule, BuilderStep, ModuleGroup, NotifySettings, BatchConfirmRow, RunFile, RunRecord, RunVarsFlow, TourStep, BrowseData, BrowseEntry } from './rpa/types';
import { createAsyncScope, createScopedPoller, oncePerKey } from '../utils/asyncScope';
import { createObjectUrlScope } from '../utils/objectUrlScope';
import { batchFor, createRunBoard, followRun, inputToAsk, openRun, runBatch, startOnce, stopOnBoard, trialStep, useFlowList, useRepairs, useWaitingInput, watchElsewhere, type StepTrial } from '../utils/rpaRunBoard';

const emit = defineEmits<{ (e: 'close'): void; (e: 'analyze', flowName: string): void }>();
const asyncScope = createAsyncScope();
const objectUrls = createObjectUrlScope();


const error = ref('');
const { flows, loading, failed: loadFailed, load: loadFlows, refresh: refreshFlows } = useFlowList(() => apiGet('/api/rpa/flows'), (why) => { error.value = why; });
const okMsg = ref('');
// 成功提示 4.5 秒自动淡出（2026-08-18：常驻胶囊会盖住工具栏右端的按钮·真机点不动「收起」；
// 错误提示保留常驻——出了红字该让人慢慢看清楚）
let okTimer = 0;
watch(okMsg, (v) => {
  window.clearTimeout(okTimer);
  if (v) okTimer = window.setTimeout(() => { okMsg.value = ''; }, 4500);
});
onBeforeUnmount(() => window.clearTimeout(okTimer));
const board = createRunBoard();
const { running, busy, here: runningHere } = board;
const showRun = ref(false);
const createOpen = ref(false);
const createName = ref('');
const createJson = ref('');
const createErr = ref('');

async function load(): Promise<void> {
  error.value = '';
  await loadFlows();
}
const flowsPoller = createScopedPoller(asyncScope, 'flows-poll', async () => { await refreshFlows(); }, 5000);
const batch = batchFor(useAuthStore().user?.username || '');
watchElsewhere(flows, runningHere, batch, flowsPoller);

async function transition(id: string, status: string): Promise<void> {
  busy.value = true;
  okMsg.value = '';
  error.value = '';
  try {
    await apiPost(`/api/rpa/flows/${encodeURIComponent(id)}/transition`, { status });
    const what: Record<string, string> = { testing: ui('转入测试'), draft: ui('退回草稿'), review: ui('提交复核'), published: ui('发布'), disabled: ui('停用'), archived: ui('归档') };
    okMsg.value = ui('已{0}', [what[status] || (ui('切换到「') + status + '」')]);
    await load();
  } catch (e) {
    error.value = (e as Error).message || ui('操作失败');
  } finally {
    busy.value = false;
  }
}

// ── 执行传参 / 暂停续跑（2026-08-16 第五轮）──
const runVarsFlow = ref<RunVarsFlow | null>(null);   // 正在为哪个流程填执行参数（从头执行，或接着上次暂停的地方跑）
const runVars = ref<Record<string, string>>({});
const runErr = ref('');
const resuming = ref<Set<string>>(new Set()); // 正在接着跑的流程：点下去就算，到跑完、或弹出卡片等用户为止。这期间再点不重复发，按钮也置灰

// ── 就绪预检（2026-08-19·回放稳定三件套之一）：真跑（执行/续跑/保存并试跑/试跑此步）前先只读预检——
//    有 ⚠ 项弹小卡（项+一句话后果+「仍然执行/去处理一下」），没有直接开跑不打扰（能默认别勾选·极简）。
//    预检自身失败绝不拦路（只读检查挂了不该挡执行）；干跑不预检（本来就不真执行）。
const precheckCard = ref<{ title: string; report: PrecheckReport; proceed: () => void | Promise<void> } | null>(null);
async function precheckThen(flowId: string, steps: Array<Record<string, unknown>> | null, title: string, proceed: () => void | Promise<void>): Promise<void> {
  try {
    const r = flowId
      ? await apiPost<PrecheckReport & { ok?: boolean }>(`/api/rpa/flows/${encodeURIComponent(flowId)}/precheck`, {})
      : await apiPost<PrecheckReport & { ok?: boolean }>('/api/rpa/precheck', { steps: steps || [] });
    const report: PrecheckReport = {
      issues: Array.isArray(r.issues) ? r.issues : [],
      granted: r.granted || [], missing: r.missing || [], screen: r.screen || null,
    };
    if (report.issues.length) { precheckCard.value = { title, report, proceed }; return; }
  } catch { /* 预检自己失败绝不拦路——直接开跑 */ }
  await proceed();
}
function precheckGo(): void { // 「仍然执行」
  const c = precheckCard.value;
  precheckCard.value = null;
  void c?.proceed();
}

function runFlow(id: string): void {
  const f = flows.value.find((x) => x.id === id);
  // 声明了输入变量的流程：先弹填参（${变量} 才有值可替）
  if (f?.variables && Object.keys(f.variables).length) {
    runVarsFlow.value = f;
    runVars.value = Object.fromEntries(Object.entries(f.variables || {})
      .filter(([, sp]) => (sp as { default?: string })?.default)
      .map(([k, sp]) => [k, String((sp as { default?: string }).default || '')])); // 2026-08-18：默认值预填（凭据型编辑器不落默认，防明文回显）
    runErr.value = '';
    return;
  }
  void doRun(id, {});
}

/** SSE 流式执行（2026-08-16 第六轮）：引擎每步落定就推过来，右栏逐步点亮——长流程不再干等。返回这一次自己的结果。 */
async function streamRun(id: string, body: Record<string, unknown>): Promise<RunResult> {
  if (body.resume) resuming.value.add(id); // 从预检卡点「仍然执行」过来的，也要占上
  showRun.value = true;
  runDrawer.value = true; // 窄屏（≤1080）试跑栏收成抽屉：发起执行就自动展开——失败态/进度绝不能藏在屏外（2026-08-19 真机）
  const fname = flows.value.find((x) => x.id === id)?.name || '';
  const seat = openRun(board, { flow_id: id, flow_name: fname, status: 'running', steps: [] });
  const token = useAuthStore().token;
  const refused = await followRun(seat, () => fetch(`/api/rpa/flows/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }).catch(() => { throw new Error(NETWORK_ERR); }), fname, (text) => { okMsg.value = text; }); // 引擎要用户当场知道的提醒（如急停热键没装上、改点网页停止）
  if (refused) seat.giveBack();
  if (body.resume) resuming.value.delete(id);
  if (runsOpen.value === id) void refreshRuns(id); // 历史区开着就原地刷新（P1-01：停止账立刻可见）
  void load(); // 刷流程卡的「上次执行」徽章
  if (refused) error.value = ui('「{0}」这次没有执行：{1}', [fname, refused]);
  return seat.close();
}

const starting = new Set<string>(); // 点了执行、还在预检的流程
async function doRun(id: string, vars: Record<string, unknown>): Promise<void> {
  await startOnce(starting, id, (go) => precheckThen(id, null, ui('执行前预检'), go), () => streamRun(id, vars));
}

function submitRunVars(): void {
  const f = runVarsFlow.value;
  if (!f) return;
  const vars = runVarsOf(f.variables || {}, runVars.value);
  const { id, resume } = f;
  runVarsFlow.value = null;
  if (resume) void oncePerKey(resuming.value, id, () => doRun(id, { ...resume, ...vars }));
  else void doRun(id, vars);
}

/** 接着跑之前先看它停在哪：在等人填内容的，放进结果栏请用户填；有密码要重新填的（上次填的没能留底），弹填参卡只填这几项。都没有就直接跑。
 *  查的时候按钮还在屏幕上，所以一点下去就先占住：双击、连按回车只算一次，否则后面的步骤会执行两遍。 */
async function resumeOrRefill(id: string, resume: Record<string, unknown>, go: () => Promise<void>): Promise<void> {
  await oncePerKey(resuming.value, id, async () => {
    let runs: RunRecord[];
    try {
      const r = await apiGet<{ runs?: RunRecord[]; error?: string }>(`/api/rpa/flows/${encodeURIComponent(id)}/runs?n=20`);
      if (r.error) throw new Error(r.error);
      runs = r.runs || [];
    } catch (e) { // 不知道它是不是在等人填内容，不能就这么往下跑
      error.value = ui('还没有继续：没查到这个流程停在哪一步（{0}）。请再点一次「继续」', [(e as Error).message]);
      return;
    }
    const f = flows.value.find((x) => x.id === id);
    const ask = inputToAsk(id, f?.name || '', runs, resume);
    if (ask) {
      openRun(board, ask);
      showRun.value = true;
      runDrawer.value = true;
      okMsg.value = ui('「{0}」在等您填内容：请在执行结果里填好，再点「提交并继续」', [ask.flow_name]);
      return;
    }
    const names = refillNamesOf(runs, resume);
    if (!f || !names.length) { await go(); return; }
    const card = refillCardOf(f, names, resume, !!runVarsFlow.value || !!precheckCard.value);
    if (typeof card === 'string') { error.value = card; return; }
    runVars.value = {};
    runVarsFlow.value = card;
  });
}

async function resumeRun(id: string): Promise<void> {
  await resumeOrRefill(id, { resume: true }, () => precheckThen(id, null, ui('继续执行前预检'), async () => { await streamRun(id, { resume: true }); }));
}

// ── 第七轮（2026-08-16）：复制/改名/保存并试跑/定时执行/历史逐步复盘 ──
async function duplicateFlow(f: Flow): Promise<void> {
  try {
    const r = await apiGet<{ flow?: Record<string, unknown> }>(`/api/rpa/flows/${encodeURIComponent(f.id)}`);
    if (!r.flow) return;
    const copy: Record<string, unknown> = { ...r.flow, name: `${f.name}（副本）` };
    delete copy.id; delete copy.status; delete copy.version; delete copy.created_at; delete copy.updated_at;
    await apiPost('/api/rpa/flows', copy);
    okMsg.value = ui('已复制出「{0}」（草稿）', [copy.name]);
    await load();
  } catch (e) { error.value = (e as Error).message; }
}

const renamingId = ref('');
const renamingText = ref('');
function startRename(f: Flow): void { renamingId.value = f.id; renamingText.value = f.name; }
async function submitRename(): Promise<void> {
  const id = renamingId.value;
  const name = renamingText.value.trim();
  renamingId.value = '';
  if (!name) return;
  try {
    await apiPut(`/api/rpa/flows/${encodeURIComponent(id)}`, { name });
    okMsg.value = ui('已改名');
    await load();
  } catch (e) { error.value = (e as Error).message; }
}

async function builderSaveAndRun(): Promise<void> {
  builderBusy.value = true;
  try {
    const flow = buildFlowFromCards();
    const okToSave = await builderValidate();
    if (!okToSave) return;
    let fid = builderEditId.value;
    if (fid) {
      // T161（2026-09-05）：引擎 update 是 merge 语义——不显式送 variables，用户在编排器里加/改/删的
      //   输入变量永远落不了盘（旧值原样回来）。显式空对象＝用户确实一个变量都不要了。
      await apiPut(`/api/rpa/flows/${encodeURIComponent(fid)}`, { name: flow.name, steps: flow.steps, variables: flow.variables ?? {} });
    } else {
      const r = await apiPost<{ flow?: Flow }>('/api/rpa/flows', flow);
      fid = r.flow?.id || '';
    }
    builderOpen.value = false;
    builderDirty.value = false;
    await load();
    // T161：原先算了一份 vars 却拿空对象空跑（${变量} 原样留在参数里）——改走既有 runFlow：
    //   有变量→弹填参卡（默认值预填）；没变量→照旧直接跑。对「没变量的流程」行为逐字不变。
    if (fid) runFlow(fid);
  } catch (e) { builderErr.value = (e as Error).message; }
  finally { builderBusy.value = false; }
}

// 定时执行：一键把这个流程挂进定时任务（到点对话执行器自动调 rpa_run_flow 跑它——插件协作落地）
const scheduleFlow = ref<Flow | null>(null);
const scheduleText = ref('0 8 * * *'); // 默认每天早上 8 点（常用 cron 预设表 schedulePresets 在 utils/rpaOptions）
async function submitSchedule(): Promise<void> {
  const f = scheduleFlow.value;
  if (!f) return;
  try {
    const varBits = Object.entries(scheduleVars.value)
      .filter(([k, v]) => k && String(v).trim())
      .map(([k, v]) => `${k}=${String(v).trim()}`);
    const varClause = varBits.length ? `，运行变量：${varBits.join('；')}` : '';
    await apiPost('/api/jobs', {
      name: `定时跑「${f.name}」`,
      schedule: scheduleText.value.trim(),
      prompt: `立即执行：调用 rpa_run_flow 工具运行 RPA 流程「${f.name}」（流程 id：${f.id}）${varClause}。不要反问、不要再登记定时任务，跑完把关键结果简短汇报给我。`,
      output: '新建对话窗口',
    });
    okMsg.value = ui('已挂进定时任务（到点自动跑，结果发到新对话窗口）——在「定时任务」面板可管理');
    scheduleFlow.value = null;
  } catch (e) { error.value = (e as Error).message; }
}

// ── 回放节奏（2026-08-19·回放稳定三件套之二）：流程级 desktop 动作间隔。
//    真机连打会丢焦/丢键——三档：0 紧凑 / 300 默认 / 1000 稳；存进流程 pacing_ms，引擎执行时照它留空档。
const pacingFlow = ref<Flow | null>(null);
const pacingBusy = ref(false);
// 三档节奏表 PACING_OPTIONS 在 utils/rpaOptions（模板下拉与下面的标签数学同一份）
function pacingLabelOf(f: Flow): string {
  return pacingLabelFor(f.pacing_ms, PACING_OPTIONS); // 标签数学拆到 utils/rpaformat（可独立单测）
}
async function setPacing(ms: number): Promise<void> {
  const f = pacingFlow.value;
  if (!f) return;
  pacingBusy.value = true;
  try {
    await apiPut(`/api/rpa/flows/${encodeURIComponent(f.id)}`, { pacing_ms: ms });
    okMsg.value = ui('「{0}」回放节奏已调为「{1}」', [f.name, pacingLabelOf({ ...f, pacing_ms: ms })]);
    pacingFlow.value = null;
    await load();
  } catch (e) { error.value = (e as Error).message; }
  finally { pacingBusy.value = false; }
}

// 历史逐步复盘：点某次运行展开逐步账
const runDetailIdx = ref(-1);
function toggleRunDetail(i: number): void { runDetailIdx.value = runDetailIdx.value === i ? -1 : i; }

// ── 第九轮（2026-08-17）：执行可停止 / 单步试跑 / 折叠记忆 ──
const stopping = ref<Set<string>>(new Set()); // 正在停的流程
async function stopRun(id: string): Promise<void> {
  await oncePerKey(stopping.value, id, async () => {
    const why = await stopOnBoard(board, id, () => apiPost<{ ok?: boolean; error?: string }>(`/api/rpa/flows/${encodeURIComponent(id)}/stop`, {}));
    const name = flows.value.find((x) => x.id === id)?.name || '';
    void load(); // 流程卡上还给不给「停止」，以后台说的为准
    if (why) error.value = ui('「{0}」没停成：{1}', [name, why]);
  });
}

// 单步试跑（调参数不用整跑·产物不落盘只看回执）——也是真跑，先过同一份只读预检
const stepTrial = ref<Record<number, StepTrial>>({});
async function tryStep(i: number): Promise<void> {
  const one = (buildFlowFromCards().steps as Array<Record<string, unknown>>)[i];
  await precheckThen('', [one], ui('试跑此步前预检'), () => { void doTryStep(i, one); });
}
async function doTryStep(i: number, one: Record<string, unknown>): Promise<void> {
  stepTrial.value[i] = { busy: true, text: '', ok: false };
  stepTrial.value[i] = await trialStep(apiPost, one);
}

// 模块库分组折叠状态记忆（下次打开照旧）
function toggleGroup(cat: string): void {
  if (collapsedGroups.value.has(cat)) collapsedGroups.value.delete(cat);
  else collapsedGroups.value.add(cat);
  localStorage.setItem('rpa.collapsed', JSON.stringify([...collapsedGroups.value]));
}

// ── 第十轮（2026-08-17）：${} 变量补全 / 流程搜索 / 步骤运行中即时态 ──
// 2026-08-18 升级：插入器浮层贴到具体输入框下方（记光标位·按光标处替换·不只认串尾），
// 候选带变量说明；能力模块（plugin.call）的文字参数框也接上同一插入器。
const varSug = ref<{ step: number; key: string; caret: number; items: Array<{ name: string; desc: string }> } | null>(null);
// 内置变量清单已收进 utils/rpaHealth（与体检报告同一份·2026-08-18）
const BUILTIN_VARS = HEALTH_BUILTIN_VARS;
function onVarInput(sIdx: number, key: string, ev: Event): void {
  builderDirty.value = true; // 字段编辑也算改动
  const el = ev.target as HTMLInputElement | HTMLTextAreaElement;
  const v = el.value || '';
  const caret = el.selectionStart ?? v.length;
  const m = /\$\{(\w*)$/.exec(v.slice(0, caret));
  if (!m) { varSug.value = null; return; }
  const pool: Array<{ name: string; desc: string }> = [];
  const seen = new Set<string>();
  for (const x of builderVars.value) {
    const n = x.name.trim();
    if (n && !seen.has(n)) { seen.add(n); pool.push({ name: n, desc: (x.desc || '').trim() }); } // 已声明的变量排最前
  }
  for (const [n, d] of BUILTIN_VARS) if (!seen.has(n)) pool.push({ name: n, desc: d });
  const hits = pool.filter((x) => x.name.startsWith(m[1]) && x.name !== m[1]).slice(0, 8);
  varSug.value = hits.length ? { step: sIdx, key, caret, items: hits } : null;
}
function pickVar(sIdx: number, key: string, name: string): void {
  const sug = varSug.value;
  const cur = String(builderSteps.value[sIdx].values[key] ?? '');
  const caret = sug && sug.step === sIdx && sug.key === key ? sug.caret : cur.length;
  const head = cur.slice(0, caret).replace(/\$\{\w*$/, '${' + name + '}');
  builderSteps.value[sIdx].values[key] = head + cur.slice(caret);
  varSug.value = null;
}
function hideVarSugLater(): void { setTimeout(() => { varSug.value = null; }, 180); }

// 流程卡健康徽章的「易碎定位器」判定已收进 utils/rpaHealth.fragileStepCount（与「体检」报告同一份，绝不复制两份·2026-08-18）。

// ── 流程健康体检（2026-08-18）：顶栏「体检」按钮一键扫全部流程，弹层出中文报告 ──
const healthOpen = ref(false);
const healthData = ref<ReturnType<typeof buildHealthReport> | null>(null); // 打开时算一次（纯前端·数据列表已有）
const healthCopied = ref(false);
let healthCopyTimer = 0;
function openHealth(): void {
  healthData.value = buildHealthReport(flows.value as Parameters<typeof buildHealthReport>[0]);
  healthCopied.value = false;
  healthOpen.value = true;
}
/** 复制一段文字，没复制成就说出来。用局域网 http 地址打开时没有剪贴板接口，copyText 会换另一种办法。 */
async function copyOut(text: string, done: () => void): Promise<void> {
  if (await copyText(text)) done();
  else error.value = ui('没能复制，请手动选中后复制。');
}
function copyHealthReport(): void {
  const text = healthReportText(healthData.value || buildHealthReport(flows.value as Parameters<typeof buildHealthReport>[0]));
  void copyOut(text, () => {
    healthCopied.value = true;
    window.clearTimeout(healthCopyTimer);
    healthCopyTimer = window.setTimeout(() => { healthCopied.value = false; }, 2500);
  });
}
onBeforeUnmount(() => window.clearTimeout(healthCopyTimer));

// 一键在高危步骤前插入「人工审批」模块（用户：提示不如替我做）
function insertApprovalBefore(i: number): void {
  snapshotSteps();
  const mod = findModule('approval.request');
  if (!mod) return;
  const card = moduleToCard(mod, i);
  card.values.reason = '这一步是高危操作，请确认后放行';
  builderSteps.value.splice(i, 0, card);
  builderErr.value = '';
  okMsg.value = ui('已在高危步骤前插入「人工审批」');
}

// 键盘流（2026-08-18 收成一套编排器快捷键）：Esc 逐层退（关弹层→取消选中→收面板）/
// Ctrl+S 存草稿 / Ctrl+Z 撤销 / Ctrl+Shift+Z·Ctrl+Y 重做 / Ctrl+D 复制选中步 / Delete 删选中步（先确认）。
// 输入框聚焦＝正在打字：除 Esc 外一律不劫持（Ctrl+Z 交给文本框自己撤字）。绝不占 Ctrl+C/V。
const selectedStepId = ref(''); // 编排器当前选中的步骤卡（点卡标题行选中；Esc 取消）
const keysHelpOpen = ref(false); // 「⌨ 快捷键」小提示弹层
function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}
function onKeydown(ev: KeyboardEvent): void {
  if (ev.isComposing || ev.keyCode === 229) return; // 输入法正在拼字：这时的 Esc 是取消候选，不能拿来关弹层或面板
  // Esc：能退的先退——各弹层（体检/干跑/对比/导入/分组/定时/填参/录制预览/截图放大）→ 快捷键小贴士 → 取消选中步骤 → 最后才收整个面板
  // 2026-08-18 加固：此前这些弹层开着时按 Esc 会直接把整个 RPA 面板收掉（弹层还挂在半路）——现在 Esc 一律先关弹层。
  if (ev.key === 'Escape') {
    // ★命中即拦（capture 阶段先于宿主全局链）：每条 return 都先 stopPropagation——宿主链不再同键双收
    //   （2026-09-04 T56 无头实证：快捷键弹层开着按 Esc，弹层和面板一起被关——一击关两层）。
    if (tourStep.value >= 0) { ev.stopPropagation(); tourEnd(); return; } // 导览开着 Esc＝跳过并记住（绝不弹窗轰炸）
    const overlayOpen = importOpen.value || healthOpen.value || dryRunOpen.value || cmpOpen.value
      || moveGroupFlow.value || scheduleFlow.value || runVarsFlow.value || chainFlow.value || !!recShotBig.value || verDiff.value !== null || !!saveTplFlow.value || !!deskCard.value;
    if (overlayOpen) {
      importOpen.value = false; healthOpen.value = false; dryRunOpen.value = false; cmpOpen.value = false;
      moveGroupFlow.value = null; scheduleFlow.value = null; runVarsFlow.value = null; chainFlow.value = null; recShotBig.value = ''; verDiff.value = null;
      saveTplFlow.value = null; deskCard.value = null;
      ev.stopPropagation();
      return;
    }
    if (keysHelpOpen.value) { keysHelpOpen.value = false; ev.stopPropagation(); return; }
    if (recPreview.value) { recPreview.value = null; ev.stopPropagation(); return; }
    if (builderOpen.value && selectedStepId.value) { selectedStepId.value = ''; ev.stopPropagation(); return; }
    // T161（2026-09-05）：编排器开着时，Esc 先过「收起编排器」的脏态确认——辛苦配的步骤/变量不许被一枚 Esc 悄悄吞掉。
    //   点取消＝停在编排器（面板也不关）；点确认或本来就不脏＝照旧一路收整个面板（非脏态行为一字未变）。
    if (builderOpen.value && !closeBuilder()) { ev.stopPropagation(); return; }
    emit('close');
    ev.stopPropagation(); // 面板自身已收（宿主链别再动）
    return;
  }
  if (isTypingTarget(ev.target)) return; // 打字优先，别劫持
  if (!builderOpen.value) return;
  const ctrl = ev.ctrlKey || ev.metaKey;
  const k = ev.key.toLowerCase();
  if (ctrl && k === 's') {
    ev.preventDefault();
    void builderSave();
    return;
  }
  if (ctrl && k === 'z' && !ev.shiftKey) {
    ev.preventDefault();
    undoSteps();
    return;
  }
  if (ctrl && (k === 'y' || (k === 'z' && ev.shiftKey))) {
    ev.preventDefault();
    redoSteps();
    return;
  }
  if (ctrl && k === 'd') {
    // 没选中步骤就不拦浏览器「收藏此页」——只在真有得复制时才接管
    const i = builderSteps.value.findIndex((s) => s.id === selectedStepId.value);
    if (i >= 0) {
      ev.preventDefault();
      duplicateStep(i);
      builderOk.value = ui('已复制第 {0} 步「{1}」（{2} 可撤销）', [i + 1, builderSteps.value[i].label, keyLabel('Ctrl+Z')]);
    }
    return;
  }
  if (isDeleteKey(ev.key) && selectedStepId.value) {
    const i = builderSteps.value.findIndex((s) => s.id === selectedStepId.value);
    if (i >= 0) {
      ev.preventDefault();
      if (window.confirm(ui('删除第 {0} 步「{1}」？（{2} 可撤销）', [i + 1, builderSteps.value[i].label, keyLabel('Ctrl+Z')]))) {
        removeStep(i);
        selectedStepId.value = '';
      }
    }
  }
}
// 点步骤卡标题行＝选中这步（再点别处/Esc 取消）；选中态是 Delete/Ctrl+D 的作用对象
function onStepHeadClick(s: BuilderStep): void {
  selectedStepId.value = s.id;
  s.expanded = !s.expanded;
}

// 执行中当前步骤名（结果栏副标题）；步骤参数胶囊 stepTagTip 在 utils/rpaBuilderBits
function currentStepLabel(): string {
  const r = running.value;
  if (!r || r.status !== 'running') return '';
  const runningStep = [...r.steps].reverse().find((s) => s.status === 'running');
  return runningStep ? ui('正在跑：{0}', [runningStep.kind]) : ui('正在启动…');
}

// 未保存改动提醒（第十七轮）：编排器里有改动没收起时提醒
const builderDirty = ref(false);
const expandDetail = ref<Record<number, boolean>>({}); // 长回执展开态
/** 收起编排器。返回 true＝真收起了；false＝用户在「还有没保存的改动」里点了取消，仍停在编排器（T161：Esc 靠这个返回值决定要不要连面板一起收）。 */
function closeBuilder(): boolean {
  asyncScope.invalidate('builder-navigation');
  // T161：只改了变量（一步没动）同样是用户的输入——守卫必须把它算进来，否则一枚 Esc 就把变量吞了。
  if ((builderDirty.value && (builderSteps.value.length || builderVars.value.length)) || draftChanged()) {
    if (!window.confirm(ui('编排器里还有没保存的改动，确定收起吗？（收起不会丢已保存的流程，但这版改动不保留）'))) return false;
  }
  builderDirty.value = false;
  builderOpen.value = false;
  builderTrail.value = []; // 收起编排器＝退出子流程查看链
  return true;
}

// 流程搜索/筛选
const flowSearch = ref('');
const flowStatusFilter = ref('');
function filteredFlows(): Flow[] {
  // 过滤/分组数学拆到 utils/rpaformat（可独立单测·与组折叠同一口径）
  return filterFlows(flows.value, flowSearch.value, flowStatusFilter.value, groupFilter.value) as Flow[];
}

// ── 流程分组（2026-08-18）：卡归组·列表按组折叠·顶栏组筛选 chip ──
// 刻意不做拖拽换组、不做嵌套组——一个流程只属一个组，移动走「⋯ → 移动到分组」。
// （分组/chip/归拢数学拆到 utils/rpaformat·UNGROUPED 常量同源——组件只留薄包装·模板名不变）
const groupFilter = ref(''); // ''＝全部；UNGROUPED＝未分组；其余＝组名
function groupOf(f: Flow): string { return groupKeyOf(f); }
function groupChips(): Array<{ key: string; label: string; count: number }> { return buildGroupChips(flows.value); }
function flowGroups(): Array<{ key: string; label: string; flows: Flow[] }> {
  return buildFlowGroups(filteredFlows()) as Array<{ key: string; label: string; flows: Flow[] }>;
}
const collapsedFlowGroups = ref<Set<string>>(new Set(
  (() => { try { return JSON.parse(localStorage.getItem('rpa.flowGroupsCollapsed') || '[]') as string[]; } catch { return []; } })()));
function toggleFlowGroup(g: string): void {
  const s = collapsedFlowGroups.value;
  if (s.has(g)) s.delete(g); else s.add(g);
  localStorage.setItem('rpa.flowGroupsCollapsed', JSON.stringify([...s]));
}

// ── 流程归档（2026-08-18·整理用）：不常用的流程可归档——主列表消失、顶栏「已归档」chip 里可看可恢复 ──
// 归档流程绝不被链式触发/批量运行/体检/概览统计波及（引擎侧闸）；被人链指时先解链或换目标（引擎如实拒）。
const archivedView = ref(false);
const { flows: archivedFlows, loading: archLoading, failed: archFailed, load: loadArchived } = useFlowList(() => apiGet('/api/rpa/flows?archived=1'), (why) => { error.value = ui('已归档的{0}', [why]); });
async function toggleArchivedView(): Promise<void> {
  archivedView.value = !archivedView.value;
  if (archivedView.value) await loadArchived();
}
async function archiveFlow(f: Flow): Promise<void> {
  if (!window.confirm(ui('把「{0}」归档？——从主列表收进「已归档」，不再被运行/链式/统计波及，随时可恢复', [f.name]))) return;
  try {
    const r = await apiPost<{ ok?: boolean; error?: string }>(`/api/rpa/flows/${encodeURIComponent(f.id)}/archive`, {});
    if (!r.ok) { error.value = r.error || ui('归档失败'); return; }
    okMsg.value = ui('已归档「{0}」——顶栏「已归档」里可查看或恢复', [f.name]);
    await load();
  } catch (e) { error.value = (e as Error).message; }
}
async function unarchiveFlow(f: Flow): Promise<void> {
  try {
    const r = await apiPost<{ ok?: boolean; error?: string }>(`/api/rpa/flows/${encodeURIComponent(f.id)}/unarchive`, {});
    if (!r.ok) { error.value = r.error || ui('恢复失败'); return; }
    okMsg.value = ui('已把「{0}」恢复回主列表', [f.name]);
    await Promise.all([load(), loadArchived()]);
  } catch (e) { error.value = (e as Error).message; }
}
async function deleteArchivedFlow(f: Flow): Promise<void> {
  if (!window.confirm(ui('彻底删除归档流程「{0}」？（删除后不可恢复）', [f.name]))) return;
  try {
    await apiDelete(`/api/rpa/flows/${encodeURIComponent(f.id)}`);
    archivedFlows.value = archivedFlows.value.filter((x) => x.id !== f.id);
    okMsg.value = ui('已彻底删除「{0}」', [f.name]);
  } catch (e) { error.value = (e as Error).message; }
}

// 移动到分组（⋯ 菜单）：输入或选择组名，支持新建；留空＝移回「未分组」
const moveGroupFlow = ref<Flow | null>(null);
const moveGroupText = ref('');
const moveGroupErr = ref('');
function existingGroups(): string[] {
  return existingGroupsOf(flows.value); // 数学拆到 utils/rpaformat（去空去重·中文排序）
}
async function submitMoveGroup(): Promise<void> {
  const f = moveGroupFlow.value;
  if (!f) return;
  const g = moveGroupText.value.trim();
  if (g.length > 64) { moveGroupErr.value = ui('分组名太长（最多 64 字）'); return; }
  try {
    await apiPut(`/api/rpa/flows/${encodeURIComponent(f.id)}`, { group: g });
    okMsg.value = g ? ui('已把「{0}」移到分组「{1}」', [f.name, g]) : ui('已把「{0}」移回未分组', [f.name]);
    moveGroupFlow.value = null;
    await load();
  } catch (e) { moveGroupErr.value = (e as Error).message; }
}

// 一键存为模板（2026-08-18·团队模板）：当前流程（名字+变量+步骤）进「从模板创建」列表。
// 与导出互补：导出发外人（.owlflow.json 文件），模板留团队（模板库）。凭据默认值不进模板（引擎侧闸）。
// 2026-08-19 可见性：普通用户直接存（一律全员可见·不给选·少字段）；管理员先弹小层——默认全员，多一个勾选「仅管理员可见」。
const saveTplFlow = ref<Flow | null>(null);
const saveTplAdminOnly = ref(false);
const saveTplBusy = ref(false);
function openSaveTemplate(f: Flow): void {
  saveTplAdminOnly.value = false; // 能默认别勾选（极简基调）
  saveTplFlow.value = f;
}
async function saveAsTemplate(): Promise<void> {
  const f = saveTplFlow.value;
  if (!f || saveTplBusy.value) return;
  saveTplBusy.value = true;
  try {
    const visibility = isAdminUser.value && saveTplAdminOnly.value ? 'admin' : 'all';
    const r = await apiPost<{ ok?: boolean; template?: { name?: string }; redacted?: unknown[]; error?: string }>(
      `/api/rpa/flows/${encodeURIComponent(f.id)}/save-template`, { visibility });
    if (!r.ok) { error.value = r.error || ui('存模板失败'); return; }
    okMsg.value = ui('已存为团队模板「{0}」——「从模板创建」里{1}可见（凭据默认值不进模板）{2}', [r.template?.name || f.name, visibility === 'admin' ? ui('仅管理员') : ui('全员'), r.redacted?.length ? ui('·另有 {0} 步的明文口令已换成凭据变量（用模板建流程后填一次即可跑）', [r.redacted.length]) : '']);
    saveTplFlow.value = null;
    templates.value = []; // 下次打开模板列表重取（新模板立刻可见）
    if (tplOpen.value) void loadTemplates();
  } catch (e) { error.value = (e as Error).message; } finally { saveTplBusy.value = false; }
}

// 管理员一键切换模板可见性：全员 ↔ 仅管理员（一次点击+确认；普通用户后端 403·前端根本不渲染此钮）
async function toggleTplVisibility(t: TplSummary): Promise<void> {
  const target = t.visibility === 'admin' ? 'all' : 'admin';
  const label = target === 'admin' ? ui('仅管理员可见') : ui('全员可见');
  if (!window.confirm(ui('确定把模板「{0}」改成{1}吗？', [t.name, label]))) return;
  try {
    const r = await apiPut<{ ok?: boolean; template?: TplSummary; error?: string }>(
      `/api/rpa/templates/${encodeURIComponent(t.id)}/visibility`, { visibility: target });
    if (!r.ok) { error.value = r.error || ui('改可见性失败'); return; }
    okMsg.value = ui('模板「{0}」已改为{1}', [t.name, label]);
    templates.value = templates.value.map((x) => (x.id === t.id ? { ...x, visibility: target } : x));
  } catch (e) { error.value = (e as Error).message; }
}

// 删模板（只删模板·绝不动原流程；内置模板不带此钮）
async function deleteTemplate(id: string, name: string): Promise<void> {
  if (!window.confirm(ui('确定删除模板「{0}」吗？（只删模板，原来的流程不受影响）', [name]))) return;
  try {
    await apiDelete(`/api/rpa/templates/${encodeURIComponent(id)}`);
    templates.value = templates.value.filter((t) => t.id !== id);
    okMsg.value = ui('已删除模板（原流程不受影响）');
  } catch (e) { error.value = (e as Error).message; }
}

// ── 第十二轮（2026-08-17）：版本回滚 / 步骤禁用 / 一键审批 / 成功率 ──
const versionsOpen = ref('');
const versionsList = ref<FlowVersion[]>([]);
async function toggleVersions(id: string): Promise<void> {
  if (versionsOpen.value === id) { versionsOpen.value = ''; return; }
  versionsOpen.value = id;
  verCmpSel.value = new Set(); verDiff.value = null; // 换流程重选（版本对比只在同一流程的两版之间）
  try {
    const r = await apiGet<{ versions?: FlowVersion[] }>(`/api/rpa/flows/${encodeURIComponent(id)}/versions`);
    versionsList.value = r.versions || [];
  } catch { versionsList.value = []; }
}
async function rollbackTo(id: string, v: number): Promise<void> {
  try {
    await apiPost(`/api/rpa/flows/${encodeURIComponent(id)}/rollback`, { version: v });
    okMsg.value = ui('已回滚到 v{0} 的内容（当前版自动留了底·回滚本身也算一新版本）', [v]);
    versionsOpen.value = '';
    await load();
  } catch (e) { error.value = (e as Error).message; }
}

// 步骤禁用/启用（调试时临时注释·不删步骤）
function toggleStepDisabled(s: BuilderStep): void { snapshotSteps(); s.values.__disabled = s.values.__disabled === 'true' ? '' : 'true'; }
// 「这一步是不是被禁用」的判据 isDisabled 已收进 utils/rpaBuilderBits（保存 DSL / 小地图变淡 / 手册注记三处同一把尺）

// 风险改高危：一键配审批（自动补幂等键 + 前面插人工审批模块）
function onRiskChange(s: BuilderStep, i: number): void {
  if ((s.risk === 'high' || s.risk === 'irreversible')) {
    if (!s.idempotency_key) s.idempotency_key = `${s.kind.replace(/\W+/g, '_')}_${Date.now().toString(36)}`;
    const hasApproval = builderSteps.value.some((x, xi) => xi < i && x.kind === 'approval.request');
    if (!hasApproval) {
      builderOk.value = '';
      builderErr.value = '';
      okMsg.value = '';
      // 就地提示（不强制插）
      builderErr.value = ui('已自动补上幂等键；高危步骤还需要流程里有「人工审批」模块（控制流组里加一张，放在它前面）——校验会替您把关');
    }
  }
}

// 历史区成功率（近 N 次）+ 顶部一行成本汇总（最近一次·真计量，老账没有显示「—」）——文案数学在 utils/rpaRunFmt
function runsSummary(): string { return runsSummaryOf(runsList.value); }

// ── 第十四轮（2026-08-17）：输入带值续跑 / 版本对比 / 撤销重做 ──
// input.request 暂停 → 人填值 → 带着 ${input} 续跑（后续步骤可引用）
const { waitingKind, humanInput, answer } = useWaitingInput(running);
async function resumeWithInput(): Promise<void> {
  const id = running.value?.flow_id || '';
  if (!id || waitingKind.value !== 'input.request' || answer.value.missing) return;
  const body = { resume: true, input: answer.value.value };
  await resumeOrRefill(id, body, async () => { await streamRun(id, body); });
}

// 版本对比（与当前版逐步对差异：新增/删除/修改）
const versionDiff = ref<{ v: number; lines: Array<{ t: string; text: string }> } | null>(null);
async function diffVersion(flowId: string, v: number): Promise<void> {
  try {
    const curR = await apiGet<{ flow?: { steps?: Array<Record<string, unknown>>; version?: number } }>(`/api/rpa/flows/${encodeURIComponent(flowId)}`);
    const cur = curR.flow;
    if (!cur) return;
    // 旧版全文走只读端点（引擎 get-version）
    const full = await apiGet<{ flow?: { steps?: Array<Record<string, unknown>> } }>(
      `/api/rpa/flows/${encodeURIComponent(flowId)}/versions/${v}`);
    const oldSteps = (full.flow?.steps || []) as Array<Record<string, unknown>>;
    const curSteps = (cur.steps || []) as Array<Record<string, unknown>>;
    const key = (s: Record<string, unknown>) => `${s.kind}|${JSON.stringify(s.params || {})}`;
    const oldMap = new Map(oldSteps.map((s) => [String(s.id), s]));
    const curMap = new Map(curSteps.map((s) => [String(s.id), s]));
    const lines: Array<{ t: string; text: string }> = [];
    for (const [id, s] of curMap) {
      if (!oldMap.has(id)) lines.push({ t: 'add', text: ui('＋ 新增：{0}', [s.kind]) });
      else if (key(oldMap.get(id)!) !== key(s)) lines.push({ t: 'mod', text: ui('≈ 修改：{0}（参数变了）', [s.kind]) });
    }
    for (const [id, s] of oldMap) {
      if (!curMap.has(id)) lines.push({ t: 'del', text: ui('－ 删除：{0}', [s.kind]) });
    }
    if (!lines.length) lines.push({ t: 'same', text: ui('与当前版步骤完全一致') });
    versionDiff.value = { v, lines };
  } catch (e) { error.value = (e as Error).message; }
}

// ── 版本对比·任选两版（2026-08-18）：版本历史里勾任意两版 → 并排逐步骤 diff（增/删/改高亮·改动步展开中文对照）──
// 纯前端读两份版本数据渲染；取数走既有只读端点 /flows/:id/versions/:v（当前版没快照也能拿到现行文件）。
// （diff 数学/字段格式化/改动判定拆到 utils/rpaformat·类型同源——组件只留取数与状态）
const verCmpSel = ref<Set<number>>(new Set());
const verDiff = ref<VerDiff | null>(null);
const verDiffBusy = ref(false);
function toggleVerCmpSel(v: number): void {
  const s = new Set(verCmpSel.value);
  if (s.has(v)) s.delete(v);
  else { if (s.size >= 2) s.delete(s.values().next().value as number); s.add(v); }
  verCmpSel.value = s;
  if (s.size < 2) verDiff.value = null;
}
async function compareTwoVersions(flowId: string): Promise<void> {
  const [lo, hi] = [...verCmpSel.value].sort((x, y) => x - y);
  verDiffBusy.value = true;
  try {
    const [ra, rb] = await Promise.all([
      apiGet<{ flow?: { steps?: Array<Record<string, unknown>> } }>(`/api/rpa/flows/${encodeURIComponent(flowId)}/versions/${lo}`),
      apiGet<{ flow?: { steps?: Array<Record<string, unknown>> } }>(`/api/rpa/flows/${encodeURIComponent(flowId)}/versions/${hi}`),
    ]);
    const aSteps = ra.flow?.steps || [];
    const bSteps = rb.flow?.steps || [];
    // diff 数学拆到 utils/rpaformat.buildVerDiff（按新版顺序对齐·删除步挂旧邻居后·可独立单测）
    const { rows, add, mod, del } = buildVerDiff(aSteps, bSteps);
    verDiff.value = { va: lo, vb: hi, add, mod, del, rows };
  } catch (e) {
    error.value = (e as Error).message;
  } finally { verDiffBusy.value = false; }
}

// 撤销/重做（结构性操作快照栈）
const undoStack = ref<string[]>([]);
const redoStack = ref<string[]>([]);
function snapshotSteps(): void {
  builderDirty.value = true;
  undoStack.value.push(JSON.stringify({ steps: builderSteps.value, vars: builderVars.value, name: builderName.value }));
  if (undoStack.value.length > 40) undoStack.value.shift();
  redoStack.value = [];
}
function undoSteps(): void {
  const prev = undoStack.value.pop();
  if (!prev) return;
  redoStack.value.push(JSON.stringify({ steps: builderSteps.value, vars: builderVars.value, name: builderName.value }));
  const s = JSON.parse(prev) as { steps: BuilderStep[]; vars: Array<{ name: string; desc: string; type?: string; default?: string; orig?: Record<string, unknown> }>; name: string };
  builderSteps.value = s.steps; builderVars.value = s.vars; builderName.value = s.name;
}
function redoSteps(): void {
  const nxt = redoStack.value.pop();
  if (!nxt) return;
  undoStack.value.push(JSON.stringify({ steps: builderSteps.value, vars: builderVars.value, name: builderName.value }));
  const s = JSON.parse(nxt) as { steps: BuilderStep[]; vars: Array<{ name: string; desc: string; type?: string; default?: string; orig?: Record<string, unknown> }>; name: string };
  builderSteps.value = s.steps; builderVars.value = s.vars; builderName.value = s.name;
}

// ── 第十五轮（2026-08-17）：问AI分析 / 待审批横幅 / 定时带变量 / 常用置顶 ──
function askAiAnalyze(name: string): void {
  emit('analyze', name); // 交给 ChatHome：预填对话并发送（RPA→对话模型·插件协作）
}

// ── 失败步骤 AI 修复闭环（2026-08-18）：分析之后一步到位——把失败步骤交给模型出「修复版草稿」，
//    UI 上原/新差异对照，用户点「采纳」才落成新版本（走既有 update 版本链路·可回滚），点「丢弃」就弃。──
const { repair, repairing } = useRepairs(running); // 每个流程各一份，换了结果栏也不串
// 原/新逐字段对照要列哪几项（FIELD_LABELS）已收进 utils/rpaOptions。
// fmtField（字段值给人看）与版本对比的 fmtVerField 同体——去重：统一用 utils/rpaformat.fmtVerField（同一逻辑只留一处）。
async function askAiRepair(): Promise<void> {
  const run = running.value;
  const fid = run?.flow_id || '';
  if (!run || !fid) return;
  const failed = run.steps.find((s) => s.status === 'failed');
  await repairing(fid, async (me) => {
    if (!failed) throw new Error(ui('没找到失败的步骤（这次运行没有标红的步骤）'));
    me.draft = null;
    const fr = await apiGet<{ flow?: { steps?: Array<Record<string, unknown>> } }>(`/api/rpa/flows/${encodeURIComponent(fid)}`);
    const node = (fr.flow?.steps || []).find((s) => s.id === failed.id);
    if (!node) throw new Error(ui('流程里找不到这个步骤（可能刚被编辑过）——请重新打开流程再试'));
    const r = await apiPost<{ ok?: boolean; step?: Record<string, unknown>; warnings?: string[]; error?: string }>(
      `/api/rpa/flows/${encodeURIComponent(fid)}/repair-step`,
      { step: node, error: failed.detail || run.error || '' },
    );
    if (!r.ok || !r.step) throw new Error(r.error || ui('AI 没能给出修复建议（可能没把握）——请到编排器里人工调整这一步'));
    me.draft = { flowId: fid, stepId: failed.id, original: node, fixed: r.step, warnings: r.warnings || [] };
  });
}
async function adoptRepair(): Promise<void> {
  const d = repair.value.draft;
  if (!d) return;
  await repairing(d.flowId, async (me) => {
    const fr = await apiGet<{ flow?: { name?: string; steps?: Array<Record<string, unknown>>; variables?: Record<string, unknown> } }>(`/api/rpa/flows/${encodeURIComponent(d.flowId)}`);
    const steps = (fr.flow?.steps || []).map((s) => (s.id === d.stepId ? d.fixed : s));
    // T161：AI 修复只换一步，变量必须原样带回——编排器三处保存都显式送 variables 了，这里漏送就等于把变量洗掉。
    await apiPut(`/api/rpa/flows/${encodeURIComponent(d.flowId)}`, { name: fr.flow?.name, steps, variables: fr.flow?.variables ?? {} });
    okMsg.value = ui('已采纳「{0}」的 AI 修复，落成新版本（原版在版本历史里可回滚）', [fr.flow?.name || '']);
    me.draft = null;
    await load();
  });
}

// 有待审批/待输入的流程 → 顶部横幅提醒（不错过卡点）
function waitingFlows(): Flow[] {
  return flows.value.filter((f) => f.last_run?.status === 'waiting' && !f.running && !f.finishing); // 已经接着跑起来的、刚停下来还没记完结果的不算
}

// 常用模块置顶（按添加次数·localStorage）
// 2026-10-18 审查 P1-15：原先在 setup 里裸 JSON.parse——localStorage 里是脏数据（含字面 null）时整个面板 setup 抛错、
// 面板打不开，用户只能清 localStorage 自救。这里统一走「解析失败/形状不对就回落空表」，绝不让一个统计项拖垮面板。
function readModFreq(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem('rpa.modfreq') || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, number>) : {};
  } catch {
    return {};
  }
}
const modFreq = ref<Record<string, number>>(readModFreq());
function frequentModules(): RpaModule[] {
  const all: RpaModule[] = [];
  for (const g of moduleGroups.value) all.push(...g.modules);
  return all
    .filter((m) => (modFreq.value[m.id] || 0) > 0)
    .sort((a, b) => (modFreq.value[b.id] || 0) - (modFreq.value[a.id] || 0))
    .slice(0, 6);
}

// 定时弹层带变量（有输入变量的流程·把值并进定时任务指令）
const scheduleVars = ref<Record<string, string>>({});

// ── 第十六轮（2026-08-17）：概览统计 / 必填校验 / 路径浏览 ──
function overviewStats(): string { return overviewStatsOf(flows.value); } // 统计数学在 utils/rpaOverview

// 必填字段本地校验（保存前先把空必填标出来，不等引擎打回）
function checkRequiredLocal(): string {
  for (const s of builderSteps.value) {
    const fields = s.module?.builtin ? (s.module.fields || [])
      : Object.entries(s.module?.argsSchema?.properties || {}).filter(([k]) => (s.module?.argsSchema?.required || []).includes(k))
          .map(([k]) => ({ key: k, label: k, required: true } as BuilderField));
    for (const f of fields) {
      if (f.required && !String(s.values[f.key] ?? '').trim()) {
        markBadStep(s.id);
        return ui('「{0}」的「{1}」还没填', [s.label, f.label]);
      }
    }
  }
  return '';
}

// 路径浏览（📂 按钮 → 下拉选择器）
const browseFor = ref<{ step: number; key: string } | null>(null);
const browseData = ref<BrowseData>({ cwd: '', entries: [] });
async function openBrowse(stepIdx: number, key: string, current: string): Promise<void> {
  browseFor.value = { step: stepIdx, key };
  await browseTo(current || '');
}
async function browseTo(dir: string): Promise<void> {
  try {
    const r = await apiGet<{ cwd: string; parent?: string; entries?: BrowseEntry[]; note?: string; error?: string }>(
      '/api/rpa/browse?path=' + encodeURIComponent(dir));
    if (r.error || r.note) { builderErr.value = r.error || r.note || ''; return; }
    browseData.value = { cwd: r.cwd, parent: r.parent, entries: r.entries || [] }; // 每项自带完整路径，不在前端拼
  } catch (e) { builderErr.value = (e as Error).message; }
}
function pickBrowseFile(path: string): void {
  if (!browseFor.value) return;
  builderSteps.value[browseFor.value.step].values[browseFor.value.key] = path;
  browseFor.value = null;
}
// 「哪些参数该配📂浏览按钮」的判据 isPathField 已收进 utils/rpaBuilderBits

// ── 第十八轮（2026-08-17）：另存为 / 历史清空 ──
async function builderSaveAs(): Promise<void> {
  builderBusy.value = true;
  try {
    const flow = buildFlowFromCards();
    flow.name = (builderName.value.trim() || '未命名流程') + '（新副本）';
    const okToSave = await builderValidate();
    if (!okToSave) return;
    await apiPost('/api/rpa/flows', flow);
    okMsg.value = ui('已另存为「{0}」（草稿）', [flow.name]);
    builderOpen.value = false;
    builderDirty.value = false;
    await load();
  } catch (e) { builderErr.value = (e as Error).message; }
  finally { builderBusy.value = false; }
}

async function clearRuns(id: string): Promise<void> {
  if (!window.confirm(ui('清空这个流程的全部运行历史？（流程本身不受影响）'))) return;
  try {
    await apiDelete(`/api/rpa/flows/${encodeURIComponent(id)}/runs`);
    runsList.value = [];
    okMsg.value = ui('运行历史已清空');
    await load();
  } catch (e) { error.value = (e as Error).message; }
}

// ── 运行账「待核对」批量处置（2026-08-18）：待核对项一键全部确认/全部退回重核 ──
// 确认＝人工核对过没问题（引擎把 pending_check 标成已核对）；退回＝清掉核对态回到逐条核对。
// 走后端 runs-verify（引擎 verify_pending·单条与批量同一方法），权限闸与整个 RPA 面板完全一致。
// 两个计数的数学在 utils/rpaRunFmt（已核对数：账上有汇总数就用汇总数、没有就逐步数——老账兼容不迁移）
function pendingVerifyCount(): number { return pendingVerifyCountOf(runsList.value); }
function verifiedCount(): number { return verifiedCountOf(runsList.value); }
async function verifyRuns(id: string, action: 'confirm' | 'reset'): Promise<void> {
  const n = action === 'confirm' ? pendingVerifyCount() : verifiedCount();
  if (!n) return;
  if (action === 'confirm' && !window.confirm(ui('把 {0} 条待核对步骤全部标记为已核对？（请先点开逐步账确认过没问题）', [n]))) return;
  if (action === 'reset' && !window.confirm(ui('把 {0} 条已核对步骤全部退回「待核对」？（回到逐条核对）', [n]))) return;
  try {
    const r = await apiPost<{ ok?: boolean; steps?: number; error?: string }>(
      `/api/rpa/flows/${encodeURIComponent(id)}/runs/verify`, { action });
    if (!r.ok) { error.value = r.error || ui('处置失败'); return; }
    okMsg.value = action === 'confirm'
      ? ui('已确认 {0} 条待核对步骤（标记为已核对）', [r.steps ?? n])
      : ui('已退回 {0} 条步骤重新核对', [r.steps ?? n]);
    await refreshRuns(id);
    await load();
  } catch (e) { error.value = (e as Error).message; }
}

// ── 第十九轮（2026-08-17）：变量类型 / 历史导出 / 待审批通知 / 排除区折叠 ──
function addVarTyped(): void { builderDirty.value = true; builderVars.value.push({ name: '', desc: '', type: 'text', default: '' }); } // T161：加变量也算改动

// 历史导出（审计留档）
function exportRuns(f: Flow): void {
  const token = asyncScope.next(`export-runs:${f.id}`);
  void apiGet<{ runs?: unknown[] }>(`/api/rpa/flows/${encodeURIComponent(f.id)}/runs?n=20`).then((r) => {
    if (!asyncScope.isCurrent(token)) return;
    const blob = new Blob([JSON.stringify({ flow: f.name, exported_at: new Date().toISOString(), runs: r.runs || [] }, null, 2)], { type: 'application/json' });
    saveBlob(blob, `${f.name}-运行历史.json`, objectUrls);
  });
}

// 待审批浏览器通知（页面开着时，即使切到别的标签也能看见）
const notifAsked = ref(false);
function maybeNotifyWaiting(): void {
  if (!waitingFlows().length) return;
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    const n = waitingFlows()[0];
    new Notification(ui('RPA 流程在等您处理'), { body: ui('「{0}」已暂停，点页面顶部横幅继续', [n.name]), silent: true });
  } else if (Notification.permission === 'default' && !notifAsked.value) {
    notifAsked.value = true;
    void Notification.requestPermission();
  }
}

// 排除区折叠
const excludedOpen = ref(false);

// ── 第二十轮（2026-08-17）：桌面录制接面 ──
const recording = ref(false);
const recEventCount = ref(0);
const recPoller = createScopedPoller(asyncScope, 'recording-poll', async (token) => {
  const r = await apiGet<{ recording?: boolean; events?: number }>('/api/rpa/recording/status');
  if (!asyncScope.isCurrent(token)) return;
  recEventCount.value = r.events || 0;
  if (!r.recording) return false;
}, 1500);
function startRecPolling(): void {
  recPoller.start();
}
function stopRecPolling(): void {
  recPoller.stop();
}
// 录不了 / 执行不了桌面步骤时的说明卡：缺哪项系统授权、去哪开，或者会话本身不支持
const deskCard = ref<DesktopCard | null>(null);
const deskBusy = ref(false);
async function deskRecheck(): Promise<void> {
  deskBusy.value = true;
  try {
    const r = await apiGet<{ status?: DesktopStatus; error?: string }>('/api/rpa/desktop-status');
    deskCard.value = desktopCard(r.status);
  } catch (e) { error.value = (e as Error).message; }
  finally { deskBusy.value = false; }
}
async function deskRequest(id: string): Promise<void> {
  deskBusy.value = true;
  try {
    const r = await apiPost<{ ok?: boolean; granted?: boolean; error?: string }>('/api/rpa/desktop-status/request', { permission: id });
    if (!r.ok) { error.value = r.error || ui('没能打开系统设置，请手动打开'); return; }
    okMsg.value = ui('已打开系统设置——把开关打开后，重启 OwlAgent 再回来点「重新检查」');
  } catch (e) { error.value = (e as Error).message; }
  finally { deskBusy.value = false; }
}
async function startRecording(): Promise<void> {
  const token = asyncScope.next('recording-request');
  try {
    await apiPost('/api/rpa/recording/start', {});
    if (!asyncScope.isCurrent(token)) return;
    recording.value = true;
    recEventCount.value = 0;
    startRecPolling();
    okMsg.value = ui('录制中——去正常操作一遍您的流程（点击/打字/切窗口都会记），好了点「停止并生成」');
  } catch (e) {
    if (!asyncScope.isCurrent(token)) return;
    await deskRecheck(); // 多半是缺系统授权或会话不支持：给说明卡；不是这类原因就照原样报错
    if (!deskCard.value || deskCard.value.ready) { deskCard.value = null; error.value = (e as Error).message; }
  }
}

// ── 第二十一轮（2026-08-17）：录制预览 / 放弃录制 / 相对时间 ──
// 事件形状 RecPreviewEvent 与「图标/目标文字/窗口名」三个展示函数已收进 utils/rpaRecView
const recPreview = ref<RecPreviewEvent[] | null>(null); // 停止后待确认的录制内容
const recAiBusy = ref(-1); // 正在「AI 认元素」的行下标（防重复点）
// 第二十四轮（2026-08-18·用户「继续优化RPA 功能和UI」）：行内命名（替代原生 prompt 弹窗）＋一键认全部
const recName = ref('录制的流程');
const recAiAll = ref({ on: false, done: 0, total: 0 }); // 一键「AI 认全部元素」的进度
const recShotBig = ref(''); // 预览里点开放大的留证截图（核对 AI 认元素对不对）
/** 一键 AI 认全部元素（2026-08-18）：对预览里所有带留证截图的行逐条跑视觉认元素、认出的直接填回目标——
 * 不用一条条点。认不出的（输入框/键盘类没有可点元素）如实汇总，绝不谎报全认出。 */
async function aiRecognizeAll(): Promise<void> {
  if (!recPreview.value || recAiAll.value.on || recAiBusy.value >= 0) return;
  const rows = recPreview.value.filter(ev => ev?.shot);
  if (!rows.length) { error.value = ui('这批录制没有留证截图，AI 认不了元素（只有点击类动作会截图）。'); return; }
  recAiAll.value = { on: true, done: 0, total: rows.length };
  let ok = 0; let miss = 0;
  try {
    for (const ev of rows) {
      try {
        const r = await apiPost<{ ok?: boolean; recommendation?: { nearby_text?: string; confidence?: number }; error?: string }>(
          '/api/rpa/recording/recommend-locator', { event: ev, shot: ev.shot });
        if (r.ok && r.recommendation?.nearby_text) { ev.target = withLabel(ev.target, r.recommendation.nearby_text); ok++; }
        else miss++;
      } catch { miss++; }
      recAiAll.value.done++;
    }
    if (ok > 0) okMsg.value = ui('AI 认完了：认出 {0} 条{1}——请抽查几条对不对再生成', [ok, miss ? ui('、没认出 {0} 条（多为输入框/键盘类，没有可点元素——照原样生成即可）', [miss]) : '']);
    else error.value = ui('AI 一条都没认出来（{0} 条）——可能是画面里元素太密或模型没看准，可逐条手动点「认元素」重试，或照原样生成（绝对坐标定位）。', [miss]);
  } finally { recAiAll.value.on = false; }
}
/** 视觉定位推荐（2026-08-17）：留证截图给识图模型看，认出被操作的元素、把推荐文字填回该条目标（生成草稿时定位器就用它）。 */
async function aiRecognizeEvent(ei: number): Promise<void> {
  if (!recPreview.value || recAiBusy.value >= 0) return;
  const ev = recPreview.value[ei];
  if (!ev?.shot) return;
  recAiBusy.value = ei;
  try {
    const r = await apiPost<{ ok?: boolean; recommendation?: { nearby_text?: string; role?: string; confidence?: number; note?: string }; error?: string }>(
      '/api/rpa/recording/recommend-locator', { event: ev, shot: ev.shot });
    if (r.ok && r.recommendation?.nearby_text) {
      ev.target = withLabel(ev.target, r.recommendation.nearby_text);
      okMsg.value = ui('已认出：「{0}」（置信 {1}%{2}）——请核对对不对再生成', [r.recommendation.nearby_text, Math.round((r.recommendation.confidence || 0) * 100), r.recommendation.note ? '·' + r.recommendation.note : '']);
    } else {
      error.value = r.error || ui('没认出来——请手动核对这条操作的是哪个元素');
    }
  } catch (e) { error.value = (e as Error).message; }
  finally { recAiBusy.value = -1; }
}
const recNote = ref(''); // 预览顶上的一句补充说明（自动去掉了停止那一下 / 录不到的原因）
interface RecPreviewReply { ok?: boolean; preview?: RecPreviewEvent[]; error?: string; stopClickRemoved?: boolean }
async function stopRecording(click?: MouseEvent): Promise<void> {
  error.value = '';
  asyncScope.invalidate('recording-request');
  stopRecPolling();
  try {
    // 告诉引擎停止按钮在哪、页面叫什么：它据此把「点停止」这一下从录制里去掉
    await apiPost('/api/rpa/recording/stop', {
      title: document.title, dpr: window.devicePixelRatio,
      ...(click?.detail ? { x: click.screenX, y: click.screenY } : {}), // 用键盘按的按钮没有落点（报的是 0,0），不带
    });
    // 先读回事件预览（不急着生成）
    const prev = await apiPost<RecPreviewReply>('/api/rpa/recording/preview', {}).catch((e: Error): RecPreviewReply => ({ ok: false, error: e.message }));
    if (!prev.ok) { // 录到的内容还在，「停止」按钮留着，再点一次就会重新读
      error.value = ui('录制已经停了，但录到的内容没读出来：{0}。内容还在，请再点一次「停止」', [prev.error || ui('后台没说原因')]);
      return;
    }
    recording.value = false;
    recPreview.value = prev.preview || [];
    recNote.value = recNoteOf(prev);
    recCmp.value = null; // 新一批预览 → 旧对比作废
  } catch (e) { error.value = (e as Error).message; recording.value = false; }
}
async function confirmConvert(): Promise<void> {
  const navigation = asyncScope.next('builder-navigation');
  const name = (recName.value || '').trim() || '录制的流程';
  try {
    // 剔除过的预览集作为权威输入（用户在预览里删掉的误操作不进流程）
    const r = await apiPost<{ ok?: boolean; flow?: Flow; error?: string }>('/api/rpa/recording/convert-latest',
      { name, events: recPreview.value });
    if (r.ok && r.flow) {
      recPreview.value = null;
      recCmp.value = null;
      recName.value = '录制的流程';
      const created = ui('已生成流程草稿「{0}」（{1} 步）', [r.flow.name, r.flow.steps?.length || 0]);
      okMsg.value = created;
      await load();
      if (!asyncScope.isCurrent(navigation) || (builderOpen.value && (builderDirty.value || draftChanged()))) return;
      if (await readBuilderFlow(r.flow)) okMsg.value = created + ui('——已用编排器打开，逐条检查微调后再保存');
    } else {
      error.value = r.error || ui('转换失败');
    }
  } catch (e) { error.value = (e as Error).message; }
}
async function discardRecording(): Promise<void> {
  recPreview.value = null;
  recCmp.value = null;
  okMsg.value = ui('已放弃这次录制（不会生成流程）');
}

// ── 生成操作说明（2026-08-18）：把流程步骤/录制预览转成一页中文 Word 操作手册——
//    给人看的说明（第 N 步·做什么·在哪做·注意什么），不是给机器跑的流程文件（机器跑的还是系统里那条流程）。
//    走既有 /api/chat/export → 引擎 docgen（与对话里 make_document 出 Word 同一条通道），前端绝不另造文档生成。
const manualBusy = ref(false);
const manualCard = ref<{ name: string; url: string } | null>(null); // 生成完的下载卡（blob 链接）
function closeManualCard(): void {
  asyncScope.invalidate('manual');
  if (manualCard.value) objectUrls.revoke(manualCard.value.url);
  manualCard.value = null;
}
// 手册的**文本**部分（ManualRow 形状、步骤卡→一行、录制事件→一行、若干行→Markdown 全文）
// 已收进 utils/rpaRecView；留在这里的是真去调文档生成的那一段（要发请求、要拿 blob，不是纯逻辑）。
async function makeManualDoc(title: string, rows: ManualRow[], varsLine: string): Promise<void> {
  if (manualBusy.value) return;
  closeManualCard();
  const token = asyncScope.next('manual');
  manualBusy.value = true;
  try {
    const resp = await fetch('/api/chat/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${useAuthStore().token}` },
      body: JSON.stringify({ content: buildManualMarkdown(title, rows, varsLine), title: `${title}·操作说明`, format: 'docx' }),
    });
    if (!resp.ok) {
      let msg = ui('生成失败（{0}）', [resp.status]);
      try { const d = (await resp.json()) as { error?: string }; if (d?.error) msg = d.error; } catch { /* 非 JSON */ }
      if (!asyncScope.isCurrent(token)) return;
      error.value = msg;
      return;
    }
    const blob = await resp.blob();
    if (!asyncScope.isCurrent(token)) return;
    const url = objectUrls.create(blob);
    manualCard.value = { name: `${title}-操作说明.docx`, url };
    okMsg.value = ui('操作说明已生成（{0} 步·Word）——点下方下载卡保存', [rows.length]);
  } catch (e) {
    if (asyncScope.isCurrent(token)) error.value = (e as Error).message;
  }
  finally { manualBusy.value = false; }
}
/** 流程卡「⋯ → 生成操作说明」：拉全量步骤、复用编排器同一套 stepToCard 反解（同一逻辑只留一处）。 */
async function genManualFromFlow(f: Flow): Promise<void> {
  try {
    const r = await apiGet<{ flow?: Flow & { steps?: Array<Record<string, unknown>>; variables?: Record<string, { desc?: string }> } }>(`/api/rpa/flows/${encodeURIComponent(f.id)}`);
    const flow = r.flow;
    if (!flow?.steps?.length) { error.value = ui('这个流程还没有步骤，先搭好再生成操作说明'); return; }
    await loadModules(); // 模块库到位才有中文 label
    const rows = flow.steps.map((s, i) => cardToManualRow(stepToCard(s, i)));
    const vars = Object.entries(flow.variables || {});
    await makeManualDoc(f.name, rows, vars.length ? `需要先准备：${vars.map(([k, v]) => k + (v?.desc ? '（' + v.desc + '）' : '')).join('、')}。` : '');
  } catch (e) { error.value = (e as Error).message; }
}
/** 录制预览里的「生成操作说明」：录完还没生成流程，也能先把这次操作写成给人看的手册。 */
async function genManualFromPreview(): Promise<void> {
  if (!recPreview.value?.length) { error.value = ui('这次录制没有动作，没什么可写进说明'); return; }
  await makeManualDoc((recName.value || '').trim() || '录制的流程', recPreview.value.map(recEventToManualRow), '');
}

// gated 徽章直达模型设置（跨面板引导）
function openModelSettings(): void {
  window.dispatchEvent(new CustomEvent('owlagent:open-models'));
}

// ── 第二十三轮（2026-08-17）：卡操作收口 / 预览删行 ──
const menuOpenId = ref('');
function toggleCardMenu(id: string): void { menuOpenId.value = menuOpenId.value === id ? '' : id; }
function closeCardMenu(): void { menuOpenId.value = ''; }

// 录制预览剔除误操作（剔除会改变步数 → 对比结果失效，一并收起，绝不拿旧对比糊弄）
function dropPreviewEvent(i: number): void {
  if (recPreview.value) recPreview.value.splice(i, 1);
  recCmp.value = null;
}

// ── 同流程录两遍·自动取更稳定定位（2026-08-18）：预览里「和上次录制对比」──
//    本次 vs 上次保存的流程逐行对齐：定位一致标「稳定」；本次只有绝对坐标而上次有文字定位 →
//    自动采上次的文字定位填回本次（更稳）；两遍都是绝对坐标如实建议 AI 认元素；参数值差异逐条列出、绝不静默丢。
const recCmp = ref<RecCmpResult | null>(null); // 对比结果（null＝没在对比态）
const recCmpBase = computed(() => (recPreview.value ? pickPrevFlow(flows.value, recName.value) : null));
async function compareWithLast(): Promise<void> {
  if (!recPreview.value) return;
  const base = pickPrevFlow(flows.value, recName.value);
  if (!base) { error.value = ui('没找到可对比的「上次」——这个流程还没保存过、也不是录制生成的'); return; }
  // 列表接口回全量步骤；万一没带（接口演进），再拉一次详情兜底
  let steps = base.steps || [];
  if (!steps.length) {
    const full = await apiGet<{ flow?: Flow }>(`/api/rpa/flows/${encodeURIComponent(base.id)}`);
    steps = full.flow?.steps || [];
  }
  recCmp.value = compareRecording(recPreview.value, steps, base.name);
}
// 对比徽标的一眼懂文案 recCmpBadgeText 在 utils/rpaRecView（与 badge 枚举一一对应）

// 导出 / 导入（流程 JSON 分享与备份）
function exportFlow(f: Flow): void {
  void apiGet<{ flow?: unknown }>(`/api/rpa/flows/${encodeURIComponent(f.id)}`).then((r) => {
    downloadJsonFile(r.flow, `${f.name || '流程'}.rpa.json`);
  });
}
function importFlowFile(ev: Event): void {
  const file = (ev.target as HTMLInputElement).files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    createJson.value = String(reader.result || '');
    try {
      const parsed = JSON.parse(createJson.value) as Record<string, unknown>;
      if (parsed.name && !createName.value) createName.value = String(parsed.name);
    } catch { /* 格式问题在点创建时给中文提示 */ }
    createOpen.value = true;
  };
  reader.readAsText(file);
  (ev.target as HTMLInputElement).value = '';
}

// ── 导出分享 / 导入（2026-08-18）：.owlflow.json 文件——凭据默认值不随文件外泄，导入必过引擎 DSL 校验 ──
function exportShare(f: Flow): void {
  void apiGet<{ owlflow?: unknown; redacted?: unknown[]; error?: string }>(`/api/rpa/flows/${encodeURIComponent(f.id)}/export`).then((r) => {
    if (!r.owlflow) { error.value = r.error || ui('导出失败'); return; }
    downloadJsonFile(r.owlflow, `${f.name || '流程'}.owlflow.json`);
    const n = r.redacted?.length || 0; // 明文口令已换成凭据变量的步骤数（引擎侧脱敏·成对补了变量声明，对方填一次就能跑）
    okMsg.value = n
      ? ui('已导出分享文件——其中 {0} 步的明文口令已换成凭据变量（对方导入后填一次即可跑），可放心发给别人', [n])
      : ui('已导出分享文件（凭据默认值不随文件外泄，可放心发给别人导入）');
  });
}
const importOpen = ref(false); // 导入预览弹层
const importData = ref<Record<string, unknown> | null>(null);
const importErr = ref('');
const importBusy = ref(false);
function pickImportFile(ev: Event): void {
  const file = (ev.target as HTMLInputElement).files?.[0];
  (ev.target as HTMLInputElement).value = '';
  if (!file) return;
  void loadModules(); // 导入预览步骤要显示中文名（模块目录到位才有 label；不 await·不挡弹层）
  const reader = new FileReader();
  reader.onload = () => {
    importErr.value = '';
    try {
      const parsed = JSON.parse(String(reader.result || '')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not obj');
      if (!Array.isArray(parsed.steps) || !(parsed.steps as unknown[]).length) {
        importData.value = null;
        importErr.value = ui('这份文件里没有步骤（steps 是空的）——不是可导入的流程文件');
      } else {
        importData.value = parsed;
      }
    } catch { importData.value = null; importErr.value = ui('文件不是合法的 JSON——无法导入'); }
    importOpen.value = true;
  };
  reader.readAsText(file, 'utf-8');
}
function importCredVars(): string[] {
  const vars = (importData.value?.variables || {}) as Record<string, { type?: string }>;
  return Object.entries(vars).filter(([, s]) => s?.type === 'credential').map(([k]) => k);
}
async function confirmImport(): Promise<void> {
  if (!importData.value) return;
  importBusy.value = true;
  try {
    const r = await apiPost<{ ok?: boolean; flow?: Flow; error?: string }>('/api/rpa/flows/import', { flow: importData.value });
    if (!r.ok) { importErr.value = r.error || ui('导入失败'); return; }
    importOpen.value = false;
    importData.value = null;
    okMsg.value = ui('已导入成新草稿「{0}」（名字冲突会自动加「（导入）」后缀）', [r.flow?.name || '']);
    await load();
  } catch (e) {
    importErr.value = (e as Error).message || ui('导入失败');
  } finally {
    importBusy.value = false;
  }
}

// ── 运行日历（2026-08-18·只读预览）：定时任务子系统里「定时跑流程」的任务按月排开 ──
// 数据来自既有 /api/jobs（后端 rpa-calendar 聚合），绝不另造一套调度——改期去「定时任务」面板。
const activeTab = ref<'list' | 'calendar' | 'overview'>('list');
const calCursor = ref(new Date());
const calDays = ref<Record<string, CalItem[]>>({});
const calLoading = ref(false);
const calErr = ref('');
const calPickDay = ref('');
const highlightId = ref('');
async function loadCalendar(): Promise<void> {
  calLoading.value = true;
  calErr.value = '';
  try {
    const y = calCursor.value.getFullYear();
    const m = calCursor.value.getMonth() + 1;
    const r = await apiGet<{ days?: Array<{ date: string; items: CalItem[] }> }>(`/api/jobs/rpa-calendar?year=${y}&month=${m}`);
    const map: Record<string, CalItem[]> = {};
    for (const d of r.days || []) map[d.date] = d.items || [];
    calDays.value = map;
  } catch (e) {
    calDays.value = {};
    calErr.value = ((e as Error).message || ui('读取失败')) + ui('——日历只做只读预览，看不到不影响定时任务照常跑');
  } finally {
    calLoading.value = false;
  }
}
function switchTab(t: 'list' | 'calendar' | 'overview'): void {
  asyncScope.invalidate('builder-navigation');
  activeTab.value = t;
  if (t === 'calendar') void loadCalendar();
  if (t === 'overview') void loadOverview();
}
function calShift(n: number): void {
  const c = calCursor.value;
  calCursor.value = new Date(c.getFullYear(), c.getMonth() + n, 1);
  calPickDay.value = '';
  void loadCalendar();
}
function calToday(): void {
  calCursor.value = new Date();
  calPickDay.value = '';
  void loadCalendar();
}
// 月历格子数学（周一开头·前后补空·每格带条数）在 utils/rpaOverview
function calCells(): Array<{ date: string; day: number; count: number } | null> {
  return buildCalCells(calCursor.value, calDays.value);
}
function jumpToFlow(flowId: string): void {
  const f = flows.value.find((x) => x.id === flowId);
  if (!f) { okMsg.value = ui('这个流程已不在列表里（可能被删除或改名了）'); return; }
  activeTab.value = 'list';
  highlightId.value = flowId;
  setTimeout(() => {
    document.querySelector(`[data-flowid="${CSS.escape(flowId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    window.setTimeout(() => { if (highlightId.value === flowId) highlightId.value = ''; }, 2600);
  }, 60);
}

// ── 仪表盘·概览页签（2026-08-18）：今日卡片 + 近 14 天趋势 + 最常跑的 5 个流程 ──
// 全从既有运行账聚合（逐流程读 /flows/:id/runs·每流程保最近 20 条），前端算，不改引擎不加后端口径。
// 数据缺就如实空着（显示 0 / 「—」），绝不编造；老账没有 duration_ms/vision_calls 的按没有计。
// 账的形状（OvRunRec / OvTopFlow）与全部聚合数学在 utils/rpaOverview——这里只留取数与进度
const ovLoading = ref(false);
const ovErr = ref('');
const ovProgress = ref({ done: 0, total: 0 }); // 汇总进度（200 流程时逐个拉账要一阵——如实亮进度，不假装秒开）
const ovToday = ref({ count: 0, ok: 0, fail: 0, totalMs: 0, vision: 0 });
const ovTrend = ref<Array<{ date: string; label: string; total: number; fail: number }>>([]);
const ovTop = ref<OvTopFlow[]>([]);
// 模板热度（2026-08-18）：从审计账真算每个模板被实例化多少次（后端只读小口聚合·TOP5）——
// 没有实例化记录就整块不显示（绝不编造）；kind：builtin＝内置 / custom＝团队 / gone＝模板已删（次数照实列）。
const tplHeat = ref<TplHeatRow[]>([]);
async function loadTplHeat(): Promise<void> {
  try {
    const r = await apiGet<{ top?: TplHeatRow[] }>('/api/rpa/template-stats');
    tplHeat.value = r.top || [];
  } catch { tplHeat.value = []; } // 读不到＝整块不显示，不连累概览
}
async function loadOverview(): Promise<void> {
  ovLoading.value = true;
  ovErr.value = '';
  void loadAudit(); // 操作记录（管理员可见）顺手带一份——失败不连累概览
  void loadTplHeat(); // 模板热度（有真实实例化记录才显示）——失败不连累概览
  try {
    if (!flows.value.length) await load();
    // 2026-08-18 加固：只拉「真有运行账」的流程——列表里的 last_run 就是账上最新一条，
    // 没跑过的流程账必空，不必逐个请求（200 流程时把概览从 ~19s 压到有账的那几个）。
    const withRuns = flows.value.filter((f) => f.last_run);
    ovProgress.value = { done: 0, total: withRuns.length };
    const lists: Array<{ name: string; runs: OvRunRec[] }> = [];
    const CONC = 8; // 小并发逐个收（进度如实走·引擎侧串行不硬轰）
    for (let i = 0; i < withRuns.length; i += CONC) {
      const chunk = withRuns.slice(i, i + CONC);
      const got = await Promise.all(chunk.map((f) =>
        apiGet<{ runs?: OvRunRec[] }>(`/api/rpa/flows/${encodeURIComponent(f.id)}/runs?n=20`)
          .then((r) => ({ name: f.name, runs: (r.runs || []) as OvRunRec[] }))
          .catch(() => ({ name: f.name, runs: [] as OvRunRec[] }))));
      lists.push(...got);
      ovProgress.value = { done: Math.min(i + CONC, withRuns.length), total: withRuns.length };
    }
    const all = lists.flatMap((x) => x.runs.map((r) => ({ ...r, flow_name: r.flow_name || x.name })));
    // 今日卡片 / 近 14 天趋势 / 最常跑的 5 个——聚合数学在 utils/rpaOverview.summarizeOverview（口径一字未改：
    // 14 天窗口之外的账不硬凑、没有 duration_ms 的老账按没有计、「最近一次」＝按开始时刻排完落在最后那条）
    const sum = summarizeOverview(all);
    ovToday.value = sum.today;
    ovTrend.value = sum.trend;
    ovTop.value = sum.top;
  } catch (e) {
    ovErr.value = (e as Error).message || ui('读取运行账失败');
  } finally { ovLoading.value = false; }
}
function ovTrendMax(): number { return ovTrendMaxOf(ovTrend.value); } // 柱高基准（至少 1）在 utils/rpaOverview

// ── 操作记录（2026-08-18·团队审计·仅管理员可见）：谁改了/跑了/删了什么，最近 30 条，一键复制 ──
// 后端纯只读查询接口；摘要只讲动作不讲参数，凭据绝不留明文（后端打码）。
// 条目形状 AuditEntry、动作中文表 AUDIT_ACTION_LABEL、复制用的一行 auditLine 都在 utils（rpaRunFmt / rpaOptions）
const auditEntries = ref<AuditEntry[]>([]);
const auditCopied = ref(false);
let auditCopyTimer = 0;
const isAdminUser = computed(() => useAuthStore().user?.role === 'admin');
async function loadAudit(): Promise<void> {
  if (!isAdminUser.value) return; // 普通用户后端也拒（双闸）——不白请求
  try {
    const r = await apiGet<{ entries?: AuditEntry[] }>('/api/rpa/audit');
    auditEntries.value = r.entries || [];
  } catch { auditEntries.value = []; } // 读不到如实空着（绝不编造）
}
function copyAudit(): void {
  if (!auditEntries.value.length) return;
  void copyOut(auditEntries.value.map(auditLine).join('\n'), () => {
    auditCopied.value = true;
    window.clearTimeout(auditCopyTimer);
    auditCopyTimer = window.setTimeout(() => { auditCopied.value = false; }, 1600);
  });
}

// ── 干跑（2026-08-18）：按执行顺序把流程「演一遍」但绝不真执行任何动作 ──
//    与「校验」的区别（UI 话术同一口径）：校验=静态查结构；干跑=按依赖顺序逐步骤推演，
//    含 ${变量} 替换成值、循环展开、子流程内联、高危步骤点名。不联网、零副作用（引擎侧 dry_run）。
// 报告形状（DryStep/DryReport）与「复制成纯文本」的 dryReportText 在 utils/rpaRunFmt
const dryRunOpen = ref(false);
const dryBusy = ref(false);
const dryErr = ref('');
const dryReport = ref<DryReport | null>(null);
const dryCopied = ref(false);
let dryCopyTimer = 0;
async function runDry(payload: { id?: string; flow?: Record<string, unknown>; variables?: Record<string, unknown> }): Promise<void> {
  dryBusy.value = true;
  dryErr.value = '';
  try {
    const r = await apiPost<{ ok?: boolean; report?: DryReport; error?: string }>('/api/rpa/dry-run', payload);
    if (!r.ok || !r.report) { dryErr.value = r.error || ui('干跑失败'); return; }
    dryReport.value = r.report;
    dryCopied.value = false;
    dryRunOpen.value = true;
  } catch (e) {
    dryErr.value = (e as Error).message;
  } finally {
    dryBusy.value = false;
  }
}
/** 编排器「干跑」：未保存的草稿也能跑（变量取声明里非凭据的默认值）。 */
function builderDryRun(): void {
  const flow = buildFlowFromCards();
  const vars: Record<string, unknown> = {};
  for (const v of builderVars.value) {
    if (v.name.trim() && v.default?.trim() && v.type !== 'credential') vars[v.name.trim()] = v.default.trim();
  }
  void runDry({ flow, variables: vars });
}
/** 流程卡「干跑」：已存流程按当前版本推演。 */
function dryRunCard(f: Flow): void { void runDry({ id: f.id }); }
function copyDryReport(): void {
  void copyOut(dryReportText(dryReport.value), () => {
    dryCopied.value = true;
    window.clearTimeout(dryCopyTimer);
    dryCopyTimer = window.setTimeout(() => { dryCopied.value = false; }, 2500);
  });
}
onBeforeUnmount(() => window.clearTimeout(dryCopyTimer));

// ── 运行结果对比（2026-08-18·纯前端）：历史里勾同一流程任意两次运行 → 并排逐步骤状态，差异行高亮 ──
const cmpSel = ref<Set<number>>(new Set()); // 勾选中的运行（runsList 下标·最多 2 个）
function toggleCmpSel(i: number): void {
  const s = new Set(cmpSel.value);
  if (s.has(i)) s.delete(i);
  else if (s.size < 2) s.add(i);
  else { s.clear(); s.add(i); } // 已勾两个再点第三个：从头来（保持简单）
  cmpSel.value = s;
}
const cmpOpen = ref(false);
function openCompare(): void {
  if (cmpSel.value.size !== 2) return;
  cmpOpen.value = true;
}
// 逐步并排、单步耗时、头一行、结论一句的数学全在 utils/rpaRunFmt（CmpStep/CmpRow 形状同源·阈值口径一字未改）——
// 这里只负责把「勾了哪两条」和 runsList 喂进去。
function cmpPair(): { a?: RunRecord; b?: RunRecord } { return pickCmpPair(runsList.value, cmpSel.value); }
function cmpRows(): CmpRow[] { const { a, b } = cmpPair(); return buildCmpRows(a, b); }
function cmpSummaryLine(): string { const { a, b } = cmpPair(); return cmpSummaryText(a, b); }
function cmpDiffNote(): string { const { a, b } = cmpPair(); return cmpDiffNoteText(buildCmpRows(a, b), a, b); }

async function removeFlow(id: string): Promise<void> {
  if (!window.confirm(ui('确定删除这个流程？流程定义与运行历史将一并删除，不可恢复。'))) return;
  busy.value = true;
  try {
    const r = await apiDelete<{ ok: boolean; error?: string }>(`/api/rpa/flows/${encodeURIComponent(id)}`);
    if (!r.ok && r.error) {
      error.value = r.error;
    } else {
      okMsg.value = ui('已删除');
      await load();
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

async function createFlow(): Promise<void> {
  createErr.value = '';
  if (!createJson.value.trim() && !createName.value.trim()) {
    createErr.value = ui('请先填流程名称，并把流程 DSL JSON 粘贴到下面的大框里（或改用「从模板创建」，一键成稿不用手写 JSON）。');
    return;
  }
  let flow: Record<string, unknown>;
  try {
    flow = JSON.parse(createJson.value.trim());
  } catch {
    createErr.value = ui('DSL JSON 没写完整（大框里要是一份完整的 JSON，以 { 开头、以 } 结尾）。也可以点「从模板创建」选一个现成模板，不用手写。');
    return;
  }
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) {
    createErr.value = ui('DSL JSON 应该是一个对象（{ "steps": [...] }），不是列表或纯文字。');
    return;
  }
  if (!flow.name) {
    createErr.value = ui('流程必须提供 name（或在上面的名称框里填一个）');
    return;
  }
  try {
    const r = await apiPost<{ ok: boolean; flow?: Flow; error?: string }>('/api/rpa/flows', { ...flow, name: createName.value || (flow.name as string) });
    if (!r.ok) {
      createErr.value = r.error || ui('创建失败');
      return;
    }
    createOpen.value = false;
    createName.value = '';
    createJson.value = '';
    okMsg.value = ui('流程已创建（草稿状态）');
    await load();
  } catch (e) {
    createErr.value = (e as Error).message || ui('创建失败');
  }
}

// 流程/运行/步骤三张状态中文表（含 T130 补的 stopped、timeout 两档）已收进 utils/rpaOptions

// ── 从模板创建（WP6：内置高频场景·选模板→填变量→一键成草稿）──
// 模板预览（OA-20260819-05）：引擎算好的逐步中文名+「这步做什么」+ 风险摘要（单一真源，前端只渲染）。
// 两个形状（TplPreviewStep / TplPreview）与摘要文案、变量校验全在 utils/rpaTplVars。
const templates = ref<TplSummary[]>([]);
const tplOpen = ref(false);
const tplDetail = ref<TplDetail | null>(null);
const tplVars = ref<Record<string, string>>({});
const tplBusy = ref(false);
// 模板预览「高级信息」折叠状态（内部 kind/工具名收在这里，默认不打扰——黑盒 OA-20260819-05）。
const tplAdvOpen = ref(new Set<number>());
function toggleTplAdv(i: number): void {
  const s = new Set(tplAdvOpen.value);
  if (s.has(i)) s.delete(i); else s.add(i);
  tplAdvOpen.value = s;
}
/** 预览步骤：引擎 preview 优先（单一真源）；老后端没有 preview 时用模块目录的中文名兜底，再兜 kind 原文。 */
function tplPreviewSteps(): TplPreviewStep[] {
  const d = tplDetail.value;
  if (!d) return [];
  if (d.preview?.steps?.length) return d.preview.steps;
  return (d.steps || []).map((s) => {
    const kind = String(s.kind || '');
    const hit = kindLabelOf(kind);
    return { id: s.id, kind, label: hit.label || kind, desc: hit.desc, risk: 'low' };
  });
}
// 下面两个只是把 ref 喂给 utils/rpaTplVars 里的真源（查表与文案数学都在那边，可独立单测）。
/** kind → 模块目录中文名/说明（导入预览等「只有 kind」的场景用；查不到如实回退原文）。 */
function kindLabelOf(kind: string, tool?: string): { label: string; desc: string } {
  return kindLabelIn(moduleGroups.value, kind, tool);
}
/** 预览顶部风险摘要一行：将访问哪些站点（去重域名）· 会生成哪些产物 · 是否调用模型。 */
function tplRiskSummary(): string { return tplRiskSummaryOf(tplDetail.value?.preview); }
// list 型变量的拆项 tplListItems、网址清单逐项校验 tplListIssues（含「是不是网址型」与「疑似内网」两条判据）
// 全在 utils/rpaTplVars——只提醒不拦的诚实露出，口径一字未改。

// ── 模板收藏置顶（2026-08-18·纯本地偏好）：☆ 收藏存 localStorage，收藏的排最前带小标——内置/团队模板同一待遇 ──
const TPL_STARS_KEY = 'owlagent.rpa.tplStars';
function _loadTplStars(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(TPL_STARS_KEY) || '[]');
    return new Set(Array.isArray(v) ? v.map(String) : []);
  } catch { return new Set(); }
}
const tplStars = ref<Set<string>>(_loadTplStars());
function toggleTplStar(id: string): void {
  const s = new Set(tplStars.value);
  if (s.has(id)) s.delete(id); else s.add(id);
  tplStars.value = s;
  localStorage.setItem(TPL_STARS_KEY, JSON.stringify([...s]));
}
const sortedTemplates = computed(() => {
  const st = tplStars.value;
  const starred = templates.value.filter((t) => st.has(t.id));
  const rest = templates.value.filter((t) => !st.has(t.id));
  return [...starred, ...rest]; // 收藏置顶·其余保原序
});

function toggleTemplates(): void {
  tplOpen.value = !tplOpen.value;
  if (tplOpen.value && !templates.value.length) void loadTemplates();
}

async function loadTemplates(): Promise<void> {
  tplBusy.value = true;
  try {
    const r = await apiGet<{ templates?: TplSummary[] }>('/api/rpa/templates');
    templates.value = r.templates || [];
  } catch (e) {
    error.value = (e as Error).message || ui('模板加载失败');
  } finally {
    tplBusy.value = false;
  }
}

async function pickTemplate(id: string): Promise<void> {
  error.value = '';
  try {
    void loadModules(); // 模块目录到位后，老后端缺 preview 时也能用中文名兜底（不 await·不挡预览）
    const r = await apiGet<{ template?: TplDetail }>(`/api/rpa/templates/${encodeURIComponent(id)}`);
    tplDetail.value = r.template || null;
    tplAdvOpen.value = new Set(); // 换模板重置「高级信息」折叠
    // 模板自带默认值的变量先填上（能默认别手填——用户极简面板基调；留空仍可改）
    tplVars.value = {};
    for (const [k, spec] of Object.entries(tplDetail.value?.variables || {})) {
      if (spec?.default) tplVars.value[k] = String(spec.default);
    }
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function instantiateTpl(): Promise<void> {
  if (!tplDetail.value) return;
  tplBusy.value = true;
  try {
    // 类型感知：list 型按行/逗号拆成真列表；credential 也照常传（后端 vault 引用可留空）
    const vars: Record<string, unknown> = {};
    for (const [k, spec] of Object.entries(tplDetail.value.variables || {})) {
      const raw = (tplVars.value[k] || '').trim();
      if (!raw) continue;
      vars[k] = spec?.type === 'list'
        ? raw.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean)
        : raw;
    }
    const r = await apiPost<{ ok: boolean; flow?: Flow; error?: string }>(
      `/api/rpa/templates/${encodeURIComponent(tplDetail.value.id)}/instantiate`, { variables: vars });
    if (!r.ok) {
      error.value = r.error || ui('实例化失败');
      return;
    }
    tplOpen.value = false;
    tplDetail.value = null;
    okMsg.value = ui('已从模板创建流程（草稿·可再微调）');
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    tplBusy.value = false;
  }
}

// ══════════════════════════════════════════════════════════════════════
// ★ 可视化编排器（用户 2026-08-16「模块拖拽搭流程·全能力子模块」）：
//   左=模块库（插件能力目录全量 + 控制流原语），拖入右侧步骤序列串成总流程；
//   参数表单按模块自带 schema 自动生成（不写 JSON）；校验真过引擎；保存=DSL 草稿。
// ══════════════════════════════════════════════════════════════════════

const builderOpen = ref(false);
// 窄屏抽屉 + 顶栏收纳（2026-08-18）：≤1080px 模块库/试跑栏收成可切换抽屉、次要按钮收进「⋯」
const paletteDrawer = ref(false);
const runDrawer = ref(false);
const barMoreOpen = ref(false);
const builderEditId = ref('');
const builderName = ref('');
const builderSteps = ref<BuilderStep[]>([]);
const moduleGroups = ref<ModuleGroup[]>([]);
const excludedNotes = ref<Array<{ label: string; reason: string }>>([]);
const modulesLoaded = ref(false);
const moduleSearch = ref('');
const collapsedGroups = ref(new Set<string>());
const builderErr = ref('');
const builderOk = ref('');
const builderBusy = ref(false);
watch(builderBusy, busy => { if (busy) asyncScope.invalidate('builder-navigation'); }, { flush: 'sync' });
const varsOpen = ref(false);
const badStepId = ref(''); // 校验失败定位的步骤卡 id（红框高亮）
// ── 画布小地图（2026-08-18·纯前端）：长流程（>12 步）编排器右侧出缩略图——
//    每步一个小色块（按 kind 分类着色·高危描红边·禁用变淡）；点块 → 主画布滚动定位到那张卡并高亮一下。
//    ≤12 步不显示（短流程一眼看全，别过度设计）。不碰引擎。
const MINIMAP_MIN_STEPS = 12;
let mmFlashTimer = 0;
onBeforeUnmount(() => window.clearTimeout(mmFlashTimer));
// 色块的分类与 class 表（mmKindClass / mmBlockClass）在 utils/rpaBuilderBits；点块滚动定位留在这里（要碰 DOM）。
function mmJump(i: number): void {
  const s = builderSteps.value[i];
  if (!s) return;
  const el = document.querySelector<HTMLElement>(`.scard[data-stepid="${CSS.escape(s.id)}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('mm-flash');
  window.clearTimeout(mmFlashTimer);
  mmFlashTimer = window.setTimeout(() => el.classList.remove('mm-flash'), 1600);
}
watch(() => waitingFlows().length, () => maybeNotifyWaiting());
function markBadStep(stepId: string): void {
  badStepId.value = stepId;
  if (!stepId) return;
  const card = builderSteps.value.find((s) => s.id === stepId);
  if (card) card.expanded = true;
  setTimeout(() => {
    document.querySelector(`[data-stepid="${CSS.escape(stepId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 60);
}
const dropIndex = ref(-1); // 拖拽悬浮的插入位（-1=末尾）

// ── 分栏宽度·分界线上按住左键拖拽调整（用户 2026-08-16）──
const paletteW = ref(Number(localStorage.getItem('rpa.palette.w')) || 352);
const runPaneW = ref(Number(localStorage.getItem('rpa.runpane.w')) || 380);
function startPaneResize(which: 'palette' | 'runpane', ev: MouseEvent): void {
  ev.preventDefault();
  const startX = ev.clientX;
  const startW = which === 'palette' ? paletteW.value : runPaneW.value;
  const onMove = (e: MouseEvent): void => {
    const dx = e.clientX - startX;
    if (which === 'palette') paletteW.value = Math.min(560, Math.max(240, startW + dx));
    else runPaneW.value = Math.min(680, Math.max(280, startW - dx)); // 右栏向左拖变宽
  };
  const onUp = (): void => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.setItem(which === 'palette' ? 'rpa.palette.w' : 'rpa.runpane.w', String(which === 'palette' ? paletteW.value : runPaneW.value));
  };
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

// 分类图标（Finder 式视觉锚点）catIcon、成功条件 CHECK_TYPES、失败策略 ON_ERROR_TYPES 三张表都在 utils/rpaOptions

let loadingModules: Promise<string> | null = null;
function loadModules(): Promise<string> {
  if (modulesLoaded.value) return Promise.resolve('');
  return loadingModules ??= fetchModules().finally(() => { loadingModules = null; });
}
async function fetchModules(): Promise<string> {
  try {
    const r = await apiGet<{ groups?: ModuleGroup[]; excluded?: Array<{ label: string; reason: string }>; error?: string }>('/api/rpa/modules');
    if (r?.error || !Array.isArray(r?.groups) || r.groups.some(g => !Array.isArray(g?.modules))) {
      throw new Error(r?.error || ui('模块目录不完整'));
    }
    moduleGroups.value = r.groups;
    excludedNotes.value = r.excluded || [];
    modulesLoaded.value = true;
    // 默认只展开最常用的三组（控制流/操作浏览器/AI 处理），其余收起——首屏不再一屏长条，要找再展开
    collapsedGroups.value = new Set(
      r.groups.map((g) => g.category).filter((c) => !['控制流', '操作浏览器', 'AI 处理'].includes(c)));
    // 用户自己调过的折叠状态优先（localStorage 记忆）
    try {
      const saved = JSON.parse(localStorage.getItem('rpa.collapsed') || 'null') as string[] | null;
      if (Array.isArray(saved)) collapsedGroups.value = new Set(saved);
    } catch { /* 脏数据用默认 */ }

    return '';
  } catch (e) { return ui('模块库加载失败：') + (e as Error).message; }
}

type BuilderHop = Pick<Flow, 'id' | 'name'>;
const builderTrail = ref<BuilderHop[]>([]);
let openedDraft = '';
// 标题和步骤表单可直接双向绑定。仅在开关、跳转时比较内容，展开步骤不算编辑。
function builderDraft(): string {
  const steps = builderSteps.value.map(({ expanded, module, ...step }) => step);
  return JSON.stringify([builderName.value, builderVars.value, steps]);
}
function draftChanged(): boolean {
  return builderOpen.value && builderDraft() !== openedDraft;
}

function openBuilder(flow?: Flow, trail: BuilderHop[] = []): void {
  // 先把整份数据反解好，成功后才替换现有草稿、撤销记录和面包屑。
  const steps = (flow?.steps || []).map((s, i) => stepToCard(s, i));
  const variables = Object.entries(((flow as unknown as Record<string, unknown>)?.variables || {}) as Record<string, Record<string, unknown>>)
    .map(([k, v]) => ({ name: k, desc: String(v?.desc || ''), type: v?.type as string | undefined, default: String(v?.default || ''), orig: (v && typeof v === 'object') ? { ...v } : {} })); // BUG-32：type 必须带过（凭据型丢了会退成明文单行框）；default 2026-08-18：默认值列；orig 2026-09-05 T161：原 spec 打底，未知键往返不丢
  const token = asyncScope.next('builder-navigation');
  builderOpen.value = true;
  builderDirty.value = false;
  builderTrail.value = trail;
  builderErr.value = '';
  builderOk.value = '';
  builderEditId.value = flow?.id || '';
  builderName.value = flow?.name || '';
  builderSteps.value = steps;
  builderVars.value = variables;
  openedDraft = builderDraft();
  undoStack.value = [];
  redoStack.value = [];
  selectedStepId.value = '';
  badStepId.value = '';
  if (!modulesLoaded.value) {
    void loadModules().then(issue => {
      if (issue && asyncScope.isCurrent(token)) builderErr.value = issue;
    });
  }
}

// 表单值归一 coerceVal（数字原样·布尔存串·对象存 JSON 串）在 utils/rpaBuilderBits

function findModule(kind: string, tool?: string): RpaModule | null {
  for (const g of moduleGroups.value) {
    for (const m of g.modules) {
      if (m.kind === 'plugin.call' && tool && m.tool === tool) return m;
      if (m.kind === kind && kind !== 'plugin.call') return m;
    }
  }
  return null;
}

function stepToCard(s: Record<string, unknown>, i: number): BuilderStep {
  const kind = String(s.kind || '');
  const params = (s.params as Record<string, unknown>) || {};
  const locator = (s.locator as Record<string, unknown>) || {};
  const tool = kind === 'plugin.call' ? String(params.tool || '') : '';
  const mod = findModule(kind, tool);
  const values: Record<string, string | number> = {};
  if (mod?.builtin) {
    for (const f of mod.fields || []) {
      if (f.key.startsWith('locator.')) values[f.key] = coerceVal(locator[f.key.slice(8)] ?? f.default ?? '');
      else values[f.key] = coerceVal(params[f.key] ?? f.default ?? '');
    }
  } else if (kind === 'plugin.call') {
    const args = (params.args as Record<string, unknown>) || {};
    for (const k of Object.keys(args)) values[k] = coerceVal(args[k]);
  } else {
    // 未知 kind：参数原样装进表单（JSON 兜底可见）
    for (const k of Object.keys(params)) values[k] = coerceVal(params[k]);
  }
  if (s.disabled) values.__disabled = 'true'; // 禁用状态反解回卡
  const sc = (s.success_check as Record<string, unknown>) || {};
  const ct = sc.contains !== undefined ? 'contains' : sc.equals !== undefined ? 'equals' : sc.regex !== undefined ? 'regex' : 'not_empty';
  return {
    id: String(s.id || `s${i + 1}`), kind, label: mod?.label || kind, desc: mod?.desc || '',
    values, module: mod,
    origLocator: Object.keys(locator).length ? locator : undefined, // BUG-32：表单没覆盖到的定位键原样保留
    origCandidates: Array.isArray(s.locator_candidates) ? s.locator_candidates as Array<Record<string, unknown>> : undefined,
    note: String(s.note || ''), // 转换注记（录制网址升级等）——反解回卡，保存时原样带过
    risk: String(s.risk || mod?.default_risk || 'low'),
    on_error: String(s.on_error || 'retry'),
    idempotency_key: String(s.idempotency_key || ''),
    checkType: ct, checkValue: String(sc[ct as 'contains' | 'equals' | 'regex'] ?? ''),
    expanded: false,
  };
}

function moduleToCard(mod: RpaModule, index: number): BuilderStep {
  const values: Record<string, string | number> = {};
  if (mod.builtin) {
    for (const f of mod.fields || []) values[f.key] = coerceVal(f.default ?? (f.type === 'number' ? 1 : ''));
  } else {
    const props = mod.argsSchema?.properties || {};
    for (const [k, p] of Object.entries(props)) {
      if (p.default !== undefined) values[k] = coerceVal(p.default);
    }
  }
  const riskMap: Record<string, string> = { safe: 'low', medium: 'medium', high: 'high' };
  const risk = mod.builtin ? (mod.default_risk || 'low') : (riskMap[mod.risk] || 'low');
  const step: BuilderStep = {
    id: `s${Date.now().toString(36)}${index}`,
    kind: mod.kind, label: mod.label, desc: mod.desc,
    values, module: mod,
    risk, on_error: mod.onErrorDefault || 'retry',
    idempotency_key: '',
    checkType: 'not_empty', checkValue: '',
    expanded: false, // 2026-08-18 用户：新拖入的模块默认收起（点开才编辑）——长流程不再一拖一长条
  };
  if (mod.needsIdempotency) step.idempotency_key = `${mod.kind.replace(/\W+/g, '_')}_${Date.now().toString(36)}`;
  return step;
}

function addModule(mod: RpaModule, index = -1): void {
  snapshotSteps();
  modFreq.value[mod.id] = (modFreq.value[mod.id] || 0) + 1;
  localStorage.setItem('rpa.modfreq', JSON.stringify(modFreq.value));
  const card = moduleToCard(mod, builderSteps.value.length);
  if (index >= 0 && index <= builderSteps.value.length) builderSteps.value.splice(index, 0, card);
  else builderSteps.value.push(card);
  builderErr.value = '';
}

function removeStep(i: number): void { snapshotSteps(); builderSteps.value.splice(i, 1); }

function moveStep(from: number, to: number): void {
  if (from === to || from < 0 || from >= builderSteps.value.length) return;
  snapshotSteps();
  const t = builderSteps.value.splice(from, 1)[0];
  builderSteps.value.splice(Math.min(to, builderSteps.value.length), 0, t);
}

// 扁平约定：loop.forEach 作用于其后所有同级步骤——数 i 之前有活着的循环就缩进（数学在 utils/rpaBuilderBits）
function loopDepth(i: number): number { return loopDepthAt(builderSteps.value, i); }

function buildFlowFromCards(): Record<string, unknown> {
  const steps = builderSteps.value.map((c, i) => {
    const params: Record<string, unknown> = {};
    const locator: Record<string, unknown> = { ...(c.origLocator || {}) }; // BUG-32：原定位器打底（表单没管的键不丢）
    if (c.kind === 'plugin.call' && c.module) {
      const args: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(c.values)) {
        if (v === undefined || v === '') continue;
        const spec = c.module.argsSchema?.properties?.[k];
        if (spec?.type === 'number' || spec?.type === 'integer') {
          const n = Number(v);
          if (!Number.isNaN(n)) args[k] = n;
          else args[k] = v;
        } else if (spec?.type === 'boolean') {
          args[k] = String(v) === 'true';
        } else if (spec?.type === 'array' || spec?.type === 'object') {
          try { args[k] = typeof v === 'string' ? JSON.parse(v) : v; } catch { args[k] = v; }
        } else args[k] = v;
      }
      params.tool = c.module.tool;
      params.args = args;
    } else if (c.module?.builtin) {
      for (const f of c.module.fields || []) {
        const v = c.values[f.key];
        if (v === undefined || v === '') continue;
        if (f.key.startsWith('locator.')) {
          locator[f.key.slice(8)] = v;
        } else if (f.type === 'number') {
          const n = Number(v);
          params[f.key] = Number.isNaN(n) ? v : n;
        } else params[f.key] = v;
      }
      // 原语模板参数兜底（如 loop.forEach 的 var 默认值）
      for (const [k, v] of Object.entries(c.module.paramsTemplate || {})) {
        if (!(k in params)) params[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(c.values)) if (v !== undefined && v !== '') params[k] = v;
    }
    const step: Record<string, unknown> = {
      id: c.id || `s${i + 1}`, kind: c.kind, risk: c.risk,
      params,
      ...(isDisabled(c) ? { disabled: true } : {}),
      ...(c.note ? { note: c.note } : {}), // 转换注记（录制网址升级等）保存不丢
      success_check: c.checkType === 'not_empty' ? { not_empty: true } : { [c.checkType]: c.checkValue },
      on_error: c.on_error,
    };
    if (Object.keys(locator).length) step.locator = locator;
    else if (c.module?.locatorTemplate) step.locator = { ...c.module.locatorTemplate };
    if (c.origCandidates?.length) step.locator_candidates = c.origCandidates;
    if ((c.risk === 'high' || c.risk === 'irreversible') && c.idempotency_key) {
      step.idempotency_key = c.idempotency_key;
    }
    return step;
  });
  const flow: Record<string, unknown> = { name: builderName.value.trim(), risk_level: 'low', steps };
  const vars = builderVars.value.filter((v) => v.name.trim());
  if (vars.length) {
    // T161：整份写回后 variables 会被整块覆盖——原 spec 里编排器没建模的键（未来扩展/别处写进来的）
    //   必须原样打底带回，绝不因为「打开编排器→保存」往返一趟就人间蒸发（同 BUG-32 origLocator 范式）。
    //   三个受控键先 delete 再按当前编辑态重写：不删的话「凭据改回单行文本」「清空默认值」会被旧值顶回来。
    flow.variables = Object.fromEntries(vars.map((v) => {
      const spec: Record<string, unknown> = { ...(v.orig || {}) };
      delete spec.type; delete spec.default;
      spec.desc = v.desc.trim();
      if (v.type && v.type !== 'text') spec.type = v.type;
      if (v.default && v.default.trim()) spec.default = v.default.trim();
      return [v.name.trim(), spec];
    }));
  }
  return flow;
}

async function builderValidate(): Promise<boolean> {
  builderErr.value = '';
  builderOk.value = '';
  if (!builderName.value.trim()) { builderErr.value = ui('请先给流程起个名字'); return false; }
  if (!builderSteps.value.length) { builderErr.value = ui('流程还没有步骤——从左边模块库拖几个模块进来'); return false; }
  // T161：变量落盘了就得先自查——重名会被后者悄悄盖掉、有内容却没填名字的整行会被丢弃，两样都是真丢用户输入。
  const vNames = builderVars.value.map((v) => v.name.trim());
  const dupVar = vNames.find((n, i) => n && vNames.indexOf(n) !== i);
  if (dupVar) { builderErr.value = ui('输入变量「{0}」重名了——同名变量只会保留最后一个，请改名或删掉多余的那行', [dupVar]); return false; }
  if (builderVars.value.some((v) => !v.name.trim() && ((v.desc || '').trim() || (v.default || '').trim()))) {
    builderErr.value = ui('有一行输入变量填了说明/默认值却没填变量名——补上名字，或点 ✕ 删掉这行（否则保存时会被丢弃）');
    return false;
  }
  const missing = checkRequiredLocal();
  if (missing) { builderErr.value = missing; return false; }
  try {
    const r = await apiPost<{ valid?: boolean; errors?: string; error?: string }>('/api/rpa/validate-dsl', { flow: buildFlowFromCards() });
    if (r.valid) { builderOk.value = ui('校验通过：流程结构合法，可以保存'); markBadStep(''); return true; }
    builderErr.value = (r.errors || r.error || ui('校验没通过')) + '';
    // 错误文本带「步骤 sX」→ 红框标出那张卡并滚过去（用户：别让我自己找是哪步错了）
    const m = /步骤\s+(\S+)/.exec(builderErr.value);
    markBadStep(m ? m[1].replace(/[:：]$/, '') : '');
    return false;
  } catch (e) {
    builderErr.value = (e as Error).message;
    return false;
  }
}

async function builderSave(): Promise<void> {
  builderBusy.value = true;
  try {
    const flow = buildFlowFromCards();
    const okToSave = await builderValidate();
    if (!okToSave) return;
    if (builderEditId.value) {
      // T161（2026-09-05）：引擎 update 是 merge 语义——不显式送 variables，编辑既有流程时「加/改/删变量」
      //   全都落不了盘（旧值原样回来）。显式空对象＝用户确实一个变量都不要了。
      await apiPut(`/api/rpa/flows/${encodeURIComponent(builderEditId.value)}`, { name: flow.name, steps: flow.steps, variables: flow.variables ?? {} });
      okMsg.value = ui('流程已保存为新版本');
    } else {
      await apiPost('/api/rpa/flows', flow);
      okMsg.value = ui('流程已创建（草稿状态）');
    }
    builderOpen.value = false;
    builderDirty.value = false; // T161：存过了就不脏（原先只有「保存并试跑」「另存为」置了，这条漏了——否则下次重开一个字没改按 Esc 也弹确认）
    await load();
  } catch (e) {
    builderErr.value = (e as Error).message;
  } finally {
    builderBusy.value = false;
  }
}

// ── HTML5 原生拖拽（零新依赖）：模块卡/步骤卡共用 ──
const dragPayload = ref<{ type: 'module' | 'step'; index?: number; module?: RpaModule } | null>(null);
function onDragStartModule(mod: RpaModule, ev: DragEvent): void {
  dragPayload.value = { type: 'module', module: mod };
  ev.dataTransfer?.setData('text/plain', mod.id);
  if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'copy';
}
function onDragStartStep(i: number, ev: DragEvent): void {
  dragPayload.value = { type: 'step', index: i };
  ev.dataTransfer?.setData('text/plain', String(i));
  if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
}
function onDragOverStep(i: number, ev: DragEvent): void {
  ev.preventDefault();
  dropIndex.value = i;
}
function onDragLeaveList(): void { dropIndex.value = -1; }
function onDropOnList(ev: DragEvent): void {
  ev.preventDefault();
  const p = dragPayload.value;
  dragPayload.value = null;
  const at = dropIndex.value;
  dropIndex.value = -1;
  if (!p) return;
  if (p.type === 'module' && p.module) addModule(p.module, at >= 0 ? at : -1);
  else if (p.type === 'step' && p.index !== undefined) moveStep(p.index, at >= 0 ? at : builderSteps.value.length);
}
// 列表编辑、查看子流程、面包屑共用一个请求代次。返回时仍停在原处且用户没有继续编辑才切换。
async function readBuilderFlow(target: BuilderHop, trail: BuilderHop[] = []): Promise<boolean> {
  const token = asyncScope.next('builder-navigation');
  if (builderBusy.value) return false;
  const fromBuilder = builderOpen.value;
  const draft = fromBuilder ? builderDraft() : '';
  const report = fromBuilder ? builderErr : error;
  report.value = '';
  try {
    const r = await apiGet<{ ok?: boolean; flow?: Flow; error?: string }>(`/api/rpa/flows/${encodeURIComponent(target.id)}`);
    if (!asyncScope.isCurrent(token)) return false;
    const flow = r?.flow;
    if (r?.ok === false || r?.error || !flow || flow.id !== target.id || typeof flow.name !== 'string' || !flow.name.trim() ||
        !Array.isArray(flow.steps) || flow.steps.some(step => typeof step?.kind !== 'string' || !step.kind)) {
      throw new Error(r?.error || ui('流程「{0}」读取失败，请稍后再试', [target.name]));
    }
    const issue = await loadModules();
    if (!asyncScope.isCurrent(token)) return false;
    if (issue) throw new Error(issue);
    if (fromBuilder && draft !== builderDraft()) {
      report.value = ui('读取期间当前流程有新改动，已保留在这里。请保存后再切换。');
      return false;
    }
    openBuilder(flow, trail);
    return true;
  } catch (e) {
    if (asyncScope.isCurrent(token)) report.value = (e as Error).message || ui('读取流程失败');
    return false;
  }
}
async function editFlow(f: Flow): Promise<void> {
  await readBuilderFlow(f);
}

// ── 子流程可视化跳转（2026-08-18）：编排器里「调用子流程」卡上加「查看子流程」——
//    点开直接进该子流程的编排视图，顶部面包屑「主流程 ▸ 子流程名」逐级返回；子流程不存在如实提示。
//    刻意不做嵌套编辑同步——跳过去看/改的是子流程自己，改动保存也在它自己名下（各自编排器各管各的）。
function subflowNameOf(s: BuilderStep): string { return String(s.values.flow || '').trim(); }
async function viewSubflow(s: BuilderStep): Promise<void> {
  asyncScope.invalidate('builder-navigation');
  const target = subflowNameOf(s);
  if (!target) { builderErr.value = ui('这一步还没填要调哪个子流程——先在「子流程名称」里填上目标流程的名字'); return; }
  const hit = flows.value.find((f) => f.name.trim() === target);
  if (!hit) { builderErr.value = ui('子流程「{0}」不存在（可能被删除或改名了）——去流程列表核实后再来', [target]); return; }
  if ((builderDirty.value && (builderSteps.value.length || builderVars.value.length)) || draftChanged()) {
    if (!window.confirm(ui('当前编排器里有没保存的改动，跳过去看子流程会离开这版改动（已保存的流程不受影响），确定吗？'))) return;
  }
  const trail = builderTrail.value.slice();
  if (builderEditId.value) trail.push({ id: builderEditId.value, name: builderName.value.trim() || '未命名流程' });
  const ancestor = trail.findIndex(hop => hop.id === hit.id);
  if (await readBuilderFlow(hit, ancestor < 0 ? trail : trail.slice(0, ancestor))) {
    builderOk.value = ui('正在查看子流程「{0}」——要改就在这里改，保存落在它自己名下；点上面的面包屑逐级返回', [target]);
  }
}
async function jumpTrail(i: number): Promise<void> {
  asyncScope.invalidate('builder-navigation');
  const hop = builderTrail.value[i];
  if (!hop) return;
  if ((builderDirty.value && (builderSteps.value.length || builderVars.value.length)) || draftChanged()) {
    if (!window.confirm(ui('当前有没保存的改动，返回上一层会丢弃这版改动，确定吗？'))) return;
  }
  await readBuilderFlow(hop, builderTrail.value.slice(0, i));
}

// ── 批量运行（2026-08-18）：流程列表多选 → 「顺序运行 N 个」按列表顺序逐个跑（上一个结束才起下一个·绝不并发）。
//    右下批量进度卡（第 k/N 个·当前流程名·每个成败点数）；任一失败默认继续跑完、汇总如实标注，「失败即停」可勾（默认不勾）。
//    实现纯前端逐个调既有 /run SSE 接口——权限闸/落账与单跑完全一致，绝不在引擎另造批量执行器。
const batchMode = ref(false);
const batchSel = ref<Set<string>>(new Set());
const batchStopOnFail = ref(false);
function toggleBatchMode(): void {
  batchMode.value = !batchMode.value;
  batchSel.value = new Set();
}
function toggleBatchSel(id: string): void {
  const s = new Set(batchSel.value);
  if (s.has(id)) s.delete(id); else s.add(id);
  batchSel.value = s;
}
function batchPicked(): Flow[] { return flows.value.filter((f) => batchSel.value.has(f.id)); } // 按列表顺序
// ── 运行结果通知设置（2026-08-18）：默认关；开了以后失败必通知、成功可选勾。发送走后端既有外部通道投递链路。──
// 可选渠道表 NOTIFY_CHANNEL_OPTIONS 在 utils/rpaOptions
const notifyOpen = ref(false);
const notifySettings = ref<NotifySettings>({ enabled: false, channel: '', onSuccess: false });
async function loadNotifySettings(): Promise<void> {
  try {
    notifySettings.value = await apiGet<NotifySettings>('/api/rpa/notify-settings');
  } catch { /* 读不到就保持默认（关·不打扰） */ }
}
async function saveNotifySettings(): Promise<void> {
  try {
    const r = await apiPut<{ settings?: NotifySettings }>('/api/rpa/notify-settings', notifySettings.value);
    if (r.settings) notifySettings.value = r.settings;
    okMsg.value = notifySettings.value.enabled ? ui('运行通知已开启（{0}）', [notifySettings.value.channel]) : ui('运行通知已关闭');
  } catch (e) {
    error.value = (e as Error).message || ui('通知设置保存失败');
  }
}
function toggleNotifyEnabled(): void {
  notifySettings.value.enabled = !notifySettings.value.enabled;
  if (notifySettings.value.enabled && !notifySettings.value.channel) notifySettings.value.channel = NOTIFY_CHANNEL_OPTIONS[0];
  void saveNotifySettings();
}

// ── 链式触发（2026-08-18）：流程可设「成功后自动跑」另一个流程（⋯菜单设置）──
//    A 成功 → 自动起 B（用 B 声明的变量默认值）；失败/被停绝不连带；循环链与超深链引擎侧当场拒（这里如实亮中文原因）。
const chainFlow = ref<Flow | null>(null);
const chainErr = ref('');
const chainBusy = ref(false);
function chainTargetName(f: Flow): string {
  return flows.value.find((x) => x.id === f.on_success_flow)?.name || ui('（目标流程已不存在）');
}
async function setChain(f: Flow, targetId: string): Promise<void> {
  chainBusy.value = true;
  chainErr.value = '';
  try {
    await apiPut(`/api/rpa/flows/${encodeURIComponent(f.id)}`, { on_success_flow: targetId });
    const tName = flows.value.find((x) => x.id === targetId)?.name || '';
    okMsg.value = targetId ? ui('已设置：「{0}」成功后自动跑「{1}」', [f.name, tName]) : ui('已取消「{0}」的链式触发', [f.name]);
    chainFlow.value = null;
    await load();
  } catch (e) {
    chainErr.value = (e as Error).message || ui('设置失败'); // 引擎拒的（循环链/超深）原样亮出来
  } finally {
    chainBusy.value = false;
  }
}

// ── 链路图（2026-08-18）：把设了链式触发的流程画成 A → B → C 横向线（概览页签）──
//    断链（目标流程被删）如实画虚线+红字「断链」；点节点跳到流程卡。没链式流程整块不显示。
// 连线数学（链头起走·断链如实画·成环兜底·漏的补画）在 utils/rpaOverview.buildChainLines
function chainLines(): Array<{ id: string; nodes: Array<{ flow?: Flow; broken?: boolean }> }> {
  return buildChainLines(flows.value);
}

// ── 每周简报（2026-08-18）：一键生成上周运行汇总（确定性真计量）。定时子系统没有系统级任务先例，
//    按预案降级为面板内按钮——绝不硬造伪系统任务。发送走「通知」同一条外部通道投递链路。
const weeklyText = ref('');
const weeklyBusy = ref(false);
const weeklySendNote = ref('');
async function genWeekly(): Promise<void> {
  weeklyBusy.value = true;
  weeklySendNote.value = '';
  try {
    const r = await apiGet<{ report?: string; error?: string }>('/api/rpa/weekly-report');
    weeklyText.value = r.report || r.error || '';
  } catch (e) {
    weeklyText.value = (e as Error).message || ui('统计失败');
  } finally {
    weeklyBusy.value = false;
  }
}
async function sendWeekly(): Promise<void> {
  weeklyBusy.value = true;
  weeklySendNote.value = '';
  try {
    const r = await apiPost<{ ok?: boolean; sent?: boolean; channel?: string; error?: string }>('/api/rpa/weekly-report/send', {});
    weeklySendNote.value = r.sent ? ui('已发到{0}', [r.channel]) : ui('未送达（{0}）', [r.error || ui('未知原因')]);
  } catch (e) {
    weeklySendNote.value = ui('未送达（{0}）', [(e as Error).message]);
  } finally {
    weeklyBusy.value = false;
  }
}

// ── 批量运行前预演确认（2026-08-18）：点「顺序运行 N 个」先弹确认页——逐个列出将跑的流程（名字·组·变量默认值·高危/易碎），
//    顶部一句风险汇总，确认才开跑（单个流程运行不加确认·别烦人）。数据全在前端现成（流程列表回全量步骤）。
const batchConfirm = ref<BatchConfirmRow[] | null>(null);
// 变量默认值摘要 batchVarsBrief 与顶部风险汇总 batchConfirmSummary 在 utils/rpaRunFmt
function openBatchConfirm(): void {
  const picked = batchPicked();
  if (picked.length < 2) { error.value = ui('批量运行请至少勾选 2 个流程'); return; }
  batchConfirm.value = picked.map((f) => ({
    f,
    group: f.group || '未分组',
    varsBrief: batchVarsBrief(f),
    highRisk: (f.steps || []).filter((st) => st.risk === 'high' || st.risk === 'irreversible').length,
    fragile: fragileStepCount(f),
  }));
}
function cancelBatchConfirm(): void { batchConfirm.value = null; }
async function confirmBatchRun(): Promise<void> {
  const rows = batchConfirm.value;
  batchConfirm.value = null;
  if (!rows?.length) return;
  await runBatch(batch, rows.map((r) => r.f), {
    run: (f) => streamRun(f.id, runVarsOf(f.variables || {}, {})), // 有输入变量的流程按声明的默认值传参（没默认值的留占位原样跑，与「立即执行」同口径）
    refresh: refreshFlows,
    stopOnFail: () => batchStopOnFail.value,
    wait: () => new Promise((r) => { setTimeout(r, 5000); }),
  });
  void load(); // 刷各流程卡的「上次执行」徽章
}
// 汇总一行（成/败分开数·暂停与停止归「其他」·失败即停如实标注）在 utils/rpaRunFmt
function batchSummary(): string { return batchSummaryOf(batch.value); }

// ── 第四轮（2026-08-16）：运行历史上界面 / 快速上手 / 输入变量 / 步骤复制 / 拖拽自动滚动 ──
const runsOpen = ref('');           // 哪个流程正展开历史（flow id）
const runsList = ref<RunRecord[]>([]);
const runsBusy = ref(false);
async function toggleRuns(id: string): Promise<void> {
  if (runsOpen.value === id) { runsOpen.value = ''; return; }
  runsOpen.value = id;
  cmpSel.value = new Set(); // 换流程重选（对比只在同一流程的两次运行之间）
  await refreshRuns(id);
}
/** 历史区原地刷新（不动展开状态）——执行落定/停止落账后调用。 */
async function refreshRuns(id: string): Promise<void> {
  runsBusy.value = true;
  try {
    const r = await apiGet<{ runs?: RunRecord[]; error?: string }>(`/api/rpa/flows/${encodeURIComponent(id)}/runs?n=10`);
    if (r.error) throw new Error(r.error);
    runsList.value = (r.runs || []).slice().reverse(); // 新的在前
  } catch (e) {
    runsList.value = [];
    error.value = ui('运行历史没查到：{0}', [(e as Error).message]);
  }
  finally { runsBusy.value = false; }
}
// ── 第十一轮（2026-08-17）：耗时/参数胶囊/色条/复制结果 ──
function runDuration(r: unknown): string {
  const rr = (r || {}) as { started_at?: number; finished_at?: number };
  return fmtDur(rr.started_at, rr.finished_at);
}
function runInputVars(rr: RunRecord): Record<string, string> | null {
  const v = (rr as unknown as { input_vars?: Record<string, string> }).input_vars;
  return v && Object.keys(v).length ? v : null;
}
// ── 运行成本台账展示（2026-08-18）：真测出来的计量才显示；老记录没有的字段一律「—」（兼容不迁移）──
// 四个格式化函数（fmtMs / fmtDur / costLine / fmtRunTime）与相对时间 relTime 都在 utils/rpaRunFmt。
function copyRunText(): void {
  const r = running.value;
  if (!r) return;
  const lines = [`执行结果：${r.flow_name}（${RUN_STATUS_LABEL[r.status] || r.status}）`];
  if (r.error) lines.push(r.error);
  for (const s of r.steps) lines.push(`${STEP_STATUS_LABEL[s.status] || s.status} ${s.kind}：${s.detail || ''}`);
  void copyOut(lines.join('\n'), () => { okMsg.value = ui('结果已复制到剪贴板'); });
}

function filesOfStep(stepId: string): RunFile[] {
  return (running.value?.files || []).filter((f) => f.url && f.stepId === stepId);
}

// 步骤复制（用户：同一步微调再来一份）
function duplicateStep(i: number): void {
  snapshotSteps();
  const src = builderSteps.value[i];
  const copy: BuilderStep = JSON.parse(JSON.stringify(src));
  copy.id = `${src.id}_copy${Date.now().toString(36)}`;
  copy.expanded = false; // 复制出的新卡同样默认收起
  builderSteps.value.splice(i + 1, 0, copy);
}

// 流程输入变量（对话/定时触发时可传参·${变量名} 引用）——builder 头部编辑
// orig（T161·2026-09-05）：这条变量在盘上的原始 spec。编排器只管 desc/type/default 三个字段，
//   别的键原样打底带回——保存整块覆盖时才不会把没建模的键洗掉（同 BUG-32 origLocator 范式）。
const builderVars = ref<Array<{ name: string; desc: string; type?: string; default?: string; orig?: Record<string, unknown> }>>([]);

function removeVar(i: number): void { builderDirty.value = true; builderVars.value.splice(i, 1); }
function markVarDirty(): void { builderDirty.value = true; } // T161：变量名/类型/说明/默认值改一个字就算改动——Esc 才拦得住

// 空画布快速上手：内置模板一键铺底（步骤含 ${变量} 占位，正好演示参数化）
async function seedFromTemplate(tplId: string): Promise<void> {
  builderBusy.value = true;
  builderErr.value = '';
  try {
    const r = await apiGet<{ template?: { name?: string; steps?: Array<Record<string, unknown>>; variables?: Record<string, { desc?: string }> } }>(`/api/rpa/templates/${encodeURIComponent(tplId)}`);
    const tpl = r.template;
    if (!tpl) { builderErr.value = ui('模板不存在'); return; }
    if (!builderName.value) builderName.value = String(tpl.name || '');
    builderSteps.value = (tpl.steps || []).map((s, i) => stepToCard(s, i));
    builderVars.value = Object.entries(tpl.variables || {}).map(([k, v]) => ({ name: k, desc: String((v as { desc?: string; type?: string; default?: string })?.desc || ''), type: (v as { type?: string })?.type, default: String((v as { default?: string })?.default || ''), orig: (v && typeof v === 'object') ? { ...(v as Record<string, unknown>) } : {} })); // 同上：模板铺底也保类型+默认值；orig T161：模板 spec 的未知键（如 type:"string"）原样打底不丢
    builderOk.value = ui('已按模板铺好步骤——把占位变量换成实际值即可（也可点「输入变量」声明参数）');
  } catch (e) { builderErr.value = (e as Error).message; }
  finally { builderBusy.value = false; }
}

// 拖拽靠近步骤区边缘时自动滚动（长流程拖到顶/底不用松手）
function stepsAutoScroll(ev: DragEvent): void {
  const el = ev.currentTarget as HTMLElement;
  const rect = el.getBoundingClientRect();
  const EDGE = 64;
  if (ev.clientY < rect.top + EDGE) el.scrollTop -= 18;
  else if (ev.clientY > rect.bottom - EDGE) el.scrollTop += 18;
}

// 能力模块表单分区：必填平铺·其余收进「更多参数」
const moreOpen = ref<Record<number, boolean>>({});
// 表单分区 schemaProps 在 utils/rpaBuilderBits；搜索过滤同源（filterModules），这里只把搜索词喂进去。
function filteredModules(g: ModuleGroup): RpaModule[] { return filterModules(g, moduleSearch.value); }

// 首次导览只在主操作能完整展开时出现。切换到小窗口后仍能从顶栏主动打开。
const tourFits = () => window.innerWidth > 1160 && window.innerHeight >= 560;
let autoTour = false;
const tourBox = ref<HTMLElement>();
const TOUR_KEY = 'owlagent.rpa.tourDone';
const tourStep = ref(-1); // -1＝没在导览
const TOUR_STEPS: TourStep[] = [
  { title: '① 录一个流程', sels: ['[data-testid="rpa-rec-btn"]', '[data-testid="rpa-bar-more"]'],
    text: '点击「录制」记录电脑操作，结束后会生成流程草稿。窗口较窄时，从「更多操作」中选择录制。' },
  { title: '② 流程卡与分组筛选', sels: ['[data-testid="rpa-group-chips"]', '.flow-grid', '.onboard'],
    text: '每张卡片对应一条流程。创建多条流程后，可按分组筛选。' },
  { title: '③ 可视化搭建', sels: ['[data-testid="rpa-builder-btn"]'],
    text: '点「可视化搭建」打开编排器：左边模块库把能力拖进画布，串成一条总流程。' },
  { title: '④ 概览看运行情况', sels: ['[data-testid="rpa-ov-tab"]'],
    text: '在「概览」中查看今天的运行次数、成功率和近 14 天的趋势。' },
  { title: '⑤ 遇到问题', sels: ['[data-testid="rpa-tour-btn"]'],
    text: '在搭建页面查看快捷键和快速上手指引。点击顶栏的「使用引导」可重新查看这五步。' },
];
const tourRing = ref({ x: 0, y: 0, w: 0, h: 0, found: false }); // 高亮圈（找不到目标就只出小卡·居中）
const tourCard = ref({ left: 16, top: 16 });
// 只在数真变了才写 ref：下面的「逐帧跟随」每帧都会调 tourPlace，回回赋新对象会把整块导览拖成每帧重渲染。
function setTourRing(x: number, y: number, w: number, h: number, found: boolean): void {
  const c = tourRing.value;
  if (c.found === found && c.x === x && c.y === y && c.w === w && c.h === h) return;
  tourRing.value = { x, y, w, h, found };
}
function setTourCard(left: number, top: number): void {
  const c = tourCard.value;
  if (c.left === left && c.top === top) return;
  tourCard.value = { left, top };
}
function tourPlace(): void {
  const st = TOUR_STEPS[tourStep.value];
  if (!st) return;
  let el: HTMLElement | null = null;
  for (const s of st.sels) {
    const e = document.querySelector(s) as HTMLElement | null;
    if (e && e.offsetParent !== null) { el = e; break; } // offsetParent=null＝藏着（窄屏收进菜单等），跳过换下一个候选
  }
  const PAD = 6;
  const vw = window.innerWidth, vh = window.innerHeight;
  const CW = tourBox.value?.offsetWidth ?? 300, CH = tourBox.value?.offsetHeight ?? 168;
  if (!el) {
    setTourRing(0, 0, 0, 0, false);
    setTourCard(Math.max(12, (vw - CW) / 2), Math.max(12, (vh - CH) / 2));
    return;
  }
  const r = el.getBoundingClientRect();
  setTourRing(r.left - PAD, r.top - PAD, r.width + PAD * 2, r.height + PAD * 2, true);
  const below = r.bottom + PAD + 8;
  const above = r.top - PAD - 8 - CH;
  const top = below + CH <= vh - 12 ? below : above >= 12 ? above : Math.max(12, vh - CH - 12);
  setTourCard(Math.max(12, Math.min(r.left - PAD, vw - CW - 12)), top);
}
// ★ 逐帧跟随目标（2026-09-05 修偏）：顶栏是「会长个儿」的——流程清单拉回来才冒出「体检」按钮，
//   整排次要按钮被推着往左挪 50 多像素；字体加载完文字宽度也会变。原先只在 nextTick + 600ms 各量一次，
//   量早了圈就一直指偏：门禁实测清单走引擎冷路径要 2.4s，600ms 那次补量根本没赶上（三跑两败＝聚光圈没套住「● 录制」）。
//   改成导览开着就每帧对一次目标位置——布局什么时候稳都跟得上，不用猜时机；
//   位置没变就不写 ref（上面两个 setter），代价＝一次 querySelector + 一次 getBoundingClientRect，导览一关就停。
let tourRaf = 0;
function tourFollow(): void {
  tourRaf = 0;
  if (tourStep.value < 0) return;
  tourPlace();
  tourRaf = window.requestAnimationFrame(tourFollow);
}
function tourStartFollow(): void {
  tourStopFollow();
  tourPlace();
  tourRaf = window.requestAnimationFrame(tourFollow);
}
function tourStopFollow(): void {
  if (tourRaf) { window.cancelAnimationFrame(tourRaf); tourRaf = 0; }
}
function startTour(): void {
  autoTour = false;
  tourStep.value = 0;
  void nextTick(tourStartFollow);
}
function tourGo(d: 1 | -1): void {
  const n = tourStep.value + d;
  if (n >= TOUR_STEPS.length) { tourEnd(); return; }
  tourStep.value = Math.max(0, n);
  void nextTick(tourPlace); // 跟随还开着，这里只是换步后立刻对上、不等下一帧
}
function tourEnd(): void {
  tourStep.value = -1;
  tourStopFollow();
  try { localStorage.setItem(TOUR_KEY, '1'); } catch { /* 存不上就算了——下次再引导一遍，可接受 */ }
}
function onTourResize(): void {
  if (tourStep.value < 0) return;
  if (autoTour && !tourFits()) {
    tourStep.value = -1;
    tourStopFollow();
    return;
  }
  tourPlace();
}

onMounted(() => {
  load();
  try {
    if (tourFits() && !localStorage.getItem(TOUR_KEY)) {
      startTour();
      autoTour = true;
    }
  } catch { /* 存储不可用时保留手动引导 */ }
  window.addEventListener('resize', onTourResize);
  void loadNotifySettings(); // 运行通知设置（默认关·读不到保持关）
  window.addEventListener('keydown', onKeydown, true); // ★捕获阶段（与 ChannelRecordsView 同范式）：本面板 Esc 栈先于宿主全局链处理，浮层开着时拦下、绝不连面板一起关
  // 后端还在录制中（比如录制中途刷新/重开了页面）→ 前端状态对齐成「录制中」：停止按钮露出来、能正常收尾，
  // 绝不卡成「点 ● 录制 报 409 已在录制中、却没有任何停止入口」（2026-08-18 无头验收时暴露）。
  const token = asyncScope.next('recording-request');
  void apiGet<{ recording?: boolean; events?: number }>('/api/rpa/recording/status')
    .then((r) => {
      if (!asyncScope.isCurrent(token)) return;
      if (r?.recording) {
        recording.value = true;
        recEventCount.value = r.events || 0;
        startRecPolling();
      }
    })
    .catch(() => { /* 状态拉不到不影响页面 */ });
});
onBeforeUnmount(() => {
  stopRecPolling();
  flowsPoller.stop();
  closeManualCard();
  asyncScope.dispose();
  objectUrls.dispose();
  window.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('resize', onTourResize);
  tourStopFollow();
});

// ── C21：把子组件要用的状态 / 函数按区域注入（名字与模板绑定一一对应，见 rpa/ctx.ts）──
provide(RPA_TOP_BAR_CTX, {
  activeTab, barMoreOpen, builderOpen, closeManualCard, createOpen, error, flows, manualCard, notifyOpen,
  emit: (event: 'close' | 'analyze', name: string = '') => {
    if (event === 'analyze') emit(event, name);
    else if (!builderOpen.value || closeBuilder()) emit(event);
  },
  notifySettings, okMsg, openBuilder, openHealth, pickImportFile, recEventCount, recording, resumeRun, resuming,
  startRecording, startTour, stopRecording, switchTab, toggleTemplates, waitingFlows
});
provide(RPA_PALETTE_CTX, {
  addModule, builderOpen, collapsedGroups, emit, excludedNotes, excludedOpen, filteredModules, frequentModules,
  moduleGroups, moduleSearch, onDragStartModule, openModelSettings, paletteDrawer, paletteW, startPaneResize,
  toggleGroup
});
provide(RPA_BUILDER_CTX, {
  MINIMAP_MIN_STEPS, addVarTyped, badStepId, browseData, browseFor, browseTo, builderBusy, builderDryRun,
  builderEditId, builderErr, builderName, builderOk, builderSave, builderSaveAndRun, builderSaveAs, builderSteps,
  builderTrail, builderValidate, builderVars, closeBuilder, dragPayload, dropIndex, dryBusy, duplicateStep,
  hideVarSugLater, insertApprovalBefore, jumpTrail, keysHelpOpen, loopDepth, markVarDirty, mmJump, moreOpen,
  onDragLeaveList, onDragOverStep, onDragStartStep, onDropOnList, onRiskChange, onStepHeadClick, onVarInput,
  openBrowse, paletteDrawer, pickBrowseFile, pickVar, redoStack, redoSteps, removeStep, removeVar, runDrawer,
  seedFromTemplate, selectedStepId, stepTrial, stepsAutoScroll, toggleStepDisabled, tryStep, undoStack, undoSteps,
  varSug, varsOpen, viewSubflow
});
provide(RPA_CALENDAR_OVERVIEW_CTX, {
  activeTab, auditCopied, auditEntries, calCells, calCursor, calDays, calErr, calLoading, calPickDay, calShift,
  calToday, chainLines, copyAudit, genWeekly, groupOf, isAdminUser, jumpToFlow, ovErr, ovLoading, ovProgress,
  ovToday, ovTop, ovTrend, ovTrendMax, sendWeekly, tplHeat, weeklyBusy, weeklySendNote, weeklyText
});
provide(RPA_FLOW_LIST_CTX, {
  archFailed, archLoading, archiveFlow, archivedFlows, archivedView, askAiAnalyze, batch, batchConfirm, batchMode, batchSel,
  batchStopOnFail, busy, cancelBatchConfirm, chainErr, chainFlow, chainTargetName, clearRuns, closeCardMenu, cmpSel,
  collapsedFlowGroups, compareTwoVersions, confirmBatchRun, createErr, createFlow, createJson, createName,
  createOpen, deleteArchivedFlow, deleteTemplate, diffVersion, dryRunCard, duplicateFlow, editFlow, exportFlow,
  exportRuns, exportShare, filteredFlows, flowGroups, flowSearch, flowStatusFilter, flows, genManualFromFlow,
  groupChips, groupFilter, highlightId, importFlowFile, instantiateTpl, isAdminUser, load, loadArchived, loadFailed, loading, menuOpenId,
  moveGroupErr, moveGroupFlow, moveGroupText, notifyOpen, notifySettings, openBatchConfirm, openCompare,
  openSaveTemplate, overviewStats, pacingFlow, pacingLabelOf, pendingVerifyCount, pickTemplate, removeFlow,
  renamingId, renamingText, resumeRun, resuming, rollbackTo, runDetailIdx, runFlow, runInputVars, runningHere, runsBusy, runsList, runsOpen,
  runsSummary, saveNotifySettings, scheduleFlow, scheduleText, scheduleVars, sortedTemplates, startRename, stopRun, stopping,
  submitRename, templates, toggleArchivedView, toggleBatchMode, toggleBatchSel, toggleCardMenu, toggleCmpSel,
  toggleFlowGroup, toggleNotifyEnabled, toggleRunDetail, toggleRuns, toggleTplAdv, toggleTplStar,
  toggleTplVisibility, toggleVerCmpSel, toggleVersions, tplAdvOpen, tplBusy, tplDetail, tplOpen, tplPreviewSteps,
  tplRiskSummary, tplStars, tplVars, transition, unarchiveFlow, verCmpSel, verDiff, verDiffBusy, verifiedCount,
  verifyRuns, versionDiff, versionsList, versionsOpen
});
provide(RPA_OVERLAYS_CTX, {
  aiRecognizeAll, aiRecognizeEvent, chainBusy, chainErr, chainFlow, chainTargetName, cmpDiffNote, cmpOpen, cmpRows,
  cmpSummaryLine, compareWithLast, confirmConvert, confirmImport, copyDryReport, copyHealthReport, discardRecording,
  dropPreviewEvent, dryCopied, dryErr, dryReport, dryRunOpen, existingGroups, flows, genManualFromPreview,
  healthCopied, healthData, healthOpen, importBusy, importCredVars, importData, importErr, importOpen, isAdminUser,
  kindLabelOf, manualBusy, moveGroupErr, moveGroupFlow, moveGroupText, pacingBusy, pacingFlow, precheckCard,
  deskBusy, deskCard, deskRecheck, deskRequest, recNote,
  precheckGo, recAiAll, recAiBusy, recCmp, recCmpBase, recName, recPreview, recShotBig, runVars, runVarsFlow,
  saveAsTemplate, saveTplAdminOnly, saveTplBusy, saveTplFlow, scheduleFlow, scheduleText, scheduleVars, setChain,
  setPacing, submitMoveGroup, submitRunVars, submitSchedule
});
provide(RPA_RUN_PANE_CTX, {
  adoptRepair, askAiAnalyze, askAiRepair, batch, batchSummary, busy, copyRunText, currentStepLabel, expandDetail,
  filesOfStep, humanInput, answer, repair, resumeRun, resumeWithInput, resuming, runDrawer, runDuration,
  runFlow, runPaneW, running, showRun, startPaneResize, stopRun, stopping, waitingKind
});
</script>

<template>
  <div class="rpa-page" data-testid="rpa-page" @click="keysHelpOpen = false; barMoreOpen = false">
    <!-- 顶栏（对标剪辑器·常驻操作区）——顶栏 / 提示条 / 说明书卡 / 等待横幅在 rpa/RpaTopBar.vue -->
    <RpaTopBar />
    <div class="page-body">
      <!-- 左：模块库（仅可视化搭建时显示）——rpa/RpaPalette.vue -->
      <RpaPalette />

      <!-- 中：主工作区（编排器 / 日历与概览 / 列表态三选一，条件链留在父级）-->
      <main class="content">
        <RpaBuilder v-if="builderOpen" />
        <RpaCalendarOverview v-else-if="activeTab === 'calendar' || activeTab === 'overview'" />
        <RpaFlowList v-else />
      </main>

      <!-- 十二个弹层（导入预览 / 健康报告 / 试跑 / 对比 / 移组 / 存模板 / 录制预览 / 节奏 / 预检 / 定时 / 串联 / 运行变量）——rpa/RpaOverlays.vue -->
      <RpaOverlays />

      <!-- 右：执行结果 + 批量进度卡——rpa/RpaRunPane.vue -->
      <RpaRunPane />
    </div>

    <!-- 新手聚光引导（2026-08-18）：半透明遮罩聚光到目标元素+小卡；上一步/下一步/跳过，纯手写不引库。
         遮罩只压暗不打断：页面保持可点（不挡操作），导览卡自己接住点击——安静陪伴，绝不拦截用户。 -->
    <div v-if="tourStep >= 0" class="tour-wrap" data-testid="rpa-tour">
      <div v-if="tourRing.found" class="tour-ring" data-testid="rpa-tour-ring"
           :style="{ left: tourRing.x + 'px', top: tourRing.y + 'px', width: tourRing.w + 'px', height: tourRing.h + 'px' }"></div>
      <div ref="tourBox" class="tour-card" data-testid="rpa-tour-card" :style="{ left: tourCard.left + 'px', top: tourCard.top + 'px' }">
        <strong data-testid="rpa-tour-title">{{ $ui(TOUR_STEPS[tourStep]?.title || '') }}</strong>
        <p class="dim">{{ $ui(TOUR_STEPS[tourStep]?.text || '') }}</p>
        <div class="tour-nav">
          <span class="dim">{{ tourStep + 1 }} / {{ TOUR_STEPS.length }}</span>
          <button v-if="tourStep > 0" class="mini" data-testid="rpa-tour-prev" @click="tourGo(-1)">上一步</button>
          <button class="mini" data-testid="rpa-tour-skip" @click="tourEnd">跳过</button>
          <button class="mini primary" data-testid="rpa-tour-next" @click="tourGo(1)">{{ tourStep + 1 >= TOUR_STEPS.length ? '完成' : '下一步' }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 铺满整屏的工作页：上面是工具栏，下面是模块库、主工作区、执行结果三栏 */
.rpa-page { position: fixed; inset: 0; z-index: 85; display: flex; flex-direction: column; background: var(--page-bg); color: var(--fg); }
.page-body { flex: 1; display: flex; min-height: 0; }
.content { flex: 1; overflow-y: auto; padding: 18px 20px 24px; min-width: 0; }
@media (max-width: 1080px) {
  .content { padding: 14px 14px 18px; }
}
@media (max-width: 640px) {
  .content { padding: 12px 10px 24px; }
}
/* —— 新手引导：压暗四周、圈出目标，页面仍然能点 —— */
.tour-wrap { position: fixed; inset: 0; z-index: 130; pointer-events: none; } /* 盖住面板里全部弹层（最高 120） */
.tour-ring {
  position: absolute;
  border-radius: 10px;
  pointer-events: none;
  box-shadow: 0 0 0 3px var(--primary-fill), 0 0 0 9999px var(--overlay-bg); /* 第二层投影大到铺满屏幕，当遮罩用 */
  transition: left .25s ease, top .25s ease, width .25s ease, height .25s ease;
}
.tour-card {
  position: absolute;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 310px;
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 24px);
  overflow: auto;
  padding: 16px;
  border-radius: 14px;
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
  transition: left .25s ease, top .25s ease;
}
.tour-card strong { font-size: 15px; font-weight: 600; }
.tour-card p { margin: 0; line-height: 1.6; }
.dim { font-size: var(--font-caption); color: var(--fg-dim); }
.tour-nav { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; justify-content: flex-end; margin-top: 4px; }
.tour-nav .dim { margin-right: auto; font-variant-numeric: tabular-nums; }
.mini { min-height: 32px; padding: 5px 14px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; cursor: pointer; }
.mini:hover { background: var(--chip-hover); }
.mini.primary { background: var(--primary-fill); color: #fff; }
.mini.primary:hover { background: var(--primary-hover); }
@media (hover: none), (max-width: 700px) {
  .mini { min-height: 40px; }
}
</style>
