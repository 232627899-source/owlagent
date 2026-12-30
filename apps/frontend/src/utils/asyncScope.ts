export interface AsyncToken {
  readonly key: string;
  readonly generation: number;
}

export interface AsyncScope {
  readonly disposed: boolean;
  next: (key?: string) => AsyncToken;
  isCurrent: (token: AsyncToken) => boolean;
  invalidate: (key?: string) => void;
  dispose: () => void;
}

export function createAsyncScope(): AsyncScope {
  const generations = new Map<string, number>();
  let disposed = false;
  function next(key = 'default'): AsyncToken {
    const generation = (generations.get(key) || 0) + 1;
    generations.set(key, generation);
    return { key, generation };
  }
  return {
    get disposed() { return disposed; },
    next,
    isCurrent(token) {
      return !disposed && generations.get(token.key) === token.generation;
    },
    invalidate(key = 'default') {
      next(key);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generations.clear();
    },
  };
}

/** 同一个 key 同时只做一件事：已经在做就返回 false，不再做一遍；做完（成功、失败都算）才放开。 */
export async function oncePerKey(active: Set<string>, key: string, work: () => Promise<void>): Promise<boolean> {
  if (active.has(key)) return false;
  active.add(key);
  try {
    await work();
  } finally {
    active.delete(key);
  }
  return true;
}

export interface IntervalHost {
  setInterval: (callback: () => void, ms?: number) => number;
  clearInterval: (id?: number) => void;
}

export interface ScopedPoller {
  start: () => void;
  stop: () => void;
}

export function createScopedPoller(
  scope: AsyncScope,
  key: string,
  task: (token: AsyncToken) => Promise<boolean | void>,
  ms: number,
  host: IntervalHost = window,
): ScopedPoller {
  let timer: number | undefined;
  let inFlight: AsyncToken | null = null;

  function stop(): void {
    scope.invalidate(key);
    if (timer !== undefined) host.clearInterval(timer);
    timer = undefined;
    inFlight = null;
  }

  function start(): void {
    if (scope.disposed) {
      stop();
      return;
    }
    stop();
    const token = scope.next(key);
    timer = host.setInterval(() => {
      if (inFlight || !scope.isCurrent(token)) return;
      inFlight = token;
      void Promise.resolve()
        .then(() => scope.isCurrent(token) ? task(token) : undefined)
        .then((keepPolling) => {
          if (keepPolling === false && scope.isCurrent(token)) stop();
        })
        .catch(() => {})
        .finally(() => {
          if (inFlight === token) inFlight = null;
        });
    }, ms);
  }

  return { start, stop };
}
