<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import * as api from '../api/knowledge';
import type { KnowledgeEntry, KnowledgeSearchHit, VectorStatus } from '../api/knowledge';
import { useAuthStore } from '../stores/auth';
import { onEnter, onEscape } from '../utils/panelStack';
import { vectorSubtext } from '../utils/vectorSource';
import { useKbCrud, knowledgeChanges, MAX_DOC_CHARS } from '../utils/kbcrud';
import { ICONS } from '../utils/icons';
import ImportExportPanel from './ImportExportPanel.vue';
import KnowledgeEditor from './KnowledgeEditor.vue';
import KnowledgeBatch from './KnowledgeBatch.vue';

// 父组件在切库时按库重新挂载，两个库不共享结果、草稿或待确认操作。
const { shared } = defineProps<{ shared: boolean }>();
const auth = useAuthStore();
const canManage = computed(() => !shared || auth.user?.role === 'admin');
const subscribed = ref(true);
const entries = ref<KnowledgeEntry[]>([]);
const visibleEntries = computed(() => canManage.value ? entries.value : entries.value.filter(entry => entry.enabled));
const disabledCount = computed(() => visibleEntries.value.filter(entry => !entry.enabled).length);
const byId = computed(() => new Map(visibleEntries.value.map(entry => [entry.id, entry])));
const loading = ref(true);
const error = ref('');
const busy = ref(false);
const bulkBusy = ref(false);
const locked = computed(() => busy.value || bulkBusy.value);
const searchQuery = ref('');
const searchHits = ref<KnowledgeSearchHit[] | null>(null);
const searching = ref(false);
const searchInput = ref<HTMLInputElement>();
const showForm = ref(false);
const editId = ref<string | null>(null);
const fTitle = ref('');
const fContent = ref('');
const fSource = ref('');
const confirmDel = ref<string | null>(null);
const confirmDelSource = ref<string | null>(null);
const highlightId = ref<string | null>(null);
const opened = ref(new Set<string>());
const editError = ref('');
const importOpen = ref(false);
const picker = ref<HTMLInputElement>();
const batchFiles = ref<File[] | null>();
const supportsFolders = 'webkitdirectory' in document.createElement('input');
function chooseFolder(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length || !canManage.value || locked.value) return;
  resetConfirm();
  importOpen.value = false;
  batchFiles.value = files;
}
function onBatchUpdated(value: KnowledgeEntry[]) {
  entries.value = value;
  const retained = new Set(value.map(entry => entry.id));
  opened.value = new Set([...opened.value].filter(id => retained.has(id)));
  if (vec.value?.enabled) void refreshVector();
}
const encoder = new TextEncoder();
const kbItems = computed(() => entries.value.map(e => ({ id: e.id, name: e.title, size: encoder.encode(e.content).length })));
const prefix = shared ? 'skb-entry-' : 'kb-entry-';

const {
  stripMd, preview, kbExportAll, kbExportSelected, kbPreview, kbRunImport,
  delBySource, doSearch, clearSearch, del, toggle, openCreate, openEdit, cancelForm, sameSourceCount, locateEntry,
} = useKbCrud(
  { entries, error, busy, bulkBusy, searchQuery, searchHits, searching, showForm, editId, fTitle, fContent, fSource, confirmDel, confirmDelSource, highlightId },
  {
    exportAll: shared ? api.exportSharedKnowledge : api.exportKnowledge,
    exportSelected: shared ? api.exportSelectedSharedKnowledge : api.exportSelectedKnowledge,
    previewImport: shared ? api.previewImportSharedKnowledge : api.previewImportKnowledge,
    runImport: shared ? api.importSharedKnowledge : api.importKnowledge,
    deleteMany: shared ? api.deleteManySharedKnowledge : api.deleteManyKnowledge,
    search: shared ? api.searchSharedKnowledge : api.searchKnowledge,
    remove: shared ? api.removeSharedKnowledge : api.removeKnowledge,
    setEnabled: shared ? api.setSharedKnowledgeEnabled : api.setKnowledgeEnabled,
  }, { entryDomPrefix: prefix },
);

