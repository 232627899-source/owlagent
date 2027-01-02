<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { listLogs, readLog, getEngineLoad, type LogFileMeta, type LogContent, type EngineLoad } from '../api/logs';
import { logDateOf, dayKey, logDates, stepDate, nearestDate, noLogNote } from '../utils/logdates'; // 「按天看」的日期算法唯一真源（有测试真跑）

import { fmtBytes as fmtSize } from '../utils/formbits';
import { apiGet, apiPost } from '../api/client';
import { listSystemAlerts, dismissSystemAlert, type SystemAlertItem } from '../api/admin';
import { shouldShowLastExitBanner, lastExitBannerText, lastExitDetail, type LastExitInfo } from '../utils/chatDeliveries';
import { ICONS } from '../utils/icons';
// ↑「该不该报上次异常退出、怎么措辞」与原来页面横幅同一处真源（判据有测试钉着）：一键重启不报、同一次崩溃已有系统提醒时让位
/**
 * 运行日志（05 篇模块 13 / 权限 logs）：查看后端按天落盘的运行日志，排障用。
 * 只读——选文件、按级别 / 关键字过滤、看尾部若干行（敏感信息在落盘时已脱敏）。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const files = ref<LogFileMeta[]>([]);
const enabled = ref(true);
const loading = ref(true);
const error = ref('');
const busy = ref(false);

const activeFile = ref<string | null>(null);
const content = ref<LogContent | null>(null);

const level = ref<string>(''); // ''=全部
const keyword = ref('');

// —— 实时算力负载（顶部一行）：让运维一眼看出"卡"是占满排队、还是别的故障。每 5 秒轻量轮询，关面板即停。——
const load = ref<EngineLoad | null>(null);

// —— 系统提醒（2026-09-20 用户：「类似这样的提醒，不要弹出了」「收件箱/通知中心，可以放到运行日志里面」）——
//    以前这些提醒只有一条路：弹页面顶部横幅、点掉就没、刷新也找不回来。现在安静列在这儿，点「知道了」才消。
//    非管理员看不到这一块（接口本身只给管理员），拿不到就当没有、绝不报错打扰。
const alertItems = ref<SystemAlertItem[]>([]);
const alertBusy = ref('');
const lastExit = ref<LastExitInfo | null>(null);
const lastExitBusy = ref(false);

async function loadAlerts(): Promise<void> {
  try {
    const r = await listSystemAlerts();
    alertItems.value = Array.isArray(r?.issues) ? r.issues : [];
  } catch {
    alertItems.value = []; // 普通用户 / 取不到：这一块不显示
  }
  try {
    const h = await apiGet<{ lastAbnormalExit?: LastExitInfo | null }>('/api/health');
    lastExit.value = h?.lastAbnormalExit ?? null;
  } catch {
    lastExit.value = null;
  }
}

async function dismissAlert(key: string): Promise<void> {
  if (alertBusy.value) return;
  alertBusy.value = key;
  try {
    const r = await dismissSystemAlert(key);
    if (r?.ok) alertItems.value = Array.isArray(r.issues) ? r.issues : alertItems.value.filter((x) => x.key !== key);
  } catch {
    /* 消不掉就留着，下次打开还在（绝不假装消掉了） */
  }
  alertBusy.value = '';
}

async function ackLastExit(): Promise<void> {
  if (lastExitBusy.value) return;
  lastExitBusy.value = true;
  try {
    await apiPost('/api/chat/system/last-exit/ack', {});
    lastExit.value = null;
  } catch {
    /* 没确认上就留着 */
  }
  lastExitBusy.value = false;
}

/** 该不该列「上次异常退出」：一键重启不算、同一次崩溃已经有系统提醒时让位（判据与原页面横幅同一处）。 */
const showLastExit = computed(() => shouldShowLastExitBanner(lastExit.value, '', alertItems.value));

// 每条提醒默认只显示两行（10 条全文铺开会把面板占掉一多半），点一下展开看全文；再点一下收回。
const alertOpen = ref<Record<string, boolean>>({});
function toggleAlert(key: string): void {
  alertOpen.value = { ...alertOpen.value, [key]: !alertOpen.value[key] };
}

/**
 * 界面上显示的提醒正文：去掉开头那个 ⚠️ / ⛔。
 * 那是**推给微信那份**正文自带的（IM 里没有图标可用，得靠它一眼看出轻重，绝不能从源头删）；
 * 而这儿左边本来就有一个轻重图标，两个叠在一起反而乱——所以只在显示时摘掉开头这一个，正文一个字不改。
 */
