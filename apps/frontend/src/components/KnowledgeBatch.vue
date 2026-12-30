<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { KnowledgeEntry } from '../api/knowledge';
import { deleteManyKnowledge, deleteManySharedKnowledge, importKnowledge, importSharedKnowledge } from '../api/knowledge';
import { extractFileText } from '../utils/docextract';
import { importGroups, matchesBatch, scanDocuments, selectRows, type BatchRow } from '../utils/knowledgeBatch';
import { useNativeDialog } from '../utils/nativeDialog';
import { ICONS } from '../utils/icons';

const props = defineProps<{ files: File[] | null; entries: KnowledgeEntry[]; shared: boolean }>();
const emit = defineEmits<{ close: []; updated: [entries: KnowledgeEntry[]] }>();
const importing = props.files !== null;
const scope = props.shared ? '共享知识库' : '我的知识库';
const dialog = ref<HTMLDialogElement>();
const list = ref<HTMLElement>();
const cancel = ref<HTMLButtonElement>();
const query = ref('');
const rows = shallowRef<BatchRow[]>([]);
const selected = shallowRef(new Set<string>());
const scanning = ref(importing);
const scanned = ref(0);
const writing = ref(false);
const submitted = ref(0);
const confirming = ref(false);
const error = ref('');
const finished = ref(false);
const saved = ref(0);
const identical = ref(0);
const ignored = ref(false);
const pageSize = ref(50);
const controller = new AbortController();
const issueCount = computed(() => rows.value.filter(row => row.blocked).length);
const picked = computed(() => rows.value.filter(row => selected.value.has(row.id)));
const visible = computed(() => {
  if (confirming.value) return picked.value;
  return rows.value.filter(row => (!ignored.value || row.blocked) && matchesBatch(row, query.value));
});
const selectable = computed(() => visible.value.filter(row => !row.blocked));
const checked = computed(() => selectable.value.filter(row => selected.value.has(row.id)).length);
const folder = props.files?.[0]?.webkitRelativePath?.split('/')[0];
const name = importing ? (folder ? '导入文件夹' : '批量导入文件') : '批量删除';
const action = computed(() => importing ? (uiText('导入') + ' ') + selected.value.size + (' ' + uiText('条')) : (uiText('删除') + ' ') + selected.value.size + (' ' + uiText('条')));
const summary = computed(() => {
  if (!importing) return (uiText('已删除') + ' ') + saved.value + (' ' + uiText('条资料'));
  const skipped = issueCount.value + identical.value;
  const omitted = (props.files?.length || 0) - saved.value - skipped;
  return (uiText('已导入') + ' ') + saved.value + (' ' + uiText('条资料')) + (skipped ? (uiText('，跳过') + ' ') + skipped + (' ' + uiText('份文件')) : '') +
    (finished.value && omitted > 0 ? (uiText('，另有') + ' ') + omitted + (' ' + uiText('份未选')) : '');
});
function updateSelection(items: BatchRow[], event: Event) {
  error.value = '';
  selected.value = selectRows(selected.value, items, (event.target as HTMLInputElement).checked);
}
function onlyResults() {
  error.value = '';
  selected.value = selectRows(new Set(), selectable.value, true);
}
function close() {
  if (writing.value) return;
  if (confirming.value && !finished.value) {
    error.value = '';
    confirming.value = false;
  } else emit('close');
}
watch([query, ignored, confirming], () => {
  pageSize.value = 50;
  if (list.value) list.value.scrollTop = 0;
});
const { show } = useNativeDialog(dialog, close);
onMounted(async () => {
  show();
  if (props.files) {
    try {
      const result = await scanDocuments(props.files, props.entries, extractFileText, controller.signal, n => { scanned.value = n; });
      if (controller.signal.aborted) return;
      rows.value = result.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
      selected.value = selectRows(new Set(), result, true);
    } catch {
      error.value = uiText('未能读完文件夹，请重新选择。');
    } finally {
      scanning.value = false;
    }
  } else {
    rows.value = props.entries.map(entry => ({ id: entry.id, title: entry.title, source: entry.source || '' }));
  }
});
onBeforeUnmount(() => controller.abort());

