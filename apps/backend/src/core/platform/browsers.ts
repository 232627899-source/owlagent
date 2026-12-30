/**
 * 内置浏览器用哪个浏览器程序——macOS / Linux 的查找顺序与沙箱判断（2026-12-23 跨平台版）。
 * Windows 的顺序在 browser/manager.ts。
 *
 * 顺序：环境变量 OWLAGENT_BROWSER → 可选组件里的 Chromium → 随程序带的 Chromium → 系统装的
 * Chrome / Edge / Brave / Chromium → PATH 里的同名命令。每一步都核对文件真在、真能执行。
 */
import fs from 'node:fs';
import os from 'node:os';
// 此处只解析 macOS / Linux 的安装位置。Windows 的查找由 browser/manager.ts 负责。
import { posix as path } from 'node:path';

export interface BrowserTarget {
  label: string;
  executablePath: string;
}

export interface BrowserSearch {
  targets: BrowserTarget[];
  /** 装了、但用不了的（人话原因）；一个能用的都没有时拿它向用户解释。 */
  skipped: string[];
}

export interface BrowserDeps {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** 组件目录与程序根（都可能带 engines/chromium 或 vendor/chromium）。 */
  bundleRoots: string[];
  /** 浏览器资料目录：snap 版浏览器进不了隐藏目录，要拿它来判。 */
  profile: string;
  isExecutable?: (file: string) => boolean;
  realpath?: (file: string) => string;
  readHead?: (file: string) => string;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 随包 / 组件目录里 Chromium 的几种解压布局（各架构官方压缩包的目录名不同）。 */
function bundledLayouts(platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') {
    const apps = [['Chromium.app', 'Chromium'], ['Google Chrome for Testing.app', 'Google Chrome for Testing']];
    return ['', 'chrome-mac', 'chrome-mac-arm64', 'chrome-mac-x64'].flatMap((dir) => apps.map(([app, exe]) => path.join(dir, app, 'Contents', 'MacOS', exe)));
  }
  return ['chrome', 'chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-linux-arm64/chrome'];
}

/** 系统里常见的安装位置：同一种浏览器只取第一个存在的。 */
function systemFamilies(platform: NodeJS.Platform, home: string): Array<{ label: string; files: string[]; commands: string[] }> {
  if (platform === 'darwin') {
    const app = (name: string): string[] => ['/Applications', path.join(home, 'Applications')].map((d) => path.join(d, `${name}.app`, 'Contents', 'MacOS', name));
    return [
      { label: '系统 Chrome', files: app('Google Chrome'), commands: [] },
      { label: '系统 Edge', files: app('Microsoft Edge'), commands: [] },
      { label: '系统 Brave', files: app('Brave Browser'), commands: [] },
      { label: '系统 Chromium', files: app('Chromium'), commands: ['chromium'] },
    ];
  }
  return [
    { label: '系统 Chrome', files: ['/opt/google/chrome/chrome'], commands: ['google-chrome-stable', 'google-chrome'] },
    { label: '系统 Edge', files: ['/opt/microsoft/msedge/msedge'], commands: ['microsoft-edge-stable', 'microsoft-edge'] },
    { label: '系统 Brave', files: ['/opt/brave.com/brave/brave'], commands: ['brave-browser', 'brave'] },
    { label: '系统 Chromium', files: ['/usr/lib/chromium/chromium', '/usr/lib64/chromium-browser/chromium-browser'], commands: ['chromium', 'chromium-browser'] },
  ];
}

