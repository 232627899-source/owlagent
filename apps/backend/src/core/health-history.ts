/**
 * 运行健康快照（2026-10-21）：云上后端在**完全空闲**时崩了两次（0xC0000409），日志里死前 5 小时一片空白，
 * 事后连「崩前内存多少、有几个作业、向量模型在不在」都不知道。
 *
 * 这里每 10 分钟往 <数据根>/diagnostics/health-history.ndjson 追加一行（超 2MB 轮转一份 .1），
 * 崩溃后再看最后几行就有据可查。只写数字，绝不写任何用户内容/密钥。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface HealthSample {
  rssMB: number;
  heapUsedMB: number;
  externalMB: number;
  arrayBuffersMB: number;
  uptimeSec: number;
  activeJobs: number;
  vectorWorker: boolean;
  vectorModel: boolean;
}

export const HEALTH_HISTORY_MAX_BYTES = 2 * 1024 * 1024;

/** 一条快照转成 JSON 行（纯函数，便于单测；字段顺序固定，方便人眼看）。 */
export function healthSampleLine(s: HealthSample, at = Date.now()): string {
  const round = (n: number): number => Math.max(0, Math.round(n));
  return JSON.stringify({
    at: new Date(at).toISOString(),
    rssMB: round(s.rssMB),
    heapMB: round(s.heapUsedMB),
    extMB: round(s.externalMB),
    abMB: round(s.arrayBuffersMB),
    upSec: round(s.uptimeSec),
    jobs: round(s.activeJobs),
    vec: s.vectorWorker ? (s.vectorModel ? 'model' : 'worker') : 'off',
  });
}

/** 追加一行；文件超上限就先轮转成 .1（只留一份旧档，绝不无限长）。任何失败静默——诊断绝不能连累主流程。 */
export function appendHealthSample(dir: string, line: string, maxBytes = HEALTH_HISTORY_MAX_BYTES): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'health-history.ndjson');
    try {
      const st = fs.statSync(file);
      if (st.size > maxBytes) fs.renameSync(file, file + '.1');
    } catch {
      /* 还没有这个文件：直接写 */
    }
    fs.appendFileSync(file, line + '\n', 'utf8');
  } catch {
    /* 诊断失败不影响任何功能 */
  }
}

/**
 * 内存「一个台阶地长」的判据（2026-10-21）：云上崩前 5 小时从 454MB 涨到 878MB，日志里只有一条条「新高」，
 *   没有「涨得不对劲」的告警。这里给健康快照配一条硬判据：两次采样之间涨超过阈值（默认 100MB）就算跳变。
 *   返回 null＝没跳变；否则返回人话描述（含涨了多少），交给调用方写 WARN。
 */
export function memoryJump(now: number, prev: number | undefined, thresholdMB = 100): string | null {
  if (prev === undefined || !Number.isFinite(prev) || !Number.isFinite(now)) return null;
  const delta = Math.round(now - prev);
  if (delta < thresholdMB) return null;
  return `常驻内存 10 分钟内涨了 ${delta}MB（${Math.round(prev)}MB → ${Math.round(now)}MB）`;
}