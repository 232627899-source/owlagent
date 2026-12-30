/**
 * macOS / Linux 弹系统自带的「选择文件夹」窗口（2026-12-23 跨平台版）。Windows 的在 kbtask/routes.ts。
 *
 *  · macOS：osascript（系统自带）；
 *  · Linux：有图形会话时用 zenity，没有就用 kdialog（KDE 桌面先试 kdialog）。
 * 取消＝正常结果，返回空路径、不报错。弹不出来时给出原因和 noDialog 标记，界面可据此改用 /browse 列表。
 */
import path from 'node:path';
import { isKdeDesktop } from './system-proxy.js';
import { systemRunner, type ToolResult, type ToolRunner } from './run-tool.js';

export interface PickResult {
  path: string;
  error?: string;
  /** 这台机器弹不出系统窗口：请改用 /browse 列表。 */
  noDialog?: boolean;
}

export const PICK_TIMEOUT_MS = 180_000;
const PROMPT = '选择文件夹';

interface PickCommand {
  file: string;
  args: string[];
  cancelled: (r: ToolResult) => boolean;
}

/** 依次可试的命令；空表＝没有图形会话。 */
export function pickCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): PickCommand[] {
  if (platform === 'darwin') {
    // 后端是后台进程，直接弹会被浏览器盖住：先把自己提到最前再弹
    const args = ['-e', 'activate', '-e', `POSIX path of (choose folder with prompt "${PROMPT}")`];
    return [{ file: '/usr/bin/osascript', args, cancelled: (r) => /-128\b/.test(r.stderr) }];
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return [];
  const cancelled = (r: ToolResult): boolean => r.code === 1 && !r.stdout.trim();
  const zenity: PickCommand = { file: 'zenity', args: ['--file-selection', '--directory', `--title=${PROMPT}`], cancelled };
  const kdialog: PickCommand = { file: 'kdialog', args: ['--title', PROMPT, '--getexistingdirectory', home], cancelled };
  return isKdeDesktop(env) ? [kdialog, zenity] : [zenity, kdialog];
}

/** 输出里的路径：只去掉命令自己加的那个换行，路径首尾真有空格也原样保留；去掉末尾斜杠（根目录除外）。 */
export function parsePickedPath(stdout: string): string {
  const line = stdout.replace(/\r?\n$/, '');
  return path.posix.isAbsolute(line) ? line.replace(/(?!^)\/+$/, '') : '';
}

export async function pickFolder(deps: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home: string; runner?: ToolRunner }): Promise<PickResult> {
  const platform = deps.platform ?? process.platform;
  const cmds = pickCommands(platform, deps.env ?? process.env, deps.home);
  if (!cmds.length) return { path: '', noDialog: true, error: '没有检测到图形桌面，弹不出系统选择框，请直接粘贴文件夹路径' };
  let why = '';
  for (const c of cmds) {
    const r = await (deps.runner ?? systemRunner).run(c.file, c.args, { timeoutMs: PICK_TIMEOUT_MS, keepLocale: true });
    if (r.missing) continue;
    if (r.timedOut) return { path: '', error: '选择超时（没选文件夹），可重试或直接粘贴路径' };
    if (r.code === 0) {
      const picked = parsePickedPath(r.stdout);
      if (picked) return { path: picked };
      why = '系统选择框没有返回文件夹';
      continue;
    }
    if (c.cancelled(r)) return { path: '' };
    why = r.stderr.trim().split('\n').pop() || `退出码 ${r.code}`;
  }
  const hint = platform === 'linux' && !why ? '系统里没有 zenity 或 kdialog（装上其中一个就能弹出系统窗口）' : why;
  return { path: '', noDialog: true, error: `打不开系统选择框：${hint}。请直接粘贴文件夹路径` };
}
