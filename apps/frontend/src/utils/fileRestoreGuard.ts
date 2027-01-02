interface FileEvent {
  path: string;
  backup?: string;
  backup2?: string;
}

interface ChangeSource {
  filesChanged?: readonly FileEvent[];
  codingSummary?: { files?: readonly { path: string }[] };
}

export interface FileRevision {
  message: ChangeSource;
  event: FileEvent;
  backup?: string;
  backup2?: string;
}

// 版本备份会原地轮转，不能靠文件名区分历史操作。总览为展示而沿用的旧备份也不能据此写回。
export function latestFileRevisions(messages: readonly ChangeSource[]) {
  const revisions = new Map<string, FileRevision>();
  for (const message of messages) {
    for (const file of message.codingSummary?.files ?? []) {
      revisions.delete(file.path); // 只有汇总时撤销前面消息的还原资格；同消息的明确事件优先。
    }
    for (const event of message.filesChanged ?? []) {
      if (!event.path) continue;
      revisions.set(event.path, {
        message, event, backup: event.backup, backup2: event.backup2,
      });
    }
  }
  return revisions;
}

export function sourceRevision(revision: FileRevision | undefined, message: ChangeSource) {
  if (!revision || revision.message !== message) return;
  return revision;
}

export function isCurrentBackup(
  expected: FileRevision | undefined, latest: FileRevision | undefined,
  backup: string | undefined, earlier = false,
): boolean {
  if (!expected || !latest || !backup || latest.message !== expected.message || latest.event !== expected.event) return false;
  const key = earlier ? 'backup2' : 'backup';
  return latest.backup === expected.backup && latest[key] === backup && expected[key] === backup;
}
