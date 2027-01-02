import { apiGet, authHeaders } from '../api/client';
import type { ChannelMessage } from '../api/channels';

export interface ChannelProgressData {
  active: boolean;
  generating?: boolean;
  text?: string;
  think?: string;
  toolCalls?: Array<{ name: string; args?: string; summary?: string }>;
  statuses?: string[];
}

export type ChannelRequestOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: unknown }
  | { status: 'stale' };

export interface ChannelRequestHandlers<T> {
  onSuccess?: (value: T) => void;
  onError?: (error: unknown) => void;
  onFinally?: () => void;
}

export class ChannelRequestGate {
  private channelId = '';
  private epoch = 0;
  private disposed = false;
  private controllers = new Set<AbortController>();

  get generation(): number {
    return this.epoch;
  }

  activate(channelId: string): number {
    if (this.disposed) return this.epoch;
    this.abortRequests();
    this.channelId = channelId;
    this.epoch++;
    return this.epoch;
  }

  isCurrent(channelId: string, generation: number): boolean {
    return !this.disposed && this.channelId === channelId && this.epoch === generation;
  }

  beginRequest(channelId: string, generation: number): AbortController | null {
    if (!this.isCurrent(channelId, generation)) return null;
    const controller = new AbortController();
    this.controllers.add(controller);
    return controller;
  }

  finishRequest(controller: AbortController): void {
    this.controllers.delete(controller);
  }

  private abortRequests(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.channelId = '';
    this.epoch++;
    this.abortRequests();
  }

  async run<T>(
    channelId: string,
    generation: number,
    request: (signal: AbortSignal) => Promise<T>,
    handlers: ChannelRequestHandlers<T> = {},
  ): Promise<ChannelRequestOutcome<T>> {
    const controller = this.beginRequest(channelId, generation);
    if (!controller) return { status: 'stale' };
    const current = () => this.isCurrent(channelId, generation) && !controller.signal.aborted;
    try {
      let value: T;
      try {
        value = await request(controller.signal);
      } catch (error) {
        if (!current()) return { status: 'stale' };
        handlers.onError?.(error);
        return { status: 'error', error };
      }
      if (!current()) return { status: 'stale' };
      handlers.onSuccess?.(value);
      return { status: 'ok', value };
    } finally {
      this.finishRequest(controller);
      if (current()) handlers.onFinally?.();
    }
  }
}

export function fetchChannelMessages(channelId: string, signal: AbortSignal): Promise<{ messages: ChannelMessage[] }> {
  return apiGet<{ messages: ChannelMessage[] }>(
    `/api/channels/${encodeURIComponent(channelId)}/messages`,
    { signal },
  );
}

export async function fetchChannelProgress(channelId: string, signal: AbortSignal): Promise<ChannelProgressData> {
  const result = await apiGet<ChannelProgressData>(
    `/api/channels/${encodeURIComponent(channelId)}/progress`,
    { signal },
  );
  return result && typeof result === 'object' ? result : { active: false };
}

export interface ChannelSseOptions {
  gate: ChannelRequestGate;
  channelId: string;
  generation: number;
  onData: (data: ChannelProgressData) => void;
  /** 数据和保活注释都说明传输正常，注释不触发进度更新。 */
  onActivity?: () => void;
  onSettled?: (controller: AbortController) => void;
}

export function startChannelSse(options: ChannelSseOptions): AbortController | null {
  const { gate, channelId, generation } = options;
  const controller = gate.beginRequest(channelId, generation);
  if (!controller) return null;
  const current = () => gate.isCurrent(channelId, generation) && !controller.signal.aborted;
  void (async () => {
    let completed = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const response = await fetch(`/api/channels/${encodeURIComponent(channelId)}/stream`, {
        headers: authHeaders(),
        signal: controller.signal,
      });
      if (!current()) return;
      if (!response.ok || !response.body) throw new Error('SSE connect failed');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (!current()) return;
        if (done) { completed = true; break; }
        if (value.length) options.onActivity?.();
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const part of parts) {
          const line = part.split('\n').find((item) => item.startsWith('data:'));
          if (!line) continue;
          let data: ChannelProgressData;
          try {
            data = JSON.parse(line.slice(5).trim()) as ChannelProgressData;
          } catch {
            continue;
          }
          if (!current()) return;
          options.onData(data);
        }
      }
    } catch {
      // 断流由当前通道的快速轮询兜底；旧连接不直接重连。
    } finally {
      if (reader) {
        if (!completed) try { await reader.cancel(); } catch { /* 已关闭 */ }
        reader.releaseLock();
      }
      gate.finishRequest(controller);
      options.onSettled?.(controller);
    }
  })();
  return controller;
}