async function submit() {
  if (writing.value || scanning.value || ignored.value || !picked.value.length) return;
  if (!importing && !confirming.value) {
    confirming.value = true;
    await nextTick();
    cancel.value?.focus();
    return;
  }
  submitted.value = selected.value.size;
  writing.value = true;
  error.value = '';
  try {
    if (importing) {
      const upload = props.shared ? importSharedKnowledge : importKnowledge;
      for (const group of importGroups(picked.value)) {
        if (controller.signal.aborted) return;
        const items = group.map(({ title, content, source }) => ({ title, content, source }));
        const result = await upload({ kind: 'owlagent-knowledge-package', version: 1, items }, { default: 'keep' });
        if (!result.ok || result.imported + result.skippedDup !== items.length) throw new Error(uiText('部分资料未写入，请重试。'));
        saved.value += result.imported;
        identical.value += result.skippedDup;
        emit('updated', result.entries);
        selected.value = selectRows(selected.value, group, false);
        const completed = new Set(group.map(row => row.id));
        rows.value = rows.value.filter(row => !completed.has(row.id));
      }
    } else {
      const remove = props.shared ? deleteManySharedKnowledge : deleteManyKnowledge;
      const result = await remove(picked.value.map(row => row.id));
      if (!result.ok) throw new Error(uiText('删除失败，请重试。'));
      saved.value = result.removed;
      emit('updated', result.entries);
      const remaining = new Set(result.entries.map(entry => entry.id));
      selected.value = new Set([...selected.value].filter(id => remaining.has(id)));
      if (selected.value.size) throw new Error(uiText('仍有部分资料未删除，请核对后重试。'));
    }
    finished.value = true;
    await nextTick();
    dialog.value?.querySelector<HTMLButtonElement>('.done')?.focus();
  } catch (err) {
    error.value = (saved.value ? summary.value + '。' : '') + ((err as Error)?.message || uiText('操作失败，请重试。'));
  } finally {
    writing.value = false;
  }
}
</script>

