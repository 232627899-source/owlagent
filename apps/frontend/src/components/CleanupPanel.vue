<script setup lang="ts">
import { ui as uiText, uiLocale } from '../i18n/ui';
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { stalePollNext } from '../utils/stalePoll';
import { scanCleanup, cleanupRun, cleanupOrphans, type ScanResult, type CleanResult } from '../api/cleanup';

import { fmtBytes as fmtSize } from '../utils/formbits';
import { ICONS } from '../utils/icons';
/**
 * 垃圾清理与留存（05 篇模块 19 / 08 篇铁律 32 · 仅管理员 / 权限归 settings）。
 *
 * 帮管理员清理无主/过期的**成品与上传文件**、控制磁盘占用。安全第一：
 *   - 扫描只读，绝不删。
 *   - 清理走「先预览（dryRun）→ 看清将删什么 → 确认才真删」三步；账号/记忆/配置/密钥等敏感数据
 *     在受清理目录之外、且有黑名单兜底，绝不触碰。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const scan = ref<ScanResult | null>(null);
const loading = ref(true);
const error = ref('');
const note = ref(''); // 分批提示（删到上限时告诉你还剩多少）
const moreLeft = ref(0); // 还剩多少个没清（>0 时给「继续清理」按钮）
const busy = ref(false);

/** 过期阈值天数（超过即视为可清理）。 */
const days = ref(7);
const validDays = computed(() => Number.isInteger(days.value) && days.value >= 1 && days.value <= 3650);
const needsScan = computed(() => !validDays.value || days.value !== scan.value?.olderThanDays);
const DAY_PRESETS = [7, 14, 30, 90];

/** 无主目录（已删除账号的残留）专项清理（2026-08-30 用户「不能只清无主目录吗」——与过期清理完全分开，
 *  在册用户的文件（哪怕过期）一个字节不碰）。走同一套「预览→确认→真删」三步，scope 固定本次范围。 */
const orphans = computed(() => scan.value?.orphans ?? []);
const orphanBytes = computed(() => orphans.value.reduce((n, o) => n + o.bytes, 0));
const hasOrphans = computed(() => orphans.value.length > 0);
type Scope = Readonly<{ kind: 'expired' | 'orphans'; days: number; includeReferenced: boolean }>;
const scope = ref<Scope | null>(null);

/** 「连同被引用的一起删」——默认不勾：还被对话 / 产出记录 / 待补发队列 / 通道记录 / 整理成品挂着的过期文件
 *  只统计、不删（删了它，那条对话里的图、那份成品的下载链接当场变死链）。 */
const includeReferenced = ref(false);
const refInfo = computed(() => scan.value?.referenced ?? { count: 0, bytes: 0, files: [] });
/** 引用保护本次是否真生效（后端读不出引用清单时为 false＝没做保护，如实告诉管理员，绝不假装保护了）。 */
const refProtected = computed(() => (scan.value?.referenceCheck ?? 'off') === 'on');

/** 清理流程：'idle' 未开始 / 'preview' 已预览待确认 / 'done' 已真删。 */
const phase = ref<'idle' | 'preview' | 'done'>('idle');
const preview = ref<CleanResult | null>(null);
const result = ref<CleanResult | null>(null);

// fmtSize 已收口至 utils/formbits.ts（2026-08-28 体检·六份分叉统一）

