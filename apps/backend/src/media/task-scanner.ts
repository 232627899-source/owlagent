import { availableParallelism } from 'node:os';
import { copyConversationSource } from './workspace-source.js';
import { sha256 } from '../core/strbits.js';
import { spawn } from 'node:child_process';
import { onChildRawLines, stopEngineTree, guardEngineChild } from '../core/engine-run.js';
import { enterBackground } from '../runtime/inflight.js';
import { trackEngineChild } from '../runtime/engine-pids.js';
import { createLogger } from '../core/logger.js';
import { engineSpawnConfig } from '../jobs/executor.js';
import type { MediaStore, ModelTransfer } from './store.js';
import type { MediaTaskStore, MediaTask } from './task-store.js';
import { MediaTaskStore as MediaTaskStoreClass } from './task-store.js';
import type { ConversationStore, StoredMessage } from '../chat/conversations.js';
import type { ScheduledInbox } from '../chat/scheduled-inbox.js';

const log = createLogger('media-scanner');

/** 轮询间隔：3D 建模按分钟计，20 秒查一次足够灵敏又不猛敲平台（与前端定时收件箱 25s 轮询同量级）。 */
const POLL_INTERVAL_MS = 20_000;
/** 单次查询或下载停滞的上限。只在接收到更多字节时重新计时。 */
const POLL_TIMEOUT_MS = 5 * 60_000;

/** 提交时的 3D 连接（只取轮询要用的两项；密钥由扫描器实时解析、用完即弃，绝不进台账落盘）。 */
export interface ThreedConn {
  baseURL: string;
  apiKey: string;
}

/** 引擎 `media-poll` 单次轮询的结果（与 cli.py cmd_media_poll 吐的 media_task 事件同形）。 */
export interface PollResult {
  status: 'running' | 'succeeded' | 'failed' | 'error';
  file?: { bytes?: number; b64?: string; mime?: string; ext?: string; wheelResult?: MediaTask['wheelResult'] };
  error?: string;
  /** status=error 时：true＝网络/限流抖动可再试；false＝密钥无权限/任务不存在/不支持，终态。 */
  transient?: boolean;
}

export interface MediaTaskScannerDeps {
  store: MediaTaskStore;
  media: MediaStore;
  conversations: ConversationStore;
  /** 实时收件箱：用户正开着页面时当场把「3D 好了」弹进对话（缺省仍会写会话库权威副本、刷新即在）。 */
  inbox?: ScheduledInbox;
  /** 按工作区键**实时**解析提交时的 3D 连接（拿密钥）——绝不把密钥持久化进台账，每跳现取现用、用完即弃。 */
  resolveThreed: (workspaceKey: string, task: MediaTask) => ThreedConn | null;
  /** 单次轮询的实现（缺省＝spawn 引擎 media-poll）。**仅测试注入**假实现以确定性覆盖「送达/保留/告知」状态机，绝不改生产行为。 */
  poll?: (task: MediaTask, conn: ThreedConn) => Promise<PollResult>;
}

/**
 * 后台媒体任务扫描器（用户 2026-07-10「把耗时较长的 3D 任务做成『后台好了自动发回窗口』，你不用守着等」）：
 *
 * 每 20 秒轮询台账中的 3D 任务（spawn 引擎 `media-poll`，与同步 3D 内联轮询**同一套核心** poll_3d_task_once）：
 *  · 好了 → 下载产物、落盘成同源下载卡片，**自动投回发起的那条对话**（写服务端权威会话库 + 塞实时收件箱当场弹）；
 *  · 平台终态失败/取消/过期、或密钥无权限/任务不存在 → 如实把「这次没成、为什么」投回对话（绝不让用户干等一份永远不来的结果）；
 *  · 网络/限流抖动 → 保留任务、下跳再试（绝不因一次瞬时抖动误杀仍在后台跑的任务）；
 *  · 超 48h 平台留存 → 如实告知已过期。
 *
 * 铁律：
 *  · 密钥**每跳实时解析、用完即弃**，绝不落进台账（台账只有任务 id 等元数据）。
 *  · 同一工作区串行，不同工作区轮流取一个任务，不占用对话名额。
 *  · 任何一个任务出岔都**只影响它自己**，绝不连累整轮扫描 / 绝不把后端带崩（全程 try/catch 吞异常）。
 *  · 后端重启后照常从台账恢复继续轮询——「在飞的 3D 任务」绝不因重启丢失。
 */
export class MediaTaskScanner {
  private timer: NodeJS.Timeout | null = null;
  private readonly claimed = new Set<string>();
  private workers = 0;
  private readonly capacity = availableParallelism() >= 8 ? 3 : 2;
  /** 单次轮询实现：生产＝spawn 引擎 media-poll；测试可注入假实现确定性覆盖状态机（密钥/子进程都不碰）。 */
  constructor(private readonly deps: MediaTaskScannerDeps) {}

