import { apiGet, apiPost, apiPut, apiDelete } from './client';

/** 定时任务（05 篇模块 8 / 权限 jobs）：让 AI 按计划自动干活。前端类型与后端 jobs/store.ts 对齐。 */
export interface JobRun {
  at: number;
  /** ★T142 扩两态：incomplete＝到点只回了一句反问、没出成品（不计失败也不冒充成功）；expired＝这一跳迟到太久没补跑。 */
  status: 'ok' | 'error' | 'running' | 'incomplete' | 'expired';
  summary?: string;
  error?: string;
  note?: string;
  /** ★T142 这一跳的尝试 id：手点「立即运行」异步返回后，据它在运行历史里认领最终结果。 */
  attemptId?: string;
  /** ★T142 这一跳**本应**触发的时刻（与 at 不同即为补跑）——面板据它说清「本应 HH:MM 触发·延迟 N」。 */
  dueAt?: number;
}
export interface Job {
  id: string;
  name: string;
  /** cron 表达式（按用户时区）；空＝仅手动运行。 */
  schedule: string;
  prompt: string;
  output?: string;
  scriptOnly?: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRun?: JobRun;
  nextRun?: number;
  /** 一次性任务的触发时刻（毫秒）；设了它即为"到点跑一次"的一次性任务（跑完自动停用）。 */
  runAt?: number;
  /** 已完成时刻（毫秒）：一次性任务到点跑完、或「待办」被勾掉时置上——面板据它把任务归入「已完成」栏；空＝仍在「排期中」。 */
  completedAt?: number;
  /** 手动任务（＝并入定时任务的「待办」：无计划、无触发时刻，靠用户勾「完成」收尾）。 */
  manual?: boolean;
  runCount: number;
  history: JobRun[];
}
export interface JobInput {
  name?: string;
  schedule?: string;
  prompt?: string;
  output?: string;
  scriptOnly?: boolean;
  enabled?: boolean;
  /** ★T142 强制新建：撞上「同一件事」时后端默认不重复登记；用户点「仍要再建一条」才带上它照建不误。 */
  force?: boolean;
}

export function listJobs() {
  return apiGet<{ jobs: Job[] }>('/api/jobs');
}
/** 新建任务。★T142：撞上「同一件事」时返回 existing=true + message（**没有重复登记**），要真加就带 force。 */
export function createJob(input: JobInput) {
  return apiPost<{ ok: boolean; job: Job; existing?: boolean; message?: string; similar?: string }>('/api/jobs', input);
}
export function getJob(id: string) {
  return apiGet<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`);
}
export function updateJob(id: string, patch: JobInput) {
  return apiPut<{ ok: boolean; job: Job }>(`/api/jobs/${encodeURIComponent(id)}`, patch);
}
export function setJobEnabled(id: string, enabled: boolean) {
  return apiPost<{ ok: boolean; job: Job }>(`/api/jobs/${encodeURIComponent(id)}/enabled`, { enabled });
}
/** 把一条「待办」（手动任务）标记完成 → 后端置 completedAt，面板自动归入「已完成」栏。 */
export function completeJob(id: string) {
  return apiPost<{ ok: boolean; job: Job }>(`/api/jobs/${encodeURIComponent(id)}/complete`, {});
}
export function removeJob(id: string) {
  return apiDelete<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(id)}`);
}
/**
 * ★T142 立即运行一次（手动，绕过计划）。默认**异步**：立刻回 attemptId，结果按它去 getJob 的运行历史里认领
 * （长任务不再把请求挂死）。queued=true＝这条任务正在跑，这次不重复执行、等在跑的那次出结果。
 */
export function runJob(id: string) {
  return apiPost<{ ok: boolean; attemptId?: string; queued?: boolean; summary?: string; error?: string; job?: Job }>(
    `/api/jobs/${encodeURIComponent(id)}/run`,
    {},
  );
}
/** ★T142 已删除任务的归档（删除＝移入归档、绝不连历史一起抹掉）：可查、可彻底清。 */
export function listArchivedJobs() {
  return apiGet<{ jobs: Job[] }>('/api/jobs/archive');
}
export function purgeArchivedJob(id: string) {
  return apiDelete<{ ok: boolean }>(`/api/jobs/archive/${encodeURIComponent(id)}`);
}
export function annotateRun(id: string, at: number, note: string) {
  return apiPut<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(id)}/runs/${at}`, { note });
}
export function removeRun(id: string, at: number) {
  return apiDelete<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(id)}/runs/${at}`);
}
/** 过程回看（2026-09-15·只读）：某次运行的过程日志读回口——交给 JournalView 的 src，由它自己拉取与渲染。 */
export function runStepsUrl(id: string, at: number): string {
  return `/api/jobs/${encodeURIComponent(id)}/runs/${at}/steps`;
}

/** ★T141 待补发队列：定时产出因通道推送窗口关着而排队，用户下次在该通道说话即自动补发。面板要看得见积压。 */
export interface PendingItemView {
  id: string;
  name?: string;
  kind?: string;
  at: number;
  expiresAt?: number;
  attempts?: number;
  lastError?: string;
  /** 队列项只给预览（省流）。 */
  preview?: string;
  /** 归档项带**全文**：过期/被清除的原文一个字都没删，这里读得回来。 */
  text?: string;
  fileCount?: number;
}
export interface PendingQueueView {
  platform: string;
  count: number;
  oldestAt?: number;
  items: PendingItemView[];
}
export interface PendingArchivedView extends PendingItemView {
  platform: string;
  reason?: string;
  archivedAt?: number;
  recalledAt?: number | null;
}
export interface PendingView {
  queues: PendingQueueView[];
  archived: PendingArchivedView[];
  total: number;
  archivedCount: number;
}
export function listPendingDeliveries() {
  return apiGet<PendingView>('/api/jobs/pending');
}
/** 清除一条 ＝ **移入归档**（仍可查看全文、可重新补发），绝不真删。 */
export function clearPendingDelivery(id: string) {
  return apiDelete<{ ok: boolean }>(`/api/jobs/pending/${encodeURIComponent(id)}`);
}
/** 归档件重新补发：塞回队列头，下次在该通道说话即发。 */
export function requeuePendingDelivery(id: string) {
  return apiPost<{ ok: boolean }>(`/api/jobs/pending/${encodeURIComponent(id)}/requeue`, {});
}
