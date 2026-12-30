// _exit-note.mjs 的手写声明（与 _iso-guard.d.mts 同一做法：让 .ts 测试静态引用时有类型，不靠强转）。
export function describeFailedExit(r: { code: number | null; signal?: string | null; output?: string }): string;
