// source-families.mjs 的类型声明（P9·2026-09-07）。
// 为什么不是直接写成 .ts：这份登记册要被两边同时引——.ts 测试（走 tsx）与 scripts/ 下的 .mjs 门禁（走 node）。
// 写成 .mjs + 一份真声明，两边引的就是同一个文件、同一份数据；写成 .ts 则门禁那边引不动，
// 只能另抄一份——那正是「同一逻辑只留一处真源」要拦的事。做法与本目录的 _iso-guard.d.mts 一致。
export type FamilyExtra = { file: string; why: string };
export type FamilyDrop = { file: string; why: string };
export type Family = {
  /** 族名（read*Src 与门禁报文都用它）。 */
  id: string;
  /** 族长文件（仓库相对路径）。不在盘上时这一族如实跳过。 */
  root: string;
  /** 今天 regression-helpers.ts 里那份清单，原样原序（允许重复项，见 cli 族的说明）。 */
  base: string[];
  /** 两条判据都发现不了、但必须合并读的（每项必须写 why）。 */
  extra: FamilyExtra[];
  /** 判据发现了但明确不并的（每项必须写 why；判据不再发现它时门禁报「已冗余」）。 */
  drop: FamilyDrop[];
};
export declare const REPO_ROOT: string;
export declare const SCAN_TREES: string[];
export declare const FAMILIES: Family[];
export declare const BASE_ONLY_ENV: string;
export declare function familyById(id: string): Family | null;
export declare function fileExists(root: string, rel: string): boolean;
export declare function resolveModule(root: string, fromRel: string, spec: string): string | null;
/** TS/JS 词法切词（2026-09-08 返工新增）：t ∈ 'id'|'str'|'p'|'num'，nl＝与上一个词之间有没有换行。 */
export declare function tsTokens(text: string): Array<{ t: 'id' | 'str' | 'p' | 'num'; v: string; line: number; nl: boolean }>;
/** Python 逻辑语句切分（括号未闭合/行尾反斜杠时接下一行）：code 已抹掉字符串内容，comments 是这条语句上的全部注释。 */
export declare function pyStatements(text: string): Array<{ code: string; comments: string[] }>;
/**
 * Python 逐行扫（字符串内容抹成空格、注释单独摘出、三引号跨行带状态）——`pyStatements` 与
 * `pyDunderAll` 的底子，`scripts/source-families-gate.mjs` 也现读它判「这份文件是不是空壳」。
 * 一直是导出的，只是此前漏登记在本声明里（2026-09-10 补）。
 * **收到非字符串会抛 TypeError**：上游把「这份文件读不出来」当成有效文本传下来时，
 * 与其崩成 `undefined.split`（读起来像分词器有 bug、把人引错方向），不如当场说清是谁传了什么。
 */
export declare function pyScanLines(text: string): Array<{ code: string; comment: string | null }>;
/** 这条语句上的 noqa 覆不覆盖 F401（裸 noqa ＝禁用全部码，含 F401）。 */
export declare function noqaCoversF401(comments: string[]): boolean;
export declare function directReexports(root: string, rel: string): string[];
/** #2 断案器：readOr 踩到「不可能路径」（readFileSync 返回非字符串）时留下的现场（至多留最近 20 条）。 */
export declare const readAnomalies: Array<{ rel: string; got: string; fsPatched: boolean; at: string }>;
export declare function reexportClosure(root: string, rootRel: string): string[];
export declare function inEdgeMap(root: string): Map<string, Set<string>>;
export declare function soleInEdgeCandidates(root: string, fam: Family): Array<{ file: string; importer: string }>;
export declare function familyFiles(id: string, opts?: { root?: string; baseOnly?: boolean }): string[];
export declare function familyFilesOf(fam: Family, opts?: { root?: string; baseOnly?: boolean }): string[];
export declare function familySrc(id: string, opts?: { root?: string; baseOnly?: boolean }): string;
export declare function clearFamilyCache(): void;
