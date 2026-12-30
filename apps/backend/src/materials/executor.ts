import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { hasRunningTaskOf, markUnfinishedOnReboot, runTask } from '../core/task-store.js'; // 重启收尾单源（四族 executor 同款·2026-08-30）
import { isDiskFull } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';
import { buildProviders, engineSpawnConfig, onChildLines, stopEngineAndWait, stopEngineTree } from '../core/engine-run.js';
import type { ModelStore } from '../models/store.js';
import { MaterialsTaskStore, type MaterialsTask, type MaterialsTaskInput } from './store.js';

const log = createLogger('materials');

const MAX_AUTO_RESTARTS = 2;

interface RunHandle {
  cancelled: boolean;
  child?: ChildProcessWithoutNullStreams;
}

interface MaterialsEvent {
  type?: string;
  phase?: string; // harvest | extract（cmd_materials 给每个内部事件打的阶段标）
  error?: string;
  // progress
  scanned?: number;
  collected?: number;
  // materials_stats（一条汇总）
  dest_dir?: string;
  duplicates?: number;
  skipped_junk?: number;
  skipped_sensitive?: number;
  copy_failed?: number;
  dat_images?: number;
  dat_recovered?: number;
  dat_undecodable?: number;
  img_seen?: number;
  img_described?: number;
  img_pending?: number;
  bytes_collected?: number;
  by_category?: Record<string, number>;
  notes?: unknown[];
  docs_seen?: number;
  md_written?: number;
  doc_skipped?: number;
  media_seen?: number;
  media_transcribed?: number;
  media_pending?: number;
}

const CAT_ORDER = ['文档', '图片', '音频', '视频', '其它'];

/** 把 byCategory 拼成人话「文档 3·图片 12·音频 2」（只列非零）。 */
export function catSummary(by: Record<string, number>): string {
  const parts: string[] = [];
  for (const k of CAT_ORDER) {
    const n = by[k] || 0;
    if (n > 0) parts.push(`${k} ${n}`);
  }
  // 把上面没列到的类别也带上（防引擎日后加类别静默漏报）
  for (const [k, n] of Object.entries(by)) {
    if (!CAT_ORDER.includes(k) && n > 0) parts.push(`${k} ${n}`);
  }
  return parts.join('·');
}

/**
 * 拼「整理完成」给用户看的那句话（抽成纯函数便于上门禁）。两种走法：
 *  · 正常整完：「整理完成：归集 N 份资料（文档 3·图片 12），抽出 M 篇文字稿，已保存在「…」」——
 *    抽出 0 篇时不提那句（资料夹全是图片、或文档没抽出文字，都不该报「抽出 0 篇」让人以为白干）；
 *  · 断点重续点到一个**本来就整完**的任务（这一遍没收到新资料、也没抽出新文字稿）：老实说「都已整理过，没有新增」，
 *    绝不再报「归集 N 份…抽出 0 篇文字稿」让用户以为又白整一趟（用户 2026-06-20 实机反馈点名要这句更明白）。
 *  nothingNew 的判断：这一遍开跑前文件夹里就有料（collected>0）、收完没比开跑前多（collected≤prevCollected＝没收到新资料）、
 *  且没抽出新文字稿（没开抽 md 或 mdWritten≤0）。prevCollected 由执行器在 spawn 前从任务记录快照。
 */
export function buildMaterialsDoneMessage(p: {
  collected: number;
  prevCollected: number;
  withMd: boolean;
  mdWritten: number;
  byCategory: Record<string, number>;
  mediaPending: number;
  where: string;
  datRecovered?: number;
  datUndecodable?: number;
  copyFailed?: number;
}): string {
  const cat = catSummary(p.byCategory);
  const catPart = cat ? `（${cat}）` : '';
  const pendPart = p.mediaPending ? `（有 ${p.mediaPending} 个音视频没装识别模型、暂未转写）` : '';
  const tail = '可以让我把它汇编成销售/产品知识库 Word 了';
  const nothingNew = p.collected > 0 && p.collected <= p.prevCollected && (!p.withMd || p.mdWritten <= 0) && !p.copyFailed;
  if (nothingNew) {
    return `都已整理过，没有新增——归集的 ${p.collected} 份资料${catPart}${pendPart}都在「${p.where}」，${tail}`;
  }
  const mdPart = p.withMd && p.mdWritten > 0 ? `，抽出 ${p.mdWritten} 篇文字稿` : '';
  // 还原的 .dat 微信图片已并进上面的「图片 N」里——这里点名几张是从 .dat 救回来的（否则功能默默做了、用户无从知道）；
  // 「暂未能还原」只说真认不出图片头的那些（新版加密格式），decode 出来但与已收图重复（去重）的绝不算进来误报。
  const rec = p.datRecovered || 0;
  const undec = p.datUndecodable || 0;
  const datPart = rec > 0 ? `，含 ${rec} 张从微信 .dat 自动还原的图片${undec > 0 ? `（另 ${undec} 张为新版加密格式、暂未能还原）` : ''}` : '';
  const failPart = p.copyFailed ? `。另有 ${p.copyFailed} 份没拷成，${COPY_FAILED_WHY}` : '';
  return `整理完成：归集 ${p.collected} 份资料${catPart}${datPart}${mdPart}${pendPart}，已保存在「${p.where}」——${tail}${failPart}`;
}