const vec = ref<VectorStatus>();
const statusBusy = ref(false);
let timer: number | undefined;
let generation = 0;
let disposed = false;
async function refreshVector() {
  if (shared || disposed) return;
  window.clearTimeout(timer);
  const current = ++generation;
  try {
    const result = await api.getVectorStatus();
    if (disposed || current !== generation) return;
    vec.value = result;
  } catch {
    if (disposed || current !== generation) return;
  }
  const v = vec.value;
  if (v?.building || v?.embedding?.rebuilding || v?.embedding?.stale || v?.embedding?.failed) {
    timer = window.setTimeout(refreshVector, 1500);
  }
}
onBeforeUnmount(() => {
  disposed = true;
  window.clearTimeout(timer);
});

async function load() {
  loading.value = true;
  error.value = '';
  try {
    if (shared) {
      const data = await api.listSharedKnowledge();
      entries.value = data.entries;
      subscribed.value = data.subscribed;
    } else {
      entries.value = (await api.listKnowledge()).entries;
    }
  } catch (err) {
    error.value = (err as Error).message || uiText('知识库加载失败');
  } finally {
    loading.value = false;
  }
}
onMounted(() => { void load(); void refreshVector(); });
async function changeStatus() {
  if (statusBusy.value || vec.value?.building) return;
  statusBusy.value = true;
  error.value = '';
  try {
    if (shared) subscribed.value = (await api.setSharedSubscription(!subscribed.value)).subscribed;
    else {
      if (vec.value?.enabled) await api.disableVector();
      else await api.enableVector();
      await refreshVector();
    }
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    statusBusy.value = false;
  }
}
function onKbImported() {
  clearSearch();
  void load();
  if (vec.value?.enabled) void refreshVector();
}
function resetConfirm() {
  confirmDel.value = confirmDelSource.value = null;
}
function clearQuery() {
  clearSearch();
  searchInput.value?.focus({ preventScroll: true });
}
function readEntry(id: string) {
  if (!byId.value.has(id)) return;
  resetConfirm();
  opened.value.add(id);
  locateEntry(id);
  nextTick(() => document.getElementById(prefix + id)?.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true }));
}
const original = ref<KnowledgeEntry>();
function startEdit(entry?: KnowledgeEntry) {
  if (!canManage.value || locked.value) return;
  resetConfirm();
  original.value = entry;
  editError.value = '';
  if (entry) openEdit(entry);
  else openCreate();
}
async function save() {
  if (locked.value || !canManage.value || !fTitle.value.trim() || !fContent.value.trim() || fContent.value.length > MAX_DOC_CHARS) return;
  const changes = knowledgeChanges(original.value, fTitle.value, fContent.value, fSource.value);
  if (!Object.keys(changes).length) return cancelForm();
  busy.value = true;
  editError.value = '';
  try {
    const update = shared ? api.updateSharedKnowledge : api.updateKnowledge;
    const create = shared ? api.createSharedKnowledge : api.createKnowledge;
    const result = editId.value ? await update(editId.value, changes) : await create(changes);
    entries.value = result.entries;
    const creating = !editId.value;
    cancelForm();
    if (creating) locateEntry(result.entry.id);
    if (vec.value?.enabled) void refreshVector();
  } catch (err) {
    editError.value = (err as Error).message || uiText('保存失败，请重试');
  } finally {
    busy.value = false;
  }
}

function riskFlagText(flag: string): string {
  return (
    {
      'injection-instruction': '疑似夹带对 AI 的指令',
      'secret-pattern': '疑似密钥/凭据',
      'hidden-text': '隐藏文本（零宽字符/注释藏字）',
      'suspicious-link': '异常外链',
    }[flag] || flag
  );
}
/** 管理员逐条审阅放行 / 撤销（后端 adminOnly 仍是权威闸）。 */
async function toggleRisk(e: KnowledgeEntry): Promise<void> {
  if (!shared || !canManage.value || locked.value) return;
  busy.value = true;
  error.value = '';
  try {
    entries.value = (await api.reviewSharedRisk(e.id, !e.risk?.reviewed)).entries;
  } catch (err) {
    error.value = (err as Error).message;
  }
  busy.value = false;
}

