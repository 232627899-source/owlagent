<!-- 应用内选文件夹：系统的选择窗口用不了时顶上。列的是运行 OwlAgent 那台电脑上的文件夹，只列目录名，不读内容。 -->
<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { computed, nextTick, onMounted, ref } from 'vue';
import { browseDir, type BrowseResult } from '../api/kbtask';
import { serviceHost } from '../utils/deviceAccess';
import { onEnter } from '../utils/panelStack';
import { ICONS } from '../utils/icons';
import type { FolderRequest } from '../utils/folderChoice';

const props = defineProps<{ request: FolderRequest }>();
const here = ref<BrowseResult>({ path: '', parent: null, dirs: [] });
const typed = ref('');
const loading = ref(false);
const failure = ref('');
const list = ref<HTMLElement>();
let turn = 0;
// 点开头的是系统隐藏目录，选资料时用不上。要去的话可以在上面直接填路径。
const folders = computed(() => here.value.dirs.filter(d => !d.name.startsWith('.')));

async function go(path: string): Promise<void> {
  const mine = ++turn;
  loading.value = true;
  failure.value = '';
  try {
    const r = await browseDir(path);
    if (mine !== turn) return;
    if (r.error) { failure.value = r.error; return; }
    here.value = r;
    typed.value = r.path;
    await nextTick();
    list.value?.scrollTo({ top: 0 });
  } catch (e) {
    if (mine === turn) failure.value = (e as Error).message || uiText('读取文件夹失败，请重试。');
  } finally {
    if (mine === turn) loading.value = false;
  }
}
onMounted(async () => {
  await go(props.request.start);
  if (failure.value && props.request.start) await go('');
});
</script>

<template>
  <div class="sub-overlay" v-backdrop-close="() => request.done('')">
    <div class="sub-card picker" role="dialog" aria-modal="true" aria-label="选择文件夹">
      <header class="ph">
        <strong>选择文件夹</strong>
        <button type="button" class="x" aria-label="关闭" @click="request.done('')" v-html="ICONS.close"></button>
      </header>
      <p v-if="request.note" class="note">{{ request.note }}</p>
      <div class="where">
        <button type="button" class="mini" :disabled="loading || here.parent === null" @click="go(here.parent || '')">上一级</button>
        <input v-model="typed" class="in" type="text" spellcheck="false" aria-label="文件夹路径" :placeholder="serviceHost + '上的文件夹路径'"
               @keydown.enter="onEnter($event, () => go(typed.trim()))" />
        <button type="button" class="mini" :disabled="loading || typed.trim() === here.path" @click="go(typed.trim())">打开</button>
      </div>
      <p v-if="failure" class="fail" role="alert">{{ failure }}</p>
      <ul ref="list" class="folders" :aria-busy="loading">
        <li v-for="d in folders" :key="d.path">
          <button type="button" class="folder" :disabled="loading" @click="go(d.path)">
            <span class="ic" aria-hidden="true" v-html="ICONS.folder"></span>{{ d.name }}
          </button>
        </li>
        <li v-if="!folders.length" class="empty" role="status">{{ loading ? '正在读取…' : '这里没有子文件夹' }}</li>
      </ul>
      <footer class="end">
        <span class="chosen">{{ here.path || '点一个文件夹进入' }}</span>
        <button type="button" class="mini" @click="request.done('')">取消</button>
        <button type="button" class="ok" :disabled="!here.path || loading" @click="request.done(here.path)">选这个文件夹</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.picker { display: flex; flex-direction: column; }
.note, .fail { margin: 0 0 12px; color: var(--fg-dim); }
.fail { color: var(--danger); }
.where, .end { display: flex; align-items: center; gap: 8px; }
.in { flex: 1; min-width: 0; }
.folders {
  flex: 1; min-height: 160px; max-height: 46dvh; margin: 12px 0 14px; padding: 6px; overflow-y: auto; list-style: none;
  border-radius: var(--ui-radius); background: var(--tile-bg);
}
.folder {
  display: flex; align-items: center; gap: 10px; width: 100%; min-height: 32px; padding: 5px 10px;
  border: 0; border-radius: 7px; color: var(--fg); background: transparent; font-size: var(--font-control);
  text-align: left; overflow-wrap: anywhere; cursor: pointer;
}
.folder:hover { background: var(--chip-bg); }
.folder:focus-visible { outline-offset: -3px; }
.ic { flex: none; width: 17px; height: 17px; color: var(--action-ink); }
.ic :deep(svg) { display: block; width: 100%; height: 100%; }
.chosen { flex: 1; min-width: 0; color: var(--fg-dim); font-size: var(--font-caption); overflow-wrap: anywhere; }
.mini, .ok { flex: none; min-height: 34px; padding-inline: 16px; }
.ok {
  padding-block: 6px; border: 0; border-radius: var(--button-radius); color: #fff; background: var(--primary-fill);
  font-size: var(--font-caption); font-weight: 600; cursor: pointer;
}
.ok:enabled:hover { background: var(--primary-hover); }
.mini:disabled, .ok:disabled { opacity: .5; cursor: default; }
@media (hover: none) { .folder, .mini, .ok { min-height: 40px; } }
@media (max-width: 480px) { .end { flex-wrap: wrap; } .chosen { flex-basis: 100%; } .end button { flex: 1; } }
</style>
