import { ui as uiText } from '../i18n/ui';
import { effectivePlanStatus, hasWorkbench, hasWorkFailure } from './chatfmt';
import type { ViewMessage } from './conversation';

export interface DockScope {
  convId: string;
  sessionTitle: string;
  sending: boolean;
  confirmation: boolean;
  activeJobId?: string;
}

export interface DockTask {
  convId: string;
  index: number;
  message: ViewMessage;
  /** 留住渲染时的作业编号。重试、切换会话、队列自动放行后，旧按钮不得停掉新任务。 */
  jobId?: string;
  title: string;
  state: 'running' | 'confirm' | 'ended' | 'review' | 'stopped' | 'failed' | 'issues';
  issue: string;
}

// 中途补充写在仍在运行的助手消息之后，既不另算任务，也不改变任务题目。
function latestTurn(messages: readonly ViewMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return i;
    if (!messages[i].steer) break;
  }
  return -1;
}

/** 追加的补充仍属于当前轮，确认卡和方案卡会继续写在它前面的助手消息上。 */
export function confirmationTurn(messages: readonly ViewMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') {
      if (m.steer) continue;
      break;
    }
    if (m.confirm || (m.plans && !m.plans.done)) return i;
  }
  return -1;
}

function requestTitle(m: ViewMessage): string {
  const text = m.content?.trim().replace(/\s+/g, ' ');
  if (text && !/^(?:请|請)?(?:继续|繼續|接着做|接著做|继续执行|繼續執行|再试一次|再試一次|重试|重試|continue|retry)[。！!.]*$/i.test(text)) return text;
  return m.files?.[0]?.name || m.imageNames?.[0] || (m.images?.length ? uiText('图片提问') : '');
}

function taskStatus(m: ViewMessage, live: boolean, waiting: boolean): Pick<DockTask, 'state' | 'issue'> {
  if (m.stoppedByUser) return { state: 'stopped', issue: uiText('已停止') };
  if (m.error) return { state: 'failed', issue: uiText('回复中断') };
  if (waiting) return { state: 'confirm', issue: '' };
  if (live) return { state: 'running', issue: '' };
  const check = m.codingSummary?.checkup;
  const issue = m.codingPlan?.find(s => s.status === 'failed')?.text ||
    m.delegateProgress?.find(s => s.status === 'failed')?.title ||
    (m.codingVerify?.ok === false ? uiText('验证未通过') : '') || check?.issues?.[0]?.problem;
  // 有命令失败后，模型仍可能已自行修好。标出失败项，不把整轮回复宣判为失败。
  if (hasWorkFailure(m)) return { state: 'issues', issue: issue || uiText('执行记录中有失败项') };
  const unchecked = (s: { status: string }) => effectivePlanStatus(s.status, false) === 'unchecked';
  const step = m.codingPlan?.find(unchecked);
  const subtask = m.delegateProgress?.find(unchecked);
  if (issue || step || subtask || check?.ok === false || m.tools?.some(t => t.done === false)) {
    return { state: 'review', issue: issue || step?.text || subtask?.title || uiText('待核对') };
  }
  return { state: 'ended', issue: '' };
}

/** 只遍历当前会话已载入的消息。不枚举账号的其他任务，不重订阅作业流。 */
export function collectDockTasks(messages: readonly ViewMessage[], scope: DockScope): DockTask[] {
  if (!scope.convId) return [];
  const active = scope.sending ? latestTurn(messages) : -1;
  const waiting = scope.confirmation ? confirmationTurn(messages) : -1;
  const rows: DockTask[] = [];
  const newest = new Map<string, number>();
  let title = '';
  messages.forEach((m, index) => {
    if (m.role === 'user') {
      if (!m.steer) title = requestTitle(m) || title;
      return;
    }
    if (m.role !== 'assistant') return;
    const jobId = m.jobId;
    const live = index === active && (!jobId || !scope.activeJobId || jobId === scope.activeJobId);
    if (!live && index !== waiting && !jobId && !hasWorkbench(m) && !m.codingVerify &&
        !m.tools?.length && !m.error && !m.stoppedByUser) return;
    if (jobId) newest.set(jobId, index);
    rows.push({
      convId: scope.convId, index, message: m, jobId, title: title || scope.sessionTitle || uiText('任务'),
      ...taskStatus(m, live, index === waiting),
    });
  });
  return rows.reverse().filter(t => !t.jobId || newest.get(t.jobId) === t.index);
}

export function taskBucket(task: DockTask): 'current' | 'ended' | 'failed' {
  if (task.state === 'running' || task.state === 'confirm') return 'current';
  if (task.state === 'failed' || task.state === 'issues') return 'failed';
  return 'ended';
}

export function taskProgress(m: ViewMessage) {
  if (m.codingPlan?.length) {
    return { done: m.codingPlan.filter(s => s.status === 'done').length, total: m.codingPlan.length };
  }
  const s = m.codingSummary;
  if (s && Number.isInteger(s.total) && s.total > 0 && Number.isInteger(s.done) && s.done >= 0 && s.done <= s.total) {
    return { done: s.done, total: s.total };
  }
}

export function isCurrentDockTask(task: DockTask, messages: readonly ViewMessage[], convId: string): boolean {
  return !!convId && task.convId === convId && messages[task.index] === task.message &&
    task.message.role === 'assistant' && task.message.jobId === task.jobId;
}

export function canStopDockTask(
  task: DockTask, messages: readonly ViewMessage[], scope: DockScope, queued: number,
): task is DockTask & { jobId: string } {
  // 父层的停止操作还会清空该会话的队列，有后续任务时不在单项详情中提供这个入口。
  return task.state === 'running' && scope.sending && !scope.confirmation && queued === 0 &&
    !!task.jobId && scope.activeJobId === task.jobId && isCurrentDockTask(task, messages, scope.convId) &&
    !task.message.error && !task.message.stoppedByUser && task.message.status !== '排队中…' &&
    task.index === latestTurn(messages);
}
