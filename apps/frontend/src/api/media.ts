import { ui as uiText } from '../i18n/ui.js';
import { authHeaders } from './client';

/** 媒体（音视频）相关 API：大文件流式上传 + 预处理（音视频转字幕）。对应后端 18 篇上传 + 篇20 预处理。
 * 用户 2026-06-26：本地识图/识视频(Qwen-VL)已移除，识图统一走在线/本地 Ollama 视觉模型，故无 gpu/视觉能力字段。 */

export interface MediaCapabilities {
  /** 后端是否有媒体流水线（旧后端无此接口→false→前端保持现状、不放音视频入口）。 */
  pipeline: boolean;
  /** 对话支持流式上传三维原件。 */
  sourceUploads?: boolean;
  packagePresent: boolean;
  asrUp: boolean;
  /** 能转音频字幕（包在 + 语音服务在）。 */
  canTranscribe: boolean;
}

const CAPS_UNAVAILABLE: MediaCapabilities = {
  pipeline: false,
  packagePresent: false,
  asrUp: false,
  canTranscribe: false,
};

let _capsCache: Promise<MediaCapabilities> | null = null;

/** 探测媒体流水线能力（结果缓存一次）。后端没这接口/出错 → 返回"全不可用"，前端据此优雅降级。 */
export function getMediaCapabilities(): Promise<MediaCapabilities> {
  return _capsCache ??= fetchCapabilities().then(caps => {
    if (!caps.pipeline) _capsCache = null; // 首次网络失败后允许重试，避免整次会话都退回大文件内联。
    return caps;
  });
}

async function fetchCapabilities(): Promise<MediaCapabilities> {
  try {
    const r = await fetch('/api/media/capabilities', { headers: authHeaders(), signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const d = (await r.json()) as Partial<MediaCapabilities>;
      // 显式关闭时不发起流式上传，也不缓存这次结果。旧服务可能只返回语音能力字段。
      if (d?.pipeline === false) return CAPS_UNAVAILABLE;
      return { ...CAPS_UNAVAILABLE, ...d, pipeline: true };
    }
  } catch {
    /* 网络/旧后端 → 当不可用 */
  }
  return CAPS_UNAVAILABLE;
}

export interface UploadResult {
  url: string;
  name: string;
  category: string;
  bytes: number;
}

/** 等待网络进度的上限。传输有进展时，长视频不受总时长限制。 */
const UPLOAD_IDLE_MS = 90_000;
export class UploadRejected extends Error {}

/**
 * 大文件流式上传（音视频等）：用 XHR 以便拿到**上传进度**（fetch 不提供上传进度）。
 * 请求体即原始文件字节，绕开聊天 JSON 体积上限；返回同源相对 URL。
 */
export function uploadMediaStream(
  file: File,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(uiText('已取消上传')));
    const xhr = new XMLHttpRequest();
    const q = `?name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(file.type || '')}`;
    xhr.open('POST', '/api/media/upload-stream' + q);
    const h = authHeaders();
    for (const k of Object.keys(h)) xhr.setRequestHeader(k, h[k]);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    let timer: ReturnType<typeof setTimeout>;
    const abort = () => xhr.abort();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const resetTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(uiText('上传长时间没有进展，请重试。')));
        xhr.abort();
      }, UPLOAD_IDLE_MS);
    };
    xhr.upload.onprogress = (e) => {
      resetTimeout();
      if (e.lengthComputable && e.total > 0) onProgress?.(Math.min(100, Math.floor((e.loaded / e.total) * 100)));
    };
    xhr.upload.onload = resetTimeout;
    xhr.onprogress = resetTimeout;
    xhr.onload = () => {
      cleanup();
      let data: { ok?: boolean; error?: string } & Partial<UploadResult> = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* 非 JSON 响应 */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.ok === true &&
          typeof data.url === 'string' && data.url.startsWith('/api/media/')) {
        resolve({
          url: data.url,
          name: data.name || file.name,
          category: data.category || '',
          bytes: data.bytes || file.size,
        });
      } else {
        const detail = typeof data?.error === 'string' && data.error;
        const message = detail || (xhr.status >= 200 && xhr.status < 300
          ? uiText('服务未返回有效的文件地址，请重试。') : uiText('上传失败 (') + xhr.status + ')');
        reject([400, 403, 413, 415].includes(xhr.status) ? new UploadRejected(message) : new Error(message));
      }
    };
    xhr.onerror = () => { cleanup(); reject(new Error(uiText('网络错误，上传失败'))); };
    xhr.onabort = () => { cleanup(); reject(new Error(uiText('已取消上传'))); };
    signal?.addEventListener('abort', abort, { once: true });
    resetTimeout();
    try { xhr.send(file); }
    catch (error) { cleanup(); reject(error); }
  });
}

export interface PreprocessResult {
  subtitle?: string;
  notes: string[];
  ok: boolean;
}

/**
 * 预处理已上传的媒体：调 `/api/media/preprocess`（SSE 流），`onStatus` 报进度（提取音频/转写），
 * 完成后 resolve 最终 `{subtitle, notes, ok}`。
 */
export async function preprocessMedia(
  url: string,
  type: string,
  onStatus?: (text: string) => void,
  signal?: AbortSignal,
): Promise<PreprocessResult> {
  const resp = await fetch('/api/media/preprocess', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ url, type }),
    signal,
  });
  if (!resp.ok || !resp.body) throw new Error(uiText('预处理失败 ({0})', [resp.status]));
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let result: PreprocessResult | null = null;
  let errorMsg = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (!chunk.startsWith('data:')) continue;
      const json = chunk.slice(5).trim();
      if (!json) continue;
      try {
        const obj = JSON.parse(json) as {
          type?: string;
          text?: string;
          error?: string;
          subtitle?: string;
          notes?: string[];
          ok?: boolean;
        };
        if (obj.type === 'status' && obj.text) onStatus?.(obj.text);
        else if (obj.type === 'result')
          result = {
            subtitle: obj.subtitle,
            notes: obj.notes || [],
            ok: !!obj.ok,
          };
        else if (obj.type === 'error') errorMsg = obj.error || uiText('预处理出错');
      } catch {
        /* 跳过无法解析的行 */
      }
    }
  }
  if (errorMsg) throw new Error(errorMsg);
  if (!result) throw new Error(uiText('预处理没返回结果'));
  return result;
}
