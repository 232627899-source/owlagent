// stage-timeout.mjs 的类型声明。
//
// 为什么需要它：apps/backend/test/unit/stage-timeout.test.ts 要 import 这份 .mjs 真跑判定与收拾进程树，走的是 tsx；
// 没有声明时 tsc 报 TS7016（隐式 any），scripts/typecheck-test.mjs 的「新写/新改的测试必须类型干净」当场红。
// 做法与 scripts/t-status-table.d.mts 一致：一份实现 + 一份声明，引的是同一个文件。

/** 关名匹配 → 时限（分钟），按顺序第一个命中的算数。 */
export declare const STAGE_LIMITS: Array<[RegExp, number]>;
/** 认不出的关按这个分钟数兜底。 */
export declare const DEFAULT_LIMIT_MIN: number;
/** 这一关的时限（毫秒）；0＝不设时限。 */
export declare function stageTimeoutMs(label: string, env?: Record<string, string | undefined>): number;
/** 一关超时后收拾它留下的进程树；返回结束掉的进程数（出错 -1，非 Windows 0）。 */
export declare function killStageTree(
  rootPid: number | undefined,
  sinceMs: number,
  run?: (cmd: string, args: string[], opts: Record<string, unknown>) => { stdout?: string | Buffer | null },
): number;
