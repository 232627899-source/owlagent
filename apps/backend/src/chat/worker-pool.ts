import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createLogger } from '../core/logger.js';
import { residentWorkerIdleTtlMs } from '../config/paths.js';
import { trackEngineChild } from '../runtime/engine-pids.js';

const log = createLogger('chat');

/**
 * 常驻对话工作进程池（首响加速·阶段3 从 jobs.ts 拆出成族·T114 2026-09-05）。
 *
 * 按用户一个 chat-serve 常驻进程，复用 Python 启动 + 全模块加载（每轮省 ~0.4-0.5s 冷启动）。
 * 关闭开关 OWLAGENT_NO_CHAT_WORKER=1（文档铁律「保持一次性进程回退开关」）；
 * 池忙 / 起不来 / 写失败一律由调用方回一次性 spawn（零回归）。
 *
 * ★T114 新增「空闲回收」：常驻进程一直挂着就一直占内存（云端多客户尤其肉疼）。
 *   回收只杀 `busy=false` 且空闲超 TTL 的——在飞的活绝不被打断；下一条请求进来时
 *   `prewarm()`（chat/routes.ts 请求入口）与后端装配**并行**重拉，用户侧首响几乎无感。
 *   `OWLAGENT_CHAT_WORKER_IDLE_MS=0` ＝**永不回收**（本机单人场景保留全热，能力一点不丢）。
 */
export interface ResidentWorker {
  child: ChildProcessWithoutNullStreams;
  busy: boolean;
  /** 当前占用该常驻进程的作业 id（空闲时为空，防止旧作业收尾误杀已接手新作业的进程）。 */
  activeJobId?: string;
  /** 最近一次转回空闲的时刻（ms）。忙的时候不刷新——回收器只看「空闲了多久」。 */
  idleSince: number;
}

export interface WorkerSpawnOpts {
  engineDir: string;
  py: string;
  childEnv: NodeJS.ProcessEnv;
}

/** 空闲回收 TTL：缺省按部署形态（本机 2 小时 / 云端 15 分钟）；OWLAGENT_CHAT_WORKER_IDLE_MS 可调，设 0＝永不回收。真源在 config/paths.residentWorkerIdleTtlMs。 */
function resolveIdleTtlMs(): number {
  return residentWorkerIdleTtlMs();
}

export class ChatWorkerPool {
  private readonly workers = new Map<string, ResidentWorker>();
  /** 常驻路总开关（OWLAGENT_NO_CHAT_WORKER=1 → 全走一次性 spawn）。 */
  readonly enabled = process.env.OWLAGENT_NO_CHAT_WORKER !== '1';
  /** 本池生效的空闲回收 TTL（毫秒·0＝永不回收）；只读、供诊断与单测。 */
  readonly idleTtlMs = resolveIdleTtlMs();
  private reaper: NodeJS.Timeout | undefined;

  get(key: string): ResidentWorker | undefined {
    return this.workers.get(key);
  }

  delete(key: string): void {
    this.workers.delete(key);
  }

  /** 该键上的就是这个 worker 时才摘除（防把后来重拉的那个误摘）。 */
  deleteIf(key: string, w: ResidentWorker): void {
    if (this.workers.get(key) === w) this.workers.delete(key);
  }

  /** 转回空闲：清空占用作业号并刷新空闲起点（回收器据此计时）。 */
  markIdle(w: ResidentWorker): void {
    w.busy = false;
    w.activeJobId = undefined;
    w.idleSince = Date.now();
  }

  /**
   * 预热常驻工作进程（首响加速⑨·2026-08-24）：请求一进就先把引擎拉起来——它的 ~0.5s 启动与后端的
   *   装配/载荷构建**并行**，等到 spawnEngine 时工作进程已热（首轮也免冷启动，不再只省第二轮起）。
   *   fire-and-forget：预热失败/忙等都不影响请求（调用方回退一次性 spawn）。
   */
  prewarm(username: string, opts: WorkerSpawnOpts): void {
    if (!this.enabled) return;
    try {
      const w = this.workers.get(username);
      if (w && !w.child.killed && w.child.exitCode === null) return; // 已热（或在飞）→ 不重复拉
      this.spawnWorker(username, opts);
    } catch {
      /* 预热失败绝不挡请求 */
    }
  }

