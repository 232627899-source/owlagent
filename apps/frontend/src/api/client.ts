/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { ui as uiText } from '../i18n/ui.js';
// Shared with the NodeNext contract tests. These APIs use browser request and storage types.
import { useAuthStore } from '../stores/auth.js';

export interface ApiError extends Error {
  status: number;
  code?: string;
  data?: unknown;
}

/** 网络层断开（断网 / 服务没起 / 被拦）的统一人话提示——给 fetch 抛错时用，保证全站口径一致。 */
export const NETWORK_ERR = '网络连接不上，请检查网络或确认服务已启动后重试';

/** 把 HTTP 状态码翻成给人看的中文（拿不到服务端自带错误说明时兜底，别让用户看见冷冰冰的数字/英文）。 */
export function friendlyStatus(status: number): string {
  if (status === 401) return uiText('登录已过期，请重新登录');
  if (status === 403) return uiText('没有权限进行这个操作');
  if (status === 404) return uiText('要找的内容已经不在了');
  if (status === 408) return uiText('请求超时了，请重试');
  if (status === 413) return uiText('内容太大，超出了上限');
  if (status === 429) return uiText('操作太频繁了，请稍等片刻再试');
  if (status >= 500) return uiText('服务暂时出了点问题，请稍后再试');
  return uiText('请求没成功（{0}）', [status]);
}

/** 只取「带会话令牌的请求头」（裸 fetch 场景用；走 apiFetch 的不用这个）——folderUpload/media 两处曾各写一份同款。 */
export function authHeaders(): Record<string, string> {
  const auth = useAuthStore();
  return auth.token ? { Authorization: `Bearer ${auth.token}` } : {};
}

/** 请求选项＝原生 RequestInit + 本封装自己的超时口径。 */
export interface ApiOptions extends RequestInit {
  /** 这一发请求的超时毫秒数：不给＝默认 120s；**0＝不限时**（留给后端本就给了长窗口的活，如下载大视频、换 LOGO）。 */
  timeoutMs?: number;
}

/**
 * 该给这一发请求装什么超时哨（纯函数·门禁与单测直接打这里）。
 * ★默认 120s 止损原封不动：整站挂起的请求到点必断——这是安全能力，绝不因为个别长请求就整站放开（那是弱化）。
 * 只给**后端明摆着开了长窗口**的少数调用点显式传 timeoutMs（与后端同口径），其余一律走默认。
 * 调用方自带 signal（主动取消）时不覆盖；timeoutMs<=0＝不装哨（不限时）。
 */
export function resolveTimeoutSignal(options: ApiOptions): AbortSignal | undefined {
  if (options.signal) return undefined; // 调用方自己管取消：不抢它的 signal（既有行为）
  const ms = options.timeoutMs === undefined ? 120_000 : options.timeoutMs;
  return ms > 0 ? AbortSignal.timeout(ms) : undefined;
}

/** 仅当发起请求时的令牌仍是当前令牌，401 才能清身份并广播；旧响应不得踢掉新会话。 */
export function handleUnauthorized(auth: ReturnType<typeof useAuthStore>, requestToken: string): boolean {
  if (auth.token !== requestToken) return false;
  auth.clear();
  // 广播只负责通知，跳转由 App.vue 做（client 不引 router，避免循环依赖）。
  try { window.dispatchEvent(new CustomEvent('owlagent:unauthorized')); } catch { /* 非浏览器环境忽略 */ }
  return true;
}

// WebKit 在超时或读取响应体中断时也可能只报 Load failed。以这个请求的信号区分超时、取消和断网。
function transportError(error: unknown, signal?: AbortSignal | null): ApiError {
  const timedOut = (signal?.aborted && signal.reason?.name === 'TimeoutError')
    || (error instanceof DOMException && error.name === 'TimeoutError');
  const cancelled = !timedOut && signal?.aborted;
  const message = timedOut ? friendlyStatus(408) : cancelled ? uiText('请求已取消') : NETWORK_ERR;
  const err = new Error(message) as ApiError;
  err.status = 0;
  if (cancelled) err.name = 'AbortError';
  return err;
}

