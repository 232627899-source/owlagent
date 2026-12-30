import { randomBytes } from 'node:crypto';

/**
 * 一次调用的关联 id（2026-10-18 架构审查 A2 的第一小片）。
 *
 * 为什么需要：网页对话有作业 id 可以串日志，**外部通道与对外接口那两条路没有**——
 * 用户来一句「微信那条回复错了」，只能拿时间戳在所有通道日志里翻。给每次引擎调用发一个短 id，
 * 后端日志与（将来）引擎侧的 `OWLAGENT_TRACE_ID` 都用它，一条 grep 就能串起整轮。
 *
 * 格式：`前缀-8位十六进制`（例 `ch-9f3a1c02`）。短、可读、带前缀便于在日志里一眼看出是哪条链路。
 */
export function newTraceId(prefix = 't'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}
