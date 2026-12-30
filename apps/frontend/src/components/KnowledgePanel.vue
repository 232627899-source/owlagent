<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ref, watch } from 'vue';
import KnowledgeEntries from './KnowledgeEntries.vue';
import FolderKbBody from './FolderKbBody.vue';
import MaterialsBody from './MaterialsBody.vue';
import { ICONS } from '../utils/icons';

const tabs = [
  { id: 'entries', get title() { return uiText('我的知识库'); } },
  { id: 'shared', get title() { return uiText('共享知识库'); } },
  { id: 'organize', get title() { return uiText('批量整理'); } },
  { id: 'materials', get title() { return uiText('微信资料整理'); } },
] as const;
const props = defineProps<{ initialTab?: 'entries' | 'organize' | 'materials' }>();
const emit = defineEmits<{ close: [] }>();
const tab = ref<(typeof tabs)[number]['id']>(props.initialTab ?? 'entries');
const panel = ref<HTMLElement>();
const scrolled = ref(false);
function showCategories() {
  panel.value?.scrollTo({ top: 0, behavior: 'instant' });
  panel.value?.querySelector<HTMLButtonElement>('.tabbtn.on')?.focus({ preventScroll: true });
}
watch(tab, () => panel.value?.scrollTo({ top: 0, behavior: 'instant' }), { flush: 'post' });
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div ref="panel" data-sheet="knowledge" class="panel" role="dialog" aria-modal="true" aria-label="知识库"
      @scroll.passive="scrolled = ($event.target as HTMLElement).scrollTop > 130">
      <header class="ph">
        <strong>{{ scrolled ? tabs.find(item => item.id === tab)?.title : '知识库' }}</strong>
        <button v-if="scrolled" type="button" class="back-top" @click="showCategories">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h14M12 20V8m-5 5 5-5 5 5"/></svg>
          回到顶部
        </button>
        <button class="x" type="button" @click="emit('close')" aria-label="关闭知识库" v-html="ICONS.close"></button>
      </header>
      <div class="tabs" role="group" aria-label="知识库分类">
        <button v-for="item in tabs" :key="item.id" type="button" class="tabbtn" :class="{ on: tab === item.id }"
          :aria-pressed="tab === item.id" @click="tab = item.id">{{ item.title }}</button>
      </div>
      <KnowledgeEntries v-if="tab === 'entries' || tab === 'shared'" :key="tab" :shared="tab === 'shared'" />
      <FolderKbBody v-else-if="tab === 'organize'" @view-entries="tab = 'entries'" />
      <MaterialsBody v-else />
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed; inset: 0; z-index: 55; display: flex; align-items: center; justify-content: center;
  padding: 20px; background: var(--overlay-bg);
}
.panel { width: min(744px, 100%); scroll-padding-top: 132px; }
.back-top {
  display: flex; align-items: center; gap: 5px; min-height: 32px; margin-left: auto; padding: 5px 12px; border: 0;
  border-radius: var(--button-radius); color: var(--action-ink); background: none;
  font-size: var(--font-caption); font-weight: 500; white-space: nowrap; cursor: pointer;
}
.back-top:hover { background: var(--chip-bg); }
@media (hover: none) {
  .back-top { min-height: 40px; }
}
@media (max-width: 580px) {
  .panel { scroll-padding-top: 166px; }
}
@media (max-height: 510px) {
  .panel { scroll-padding-block: 102px 6px; }
  .panel > .ph { position: sticky; min-height: 44px; padding-block: 0; }
}
</style>
