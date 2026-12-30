<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
/**
 * 用户分析（2026-08-30 晚间·「运行分析」并入「用户项目」并改名）：打开即一眼看全所有用户——
 *   卡片墙：每用户的资产数量（对话/图/文档/音频/视频）+ 算力消耗（调用/成功率/出字量）+ 主用模型 + 最近活动；
 *   点开详情：按模型分布 + 最近 14 天趋势 + 项目时间线（= 交付台账）+（仅本人）赞踩质量与活动排障；
 *   「打开对话」续接项目（异账号自动代登）。
 * 只读聚合：资产从会话消息产出字段、算力从用量库，两处都是既有数据的真源，不另造一套账。
 */
import { ref, computed, onMounted } from 'vue';
import { apiFetch, authHeaders } from '../api/client';
import { formatBeijingMDMin } from '../utils/datetime';
import { ICONS } from '../utils/icons';
import { cacheHitRate, tokenScopeNote, totalInputTok, rowFromCacheHit, type UsageTokRow, type CacheHitPayload } from '../utils/usagefmt'; // C16：token 展示口径唯一真源（命中率不能证明为真就不显示）

const emit = defineEmits<{ (e: 'close'): void; (e: 'open-conv', id: string, owner: string): void }>();

interface UsageLite { count: number; ok: number; outChars: number; topModels: Array<{ model: string; count: number }> }
// C16：token 概览接上（后端 summaryOf 早就算好了，此前只是没往前端带——面板上一个 token 都看不见）。
//   modelCalls / tokRealCalls 是「这行准不准」的判据：不相等＝含拿不到真 token 的调用，命中率一律不给百分比。
interface UsageFull { count: number; ok: number; outChars: number; inTok?: number; outTok?: number; cachedTok?: number; cacheWriteTok?: number; reasoningTok?: number; modelCalls?: number; tokRealCalls?: number; cacheUnknownCalls?: number; byModel: Array<{ model: string; count: number; outChars: number }>; byDay: Array<{ day: string; count: number; outChars: number }> }
interface ClientHead {
  user: string; convCount: number; imgCount: number; docCount: number; audioCount: number; videoCount: number;
  lastActive: number; latest: { id: string; title: string; updatedAt: number } | null; usage?: UsageLite;
  customerName?: string; // 所属客户（T81·2026-09-04）：账号→客户档案名；未挂=空
}
interface TimelineItem {
  id: string; title: string; updatedAt: number; msgCount: number; imgCount: number; audioCount: number; videoCount: number;
  docs: Array<{ name: string; url: string }>;
}
interface Detail extends Omit<ClientHead, 'usage'> { usage?: UsageFull; timeline: TimelineItem[] }

/** 质量看板/活动排障数据（原「运行分析」13 篇四/模块13）：由 ChatHome 从本地会话聚合后传入，按当前身份隔离、不外发。
 *  跨账号看别人时这两块没有对应数据——只在看本人时显示（如实，绝不把管理员的赞踩挂到客户头上）。 */
interface FeedbackStats {
  up: number; down: number;
  recentDowns: { reason?: string; at: number; title: string }[];
  byType: { type: string; up: number; down: number; total: number }[];
}
interface ActivityRow {
  at: number; convId: string; title: string; preview: string; tools: string[]; rating?: 'up' | 'down'; error: boolean;
}
const props = defineProps<{ selfName?: string; feedback?: FeedbackStats; activity?: ActivityRow[] }>();

