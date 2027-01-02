<script setup lang="ts">
import { inject, nextTick, ref, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import { useAuthStore } from '../../stores/auth';
import { loopTab } from '../../utils/focusScope';
import { hotkeyLabel } from '../../utils/platform';
import { ICONS } from '../../utils/icons';
import { WORKBENCH_DOCK_CTX } from './ctx';
import DockEnvironment from './DockEnvironment.vue';
import DockOutputs from './DockOutputs.vue';
import DockServers from './DockServers.vue';
import DockTasks from './DockTasks.vue';
import DockDirectory from './DockDirectory.vue';

const props = defineProps<{ sessionTitle: string; confirmation: boolean; menuOpen: boolean }>();
const emit = defineEmits<{
  journal: [id: string]; locate: [index: number]; confirm: []; image: [url: string]; copy: [index: number];
  review: [index: number, title: string, reason: string]; stop: [convId: string, jobId: string, event: MouseEvent];
}>();
const { entered, messages, currentId, workbenchOpen } = inject(WORKBENCH_DOCK_CTX)!;
const auth = useAuthStore();
const directory = ref(false);
const directoryButton = ref<HTMLButtonElement>();
const closeButton = ref<HTMLButtonElement>();
const narrow = window.matchMedia('(max-width: 1279px)');
function openDirectory(event: MouseEvent) {
  const panel = (event.currentTarget as HTMLElement).closest('.panel-content');
  panel?.querySelectorAll<HTMLMediaElement>('audio,video').forEach(media => media.pause());
  directory.value = true;
}

// 工作台独立滚动，展开下方条目时保留触发按钮，不能把聊天正文滚走。
async function reveal(event: MouseEvent) {
  const panel = event.currentTarget as HTMLElement;
  const button = (event.target as Element)?.closest<HTMLElement>('button[aria-expanded], button[aria-controls], summary');
  if (!button || button.classList.contains('dock-toggle')) return;
  await nextTick();
  if (!button.isConnected || !button.getClientRects().length || button.getAttribute('aria-expanded') === 'false') return;
  const id = button.getAttribute('aria-controls');
  const detail = id ? document.getElementById(id) : button.nextElementSibling;
  if (!detail || !panel.contains(detail) || !detail.getClientRects().length) return;
  const bounds = panel.getBoundingClientRect();
  const before = button.getBoundingClientRect().top - bounds.top - 8;
  const after = detail.getBoundingClientRect().bottom - bounds.bottom + 8;
  panel.scrollTop += Math.min(before, Math.max(0, after));
}
function back() {
  directory.value = false;
  nextTick(() => directoryButton.value?.focus({ preventScroll: true }));
}
watch([currentId, workbenchOpen, entered], () => { directory.value = false; });
watch([workbenchOpen, () => props.menuOpen], async ([open, menu], _, clear) => {
  if (!open || menu || !narrow.matches) return;
  const previous = document.activeElement as HTMLElement | null;
  await nextTick();
  const button = closeButton.value;
  if (!workbenchOpen.value || props.menuOpen || !button?.getClientRects().length) return;
  const drawer = button.closest('aside');
  button.focus({ preventScroll: true });
  clear(() => {
    if (document.activeElement !== document.body && !drawer?.contains(document.activeElement)) return;
    const target = previous?.isConnected && previous !== document.body ? previous
      : document.querySelector<HTMLElement>('.cs-handle, .workspace-trigger, .composer-input');
    if (target?.classList.contains('show-workbench')) {
      // 窄屏先关闭抽屉再聚焦消息。等待入口恢复显示后，不能抢走定位原文或确认卡已设置的焦点。
      nextTick(() => {
        if (workbenchOpen.value || !target.isConnected) return;
        if (document.activeElement !== document.body && !drawer?.contains(document.activeElement)) return;
        target.focus({ preventScroll: true });
      });
    } else target?.focus({ preventScroll: true });
  });
});
function keepDrawerFocus(event: KeyboardEvent) {
  if (narrow.matches) loopTab(event, event.currentTarget as HTMLElement);
}
</script>

<template>
  <template v-if="entered && workbenchOpen">
    <div class="wb-backdrop" @click="workbenchOpen = false"></div>
    <aside id="session-details" class="wb-panel" :aria-label="uiText('对话工作台')" @click.stop @keydown.tab="keepDrawerFocus">
      <div v-show="!directory" :key="currentId" class="panel-content" @click="reveal">
        <DockEnvironment @locate="emit('locate', $event)">
          <template #tools>
            <button ref="directoryButton" type="button" class="dock-tool wb-directory" :aria-label="uiText('对话目录')"
              :title="uiText('对话目录')" @click="openDirectory">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                <path d="M8 5h13M8 12h13M8 19h13M3 5h.2M3 12h.2M3 19h.2"/>
              </svg>
            </button>
            <button v-if="messages.length && auth.can('chat')" type="button" class="dock-tool" :title="uiText('查看会话日志')"
              :aria-label="uiText('查看会话日志')" @click="emit('journal', currentId)" v-html="ICONS.history"></button>
            <button ref="closeButton" type="button" class="dock-tool wb-close" :aria-label="uiText('收起工作台')"
              :title="uiText('收起工作台 ({0})', [hotkeyLabel('Mod+J')])" @click="workbenchOpen = false" v-html="ICONS.close"></button>
          </template>
        </DockEnvironment>
        <DockOutputs @locate="emit('locate', $event)" @image="emit('image', $event)" />
        <DockServers />
        <DockTasks :session-title="sessionTitle" :confirmation="confirmation" @locate="emit('locate', $event)"
          @confirm="emit('confirm')" @review="(index, title, reason) => emit('review', index, title, reason)"
          @stop="(convId, jobId, event) => emit('stop', convId, jobId, event)" />
      </div>
      <DockDirectory v-if="directory" @back="back" @locate="emit('locate', $event)" @copy="emit('copy', $event)" />
    </aside>
  </template>
</template>

<style scoped>
.wb-panel {
  --dock-pad: clamp(15px, 1.15vw, 21px);
  --dock-wash: color-mix(in srgb, var(--primary-fill) 8%, transparent);
  position: fixed; inset: var(--chat-header-height, 54px) 0 0 auto; z-index: 3; width: var(--details-w);
  display: flex; flex-direction: column; min-width: 0; text-align: left; color: var(--fg);
  background: var(--page-bg); border-left: 1px solid var(--line-soft);
  font-size: var(--font-control); line-height: 1.5; overflow-wrap: anywhere;
}
.wb-backdrop { display: none; }
.panel-content { flex: 1; min-height: 0; padding: 0 var(--dock-pad) max(16px, env(safe-area-inset-bottom)); overflow-y: auto; overscroll-behavior: contain; }
.wb-panel :deep(:where(button:not(.dock-btn), input)) {
  color: inherit; background: none; border: 0; padding: 0; min-width: 0; text-align: inherit; font: inherit; overflow-wrap: inherit;
}
.wb-panel :deep(button) { cursor: pointer; }
.wb-panel :deep(button:disabled) { cursor: default; opacity: .56; }
.wb-panel :deep(:is(button, a, summary, input):focus-visible) { outline: 2px solid var(--action-ink); outline-offset: -2px; }
.wb-panel :deep(.dock-row) {
  display: flex; align-items: center; text-align: start; gap: 10px; min-width: 0; min-height: 34px;
  padding: 6px 3px; width: 100%; line-height: 1.5;
  color: var(--fg); border-radius: 8px; white-space: normal;
}
.wb-panel :deep(.dock-row:hover:not(:disabled)), .wb-panel :deep(.dock-tool:hover:not(:disabled)) { background: var(--chip-bg); color: var(--fg); }
.wb-panel :deep(.dock-row[aria-expanded=true]), .wb-panel :deep(.dock-tool[aria-pressed=true]) { color: var(--action-ink); background: var(--dock-wash); }
.wb-panel :deep(.dock-icon), .wb-panel :deep(.dock-tool) { flex: none; display: inline-grid; place-items: center; color: var(--fg-dim); }
.wb-panel :deep(.dock-tool) { width: 28px; height: 28px; padding: 0; border-radius: 7px; }
.wb-panel :deep(.dock-icon svg), .wb-panel :deep(.dock-tool svg) { display: block; width: 16px; height: 16px; }
.wb-panel :deep(.dock-name) { flex: 1; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.wb-panel :deep(.dock-meta) { flex: 0 1 auto; max-width: 51%; min-width: 0; text-align: end; font-size: var(--font-caption); font-variant-numeric: tabular-nums; color: var(--fg-dim); }
.wb-panel :deep(.dock-action) { font-size: var(--font-caption); text-decoration: none; color: var(--action-ink); min-height: 28px; padding: 3px 0; }
.wb-panel :deep(.dock-action:hover:not(:disabled)) { text-decoration: underline; text-underline-offset: 3px; }
.wb-panel :deep(.dock-detail) { margin: 3px 0 8px 8px; border-left: 1px solid var(--tile-line); padding: 3px 0 3px 16px; color: var(--fg-dim); font-size: var(--font-caption); }
.wb-panel :deep(.dock-empty) { color: var(--fg-faint); font-size: var(--font-caption); margin: 0; padding: 5px 0; }
.wb-panel :deep(.filter) { margin: 6px 0 8px; }
.wb-panel :deep(.filter input) { width: 100%; border-radius: 8px; border: 1px solid var(--tile-line); padding: 7px 9px; background: var(--page-bg); }
@media (max-width: 1279px) {
  .wb-panel { width: min(94vw, 380px); top: 0; z-index: 39; padding-top: env(safe-area-inset-top); box-shadow: var(--ui-shadow); }
  .wb-backdrop { display: block; position: fixed; inset: 0; z-index: 38; background: var(--overlay-bg); }
  .wb-panel :deep(.dock-tool) { width: 36px; height: 40px; }
  .wb-panel :deep(.dock-row) { min-height: 42px; }
  .wb-panel :deep(.dock-action) { min-height: 36px; }
  .wb-panel :deep(.filter input) { font-size: 16px; }
}
</style>
