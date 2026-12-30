import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { isDiskFull } from '../core/safe-store.js';
import { hasRunningTaskOf, JsonTaskStore } from '../core/task-store.js';
import { buildProviders, runEngineStudio } from '../core/engine-run.js';
import { studioCapabilities, studioEngineCapabilityMap } from './capabilities.js';
import type { ModelStore } from '../models/store.js';
import type { MediaStore } from '../media/store.js';

/**
 * 视频创作台·长任务后台化（第四期 4.3）：图文成片这类要跑几分钟的活儿，不再让浏览器守着 NDJSON 流干等——
 * 发起即回任务 id，引擎在后台真跑、进度落盘，前端轮询；关掉页面、刷新都不丢，回来接着看。
 * v1 范围：图文成片（text-video·纯服务端生成，无需上传素材）；一键成片素材量大走另一条，分期再接。
 * 诚实边界：后端重启会打断在跑的任务——重启后恢复时把「还在跑」的标成 error（如实说明被打断，绝不假装还在跑）。
 */
export type StudioJobStatus = 'running' | 'done' | 'error';

export interface StudioJob {
  id: string;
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
    for (const j of this.unfinished()) this.patch(j.username, j.id, { status: 'error', error: '服务重启，任务被打断了，请重新发起' });
  }

  protected isTaskUnfinished(j: StudioJob): boolean {
    return j.status === 'running';
  }

  /** 新的在前。盘上是按先后追加的。 */
  list(username: string): StudioJob[] {
    return super.list(username).sort((a, b) => b.createdAt - a.createdAt);
  }

  add(job: StudioJob): void {
    const d = this.load();
    const jobs = (d.users[job.username] ||= []);
    jobs.push(job);
    // 淘汰：只保留最近 MAX_JOBS 条（优先淘汰已结束的旧任务）
    if (jobs.length > MAX_JOBS) {
      jobs.sort((a, b) => b.createdAt - a.createdAt);
      const running = jobs.filter((j) => j.status === 'running');
      const finished = jobs.filter((j) => j.status !== 'running');
      d.users[job.username] = [...running, ...finished].slice(0, MAX_JOBS);
    }
    this.save(d);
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

export class StudioJobsManager {
  private inflight = new Set<string>();

  constructor(
    private store: StudioJobsStore,
    private modelStore: ModelStore,
    private media: MediaStore,
  ) {}

  list(username: string): StudioJob[] {
    return this.store.list(username);
  }

  get(username: string, id: string): StudioJob | undefined {
    return this.store.get(username, id);
  }

  /** 账号改名前要问：TA 名下还有没有在跑的（见 core/task-store 的 runningTasksReason）。 */
  hasRunningOf(username: string): boolean {
    return hasRunningTaskOf(this.store, this.inflight, username);
  }
  /** 全部用户加起来，现在有几个在跑（/api/health 的 background）。 */
  runningCount(): number {
    return this.inflight.size;
  }

  /** 发起一个图文成片后台任务：立即落库返回 id，引擎在后台真跑（进度落盘·前端轮询）。 */
  startTextVideo(username: string, workspaceKey: string, profileDir: string, input: { text: string; title?: string; canvas?: StudioJob['canvas'] }): StudioJob | { error: string } {
    const text = (input.text || '').trim();
    if (!text) return { error: '没有要成片的文字——请先把文章/讲稿贴进来' };
    if (text.length > MAX_TEXT) return { error: `文章太长了（超过 ${MAX_TEXT} 字），请分段后再试` };
    const job: StudioJob = {
      id: newId(), username, workspaceKey, profileDir, kind: 'text-video',
      text, title: input.title, canvas: input.canvas,
      status: 'running', stage: '排队准备中…',
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    this.store.add(job);
    void this.run(job);
    return job;
  }

  /** 发起一个一键成片后台任务（素材已落盘的 srcPaths·由路由把上传的媒体 URL 解析成路径后传入）。 */
  startOneclick(username: string, workspaceKey: string, profileDir: string, input: {
    srcPaths: string[]; durations?: number[]; canvas?: StudioJob['canvas']; totalMs?: number; alignment?: unknown[];
  }): StudioJob | { error: string } {
    const srcPaths = (input.srcPaths || []).filter((p) => typeof p === 'string' && p.trim());
    if (!srcPaths.length) return { error: '没有可成片的素材' };
    for (const p of srcPaths) {
      if (!fs.existsSync(p)) return { error: '有素材文件找不到，无法一键成片' };
    }
    const job: StudioJob = {
      id: newId(), username, workspaceKey, profileDir, kind: 'oneclick',
      text: '', canvas: input.canvas,
      srcPaths, durations: (input.durations || []).map((d) => (Number.isFinite(Number(d)) && Number(d) > 0 ? Number(d) : 0)),
      totalMs: Number.isFinite(Number(input.totalMs)) && Number(input.totalMs) > 0 ? Number(input.totalMs) : undefined,
      alignment: Array.isArray(input.alignment) ? input.alignment : undefined,
      status: 'running', stage: '排队准备中…',
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    this.store.add(job);
    void this.run(job);
    return job;
  }

  private async run(job: StudioJob): Promise<void> {
    if (this.inflight.has(job.id)) return;
    this.inflight.add(job.id);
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
        fairKey: job.username,
        timeoutMs: 3600000, // 逐镜/逐镜配图+配音可能较久·给足 1 小时
        onStatus: (t) => this.store.patch(job.username, job.id, { stage: t }),
      });
      if (!out.data) {
        this.store.patch(job.username, job.id, { status: 'error', error: out.error || failMsg, finishedAt: Date.now() });
        return;
      }
      const data = out.data as { outPath?: string; report?: unknown; exportReport?: unknown };
      const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
      if (!fs.existsSync(finalPath)) {
        this.store.patch(job.username, job.id, { status: 'error', error: '导出已完成但没找到成片文件', finishedAt: Date.now() });
        return;
      }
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
      this.store.patch(job.username, job.id, { status: 'error', error: (e as Error).message || failMsg, finishedAt: Date.now() });
    } finally {
      this.inflight.delete(job.id);
      if (tmp) try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* 已删/不存在，忽略 */
      }
    }
  }
}
