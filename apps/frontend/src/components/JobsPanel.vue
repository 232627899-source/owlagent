<script setup lang="ts">
import { ui, uiLocale } from '../i18n/ui';
import { hotkeyAria } from '../utils/platform';
import { ICONS } from '../utils/icons';
import { ref, computed, onMounted } from 'vue';
import { onEnter, onEscape } from '../utils/panelStack'; // 回车提交守卫（输入法上屏的回车不提交·与主输入框同一份）
import {
  listJobs,
  createJob,
  updateJob,
  removeJob,
  setJobEnabled,
  completeJob,
  getJob,
  listPendingDeliveries,
  clearPendingDelivery,
  requeuePendingDelivery,
  runJob,
  listArchivedJobs,
  purgeArchivedJob,
  runStepsUrl,
  type Job,
  type JobInput,
  type JobRun,
  type PendingView,
} from '../api/jobs';
import { closeFormDialog, createDelWithConfirm } from '../utils/formbits'; // 表单对话框取消原语（四面板同款归一·2026-08-25）
import { EXTERNAL_OUTPUTS, jobOutputDeliveryHint } from '../utils/jobOutput';
import { effectiveJobCron, humanSchedule } from '../utils/jobSchedule';
import { useFlowList } from '../utils/rpaRunBoard';
import { apiGet } from '../api/client';
import JournalView from './JournalView.vue'; // 过程回看（2026-09-15）：运行记录旁「过程」钮点开的只读查看器（与对话面会话日志同一个组件）

defineEmits<{ (e: 'close'): void }>();

const jobs = ref<Job[]>([]);
const loading = ref(true);
const loadError = ref('');
const error = ref('');
const busy = ref(false);
// ★T142 登记查重：撞上同一件事时的说明（表单里显示 + 给「仍要再建一条」）；similar＝只是相近，任务已建好、只提示一句。
const dupMsg = ref('');
const simMsg = ref('');
const runningId = ref<string | null>(null); // 正在「立即运行」的任务 id
// ★T142 删任务留归档：删掉的任务连历史一起留档，面板「已删除」里可查、可彻底清。
const archived = ref<Job[]>([]);
const showArchive = ref(false);

// 新建/编辑表单
const showForm = ref(false);
const editId = ref<string | null>(null);
const form = ref<JobInput>({ name: '', schedule: '0 8 * * *', prompt: '', output: '' });

// ── RPA 流程直选（用户 2026-08-17·插件协作双向：定时任务面板直接挑流程，不用手拼指令）──
const jobKind = ref<'plain' | 'rpa'>('plain');
const rpaFlowsErr = ref('');
const { flows: rpaFlows, load: askRpaFlows } = useFlowList(() => apiGet('/api/rpa/flows'), (why) => { rpaFlowsErr.value = why; });
const rpaFlowId = ref('');
const rpaVars = ref<Record<string, string>>({});
/** 每次点「RPA 流程」都现查：上次没查到的，再点一次就行。 */
function loadRpaFlows(): void {
  rpaFlowsErr.value = '';
  void askRpaFlows();
}
const pickedFlow = () => rpaFlows.value.find((f) => f.id === rpaFlowId.value);
function applyRpaToForm(): void {
  const f = pickedFlow();
  if (!f) return;
  if (!(form.value.name || '').trim()) form.value.name = `定时跑「${f.name}」`;
  const varBits = Object.entries(rpaVars.value).filter(([k, v]) => k && String(v).trim()).map(([k, v]) => `${k}=${String(v).trim()}`);
  const varClause = varBits.length ? `，运行变量：${varBits.join('；')}` : '';
  form.value.prompt = `立即执行：调用 rpa_run_flow 工具运行 RPA 流程「${f.name}」（流程 id：${f.id}）${varClause}。不要反问、不要再登记定时任务，跑完把关键结果简短汇报给我。`;
}
const confirmDel = ref<string | null>(null);
const openHistory = ref<string | null>(null);
// 过程回看（2026-09-15）：点某次运行旁的「过程」→ 只读查看器叠在本面板之上（与对话面会话日志同一个组件）。
const stepsView = ref<{ src: string; title: string } | null>(null);
function openSteps(j: Job, rn: JobRun): void {
  stepsView.value = { src: runStepsUrl(j.id, rn.at), title: ui('运行过程 · {0} · {1}', [j.name, fmt(rn.at)]) };
}
const tab = ref<'scheduled' | 'done'>('scheduled'); // 排期中 / 已完成 两个选项卡，常显、点选切换
// 防"编辑即改时间"：编辑时若用户没动时间选择器，就保留原计划——避免可视化选择器无法表达的旧 cron
// （如自定义 0 9 * * 1-5）在仅改名保存时被悄悄重置成默认每天 8:00。
const schedTouched = ref(false);
const origSchedule = ref('');

/** 计划构造器：用户只点"频率 + 几点几分"，cron 在底层生成——不再直接面对 0 8 * * *（用户反馈）。 */
type Freq = 'daily' | 'weekly' | 'monthly' | 'hourly' | 'minutes';
const FREQS: { k: Freq; label: string }[] = [
  { k: 'daily', label: '每天' },
  { k: 'weekly', label: '每周' },
  { k: 'monthly', label: '每月' },
  { k: 'hourly', label: '每小时' },
  { k: 'minutes', label: '每隔几分钟' },
];
const WEEK_SHORT = computed(() => uiLocale.value === 'en' ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['日', '一', '二', '三', '四', '五', '六']);
const MIN_OPTS = [5, 10, 15, 20, 30]; // 都能整除 60，且 ≥ 调度器最小间隔 5 分钟
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINS = Array.from({ length: 60 }, (_, i) => i);
const DOMS = Array.from({ length: 31 }, (_, i) => i + 1);
const TIME_FREQS: Freq[] = ['daily', 'weekly', 'monthly']; // 需要选"几点几分"的频率

