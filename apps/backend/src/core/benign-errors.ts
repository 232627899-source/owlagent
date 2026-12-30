/**
 * 良性异常判定（血泪第 14 条·单一真源）：
 * 流式/代理转发时客户端断连、子进程快速退出时 stdin 的异步 EOF（EPIPE/流生命周期码）等
 * 「单次调用级」意外只配记日志，绝不配让后端主进程崩退重启——崩退→被拉起→中途数据半写的
 * 事故比一次失败回执严重得多（黑盒报告 BUG-26：子进程秒退的 stdin 异步 EOF 曾能顶垮整个后端）。
 *
 * 真·致命异常（不在这份清单里的）照旧退进程交 supervisor 重启（见 index.ts 安全网注释）。
 */
export const BENIGN_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'EOF', // Windows 写实测（2026-08-20 BUG-26 复证）：子进程秒退后写 stdin，WriteWrap 异步报 write EOF——与 EPIPE 同族（管道对端没了）
  'ERR_STREAM_PREMATURE_CLOSE',
  'ECONNABORTED',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
]);

/** 该异常是不是「单次调用级」良性意外（只记日志·不退进程）。纯函数、可门禁。 */
export function isBenignError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return !!code && BENIGN_ERROR_CODES.has(code);
}
