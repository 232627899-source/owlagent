/**
 * RPA 子进程报错输出的「只留尾部」缓冲（2026-10-18 审查 P1-8）。
 *
 * 病根：一个流程能跑几百步、引擎每步都刷日志，全量拼字符串会几十~几百 MB 常驻内存，出问题时先 OOM 再谈停止。
 * 只给 stderr 用。stdout 是一行一条 JSON，按行处理、不攒着：最后那行结果可能有好几 MB，截掉开头就整条读不出来。
 * 截断点落在行中就把前半行丢掉（半行本来也解析不了）。
 */

export const RPA_ERR_CAP = 200 * 1024; // stderr 尾巴 200KB（与 chat/jobs 同口径）

export function appendCapped(prev: string, chunk: string, cap: number): string {
  const next = prev + chunk;
  if (next.length <= cap) return next;
  const cut = next.slice(next.length - cap);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}
