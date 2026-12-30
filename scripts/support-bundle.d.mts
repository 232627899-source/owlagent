/** scripts/support-bundle.mjs 的类型声明（测试目录要类型干净；脚本本身仍是纯 JS，打包后直接 node 跑）。 */
export function redact(text: string): string;
export function tailLines(file: string, n: number): string;
export function buildSupportReport(opts: { appDataRoot: string; version?: string; now?: Date; includeLogs?: boolean }): string;
export function countContinuationMarks(text: string): { autoContinue: number; channelContinue: number; userStopped: number; crashResumed: number };
export function watchdogTaskState(runner?: () => void): 'registered' | 'missing' | 'unknown';
export function guardianLines(sup: unknown, nanny: unknown, now: number, alive: (pid: number) => boolean): string[];
