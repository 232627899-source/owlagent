<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { copyText } from '../../utils/clipboard';
import { useNativeDialog } from '../../utils/nativeDialog';

const props = defineProps<{ table: HTMLTableElement }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement>();
const viewport = ref<HTMLElement>();
const previousRow = ref<HTMLButtonElement>();
const nextRow = ref<HTMLButtonElement>();
const { show, hide } = useNativeDialog(dialog, close);
const rowIndex = ref(0);
const feedback = ref('');
// 在点击展开时读取当前表格的纯文本，保留原消息中的链接、格式和滚动位置。
const textOf = (row: HTMLTableRowElement) => Array.from(row.cells, cell => cell.innerText.trim());
const headings = textOf(props.table.rows[0]);
const rows = Array.from(props.table.tBodies).flatMap(body => Array.from(body.rows, textOf));
const byRow = ref(rows.length > 0 && window.innerWidth < 720);
const current = computed(() => rows[rowIndex.value] || []);
const label = (index: number) => headings[index] || uiText('第{0}列', [index + 1]);

function close() {
  hide();
  emit('close');
}
function step(offset: number) {
  const next = Math.max(0, Math.min(rows.length - 1, rowIndex.value + offset));
  if (next === rowIndex.value) return;
  // 按钮即将禁用时先把键盘焦点交给正文，否则浏览器会把焦点移出弹窗。
  const boundary = next === 0 ? previousRow.value : next === rows.length - 1 ? nextRow.value : undefined;
  if (boundary && document.activeElement === boundary) viewport.value?.focus({ preventScroll: true });
  rowIndex.value = next;
}
function onArrow(event: KeyboardEvent) {
  if (!byRow.value || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  step(event.key === 'ArrowLeft' ? -1 : 1);
}
async function copy() {
  const index = rowIndex.value;
  const one = byRow.value;
  const text = one
    ? current.value.map((v, i) => label(i) + '　' + v).join('\n')
    : [headings, ...rows].map(row => row.map(v => v.replace(/[\r\n\t]+/g, ' ')).join('\t')).join('\n');
  const ok = await copyText(text);
  if (one === byRow.value && index === rowIndex.value) feedback.value = ok ? uiText('已复制') : uiText('请手动选择复制');
}
watch([rowIndex, byRow], async () => {
  feedback.value = '';
  await nextTick();
  const box = viewport.value;
  if (!box) return;
  box.scrollTop = 0;
  if (!byRow.value && rowIndex.value > 0) {
    const row = box.querySelectorAll('tbody tr')[rowIndex.value];
    row?.scrollIntoView({ block: 'center' });
  }
});
onMounted(show);
</script>

<template>
  <dialog ref="dialog" class="table-reader" aria-label="查看表格" @cancel.self.prevent="close"
    @keydown.left.right="onArrow">
    <header>
      <strong>表格</strong>
      <span>{{ rows.length }}行 · {{ headings.length }}列</span>
      <button type="button" class="close-reader" aria-label="关闭表格" @click="close">×</button>
    </header>
    <div class="reader-tools">
      <div v-if="rows.length" class="reader-modes" role="group" aria-label="查看方式">
        <button type="button" :aria-pressed="!byRow" @click="byRow = false">整表</button>
        <button type="button" :aria-pressed="byRow" @click="byRow = true">逐行</button>
      </div>
      <button class="reader-copy" type="button" aria-live="polite" @click="copy">
        {{ feedback || (byRow ? '复制此行' : '复制表格') }}
      </button>
    </div>
    <div ref="viewport" class="reader-body" tabindex="0" role="region" :aria-label="byRow ? '本行内容' : '完整表格'">
      <dl v-if="byRow">
        <div v-for="(value, index) in current" :key="index">
          <dt>{{ label(index) }}</dt>
          <dd>{{ value || '—' }}</dd>
        </div>
      </dl>
      <table v-else>
        <thead><tr><th v-for="(_, index) in headings" :key="index" scope="col">{{ label(index) }}</th></tr></thead>
        <tbody>
          <tr v-for="(row, i) in rows" :key="i">
            <td v-for="(value, j) in row" :key="j">{{ value }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <footer v-if="byRow">
      <button ref="previousRow" type="button" :disabled="rowIndex === 0" @click="step(-1)">上一行</button>
      <span aria-live="polite" aria-atomic="true">{{ $ui('第 {0} / {1} 行', [rowIndex + 1, rows.length]) }}</span>
      <button ref="nextRow" type="button" :disabled="rowIndex === rows.length - 1" @click="step(1)">下一行</button>
    </footer>
  </dialog>
</template>

<style scoped>
.table-reader {
  width: min(96vw, 1280px);
  max-width: none;
  max-height: 94dvh;
  padding: 0;
  margin: auto;
  border: 1px solid var(--tile-line);
  border-radius: var(--ui-panel-radius);
  background: var(--dialog-surface);
  color: var(--fg);
  font-size: var(--font-control);
  overflow: hidden;
}
.table-reader[open] { display: flex; flex-direction: column; }
.table-reader::backdrop { background: var(--overlay-bg); }
header, footer, .reader-tools, .reader-modes { display: flex; align-items: center; flex: none; }
header, footer, .reader-tools { padding-inline: var(--ui-gutter); gap: 8px; }
header { padding-block: 10px 6px; }
header strong { font-size: var(--ui-title); }
header span, footer span { color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.reader-tools { padding-bottom: 12px; justify-content: space-between; }
button {
  padding: 0 10px;
  min-height: 36px;
  font: inherit;
  color: var(--action-ink);
  background: transparent;
  border-radius: var(--control-radius);
  border: none;
  cursor: pointer;
}
button:disabled { color: var(--fg-faint); cursor: default; opacity: .65; }
button:enabled:hover { background: var(--chip-bg); }
button:focus-visible, .reader-body:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.close-reader { margin-left: auto; color: var(--fg-dim); font-size: 24px; min-width: 36px; }
.reader-modes { padding: 3px; background: var(--tile-bg); border-radius: var(--ui-radius); }
.reader-modes button { color: var(--fg-dim); min-width: 60px; }
.reader-modes [aria-pressed="true"] { color: var(--fg); background: var(--page-bg); box-shadow: 0 1px 4px #0002; }
.reader-copy { margin-left: auto; }
.reader-body { overflow: auto; overscroll-behavior: contain; border-top: 1px solid var(--line-soft); }
table { width: 100%; border-spacing: 0; }
th, td, dl > div { padding: 12px 16px; border-bottom: 1px solid var(--line-soft); overflow-wrap: anywhere; }
th, td { text-align: left; vertical-align: top; min-width: 7em; }
th { background: var(--tile-bg); position: sticky; top: 0; z-index: 1; font-weight: 600; }
tbody tr:hover { background: var(--ui-muted); }
dl { margin: 0; }
dl > div { display: grid; grid-template-columns: minmax(0, 30%) minmax(0, 1fr); gap: 16px; }
dt { color: var(--fg-dim); }
dd { margin: 0; white-space: pre-wrap; }
footer { justify-content: space-between; padding-block: 8px; border-top: 1px solid var(--line-soft); }
@media (max-width: 720px) {
  .table-reader { width: calc(100vw - 16px); border-radius: 16px; }
  button { min-height: 40px; padding-inline: 8px; }
  .reader-modes button { min-width: 52px; }
  footer { padding-inline: 8px; }
}
@media (max-height: 680px) {
  dl > div { padding-block: 8px; }
}
</style>
