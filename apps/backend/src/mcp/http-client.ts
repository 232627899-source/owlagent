/**
 * MCP 远程客户端：以**纯标准库 fetch + 手动 SSE 解析**完成两种远程传输的最小握手
 * （initialize → notifications/initialized → tools/list）以**探活 + 列工具**，
 * 不引第三方 MCP SDK。
 *
 *  - {@link probeHttpMcp}：MCP **Streamable HTTP** 传输——把 JSON-RPC POST 到单一 URL，
 *    响应可能是单条 JSON（`application/json`）也可能是 SSE 流（`text/event-stream`），
 *    并处理 `Mcp-Session-Id` 会话头的回带。
 *  - {@link probeSseMcp}：MCP **HTTP+SSE**（旧版）传输——先 GET 建 SSE 连接，从首个
 *    `event: endpoint` 拿到消息端点，再把 JSON-RPC POST 到该端点、从 SSE 流按 id 配对读取响应。
 *
 * 两者都用 `AbortSignal.timeout` 做超时保护；任何失败统一返回 `{ ok:false, error }`；
 * **务必关闭 reader / 释放连接，绝不泄漏**。
 */

import type { Response } from 'undici';
import { MCP_PROTOCOL_VERSION } from './store.js'; // MCP 协议版本（两客户端同值·2026-08-25 归一）
import { outboundFetch, headersForOriginTransition, type OutboundFetchOptions } from '../core/outbound.js';
const CLIENT_INFO = { name: 'owlagent', version: '1.0' };

export interface ProbeResult {
  ok: boolean;
  toolCount?: number;
  tools?: string[];
  serverInfo?: unknown;
  error?: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
  method?: string;
}

const initializeReq = (): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
});
const initializedNote = (): Record<string, unknown> => ({ jsonrpc: '2.0', method: 'notifications/initialized' });
const toolsListReq = (): Record<string, unknown> => ({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

/** 从 tools/list 的 result 中提取工具名数组。 */
function extractToolNames(result: unknown): string[] {
  const rawTools = (result as { tools?: unknown } | undefined)?.tools;
  if (!Array.isArray(rawTools)) return [];
  return rawTools
    .map((t) => (t && typeof t === 'object' ? (t as { name?: unknown }).name : undefined))
    .filter((n): n is string => typeof n === 'string');
}

function errMsg(e: unknown): string {
  if (e instanceof Error) {
    // AbortSignal.timeout 触发时为 TimeoutError；fetch abort 时为 AbortError。
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return '连接超时';
    return e.message || String(e);
  }
  return String(e);
}

/**
 * 在一段 SSE 文本缓冲里逐个切出完整事件（以空行 `\n\n` 分隔），返回 `{ events, rest }`。
 * 每个事件取其中所有 `data:` 行拼接（多行 data 以 `\n` 连接），并解析出 `event:` 名。
 */
interface SseEvent {
  event: string;
  data: string;
}
function drainSseEvents(buf: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  // 规范化 CRLF → LF，便于统一按 \n\n 切分。
  const normalized = buf.replace(/\r\n/g, '\n');
  let idx: number;
  let cursor = 0;
  while ((idx = normalized.indexOf('\n\n', cursor)) >= 0) {
    const block = normalized.slice(cursor, idx);
    cursor = idx + 2;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataLines.length > 0 || block.includes('event:')) {
      events.push({ event: eventName, data: dataLines.join('\n') });
    }
  }
  return { events, rest: normalized.slice(cursor) };
}

/** 安全 JSON 解析；非 JSON 返回 undefined。 */
function tryParse(s: string): JsonRpcResponse | undefined {
  const t = s.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t) as JsonRpcResponse;
  } catch {
    return undefined;
  }
}

// ————————————————————————————————————————————————————————————————
//  Streamable HTTP 传输
// ————————————————————————————————————————————————————————————————

