<script setup lang="ts">
import { onEnter } from '../../utils/panelStack';

// 保留单行输入的粘贴、回车和中文输入法行为，同时让长名称自然折行。
defineProps<{ modelValue: string }>();
const emit = defineEmits<{ 'update:modelValue': [value: string]; submit: [] }>();
function input(event: Event) {
  const field = event.target as HTMLTextAreaElement;
  const value = field.value.replace(/[\r\n]+/g, '');
  if (value !== field.value) field.value = value;
  emit('update:modelValue', value);
}
function enter(event: KeyboardEvent) {
  onEnter(event, () => {
    event.preventDefault();
    emit('submit');
  });
}
</script>

<template>
  <textarea class="model-name-field" rows="1" spellcheck="false" :value="modelValue"
            @input="input" @keydown.enter="enter"></textarea>
</template>

<style scoped>
textarea.model-name-field {
  field-sizing:content; box-sizing:border-box; resize:none; min-width:0; width:100%;
  white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.5; max-height:30dvh;
}
@supports not (field-sizing:content) {
  textarea.model-name-field { min-height:4.5em; resize:vertical; }
}
</style>
