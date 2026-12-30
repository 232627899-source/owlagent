import { ui as uiText } from '../i18n/ui.js';
import { apiPost, apiGet, apiDelete, authHeaders } from './client';

/**
 * 「上传文件夹」API（云端 / 公开模式专用）。
 *
 * 用户 2026-07-13：云端通过域名访问的用户不在服务器本机、没有系统选择框，要整理**自己电脑**里的资料，
 * 只能把本地文件夹先上传到服务器暂存区（拿到不透明 stagingId），再交给「整理成知识库」跑。
 *
 * 用法：`<input type="file" webkitdirectory multiple>` 选一个文件夹 → 每个 File 带 webkitRelativePath（保留层级）→
 *   uploadFolder(files) 开暂存区 + 逐个流式上传（**串行**，与后端内存计数器无竞态）→ 返回 stagingId 交给 startKbCompileTask。
 * 本地桌面模式用不到本模块（那边直接选本机文件夹）。
 */


/** 开一个上传暂存区，返回不透明 stagingId（uuid）。 */
export function beginFolderUpload(): Promise<{ stagingId: string }> {
  return apiPost('/api/folder-upload/begin');
}

/** 查本暂存区累计用量（文件数 / 字节）。 */
export function getFolderUploadStats(stagingId: string): Promise<{ ok: boolean; files: number; bytes: number }> {
  return apiGet(`/api/folder-upload/${encodeURIComponent(stagingId)}`);
}

/** 删掉整个暂存区（用完即清 / 取消上传）。幂等。 */
export function deleteFolderUpload(stagingId: string): Promise<{ ok: boolean }> {
  return apiDelete(`/api/folder-upload/${encodeURIComponent(stagingId)}`);
}

/** 取一个 File 的相对路径（webkitdirectory 选目录时带层级）；退化取文件名。 */
function relOf(f: File): string {
  const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
  return rel && rel.trim() ? rel : f.name;
}

/**
 * 流式上传单个文件到暂存区：用 XHR 拿上传进度；请求体即原始字节。
 * **铁律**：一律 `Content-Type: application/octet-stream` —— 否则文件夹里的 .json 会被后端全局 express.json 吃掉、
 *   流不到落盘处理器（用户「从根源解决」：不是先送错再兜底，而是从源头就不让它撞上 JSON 解析）。
 */
function uploadOneFile(
  stagingId: string,
  file: File,
  rel: string,
  onLoaded?: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<{ bytes: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/folder-upload/${encodeURIComponent(stagingId)}/file?rel=${encodeURIComponent(rel)}`);
    const h = authHeaders();
    for (const k of Object.keys(h)) xhr.setRequestHeader(k, h[k]);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onLoaded) onLoaded(e.loaded);
    };
    xhr.onload = () => {
      let data: { ok?: boolean; error?: string; bytes?: number } = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* 非 JSON 响应 */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.ok) resolve({ bytes: data.bytes || file.size });
      else reject(new Error(data.error || uiText('上传失败 ({0})', [xhr.status])));
    };
    xhr.onerror = () => reject(new Error(uiText('网络错误，上传失败')));
    xhr.onabort = () => reject(new Error(uiText('已取消上传')));
    if (signal) signal.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}

/** 整个文件夹上传的进度回执（供前端画进度条 / 报「正在上传 x/y」）。 */
export interface FolderUploadProgress {
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesSent: number;
  pct: number; // 0..100 整体百分比
  currentName: string; // 当前正在传的相对路径
}

/**
 * 上传整个文件夹（串行逐个传，与后端内存配额计数器无竞态）：开暂存区 → 逐文件流式上传 → 返回 stagingId。
 * 上传中途失败 / 取消：把这个暂存区删掉（此时还没跑起整理，删了不碍事；只有整理任务真跑起来产出后才留着给「继续整理」）。
 */
export async function uploadFolder(
  files: File[],
  onProgress?: (p: FolderUploadProgress) => void,
  signal?: AbortSignal,
): Promise<{ stagingId: string; filesUploaded: number; bytes: number }> {
  const bytesTotal = files.reduce((s, f) => s + f.size, 0);
  const { stagingId } = await beginFolderUpload();
  let bytesBase = 0;
  let filesDone = 0;
  const report = (bytesSent: number, currentName: string): void => {
    onProgress?.({
      filesTotal: files.length,
      filesDone,
      bytesTotal,
      bytesSent,
      pct: bytesTotal ? Math.min(100, Math.round((bytesSent / bytesTotal) * 100)) : 100,
      currentName,
    });
  };
  try {
    for (const f of files) {
      if (signal?.aborted) throw new Error(uiText('已取消上传'));
      const rel = relOf(f);
      await uploadOneFile(stagingId, f, rel, (loaded) => report(bytesBase + loaded, rel), signal);
      bytesBase += f.size;
      filesDone += 1;
      report(bytesBase, rel);
    }
  } catch (e) {
    try {
      await deleteFolderUpload(stagingId);
    } catch {
      /* 删残暂存区失败无妨：后端超时清扫会兜底 */
    }
    throw e;
  }
  return { stagingId, filesUploaded: filesDone, bytes: bytesBase };
}