  /** 启动周期扫描（幂等：重复调用只保留一个定时器）。定时器 unref——绝不因它拖住进程退出。 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, POLL_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    log.info(`后台 3D 任务扫描器已启动（每 ${POLL_INTERVAL_MS / 1000}s 轮询一次）`);
  }

  /** 停止扫描（进程收尾用）。 */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 每轮只认领空闲工作区。一个用户的慢任务不会阻塞其他用户的送达。 */
  async tick(): Promise<void> {
    const free = this.capacity - this.workers;
    if (free <= 0) return;
    const groups = new Map<string, MediaTask[]>();
    for (const task of this.deps.store.all()) {
      if (this.claimed.has(task.workspaceKey)) continue;
      const group = groups.get(task.workspaceKey);
      if (group) group.push(task);
      else groups.set(task.workspaceKey, [task]);
    }
    const ready = [...groups.values()];
    // 跨轮次认领队列，慢下载只占一个名额。其他名额可以继续接收新用户的任务。
    for (const key of groups.keys()) this.claimed.add(key);
    const work = async () => {
      this.workers++;
      try {
        while (ready.length) {
          const group = ready.shift()!;
          const task = group.shift()!;
          try {
            await this.handleOne(task);
          } catch (e) {
            log.warn(`后台 3D 任务轮询出错（${task.taskId}）：` + (e as Error).message);
          } finally {
            if (group.length) ready.push(group);
            else this.claimed.delete(task.workspaceKey);
          }
        }
      } finally {
        this.workers--;
      }
    };
    await Promise.all(Array.from({ length: Math.min(free, ready.length) }, work));
  }

  private async handleOne(task: MediaTask): Promise<void> {
    if (task.deliveryUrl) {
      // 已落盘的成品不再依赖原连接、临时下载链接或平台有效期。
      if (this.deps.media.resolveOwnedUrl(task.profileDir, task.deliveryUrl)) {
        const sent = task.deliveryStage === 'notifying' ? this.notifySuccess(task) : await this.deliverSuccess(task);
        if (sent) this.deps.store.remove(task.id);
        return;
      }
      task.deliveryUrl = undefined;
      this.deps.store.update(task.id, { deliveryUrl: undefined, deliveryStage: 'saving' });
    }
    if (MediaTaskStoreClass.isExpired(task)) {
      if (await this.deliverFailure(task, '这个 3D 任务已超过平台留存时间（48 小时），没能取回结果')) this.deps.store.remove(task.id);
      return;
    }
    const conn = this.deps.resolveThreed(task.workspaceKey, task);
    if (!conn || !conn.baseURL) {
      this.deps.store.update(task.id, { attempts: task.attempts + 1, lastError: '原三维服务连接不可用。请检查提交时的模型、地址和访问权限，连接恢复后会继续查询。' });
      return;
    }
    const leave = enterBackground();
    let transfer: ModelTransfer | undefined;
    try {
      let res: PollResult;
      if (this.deps.poll) {
        res = await this.deps.poll(task, conn);
      } else {
        transfer = await this.deps.media.createModelTransfer(task.profileDir);
        res = await this.pollOnce(task, conn, transfer.file);
      }
      if (res.status === 'succeeded' && (res.file?.b64 || res.file?.bytes)) {
        if (await this.deliverSuccess(task, res.file, transfer)) this.deps.store.remove(task.id);
        return;
      }
      if (res.status === 'failed' || (res.status === 'error' && res.transient === false)) {
        if (await this.deliverFailure(task, res.error || (res.status === 'failed' ? '生成失败' : '无法查询任务状态')))
          this.deps.store.remove(task.id);
        return;
      }
      this.deps.store.update(task.id, {
        attempts: task.attempts + 1,
        lastError: res.status === 'error' ? res.error : undefined,
      });
    } finally {
      leave();
      await transfer?.close().catch(() => log.warn('三维模型临时文件未能清理'));
    }
  }

