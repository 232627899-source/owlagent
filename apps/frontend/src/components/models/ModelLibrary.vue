<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { hotkeyParts, modPressed } from '../../utils/platform';
import { isImeEvent, isTypingTarget } from '../../utils/panelStack';
import ModelInUse from './ModelInUse.vue';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { ModelSort } from '../../utils/modelOrder';
import ModelSelect from './ModelSelect.vue';
import { ICONS } from '../../utils/icons';
import { copyText } from '../../utils/clipboard';
import { relayMedia } from '../../data/relayCatalog';
import ModelNameField from './ModelNameField.vue';
import { modelFamilies, modelProviders } from '../chat/modelCatalog';
import {
  checkRows, describePurpose, filterModels, groupRows, inSection, isOverview, modelInUse, modelIssueText, purposeKeys, purposeLabels,
  type CommitChange, type Mode, type ModelRow, type ModelSource, type ModelStatus, type Purpose,
} from '../../utils/modelFilter';

const props = defineProps<{
  pick: (row: ModelRow, purpose: Purpose) => Promise<boolean>;
  rows: ModelRow[]; providers: ModelSource[]; mode: Mode; stars: Set<string>; busy: boolean; stale: boolean;
  provider: string; canManage: boolean; commit: CommitChange; isActive: (id: string, model: string, kind: Purpose) => boolean;
}>();
const emit = defineEmits<{
  favorite: [keys: string[], value?: boolean];
  source: [id: string];
  add: [];
}>();
const input = ref<HTMLInputElement>();
const scroll = ref<HTMLElement>();
const query = ref('');
const series = ref('');
const page = ref(1);
const pageSize = 30;
const checked = shallowRef(new Set<string>());
const review = ref(false);
const confirming = ref(false);
const detail = ref('');
const editing = ref(false);
const newId = ref('');
const error = ref('');
const note = ref('');
let timer: ReturnType<typeof setTimeout> | undefined;

defineExpose({ hasDraft: computed(() => editing.value || confirming.value || !!detail.value) });
const sort = ref<ModelSort>(props.mode === 'used' ? 'smart' : 'assigned');
const purpose = ref('');
const status = ref<ModelStatus>('');
const overview = computed(() => isOverview(props.mode));
const filtersOn = computed(() => Boolean(query.value || purpose.value || props.provider || series.value || status.value));
const sorts: { value: ModelSort; label: string }[] = [
  { value: 'assigned', get label() { return uiText('在用优先'); } },
  { value: 'smart', get label() { return uiText('新版优先'); } },
  { value: 'name', get label() { return uiText('按名称'); } },
  { value: 'source', get label() { return uiText('原始顺序'); } },
];
const sortOptions = props.mode === 'used' ? sorts.filter(s => s.value !== 'assigned') : sorts;
const sources = computed(() => modelProviders(props.providers, true));
const sectionRows = computed(() => props.rows.filter(r => inSection(r, props.mode, props.stars)));
const families = computed(() => modelFamilies(sectionRows.value, true));
const result = computed(() => filterModels(sectionRows.value, props.mode, {
  query: query.value, purpose: purpose.value, provider: props.provider, series: series.value, sort: sort.value, status: status.value,
}));
const purposeOptions = computed(() => [
  { value: '', label: props.mode === 'used' ? uiText('全部分配') : uiText('全部用途') },
  ...[...Object.values(purposeKeys), '专家', '实时音频', '重排', '未分类']
    .filter(key => result.value.purposes.has(key) || purpose.value === key)
    .map(key => ({ value: key, label: uiText(key), count: result.value.purposes.get(key) || 0 })),
]);
const statusOptions = computed(() => {
  const counts = result.value.statuses;
  const active = counts.get('active') ?? 0, idle = counts.get('idle') ?? 0;
  const unavailable = counts.get('unavailable') ?? 0;
  return [
    { value: '', label: uiText('全部状态'), count: active + idle + unavailable },
    { value: 'available', label: uiText('可分配'), count: active + idle },
    { value: 'active', label: uiText('在用模型'), count: active, sub: true },
    { value: 'idle', label: uiText('未分配'), count: idle, sub: true },
    { value: 'unavailable', label: uiText('暂不可分配'), count: unavailable },
  ];
});
const providerOptions = computed(() => [
  { value: '', label: uiText('全部服务商') },
  ...sources.value.filter(p => result.value.providers.has(p.group.id) || p.group.id === props.provider)
    .map(p => ({ value: p.group.id, label: p.label, count: result.value.providers.get(p.group.id) || 0 })),
]);
const familyOptions = computed(() => [
  { value: '', label: uiText('全部系列') },
  ...families.value.filter(f => result.value.families.has(f.key) || f.key === series.value)
    .map(f => ({ value: f.key, label: f.label, count: result.value.families.get(f.key) || 0 })),
]);
const chosen = computed(() => props.rows.filter(r => checked.value.has(r.key)));
const removable = computed(() => chosen.value.filter(r => !r.protected));
const removal = computed(() => groupRows(removable.value));
const protectedRows = computed(() => chosen.value.filter(r => r.protected));
const matches = computed(() => review.value ? chosen.value : result.value.rows);
const total = computed(() => matches.value.length);
const pages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));
const start = computed(() => (page.value - 1) * pageSize);
const visible = computed(() => matches.value.slice(start.value, start.value + pageSize));
const selectedInFilter = computed(() => matches.value.reduce((n, r) => n + Number(checked.value.has(r.key)), 0));
const allChecked = computed(() => total.value > 0 && selectedInFilter.value === total.value);
const canStar = computed(() => chosen.value.some(r => !props.stars.has(r.key)));
const canUnstar = computed(() => chosen.value.some(r => props.stars.has(r.key)));

