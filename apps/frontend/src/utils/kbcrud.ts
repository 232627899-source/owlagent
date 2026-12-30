import { ui as uiText } from '../i18n/ui.js';
// 私有库和共享库共用条目操作，接口由当前库传入。
import { watch, type Ref } from 'vue';
import { createFocusHighlight } from './focusitem';
import { stripMarkdownToText } from './markdown';
import type { KnowledgeEntry, KnowledgeSearchHit, KnowledgeInput } from '../api/knowledge';
import type { NormalizedPreview, ImportResolution, ImportReceiptLike, ExportablePackage, ImportItemStatus } from '../api/import-export';

// 编辑器只维护标题、正文和文档名。不要向服务端提交未编辑的标签、风险审阅结果等字段。
export function knowledgeChanges(original: KnowledgeEntry | undefined, title: string, content: string, source: string): KnowledgeInput {
  const patch: KnowledgeInput = {};
  if (!original || title !== original.title) patch.title = title.trim();
  if (!original || content !== original.content) patch.content = content.trim();
  if (source !== (original?.source ?? '')) patch.source = source.trim();
  return patch;
}

/** 两库各自的 API 函数面（函数体完全同形、只是命名空间不同）。 */
export interface KbCrudApi {
  exportAll(): Promise<ExportablePackage>;
  exportSelected(ids: string[]): Promise<ExportablePackage>;
  previewImport(pkg: unknown): Promise<{
    items: Array<{ title: string; status: ImportItemStatus; existingLen?: number; incomingLen?: number }>;
    counts: NormalizedPreview['counts'];
    conflictNames: string[];
  }>;
  runImport(pkg: unknown, resolution?: ImportResolution): Promise<ImportReceiptLike>;
  deleteMany(ids: string[]): Promise<{ entries: KnowledgeEntry[] }>;
  search(q: string): Promise<{ results: KnowledgeSearchHit[] }>;
  remove(id: string): Promise<{ entries: KnowledgeEntry[] }>;
  setEnabled(id: string, enabled: boolean): Promise<{ entries: KnowledgeEntry[] }>;
}

/** 组件注入的条目区 refs（两库共用）。 */
export interface KbCrudRefs {
  entries: Ref<KnowledgeEntry[]>;
  error: Ref<string>;
  busy: Ref<boolean>;
  bulkBusy: Ref<boolean>;
  searchQuery: Ref<string>;
  searchHits: Ref<KnowledgeSearchHit[] | null>;
  searching: Ref<boolean>;
  showForm: Ref<boolean>;
  editId: Ref<string | null>;
  fTitle: Ref<string>;
  fContent: Ref<string>;
  fSource: Ref<string>;
  confirmDel: Ref<string | null>;
  confirmDelSource: Ref<string | null>;
  highlightId: Ref<string | null>;
}

export interface KbCrudLocateOpts {
  entryDomPrefix: string;
}

