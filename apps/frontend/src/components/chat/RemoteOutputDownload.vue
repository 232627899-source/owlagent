<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import { copyText } from '../../utils/clipboard';
import { saveBlob } from '../../utils/textfile';
import { ICONS } from '../../utils/icons';

const props = defineProps<{ url: string; name: string }>();
const active = shallowRef<AbortController>();
const failed = ref(false);
const copied = ref<boolean>();
function cancel() {
  active.value?.abort();
  active.value = undefined;
}
onBeforeUnmount(cancel);
watch(() => props.url, () => {
  cancel();
  failed.value = false;
  copied.value = undefined;
});

async function download() {
  if (active.value) return cancel();
  const { url, name } = props;
  const op = new AbortController();
  active.value = op;
  failed.value = false;
  copied.value = undefined;
  const timeout = setTimeout(() => op.abort(), 120_000);
  try {
    // 只在用户点击时请求外链，不传账号信息或会话来源。浏览器不允许跨域读取时保留当前页面。
    const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: op.signal });
    if (!response.ok) throw new Error(String(response.status));
    const blob = await response.blob();
    if (active.value === op && props.url === url) saveBlob(blob, name);
  } catch {
    if (active.value === op) failed.value = true;
  } finally {
    clearTimeout(timeout);
    if (active.value === op) active.value = undefined;
  }
}
async function copyLink() {
  const url = props.url;
  const ok = await copyText(url);
  if (props.url === url) copied.value = ok;
}
</script>

<template>
  <button type="button" class="dock-action file-download" @click="download"
    :aria-label="active ? uiText('取消') : uiText('下载 {0}', [name])">
    <span v-if="!active" aria-hidden="true" v-html="ICONS.download"></span>
    {{ active ? uiText('下载中…') + ' ' + uiText('取消') : uiText('下载') }}
  </button>
  <div v-if="failed" class="download-error" role="status">
    {{ uiText('无法直接下载，可复制文件链接。') }}
    <button type="button" class="dock-action" @click="copyLink">{{ copied ? uiText('已复制') : uiText('复制链接') }}</button>
    <input v-if="copied === false" readonly :value="url" :aria-label="uiText('复制失败，请手动复制')" @focus="($event.target as HTMLInputElement).select()" />
  </div>
</template>

<style scoped>
.file-download { display: inline-flex; align-items: center; gap: 5px; }
.file-download span { display: grid; }
.file-download :deep(svg) { width: 14px; height: 14px; }
.download-error { width: 100%; overflow-wrap: anywhere; color: var(--fg-faint); }
.download-error input { width: 100%; min-width: 0; }
</style>
