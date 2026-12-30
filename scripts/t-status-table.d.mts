// t-status-table.mjs 的类型声明。
//
// 为什么需要它：这份台账生成器写成 .mjs（scripts/ 下的工具走 node 直接跑），而
// apps/backend/test/unit/t-status-table.test.ts 要 `await import()` 它真跑判定/出表/回写，
// 走的是 tsx。没有声明时 tsc 报 TS7016（隐式 any），
// scripts/typecheck-test.mjs 的「新写/新改的测试必须类型干净」当场红。
// 做法与 scripts/source-families-gate.d.mts 一致：一份实现 + 一份声明，引的是同一个文件。

/** 提交记录（git log 解析后的一条）。 */
export type CommitRec = { sha: string; date: string; subject: string; body: string };
/** 提及记录：某编号在某条提交里被点到。 */
export type MentionRec = { sha: string; date: string; subject: string; ctx: string };
/** 状态行。 */
export type StatusRow = { t: string; status: 'done' | 'partial' | 'open'; sha: string; date: string; count: number };
/** 方案解析结果：open 保方案原顺序；checkedTs＝已勾选编号（X-01 起也收）。 */
export type PlanTasks = { open: Array<{ t: string; title: string; tail: string }>; checked: number; checkedTs: string[] };
/** 方案全量清单（planAllSet 的返回；读不到方案文件时为 null＝退化为旧行为）。 */
export type PlanAll = { all: Set<string>; checked: Set<string> };

export declare const SINCE: string;
export declare function T_RE(): RegExp;
export declare const DONE_RE: RegExp;
export declare const HOLD_RE: RegExp;
export declare function extractTs(text: unknown): string[];
export declare function parseGitLog(raw: unknown): CommitRec[];
export declare function filterSince(commits: CommitRec[], since?: string): CommitRec[];
export declare function batchMapFrom(rootDir?: string): Array<{ re: RegExp; ts: string[] }>;
export declare function collectMentions(commits: CommitRec[], batchMap?: Array<{ re: RegExp; ts: string[] }>): Map<string, MentionRec[]>;
export declare function parsePlanTasks(md: unknown): PlanTasks;
export declare function planOpenSet(rootDir?: string): Set<string>;
export declare function planAllSet(rootDir?: string): PlanAll | null;
export declare function judge(mentions: Map<string, MentionRec[]>, planOpen: Set<string>, planAll?: PlanAll | null): { rows: StatusRow[]; ghosts: StatusRow[] };
export declare function buildTable(rows: StatusRow[], ghosts?: StatusRow[]): string;
export declare function readGitLog(rootDir?: string): string;
export declare function generate(opts?: { rootDir?: string; raw?: string | null }): { table: string; rows: StatusRow[]; ghosts: StatusRow[] };
/** X-01 回写勾选框：把判成 done 的方案内任务在方案文档里勾成 [x]（只勾不摘、幂等、「需用户：是」的绝不代勾）。返回新勾选数。 */
export declare function syncPlanTicks(rows: Array<Pick<StatusRow, 't' | 'status'>>, rootDir?: string): number;
