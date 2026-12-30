<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { computed } from 'vue';
import { isHttpUrl } from '../utils/chatfmt';
import { splitSources, type SourceItem } from '../utils/sources';

const props = defineProps<{ sources: SourceItem[] }>();
const groups = computed(() => {
  const { retrieval, memory } = splitSources(props.sources);
  return [
    { label: uiText('引用来源'), items: retrieval },
    { label: uiText('长期记忆'), items: memory },
  ].filter(group => group.items.length);
});

function srcLabel(k: string): string {
  if (k === 'mem') return uiText('记忆');
  if (k === 'kb-own') return uiText('知识库');
  if (k === 'kb-shared') return uiText('共享库');
  if (k === 'skill') return uiText('技能');
  if (k === 'dataset') return uiText('专业数据集');
  if (k === 'web') return uiText('联网');
  return k;
}
</script>

<template>
  <div v-if="groups.length" class="cr-source-groups">
    <details v-for="group in groups" :key="group.label" class="src-mem">
      <summary>{{ group.label }} · {{ group.items.length }}</summary>
      <div class="cr-src-body">
        <div v-for="(sr, si) in group.items" :key="si" class="cr-src-item">
          <span class="cr-src-kind">{{ srcLabel(sr.source) }}</span>
          <a
            v-if="(sr.source === 'web' || sr.source === 'dataset') && isHttpUrl(sr.ref)"
            class="cr-src-ref cr-src-link"
            :href="sr.ref"
            target="_blank"
            rel="noopener noreferrer"
            >{{ sr.title || sr.ref }}</a
          >
          <span v-else class="cr-src-ref">{{ sr.ref }}</span>
          <span v-if="sr.note" class="cr-src-note" :title="'这条记忆的时效：' + sr.note">· {{ sr.note }}</span>
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped>
.cr-source-groups { display: flex; flex-wrap: wrap; column-gap: 18px; margin-top: 7px; }
.src-mem { min-width: 0; }
.src-mem[open] { flex-basis: 100%; }
.cr-src-body { max-height: min(280px,40dvh); margin: 2px 0 8px; overflow-y: auto; padding: 0 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.cr-src-item { display: grid; grid-template-columns: fit-content(50%) minmax(0,1fr); gap: 2px 10px; padding: 8px 0; font-size: var(--font-caption); line-height: 1.6; }
.cr-src-item + .cr-src-item { border-top: 1px solid var(--line-soft); }
.cr-src-kind, .cr-src-note { color: var(--fg-dim); }
.cr-src-ref, .cr-src-note { overflow-wrap: anywhere; }
.cr-src-note { grid-column: 2; }
.cr-src-link { color: var(--action-ink); text-underline-offset: 3px; }
</style>
