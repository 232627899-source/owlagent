import { EventEmitter } from 'node:events';
import type { CreativeClient } from '../core/fair-gate.js';

class Extraction extends EventEmitter implements CreativeClient {
  destroyed = false;
  stop() {
    this.destroyed = true;
    this.emit('close');
  }
}

/** 每个角色只保留一次回顾。关闭自动记忆或清空记忆时，排队和运行中的任务都应停止。 */
export class MemoryExtractions {
  private readonly running = new Map<string, Extraction>();

  has(key: string): boolean { return this.running.has(key); }

  cancel(key: string) {
    const task = this.running.get(key);
    if (!task) return;
    this.running.delete(key);
    task.stop();
  }

  async run(key: string, fn: (client: CreativeClient) => Promise<void>) {
    if (this.running.has(key)) return;
    const task = new Extraction();
    this.running.set(key, task);
    try { await fn(task); }
    finally {
      if (this.running.get(key) === task) this.running.delete(key);
    }
  }
}