function active(row: ModelRow) {
  return modelInUse(row, props.mode, result.value.activePurpose);
}
let assigning = false;
async function assign(row: ModelRow, kind: Purpose) {
  if (assigning || props.stale) return;
  const removing = props.isActive(row.group.id, row.model, kind);
  assigning = true;
  try {
    if (!await props.pick(row, kind) || detail.value !== row.key) return;
  } finally { assigning = false; }
  closeDetail();
  if (removing) {
    notify(uiText('已取消{0}指定', [purposeLabels[kind]]));
    return;
  }
  note.value = '';
  // 保存成功后，新型号自然不再属于「未分配」。只移除这一条件，保留用户输入的型号和来源。
  if (!matches.value.some(r => r.key === row.key) && !checked.value.size) {
    if (status.value === 'idle') status.value = '';
    if (query.value.trim() !== row.model && /(?:^|\s)(?:未分配|unassigned)(?:$|\s)/i.test(query.value)) {
      query.value = query.value.trim().split(/\s+/).filter(word => !/^(?:未分配|unassigned)$/i.test(word)).join(' ');
    }
    await nextTick();
  }
  const current = matches.value.find(r => r.key === row.key && r.uses.includes(purposeKeys[kind]));
  if (current) await reveal(current);
  if (!current || !active(current)) notify(uiText('已将 {0} 设为{1}模型', [row.model, purposeLabels[kind]]));
}

