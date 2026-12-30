<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { stepMenuFocus } from '../../utils/focusScope';
import { messageMenuPosition } from '../../utils/msgstream';
import { ICONS } from '../../utils/icons';

const props = defineProps<{
  point: { x: number; y: number };
  prefix: 'msg' | 'cr' | 'gr';
  items: { label: string; icon: keyof typeof ICONS; run: () => void; visible?: boolean }[];
}>();
defineEmits<{ close: [] }>();
const panel = ref<HTMLDivElement>();
let observer: ResizeObserver | undefined;

function position() {
  const el = panel.value;
  const mask = el?.parentElement;
  if (!el || !mask) return;
  const { x, y } = messageMenuPosition(props.point, el, mask);
  el.style.left = x + 'px';
  el.style.top = y + 'px';
}

onMounted(() => {
  position();
  observer = new ResizeObserver(position);
  observer.observe(panel.value!);
  observer.observe(panel.value!.parentElement!);
  panel.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => observer?.disconnect());

function navigate(event: KeyboardEvent) {
  stepMenuFocus(event, panel.value!);
}
</script>

<template>
  <div class="message-shade" :class="prefix + '-menu-mask'" @click.self="$emit('close')" @contextmenu.prevent="$emit('close')">
    <div ref="panel" class="message-actions" :class="prefix + '-menu'" tabindex="-1" role="group" aria-label="消息操作"
      @keydown="navigate" @keydown.esc.stop.prevent="$emit('close')">
      <template v-for="item in items" :key="item.label">
        <button v-if="item.visible !== false" type="button" :class="[prefix + '-menu-item', { danger: item.icon === 'trash' }]" @click="item.run()">
          <span aria-hidden="true" v-html="ICONS[item.icon]"></span>{{ $ui(item.label) }}
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.message-shade { position: fixed; inset: 0; z-index: 110; }
.message-actions {
  position: absolute;
  width: max-content;
  min-width: min(172px, 100% - 16px);
  max-width: calc(100% - 16px);
  max-height: calc(100% - 16px);
  overflow: auto;
  overscroll-behavior: contain;
  outline: none;
  padding: 6px;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
}
button {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 9px;
  padding: 5px 10px;
  min-height: 32px;
  text-align: left;
  border: none;
  border-radius: 7px;
  color: var(--fg);
  background: transparent;
  font: inherit;
  font-size: var(--font-control);
  cursor: pointer;
}
button span, button :deep(svg) { display: block; width: 16px; height: 16px; flex: none; }
button.danger { color: var(--danger); }
button.danger:not(:first-child) { margin-top: 7px; position: relative; }
button.danger:not(:first-child)::before { content: ""; position: absolute; inset: -4px 6px auto; height: 1px; background: var(--line-soft); }
/* 指到哪行哪行变蓝底白字；写在删除项后面，红字也要换白。 */
button:is(:hover, :focus-visible), button.danger:is(:hover, :focus-visible) { color: #fff; background: var(--primary-fill); }
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
button:is(:hover, :focus-visible) { outline: 2px solid transparent; outline-offset: -2px; }
button.danger:is(:hover, :focus-visible) { background: var(--danger-fill); }
@media (hover: none) { button { min-height: 44px; } }
</style>
