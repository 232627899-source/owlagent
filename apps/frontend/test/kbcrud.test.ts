// kbcrud 知识库条目 CRUD 组合式（个人库与共享库）行为测试：
// 假 API 面 + 真 refs 真跑：删/启停/检索/同来源批删/表单开合/同源计数/预览截断/导出与导入透传——两库接线语义钉死。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import { useKbCrud, knowledgeChanges, createKbFileImport, type KbCrudApi } from '../src/utils/kbcrud';
import type { KnowledgeEntry } from '../src/api/knowledge';

function mkEntry(id: string, source = '', enabled = true): KnowledgeEntry {
  return { id, title: 'T' + id, content: 'C' + id, source, enabled } as unknown as KnowledgeEntry;
}

/** 文件选择事件：只带 createKbFileImport 真正读的两样（files / value），类型上按 Event 交给它。 */
function mkFileEvent(target: { files: { name: string }[]; value: string }): Event {
  return { target } as unknown as Event;
}

function mkCrud(apiLog: string[]) {
  const entries = ref<KnowledgeEntry[]>([mkEntry('e1', '手册'), mkEntry('e2', '手册', false), mkEntry('e3', '其它')]);
  const api: KbCrudApi = {
    exportAll: async () => { apiLog.push('exportAll'); return {} as never; },
    exportSelected: async (ids) => { apiLog.push('exportSelected:' + ids.join(',')); return {} as never; },
    previewImport: async () => ({ items: [{ title: 'x', status: 'new' as never }], counts: {} as never, conflictNames: [] }),
    runImport: async () => { apiLog.push('runImport'); return {} as never; },
    deleteMany: async (ids) => { apiLog.push('deleteMany:' + ids.join(',')); return { entries: entries.value.filter((e) => !ids.includes(e.id)) }; },
    search: async (q) => { apiLog.push('search:' + q); return { results: [] }; },
    remove: async (id) => { apiLog.push('remove:' + id); return { entries: entries.value.filter((e) => e.id !== id) }; },
    setEnabled: async (id, en) => { apiLog.push(`setEnabled:${id}:${en}`); return { entries: entries.value.map((e) => (e.id === id ? { ...e, enabled: en } : e)) }; },
  };
  const searchQuery = ref('');
  const searchHits = ref<import('../src/api/knowledge').KnowledgeSearchHit[] | null>(null);
  const searching = ref(false);
  const error = ref('');
  const crud = useKbCrud(
    {
      entries,
      error,
      busy: ref(false),
      bulkBusy: ref(false),
      searchQuery, searchHits, searching,
      showForm: ref(false),
      editId: ref<string | null>(null),
      fTitle: ref(''),
      fContent: ref(''),
      fSource: ref(''),
      confirmDel: ref<string | null>(null),
      confirmDelSource: ref<string | null>(null),
      highlightId: ref<string | null>(null),
    },
    api,
    { entryDomPrefix: 'kb-entry-' },
  );
  return { entries, api, crud, searchQuery, searchHits, searching, error };
}

test('del/toggle：调对应 API 并整体换条目清单', async () => {
  const log: string[] = [];
  const { entries, crud } = mkCrud(log);
  await crud.del('e1');
  assert.deepEqual(log, ['remove:e1']);
  assert.equal(entries.value.length, 2, '删后剩 2 条');
  await crud.toggle(mkEntry('e2', '', false));
  assert.deepEqual(log[1], 'setEnabled:e2:true', '启停把当前态取反传给 API');
});

test('doSearch/clearSearch：空话不打接口·有词走检索·清检索复原', async () => {
  const log: string[] = [];
  const entries = ref<KnowledgeEntry[]>([mkEntry('e1')]);
  const searchQuery = ref('');
  const searchHits = ref(null);
  const crud = useKbCrud(
    {
      entries, error: ref(''), busy: ref(false), bulkBusy: ref(false),
      searchQuery, searchHits, searching: ref(false), showForm: ref(false), editId: ref(null),
      fTitle: ref(''), fContent: ref(''), fSource: ref(''),
      confirmDel: ref(null), confirmDelSource: ref(null), highlightId: ref(null),
    },
    {
      exportAll: async () => ({} as never), exportSelected: async () => ({} as never),
      previewImport: async () => ({ items: [], counts: {} as never, conflictNames: [] }),
      runImport: async () => ({} as never),
      deleteMany: async () => ({ entries: [] }),
      search: async (q: string) => { log.push('search:' + q); return { results: [] }; },
      remove: async () => ({ entries: [] }), setEnabled: async () => ({ entries: [] }),
    },
    { entryDomPrefix: 'kb-entry-' },
  );
  await crud.doSearch();
  assert.equal(log.length, 0, '空话不打接口');
  searchQuery.value = '  销售话术  ';
  await crud.doSearch();
  assert.deepEqual(log, ['search:销售话术'], '有词走检索（去首尾空白）');
  crud.clearSearch();
  assert.equal(searchQuery.value, '', '清检索清词');
  assert.equal(searchHits.value, null, '清检索清结果');
});