// 产出去向（用户 2026-06-12 起）：下拉可选——「当前对话窗口」＝回到你发起这个任务的那条对话当场提醒
// （在对话里让我定的任务默认就是这项）；「新建对话窗口」＝应用内另开一个新对话承接；其余为外部通道
// 个人微信/企业微信/钉钉/飞书——四家投递均已上线：飞书/个人微信到点主动推，企微/钉钉排队+你下次说话自动补发
// （诚实说明由 utils/jobOutput.jobOutputDeliveryHint 生成·与后端 channelDeliver 三层真相同一真源）。
const OUTPUTS = ['当前对话窗口', '新建对话窗口', '个人微信', '企业微信', '钉钉', '飞书'];

interface Sched {
  freq: Freq;
  hour: number;
  minute: number;
  weekday: number;
  dom: number;
  everyMin: number;
}
const SCHED_DEFAULT: Sched = { freq: 'daily', hour: 8, minute: 0, weekday: 0, dom: 1, everyMin: 30 };
const sched = ref<Sched>({ ...SCHED_DEFAULT });

/** 构造器 → cron（5 段，按用户本地时区设置；调度器按北京时间触发）。 */
function buildCron(s: Sched = sched.value): string {
  switch (s.freq) {
    case 'weekly':
      return `${s.minute} ${s.hour} * * ${s.weekday}`;
    case 'monthly':
      return `${s.minute} ${s.hour} ${s.dom} * *`;
    case 'hourly':
      return `${s.minute} * * * *`;
    case 'minutes':
      return `*/${s.everyMin} * * * *`;
    case 'daily':
    default:
      return `${s.minute} ${s.hour} * * *`;
  }
}
/** cron → 构造器（编辑已有任务时回填）；非常规表达式回退到"每天 08:00"。 */
function parseCron(cron: string): void {
  const p = (cron || '').trim().split(/\s+/);
  if (p.length !== 5) {
    sched.value = { ...SCHED_DEFAULT };
    return;
  }
  const [mi, hr, dom, mon, dow] = p;
  const everyN = /^\*\/(\d+)$/.exec(mi);
  const numMi = /^\d+$/.test(mi);
  const numHr = /^\d+$/.test(hr);
  const numDom = /^\d+$/.test(dom);
  const numDow = /^\d$/.test(dow);
  if (everyN && hr === '*' && dom === '*' && dow === '*') {
    sched.value = { ...SCHED_DEFAULT, freq: 'minutes', everyMin: Math.max(5, Number(everyN[1])) };
  } else if (numMi && hr === '*' && dom === '*' && dow === '*') {
    sched.value = { ...SCHED_DEFAULT, freq: 'hourly', minute: Number(mi) };
  } else if (numMi && numHr && dom === '*' && mon === '*' && numDow) {
    sched.value = { ...SCHED_DEFAULT, freq: 'weekly', hour: Number(hr), minute: Number(mi), weekday: Number(dow) % 7 };
  } else if (numMi && numHr && numDom && dow === '*') {
    sched.value = { ...SCHED_DEFAULT, freq: 'monthly', hour: Number(hr), minute: Number(mi), dom: Number(dom) };
  } else if (numMi && numHr && dom === '*' && dow === '*') {
    sched.value = { ...SCHED_DEFAULT, freq: 'daily', hour: Number(hr), minute: Number(mi) };
  } else {
    sched.value = { ...SCHED_DEFAULT };
  }
}
/** 点保存时真正会写下的 cron（预览与保存共用·同一逻辑只留一处）：编辑中没动选择器且有原计划就保留原计划，否则用选择器生成的。 */
const effectiveCron = computed(() =>
  effectiveJobCron({
    editing: !!editId.value,
    schedTouched: schedTouched.value,
    origSchedule: origSchedule.value,
    builtCron: buildCron(),
  }),
);
const humanPreview = computed(() => humanSchedule(effectiveCron.value, uiLocale.value));
/**
 * 正在编辑一条「可视化选择器表达不了」的 AI 计划（每个工作日 / 周末 / 每 N 小时 等），且用户还没动选择器：
 * 此时选择器只能显示回退的「每天 08:00」，与真实计划不符——如实提示一句，免得用户误以为计划错了、
 * 一动选择器反把原计划（如工作日约束）覆盖没了。
 */
const schedNotRepresentable = computed(
  () => !!editId.value && !schedTouched.value && effectiveCron.value !== buildCron(),
);

function fmt(ts?: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const now = new Date();
  // 用「本地零点」之差判断今天/明天/昨天，跨月跨年也对（靠 Date 归一）；时间口径与原来一致，只是把"几月几号"换成更好认的相对日。
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const dayDiff = Math.round((startOf(d) - startOf(now)) / 86400000);
  if (dayDiff === 0) return ui('今天 {0}', [hm]);
  if (dayDiff === 1) return ui('明天 {0}', [hm]);
  if (dayDiff === -1) return ui('昨天 {0}', [hm]);
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
function statusText(j: Job): string {
  if (!j.lastRun) return ui('尚未运行');
  if (j.lastRun.status === 'error') return ui('上次失败');
  if (j.lastRun.status === 'running') return ui('运行中…');
  // ★T142 两态诚实收口：只回了一句反问＝没出成品（不算成功）；迟到太久没补跑＝下一跳会跑、也可手动补。
  if (j.lastRun.status === 'incomplete') return ui('上次只回了一问（没出成品）');
  if (j.lastRun.status === 'expired') return ui('上次迟到未跑');
  return ui('上次成功');
}
/** 一条运行记录显示成什么（两处运行历史共用这一处，绝不复制两份文案）。 */
function runText(rn: JobRun): string {
  if (rn.summary || rn.error) return rn.summary || rn.error || '';
  if (rn.status === 'ok') return ui('已完成');
  if (rn.status === 'incomplete') return ui('只回了一问，没出成品');
  if (rn.status === 'expired') return ui('迟到未跑（下一跳会跑，也可点「立即运行」现在补）');
  if (rn.status === 'running') return ui('运行中…');
  return ui('失败');
}

// 【排期中 / 已完成 两栏】（用户 2026-07-02）：完成了的（一次性任务到点跑完、或「待办」被勾掉→ completedAt 有值）归「已完成」，
//   其余（重复任务、还没到点的一次性、没勾掉的待办，含暂停的）都在「排期中」。「待办」＝无计划无触发时刻的手动任务（分批的定时任务）。
const scheduledJobs = computed(() =>
  jobs.value
    .filter((j) => !j.completedAt)
    .sort((a, b) => {
      const an = a.nextRun || 0;
      const bn = b.nextRun || 0;
      if (an && bn) return an - bn; // 都有下次运行 → 早的在前
      if (an) return -1; // 有下次运行的排在无的（暂停/待办）前面
      if (bn) return 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0); // 都无 → 新建的在前
    }),
);
const completedJobs = computed(() =>
  jobs.value.filter((j) => j.completedAt).sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0)),
);
/**
 * 手动任务（并入的「待办」）：以后端权威标记 manual 为准——由 AI（manage_todo）或"只写要做的事不设时间"落成。
 * 不再靠"无计划无触发时刻"反推：那会把"计划留空、只手动『立即运行』的正经定时任务"误当待办、错挂「完成」按钮。
 */
