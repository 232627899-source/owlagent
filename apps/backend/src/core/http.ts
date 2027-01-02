import type { ServerResponse as Response } from 'node:http';

// 心跳是传输层注释或空行，不算模型输出，不延长作业本身的无进度计时。
// 排队、转换和渲染时也让连接持续有字节通过，给短空闲超时的网关留下余量。
export const STREAM_PULSE_MS = 6_000;

function streamHeaders(res: Response, type: string): void {
  res.setHeader('Content-Type', type + '; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.socket?.setNoDelay(true);
  res.socket?.setKeepAlive(true, 10_000);
  res.flushHeaders();
}

function keepStreamOpen(res: Response, pulse: string): void {
  if (res.writableEnded || res.destroyed) return;
  const stop = () => {
    clearInterval(timer);
    res.off('finish', stop);
    res.off('close', stop);
  };
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return stop();
    if (res.writableNeedDrain) return;
    try { res.write(pulse); }
    catch { stop(); res.destroy(); }
  }, STREAM_PULSE_MS);
  timer.unref();
  res.once('finish', stop);
  res.once('close', stop);
}

export function setSSE(res: Response, owner: 'direct' | 'job' = 'direct'): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.setHeader('Connection', 'keep-alive');
  streamHeaders(res, 'text/event-stream');
  // 订阅作业有自己的背压队列和心跳，不能在这里重复写入。
  if (owner === 'direct') keepStreamOpen(res, ': ping\n\n');
}

export function setNDJSON(res: Response): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  streamHeaders(res, 'application/x-ndjson');
  keepStreamOpen(res, '\n');
}