/** 开头一小段内容（认包装脚本用）。 */
function headOf(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const b = Buffer.alloc(2048);
      return b.toString('latin1', 0, fs.readSync(fd, b, 0, b.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** snap 版浏览器被系统关在笼子里：只能读写主目录下、路径里没有点开头目录的位置。 */
function snapCanUse(profile: string, home: string): boolean {
  const rel = path.relative(home, profile);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).some((seg) => seg.startsWith('.'));
}

export function findBrowsers(deps: BrowserDeps): BrowserSearch {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const isExecutable = deps.isExecutable ?? isExecutableFile;
  const realpath = deps.realpath ?? ((f: string) => { try { return fs.realpathSync(f); } catch { return f; } });
  const readHead = deps.readHead ?? headOf;
  const targets: BrowserTarget[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();

  const add = (label: string, file: string): boolean => {
    if (!isExecutable(file)) return false;
    const real = realpath(file);
    if (seen.has(real)) return true;
    seen.add(real);
    if (platform === 'linux') {
      // Ubuntu 的 /usr/bin/chromium-browser 是一段转去 snap 的脚本，要看内容才认得出
      const head = real.startsWith('/snap/') || path.basename(real) === 'snap' ? 'snap' : readHead(real);
      if (head === 'snap' || (head.startsWith('#!') && /\/snap\/bin\/|snap run/.test(head))) {
        if (!snapCanUse(deps.profile, home)) {
          skipped.push(`${label}是 snap 版，系统不许它读写 ${deps.profile} 这类隐藏目录或主目录以外的位置`);
          return true;
        }
      }
    }
    targets.push({ label, executablePath: file });
    return true;
  };

  const explicit = (env.OWLAGENT_BROWSER || '').trim();
  if (explicit && !add('指定的浏览器', explicit)) skipped.push(`环境变量 OWLAGENT_BROWSER 指的 ${explicit} 不存在或不能执行`);
  for (const root of deps.bundleRoots) {
    for (const folder of ['engines/chromium', '本地多模态/engines/chromium', 'vendor/chromium']) {
      for (const layout of bundledLayouts(platform)) {
        if (add('随包 Chromium', path.join(root, folder, layout))) break;
      }
    }
  }
  const pathDirs = (env.PATH || '').split(':').filter((d) => path.isAbsolute(d));
  for (const family of systemFamilies(platform, home)) {
    const files = [...family.files, ...family.commands.flatMap((c) => pathDirs.map((d) => path.join(d, c)))];
    files.some((f) => add(family.label, f));
  }
  if (platform === 'linux') {
    const flatpaks = ['/var/lib/flatpak/exports/bin', path.join(home, '.local/share/flatpak/exports/bin')];
    const ids = ['com.google.Chrome', 'org.chromium.Chromium', 'com.microsoft.Edge', 'com.brave.Browser'];
    if (!targets.length && flatpaks.some((d) => ids.some((id) => isExecutable(path.join(d, id))))) skipped.push('装的是 flatpak 版浏览器，它不接受别的程序驱动');
  }
  return { targets, skipped };
}

/** 这台机器上能不能弹出真的浏览器窗口。Linux 没有图形会话（服务器、容器）时不必白试一次。 */
export function canShowWindow(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform !== 'linux' || !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * Linux 上开不了浏览器沙箱的原因；null＝可以开。
 * 沙箱把网页内容关在权限很低的进程里，浏览器有漏洞时也碰不到用户的文件。能开就开；开不了时照常能用，
 * 但要在日志里说清原因和怎么开，不悄悄降级。
 */
export function linuxSandboxBlocker(executablePath: string, deps: { uid?: number; read?: (f: string) => string; isSetuidRoot?: (f: string) => boolean } = {}): string | null {
  const uid = deps.uid ?? process.getuid?.() ?? -1;
  if (uid === 0) return '后端以 root 身份运行，浏览器不允许 root 开沙箱（建议改用普通账号运行 OwlAgent）';
  const setuid = deps.isSetuidRoot ?? ((f: string) => {
    try {
      const st = fs.statSync(f);
      return st.uid === 0 && (st.mode & 0o4000) !== 0;
    } catch {
      return false;
    }
  });
  if (setuid(path.join(path.dirname(executablePath), 'chrome-sandbox'))) return null; // 发行版装的浏览器自带特权小助手，不靠用户命名空间
  const read = deps.read ?? ((f: string) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } });
  if (read('/proc/sys/kernel/unprivileged_userns_clone') === '0' || read('/proc/sys/user/max_user_namespaces') === '0') {
    return '系统关闭了普通账号的用户命名空间（管理员执行 sysctl -w kernel.unprivileged_userns_clone=1 可以打开）';
  }
  if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' && !/^\/(opt|usr)\//.test(executablePath)) {
    return '系统的 AppArmor 不许这个位置的浏览器使用用户命名空间（装系统版的 Google Chrome 即可开启沙箱）';
  }
  return null;
}

/** 启动报错转成人话：Linux 缺系统库是最常见的一种，原始报错普通人看不懂。 */
export function explainLaunchError(raw: string): string {
  const libs = [...new Set([...raw.matchAll(/error while loading shared libraries: ([\w.+-]+)/g)].map((m) => m[1]))];
  if (libs.length || /missing dependencies to run browsers/i.test(raw)) {
    return `这台 Linux 缺少浏览器要用的系统库${libs.length ? `（${libs.join('、')}）` : ''}。安装系统版浏览器会一并装好：Debian 执行 sudo apt install chromium，Fedora 执行 sudo dnf install chromium，Ubuntu 请安装 Google Chrome 的 .deb 包`;
  }
  return raw.split('\n')[0];
}
