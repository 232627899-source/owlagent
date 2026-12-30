import type { ViewMessage } from './conversation';

type Change = NonNullable<ViewMessage['filesChanged']>[number];
type Ledger = Pick<ViewMessage, 'filesChanged' | 'codingSummary'>;

// 发送、续接、后台补流共用。重复事件保留首次时间和仍可用的两代备份。
export function recordFileEvent(message: Ledger, event: Change) {
  const list = message.filesChanged ??= [];
  const i = list.findIndex(item => item.path === event.path);
  const prev = list[i];
  const { at: incoming, ...fields } = event;
  if (!prev) {
    list.push(incoming === undefined ? fields : event);
    return;
  }
  const at = prev.at ?? incoming;
  list[i] = {
    ...fields,
    backup: event.backup || prev.backup,
    backup2: event.backup2 || prev.backup2,
    ...(at === undefined ? {} : { at }),
  };
}

// 总结也包含自动落盘的素材，不一定都有可以还原的逐条事件。
export function changedPaths(message: {
  filesChanged?: { path: string }[];
  codingSummary?: { files?: { path: string }[] };
}) {
  const paths = new Set<string>();
  for (const list of [message.filesChanged, message.codingSummary?.files]) {
    for (const file of list ?? []) if (file.path) paths.add(file.path);
  }
  return paths;
}

export function changeCount(message: Ledger) {
  return changedPaths(message).size;
}
