<script setup lang="ts">
// 演示文稿和剪辑器共用。不能保存时不显示保存操作。
defineProps<{ text: string; primary?: string; discard: string; cancel: string; busy?: boolean }>();
defineEmits<{ (e: 'primary'): void; (e: 'discard'): void; (e: 'cancel'): void }>();
</script>

<template>
  <div class="cgbar" role="alertdialog" :aria-label="text">
    <div class="cgbar-copy">
      <div class="cgbar-word">{{ text }}</div>
      <slot />
    </div>
    <div class="cgbar-actions">
      <button v-if="primary" class="cgbar-yes" type="button" :disabled="busy" @click="$emit('primary')">{{ primary }}</button>
      <button class="cgbar-discard" type="button" @click="$emit('discard')">{{ discard }}</button>
      <button class="cgbar-no" type="button" @click="$emit('cancel')">{{ cancel }}</button>
    </div>
  </div>
</template>

<style scoped>
.cgbar {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 10px 16px;
  background: color-mix(in srgb, var(--warn) 10%, var(--dialog-surface));
  border-radius: var(--ui-radius);
  color: var(--fg);
  font-size: var(--font-control);
  line-height: 1.5;
}
.cgbar-copy { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
.cgbar-word { font-weight: 500; }
.cgbar-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.cgbar button {
  min-height: 36px;
  border: 0;
  border-radius: var(--button-radius);
  padding: 5px 16px;
  font: inherit;
  font-weight: 500;
  color: inherit;
  background: var(--chip-bg);
  cursor: pointer;
}
.cgbar button:enabled:hover { background: var(--chip-hover); }
/* 从左到右：放弃、取消、保存。放弃离保存最远，免得点错。 */
.cgbar .cgbar-no { order: 1; }
.cgbar .cgbar-yes { order: 2; color: white; background: var(--primary-fill); }
/* 橙底上再叠红底，红字会看不清，所以平时不垫底色。 */
.cgbar .cgbar-discard { color: var(--danger); background: none; }
.cgbar .cgbar-discard:enabled:hover { background: color-mix(in srgb, var(--danger) 5%, transparent); }
.cgbar .cgbar-yes:enabled:hover { background: var(--primary-hover); }
.cgbar button:disabled { opacity: .6; cursor: default; }
@media (max-width: 640px) {
  .cgbar { padding: 10px; }
  .cgbar-actions { width: 100%; }
  .cgbar button { flex: auto; min-height: 42px; font-size: 14px; padding-inline: 6px; }
}
</style>