  /** spawn 引擎 `media-poll` 查一次状态（从 stdin 喂 {kind,baseURL,apiKey,taskId,format}，读一条 media_task 事件）。绝不抛——统一以 PollResult 返回。 */
  private pollOnce(task: MediaTask, conn: ThreedConn, output: string): Promise<PollResult> {
    return new Promise((resolve) => {
      const { engineDir, py, childEnv } = engineSpawnConfig();
      let child;
      try {
        child = spawn(py, ['-m', 'owlagent_engine.cli', 'media-poll'], {
          cwd: engineDir, env: { ...childEnv, OWLAGENT_3D_PENDING_OUTPUT: output }, windowsHide: true,
        });
        trackEngineChild(child);
      } catch (e) {
        resolve({ status: 'error', error: '引擎启动失败：' + (e as Error).message, transient: true });
        return;
      }
      let received = 0;
      let result: PollResult | null = null;
      let settled = false;
      const done = (r: PollResult): void => {
        if (settled) return;
        settled = true;
        guard();
        resolve(r);
      };
      const consume = (line: string): void => {
        const s = line.trim();
        if (!s) return;
        try {
          const ev = JSON.parse(s) as { type?: string; status?: string; bytes?: number; file?: PollResult['file']; error?: string; transient?: boolean };
          if (ev.type === 'media_task' && ev.status === 'downloading') {
            if (typeof ev.bytes === 'number' && Number.isSafeInteger(ev.bytes) && ev.bytes > received) {
              received = ev.bytes;
              guard.touch();
            }
          } else if (ev.type === 'media_task' && ev.status) {
            result = { status: ev.status as PollResult['status'], file: ev.file, error: ev.error, transient: ev.transient };
          }
        } catch {
          /* 非 JSON 行忽略 */
        }
      };
      const guard = guardEngineChild(child, {
        label: '后台三维任务', timeoutMs: POLL_TIMEOUT_MS,
        onTimeout: (_message, stopping) => {
          void stopping.then(() => done({ status: 'error', error: '查询或下载长时间没有进展', transient: true }));
        },
        log: (line) => log.warn(line),
      });
      const readLines = onChildRawLines(child.stdout, consume);
      child.stdin.on('error', () => {
        if (!settled) stopEngineTree(child);
        done({ status: 'error', error: '轮询引擎提前关闭了输入', transient: true });
      });
      child.on('error', (e) => done(result || { status: 'error', error: '引擎运行失败：' + e.message, transient: true }));
      child.on('close', () => {
        const restTs = readLines.takeRest();
        if (restTs.trim()) consume(restTs); // 残行 flush（最后一行没带换行也不丢）
        done(result || { status: 'error', error: '引擎没有返回结果', transient: true });
      });
      try {
        child.stdin.write(JSON.stringify({ kind: task.kind, baseURL: conn.baseURL, apiKey: conn.apiKey, taskId: task.taskId, model: task.model, format: task.format, wheelRig: task.wheelRig, wheelCount: task.wheelCount }));
        child.stdin.end();
      } catch (e) {
        done({ status: 'error', error: '发送轮询请求给引擎失败：' + (e as Error).message, transient: true });
      }
    });
  }

  private receipt(task: MediaTask) {
    const base = task.title || '3D模型';
    const ext = task.deliveryExt || task.format || 'glb';
    const mime = task.deliveryMime || 'model/gltf-binary';
    const name = base.toLowerCase().endsWith('.' + ext.toLowerCase()) ? base : `${base}.${ext}`;
    const detail = task.wheelResult === 'converted' ? '原模型有六轮，已按四轮要求重建底盘，四轮可独立转动。含直行演示，仅供展示。'
      : task.wheelResult === 'six' ? '已重建底盘和六个可独立转动的车轮，含直行演示，仅供展示。'
      : task.wheelResult === 'fitted' ? '已重建底盘和四个可独立转动的车轮，含直行演示，仅供展示。'
      : task.wheelRig ? '未能完成轮组装配。请检查是否为静态单体的四轮或六轮搬运车 GLB。已保留原模型。' : '';
    const continuation = task.workspaceModel ? '后续可在本对话使用「' + task.workspaceModel + '」。' : '';
    return { content: `🧊 3D 模型「${base}」已经生成好了。${detail}${continuation}可在 Blender 等三维软件中打开。`,
      docs: [{ url: task.deliveryUrl!, name, mime, ext }] };
  }

  /** 后台交付不经过引擎的本地文件保存。按任务留独立副本，和下载卡片分开，后续编辑不改原件。 */
  private async mirrorGlb(task: MediaTask): Promise<string | undefined> {
    if (!task.deliveryUrl || (task.deliveryExt || task.format || '').toLowerCase() !== 'glb') return;
    try {
      const src = this.deps.media.resolveOwnedUrl(task.profileDir, task.deliveryUrl);
      const dir = this.deps.conversations.workspacePath(task.convId, task.workspaceKey);
      if (!src || !dir || !task.workspaceKey || !task.convId) return;
      if (!/\.glb$/i.test(src)) return;
      return await copyConversationSource(src, dir, '模型-' + sha256(task.id).slice(0, 12) + '.glb', true);
    } catch {
      // 工作区不可写时仍交付原下载文件，不重新向服务商申请。
      return;
    }
  }

