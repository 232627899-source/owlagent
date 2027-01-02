// 仅取当前对话里服务端返回的记录。目录是历史线索，不代表新的文件访问授权。
interface EnvironmentTurn {
  role: 'user' | 'assistant';
  shellRuns?: readonly { cwd: string }[];
  filesChanged?: readonly { path: string }[];
  codingSummary?: { files?: readonly { path: string }[] };
  docs?: readonly { savedPath?: string }[];
  sources?: readonly { source: string; ref: string; note?: string }[];
}

interface Directory {
  path: string;
  name: string;
  from: 'command' | 'file';
}

type Entry = { cwd?: string; savedPath?: string; path?: string };

function lastDirectory(entries: readonly Entry[] | undefined, key: keyof Entry): Directory | undefined {
  if (!entries) return;
  for (let i = entries.length - 1; i >= 0; i--) {
    const raw = entries[i]?.[key];
    if (!raw?.trim() || /[\r\n\0]/.test(raw) || /^[a-z][a-z0-9+.-]+:/i.test(raw)) continue;
    let path = raw;
    if (key !== 'cwd') {
      const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
      if (slash < 0 || slash === raw.length - 1) continue;
      // 保留根目录的分隔符。Windows 的 C: 与 C:\ 含义不同。
      const root = slash === 0 || (slash === 2 && /^[a-z]:/i.test(raw));
      path = raw.slice(0, root ? slash + 1 : slash);
    }
    const leaf = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const name = !leaf || /^[a-z]:$/i.test(leaf) ? path : leaf;
    return { path, name, from: key === 'cwd' ? 'command' : 'file' };
  }
}

/** 从最新回复往回找。同一轮优先显示命令的工作目录，再看交付物和文件改动。 */
export function environmentDirectory(turns: readonly EnvironmentTurn[], access: { terminal: boolean; files: boolean }) {
  if (!access.terminal && !access.files) return;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.role !== 'assistant') continue;
    const dir = (access.terminal && lastDirectory(turn.shellRuns, 'cwd'))
      || (access.files && lastDirectory(turn.docs, 'savedPath'))
      || (access.terminal && (lastDirectory(turn.filesChanged, 'path') || lastDirectory(turn.codingSummary?.files, 'path')));
    if (dir) return dir;
  }
}

export interface DockReference { turn: number; source: string; ref: string; note?: string }

/** 只读当前对话，按来源与引用去重，保留每条引用最近一次出现的位置。 */
export function environmentReferences(turns: readonly EnvironmentTurn[]) {
  const memory: DockReference[] = [], knowledge: DockReference[] = [];
  const seen = new Set<string>();
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.role !== 'assistant') continue;
    for (const item of turn.sources ?? []) {
      if (item.source !== 'mem' && item.source !== 'kb-own' && item.source !== 'kb-shared') continue;
      const key = item.source + '|' + item.ref;
      if (!item.ref?.trim() || seen.has(key)) continue;
      seen.add(key);
      (item.source === 'mem' ? memory : knowledge).push({ ...item, turn: index });
    }
  }
  return { memory, knowledge };
}
