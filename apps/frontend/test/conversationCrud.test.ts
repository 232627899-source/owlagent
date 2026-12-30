/* 离线回归测试：utils/conversationCrud.ts（2026-08-23 从 ChatHome.vue 拆出的会话 CRUD 组合式）
   ——方案 7.8「状态下沉到可测试状态模块」验收：拆出的模块必须可独立测试。 */
import { ref } from 'vue';
import { useConversationCrud } from '../src/utils/conversationCrud';
import type { Conversation } from '../src/utils/conversation';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const mk = (id: string, title = id): Conversation =>
  ({ id, title, messages: [], updatedAt: 1000, renamed: false, pinned: false });

// 准备
const convs = ref<Conversation[]>([mk('a', '对话A'), mk('b', '对话B'), mk('c', '对话C')]);
const { isListedConv, renameConversation, togglePin, removeFromList, prependConv, touchConv } = useConversationCrud(convs);

// isListedConv
check('isListedConv 在列表→true', isListedConv('a') === true);
check('isListedConv 不在列表→false', isListedConv('zzz') === false);
check('isListedConv 空串→false', isListedConv('') === false);

// renameConversation
renameConversation('b', '改过名的B');
check('重命名生效', convs.value[1].title === '改过名的B');
check('重命名标 renamed', convs.value[1].renamed === true);
renameConversation('zzz', '不存在的');
check('重命名不存在不炸', convs.value.length === 3);
renameConversation('b', 'x'.repeat(50));
check('重命名截断到 40（生产口径·2026-08-25 对齐钉死）', convs.value[1].title.length === 40);

// togglePin
togglePin('c');
check('置顶生效', convs.value[2].pinned === true);
togglePin('c');
check('再点取消置顶', convs.value[2].pinned === false);

// removeFromList
const removed = removeFromList(['a', 'zzz']);
check('删除在列表的', removed.has('a') === true);
check('删除不在列表的不报错', removed.has('zzz') === true);
check('列表只剩 2 条', convs.value.length === 2);
check('被删的不在列表里', !convs.value.some((c) => c.id === 'a'));

// prependConv
const newConv = mk('new', '新对话');
prependConv(newConv, 50);
check('插入到列表头', convs.value[0].id === 'new');
check('插入后长度 3', convs.value.length === 3);
const dupConv = mk('new', '重复插入');
prependConv(dupConv, 50);
check('同 id 去重（不重复插入）', convs.value.length === 3 && convs.value[0].id === 'new');
// 上限裁剪
for (let i = 0; i < 10; i++) prependConv(mk(`x${i}`), 5);
check('上限裁剪到 5 条', convs.value.length === 5);
check('最新的在最前', convs.value[0].id === 'x9');

// touchConv
convs.value = [mk('t1'), mk('t2'), mk('t3')];
touchConv('t3');
check('touch 移到头', convs.value[0].id === 't3');
check('touch 更新 updatedAt', convs.value[0].updatedAt > 1000);
touchConv('t1'); // 已在头（现在 t3 在头、t1 是头后再 touch 不在头）
// touchConv('t1') 把 t1 移到头
check('touch 非头移到头', convs.value[0].id === 't1');
touchConv('t1'); // 已在头
check('touch 已在头不重复移', convs.value[0].id === 't1');

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);
