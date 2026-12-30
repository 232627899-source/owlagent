import { apiGet, apiPost, apiDelete } from './client';

/** 「本机文件夹批量整理→知识库」长任务（篇18 大需求）。 */
export type KbTaskStatus = 'running' | 'paused' | 'done' | 'error' | 'cancelled';

export interface KbTask {
  id: string;
  folder: string;
  kbTitle: string;
  focus?: string;
  targetWords?: number;
  tags: string[];
  concurrency: number;
  status: KbTaskStatus;
  phase?: 'mapping' | 'reducing' | 'done';
  totalFiles: number;
  filesProcessed: number;
  checkpointFiles: number;
  partNo: number;
  entriesCreated: number;
  batchErrors: number;
  retryable?: boolean; // 做完了、但有几批没整理成，断点还留着：能「续跑」
  currentFile?: string;
  message?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface KbTaskInput {
  folder: string;
  kbTitle: string;
  focus?: string;
  targetWords?: number;
  tags?: string[];
  concurrency?: number;
}

export function listKbTasks(): Promise<{ tasks: KbTask[] }> {
  return apiGet('/api/kbtask');
}
export function getKbTask(id: string): Promise<{ task: KbTask }> {
  return apiGet(`/api/kbtask/${id}`);
}
export function startKbTask(input: KbTaskInput): Promise<{ ok: boolean; task: KbTask }> {
  return apiPost('/api/kbtask', input);
}
export function cancelKbTask(id: string): Promise<{ ok: boolean; task: KbTask }> {
  return apiPost(`/api/kbtask/${id}/cancel`);
}
export function resumeKbTask(id: string): Promise<{ ok: boolean; task: KbTask }> {
  return apiPost(`/api/kbtask/${id}/resume`);
}
export function deleteKbTask(id: string): Promise<{ ok: boolean }> {
  return apiDelete(`/api/kbtask/${id}`);
}

// —— 选择文件夹：浏览本机目录（后端列盘符/子目录，返回绝对路径供整理用）——
export interface BrowseEntry {
  name: string;
  path: string;
}
export interface BrowseResult {
  path: string;
  parent: string | null;
  dirs: BrowseEntry[];
  error?: string;
}
export function browseDir(dirPath: string): Promise<BrowseResult> {
  return apiGet(`/api/kbtask/browse?path=${encodeURIComponent(dirPath)}`);
}

/** 弹本机系统「选择文件夹」对话框，返回选中的绝对路径（取消则 path 为空）。 */
export function pickFolder(): Promise<{ path: string; error?: string }> {
  return apiGet('/api/kbtask/pick-folder');
}
