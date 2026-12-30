/**
 * 经验账本与作业的接线（2026-10-19·Harness² 借鉴）：把「注入」与「收尾记账」从 jobs.ts 里挪出来，
 * 让主文件只为这两件事各留一行。
 *
 * 只做两件事：
 *   ① injectLessons：编程轮按用户原话命中经验 → 拼进 payload.memory + 返回供 emit 的来源条目（source='exp'）；
 *   ② outcomeFromLines：从 coding_plan 快照里数「收尾时还开着的步骤」（已登记事件，不引入新事件消费）。
 */
import { deriveLessons, pickLessons, renderLessonsBlock, type HarnessLessonStore } from '../harness/lessons.js';

export interface LessonSourceItem { source: 'exp'; ref: string }

/** 同一需求重试了几次：把最近一条用户消息归一后，数它在本轮上下文里出现过几次（-1）。上限 9，免得一条长对话刷出离谱数字。 */
export function countRetries(messages: Array<{ role?: string; content?: string }> | undefined): number {
  const users = (messages || []).filter((m) => m.role === 'user').map((m) => String(m.content || '').trim().replace(/\s+/g, ' '));
  if (users.length < 2) return 0;
  const last = users[users.length - 1];
  if (!last) return 0;
  const n = users.filter((t) => t === last).length - 1;
  return Math.max(0, Math.min(9, n));
}

/** ① 注入：返回本轮真正注入的经验条目（空数组＝没命中、什么都没改）。 */
export function injectLessons(
  store: HarnessLessonStore | undefined,
  scope: string,
  payload: { messages?: Array<{ role?: string; content?: string }>; memory?: string },
  limit = 3,
): { items: LessonSourceItem[]; block: string } {
  if (!store || !store.isEnabled(scope)) return { items: [], block: '' };
  const q = [...(payload.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
  const picked = pickLessons(store.list(scope), q, limit);
  const block = renderLessonsBlock(picked);
  if (!block) return { items: [], block: '' };
  payload.memory = [payload.memory || '', block].filter(Boolean).join('\n\n');
  store.pick(scope, q, limit); // 记一次 uses（排序用；与上面同一批）
  return { items: picked.map((l) => ({ source: 'exp' as const, ref: l.text })), block };
}

/** ② 收尾记账：从已登记事件 coding_plan / delegate_progress 抽取确定性信号，交给纯函数派生经验。 */
export function recordLessonsFromLines(
  store: HarnessLessonStore | undefined,
  scope: string,
  lines: string[],
  opts: { stopped: boolean; task: string; retries?: number; convId?: string },
): number {
  if (!store || !store.isEnabled(scope)) return 0;
  let openPlanSteps = 0;
  let verifyFailed = false;
  let verifyCmd = '';
  let subagentFailed = 0;
  for (const line of lines) {
    if (line.includes('"coding_plan"')) {
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          steps?: Array<{ status?: string }>;
          verify?: { cmd?: string; ok?: boolean };
          summary?: { checkup?: { ok?: boolean } };
        };
        if (ev.type === 'coding_plan') {
          if (Array.isArray(ev.steps)) {
            openPlanSteps = ev.steps.filter((s) =>
              s.status === 'doing' || s.status === 'pending' || (opts.stopped && s.status === 'unchecked')).length;
          }
          if (ev.verify && typeof ev.verify === 'object') {
            if (ev.verify.ok === false) {
              verifyFailed = true;
              if (ev.verify.cmd) verifyCmd = String(ev.verify.cmd);
            } else if (ev.verify.ok === true) {
              verifyFailed = false;
            }
          }
          if (ev.summary?.checkup?.ok === false) {
            verifyFailed = true;
          }
        }
      } catch { /* 半行忽略 */ }
    } else if (line.includes('"tool_result"') && line.includes('"delegate_task"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; name?: string; summary?: string; detail?: string };
        if (ev.type === 'tool_result' && ev.name === 'delegate_task') {
          const txt = `${ev.summary || ''} ${ev.detail || ''}`;
          const m = /(?:失败|出错|未完成)\s*(\d+)/.exec(txt);
          if (m) subagentFailed = Math.max(subagentFailed, parseInt(m[1], 10) || 1);
          else if (/失败|超时|报错/.test(txt) && !/失败\s*0\b/.test(txt)) subagentFailed = Math.max(subagentFailed, 1);
        }
      } catch { /* 半行忽略 */ }
    }
  }
  const rows = deriveLessons({
    stopped: opts.stopped,
    openPlanSteps,
    verifyFailed,
    verifyCmd: verifyCmd || undefined,
    subagentFailed: subagentFailed || undefined,
    task: opts.task,
    retries: opts.retries || 0,
  });
  let n = 0;
  for (const r of rows) if (store.record(scope, { ...r, convId: opts.convId })) n += 1;
  return n;
}
