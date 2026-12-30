import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * 程序根目录：以程序自身位置反推，绝不以当前工作目录(cwd)为锚。
 * 从快捷方式启动时 cwd 不可控（便携纪律，09 篇）。打包后由启动器用 OWLAGENT_HOME 覆盖。
 */
const HOME_ENV = process.env.OWLAGENT_HOME;
export const PROGRAM_ROOT = HOME_ENV
  ? path.resolve(HOME_ENV)
  : path.resolve(moduleDir, '../../../..');

/**
 * 便携标记文件：只有它显式存在，才认定“便携模式”。
 * 绝不因为“程序目录下恰好有个 data 文件夹”就静默切换数据目录（血泪第 10 条）。
 */
const PORTABLE_MARKER = path.join(PROGRAM_ROOT, 'portable.flag');

export function isPortableMode(): boolean {
  try {
    return fs.existsSync(PORTABLE_MARKER) && fs.statSync(PORTABLE_MARKER).isFile();
  } catch {
    return false;
  }
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * macOS / Linux：把数据根收成只有本人能进（0700）。会话记录、日志、账号库都在里面，按系统缺省权限建出来的目录
 * 同机的其他用户都能读（Windows 靠用户目录自带的权限挡住，这里不做任何事）。
 *  · 目录是这次刚建的、或就在缺省位置（主目录下、安装目录旁的 data）→ 直接收紧；
 *  · 用户自己用环境变量指到别处、又早就存在的目录 → 可能是有意和别人共用的，不动它，只交回去让启动日志提醒一句。
 * 返回 true＝权限仍然过宽、需要提醒。
 */
export function secureDataRoot(dir: string, created: boolean): boolean {
  if (process.platform === 'win32') return false;
  try {
    const st = fs.statSync(dir);
    if ((st.mode & 0o077) === 0) return false;
    const ours = [homeDefault(), agentDataRootFor(false, ''), path.join(PROGRAM_ROOT, 'data'), path.join(path.dirname(PROGRAM_ROOT), 'data')];
    const inside = ours.some((base) => dir === base || dir.startsWith(base + path.sep));
    if (!created && !inside) return true;
    fs.chmodSync(dir, 0o700);
    return false;
  } catch {
    return true; // 不是自己的目录、只读盘等：改不了就提醒
  }
}

function homeDefault(...sub: string[]): string {
  return path.join(os.homedir(), '.owlagent', ...sub);
}

/** 应用数据根：账户、令牌、保险库、统计库、上传/产出文件（跨角色的全局数据）。 */
function appDataRootFor(portable: boolean, explicit = process.env.OWLAGENT_APP_DATA): string {
  if (explicit) return path.resolve(explicit);
  return portable ? path.join(PROGRAM_ROOT, 'data', 'app') : homeDefault('app');
}

export function resolveAppDataRoot(): string {
  return appDataRootFor(isPortableMode());
}

/** 是否云端公开部署（强制登录 + 监听 0.0.0.0 + 文档归档到用户专属文件夹而非服务器桌面）。 */
export function isPublicMode(): boolean {
  return process.env.OWLAGENT_PUBLIC_MODE === '1';
}

/**
 * 常驻工位（对话池 + 取文本池）空闲回收 TTL 的**唯一真源**（毫秒）：OWLAGENT_CHAT_WORKER_IDLE_MS 显式给了照配（0＝永不回收）；
 * 没给时按部署形态取缺省——云端（公开模式）15 分钟（多客户内存肉疼·T114 口径不变），本机版 2 小时。
 * 为什么本机版放长（2026-09-22·首响提速④）：真机 21 天账本里，相邻两轮对话隔 15 分钟以上的占 53%——工位早被回收，
 * 下一句要重拉 Python、重装模块，白付约 0.5 秒；一个工位空闲只占约 40 MB（实测），多留一会儿划算。
 */
export function residentWorkerIdleTtlMs(): number {
  const v = Number(process.env.OWLAGENT_CHAT_WORKER_IDLE_MS);
  if (Number.isFinite(v) && v >= 0) return v;
  return isPublicMode() ? 15 * 60_000 : 2 * 3600_000;
}

/**
 * "文件还能在哪取"的人话——网页端（下载卡）在任何部署下都成立、是通用取件路径。
 * 云端（公开模式）下没有"你电脑桌面"这个概念（产物归档在服务器后台专属文件夹、用户无法浏览），
 * 故只提"网页端"；本机部署才连"桌面"一起提（同事自己电脑上桌面就是他要的）。
 */
export function alsoAvailableHint(): string {
  return isPublicMode() ? '网页端' : '桌面与网页端';
}

/**
 * 智能体数据根：各角色的会话库/配置/凭据/记忆/任务/网关状态。
 * 优先级：显式 env → 便携内置 → 系统本地 AppData → 用户主目录默认。
 */
function agentDataRootFor(portable: boolean, explicit = process.env.OWLAGENT_AGENT_DATA): string {
  if (explicit) return path.resolve(explicit);
  if (portable) return path.join(PROGRAM_ROOT, 'data', 'agent');
  const localAppData =
    process.env.LOCALAPPDATA ||
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'));
  return path.join(localAppData, 'OwlAgent', 'agent');
}

export function resolveAgentDataRoot(): string {
  return agentDataRootFor(isPortableMode());
}

export interface DataRoots {
  programRoot: string;
  appDataRoot: string;
  agentDataRoot: string;
  portable: boolean;
  /** 权限过宽、程序又不便擅自改的数据目录（macOS / Linux；启动日志据此提醒）。 */
  wideOpen?: string[];
}

/** 一次性解析并建好两个数据根。便携探测判错会让数据“凭空消失”，故此处只读标记、不臆测。 */
export function resolveDataRoots(options: { ensure?: boolean } = {}): DataRoots {
  // The three public resolvers intentionally re-read environment variables on every
  // call because tests and long-running admin operations can change them.  During
  // process bootstrap, however, the portable marker is immutable and used by all
  // three roots.  Read it once here to avoid three existsSync/statSync pairs on
  // every backend start without changing the public resolver semantics.
  const portable = isPortableMode();
  const explicitApp = process.env.OWLAGENT_APP_DATA;
  const explicitAgent = process.env.OWLAGENT_AGENT_DATA;
  const roots: DataRoots = {
    programRoot: PROGRAM_ROOT,
    appDataRoot: appDataRootFor(portable, explicitApp),
    agentDataRoot: agentDataRootFor(portable, explicitAgent),
    portable,
  };
  if (options.ensure !== false) {
    const wide = [roots.appDataRoot, roots.agentDataRoot].filter((dir) => {
      const created = !fs.existsSync(dir);
      ensureDir(dir);
      return secureDataRoot(dir, created);
    });
    if (wide.length) roots.wideOpen = wide;
  }
  return roots;
}