/** 文件名（脱敏路径的最后一段）。 */
function fileName(p: string): string {
  return p.split('/').pop() || p;
}
/** 按扩展名推断文件类型/作用，让用户一眼知道这是什么、删了什么影响（防误删，用户 2026-06-13）。 */
function fileKind(p: string): string {
  const ext = p.toLowerCase().split('.').pop() || '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'].includes(ext)) return uiText('图片');
  if (['docx', 'doc'].includes(ext)) return uiText('Word 文档');
  if (['pptx', 'ppt'].includes(ext)) return 'PPT';
  if (['xlsx', 'xls', 'csv'].includes(ext)) return uiText('Excel / 表格');
  if (ext === 'pdf') return 'PDF';
  if (['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(ext)) return uiText('音频');
  if (['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(ext)) return uiText('视频');
  if (['txt', 'md', 'markdown', 'json', 'log', 'html'].includes(ext)) return uiText('文本 / 数据');
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return uiText('压缩包');
  return uiText('文件');
}

const scanT0 = ref(0);
const elapsedSec = ref(0);
const lastScanMs = ref(0);
let ticker: number | undefined;
let staleTimer: number | undefined;
function stopTicker(): void {
  if (ticker !== undefined) {
    window.clearInterval(ticker);
    ticker = undefined;
  }
}
let scanVersion = 0;
const checking = ref(false);
function stopRefresh() {
  scanVersion++;
  checking.value = false;
  if (staleTimer !== undefined) window.clearTimeout(staleTimer);
  staleTimer = undefined;
}
onUnmounted(() => { stopTicker(); stopRefresh(); });

function refreshIfStale(version: number, attempt = 0): void {
  if (version !== scanVersion) return;
  const delay = stalePollNext(attempt, scan.value);
  checking.value = delay !== null;
  if (delay === null) return;
  staleTimer = window.setTimeout(async () => {
    staleTimer = undefined;
    try {
      const fresh = await scanCleanup(days.value);
      if (version !== scanVersion) return;
      if (!fresh.stale) {
        scan.value = fresh;
        lastScanMs.value = fresh.timings?.totalMs ?? 0;
        checking.value = false;
        return;
      }
      refreshIfStale(version, attempt + 1);
    } catch {
      if (version === scanVersion) checking.value = false;
    }
  }, delay);
}

const pageSize = 100;
const page = ref(0);
const visibleFiles = computed(() => preview.value?.deleted.slice(page.value * pageSize, (page.value + 1) * pageSize) ?? []);

function cancelPreview() {
  page.value = 0;
  phase.value = 'idle';
  preview.value = null;
  scope.value = null;
  result.value = null;
  note.value = '';
  moreLeft.value = 0;
}
watch(days, () => {
  stopRefresh();
  cancelPreview();
  includeReferenced.value = false;
}, { flush: 'sync' });
watch(includeReferenced, cancelPreview, { flush: 'sync' });

async function doScan(force = false): Promise<boolean> {
  if (!validDays.value || busy.value) return false;
  stopRefresh();
  const version = scanVersion;
  loading.value = true;
  includeReferenced.value = false;
  error.value = '';
  cancelPreview();
  scanT0.value = Date.now();
  elapsedSec.value = 0;
  stopTicker();
  ticker = window.setInterval(() => { elapsedSec.value = Math.round((Date.now() - scanT0.value) / 1000); }, 250);
  try {
    const next = await scanCleanup(days.value, force);
    if (version !== scanVersion) return false;
    scan.value = next;
    lastScanMs.value = next.timings?.totalMs ?? Date.now() - scanT0.value;
    refreshIfStale(version);
    return !needsScan.value;
  } catch (e) {
    if (version === scanVersion) {
      error.value = (e as Error).message || uiText('扫描失败');
      scan.value = null;
    }
    return false;
  } finally {
    stopTicker();
    loading.value = false;
  }
}
onMounted(() => doScan());

function runScope(selection: Scope, dryRun: boolean, previewId?: string) {
  return selection.kind === 'orphans'
    ? cleanupOrphans(dryRun, previewId)
    : cleanupRun(selection.days, dryRun, selection.includeReferenced, previewId);
}

async function doPreview(kind: Scope['kind']) {
  if (busy.value || loading.value || needsScan.value) return;
  stopRefresh();
  busy.value = true;
  error.value = '';
  cancelPreview();
  const selection: Scope = { kind, days: days.value, includeReferenced: kind === 'expired' && refInfo.value.count > 0 && includeReferenced.value };
  try {
    const response = await runScope(selection, true);
    if (!response.dryRun) throw new Error(uiText('服务端没有返回预览，请重新扫描。'));
    scope.value = selection;
    preview.value = response;
    phase.value = 'preview';
  } catch (e) {
    error.value = (e as Error).message || uiText('预览失败');
  } finally {
    busy.value = false;
  }
}

async function doDelete() {
  const selection = scope.value;
  if (busy.value || phase.value !== 'preview' || !selection || !preview.value?.deleted.length || needsScan.value) return;
  busy.value = true;
  error.value = '';
  try {
    const completed = await runScope(selection, false, preview.value.previewId);
    if (completed.dryRun) throw new Error(uiText('服务端只完成了预览，请重新核对。'));
    result.value = completed;
    phase.value = 'done';
    moreLeft.value = completed.remaining ?? 0;
    if (moreLeft.value > 0) note.value = uiText('本批已结束，请预览下一批后再确认。');
    try {
      scan.value = await scanCleanup(selection.days, true);
      lastScanMs.value = scan.value.timings?.totalMs ?? 0;
    } catch {
      error.value = uiText('清理结果已收到，磁盘统计刷新失败。请重新扫描，勿重复提交。');
    }
  } catch (e) {
    cancelPreview();
    error.value = (e as Error).message || uiText('未收到清理结果，请重新扫描核实。');
  } finally {
    busy.value = false;
  }
}

async function continueDeleting() {
  const previous = scope.value;
  if (previous && await doScan(true)) await doPreview(previous.kind);
}

const hasExpired = computed(() => !!scan.value && scan.value.expiredCount > 0);
/** 只读观察目录（2026-10-18）：恢复前快照 / 改名快照这类只增不减、又不在清理白名单里的，只报数不提供删除。 */
const observed = computed(() => (scan.value?.observed ?? []).filter((d) => d.files > 0));
const observedBytes = computed(() => observed.value.reduce((n, d) => n + d.bytes, 0));
/**
 * 2026-10-19（审查 P2-2）：组内条形按**本组最大值**缩放（原先按总占用 77GB 算，269MB 与 5,099MB 都只剩一丝），
 * 最小 2% 保证「不为 0 也看得见」；绝对数值仍在右侧文字里，绝不改数。
 */
function observedBarWidth(bytes: number): string {
  if (!bytes) return '0%';
  const max = Math.max(1, ...observed.value.map((d) => d.bytes));
  return Math.max(2, Math.min(100, (bytes / max) * 100)).toFixed(1) + '%';
}
/** 已删对话残留的引擎工作区（只读）：276 个 / 1.9GB 这种规模值得单独说一句。 */
const orphanWs = computed(() => scan.value?.orphanWorkspaces ?? { dirs: 0, bytes: 0, oldestDays: -1 });
/** 预览里"将删"的条数（用于确认按钮文案）。 */
const willDeleteCount = computed(() => preview.value?.deleted.length ?? 0);
const willFree = computed(() => preview.value?.freedBytes ?? 0);
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="cleanup" role="dialog" aria-modal="true" aria-label="垃圾清理与留存" class="panel">
      <header class="ph">
        <strong>垃圾清理与留存</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">
        清理无主 / 过期的<b>成品与上传文件</b>，控制磁盘占用。<b>只清理产出 / 上传目录</b>，绝不触碰账号、长期记忆、模型 / 通道 / 配置、密钥等核心数据。删除前会先预览将删什么、确认后才真正删除。
      </div>
      <p v-if="error" class="err">{{ error }}</p>
      <!-- 2026-10-19：扫描失败时原先只剩一行红字、没有任何可点的东西——只能关掉面板再打开。给一个就地重试。 -->
      <div v-if="error && !scan && !loading" class="retry-row">
        <button class="mini" @click="doScan(true)">重试扫描</button>
      </div>

      <div v-if="loading" class="empty">扫描中… 已 {{ elapsedSec }} 秒（扫描耗时取决于文件数量和磁盘速度）</div>
      <template v-else-if="scan">
        <!-- 阈值选择 + 重新扫描 -->
        <div class="toolbar">
          <span class="tlabel">过期阈值</span>
          <button
            v-for="d in DAY_PRESETS"
            :key="d"
            class="lvbtn"
            :disabled="busy"
            :class="{ on: days === d }"
            @click="days = d; doScan()"
          >
            {{ d }} 天
          </button>
          <input
            v-model.number="days"
            :disabled="busy"
            :aria-invalid="!validDays"
            @keydown.enter.prevent="doScan(true)"
            type="number"
            min="1"
            max="3650"
            class="daynum"
            aria-label="自定义天数"
          />
          <button class="mini" :disabled="busy || !validDays" @click="doScan(true)">重新扫描</button
          >
          <!-- 2026-10-19（审查 P1-1③ 收尾）：命中 30 秒缓存时明说「这是几秒前的结果」，别让人把旧数字当刚扫的 -->
          <span
            v-if="scan?.cached && scan.cachedAt"
            class="scanms"
            :title="'真扫发生在 ' + new Date(scan.cachedAt).toLocaleTimeString(uiLocale) + '；要最新的点「重新扫描」'"
          >
            {{ scan.stale ? (checking ? '正在刷新' : '结果已过期') : '缓存结果' }} · {{ new Date(scan.cachedAt).toLocaleTimeString(uiLocale, { hour12: false }) }}</span
          >
          <span
            v-else-if="lastScanMs"
            class="scanms"
            :title="'后端实测：遍历 ' + (scan?.timings?.walkMs ?? 0) + 'ms · 观察目录 ' + (scan?.timings?.observedMs ?? 0) + 'ms'"
          >
            上次扫描 {{ (lastScanMs / 1000).toFixed(1) }} 秒</span
          >
        </div>

        <p v-if="!validDays" class="err" role="alert">请输入 1 到 3650 之间的整数天数。</p>
        <p v-else-if="needsScan" class="ref-note" role="status">下方仍是 {{ scan.olderThanDays }} 天的统计。请重新扫描，再预览 {{ days }} 天的清单。</p>
        <!-- 总占用概览 -->
        <div class="stats">
          <div class="stat">
            <div class="sv">{{ fmtSize(scan.totalBytes) }}</div>
            <div class="sl">总占用</div>
          </div>
          <div class="stat">
            <div class="sv">{{ scan.totalFiles }}</div>
            <div class="sl">文件总数</div>
          </div>
          <div class="stat warn">
            <div class="sv">{{ fmtSize(scan.expiredBytes) }}</div>
            <div class="sl">过期可清理（{{ scan.expiredCount }} 个）</div>
          </div>
          <div v-if="refInfo.count" class="stat">
            <div class="sv">{{ fmtSize(refInfo.bytes) }}</div>
            <div class="sl">{{ refInfo.count }} 个文件仍被引用（默认保留）</div>
          </div>
        </div>

        <!-- 只读观察：不在清理白名单里、却只增不减的目录（只报数，删不删由管理员在盘上自己定） -->
        <div v-if="observed.length" class="section">
          <div class="stitle">其他占用（只读·不参与清理）</div>
          <div class="bars">
            <div v-for="d in observed" :key="d.name" class="bar">
              <span class="bname">{{ d.name }}</span>
              <span class="btrack"><span class="bfill" :style="{ width: observedBarWidth(d.bytes) }"></span></span>
              <span class="bval">{{ fmtSize(d.bytes) }} · {{ d.files }} 个<template v-if="d.oldestDays >= 0"> · 最老 {{ d.oldestDays }} 天</template></span>
            </div>
          </div>
          <p v-if="orphanWs.dirs" class="dedup-note">
            其中「引擎工作区」里有 {{ orphanWs.dirs }} 个是<b>已删对话的残留</b>（{{ fmtSize(orphanWs.bytes) }}<template v-if="orphanWs.oldestDays >= 0">·最老 {{ orphanWs.oldestDays }} 天</template>）——对话已删、无从再打开，属于可回收的中间产物。
          </p>
          <p class="dedup-note">
            这些目录不在清理白名单里（删错不可逆），所以只报数、不提供删除按钮。合计 {{ fmtSize(observedBytes) }}。
          </p>
        </div>

        <!-- 各用户占用 -->
        <div v-if="scan.byUser.length" class="section">
          <div class="stitle">各用户占用</div>
          <p v-if="scan.dedupSavedBytes" class="dedup-note">
            内容相同的文件在磁盘上只存一份：名字合计 {{ fmtSize(scan.namesBytes || 0) }}、实际占盘 {{ fmtSize(scan.totalBytes) }}（去重省下 {{ fmtSize(scan.dedupSavedBytes) }}）。
          </p>
          <div class="bars">
            <div v-for="u in scan.byUser" :key="u.bucket" class="bar">
              <span class="bname" :title="u.bucket">{{ u.bucket }}</span>
              <span class="btrack">
                <span
                  class="bfill"
                  :style="{ width: scan.totalBytes ? (u.bytes / scan.totalBytes) * 100 + '%' : '0%' }"
                ></span>
              </span>
              <span class="bval">{{ fmtSize(u.bytes) }} · {{ u.files }} 个</span>
            </div>
          </div>
        </div>

        <!-- 无主目录（已删除账号的残留·2026-08-30）：独立专项清理——只看它、只清它，过期清理绝不被卷进来 -->
        <div v-if="hasOrphans" class="section">
          <div class="stitle">无主目录（已删除账号的残留）</div>
          <div class="orphan-note">
            这些目录属于已删除的账号——账号删除时<b>刻意没清数据</b>（防误删找不回）。残留不大（共 {{ fmtSize(orphanBytes) }}），留着无妨；确定不再需要可以单独清掉（不影响在册用户的任何文件）。
          </div>
          <div class="bars">
            <div v-for="o in orphans" :key="o.bucket" class="bar">
              <span class="bname" :title="o.bucket">{{ o.bucket }}</span>
              <span class="btrack">
                <span class="bfill" :style="{ width: scan.totalBytes ? (o.bytes / scan.totalBytes) * 100 + '%' : '0%' }"></span>
              </span>
              <span class="bval">{{ fmtSize(o.bytes) }} · {{ o.files }} 个</span>
            </div>
          </div>
          <div class="orphan-actions">
            <button class="mini" :disabled="busy || needsScan || phase === 'preview'" @click="doPreview('orphans')">预览清理这 {{ orphans.length }} 个无主目录</button>
            <span class="anote">只清这些残留，在册用户的文件不动</span>
          </div>
        </div>

        <!-- 过期文件清单 -->
        <div class="section">
          <div class="stitle">
            过期文件（超过 {{ scan.olderThanDays }} 天）
            <span v-if="scan.expiredCount > scan.expired.length" class="more">
              共 {{ scan.expiredCount }} 个，列出前 {{ scan.expired.length }}
            </span>
          </div>
          <div v-if="!hasExpired" class="empty rich">
            <p class="rt">没有过期文件</p>
            <p class="rs">没有超过 {{ scan.olderThanDays }} 天的可清理文件。</p>
          </div>
          <template v-else>
            <!-- 删除影响统一说明：这些都是产出/上传文件，删了不碰核心数据；防用户在不知情下误删重要文件 -->
            <div class="safe-note">
              <b>下面都是成品 / 上传文件</b>（AI 生成的图片·文档，或你上传的资料）。删除只是腾出磁盘空间——<b>不影响</b>账号、长期记忆、模型 / 通道 / 配置、密钥；需要的话可让 AI 重新生成、或重新上传。系统另有黑名单兜底，账号 / 记忆 / 配置 / 密钥等核心文件绝不会被列入或删除。系统还会核对<b>对话记录、产出记录、待补发队列、外部通道记录与整理成品</b>：<b>仍被引用的文件默认不删</b>，要连它们一起清才勾下面那一项。
            </div>
            <ul class="flist">
              <li v-for="(f, i) in scan.expired" :key="i" class="fitem">
                <span class="fkind">{{ fileKind(f.path) }}</span>
                <div class="fbody">
                  <div class="fname-row">
                    <span class="fname" :title="fileName(f.path)">{{ fileName(f.path) }}</span>
                    <span class="fmeta">{{ fmtSize(f.bytes) }} · 闲置 {{ f.ageDays }} 天</span>
                  </div>
                  <div class="floc" :title="'保存位置：' + f.path">位置：{{ f.path }}</div>
                </div>
              </li>
            </ul>
            <div v-if="refInfo.count" class="ref-note">
              另有 <b>{{ refInfo.count }}</b> 个过期文件<b>{{ refProtected ? '仍被对话 / 产出记录引用' : '（引用清单本次未能读取）' }}</b>（{{ fmtSize(refInfo.bytes) }}），已<b>默认保留</b>——删了它们，对应对话里那张图 / 那份文档就打不开了。
              <label class="ref-chk">
                <input type="checkbox" v-model="includeReferenced" :disabled="busy || needsScan" />
                连同被引用的一起删（我确认这些对话 / 记录里的文件可以失效）
              </label>
            </div>
            <p v-else-if="!refProtected" class="ref-note">无法核对引用清单，<b>可能包含对话中仍在使用的文件</b>。</p>
          </template>
        </div>

        <!-- 清理动作区（过期清理一路；无主专项的预览入口在其区块里，确认框共用下面这个） -->
        <div v-if="hasExpired || phase !== 'idle'" class="actions">
          <!-- idle：发起预览 -->
          <template v-if="phase === 'idle'">
            <button v-if="hasExpired" class="primary" :disabled="busy || needsScan" @click="doPreview('expired')">
              预览将清理的文件
            </button>
            <span v-if="hasExpired" class="anote">先预览，不会立即删除</span>
          </template>

          <!-- preview：展示将删 + 确认/取消 -->
          <template v-else-if="phase === 'preview' && preview && scope">
            <div class="confirm">
              <p class="ctitle">{{ willDeleteCount ? '请核对清理范围，删除后无法撤销' : '本次没有可删除的文件' }}</p>
              <p class="cdetail">
                <template v-if="scope.kind === 'orphans'">将删除 <b>{{ willDeleteCount }}</b> 个无主目录残留文件，释放约 <b>{{ fmtSize(willFree) }}</b>。在册用户的文件会保留。</template>
                <template v-else>超过 {{ scope.days }} 天的文件共 <b>{{ willDeleteCount }}</b> 个，{{ scope.includeReferenced ? '包括仍被引用的文件' : refProtected ? '保留被引用的文件' : '未核对引用情况' }}，释放约 <b>{{ fmtSize(willFree) }}</b> 磁盘空间。</template>
                <span v-if="preview.skipped.length" class="cskip">（{{ preview.skipped.length }} 个敏感 / 受保护文件已自动跳过）</span>
                <span v-if="preview.referencedSkipped?.count" class="cskip">（另有 {{ preview.referencedSkipped.count }} 个仍被引用的文件已保留）</span>
              </p>
              <p v-if="preview.maxFiles && willDeleteCount > preview.maxFiles" class="cdetail">本批最多处理 {{ preview.maxFiles }} 个文件。剩余文件需要再次预览确认。</p>
              <p v-if="!preview.previewId && willDeleteCount" class="cskip">当前服务版本无法核对两次请求之间的文件变化，执行时将重新筛选。</p>
              <details v-if="willDeleteCount" class="cdetail">
                <summary>查看待清理文件（共 {{ willDeleteCount }} 个）</summary>
                <ul class="flist">
                  <li v-for="item in visibleFiles" :key="item.path" class="floc">{{ item.path }} · {{ fmtSize(item.bytes) }}</li>
                </ul>
                <div v-if="willDeleteCount > pageSize" class="cbtns">
                  <button class="mini" :disabled="page === 0" @click="page--">上一页</button>
                  <span aria-live="polite">第 {{ page + 1 }} / {{ Math.ceil(willDeleteCount / pageSize) }} 页</span>
                  <button class="mini" :disabled="(page + 1) * pageSize >= willDeleteCount" @click="page++">下一页</button>
                </div>
              </details>
              <div class="cbtns">
                <button class="mini" :disabled="busy" @click="cancelPreview">取消</button>
                <button class="danger" :disabled="busy || !willDeleteCount || needsScan" @click="doDelete">确认删除</button>
              </div>
            </div>
          </template>
        </div>

        <!-- done：删除结果 -->
        <div v-if="phase === 'done' && result" class="donebox">
          <p class="dt">清理完成</p>
          <p class="ds">
            已删除 <b>{{ result.deletedCount }}</b> 个文件，释放 <b>{{ fmtSize(result.freedBytes) }}</b>。
            <span v-if="result.skipped.length">{{ result.skipped.length }} 个受保护文件已跳过。</span>
            <span v-if="result.contentReclaimed?.files">同时回收了 {{ result.contentReclaimed.files }} 份再没人引用的内容副本。</span>
          </p>
          <p v-if="note" class="ds note">{{ note }}</p>
          <button v-if="moreLeft > 0" class="primary" :disabled="busy" @click="continueDeleting">
            继续清理剩下的（{{ moreLeft }} 个）
          </button>
        </div>
      </template>
      <!-- 空态（15 篇三）：扫描未取到数据时绝不冷冰冰"暂无数据"，而是讲清 + 给可直接点的"扫描"召唤动作（失败时即重试入口）。 -->
      <div v-else class="empty rich">
        <p class="rt">{{ error ? '这次扫描没成功' : '还没有扫描结果' }}</p>
        <p class="rs">
          {{ error
            ? '点下面重试一下，我再去看看成品 / 上传目录占了多少、有哪些过期文件可清理。'
            : '点下面扫描一下，看看成品 / 上传文件占了多少磁盘、有哪些过期文件可清理（只看产出 / 上传目录，绝不碰账号与核心数据）。' }}
        </p>
        <button class="primary" :disabled="loading" @click="doScan(true)">{{ loading ? '扫描中…' : '扫描磁盘占用' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.panel { width: min(814px, 100%); }
b { font-weight: 600; color: var(--fg); }
.mini:disabled { opacity: 0.5; cursor: default; }
.retry-row { margin: 10px 0 4px; }
.toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
.tlabel { font-size: var(--font-caption); color: var(--fg-dim); }
.lvbtn {
  min-height: 32px;
  padding: 5px 13px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
}
.lvbtn:enabled:hover { background: var(--chip-hover); }
.lvbtn.on, .lvbtn.on:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.lvbtn:disabled { opacity: 0.5; cursor: default; }
.daynum {
  width: 76px;
  min-height: 32px;
  padding: 4px 9px;
  border: 1px solid var(--glass-border);
  border-radius: var(--control-radius);
  background: var(--input-bg);
  color: var(--fg);
  font-size: var(--font-caption);
}
.scanms { font-size: var(--font-caption); color: var(--fg-dim); margin-left: auto; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(124px, 1fr)); gap: 10px; margin-bottom: 24px; }
.stat { display: flex; flex-direction: column; justify-content: center; min-height: 78px; padding: 12px 10px; border-radius: var(--ui-radius); background: var(--tile-bg); text-align: center; }
.sv { font-size: 20px; font-weight: 600; color: var(--fg); font-variant-numeric: tabular-nums; }
.stat.warn .sv { color: var(--action-ink); }
.sl { margin-top: 3px; font-size: 12px; line-height: 1.5; color: var(--fg-dim); }
.section { margin-bottom: 24px; }
.stitle { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; margin-bottom: 10px; font-size: 15px; font-weight: 600; color: var(--fg); }
.more { font-size: var(--font-caption); font-weight: 400; color: var(--fg-dim); }
/* 占用统计：一张卡片，每个目录或用户一行 */
.bars { padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.bar { display: flex; align-items: center; gap: 12px; min-height: 42px; padding: 7px 0; font-size: var(--font-caption); }
.bar + .bar { border-top: 1px solid var(--line-soft); }
.bname { flex: 0 0 120px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.btrack { flex: 1 1 auto; height: 6px; border-radius: 999px; background: var(--chip-bg); overflow: hidden; }
.bfill { display: block; height: 100%; border-radius: 999px; background: var(--primary-fill); }
.bval { flex: 0 0 auto; color: var(--fg-dim); white-space: nowrap; font-variant-numeric: tabular-nums; }
.dedup-note, .orphan-note { margin: 0 0 10px; font-size: var(--font-caption); line-height: 1.6; color: var(--fg-dim); }
.bars + .dedup-note { margin-top: 10px; }
.orphan-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 12px; }
.anote { font-size: var(--font-caption); color: var(--fg-dim); }
.safe-note { margin: 0 0 12px; font-size: var(--font-caption); line-height: 1.65; color: var(--fg-dim); }
.ref-note { margin: 0 0 12px; padding: 11px 14px; border-radius: 10px; font-size: var(--font-caption); line-height: 1.65; color: var(--fg); }
/* 仍被对话或产出记录引用的过期文件默认保留，要连它们一起清得主动勾选 */
.ref-note { background: color-mix(in srgb, var(--warn) 10%, transparent); }
.flist + .ref-note { margin-top: 12px; }
.ref-chk { display: flex; align-items: center; gap: 8px; min-height: 32px; margin-top: 6px; cursor: pointer; }
.ref-chk input { flex: none; margin: 0; }
.flist { list-style: none; margin: 0; padding: 0; max-height: 240px; overflow-y: auto; border-radius: var(--ui-radius); background: var(--tile-bg); }
.fitem { display: flex; align-items: flex-start; gap: 10px; padding: 10px 14px; }
.fitem + .fitem { border-top: 1px solid var(--line-soft); }
.fkind { flex: 0 0 auto; min-width: 82px; margin-top: 1px; padding: 1px 6px; text-align: center; /* 同宽，右边的文件名才对得齐 */ border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; white-space: nowrap; }
.fbody { flex: 1 1 auto; min-width: 0; }
.fname-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.fname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-caption); color: var(--fg); }
.fmeta { flex: 0 0 auto; color: var(--fg-dim); font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.floc { margin-top: 2px; font-family: var(--ui-mono); font-size: 12px; color: var(--fg-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 4px; }
.primary, .danger {
  min-height: 36px;
  padding: 7px 18px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--primary-fill);
  color: #fff;
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.primary:enabled:hover { background: var(--primary-hover); }
.primary:disabled, .danger:disabled { opacity: 0.5; cursor: default; }
.danger { background: var(--danger-fill); }
.danger:enabled:hover { filter: brightness(.93); }
.confirm { width: 100%; padding: 16px; border-radius: var(--ui-radius); background: color-mix(in srgb, var(--danger) 7%, transparent); }
.ctitle { margin: 0 0 6px; font-size: 15px; font-weight: 600; color: var(--danger); }
.cdetail { margin: 0 0 12px; font-size: var(--font-caption); line-height: 1.65; color: var(--fg); }
.cdetail summary { cursor: pointer; }
.cskip { font-size: var(--font-caption); color: var(--fg-dim); }
.confirm .flist { margin-top: 8px; padding: 8px 12px; background: var(--dialog-surface); }
/* 删之前要能看全路径，这里换行，不截断 */
.confirm .floc { white-space: normal; overflow-wrap: anywhere; }
.cbtns { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; margin-top: 10px; }
.donebox { margin-top: 12px; padding: 16px; border-radius: var(--ui-radius); background: color-mix(in srgb, var(--ok) 9%, transparent); }
.dt { margin: 0 0 5px; font-size: 15px; font-weight: 600; color: var(--ok); }
.ds { margin: 0; font-size: var(--font-caption); line-height: 1.65; color: var(--fg); }
.donebox .note { color: var(--warn); }
.donebox .primary { margin-top: 12px; }
.empty .primary { margin-top: 16px; }
@media (hover: none), (max-width: 700px) {
  .lvbtn, .daynum, .primary, .danger, .ref-chk { min-height: 40px; }
}
/* 宽屏上各行共用三列：名字能写全，进度条左右两头都对齐。旧浏览器不认 subgrid，就按上面的排法。 */
@supports (grid-template-columns: subgrid) {
  @media (min-width: 561px) {
    .bars { display: grid; grid-template-columns: fit-content(40%) minmax(80px, 1fr) auto; column-gap: 14px; }
    .bar { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; }
    .bval { text-align: right; }
  }
}
/* 窄屏放不下三列，进度条单独占一行 */
@media (max-width: 560px) {
  .stat:last-child:nth-child(odd) { grid-column: 1 / -1; } /* 两列排三块时，最后一块占满一行 */
  .bar { flex-wrap: wrap; gap: 5px 10px; }
  .bname { flex: 1 1 60px; }
  .btrack { order: 3; flex: 1 0 100%; }
  .bval { white-space: normal; }
  .fkind { min-width: 0; }
  .fname-row { flex-wrap: wrap; gap: 0 10px; }
  .scanms { margin-left: 0; }
}
</style>
