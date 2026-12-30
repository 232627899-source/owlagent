<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { editKeyAction } from '../../utils/msgEdit';

defineProps<{ hasFollowing: boolean; channel?: boolean }>();
const text = defineModel<string>({ required: true });
const emit = defineEmits<{ cancel: []; submit: [] }>();
const input = ref<HTMLTextAreaElement>();

onMounted(() => {
  const el = input.value!;
  el.focus({ preventScroll: true });
  el.setSelectionRange(0, 0);
  el.scrollTop = 0;
  el.parentElement?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
});

function onKey(event: KeyboardEvent) {
  const action = editKeyAction(event);
  if (action === 'none') return;
  event.preventDefault();
  event.stopPropagation();
  if (action === 'submit') emit('submit');
  else emit('cancel');
}
</script>

<template>
  <div class="user-edit" @contextmenu.stop>
    <textarea ref="input" v-model="text" class="user-edit-input" :class="{ 'cr-edit-area': channel }"
      aria-label="编辑消息" rows="3" @keydown="onKey"></textarea>
    <div v-if="hasFollowing" class="edit-warning">重新发送会移除这条消息之后的对话。</div>
    <div class="user-edit-acts">
      <span class="user-edit-hint">Enter 发送 · Shift+Enter 换行</span>
      <button class="user-edit-cancel" type="button" @click="emit('cancel')">取消</button>
      <button class="user-edit-send" type="button" @click="emit('submit')">重新发送</button>
    </div>
  </div>
</template>

<style scoped>
.user-edit {
  display: grid;
  gap: 8px;
  min-width: 0;
  container-type: inline-size;
  white-space: normal;
}
textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  field-sizing: content;
  min-height: min(5.5em, 22dvh);
  max-height: min(38dvh, 360px);
  padding: 9px 12px;
  border: 1px solid var(--glass-border);
  border-radius: var(--control-radius);
  color: var(--fg);
  background: var(--input-bg);
  font: inherit;
  font-size: var(--font-reading);
  line-height: 1.6;
  resize: vertical;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
}
textarea:focus { outline: none; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
.edit-warning { color: var(--warn); font-size: var(--font-caption); line-height: 1.5; }
.user-edit-acts { display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
.user-edit-hint { color: var(--fg-dim); font-size: var(--font-caption); margin-right: auto; }
button {
  padding: 5px 16px;
  min-height: 32px;
  font: inherit;
  font-size: var(--font-control);
  font-weight: 500;
  border: 0;
  border-radius: var(--button-radius);
  color: var(--fg);
  background: var(--chip-bg);
  cursor: pointer;
}
.user-edit-cancel:hover { background: var(--chip-hover); }
.user-edit-send { background: var(--primary-fill); color: white; }
.user-edit-send:hover { background: var(--primary-hover); }
@container (max-width: 480px) { .user-edit-hint { display: none; } }
@media (hover: none) {
  .user-edit-hint { display: none; }
  button { min-height: 42px; }
}
@media (max-height: 450px) {
  .user-edit { gap: 4px; }
  textarea { min-height: 44px; max-height: 19dvh; padding-block: 5px; }
  .edit-warning { font-size: 13px; }
}
</style>
