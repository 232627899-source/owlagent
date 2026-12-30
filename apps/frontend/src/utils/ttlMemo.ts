/**
 * 极短 TTL 的记忆化（2026-10-20）：给「打开面板就要拉一次、内容极少变」的只读接口用。
 *
 * 三条口径（绝不悄悄变旧）：
 *   · TTL 很短（调用方给，默认 10 秒），且**任何写操作都能立刻 invalidate**；
 *   · 同一个 key 并发只发一次请求（在飞去重），与缓存互不干扰；
 *   · 失败**不缓存**——下一次照旧真请求（错误不该被记住 10 秒）。
 */
export interface TtlMemo<V> {
  get(key: string): Promise<V>;
  invalidate(): void;
}

export function ttlMemo<V>(
  load: (key: string) => Promise<V>,
  opts: { ttlMs?: number; now?: () => number } = {},
): TtlMemo<V> {
  const ttl = opts.ttlMs ?? 10_000;
  const now = opts.now ?? (() => Date.now());
  const cache = new Map<string, { at: number; value: V }>();
  const inflight = new Map<string, Promise<V>>();
  return {
    get(key: string): Promise<V> {
      const hit = cache.get(key);
      if (hit && now() - hit.at < ttl) return Promise.resolve(hit.value);
      const running = inflight.get(key);
      if (running) return running;
      const task = load(key)
        .then((value) => {
          cache.set(key, { at: now(), value });
          return value;
        })
        .finally(() => { inflight.delete(key); });
      inflight.set(key, task);
      return task;
    },
    invalidate(): void {
      cache.clear();
    },
  };
}