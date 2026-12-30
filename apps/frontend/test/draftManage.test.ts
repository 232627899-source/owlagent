/* 离线回归测试：utils/draftManage.ts（2026-08-23 拆出的草稿管理组合式）——
   「没发完的话不丢」的完整生命周期钉死：打字保存 → 切对话恢复 → 发出清掉 → 新对话专槽。 */
import { ref } from 'vue';
import { useDraftManagement } from '../src/utils/draftManage';
import { parseDraftMap } from '../src/utils/drafts';

// Node.js 没有 localStorage——补一个最小 polyfill（测试专用）
const _store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => _store.get(k) ?? null,
  setItem: (k: string, v: string) => void _store.set(k, v),
  removeItem: (k: string) => void _store.delete(k),
  clear: () => void _store.clear(),
};

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// 准备 mock refs（listedConvs＝"左侧列表里的真对话"集合·注入的 isListedConv 查它）
const input = ref('');
const attachments = ref<Array<{ name: string; mime: string; kind: string; mediaUrl?: string; text?: string }>>([]);
const currentId = ref('');
const getUsername = () => 'testuser';
const listedConvs = new Set<string>();

const { draftMap, currentDraftPayload, writeDraftMap, readPendingNewDraft, writePendingNewDraft, persistDraft, clearDraft, loadDraftInto, DRAFT_KEY } =
  useDraftManagement(input, attachments, currentId, getUsername, (id) => listedConvs.has(id));

// currentDraftPayload
input.value = '写了一半的话';
attachments.value = [{ name: '口播.mp3', mime: 'audio/mpeg', kind: 'media', mediaUrl: '/api/media/u/a.mp3' }];
const payload = currentDraftPayload();
check('快照取输入文字', payload.input === '写了一半的话');
check('快照取附件（只留小字段）', payload.atts?.[0]?.mediaUrl === '/api/media/u/a.mp3');
check('快照不含 base64', !JSON.stringify(payload).includes('base64'));

// persistDraft → 新对话专槽（不在列表里的对话）
currentId.value = '';
persistDraft();
const pending = readPendingNewDraft();
check('新对话存入专槽', pending.input === '写了一半的话');
check('新对话附件在专槽', pending.atts?.length === 1);

// persistDraft → 已在列表的对话（★ 钉 2026-08-25 修的语义偏差：真对话从没存过草稿也必须进分表、绝不错存待发专槽）
currentId.value = 'conv1';
listedConvs.add('conv1'); // conv1 在左侧列表里（哪怕 draftMap 里还没有它）
input.value = 'conv1 的新草稿';
persistDraft();
const stored = JSON.parse(localStorage.getItem('owlagent-draft:testuser') || '{}');
check('在列表的对话存入分表', stored.conv1?.input === 'conv1 的新草稿');
check('在列表的对话绝不进待发专槽', !localStorage.getItem('owlagent-newdraft:testuser')?.includes('conv1 的新草稿'));

// clearDraft → 只清当前、别的保留
writeDraftMap({ conv1: { input: '要清的', atts: [] }, conv2: { input: '不动的', atts: [] } });
listedConvs.add('conv2');
currentId.value = 'conv1';
clearDraft();
const after = JSON.parse(localStorage.getItem('owlagent-draft:testuser') || '{}');
check('清掉当前的', !after.conv1?.input);
check('别的对话原样保留', after.conv2?.input === '不动的');

// clearDraft → 新对话专槽清空
currentId.value = '';
writePendingNewDraft({ input: '暂存的' });
clearDraft();
check('新对话专槽也清', readPendingNewDraft().input === undefined);

// loadDraftInto
localStorage.setItem('owlagent-draft:testuser', JSON.stringify({ conv3: { input: '恢复的话', atts: [{ name: 'a.txt', mime: 'text/plain', kind: 'text', text: '内容' }] } }));
listedConvs.add('conv3');
let filled: { input?: string } = {};
loadDraftInto('conv3', (d) => { filled = d; });
check('恢复到输入区', filled.input === '恢复的话');
loadDraftInto('不存在的', (d) => { filled = d; });
check('不存在的回空不炸', !filled.input);

