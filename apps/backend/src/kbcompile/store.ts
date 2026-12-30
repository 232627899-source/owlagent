import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { JsonTaskStore } from '../core/task-store.js'; // 长任务存储基类（CRUD+满员腾位单源·2026-08-30）
import { localPathProblem, remapMissingDrive } from '../core/drive-fallback.js';

/**
 * 「整理成知识库 Word」长任务存储（用户 2026-06-19 第二问「整理成知识库的设置」搬进面板）：
 * 拿一份已归集好的「微信资料整理」文件夹（其下含『提取文字』markdown），让 AI 把它**汇编成一本可读的销售 / 产品 /
 * 服务 / 品牌…知识库 Word**（按目标字数撑成十万字成品·outline→逐章扩写·全程兜底·没料绝不编造空书）。
 * 与 kbtask（本机文件夹批量整理→RAG 合并成越并越短的可检索条目）分工不同：这条是**分章扩写成长文 Word 成品**，下载查看后可一键导入知识库。
 *
 * 本文件只管**持久化与增删查改 + 进度/产出清单/统计**；真正的编排（spawn 引擎 `knowledge-base` 子命令、落盘成品 Word）在 kbcompile/executor。
 * 产出 Word 落媒体目录（走同源 /api/media 下载）；只读用户那个资料文件夹、绝不改它；删任务记录只删记录与成品 Word、绝不动用户资料。
 */
export type KbCompileStatus = 'running' | 'done' | 'error' | 'cancelled';
/** 这条汇编任务归哪个面板（用户 2026-06-19：两功能相互独立、不该共用）：微信资料整理 / 批量整理知识库。 */
export type KbCompileOrigin = 'materials' | 'folder-kb';

/** 取一条任务的「归属面板」：优先显式 origin；老任务（升级前存的、没这字段）按 sourceDir 有无兜底，确保历史任务也各归各页。 */
export function effectiveOrigin(t: { origin?: KbCompileOrigin; sourceDir?: string }): KbCompileOrigin {
  if (t.origin === 'folder-kb' || t.origin === 'materials') return t.origin;
  return t.sourceDir ? 'folder-kb' : 'materials';
}

/** 一份产出 Word（下载用）：显示名 + 同源媒体 URL。 */
export interface KbCompileFile {
  name: string;
  url: string;
}

export interface KbCompileTask {
  id: string;
  username: string; // 任务归属（按用户）
  workspaceKey: string; // ⑧ 工作区隔离（一键导入知识库用它）
  profileDir: string; // 该用户专属媒体目录名（成品 Word 落这里、下载 URL 据此拼）
  dir: string; // 资料文件夹（用户做「微信资料整理」时选的保存位置；其下含『微信资料整理/提取文字』或直接含『提取文字』，引擎自动认）
  origin: KbCompileOrigin; // 这条任务归哪个面板（用户 2026-06-19：两功能相互独立、不该共用）：'materials'＝微信资料整理、'folder-kb'＝批量整理知识库。**显式存死**＝两面板各筛各的硬边界，绝不再靠 sourceDir 有没有去猜（那是上次串页 bug 的根）。
  sourceDir?: string; // 「批量整理知识库」入口的源文件夹（任意原始夹）：从这里归集明文资料、抽 md，再汇编。纯是「从哪取料」，**不再兼任面板分水岭**（分水岭是 origin）。微信资料整理入口不给它＝从本机微信归集。
  kbType: string; // 知识库类型（销售 / 产品 / 服务 / 品牌…开放式，不写死；引擎对未知类型也能优雅退到通用框架）
  targetWords: number; // 目标字数（默认 10 万；要多少字成多少字）
  title?: string; // 自定义书名（缺省＝「<类型>知识库」）
  status: KbCompileStatus;
  message?: string; // 人话状态
  error?: string;
  checkpointSeq: number; // 当前 generation 内引擎已原子落盘的检查点序号
  checkpointGeneration?: string; // 签名变化即换代；跨代序号/进度绝不取 max
  progressStage?: string;
  progressCompleted: number; // durable：已写 section + manifest 的数量
  progressTotal: number;
  liveCompleted: number; // 本次尝试的瞬时值；reopen 清零，绝不冒充断点
  files: KbCompileFile[]; // 产出的成品 Word（下载）
  // —— 统计（kb_stats）——
  materialsDir?: string; // 引擎实际取料的『…/提取文字』上一层绝对路径
  filesCount: number; // 产出 Word 份数（正常 1）
  datRecovered?: number; // 归集时从微信 .dat 自动还原、已收进资料夹「图片」的张数（在「知识库已生成」那句里如实透出；批量整理知识库不归集、恒不报）
  datUndecodable?: number; // 见到但认不出图片头（新版加密格式/非图片）、暂未能还原的张数——只数真还不出的，解出来与已收图去重的绝不误报
  imgDescribed?: number; // 抽取时识图转录成文字稿的图片张数（2026-07-22 图片→markdown，在完成话术里如实透出）
  scanpdfRecognized?: number; // 抽取时逐页识别转录的扫描型 PDF 份数（同上）
  copyFailed?: number; // 归集时没拷成的份数，这本里没有它们，完成那句话里要说
  // —— 一键导入知识库 ——
  kbImported: boolean;
  entriesCreated: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

const MAX_PATH = 600;
const MAX_TITLE = 120;
const DEFAULT_TARGET_WORDS = 100000; // 用户定调「整理成 10 万字知识库」——没指定就按 10 万
const MAX_TARGET_WORDS = 2000000; // 上限兜底（200 万字），防误填天文数字把本机算到崩

function targetWords(v: unknown): number {
  if (v === undefined || v === null || v === '') return DEFAULT_TARGET_WORDS;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TARGET_WORDS;
  return Math.min(n, MAX_TARGET_WORDS);
}

export interface KbCompileTaskInput {
  dir?: unknown; // 必填：资料文件夹（保存位置；引擎在其下归集、抽 md、汇编、落成品）
  origin?: unknown; // 可选：发起面板（'materials'＝微信资料整理 / 'folder-kb'＝批量整理知识库）；前端显式带上，缺省按 sourceDir 有无兜底（向后兼容老任务）
  sourceDir?: unknown; // 可选：要整理的源文件夹（「批量整理知识库」入口给它；不给＝从本机微信归集）
  kbType?: unknown; // 可选：知识库类型，缺省＝销售
  targetWords?: unknown; // 可选：目标字数，缺省＝10 万
  title?: unknown; // 可选：自定义书名
}

export class KbCompileTaskStore extends JsonTaskStore<KbCompileTask> {
  constructor(appDataRoot: string) {
    super(appDataRoot, 'kbcompile-tasks.json');
  }
  /** 未完成＝running（汇编没有暂停态）。 */
  protected isTaskUnfinished(t: KbCompileTask): boolean {
    return t.status === 'running';
  }
  /** 读出归一：老记录没存进度字段 → 补 0（与原 list/get 的缺省填充逐字一致）。 */
  protected view(t: KbCompileTask): KbCompileTask {
    return {
      ...t,
      checkpointSeq: t.checkpointSeq || 0,
      progressCompleted: t.progressCompleted || 0,
      progressTotal: t.progressTotal || 0,
      liveCompleted: t.liveCompleted || 0,
    };
  }

