import path from 'node:path';
import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { writeJsonAtomic } from '../core/safe-store.js';
import { readJsonStrict } from '../storage/revision-store.js';
import { readRunSteps, removeRunSteps, type RunStep } from './run-steps.js'; // 过程回看（2026-09-15）：过程日志跟着运行记录一起清、按工作区只读回看

/**
 * 定时任务存储（05 篇模块 8 / 权限 jobs）：让 AI 按计划自动干活（如"每天早八点总结群消息发我"）。
 * 按用户隔离、落盘到应用数据根（角色体系落地后再迁到各角色目录，与 memory/conversations 同思路）。
 *
 * 本文件只管**持久化与增删改查 + 运行历史归档**；触发计划的解析与执行（按用户时区、调引擎跑一轮）由
 * 调度器单独负责（见 jobs/scheduler）。时区正确是硬要求（08 篇第 44 条）。
 */
/**
 * 运行状态（T142 扩两态·都不是"失败"、也都不冒充"成功"）：
 *  · 'incomplete'＝到点跑了、但只回了一句反问、没出成品——诚实收口：不计失败，也绝不记成成功；
 *  · 'expired'＝这一跳迟到太久没补跑（下一跳照常跑，用户也可在面板点「立即运行」当场补）。
 */
export type JobStatus = 'ok' | 'error' | 'running' | 'incomplete' | 'expired';

/** 一次运行的归档记录（产出按任务留存，可查看/批注/删除）。 */
export interface JobRun {
  at: number; // 运行时刻（毫秒时间戳，UTC 存储、按用户时区展示）
  status: JobStatus;
  summary?: string; // 产出摘要（如生成的报告标题/前若干字）
  error?: string; // 失败原因（人话）
  note?: string; // 用户批注
  /** RWR-D06 尝试 id：手动「立即运行」异步返回后，前端按它认领这一跳的最终结果。 */
  attemptId?: string;
  /** 这一跳**本应**触发的时刻（补跑时与 at 不同）——面板据它说清「本应 HH:MM 触发·延迟 N」。 */
  dueAt?: number;
}

export interface Job {
  id: string;
  name: string;
  /** 触发计划：cron 表达式（5 段，按**用户时区**解释）。空＝仅手动"立即运行"。 */
  schedule: string;
  /** 要做的事：给 AI 的指令/提示（自然语言）。 */
  prompt: string;
  /** 产出去向：`当前对话窗口`（回投发起对话）/`新建对话窗口`（另开新对话）/渠道名（`个人微信`等）/空＝按发起处默认。 */
  output?: string;
  /** 【产出去向·回对话】任务发起时所在对话的 id：产出去向＝当前对话窗口时，到点把结果回投到这条对话。 */
  originConvId?: string;
  /** 发起对话所属角色的工作区键：结果回投／新建对话都用它定位会话空间（与 ConversationStore 同口径）。 */
  originWorkspaceKey?: string;
  /** 发起用户的媒体目录名：把定时产出的图落盘成同源 URL 时用（默认角色＝用户名）。 */
  originProfileDir?: string;
  /** 是否"无 AI 纯脚本"模式（v1 预留字段，默认 false＝走 AI）。 */
  scriptOnly?: boolean;
  /** 暂停/恢复：false＝暂停、不自动触发（仍可手动立即运行）。 */
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** 上次运行的状态/错误/时刻。 */
  lastRun?: JobRun;
  /** 下次运行时刻（毫秒时间戳；由调度器据 schedule + 用户时区算出并回写）。 */
  nextRun?: number;
  /** 篇18 §2.2 一次性任务：到这个时刻（毫秒）触发**一次**，跑完自动停用。设了它即为一次性，与 cron 的 schedule 二选一。 */
  runAt?: number;
  /**
   * 【排期中／已完成】完成时刻（毫秒）：一次性任务到点跑完、或「待办」被勾掉即置此值 → 面板归入「已完成」。
   * 周期任务（cron）不置此值、常驻「排期中」（它会一直按计划跑，本就没有"完成"一说）。
   */
  completedAt?: number;
  /**
   * 手动任务（＝并入「定时任务」的「待办」；用户 2026-07-02「代办价值很小，并入定时任务·当分批的定时任务放排期中，做完归已完成」）：
   * 无计划(schedule 空)、无触发时刻(runAt 空)，靠用户在面板勾「完成」或 AI 用 manage_todo 收尾。只在「排期中」栏露出、
   * 供 AI 每轮注入提醒（renderTodoBlock 只认它）。与「schedule 空但可手动『立即运行』的定时任务」区分：那种是正经任务、
   * 这种是纯待办清单项。合并自旧 TodoStore（05 篇模块 8 / 06 篇 §四·从此一份清单一处逻辑）。
   */
  manual?: boolean;
  runCount: number;
  /** 运行历史（最近在前，超上限淘汰最旧）。 */
  history: JobRun[];
}

