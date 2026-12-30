import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

interface Entry {
  count: number;
  lastUsed: number;
}
type UserMap = Record<string, Entry>;
interface SuggestionsFile {
  users: Record<string, UserMap>;
}

const MAX_PER_USER = 50; // 每用户最多保留多少条历史，防膨胀
const MAX_TEXT_LEN = 200;

/**
 * 首屏快捷建议：按用户记录“发过哪些指令、各多少次”，随用随学。
 * 按用户名隔离（多用户互不可见）；原子写 + 严格权限。
 */
export class SuggestionStore {
  private readonly file: string;

  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'home-suggestions.json');
  }

  private load(): SuggestionsFile {
    return readJsonSafe<SuggestionsFile>(this.file, { users: {} });
  }
  private save(d: SuggestionsFile): void {
    writeJsonAtomic(this.file, d, { secret: true });
  }

  /** 返回该用户使用最频繁的前 n 条指令（按次数、再按时近）。 */
  top(username: string, n: number): string[] {
    const m = this.load().users[username] || {};
    return Object.entries(m)
      .sort((a, b) => b[1].count - a[1].count || b[1].lastUsed - a[1].lastUsed)
      .slice(0, n)
      .map(([text]) => text);
  }

  /** 记录一次使用（发送某指令时调用）。 */
  record(username: string, text: string): void {
    const t = text.trim();
    if (!t || t.length > MAX_TEXT_LEN) return;
    const d = this.load();
    const m = (d.users[username] ||= {});
    const e = m[t] || { count: 0, lastUsed: 0 };
    e.count += 1;
    e.lastUsed = Date.now();
    m[t] = e;
    const entries = Object.entries(m);
    if (entries.length > MAX_PER_USER) {
      // 满了就从**别的**里面淘汰用得最少、又最久没用的：刚记下的这条次数总是 1，一起排的话它每次都垫底、当场被删，永远学不进来
      const keep = entries
        .filter(([k]) => k !== t)
        .sort((a, b) => b[1].count - a[1].count || b[1].lastUsed - a[1].lastUsed)
        .slice(0, MAX_PER_USER - 1);
      d.users[username] = Object.fromEntries([...keep, [t, e]]);
    }
    this.save(d);
  }
}
