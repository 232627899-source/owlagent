import { newId, clampInt } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { JsonTaskStore } from '../core/task-store.js'; // 长任务存储基类（CRUD+满员腾位单源·2026-08-30）
import type { GatewayWritten } from '../knowledge/gateway.js';

/**
 * 「本机文件夹批量整理→知识库」长任务存储（篇18 大需求）：上万文件 / 几百G~几TB 的文件夹，
 * 流式提取 + 并发整理 + 有序入库，可能跑几小时。本文件只管**持久化与增删查改 + 进度/断点**；
 * 真正的编排（spawn 引擎、并发整理、入库、可中止/续跑）在 kbtask/executor。
 *
 * 按用户隔离、落盘到应用数据根。进度字段持续回写：刷新/重启都能看见进度、可从断点续跑（checkpointFiles）。
 */
export type KbTaskStatus = 'running' | 'paused' | 'done' | 'error' | 'cancelled';
/** 阶段：mapping＝逐批提炼中；reducing＝汇总成一篇中；done＝已成一篇。 */
export type KbTaskPhase = 'mapping' | 'reducing' | 'done';

export interface KbTask {
  id: string;
  username: string; // 模型配置 / 任务归属（按用户）
  workspaceKey: string; // ⑧ 知识库按角色工作区隔离（入库用它）
  folder: string; // 源文件夹（本机绝对路径）
  kbTitle: string; // 知识库名（入库条目标题前缀，如「销售知识库」）
  focus?: string; // 重点关注（如「第一通电话话术」）
  targetWords?: number; // 目标字数（软指引）
  tags: string[];
  concurrency: number; // 并发整理度
  batchChars: number; // 每批字数（按模型上下文留余量）
  status: KbTaskStatus;
  phase?: KbTaskPhase; // 提炼/汇总阶段
  totalFiles: number; // 估计总文件数（start 事件）
  filesProcessed: number; // 已遍历到的文件位置（展示进度）
  checkpointFiles: number; // 续跑断点：已"有序入库"覆盖到的遍历位置（引擎 files_done）
  checkpointPart?: number; // 断点以内有几个分段；后面的分段续跑时要重新对号，见 parts.ts。旧任务没有这一项，按全部分段算
  partNo: number; // 知识库条目分部号（续跑不重置，避免标题冲突）
  entriesCreated: number; // 已入库条目数
  batchErrors: number; // 整理失败被跳过的批数（如实计数）
  missed?: string[]; // 是哪几批（原文指纹）。开始汇总时记下，入库后并进 stored；汇总稿写好、没来得及入库就退出的，靠它接着记账
  retryable?: boolean; // 做完了、但有几批没整理成，断点和分段都还留着：能「续跑」
  stored?: KbTaskStored; // 上次入库的情况，还能续跑时才留着
  currentFile?: string; // 当前/最近处理的文件（展示用，短名）
  message?: string; // 人话状态
  error?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

/** 上次入库的情况：续跑补齐后靠它就地更新原来那一篇，也靠它判断这次是不是真的更全。批次都用原文指纹记，见 parts.ts。 */
export interface KbTaskStored {
  entries: GatewayWritten[]; // 写进知识库的是哪几条；换之前核对用户有没有动过
  keys: string[]; // 那一篇是用哪些批次整理出来的
  missed: string[]; // 当时没整理成的是哪几批
  files: number; // 当时的断点（同 checkpointFiles / checkpointPart）。这次有原文没读到，就退回这里，下次从这里重新读
  part: number;
}

const MAX_TITLE = 120;
const MAX_FOCUS = 600;
const MAX_FOLDER = 1000;
const MAX_TAG = 24;
const MAX_TAGS = 20;


export interface KbTaskInput {
  folder?: unknown;
  kbTitle?: unknown;
  focus?: unknown;
  targetWords?: unknown;
  tags?: unknown;
  concurrency?: unknown;
  batchChars?: unknown;
}

export class KbTaskStore extends JsonTaskStore<KbTask> {
  constructor(appDataRoot: string) {
    super(appDataRoot, 'kbtasks.json');
  }
  /** 未完成＝running **或 paused**（批量整理可断点续跑：暂停的也是「还没结束」——重启恢复/腾位淘汰都按这个口径）。 */
  protected isTaskUnfinished(t: KbTask): boolean {
    return t.status === 'running' || t.status === 'paused';
  }

  /** 旧版做完就把断点删了，提示里却写着点「续跑」会重试。读出来时换成实话。 */
  protected view(t: KbTask): KbTask {
    if (t.status !== 'done' || t.retryable || !t.message?.includes('——点「续跑」')) return t;
    return { ...t, message: t.message.replace(/——点「续跑」.*$/, '（这是旧版整理的，断点已经清掉，续不上了。想补齐请把这个文件夹重新整理一次）') };
  }

  /** 新建任务（folder + kbTitle 必填）。返回新任务（失败返回 null）。 */
  create(username: string, workspaceKey: string, input: KbTaskInput): KbTask | null {
    const folder = clampStr(input.folder, MAX_FOLDER);
    const kbTitle = clampStr(input.kbTitle, MAX_TITLE);
    if (!folder || !kbTitle) return null;
    const slot = this.beginCreate(username); // 读库+腾位（满员淘汰最旧「已结束」；满员全在跑/暂停 → null）
    if (!slot) return null;
    const { d, list } = slot;
    const tags = Array.isArray(input.tags)
      ? (input.tags as unknown[]).map((x) => clampStr(x, MAX_TAG)).filter(Boolean).slice(0, MAX_TAGS)
      : [];
    const now = Date.now();
    const task: KbTask = {
      id: newId(),
      username,
      workspaceKey: workspaceKey || username,
      folder,
      kbTitle,
      focus: clampStr(input.focus, MAX_FOCUS) || undefined,
      targetWords: input.targetWords === undefined || input.targetWords === null ? undefined : clampInt(input.targetWords, 0, 0, 5_000_000) || undefined,
      tags,
      concurrency: clampInt(input.concurrency, 3, 1, 8),
      batchChars: clampInt(input.batchChars, 60000, 8000, 120000),
      status: 'running',
      phase: 'mapping',
      totalFiles: 0,
      filesProcessed: 0,
      checkpointFiles: 0,
      checkpointPart: 0,
      partNo: 0,
      entriesCreated: 0,
      batchErrors: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };
    list.unshift(task);
    this.save(d);
    return task;
  }
}
