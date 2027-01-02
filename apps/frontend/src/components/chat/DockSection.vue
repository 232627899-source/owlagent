<script setup lang="ts">
import { ref, useId } from 'vue';
import { ICONS } from '../../utils/icons';

defineProps<{ title: string; count?: number }>();
const open = ref(true);
const id = useId();
</script>

<template>
  <section class="dock-section" :aria-labelledby="id + '-title'">
    <div class="dock-heading">
      <h3>
        <button class="dock-toggle" type="button" :aria-expanded="open" :aria-controls="id" @click="open = !open">
          <span :id="id + '-title'">{{ title }}</span>
          <span v-if="count" class="dock-count">{{ count }}</span>
          <span class="dock-arrow" aria-hidden="true" v-html="ICONS.down"></span>
        </button>
      </h3>
      <slot name="actions" :open="open" />
    </div>
    <div v-show="open" :id="id" class="dock-body">
      <slot :open="open" />
    </div>
  </section>
</template>

<style scoped>
.dock-section { min-width: 0; padding-block: 12px 14px; }
.dock-section + .dock-section { border-top: 1px solid var(--line-soft); }
.dock-heading { display: flex; align-items: center; min-height: 30px; gap: 3px; margin-bottom: 3px; }
h3 { flex: 1; min-width: 0; margin: 0; font-size: var(--font-caption); color: var(--fg-dim); font-weight: 600; }
.dock-toggle { display: flex; align-items: center; width: 100%; min-height: 30px; gap: 6px; text-align: left; color: inherit; }
.dock-count { font-weight: 400; font-variant-numeric: tabular-nums; color: var(--fg-faint); }
.dock-arrow { display: grid; flex: none; place-items: center; color: var(--fg-faint); }
.dock-arrow :deep(svg) { width: 13px; height: 13px; }
.dock-toggle[aria-expanded=false] .dock-arrow { transform: rotate(-90deg); }
.dock-toggle:is(:hover, :focus-visible) { color: var(--fg); }
@media (max-width: 1279px) {
  .dock-section { padding-block: 8px; }
  .dock-toggle { min-height: 40px; }
}
</style>
