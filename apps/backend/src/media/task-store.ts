import path from 'node:path';
import type { TaskOrigin } from './task-origin.js';
import { randomUUID } from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('media-tasks');

/**
 * 后台媒体任务（当前只有 3D）的**持久化台账**（用户 2026-07-10「把耗时较长的 3D 任务做成『后台好了自动发回窗口』」）：
 *
 * 背景：3D 建模一次动辄几分钟到十几分钟。若在一次对话里**同步死等**，任一层超时/网络抖动就报失败，还逼用户干等。
 * 正解：对话窗口这一路只**建任务**（拿到火山方舟异步任务 id 立即返回「已在后台生成」），把任务落进本台账；
 * 由扫描器（MediaTaskScanner）隔一段时间轮询，好了自动把模型投回**发起的那条对话**——用户不用守着等，
 * 后端重启也能从这里恢复继续轮询、绝不把「在飞的 3D 任务」弄丢。
 *
 * 安全红线（与全线一致）：
 *  · **绝不持久化任何密钥**——只存任务 id / 模型名 / 去哪条对话等元数据；轮询时由扫描器按 workspaceKey **实时**解析
 *    提交时的服务商连接（读取最新密钥），用完即弃，落盘文件里永远没有 apiKey（taskId 单独没有密钥也用不了、非机密）。
 *  · 有上限（MAX_TASKS）防台账膨胀；有 48 小时硬 TTL（火山方舟异步任务留存 48h）——超时即当终结、由扫描器如实告知用户。
 */
export interface MediaTask extends TaskOrigin {
  /** 台账内部 id（与平台 taskId 区分）。 */
  id: string;
  /** 任务种类：目前只有 3D（threed）；日后视频/音乐等异步投递可扩展同一台账。 */
  kind: 'threed';
  /** 平台异步任务 id（轮询用；单独没有密钥用不了、非机密）。 */
  taskId: string;
  /** 产物格式（glb 等）——决定下载卡片扩展名。 */
  format: string;
  /** 仅四轮或六轮搬运车 GLB 按需重建行走机构，不保存用户提示词。 */
  wheelRig?: boolean;
  wheelCount?: 4 | 6;
  wheelResult?: 'fitted' | 'six' | 'converted' | 'original';
  deliveryExt?: string;
  deliveryMime?: string;
  workspaceModel?: string;
  /** 产物标题（做下载卡片的显示文件名 + 送达提示用）。 */
  title: string;
  /** 是否图生3D（仅诊断用）。 */
  hasImage: boolean;
  /** 送回哪条对话（发起任务的那条对话 id）。 */
  convId: string;
  /** 回投到哪个用户/角色的会话库（工作区键）。 */
  workspaceKey: string;
  /** 产物落盘归属目录（角色/工作区隔离）。 */
  profileDir: string;
  /** 发起用户（解析当前生效 3D 连接、记账用）。 */
  username: string;
  /** 建任务时刻（用于 48h TTL 判定）。 */
  createdAt: number;
  /** 已轮询次数（观测用）。 */
  attempts: number;
  /** 最近一次查询的错误（瞬时网络/限流抖动）——仅诊断，不影响继续轮询。 */
  lastError?: string;
  deliveryStage?: 'saving' | 'saved' | 'conversation' | 'notifying';
  deliveryUrl?: string;
  deliveryAt?: number;
}

interface TaskFile {
  tasks: MediaTask[];
  waiting?: MediaTask[];
}

/** 台账上限：正常在飞的后台 3D 任务屈指可数，达到上限时暂停新提交，处理并发时优先保留交付中的文件（防异常堆积撑爆文件）。 */
const MAX_TASKS = 200;
// 仅承接队满之前已经发出、随后才拿到平台任务号的同批请求。腾出一个轮询名额就补入一个。
const IN_FLIGHT_RESERVE = 32;
/** 硬 TTL：火山方舟异步任务留存 48 小时——超过即当「已过期、拿不回来了」由扫描器如实告知，绝不无限轮询空转。 */
export const TASK_TTL_MS = 48 * 60 * 60 * 1000;

