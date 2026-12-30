<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { computed, nextTick, ref, useId, watch } from 'vue';
import { compact } from '../chat/modelCatalog'; // 和下面的参数 compact 同名，模板里要写 props.compact，否则取到的是这个函数，所有下拉都会变成紧凑样式

// 原生 select 会把自定义名称截断。保留组合框键盘操作，让选项和已选项都能自然换行。
type Option = { value: string; label: string; count?: number; sub?: boolean };
const props = defineProps<{
  label: string; modelValue: string; options: Option[]; disabled?: boolean;
  placeholder?: string; compact?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const id = useId();
const root = ref<HTMLElement>();
const button = ref<HTMLButtonElement>();
const list = ref<HTMLElement>();
const search = ref<HTMLInputElement>();
const term = ref('');
const searchable = computed(() => props.options.length > 8 || !!term.value);
const searchLabel = computed(() => uiText('搜索') + props.label.replace(/^(筛选|选择|其他)/, ''));
const options = computed(() => {
  const words = term.value.trim().split(/\s+/).filter(Boolean).map(t => compact(t) || t);
  if (!words.length) return props.options;
  return props.options.filter(option => {
    const name = compact(option.label);
    return words.every(t => name.includes(t) || option.label.includes(t));
  });
});
const open = ref(false);
const active = ref(0);
const selected = computed(() => props.options.find(o => o.value === props.modelValue));
const name = computed(() => props.placeholder || selected.value?.label || props.label);

function place() {
  if (!button.value || !list.value) return;
  const rect = button.value.getBoundingClientRect();
  if (!rect.width) { open.value = false; return; }
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
  const w = viewport?.width ?? window.innerWidth, h = viewport?.height ?? window.innerHeight;
  const zoom = button.value.currentCSSZoom || 1;
  const px = (n: number) => n / zoom + 'px';
  const panel = button.value.closest('.model-ui,.mc')?.getBoundingClientRect();
  const limit = Math.min(w, panel?.width ?? w) - 20;
  const short = props.compact && props.options.every(o => o.label.length <= 6);
  const width = Math.min(limit, Math.max((short ? 210 : 310) * zoom, rect.width));
  const edge = Math.min(left + w, panel?.right ?? Infinity) - 10;
  const x = rect.left + width > edge ? Math.min(edge, rect.right) - width : rect.left;
  const below = top + h - rect.bottom - 14, above = rect.top - top - 14;
  const up = below < Math.min(260, props.options.length * 40) * zoom && above > below;
  const height = Math.min(352 * zoom, Math.max(92 * zoom, up ? above : below), h - 20);
  Object.assign(list.value.style, {
    left: px(Math.max(left + 10, panel ? panel.left + 10 : 0, x)),
    top: up ? 'auto' : px(Math.min(rect.bottom + 5, top + h - height - 10)),
    bottom: up ? px(Math.min(window.innerHeight - rect.top + 5, window.innerHeight - top - height - 10)) : 'auto',
    width: px(width), maxHeight: px(height),
  });
}
function reveal() {
  const el = list.value?.querySelector<HTMLElement>('.model-option.current');
  el?.scrollIntoView({ block: 'nearest' });
}
function outside(e: Event) {
  if (e.target instanceof Node && !root.value?.contains(e.target)) open.value = false;
}
watch([term, options], ([text, items], [prior, previous]) => {
  if (!open.value) return;
  if (text !== prior) {
    active.value = 0;
    if (list.value) list.value.scrollTop = 0;
    return;
  }
  const old = previous[active.value]?.value;
  active.value = Math.max(0, items.findIndex(option => option.value === old));
  void nextTick(reveal);
});
watch(open, (value, _, cleanup) => {
  if (!value || !list.value) return;
  active.value = Math.max(0, props.options.indexOf(selected.value!));
  place();
  list.value.showPopover?.();
  void nextTick(() => {
    if (!open.value) return;
    if (window.matchMedia('(pointer:fine)').matches) search.value?.focus({ preventScroll: true });
    reveal();
  });
  const viewport = window.visualViewport;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside, true);
  const scroll = (e: Event) => {
    if (e.target instanceof Node && !list.value?.contains(e.target)) place();
  };
  window.addEventListener('scroll', scroll, true);
  window.addEventListener('resize', place);
  viewport?.addEventListener('resize', place);
  viewport?.addEventListener('scroll', place);
  cleanup(() => {
    term.value = '';
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside, true);
    window.removeEventListener('scroll', scroll, true);
    window.removeEventListener('resize', place);
    viewport?.removeEventListener('resize', place);
    viewport?.removeEventListener('scroll', place);
  });
}, { flush: 'post' });
watch(() => props.disabled, value => { if (value) open.value = false; });
function pick(option: Option) {
  open.value = false;
  button.value?.focus({ preventScroll: true });
  emit('update:modelValue', option.value);
}
function key(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey) return;
  const typing = e.target === search.value;
  if (e.key === 'Tab') { open.value = false; return; }
  if (e.key === 'Escape' && open.value) {
    if (term.value) term.value = '';
    else {
      open.value = false;
      button.value?.focus({ preventScroll: true });
    }
  } else if ((e.key === 'Enter' || (!typing && e.key === ' ')) && open.value) {
    if (options.value[active.value]) pick(options.value[active.value]);
  } else if (['ArrowDown','ArrowUp'].includes(e.key) || (!typing && ['Home','End'].includes(e.key))) {
    if (!open.value) open.value = true;
    else {
      const last = Math.max(0, options.value.length - 1);
      if (e.key === 'Home') active.value = 0;
      else if (e.key === 'End') active.value = last;
      else active.value = Math.max(0, Math.min(last, active.value + (e.key === 'ArrowDown' ? 1 : -1)));
      reveal();
    }
  } else return;
  e.preventDefault();
  e.stopPropagation();
}
</script>