// 只在翻页、排序或筛选让在用项离开首屏时给出入口，不占用常驻列表空间。
const scrolled = ref(false);
const jumpTarget = computed(() => {
  if (review.value || editing.value || checked.value.size || props.mode === 'used') return;
  const shown = visible.value.find(active);
  if (shown && !scrolled.value && (overview.value || shown === visible.value[0])) return;
  return matches.value.find(active) ?? (!overview.value ? sectionRows.value.find(active) : undefined);
});
function onScroll(e: Event) {
  scrolled.value = (e.currentTarget as HTMLElement).scrollTop > 80;
}
async function jumpToActive() {
  const row = jumpTarget.value;
  if (!row || props.busy) return;
  closeDetail();
  if (!matches.value.includes(row)) {
    resetFilters();
    await nextTick();
  }
  await reveal(row);
}
async function reveal(row: ModelRow) {
  const index = matches.value.findIndex(r => r.key === row.key);
  if (index < 0) return;
  page.value = Math.floor(index / pageSize) + 1;
  await nextTick();
  const target = scroll.value?.querySelectorAll<HTMLElement>('.model-line')[index % pageSize];
  if (!target || target.dataset.provider !== row.group.id || target.dataset.model !== row.model) return;
  if (index === 0) scrollToStart();
  target.querySelector<HTMLButtonElement>('.mtag')?.focus({ preventScroll: true });
  target.querySelector('.grid-line')?.scrollIntoView({ block: 'nearest' });
}
function settingsFor(row: ModelRow): Purpose[] {
  if (row.issue) return [];
  return isOverview(props.mode) ? row.purposes : [props.mode];
}
function actionLabel(row: ModelRow, kind: Purpose) {
  if (!props.isActive(row.group.id, row.model, kind)) return uiText('设为{0}模型', [purposeLabels[kind]]);
  return kind === 'chat' ? uiText('当前对话模型') : uiText('取消{0}指定', [purposeLabels[kind]]);
}
function closeDetail() { detail.value = ''; editing.value = false; error.value = ''; }
function scrollToStart() {
  const el = scroll.value;
  if (!el) return;
  el.scrollTop = 0;
  if (el.parentElement) el.parentElement.scrollTop = 0;
}
function resetView() {
  closeDetail();
  page.value = 1;
  scrollToStart();
}
function turn(next: number) {
  closeDetail();
  page.value = Math.max(1, Math.min(pages.value, next));
  scrollToStart();
}
function notify(text: string) {
  if (timer) clearTimeout(timer);
  note.value = text;
  timer = setTimeout(() => { note.value = ''; }, 2800);
}
function select(rows: ModelRow[], on: boolean) {
  checked.value = checkRows(checked.value, rows, on);
  closeDetail();
  if (!checked.value.size) clear();
}
function clear() {
  checked.value = new Set();
  confirming.value = review.value = false;
  error.value = '';
}
function resetFilters() {
  query.value = purpose.value = series.value = status.value = '';
  emit('source', '');
}
function toggleDetail(row: ModelRow) {
  const shouldOpen = detail.value !== row.key;
  closeDetail();
  if (!shouldOpen) return;
  detail.value = row.key;
  newId.value = row.model;
  // 展开最后一行时，让新增的操作区越过固定页脚进入视野。
  void nextTick(() => scroll.value?.querySelector('.detail')?.scrollIntoView({ block: 'nearest' }));
}
function rename(row: ModelRow) {
  editing.value = true;
  error.value = '';
  newId.value = row.model;
  void nextTick(() => scroll.value?.querySelector<HTMLTextAreaElement>('.edit-id')?.select());
}
async function saveId(row: ModelRow) {
  if (!newId.value.trim() || props.busy || props.stale) return;
  if (newId.value.trim() === row.model) { editing.value = false; return; }
  error.value = '';
  try {
    await props.commit({ action: 'rename', providerId: row.group.id, model: row.model, next: newId.value.trim() });
    closeDetail();
    notify(uiText('模型 ID 已更新'));
  } catch (e) { error.value = (e as Error).message; }
}
async function copy(rows: ModelRow[]) {
  const ids = [...new Set(rows.map(r => r.model))];
  const ok = await copyText(ids.join('\n'));
  notify(ok ? (uiText('已复制') + ' ') + ids.length + (' ' + uiText('个模型 ID')) + (ids.length < rows.length ? uiText('，已去重') : '') : uiText('复制失败，请检查浏览器剪贴板权限'));
}
function mark(on: boolean) {
  const n = chosen.value.filter(r => props.stars.has(r.key) !== on).length;
  emit('favorite', chosen.value.map(r => r.key), on);
  clear();
  notify((on ? (uiText('已收藏') + ' ') : (uiText('已取消收藏') + ' ')) + n + (' ' + uiText('个模型')));
}
function confirmRemoval(only?: ModelRow) {
  if (only) checked.value = new Set([only.key]);
  closeDetail();
  confirming.value = true;
  void nextTick(() => scroll.value?.querySelector<HTMLButtonElement>('.cancel-remove')?.focus());
}
async function remove() {
  if (!removable.value.length || props.busy || props.stale) return;
  error.value = '';
  try {
    const n = await props.commit({ action: 'remove', groups: removal.value.map(({providerId, models}) => ({ providerId, models })) });
    clear();
    notify((uiText('已移除') + ' ') + n + (' ' + uiText('个模型')));
  } catch (e) { error.value = (e as Error).message; }
}
function keydown(event: KeyboardEvent) {
  if (isImeEvent(event) || event.defaultPrevented) return;
  if (modPressed(event, isTypingTarget(event.target as HTMLElement)) && event.key.toLowerCase() === 'f' && input.value && !input.value.disabled && input.value.getClientRects().length &&
    !document.querySelector('.share-overlay,.expert-overlay')) {
    event.preventDefault();
    const local = (event.target as HTMLElement)?.closest?.('.option-search')?.querySelector('input') ?? input.value;
    local.focus(); local.select();
  }
}
function escape(e: KeyboardEvent) {
  if (isImeEvent(e)) return;
  if (confirming.value) { if (!props.busy) confirming.value = false; }
  else if (editing.value) editing.value = false;
  else if (detail.value) closeDetail();
  else if (review.value) review.value = false;
  else if (checked.value.size) clear();
  else if (query.value) query.value = '';
  else return;
  e.preventDefault();
  e.stopPropagation();
}
watch([sort, review, confirming], resetView);
watch([query, series, purpose, status, () => props.provider], () => {
  // 翻页保留多选。改变范围后清空，避免批量操作作用于已经看不见的型号。
  clear();
  resetView();
});
watch(pages, val => { if (page.value > val) turn(val); });
watch(families, groups => {
  if (series.value && !groups.some(f => f.key === series.value)) series.value = '';
});
// 取消收藏、用途切换或其他页面调整分配后，批量操作不能带上已移出当前结果的型号。
watch(result, ({ rows }) => {
  if (!checked.value.size && !detail.value) return;
  const keys = new Set(rows.map(r => r.key));
  if (!assigning && detail.value && !keys.has(detail.value)) closeDetail();
  if (!checked.value.size) return;
  const kept = [...checked.value].filter(key => keys.has(key));
  if (!kept.length) clear();
  else if (kept.length < checked.value.size) checked.value = new Set(kept);
});
onMounted(() => window.addEventListener('keydown', keydown, true));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', keydown, true);
  if (timer) clearTimeout(timer);
});
</script>