test('delBySource：同源批删（空来源早退·无命中不打接口）', async () => {
  const log: string[] = [];
  const { entries, crud } = mkCrud(log);
  await crud.delBySource(undefined);
  await crud.delBySource('不存在的来源');
  assert.equal(log.length, 0, '空来源/无命中不打接口');
  await crud.delBySource('手册');
  assert.deepEqual(log, ['deleteMany:e1,e2'], '同来源两条一起批删');
  assert.equal(entries.value.length, 1);
});

test('表单开合与同源计数：openCreate 清场开单·openEdit 回填·cancelForm 收场', () => {
  const { crud } = mkCrud([]);
  crud.openCreate();
  crud.openEdit(mkEntry('e9', '来源X'));
  crud.cancelForm();
  assert.equal(crud.sameSourceCount('手册'), 2, '同源计数');
  assert.equal(crud.sameSourceCount(undefined), 0);
});

test('导出/导入透传对应 API（两库唯一差别就在这层映射）', async () => {
  const log: string[] = [];
  const { crud } = mkCrud(log);
  await crud.kbExportAll();
  await crud.kbExportSelected(['e1', 'e3']);
  await crud.kbRunImport({}, undefined);
  assert.deepEqual(log, ['exportAll', 'exportSelected:e1,e3', 'runImport']);
});

test('preview：剥 markdown 记号 + 截断 100 字', () => {
  const { crud } = mkCrud([]);
  assert.equal(crud.preview('**重点**开头'), '重点开头');
  const long = '字'.repeat(150);
  assert.equal(crud.preview(long).length, 101, '截断到 100 字+省略号');
});

// —— createKbFileImport（2026-08-25 双头归一）：文件→表单正文导入全链 ——
test('createKbFileImport：多文件逐块追加·标题/来源自动补·失败列入跳过·总长封顶', async () => {
  const importing = ref(false);
  const importTotal = ref(0);
  const importN = ref(0);
  const error = ref('');
  const fContent = ref('已有正文');
  const fTitle = ref('');
  const fSource = ref('');
  const texts: Record<string, string | null> = { 'a.md': '甲内容', 'b.pdf': null, 'c.txt': '乙内容' };
  const onImportFile = createKbFileImport(
    { importing, importTotal, importN, error, fContent, fTitle, fSource },
    async (f) => texts[f.name] ?? null,
  );
  const files = ['a.md', 'b.pdf', 'c.txt'].map((name) => ({ name }));
  const input = { files, value: 'x' };
  await onImportFile(mkFileEvent(input));
  assert.equal(input.value, '', '选完重置可再选同批');
  assert.equal(importing.value, false, '收尾放下导入中');
  assert.equal(importTotal.value, 3);
  assert.ok(fContent.value.includes('已有正文'), '旧正文保留');
  assert.ok(fContent.value.includes('# a.md\n\n甲内容'), '多文件每份带文件名分段标头');
  assert.ok(fContent.value.includes('# c.txt\n\n乙内容'));
  assert.equal(fTitle.value, 'a', '标题取首文件名去扩展名');
  assert.equal(fSource.value, 'a.md、c.txt', '来源只列真导入的');
  assert.ok(error.value.includes('b.pdf'), '读不出的列入跳过话术');
  assert.ok(!fContent.value.includes('b.pdf'), '失败文件不进正文');
});

test('createKbFileImport：全部失败如实报错·空文件批早退', async () => {
  const st = { importing: ref(false), importTotal: ref(0), importN: ref(0), error: ref(''), fContent: ref(''), fTitle: ref(''), fSource: ref('') };
  const onImportFile = createKbFileImport(st, async () => null);
  await onImportFile(mkFileEvent({ files: [{ name: 'x.bin' }], value: '' }));
  assert.ok(st.error.value.startsWith('这些文档都没能导入：'), '全灭如实报');
  st.error.value = '';
  await onImportFile(mkFileEvent({ files: [], value: '' }));
  assert.equal(st.error.value, '', '空批不动');
  assert.equal(st.importing.value, false);
});

