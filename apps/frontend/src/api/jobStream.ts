/** 每次请求只持有一个父级监听器。拿到响应头后改由读流器处理停止。 */
export async function fetchWithDeadline(
  send: (signal: AbortSignal) => Promise<Response>, parent: AbortSignal | undefined, timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('连接等待超时', 'TimeoutError')), Math.max(1, timeoutMs));
  try {
    return await send(controller.signal);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}

export function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

// 业务 end 帧通常比 HTTP 的结束标记早一个网络分包。界面立即完成，后台等正常 EOF，
// 避免把成功的请求变成 ERR_ABORTED。异常代理在 end 后不关流时才有界清理。
async function finishResponse(reader: ReadableStreamDefaultReader<Uint8Array>, cancel: () => void) {
  const timer = setTimeout(cancel, 3_000);
  try {
    // 允许少量尾随换行或注释，防止坏服务端在结束后持续推送。
    for (let i = 0; i < 16; i++) {
      const part = await reader.read();
      if (part.done) return;
      if (part.value.byteLength > 4096) break;
    }
    cancel();
  } catch {
    // 已收到结束帧。清理期间的异常不能让已完成的作业再次订阅。
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

// 后端每 6 秒保活。按收到的字节重置空闲计时，活跃的作业没有总时间限制。
// 不等待损坏连接的取消回执，否则重连或主动停止也会被前一个 reader 卡住。
async function* chunks(
  body: ReadableStream<Uint8Array> | null, signal: AbortSignal | undefined, firstTimeout: number, idleTimeout: number,
  terminal?: { received: boolean },
): AsyncGenerator<Uint8Array> {
  if (!body) return;
  const reader = body.getReader();
  let timeout = firstTimeout;
  let stopped = false;
  let eof = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    while (!stopped && !signal?.aborted) {
      const timer = setTimeout(stop, Math.max(1, timeout));
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } finally {
        clearTimeout(timer);
      }
      if (part.done) { eof = true; break; }
      if (stopped) break;
      if (!part.value.byteLength) continue;
      timeout = idleTimeout;
      yield part.value;
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!stopped && !eof && terminal?.received) {
      void finishResponse(reader, stop);
    } else {
      if (!eof) stop();
      reader.releaseLock();
    }
  }
}

/** 代理可把 LF 转成 CRLF。只提交完整帧，保留跨包的 UTF-8 字符和分隔符。 */
export async function* sseData(
  resp: Response, signal: AbortSignal | undefined, firstTimeout: number, terminal?: { received: boolean },
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const boundary = /\r?\n\r?\n/g;
  let buf = '';
  for await (const bytes of chunks(resp.body, signal, firstTimeout, 60_000, terminal)) {
    boundary.lastIndex = Math.max(0, buf.length - 3);
    buf += decoder.decode(bytes, { stream: true });
    let start = 0;
    let match: RegExpExecArray | null;
    while ((match = boundary.exec(buf))) {
      if (signal?.aborted) return;
      const frame = buf.slice(start, match.index);
      start = boundary.lastIndex;
      const data = frame.startsWith('data:') && !frame.includes('\n')
        ? frame.slice(5)
        : frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n');
      if (data.trim()) yield data;
    }
    buf = buf.slice(start);
  }
}

/** 错误页也可能在收到响应头后断流，不让它拖住错误提示。 */
export async function errorBody(resp: Response, signal: AbortSignal | undefined, timeoutMs: number) {
  const decoder = new TextDecoder();
  let body = '';
  const deadline = Date.now() + timeoutMs;
  for await (const bytes of chunks(resp.body, signal, timeoutMs, timeoutMs)) {
    if (body.length + bytes.byteLength > 65_536 || Date.now() > deadline) return;
    body += decoder.decode(bytes, { stream: true });
  }
  return JSON.parse(body + decoder.decode()) as { error?: string; code?: string };
}
