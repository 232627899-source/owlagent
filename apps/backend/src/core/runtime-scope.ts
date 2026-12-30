/**
 * RWR-O · 运行作用域登记表（第二份升级方案 7.1「架构边界与运行作用域」落地第一步·2026-08-22 用户明令启动路线图）：
 * 每个进程级长期资源（定时器/连接/扫描器）都登记进作用域，带「怎么释放」的声明；
 * 关停时按**登记逆序**逐作用域排空（后登记的先释放）——先把「每处资源点可见、可验证释放」做实，
 * 统一的模块级生命周期控制器（启动/就绪/停止/强终四段合同）在其上逐步长出来，不一次重写。
 *
 * 铁律：
 *  · 登记绝不改变资源本身的行为（scopedInterval 返回的就是原生定时器，分毫不变）；
 *  · 释放尽力而为、单个失败不连累其余、绝不抛回关停主流程；
 *  · 只登记「进程级长寿命」资源——单任务/单请求期的子进程由各任务管理器自己跟踪（它们的关闭语义已就绪）。
 */
import { createLogger } from './logger.js';

const log = createLogger('runtime-scope');

type Release = () => void | Promise<void>;

export interface Scope {
  readonly name: string;
  /** 当前登记的未释放资源数（诊断/测试用）。 */
  readonly size: number;
  /** 登记一个定时器：返回原生定时器（行为零变化），作用域关闭时自动 clearInterval。 */
  scopedInterval(fn: () => void, ms: number): NodeJS.Timeout;
  /** 登记任意资源的释放回调（连接/扫描器/自定义句柄）。 */
  track(release: Release): void;
  /** 释放本作用域全部资源（幂等）。 */
  close(): Promise<void>;
}

class ScopeImpl implements Scope {
  private releases: Release[] = [];
  private closed = false;

  constructor(public readonly name: string) {}

  get size(): number {
    return this.releases.length;
  }

  scopedInterval(fn: () => void, ms: number): NodeJS.Timeout {
    const t = setInterval(fn, ms);
    this.track(() => clearInterval(t));
    return t;
  }

  track(release: Release): void {
    if (this.closed) {
      // 作用域已关又登记新资源＝漏释放现场：立即释放并告警（绝不静默漏掉）
      log.warn(`作用域「${this.name}」已关闭后仍有资源登记——已立即释放（请检查登记时机）`);
      try {
        void release();
      } catch {
        /* 释放失败不连累 */
      }
      return;
    }
    this.releases.push(release);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // 逆序释放（后登记的先释放——与关停排空同向）
    for (const rel of [...this.releases].reverse()) {
      try {
        await rel();
      } catch (e) {
        log.warn(`作用域「${this.name}」有资源释放失败（不连累其余）：${(e as Error)?.message || e}`);
      }
    }
    this.releases = [];
  }
}

const scopes: ScopeImpl[] = [];

/** 登记一个命名作用域（模块装载时调用一次）。 */
export function registerScope(name: string): Scope {
  const s = new ScopeImpl(name);
  scopes.push(s);
  return s;
}

/** 关停排空：按登记逆序逐作用域关闭（幂等·单项失败不连累）。返回各作用域释放前的资源数（诊断/测试）。 */
export async function drainAllScopes(): Promise<Array<{ name: string; released: number }>> {
  const report: Array<{ name: string; released: number }> = [];
  for (const s of [...scopes].reverse()) {
    report.push({ name: s.name, released: s.size });
    await s.close();
  }
  return report;
}

/** 当前各作用域未释放资源数（「单模块卸载后资源计数必须回到基线」的验证面）。 */
export function scopeReport(): Array<{ name: string; size: number }> {
  return scopes.map((s) => ({ name: s.name, size: s.size }));
}

/**
 * T94 · 关停编排入口：真正会「等作业→排空→冲刷会话→收连接→退出」的那个实现由 index.ts 在启动末尾登记。
 * 关停接口（POST /system/shutdown）与一键重启都经这里发起，绝不各写一套退出路径。
 */
export type ShutdownMode = 'graceful' | 'now';
type ShutdownFn = (mode: ShutdownMode, waitMs: number, reason: string) => Promise<void> | void;

let shutdownFn: ShutdownFn | null = null;
let shutdownStarted = false;

/** index.ts 在 registerGracefulShutdown 里登记唯一的关停实现（后登记覆盖前一个；测试可重复登记，传 null 撤销）。 */
export function registerShutdownHandler(fn: ShutdownFn | null): void {
  shutdownFn = fn;
  if (!fn) shutdownStarted = false;
}

/**
 * 请求一次关停。返回 false＝还没人登记关停实现（后端仍在启动 / 单元测试直接装配路由），
 * 调用方据此**如实回执**，绝不假装已经停了。
 */
export function requestShutdown(mode: ShutdownMode, waitMs: number, reason: string): boolean {
  if (!shutdownFn) return false;
  shutdownStarted = true;
  void Promise.resolve(shutdownFn(mode, waitMs, reason)).catch(() => undefined);
  return true;
}

/** 关停实现是否已就绪（回执要如实说「能不能停」，又不能因为问一句就把进程停了）。 */
export function hasShutdownHandler(): boolean {
  return !!shutdownFn;
}

/** 是否已经在关停途中（探活/回执用；绝不改变任何既有行为）。 */
export function isShuttingDown(): boolean {
  return shutdownStarted;
}