  /** 取/拉工作进程（内部统一处）：池里有活进程就用，没有就拉一个 chat-serve。 */
  spawnWorker(username: string, opts: WorkerSpawnOpts): ResidentWorker {
    const existing = this.workers.get(username);
    if (existing && existing.child.pid && !existing.child.killed && existing.child.exitCode === null) return existing;
    const child = spawn(opts.py, ['-m', 'owlagent_engine.cli', 'chat-serve'], { cwd: opts.engineDir, env: opts.childEnv, windowsHide: true });
    trackEngineChild(child); // T94：登记进 engine-pids.json——主进程被强杀后，下次启动核对无误再回收
    // unref 全家：常驻进程绝不拖住宿主退出（测试进程能自然退出；生产关停由 supervisor taskkill /T 收树）。
    child.unref();
    for (const st of [child.stdout, child.stderr, child.stdin]) (st as unknown as { unref?: () => void }).unref?.();
    const w: ResidentWorker = { child, busy: false, idleSince: Date.now() };
    child.stdin.on('error', () => {});
    child.on('error', (err: Error) => {
      log.warn(`常驻引擎启动异常（${username}）：` + err.message);
      if (!w.busy) this.deleteIf(username, w);
    });
    child.once('close', () => {
      if (!w.busy) this.deleteIf(username, w);
    });
    if (child.pid) this.workers.set(username, w);
    child.stderr.on('data', (d: Buffer) => log.warn(`常驻引擎 stderr（${username}）：` + d.toString('utf-8').slice(0, 200)));
    if (child.pid) {
      log.info(`常驻对话工作进程已拉起（用户 ${username}·chat-serve）`);
      this.startReaper(); // 有进程了才起回收器（从没拉过进程的实例不留任何定时器）
    }
    return w;
  }

  /** 空闲回收一拍（导出给单测直接驱动，免得真等 15 分钟）。返回本拍回收了几个。 */
  reapOnce(now = Date.now()): number {
    if (this.idleTtlMs <= 0) return 0; // 0＝永不回收（本机单人场景保留全热）
    let n = 0;
    for (const [key, w] of [...this.workers]) {
      if (w.child.killed || w.child.exitCode !== null) {
        this.workers.delete(key); // 已死的顺手摘（pid 台账由 trackEngineChild 的 close 钩子自注销）
        continue;
      }
      if (w.busy) continue; // 在飞的活绝不被回收打断
      if (now - w.idleSince < this.idleTtlMs) continue;
      try {
        w.child.kill();
      } catch {
        /* 已退出 */
      }
      this.workers.delete(key);
      n += 1;
      log.info(`常驻对话工作进程空闲 ${Math.round((now - w.idleSince) / 60000)} 分钟已回收（用户 ${key}）`);
    }
    return n;
  }

  private startReaper(): void {
    if (this.reaper || !this.enabled || this.idleTtlMs <= 0) return;
    this.reaper = setInterval(() => this.reapOnce(), 60_000);
    this.reaper.unref?.(); // 绝不拖住宿主退出
  }

  /** 关停时停掉回收器（测试/关停链用；不杀进程——那由关停链的 taskkill /T 收树）。 */
  stopReaper(): void {
    if (!this.reaper) return;
    clearInterval(this.reaper);
    this.reaper = undefined;
  }

  /** 测试专用池访问器（**生产零调用**）：单测据它注入假 worker 验回收与聚合口径，免得为此真起进程。 */
  __workersForTest(): Map<string, ResidentWorker> {
    return this.workers;
  }

  /**
   * 常驻进程快照（**内部/单测用**：含用户名）。
   * ⚠️ 绝不经任何 HTTP 出口透出——对外只给 aggregate() 的聚合数（隐私口径与 FairGate.snapshot 一致）。
   */
  snapshot(now = Date.now()): Array<{ username: string; busy: boolean; idleMs: number }> {
    return [...this.workers].map(([username, w]) => ({
      username,
      busy: w.busy,
      idleMs: w.busy ? 0 : Math.max(0, now - w.idleSince),
    }));
  }

  /**
   * 对外聚合（**零用户名 / 零对话键**——与 fair-gate.ts 的 snapshot 同一条隐私口径：
   * 只给聚合数字，绝不暴露「谁在用、谁最近在用」）。
   */
  aggregate(now = Date.now()): { count: number; busy: number; idle: number; maxIdleMs: number } {
    let busy = 0;
    let maxIdleMs = 0;
    for (const w of this.workers.values()) {
      if (w.busy) {
        busy += 1;
        continue;
      }
      maxIdleMs = Math.max(maxIdleMs, now - w.idleSince);
    }
    const count = this.workers.size;
    return { count, busy, idle: count - busy, maxIdleMs };
  }
}