// 尽量让整条资料可见。横屏空间不足时，优先保留本次展开的部分。
function reveal(section: HTMLElement | null) {
  const row = section?.closest('.kb-row');
  const panel = row?.closest('.panel');
  const bar = panel?.querySelector('.kb-bar');
  if (!section || !row || !panel || !bar) return;
  const top = bar.getBoundingClientRect().bottom + 6;
  const bottom = panel.getBoundingClientRect().bottom - 6;
  const bounds = row.getBoundingClientRect();
  const target = bounds.height <= bottom - top ? bounds : section.getBoundingClientRect();
  const delta = target.top < top || target.height > bottom - top
    ? target.top - top
    : Math.max(0, target.bottom - bottom);
  if (delta) panel.scrollBy({ top: delta, behavior: 'instant' });
}
function showRisk(event: Event) {
  const details = event.currentTarget as HTMLDetailsElement;
  if (details.open) reveal(details.closest('.kb-risk'));
}
function askDelete(id: string, sameSource = false) {
  confirmDel.value = sameSource ? null : id;
  confirmDelSource.value = sameSource ? id : null;
  nextTick(() => reveal(document.getElementById(prefix + id)?.querySelector<HTMLElement>('.kb-delete') ?? null));
}
async function setExpanded(id: string, event: Event) {
  const details = event.currentTarget as HTMLDetailsElement;
  if (!details.open) {
    opened.value.delete(id);
    return;
  }
  if (opened.value.has(id)) return;
  opened.value.add(id);
  await nextTick();
  if (details.open && details.isConnected) reveal(details);
}
function newer(entry: KnowledgeEntry) {
  return entry.supersededBy && byId.value.get(entry.supersededBy)?.enabled;
}
function onSearchEscape(event: KeyboardEvent) {
  if (searchQuery.value) onEscape(event, clearQuery);
}
</script>