// loadDraftInto → 不在列表的全新空对话读「待发新对话」专槽（★ 钉 2026-08-25 修的回退缺失：新对话草稿要接得回来）
listedConvs.clear();
writePendingNewDraft({ input: '新对话没发完的话' });
loadDraftInto('brand-new', (d) => { filled = d; });
check('全新空对话从待发专槽接回草稿', filled.input === '新对话没发完的话');
writePendingNewDraft({});

// writeDraftMap 空表→删键
writeDraftMap({});
check('空表删 localStorage 键', localStorage.getItem('owlagent-draft:testuser') === null);

const recovered = parseDraftMap(JSON.stringify({
  ok: { input: '仍然能用' },
  invalid: { input: 12, atts: '无效' },
  partial: { input: '保留文字', atts: [null, { kind: 'text', name: 3, text: '无效' }, { kind: 'text', text: '保留附件' }] },
}));
check('坏记录不影响其他会话', recovered.ok?.input === '仍然能用' && !recovered.invalid);
check('同一记录中的可用部分也能保留', recovered.partial?.input === '保留文字' && recovered.partial.atts?.length === 1);

let account = 'user-a';
const stage = useDraftManagement(input, attachments, currentId, () => account, id => id === 'a' || id === 'b');
const read = (id: string) => {
  let text: string | undefined;
  stage.loadDraftInto(id, d => { text = d.input; });
  return text;
};
const normalSet = localStorage.setItem;
const normalGet = localStorage.getItem;
localStorage.setItem = () => { throw new Error('quota'); };
attachments.value = [];
currentId.value = 'a';
input.value = '本页未落盘';
stage.persistDraft();
currentId.value = 'new';
input.value = '新草稿';
stage.persistDraft();
check('写入失败分别保留已有对话和新对话', stage.draftSaveFailed.value && read('a') === '本页未落盘' && read('new') === '新草稿');
localStorage.setItem = normalSet;
localStorage.setItem(stage.DRAFT_KEY(), JSON.stringify({ b: { input: '另一标签页刚刚写入' } }));
currentId.value = 'a';
input.value = '空间恢复';
stage.persistDraft();
check('恢复时合并其他标签页的草稿', read('a') === '空间恢复' && read('b') === '另一标签页刚刚写入');
check('另一草稿仍未保存时提示不能消失', stage.draftSaveFailed.value);
stage.writePendingNewDraft({});
check('清掉未落盘新草稿后恢复保存状态', !stage.draftSaveFailed.value && !read('new'));
localStorage.getItem = () => { throw new Error('read denied'); };
input.value = '读取受限时的修改';
stage.persistDraft();
check('受限时在本页可读', read('a') === input.value && read('b') === '另一标签页刚刚写入');
localStorage.getItem = normalGet;
check('读取失败不会反向覆盖磁盘', JSON.parse(localStorage.getItem(stage.DRAFT_KEY()) || '{}').a?.input === '空间恢复');
stage.clearDraft();
check('恢复后清草稿不复活', !read('a') && read('b') === '另一标签页刚刚写入');
for (const id of ['a', 'new']) {
  const slot = id === 'a' ? '已有对话' : '新对话';
  currentId.value = id;
  input.value = '本页旧内容';
  attachments.value = [];
  stage.persistDraft();
  check(slot + ' · 加载已有内容', read(id) === '本页旧内容');
  const external = { input: '另一页新写的内容' };
  if (id === 'a') localStorage.setItem(stage.DRAFT_KEY(), JSON.stringify({ a: external }));
  else localStorage.setItem(stage.NEWDRAFT_KEY(), JSON.stringify(external));
  stage.readDraftMap();
  input.value = '';
  attachments.value = [{ name: '仅本页.png', kind: 'image', mime: 'image/png' }];
  stage.persistDraft();
  stage.clearDraft();
  if (id === 'new') stage.writePendingNewDraft({});
  check(slot + ' · 图片变化或发出旧稿不能清掉另一标签页的新稿', read(id) === external.input);
  stage.clearDraft();
  check(slot + ' · 加载后主动清除有效', !read(id));
}
// 本页保存失败时，内存里的草稿与另一标签页后来写入的内容是两份，发送前者不能顺手删掉后者。
for (const id of ['a', 'new']) {
  const slot = id === 'a' ? '已有对话' : '新对话';
  const key = id === 'a' ? stage.DRAFT_KEY() : stage.NEWDRAFT_KEY();
  const disk = () => {
    const data = JSON.parse(localStorage.getItem(key) || '{}');
    return (id === 'a' ? data.a : data)?.input;
  };
  const writeElsewhere = (text: string) => {
    const data = { input: text };
    localStorage.setItem(key, JSON.stringify(id === 'a' ? { a: data } : data));
  };
  currentId.value = id;
  attachments.value = [];
  writeElsewhere('共同起点');
  read(id);
  localStorage.setItem = () => { throw new Error('quota'); };
  input.value = '只在本页的修改';
  stage.persistDraft();
  localStorage.setItem = normalSet;
  writeElsewhere('另一页已经更新');
  currentId.value = 'b';
  read('b');
  input.value = '无关对话';
  stage.persistDraft();
  const other = JSON.parse(localStorage.getItem(stage.DRAFT_KEY()) || '{}').b;
  check(slot + ' · 保存其他对话不会带出本页冲突的草稿', disk() === '另一页已经更新' && other?.input === '无关对话');
  currentId.value = id;
  check(slot + ' · 冲突时本页仍能读自己未保存的版本', read(id) === '只在本页的修改' && stage.draftSaveFailed.value);
  input.value = '又写了几个字';
  stage.persistDraft();
  check(slot + ' · 继续编辑只更新本页的冲突草稿', disk() === '另一页已经更新' && read(id) === input.value);
  check(slot + ' · 手动重试也不会用本页的内容覆盖另一页', stage.retryDraftSave() === 'conflict' && disk() === '另一页已经更新');
  stage.clearDraft();
  check(slot + ' · 发送本页暂存稿后，保留另一页更新并取消暂存提示',
    disk() === '另一页已经更新' && read(id) === '另一页已经更新' && !stage.draftSaveFailed.value);
  stage.clearDraft();
  check(slot + ' · 重新打开对方的版本后可主动清空', !disk());
  read(id);
  writeElsewhere('其他页刚输入的第一行');
  input.value = '本页的第一行';
  stage.persistDraft();
  check(slot + ' · 两页从空白分别输入时，先落盘的一份保留', disk() === '其他页刚输入的第一行' && read(id) === input.value);
  stage.clearDraft();
  check(slot + ' · 放弃本页输入不会影响另一页', read(id) === '其他页刚输入的第一行' && !stage.draftSaveFailed.value);
  const normalRemove = localStorage.removeItem;
  localStorage.removeItem = localStorage.setItem = () => { throw new Error('blocked'); };
  stage.clearDraft();
  check(slot + ' · 删除受限时本页先清空', !read(id) && stage.draftSaveFailed.value);
  localStorage.setItem = normalSet;
  localStorage.removeItem = normalRemove;
  writeElsewhere('删除失败后另一页的更新');
  check(slot + ' · 删除失败也不能挡住后续更新', read(id) === '删除失败后另一页的更新' && !stage.draftSaveFailed.value);
  stage.clearDraft();
  input.value = '恢复后要保存';
  localStorage.setItem = () => { throw new Error('quota'); };
  stage.persistDraft();
  check(slot + ' · 空间不足时重试仍有提示', stage.retryDraftSave() === 'failed' && stage.draftSaveFailed.value);
  localStorage.setItem = normalSet;
  check(slot + ' · 空间恢复后可主动重试保存', stage.retryDraftSave() === 'saved' && disk() === input.value && !stage.draftSaveFailed.value);
  stage.clearDraft();
}
account = 'user-b';
input.value = '旧页面残留';
stage.persistDraft();
check('切换账号后旧页面既不读也不写新账号', !read('b') && !localStorage.getItem('owlagent-draft:user-b'));

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);
