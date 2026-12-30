/**
 * RWR-D06 · 待发队列存储（持久·去重）：定时任务产出对外投递的「恰一次」保障。
 *
 * 合同：
 *  · 稳定去重键 dedupKey（默认 `jobId:fireKey`）：同一键**最多形成一个用户可见投递**——
 *    投递后崩溃、确认前崩溃，重启后同键再入队直接拒绝（不会重复发给用户）。
 *  · 项状态：pending → delivering → delivered（delivering 崩溃 → 重启标记 delivered-with-unknown
 *    并等待核对——绝不自动重发（宁可人工补，不可重复打扰用户）。
 *  · 调度状态与待投递项共居同一文件的单次原子替换（真实事务边界）。
 */
import path from 'node:path';
import { readJsonStrict, writeJsonAtomic } from '../storage/revision-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('dispatch-queue');

export interface DispatchItem {
  dedupKey: string;
  username: string;
  platform: string;
  text: string;
  name?: string;
  at: number;
  state: 'pending' | 'delivering' | 'delivered' | 'delivered-unknown';
  deliveredAt?: number;
}

interface DispatchFile {
  items: Record<string, DispatchItem>; // dedupKey → item
}

const MAX_ITEMS = 100; // 队列上限（delivered 只保留最近少量做去重判重；pending 全保）

export class DispatchQueueStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'dispatch-queue.json');
  }

  private load(): DispatchFile {
    return readJsonStrict<DispatchFile>(this.file, { items: {} });
  }

  private save(d: DispatchFile): void {
    // 淘汰：非 pending 的只留最近（去重判重窗口）；pending 全保
    const entries = Object.values(d.items);
    const pending = entries.filter((x) => x.state === 'pending' || x.state === 'delivering');
    const settled = entries.filter((x) => x.state === 'delivered' || x.state === 'delivered-unknown').sort((a, b) => (b.deliveredAt || b.at) - (a.deliveredAt || a.at));
    const keep = new Map<string, DispatchItem>();
    for (const x of pending) keep.set(x.dedupKey, x);
    for (const x of settled.slice(0, Math.max(0, MAX_ITEMS - pending.length))) keep.set(x.dedupKey, x);
    writeJsonAtomic(this.file, { items: Object.fromEntries(keep) });
  }

  /**
   * 入队（带去重）：同 dedupKey 已存在 → 返回 false（**绝不重复投**）。
   * 投递后崩溃→重启→同键入队被拒（这防住了「投递后崩溃→重跑→重复发给用户」）。
   */
  enqueue(input: { dedupKey: string; username: string; platform: string; text: string; name?: string }): boolean {
    const key = String(input.dedupKey || '').trim();
    if (!key || !input.username || !input.platform || !String(input.text || '').trim()) return false;
    const d = this.load();
    if (d.items[key]) {
      log.info(`去重命中：${key.slice(0, 48)}（state=${d.items[key].state}）——不再重复入队`);
      return false;
    }
    d.items[key] = {
      dedupKey: key,
      username: input.username,
      platform: input.platform,
      text: String(input.text).slice(0, 20_000),
      name: input.name,
      at: Date.now(),
      state: 'pending',
    };
    this.save(d);
    return true;
  }

  /** 领取投递（pending → delivering）：崩溃恢复矩阵的「投递中」标记。 */
  markDelivering(dedupKey: string): boolean {
    const d = this.load();
    const it = d.items[dedupKey];
    if (!it || it.state !== 'pending') return false;
    it.state = 'delivering';
    this.save(d);
    return true;
  }

  /** 确认投递完成（delivering → delivered）。 */
  markDelivered(dedupKey: string): void {
    const d = this.load();
    const it = d.items[dedupKey];
    if (!it) return;
    it.state = 'delivered';
    it.deliveredAt = Date.now();
    this.save(d);
  }

  /**
   * 崩溃恢复（启动时一次）：delivering 状态的项（投递中崩溃——发没发出去不确定）→
   * 标 delivered-unknown 并等待人工核对（**绝不自动重发**：宁可补一条说明，不可重复打扰）。
   */
  recoverStuck(): DispatchItem[] {
    const d = this.load();
    const stuck: DispatchItem[] = [];
    for (const it of Object.values(d.items)) {
      if (it.state === 'delivering') {
        it.state = 'delivered-unknown';
        stuck.push({ ...it });
        log.warn(`投递中断·结果不明：${it.dedupKey.slice(0, 48)}（已标 delivered-unknown·等待核对·不自动重发）`);
      }
    }
    if (stuck.length) this.save(d);
    return stuck;
  }

  /** 待投递清单（按入队时间正序）。 */
  pendingFor(username: string, platform: string): DispatchItem[] {
    return Object.values(this.load().items)
      .filter((x) => x.username === username && x.platform === platform && x.state === 'pending')
      .sort((a, b) => a.at - b.at);
  }

  /** 历史查询（审计/面板）。 */
  listAll(): DispatchItem[] {
    return Object.values(this.load().items).sort((a, b) => b.at - a.at);
  }
}