<template>
  <div class="kb-body">
    <div v-if="loading" class="kb-empty" role="status">正在加载知识库…</div>
    <template v-else>
      <div class="kb-bar">
        <div class="searchbar">
          <span class="glyph" aria-hidden="true" v-html="ICONS.search"></span>
          <input ref="searchInput" v-model="searchQuery" type="text" class="in" autocomplete="off"
            :aria-label="shared ? '检索共享知识库' : '检索我的知识库'" placeholder="输入关键词"
            @input="resetConfirm" @keydown.enter="onEnter($event, doSearch)" @keydown.esc="onSearchEscape" />
          <button v-if="searchQuery" type="button" class="kb-clear" aria-label="清空检索" @click="clearQuery">×</button>
          <button type="button" class="go" :disabled="searching || !searchQuery.trim()" @click="doSearch">检索</button>
        </div>
        <button v-if="canManage" type="button" class="add" :disabled="locked" :aria-label="shared ? '添加共享知识' : '添加新知识'" @click="startEdit()">
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>添加
        </button>
      </div>
      <p v-if="error" class="kb-error" role="alert">{{ error }}</p>
      <div v-if="searching" class="kb-empty" role="status">正在检索…</div>
      <section v-else-if="searchHits" class="results">
        <div class="kb-line">
          <strong role="status">找到 {{ searchHits.length }} 条资料</strong>
          <button class="text-action" type="button" @click="clearQuery">返回全部</button>
        </div>
        <p v-if="!searchHits.length" class="kb-empty">换个关键词试试，或返回全部资料。</p>
        <ul v-else class="kb-list">
          <li v-for="hit in searchHits" :key="hit.id" class="kb-row">
            <div class="kb-line"><strong>{{ hit.title }}</strong><span>相关度 {{ hit.score }}</span></div>
            <p class="snippet selectable">{{ stripMd(hit.snippet) }}</p>
            <div v-if="hit.source" class="source">{{ hit.source }}</div>
            <div v-if="hit.tags?.length" class="kb-tags"><span v-for="tag in hit.tags" :key="tag">{{ tag }}</span></div>
            <button v-if="byId.has(hit.id)" type="button" class="text-action" @click="readEntry(hit.id)">查看原文</button>
          </li>
        </ul>
      </section>
      <template v-else>
        <div v-if="shared || vec?.available" class="kb-setting">
          <div>
            <strong>{{ shared ? '在我的对话中使用共享资料' : '智能检索' }}</strong>
            <p v-if="shared">{{ subscribed ? '回答时可引用共享资料。' : '已关闭，仅影响我的对话。' }}{{ canManage ? '你可以维护全员资料。' : '资料由管理员维护。' }}</p>
            <p v-else-if="vec">{{ vectorSubtext(vec) }}</p>
          </div>
          <button type="button" class="kb-switch" role="switch" :aria-label="shared ? '在我的对话中使用共享资料' : '智能检索'"
            :aria-checked="shared ? subscribed : !!vec?.enabled" :disabled="statusBusy || vec?.building" @click="changeStatus"></button>
        </div>
        <div class="kb-tools">
          <span class="kb-total">共 {{ visibleEntries.length }} 条<span v-if="disabledCount"> · {{ disabledCount }} 条已停用</span></span>
          <div v-if="canManage" class="kb-bulk-tools">
            <input ref="picker" type="file" hidden multiple :webkitdirectory="supportsFolders ? '' : undefined" @change="chooseFolder" />
            <button class="text-action folder-pick" :disabled="locked" type="button" @click="picker?.click()">
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round">
                <path d="M3 19V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M12 17v-6m-3 3 3-3 3 3"/>
              </svg>{{ supportsFolders ? '导入文件夹' : '批量导入文件' }}
            </button>
            <button v-if="entries.length" class="text-action batch-remove" type="button" :disabled="locked"
              @click="resetConfirm(); importOpen = false; batchFiles = null">批量删除</button>
            <div class="kb-count">
              <button type="button" class="text-action" :aria-expanded="importOpen" :disabled="locked" @click="importOpen = !importOpen">
                导入与导出<span class="glyph" aria-hidden="true" v-html="ICONS.down"></span>
              </button>
            </div>
          </div>
        </div>
        <ImportExportPanel v-if="canManage && importOpen" class="io-panel"
          :entity-label="shared ? '共享知识' : '知识'" file-noun="知识库包" package-kind="owlagent-knowledge-package"
          :items="kbItems" :can-export="!!entries.length" :disabled="locked" :export-all="kbExportAll" :export-selected="kbExportSelected"
          :preview="kbPreview" :run-import="kbRunImport" @imported="onKbImported" />
        <div v-if="!visibleEntries.length" class="kb-empty">
          <span class="glyph" v-html="ICONS.book" aria-hidden="true"></span>
          <strong>{{ shared ? '暂无共享资料' : '还没有添加资料' }}</strong>
          <p v-if="canManage">点击“添加”导入文档或粘贴正文。{{ shared ? '共享资料可供所有用户查看。' : '这些资料保存在你的账号下，回答时可引用。' }}</p>
          <p v-else>管理员添加资料后，你可以在这里查阅。</p>
        </div>
        <ul v-else class="kb-list">
          <li v-for="entry in visibleEntries" :id="prefix + entry.id" :key="entry.id"
            class="kb-row" :class="{ hl: highlightId === entry.id }">
            <details class="kb-entry" :open="opened.has(entry.id)" @toggle="setExpanded(entry.id, $event)">
              <summary>
                <span class="glyph paper" aria-hidden="true" v-html="ICONS.files"></span>
                <span class="kb-heading">
                  <strong dir="auto">{{ entry.title }}</strong>
                  <span class="source"><span v-if="entry.source" :title="entry.source">{{ entry.source }}</span>{{ entry.content.length }} 字符</span>
                </span>
                <span class="glyph caret" aria-hidden="true" v-html="ICONS.down"></span>
              </summary>
              <div v-if="opened.has(entry.id)" class="kb-full selectable" tabindex="0">
                <p v-if="entry.source" class="full-source">来源　{{ entry.source }}</p>{{ entry.content }}
              </div>
            </details>
            <div v-if="!entry.enabled || entry.risk || newer(entry)" class="flags">
              <span v-if="!entry.enabled">已停用</span>
              <span v-if="entry.risk" class="flag-risk">{{ entry.risk.level === 'high-risk' ? '高风险' : '可疑' }}{{ shared && entry.risk.reviewed ? ' · 已审阅' : '' }}</span>
              <button v-if="newer(entry)" type="button" class="text-action" @click="readEntry(entry.supersededBy!)">已被取代，查看新版</button>
            </div>
            <p v-if="!opened.has(entry.id)" class="epreview">{{ preview(entry.content) }}</p>
            <div v-if="entry.risk" class="kb-risk">
              <details @toggle="showRisk">
                <summary>查看命中片段（{{ entry.risk.hitCount ?? entry.risk.hits?.length ?? 0 }} 处）</summary>
                <ul>
                  <li v-for="(hit, index) in entry.risk.hits" :key="index">
                    第 {{ hit.chunkIndex + 1 }} 段 · {{ riskFlagText(hit.flag) }}　{{ hit.snippet }}
                  </li>
                </ul>
                <p v-if="(entry.risk.hitCount || 0) > (entry.risk.hits?.length || 0)">仅列出前 {{ entry.risk.hits?.length || 0 }} 处</p>
              </details>
              <p v-if="!shared">仅提示风险，这条资料仍参与检索。</p>
              <template v-else-if="entry.risk.level === 'high-risk'">
                <label v-if="canManage">
                  <input type="checkbox" :checked="!!entry.risk.reviewed" :disabled="locked" @change="toggleRisk(entry)" />
                  已审阅，允许检索。命中风险的段落仍会排除。
                </label>
                <p v-else>{{ entry.risk.reviewed ? '管理员已审阅，检索时会排除风险段落。' : '管理员审阅前，这条资料不会用于对话。' }}</p>
              </template>
            </div>
            <div class="kb-line foot">
              <div v-if="entry.tags?.length" class="kb-tags"><span v-for="tag in entry.tags" :key="tag">{{ tag }}</span></div>
              <div v-if="canManage" class="kb-actions">
                <button type="button" :disabled="locked" @click="startEdit(entry)">编辑</button>
                <button type="button" :disabled="locked" @click="toggle(entry)">{{ entry.enabled ? '停用' : '启用' }}</button>
                <button type="button" :disabled="locked" class="remove" aria-label="删除" title="删除" @click="askDelete(entry.id)">
                  <span class="glyph" aria-hidden="true" v-html="ICONS.trash"></span>
                </button>
              </div>
            </div>
            <div v-if="canManage && (confirmDel === entry.id || confirmDelSource === entry.id)" class="kb-delete" role="group" aria-label="确认删除">
              <template v-if="confirmDelSource === entry.id">
                <p>删除来自“{{ entry.source }}”的全部 {{ sameSourceCount(entry.source) }} 条资料？</p>
                <button class="mini danger" :disabled="locked" @click="delBySource(entry.source)">确认全部删除</button>
              </template>
              <template v-else>
                <p>删除“{{ entry.title }}”？{{ shared ? '所有用户都将无法使用这条资料。' : '' }}</p>
                <button class="mini danger" :disabled="locked" @click="del(entry.id)">确认删除</button>
                <button v-if="sameSourceCount(entry.source) > 1" class="mini" :disabled="locked"
                  @click="askDelete(entry.id, true)">查看同来源删除选项（{{ sameSourceCount(entry.source) }} 条）</button>
              </template>
              <button class="mini" :disabled="locked" @click="resetConfirm">取消</button>
            </div>
          </li>
        </ul>
      </template>
      <KnowledgeBatch v-if="batchFiles !== undefined && canManage" :files="batchFiles" :entries="entries" :shared="shared"
        @updated="onBatchUpdated" @close="batchFiles = undefined" />
      <KnowledgeEditor v-if="showForm && canManage" v-model:title="fTitle" v-model:content="fContent" v-model:source="fSource"
        :shared="shared" :entry="original" :saving="busy" :error="editError" @save="save" @close="cancelForm" />
    </template>
  </div>