function alertText(t: string): string {
  const raw = String(t || '');
  const cut = raw.replace(/^[\s\u26a0\ufe0f\u26d4\u2757\u2755\u274c\u2b55]+/u, '').trim();
  return cut || raw; // 万一整条只有一个图标：原样显示，绝不给一条空白
}

/** 一条提醒的时间写法：今天只给时分，隔天带月日。 */
function alertTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}
let loadTimer: ReturnType<typeof setInterval> | null = null;
async function refreshLoad() {
  try {
    load.value = await getEngineLoad();
  } catch {
    /* 拿不到就不显示这一行，绝不打扰看日志 */
  }
}
/** 负载状态：空闲（有余量）/ 繁忙排队（占满且有人在等）/ 满载（占满但没排队）。措辞诚实、不吓人。 */
const loadState = computed<{ tone: 'idle' | 'full' | 'queue'; text: string } | null>(() => {
  const l = load.value;
  if (!l) return null;
  if (l.waitingCount > 0) {
    return { tone: 'queue', text: uiText('繁忙：{0} 个请求正在按用户轮流排队', [l.waitingCount]) };
  }
  if (l.activeCount >= l.maxConcurrency) {
    return { tone: 'full', text: uiText('满载：名额刚好用满，暂无排队') };
  }
  return { tone: 'idle', text: uiText('空闲：算力充足，随时响应') };
});

const LEVELS = [
  { key: '', get label() { return uiText('全部'); } },
  { key: 'info', get label() { return uiText('信息+'); } },
  { key: 'warn', get label() { return uiText('警告+'); } },
  { key: 'error', get label() { return uiText('错误'); } },
];

// fmtSize 已收口至 utils/formbits.ts（2026-08-28 体检·六份分叉统一）
function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// —— 按天选日志（2026-09-20 用户：「可以选择任何日期，点选年月日，就像电脑系统的日期选择一样」）——
//    以前是一天一颗按钮排成一排，天数一多又挤又乱、想看半个月前的还得一路划过去。
//    现在就一个系统原生的日期选择器（点一下弹日历，年月日随便挑）＋前后一天＋「今天」。
//    能挑的范围＝有日志的最早那天到最新那天（范围外确定没有日志，不让你白挑）；
//    挑到中间某天没有日志时**如实说一句**，并给一颗「看最近的那天」，绝不悄悄换一天冒充。
const missNote = ref(''); // 挑到空档时那句实话（空串＝没挑空）
const nearest = ref(''); // 空档旁边最近那天（供一键跳过去）
const dpick = ref<HTMLInputElement | null>(null); // 日期框本体：挑空了要把它拨回正在看的那天

/** 当前看的是哪一天（'YYYY-MM-DD'；还没选文件时空串）。 */
const activeDate = computed(() => logDateOf(activeFile.value || ''));
/** 有日志的全部日期（升序）。 */
const dates = computed(() => logDates(files.value.map((f) => f.name)));
const minDate = computed(() => dates.value[0] || '');
const maxDate = computed(() => dates.value[dates.value.length - 1] || '');
const prevDate = computed(() => stepDate(dates.value, activeDate.value || maxDate.value, -1));
const nextDate = computed(() => stepDate(dates.value, activeDate.value || maxDate.value, 1));
const todayKey = computed(() => dayKey(new Date()));
/** 当前这份日志最后写入的时刻（原来只在按钮的悬停说明里，现在直接写在统计行上，一个信息都不少）。 */
const activeMtime = computed(() => files.value.find((f) => f.name === activeFile.value)?.mtime || 0);
/** 这一天在不在（在就返回文件名）。 */
function fileOfDate(date: string): string {
  return files.value.find((f) => logDateOf(f.name) === date)?.name || '';
}
/** 挑一天看。有日志就打开；没有就如实说，并备好「最近那天」。 */
async function pickDate(date: string): Promise<void> {
  if (!date) return;
  const name = fileOfDate(date);
  if (name) {
    missNote.value = '';
    nearest.value = '';
    await openFile(name);
    return;
  }
  nearest.value = nearestDate(dates.value, date);
  missNote.value = noLogNote(date);
  // 日期框拨回**正在看的那天**：否则框里写着 17 号、下面正文却还是 20 号的日志，两边打架、看的人要被骗。
  if (dpick.value) dpick.value.value = activeDate.value;
}

