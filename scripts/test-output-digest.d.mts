// test-output-digest.mjs 的类型声明。
//
// 为什么需要它：摘要函数写成 .mjs（覆盖率门禁走 node 直接跑、要 import 它），而
// apps/backend/test/unit/test-output-digest.test.ts 要 import 它来验各种输出形态，走的是 tsx。
// 没有声明时 tsc 报 TS7016（隐式 any），`scripts/typecheck-test.mjs` 的「新写/新改的测试必须类型干净」当场红。
// 做法与 scripts/source-families-gate.d.mts 一致：一份真源 + 一份声明。

export type TestFailureDigest = {
  /** failing-section＝取到了收尾汇总段；marks-and-tail＝没有汇总（多半半路崩了），收 ✖ 行 + 末尾；empty＝没有任何输出。 */
  kind: 'failing-section' | 'marks-and-tail' | 'empty';
  /** 摘出来的行（已去颜色控制码、已去末尾空行、最多 maxLines 行）。 */
  lines: string[];
  /** 超出 maxLines 没打出来的行数（调用方要如实报）。 */
  omitted: number;
  /** 套件计数行（ℹ tests / pass / fail …），最多 8 行。 */
  summary: string[];
};

export declare function digestTestFailures(text: unknown, opts?: { maxLines?: number }): TestFailureDigest;

/** 一处失败的分类（后端全量关的崩溃复验用·2026-09-23）。 */
export type ClassifiedFailure = {
  /** 失败用例所在文件（「test at …」那一行里的路径）。 */
  where: string;
  /** 失败标题（整个文件崩了时就是那个 .test 文件路径）。 */
  title: string;
  /** 是不是「进程崩了」的形状（整个文件没报出用例就退出 / 子进程退出码 0xC0000409）。 */
  crash: boolean;
  /** 人话原因。 */
  why: string;
};

export declare function classifyFailures(text: unknown): { items: ClassifiedFailure[]; allCrash: boolean };