</template>

<style scoped>
.kb-body { font-size: var(--font-control); line-height: 1.6; overflow-wrap: anywhere; }
.kb-body strong { font-weight: 600; color: var(--fg); }
.kb-body p { margin: 0; }
button, summary { cursor: pointer; }
/* 不加权重：公共的 .mini 按钮要能盖过这一条。 */
:where(button) { border: none; color: inherit; background: none; font: inherit; padding: 0; }
button:disabled { cursor: default; opacity: .5; }
.kb-full:focus-visible { outline: 3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset: 1px; }
.kb-bar, .kb-setting, .kb-line, .kb-actions, .kb-entry > summary, .searchbar, .text-action, .kb-tags, .flags, .kb-delete {
  display: flex; align-items: center; gap: 8px; min-width: 0;
}
.kb-bar { position: sticky; top: 62px; z-index: 3; margin-top: -8px; padding-block: 8px; background: var(--dialog-surface); }
.kb-bar .add { flex: none; gap: 4px; margin: 0; padding: 7px 16px 7px 12px; }
.searchbar {
  flex: 1; gap: 4px; padding: 0 4px 0 12px; border: 1px solid transparent; border-radius: var(--button-radius); background: var(--chip-bg);
}
.searchbar:focus-within { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background: var(--input-bg); box-shadow: var(--focus-ring); }
.kb-bar .searchbar input.in { flex: 1; width: 0; min-height: 34px; padding: 5px 2px; border: none; outline: none; background: transparent; box-shadow: none; }
.go, .kb-clear { flex: none; min-height: 28px; padding-inline: 12px; border-radius: var(--button-radius); color: var(--action-ink); font-weight: 500; }
.kb-clear { width: 28px; padding: 0; color: var(--fg-dim); font-size: 17px; line-height: 1; }
.go:not(:disabled):hover, .kb-clear:hover { background: var(--chip-bg); }
.glyph, .glyph :deep(svg) { width: 16px; height: 16px; display: block; flex: none; color: var(--fg-dim); }
.kb-line, .flags, .kb-tags, .kb-delete { flex-wrap: wrap; }
.kb-line, .kb-setting { justify-content: space-between; color: var(--fg-dim); font-size: var(--font-caption); }
.kb-setting { gap: 16px; margin: 6px 0 8px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.kb-setting strong { font-size: var(--font-control); }
.kb-setting p { margin-top: 2px; }
/* 按钮本身比画出来的开关大一圈，手指好点。 */
.kb-switch { position: relative; flex: none; width: 44px; height: 42px; border-radius: 12px; }
.kb-switch::before { content: ''; position: absolute; inset: 9px 1px; border-radius: 999px; background: var(--switch-off); transition: background .18s; }
.kb-switch::after {
  content: ''; position: absolute; top: 11px; left: 3px; width: 20px; height: 20px; border-radius: 50%;
  background: #fff; box-shadow: 0 1px 3px #0000003d; transition: transform .18s;
}
.kb-switch[aria-checked='true']::before { background: var(--switch-on); }
.kb-switch[aria-checked='true']::after { transform: translateX(18px); }
/* Windows 高对比度模式会抹掉底色，补上边框和系统色，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .kb-switch::before { border: 1px solid ButtonText; }
  .kb-switch[aria-checked='true']::before { background: Highlight; }
  .kb-switch::after { background: ButtonText; }
}
.text-action { gap: 4px; min-height: 36px; color: var(--action-ink); font-weight: 500; }
.text-action:hover:not(:disabled) { color: color-mix(in srgb, var(--action-ink) 72%, var(--fg)); }
/* 折叠箭头朝右是收起，朝下是展开。 */
.text-action[aria-expanded] .glyph, .caret { transform: rotate(-90deg); transition: transform .18s; }
.text-action[aria-expanded='true'] .glyph, .kb-entry[open] .caret { transform: none; }
.kb-tools, .kb-bulk-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 0 16px; }
.kb-tools { padding: 4px 0; min-height: 40px; color: var(--fg-dim); font-size: var(--font-caption); }
.kb-total { margin-right: auto; }
.kb-tools .text-action { min-height: 38px; white-space: nowrap; }
.kb-tools .batch-remove, .kb-count .text-action { color: var(--fg-dim); }
.kb-count .text-action:hover:not(:disabled) { color: var(--fg); }
.kb-tools .batch-remove:hover:not(:disabled) { color: var(--danger); }
@media (max-width: 560px) {
  .kb-bulk-tools { width: 100%; justify-content: space-between; column-gap: 6px; }
  .kb-total { padding-top: 4px; }
}
.kb-error { color: var(--danger); padding: 8px 0; }
.kb-empty { text-align: center; padding: 38px 12px; color: var(--fg-dim); }
.kb-empty .glyph, .kb-empty :deep(svg) { width: 28px; height: 28px; margin: 0 auto 12px; }
.kb-empty p { margin: 6px auto 0; max-width: 320px; }
.kb-list { margin: 0; padding: 0; list-style: none; }
/* 摘要、标签、正文都和标题左边对齐，不缩到图标底下。窄屏地方不够，从最左边排起。 */
.kb-row { --lead: 68px; border-top: 1px solid var(--line-soft); padding: 14px 2px 10px; scroll-margin-block: 20px; }
.kb-row > :is(.epreview, .flags, .foot) { padding-left: var(--lead); }
:is(.kb-full, .kb-row > .kb-risk, .kb-row > .kb-delete) { margin-left: var(--lead); }
.kb-row.hl { border-color: transparent; background: var(--ui-selected); border-radius: 10px; box-shadow: 0 0 0 5px var(--ui-selected); }
.kb-entry { scroll-margin-block: 7px; }
summary { list-style: none; border-radius: 7px; }
summary::-webkit-details-marker { display: none; }
.caret { order: -1; }
.paper { display: grid; place-items: center; width: 34px; height: 38px; margin-right: 2px; background: var(--chip-bg); border-radius: 8px; }
.paper :deep(svg) { width: 19px; height: 19px; }
.kb-heading { min-width: 0; flex: 1; }
.kb-heading strong, .results strong { display: block; font-size: 15px; line-height: 1.55; }
.kb-heading strong { text-wrap: balance; }
.kb-entry > summary:hover strong { color: var(--action-ink); }
.source { display: flex; gap: 10px; white-space: nowrap; margin-top: 3px; color: var(--fg-dim); font-size: var(--font-caption); }
.source span, .results .source { display: block; overflow: hidden; text-overflow: ellipsis; }
.kb-row .epreview, .snippet, .kb-full { color: var(--fg-dim); line-height: 1.75; margin-top: 9px; }
.kb-row .epreview { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.kb-full { padding: 12px 16px; border-radius: var(--ui-radius); color: var(--fg); background: var(--tile-bg); white-space: pre-wrap; max-height: min(44dvh, 430px); overflow-y: auto; overscroll-behavior: contain; }
.kb-full .full-source { color: var(--fg-dim); margin-bottom: 8px; font-size: var(--font-caption); }
.foot { margin-top: 8px; }
.foot:empty { display: none; }
.kb-tags, .flags { gap: 5px; }
.kb-tags span, .flags > span { padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; }
.flags { margin-top: 8px; font-size: var(--font-caption); }
.flags .text-action { min-height: 24px; }
.results .kb-tags { margin-top: 8px; }
.io-panel { margin-bottom: 14px; }
.flags > .flag-risk { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.kb-actions { gap: 2px; margin-left: auto; }
.kb-actions button { min-height: 32px; padding: 0 11px; border-radius: var(--button-radius); }
.kb-actions button:hover:not(:disabled) { background: var(--chip-bg); }
.kb-actions button:first-child { color: var(--action-ink); font-weight: 500; }
.kb-actions .remove { width: 32px; padding: 0 8px; }
.kb-actions .remove:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 9%, transparent); }
.kb-actions .remove:hover:not(:disabled) .glyph { color: var(--danger); }
.kb-delete, .kb-risk { margin-top: 8px; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); }
.kb-delete { justify-content: flex-end; }
.kb-delete p { width: 100%; color: var(--fg); }
/* 这一下真的删，用实心红，放在最右边。 */
.kb-delete .mini.danger { order: 1; color: #fff; background: var(--danger-fill); }
.kb-delete .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }
.kb-risk summary { padding-block: 5px; font-weight: 500; }
.kb-risk summary::before {
  content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 9px 2px 2px; border: solid var(--fg-dim);
  border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); transition: transform .18s;
}
.kb-risk details[open] > summary::before { transform: translateY(-2px) rotate(45deg); }
.kb-risk ul { margin: 5px 0 10px; padding-left: 17px; }
@media (hover: none) {
  .go, .kb-clear, .kb-bar .add { min-height: 40px; }
  .kb-clear { width: 40px; }
  .text-action, .flags .text-action, .kb-tools .text-action, .kb-actions button { min-height: 40px; }
  .kb-actions .remove { display: grid; place-items: center; width: 40px; }
}
@media (max-width: 700px) {
  .kb-bar { top: 56px; }
  .kb-row { --lead: 0px; }
  .kb-actions button { min-height: 40px; }
  .kb-actions .remove { width: 40px; display: grid; place-items: center; }
}
@media (max-width: 360px) {
  .searchbar { padding-left: 8px; }
  .searchbar .glyph { display: none; }
  .kb-bar .add { padding-inline: 8px 12px; }
  .go { padding-inline: 8px; }
}
@media (max-height: 510px) {
  .kb-bar { top: 44px; padding-block: 5px; }
  .kb-full { max-height: min(37dvh, max(80px, 100dvh - 208px)); }
  .kb-row { scroll-margin-block: 3px; padding-block: 8px; }
}
</style>
