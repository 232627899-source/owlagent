/**
 * 补全 PATH（2026-12-23 跨平台版）。
 *
 * 从启动台、开机自启、systemd 拉起时，PATH 往往只有几个系统目录：终端里明明装好的 npx、uvx、ffmpeg、git
 * 程序却找不到，同一台机器两种启动方式表现不同。这里把常见的安装位置补在**末尾**：
 *  · 只补真实存在、PATH 里又没有的目录；用户 PATH 里同名的命令仍然优先；
 *  · 不去执行用户的 shell 配置文件来取 PATH——那里面可能有任何东西；
 *  · Windows 一个字不动。
 */
import fs from 'node:fs';
import os from 'node:os';
import { posix as path } from 'node:path';

export interface PathEnvDeps {
  platform?: NodeJS.Platform;
  home?: string;
  /** 随包 node 所在目录（外部工具服务要用同目录的 npx）。 */
  nodeDir?: string;
  isDir?: (p: string) => boolean;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 算出补全后的 PATH；没有可补的就原样返回。 */
export function completedPath(current: string, deps: PathEnvDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return current;
  const home = deps.home ?? os.homedir();
  const isDir = deps.isDir ?? isDirectory;
  const extra = [
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.join(home, '.local', 'bin'),
    ...(platform === 'linux' ? ['/snap/bin'] : []),
    deps.nodeDir ?? path.dirname(process.execPath),
  ];
  const have = current.split(':').filter(Boolean);
  // 只补 POSIX 绝对路径，避免把其他平台的盘符或当前目录混进命令搜索范围。
  const add = extra.filter((d, i) => path.isAbsolute(d) && !have.includes(d) && extra.indexOf(d) === i && isDir(d));
  return add.length ? [...have, ...add].join(':') : current;
}

/** 后端启动时调一次。 */
export function completeProcessPath(): void {
  if (process.platform === 'win32') return;
  process.env.PATH = completedPath(process.env.PATH || '');
}
