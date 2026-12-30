/** 每次资料整理任务独占一个实例，精确匹配整段输入。成功结果限量保留至任务结束。 */
export class TaskTextCache {
  private readonly pending = new Map<string, Promise<string>>();
  private readonly completed = new Map<string, string>();

  async get(prompt: string, generate: () => Promise<string>): Promise<string> {
    const cached = this.completed.get(prompt);
    if (cached !== undefined) {
      this.completed.delete(prompt);
      this.completed.set(prompt, cached);
      return cached;
    }
    const prior = this.pending.get(prompt);
    if (prior) return prior;
    const request = Promise.resolve().then(generate);
    this.pending.set(prompt, request);
    try {
      const text = await request;
      if (prompt.length + text.length <= 65536 && text.trim()) {
        if (this.completed.size >= 24) this.completed.delete(this.completed.keys().next().value!);
        this.completed.set(prompt, text);
      }
      return text;
    } finally {
      this.pending.delete(prompt);
    }
  }
}