interface JobsFile {
  users: Record<string, Job[]>;
  /**
   * ★T142 删任务留归档：删掉的任务（连同运行历史）搬到这里——**绝不连历史一起抹掉**，面板「已删除」里可查、可彻底清。
   * 与 users 分开存：不占 MAX_JOBS 名额、不进 list/allJobs，故调度器一眼都不会再看它（删了就是不跑了）。
   */
  archived?: Record<string, Job[]>;
  /**
   * ★T142 补跑账本**起账点**（首次运行本版本时写入）：早于它的 nextRun 属「升级前的历史陈账」，只前移、不追溯——
   * 否则升级当天会把几个月前的老账一次性判成欠账，炸出一堆过期回投打扰用户。起账点之后的欠账才走完整账本。
   */
  ledgerSince?: number;
}

const MAX_JOBS = 100; // 单用户任务数上限
const MAX_ARCHIVED = 200; // 单工作区已删除任务的归档上限（超出淘汰最旧——台账可查，不无限涨）
const MAX_HISTORY = 50; // 单任务运行历史上限（超出淘汰最旧）
const MAX_NAME = 80;
const MAX_PROMPT = 4000;
const MAX_OUTPUT = 400;
const MAX_TODO_TEXT = 200; // 手动任务（待办）正文上限（并自旧 TodoStore；比任务名 80 宽，容得下一句待办）
const MAX_TODO_INJECT = 40; // 每轮最多注入的「未完成手动任务（待办）」条数（护上下文；正常远小于此）


export interface JobInput {
  name?: unknown;
  schedule?: unknown;
  prompt?: unknown;
  output?: unknown;
  scriptOnly?: unknown;
  enabled?: unknown;
  runAt?: unknown;
  /** 【产出去向·回对话】发起对话 id / 工作区键 / 媒体目录名：对话内建任务时由后端据上下文写入（面板手建时后端补工作区键+目录名）。 */
  originConvId?: unknown;
  originWorkspaceKey?: unknown;
  originProfileDir?: unknown;
}

/**
 * ★T142 登记查重的**归一化尺**（后端与引擎 tools.py 的 _norm_job_text 同一把尺·两侧测试逐条对齐）：
 * 去掉所有空白、转小写、剥掉引号与常见标点——「每日 早报」与「每日早报」是同一件事，
 * 但「每天8点写周报」与「每天8点写周报并抄送张总」归一后**仍不相等**＝两件事，绝不互相吞掉（铁律 0）。
 */
export function normalizeJobText(s: unknown): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[「」『』“”"'‘’（）()【】[\]，,。.、!！?？:：;；~～·\-_]/g, '');
}

/**
 * ★T142 查重回执的**唯一一句话**（面板路由 / 网页对话 / 外部通道三条建任务路径共用·同一逻辑只留一处）：
 * 撞上已有的同一件事时如实说「已有…没有重复登记」，绝不让「已登记」那句谎话独自留在用户屏幕上。
 */
export function duplicateJobNotice(dup: Job): string {
  return `已有同样任务「${dup.name}」（去向：${dup.output || '当前对话窗口'}${dup.enabled === false ? '·已暂停' : ''}），没有重复登记`;
}

