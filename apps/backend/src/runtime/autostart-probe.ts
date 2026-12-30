/**
 * 开机自启状态探针登记口（2026-09-20）：
 * 「看护计划任务在不在」的唯一真源在 chat/system-routes.ts（它拿 schtasks 查、带 5 秒超时、查不成回 null），
 * 别处要用就**登记进来共用同一处**，绝不各写一份 schtasks 调用（与 runtime/inflight.ts 的作业数探针同款）。
 *
 * 语义三态，**null 不许当 false 用**：true＝任务在；false＝查了、确实没有；null＝没查成 / 不支持（未知）。
 * 提醒类逻辑遇到 null 一律不吭声——「不知道」绝不当成「没装」去打扰用户。
 */
let probe: (() => Promise<boolean | null>) | null = null;

/** 登记探针（system-routes 建路由时调一次）；传 null 摘掉（测试收尾用）。 */
export function registerAutostartProbe(fn: (() => Promise<boolean | null>) | null): void {
  probe = fn;
}

/** 看护计划任务在不在：没人登记探针时回 null（未知），绝不假称没有。 */
export function autostartTaskState(): Promise<boolean | null> {
  return probe ? probe() : Promise.resolve(null);
}