/**
 * 探测一个 MCP **Streamable HTTP** server。
 *
 * 每个 JSON-RPC 请求都是一次 `POST url`，请求头带 `Accept: application/json, text/event-stream`。
 * 响应若为 `text/event-stream` 则读 SSE 流、按 `\n\n` 拆事件、取首个携带匹配 id 的 `data:` JSON；
 * 否则按单条 JSON 解析。若 initialize 响应头带 `Mcp-Session-Id`，后续请求回带该 header。
 */
export async function probeHttpMcp(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 10000,
  options: OutboundFetchOptions = {},
): Promise<ProbeResult> {
  if (!url || typeof url !== 'string') return { ok: false, error: '缺少服务地址' };

  let sessionId: string | undefined;

  /** 发一条带 id 的请求，等待并返回其 JSON-RPC 响应。 */
  const rpc = async (body: Record<string, unknown>, wantId: number): Promise<JsonRpcResponse> => {
    const res = await postOnce(url, headers, body, sessionId, timeoutMs, options);
    // 捕获/更新会话 id（initialize 时下发）。
    const sid = res.response.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    const ctype = (res.response.headers.get('content-type') || '').toLowerCase();
    try {
      if (!res.response.ok) {
        const text = await res.response.text().catch(() => '');
        throw new Error('HTTP ' + res.response.status + (text ? '：' + text.slice(0, 200) : ''));
      }
      if (ctype.includes('text/event-stream')) {
        const msg = await readSseForId(res.response, wantId, timeoutMs);
        if (!msg) throw new Error('SSE 流未返回 id=' + wantId + ' 的响应');
        return msg;
      }
      const text = await res.response.text();
      const parsed = tryParse(text);
      if (!parsed) throw new Error('响应非合法 JSON');
      return parsed;
    } finally {
      // 释放连接：若 body 未被读完（异常分支），主动 cancel。
      try {
        await res.response.body?.cancel();
      } catch {
        /* ignore */
      }
    }
  };

  /** 仅 POST 通知（无响应体可丢弃，但仍需把连接读/取消干净）。 */
  const notify = async (body: Record<string, unknown>): Promise<void> => {
    const res = await postOnce(url, headers, body, sessionId, timeoutMs, options);
    try {
      await res.response.body?.cancel();
    } catch {
      /* ignore */
    }
  };

  try {
    const initResp = await rpc(initializeReq(), 1);
    if (initResp.error) throw new Error('initialize 失败：' + (initResp.error.message || '未知错误'));
    const serverInfo = (initResp.result as { serverInfo?: unknown } | undefined)?.serverInfo;

    await notify(initializedNote());

    const toolsResp = await rpc(toolsListReq(), 2);
    if (toolsResp.error) throw new Error('tools/list 失败：' + (toolsResp.error.message || '未知错误'));
    const tools = extractToolNames(toolsResp.result);
    return { ok: true, toolCount: tools.length, tools, serverInfo };
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
}

interface PostResult {
  response: Response;
}
/** 单次 POST，带超时与会话头。 */
async function postOnce(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  sessionId: string | undefined,
  timeoutMs: number,
  options: OutboundFetchOptions,
): Promise<PostResult> {
  const h: Record<string, string> = {
    ...headers,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (sessionId) h['Mcp-Session-Id'] = sessionId;
  const response = await outboundFetch(url, {
    method: 'POST',
    headers: h,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  }, options);
  return { response };
}

/**
 * 从一个 SSE 响应里读取，直到拿到 `id === wantId` 的 JSON-RPC 消息。
 * 读完即停并释放 reader；超时由响应自带的 AbortSignal 兜底（会令 read() reject）。
 */
async function readSseForId(response: Response, wantId: number, timeoutMs: number): Promise<JsonRpcResponse | undefined> {
  const body = response.body;
  if (!body) return undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  // 兜底超时：防止 server 既不下发目标 id 也不关流时永久挂起。
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (Date.now() > deadline) return undefined;
      const { value, done } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: true });
      const { events, rest } = drainSseEvents(buf);
      buf = rest;
      for (const ev of events) {
        const msg = tryParse(ev.data);
        if (msg && msg.id === wantId) return msg;
      }
      if (done) return undefined;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

// ————————————————————————————————————————————————————————————————
//  HTTP+SSE（旧版）传输
// ————————————————————————————————————————————————————————————————

/**
 * 探测一个 MCP **HTTP+SSE**（旧版）server。
 *
 * 先 `GET url`（`Accept: text/event-stream`）建立 SSE 长连接，等待首个 `event: endpoint`
 * 的 `data:`（消息端点 URL，可能相对）；随后把 initialize/initialized/tools/list **POST**
 * 到该端点，响应从 GET 建立的同一条 SSE 流里按 id 配对读取。结束时关闭 SSE reader。
 */
export async function probeSseMcp(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 10000,
  options: OutboundFetchOptions = {},
): Promise<ProbeResult> {
  if (!url || typeof url !== 'string') return { ok: false, error: '缺少服务地址' };

  const controller = new AbortController();
  // 总超时：到点即 abort GET 流（令 read() reject、释放连接）。
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const getRes = await outboundFetch(url, {
      method: 'GET',
      headers: { ...headers, Accept: 'text/event-stream' },
      signal: controller.signal,
    }, options);
    if (!getRes.ok) throw new Error('建立 SSE 连接失败：HTTP ' + getRes.status);
    if (!getRes.body) throw new Error('SSE 响应无可读流');

    reader = getRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const pending = new Map<number, JsonRpcResponse>();
    let endpoint: string | undefined;

    /** 持续读流：消化 endpoint 事件与 JSON-RPC message 事件，直到满足 predicate 或流结束。 */
    const pump = async (predicate: () => boolean): Promise<void> => {
      while (!predicate()) {
        const { value, done } = await reader!.read();
        if (value) buf += decoder.decode(value, { stream: true });
        const { events, rest } = drainSseEvents(buf);
        buf = rest;
        for (const ev of events) {
          if (ev.event === 'endpoint') {
            if (!endpoint) endpoint = ev.data.trim();
          } else {
            const msg = tryParse(ev.data);
            if (msg && typeof msg.id === 'number') pending.set(msg.id, msg);
          }
        }
        if (done) {
          if (!predicate()) throw new Error('SSE 流在握手完成前关闭');
          return;
        }
      }
    };

    // 1) 等 endpoint 事件，拿到 POST 消息端点。
    await pump(() => endpoint !== undefined);
    const messageUrl = new URL(endpoint!, getRes.url || url).toString();
    const messageHeaders = headersForOriginTransition(headers, getRes.url || url, messageUrl);
    messageHeaders.set('Content-Type', 'application/json');
    messageHeaders.set('Accept', 'text/event-stream');

    /** POST 一条消息到 endpoint（请求体即 JSON-RPC），仅校验 HTTP 层成功并释放其响应体。 */
    const postMsg = async (body: Record<string, unknown>): Promise<void> => {
      const res = await outboundFetch(messageUrl, {
        method: 'POST',
        headers: messageHeaders,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      }, options);
      try {
        if (!res.ok && res.status !== 202) {
          const text = await res.text().catch(() => '');
          throw new Error('POST 消息失败：HTTP ' + res.status + (text ? '：' + text.slice(0, 200) : ''));
        }
      } finally {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
      }
    };

    // 2) initialize，等 id=1 响应（响应走 GET 那条 SSE 流）。
    await postMsg(initializeReq());
    await pump(() => pending.has(1));
    const initResp = pending.get(1)!;
    if (initResp.error) throw new Error('initialize 失败：' + (initResp.error.message || '未知错误'));
    const serverInfo = (initResp.result as { serverInfo?: unknown } | undefined)?.serverInfo;

    // 3) initialized 通知 + tools/list，等 id=2 响应。
    await postMsg(initializedNote());
    await postMsg(toolsListReq());
    await pump(() => pending.has(2));
    const toolsResp = pending.get(2)!;
    if (toolsResp.error) throw new Error('tools/list 失败：' + (toolsResp.error.message || '未知错误'));
    const tools = extractToolNames(toolsResp.result);
    return { ok: true, toolCount: tools.length, tools, serverInfo };
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  } finally {
    clearTimeout(timer);
    // 关闭 SSE：cancel reader + abort 连接，绝不泄漏长连接。
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
}
