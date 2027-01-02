<script setup lang="ts">
import { computed, inject, nextTick, ref, useId, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import { formatFullTimeMin } from '../../utils/datetime';
import { dockOutputs, directOutputUrl, type DockOutput } from '../../utils/dockOutputs';
import { isModelDoc } from '../../utils/mediaDoc';
import { ICONS } from '../../utils/icons';
import { CHAT_THREAD_CTX, WORKBENCH_DOCK_CTX } from './ctx';
import DockSection from './DockSection.vue';
import ModelPreview from './ModelPreview.vue';
import RemoteOutputDownload from './RemoteOutputDownload.vue';

const emit = defineEmits<{ locate: [index: number]; image: [url: string] }>();
const { messages, currentId } = inject(WORKBENCH_DOCK_CTX)!;
const { reduceMotionActive } = inject(CHAT_THREAD_CTX)!;
const files = computed(() => dockOutputs(messages.value));
const icons = { file: ICONS.files, audio: ICONS.audio, video: ICONS.video, image: ICONS.image, model: ICONS.cube };
const id = useId();
const origin = location.origin;
const search = ref<HTMLInputElement>();
const findButton = ref<HTMLButtonElement>();
const query = ref('');
const searching = ref(false);
const limit = ref(4);
const selected = ref('');
const previewError = ref(false);
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  return q ? files.value.filter(file => file.name.toLowerCase().includes(q)) : files.value;
});
function toggleSearch() {
  searching.value = !searching.value;
  query.value = '';
  limit.value = searching.value ? 24 : 4;
  selected.value = '';
  nextTick(() => (searching.value ? search : findButton).value?.focus());
}
function toggleFile(f: DockOutput) {
  selected.value = selected.value === f.url ? '' : f.url;
  previewError.value = false;
}
function previewable(url: string) {
  return url.startsWith('/') || /^data:/i.test(url) || url.startsWith('blob:' + location.origin + '/');
}
watch([currentId, () => !files.value.length], () => {
  selected.value = query.value = '';
  searching.value = false;
  limit.value = 4;
});
watch(query, () => {
  selected.value = '';
  if (searching.value) limit.value = 24;
});
</script>

<template>
  <DockSection class="dock-outputs" :title="uiText('输出内容')" :count="files.length">
    <template #actions="{ open }">
      <button v-if="open && files.length" ref="findButton" type="button" class="dock-tool"
        :aria-label="uiText('搜索文件名')" :title="uiText('搜索文件名')" :aria-pressed="searching" @click="toggleSearch"
        v-html="ICONS.search"></button>
    </template>
    <template #default="{ open }">
      <div v-if="searching" class="filter">
        <input ref="search" v-model="query" type="search" :aria-label="uiText('搜索文件名')" :placeholder="uiText('搜索文件名')"
          @keydown.esc.stop.prevent="toggleSearch" />
      </div>
      <p v-if="!filtered.length" class="dock-empty empty">{{ query.trim() ? uiText('没有匹配的文件') : uiText('暂无输出文件') }}</p>
      <div v-for="(f, i) in filtered.slice(0, limit)" :key="f.url" class="output">
        <button type="button" class="dock-row wb-file" :aria-expanded="selected === f.url"
          :aria-controls="selected === f.url ? id + '-' + i : undefined" @click="toggleFile(f)">
          <span class="dock-icon" aria-hidden="true" v-html="icons[f.kind]"></span>
          <span class="dock-name filename">{{ f.name }}</span>
          <span v-if="f.sameName" class="dock-meta">{{ uiText('第 {0} 条', [f.turn + 1]) }}</span>
        </button>
        <div v-if="open && selected === f.url" :id="id + '-' + i" class="dock-detail output-detail">
          <template v-if="previewable(f.url)">
            <p v-if="previewError" class="preview-error" role="status">{{ uiText('预览失败，请下载后查看') }}</p>
            <button v-else-if="f.kind === 'image'" type="button" class="output-image" :aria-label="uiText('查看大图')" @click="emit('image', f.url)">
              <img :src="f.url" :alt="f.name" referrerpolicy="no-referrer" @error="previewError = true" />
            </button>
            <video v-else-if="f.kind === 'video'" :src="f.url" controls playsinline preload="none" :aria-label="f.name" @error="previewError = true"></video>
            <audio v-else-if="f.kind === 'audio'" :src="f.url" controls preload="none" :aria-label="f.name" @error="previewError = true"></audio>
          </template>
          <dl>
            <div v-if="f.at"><dt>{{ uiText('生成时间') }}</dt><dd>{{ formatFullTimeMin(f.at) }}</dd></div>
            <div v-if="messages[f.turn]?.replyModel?.model"><dt>{{ uiText('模型') }}</dt><dd>{{ messages[f.turn].replyModel?.model }}</dd></div>
            <div v-if="f.savedPath"><dt>{{ uiText('保存位置') }}</dt><dd dir="auto">{{ f.savedPath }}</dd></div>
          </dl>
          <div class="output-actions">
            <a v-if="directOutputUrl(f.url, origin)" class="dock-action file-download" :href="f.url" :download="f.name" :aria-label="uiText('下载 {0}', [f.name])">
              <span aria-hidden="true" v-html="ICONS.download"></span>{{ uiText('下载') }}
            </a>
            <RemoteOutputDownload v-else :url="f.url" :name="f.name" />
            <ModelPreview v-if="isModelDoc(f)" :url="f.url" :name="f.name" :reduce-motion="reduceMotionActive" />
            <button type="button" class="dock-action file-locate" @click="emit('locate', f.turn)">{{ uiText('定位原文') }}</button>
          </div>
        </div>
      </div>
      <button v-if="filtered.length > limit" type="button" class="dock-action more" @click="limit += 24">{{ uiText('显示更多文件') }}</button>
    </template>
  </DockSection>
</template>

<style scoped>
.wb-file { align-items: baseline; }
.wb-file .dock-icon { align-self: flex-start; margin-top: 2px; }
.filename { unicode-bidi: plaintext; }
.output-image, img, video, audio { display: block; width: 100%; min-width: 0; }
.output-image { cursor: zoom-in; }
img, video { max-height: min(190px, 30vh); border-radius: 6px; object-fit: contain; }
audio { height: 36px; }
dl, dd, .preview-error { margin: 0; }
dl > div { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding-block: 3px; }
dt { color: var(--fg-faint); flex: none; max-width: 42%; }
dd { text-align: end; min-width: 0; user-select: text; }
.output-actions { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; }
.file-download { display: inline-flex; align-items: center; gap: 5px; }
.file-download span { display: grid; }
.file-download :deep(svg) { width: 14px; height: 14px; }
</style>