const isAdminView = ref(false);
// T83 月度成本报表（2026-09-04）：管理员一键出 Excel——按客户/账号/模型分层，数字与模型账单可对账。
// T146：三张表各加 token 列 + 「口径」列（真 token / 估算（字符数））——出字量（字符）列一并保留，两把尺并存。
// C16：命中率与口径说明是月报三张表与详情页**共用**的展示口径 → 收在 utils/usagefmt.ts 那一处真源
//   （那里有独立的离线测试真跑：分母 0 / 含估算行 / 全真三种情形分别该出什么）。
type TokRow = UsageTokRow;
const reportBusy = ref(false);
async function exportMonthlyReport() {
  if (reportBusy.value) return;
  reportBusy.value = true;
  error.value = '';
  try {
    const now = new Date(Date.now() + 8 * 3600_000);
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth() + 1;
    const r = await fetch(`/api/usage/report?y=${y}&m=${m}`, { headers: authHeaders() });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || uiText('报表失败（{0}）', [r.status]));
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    // T146 口径列：这一行的 token 是不是**全都**拿到了上游真数。缺 usage 的调用一个 token 都不编，
    //   如实写「估算（字符数）」——哪几行能直接拿去跟服务商账单对账，一眼分得清。出字量（字符）列照旧保留。
    const scale = (x: TokRow): Record<string, string | number> => ({
      输入token: x.inTok || 0, 输出token: x.outTok || 0, 缓存命中token: x.cachedTok || 0,
      // C16：只看命中数答不出「缓存到底省没省钱」——写入（建缓存）比原价贵、读取比原价便宜，两列并看才算得清。
      缓存写入token: x.cacheWriteTok || 0, 缓存命中率: cacheHitRate(x), 推理token: x.reasoningTok || 0,
      模型调用次数: x.modelCalls || 0, 有真token次数: x.tokRealCalls || 0,
      口径: x.estimated ? '估算（字符数·部分调用未返回 token）' : '真 token',
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(j.byCustomer.map((x: { customer: string; calls: number; ok: number; outChars: number } & TokRow) => ({
      客户: x.customer, 调用次数: x.calls, 成功: x.ok, 出字量: x.outChars, ...scale(x),
    }))), '按客户');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(j.rows.map((x: { customer: string; user: string; calls: number; ok: number; outChars: number } & TokRow) => ({
      客户: x.customer, 账号: x.user, 调用次数: x.calls, 成功: x.ok, 出字量: x.outChars, ...scale(x),
    }))), '按账号');
    const modelRows: Array<Record<string, string | number>> = [];
    for (const row of j.rows as Array<{ customer: string; user: string; byModel: Array<{ model: string; count: number; ok: number; outChars: number } & TokRow> }>) {
      for (const m2 of row.byModel) modelRows.push({ 客户: row.customer || '（未挂）', 账号: row.user, 模型: m2.model, 调用次数: m2.count, 成功: m2.ok, 出字量: m2.outChars, ...scale(m2) });
    }
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(modelRows), '按模型');
    // C16：缓存账单独一页（回答「这个月的缓存到底省没省钱」）。/report 的 cacheHit 三个数此前没有任何消费方，
    //   守着它的闸也就只能证明「字段还在」——现在它真出现在导出的表里。
    //   命中率仍走 usagefmt 那把唯一的尺：口径不明（老账）或含估算行时给 `—`，绝不在这里另算一份。
    const ch = (j.cacheHit || {}) as CacheHitPayload;
    const cov = (j.tokenCoverage || {}) as { withToken?: number; total?: number };
    // ★折成台账行这件事不在这里手搭（C16 第二轮复核）：命中率的分母是「命中 + 未走缓存 + 建缓存多付」
    //   三项之和，而这一页自己就列着这三个数。上一轮就是在这行手搭时漏了 write 那一桶，
    //   同一行里三个数跟百分比自己打自己。现在折法收在 usagefmt.rowFromCacheHit 一处，调用点想漏也没得漏。
    const cacheRow = rowFromCacheHit(ch, j.totals?.estimated);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{
      项目: '本月缓存账（全部客户合计）',
      命中token: ch.read || 0,
      建缓存多付token: ch.write || 0,
      未走缓存输入token: ch.in || 0,
      总输入token: totalInputTok(cacheRow),
      缓存命中率: cacheHitRate(cacheRow),
      口径不明的调用次数: ch.unknownCalls ?? '（后端未报）',
      真token覆盖: `${cov.withToken || 0}/${cov.total || 0} 次调用`,
    }]), '缓存账');
    XLSX.writeFile(wb, `OwlAgent成本报表-${y}年${m}月.xlsx`);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    reportBusy.value = false;
  }
}
const clients = ref<ClientHead[]>([]);
const loading = ref(true);
const error = ref('');
const detail = ref<Detail | null>(null);
const detailLoading = ref(false);

