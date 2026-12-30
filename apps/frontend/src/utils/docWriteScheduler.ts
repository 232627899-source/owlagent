export interface DocWriteIntent<T> {
  run: () => Promise<T>;
  onSuccess?: (result: T, generation: number) => void | Promise<void>;
  onError?: (error: unknown, generation: number) => void | Promise<void>;
}

export interface DocWriteScheduler {
  enqueue<T>(intent: DocWriteIntent<T>): Promise<void>;
  isCurrent(generation: number): boolean;
}

export function createDocWriteScheduler(onBusyChange: (busy: boolean) => void): DocWriteScheduler {
  let latestGeneration = 0;
  let pending = 0;
  let tail = Promise.resolve();

  function enqueue<T>(intent: DocWriteIntent<T>): Promise<void> {
    const generation = ++latestGeneration;
    pending += 1;
    if (pending === 1) onBusyChange(true);

    const execute = async (): Promise<void> => {
      try {
        const result = await intent.run();
        if (latestGeneration === generation) await intent.onSuccess?.(result, generation);
      } catch (error) {
        if (latestGeneration === generation) {
          if (intent.onError) await intent.onError(error, generation);
          else throw error;
        }
      } finally {
        pending -= 1;
        if (pending === 0) onBusyChange(false);
      }
    };

    const result = tail.then(execute);
    tail = result.catch(() => {});
    return result;
  }

  return {
    enqueue,
    isCurrent: (generation) => generation === latestGeneration,
  };
}
