<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { useProviderWidth } from './useProviderWidth';
import ModelSelect from '../models/ModelSelect.vue';
import ModelInUse from '../models/ModelInUse.vue';
import ModelResultPage from './ModelResultPage.vue';
import { ICONS } from '../../utils/icons';
import { MODEL_PICKER } from './useModelPicker';
import { buildCatalog, modelFamilies, modelKey, modelProviders, orderModels, searchModels, type ModelChoice } from './modelCatalog';

defineProps<{ compact: boolean }>();
const { state, saving, menu, prefs, toggleStar, pickModel } = inject(MODEL_PICKER)!;
const input = ref<HTMLInputElement>();
const list = ref<HTMLElement>();
const body = ref<HTMLElement>();
const bodyWidth = ref(778);
const measuredWidth = ref(536);
const resize = useProviderWidth(bodyWidth);
const { width: providerWidth, max: maxWidth, dragging } = resize;
let observer: ResizeObserver | undefined;
onMounted(() => {
  if (!list.value || !body.value) return;
  observer = new ResizeObserver(entries => {
    for (const entry of entries) {
      if (entry.target === list.value) measuredWidth.value = entry.contentRect.width;
      else bodyWidth.value = entry.contentRect.width;
    }
  });
  observer.observe(list.value);
  observer.observe(body.value);
});
onBeforeUnmount(() => observer?.disconnect());
const query = ref('');
const scope = ref('all');
const family = ref('');
const cursor = ref(-1);
// 其他标签页切换模型会改变置顶顺序。手动移动过的光标跟随「来源 + 型号」。
let cursorKey = '';
const id = useId();
const batch = 32;
const providers = computed(() => modelProviders(state.value?.groups ?? []));
const rows = computed(() => buildCatalog(providers.value));
const current = computed(() => {
  const c = state.value?.current;
  return c ? modelKey(c.providerId, c.model) : '';
});
const stars = computed(() => new Set(prefs.value.stars));
const recent = computed(() => new Set(prefs.value.recent));
// 仅在收藏页保留打开时的收藏顺序，操作星标时避免条目跳动。
const firstStars = prefs.value.stars;
const matches = computed(() => {
  const text = query.value.trim();
  if (/^(在用(?:模型)?|已分配)$/.test(text)) {
    const exact = rows.value.filter(item => item.model === text);
    return searchModels(exact.length ? exact : rows.value.filter(item => item.key === current.value), '');
  }
  return searchModels(rows.value, text, item => item.key === current.value ? uiText('在用模型 已分配') : undefined);
});
const totals = computed(() => {
  const count = new Map<string, number>();
  const add = (key: string) => count.set(key, (count.get(key) || 0) + 1);
  for (const { item } of matches.value) {
    add('all');
    add('p:' + item.group.id);
    if (stars.value.has(item.key)) add('stars');
    if (recent.value.has(item.key)) add('recent');
  }
  return count;
});
const sections = [
  { key: 'all', get label() { return uiText('全部模型'); }, icon: ICONS.models },
  { key: 'stars', get label() { return uiText('我的收藏'); }, icon: '' },
  { key: 'recent', get label() { return uiText('最近使用'); }, icon: ICONS.history },
];
const provider = computed(() => providers.value.find(p => p.key === scope.value));
function inScope(item: ModelChoice) {
  if (scope.value === 'stars') return stars.value.has(item.key);
  if (scope.value === 'recent') return recent.value.has(item.key);
  return !provider.value || scope.value === 'p:' + item.group.id;
}
const families = computed(() => {
  if (scope.value === 'stars' || scope.value === 'recent') return [];
  const items = rows.value.filter(inScope);
  if (items.length < 18) return [];
  const groups = modelFamilies(items);
  return groups.length > 1 ? groups : [];
});
const familySlots = computed(() => Math.max(1, Math.min(5, Math.floor((measuredWidth.value - 133) / 76))));
const quickFamilies = computed(() => families.value.slice(0, familySlots.value));
const extraFamilies = computed(() => families.value.slice(familySlots.value));
const activeExtra = computed(() => extraFamilies.value.some(f => f.key === family.value));
const familyCounts = computed(() => {
  const counts = new Map<string, number>();
  for (const { item } of matches.value) {
    if (inScope(item)) counts.set(item.family, (counts.get(item.family) ?? 0) + 1);
  }
  return counts;
});
const providerOptions = computed(() => [
  { value: 'all', label: uiText('全部服务商') },
  ...providers.value.map(p => ({ value: p.key, label: p.label, count: totals.value.get(p.key) || 0 })),
]);
const familyOptions = computed(() => [
  { value: '', label: uiText('全部系列') },
  ...extraFamilies.value.map(f => ({ value: f.key, label: f.label, count: familyCounts.value.get(f.key) || 0 })),
]);
const choices = computed(() => {
  const items = matches.value.filter(({ item }) => inScope(item) && (!family.value || item.family === family.value));
  // 首屏显示当前连接。搜索仍尊重匹配度，最近使用保留时间顺序。
  const order = scope.value === 'recent' ? prefs.value.recent
    : scope.value === 'stars' ? [current.value, ...firstStars]
    : !query.value.trim() ? [current.value]
    : items.some(x => x.score <= 0) ? [current.value, ...firstStars, ...prefs.value.recent] : [];
  return orderModels(items, order, scope.value === 'recent' ? 'source' : 'smart');
});
const offsets = computed(() => Array.from({ length: Math.ceil(choices.value.length / batch) }, (_, i) => i * batch));
const isSearch = computed(() => !!query.value.trim());
const hint = computed(() => {
  if (!rows.value.length) return uiText('请先在「模型配置」中添加对话模型');
  if (isSearch.value) return uiText('没有匹配的模型');
  if (scope.value === 'stars') return uiText('点模型旁的星标，即可在这里快速找到它');
  if (scope.value === 'recent') return uiText('最近选择的模型会显示在这里');
  return uiText('当前筛选下没有可用模型');
});
const restrict = computed(() => !!family.value || scope.value !== 'all');
const currentIndex = computed(() => current.value ? choices.value.findIndex(item => item.key === current.value) : -1);
const currentNode = ref<HTMLElement>();
const offscreen = ref(false);
function trackCurrent(node: unknown) {
  currentNode.value = node instanceof HTMLElement ? node : undefined;
}
// 可变行高和按页挂载时，只有在用项离开可视区域才显示定位入口，无需逐次计算滚动距离。
watch([list, currentNode], ([root, target], _, cleanup) => {
  if (!root || !target) {
    offscreen.value = !!root;
    return;
  }
  if (typeof IntersectionObserver === 'undefined') return;
  const observer = new IntersectionObserver(entries => {
    if (target === currentNode.value) offscreen.value = !entries[entries.length - 1].isIntersecting;
  }, { root });
  observer.observe(target);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
const currentHidden = computed(() => !!current.value && (currentIndex.value >= 0 ? offscreen.value :
  (isSearch.value || restrict.value) && rows.value.some(({ key }) => key === current.value)));
async function jumpToCurrent() {
  if (currentIndex.value < 0) {
    query.value = '';
    chooseScope('all');
  }
  if (currentIndex.value < 0) return;
  cursorKey = current.value;
  cursor.value = currentIndex.value;
  await nextTick();
  if (!cursor.value && list.value) list.value.scrollTop = 0;
  const row = currentNode.value;
  row?.scrollIntoView({ block: 'nearest' });
  row?.querySelector<HTMLButtonElement>('.mb-item')?.focus({ preventScroll: true });
}
watch(providers, options => {
  if (scope.value.startsWith('p:') && !options.some(o => o.key === scope.value)) chooseScope('all');
});
watch(families, items => {
  if (family.value && !items.some(f => f.key === family.value)) family.value = '';
});
watch([scope, query, family], () => {
  if (list.value) list.value.scrollTop = 0;
  cursorKey = '';
  cursor.value = isSearch.value ? 0 : -1;
}, { flush: 'sync' });
watch(choices, items => {
  if (cursorKey) {
    const index = items.findIndex(item => item.key === cursorKey);
    if (index < 0) cursorKey = '';
    else if (cursor.value !== index) {
      cursor.value = index;
      void nextTick(() => list.value?.querySelector('.kb')?.scrollIntoView({ block: 'nearest' }));
    }
  }
  if (cursor.value >= items.length) cursor.value = items.length ? 0 : -1;
  if (isSearch.value && items.length && cursor.value === -1) cursor.value = 0;
});
function close() {
  menu.value = '';
}
function focusSearch() {
  if (window.matchMedia('(pointer:fine)').matches) input.value?.focus({ preventScroll: true });
}
function chooseScope(value: string) {
  scope.value = value;
  family.value = '';
  focusSearch();
}
function chooseFamily(value: string) {
  family.value = value;
  focusSearch();
}
function select(item: ModelChoice) {
  if (!saving.value) void pickModel(item.group, item.model);
}
async function onKey(e: KeyboardEvent, index?: number) {
  if (e.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const total = choices.value.length;
  const inGrid = index !== undefined;
  if (!inGrid && e.key === 'Enter') {
    e.preventDefault();
    if (total) select(choices.value[Math.max(cursor.value, 0)]);
    return;
  }
  if (!total || !list.value) return;
  // 搜索框的左右键留给光标。Tab 进入结果后，方向键按屏幕上的行列移动。
  const vertical = ['ArrowUp', 'ArrowDown', 'PageDown', 'PageUp'].includes(e.key);
  if (!vertical && !(inGrid && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key))) return;
  e.preventDefault();
  const el = list.value;
  const star = (e.target as HTMLElement)?.closest('.mc-star');
  const i = index ?? cursor.value;
  const columns = Number(getComputedStyle(el).getPropertyValue('--model-columns')) || 1;
  const step = inGrid ? columns : 1;
  let to = i;
  switch (e.key) {
    case 'Home': to = 0; break;
    case 'End': to = total - 1; break;
    case 'ArrowLeft': to = i - 1; break;
    case 'ArrowRight': to = i + 1; break;
    case 'ArrowDown': to = inGrid ? i + step : (i + 1) % total; break;
    case 'ArrowUp': to = !inGrid && i <= 0 ? total - 1 : i - step; break;
    default: {
      const row = el.querySelector<HTMLElement>('.mc-row.kb') || el.querySelector<HTMLElement>('.mc-row');
      const size = Math.max(1, Math.floor(el.clientHeight / ((row?.offsetHeight || 54) + 4)));
      to = i + (e.key === 'PageUp' ? -1 : 1) * size * columns;
    }
  }
  cursor.value = Math.min(total - 1, Math.max(0, to));
  cursorKey = choices.value[cursor.value].key;
  await nextTick();
  const row = list.value?.querySelector<HTMLElement>('.kb');
  if (inGrid) row?.querySelector<HTMLButtonElement>(star ? '.mc-star' : '.mb-item')?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
</script>

<template>
  <div class="mc" :class="{ compact }">
    <div class="mc-search">
      <span class="mc-icon" v-html="ICONS.search" aria-hidden="true"></span>
      <input ref="input" v-model="query" class="mb-search" type="text" role="combobox"
             aria-label="搜索模型或服务商" aria-autocomplete="list" aria-haspopup="grid" aria-expanded="true"
             :aria-controls="id" :aria-activedescendant="cursor >= 0 && choices[cursor] ? id + '-' + cursor : undefined"
             autocomplete="off" spellcheck="false" placeholder="搜索模型或服务商" @keydown="onKey" />
      <button v-if="query" type="button" class="mb-clear" aria-label="清空搜索" @click="query = ''; input?.focus()">×</button>
      <span class="mc-count" role="status">{{ isSearch ? '匹配 ' : '共 ' }}{{ choices.length }} 个</span>
      <button type="button" class="mc-close" aria-label="关闭模型选择" @click="close">
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div ref="body" class="mc-body" :class="{ resizing: dragging }" :style="{ '--providers-width': providerWidth + 'px' }">
      <nav v-if="!compact" :id="id + '-nav'" class="mc-nav" aria-label="模型筛选">
        <button v-for="s in sections" :key="s.key" type="button" :data-scope="s.key" :aria-label="s.label"
                :aria-pressed="scope === s.key" @click="chooseScope(s.key)">
          <span v-if="s.icon" class="mc-icon" aria-hidden="true" v-html="s.icon"></span>
          <svg v-else class="mc-icon" aria-hidden="true" viewBox="0 0 24 24"><use :href="'#' + id + '-star'" /></svg>
          <span class="mc-nav-name">{{ s.label }}</span>
          <span class="mc-num">{{ totals.get(s.key) || 0 }}</span>
        </button>
        <div class="mc-providers">
          <div class="mc-caption">服务商</div>
          <button v-for="p in providers" :key="p.key" type="button" :data-scope="p.key" :title="p.label"
                  :aria-pressed="scope === p.key" @click="chooseScope(p.key)">
            <span class="mc-nav-name">{{ p.label }}</span>
            <span class="mc-num">{{ totals.get(p.key) || 0 }}</span>
          </button>
        </div>
        <ModelSelect class="mc-narrow-select" label="筛选服务商" compact :class="{ active: provider }"
                     :placeholder="provider ? '' : '服务商'" :model-value="provider?.key || 'all'"
                     :options="providerOptions" @update:model-value="chooseScope" />
      </nav>
      <div v-if="!compact" class="mc-divider" role="separator" tabindex="0" aria-orientation="vertical"
           aria-label="调整服务商栏宽度" :aria-controls="id + '-nav'" title="左右拖动调整栏宽，双击恢复默认。也可用左右方向键调整，按回车恢复。"
           :aria-valuemin="resize.min" :aria-valuemax="maxWidth" :aria-valuenow="providerWidth" :aria-valuetext="providerWidth + ' 像素'"
           @pointerdown.prevent="resize.start" @pointermove="resize.move" @pointerup="resize.finish"
           @pointercancel="resize.cancel" @lostpointercapture="resize.cancel" @dblclick.prevent="resize.reset" @keydown="resize.key"></div>
      <div class="mc-main">
        <div v-if="families.length" class="mc-families" aria-label="模型系列" role="group">
          <button type="button" :aria-pressed="!family" @click="chooseFamily('')">全部系列</button>
          <button v-for="f in quickFamilies" :key="f.key" type="button" :aria-pressed="family === f.key"
                  :title="f.label + ' · ' + (familyCounts.get(f.key) || 0) + ' 个'" @click="chooseFamily(f.key)">{{ f.label }}</button>
          <ModelSelect v-if="extraFamilies.length" label="其他模型系列" compact :model-value="activeExtra ? family : ''"
                       :class="{ active: activeExtra }" :placeholder="activeExtra ? '' : '更多'"
                       :options="familyOptions" @update:model-value="chooseFamily" />
        </div>
        <div :id="id" ref="list" class="mb-list" role="grid" aria-label="可选对话模型" :aria-rowcount="choices.length"
             :aria-busy="saving" :class="{ scoped: provider, single: measuredWidth < 382 }">
          <ModelResultPage v-for="offset in offsets" :key="offset" :count="Math.min(batch, choices.length - offset)"
                           :active="Math.floor(Math.max(cursor, 0) / batch) * batch === offset">
            <div v-for="(item,i) in choices.slice(offset, offset + batch)" :key="item.key" role="row" :aria-rowindex="offset + i + 1" @keydown="onKey($event, offset + i)"
                 :ref="item.key === current ? trackCurrent : undefined" class="mc-row" :class="{ on: item.key === current, kb: offset + i === cursor }">
              <div :id="id + '-' + (offset + i)" class="mc-cell" role="gridcell" :aria-selected="item.key === current">
                <button type="button" class="mb-item" :disabled="saving" :tabindex="offset + i === Math.max(cursor,0) ? 0 : -1"
                        :aria-pressed="item.key === current" :title="item.model + ' · ' + item.source"
                        :aria-label="item.key === current ? $ui('{0}，{1}，在用模型', [item.model, item.source]) : $ui('{0}，{1}', [item.model, item.source])"
                        @click="select(item)">
                  <span class="mc-name">
                    <bdi class="mb-item-name">{{ item.model }}</bdi>
                    <ModelInUse v-if="item.key === current" />
                  </span>
                  <span v-if="!provider" class="mc-source">{{ item.source }}</span>
                </button>
              </div>
              <div role="gridcell" class="mc-mark">
                <button type="button" class="mc-star" :tabindex="offset + i === Math.max(cursor,0) ? 0 : -1"
                        :aria-pressed="stars.has(item.key)"
                        :aria-label="stars.has(item.key) ? $ui('取消收藏 {0}，{1}', [item.model, item.source]) : $ui('收藏 {0}，{1}', [item.model, item.source])"
                        :title="stars.has(item.key) ? '取消收藏' : '收藏模型'" @click="toggleStar(item.key)">
                  <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17"><use :href="'#' + id + '-star'" /></svg>
                </button>
              </div>
            </div>
          </ModelResultPage>
        </div>
        <div v-if="!choices.length" class="mc-empty" role="status">
          <span>{{ hint }}</span>
          <button v-if="restrict" type="button" @click="chooseScope('all')">{{ isSearch ? '在全部模型中搜索' : '查看全部模型' }}</button>
        </div>
      </div>
    </div>
    <footer class="mc-foot" :class="{ important: currentHidden || state?.blockedChat }">
      <span v-if="state?.blockedChat">原型号已下线，请选择新的对话模型</span>
      <button v-else-if="currentHidden" type="button" class="mc-current" @click="jumpToCurrent"
              :title="currentIndex < 0 ? '清除搜索和筛选，回到当前对话模型' : '回到当前对话模型'">定位在用模型</button>
      <span v-else>选择后设为当前角色的默认模型</span>
      <span class="mc-help" aria-hidden="true">↑ ↓ 移动 <span>↵ 选择</span> Esc 关闭</span>
    </footer>
    <svg width="0" height="0" aria-hidden="true" class="mc-symbol">
      <defs><path :id="id + '-star'" d="m12 3 2.85 5.92 6.52.88-4.76 4.56 1.15 6.47L12 17.7l-5.76 3.13 1.15-6.47L2.63 9.8l6.52-.88L12 3Z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" /></defs>
    </svg>
  </div>
</template>

<style scoped>
.mc {
  --tint: var(--chip-bg);
  --selected: color-mix(in srgb, var(--primary-fill) 12%, var(--dialog-surface));
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  line-height: 1.45;
  container-type: inline-size;
}
.mc button {
  border: 0; color: inherit; background: transparent; cursor: pointer;
  min-width: 0; padding: 0; font: inherit; border-radius: 8px;
}
.mc button:focus-visible { outline: 2px solid var(--primary-fill); outline-offset: -2px; }
.mc-nav button[aria-pressed="true"]:focus-visible { outline-color: var(--accent-soft); }
.mc button:disabled { cursor: progress; }
.mc button:hover { background: var(--tint); }
.mc-icon, .mc-icon :deep(svg), .mc-star svg { display: block; flex: none; width: 17px; height: 17px; fill: none; }
.mc-symbol { position: absolute; pointer-events: none; }
.mc-search {
  display: flex; align-items: center; flex: none; gap: 11px;
  color: var(--fg-dim); padding: 0 18px; min-height: 54px;
  border-bottom: 1px solid var(--line-soft);
}
.mc-search .mc-icon, .mc-search .mc-icon :deep(svg) { width: 19px; height: 19px; }
.mb-search {
  min-width: 0; flex: 1; padding: 0; height: 44px; border: none; outline: none;
  font-size: max(14px, var(--font-control)); background: transparent; color: var(--fg);
}
.mb-search::placeholder { color: var(--fg-faint); }
.mc .mb-clear { flex: none; font-size: 19px; width: 28px; height: 28px; border-radius: 50%; color: var(--fg-dim); }
.mc .mc-close { display: none; order: -1; color: var(--fg-dim); background: var(--chip-bg); width: 30px; height: 30px; border-radius: 50%; flex: none; place-items: center; }
.mc .mc-close:hover { background: var(--chip-hover); }
.mc-count { flex: none; font-size: var(--font-caption); color: var(--fg-faint); font-variant-numeric: tabular-nums; }
.mc-body { min-height: 0; flex: 1 1 auto; display: flex; }
.mc-nav, .mb-list { overflow-y: auto; overscroll-behavior: contain; }
.mc-nav {
  flex: 0 0 var(--providers-width); min-width: 0; padding: 12px 9px;
  background: var(--rail-bg);
}
.mc-nav button {
  display: flex; align-items: center; gap: 7px; padding: 5px 9px;
  min-height: 32px; width: 100%; text-align: left; font-size: var(--font-control);
}
.mc-nav button + button { margin-top: 2px; }
.mc-nav button[aria-pressed="true"] { color: #fff; background: var(--primary-fill); }
.mc-nav-name, .mc-source, .mb-item-name, .mc-families button {
  min-width: 0; white-space: normal; overflow-wrap: anywhere; line-height: 1.45;
}
.mc-nav-name { flex: 1; font-weight: 460; }
.mc-nav-name, .mc-source { word-break: keep-all; text-wrap: pretty; }
.mc-body.resizing { cursor: col-resize; user-select: none; }
.mc-divider {
  position: relative; flex: 0 0 12px; touch-action: none; cursor: col-resize; outline: none;
  background: linear-gradient(to right, var(--rail-bg) 50%, transparent 50%); /* 左半边接着服务商栏的底色 */
}
.mc-divider::before, .mc-divider::after {
  content: ''; position: absolute; top: 0; bottom: 0; left: 50%; width: 1px; background: var(--line-soft);
}
.mc-divider::after {
  width: 3px; height: 34px; margin: auto 0 auto -1px; border-radius: 4px;
  background: color-mix(in srgb, var(--fg-dim) 45%, var(--dialog-surface));
}
.mc-divider:is(:hover,:focus-visible)::before, .mc-divider:is(:hover,:focus-visible)::after,
.resizing .mc-divider::before, .resizing .mc-divider::after { background: var(--accent); }
.mc-divider:focus-visible { outline: 2px solid transparent; outline-offset: -2px; }
.mc-divider:focus-visible::after { box-shadow: 0 0 0 4px var(--selected); }
.mc-nav button[aria-pressed=true] .mc-nav-name { font-weight: 600; }
.mc-num { flex: none; text-align: right; color: var(--fg-dim); font-size: var(--font-caption); font-variant-numeric: tabular-nums; }
.mc-nav button[aria-pressed="true"] .mc-num { color: inherit; }
.mc-caption { font-size: var(--font-caption); font-weight: 600; color: var(--fg-faint); padding: 13px 10px 5px; }
.mc-providers { border-top: 1px solid var(--line-soft); margin-top: 12px; }
.mc-narrow-select { display: none; }
.mc-main { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; position: relative; }
.mc-families {
  display: flex; flex: none; flex-wrap: wrap; align-items: center;
  gap: 4px; padding: 11px 14px 10px; border-bottom: 1px solid var(--line-soft);
}
.mc-families button, .mc-families .model-select { font-size: var(--font-caption); color: var(--fg-dim); max-width: 100%; }
.mc-families button { padding: 4px 10px; border-radius: 14px; }
.mc-families button[aria-pressed="true"] { color: var(--action-ink); background: var(--selected); font-weight: 600; }
.mc-families button:first-child { flex: none; }
.mb-list {
  display: grid; gap: 3px 8px; margin-block: 12px; padding-inline: 12px; min-height: 0;
  --model-columns: 2; --model-step: 54px;
  grid-template-columns: repeat(var(--model-columns), minmax(0, 1fr)); align-content: start;
  scroll-padding-block: 9px;
}
.mb-list.scoped { --model-step: 45px; }
.mc-row { display: flex; align-items: center; min-width: 0; color: var(--fg); border-radius: 8px; }
.mc-row.on { background: var(--model-active-bg); }
.mc-row:hover { background: var(--tint); }
/* 蓝底白字的那行就是按回车会选中的。鼠标指着的只变灰，免得同时有两行蓝的分不清。 */
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.mc-row.kb { color: #fff; background: var(--primary-fill); outline: 2px solid transparent; outline-offset: -2px; }
.mc-cell { min-width: 0; flex: 1; align-self: stretch; }
.mc .mb-item {
  width: 100%; height: 100%; min-height: 42px; display: flex; flex-direction: column;
  justify-content: center; text-align: left; align-items: stretch; padding: 6px 0 6px 11px; gap: 1px;
}
.mc .mb-item:hover { background: transparent; }
.mc-name { display: flex; flex-wrap: wrap; gap: 4px 7px; align-items: center; min-width: 0; }
.mb-item-name { font-weight: 500; font-size: var(--font-control); overflow-wrap: anywhere; line-height: 1.4; }
.mc-row.on .mb-item-name { font-weight: 600; }
.mc-source { font-size: var(--font-caption); color: var(--fg-dim); }
.mc-row.kb .mc-source { color: inherit; }
.mc-mark { flex: none; padding-right: 4px; }
.mc .mc-star { height: 32px; width: 32px; display: grid; place-content: center; color: var(--fg-faint); }
.mc .mc-star[aria-pressed="true"] { color: var(--accent); }
.mc .mc-star[aria-pressed="true"] svg { fill: currentColor; }
.mc .mc-star:hover { color: var(--accent); background: var(--chip-bg); }
.mc .mc-row.kb .mc-star { color: #fff; }
.mc .mc-row.kb .mc-star:hover { background: color-mix(in srgb, currentColor 20%, transparent); }
.mc .mc-row.kb button:focus-visible { outline-color: currentColor; }
.mc-empty { display: grid; gap: 9px; justify-items: center; text-align: center; color: var(--fg-dim); margin: auto; padding: 15px; }
.mc .mc-empty button { background: var(--chip-bg); min-height: 32px; padding: 5px 14px; border-radius: var(--button-radius); font-weight: 500; }
.mc .mc-empty button:hover { background: var(--chip-hover); }
.mc-foot {
  display: flex; gap: 8px; flex: none; justify-content: space-between;
  align-items:center; min-height:42px; border-top: 1px solid var(--line-soft); padding: 6px 18px; color: var(--fg-faint); font-size: var(--font-caption);
}
.mc-foot .mc-current { color:var(--ok); background:var(--model-active-bg); font:inherit; font-weight:500; padding:3px 10px; border-radius:var(--button-radius); }
.mc-foot .mc-current:hover { background:color-mix(in srgb, var(--ok) 14%, var(--dialog-surface)); }
.mc-help { display: flex; gap: 16px; }
.compact .mc-help { display: none; }
.compact .mb-list, .mb-list.single { --model-columns: 1; }
@media (hover: none) {
  .mc .mc-star, .mc .mc-close, .mc .mb-clear { width: 40px; height: 40px; }
  .mc-nav button, .mc .mc-empty button { min-height: 40px; }
}
@media (hover: hover) and (pointer: fine) {
  .mc-row:not(:hover, :focus-within, .kb, .on) .mc-star[aria-pressed="false"] { opacity: 0; }
}
@container (max-width: 630px) {
  .mc-nav { padding: 9px 7px; }
  .mc-nav button { gap: 6px; padding: 7px; }
  .mc-families { gap: 2px; padding: 8px; }
  .mc-families button { padding-inline: 7px; }
  .mb-list { margin-block: 7px; padding-inline: 8px; gap: 3px 5px; }
}
@container (max-width: 545px) {
  .mc-search { min-height: 46px; padding-inline: 12px; gap: 7px; }
  .mb-search { font-size: 16px; }
  .mc-body { flex-direction: column; }
  .mc-divider { display: none; }
  .mc .mc-close { display: grid; }
  .mc-main { min-height: 0; }
  .mc-nav { display: flex; flex-wrap: wrap; max-height: 38%; align-items: center; gap: 4px; flex-basis: auto; flex-shrink: 0; padding: 7px 10px; border-right: 0; }
  .mc-nav button { min-height: 32px; width: auto; justify-content: center; padding: 0 8px; font-size: 13px; flex: none; }
  .mc-nav button + button { margin-top: 0; }
  .mc-nav .mc-icon, .mc-num, .mc-help, .mc-providers { display: none; }
  .mc-nav .mc-narrow-select { display: block; margin-left: auto; font-size: 13px; }
  .mc-nav .mc-narrow-select.active { flex: 1 0 140px; }
  .mc-foot { padding: 8px 13px; }
}
@container (max-width: 430px) {
  .mb-list { --model-columns: 1; }
  .mc-nav { gap: 1px; padding: 6px; }
  .mc-nav button { padding: 0 6px; }
  .mc-families { padding-block: 5px; }
  .mc-families button { max-width: 90px; }
  .mc-count { font-size: 12px; }
  .mc .mb-item { padding-block: 7px; }
}
@container (max-width: 310px) {
  .mc-count { display: none; }
  .mc-nav button { padding: 0 4px; font-size: 12px; }
}
@media (max-height: 550px) {
  .mc-foot:not(.important), .mc-help { display: none; }
  .mc-foot.important { padding: 3px 12px; align-items: center; min-height: 35px; }
  .mc .mc-close { display: grid; }
  .mc-search { min-height: 40px; }
  .mb-search { height: 38px; }
}
</style>
