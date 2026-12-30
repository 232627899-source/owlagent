// _iso-guard.mjs 的类型声明（C26·2026-09-06）。
// 为什么加它：测试目录进类型检查后，.ts 里 `await import('../_iso-guard.mjs')` 会报 TS7016
// （拿不到声明、隐式 any）。两条路——把 allowJs 打开（那是放宽整档编译选项，会被 typecheck-test
// 的 showConfig 比对当场拦下），或给这个共用工具件补一份真声明。补声明是能力增：
// 调用方从此有类型，写错参数当场红，而不是被 any 一路放行。
export declare function needsUiBase(src: unknown): boolean;
export declare function isParallelCandidate(name: unknown): boolean;
export declare function artifactsDir(scriptName: string): string;
/** 要一个空闲端口（listen 0 让内核分配）。发出去的号进本进程的登记册。 */
export declare function freePort(): Promise<number>;
/** 这个端口是不是本进程从 freePort 领的。 */
export declare function isIssuedPort(port: number | string): boolean;
/** 已发出的端口快照。 */
export declare function issuedPortList(): number[];
/** 打开端口审计：此后 listen 一个没领过的具体端口就抛错（OWL_PORT_AUDIT=1 时自动打开）。 */
export declare function installPortAudit(): void;
