<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ref, computed, onMounted, nextTick } from 'vue';
import type { KnowledgeEntry } from '../api/knowledge';
import { createKbFileImport, MAX_DOC_CHARS } from '../utils/kbcrud';
import { DOC_IMPORT_ACCEPT, extractFileText } from '../utils/docextract';
import { ICONS } from '../utils/icons';
import { useNativeDialog } from '../utils/nativeDialog';

const props = defineProps<{ entry?: KnowledgeEntry; shared: boolean; saving: boolean; error: string }>();
const emit = defineEmits<{ close: []; save: [] }>();
const fTitle = defineModel<string>('title', { required: true });
const fContent = defineModel<string>('content', { required: true });
const fSource = defineModel<string>('source', { required: true });
const dialog = ref<HTMLDialogElement>();
const fileInput = ref<HTMLInputElement>();
const discard = ref(false);
const keep = ref<HTMLButtonElement>();
const overLimit = computed(() => fContent.value.length > MAX_DOC_CHARS);
let lastField: HTMLElement | null = null;
const dirty = computed(() => fTitle.value !== (props.entry?.title ?? '') ||
  fContent.value !== (props.entry?.content ?? '') || fSource.value !== (props.entry?.source ?? ''));
const error = ref('');
const importing = ref(false);
const importTotal = ref(0);
const importN = ref(0);
const onImportFile = createKbFileImport({ importing, importTotal, importN, error, fContent, fTitle, fSource }, extractFileText);
const locked = computed(() => props.saving || importing.value);
const heading = computed(() => (props.entry ? uiText('编辑') : uiText('添加')) + (props.shared ? uiText('共享知识') : uiText('知识')));
function requestClose() {
  if (locked.value) return;
  if (!dirty.value) return emit('close');
  if (!discard.value && document.activeElement instanceof HTMLElement) lastField = document.activeElement;
  discard.value = !discard.value;
  nextTick(() => (discard.value ? keep.value : lastField?.isConnected ? lastField : dialog.value?.querySelector('textarea'))?.focus());
}
const { show } = useNativeDialog(dialog, requestClose);
onMounted(show);
</script>

<template>
  <dialog ref="dialog" class="kb-editor" aria-labelledby="kb-edit-heading" @keydown.stop @cancel.self.prevent="requestClose">
    <header class="ph">
      <strong id="kb-edit-heading">{{ heading }}</strong>
      <button type="button" class="x" aria-label="关闭编辑器" :disabled="locked" @click="requestClose" v-html="ICONS.close"></button>
    </header>
    <div class="fields" @input="discard = false">
      <p v-if="shared" class="notice">保存后，所有用户都可以查看这条资料。</p>
      <label for="kb-title">标题</label>
      <input id="kb-title" v-model="fTitle" maxlength="120" class="in" autofocus placeholder="填写便于检索的标题" :disabled="locked" />
      <div class="body-head">
        <label for="kb-content">正文</label>
        <button type="button" class="import-doc" :disabled="locked" @click="fileInput?.click()">
          <span aria-hidden="true" v-html="ICONS.files"></span>
          {{ importing ? '正在导入 ' + importN + '/' + importTotal : '从文档导入' }}
        </button>
        <input ref="fileInput" hidden type="file" multiple :accept="DOC_IMPORT_ACCEPT" @change="onImportFile" />
      </div>
      <textarea id="kb-content" v-model="fContent" class="in" :aria-invalid="overLimit" aria-describedby="kb-count"
        placeholder="粘贴正文，或选择一份或多份文档。导入内容会追加到末尾。" :disabled="locked" />
      <div class="meta">
        <span v-if="fSource" class="source" :title="fSource">{{ fSource }}</span>
        <span id="kb-count">{{ fContent.length }} 字符</span>
      </div>
      <div v-if="entry?.tags.length" class="tags">保留标签　{{ entry.tags.join('、') }}</div>
    </div>
    <footer>
      <p v-if="overLimit" role="alert">正文最多 {{ MAX_DOC_CHARS }} 字符。请删减 {{ fContent.length - MAX_DOC_CHARS }} 字符，或分成多条添加。</p>
      <p v-else-if="props.error || error" role="alert">{{ props.error || error }}</p>
      <div v-if="discard" class="ops">
        <strong>放弃未保存的修改？</strong>
        <button type="button" class="mini danger" :disabled="locked" @click="emit('close')">放弃修改</button>
        <button ref="keep" type="button" class="mini ok" @click="requestClose">继续编辑</button>
      </div>
      <div v-else class="ops factions">
        <button type="button" class="mini" :disabled="locked" @click="requestClose">取消</button>
        <button type="button" class="mini ok" :disabled="locked || overLimit || !dirty || !fTitle.trim() || !fContent.trim()" @click="emit('save')">
          {{ saving ? '正在保存…' : entry ? '保存修改' : '确定添加' }}
        </button>
      </div>
    </footer>
  </dialog>