function fmtTime(ts: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** 大数字友好显示：万/亿分级（与原运行分析同一口径）。 */
function fmt(n: number): string {
  if (n < 10000) return String(n);
  const unit = n >= 1e8 ? uiText('亿') : uiText('万');
  const v = n >= 1e8 ? n / 1e8 : n / 10000;
  return v.toFixed(1).replace(/\.0$/, '') + ' ' + unit;
}
const okRateOf = (u?: { count: number; ok: number }) => (u && u.count ? Math.round((u.ok / u.count) * 100) + '%' : '—');
const maxModelCount = computed(() => Math.max(1, ...(detail.value?.usage?.byModel.map((m) => m.count) ?? [1])));
const maxDayCount = computed(() => Math.max(1, ...(detail.value?.usage?.byDay.map((d) => d.count) ?? [1])));

// —— 质量/活动（仅本人视角显示）——
const showSelfExtras = computed(() => !!detail.value && !!props.selfName && detail.value.user === props.selfName);
const fb = computed<FeedbackStats>(() => props.feedback ?? { up: 0, down: 0, recentDowns: [], byType: [] });
const acts = computed<ActivityRow[]>(() => props.activity ?? []);
const actFilter = ref<'all' | 'err' | 'down'>('all');
const actCounts = computed(() => ({
  all: acts.value.length,
  err: acts.value.filter((a) => a.error).length,
  down: acts.value.filter((a) => a.rating === 'down').length,
}));
const filteredActs = computed(() => {
  if (actFilter.value === 'err') return acts.value.filter((a) => a.error);
  if (actFilter.value === 'down') return acts.value.filter((a) => a.rating === 'down');
  return acts.value;
});
const ratePct = computed(() => {
  const t = fb.value.up + fb.value.down;
  return t ? Math.round((fb.value.up / t) * 100) + '%' : '—';
});
const rate = (up: number, total: number) => (total ? Math.round((up / total) * 100) + '%' : '—');
const ratew = (up: number, total: number) => (total ? Math.round((up / total) * 100) : 0) + '%';
const fmtWhen = (at: number): string => formatBeijingMDMin(at, '—');
const fmtDay = (at: number): string => { const d = new Date(at); return `${d.getMonth() + 1}/${d.getDate()}`; };

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const r = await apiFetch<{ ok?: boolean; isAdmin?: boolean; clients?: ClientHead[]; error?: string }>('/api/chat/projects/overview');
    isAdminView.value = !!r.isAdmin;
    clients.value = r.clients || [];
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  } finally {
    loading.value = false;
  }
}

async function openClient(user: string) {
  detailLoading.value = true;
  error.value = '';
  try {
    const r = await apiFetch<{ ok?: boolean; error?: string } & Detail>(`/api/chat/projects/detail/${encodeURIComponent(user)}`);
    detail.value = r as Detail;
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  } finally {
    detailLoading.value = false;
  }
}

function backToList() {
  detail.value = null;
}

function openConv(id: string) {
  // 带上对话归属账号：管理员视角下目标对话可能属于别的用户——由 ChatHome 决定直接打开还是先代登（2026-08-30 真机反馈修复）
  emit('open-conv', id, detail.value?.user || props.selfName || '');
}

onMounted(load);

// —— X-20（2026-09-12）首响耗时卡：后端 T117 三段计时（装配/起作业/首事件）一直在落账，
//    界面把近 7 天的 p50/p95 亮出来；样本 <100 时后端给 trend 标记——只报趋势、绝不拿几条数据冒充分布。
interface LatencyStat { p50: number; p95: number }
interface LatencyReport {
  samples: number; trend: boolean; scope: string;
  assemble: LatencyStat; job: LatencyStat; firstEvent: LatencyStat;
  /** 2026-09-25 自检 F-22：最拖时间的工具（按它当本轮最慢时累计花掉的时间排·前 3）。 */
  slowTools?: Array<{ name: string; rounds: number; p50Ms: number }>;
}
const latency = ref<LatencyReport | null>(null);
function fmtMs(ms: number): string {
  if (!ms || ms < 0) return '—';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}
