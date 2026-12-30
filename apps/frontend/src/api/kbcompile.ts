import { apiGet, apiPost, apiDelete } from './client';

/**
 * 「整理成知识库 Word」长任务（用户 2026-06-19 第二问「整理成知识库的设置」搬进面板）。
 * 拿一份已归集好的「微信资料整理」文件夹（其下含『提取文字』markdown），让 AI 分章扩写成一本可读的
 * 销售 / 产品 / 服务 / 品牌…知识库 Word（按目标字数撑成十万字成品·没料绝不编造空书）；成品落媒体目录、走同源下载。
 * 下载查看满意后，可「一键导入知识库」——把整本正文切条并进当前角色的知识库。前端只管发起 / 轮询 / 下载 / 导入 / 删除。
 */
export type KbCompileStatus = 'running' | 'done' | 'error' | 'cancelled';
/** 这条任务归哪个面板（用户 2026-06-19：两功能相互独立、不该共用）：微信资料整理 / 批量整理知识库。 */
export type KbCompileOrigin = 'materials' | 'folder-kb';

/** 一份成品 Word（下载用）：显示名 + 同源媒体 URL。 */
export interface KbCompileFile {
  name: string;
  url: string;
}

export interface KbCompileTask {
  id: string;
  workspaceKey: string;
  dir: string; // 资料文件夹（保存位置）
  origin?: KbCompileOrigin; // 归属面板（两功能相互独立、各页只见各页的；后端显式存死，前端据它各筛各的）
  sourceDir?: string; // 「批量整理知识库」入口的源文件夹（任意原始夹）；纯是「从哪取料」，面板分水岭看 origin、不再看它
  kbType: string; // 知识库类型（销售 / 产品 / 服务 / 品牌…开放式）
  targetWords: number; // 目标字数（默认 10 万）
  title?: string; // 自定义书名（缺省＝「<类型>知识库」）
  status: KbCompileStatus;
  message?: string;
  error?: string;
  checkpointSeq: number;
  checkpointGeneration?: string;
  progressStage?: string;
  progressCompleted: number;
  progressTotal: number;
  liveCompleted: number;
  files: KbCompileFile[]; // 产出的成品 Word（下载）
  materialsDir?: string;
  filesCount: number;
  // —— 一键导入知识库 ——
  kbImported: boolean;
  entriesCreated: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface KbCompileTaskInput {
  dir?: string; // 本地桌面模式必填：资料文件夹（保存位置）；云端模式不填（服务端按上传暂存区生成，绝不采信客户端服务器路径）
  stagingId?: string; // 云端 / 公开模式必填：上传文件夹拿到的不透明凭据（先把本机文件夹上传上来，服务端据它定 dir / sourceDir）
  origin?: KbCompileOrigin; // 发起面板（'materials'＝微信资料整理 / 'folder-kb'＝批量整理知识库）；两面板各自带上、各筛各的
  sourceDir?: string; // 可选：要整理的源文件夹（「批量整理知识库」给它；不给＝从本机微信归集）；云端模式忽略、由暂存区定
  kbType?: string; // 可选：知识库类型，缺省＝销售
  targetWords?: number; // 可选：目标字数，缺省＝10 万
  title?: string; // 可选：自定义书名
}

/** 列出我的任务；给了 origin 就只取该面板的（两功能相互独立、各页只见各页的，绝不串页）。 */
export function listKbCompileTasks(origin?: KbCompileOrigin): Promise<{ tasks: KbCompileTask[] }> {
  return apiGet('/api/kb-compile' + (origin ? `?origin=${encodeURIComponent(origin)}` : ''));
}
export function getKbCompileTask(id: string): Promise<{ task: KbCompileTask }> {
  return apiGet(`/api/kb-compile/${id}`);
}
export function startKbCompileTask(input: KbCompileTaskInput): Promise<{ ok: boolean; task: KbCompileTask }> {
  return apiPost('/api/kb-compile', input);
}
export function cancelKbCompileTask(id: string): Promise<{ ok: boolean; task: KbCompileTask }> {
  return apiPost(`/api/kb-compile/${id}/cancel`);
}
/** 继续整理（断点重续）：把中止/出错的任务接着上次往下做（复用同一条记录·归集幂等只补收剩下的·再汇编出新成品 Word）。 */
export function resumeKbCompileTask(id: string): Promise<{ ok: boolean; task: KbCompileTask }> {
  return apiPost(`/api/kb-compile/${id}/resume`);
}
/** 一键导入知识库：把汇编出的整本正文切条并进当前工作区的知识库（幂等·已导入回执原条数）。 */
export function importKbCompileTask(id: string): Promise<{ ok: boolean; entries: number; task: KbCompileTask }> {
  return apiPost(`/api/kb-compile/${id}/import`);
}
export function deleteKbCompileTask(id: string): Promise<{ ok: boolean }> {
  return apiDelete(`/api/kb-compile/${id}`);
}
