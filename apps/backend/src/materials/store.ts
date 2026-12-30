import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { JsonTaskStore } from '../core/task-store.js'; // 长任务存储基类（CRUD+满员腾位单源·2026-08-30）
import { localPathProblem, remapMissingDrive } from '../core/drive-fallback.js';

/**
 * 「微信资料整理（不靠密钥·归集硬盘明文资料→抽 markdown）」长任务存储（用户 2026-06-19 拍板：用资料整理替掉旧的聊天记录整理）：
 * 旧版「微信聊天记录整理」要从内存现取密钥解密聊天库，微信 4.1 这版已把钥封死、取不到；
 * 这条不靠密钥的旁路直接归集硬盘上本就明文的附件（图片 / Word / PDF / PPT / Excel / 音视频原件）：
 *   归集（只读源·只拷出·绝不动原件·分类去重·敏感凭据不收·.dat 单独计数）→ 抽成 markdown（音视频探到本地识别模型才转写、没探到如实跳过）。
 * 产出落在**用户自己选的目标位置**（其下建「微信资料整理」文件夹），不进媒体下载目录、删任务记录绝不动用户那个文件夹。
 *
 * 本文件只管持久化与增删查改 + 进度/统计；真正的编排（spawn 引擎 `materials` 子命令、收流写进度）在 materials/executor。
 */
export type MaterialsStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface MaterialsTask {
  id: string;
  username: string; // 任务归属（按用户）
  workspaceKey: string; // ⑧ 工作区隔离（与知识库同口径，便于日后接「一键汇编知识库」）
  dest: string; // 用户指定的保存位置（其下会建「微信资料整理」）
  sourceRoots?: string[]; // 可选·显式源目录（高级/排查用）；缺省＝自动定位微信账号目录
  withMd: boolean; // 是否把文档抽成 markdown（默认开）
  status: MaterialsStatus;
  message?: string; // 人话状态
  error?: string;
  // —— 归集统计（materials_stats）——
  destDir?: string; // 实际归集到的「…/微信资料整理」绝对路径
  scanned: number;
  collected: number;
  duplicates: number;
  skippedJunk: number;
  skippedSensitive: number;
  copyFailed: number;
  datImages: number; // 见到的 .dat 微信混淆图总数（含已还原的、去重的、没认出的）
  datRecovered?: number; // 其中已成功异或还原、收进「图片」的张数
  datUndecodable?: number; // 其中认不出图片头（新版加密格式/非图片）、暂未能还原的张数
  bytesCollected: number;
  byCategory: Record<string, number>; // 文档/图片/音频/视频/其它 → 份数
  // —— 抽取统计（with_md 时才有）——
  mdWritten?: number;
  docsSeen?: number;
  docSkipped?: number;
  mediaSeen?: number;
  mediaTranscribed?: number;
  mediaPending?: number; // 没装识别模型/转写失败，暂未转写的音视频数
  imgSeen?: number; // 见到的图片总数（2026-07-22 图片→markdown）
  imgDescribed?: number; // 已识图转成文字稿的图片数
  imgPending?: number; // 没配能识图的对话模型/识别失败，暂未识别的图片数
  notes: string[];
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
}

const MAX_PATH = 600;
const MAX_ROOTS = 16;

function cleanRoots(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const r of v) {
    const s = clampStr(r, MAX_PATH);
    if (s) out.push(s);
    if (out.length >= MAX_ROOTS) break;
  }
  return out.length ? out : undefined;
}

export interface MaterialsTaskInput {
  dest?: unknown; // 必填：保存位置
  sourceRoots?: unknown; // 可选：string[] 显式源目录
  withMd?: unknown; // 缺省＝开
}

export class MaterialsTaskStore extends JsonTaskStore<MaterialsTask> {
  constructor(appDataRoot: string) {
    super(appDataRoot, 'materials-tasks.json');
  }
  /** 未完成＝running（资料整理没有暂停态；可续收语义在 executor 的重启文案里）。 */
  protected isTaskUnfinished(t: MaterialsTask): boolean {
    return t.status === 'running';
  }

  /** 新建任务。必须给保存位置 dest；返回新任务（失败返回 null）。 */
  create(username: string, workspaceKey: string, input: MaterialsTaskInput): MaterialsTask | null {
    const dest = remapMissingDrive(clampStr(input.dest, MAX_PATH)).path; // 这台电脑上没有那个盘 → 直接落 C 盘同样的位置（任务卡片上显示的就是实际位置·2026-09-26）
    if (!dest || localPathProblem(dest)) return null; // 没给保存位置，或给的不是这台电脑上的完整路径（原因由路由说明）

    const slot = this.beginCreate(username); // 读库+腾位（满员淘汰最旧「已结束」；满员全在跑 → null）
    if (!slot) return null;
    const { d, list } = slot;
    const now = Date.now();
    const task: MaterialsTask = {
      id: newId(),
      username,
      workspaceKey: workspaceKey || username,
      dest,
      sourceRoots: cleanRoots(input.sourceRoots),
      withMd: input.withMd !== false, // 默认开：只有显式传 false 才不抽 markdown
      status: 'running',
      message: '正在准备…',
      scanned: 0,
      collected: 0,
      duplicates: 0,
      skippedJunk: 0,
      skippedSensitive: 0,
      copyFailed: 0,
      datImages: 0,
      datRecovered: 0,
      datUndecodable: 0,
      bytesCollected: 0,
      byCategory: {},
      notes: [],
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    };
    list.unshift(task);
    this.save(d);
    return task;
  }

  /**
   * 断点重续：把一条已结束（中止 / 出错）的任务翻回「进行中」，并清掉上一轮的收尾态
   * （错误信息 / 结束时间 / 本轮扫描数），**复用同一条记录**（不另起一条卡片）交执行器照原保存位置重跑。
   * collected 等累计统计**保留不动**——归集端会把已收的按内容认作「已有」跳过、只补收剩下的，从这个数接着往上累计。
   * 返回该任务，或不存在时 null。
   */
  reopen(username: string, id: string): MaterialsTask | null {
    return this.patch(username, id, { status: 'running', message: '继续整理：先认一遍已归集的，再接着收剩下的…', error: undefined, finishedAt: undefined, scanned: 0 });
  }
}