<template>
  <section class="library" data-testid="model-library" @keydown.esc="escape">
    <div v-if="confirming" ref="scroll" class="scroll confirm" role="group" aria-label="确认移除模型">
      <h3>移除 {{ removable.length }} 个模型？</h3>
      <p>仅从下列服务商的清单中移除，保留连接和密钥。移除后无法直接撤销。</p>
      <p v-if="removable.some(r => r.parameters)" class="warning">这些模型已保存的媒体参数也会清除。</p>
      <p v-if="protectedRows.length" class="safe">已跳过 {{ protectedRows.length }} 个已分配、共享或被其他配置引用的模型。</p>
      <details v-for="group in removal" :key="group.providerId" :open="removable.length <= 12">
        <summary>{{ group.label }} · {{ group.models.length }} 个</summary>
        <pre>{{ group.models.join('\n') }}</pre>
      </details>
      <div class="end-actions">
        <span v-if="error" role="alert" class="warning">{{ error }}</span>
        <button type="button" class="compact cancel-remove" :disabled="busy" @click="confirming = false">取消</button>
        <button type="button" class="red-btn" data-testid="confirm-remove" :disabled="busy || stale || !removable.length" @click="remove">{{ busy ? '正在移除…' : '确认移除 ' + removable.length + ' 个' }}</button>
      </div>
    </div>
    <template v-else>
      <div class="filters">
        <div class="query-row">
          <label class="model-search">
            <span aria-hidden="true" v-html="ICONS.search"></span>
            <input ref="input" v-model="query" type="search" :disabled="review" autocomplete="off" maxlength="160"
              aria-label="搜索模型或服务商" placeholder="搜索模型或服务商" />
            <button v-if="query" type="button" aria-label="清空搜索" :disabled="review" @click="query = ''; input?.focus()">×</button>
            <kbd v-else>{{ hotkeyParts('Mod+F').join(' ') }}</kbd>
          </label>
          <button v-if="filtersOn" type="button" class="reset text-btn" :disabled="review" @click="resetFilters">重置</button>
        </div>
        <ModelSelect v-if="overview" v-model="purpose" :label="mode === 'used' ? '筛选分配用途' : '筛选模型用途'"
                     :class="{ active: purpose }" :disabled="review" :options="purposeOptions" />
        <ModelSelect class="provider-filter" :class="{ active: provider }" :model-value="provider" label="筛选服务商" :disabled="review" :options="providerOptions"
                     @update:model-value="emit('source', $event)" />
        <ModelSelect v-if="families.length" v-model="series" :class="{ active: series }" label="筛选模型系列" :disabled="review" :options="familyOptions" />
      </div>
      <div v-if="checked.size" class="bulk" role="group" aria-label="批量操作">
        <button class="selected" type="button" :aria-pressed="review" :disabled="busy" @click="review = !review">
          {{ review ? '返回列表' : '已选 ' + checked.size + ' 个' }}<span v-if="!review" class="chev">›</span>
        </button>
        <button v-if="canStar" type="button" :disabled="busy" @click="mark(true)">收藏</button>
        <button v-if="canUnstar" type="button" :disabled="busy" @click="mark(false)">取消收藏</button>
        <button type="button" :disabled="busy" @click="copy(chosen)">复制 ID</button>
        <button class="remove" type="button" :disabled="busy || !canManage || !removable.length"
          :title="removable.length ? '先核对清单，已分配、共享和被引用的型号会跳过' : '所选模型均受保护'"
          @click="confirmRemoval()">移除{{ removable.length && removable.length < checked.size ? ' ' + removable.length : '' }}</button>
        <button type="button" class="cancel" :disabled="busy" @click="clear">取消</button>
        <small v-if="!removable.length && canManage">已分配、共享或被引用的模型不可移除</small>
      </div>
      <div v-if="note" role="status" class="feedback">{{ note }}</div>
      <div ref="scroll" class="scroll" data-testid="models-scroll" @scroll.passive="onScroll">
        <slot v-if="!review" name="intro" />
        <p v-if="!review && mode === 'used'" class="scope-note">显示当前角色的默认模型和专家配置。同一服务商下的同一型号只计一次。</p>
        <div v-if="total || status" class="grid-line column-head">
          <label class="tick" :title="'选择全部 ' + total + ' 个筛选结果（含其他页）'">
            <input type="checkbox" :aria-label="'选择全部 ' + total + ' 个筛选结果'" :checked="allChecked"
              :indeterminate="selectedInFilter > 0 && !allChecked" :disabled="busy || !total" @change="select(matches, !allChecked)" />
          </label>
          <div class="model-heading">
            <span role="status">{{ review ? '已选' : '模型' }}<b>{{ total }}</b></span>
            <ModelSelect v-if="!review" compact class="sort" label="模型排序" :model-value="sort" :options="sortOptions"
              @update:model-value="sort = $event as ModelSort" />
            <button v-if="jumpTarget && total" type="button" class="jump-active" :disabled="busy" @click="jumpToActive"
              :title="(matches.includes(jumpTarget) ? '定位到' : '清除筛选并定位到') + ' ' + jumpTarget.model + ' · ' + jumpTarget.source">定位在用</button>
          </div>
          <span class="src-label">服务商</span>
          <span class="kind-label">模型用途</span>
          <ModelSelect v-if="mode !== 'used' && !review" :model-value="status" compact class="status-filter"
            @update:model-value="status = $event as ModelStatus"
            :class="{ active: status }" :placeholder="status ? '' : '当前分配'" label="筛选分配状态" :options="statusOptions" />
          <span v-else class="assigned-label">当前分配</span>
          <span class="icon-label">操作</span>
        </div>
        <div v-if="!total" class="no-results">
          <span aria-hidden="true" v-html="ICONS.models"></span>
          <strong>{{ filtersOn ? '没有匹配的模型' : mode === 'stars' ? '还没有收藏' : mode === 'used' ? '还没有分配模型' : '暂无可选模型' }}</strong>
          <button v-if="jumpTarget" type="button" class="text-btn" :disabled="busy" @click="jumpToActive">清除筛选并定位在用模型</button>
          <button v-else-if="filtersOn" type="button" class="text-btn" @click="resetFilters">清除筛选</button>
          <span v-else-if="mode === 'stars'">点模型右侧的星标，常用型号就会出现在这里。</span>
          <button v-else-if="mode !== 'used'" type="button" class="text-btn" @click="emit('add')">添加模型</button>
        </div>
        <article v-for="r in visible" :key="r.key" class="model-line" :data-model="r.model" :data-provider="r.group.id"
          :class="{ 'in-use': active(r), marked: checked.has(r.key), expanded: detail === r.key }"
          :aria-current="!overview && active(r) ? 'true' : undefined">
          <div class="grid-line">
            <label class="tick"><input type="checkbox" :checked="checked.has(r.key)" :aria-label="'选择 ' + r.model + '，' + r.source"
              :disabled="busy" @change="select([r], !checked.has(r.key))" /></label>
            <button type="button" class="mtag" :disabled="busy" :class="{ on: active(r) }" :aria-expanded="detail === r.key"
              :title="(detail === r.key ? '收起' : '查看') + '模型设置 · ' + r.model + ' · ' + r.source" @click="toggleDetail(r)">
              <span class="model-title">
                <bdi>{{ r.model }}</bdi>
                <ModelInUse v-if="active(r)" />
              </span>
              <small v-if="r.note && r.note !== r.model">{{ r.note }}</small>
              <small v-if="r.input">{{ $ui('需{0}', [$ui(r.input)]) }}</small>
              <small class="mobile-source">{{ r.source }}{{ r.account.shared ? ' · 共享' : '' }}</small>
            </button>
            <div class="source-name" :title="r.account.shared ? r.source + ' · 来自 ' + r.account.from : r.source">
              <span>{{ r.source }}</span><small v-if="r.account.shared">共享</small>
            </div>
            <span class="usage"><span class="mobile-caption">{{ r.unavailable ? '用途' : '可用' }} · </span>{{ describePurpose(r.purposes, r.model) }}<small v-if="r.unavailable">暂不可分配</small></span>
            <div class="assigned" :class="{ empty: !r.uses.length }">
              <small v-if="r.uses.length" class="mobile-caption">已分配</small>
              <span v-for="label in r.uses" :key="label">{{ $ui(label === '专家' ? '专家配置' : label) }}</span>
              <span v-if="!r.uses.length" :aria-label="r.unavailable ? '暂不可分配' : '未分配'">—</span>
            </div>
            <div class="icons">
              <button type="button" class="icon star" :class="{ lit: stars.has(r.key) }" :aria-pressed="stars.has(r.key)"
                :aria-label="stars.has(r.key) ? $ui('取消收藏 {0}，{1}', [r.model, r.source]) : $ui('收藏 {0}，{1}', [r.model, r.source])" :disabled="busy" @click="emit('favorite', [r.key])">
                <svg viewBox="0 0 24 24" :fill="stars.has(r.key) ? 'currentColor':'none'" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.55 4.44 1.08 6.26L12 17.33l-5.63 2.97 1.08-6.26L2.9 9.6l6.3-.9Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/></svg>
              </button>
              <button type="button" class="more" :aria-expanded="detail === r.key" :disabled="busy"
                :aria-label="detail === r.key ? $ui('收起 {0}，{1}', [r.model, r.source]) : $ui('设置 {0}，{1}', [r.model, r.source])" @click="toggleDetail(r)">{{ detail === r.key ? '收起' : '设置' }}</button>
            </div>
          </div>
          <div v-if="detail === r.key" class="detail">
            <p v-if="r.account.shared">由{{ r.account.from }}共享，型号由来源方管理。</p>
            <p v-else-if="r.other">其他用户或角色正在使用此型号。</p>
            <p v-if="r.issue" class="warning">{{ modelIssueText(r.issue, r.input) }}</p>
            <p v-if="relayMedia(r.model)?.desc">{{ relayMedia(r.model)?.desc }}</p>
            <p v-if="r.purposes.includes('embedding') && !isActive(r.group.id,r.model,'embedding')">切换向量模型会把知识库原文发送给所选服务商，重建向量可能产生费用。</p>
            <p v-if="!r.issue && r.purposes.includes('asr') && !isActive(r.group.id,r.model,'asr')">使用云端识别时，录音将发送给所选服务商。</p>
            <template v-if="editing">
              <label class="id-label">模型 ID
                <ModelNameField v-model="newId" class="edit-id" aria-label="修改模型 ID" :disabled="busy"
                  maxlength="512" @submit="saveId(r)" />
              </label>
              <div class="line-actions">
                <button type="button" class="text-btn" :disabled="busy || stale || !newId.trim()" @click="saveId(r)">保存</button>
                <button type="button" :disabled="busy" @click="editing = false; error = ''">取消</button>
              </div>
              <div v-if="error" role="alert" class="warning">{{ error }}</div>
            </template>
            <div v-else class="line-actions">
              <button v-for="k in settingsFor(r)" :key="k" type="button" class="text-btn" :data-purpose="k" :disabled="busy || stale || (k === 'chat' && isActive(r.group.id, r.model, k))"
                @click="assign(r, k)">{{ actionLabel(r, k) }}</button>
              <button type="button" @click="copy([r])">复制 ID</button>
              <button v-if="!r.account.shared && !r.other && canManage" type="button" :disabled="busy || stale" @click="rename(r)">修改 ID</button>
              <button v-if="!r.protected && canManage && !checked.size" type="button" :disabled="busy || stale" class="remove" @click="confirmRemoval(r)">移除</button>
            </div>
            <slot name="params" :row="r" />
          </div>
        </article>
        <slot name="after" />
      </div>
      <footer v-if="pages > 1" class="pager">
        <span>{{ start + 1 }}–{{ start + visible.length }} / {{ total }}</span>
        <button type="button" class="prev" aria-label="上一页" :disabled="page <= 1" @click="turn(page - 1)">‹</button>
        <select aria-label="跳转页码" :value="page" @change="turn(Number(($event.target as HTMLSelectElement).value))">
          <option v-for="i in pages" :key="i" :value="i">第 {{ i }} / {{ pages }} 页</option>
        </select>
        <button type="button" aria-label="下一页" :disabled="page >= pages" @click="turn(page + 1)">›</button>
      </footer>
    </template>
  </section>
