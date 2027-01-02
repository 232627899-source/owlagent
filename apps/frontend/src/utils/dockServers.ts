import { collectChangedFiles, previewFileUrl, type ChangedFile } from './workbenchReview';

// 右栏只描述当前页面连接的服务。消息正文、工具回执和终端里的网址都不能作为探测目标。
export function dockServerOrigin(address: string): string {
  try {
    const url = new URL(address);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}

export interface DockHtmlPage {
  path: string;
  name: string;
}

type PageTurn = { role: string; filesChanged?: ChangedFile[]; codingSummary?: { files?: ChangedFile[] } };

/** 仅依据本次对话记录列出可请求的本地预览。点击时再由已有浏览器接口检查文件权限和可读性。 */
export function dockHtmlPages(messages: readonly PageTurn[], allowed: boolean): DockHtmlPage[] {
  if (!allowed) return [];
  const pages = new Map<string, DockHtmlPage>();
  for (const message of messages) {
    if (message.role !== 'assistant' || (!message.filesChanged?.length && !message.codingSummary?.files?.length)) continue;
    for (const { path, op } of collectChangedFiles([message])) {
      if (!/\.html?$/i.test(path) || /[\0-\x1f\x7f]/.test(path)) continue;
      const local = path.replace(/\\/g, '/');
      const windows = /^[a-z]:\//i.test(local);
      if ((!windows && !/^\/(?![\\/])/.test(path)) || local.split('/').some(part => part === '.' || part === '..')) continue;
      const key = windows ? local.toLowerCase() : local;
      if (op === 'delete') { pages.delete(key); continue; }
      if (op !== 'write' && op !== 'edit' && op !== 'copy') continue;
      try { previewFileUrl(path); } catch { continue; }
      pages.delete(key);
      pages.set(key, { path, name: local.slice(local.lastIndexOf('/') + 1) });
    }
  }
  return [...pages.values()].reverse();
}

export type ServiceState = 'connected' | 'degraded' | 'unknown';
type ServiceRead = (path: '/api/health' | '/api/version', options: RequestInit) => Promise<unknown>;

function owlReply(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && 'product' in value && value.product === 'OwlAgent';
}

function serviceState(health: unknown): ServiceState {
  // 网关的 200 页面、空对象或其它进程的响应不能当作 OwlAgent 已连通。
  if (!owlReply(health) || health.ok !== true || health.alive !== true) return 'unknown';
  if (health.healthy === false || health.ready === false) return 'degraded';
  return health.healthy === true ? 'connected' : 'unknown';
}

function serviceVersion(build: unknown): string {
  if (!owlReply(build) || typeof build.version !== 'string') return '';
  const v = build.version;
  // 后端找不到版本信息时用 0.0.0 占位。不显示任意报错文案、提交信息或构建路径。
  return v.length <= 64 && v !== '0.0.0' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(v) ? v : '';
}

/** 仅由用户打开详情或刷新触发。两个接口各自判断，版本不可用时仍能报告连接状态。 */
export async function readDockServer(get: ServiceRead, signal: AbortSignal) {
  const options: RequestInit = { cache: 'no-store', mode: 'same-origin', redirect: 'error', signal };
  const [health, build] = await Promise.allSettled([
    get('/api/health', options),
    get('/api/version', options),
  ]);
  return {
    state: serviceState(health.status === 'fulfilled' ? health.value : undefined),
    version: serviceVersion(build.status === 'fulfilled' ? build.value : undefined),
  };
}
