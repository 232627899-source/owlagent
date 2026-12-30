// _e2e-queue.mjs 的手写声明（与 _exit-note.d.mts 同一做法：让 .ts 测试静态引用时有类型，不靠强转）。
export interface QueueItem { file: string }
export interface QueueResult { file: string; ok: boolean; ms: number; tail: string }
export const MISSED_TAIL: string;
export function runQueue<I extends QueueItem, R>(o: {
  parallel: I[];
  serial?: I[];
  concurrency: number;
  runItem: (item: I, i: number, wid: number) => Promise<R>;
}): Promise<R[]>;
export function markMissed(items: QueueItem[], results: Array<QueueResult | undefined>): string[];