<template>
  <span ref="root" class="model-select" :class="{ compact: props.compact, open }">
    <button ref="button" type="button" class="model-trigger" role="combobox" :aria-label="label"
            aria-haspopup="listbox" :aria-expanded="open" :aria-controls="open ? id : undefined"
            :aria-activedescendant="open && options.length ? id + '-' + active : undefined" :disabled="disabled || !props.options.length"
            @click="open = !open" @keydown="key">
      <span class="value">{{ name }}</span>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <span v-if="open" ref="list" popover="manual" class="model-options" :class="{ searchable }">
      <span v-if="searchable" class="option-search">
        <input ref="search" v-model="term" type="search" autocomplete="off" :placeholder="searchLabel"
          :aria-label="searchLabel" role="combobox" aria-expanded="true" aria-autocomplete="list" :aria-controls="id" :aria-activedescendant="options.length ? id + '-' + active : undefined"
          @keydown="key" />
      </span>
      <span :id="id" role="listbox" :aria-label="label" @mousedown.prevent>
        <span v-for="(o, i) in options" :id="id + '-' + i" :key="o.value" class="model-option" role="option"
              :class="{ current: i === active, sub: o.sub }" :data-value="o.value" :aria-selected="o.value === modelValue"
              @pointermove="active = i" @click="pick(o)">
          <span>{{ o.label }}</span><small v-if="o.count != null">{{ o.count }}</small>
        </span>
      </span>
      <span v-if="!options.length" class="no-options" role="status">没有匹配的选项</span>
    </span>
  </span>
</template>

<style scoped>
.model-select { min-width:0; max-width:100%; font:inherit; color:var(--fg); }
.model-select .model-trigger {
  box-sizing:border-box; display:flex; align-items:center; gap:6px; width:100%; min-height:34px;
  padding:5px 10px 5px 12px; border-radius:var(--control-radius); border:0;
  font:inherit; line-height:1.45; color:inherit; text-align:left; background:var(--chip-bg); cursor:pointer;
}
.model-select .model-trigger:enabled:hover,.model-select.open .model-trigger { background:var(--chip-hover); }
.model-select .model-trigger:disabled { cursor:default; opacity:.55; }
.model-select.compact .model-trigger { padding:4px 8px; min-height:30px; background:transparent; }
.model-select.compact .model-trigger:enabled:hover,.model-select.compact.open .model-trigger { background:var(--chip-bg); }
.model-select.active .model-trigger { color:var(--action-ink); font-weight:600; }
.model-trigger svg,.model-option small { flex:none; color:var(--fg-dim); }
.model-trigger .value,.model-option > span { flex:1; min-width:0; overflow-wrap:anywhere; white-space:normal; word-break:keep-all; text-wrap:pretty; }
.model-options {
  position:fixed; inset:auto; box-sizing:border-box; margin:0; padding:6px; overflow:auto; overscroll-behavior:contain;
  z-index:1010; color:var(--fg); background:var(--material); border:0; border-radius:var(--menu-radius);
  -webkit-backdrop-filter:var(--material-blur); backdrop-filter:var(--material-blur);
  box-shadow:var(--menu-shadow); font-size:var(--font-control); font-weight:450; line-height:1.45;
}
.model-options.searchable { scroll-padding-block-start:50px; }
/* 搜索框钉在顶上，底下的条目会从它背后滚过去，要用不透的底色盖住。 */
.option-search { display:block; position:sticky; top:-6px; z-index:1; margin:-6px -6px 0; padding:7px 7px 6px; background:var(--submenu-mask); }
.option-search input[type=search] {
  display:block; box-sizing:border-box; width:100%; height:32px; min-height:32px; min-width:0; font:inherit; color:var(--fg);
  border:1px solid transparent; border-radius:var(--button-radius); padding:4px 12px; background:var(--chip-bg);
}
.option-search input[type=search]:focus { background:var(--input-bg); border-color:color-mix(in srgb,var(--primary-fill) 70%,transparent); outline:0; }
.no-options { display:block; text-align:center; padding:10px; color:var(--fg-dim); }
.model-option { position:relative; display:flex; text-align:left; gap:10px; align-items:center; min-height:30px; padding:5px 10px 5px 27px; border-radius:7px; cursor:pointer; }
/* 当前选中的那项前面打勾，和系统下拉菜单一样。 */
.model-option[aria-selected=true] { font-weight:600; }
.model-option[aria-selected=true]::before {
  content:''; position:absolute; left:11px; top:calc(50% - 7px); width:5px; height:9px;
  border:solid currentColor; border-width:0 1.8px 1.8px 0; transform:rotate(42deg);
}
.model-option.sub { padding-left:44px; }
.model-option.sub > span { position:relative; }
.model-option.sub > span::before { content:''; position:absolute; left:-13px; top:50%; width:5px; height:1px; background:currentColor; }
.model-option.current,.model-option.current small { color:#fff; background:var(--primary-fill); }
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.model-option.current { outline:2px solid transparent; outline-offset:-2px; }
.model-option small { font-size:var(--font-caption); font-variant-numeric:tabular-nums; }
@media (hover:none) {
  .model-select .model-trigger,.model-select.compact .model-trigger { min-height:40px; }
  .model-option { min-height:44px; }
  .option-search input[type=search] { height:40px; font-size:16px; }
  .model-options.searchable { scroll-padding-block-start:58px; }
}
</style>
