/**
 * 「别整理了」——停掉这些账号名下正在跑 / 暂停中的「文件夹整理成知识库」任务（已整理入库的保留，面板点「续跑」可从断点接着来）。
 * 网页对话与外部通道同一处（2026-09-18）：此前只有网页对话真去停，外部通道里 AI 回「正在中止」、任务照跑（假回执）；
 * 用户 9/18「外部通道也都是用户自己链接的外部通道」——在通道里说一声，同样真去停。返回停了几个。
 */

/** 能停整理任务的最小口子（KbTaskManager 就满足）。 */
export interface KbTaskCanceller {
  list(username: string): Array<{ id: string; status: string }>;
  cancel(username: string, id: string): unknown;
}

export function cancelActiveKbTasks(kbTasks: KbTaskCanceller, usernames: readonly string[]): number {
  let n = 0;
  for (const u of new Set(usernames.filter((x) => !!x))) {
    for (const tk of kbTasks.list(u)) {
      if (tk.status !== 'running' && tk.status !== 'paused') continue; // 已完成 / 已停的不动
      if (kbTasks.cancel(u, tk.id)) n += 1;
    }
  }
  return n;
}