function isManual(j: Job): boolean {
  return !!j.manual;
}

// ── T141 待补发队列：定时产出因通道推送窗口关着排了队，用户下次在该通道说话即自动补发。
//    这里把积压亮出来（有几条、最早多久前），并且让归档件（放太久/清除过的）能当场看全文、一键重新补发——
//    「清除」只是移进归档，绝不真删：原文一个字都还在。
const pending = ref<PendingView | null>(null);
const pendOpen = ref(false);
const pendExpanded = ref<Record<string, boolean>>({});
const pendOldestDays = computed(() => {
  const ats = (pending.value?.queues || []).map((q) => q.oldestAt || 0).filter(Boolean);
  if (!ats.length) return 0;
  return Math.floor((Date.now() - Math.min(...ats)) / 86400_000);
});
const platformName = (p: string): string =>
  ({ wechat: ui('个人微信'), wecom: ui('企业微信'), dingtalk: ui('钉钉'), feishu: ui('飞书') } as Record<string, string>)[p] || p;
const pendWhen = (at: number): string => new Date(at).toLocaleString(uiLocale.value, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const pendReason = (r?: string): string =>
  ({ expired: ui('放久了未直接补发'), collapsed: ui('同名任务的旧份已折叠'), 'max-attempts': ui('连发多次未成功'), 'queue-overflow': ui('队列超上限被挤出'), 'user-cleared': ui('你手动清除的') } as Record<string, string>)[r || ''] || ui('已归档');
let pendingRead = 0;
async function loadPending(): Promise<void> {
  const read = ++pendingRead;
  try {
    const result = await listPendingDeliveries();
    if (read === pendingRead) pending.value = result;
  } catch {
    /* 取不到待补发不影响任务列表 */
  }
}
async function clearPending(id: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await clearPendingDelivery(id);
    await loadPending();
  } catch (e) {
    error.value = (e as Error).message || ui('清除失败');
  }
  busy.value = false;
}
async function requeuePending(id: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    await requeuePendingDelivery(id);
    await loadPending();
  } catch (e) {
    error.value = (e as Error).message || ui('重新补发失败');
  }
  busy.value = false;
}

let listRead = 0;
async function load() {
  const read = ++listRead;
  loading.value = !jobs.value.length && !showForm.value;
  loadError.value = '';
  error.value = '';
  void loadPending();
  try {
    const result = await listJobs();
    if (!Array.isArray(result.jobs)) throw new Error(ui('任务列表格式异常'));
    if (read === listRead) jobs.value = result.jobs;
  } catch {
    if (read === listRead) loadError.value = jobs.value.length ? ui('刷新失败，当前显示上次的任务列表。') : ui('暂时无法读取定时任务。');
  } finally {
    if (read === listRead) loading.value = false;
  }
}
onMounted(load);