export class MediaTaskStore {
  private readonly file: string;
  private pendingCount?: number;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'media-tasks.json');
  }
  private load(): TaskFile {
    try {
      const d = readJsonSafe<TaskFile>(this.file, { tasks: [] });
      const tasks = Array.isArray(d.tasks) ? d.tasks : [];
      this.pendingCount = tasks.length;
      return { tasks, waiting: Array.isArray(d.waiting) ? d.waiting : [] };
    } catch (e) {
      // 台账损坏也绝不拖垮启动/扫描：降级为空（权威产物仍会在下次成功轮询时正常送达；已在飞的这几个任务顶多不再自动送达，
      //   属可接受降级——绝不因一个旁路台账坏了就崩后端）。readJsonSafe 已把损坏文件备份留证。
      log.warn('读取后台媒体任务台账失败，降级为空（不影响后端启动）：' + (e as Error).message);
      return { tasks: [] };
    }
  }
  private save(d: TaskFile): void {
    writeJsonAtomic(this.file, d);
    this.pendingCount = d.tasks.length;
  }

  /** 新对话只读内存中的在飞数量。启动后首次查询才读持久化台账。 */
  isFull(): boolean {
    return (this.pendingCount ?? this.load().tasks.length) >= MAX_TASKS;
  }

  /** 登记一个后台任务（对话里建好 3D 异步任务后调用）。绝不抛——登记失败只是"这个任务不自动送达"，绝不连累对话主流程。 */
  add(t: Omit<MediaTask, 'id' | 'createdAt' | 'attempts'>): MediaTask | null {
    try {
      if (!t.taskId || !t.convId || !t.workspaceKey) return null;
      const d = this.load();
      // 上游重放同一条建单事件时，保留正在交付的记录及阶段。不同租户和连接的任务号可相同。
      const existing = d.tasks.concat(d.waiting || []).find(x => x.taskId === t.taskId && x.workspaceKey === t.workspaceKey &&
        x.username === t.username && x.profileDir === t.profileDir && x.convId === t.convId &&
        x.providerId === t.providerId && x.endpointHash === t.endpointHash && x.model === t.model);
      if (existing) return existing;
      const full: MediaTask = { ...t, id: randomUUID(), createdAt: Date.now(), attempts: 0 };
      d.tasks.push(full);
      // 同一时刻已在提交的请求可能一起到达。只在未进入交付的队列中平衡名额，
      // 防止单个账号挤掉其他人的任务，或丢失已落盘、正在重试通知的文件。
      while (d.tasks.length > MAX_TASKS) {
        const backlog = new Map<string, MediaTask[]>();
        for (const task of d.tasks) {
          if (task.deliveryStage || task.deliveryUrl) continue;
          const group = backlog.get(task.username);
          if (group) group.push(task);
          else backlog.set(task.username, [task]);
        }
        let largest = backlog.get(t.username);
        for (const group of backlog.values()) {
          if (!largest || group.length > largest.length) largest = group;
        }
        const waiting = d.waiting ??= [];
        if (waiting.length >= IN_FLIGHT_RESERVE) return null;
        const deferred = largest?.[0] ?? full;
        d.tasks.splice(d.tasks.indexOf(deferred), 1);
        waiting.push(deferred);
      }
      this.save(d);
      return full;
    } catch (e) {
      log.warn('登记后台媒体任务失败（不影响对话）：' + (e as Error).message);
      return null;
    }
  }

  /** 这一轮参与轮询的任务。超额提交暂存，交付腾出名额后自动补入。 */
  all(): MediaTask[] {
    return this.load().tasks;
  }

  /** 移除一个任务（成功送达 / 终态失败 / 过期收尾后调）。幂等·绝不抛。 */
  remove(id: string): void {
    try {
      const d = this.load();
      const before = d.tasks.length;
      const waiting = d.waiting ?? [];
      const pending = waiting.length;
      d.tasks = d.tasks.filter((t) => t.id !== id);
      d.waiting = waiting.filter(t => t.id !== id);
      if (d.tasks.length === before && d.waiting.length === pending) return;
      while (d.tasks.length < MAX_TASKS && d.waiting.length) d.tasks.push(d.waiting.shift()!);
      this.save(d);
    } catch (e) {
      log.warn('移除后台媒体任务失败：' + (e as Error).message);
    }
  }

  /** 更新轮询和交付阶段；进程重启后从磁盘恢复同一交付键。 */
  update(id: string, patch: Partial<Pick<MediaTask, 'attempts' | 'lastError' | 'deliveryStage' | 'deliveryUrl' | 'deliveryAt' | 'deliveryExt' | 'deliveryMime' | 'wheelResult' | 'workspaceModel'>>): void {
    try {
      const d = this.load();
      const t = d.tasks.find((x) => x.id === id) ?? d.waiting?.find(x => x.id === id);
      if (!t) return;
      Object.assign(t, patch);
      this.save(d);
    } catch (e) {
      log.warn('更新后台媒体任务失败：' + (e as Error).message);
    }
  }

  /** 是否已过 48h 硬 TTL（火山方舟异步任务留存期）——超过即当终结、由扫描器如实告知用户。 */
  static isExpired(t: MediaTask, now: number = Date.now()): boolean {
    return now - (t.createdAt || 0) > TASK_TTL_MS;
  }
}
