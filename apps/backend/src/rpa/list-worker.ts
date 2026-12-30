import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { AuthInfo } from '../auth/service.js';
import { engineSpawnConfig, onChildLines, stopEngineTree } from '../core/engine-run.js';
import { trackEngineChild } from '../runtime/engine-pids.js';
import { enterInflight } from '../runtime/inflight.js';
import { createIdleWatchdog, finalOf, listReply, noAnswer, type ListReply } from './run-finalize.js';

interface Worker {
  key: string;
  child: ChildProcessWithoutNullStreams;
  idle?: NodeJS.Timeout;
  pending?: { touch(): void; finish(reply: ListReply | null): void };
}

/** 只复用一个 Python 进程，不保存流程或回执。每次查询仍由 FlowStore 读盘。
 *  返回 null 才由路由走原来的一次性命令。引擎报错、结果损坏和超时都直接交给用户。 */
export class RpaListWorker {
  private current?: Worker;
  private closed = false;

  constructor(private readonly idleMs = 20_000) {}

  close(): void {
    this.closed = true;
    this.retire();
  }

  private retire(w = this.current): void {
    if (!w || this.current !== w) return;
    this.current = undefined;
    clearTimeout(w.idle);
    // 已写入的查询可以做完。切换用户后旧进程的 close 不会摘掉新进程。
    if (w.child.stdin.writable) w.child.stdin.end();
  }

  private markIdle(w: Worker): void {
    w.child.unref();
    if (this.current === w) w.idle = setTimeout(() => this.retire(w), this.idleMs).unref();
  }

  async list(auth: AuthInfo, fsRoot: string | null, archived: boolean): Promise<ListReply | null> {
    if (this.closed) return { ok: false, error: '服务正在关闭，请稍后重试' };
    if (process.env.OWLAGENT_NO_RPA_LIST_WORKER === '1') {
      this.retire();
      return null;
    }
    const config = engineSpawnConfig();
    if (fsRoot) config.childEnv.OWLAGENT_FS_ROOT = fsRoot;
    config.childEnv.OWLAGENT_RPA_LIST_WS = auth.workspaceKey;
    // 包含当前身份、角色、解释器、应用和个人目录。只留摘要，不额外保存环境里的令牌。
    const key = createHash('sha256').update(JSON.stringify([
      auth.username, auth.role, auth.profileDir, auth.impersonatedBy, auth.via, config,
    ])).digest('hex');
    const old = this.current;
    if (old && (old.key !== key || old.child.killed || old.child.exitCode !== null ||
        old.child.signalCode !== null || !old.child.stdin.writable)) this.retire(old);
    if (old?.pending) return null; // 不排队，也不让两个请求同时读同一条管道
    const w = this.current ?? this.start(key, config);
    if (!w) return null;
    clearTimeout(w.idle);
    w.child.ref();
    const leave = enterInflight('rpa');
    return new Promise((resolve) => {
      const watchdog = createIdleWatchdog(30_000, () => {
        this.retire(w);
        stopEngineTree(w.child);
        w.pending?.finish({ ok: false, error: noAnswer('list', '引擎 30 秒没有回应，已经中断') });
      });
      w.pending = {
        touch: watchdog.touch,
        finish: (reply) => {
          w.pending = undefined;
          watchdog.stop();
          leave();
          this.markIdle(w);
          resolve(reply);
        },
      };
      try { w.child.stdin.write(archived ? '1\n' : '0\n'); }
      catch { this.retire(w); w.pending.finish(null); }
    });
  }

  private start(key: string, config: ReturnType<typeof engineSpawnConfig>): Worker | undefined {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(config.py, ['-m', 'owlagent_engine.cli', 'rpa', 'list-serve'],
        { cwd: config.engineDir, env: config.childEnv, windowsHide: true });
    } catch { return undefined; }
    trackEngineChild(child);
    const w: Worker = { child, key };
    const down = () => {
      this.retire(w);
      // 只有完全没回执的启动或管道失败才回退一次性查询。
      w.pending?.finish(this.closed ? { ok: false, error: '服务正在关闭，请稍后重试' } : null);
    };
    child.on('error', down);
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      (stream as { unref?: () => void }).unref?.();
      stream.on('error', down);
    }
    child.stderr.on('data', () => w.pending?.touch());
    const takeLine = (line: string) => {
      if (!w.pending) { this.retire(w); return; }
      const reply = listReply(finalOf(line));
      if (!reply.ok) this.retire(w);
      w.pending.finish(reply);
    };
    const lines = onChildLines(child.stdout, takeLine, () => w.pending?.touch());
    child.once('close', () => {
      const rest = lines.takeRest().trim();
      if (rest) takeLine(rest);
      down();
    });
    this.current = w;
    return w;
  }
}