<template>
  <dialog ref="dialog" class="kb-batch" aria-labelledby="batch-title" @keydown.stop @cancel.self.prevent="close">
    <header class="ph">
      <strong id="batch-title">{{ name }}</strong>
      <span>{{ scope }}</span>
      <button type="button" class="x" aria-label="关闭" :disabled="writing" @click="close" v-html="ICONS.close"></button>
    </header>
    <div v-if="scanning" class="status" role="status">
      <strong>正在读取 {{ folder || '所选文件' }}</strong>
      <progress :value="scanned" :max="files?.length"></progress>
      {{ scanned }} / {{ files?.length }} 份文件
    </div>
    <div v-else-if="finished" class="status" role="status">
      <svg width="34" height="34" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="16" cy="16" r="14"/><path d="m9 16 5 5 9-10"/>
      </svg>
      <strong>{{ summary }}</strong>
      <span>{{ importing ? '已保存到' + scope + '。' : '电脑里的原文件已保留。' }}</span>
    </div>
    <template v-else>
      <div class="intro">
        <template v-if="confirming">
          <strong>确认删除选中的 {{ selected.size }} 条资料？</strong>
          <p>{{ shared ? '删除后所有用户都无法再使用这些共享资料。' : '删除后无法撤销。' }}不会删除电脑里的原文件。</p>
        </template>
        <template v-else>
          <template v-if="importing">
            <strong class="folder" :title="folder">{{ folder || '所选文件' }} · {{ files?.length }} 份文件</strong>
            <p>每份文件存为一条资料。同名但内容不同的会分别保留。{{ shared ? '导入后所有用户可见。' : '' }}</p>
          </template>
          <p v-else>按标题或来源筛选，勾选要从{{ scope }}删除的资料。</p>
          <input v-model="query" class="in filter" type="search" :disabled="writing" placeholder="搜索标题、文件名或文件夹" aria-label="筛选资料" />
          <div class="tools">
            <label v-if="!ignored">
              <input type="checkbox" :disabled="writing || !selectable.length" :checked="!!checked && checked === selectable.length"
                :indeterminate="checked > 0 && checked < selectable.length" @change="updateSelection(selectable, $event)" />
              {{ query.trim() ? '全选结果' : '全选' }}（{{ selectable.length }}）
            </label>
            <button v-if="query.trim() && !ignored && selectable.length" type="button" class="link" :disabled="writing" @click="onlyResults">仅选搜索结果</button>
            <button v-else-if="issueCount" class="link" type="button" :disabled="writing" :aria-pressed="ignored" @click="ignored = !ignored">
              {{ ignored ? '返回全部' : '查看跳过的 ' + issueCount + ' 份' }}
            </button>
          </div>
        </template>
      </div>
      <div ref="list" class="batch-list">
        <p v-if="!visible.length" class="empty">没有匹配的资料</p>
        <label v-for="row in visible.slice(0,pageSize)" :key="row.id" class="batch-row" :class="{ skipped: row.blocked }">
          <input v-if="!confirming && !row.blocked" type="checkbox" :disabled="writing" :checked="selected.has(row.id)"
            :aria-label="row.source || row.title" @change="updateSelection([row], $event)" />
          <span v-else class="mark" aria-hidden="true">{{ row.blocked ? '–' : '•' }}</span>
          <span class="file">
            <b>{{ row.title }}</b>
            <span v-if="row.source">{{ row.source }}</span>
          </span>
          <span v-if="row.blocked || row.note" class="reason">{{ row.blocked || row.note }}</span>
        </label>
        <button v-if="visible.length > pageSize" class="link more" type="button" @click="pageSize += 50">显示更多（还剩 {{ visible.length - pageSize }} 条）</button>
      </div>
    </template>
    <footer>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="ops">
        <template v-if="finished">
          <button type="button" class="mini ok done" @click="close">完成</button>
        </template>
        <template v-else>
          <span v-if="writing && importing" role="status">已处理 {{ submitted - selected.size }} / {{ submitted }}</span>
          <span v-else-if="!scanning && !confirming" role="status">已选 {{ selected.size }} 条</span>
          <button v-if="!writing" ref="cancel" class="mini" type="button" :disabled="writing" @click="close">{{ confirming ? '返回' : '取消' }}</button>
          <button v-if="!scanning" class="mini submit" :class="importing ? 'ok' : 'danger'" type="button" :disabled="!selected.size || writing || ignored" @click="submit">
            {{ writing ? (importing ? '正在导入…' : '正在删除…') : confirming ? '确认删除' : action }}
          </button>
        </template>
      </div>
    </footer>
  </dialog>
</template>

