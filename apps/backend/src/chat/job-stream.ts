import { STREAM_PULSE_MS } from '../core/http.js';
import { END_EVENT_LINE, isEndLine, visibleJobLine } from './usage-collect.js';

// 独立于模型和工具执行的时限，只约束下行连续完全写不动的时间。
export const STREAM_DRAIN_IDLE_MS = 30 * 60_000;

interface JobStreamResponse {
  readonly writableLength?: number;
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
  write(chunk: string): boolean;
  once(event: 'close' | 'drain' | 'finish', listener: () => void): void;
  off(event: 'close' | 'drain' | 'finish', listener: () => void): void;
  end(): void;
  destroy(): void;
}

export interface JobListener {
  (line: string, delivered?: () => void): void;
  waitForDrain?: (resume: () => void) => boolean;
}
type BufferState = { lines: string[]; done: boolean; subs: Set<JobListener> };

/** 游标是已完整消费的事件条数。即使客户端正好读到末尾，也明确结束，避免空等。 */
export function replayAndFollow(
  job: BufferState, from: number, receive: JobListener, delivered: () => void, deferAck = false,
): () => void {
  let next = Number.isFinite(from) && from > 0 ? Math.min(Math.trunc(from), job.lines.length) : 0;
  let ended = false;
  function send(line: string) {
    ended = isEndLine(line);
    receive(line, ended && deferAck ? delivered : undefined);
    if (ended && !deferAck) delivered();
  }
  // emit 总是先追加到作业缓冲，再通知订阅。慢读端只保留自己的游标，其他用户照常收取。
  function pump() {
    while (!ended && !receive.waitForDrain?.(pump)) {
      if (next < job.lines.length) {
        send(job.lines[next++]);
      } else if (job.done) {
        const last = job.lines.at(-1);
        send(last && isEndLine(last) ? last : END_EVENT_LINE);
      } else break;
    }
  }
  pump();
  if (ended || job.done) return () => {};
  job.subs.add(pump);
  return () => job.subs.delete(pump);
}

/** 只有末帧交给 HTTP 并且响应发送完成才确认交付。断开连接不会停止后台作业。 */
export function writeJobStream(
  res: JobStreamResponse, showSource: boolean, subscribe: (send: JobListener) => (() => void) | null,
): void {
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let drainTimeout: ReturnType<typeof setTimeout> | undefined;
  let resume: (() => void) | undefined;
  let buffered = 0;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(drainTimeout);
    res.off('close', close);
    res.off('drain', drain);
    resume = undefined;
    unsubscribe?.();
  }
  function watchDrain() {
    clearTimeout(drainTimeout);
    buffered = res.writableLength ?? 0;
    drainTimeout = setTimeout(() => {
      close();
      res.destroy();
    }, STREAM_DRAIN_IDLE_MS);
    drainTimeout.unref?.();
  }
  function write(chunk: string) {
    if (closed || res.destroyed || res.writableEnded) {
      close();
      return;
    }
    try {
      if (res.write(chunk) === false) {
        watchDrain();
        res.once('drain', drain);
      }
    } catch {
      close();
      res.destroy();
    }
  }
  const send: JobListener = (raw, acknowledge) => {
    write('data: ' + visibleJobLine(raw, showSource) + '\n\n');
    if (closed || !isEndLine(raw)) return;
    close();
    // 末帧也可能堵在发送队列。既不提前确认，也不让没有 finish 的死连接永久持有作业。
    const timeout = setTimeout(() => res.destroy(), STREAM_DRAIN_IDLE_MS);
    timeout.unref?.();
    const disconnected = () => {
      clearTimeout(timeout);
      res.off('finish', finished);
    };
    const finished = () => {
      clearTimeout(timeout);
      res.off('close', disconnected);
      acknowledge?.();
    };
    res.once('finish', finished);
    res.once('close', disconnected);
    res.end();
  };
  send.waitForDrain = (pending) => {
    if (closed) return true;
    if (!drainTimeout) return false;
    resume = pending;
    return true;
  };
  function drain() {
    clearTimeout(drainTimeout);
    drainTimeout = undefined;
    const pump = resume;
    resume = undefined;
    if (!closed) pump?.();
  }
  res.once('close', close);
  unsubscribe = subscribe(send);
  if (closed) {
    unsubscribe?.(); // 已完成任务在 subscribe 返回前就可能重放到末尾。
    return;
  }
  if (!unsubscribe) {
    send(JSON.stringify({ type: 'error', error: '这条生成的实时连接没找到了（可能已经完成、或程序刚重启过）。如果没看到结果，请刷新对话查看已保存的内容。' }));
    send(END_EVENT_LINE);
    return;
  }
  heartbeat = setInterval(() => {
    if (!drainTimeout) write(': ping\n\n');
    else if (res.writableLength !== undefined && res.writableLength < buffered) watchDrain();
  }, STREAM_PULSE_MS);
  heartbeat.unref?.();
}
