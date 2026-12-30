<script setup lang="ts">
import { ICONS } from '../utils/icons';

defineProps<{ canExport: boolean; clearCount: number }>();
const emit = defineEmits<{
  (e: 'new'): void;
  (e: 'export'): void;
  (e: 'clear'): void;
  (e: 'close'): void;
}>();
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="conversation" class="panel" role="dialog" aria-modal="true" aria-label="对话">
      <header class="ph">
        <strong>对话</strong>
        <button class="x" type="button" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <ul class="acts">
        <li>
          <button class="act" type="button" @click="emit('new')">
            <span class="ic" v-html="ICONS.new"></span>
            <span class="tx">
              <span class="t">新对话</span>
              <span class="s">保留当前记录，打开空白对话</span>
            </span>
          </button>
        </li>
        <li>
          <button class="act" type="button" :disabled="!canExport" @click="emit('export')">
            <span class="ic" v-html="ICONS.download"></span>
            <span class="tx">
              <span class="t">导出当前对话</span>
              <span class="s">{{ canExport ? '保存为 HTML 网页，可离线阅读' : '当前对话暂无可导出的消息' }}</span>
            </span>
          </button>
        </li>
        <li>
          <button class="act danger" type="button" :disabled="!clearCount" @click="emit('clear')">
            <span class="ic" v-html="ICONS.trash"></span>
            <span class="tx">
              <span class="t">清空全部对话记录</span>
              <span class="s">{{ clearCount ? '将删除 ' + clearCount + ' 条记录，保留正在生成的对话' : '暂无可清空的对话' }}</span>
            </span>
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel {
  width: min(460px, 94vw);
}
.acts {
  list-style: none;
  margin: 0;
  padding: 0;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  overflow: hidden;
}
.acts li + li { border-top: 1px solid var(--line-soft); }
.act {
  display: flex;
  align-items: center;
  gap: 13px;
  width: 100%;
  padding: 12px 16px;
  background: transparent;
  border: 0;
  color: var(--fg);
  text-align: left;
  cursor: pointer;
  font-family: inherit;
}
.act:disabled { opacity: .62; cursor: default; }
.act:enabled:hover {
  background: var(--chip-bg);
}
.act:focus-visible { outline-offset: -3px; }
.ic {
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
  color: var(--action-ink);
}
.tx {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.t {
  font-size: 14px;
  font-weight: 500;
}
.s {
  font-size: 12px;
  color: var(--fg-dim);
  line-height: 1.5;
}
.act.danger :is(.t, .ic) {
  color: var(--danger);
}
.ic :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
</style>