export class JobsStore {
  private readonly file: string;
  private ledgerSinceCache?: number; // 起账点写一次即定，缓存省掉每跳一次读盘
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'jobs.json');
  }

  private load(): JobsFile {
    // 仅真正 ENOENT 可回空库；损坏或读取失败必须上抛，绝不能让 ledger/nextRun 写回覆盖事故现场。
    return readJsonStrict<JobsFile>(this.file, { users: {} });
  }

  /** 调度器启动预检：只读不写，失败时不得恢复 attempt、写 ledger/nextRun 或安装 timer。 */
  assertReadable(): void {
    this.load();
  }

  private save(d: JobsFile): void {
    try {
      writeJsonAtomic(this.file, d);
    } catch (e) {
      this.pendingJobDrops.length = 0; // 没落上库＝归档淘汰并没有真生效：排队要清的过程目录一个都不许动
      throw e;
    }
    // 先落库再清：归档超上限被淘汰的任务，它的过程日志目录跟着清（不留孤儿文件）。
    for (const x of this.pendingJobDrops.splice(0)) removeRunSteps(this.dataRoot(), x.username, x.id);
  }
  /** 归档淘汰后排队待清的过程目录（archive() 只登记，save() 落库成功后才真删）。 */
  private pendingJobDrops: Array<{ username: string; id: string }> = [];

  /** 列出该用户的全部任务（最近创建在前）。 */
  list(username: string): Job[] {
    return this.load().users[username] || [];
  }

  /** 调度器用：拉平所有用户的任务（含 username），由调度器自行筛 enabled + 是否到点。 */
  allJobs(): { username: string; job: Job }[] {
    const d = this.load();
    const out: { username: string; job: Job }[] = [];
    for (const [username, jlist] of Object.entries(d.users)) {
      for (const job of jlist) out.push({ username, job });
    }
    return out;
  }

  get(username: string, id: string): Job | undefined {
    return (this.load().users[username] || []).find((j) => j.id === id);
  }

  /**
   * ★T142 补跑账本起账点（幂等·首次调用即写盘并缓存）：早于它的 nextRun 属升级前的历史陈账，只前移不追溯。
   */
  ledgerSince(): number {
    if (this.ledgerSinceCache) return this.ledgerSinceCache;
    const d = this.load();
    if (!d.ledgerSince) {
      d.ledgerSince = Date.now();
      this.save(d);
    }
    this.ledgerSinceCache = d.ledgerSince;
    return d.ledgerSince;
  }

  /**
   * ★T142 登记查重：找同工作区的「同一件事」。**只认严格相等**——同计划（或同为一次性且触发时刻相差 ≤60 秒）
   * 且（归一后同名 **或** 归一后同指令）。绝不用"子串互含"拦人：「写周报」与「写周报并抄送张总」是两件事，
   * 拦掉就是把"本来能做到的事"换成做不到（铁律 0）——互含只走 findSimilar 提示一句、照常创建。
   * 判重池刻意排除：manual 待办（自有幂等）、已完成的一次性（跑完的绝不挡住新建）、归档件（删了的不算数）。
   */
  findDuplicate(username: string, input: JobInput): Job | undefined {
    const name = normalizeJobText(clampStr(input.name, MAX_NAME));
    const prompt = normalizeJobText(clampStr(input.prompt, MAX_PROMPT));
    if (!name || !prompt) return undefined;
    const sched = clampStr(input.schedule, 120).trim();
    const runAt = typeof input.runAt === 'number' ? input.runAt : undefined;
    return (this.load().users[username] || []).find((j) => {
      if (j.manual || j.completedAt) return false;
      if ((j.schedule || '').trim() !== sched) return false;
      if (!sched) {
        // 两条都是一次性：触发时刻要几乎同一刻才算同一件事（今晚 8 点 vs 明晚 8 点是两回事）
        if (!!j.runAt !== !!runAt) return false;
        if (j.runAt && runAt && Math.abs(j.runAt - runAt) > 60_000) return false;
      }
      return normalizeJobText(j.name) === name || normalizeJobText(j.prompt) === prompt;
    });
  }

  /** ★T142「相近但不同」的任务（一方指令包含另一方）——**只用来提示一句，绝不拦创建**。 */
  findSimilar(username: string, input: JobInput): Job | undefined {
    const prompt = normalizeJobText(clampStr(input.prompt, MAX_PROMPT));
    if (prompt.length < 8) return undefined;
    const sched = clampStr(input.schedule, 120).trim();
    return (this.load().users[username] || []).find((j) => {
      if (j.manual || j.completedAt) return false;
      if ((j.schedule || '').trim() !== sched) return false;
      const p = normalizeJobText(j.prompt);
      return p !== prompt && p.length >= 8 && (p.includes(prompt) || prompt.includes(p));
    });
  }

  /**
   * ★T142 下发给引擎的**已有任务简表**（让 create_scheduled_task 的回执当场说真话「已有同样任务」，
   * 而不是每次都谎称"已登记"）：只给名/计划/去向/一次性时刻，指令仅在不长时随带（供同一把尺判重）；
   * 绝不带身份信息。上限 50 条。
   */
  briefFor(username: string): Array<{ name: string; schedule: string; output: string; runAt?: number; prompt?: string }> {
    return (this.load().users[username] || [])
      .filter((j) => !j.manual && !j.completedAt)
      .slice(0, 50)
      .map((j) => ({
        name: j.name,
        schedule: j.schedule || '',
        output: j.output || '当前对话窗口',
        runAt: j.runAt,
        prompt: (j.prompt || '').length <= 200 ? j.prompt : undefined,
      }));
  }

  /** 列出该工作区已删除任务的归档（新删的在前）。 */
  listArchived(username: string): Job[] {
    return (this.load().archived?.[username] || []).slice();
  }

  /** 彻底清掉一条归档（用户明确说要清才调）。 */
  purgeArchived(username: string, id: string): boolean {
    const d = this.load();
    const list = d.archived?.[username];
    if (!list) return false;
    const i = list.findIndex((j) => j.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
    this.pendingJobDrops.push({ username, id }); // 过程日志目录一并清（save 落库成功后才真删）
    this.save(d);
    return true;
  }

  /** 把一条任务搬进归档子树（删除＝归档·绝不丢数据）。调用方保证已从 users 里摘出来。 */
  private archive(d: JobsFile, username: string, job: Job): void {
    const arc = ((d.archived ||= {})[username] ||= []);
    arc.unshift({ ...job, updatedAt: Date.now() });
    // 超上限淘汰最旧：被淘汰任务的过程日志目录登记待清，save() 落库成功后才真删
    for (const gone of arc.splice(MAX_ARCHIVED)) this.pendingJobDrops.push({ username, id: gone.id });
  }

  /**
   * 新建任务。name + prompt 必填；返回新任务（失败返回 null）。
   * ★T142 登记查重：同工作区已有"同一件事"（同计划 + 同名或同指令）→ **不重复登记**，原样返回既有那条（幂等）。
   *   opts.force＝用户明确说"确实再加一条" → 照建不误（永远留着强制路径，能力一分不减）。
   */
  create(username: string, input: JobInput, opts?: { force?: boolean }): Job | null {
    if (!username) return null;
    const name = clampStr(input.name, MAX_NAME);
    const prompt = clampStr(input.prompt, MAX_PROMPT);
    if (!name || !prompt) return null;
    if (!opts?.force) {
      const dup = this.findDuplicate(username, input);
      if (dup) return dup; // 同一件事已登记过 → 返回既有那条（调用方用 findDuplicate 自行决定要不要提示）
    }
    const d = this.load();
    const list = (d.users[username] ||= []);
    if (list.length >= MAX_JOBS) return null;
    const now = Date.now();
    // 一次性触发时刻（§2.2）：必须落在 [现在-1分钟, 一年内]，否则忽略（防乱值/过期太久）。
    const rawRunAt = typeof input.runAt === 'number' ? input.runAt : undefined;
    const runAt = rawRunAt && rawRunAt > now - 60_000 && rawRunAt < now + 366 * 24 * 3600_000 ? Math.round(rawRunAt) : undefined;
    const job: Job = {
      id: newId(),
      name,
      schedule: clampStr(input.schedule, 120),
      prompt,
      output: clampStr(input.output, MAX_OUTPUT) || undefined,
      originConvId: clampStr(input.originConvId, 200) || undefined,
      originWorkspaceKey: clampStr(input.originWorkspaceKey, 200) || undefined,
      originProfileDir: clampStr(input.originProfileDir, 200) || undefined,
      scriptOnly: !!input.scriptOnly,
      enabled: input.enabled === undefined ? true : !!input.enabled,
      createdAt: now,
      updatedAt: now,
      runAt,
      runCount: 0,
      history: [],
    };
    list.unshift(job);
    this.save(d);
    return job;
  }

  /**
   * ★T142 建任务 + 顺带回报「撞没撞上已有的同一件事」：三条建任务路径（面板路由 / 网页对话 / 外部通道）
   * 共用这一处，免得各写一遍查重、各漏一截。existing 命中＝**没有新建**、job 就是既有那条；
   * similar＝只是相近（一方指令包含另一方）→ **照常新建**、只提示一句。
   */
  createDeduped(username: string, input: JobInput, opts?: { force?: boolean }): { job: Job | null; existing?: Job; similar?: Job } {
    const existing = opts?.force ? undefined : this.findDuplicate(username, input);
    const similar = existing ? undefined : this.findSimilar(username, input); // 先于 create 取，免得撞上刚建的这条
    return { job: this.create(username, input, opts), existing, similar };
  }

  /** 编辑任务（部分字段）。返回更新后的任务（未找到返回 null）。 */
  update(username: string, id: string, patch: JobInput): Job | null {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return null;
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) job.name = n;
    }
    if (patch.prompt !== undefined) {
      const p = clampStr(patch.prompt, MAX_PROMPT);
      if (p) job.prompt = p;
    }
    if (patch.schedule !== undefined) job.schedule = clampStr(patch.schedule, 120);
    if (patch.output !== undefined) job.output = clampStr(patch.output, MAX_OUTPUT) || undefined;
    if (patch.scriptOnly !== undefined) job.scriptOnly = !!patch.scriptOnly;
    if (patch.enabled !== undefined) job.enabled = !!patch.enabled;
    job.updatedAt = Date.now();
    this.save(d);
    return job;
  }

  /** 暂停/恢复。返回更新后的任务。 */
  setEnabled(username: string, id: string, enabled: boolean): Job | null {
    return this.update(username, id, { enabled });
  }

  /**
   * 删除任务 ＝ **移入归档**（★T142·绝不连历史一起抹掉）：连同 history 一并搬进 archived 子树，
   * 面板「已删除」里可查全部运行记录、也可彻底清。归档不占 MAX_JOBS 名额、不进 list/allJobs（删了就是不跑了）。
   */
  remove(username: string, id: string): boolean {
    const d = this.load();
    const list = d.users[username];
    if (!list) return false;
    const i = list.findIndex((j) => j.id === id);
    if (i < 0) return false;
    const [job] = list.splice(i, 1);
    this.archive(d, username, job);
    this.save(d);
    return true;
  }

  /** 回写下次运行时刻（调度器算出后调用）。 */
  setNextRun(username: string, id: string, nextRun: number | undefined): void {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return;
    job.nextRun = nextRun;
    this.save(d);
  }

  /**
   * 标记任务「已完成」（置 completedAt → 面板归入「已完成」栏）：一次性任务到点跑完、或「待办」被勾掉时调用。
   * at 省略＝此刻。已完成的再调也无妨（幂等更新时刻）。周期任务不该调它（它没有"完成"一说、常驻排期中）。
   */
  setCompleted(username: string, id: string, at?: number): boolean {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return false;
    job.completedAt = at || Date.now();
    job.updatedAt = Date.now();
    this.save(d);
    return true;
  }

  // ============ 手动任务（待办）：合并自旧 TodoStore（用户 2026-07-02「代办价值很小，并入定时任务」）============
  // 一条手动任务＝无计划(schedule 空)、无触发时刻(runAt 空)、manual=true 的 Job：只在面板「排期中」露出、
  //   每轮由 renderTodoBlock 注入提醒 AI；用户勾「完成」或 AI manage_todo 收尾 → 置 completedAt 归「已完成」。
  //   与既有定时任务共用同一份存储/隔离/上限，从此「一份清单一处逻辑」（同一逻辑只留一处）。dedup/子串匹配/渲染语义原样照搬 TodoStore。

  /** 只取该工作区**未完成的手动任务**（新→旧）。 */
  private openManual(username: string): Job[] {
    return (this.load().users[username] || [])
      .filter((j) => j.manual && !j.completedAt)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  /**
   * 新增一条手动任务（待办）。同工作区**已有同文本的未完成手动任务**则不重复加（返回既有那条，幂等）。
   * 到总上限时优先淘汰最旧的「已完成」手动任务（绝不动定时任务/未完成待办）；实在没有可淘汰的才拒绝。
   * 空文本/空 key → null（绝不抛）。
   */
  addManualTask(username: string, text: string): Job | null {
    try {
      const t = (typeof text === 'string' ? text : '').trim().slice(0, MAX_TODO_TEXT);
      if (!username || !t) return null;
      const d = this.load();
      const list = (d.users[username] ||= []);
      const existing = list.find((j) => j.manual && !j.completedAt && j.name === t);
      if (existing) return existing;
      if (list.length >= MAX_JOBS) {
        let idx = -1;
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].manual && list[i].completedAt) {
            idx = i;
            break;
          }
        }
        if (idx < 0) return null; // 满且无已完成手动任务可淘汰 → 拒绝（绝不挤掉定时任务）
        list.splice(idx, 1);
      }
      const now = Date.now();
      const job: Job = {
        id: newId(),
        name: t,
        schedule: '',
        prompt: t, // 手动任务：名＝要做的事＝待办正文（一处即够；真被「立即运行」时也拿它当指令）
        manual: true,
        enabled: true,
        createdAt: now,
        updatedAt: now,
        runCount: 0,
        history: [],
      };
      list.unshift(job);
      this.save(d);
      return job;
    } catch {
      return null;
    }
  }

  /**
   * 标记某条手动任务「完成」：按 id 精确、或按文本子串匹配一条**未完成**手动任务（最近优先）→ 置 completedAt（归「已完成」）。
   * 命中返回 true；无匹配 false（绝不误改定时任务或别条、绝不抛）。
   */
  completeManualTask(username: string, query: string): boolean {
    try {
      const q = (typeof query === 'string' ? query : '').trim();
      if (!username || !q) return false;
      const lc = q.toLowerCase();
      const open = this.openManual(username);
      const hit = open.find((j) => j.id === q) || open.find((j) => j.name.toLowerCase().includes(lc));
      if (!hit) return false;
      return this.setCompleted(username, hit.id);
    } catch {
      return false;
    }
  }

  /**
   * 删除某条手动任务：按 id 精确、或按文本子串匹配（未完成优先、其次已完成；均最近优先）。
   * 命中返回 true；无匹配 false（**只删 manual 手动任务**，绝不误删定时任务、绝不抛）。
   */
  removeManualTask(username: string, query: string): boolean {
    try {
      const q = (typeof query === 'string' ? query : '').trim();
      if (!username || !q) return false;
      const lc = q.toLowerCase();
      const d = this.load();
      const list = d.users[username] || [];
      const pick = (openOnly: boolean): number => {
        let best = -1;
        let bestAt = -1;
        for (let i = 0; i < list.length; i++) {
          const j = list[i];
          if (!j.manual) continue;
          if (openOnly && j.completedAt) continue;
          if ((j.id === q || j.name.toLowerCase().includes(lc)) && (j.createdAt || 0) > bestAt) {
            best = i;
            bestAt = j.createdAt || 0;
          }
        }
        return best;
      };
      let idx = pick(true);
      if (idx < 0) idx = pick(false);
      if (idx < 0) return false;
      // 与 remove 同链（改一处先摸全链）：删待办也**移入归档**，绝不硬删丢数据。
      const [job] = list.splice(idx, 1);
      this.archive(d, username, job);
      this.save(d);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 把该工作区**未完成的手动任务（待办）**渲染成一小段轮前注入块，让 AI 时刻替用户记着这份清单。
   * 无未完成手动任务 → 空串（零注入、零回归）。有上限（MAX_TODO_INJECT），护上下文。绝不抛。
   * 合并自旧 TodoStore.renderBlock：文案/格式一字不改，只把数据源换成 manual Job。
   */
  renderTodoBlock(username: string): string {
    try {
      const open = this.openManual(username).slice(0, MAX_TODO_INJECT);
      if (!open.length) return '';
      const fmt = (t: number) => {
        const dt = new Date(t || 0);
        if (isNaN(dt.getTime()) || !t) return '';
        const p = (n: number) => String(n).padStart(2, '0');
        return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
      };
      const lines = open.map((j) => {
        const date = fmt(j.createdAt);
        return `· ${j.name}${date ? `（记于 ${date}）` : ''}`;
      });
      return (
        '〖用户当前的未完成待办（你替他记着的清单；他问起、或与当前话题相关时可主动提醒并帮着推进，' +
        '别无端反复念叨；做完某条时用 manage_todo 勾掉它）〗\n' +
        lines.join('\n')
      );
    } catch {
      return '';
    }
  }

  /** 归档一次运行：写 lastRun + 累加次数 + 入历史（超上限淘汰最旧）。 */
  recordRun(username: string, id: string, run: JobRun): void {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return;
    const entry: JobRun = {
      at: run.at || Date.now(),
      status: run.status,
      summary: run.summary ? String(run.summary).slice(0, 500) : undefined,
      error: run.error ? String(run.error).slice(0, 500) : undefined,
      attemptId: run.attemptId,
      dueAt: run.dueAt, // ★T142 补跑账本：本应几点触发（与 at 不同即为补跑），面板据它标「本应 HH:MM·延迟 N」
    };
    job.lastRun = entry;
    job.runCount = (job.runCount || 0) + 1;
    job.history.unshift(entry);
    const evicted = job.history.splice(MAX_HISTORY);
    job.updatedAt = Date.now();
    this.save(d);
    this.dropRunSteps(username, id, evicted); // 被淘汰的那几跳，过程日志一并清（先落库再清：绝不出现「记录还在、过程没了」）
  }

  /**
   * ★T141：往运行历史**补记一条笔记**（不计一次运行）——补发队列把旧份折叠/归档时，让用户在该任务的运行记录里
   * 看得见「这份产出被折叠/归档了、回『补发』可取回全文」。刻意**不动 runCount / lastRun**：那两个是
   * 「真跑了几次、上次成败」的权威口径，被一条笔记顶掉就等于谎报（诚实收口）。
   */
  noteRun(username: string, id: string, run: JobRun): void {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return;
    job.history.unshift({
      at: run.at || Date.now(),
      status: run.status,
      summary: run.summary ? String(run.summary).slice(0, 500) : undefined,
      note: run.note ? clampStr(run.note, 500) : undefined,
      attemptId: run.attemptId, // ★T142「已在运行·已排队」这类笔记也带 attemptId，前端能对上是哪一次
    });
    const evicted = job.history.splice(MAX_HISTORY);
    job.updatedAt = Date.now();
    this.save(d);
    this.dropRunSteps(username, id, evicted);
  }

  /** 给某次运行加批注（按运行时刻 at 定位）。 */
  annotateRun(username: string, id: string, runAt: number, note: string): boolean {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return false;
    const run = job.history.find((h) => h.at === runAt);
    if (!run) return false;
    run.note = clampStr(note, 500);
    this.save(d);
    return true;
  }

  /** 删除某次运行归档（按运行时刻 at 定位）。 */
  removeRun(username: string, id: string, runAt: number): boolean {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id);
    if (!job) return false;
    const i = job.history.findIndex((h) => h.at === runAt);
    if (i < 0) return false;
    job.history.splice(i, 1);
    this.save(d);
    removeRunSteps(this.dataRoot(), username, id, runAt); // 删一次运行 → 它的过程日志一并删（先落库再清）
    return true;
  }

  /**
   * 读回某次运行的过程（2026-09-15 过程回看·只读）。任务按工作区隔离：本工作区的在役或已归档任务里真有这一跳才读，
   * 否则 undefined（路由回 404）；有这一跳却没留下过程日志（这一版之前的运行、或那次没真正跑起来）→ null，面板如实说「没有」。
   */
  runSteps(username: string, id: string, runAt: number): RunStep[] | null | undefined {
    const d = this.load();
    const job = (d.users[username] || []).find((j) => j.id === id) || (d.archived?.[username] || []).find((j) => j.id === id);
    if (!job || !job.history.some((h) => h.at === runAt)) return undefined;
    return readRunSteps(this.dataRoot(), username, id, runAt);
  }

  /** 过程日志与 jobs.json 同一个数据根。 */
  private dataRoot(): string {
    return path.dirname(this.file);
  }

  /** 被淘汰的那几跳，过程日志一并清（调用方保证已落库）。 */
  private dropRunSteps(username: string, id: string, runs: JobRun[]): void {
    for (const r of runs) removeRunSteps(this.dataRoot(), username, id, r.at);
  }
}