<style scoped>
.kb-batch {
  width: min(620px, 100vw - 24px); max-width: none; max-height: calc(100dvh - 24px); margin: auto; padding: 0;
  border: 0; border-radius: var(--ui-panel-radius); color: var(--fg); background: var(--dialog-surface); box-shadow: var(--ui-shadow);
  font: inherit; font-size: var(--font-control); overflow-wrap: anywhere; overscroll-behavior: contain;
}
.kb-batch[open] { display: flex; flex-direction: column; }
/* 老一点的浏览器里，弹窗背后那层读不到主题变量，用逗号后面的颜色压暗。 */
.kb-batch::backdrop { background: var(--overlay-bg, #0000003d); }
header, footer, .intro { flex: none; padding: 12px 20px; }
header { border-bottom: 1px solid var(--line-soft); }
header span, p, .file span, .ops span, .status span { color: var(--fg-dim); font-size: var(--font-caption); }
p { margin: 3px 0; line-height: 1.6; }
.intro { padding-bottom: 6px; }
.intro strong, .status strong { font-size: 15px; font-weight: 600; }
.status { display: grid; justify-items: center; gap: 10px; padding: 34px 18px; text-align: center; }
.status svg { color: var(--ok); }
progress { width: 65%; accent-color: var(--primary-fill); }
/* 搜索框用胶囊。选择器写长一点，才盖得过弹窗里输入框的公共样式。 */
.kb-batch .intro input.filter { width: 100%; margin-top: 10px; padding-inline: 14px; border-color: transparent; border-radius: var(--button-radius); background-color: var(--chip-bg); }
.kb-batch .intro input.filter:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background-color: var(--input-bg); }
.tools, .ops, label { display: flex; align-items: center; gap: 9px; }
.tools { flex-wrap: wrap; min-height: 40px; margin-top: 4px; row-gap: 0; }
.tools label, .link { min-height: 38px; font-size: var(--font-caption); cursor: pointer; }
.link { margin-left: auto; padding: 0; border: none; color: var(--action-ink); background: none; font-weight: 500; }
.link:hover:not(:disabled) { color: color-mix(in srgb, var(--action-ink) 72%, var(--fg)); }
.link:disabled { opacity: .5; }
.batch-list { max-height: 46dvh; padding-inline: 12px; overflow-y: auto; overscroll-behavior: contain; border-top: 1px solid var(--line-soft); }
.batch-row { padding: 10px 8px; border-bottom: 1px solid var(--line-soft); }
.batch-row:last-of-type { border-bottom: none; }
.batch-row:has(input) { cursor: pointer; }
.batch-row:has(input):hover { background: color-mix(in srgb, var(--fg) 4%, transparent); }
.file { flex: 1; min-width: 0; }
.file b { display: block; font-weight: 500; }
.file span { display: block; margin-top: 2px; }
input[type='checkbox'], .mark { flex: none; width: 17px; height: 17px; margin: 0; text-align: center; cursor: pointer; }
.mark, .skipped { color: var(--fg-dim); }
.reason { max-width: 30%; color: var(--action-ink); font-size: var(--font-caption); }
.skipped .reason { color: var(--fg-dim); }
.more { display: block; margin: 6px auto; }
.empty { padding: 24px 0; }
footer { border-top: 1px solid var(--line-soft); }
footer p { max-height: 15dvh; margin-bottom: 8px; overflow: auto; color: var(--danger); }
.ops { flex-wrap: wrap; justify-content: flex-end; }
.ops span { margin-right: auto; }
.ops .mini { min-height: 34px; padding-inline: 18px; }
.ops .mini:is(.ok, .danger):not(:disabled) { color: #fff; background: var(--primary-fill); }
.ops .mini.ok:hover:not(:disabled) { background: var(--primary-hover); }
/* 这一下真的删，用实心红。 */
.ops .mini.danger:not(:disabled) { background: var(--danger-fill); }
.ops .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }
.ops .submit:disabled { opacity: .5; }
@media (hover: none) {
  .ops .mini { min-height: 40px; }
}
@media (max-width: 560px) {
  header, footer, .intro { padding-inline: 14px; }
  .batch-list { padding-inline: 6px; }
  .ops { gap: 6px; }
  .ops .mini { padding-inline: 14px; }
  .batch-row { display: grid; grid-template-columns: 17px minmax(0, 1fr); row-gap: 2px; }
  .reason { grid-column: 2; max-width: none; }
}
@media (max-height: 520px) {
  .intro { padding-block: 5px; }
  .folder { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .kb-batch .intro input.filter { margin-top: 2px; }
  .batch-list { min-height: 90px; max-height: none; }
  .ops { gap: 6px; }
  .tools { margin-top: 0; }

  header, footer { position: sticky; z-index: 1; background: var(--dialog-surface); padding-block: 5px; }
  header { top: 0; }
  footer { bottom: 0; }
}
@media (min-width: 540px) and (max-height: 520px) {
  .intro { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 14px; }
  .intro > p, .intro > strong { grid-column: 1 / -1; }
  .tools { gap: 15px; }
}
</style>
