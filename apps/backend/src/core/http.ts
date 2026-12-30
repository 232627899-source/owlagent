// SSE 响应头统一设置（2026-08-28 体检收口：chat/apiservice 两处逐字重复·抽单源）
import type { Response } from 'express';

export function setSSE(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}