test('createKbFileImport·并发提取：后选的先回也按原顺序拼装（进度单调·语义不变）', async () => {
  const st = { importing: ref(false), importTotal: ref(0), importN: ref(0), error: ref(''), fContent: ref(''), fTitle: ref(''), fSource: ref('') };
  const started: string[] = [];
  const resolvers: Record<string, (t: string) => void> = {};
  const extract = (f: File) => new Promise<string | null>((resolve) => {
    started.push(f.name);
    resolvers[f.name] = resolve;
  });
  const onImportFile = createKbFileImport(st, extract);
  const files = ['一.md', '二.md', '三.md'].map((name) => ({ name }));
  const p = onImportFile(mkFileEvent({ files, value: '' }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(started, ['一.md', '二.md', '三.md'], '三份同时起跑（不逐份排队）');
  resolvers['三.md']('第三份内容'); // 故意让最后一份先回
  await new Promise((r) => setTimeout(r, 0));
  resolvers['一.md']('第一份内容');
  resolvers['二.md']('第二份内容');
  await p;
  const order = [st.fContent.value.indexOf('# 一.md'), st.fContent.value.indexOf('# 二.md'), st.fContent.value.indexOf('# 三.md')];
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], '完成乱序但拼装严格按原选择顺序');
  assert.equal(st.importN.value, 3, '进度计数最终到满');
  assert.equal(st.fTitle.value, '一', '首个标题仍取第一份');
});

test('改词后旧响应不能覆盖新的搜索结果或错误状态', async () => {
  const { api, crud, searchQuery, searchHits, searching, error } = mkCrud([]);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  api.search = async (q) => {
    if (q !== '新资料') await delayed;
    if (q === '错误') throw new Error('过期的错误');
    return { results: [{ id: q, title: q, tags: [], snippet: q, score: 1 }] };
  };
  searchQuery.value = '错误';
  const failed = crud.doSearch();
  searchQuery.value = '旧资料';
  const stale = crud.doSearch();
  searchQuery.value = '新资料';
  await crud.doSearch();
  release();
  await Promise.all([stale, failed]);
  assert.equal(searchHits.value?.[0]?.title, '新资料');
  assert.equal(error.value, '');
  assert.equal(searching.value, false);
});

test('清空后再输入同一个词不接收旧响应，重复回车只发一次', async () => {
  const { api, crud, searchQuery, searchHits, searching } = mkCrud([]);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  api.search = async () => { calls++; await pending; return { results: [] }; };
  searchQuery.value = '手册';
  const first = crud.doSearch();
  const duplicate = crud.doSearch();
  crud.clearSearch();
  searchQuery.value = '手册';
  release();
  await Promise.all([first, duplicate]);
  assert.equal(calls, 1);
  assert.equal(searchHits.value, null);
  assert.equal(searching.value, false);
});

test('修改标题时保留标签和正文，未修改的字段不发回服务端', () => {
  const entry = { ...mkEntry('a', '手册'), tags: ['设备', '服务'], content: '正文文档  ' };
  assert.deepEqual(knowledgeChanges(entry, ' 新标题 ', entry.content, '手册'), { title: '新标题' });
  assert.deepEqual(knowledgeChanges(entry, entry.title, '内容更新', '手册'), { content: '内容更新' });
  assert.deepEqual(knowledgeChanges(entry, entry.title, entry.content, '手册'), {});
  assert.deepEqual(knowledgeChanges(undefined, ' 标题 ', ' 正文 ', '历史记事.txt'), { title: '标题', content: '正文', source: '历史记事.txt' });
});

test('长预览保留完整字符，不会截断表情', () => {
  const { crud } = mkCrud([]);
  assert.equal(crud.preview('字'.repeat(99) + '🦉结尾'), '字'.repeat(99) + '🦉…');
});

test('文档超出正文上限时整份跳过，保留原稿，不把未读完的文档列为来源', async () => {
  const draft = '原稿' + 'a'.repeat(1999995);
  const state = {
    importing: ref(false), importTotal: ref(0), importN: ref(0), error: ref(''),
    fContent: ref(draft), fTitle: ref(''), fSource: ref(''),
  };
  const load = createKbFileImport(state, async () => '中文正文');
  await load(mkFileEvent({ files: [{ name: '交接说明.txt' }], value: '' }));
  assert.equal(state.fContent.value.length, draft.length);
  assert.ok(state.fContent.value === draft);
  assert.equal(state.fTitle.value, '');
  assert.equal(state.fSource.value, '');
  assert.match(state.error.value, /交接说明.*2000000/);
  const exact = createKbFileImport(state, async () => '文');
  await exact(mkFileEvent({ files: [{ name: '核对.txt' }], value: '' }));
  assert.equal(state.fContent.value.length, 2000000);
  assert.equal(state.fSource.value, '核对.txt');
  assert.equal(state.error.value, '');
});
