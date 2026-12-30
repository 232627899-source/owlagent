/**
 * 平台适配层调系统自带命令的**唯一出口**（2026-12-23 跨平台版）。
 *
 * core/platform/ 下的模块（系统代理、选文件夹、桌面目录…）都经这里起子进程，不各写一份：
 *  · 一律数组参数、不经外壳；一律带超时，到点就杀，收完即回，没有滞留句柄；
 *  · 命令不存在、超时、退出码非 0 都**原样交回**，不抛——由调用方按「读不到 / 没做成」处置，绝不拿默认值冒充；
 *  · 语言固定成英文 UTF-8：几个命令的输出随系统语言变，而解析认的是英文字段名；UTF-8 保证中文路径不变成问号。
 *    弹窗口给人看的命令除外（keepLocale）——那种要跟着用户的系统语言走；
 *  · 唯一不等结果的是 runDetached：本进程马上要退出、又必须让那条命令做完时才用。
 */
import { execFile, execFileSync, spawn } from 'node:child_process';

export interface ToolResult {
  /** 退出码；没起来 / 被杀时为 null。 */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 命令不存在。 */
  missing: boolean;
  timedOut: boolean;
}

export interface ToolOptions {
  timeoutMs?: number;
  /** 沿用用户的系统语言（选文件夹这类会弹窗口的命令用）。 */
  keepLocale?: boolean;
}

/** 可注入的执行器：产品用 systemRunner，测试换成记账的假执行器（绝不碰真机设置）。 */
export interface ToolRunner {
  run(file: string, args: string[], opts?: ToolOptions): Promise<ToolResult>;
  runSync(file: string, args: string[], opts?: ToolOptions): ToolResult;
  /**
   * 发出去就不管了，本进程退出后它照样跑完。Windows 上普通子进程会随本进程一起被系统结束，
   * 关停、退出途中发的通知只能这样发。不抛错，也拿不到结果。
   */
  runDetached?(file: string, args: string[]): void;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_BUFFER = 4 * 1024 * 1024;

interface ExecError extends Error {
  code?: number | string | null;
  status?: number | null;
  signal?: string | null;
  killed?: boolean;
  stdout?: unknown;
  stderr?: unknown;
}

function options(opts: ToolOptions = {}) {
  const fixed = { LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8', LANGUAGE: 'C' };
  return {
    encoding: 'buffer' as const,
    timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, ...(opts.keepLocale ? {} : fixed) },
  };
}

/**
 * 命令输出转文字。中文 Windows 的命令行工具按 GBK 输出，照 UTF-8 解会把中文路径变成乱码、目录就找不到了：
 * 不是合法 UTF-8 时在 Windows 上改按 GBK 解；别的系统一律 UTF-8。
 */
export function decodeToolOutput(raw: unknown, platform: NodeJS.Platform = process.platform): string {
  if (!(raw instanceof Uint8Array)) return String(raw ?? '');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return new TextDecoder(platform === 'win32' ? 'gbk' : 'utf-8').decode(raw);
  }
}

function failed(err: ExecError, stdout: unknown, stderr: unknown): ToolResult {
  const code = typeof err.status === 'number' ? err.status : typeof err.code === 'number' ? err.code : null;
  return {
    code,
    stdout: decodeToolOutput(stdout),
    stderr: decodeToolOutput(stderr) || (code === null ? err.message : ''),
    missing: err.code === 'ENOENT',
    timedOut: err.code === 'ETIMEDOUT' || (err.killed === true && code === null),
  };
}

export const systemRunner: ToolRunner = {
  run(file, args, opts) {
    return new Promise((resolve) => {
      execFile(file, args, options(opts), (err, stdout, stderr) => {
        resolve(err ? failed(err as ExecError, stdout, stderr) : { code: 0, stdout: decodeToolOutput(stdout), stderr: decodeToolOutput(stderr), missing: false, timedOut: false });
      });
    });
  },
  runSync(file, args, opts) {
    try {
      const stdout = execFileSync(file, args, { ...options(opts), stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, stdout: decodeToolOutput(stdout), stderr: '', missing: false, timedOut: false };
    } catch (e) {
      const err = e as ExecError;
      return failed(err, err.stdout, err.stderr);
    }
  },
  runDetached(file, args) {
    try {
      const { env, windowsHide } = options();
      const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide, env });
      child.on('error', () => undefined); // 命令不存在时异步报错：没人接会把整个后端顶垮
      child.unref();
    } catch {
      /* 起不来就算了：这里已经在退出途中 */
    }
  },
};