  /** 新建任务。必须给资料文件夹 dir；kbType 缺省销售、targetWords 缺省 10 万。返回新任务（失败返回 null）。 */
  create(username: string, workspaceKey: string, profileDir: string, input: KbCompileTaskInput): KbCompileTask | null {
    const dir = remapMissingDrive(clampStr(input.dir, MAX_PATH)).path; // 这台电脑上没有那个盘 → 直接落 C 盘同样的位置（2026-09-26）
    const sourceDir = remapMissingDrive(clampStr(input.sourceDir, MAX_PATH)).path || undefined; // 源文件夹同一把尺（与引擎读闸一致）
    if (!dir || localPathProblem(dir) || localPathProblem(sourceDir || '')) return null; // 没给资料文件夹，或给的不是这台电脑上的完整路径（原因由路由说明）

    const slot = this.beginCreate(username); // 读库+腾位（满员淘汰最旧「已结束」；满员全在跑 → null）
    if (!slot) return null;
    const { d, list } = slot;
    const now = Date.now();
    const kbType = clampStr(input.kbType, 16) || '销售';
    // 面板归属：前端显式带上最可靠；没带就按 sourceDir 有无兜底（向后兼容；批量整理知识库必有源文件夹、微信资料整理必没有）。
    const origin: KbCompileOrigin =
      input.origin === 'folder-kb' || input.origin === 'materials' ? input.origin : sourceDir ? 'folder-kb' : 'materials';
    const task: KbCompileTask = {
      id: newId(),
      username,
      workspaceKey: workspaceKey || username,
      profileDir: clampStr(profileDir, MAX_TITLE) || username,
      dir,
      origin,
      sourceDir,
      kbType,
      targetWords: targetWords(input.targetWords),
      title: clampStr(input.title, MAX_TITLE) || undefined,
      status: 'running',
      message: '正在准备…',
      checkpointSeq: 0,
      progressCompleted: 0,
      progressTotal: 0,
      liveCompleted: 0,
      files: [],
      filesCount: 0,
      kbImported: false,
      entriesCreated: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };
    list.unshift(task);
    this.save(d);
    return task;
  }

  applyProgress(username: string, id: string, p: {
    generation: string; checkpointSeq: number; stage?: string; completed: number; total: number;
  }): KbCompileTask | null {
    const t = this.get(username, id);
    if (!t) return null;
    const forward = t.checkpointGeneration !== p.generation || p.checkpointSeq >= t.checkpointSeq;
    return this.patch(username, id, {
      ...(forward ? {
        checkpointGeneration: p.generation,
        checkpointSeq: Math.max(0, p.checkpointSeq),
        progressCompleted: Math.max(0, p.completed),
        progressTotal: Math.max(0, p.total),
      } : {}),
      liveCompleted: Math.max(0, p.completed),
      progressStage: p.stage?.slice(0, 40) || undefined,
    });
  }

  /**
   * 断点重续：把一条已结束（中止 / 出错）的「整理成知识库 Word」任务翻回「进行中」，清掉上一轮收尾态
   * （错误信息 / 结束时间）并把上一轮的半成品产出归零（files / 份数 / 导入回执），**复用同一条记录**（不另起卡片）
   * 交执行器照原参数（dir / kbType / targetWords / sourceDir / title）重跑：归集那段幂等（已归集的按内容认作已有、
   * 只补收剩下的、不翻倍），再分章扩写出一份新的成品 Word。返回该任务，或不存在时 null。
   */
  reopen(username: string, id: string): KbCompileTask | null {
    return this.patch(username, id, {
      status: 'running', message: '继续整理：先认一遍已归集的，再接着汇编成知识库 Word…', error: undefined, finishedAt: undefined,
      files: [], filesCount: 0, kbImported: false, entriesCreated: 0, liveCompleted: 0, copyFailed: 0,
    });
  }
}