/** 统一 API 请求：自动带上会话令牌；当前会话的 401 清登录态并广播。 */
export async function apiFetch<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const auth = useAuthStore();
  const requestToken = auth.token;
  const headers = new Headers(options.headers);
  if (requestToken) headers.set('Authorization', `Bearer ${requestToken}`);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  let signal = options.signal;
  try {
    // ★默认 120s 超时（2026-08-30 全链超时收口）：挂起的请求到点必断、给人话提示——后端已清零裸 fetch，
    //   前端在统一封装一处补（走封装的全部请求生效）；调用方自带 signal（主动取消）时不覆盖。
    //   timeoutMs 是本封装自己的字段，绝不能混进 fetch 的 init（解构剔掉·2026-09-05 T130）。
    const { timeoutMs: _tm, ...rest } = options;
    const merged: RequestInit = { ...rest, headers };
    const tsig = resolveTimeoutSignal(options);
    if (tsig) {
      signal = tsig;
      merged.signal = tsig;
    }
    res = await fetch(path, merged);
  } catch (e) {
    throw transportError(e, signal);
  }
  // 重连后令牌可能没变。已取消的旧请求即便迟到返回 401，也不能清除当前会话。
  if (signal?.aborted) throw transportError(signal.reason, signal);
  if (res.status === 401) handleUnauthorized(auth, requestToken);

  let text: string;
  try { text = await res.text(); } catch (error) { throw transportError(error, signal); }
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // 返回的不是 JSON（多半是网关/代理的报错页），data 留空，下面按状态码给友好提示。
      data = null;
    }
  }

  if (!res.ok) {
    // 兼容 OpenAI 双层结构 {error:{message}}（apiservice 一族端点）——只读字符串层会把整个对象拼成
    // "[object Object]" 给用户看；对象时取 message 层，再兜底状态码人话。
    let msg = (data && (data as { error?: unknown }).error) as unknown;
    if (msg && typeof msg === 'object') msg = (msg as { message?: unknown }).message;
    const err = new Error(
      (typeof msg === 'string' && msg) || friendlyStatus(res.status),
    ) as ApiError;
    err.status = res.status;
    if (data && typeof data === 'object') {
      err.data = data;
      if (typeof (data as { code?: unknown }).code === 'string') err.code = (data as { code: string }).code;
    }
    throw err;
  }
  return data as T;
}

export function apiGet<T>(path: string, opts?: ApiOptions): Promise<T> {
  return apiFetch<T>(path, { ...opts });
}

export function apiPost<T>(path: string, body?: unknown, opts?: ApiOptions): Promise<T> {
  return apiFetch<T>(path, {
    ...opts,
    method: 'POST',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

/** 带冲突裁决的导入 POST 骨架（§6.2/§11.4 同款四份曾各写一遍：resolution 合并进包体顶层，无裁决原样直传·2026-08-25 归一）。 */
export function postImport<T>(path: string, pkg: unknown, resolution?: unknown): Promise<T> {
  const body = resolution && pkg && typeof pkg === 'object' ? { ...(pkg as object), resolution } : pkg;
  return apiPost<T>(path, body);
}

export function apiPut<T>(path: string, body?: unknown, opts?: ApiOptions): Promise<T> {
  return apiFetch<T>(path, {
    ...opts,
    method: 'PUT',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

/** 局部更新（PATCH）：账号编辑 / 改密等「只改给出的那几个字段」的端点用它（后端 users 路由就是 PATCH）。 */
export function apiPatch<T>(path: string, body?: unknown, opts?: ApiOptions): Promise<T> {
  return apiFetch<T>(path, {
    ...opts,
    method: 'PATCH',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export function apiDelete<T>(path: string, opts?: ApiOptions): Promise<T> {
  return apiFetch<T>(path, { ...opts, method: 'DELETE' });
}
