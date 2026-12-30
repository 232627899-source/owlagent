import { apiGet, apiPost } from './client';
import { useAuthStore } from '../stores/auth';

/** 篇18§6 内置浏览器（仅管理员）：前端驱动 + 实时画面。后端 /api/browser/*。 */
export interface BrowserStatus {
  up: boolean;
  url: string;
  title: string;
}

/**
 * T105（云端公开模式）：内置浏览器全后端只有一个实例。别人正在用时，后端回的是 **202 + {queued:true,…}**
 * ——不是 4xx，`apiPost` 不会抛错。调用方必须接住 `queued` 并如实告诉用户「在排队、还要等多久」，
 * 绝不能静默什么都不发生（那会让人以为按钮坏了）。本地/桌面模式恒不出现这个字段。
 */
export interface BrowserQueued {
  queued?: boolean;
  /** 建议多久后重试（毫秒）。 */
  retryAfterMs?: number;
  /** 对方不动手的话，还有多久自动轮到你（毫秒）。 */
  freeInMs?: number;
  error?: string;
}

export function browserNavigate(url: string) {
  return apiPost<{ ok: boolean; url: string; title: string } & BrowserQueued>('/api/browser/navigate', { url });
}
export function browserStatus() {
  return apiGet<BrowserStatus>('/api/browser/status');
}
/** 后退 / 前进 / 刷新——面板导航按钮（像真浏览器）。 */
export function browserNav(action: 'back' | 'forward' | 'reload') {
  return apiPost<{ ok: boolean } & BrowserQueued>('/api/browser/nav', { action });
}
/** 真窗口 / 无窗口模式：看当前 / 切换（切换会关掉当前浏览器、下次打开按新模式启动）。 */
export function browserGetMode() {
  return apiGet<{ headed: boolean; up: boolean }>('/api/browser/mode');
}
export function browserSetMode(headed: boolean) {
  return apiPost<{ ok: boolean; headed: boolean } & BrowserQueued>('/api/browser/mode', { headed });
}
export function browserScroll(dy: number) {
  return apiPost<{ ok: boolean }>('/api/browser/scroll', { dy });
}
export function browserClose() {
  return apiPost<{ ok: boolean } & BrowserQueued>('/api/browser/close', {});
}
/** 人工操作：点击视口坐标 / 滚轮 / 按键（含组合键）/ 直接插入文字（中文·粘贴）。 */
export function browserClick(x: number, y: number) {
  return apiPost<{ ok: boolean }>('/api/browser/click', { x, y });
}
/** 鼠标按下/移动/松开——面板把人工指针动作分段转发，支持拖拽（解滑块、拖选）；按下+松开即点击。 */
export function browserMouse(action: 'down' | 'move' | 'up', x: number, y: number) {
  return apiPost<{ ok: boolean }>('/api/browser/mouse', { action, x, y });
}
export function browserWheel(dx: number, dy: number) {
  return apiPost<{ ok: boolean }>('/api/browser/wheel', { dx, dy });
}
export function browserKey(key: string, mods?: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean }) {
  return apiPost<{ ok: boolean }>('/api/browser/key', { key, ...(mods || {}) });
}
export function browserInsert(text: string) {
  return apiPost<{ ok: boolean }>('/api/browser/insert', { text });
}

/**
 * 取一帧画面（PNG blob）——带登录态走 fetch（Authorization 头），**不走 <img src> 以免 token 进 URL**（隐私铁律）。
 * 非 2xx（如浏览器未开 / 正在加载）或网络异常 → 返回 null（调用方据此跳过这帧）。
 */
export async function browserScreenshotBlob(signal?: AbortSignal): Promise<Blob | null> {
  const auth = useAuthStore();
  const headers: Record<string, string> = {};
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  try {
    const res = await fetch('/api/browser/screenshot', { headers, signal, cache: 'no-store' });
    if (!res.ok) return null;
    return await res.blob();
  } catch {
    return null;
  }
}
