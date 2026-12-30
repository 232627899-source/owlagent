// source-families-gate.mjs 的类型声明。
//
// 为什么需要它：这份门禁写成 .mjs（scripts/ 下的闸走 node 直接跑），而
// apps/backend/test/unit/source-families.test.ts 要 `await import()` 它来验判据，
// 走的是 tsx。没有声明时 tsc 报 TS7016（隐式 any），
// `scripts/typecheck-test.mjs` 的「新写/新改的测试必须类型干净」当场红。
// 做法与 apps/backend/test/_source-families.d.mts 一致：一份真源 + 一份声明，
// 两边引的是同一个文件，不必另抄一份实现。

import type { Family } from '../apps/backend/test/_source-families.d.mts';

/** 台账文件的仓库相对路径。 */
export declare const BASELINE_REL: string;
/** `--write` 给新条目填的占位理由（空串，逼人手写）。 */
export declare const EMPTY_WHY: string;

/** 台账里的一条：某份文件为什么这样处置。 */
export type FamilyLedgerEntry = { file: string; why?: string };

/** 两本台账：autoMerged＝真并进合并读的；soleInEdge＝只报不并的。 */
export type FamilyBaseline = {
  generatedAt?: string;
  note?: string;
  autoMerged?: Record<string, FamilyLedgerEntry[]>;
  soleInEdge?: Record<string, FamilyLedgerEntry[]>;
};

export type FamilyCheckResult = {
  violations: string[];
  skipped: string[];
  families: number;
  autoMerged: Record<string, FamilyLedgerEntry[]>;
  soleInEdge: Record<string, FamilyLedgerEntry[]>;
};

export declare function readBaseline(root?: string): FamilyBaseline;

/** 这份文件有没有「实质内容」（去掉空白与整行注释之后还剩东西）。读不到一律算没有。 */
export declare function hasSubstance(root: string, rel: string): boolean;

/** 这条 why 站不站得住：空 / 全空白 / 占位串 / 太短，各自回一句人话，站得住回 null。 */
export declare function whyProblem(why: unknown): string | null;
export declare function autoWhyProblem(why: unknown): string | null;

export declare function checkSourceFamilies(
  root?: string,
  baseline?: FamilyBaseline,
  families?: Family[],
): FamilyCheckResult;

/** 重建两本台账。prev=null ＝ 台账还没立的那一趟（首次 --write）。 */
export declare function buildBaseline(
  root?: string,
  prev?: FamilyBaseline | null,
  families?: Family[],
): FamilyBaseline;
