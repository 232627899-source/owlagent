/**
 * 创作台上传处理器共用三件套（2026-08-25·九个 NDJSON 端点前言归一）：
 * studioTmp（临时目录+用完必删）、receiveUpload（byteLimitTransform 计数收片·413 超限/400 空片挡在流前）、
 * ndjsonHead（定 200+NDJSON 头+writeLine——此后一切成败都走流内事件、绝不再改状态码）。
 * 九个处理器曾各写一份逐字节相同的前言（媒体就绪检查→扩展名清洗→临时目录→收片→判空→NDJSON 头+writeLine），
 * 各端点只留两句话术（媒体缺/空片）与各自的引擎调用；subtitle-burn/auto-subtitle 的信封头拆包收片形状独特、
 * 只复用 studioTmp/ndjsonHead/cleanup，不走 receiveUpload。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { byteLimitTransform } from './bytelimit.js';
import { enterBackground } from '../runtime/inflight.js';

/** 临时目录 + 清理（finally 必调·已删/不存在忽略）。从建目录到清理都算有活在后台跑：编码完还要保存成片，这时重启也是白做。 */
export function studioTmp(prefix: string): { tmp: string; cleanup: () => void } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const leave = enterBackground();
  return {
    tmp,
    cleanup: () => {
      leave();
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* 已删/不存在，忽略 */
      }
    },
  };
}

/** 计数收片：超限 413 / 空片 400（话术各端点自带）挡在流前；已挡住（响应已发）→ false。 */
export async function receiveUpload(req: Request, res: Response, srcPath: string, emptyMsg: string): Promise<boolean> {
  const limiter = byteLimitTransform();
  try {
    await pipeline(req, limiter, fs.createWriteStream(srcPath));
  } catch (e) {
    const msg = (e as Error).message || '接收录像失败';
    res.status(/超过上限/.test(msg) ? 413 : 500).json({ error: msg });
    return false;
  }
  if (limiter.bytes === 0) {
    res.status(400).json({ error: emptyMsg });
    return false;
  }
  return true;
}

/** 切 NDJSON「边转边推」：**此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件，绝不再改状态码。**
 *  空录像/超上限已在 receiveUpload 守住。返回 writeLine（连接已断静默忽略）。 */
export function ndjsonHead(res: Response): (obj: unknown) => void {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  return (obj: unknown) => {
    try {
      res.write(JSON.stringify(obj) + '\n');
    } catch {
      /* 连接已断，忽略 */
    }
  };
}