export function useKbCrud(refs: KbCrudRefs, api: KbCrudApi, locate: KbCrudLocateOpts) {
  const { entries, error, busy, bulkBusy, searchQuery, searchHits, searching, showForm, editId, fTitle, fContent, fSource, confirmDel, confirmDelSource, highlightId } = refs;

  /** 去 Markdown 记号、折成干净一行（给人看的预览，别露出 # * ` > 机器记号，铁律5c）。 */
  function stripMd(s: string): string {
    return stripMarkdownToText(s); // 统一走 utils/markdown（含表格 |---| 处理），与对话列表预览共用一套口径
  }
  /** 条目正文开头预览：去 Markdown 记号 + 截断到 100 字（多条「XX·第N部分」一眼分得清）。 */
  function preview(c: string): string {
    const s = stripMd(c.slice(0, 1600));
    const chars = Array.from(s);
    return chars.length > 100 || c.length > 1600 ? chars.slice(0, 100).join('') + '…' : s;
  }
  function kbExportAll(): Promise<ExportablePackage> {
    return api.exportAll();
  }
  function kbExportSelected(ids: string[]): Promise<ExportablePackage> {
    return api.exportSelected(ids);
  }
  async function kbPreview(pkg: unknown): Promise<NormalizedPreview> {
    const pv = await api.previewImport(pkg);
    return {
      items: pv.items.map((it) => ({ name: it.title, status: it.status, existingLen: it.existingLen, incomingLen: it.incomingLen })),
      counts: pv.counts,
      conflictNames: pv.conflictNames,
    };
  }
  function kbRunImport(pkg: unknown, resolution?: ImportResolution): Promise<ImportReceiptLike> {
    return api.runImport(pkg, resolution);
  }
  async function delBySource(src?: string) {
    if (!src) return;
    const ids = entries.value.filter((e) => (e.source || '') === src).map((e) => e.id);
    if (!ids.length) {
      confirmDelSource.value = null;
      return;
    }
    bulkBusy.value = true;
    error.value = '';
    try {
      entries.value = (await api.deleteMany(ids)).entries;
    } catch (e) {
      error.value = (e as Error).message;
    }
    bulkBusy.value = false;
    confirmDelSource.value = null;
  }
  let request = 0;
  let searchError = '';
  function resetResults() {
    request++;
    searchHits.value = null;
    searching.value = false;
    if (searchError && error.value === searchError) error.value = '';
    searchError = '';
  }
  // 清空再输入相同关键词时，旧请求也必须作废。
  watch(searchQuery, resetResults, { flush: 'sync' });
  async function doSearch() {
    const q = searchQuery.value.trim();
    if (!q) return resetResults();
    if (searching.value) return;
    resetResults();
    const ticket = request;
    searching.value = true;
    try {
      const { results } = await api.search(q);
      if (ticket === request) searchHits.value = results;
    } catch (e) {
      if (ticket === request) {
        searchError = (e as Error).message || uiText('检索失败，请重试');
        error.value = searchError;
      }
    } finally {
      if (ticket === request) searching.value = false;
    }
  }
  function clearSearch() {
    if (searchQuery.value) searchQuery.value = '';
    else resetResults();
  }
  async function del(id: string) {
    busy.value = true;
    error.value = '';
    try {
      entries.value = (await api.remove(id)).entries;
      confirmDel.value = null;
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  async function toggle(e: KnowledgeEntry) {
    busy.value = true;
    error.value = '';
    try {
      entries.value = (await api.setEnabled(e.id, !e.enabled)).entries;
    } catch (err) {
      error.value = (err as Error).message;
    }
    busy.value = false;
  }
  function openCreate() {
    editId.value = null;
    fTitle.value = '';
    fContent.value = '';
    fSource.value = '';
    showForm.value = true;
  }
  function openEdit(e: KnowledgeEntry) {
    editId.value = e.id;
    fTitle.value = e.title;
    fContent.value = e.content;
    fSource.value = e.source || '';
    showForm.value = true;
  }
  function cancelForm() {
    showForm.value = false;
    editId.value = null;
  }
  function sameSourceCount(src?: string): number {
    if (!src) return 0;
    return entries.value.filter((e) => (e.source || '') === src).length;
  }
  const focusEntry = createFocusHighlight(highlightId, locate.entryDomPrefix, { behavior: 'instant', block: 'start' });
  function locateEntry(id: string) {
    clearSearch();
    focusEntry(id);
  }

  return {
    stripMd, preview,
    kbExportAll, kbExportSelected, kbPreview, kbRunImport,
    delBySource, doSearch, clearSearch, del, toggle,
    openCreate, openEdit, cancelForm, sameSourceCount, locateEntry,
  };
}

/** 文档导入区 refs（两库共用）。 */
export interface KbFileImportRefs {
  importing: Ref<boolean>;
  importTotal: Ref<number>;
  importN: Ref<number>;
  error: Ref<string>;
  fContent: Ref<string>;
  fTitle: Ref<string>;
  fSource: Ref<string>;
}

// 与后端知识库的 MAX_CONTENT 保持一致。
export const MAX_DOC_CHARS = 2000000;

export function createKbFileImport(refs: KbFileImportRefs, extractFileText: (file: File) => Promise<string | null>) {
  const { importing, importTotal, importN, error, fContent, fTitle, fSource } = refs;
  return async function onImportFile(e: Event) {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    input.value = ''; // 重置：同一批可再次选择
    if (!files.length) return;
    importing.value = true;
    importTotal.value = files.length;
    importN.value = 0;
    error.value = '';
    const added: string[] = [];
    const skipped: string[] = [];
    try {
      // 提取互不依赖 → 全部并发（N 份文档只等最慢那份，不再逐份排队；PDF 解析最吃时间，N 大时体感数倍提速·评审登记项落地）。
      // 进度计数随「完成」跳（先后无所谓·单调递增即可）；**拼装严格按原选择顺序**（分段标头/首个标题的语义都不变）。
      const results = await Promise.all(
        files.map(async (file) => {
          let text: string | null;
          let extractErr = '';
          try {
            text = await extractFileText(file);
          } catch (e) {
            text = null;
            // PDF 有密码/加密 → pdfjs 抛 PasswordException：给人话提示，别笼统说"格式不支持"（铁律·错误说人话）。
            if ((e as { name?: string })?.name === 'PasswordException')
              extractErr = uiText('这个 PDF 有密码/已加密，无法读取，请提供无密码版或直接粘贴正文');
          }
          importN.value += 1; // 每完成一份跳一格（完成顺序跳·总数对用户只增不减）
          return { file, text, extractErr };
        }),
      );
      for (const { file, text: raw, extractErr } of results) {
        if (raw === null) {
          skipped.push(`${file.name}（${extractErr || uiText('格式不支持，请粘贴正文')}）`);
          continue;
        }
        const text = raw.trim();
        if (!text) {
          skipped.push(uiText('{0}（没提取到文字，可能是扫描件/空文档/文本框）', [file.name]));
          continue;
        }
        // 多文档时给每份加「# 文件名」分段标头，便于区分来源；单文档直接追加。
        const block = files.length > 1 ? `# ${file.name}\n\n${text}` : text;
        const current = fContent.value.trim() ? fContent.value : '';
        const append = current ? '\n\n' + block : block;
        if (current.length + append.length > MAX_DOC_CHARS) {
          skipped.push(file.name + (uiText('（正文合计超过') + ' ') + MAX_DOC_CHARS + (' ' + uiText('字符，请拆分后添加）')));
          continue;
        }
        fContent.value = current + append;
        added.push(file.name);
        if (!fTitle.value.trim()) fTitle.value = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
      }
      if (!fSource.value.trim() && added.length) {
        fSource.value = (added.length > 1 ? added.join('、') : added[0]).slice(0, 200);
      }
      if (!added.length) error.value = uiText('这些文档都没能导入：') + skipped.join('；');
      else if (skipped.length) error.value = uiText('已导入 {0} 个；{1} 个跳过：{2}', [added.length, skipped.length, skipped.join('；')]);
    } catch (err) {
      error.value = uiText('导入失败：') + (err as Error).message;
    }
    importing.value = false;
  };
}
