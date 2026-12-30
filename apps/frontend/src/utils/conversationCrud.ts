// 会话 CRUD 组合式（2026-08-23 从 ChatHome.vue 拆出·方案 7.8 状态下沉第一片；2026-08-25 对齐生产语义后正式接线）。
// 把「对话列表的直接操作」从视图组件抽到可独立测试的模块——接收 conversations ref，
// 返回纯操作函数（列表过滤/重命名/置顶/删除/插入），不碰任何其它组件状态。
// ★ 2026-08-25 接线前对齐：renameConversation 的标题截断从 slice(0,60)+空串回退 改回 ChatHome 生产口径 slice(0,40)
//   （否则接上就悄悄放宽截断——与草稿组合式同型的「拆出去就没对齐」偏差）。
import type { Ref } from 'vue';
import type { Conversation } from './conversation';

export function useConversationCrud(conversations: Ref<Conversation[]>) {
  /** 这条对话是不是"已经在左侧列表里的真对话"（发过消息、落了库）。不在列表＝全新空对话。 */
  const isListedConv = (id: string): boolean =>
    !!id && conversations.value.some((c) => c.id === id);

  /** 重命名一条对话（手动改名后标记 renamed，标题不再被首条消息自动覆盖）。 */
  const renameConversation = (id: string, title: string): void => {
    const c = conversations.value.find((x) => x.id === id);
    if (c) {
      c.title = title.slice(0, 40);
      c.renamed = true;
    }
  };

  /** 置顶/取消置顶（置顶排最前、不被新对话挤下去）。 */
  const togglePin = (id: string): void => {
    const c = conversations.value.find((x) => x.id === id);
    if (c) c.pinned = !c.pinned;
  };

  /** 从列表中移除若干对话（不删文件/不删服务端——那些由调用方处理）。返回被移除的 id 集合。 */
  const removeFromList = (ids: string[]): Set<string> => {
    const removed = new Set(ids);
    conversations.value = conversations.value.filter((c) => !removed.has(c.id));
    return removed;
  };

  /** 把一条对话插到列表头（新建/恢复/重连用），带上限裁剪。 */
  const prependConv = (conv: Conversation, max: number): void => {
    conversations.value = [conv, ...conversations.value.filter((c) => c.id !== conv.id)].slice(0, max);
  };

  /** 更新一条对话的 updatedAt 并移到列表头（切回去/新消息时用）。 */
  const touchConv = (id: string): void => {
    const i = conversations.value.findIndex((c) => c.id === id);
    if (i > 0) {
      const [c] = conversations.value.splice(i, 1);
      c.updatedAt = Date.now();
      conversations.value.unshift(c);
    } else if (i === 0) {
      conversations.value[0].updatedAt = Date.now();
    }
  };

  return { isListedConv, renameConversation, togglePin, removeFromList, prependConv, touchConv };
}
