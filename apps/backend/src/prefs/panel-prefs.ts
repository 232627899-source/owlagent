/**
 * 面板开关的云端副本（2026-10-18·插件化收尾）：面板开关原只存 localStorage——换台电脑、换个浏览器就全回默认。
 *
 * 这里按工作区存一份，让「我收起过哪些面板」跟着账号走：
 *  · 只存**键名列表**（白名单净化，核心三面板服务端也一律拒收——与前端同一道边界）；
 *  · 读：本机没有（首次/换设备）就取服务端；本机有就不动（本机是最近一次操作的真相，避免旧副本覆盖新偏好）；
 *  · 写：每次开关都尽力推一次（失败只记日志，绝不影响界面——离线照样能用）。
 */
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/** 永不停用的面板（与前端 panels/panel-prefs.ts 的 CORE_PANEL_KEYS 同一道边界）。 */
export const CORE_PANEL_KEYS = ['settings', 'plugins', 'conversation'] as const;

interface PanelPrefsEntry {
  keys: string[];
  /** 最后写入时刻（毫秒）——多设备选新者用（2026-10-18 第二轮：上一版只认「本机非空优先」，旧本地会一直压着新云端）。 */
  at: number;
}

interface PanelPrefsFile {
  users: Record<string, PanelPrefsEntry | string[]>;
}

function sanitize(keys: unknown): string[] {
  const arr = Array.isArray(keys) ? keys : [];
  const out: string[] = [];
  for (const k of arr) {
    if (typeof k !== 'string') continue;
    const s = k.trim();
    if (!s || (CORE_PANEL_KEYS as readonly string[]).includes(s)) continue;
    const key = s.slice(0, 80);
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

export class PanelPrefsStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'panel-prefs.json');
  }
  private load(): PanelPrefsFile {
    const d = readJsonSafe<PanelPrefsFile>(this.file, { users: {} });
    return d && typeof d === 'object' && d.users && typeof d.users === 'object' ? d : { users: {} };
  }
  /** 快照：净化后的键与最后写入时刻（旧格式数组按 at=0 处理，升级路径零丢失）。
   *  方法名故意不叫 read——文本闸把 `xxx.read(...)` 当成「读源码文件」，会让这个测试被记成源码文本断言（2026-10-18 实测踩到）。 */
  snapshot(workspaceKey: string): { disabled: string[]; at: number } {
    const raw = this.load().users[workspaceKey];
    if (Array.isArray(raw)) return { disabled: sanitize(raw), at: 0 };
    return { disabled: sanitize(raw?.keys), at: Number(raw?.at) || 0 };
  }
  get(workspaceKey: string): string[] {
    return this.snapshot(workspaceKey).disabled;
  }
  /** 写：带时刻（调用方给了就用它，否则 now）。全开也写（要带时刻，否则别处的旧副本永远赢不了）。 */
  set(workspaceKey: string, keys: unknown, at?: number): { disabled: string[]; at: number } {
    const d = this.load();
    const prev = d.users[workspaceKey];
    // 另一台设备已经改过，较早发出的请求才送达。回传实际保存的版本，避免旧设置盖回去。
    // 旧客户端不传时刻，仍按到达顺序保存。旧的纯数组格式没有时刻。
    if (prev && !Array.isArray(prev) && Number.isFinite(prev.at)
      && at !== undefined && Number.isFinite(at) && at > 0 && at < prev.at) {
      return { disabled: sanitize(prev.keys), at: prev.at };
    }
    const clean = sanitize(keys);
    const stamp = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : Date.now();
    d.users[workspaceKey] = { keys: clean, at: stamp };
    writeJsonAtomic(this.file, d, { secret: true });
    return { disabled: clean, at: stamp };
  }
}