/** 引擎只数得出几份没拷成，说不准是哪种原因。知识库汇编也用这句。 */
export const COPY_FAILED_WHY = '多半是磁盘满了，或者文件正被别的程序占用。处理好后再整理一次就能补上，拷过的不会重复';

/**
 * 「微信资料整理（不靠密钥·归集硬盘明文资料→抽 markdown）」长任务编排（用户 2026-06-19 拍板替掉旧聊天记录整理）：
 *  · spawn 引擎 `materials` 子命令：归集（只读源·只拷出·分类去重·敏感不收·.dat 单独计数）→ 抽 markdown（音视频探到本地识别模型才转写），**流式**回吐 start(带 phase) / progress / materials_stats / done；
 *  · 产出落在**用户自己选的目标位置**「<dest>/微信资料整理」，不进媒体下载目录；删任务记录只删记录、绝不动用户那个文件夹（里面是他的资料）；
 *  · 归集按内容去重、可重复跑而不翻倍——重启即把没跑完的标记「已中断」、请用户重新点（已归集的不会重复收）。
 */
export class MaterialsTaskManager {
  private runtimes = new Map<string, RunHandle>();
  private autoRetries = new Map<string, number>(); // 看门狗自动重连次数（尽力做完·与 kbcompile 同款）
  /**
   * models 可选（用户 2026-07-22「图片也能转 markdown」）：有了它就把用户的对话模型链（buildProviders）
   * 喂给引擎做图片识别；没有（测试/未配置）→ payload 不带 providers，引擎如实把图片计为「待识别」跳过。
   */
  constructor(private store: MaterialsTaskStore, private models?: ModelStore) {}

  /** 服务重启后：把没跑完的任务标记为「已中断」（归集按内容去重·重跑不翻倍，请用户重新开始）。 */
  recoverOnBoot(): void {
    markUnfinishedOnReboot(this.store, 'cancelled', '服务重启过，已中断——点「继续整理」就接着上次往下收（已归集的按内容去重、不会重复收）');
  }

  list(username: string): MaterialsTask[] {
    return this.store.list(username);
  }
  get(username: string, id: string): MaterialsTask | undefined {
    return this.store.get(username, id);
  }

  /** 账号改名前要问：TA 名下还有没有在跑的（见 runningTasksReason）。 */
  hasRunningOf(username: string): boolean {
    return hasRunningTaskOf(this.store, this.runtimes, username);
  }
  /** 全部用户加起来，现在有几个在跑（/api/health 的 background）。 */
  runningCount(): number {
    return this.runtimes.size;
  }

  start(username: string, workspaceKey: string, input: MaterialsTaskInput): MaterialsTask | null {
    const task = this.store.create(username, workspaceKey, input);
    if (!task) return null;
    this.launch(task);
    return task;
  }

