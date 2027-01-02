// ★实时流式直播表（2026-08-28）：通道长任务的全量流式内容（文本/思考/工具/阶段）。
// 内存态（进程活着才在·引擎完成 30 秒后自动清·不碰磁盘）。
// 前端轮询 GET /api/channels/:id/progress 拿到全量数据，渲染为流式气泡。
import type { ServerResponse } from 'node:http';
import { setSSE } from '../core/http.js';
import { extractThink } from '../core/text-clean.js';

export interface LiveToolCall { name: string; args?: string; summary?: string }

interface LiveSession {
  active: true;
  generating: boolean;
  text: string;
  think: string;
  toolCalls: LiveToolCall[];
  statuses: string[];
  ts: number;
  frame?: string;
}

const sessions = new Map<string, LiveSession>();
const key = (ws: string, ch: string) => `${ws}|${ch}`;

function touch(s: LiveSession): void {
  s.ts = Date.now();
  s.frame = undefined;
}

function startLiveSession(ws: string, ch: string): void {
  sessions.set(key(ws, ch), { active: true, generating: true, text: '', think: '', toolCalls: [], statuses: [], ts: Date.now() });
}

function appendLiveText(ws: string, ch: string, chunk: string): void {
  const s = sessions.get(key(ws, ch));
  if (!s) return;
  s.text += chunk;
  if (s.text.includes('<think')) s.think = extractThink(s.text).slice(0, 20000);
  touch(s);
}

/** 作废这一轮已收的正文（快通道升级重跑·turn_reset）：半截话不再留在网页端直播里，状态与工具轨迹照留（过程可见）。 */
function resetLiveText(ws: string, ch: string): void {
  const s = sessions.get(key(ws, ch));
  if (!s) return;
  s.text = '';
  s.think = '';
  touch(s);
}

function pushLiveStatus(ws: string, ch: string, text: string): void {
  const s = sessions.get(key(ws, ch));
  if (!s || !text) return;
  const label = text.slice(0, 200);
  if (s.statuses.at(-1) === label) return;
  s.statuses.push(label);
  if (s.statuses.length > 60) s.statuses.shift();
  touch(s);
}

function pushLiveToolCall(ws: string, ch: string, name: string, args?: string): void {
  const s = sessions.get(key(ws, ch));
  if (!s) return;
  s.toolCalls.push({ name: String(name).slice(0, 120), args: args?.slice(0, 2000) });
  if (s.toolCalls.length > 60) s.toolCalls.shift();
  touch(s);
}

function patchLiveToolResult(ws: string, ch: string, name: string, summary?: string): void {
  const s = sessions.get(key(ws, ch));
  if (!s) return;
  const hit = s.toolCalls.find((t) => t.name === name && !t.summary);
  if (hit) hit.summary = (summary || '').slice(0, 500);
  else s.toolCalls.push({ name: String(name).slice(0, 120), summary: (summary || '').slice(0, 500) });
  if (s.toolCalls.length > 60) s.toolCalls.shift();
  touch(s);
}

function finishLiveSession(ws: string, ch: string): void {
  const s = sessions.get(key(ws, ch));
  if (s) { s.generating = false; touch(s); }
}

export function clearLiveSession(ws: string, ch: string): void {
  sessions.delete(key(ws, ch));
  aborts.delete(key(ws, ch)); // 生成整体收尾（成功/失败/异常）：连同停止句柄一起清（防陈旧 kill 悬挂）
}

// —— ★生成中「停止」（2026-08-28·与主对话停止键同款能力）——
// feeder 持有 (ws,ch) 键；spawnEngineChat 每轮 spawn 后 arm(杀子进程句柄)、子进程收尾 disarm（重试换进程时自然换句柄）；
// 网页「停止」按钮 → POST /api/channels/:id/cancel → abortLiveSession：置停止标记（重试循环据此不再重试）+ 杀当前子进程。
/** ★T147 停止来源：'im'＝用户在 IM 里发「停止」（tryStopCommand）；'web'＝网页/后台停止键（默认）。收尾文案据此分层。 */
export type AbortSource = 'im' | 'web';
interface AbortState { killed: boolean; kill: (() => void) | null; source?: AbortSource }
const aborts = new Map<string, AbortState>();

/** 用户请求停止该通道在跑的生成（幂等：没有在跑的/已停过的都返回 false 不报错）。返回是否真的停了一次。
 *  条目不删（killed=true 留着）——runEngineChat 重试循环靠 feeder.aborted() 读它决定不再重跑；clearLiveSession 收尾统一清。 */
export function abortLiveSession(ws: string, ch: string, source: AbortSource = 'web'): boolean {
  const st = aborts.get(key(ws, ch));
  if (!st || st.killed) return false;
  st.killed = true;
  st.source = source; // ★T147：谁停的记下来，收尾文案（gateway-reply 出口单点）据此说「你这边」还是「后台」
  try { st.kill?.(); } catch { /* 子进程已退出 */ }
  return true;
}

/** 本会话这次是被谁停的（没停过＝undefined）。收尾文案据此分层（gateway-reply 出口单点用）。 */
export function abortSourceOf(ws: string, ch: string): AbortSource | undefined {
  return aborts.get(key(ws, ch))?.source;
}

