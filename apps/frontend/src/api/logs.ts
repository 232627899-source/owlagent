import { apiGet } from './client';

/** 运行日志（05 篇模块 13 / 权限 logs）：列出后端按天落盘的日志文件、读取某文件尾部内容。只读。 */
export interface LogFileMeta {
  name: string;
  size: number;
  mtime: number;
}
export interface LogList {
  enabled: boolean;
  files: LogFileMeta[];
}
export interface LogLine {
  n: number;
  level: string;
  text: string;
}
export interface LogContent {
  name: string;
  size: number;
  mtime: number;
  truncated: boolean;
  scanned: number;
  lines: LogLine[];
}

export interface ReadLogOptions {
  /** 只看某级别及以上：debug|info|warn|error。 */
  level?: string;
  /** 关键字过滤（大小写不敏感）。 */
  keyword?: string;
  /** 最多返回最后多少行。 */
  limit?: number;
}

/**
 * 实时算力负载（与日志同属排障·权限 logs）：纯聚合数字，绝不含用户名/对话键。
 * 用于「运行日志」面板顶部一行实时负载，帮运维一眼看出"卡"是占满排队还是别的故障。
 */
export interface EngineLoad {
  /** 名额上限（本机/云端规格自动定档）。 */
  maxConcurrency: number;
  /** 当前在跑的引擎数。 */
  activeCount: number;
  /** 当前排队等待的请求数。 */
  waitingCount: number;
  /** 当前有几个不同用户在用。 */
  distinctUsers: number;
  /** 最忙的单个用户占了几个名额（看有没有人占特别多）。 */
  topRunning: number;
}

export function listLogs() {
  return apiGet<LogList>('/api/logs');
}

export function getEngineLoad() {
  return apiGet<EngineLoad>('/api/engine-load');
}

export function readLog(name: string, opts: ReadLogOptions = {}) {
  const q = new URLSearchParams();
  if (opts.level) q.set('level', opts.level);
  if (opts.keyword) q.set('keyword', opts.keyword);
  if (opts.limit) q.set('limit', String(opts.limit));
  const qs = q.toString();
  return apiGet<LogContent>(`/api/logs/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`);
}
