<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

// 结果高度随型号换行和字号变化。离开视口后保留实测高度，滚动和跳转都不用挂载整张表。
const props = defineProps<{ count: number; active: boolean }>();
const root = ref<HTMLElement>();
const nearby = ref(false);
const focused = ref(false);
const measured = ref(0);
const show = computed(() => props.active || nearby.value || focused.value);
let observer: IntersectionObserver | undefined;
onMounted(() => {
  if (!root.value || typeof IntersectionObserver === 'undefined') {
    nearby.value = true;
    return;
  }
  observer = new IntersectionObserver(entries => {
    nearby.value = entries[entries.length - 1].isIntersecting;
  }, { root: root.value.parentElement, rootMargin: '280px 0px' });
  observer.observe(root.value);
});
watch(show, visible => {
  if (!visible && root.value) measured.value = root.value.offsetHeight;
});
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <div ref="root" class="mc-page" role="presentation" :class="{ placeholder: !show }"
       :style="show ? undefined : measured ? { height: measured + 'px' } : { '--page-size': count }"
       @focusin="focused = true" @focusout="focused = false">
    <slot v-if="show" />
  </div>
</template>

<style scoped>
.mc-page {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(var(--model-columns), minmax(0, 1fr));
  gap: inherit;
}
.placeholder {
  height: calc(var(--page-size) * var(--model-step) / var(--model-columns));
  pointer-events: none;
}
</style>
