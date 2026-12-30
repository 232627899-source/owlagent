/**
 * 后台启动之前的核对（macOS / Linux）：这份安装能不能就这样启动。
 *
 * 启动器（scripts/posix-launcher.mjs）、监督器（scripts/supervisor.mjs）和后端入口都问这一处，所以换哪条路启动都绕不过去：
 *  · 云服务器安装归 systemd 管，设置（公开模式、监听地址）在 /etc/owlagent/server.env 里。绕开 systemd 直接启动，
 *    读不到那份设置，后台就会按本机模式运行：不用登录，谁能连上谁就是管理员。所以没有公开模式一律不启动；
 *  · 用管理员身份替别的账号启动，会在数据目录里留下那个账号读不了的文件，之后正常启动反而起不来。
 *    容器里例外：缺省就是管理员，也没有别的账号要读这些文件。认容器只在 installFacts 这一处，三处拿到的结论一样。
 *
 * 只依赖 node 内置模块：启动脚本从编译产物里直接取它。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** install-server.sh 放在安装根目录的标记文件，归管理员所有，服务账号改不了。scripts/posix-upgrade.mjs 也认这个名字。 */
export const SERVER_MARK = 'owlagent-server-install';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

export interface InstallFacts {
  /** 安装根目录里有没有云服务器安装的标记。 */
  serverInstall: boolean;
  publicMode: boolean;
  /** 当前进程的用户编号；Windows 上是 -1。 */
  uid: number;
  dataRoot: string;
  /** 数据目录（还没建就看最近的上级目录）归谁；查不到为 null。 */
  dataUid: number | null;
  /** 用户明确说了就要用管理员身份运行（OWLAGENT_ALLOW_ROOT=1）。 */
  allowRoot: boolean;
  /** 是不是在容器里运行。 */
  container: boolean;
}

/**
 * 是不是在容器里。文件是两种常见容器程序放的；containerd 和 Kubernetes 不放文件，要看环境变量。
 * 刻意不看「自己是不是 1 号进程」：启动器和监督器是，后端是它们的子进程，三处会判得不一样。
 */
export function inContainer(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = fs.existsSync): boolean {
  return exists('/.dockerenv') || exists('/run/.containerenv') || !!env.container || !!env.KUBERNETES_SERVICE_HOST;
}

function ownerOf(dir: string): number | null {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    try {
      return fs.statSync(at).uid;
    } catch {
      if (at === path.dirname(at)) return null;
    }
  }
}

/** 收集事实。programRoot 之外还看本文件自己所在的那份安装：环境变量 OWLAGENT_HOME 指到别处也骗不过去。 */
export function installFacts(programRoot: string, dataRoot: string, env: NodeJS.ProcessEnv = process.env): InstallFacts {
  return {
    serverInstall: [programRoot, OWN_ROOT].some((root) => fs.existsSync(path.join(path.dirname(root), SERVER_MARK))),
    publicMode: env.OWLAGENT_PUBLIC_MODE === '1',
    uid: process.getuid?.() ?? -1,
    dataRoot,
    dataUid: ownerOf(dataRoot),
    allowRoot: env.OWLAGENT_ALLOW_ROOT === '1',
    container: inContainer(env),
  };
}

/** 正在用管理员身份动别的账号的数据目录，而且用户没有说过就要这样。 */
const actsForOther = (f: InstallFacts): boolean => f.uid === 0 && !f.allowRoot && f.dataUid !== null && f.dataUid !== 0;

/** 用管理员身份动别人的数据目录：返回不能这样做的说明，没问题返回空串。 */
export function rootRefusal(f: InstallFacts): string {
  if (!actsForOther(f) || f.container) return '';
  return `数据目录 ${f.dataRoot} 属于另一个账号（编号 ${f.dataUid}）。用管理员身份运行，会留下那个账号读不了的文件。`
    + `请去掉 sudo，或者用 sudo -u '#${f.dataUid}' 换成那个账号。确实只能用管理员身份时（例如在容器里却没有认出来），请先设 OWLAGENT_ALLOW_ROOT=1。`;
}

/** 容器里放行了，但有一件事要让用户知道。没有要说的返回空串。 */
export function rootNotice(f: InstallFacts): string {
  if (!actsForOther(f) || !f.container) return '';
  return `提醒：正在容器里用管理员身份运行，新写的文件归管理员，数据目录 ${f.dataRoot} 原来归编号 ${f.dataUid} 的账号。设 OWLAGENT_ALLOW_ROOT=1 后不再提醒。`;
}

/** 能不能启动后台：返回不能启动的说明，可以启动返回空串。 */
export function startRefusal(f: InstallFacts): string {
  if (f.serverInstall && f.uid === 0) return '这里装的是系统服务，不能用管理员身份直接启动。请运行：sudo owlagentctl start';
  if (f.serverInstall && !f.publicMode) {
    return '这里装的是云服务器版，但没有开启公开模式，直接启动会变成不用登录就能访问，所以没有启动。请用 sudo owlagentctl start 启动；'
      + '还是不行的话，请检查 /etc/owlagent/server.env 里有没有 OWLAGENT_PUBLIC_MODE=1。';
  }
  return rootRefusal(f);
}