function openCreate() {
  editId.value = null;
  form.value = { name: '', schedule: '0 8 * * *', prompt: '', output: '新建对话窗口' };
  sched.value = { ...SCHED_DEFAULT };
  origSchedule.value = '';
  schedTouched.value = false;
  showForm.value = true;
}
function openEdit(j: Job) {
  editId.value = j.id;
  form.value = {
    name: j.name,
    schedule: j.schedule,
    prompt: j.prompt,
    output: j.output && OUTPUTS.includes(j.output) ? j.output : '新建对话窗口',
  };
  parseCron(j.schedule);
  origSchedule.value = j.schedule; // 记下原计划：编辑时没动时间就原样保留
  schedTouched.value = false;
  showForm.value = true;
}
function cancelForm() {
  error.value = '';
  dupMsg.value = '';
  delete form.value.force; // ★T142：强制新建只对点了「仍要再建一条」的那一次生效，绝不粘在表单上
  closeFormDialog(showForm, editId); // 表单取消收口 formbits（四面板同款归一）
}
// 内容框里回车是换行，按住 Ctrl 或 ⌘ 再回车才保存。
function submitPrompt(e: KeyboardEvent) {
  if (e.ctrlKey || e.metaKey) onEnter(e, () => { e.preventDefault(); void save(); });
}
async function save() {
  if (busy.value) return;
  if (!form.value.name?.trim() || !form.value.prompt?.trim()) {
    error.value = ui('请填写任务名称和要做的事');
    return;
  }
  dupMsg.value = '';
  // 编辑且未动时间选择器 → 保留原 cron（含选择器无法表达的旧表达式）；否则用选择器生成。
  // 与上方预览共用 effectiveCron 这一处真源，绝不让「预览显示的」与「真正保存的」两处口径漂移。
  form.value.schedule = effectiveCron.value;
  busy.value = true;
  error.value = '';
  try {
    if (editId.value) {
      await updateJob(editId.value, form.value);
    } else {
      // ★T142 登记查重：撞上「同一件事」时后端**不重复登记**——表单不关，把实情说清楚，
      //   旁边给一条「仍要再建一条」的强制路径（想真加就点它，能力一分不减）。
      const r = await createJob(form.value);
      if (r.existing) {
        dupMsg.value = r.message || ui('已有同样的任务，没有重复登记。');
        await load();
        busy.value = false;
        return;
      }
      simMsg.value = r.similar ? ui('你已有一条相近的任务「{0}」——这条也已建好，两条都会按各自计划跑。', [r.similar]) : '';
    }
    await load();
    cancelForm();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
/** ★T142「仍要再建一条」：用户明确说确实还要一条 → 带 force 再走一遍创建（强制路径永远留着·能力一分不减）。 */
async function forceCreate() {
  if (busy.value || !dupMsg.value) return;
  const draft = form.value;
  draft.force = true;
  try { await save(); } finally { delete draft.force; }
}
async function toggle(j: Job) {
  if (busy.value) return;
  busy.value = true;
  try {
    await setJobEnabled(j.id, !j.enabled);
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
const del = createDelWithConfirm(busy, error, confirmDel, async (id: string) => {
  await removeJob(id);
  await load();
  if (showArchive.value) await loadArchived(); // ★T142：删除＝移入归档，展开着就当场看得到
});
/**
 * ★T142 立即运行一次（手动，绕过计划，**绝不打乱原有排期**）：后端默认异步——先回 attemptId、执行在后台，
 * 这里按 attemptId 轮询该任务的运行历史，出终态就刷新面板（关掉页面自然停，绝不空转）。
 */
async function runOnce(j: Job) {
  runningId.value = j.id;
  error.value = '';
  try {
    const r = await runJob(j.id);
    if (r.queued) error.value = ui('这条任务正在运行，这次不重复执行——等在跑的那次出结果。');
    const att = r.attemptId;
    for (let i = 0; i < 100 && att; i++) {
      await new Promise((s) => setTimeout(s, 3000));
      const one = (await getJob(j.id)).job;
      if ((one?.history || []).some((h) => h.attemptId === att && h.status !== 'running')) break;
    }
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  }
  runningId.value = null;
}
/** ★T142 已删除任务的归档：删了也查得到（含全部运行记录），确认后才彻底清。 */
async function loadArchived(): Promise<void> {
  try {
    archived.value = (await listArchivedJobs()).jobs || [];
  } catch (e) {
    error.value = (e as Error).message || ui('归档读取失败');
  }
}
async function purgeArchived(id: string) {
  busy.value = true;
  try {
    await purgeArchivedJob(id);
    await loadArchived();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function toggleArchive() {
  showArchive.value = !showArchive.value;
  if (showArchive.value) await loadArchived();
}
// 勾掉一条「待办」（手动任务）→ 置 completedAt，自动归入「已完成」栏（用户：待办＝分批的定时任务，做完归档）。
async function complete(j: Job) {
  busy.value = true;
  try {
    await completeJob(j.id);
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => $emit('close')">
    <div data-sheet="jobs" class="panel" role="dialog" aria-modal="true" aria-label="定时任务">
      <header class="ph">
        <strong>定时任务</strong>
        <button class="x" @click="$emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <!-- T141 待补发积压：定时产出因通道推送窗口关着排了队，你下次在那个通道说句话就自动补发。
           归档＝放久了/被清除的那些，原文一个字都没删，可当场看全文、可一键重新补发。 -->
      <div v-if="pending && (pending.total || pending.archivedCount)" class="pend">
        <button class="pend-head" type="button" :aria-expanded="pendOpen" @click="pendOpen = !pendOpen">
          <span>待补发 {{ pending.total }} 条<span v-if="pending.archivedCount"> · 归档 {{ pending.archivedCount }} 条</span></span>
          <span v-if="pendOldestDays" class="pend-age">最早 {{ pendOldestDays }} 天前</span>
        </button>
        <div v-if="pendOpen" class="pend-body">
          <div v-for="q in pending.queues" :key="q.platform" class="pend-q">
            <div class="pend-qh">{{ platformName(q.platform) }} · {{ q.count }} 条待补发（你下次在这个通道说句话就自动发）</div>
            <div v-for="it in q.items" :key="it.id" class="pend-row">
              <div class="pend-txt">
                <strong>{{ it.name || '定时产出' }}</strong>
                <span class="pend-meta">{{ pendWhen(it.at) }}<span v-if="it.fileCount"> · {{ it.fileCount }} 个文件</span><span v-if="it.attempts"> · 已试 {{ it.attempts }} 次</span></span>
                <span class="pend-prev">{{ it.preview }}</span>
                <span v-if="it.lastError" class="pend-err">上次没发出去：{{ it.lastError }}</span>
              </div>
              <button class="pend-btn" type="button" :disabled="busy" title="移入归档（仍可查看/重新补发）" @click="clearPending(it.id)">移入归档</button>
            </div>
          </div>
          <div v-if="pending.archivedCount" class="pend-q">
            <div class="pend-qh">归档 {{ pending.archivedCount }} 条（原文都在，可展开看全文、可重新补发）</div>
            <div v-for="it in pending.archived" :key="it.id" class="pend-row">
              <div class="pend-txt">
                <strong>{{ it.name || '定时产出' }}</strong>
                <span class="pend-meta">{{ platformName(it.platform) }} · {{ pendWhen(it.at) }} · {{ pendReason(it.reason) }}</span>
                <span class="pend-prev" :class="{ full: pendExpanded[it.id] }">{{ pendExpanded[it.id] ? (it.text || '（这条当时只有文件、没有正文）') : (it.preview || '') }}</span>
                <button class="pend-more" type="button" @click="pendExpanded[it.id] = !pendExpanded[it.id]">{{ pendExpanded[it.id] ? '收起' : '看全文' }}</button>
              </div>
              <button class="pend-btn" type="button" :disabled="busy" title="塞回队列头，下次在该通道说话即发" @click="requeuePending(it.id)">重新补发</button>
            </div>
          </div>
        </div>
      </div>
      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loadError" class="err" role="alert">
        {{ loadError }}
        <button type="button" class="mini job-retry" :disabled="busy || loading" @click="load">重试</button>
      </div>
      <div v-if="loading" class="empty" role="status">正在读取任务…</div>
      <template v-else-if="!loadError || jobs.length || showForm">
        <!-- 新建/编辑表单（名称框回车＝保存、Esc＝取消；多行内容框 Ctrl+Enter / ⌘+Enter＝保存——写完不必再移鼠标） -->
        <div v-if="showForm" class="form" @keydown.esc="onEscape($event, cancelForm)">
          <div class="frow">
            <label for="job-name">任务名称</label>
            <input id="job-name" v-model="form.name" class="in" maxlength="80" placeholder="如：每日群消息总结" @keydown.enter="onEnter($event, save)" />
          </div>
          <div class="frow">
            <label>什么时候做</label>
            <div class="presets" role="group" aria-label="任务频率" @click="schedTouched = true">
              <button
                v-for="f in FREQS"
                :key="f.k"
                class="preset"
                :class="{ on: sched.freq === f.k }" :aria-pressed="sched.freq === f.k"
                type="button"
                @click="sched.freq = f.k"
              >
                {{ $ui(f.label) }}
              </button>
            </div>
            <div class="sched-detail" @click="schedTouched = true" @change="schedTouched = true">
              <div v-if="sched.freq === 'weekly'" class="wk">
                <button
                  v-for="(w, i) in WEEK_SHORT"
                  :key="i"
                  class="wd"
                  :class="{ on: sched.weekday === i }" :aria-pressed="sched.weekday === i"
                  type="button"
                  @click="sched.weekday = i"
                >{{ w }}</button>
              </div>
              <template v-if="sched.freq === 'monthly'">
                <span class="il">每月</span>
                <select v-model.number="sched.dom" class="sel">
                  <option v-for="d in DOMS" :key="d" :value="d">{{ d }} 号</option>
                </select>
              </template>
              <template v-if="sched.freq === 'minutes'">
                <span class="il">每隔</span>
                <select v-model.number="sched.everyMin" class="sel">
                  <option v-for="n in MIN_OPTS" :key="n" :value="n">{{ n }} 分钟</option>
                </select>
              </template>
              <template v-if="sched.freq === 'hourly'">
                <span class="il">每小时第</span>
                <select v-model.number="sched.minute" class="sel">
                  <option v-for="m in MINS" :key="m" :value="m">{{ m }} 分</option>
                </select>
              </template>
              <template v-if="TIME_FREQS.includes(sched.freq)">
                <span class="il">在</span>
                <select v-model.number="sched.hour" class="sel">
                  <option v-for="h in HOURS" :key="h" :value="h">{{ String(h).padStart(2, '0') }} {{ uiLocale === 'en' ? 'h' : '点' }}</option>
                </select>
                <select v-model.number="sched.minute" class="sel">
                  <option v-for="m in MINS" :key="m" :value="m">{{ String(m).padStart(2, '0') }} {{ uiLocale === 'en' ? 'min' : '分' }}</option>
                </select>
              </template>
            </div>
            <span class="hs">＝ {{ humanPreview }}</span>
            <span v-if="schedNotRepresentable" class="hs sched-warn">
              当前计划由智能助手设定为「{{ humanPreview }}」，上面的选择器暂时表达不了它——只想改名/内容可直接保存，原计划会原样保留；一旦动了上面的频率或时间，就会改成新选的计划。
            </span>
          </div>
          <div class="frow">
            <label>任务类型</label>
            <div class="jp-kind">
              <button type="button" class="chip" :class="{ on: jobKind === 'plain' }" @click="jobKind = 'plain'">普通指令</button>
              <button type="button" class="chip" :class="{ on: jobKind === 'rpa' }" @click="jobKind = 'rpa'; loadRpaFlows()">RPA 流程</button>
            </div>
          </div>
          <div v-if="jobKind === 'rpa'" class="frow">
            <label>选流程</label>
            <select v-model="rpaFlowId" class="in" @change="applyRpaToForm">
              <option value="">（选一个 RPA 流程）</option>
              <option v-for="f in rpaFlows" :key="f.id" :value="f.id">{{ f.name }}</option>
            </select>
            <span v-if="rpaFlowsErr" class="hs sched-warn">{{ rpaFlowsErr }}。再点一次「RPA 流程」会重新查</span>
          </div>
          <template v-if="jobKind === 'rpa' && pickedFlow()?.variables && Object.keys(pickedFlow()!.variables!).length">
            <div v-for="(spec, k) in pickedFlow()!.variables!" :key="k" class="frow">
              <label>{{ k }}</label>
              <input v-model="rpaVars[k]" class="in" :placeholder="spec?.desc || '运行变量'" @input="applyRpaToForm" />
            </div>
          </template>
          <div class="frow">
            <label for="job-prompt">任务内容</label>
            <textarea id="job-prompt" v-model="form.prompt" class="in ta" maxlength="4000" rows="3" placeholder="例如，汇总昨天的群消息，列出待办事项" :aria-keyshortcuts="hotkeyAria('Mod+Enter')" @keydown.enter="submitPrompt" />
          </div>
          <div class="frow">
            <label for="job-output">结果发送到</label>
            <select id="job-output" v-model="form.output" class="in">
              <option v-for="o in OUTPUTS" :key="o" :value="o">{{ $ui(o) }}</option>
            </select>
            <span v-if="form.output && EXTERNAL_OUTPUTS.includes(form.output)" class="hs out-note">
              ＝ 任务完成后整体投递到「{{ $ui(form.output) }}」{{ jobOutputDeliveryHint(form.output) }}
            </span>
            <span v-else-if="form.output === '当前对话窗口'" class="hs out-note">＝ 产出回到你发起这个任务的那条对话，到点在对话里当场提醒（在对话里让我定的任务默认就用这项；若这条任务不是从对话里定的，会自动改到新对话展示）</span>
            <span v-else class="hs out-note">＝ 产出在应用内新建一个对话窗口展示</span>
          </div>
          <!-- ★T142 登记查重：撞上「同一件事」时如实说明**没有重复登记**，并留一条「仍要再建一条」的强制路径 -->
          <div v-if="dupMsg" class="dup-note">
            <span>{{ dupMsg }}</span>
            <button class="mini" :disabled="busy" @click="forceCreate">仍要再建一条</button>
          </div>
          <div class="factions">
            <button class="mini ok" :disabled="busy" @click="save">{{ editId ? '保存修改' : '创建任务' }}</button>
            <button class="mini" :disabled="busy" @click="cancelForm">取消</button>
          </div>
        </div>
        <div v-else-if="!loadError || jobs.length" class="job-start" :class="{ vacant: !jobs.length }">
          <template v-if="!jobs.length">
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-9 3v3l2 1"/>
            </svg>
            <p class="rt">还没有定时任务</p>
            <p class="rs">例如每天早上 8 点汇总群消息。<br>任务按账号隔离，可随时暂停或删除。</p>
          </template>
          <span v-else class="rs">仅显示当前账号的任务</span>
          <button type="button" class="add-job add" @click="openCreate">＋ 新建定时任务</button>
        </div>
        <!-- ★T142 相近但不同：任务已经建好了，只提醒一句别把同一件事拆成两条（绝不拦创建） -->
        <div v-if="simMsg && !showForm" class="dup-note tip">
          <span>{{ simMsg }}</span>
          <button class="mini" @click="simMsg = ''">知道了</button>
        </div>

        <!-- 任务列表 -->
        <template v-if="jobs.length">
          <!-- 排期中 / 已完成 两个选项卡（用户 2026-07-02）：两卡常显、各带条数、点选切换；「已完成」空了也在，不再消失。 -->
          <div class="tabs" role="tablist">
            <button
              class="tab"
              :class="{ on: tab === 'scheduled' }"
              type="button"
              role="tab"
              :aria-selected="tab === 'scheduled'"
              @click="tab = 'scheduled'"
            >
              排期中<span class="tab-n">{{ scheduledJobs.length }}</span>
            </button>
            <button
              class="tab"
              :class="{ on: tab === 'done' }"
              type="button"
              role="tab"
              :aria-selected="tab === 'done'"
              @click="tab = 'done'"
            >
              已完成<span class="tab-n">{{ completedJobs.length }}</span>
            </button>
          </div>

          <!-- ① 排期中：重复任务 / 还没到点的一次性 / 没勾完成的待办（含暂停的） -->
          <template v-if="tab === 'scheduled'">
            <ul v-if="scheduledJobs.length" class="list">
              <li v-for="j in scheduledJobs" :key="j.id" class="job" :class="{ paused: !j.enabled && !isManual(j) }">
                <div class="jhead">
                  <span class="jname">{{ j.name }}</span>
                  <span class="jbadge" :class="isManual(j) ? 'todo' : (j.enabled ? 'on' : 'off')">
                    {{ isManual(j) ? '待办' : (j.enabled ? '已启用' : '已暂停') }}
                  </span>
                </div>
                <div class="jmeta">
                  <span class="jsched"><span class="jclock" aria-hidden="true" v-html="ICONS.clock"></span>{{ isManual(j) ? '待办 · 做完点「完成」' : (j.runAt ? '一次性 · ' + fmt(j.runAt) + ' 触发' : humanSchedule(j.schedule, uiLocale)) }}</span>
                  <template v-if="!isManual(j)">
                    <span class="jdot">·</span>
                    <span>下次 {{ fmt(j.nextRun) }}</span>
                  </template>
                  <span class="jdot">·</span>
                  <span>{{ statusText(j) }}（{{ j.runCount }} 次）</span>
                </div>
                <div class="jprompt">{{ j.prompt }}</div>
                <div class="jops">
                  <button v-if="isManual(j)" class="mini ok" :disabled="busy" @click="complete(j)">完成</button>
                  <button v-else class="mini" @click="toggle(j)">{{ j.enabled ? '暂停' : '恢复' }}</button>
                  <!-- ★T142 立即运行：手动跑一次（不打乱原排期）；迟到未跑的那一跳，点它就当场补上 -->
                  <button v-if="!isManual(j)" class="mini" :disabled="runningId === j.id" @click="runOnce(j)">
                    {{ runningId === j.id ? '运行中…' : '立即运行' }}
                  </button>
                  <button class="mini" @click="openEdit(j)">编辑</button>
                  <button v-if="j.history.length" class="mini" @click="openHistory = openHistory === j.id ? null : j.id">
                    运行历史（{{ j.history.length }}）
                  </button>
                  <template v-if="confirmDel === j.id">
                    <span class="cq">删除此任务？</span>
                    <button class="mini" @click="confirmDel = null">取消</button>
                    <button class="mini danger go" :disabled="busy" @click="del(j.id)">确认删除</button>
                  </template>
                  <button v-else class="mini danger" @click="confirmDel = j.id">删除</button>
                </div>
                <ul v-if="openHistory === j.id" class="runs">
                  <li v-for="(rn, i) in j.history" :key="i" class="run" :class="rn.status">
                    <span class="rdot"></span>
                    <span class="rtime">{{ fmt(rn.at) }}</span>
                    <span class="rsum">{{ runText(rn) }}</span>
                    <button v-if="rn.status !== 'expired'" class="mini steps" title="看这次运行里 AI 干活的过程" @click.stop="openSteps(j, rn)">过程</button>
                  </li>
                </ul>
              </li>
            </ul>
            <div v-else class="empty">暂无排期中的任务或待办。</div>
          </template>

          <!-- ② 已完成：一次性任务到点跑完、或待办被勾掉 → 自动归到这里 -->
          <template v-else>
            <ul v-if="completedJobs.length" class="list">
              <li v-for="j in completedJobs" :key="j.id" class="job done">
                <div class="jhead">
                  <span class="jname">{{ j.name }}</span>
                  <span class="jbadge done">已完成</span>
                </div>
                <div class="jmeta">
                  <span class="jsched">完成于 {{ fmt(j.completedAt) }}</span>
                  <span class="jdot">·</span>
                  <span>{{ isManual(j) ? '待办' : (j.runAt ? '一次性' : '定时') }}（共 {{ j.runCount }} 次）</span>
                </div>
                <div class="jprompt">{{ j.prompt }}</div>
                <div v-if="j.lastRun && (j.lastRun.summary || j.lastRun.error)" class="jresult">
                  {{ j.lastRun.summary || j.lastRun.error }}
                </div>
                <div class="jops">
                  <button v-if="!isManual(j)" class="mini" :disabled="runningId === j.id" @click="runOnce(j)">
                    {{ runningId === j.id ? '运行中…' : '再跑一次' }}
                  </button>
                  <button v-if="j.history.length" class="mini" @click="openHistory = openHistory === j.id ? null : j.id">
                    运行历史（{{ j.history.length }}）
                  </button>
                  <template v-if="confirmDel === j.id">
                    <span class="cq">删除此任务？</span>
                    <button class="mini" @click="confirmDel = null">取消</button>
                    <button class="mini danger go" :disabled="busy" @click="del(j.id)">确认删除</button>
                  </template>
                  <button v-else class="mini danger" @click="confirmDel = j.id">删除</button>
                </div>
                <ul v-if="openHistory === j.id" class="runs">
                  <li v-for="(rn, i) in j.history" :key="i" class="run" :class="rn.status">
                    <span class="rdot"></span>
                    <span class="rtime">{{ fmt(rn.at) }}</span>
                    <span class="rsum">{{ runText(rn) }}</span>
                    <button v-if="rn.status !== 'expired'" class="mini steps" title="看这次运行里 AI 干活的过程" @click.stop="openSteps(j, rn)">过程</button>
                  </li>
                </ul>
              </li>
            </ul>
            <div v-else class="empty">已完成的一次性任务和待办会显示在这里。</div>
          </template>
        </template>

        <!-- ★T142 已删除：删除＝移入归档，连运行历史一起留着（绝不连历史一起抹掉）；确认后才彻底清 -->
        <div v-if="!showForm" class="arc">
          <button class="arc-toggle" type="button" :aria-expanded="showArchive" @click="toggleArchive">
            已删除的任务{{ showArchive ? `（${archived.length}）` : '' }}
          </button>
          <template v-if="showArchive">
            <ul v-if="archived.length" class="list">
              <li v-for="j in archived" :key="j.id" class="job done">
                <div class="jhead">
                  <span class="jname">{{ j.name }}</span>
                  <span class="jbadge off">已删除</span>
                </div>
                <div class="jmeta">
                  <span class="jsched">共跑过 {{ j.runCount }} 次</span>
                  <span v-if="j.lastRun" class="jdot">·</span>
                  <span v-if="j.lastRun">最后一次 {{ fmt(j.lastRun.at) }}</span>
                </div>
                <div class="jprompt">{{ j.prompt }}</div>
                <div class="jops">
                  <button v-if="j.history.length" class="mini" @click="openHistory = openHistory === j.id ? null : j.id">
                    运行历史（{{ j.history.length }}）
                  </button>
                  <template v-if="confirmDel === j.id">
                    <span class="cq">彻底清除？清了就再也找不回来了</span>
                    <button class="mini" @click="confirmDel = null">取消</button>
                    <button class="mini danger go" :disabled="busy" @click="purgeArchived(j.id); confirmDel = null">确认清除</button>
                  </template>
                  <button v-else class="mini danger" @click="confirmDel = j.id">彻底清除</button>
                </div>
                <ul v-if="openHistory === j.id" class="runs">
                  <li v-for="(rn, i) in j.history" :key="i" class="run" :class="rn.status">
                    <span class="rdot"></span>
                    <span class="rtime">{{ fmt(rn.at) }}</span>
                    <span class="rsum">{{ runText(rn) }}</span>
                    <button v-if="rn.status !== 'expired'" class="mini steps" title="看这次运行里 AI 干活的过程" @click.stop="openSteps(j, rn)">过程</button>
                  </li>
                </ul>
              </li>
            </ul>
            <div v-else class="empty">删除任务后，可在这里查看任务和运行历史。</div>
          </template>
        </div>
      </template>
    </div>
    <!-- 过程回看（2026-09-15）：只读查看器叠在本面板之上（z-index 90 > 本面板 55）；Esc / ✕ / 点空白只关它自己 -->
    <JournalView
      v-if="stepsView"
      :src="stepsView.src"
      :title="stepsView.title"
      hint="这一次运行里 AI 干活的过程：步骤计划、状态、调了哪些工具、工具结果摘要、出错与自动重跑。只读留档，密钥一类的敏感内容已自动打码。"
      @close="stepsView = null"
    />
  </div>
</template>

<style scoped>
.panel { width: min(714px, 100%); }
/* 待补发积压：平时收起，只在真有积压或归档时出现 */
.pend { margin-bottom: 14px; padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.pend-head {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 0;
  background: transparent;
  border: 0;
  color: var(--fg);
  font-size: var(--font-control);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}
.pend-head::after {
  content: '';
  flex: none;
  width: 6px;
  height: 6px;
  margin-right: 3px;
  border-top: 1.5px solid var(--fg-dim);
  border-right: 1.5px solid var(--fg-dim);
  transform: rotate(45deg);
}
.pend-head[aria-expanded=true]::after { transform: rotate(135deg); }
.pend-age { flex: none; margin-left: auto; color: var(--fg-dim); font-size: var(--font-caption); font-weight: 400; }
.pend-body { padding-bottom: 6px; }
.pend-q + .pend-q { margin-top: 10px; }
.pend-qh { padding: 4px 0 8px; font-size: var(--font-caption); color: var(--fg-dim); }
.pend-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-top: 1px solid var(--line-soft); }
.pend-txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; font-size: var(--font-caption); }
.pend-txt strong { font-size: var(--font-control); font-weight: 500; }
.pend-meta { color: var(--fg-dim); }
.pend-err { color: var(--danger); }
.pend-prev { color: var(--fg-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pend-prev.full { white-space: pre-wrap; max-height: 260px; overflow: auto; }
.pend-more { align-self: flex-start; background: transparent; border: 0; padding: 0; color: var(--action-ink); font-size: var(--font-caption); cursor: pointer; }
.pend-btn {
  flex: none;
  min-height: 32px;
  padding: 5px 14px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.pend-btn:enabled:hover { background: var(--chip-hover); }
.job-start { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.job-start.vacant { flex-direction: column; gap: 10px; padding: 24px 4px 16px; text-align: center; }
.job-start svg { color: var(--action-ink); }
.job-start .rt { margin: 0; color: var(--fg); font-size: var(--font-reading); font-weight: 600; }
.job-start .rs { margin: 0; font-size: var(--font-control); color: var(--fg-dim); line-height: 1.65; }
.job-start .add-job { flex: none; margin: 0; width: auto; }
.job-start.vacant .add-job { margin-top: 6px; }
.frow label { display: block; margin-bottom: 6px; }
.in { width: 100%; }
.in.ta { resize: vertical; }
.presets { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.preset {
  min-height: 32px;
  padding: 5px 14px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
}
.preset:hover { background: var(--chip-hover); }
.preset.on { background: color-mix(in srgb, var(--primary-fill) 13%, transparent); color: var(--action-ink); font-weight: 600; }
.sched-detail { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 4px; }
.il { font-size: var(--font-caption); color: var(--fg-dim); }
.sel { cursor: pointer; }
.wk { display: flex; flex-wrap: wrap; gap: 6px; flex: 1 1 100%; }
/* 星期几用圆钮，选中的那天是实心蓝。 */
.wd {
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  cursor: pointer;
}
.wd:hover { background: var(--chip-hover); }
.wd.on { background: var(--primary-fill); color: #fff; font-weight: 600; }
.hs { display: inline-block; margin-top: 6px; font-size: var(--font-caption); color: var(--action-ink); }
.out-note { display: block; color: var(--fg-dim); line-height: 1.55; }
/* 选择器表达不了智能助手定的计划时，说明原计划会保留。 */
.sched-warn { display: block; color: var(--warn); line-height: 1.55; margin-top: 4px; }
.jp-kind { display: inline-flex; gap: 2px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.jp-kind .chip {
  min-height: 30px;
  padding: 4px 16px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
}
.jp-kind .chip.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.factions { margin-top: 4px; }
.mini:disabled, .pend-btn:disabled { opacity: 0.5; cursor: default; }
.job { padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.job:is(.paused, .done) .jname { color: var(--fg-dim); }
.jhead { display: flex; align-items: center; gap: 9px; margin-bottom: 6px; }
.jname { min-width: 0; font-size: 15px; font-weight: 600; color: var(--fg); }
.jbadge { flex: none; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; }
.jbadge.on { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.jbadge.todo { background: color-mix(in srgb, var(--primary-fill) 12%, transparent); color: var(--action-ink); }
.tab-n { padding: 0 3px; color: var(--fg-dim); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; }
.tab.on .tab-n { color: inherit; } /* 深色下选中块是中灰色，灰字压在上面看不清 */
/* 已完成任务的上次产出，不点开历史也能看到做出了什么。 */
.jresult {
  margin-bottom: 10px;
  padding: 9px 12px;
  border-radius: var(--control-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  line-height: 1.55;
  word-break: break-word;
  max-height: 92px;
  overflow-y: auto;
}
.jmeta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 7px; font-size: var(--font-caption); color: var(--fg-dim); }
.jsched { display: inline-flex; align-items: center; gap: 5px; color: var(--fg); }
.jclock { flex: none; color: var(--fg-dim); }
.jclock :deep(svg) { display: block; width: 14px; height: 14px; }
.jprompt { margin-bottom: 10px; font-size: 13px; line-height: 1.55; color: var(--fg-dim); word-break: break-word; }
.jops { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
/* 删除放最右，离常用操作远一点；点过以后，问句和两个按钮一起停在右边。 */
.jops > .cq, .jops > .mini.danger:not(.go) { margin-left: auto; }
.cq { font-size: var(--font-caption); color: var(--danger); }
.runs { list-style: none; margin: 12px 0 0; padding: 0; }
.run { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-top: 1px solid var(--line-soft); font-size: var(--font-caption); color: var(--fg-dim); }
.rdot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); flex: 0 0 auto; }
.run.error .rdot { background: var(--danger); }
/* 只回了一问用提醒色：不算失败，也不算成功。迟到未跑用灰色，下一次会跑。 */
.run.incomplete .rdot { background: var(--warn); }
.run.expired .rdot { background: var(--fg-dim); }
.rtime { flex: 0 0 auto; font-variant-numeric: tabular-nums; }
.rsum { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* “过程”按钮贴右，不被长摘要挤走 */
.run .steps { margin-left: auto; flex: 0 0 auto; }
/* 登记查重的说明条，带“仍要再建一条” */
.dup-note {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin: 6px 0 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--warn) 10%, transparent);
  color: var(--fg);
  font-size: var(--font-caption);
  line-height: 1.6;
}
.dup-note.tip { margin: 0 0 14px; background: var(--chip-bg); }
/* 已删除任务的归档区，删了也查得到 */
.arc { margin-top: 16px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
.arc-toggle { display: flex; align-items: center; justify-content: space-between; width: 100%; min-height: 32px; padding: 4px 0; border: none; background: transparent; color: var(--fg-dim); font-size: var(--font-control); text-align: left; cursor: pointer; }
.arc-toggle::after { content: ''; flex: none; width: 6px; height: 6px; margin-right: 19px; border: solid currentColor; border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); }
.arc-toggle[aria-expanded=true]::after { transform: rotate(135deg); }
.arc-toggle[aria-expanded=true] { margin-bottom: 6px; }
.arc-toggle:hover { color: var(--fg); }
@media (hover: none), (max-width: 700px) {
  .presets .preset, .jp-kind .chip, .pend-btn, .pend-more, .arc-toggle { min-height: 40px; }
  .wd { width: 40px; height: 40px; }
}
@media (max-width: 520px) {
  /* 会折行，隔点留在行尾像没写完，改用间距分开。 */
  .jmeta { gap: 3px 14px; }
  .jdot { display: none; }
  .job-start:not(.vacant) { flex-wrap: wrap; gap: 6px; }
  .job-start:not(.vacant) .add-job { margin-left: auto; }
  .pend-row { flex-wrap: wrap; }
  .pend-txt { flex-basis: 100%; overflow-wrap: anywhere; }
}
</style>
