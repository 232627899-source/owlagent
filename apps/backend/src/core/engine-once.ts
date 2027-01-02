import { spawn } from 'node:child_process';
import { engineSpawnConfig, onChildLines, guardEngineChild, stopEngineChild } from './engine-run.js';
import { trackEngineChild } from '../runtime/engine-pids.js';
import { GateAbortedError, type CreativeClient } from './fair-gate.js';
import { createLogger } from './logger.js';

const log = createLogger('engine-once');

// 一次性子命令共用进程、取消和超时逻辑。可恢复的后台对话由 jobs.ts 单独管理。
export interface EngineOnceOpts<T> {
  /** 子命令与参数，例如 ['docedit'] 或 ['pptx', 'rerender']。 */
  args: string[];
  /** 只传直接等待本次结果的响应。连接断开时停止无处交付的任务。 */
  client?: CreativeClient;
  /** stdin 上写的 JSON 请求体。 */
  payload: unknown;
  /** 仅由调用方提供本次任务的私有临时目录，子进程被中止时也可统一回收。 */
  tempDir?: string;
  /** 默认限制总时长。提供 isProgress 时限制相邻有效进展之间的静默时长。 */
  timeoutMs: number;
  isProgress?: (ev: Record<string, unknown>) => boolean;
  /** 超时/失败时给用户看的那句话（会被拼进错误）。 */
  label: string;
  /** 失败且引擎没回 error 时的兜底文案。 */
  fallbackError: string;
  /** 逐行事件：调用方在这里更新自己的 result/err 状态。 */
  onEvent: (ev: Record<string, unknown>) => void;
  /** 从调用方状态里取最终结果；返回 undefined ＝ 这轮没拿到东西（按失败处理）。 */
  pick: () => T | undefined;
}

export interface EngineOnceDeps {
  /** 起进程的方式（测试注入假子进程用；生产不传）。 */
  spawn?: typeof spawn;
  /** 生成子进程环境（测试可注入空配置，免得依赖真实数据根）。 */
  config?: () => { engineDir: string; py: string; childEnv: NodeJS.ProcessEnv };
}

export function runEngineOnce<T>(opts: EngineOnceOpts<T>, deps: EngineOnceDeps = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (opts.client?.destroyed) return reject(new GateAbortedError());
    // 先序列化，有循环引用等输入错误时不启动空等 stdin 的进程。
    const input = JSON.stringify(opts.payload);
    if (input === undefined) return reject(new TypeError('引擎请求缺少内容'));
    const { engineDir, py, childEnv } = (deps.config || engineSpawnConfig)();
    const argv = ['-m', 'owlagent_engine.cli', ...opts.args];
    const env = opts.tempDir
      ? { ...childEnv, TMPDIR: opts.tempDir, TMP: opts.tempDir, TEMP: opts.tempDir }
      : childEnv;
    const spawnOpts = { cwd: engineDir, env, windowsHide: true };
    const child = deps.spawn ? deps.spawn(py, argv, spawnOpts) : spawn(py, argv, spawnOpts);
    if (!deps.spawn) trackEngineChild(child);
    let settled = false;
    let failed = '';
    const onLine = (line: string) => {
      if (settled || !line) return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return; } // 忽略非 JSON 诊断行
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const ev = parsed as Record<string, unknown>;
      if (ev.type === 'error' && typeof ev.error === 'string') failed = ev.error;
      try {
        if (!failed && opts.isProgress?.(ev)) dispose.touch();
        opts.onEvent(ev);
      } catch (e) { fail(e, true); }
    };
    const reader = onChildLines(child.stdout, onLine);
    const dispose = guardEngineChild(child, {
      label: opts.label, timeoutMs: opts.timeoutMs,
      onTimeout: (msg, stopping) => fail(new Error(msg), stopping),
      log: (l) => log.warn(l),
    });
    const abort = () => fail(new GateAbortedError(), true);
    function finish() {
      settled = true;
      dispose();
      child.stdout.off('data', reader);
      opts.client?.off?.('close', abort);
    }
    function fail(error: unknown, stop: boolean | Promise<void> = false) {
      if (settled) return;
      finish();
      // 取消与静默超时都等进程树回收，再归还渲染名额和清理临时目录。
      if (stop === true && child.exitCode == null && child.signalCode == null) stop = stopEngineChild(child);
      if (typeof stop !== 'boolean') void stop.then(() => reject(error), () => reject(error));
      else reject(error);
    }
    child.once('close', () => {
      if (settled) return;
      onLine(reader.takeRest().trim());
      if (settled) return;
      finish();
      try {
        const got = opts.pick();
        if (got !== undefined) resolve(got);
        else reject(new Error(failed || opts.fallbackError));
      } catch (e) { reject(e); }
    });
    child.once('error', (e) => fail(e));
    // EPIPE 往往伴随引擎早退，等 close 以便优先保留引擎给出的原因。
    child.stdin.on('error', () => {});
    opts.client?.once?.('close', abort);
    try { child.stdin.end(input); } catch (e) { fail(e, true); }
  });
}