  cancel(username: string, id: string): MaterialsTask | null {
    // ★ 先验属主再动手（黑盒报告 BUG-33）：先杀后验=跨用户可杀别人任务。
    const t = this.store.get(username, id);
    if (!t) return null;
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.cancelled = true;
      if (rt.child) stopEngineTree(rt.child);
      this.runtimes.delete(id);
    }
    if (t.status === 'running') return this.store.patch(username, id, { status: 'cancelled', message: '已中止' });
    return t;
  }

  /**
   * 继续整理（断点重续）：对已中止 / 出错的任务，复用同一条记录、照原保存位置重跑——
   * 归集端会把已归集的按内容认作「已有」跳过、只补收剩下的（不翻倍），所以是真的接着上次往下做，
   * 不是从头把已收的重拷一遍。返回该任务；不存在返回 null；已在跑则原样返回（不重入）。
   */
  resume(username: string, id: string, manual = false): MaterialsTask | null {
    const cur = this.store.get(username, id);
    if (!cur) return null;
    // 只认「运行时真的在册」才算在跑（与 kbcompile 同一处坑·2026-12-23 修）：原先库里写着 running 就原样返回，
    //   引擎早没了的任务于是谁也拉不起来——看门狗的自动重连是空操作，用户点「继续整理」也没反应。
    if (this.runtimes.has(id)) return cur;
    if (manual) this.autoRetries.delete(id); // 用户自己点的「继续整理」：自动重连的次数从头算
    const task = this.store.reopen(username, id);
    if (!task) return null;
    this.launch(task);
    return task;
  }

  /**
   * 引擎卡死：停掉它、等它真的退出，再从已归集的地方接着做；自动重开有上限，用完就如实标错。
   * 换引擎这会儿 rt 留在册子里（用户点「继续整理」不会再起一份），但已标了 cancelled，旧引擎再吐什么、什么时候退出都不算数。
   */
  private async restartAfterHandoff(task: MaterialsTask, rt: RunHandle): Promise<void> {
    const { username, id } = task;
    if (this.runtimes.get(id) !== rt || rt.cancelled) return;
    const retries = (this.autoRetries.get(id) || 0) + 1;
    this.autoRetries.set(id, retries);
    log.warn(`materials 任务 ${id} 连续 30 分钟零进展（第 ${retries} 次），停掉旧引擎`);
    rt.cancelled = true;
    if (rt.child) await stopEngineAndWait(rt.child);
    if (this.runtimes.get(id) !== rt) return; // 换的这会儿用户中止或删掉了任务
    this.runtimes.delete(id);
    if (retries > MAX_AUTO_RESTARTS) {
      this.store.patch(username, id, {
        status: 'error',
        error: '连续多次连接卡死（每次挂起超 30 分钟·疑似模型服务端慢滴漏），已自动中止——点「继续整理」就接着上次往下做（已做的不丢）；也可稍后换个时段再试',
      });
      return;
    }
    if (!this.store.reopen(username, id)) return;
    const reopened = this.store.patch(username, id, { message: `第 ${retries} 次连接卡死，已自动重连、接着上次往下做（已做的不丢）…` });
    if (reopened) this.launch(reopened);
  }

  /** 删任务记录——只删记录；用户保存位置里的「微信资料整理」文件夹是他的资料，绝不动。 */
  remove(username: string, id: string): boolean {
    this.cancel(username, id);
    return this.store.remove(username, id);
  }

  private launch(task: MaterialsTask): void {
    runTask(this.store, this.runtimes, task, (t) => this.run(t));
  }

  private async run(task: MaterialsTask): Promise<void> {
    const rt: RunHandle = { cancelled: false };
    this.runtimes.set(task.id, rt);
    const { username, id } = task;
    // 这一遍开跑前文件夹里已归集的份数（首次整理＝0；断点重续＝上一轮留下的累计数，reopen 不清它）。
    // 用它判断「这一遍到底有没有收到新资料」——续跑点到一个本来就整完的任务时，好老实说「没有新增」。
    const prevCollected = task.collected || 0;

    // 目录、解释器、环境变量与对话引擎同一处真源：各拼一份会漏掉受保护的数据根和「不读用户目录里的 Python 库」这两项
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'materials'], { cwd: engineDir, env: childEnv, windowsHide: true });
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: '启动整理引擎失败：' + (e as Error).message });
      this.runtimes.delete(id);
      return;
    }
    rt.child = child;

    // —— 无进展看门狗（与 kbcompile 同款·2026-07-22 自查补齐）：图片识别成百上千次模型调用，一次
    //   慢滴漏挂死就能让整理无声挂十几个小时。任何事件都刷新计时；连续 30 分钟零事件＝卡死，
    //   先杀挂死调用自动断点重续（归集/抽取幂等不翻倍·最多 2 次），仍卡死才如实标错。
    let lastEventAt = Date.now();
    // 这一趟还算不算数：册子里登记的就是它、也没被停掉。被换掉的旧引擎迟到的事件、error、close 都要先过这一关，
    //   否则会把接手的新引擎标成「意外中断」，还把它从册子里删掉。
    const current = (): boolean => this.runtimes.get(id) === rt && !rt.cancelled;
    const watchdog = setInterval(() => {
      if (!current()) {
        clearInterval(watchdog);
        return;
      }
      if (Date.now() - lastEventAt > 30 * 60 * 1000) {
        clearInterval(watchdog);
        void this.restartAfterHandoff(task, rt);
      }
    }, 60 * 1000);
    watchdog.unref();

    const finalize = (): void => {
      clearInterval(watchdog);
      this.autoRetries.delete(id); // 做完了清零重连账
      const t = this.store.get(username, id);
      const collected = t?.collected || 0;
      const where = t?.destDir || task.dest;
      const message = buildMaterialsDoneMessage({
        collected,
        prevCollected,
        withMd: task.withMd,
        mdWritten: t?.mdWritten || 0,
        byCategory: t?.byCategory || {},
        mediaPending: t?.mediaPending || 0,
        where,
        datRecovered: t?.datRecovered || 0,
        datUndecodable: t?.datUndecodable || 0,
        copyFailed: t?.copyFailed,
      });
      const none = !collected && t?.copyFailed; // 一份都没拷成，不能说「整理完成」
      this.store.patch(username, id, none
        ? { status: 'error', error: `${none} 份资料一份都没拷成，${COPY_FAILED_WHY}`, finishedAt: Date.now() }
        : { status: 'done', message, finishedAt: Date.now() });
      this.runtimes.delete(id);
      log.info(`微信资料整理完成：用户 ${username} → 归集 ${collected} 份（${catSummary(t?.byCategory || {})}）→ ${where}`);
    };

    const handleEvent = (ev: MaterialsEvent): void => {
      if (!current()) return; // 被停掉的引擎：停它的那一处已经在收了，这里不再发信号打断它收尾
      lastEventAt = Date.now(); // 看门狗：任何事件都算活着
      if (ev.type === 'start') {
        const msg = ev.phase === 'extract' ? '资料已归集好，正在抽取里面的文字（转成 markdown）…' : '正在归集微信里的明文资料（图片 / 文档 / 音视频原件）…';
        this.store.patch(username, id, { message: msg });
      } else if (ev.type === 'progress') {
        if (ev.phase === 'extract') {
          this.store.patch(username, id, { message: '正在抽取文字（markdown）…' });
        } else {
          const scanned = ev.scanned || 0;
          const collected = ev.collected || 0;
          this.store.patch(username, id, { scanned, collected, message: `归集中：已扫 ${scanned} 个文件、收下 ${collected} 份…` });
        }
      } else if (ev.type === 'materials_stats') {
        this.store.patch(username, id, {
          destDir: ev.dest_dir || undefined,
          scanned: ev.scanned || 0,
          collected: ev.collected || 0,
          duplicates: ev.duplicates || 0,
          skippedJunk: ev.skipped_junk || 0,
          skippedSensitive: ev.skipped_sensitive || 0,
          copyFailed: ev.copy_failed || 0,
          datImages: ev.dat_images || 0,
          datRecovered: ev.dat_recovered || 0,
          datUndecodable: ev.dat_undecodable || 0,
          bytesCollected: ev.bytes_collected || 0,
          byCategory: ev.by_category && typeof ev.by_category === 'object' ? ev.by_category : {},
          mdWritten: ev.md_written,
          docsSeen: ev.docs_seen,
          docSkipped: ev.doc_skipped,
          mediaSeen: ev.media_seen,
          mediaTranscribed: ev.media_transcribed,
          mediaPending: ev.media_pending,
          imgSeen: ev.img_seen,
          imgDescribed: ev.img_described,
          imgPending: ev.img_pending,
          notes: Array.isArray(ev.notes) ? ev.notes.map((w) => String(w)).slice(0, 30) : [],
        });
      } else if (ev.type === 'done') {
        finalize();
      } else if (ev.type === 'error') {
        clearInterval(watchdog);
        this.autoRetries.delete(id);
        this.store.patch(username, id, { status: 'error', error: isDiskFull(ev.error || '') ? '磁盘满了，没能整理完。腾出空间后再整理一次，拷过的不会重复' : (ev.error || '整理出错').slice(0, 400) });
        this.runtimes.delete(id);
        stopEngineTree(child);
      }
    };

    const stdout = child.stdout;
    onChildLines(stdout, (line) => {
        let ev: MaterialsEvent;
        try {
          ev = JSON.parse(line) as MaterialsEvent;
        } catch {
          return; // 非 JSON 行（极少）跳过
        }
        handleEvent(ev);
    });
    child.stderr.on('data', () => {});
    child.on('error', (e) => {
      clearInterval(watchdog);
      if (!current()) return;
      this.autoRetries.delete(id);
      this.store.patch(username, id, { status: 'error', error: '整理引擎错误：' + e.message });
      this.runtimes.delete(id);
    });
    child.on('close', () => {
      clearInterval(watchdog);
      setTimeout(() => {
        // 进程意外退出而没收到 done/error（如崩溃）→ 标记中断，请用户重试（归集去重·重跑不翻倍）。
        if (current()) {
          this.store.patch(username, id, { status: 'error', error: '整理意外中断（引擎进程提前退出）——点「继续整理」接着上次往下收（已归集的不会重复收）' });
          this.runtimes.delete(id);
        }
      }, 300);
    });

    // —— 把整理参数喂给引擎（snake_case 对齐 cmd_materials 读的键）——
    try {
      const payload: Record<string, unknown> = { dest: task.dest, with_md: task.withMd, max_file_mb: 300 };
      if (task.sourceRoots && task.sourceRoots.length) payload.source_roots = task.sourceRoots;
      // 图片→markdown（2026-07-22）：把用户的对话模型链带给引擎做图片识别（没配→引擎如实计 pending 跳过）
      if (this.models) {
        const providers = buildProviders(this.models, username);
        if (providers.length) payload.providers = providers;
      }
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: '无法启动整理：' + (e as Error).message });
      this.runtimes.delete(id);
    }
  }
}