/** 卡上一行只点名第一个，悬停看前 3。 */
function slowToolText(r: LatencyReport, n: number): string {
  return (r.slowTools || []).slice(0, n).map((t) => uiText('{0}（{1} 轮最慢·中位 {2}）', [t.name, t.rounds, fmtMs(t.p50Ms)])).join('、');
}
async function loadLatency(): Promise<void> {
  try {
    const r = await fetch('/api/usage/latency?days=7', { headers: authHeaders() });
    const j = (await r.json()) as LatencyReport & { ok?: boolean };
    if (r.ok && j.ok && j.samples > 0) latency.value = j;
  } catch { /* 拿不到就不显示——这张卡绝不挡面板本体 */ }
}
onMounted(loadLatency);
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div class="pp-panel" role="dialog" aria-modal="true" aria-label="用户分析">
      <header class="pp-head">
        <strong>用户分析</strong>
        <span class="pp-sub">{{ isAdminView ? '全部用户的资产与算力一页看全' : '本账号的资产与算力' }}</span>
        <button v-if="detail" type="button" class="pp-btn" @click="backToList">← 返回用户列表</button>
        <button v-if="isAdminView && !detail" type="button" class="pp-btn" :disabled="reportBusy" title="本月按客户/账号/模型的调用与出字量成本报表（Excel·与模型账单可对账）" @click="exportMonthlyReport">{{ reportBusy ? '出表中…' : '月度成本报表' }}</button>
        <button type="button" class="pp-close" aria-label="关闭" title="关闭" @click="emit('close')" v-html="ICONS.close"></button>
      </header>

      <p v-if="error" class="pp-error">{{ error }} <button type="button" class="pp-btn" @click="load">重试</button></p>

      <!-- 用户卡片墙 -->
      <div v-if="!detail" class="pp-body">
        <!-- X-20 首响耗时卡（近 7 天）：后端一直在记，这里亮出来；样本少只报趋势 -->
        <div
          v-if="latency"
          class="pp-lat"
          :title="`首响三段（从发出到第一条正文出现）：装配 ${fmtMs(latency.assemble.p50)} / 起作业 ${fmtMs(latency.job.p50)} / 首事件 ${fmtMs(latency.firstEvent.p50)}（p95 ${fmtMs(latency.firstEvent.p95)}）——${latency.scope}近 7 天共 ${latency.samples} 次${latency.slowTools?.length ? '；最拖时间的工具：' + slowToolText(latency, 3) : ''}`"
        >
          <span class="pp-lat-main">⚡ 首响 {{ fmtMs(latency.firstEvent.p50) }}</span>
          <span class="pp-lat-dim">p95 {{ fmtMs(latency.firstEvent.p95) }} · 装配 {{ fmtMs(latency.assemble.p50) }} · 起作业 {{ fmtMs(latency.job.p50) }}{{ latency.slowTools?.length ? ' · 最拖时间的工具 ' + slowToolText(latency, 1) : '' }} · 近 7 天 {{ latency.samples }} 次 · {{ latency.scope }}{{ latency.trend ? ' · 样本还少，先看趋势' : '' }}</span>
        </div>
        <p v-if="loading" class="pp-empty">正在汇总用户分析…</p>
        <p v-else-if="!clients.length" class="pp-empty">还没有可分析的用户——在对话里做过品牌定位 / LOGO / 海报后，这里会自动汇总。</p>
        <div v-else class="pp-grid">
          <button v-for="c in clients" :key="c.user" type="button" class="pp-card" @click="openClient(c.user)">
            <div class="pp-name">{{ c.user }}<span v-if="c.customerName" class="pp-cust" title="所属客户">🏷 {{ c.customerName }}</span></div>
            <div class="pp-stats">
              <span class="pp-stat"><i class="pp-ic" v-html="ICONS.chat"></i>{{ c.convCount }} 对话</span>
              <span class="pp-stat"><i class="pp-ic" v-html="ICONS.image"></i>{{ c.imgCount }} 图</span>
              <span class="pp-stat"><i class="pp-ic" v-html="ICONS.files"></i>{{ c.docCount }} 文档</span>
              <span v-if="c.audioCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.audio"></i>{{ c.audioCount }} 音频</span>
              <span v-if="c.videoCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.video"></i>{{ c.videoCount }} 视频</span>
            </div>
            <div v-if="c.usage" class="pp-usage">
              <span class="pp-stat"><i class="pp-ic" v-html="ICONS.motion"></i>{{ fmt(c.usage.count) }} 次调用 · 成功率 {{ okRateOf(c.usage) }} · 出字 {{ fmt(c.usage.outChars) }}</span>
            </div>
            <div v-if="c.usage && c.usage.topModels.length" class="pp-models">
              <span v-for="m in c.usage.topModels" :key="m.model" class="pp-mchip">{{ m.model }} ×{{ m.count }}</span>
            </div>
            <div class="pp-latest">
              <span class="pp-latest-title">{{ c.latest ? c.latest.title : '（还没有对话）' }}</span>
              <span class="pp-time">最近活动 {{ fmtTime(c.lastActive) }}</span>
            </div>
          </button>
        </div>
      </div>

      <!-- 用户详情：按模型 + 最近14天 +（仅本人）质量/活动 + 项目时间线（= 交付台账） -->
      <div v-else class="pp-body">
        <div class="pp-detail-head">
          <strong class="pp-name">{{ detail.user }}</strong>
          <span class="pp-stats">
            <span class="pp-stat"><i class="pp-ic" v-html="ICONS.chat"></i>{{ detail.convCount }}</span>
            <span class="pp-stat"><i class="pp-ic" v-html="ICONS.image"></i>{{ detail.imgCount }}</span>
            <span class="pp-stat"><i class="pp-ic" v-html="ICONS.files"></i>{{ detail.docCount }}</span>
            <span v-if="detail.audioCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.audio"></i>{{ detail.audioCount }}</span>
            <span v-if="detail.videoCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.video"></i>{{ detail.videoCount }}</span>
          </span>
        </div>

        <!-- 算力消耗（原运行分析·成本页）：总览 + 按模型 + 最近14天 -->
        <template v-if="detail.usage">
          <div class="pp-use-row">
            <div class="pp-use"><div class="pp-use-num">{{ fmt(detail.usage.count) }}</div><div class="pp-use-lbl">调用次数</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ okRateOf(detail.usage) }}</div><div class="pp-use-lbl">成功率</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ fmt(detail.usage.outChars) }}</div><div class="pp-use-lbl">产出字符</div></div>
          </div>
          <!-- C16 token 概览：口径与月报同一把尺——含估算行时命中率显示 —，绝不拿假百分比冒充事实。 -->
          <div v-if="detail.usage.modelCalls" class="pp-use-row">
            <div class="pp-use"><div class="pp-use-num">{{ fmt(detail.usage.inTok || 0) }}</div><div class="pp-use-lbl">输入 token</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ fmt(detail.usage.outTok || 0) }}</div><div class="pp-use-lbl">输出 token</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ fmt(detail.usage.cachedTok || 0) }}</div><div class="pp-use-lbl">缓存命中 token</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ fmt(detail.usage.cacheWriteTok || 0) }}</div><div class="pp-use-lbl">缓存写入 token</div></div>
            <div class="pp-use" :title="tokenScopeNote(detail.usage)"><div class="pp-use-num">{{ cacheHitRate(detail.usage) }}</div><div class="pp-use-lbl">缓存命中率</div></div>
          </div>
          <template v-if="detail.usage.count">
            <div class="pp-sub2">按模型</div>
            <div class="pp-dist">
              <div v-for="m in detail.usage.byModel" :key="m.model" class="pp-dist-row">
                <div class="pp-dist-head">
                  <span class="pp-dist-name">{{ m.model }}</span>
                  <span class="pp-dist-num">{{ fmt(m.count) }} 次 · {{ fmt(m.outChars) }} 字</span>
                </div>
                <div class="pp-bar-wrap"><div class="pp-bar" :style="{ width: Math.round((m.count / maxModelCount) * 100) + '%' }"></div></div>
              </div>
            </div>
            <div class="pp-sub2">最近 14 天（北京时间）</div>
            <div class="pp-days">
              <div v-for="(d, i) in detail.usage.byDay" :key="i" class="pp-day" :title="`${d.day}：${fmt(d.count)} 次 · ${fmt(d.outChars)} 字`">
                <div class="pp-day-wrap"><div class="pp-day-bar" :style="{ height: Math.round((d.count / maxDayCount) * 100) + '%' }"></div></div>
                <div class="pp-day-lbl">{{ d.day }}</div>
              </div>
            </div>
          </template>
          <p v-else class="pp-empty sm">还没有用量记录。</p>
        </template>

        <!-- 质量与活动（原运行分析·质量/活动页）：数据按当前身份本地聚合，只在看本人时显示 -->
        <template v-if="showSelfExtras">
          <div class="pp-sub2">质量（赞 / 踩）</div>
          <div class="pp-use-row">
            <div class="pp-use"><div class="pp-use-num">{{ fb.up }}</div><div class="pp-use-lbl">👍 赞</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ fb.down }}</div><div class="pp-use-lbl">👎 踩</div></div>
            <div class="pp-use"><div class="pp-use-num">{{ ratePct }}</div><div class="pp-use-lbl">赞率</div></div>
          </div>
          <p v-if="!fb.up && !fb.down" class="pp-empty sm">还没有评价记录——在任意回复下点 👍 / 👎，这里就能看见哪些答得好、哪些要改进。</p>
          <template v-else>
            <div v-if="fb.byType.length" class="pp-dist">
              <div v-for="t in fb.byType" :key="t.type" class="pp-dist-row">
                <div class="pp-dist-head">
                  <span class="pp-dist-name">{{ t.type }}</span>
                  <span class="pp-dist-num">{{ rate(t.up, t.total) }} · 👍{{ t.up }} 👎{{ t.down }}</span>
                </div>
                <div class="pp-bar-wrap"><div class="pp-bar" :style="{ width: ratew(t.up, t.total) }"></div></div>
              </div>
            </div>
            <div class="pp-sub2">最近被踩 · 附原因（改进线索）</div>
            <p v-if="!fb.recentDowns.length" class="pp-empty sm">还没有被踩的回复 🎉</p>
            <ul v-else class="pp-fb-list">
              <li v-for="(d, i) in fb.recentDowns" :key="i" class="pp-fb-item">
                <span class="pp-fb-reason">{{ d.reason || '（没写原因）' }}</span>
                <span class="pp-fb-meta">{{ d.title }} · {{ fmtDay(d.at) }}</span>
              </li>
            </ul>
          </template>

          <div class="pp-sub2">活动（最近做了什么 · 排障用）</div>
          <p v-if="!acts.length" class="pp-empty sm">还没有活动记录。</p>
          <template v-else>
            <div class="pp-afilter">
              <button class="pp-achip" :class="{ on: actFilter === 'all' }" type="button" @click="actFilter = 'all'">全部 {{ actCounts.all }}</button>
              <button class="pp-achip" :class="{ on: actFilter === 'err' }" type="button" @click="actFilter = 'err'">仅失败 {{ actCounts.err }}</button>
              <button class="pp-achip" :class="{ on: actFilter === 'down' }" type="button" @click="actFilter = 'down'">被踩 {{ actCounts.down }}</button>
            </div>
            <p v-if="!filteredActs.length" class="pp-empty sm">{{ actFilter === 'err' ? '没有失败记录 🎉' : '没有被踩的回复 🎉' }}</p>
            <ul v-else class="pp-acts">
              <li v-for="(a, i) in filteredActs" :key="i" class="pp-act" :class="{ err: a.error }" role="button" tabindex="0"
                :title="'打开对话：' + a.title" @click="openConv(a.convId)" @keydown.enter.self.prevent="openConv(a.convId)" @keydown.space.self.prevent="openConv(a.convId)">
                <div class="pp-act-head">
                  <span class="pp-act-when">{{ fmtWhen(a.at) }}</span>
                  <span class="pp-act-title" :title="a.title">{{ a.title }}</span>
                  <span v-if="a.error" class="pp-act-badge bad">失败</span>
                  <span v-else-if="a.rating === 'up'" class="pp-act-badge">👍</span>
                  <span v-else-if="a.rating === 'down'" class="pp-act-badge">👎</span>
                </div>
                <div v-if="a.preview" class="pp-act-prev">{{ a.preview }}</div>
                <div v-if="a.tools.length" class="pp-act-tools">
                  <span v-for="(t, j) in a.tools" :key="j" class="pp-act-tool">{{ t }}</span>
                </div>
              </li>
            </ul>
          </template>
        </template>

        <div class="pp-sub2">项目时间线（交付台账）</div>
        <p v-if="detailLoading" class="pp-empty">正在取项目时间线…</p>
        <p v-else-if="!detail.timeline.length" class="pp-empty">该用户还没有对话记录。</p>
        <ul v-else class="pp-timeline">
          <li v-for="t in detail.timeline" :key="t.id" class="pp-item">
            <div class="pp-item-main">
              <span class="pp-item-title">{{ t.title }}</span>
              <span class="pp-time">{{ fmtTime(t.updatedAt) }}</span>
            </div>
            <div class="pp-item-meta">
              <span>{{ t.msgCount }} 条消息</span>
              <span v-if="t.imgCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.image"></i>{{ t.imgCount }} 张图</span>
              <span v-if="t.docs.length" class="pp-stat"><i class="pp-ic" v-html="ICONS.files"></i>{{ t.docs.map((d) => d.name).slice(0, 3).join('、') }}{{ t.docs.length > 3 ? ` 等 ${t.docs.length} 份` : '' }}</span>
              <span v-if="t.audioCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.audio"></i>{{ t.audioCount }} 段音频</span>
              <span v-if="t.videoCount" class="pp-stat"><i class="pp-ic" v-html="ICONS.video"></i>{{ t.videoCount }} 个视频</span>
            </div>
            <button type="button" class="pp-btn pp-open" @click="openConv(t.id)">打开对话（续接项目）</button>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pp-panel { width: min(960px, 100%); display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.pp-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  min-height: 62px;
  margin-bottom: 16px;
  padding: 11px calc(var(--ui-gutter) - 6px) 11px var(--ui-gutter);
  border-bottom: 1px solid var(--line-soft);
}
.pp-sub { flex: 1; min-width: 0; font-size: var(--font-caption); color: var(--fg-dim); }
.pp-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 var(--ui-gutter) var(--ui-gutter); }
.pp-empty { margin: 0; text-align: center; color: var(--fg-dim); padding: 32px 0; }
.pp-empty.sm { padding: 12px 0; font-size: var(--font-caption); }
.pp-error { margin: 0 var(--ui-gutter) 12px; color: var(--danger); font-size: var(--font-caption); }
.pp-btn {
  flex-shrink: 0;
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
.pp-btn:enabled:hover { background: var(--chip-hover); }
.pp-btn:disabled { opacity: .5; cursor: default; }
.pp-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.pp-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 15px 16px;
  border: 0;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  color: inherit;
  font-size: var(--font-caption);
  text-align: left;
  cursor: pointer;
}
.pp-card:hover { background: color-mix(in srgb, var(--fg) 5%, var(--tile-bg)); }
.pp-name { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 15px; font-weight: 600; color: var(--fg); overflow-wrap: anywhere; }
.pp-cust {
  padding: 1px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  color: var(--action-ink);
  font-size: 12px;
  font-weight: 500;
}
.pp-stats, .pp-item-meta { display: flex; flex-wrap: wrap; gap: 6px 12px; font-size: var(--font-caption); color: var(--fg-dim); }
.pp-stat { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.pp-ic { display: inline-flex; width: 14px; height: 14px; flex-shrink: 0; }
.pp-ic :deep(svg) { width: 100%; height: 100%; }
.pp-usage { color: var(--fg-dim); text-wrap: balance; } /* 折行时别把最后一个「万」字单独甩下去 */
.pp-usage .pp-stat { align-items: flex-start; }
.pp-usage .pp-ic { margin-top: 3px; }
.pp-models { display: flex; gap: 6px; flex-wrap: wrap; }
.pp-mchip, .pp-act-tool { padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.pp-latest { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.pp-latest-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pp-time { color: var(--fg-dim); font-size: 12px; }
.pp-detail-head { display: flex; align-items: baseline; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.pp-detail-head .pp-name { font-size: 17px; }
/* 首响耗时：主数加说明小字 */
.pp-lat { display: flex; align-items: baseline; gap: 4px 10px; flex-wrap: wrap; margin-bottom: 12px; padding: 11px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.pp-lat-main { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
.pp-lat-dim { font-size: var(--font-caption); color: var(--fg-dim); }
.pp-use-row { display: flex; gap: 12px; margin: 0 0 12px; }
.pp-use { flex: 1; min-width: 0; padding: 13px 12px; border-radius: var(--ui-radius); background: var(--tile-bg); text-align: center; }
.pp-use-num { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.pp-use-lbl { margin-top: 2px; font-size: 12px; color: var(--fg-dim); }
.pp-sub2 { margin: 24px 0 10px; font-size: 15px; font-weight: 600; color: var(--fg); }
.pp-dist { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.pp-dist-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
.pp-dist-name { min-width: 0; font-size: var(--font-caption); overflow-wrap: anywhere; }
.pp-dist-num { flex: 0 0 auto; font-size: 12px; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.pp-bar-wrap { height: 6px; border-radius: 999px; background: var(--chip-bg); overflow: hidden; }
.pp-bar { height: 100%; min-width: 4px; border-radius: 999px; background: var(--primary-fill); }
.pp-days { display: flex; align-items: flex-end; gap: 5px; height: 112px; padding: 14px 16px 10px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.pp-day { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; height: 100%; }
.pp-day-wrap { flex: 1; width: 100%; display: flex; align-items: flex-end; justify-content: center; }
.pp-day-bar { width: 60%; max-width: 26px; min-height: 2px; border-radius: 4px 4px 0 0; background: var(--primary-fill); }
.pp-day-lbl { margin-top: 5px; font-size: 12px; color: var(--fg-dim); white-space: nowrap; font-variant-numeric: tabular-nums; }
/* 被踩原因、活动、时间线都是一张卡片里的多行，行间一条细线 */
.pp-fb-list, .pp-acts, .pp-timeline { list-style: none; margin: 0; padding: 0; border-radius: var(--ui-radius); background: var(--tile-bg); overflow: hidden; }
.pp-fb-item, .pp-act, .pp-item { padding: 12px 16px; }
.pp-fb-list > li + li, .pp-acts > li + li, .pp-timeline > li + li { border-top: 1px solid var(--line-soft); }
.pp-fb-item { display: flex; flex-direction: column; gap: 3px; }
.pp-fb-reason { font-size: var(--font-control); line-height: 1.55; word-break: break-word; }
.pp-fb-meta { font-size: 12px; color: var(--fg-dim); }
.pp-afilter { display: flex; flex-wrap: wrap; gap: 2px; width: fit-content; max-width: 100%; margin-bottom: 12px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.pp-achip {
  flex: 1 0 auto;
  min-height: 28px;
  padding: 4px 14px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-caption);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.pp-achip.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.pp-act { cursor: pointer; }
.pp-act:hover { background: color-mix(in srgb, var(--fg) 3%, transparent); }
.pp-act:focus-visible { outline-offset: -3px; }
.pp-act-head { display: flex; align-items: center; gap: 8px; margin-bottom: 3px; }
.pp-act-when { flex: 0 0 auto; font-size: 12px; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.pp-act-title { min-width: 0; flex: 1 1 auto; font-size: var(--font-control); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pp-act-badge { flex: 0 0 auto; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); font-size: 12px; }
.pp-act-badge.bad { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.pp-act-prev { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.55; word-break: break-word; }
.pp-act-tools { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 7px; }
.pp-close :deep(svg) { width: 14px; height: 14px; }
.pp-item { display: flex; flex-direction: column; gap: 6px; }
.pp-item-main { display: flex; justify-content: space-between; gap: 10px; align-items: baseline; }
.pp-item-main .pp-time { flex: none; }
.pp-item-title { min-width: 0; font-weight: 500; font-size: var(--font-control); overflow-wrap: anywhere; }
.pp-open { align-self: flex-start; margin-top: 4px; }
@media (hover: none), (max-width: 720px) {
  .pp-btn, .pp-achip { min-height: 40px; }
}
@media (max-width: 720px) {
  .pp-head { flex-wrap: wrap; min-height: 56px; margin-bottom: 12px; padding-block: 6px; }
  .pp-head .pp-close { width: 40px; height: 40px; }
  .pp-head strong { margin-right: auto; }
  .pp-sub { order: 9; flex-basis: 100%; }
  .pp-grid { grid-template-columns: minmax(0, 1fr); }
  .pp-use-row { flex-wrap: wrap; gap: 8px; }
  .pp-use { flex: 1 1 88px; padding-inline: 6px; }
  .pp-days { padding-inline: 10px; gap: 3px; }
  /* 一格只有二十来像素，日期隔两天标一个，挤在一起看不清 */
  .pp-day:not(:nth-child(3n + 2)) .pp-day-lbl { visibility: hidden; }
}
</style>