  private async deliverSuccess(task: MediaTask, file?: PollResult['file'], transfer?: ModelTransfer): Promise<boolean> {
    try {
      const base = task.title || '3D模型';
      if (!task.deliveryUrl) {
        if (!file?.b64 && !(transfer && file?.bytes)) throw new Error('缺少模型文件');
        const ext = file.ext || task.format || 'glb';
        const mime = file.mime || 'model/gltf-binary';
        const name = this.receipt({ ...task, deliveryExt: ext }).docs[0].name;
        this.deps.store.update(task.id, { deliveryStage: 'saving' });
        const key = 'threed:' + task.id;
        const url = transfer && file.bytes
          ? await transfer.publish(file.bytes, ext, mime, name, key)
          : this.deps.media.saveFileB64(task.profileDir, file.b64!, ext, mime, name, undefined, key);
        const saved = { deliveryStage: 'saved' as const, deliveryUrl: url, deliveryAt: Date.now(),
          deliveryExt: ext, deliveryMime: mime, wheelResult: file.wheelResult };
        Object.assign(task, saved);
        this.deps.store.update(task.id, saved);
      }
      task.workspaceModel = await this.mirrorGlb(task);
      const at = task.deliveryAt || Date.now();
      const title = this.deps.conversations.titleOf(task.workspaceKey, task.convId) || base;
      const msg: StoredMessage = {
        role: 'assistant',
        ...this.receipt(task),
        at,
        jobId: `threed-success-${task.id}`,
      };
      this.deps.store.update(task.id, { deliveryStage: 'conversation', workspaceModel: task.workspaceModel });
      const persisted = this.deps.conversations.appendMessageDurable(task.workspaceKey, task.convId, msg, { createTitle: title });
      if (!persisted) throw new Error('会话写盘后回读未确认');
      task.deliveryStage = 'notifying';
      this.deps.store.update(task.id, { deliveryStage: 'notifying' });
      return this.notifySuccess(task);
    } catch (e) {
      const message = (e as Error).message;
      this.deps.store.update(task.id, { lastError: `产物保存或会话交付未完成：${message}` });
      log.warn(`后台 3D 任务送达未完成（保留重试，${task.taskId}）：${message}`);
      return false;
    }
  }

  private notifySuccess(task: MediaTask): boolean {
    try {
      if (!task.deliveryUrl || !task.deliveryAt) throw new Error('缺少已保存产物或交付时刻');
      const base = task.title || '3D模型';
      const delivered = this.deps.inbox?.enqueue(task.workspaceKey, {
        convId: task.convId,
        title: this.deps.conversations.titleOf(task.workspaceKey, task.convId) || base,
        isNew: false,
        ...this.receipt(task),
        at: task.deliveryAt,
        jobId: task.id,
        jobName: base,
        kind: 'threed',
        dedupKey: `threed-success-${task.id}`,
      });
      if (delivered === false) throw new Error('实时收件箱未能落盘');
      log.info(`后台 3D 任务已送达对话（${task.taskId} → conv ${task.convId}）`);
      return true;
    } catch (e) {
      const message = (e as Error).message;
      this.deps.store.update(task.id, { lastError: `会话已保存，实时通知待重试：${message}` });
      log.warn(`后台 3D 通知待重试（${task.taskId}）：${message}`);
      return false;
    }
  }

  private async deliverFailure(task: MediaTask, reason: string): Promise<boolean> {
    try {
      const at = task.deliveryAt || Date.now();
      this.deps.store.update(task.id, { deliveryAt: at, deliveryStage: 'conversation' });
      const base = task.title || '3D模型';
      const content = `🧊 3D 模型「${base}」这次没能生成成功：${(reason || '未知原因').slice(0, 200)}。你可以稍后再让我试一次。`;
      const title = this.deps.conversations.titleOf(task.workspaceKey, task.convId) || base;
      const msg: StoredMessage = { role: 'assistant', content, at, jobId: `threed-failure-${task.id}` };
      if (!this.deps.conversations.appendMessageDurable(task.workspaceKey, task.convId, msg, { createTitle: title })) {
        throw new Error('失败通知写会话后回读未确认');
      }
      const delivered = this.deps.inbox?.enqueue(task.workspaceKey, {
        convId: task.convId, title, isNew: false, content, at, jobId: task.id, jobName: base, kind: 'threed', dedupKey: `threed-failure-${task.id}`,
      });
      if (delivered === false) throw new Error('实时失败通知未能落盘');
      return true;
    } catch (e) {
      const message = (e as Error).message;
      this.deps.store.update(task.id, { lastError: message });
      log.warn(`后台 3D 任务失败告知未完成（保留重试，${task.taskId}）：${message}`);
      return false;
    }
  }
}