function currentSession(ws: string, ch: string): LiveSession | undefined {
  const k = key(ws, ch);
  const s = sessions.get(k);
  // 真实执行、排队和退避期间都有停止钩子。模型可以很久只产生内部进度，
  // 不能因没有可展示的新文字就移除生成中的会话、提前关闭订阅。
  if (s?.generating && aborts.get(k)?.kill) return s;
  if (s && Date.now() - s.ts > (s.generating ? 30 * 60_000 : 30_000)) {
    sessions.delete(k);
    aborts.delete(k);
    return;
  }
  return s;
}

function snapshot(s: LiveSession | undefined) {
  if (!s) return { active: false };
  return { active: true, generating: s.generating, text: s.text.slice(0, 50000), think: s.think || undefined, toolCalls: s.toolCalls, statuses: s.statuses };
}

export function getLiveSession(ws: string, ch: string): {
  active: boolean; generating?: boolean; text?: string; think?: string; toolCalls?: LiveToolCall[]; statuses?: string[];
} {
  return snapshot(currentSession(ws, ch));
}

/** 同一工作区、同一通道的订阅者共享序列化结果。进度静止时仅由 setSSE 发送保活注释。 */
export function streamChannelProgress(res: ServerResponse, ws: string, ch: string): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  setSSE(res);
  let sent: string | undefined;
  let inactiveSince: number | undefined;
  let blockedSince: number | undefined;
  const stop = () => {
    clearInterval(timer);
    res.off('close', stop);
    res.off('finish', stop);
  };
  const send = () => {
    if (res.writableEnded || res.destroyed) return stop();
    const now = performance.now();
    if (res.writableNeedDrain) {
      // 等待写缓冲腾空，只保留最新进度，避免为读得慢的客户端累积整份快照。
      blockedSince ??= now;
      if (now - blockedSince >= 90_000) { stop(); res.destroy(); }
      return;
    }
    blockedSince = undefined;
    const s = currentSession(ws, ch);
    if (s) inactiveSince = undefined;
    else inactiveSince ??= now;
    const frame = s ? (s.frame ??= 'data: ' + JSON.stringify(snapshot(s)) + '\n\n') : 'data: {"active":false}\n\n';
    try {
      if (frame !== sent) {
        res.write(frame);
        sent = frame;
      }
      // 相邻两轮可能紧接着开始。仅在持续空闲时结束，活动中的任务没有固定连接时限。
      if (inactiveSince !== undefined && now - inactiveSince >= 3000) { stop(); res.end(); }
    } catch { stop(); res.destroy(); }
  };
  const timer = setInterval(send, 200);
  timer.unref();
  res.once('finish', stop);
  res.once('close', stop);
  send();
}

// —— 兼容旧接口（routes.ts 等已在用）——
export function setInFlightProgress(ws: string, ch: string, text: string): void { pushLiveStatus(ws, ch, text); }
export function clearInFlightProgress(ws: string, ch: string): void { clearLiveSession(ws, ch); }
export function getInFlightProgress(ws: string, ch: string): { active: boolean; text?: string; ts?: number } {
  const r = getLiveSession(ws, ch);
  if (!r.active) return { active: false };
  return { active: true, text: r.statuses?.[r.statuses.length - 1] || (r.generating ? '正在处理…' : ''), ts: Date.now() };
}

// —— ★实时流式 feeder（spawnEngineChat 的事件处理器直接调用）——
export interface LiveFeeder {
  delta(chunk: string): void;
  /** 作废这一轮已收的正文（快通道升级重跑·turn_reset）。 */
  resetText(): void;
  status(text: string): void;
  tool(name: string, args?: unknown): void;
  toolResult(name: string, summary?: string): void;
  finish(): void;
  /** ★停止键（2026-08-28）：登记/注销当前引擎子进程的杀除句柄（自动重试每轮换进程时换句柄）。 */
  arm(kill: () => void): void;
  disarm(): void;
  /** 本会话是否已被用户停止（子进程被杀 / 等待重试期间都算）。 */
  aborted(): boolean;
}

export function createLiveFeeder(ws: string, ch: string): LiveFeeder {
  startLiveSession(ws, ch);
  const k = key(ws, ch);
  aborts.set(k, { killed: false, kill: null }); // 本轮生成的停止槽位（clearLiveSession 收尾清）
  return {
    delta: (c) => appendLiveText(ws, ch, c),
    resetText: () => resetLiveText(ws, ch),
    status: (t) => pushLiveStatus(ws, ch, t),
    tool: (n, a) => pushLiveToolCall(ws, ch, n, a === undefined ? undefined : (typeof a === 'string' ? a : JSON.stringify(a))),
    toolResult: (n, s) => patchLiveToolResult(ws, ch, n, s),
    finish: () => finishLiveSession(ws, ch),
    arm: (kill) => { const st = aborts.get(k); if (st && !st.killed) st.kill = kill; },
    disarm: () => { const st = aborts.get(k); if (st) st.kill = null; },
    aborted: () => aborts.get(k)?.killed === true,
  };
}
