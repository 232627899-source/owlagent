<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { MODEL_PICKER } from './useModelPicker';
import { modelProviders } from './modelCatalog';
import ModelCatalog from './ModelCatalog.vue';
import { useAppStore } from '../../stores/app';
import { ICONS } from '../../utils/icons';

const app = useAppStore();
const { state, loading, saving, err, menu, level, toggle, pickLevel } = inject(MODEL_PICKER)!;

const rootEl = ref<HTMLElement | null>(null);
const popupEl = ref<HTMLElement | null>(null);
const currentModel = computed(() => state.value?.current?.model || '');
const currentProvider = computed(() => {
  const value = state.value;
  const current = value?.current;
  if (!current) return '';
  return modelProviders(value.groups).find(p => p.group.id === current.providerId)?.label ?? current.providerName;
});
// 同名型号切换时也能直接确认下一次对话使用的通道，触屏上无需悬停。
const distinguishSource = computed(() => {
  if (loading.value || saving.value || !currentProvider.value) return false;
  const current = state.value?.current;
  return current && state.value?.groups.some(g => g.id !== current.providerId && g.models.includes(current.model));
});
const levels = computed(() => state.value?.reasoning.levels || []);
const kind = computed(() => state.value?.reasoning.kind || 'none');
// 档位来自服务端固定枚举。「高」在这里指推理强度，不能套用画布尺寸的 Height。
function reasoningLabel(label: string) {
  if (app.locale === 'en' && label === '高') return 'High';
  if (app.locale === 'en' && label === '自动') return 'Auto';
  return uiText(label);
}
const modelLabel = computed(() => saving.value ? uiText('保存中…') : loading.value ? uiText('读取中…') : !state.value ? uiText('重新加载') : currentModel.value || (state.value.blockedChat ? uiText('请重新选择') : uiText('未配置模型')));
const levelLabel = computed(() => {
  if (!levels.value.length) return kind.value === 'fixed' ? uiText('固定') : uiText('默认'); // 始终思考的型号：没有可调档，但别让它看起来像「默认档」
  return reasoningLabel(levels.value.find((l) => l.key === level.value)?.label || '默认');
});
const compact = computed(() => {
  const groups = state.value?.groups || [];
  return groups.length <= 1 && (groups[0]?.models.length || 0) <= 8;
});

const reasonNote = computed(() => {
  const r = state.value?.reasoning;
  if (r?.note) return uiText(r.note);
  return levels.value.length ? uiText('选择当前角色使用的推理强度。') : uiText('当前模型不支持调整推理强度。');
});

// 菜单挂到 body，避开首屏滚动区的裁剪。软键盘弹出时按可见视口重新选方向、限制高度。
watch(menu, (m, _, onCleanup) => {
  const popup = popupEl.value;
  const anchor = rootEl.value?.querySelector('.mb-chip.open');
  if (!m || !popup || !anchor) return;
  const viewport = window.visualViewport;
  const position = (e?: Event) => {
    if (e?.target instanceof Node && popup.contains(e.target)) return;
    const rect = anchor.getBoundingClientRect();
    // DOMRect 是视口坐标，弹窗的内联样式使用缩放前的 CSS 像素。
    const zoom = popup.currentCSSZoom || 1;
    const px = (n: number) => n / zoom + 'px';
    const left = (viewport?.offsetLeft ?? 0) + 12;
    const top = (viewport?.offsetTop ?? 0) + 12;
    const width = (viewport?.width ?? document.documentElement.clientWidth) - 24;
    const bottom = top + (viewport?.height ?? window.innerHeight) - 24;
    const above = Math.min(rect.top - 8, bottom);
    const below = Math.max(rect.bottom + 8, top);
    const down = above - top < Math.min((m === 'model' ? 440 : 320) * zoom, bottom - below);
    const space = down ? bottom - below : above - top;
    const overlay = space < (m === 'model' ? 300 : 108) * zoom;
    const style = popup.style;
    style.maxWidth = px(width);
    style.left = px(Math.max(left, Math.min(rect.right, left + width) - popup.getBoundingClientRect().width));
    style.top = px(overlay ? top : down ? below : above);
    style.maxHeight = px(overlay ? bottom - top : space);
    style.transform = down || overlay ? '' : 'translateY(-100%)';
  };
  position();
  const search = popup.querySelector<HTMLInputElement>('.mb-search');
  const focusTarget = search || popup.querySelector<HTMLElement>('.mb-item.on') || popup.querySelector<HTMLElement>('.mb-item');
  // 触屏用户先浏览，点搜索框后再唤起软键盘。
  if (!search || window.matchMedia('(pointer:fine)').matches) focusTarget?.focus({ preventScroll: true });
  const observer = new ResizeObserver(() => position());
  observer.observe(anchor);
  observer.observe(popup);
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, true);
  viewport?.addEventListener('resize', position);
  viewport?.addEventListener('scroll', position);
  onCleanup(() => {
    observer.disconnect();
    window.removeEventListener('resize', position);
    window.removeEventListener('scroll', position, true);
    viewport?.removeEventListener('resize', position);
    viewport?.removeEventListener('scroll', position);
  });
}, { flush: 'post' });

