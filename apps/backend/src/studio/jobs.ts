import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { isDiskFull } from '../core/safe-store.js';
import { referenceArray, referenceUrl } from '../cleanup/reference-store.js';
import { JsonTaskStore } from '../core/task-store.js';
import { buildProviders, runEngineStudio } from '../core/engine-run.js';
import { studioCapabilities, studioEngineCapabilityMap } from './capabilities.js';
import type { ModelStore } from '../models/store.js';
import type { MediaStore } from '../media/store.js';

/**
 * 视频创作台·长任务后台化（第四期 4.3）：图文成片这类要跑几分钟的活儿，不再让浏览器守着 NDJSON 流干等——
 * 发起即回任务 id，引擎在后台真跑、进度落盘，前端轮询；关掉页面、刷新都不丢，回来接着看。
 * 图文成片和一键成片共用队列及工作区隔离规则。
 * 诚实边界：后端重启会打断在跑的任务——重启后恢复时把「还在跑」的标成 error（如实说明被打断，绝不假装还在跑）。
 */
export type StudioJobStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface StudioJob {
  id: string;
  requestId?: string;
  username: string;
  workspaceKey: string;
  profileDir: string; // 该用户+角色的专属目录名（媒体落盘归属·与导出各处同口径）
  kind: 'text-video' | 'oneclick';
  text: string; // text-video＝文章原文；oneclick＝''（素材在 srcPaths）
  title?: string;
  canvas?: { width: number; height: number; fit?: string };
  // —— oneclick 入参（text-video 为空）——
  srcPaths?: string[];
  durations?: number[];
  totalMs?: number;
  alignment?: unknown[];
  status: StudioJobStatus;
  canStop?: boolean;
  message?: string;
  stage?: string; // 实时进度（引擎 status 文本·如「正在为第 2/8 镜配图…」）
  error?: string;
  url?: string;
  bytes?: number;
  report?: unknown;
  exportReport?: unknown;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

const MAX_JOBS = 30; // 单用户保留任务数（超出淘汰最旧的已结束任务）
const MAX_TEXT = 100000; // 文章长度上限（防失控·正常讲稿远远够）

export class StudioJobsStore extends JsonTaskStore<StudioJob> {
  constructor(appDataRoot: string) {
    super(appDataRoot, 'studio-jobs.json', MAX_JOBS);
    // 重启恢复：上次还「在跑」的一律标成被打断（后端重启引擎子进程已死·绝不假装还在跑）
    this.recoverUnfinished({
      status: 'error', stage: '已中断', finishedAt: Date.now(), error: '服务重启，任务被打断了，请重新发起',
    });
  }

  protected isTaskUnfinished(j: StudioJob): boolean {
    return j.status === 'running';
  }

  /** 新的在前，兼容旧版顺序。 */
  list(username: string): StudioJob[] {
    return super.list(username).sort((a, b) => b.createdAt - a.createdAt);
  }

  protected collectFileUrls(job: Partial<StudioJob>, out: string[]): void {
    if (job.url !== undefined) out.push(referenceUrl(job.url, '创作台成片'));
    if (job.status !== 'running') return;
    // 一键成片入队前已经过媒体归属检查，目录末三段即用户、类别、文件名。
    for (const raw of referenceArray(job.srcPaths ?? [], '创作台素材')) {
      const parts = referenceUrl(raw, '创作台素材').split(/[\\/]/).slice(-3);
      if (parts.length !== 3 || parts.some((part) => !part)) throw new Error('创作台素材路径不完整，已停止清理');
      out.push('/api/media/' + parts.map(encodeURIComponent).join('/'));
    }
  }

  add(job: StudioJob): StudioJob | undefined {
    const d = this.load();
    // 回执可能丢失。先核对原单，再判断队列容量，满队列重连也不会触发淘汰。
    const prior = job.requestId && d.users[job.username]?.find(
      (j) => j.requestId === job.requestId && j.workspaceKey === job.workspaceKey,
    );
    if (prior) return prior;
    const slot = this.beginCreate(job.username, d);
    if (!slot) return;
    slot.list.unshift(job);
    this.save(slot.d);
    return job;
  }
}

/** 成片用的临时文件夹。建不出来要说清楚是磁盘满了，还是那个位置用不了。 */
function jobTmp(): string {
  try {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stjob-'));
  } catch (e) {
    throw new Error(isDiskFull(e) ? '磁盘满了，建不出临时文件夹。请腾出空间后重新发起'
      : `建不出临时文件夹（${(e as NodeJS.ErrnoException).code}）。请看看 ${os.tmpdir()} 还在不在、能不能写，再重新发起`);
  }
}

/** 只在用户明确停止时关闭。观看页面的关闭与后台作业的寿命相互独立。 */
class StudioRun extends EventEmitter {
  destroyed = false;
  saving = false;
  stage = '';
  updatedAt = Date.now();

  constructor(readonly job: StudioJob) { super(); }
  get username() { return this.job.username; }
  get workspaceKey() { return this.job.workspaceKey; }

  update(stage: string) {
    if (this.destroyed || stage === this.stage) return;
    this.stage = stage;
    this.updatedAt = Date.now();
  }

  stop() {
    if (this.destroyed || this.saving) return;
    this.update('正在停止…');
    this.destroyed = true;
    this.emit('close');
  }
}

/** 任务查询与轮询无需返回原稿、磁盘路径、工作区、完整时间线等输入。 */
export function studioJobView(job: StudioJob) {
  const { id, requestId, kind, title, status, stage, canStop, message, url, bytes, error, report, exportReport, createdAt, updatedAt, finishedAt } = job;
  return { id, requestId, kind, title, status, stage, canStop, message, url, bytes, error, report, exportReport, createdAt, updatedAt, finishedAt };
}

export class StudioJobsManager {
  private readonly inflight = new Map<string, StudioRun>();

  constructor(
    private store: StudioJobsStore,
    private modelStore: ModelStore,
    private media: MediaStore,
  ) {}

  private progress(job: StudioJob): StudioJob {
    const run = this.inflight.get(job.id);
    return job.status === 'running' && run && run.username === job.username && run.workspaceKey === job.workspaceKey
      ? { ...job, stage: run.stage || job.stage, updatedAt: run.updatedAt, canStop: !run.destroyed && !run.saving } : job;
  }

  list(username: string, workspaceKey = username): StudioJob[] {
    return this.store.list(username).filter((j) => (j.workspaceKey || j.username) === workspaceKey).map((j) => this.progress(j));
  }

  get(username: string, id: string, workspaceKey = username): StudioJob | undefined {
    const active = this.inflight.get(id);
    if (active) return active.username === username && active.workspaceKey === workspaceKey
      ? this.progress(active.job) : undefined;
    const job = this.store.get(username, id);
    return job && (job.workspaceKey || job.username) === workspaceKey ? this.progress(job) : undefined;
  }

  cancel(username: string, id: string, workspaceKey: string): StudioJob | undefined {
    const job = this.get(username, id, workspaceKey);
    if (!job || job.status !== 'running') return job;
    const run = this.inflight.get(id);
    if (run?.username === username && run.workspaceKey === workspaceKey) run.stop();
    return this.progress(job);
  }

  hasRunningOf(username: string): boolean {
    for (const run of this.inflight.values()) if (run.username === username) return true;
    return false;
  }

  runningCount(): number {
    return this.inflight.size;
  }

  /** 发起一个图文成片后台任务：立即落库返回 id，引擎在后台真跑（进度落盘·前端轮询）。 */
  startTextVideo(username: string, workspaceKey: string, profileDir: string, input: { requestId?: string; text: string; title?: string; canvas?: StudioJob['canvas'] }): StudioJob | { error: string } {
    const text = (input.text || '').trim();
    if (!text) return { error: '没有要成片的文字——请先把文章/讲稿贴进来' };
    if (text.length > MAX_TEXT) return { error: `文章太长了（超过 ${MAX_TEXT} 字），请分段后再试` };
    const job: StudioJob = {
      id: newId(), requestId: input.requestId, username, workspaceKey, profileDir, kind: 'text-video',
      text, title: input.title, canvas: input.canvas,
      status: 'running', stage: '排队准备中…',
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    return this.enqueue(job);
  }

  /** 发起一个一键成片后台任务（素材已落盘的 srcPaths·由路由把上传的媒体 URL 解析成路径后传入）。 */
  startOneclick(username: string, workspaceKey: string, profileDir: string, input: {
    requestId?: string; srcPaths: string[]; durations?: number[]; canvas?: StudioJob['canvas']; totalMs?: number; alignment?: unknown[];
  }): StudioJob | { error: string } {
    const srcPaths = (input.srcPaths || []).filter((p) => typeof p === 'string' && p.trim());
    if (!srcPaths.length) return { error: '没有可成片的素材' };
    for (const p of srcPaths) {
      if (!fs.existsSync(p)) return { error: '有素材文件找不到，无法一键成片' };
    }
    const job: StudioJob = {
      id: newId(), requestId: input.requestId, username, workspaceKey, profileDir, kind: 'oneclick',
      text: '', canvas: input.canvas,
      srcPaths, durations: (input.durations || []).map((d) => (Number.isFinite(Number(d)) && Number(d) > 0 ? Number(d) : 0)),
      totalMs: Number.isFinite(Number(input.totalMs)) && Number(input.totalMs) > 0 ? Number(input.totalMs) : undefined,
      alignment: Array.isArray(input.alignment) ? input.alignment : undefined,
      status: 'running', stage: '排队准备中…',
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    return this.enqueue(job);
  }

  private enqueue(job: StudioJob): StudioJob | { error: string } {
    try {
      const accepted = this.store.add(job);
      if (!accepted) return { error: '后台成片任务已满，请等已有任务完成并保存后再提交' };
      if (accepted !== job) {
        // 同号换稿不得返回另一份成片。空缺的可选字段在落盘时会被省略。
        const input = (j: StudioJob) => JSON.stringify([j.kind, j.text, j.title, j.canvas, j.srcPaths, j.durations, j.totalMs, j.alignment]);
        return input(accepted) === input(job) ? this.progress(accepted) : { error: '提交编号已用于其他内容，请刷新任务列表后重试' };
      }
    } catch (e) {
      return { error: isDiskFull(e) ? '磁盘空间不足，任务尚未开始' : '未能保存成片任务，请检查任务记录和目录权限后重试' };
    }
    void this.run(job);
    return job;
  }

  private async run(job: StudioJob): Promise<void> {
    if (this.inflight.has(job.id)) return;
    const run = new StudioRun(job);
    this.inflight.set(job.id, run);
    let tmp = '';
    const failMsg = job.kind === 'oneclick' ? '一键成片失败，请稍后重试' : '图文成片失败，请稍后重试';
    try {
      tmp = jobTmp();
      const outPath = path.join(tmp, 'out.mp4');
      const payload: Record<string, unknown> = { outPath };
      let subcmd: 'studio-textvideo' | 'studio-oneclick';
      if (job.kind === 'oneclick') {
        subcmd = 'studio-oneclick';
        payload.srcPaths = job.srcPaths;
        payload.durations = job.durations || [];
        payload.capabilities = studioEngineCapabilityMap(studioCapabilities(this.modelStore, job.workspaceKey));
        payload.providers = buildProviders(this.modelStore, job.workspaceKey);
        const voiceGen = this.modelStore.resolveRole(job.workspaceKey, 'voice');
        const musicGen = this.modelStore.resolveRole(job.workspaceKey, 'music');
        const imageGen = this.modelStore.resolveRole(job.workspaceKey, 'image');
        if (voiceGen) payload.voiceGen = voiceGen;
        if (musicGen) payload.musicGen = musicGen;
        if (imageGen) payload.imageGen = imageGen;
        if (job.canvas) payload.canvas = job.canvas;
        if (job.totalMs) payload.totalMs = job.totalMs;
        if (job.alignment) payload.alignment = job.alignment;
      } else {
        subcmd = 'studio-textvideo';
        payload.text = job.text;
        const imageGen = this.modelStore.resolveRole(job.workspaceKey, 'image');
        const voiceGen = this.modelStore.resolveRole(job.workspaceKey, 'voice');
        if (imageGen) payload.imageGen = imageGen;
        if (voiceGen) payload.voiceGen = voiceGen;
        if (job.title) payload.title = job.title;
        if (job.canvas) payload.canvas = job.canvas;
      }
      const out = await runEngineStudio(subcmd, payload, {
        fairKey: job.username, client: run, background: true, tempDir: tmp,
        timeoutMs: 3600000, // 一小时没有新进展才停止，不限制已在编码的总时长。
        // 进度只在内存更新。开始、失败、停止和交付才需要重写整个任务文件。
        onStatus: (stage) => run.update(stage),
      });
      if (run.destroyed) return;
      if (!out.data) {
        this.store.patch(job.username, job.id, { status: 'error', stage: '未完成', error: out.error || failMsg, finishedAt: Date.now() });
        return;
      }
      const data = out.data as { outPath?: string; report?: unknown; exportReport?: unknown };
      const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
      if (!fs.existsSync(finalPath)) {
        this.store.patch(job.username, job.id, { status: 'error', stage: '未完成', error: '导出已完成但没找到成片文件', finishedAt: Date.now() });
        return;
      }
      // 文件已进入原子保存时让它完成，避免「已停止」后仍收到成品。
      run.saving = true;
      run.update('正在保存成片…');
      const saved = await this.media.saveStream(job.profileDir, fs.createReadStream(finalPath), {
        name: job.kind === 'oneclick' ? 'oneclick.mp4' : 'text-video.mp4',
        mime: 'video/mp4',
      });
      this.store.patch(job.username, job.id, {
        status: 'done', url: saved.url, bytes: saved.bytes, report: data.report,
        ...(data.exportReport !== undefined ? { exportReport: data.exportReport } : {}),
        stage: '已完成', finishedAt: Date.now(),
      });
    } catch (e) {
      if (!run.destroyed) this.store.patch(job.username, job.id, { status: 'error', stage: '未完成', error: (e as Error)?.message || failMsg, finishedAt: Date.now() });
    } finally {
      if (run.destroyed) this.store.patch(job.username, job.id, {
        status: 'cancelled', stage: '已停止', finishedAt: Date.now(), error: undefined,
      });
      this.inflight.delete(job.id);
      if (tmp) try {
        await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      } catch {
        /* 退出时系统临时文件可能已被清理。 */
      }
    }
  }
}
