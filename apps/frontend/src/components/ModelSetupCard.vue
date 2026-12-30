<script setup lang="ts">
import { ICONS } from '../utils/icons';
defineEmits<{ (e: 'configure'): void }>();
</script>

<template>
  <div class="ms-card">
    <span class="ms-ic ic" aria-hidden="true" v-html="ICONS.models"></span>
    <div class="ms-body">
      <div class="ms-title">连接你的第一个模型</div>
      <div class="ms-text">接入在线服务商或本地模型后即可对话。</div>
    </div>
    <button class="ms-btn" type="button" @click="$emit('configure')">配置模型</button>
  </div>
</template>

<style scoped>
.ms-card {
  display: flex; align-items: center; flex-wrap: wrap; gap: 14px; box-sizing: border-box;
  width: min(100%, 34rem); margin: 0 auto; padding: 16px 18px; text-align: left;
  border-radius: 16px; background: var(--tile-bg); color: var(--fg);
}
.ms-ic { width: 1.65rem; height: 1.65rem; color: var(--action-ink); }
.ic :deep(svg) { display: block; width: 100%; height: 100%; }
.ms-body { flex: 1 1 14rem; min-width: 0; overflow-wrap: anywhere; }
.ms-title { font-size: var(--font-reading); font-weight: 600; }
.ms-text { font-size: var(--font-caption); line-height: 1.6; color: var(--fg-dim); margin-top: 4px; }
.ms-btn {
  min-height: 36px; padding: 7px 18px; border: 0; border-radius: var(--button-radius);
  background: var(--primary-fill); color: #fff; font-size: var(--font-control); font-weight: 500; cursor: pointer;
}
.ms-btn:hover { background: var(--primary-hover); }
@media (hover: none) { .ms-btn { min-height: 42px; } }
@media (max-width: 560px) { .ms-card { text-align: center; justify-content: center; } .ms-ic { display: none; } .ms-btn { width: 100%; } }
</style>