function onDocPointerDown(e: PointerEvent) {
  if (!menu.value) return;
  const el = rootEl.value;
  if (el && e.target instanceof Node && !el.contains(e.target) && !popupEl.value?.contains(e.target)) menu.value = '';
}
function onDocKeydown(e: KeyboardEvent) {
  if (menu.value && e.key === 'Tab' && popupEl.value) {
    const targets = Array.from(popupEl.value.querySelectorAll<HTMLElement>('button:enabled,input,select,[role="separator"]'))
      .filter(el => el.tabIndex >= 0 && el.getClientRects().length);
    const i = targets.indexOf(document.activeElement as HTMLElement);
    if (targets.length && (i < 0 || (e.shiftKey ? i === 0 : i === targets.length - 1))) {
      e.preventDefault();
      targets[e.shiftKey ? targets.length - 1 : 0].focus();
    }
    return;
  }
  if (e.key !== 'Escape' || !menu.value || e.isComposing || e.keyCode === 229) return;
  if (popupEl.value?.querySelector('.mc-body.resizing,.model-select.open')) return;
  rootEl.value?.querySelector<HTMLButtonElement>('.mb-chip.open')?.focus({ preventScroll: true });
  menu.value = '';
  e.stopPropagation(); // 只吃掉这一下 Esc：别让浮层关掉的同时又触发别的 Esc 层
}
onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKeydown, true);
});
onBeforeUnmount(() => {
  menu.value = '';
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  document.removeEventListener('keydown', onDocKeydown, true);
});
</script>

<template>
  <div ref="rootEl" class="mb-bar">
    <!-- 模型：显示的就是这一轮真会用的那个（与后端拼链同一口径） -->
    <button
      class="mb-chip"
      :class="{ open: menu === 'model' }"
      type="button"
      data-testid="model-chip"
      :disabled="loading || saving"
      :title="!state ? modelLabel : currentProvider ? `当前对话模型：${currentProvider} · ${currentModel}` : state.blockedChat?.reason || '还没配置模型'"
      :aria-label="'模型 ' + modelLabel + (distinguishSource ? '，' + currentProvider : '')"
      :aria-expanded="menu === 'model'"
      @click="toggle('model')"
    >
      <span v-if="!distinguishSource" class="mb-k">模型</span>
      <span class="mb-choice">
        <span class="mb-v" :class="{ 'mb-long-id': modelLabel.length > 32 }">{{ modelLabel }}</span>
        <span v-if="distinguishSource" class="mb-provider" :class="{ 'mb-long-id': currentProvider.length > 24 }">{{ currentProvider }}</span>
      </span>
      <svg class="mb-arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <!-- 推理强度：档位表跟着当前模型所在通道走；不支持就如实说明 -->
    <button
      class="mb-chip"
      :class="{ open: menu === 'reasoning' }"
      type="button"
      data-testid="reasoning-chip"
      :disabled="!state || loading || saving"
      :title="levels.length ? '当前推理档：' + levelLabel : reasonNote"
      :aria-label="'推理 ' + levelLabel"
      :aria-expanded="menu === 'reasoning'"
      @click="toggle('reasoning')"
    >
      <span class="mb-k">推理</span>
      <span class="mb-v">{{ levelLabel }}</span>
      <svg class="mb-arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <span v-if="err && !menu" class="mb-err" role="alert">{{ err }}</span>

    <Teleport to="body">
      <div v-if="menu" ref="popupEl" class="mb-pop" :class="{ 'mb-pop-narrow': menu === 'reasoning', 'mb-compact': compact && menu === 'model' }"
           role="dialog" :aria-label="menu === 'model' ? '对话模型' : '推理强度'"
           :data-testid="menu + '-menu'">
        <span v-if="err" class="mb-err" role="alert">{{ err }}</span>
        <ModelCatalog v-if="menu === 'model'" :compact="compact" />
        <template v-else>
          <div class="mb-head">
            <span class="mb-title">推理强度</span>
          </div>
          <div class="mb-note">{{ reasonNote }}</div>
          <button
            v-for="l in levels"
            :key="l.key"
            class="mb-item mb-item-tall"
            :class="{ on: l.key === level }"
            :aria-pressed="l.key === level"
            type="button"
            @click="pickLevel(l.key)"
          >
            <span class="mb-item-col">
              <span class="mb-item-name">{{ reasoningLabel(l.label) }}</span>
              <span class="mb-item-hint">{{ $ui(l.hint) }}</span>
            </span>
            <span v-if="l.key === level" class="mb-tick">✓</span>
          </button>
          <!-- 极简模式会把本轮压到最低档：如实说明，别让用户以为选了 Max 却没生效 -->
          <div v-if="app.minimalMode && levels.length" class="mb-warn"><span class="mb-warn-ic" aria-hidden="true" v-html="ICONS.skill"></span>极简模式开着：本轮会压到最低档；关掉极简即按你选的档。</div>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.mb-bar {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
}
.mb-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 34px;
  min-width: 0;
  max-width: 260px;
  padding: 5px 9px 5px 12px;
  border: none;
  border-radius: 17px; /* 单行时是胶囊，长型号换成几行时仍是圆角方块 */
  background: var(--chip-bg);
  color: var(--fg);
  font: inherit;
  font-size: var(--font-caption);
  line-height: 1.3;
  cursor: pointer;
  transition: background-color 140ms, color 140ms;
}
/* 第二枚按钮由档位文字决定宽度。按整栏的百分比限宽会在短模型名旁把「默认」拆成两行。 */
.mb-chip + .mb-chip { flex: none; max-width: 184px; }
.mb-chip.open, .mb-chip:enabled:hover { background-color: var(--chip-hover); }
.mb-chip:disabled { cursor: default; opacity: 0.75; }
.mb-k, .mb-arrow { flex: none; color: var(--fg-dim); }
.mb-choice {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  text-align: left;
}
.mb-provider {
  font-size: var(--font-xs, 12px);
  color: var(--fg-dim);
  line-height: 1.3;
  white-space: normal;
  overflow-wrap: anywhere;
}
.mb-provider.mb-long-id { max-block-size: 2.6em; }
.mb-v {
  min-width: 0;
  overflow-wrap: anywhere;
  text-align: left;
  white-space: normal;
  font-weight: 500;
}
/* 常规型号和推理档不设滚动容器。超长 ID 换行后仍可滚动读全，给输入和发送留出位置。 */
.mb-long-id {
  max-block-size: 6lh;
  overflow-y: auto;
  scrollbar-width: none;
}
.mb-long-id::-webkit-scrollbar { display: none; }
@media (max-height: 480px) {
  .mb-long-id { max-block-size: 4lh; }
}
@media (max-height: 360px) {
  .mb-long-id { max-block-size: 3lh; }
}
.mb-chip.open .mb-arrow { transform: rotate(180deg); }
.mb-chip.open :is(.mb-k, .mb-arrow) { color: inherit; }
.mb-err {
  display: block;
  font-size: var(--font-caption);
  color: var(--danger);
  overflow-wrap: anywhere;
}
.mb-bar > .mb-err {
  position: absolute;
  inset: auto 0 calc(100% + 8px);
  background: var(--dialog-surface);
  box-shadow: var(--menu-shadow);
  border-radius: var(--menu-radius);
  padding: 10px 12px;
}