</template>

<style scoped>
.kb-editor {
  width: min(610px, 100vw - 24px); max-width: none; max-height: calc(100dvh - 24px); margin: auto; padding: 0;
  border: 0; border-radius: var(--ui-panel-radius); color: var(--fg); background: var(--dialog-surface); box-shadow: var(--ui-shadow);
  font: inherit; font-size: var(--font-control); overflow: hidden; overflow-wrap: anywhere;
}
.kb-editor[open] { display: flex; flex-direction: column; }
/* 老一点的浏览器里，弹窗背后那层读不到主题变量，用逗号后面的颜色压暗。 */
.kb-editor::backdrop { background: var(--overlay-bg, #0000003d); }
header, footer, .fields { padding: 16px 20px; }
.body-head, .meta, .ops, .import-doc { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* 导入按钮的字要和输入框右边对齐，悬停的底色多出 10px，由这一行伸进留白里放。 */
.body-head { margin-right: -10px; }
header { padding-block: 12px; border-bottom: 1px solid var(--line-soft); }
.fields { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
label { font-weight: 600; }
.in { width: 100%; }
input.in { margin: 6px 0 14px; }
textarea.in { display: block; height: clamp(130px, 36dvh, 396px); min-height: 100px; margin-top: 5px; resize: vertical; }
.notice, .meta, .tags { color: var(--fg-dim); font-size: var(--font-caption); }
.notice { margin: 0 0 12px; }
.meta, .tags { margin-top: 6px; }
.meta span:last-child { flex: none; margin-left: auto; font-variant-numeric: tabular-nums; }
.source { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.import-doc {
  min-height: 32px; padding: 0 10px; border: 0; border-radius: var(--button-radius); color: var(--action-ink);
  background: none; font-size: var(--font-caption); font-weight: 500; cursor: pointer;
}
.import-doc:hover:not(:disabled) { background: var(--chip-bg); }
.import-doc:disabled { opacity: .5; }
.import-doc span, .import-doc :deep(svg) { display: block; width: 16px; height: 16px; }
footer { flex: none; max-height: 44dvh; overflow: auto; padding-block: 12px; border-top: 1px solid var(--line-soft); }
footer p { margin: 0 0 8px; color: var(--danger); }
.ops { flex-wrap: wrap; justify-content: flex-end; }
.ops strong { margin-right: auto; font-weight: 600; }
.ops .mini { min-height: 34px; padding-inline: 18px; }
.ops .mini:disabled { opacity: .5; }
.ops .mini.ok { color: #fff; background: var(--primary-fill); }
.ops .mini.ok:hover:not(:disabled) { background: var(--primary-hover); }
@media (hover: none) {
  .ops .mini, .import-doc { min-height: 40px; }
}
@media (max-width: 560px) {
  header, footer, .fields { padding-inline: 14px; }
  .ops strong { width: 100%; }
}
@media (max-height: 440px) {
  header, footer, .fields { padding-block: 6px; }
}
</style>