</template>

<style scoped>
.library { container:library / inline-size; display:flex; flex:1; flex-direction:column; min-height:0; min-width:0; }
.library:lang(en) { --model-actions:calc(60px + var(--font-caption) * 4.5); }
.scroll { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; scroll-padding-block:46px 12px; padding:0 var(--model-pad) 14px; }
.grid-line { display:grid; align-items:center; grid-template-columns:38px minmax(0,1.6fr) minmax(0,1fr) 116px 108px var(--model-actions,92px); }
.column-head {
  min-height:38px; color:var(--fg-dim); font-size:var(--font-caption);
  position:sticky; top:0; z-index:2; background:var(--dialog-surface);
}
.column-head b { color:var(--fg); font-weight:600; margin-left:5px; font-variant-numeric:tabular-nums; }
.kind-label,.assigned-label,.icon-label { text-align:center; }
.scope-note { color:var(--fg-dim); font-size:var(--font-caption); line-height:1.5; margin:2px 0 10px; }
.model-heading { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
.status-filter { justify-self:center; }
.status-filter :deep(.model-trigger) { padding-inline:7px 5px; gap:4px; }
.model-heading .jump-active { font:inherit; font-weight:550; color:var(--ok); background:var(--model-active-bg); min-height:26px; white-space:nowrap; padding:2px 10px; border-radius:var(--button-radius); }
.model-heading .jump-active:hover:not(:disabled) { color:var(--fg); }
.model-heading>span { white-space:nowrap; }
/* 所有型号连成一张圆角卡片，行与行之间只用细线隔开。 */
.model-line { background:var(--tile-bg); border-bottom:1px solid var(--line-soft); }
.model-line:first-of-type { border-radius:var(--ui-radius) var(--ui-radius) 0 0; }
.model-line:last-of-type { border-bottom:0; border-radius:0 0 var(--ui-radius) var(--ui-radius); }
.model-line:first-of-type:last-of-type { border-radius:var(--ui-radius); }
.model-line>.grid-line { min-height:51px; }
.model-line:hover,.expanded { background:color-mix(in srgb,var(--fg) 4%,var(--tile-bg)); }
.model-line.in-use,.model-line.in-use:hover,.model-line.in-use.expanded { background:color-mix(in srgb,var(--ok) 8%,var(--tile-bg)); }
.model-line.marked,.model-line.marked:hover { background:var(--ui-selected); }
.tick { height:100%; cursor:pointer; display:flex; align-items:center; padding-left:12px; }
.tick input { margin:0; height:16px; width:16px; cursor:pointer; }
.mtag { min-width:0; padding:10px 14px 10px 0; display:flex; flex-direction:column; text-align:left; gap:3px; line-height:1.45; }
.mtag bdi { font-weight:500; color:var(--fg); overflow-wrap:anywhere; max-width:100%; }
.mtag.on bdi { font-weight:600; }
.mtag:hover bdi,.mtag[aria-expanded=true] bdi { color:var(--action-ink); }
.source-name,.mtag small { color:var(--fg-dim); overflow-wrap:anywhere; font-size:var(--font-caption); }
.source-name { display:flex; gap:6px; align-items:center; }
.source-name span { min-width:0; text-wrap:pretty; }
.source-name small { white-space:nowrap; color:var(--action-ink); font-size:inherit; }
.mobile-source,.mobile-caption { display:none; }
.usage,.assigned { text-align:center; line-height:1.5; font-size:var(--font-caption); padding:4px; overflow-wrap:anywhere; }
.usage small { display:block; font-size:inherit; color:var(--fg-dim); }
.usage { color:var(--fg-dim); word-break:keep-all; text-wrap:balance; }
.assigned { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:4px; color:var(--fg-dim); }
.assigned:not(.empty) > span {
  color:var(--fg); padding:2px 9px; font-weight:500; border-radius:999px; background:var(--chip-bg);
}
.icons { display:flex; gap:2px; align-items:center; justify-content:center; padding-right:6px; }
.icons .more { min-height:30px; padding:4px 8px; font-size:var(--font-caption); font-weight:500; color:var(--action-ink); border-radius:8px; white-space:nowrap; }
.icons .icon { width:32px; height:32px; border-radius:50%; display:grid; place-items:center; color:var(--fg-dim); }
.icons .icon svg { width:18px; height:18px; }
.icons .icon.lit { color:var(--action-ink); }
.icons button:hover:not(:disabled) { color:var(--fg); background:var(--chip-bg); }
.bulk,.line-actions { display:flex; align-items:center; gap:2px 6px; flex-wrap:wrap; }
.bulk { flex:none; margin:0 var(--model-pad) 4px; padding:4px 6px; border-radius:12px; background:var(--ui-selected); }
.bulk button,.line-actions button { min-height:30px; padding:5px 10px; border-radius:var(--button-radius); font-weight:500; white-space:nowrap; }
.bulk small { font-size:var(--font-caption); color:var(--fg-dim); }
.bulk button:hover:not(:disabled),.line-actions button:hover:not(:disabled) { background:var(--dialog-surface); }
.remove { color:var(--danger); }
.bulk .cancel { margin-left:auto; }
.bulk .selected { color:var(--action-ink); font-weight:600; }
.chev { padding-left:6px; }
.detail { padding:0 14px 14px 38px; color:var(--fg-dim); font-size:var(--font-caption); line-height:1.6; overflow-wrap:anywhere; }
.detail p { margin:0 0 5px; }
.detail .line-actions { margin-left:-10px; }
.id-label { display:flex; align-items:center; white-space:nowrap; gap:10px; padding:5px 0; }
.edit-id { flex:1; }
.pager { display:flex; align-items:center; gap:4px; min-height:48px; padding:6px var(--model-pad); border-top:1px solid var(--line-soft); color:var(--fg-dim); font-size:var(--font-caption); }
.pager span { margin-right:auto; font-variant-numeric:tabular-nums; white-space:nowrap; }
.pager select { width:auto; min-height:32px; font-size:inherit; padding:3px 6px; }
.pager button { width:32px; height:32px; display:grid; place-items:center; border-radius:50%; color:var(--fg); font:21px/1 system-ui; }
.pager button:hover:not(:disabled) { background:var(--chip-bg); }
.confirm { padding-top:18px; line-height:1.7; overflow-wrap:anywhere; }
.confirm h3 { margin:0 0 8px; font-size:var(--ui-title); font-weight:600; }
.confirm p { color:var(--fg-dim); margin:8px 0; }
.confirm .safe { color:var(--action-ink); }
.confirm details { margin:14px 0 0; padding:11px 14px; border-radius:var(--ui-radius); background:var(--tile-bg); }
.confirm summary { font-weight:500; cursor:pointer; }
.confirm pre { font:inherit; white-space:pre-wrap; margin:8px 0 2px 16px; color:var(--fg-dim); }
.confirm .end-actions { position:sticky; bottom:-14px; margin:16px 0 -14px; padding:12px 0; border-top:1px solid var(--line-soft); background:var(--dialog-surface); }
.confirm .end-actions .warning { margin-right:auto; }
@container library (max-width:785px) {
  .source-name,.src-label { display:none; }
  .mobile-source { display:block; }
  .grid-line { grid-template-columns:36px minmax(0,1fr) 118px 88px var(--model-actions,90px); }
  .mtag { padding-right:5px; }
  .tick { padding-left:10px; }
  .detail { padding-left:36px; }
}
@container library (max-width:547px) {
  .grid-line { grid-template-columns:34px minmax(0,1fr) var(--model-actions,86px); }
  .column-head { grid-template-columns:34px minmax(0,1fr) auto; }
  .column-head .model-heading { grid-column:2; justify-content:space-between; gap:1px; }
  .column-head .status-filter { grid-column:3; }
  .column-head :deep(.model-trigger) { padding-inline:3px; gap:1px; }
  .column-head .model-heading .jump-active { padding-inline:6px; }
  .kind-label,.assigned-label,.icon-label,.assigned.empty { display:none; }
  .mobile-caption { display:inline; }
  .usage,.assigned { padding:0 0 5px; grid-column:2/-1; text-align:left; justify-content:flex-start; }
  .assigned { padding-bottom:9px; }
  .assigned .mobile-caption { color:var(--fg-dim); font-size:inherit; margin-right:3px; }
  .icons { grid-row:1; grid-column:3; }
  .mtag { padding-block:9px 4px; }
  .mtag .mobile-source { font-size:min(13px,var(--font-caption)); }
  .detail { padding-left:14px; }
  .pager { gap:2px; }
  .bulk { gap:0; }
  .bulk button { padding:5px 7px; }
}
@media(hover:none) {
  .icons .more,.icons .icon,.pager button,.pager select,.bulk button,.line-actions button,.model-heading .jump-active { min-height:40px; }
  .icons .icon,.pager button { width:40px; height:40px; }
  .icons { padding-right:0; }
}
@media(max-height:520px) {
  /* 让筛选条件和列表共用一个滚动区，极短窗口也能看到并操作最后一条。 */
  .library { overflow:auto; overscroll-behavior:contain; scroll-padding-block:38px 44px; }
  .library:has(.bulk) { scroll-padding-top:64px; }
  .scroll:not(.confirm) { flex:none; overflow:visible; }
  .bulk { position:sticky; top:0; z-index:3; margin:0; padding:5px var(--model-pad); border-radius:0; background:var(--dialog-surface); }
  .pager { position:sticky; bottom:0; flex:none; z-index:2; min-height:38px; padding-block:2px; background:var(--dialog-surface); }
  .column-head { min-height:31px; }
  .bulk ~ .scroll .column-head { position:static; }
  .model-line>.grid-line { min-height:44px; }
  .mtag { padding-block:5px; }
}
</style>