.mb-pop {
  position: fixed;
  z-index: 40;
  width: 780px;
  height: 498px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  overscroll-behavior: contain;
  border-radius: 16px;
  background: var(--dialog-surface); /* 这块面积大，不用毛玻璃 */
  color: var(--fg);
  box-shadow: var(--menu-shadow);
  font-size: var(--font-caption);
  text-align: left;
  overflow-wrap: anywhere;
}
.mb-compact { width: 388px; height: auto; }
.mb-pop-narrow {
  width: 300px; height: auto; padding: 6px; display: block; overflow: auto;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
}
.mb-pop > .mb-err { padding: 10px 16px; max-height: 25%; overflow: auto; }
.mb-head { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; padding: 6px 10px 4px; }
.mb-title { font-size: var(--font-control); font-weight: 600; }
.mb-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 6px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: var(--font-control);
  text-align: left;
  cursor: pointer;
}
.mb-item-tall { align-items: flex-start; }
.mb-item-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mb-item-name { min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.mb-item-hint { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.5; }
.mb-item.on .mb-item-name, .mb-tick { font-weight: 600; }
.mb-tick { flex: none; color: var(--action-ink); }
.mb-item:is(:hover, :focus-visible), .mb-item:is(:hover, :focus-visible) :is(.mb-item-hint, .mb-tick) { color: #fff; }
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.mb-item:is(:hover, :focus-visible) { background: var(--primary-fill); outline: 2px solid transparent; outline-offset: -2px; }
.mb-note { padding: 0 10px 8px; line-height: 1.6; color: var(--fg-dim); }
.mb-warn-ic { display: inline-block; width: 14px; height: 14px; margin-right: 5px; vertical-align: -2px; }
.mb-warn-ic :deep(svg) { display: block; }
.mb-warn { margin: 6px 4px 4px; padding: 7px 10px; border-radius: 8px; background: color-mix(in srgb, var(--warn) 10%, transparent); line-height: 1.5; color: var(--fg-dim); }
@media (hover: none) {
  .mb-chip { min-height: 40px; border-radius: 20px; }
  .mb-item { min-height: 44px; }
}

@container composer (max-width: 495px) {
  .mb-k { display: none; }
  .mb-bar { gap: 4px; }
  .mb-chip { gap: 3px; padding: 4px 6px 4px 8px; }
  .mb-chip + .mb-chip { max-width: 104px; }
}
@media (prefers-reduced-motion: reduce) {
  .mb-chip { transition: none; }
}
</style>