async function loadFiles() {
  loading.value = true;
  error.value = '';
  try {
    const r = await listLogs();
    enabled.value = r.enabled;
    files.value = r.files;
    if (r.files.length && !activeFile.value) await openFile(r.files[0].name);
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(() => {
  void loadFiles();
  void refreshLoad();
  void loadAlerts(); // 系统提醒收在这里（2026-09-20）
  loadTimer = setInterval(refreshLoad, 5000); // 轻量轮询，仅面板打开时
});
onUnmounted(() => {
  if (loadTimer) clearInterval(loadTimer);
});

async function openFile(name: string) {
  activeFile.value = name;
  await refresh();
}

async function refresh() {
  if (!activeFile.value) return;
  busy.value = true;
  error.value = '';
  try {
    content.value = await readLog(activeFile.value, {
      level: level.value || undefined,
      keyword: keyword.value.trim() || undefined,
      limit: 800,
    });
  } catch (e) {
    error.value = (e as Error).message;
    content.value = null;
  }
  busy.value = false;
}

let kwTimer: ReturnType<typeof setTimeout> | null = null;
function onKeyword() {
  if (kwTimer) clearTimeout(kwTimer);
  kwTimer = setTimeout(refresh, 300);
}

function lineClass(lv: string): string {
  if (lv === 'error') return 'lv-error';
  if (lv === 'warn') return 'lv-warn';
  if (lv === 'debug') return 'lv-debug';
  return '';
}

const hasLines = computed(() => !!content.value && content.value.lines.length > 0);
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="logs" role="dialog" aria-modal="true" aria-label="运行日志" class="panel">
      <header class="ph">
        <strong>运行日志</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">按日期查看后端日志。密钥和令牌已隐藏。</div>

      <!-- 实时算力负载：多人共用时，一眼看出"卡"是占满排队、还是别的故障（纯数字、不含任何人的名字） -->
      <div v-if="load && loadState" class="load" :class="loadState.tone">
        <span class="dot" :class="loadState.tone" aria-hidden="true"></span>
        <span class="lmain">{{ loadState.text }}</span>
        <span class="lnums">运行 {{ load.activeCount }}/{{ load.maxConcurrency }} · 排队 {{ load.waitingCount }} · {{ load.distinctUsers }} 人在用<template v-if="load.topRunning > 1"> · 最忙一人占 {{ load.topRunning }} 个</template></span>
      </div>

      <!-- 系统提醒（2026-09-20 起收在这里，不再弹页面横幅）：一条一行，点「知道了」才消；没有就整块不显示 -->
      <div v-if="alertItems.length || showLastExit" class="alerts" data-testid="logs-alerts">
        <div class="alerts-h">系统提醒 <span class="alerts-n">{{ alertItems.length + (showLastExit ? 1 : 0) }}</span> <span class="alerts-tip">点一条看全文</span></div>
        <div v-if="showLastExit" class="alert-row" data-testid="logs-alert-lastexit" :title="lastExitDetail(lastExit!)">
          <span class="alert-ic">🛟</span>
          <span class="alert-t">{{ alertTime(lastExit!.at) }}</span>
          <span class="alert-x" :class="{ clamp: !alertOpen.__lastexit }" @click="toggleAlert('__lastexit')">{{ alertText(lastExitBannerText(lastExit!)) }}</span>
          <button class="alert-b" type="button" :disabled="lastExitBusy" @click="ackLastExit">知道了</button>
        </div>
        <div v-for="a in alertItems" :key="a.key" class="alert-row" :class="a.level" data-testid="logs-alert-row">
          <span class="alert-ic">{{ a.level === 'error' ? '⛔' : '⚠️' }}</span>
          <span class="alert-t">{{ alertTime(a.at) }}</span>
          <span class="alert-x" :class="{ clamp: !alertOpen[a.key] }" @click="toggleAlert(a.key)">{{ alertText(a.text) }}</span>
          <button class="alert-b" type="button" :disabled="alertBusy === a.key" @click="dismissAlert(a.key)">知道了</button>
        </div>
      </div>

      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div v-if="!enabled" class="empty rich">
          <p class="rt">日志尚未启用</p>
          <p class="rs">后端将在下次启动后开始把运行日志写入磁盘，届时这里就能看到。</p>
        </div>
        <!-- 空态（15 篇三·运行日志/轨迹）：把"空"重新框成好消息——一切正常本就没日志，绝非冷冰冰"暂无数据" -->
        <div v-else-if="!files.length" class="empty rich">
          <p class="rt">一切正常，所以这里是空的</p>
          <p class="rs">系统没出状况时本就没什么可记的；真遇到问题，这儿能帮你（或技术同事）看清当时到底发生了什么。</p>
        </div>

        <template v-else>
          <!-- 按天选（2026-09-20）：系统原生日期选择器，点一下弹日历、年月日随便挑；两颗箭头按「有日志的天」前后跳 -->
          <div class="files">
            <button class="ftab nav" type="button" :disabled="!prevDate" aria-label="上一天的日志" :title="prevDate ? `上一天有日志的：${prevDate}` : '再往前没有日志了'" @click="pickDate(prevDate)">‹</button>
            <input
              ref="dpick"
              class="dpick"
              type="date"
              data-testid="logs-date-pick"
              :value="activeDate"
              :min="minDate"
              :max="maxDate"
              title="点一下选日期（年月日随便挑）"
              @change="pickDate(($event.target as HTMLInputElement).value)"
            />
            <button class="ftab nav" type="button" :disabled="!nextDate" aria-label="下一天的日志" :title="nextDate ? `下一天有日志的：${nextDate}` : '已经是最新的一天'" @click="pickDate(nextDate)">›</button>
            <button class="ftab" type="button" :class="{ on: activeDate === todayKey }" title="回到今天" @click="pickDate(todayKey)">今天</button>
            <span class="fhint">共 {{ dates.length }} 天有日志<template v-if="minDate"> · 最早 {{ minDate }}</template></span>
          </div>
          <!-- 挑到没有日志的那天：如实说，并给一颗「看最近的那天」（绝不悄悄换一天冒充你要的） -->
          <p v-if="missNote" class="missnote" data-testid="logs-date-miss">
            {{ missNote }}
            <button v-if="nearest" class="mini" type="button" @click="pickDate(nearest)">看最近的 {{ nearest }}</button>
          </p>

          <!-- 过滤条 -->
          <div class="toolbar">
            <div class="levels">
              <button
                v-for="l in LEVELS"
                :key="l.key"
                class="lvbtn"
                :class="{ on: level === l.key }"
                @click="level = l.key; refresh()"
              >
                {{ l.label }}
              </button>
            </div>
            <input
              v-model="keyword"
              class="kw"
              placeholder="按关键字过滤…"
              @input="onKeyword"
            />
            <button class="mini" :disabled="busy" title="重新读取" @click="refresh">刷新</button>
          </div>

          <!-- 这一行（多大、显示多少行）原来贴在正文框里跟着滚（sticky），底色是半透明的，
               一往下滚日志文字就从它底下透出来、字叠字（用户 2026-09-20：「文字别重叠」）。
               现在搬到正文框**外面**自成一行：再也压不到任何文字，也一直看得见。 -->
          <div v-if="content" class="meta">
            <span>{{ fmtSize(content.size) }}</span>
            <span>·</span>
            <span>显示 {{ content.lines.length }} 行</span>
            <span v-if="content.truncated" class="trunc">· 仅最近部分</span>
            <span v-if="activeMtime">· 更新于 {{ fmtTime(activeMtime) }}</span>
          </div>

          <!-- 日志内容 -->
          <div class="viewer">
            <div v-if="busy && !content" class="empty">读取中…</div>
            <template v-else-if="content">
              <div v-if="!hasLines" class="empty">没有匹配的日志行。</div>
              <pre v-else class="lines"><code v-for="ln in content.lines" :key="ln.n" class="line" :class="lineClass(ln.level)">{{ ln.text }}</code></pre>
            </template>
          </div>
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.panel { width: min(792px, 100%); display: flex; flex-direction: column; }
.load, .alerts { flex-shrink: 0; margin-bottom: 14px; padding: 11px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
/* 实时算力负载，占满或排队时才变颜色 */
.load { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; font-size: var(--font-caption); }
.load .dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: var(--fg-faint); }
.load .dot.idle { background: var(--ok); }
.load .dot:is(.full, .queue) { background: var(--warn); }
.load .lmain { color: var(--fg); }
.load:is(.queue, .full) .lmain { color: var(--warn); font-weight: 500; }
.load .lnums { margin-left: auto; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
/* 系统提醒：一条一行，长文点开看全 */
.alerts { max-height: 34vh; padding-bottom: 5px; overflow-y: auto; }
.alerts-h { margin-bottom: 4px; font-size: var(--font-caption); font-weight: 600; color: var(--fg); }
.alerts-n { display: inline-block; min-width: 20px; padding: 0 6px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; font-weight: 500; text-align: center; }
.alerts-tip { margin-left: 4px; color: var(--fg-dim); font-weight: 400; }
.alert-row { display: flex; align-items: flex-start; gap: 8px; padding: 8px 0; line-height: 1.6; font-size: var(--font-caption); }
.alert-row + .alert-row { border-top: 1px solid var(--line-soft); }
.alert-ic { flex: none; }
.alert-t { flex: none; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.alert-x { flex: 1 1 auto; min-width: 0; word-break: break-word; cursor: pointer; }
/* 默认只露两行，十条全文铺开会占掉大半个面板 */
.alert-x.clamp { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.alert-row.error .alert-x { color: var(--danger); }
.alert-b, .ftab {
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
.alert-b { min-height: 28px; padding: 3px 12px; }
:is(.alert-b, .ftab):enabled:hover { background: var(--chip-hover); }
.alert-b:disabled, .ftab:disabled { opacity: 0.45; cursor: default; }
.files {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  margin: -3px -3px 9px;
  padding: 3px; /* 给焦点光圈留位，横滑容器会裁掉它 */
  /* 日期区始终只占一行，绝不去挤正文。最窄的屏幕放不下时自己横滑，不能被面板边缘切掉。 */
  overflow-x: auto;
  overflow-y: hidden;
}
.ftab.nav { width: 32px; padding: 0; border-radius: 50%; font-size: 17px; line-height: 1; }
.ftab.on, .ftab.on:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
/* 日历本体由浏览器和系统画，这里只管输入框的外观 */
.dpick {
  flex: none;
  min-height: 32px;
  padding: 4px 11px;
  border: 1px solid var(--glass-border);
  border-radius: var(--control-radius);
  background: var(--input-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
}
.fhint { flex: 1 1 auto; min-width: 0; text-align: right; font-size: var(--font-caption); color: var(--fg-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.missnote { flex-shrink: 0; margin: -2px 0 12px; font-size: var(--font-caption); color: var(--fg-dim); }
.toolbar { display: flex; flex-shrink: 0; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.levels { display: flex; gap: 2px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.lvbtn { min-height: 28px; padding: 4px 13px; border: 0; border-radius: 8px; background: transparent; color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
.lvbtn.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.panel .toolbar .kw { flex: 1 1 160px; min-width: 0; min-height: 32px; padding: 4px 15px; border-color: transparent; border-radius: var(--button-radius); background-color: var(--chip-bg); }
.panel .toolbar .kw:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background-color: var(--input-bg); }
.mini:disabled { opacity: 0.5; cursor: default; }
/* 统计行放在正文框外面，滚动时不会和日志文字叠在一起 */
.meta { display: flex; flex-wrap: wrap; flex-shrink: 0; gap: 2px 6px; padding: 0 2px 7px; font-size: 12px; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.trunc { color: var(--warn); }
.viewer {
  flex: 1 1 auto;
  min-height: 240px; /* 正文再挤也留这么高 */
  overflow-y: auto;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.lines { margin: 0; padding: 12px 14px; white-space: pre-wrap; word-break: break-word; }
.line { display: block; font-family: var(--ui-mono); font-size: 12px; line-height: 1.6; color: var(--fg); }
.line.lv-error { color: var(--danger); }
.line.lv-warn { color: var(--warn); }
.line.lv-debug { color: var(--fg-dim); }
@media (hover: none), (max-width: 700px) {
  .ftab, .dpick, .lvbtn, .alert-b, .panel .toolbar .kw { min-height: 40px; }
  .ftab.nav { width: 40px; }
}
@media (max-width: 700px) {
  .levels { flex: 1 1 100%; }
  .lvbtn { flex: 1; padding-inline: 6px; }
}
/* 窄屏先收起“共几天有日志”，日期控件要紧。提醒的正文单独占一行，不和时间、按钮挤在一起。 */
@media (max-width: 560px) {
  .fhint { display: none; }
  .load .lmain { flex: 1 1 calc(100% - 30px); }
  .load .lnums { margin-left: 18px; }
  .alert-row { flex-wrap: wrap; align-items: center; }
  .alert-x { order: 1; flex-basis: 100%; }
  .alert-b { margin-left: auto; }
}
@media (max-width: 360px) {
  .files { gap: 4px; }
  .ftab:not(.nav) { padding-inline: 9px; }
}
</style>
