import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chunkByLines, clampFileName } from '../core/strbits.js';
import { hasRunningTaskOf, markUnfinishedOnReboot, removeDirOfDeletedTask, runTask, sweepTaskDirs } from '../core/task-store.js'; // 重启收尾单源（四族 executor 同款·2026-08-30）
export { chunkByLines }; // 原样再导出（回归测试与既有消费方直引此路径·不变）
import path from 'node:path';
import fs from 'node:fs';
import { createLogger } from '../core/logger.js';
import { isDiskFull } from '../core/safe-store.js';
import { buildProviders, engineSpawnConfig, onChildLines, stopEngineAndWait, stopEngineTree } from '../core/engine-run.js';
import type { MediaStore } from '../media/store.js';
import type { ModelStore } from '../models/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
import { gatewayCreateEntries } from '../knowledge/gateway.js';
import { COPY_FAILED_WHY } from '../materials/executor.js';
import { KbCompileTaskStore, effectiveOrigin, type KbCompileTask, type KbCompileTaskInput, type KbCompileFile, type KbCompileOrigin } from './store.js';

const log = createLogger('kbcompile');

export const KB_MAX = 1950000; // 单条知识库正文上限（后端 200 万，留余量）——一键导入时按此切条
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MATERIALS_FOLDER = '微信资料整理'; // 镜像引擎 wechat_materials.BASE_FOLDER（跨语言无法共享常量·仅用于把成品 Word 也落进用户那个资料文件夹·改名只影响 Word 落点、不影响同源下载）
const MAX_AUTO_RESTARTS = 2;

/**
 * 拼「整理成知识库 Word」喂给引擎 knowledge-base 的 payload（对齐 cmd_knowledge_base 读的键）。
 * 抽成纯函数只为可测——「批量整理知识库 vs 微信资料整理」两入口的关键分水岭就在这里：
 *  · harvest 恒 true（一个按钮先归集再汇编）；
 *  · 带 sourceDir（批量整理知识库）＝从那个原始夹归集，且 extract_only（只抽 md＋出 Word，绝不建「微信资料整理」夹/清单/拷原件）；
 *  · 不带 sourceDir（微信资料整理）＝引擎从本机微信归集，绝不 extract_only（要照旧分类归集明文资料）。
 * 用户 2026-06-19「两个功能不要共用同一条流」——谁日后让 extract_only 漏给微信归集、或从批量整理知识库丢了它，跑 npm test 立刻红。
 */
export function buildKbCompilePayload(
  task: KbCompileTask,
  providers: unknown[],
  attempt?: { checkpointDir: string; runId: string },
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    dir: task.dir,
    kb_type: task.kbType,
    target_words: task.targetWords,
    providers,
    harvest: true,
  };
  if (attempt) {
    payload.checkpoint_dir = attempt.checkpointDir;
    payload.run_id = attempt.runId;
  }
  if (task.sourceDir) {
    payload.source_roots = [task.sourceDir];
    payload.extract_only = true;
  }
  if (task.title) payload.title = task.title;
  return payload;
}

interface RunHandle {
  cancelled: boolean;
  child?: ChildProcessWithoutNullStreams;
}

interface KbCompileEvent {
  type?: string;
  run_id?: string;
  stage?: string;
  completed?: number;
  total?: number;
  checkpoint_seq?: number;
  generation?: string;
  text?: string; // status
  name?: string;
  mime?: string;
  ext?: string;
  b64?: string;
  // kb_stats
  kb_type?: string;
  target_words?: number;
  title?: string;
  materials_dir?: string;
  files?: number;
  // materials_stats（归集/抽取阶段透出的 .dat 还原战果 + 图片/扫描PDF识别战果）
  dat_recovered?: number;
  dat_undecodable?: number;
  img_described?: number;
  scanpdf_recognized?: number;
  copy_failed?: number;
  error?: string;
}

/** 「知识库已生成」那句完成话术（抽成纯函数只为可测·零行为改）：成品 Word 名 +（有才报的）.dat 还原战果
 *  +（有才报的）图片/扫描PDF识别战果。
 *  救回的图在资料夹「图片」里、不在这本文字知识库里，故话术点清落点；一张没还出就半个字不提（绝不谎报·呼应 #213）。 */
export function buildKbCompileDoneMessage(p: {
  fileName: string;
  datRecovered?: number;
  datUndecodable?: number;
  imgDescribed?: number;
  scanpdfRecognized?: number;
  copyFailed?: number;
}): string {
  const rec = p.datRecovered || 0;
  const undec = p.datUndecodable || 0;
  const img = p.imgDescribed || 0;
  const scanpdf = p.scanpdfRecognized || 0;
  const parts: string[] = [];
  if (rec > 0) {
    parts.push(`整理时还从微信 .dat 自动还原了 ${rec} 张图片、已收进资料夹的「图片」里${undec > 0 ? `（另有 ${undec} 张是新版加密格式、暂未能还原）` : ''}`);
  }
  const sees: string[] = [];
  if (img > 0) sees.push(`${img} 张图片`);
  if (scanpdf > 0) sees.push(`${scanpdf} 份扫描型 PDF`);
  if (sees.length) parts.push(`${sees.join('、')}也已识图转录、一并进了这本知识库`);
  if (p.copyFailed) parts.push(`另有 ${p.copyFailed} 份资料没拷过来，这本里没有它们，${COPY_FAILED_WHY}`);
  const tail = parts.length ? '。' + parts.join('；') : '';
  return `知识库 Word 已生成：${p.fileName}——可下载查看，满意后点「导入知识库」就并进你的知识库${tail}`;
}

/**
 * 「整理成知识库 Word」长任务编排（用户 2026-06-19 第二问「整理成知识库的设置」搬进面板）：
 *  · spawn 引擎 `knowledge-base` 子命令：从已归集的「微信资料整理」文件夹（其下『提取文字』markdown）取料，
 *    让 AI **分章扩写成一本可读的销售 / 产品 / 服务 / 品牌…知识库 Word**（按目标字数撑成十万字成品·全程兜底·没料绝不编造空书），
 *    **流式**回吐 status（进度）/ file（成品 Word）/ kb_stats（汇总）/ done；
 *  · 成品 Word 落媒体目录（走同源 /api/media 下载），只读用户那个资料文件夹、绝不改它；
 *  · 是纯转换（资料夹→Word），不累计、不解密——重启即把没跑完的标记「已中断」、请用户重新点（重跑即重新汇编一份）。
 */
export class KbCompileTaskManager {
  private runtimes = new Map<string, RunHandle>();
  private autoRetries = new Map<string, number>(); // 看门狗自动重连次数（尽力做完·用户 2026-07-21「我要的是把任务做完」）
  constructor(
    private store: KbCompileTaskStore,
    private media: MediaStore,
    private models: ModelStore,
    private knowledge: KnowledgeStore,
    private knowledgeVec: KnowledgeVectorIndex,
    private appDataRoot: string,
  ) {}

  /** 服务重启后：把没跑完的任务标记为「已中断」（点「继续整理」就接着上次往下做——归集那段幂等、已收的不重收）。 */
  recoverOnBoot(): void {
    markUnfinishedOnReboot(this.store, 'cancelled', '服务重启过，已中断——点「继续整理」就接着上次往下做（已归集的不重收）');
    sweepTaskDirs(this.outRoot(), this.store.knownIds()); // 删到一半后端就退出的，产出目录在这里收掉
  }

  /** 列出我的任务；给了 origin 就**只**返回该面板的（用户 2026-06-19：两功能相互独立、各页只见各页的任务，绝不串页）。 */
  list(username: string, origin?: KbCompileOrigin): KbCompileTask[] {
    const all = this.store.list(username);
    return origin ? all.filter((t) => effectiveOrigin(t) === origin) : all;
  }
  get(username: string, id: string): KbCompileTask | undefined {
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

  start(username: string, workspaceKey: string, profileDir: string, input: KbCompileTaskInput): KbCompileTask | null {
    const task = this.store.create(username, workspaceKey, profileDir, input);
    if (!task) return null;
    this.launch(task);
    return task;
  }

  /**
   * 断点重续：把一条已中止 / 出错的任务接着往下做——复用同一条记录（不另起卡片）、照原参数重跑。
   * 归集那段幂等（已归集的按内容认作已有、只补收剩下的、不翻倍），故是真的接着上次、不是把已收的重拷一遍；
   * 再分章扩写出一份新的成品 Word。返回该任务；不存在返回 null；已在跑则原样返回（不重入）。
   */
  resume(username: string, id: string, manual = false): KbCompileTask | null {
    const cur = this.store.get(username, id);
    if (!cur) return null;
    // ★ 僵尸可救（用户 2026-08-03 真机「批量整理知识库 9 小时没进展」）：status=running 但运行时早死了
    //   （看门狗杀进程后/进程自己崩了/后端重启漏标）——原先一律「在跑别重入」，导致看门狗自动重连永远是
    //   空操作（消息谎称「已自动重连」、其实什么也没拉起）。只有「真活着」（running 且运行时在册）才别重入。
    if (cur.status === 'running' && this.runtimes.has(id)) return cur;
    if (manual) this.autoRetries.delete(id); // 手动「继续整理」＝用户拍板重来：自动重连账清零（别拿旧账吃掉复活的额度）
    const task = this.store.reopen(username, id);
    if (!task) return null;
    this.launch(task);
    return task;
  }

  cancel(username: string, id: string): KbCompileTask | null {
    // ★ 先验属主再动手（黑盒报告 BUG-33）：原先按裸 id 找到运行时就杀、store.get 才验权——
    //   跨用户知道任务 id 就能杀掉别人正在跑的长任务。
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

  private async restartAfterHandoff(task: KbCompileTask, rt: RunHandle, reason: string): Promise<void> {
    const { username, id } = task;
    if (this.runtimes.get(id) !== rt || rt.cancelled) return;
    const retries = (this.autoRetries.get(id) || 0) + 1;
    this.autoRetries.set(id, retries);
    rt.cancelled = true;
    await stopEngineAndWait(rt.child!); // 有上限；到点还没退的旧引擎，断点归属核对会拒掉它迟到的写入
    if (this.runtimes.get(id) !== rt) return;
    this.runtimes.delete(id);
    if (retries > MAX_AUTO_RESTARTS) {
      this.store.patch(username, id, { status: 'error', error: `连续 ${retries} 次无可恢复进展（${reason}），已停止自动重启——可稍后手动继续，已保存断点不丢` });
      return;
    }
    this.store.patch(username, id, { message: `第 ${retries} 次${reason}，旧引擎已退出，正在从已保存断点续做…` });
    const reopened = this.store.reopen(username, id);
    if (reopened) this.launch(reopened);
  }

  /** 删任务记录——删记录、产出 Word 的引用、本任务自己的成品正文档（kbcompile-out/<id>）；用户那个资料文件夹是他的资料、绝不动（汇编全程只读它）。 */
  remove(username: string, id: string): boolean {
    // ★ 先验属主再删目录（BUG-33）：先杀进程/删目录后验权=跨用户删别人产物。
    if (!this.store.get(username, id)) return false;
    this.cancel(username, id);
    try {
      fs.rmSync(this.taskDir(id), { recursive: true, force: true }); // 引擎此刻多半还没退出，会把断点目录又建出来：它的 close 回调里再删一次
    } catch {
      /* 有文件正开着：同样留给 close 回调 */
    }
    return this.store.remove(username, id);
  }

  private outRoot(): string {
    return path.join(this.appDataRoot, 'kbcompile-out');
  }

  /** 本任务的产出目录（存汇编出的整本正文 book.md，供「一键导入知识库」读取切条；与用户那个资料文件夹无关）。 */
  private taskDir(id: string): string {
    return path.join(this.outRoot(), id);
  }

  /**
   * 成品 Word 在用户那个资料文件夹里的落点（用户要「分类件 / 提取的 md / 整理出的知识库 Word 都在同一个文件夹」）：
   *  · dir 本身就是「微信资料整理」夹 → 直接用它；
   *  · dir 下有归集时建的「微信资料整理」子夹 → 用那个子夹（与「提取文字」并排）；
   *  · 都不是 → 退回 dir 本身。只读判断、绝不删用户目录。
   */
  private userOutDir(dir: string): string {
    if (!dir) return '';
    if (path.basename(dir) === MATERIALS_FOLDER) return dir;
    const sub = path.join(dir, MATERIALS_FOLDER);
    try {
      if (fs.existsSync(sub) && fs.statSync(sub).isDirectory()) return sub;
    } catch {
      /* ignore */
    }
    return dir;
  }

  /**
   * 「一键导入知识库」：把汇编出的整本正文按 ≤195 万字切条、逐条并进知识库（按行不截断·逐条不删减），
   * 走与「聊天记录整理→一键导入」同一条入库路子（knowledge.create＋可选向量索引）。
   * 幂等：已导入直接回执原条数；没生成完/正文已清理都友好告知、绝不硬来。
   */
  async importToKb(username: string, id: string): Promise<{ ok: boolean; entries?: number; error?: string }> {
    const task = this.store.get(username, id);
    if (!task) return { ok: false, error: '任务不存在' };
    if (task.status !== 'done') return { ok: false, error: '请等知识库 Word 生成完成后再导入' };
    if (task.kbImported) return { ok: true, entries: task.entriesCreated };
    let text = '';
    try {
      text = fs.readFileSync(path.join(this.taskDir(id), 'book.md'), 'utf-8');
    } catch {
      return { ok: false, error: '可导入的内容已不在（可能已清理）——请重新汇编后再导入' };
    }
    if (!text.trim()) return { ok: false, error: '没有可导入的内容' };
    const wk = task.workspaceKey || username;
    const baseTitle = task.title || `${task.kbType}知识库`;
    const result = gatewayCreateEntries(
      { knowledge: this.knowledge, vectorIndex: this.knowledgeVec },
      { account: username, workspaceKey: wk, channel: 'kbcompile' },
      {
        title: baseTitle,
        content: text,
        tags: ['知识库', task.kbType],
        source: `${baseTitle}（整理成知识库）`,
      },
      { batchId: `kbcompile:${id}`, maxChars: KB_MAX },
    );
    this.store.patch(username, id, { kbImported: result.complete, entriesCreated: result.entries.length });
    if (!result.complete) {
      return { ok: false, entries: result.entries.length, error: `知识导入未完成（第 ${result.failedPart || 1}/${result.total} 部分）——再次导入只补缺失部分` };
    }
    log.info(`整理成知识库·导入：用户 ${username}「${baseTitle}」→ ${result.entries.length} 条`);
    return { ok: true, entries: result.entries.length };
  }

  private launch(task: KbCompileTask): void {
    runTask(this.store, this.runtimes, task, (t) => this.run(t));
  }

  private async run(task: KbCompileTask): Promise<void> {
    const rt: RunHandle = { cancelled: false };
    this.runtimes.set(task.id, rt);
    const { username, id } = task;
    const profileDir = task.profileDir || username;
    const runId = `${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const checkpointDir = path.join(this.taskDir(id), 'checkpoint');

    const providers = buildProviders(this.models, username);
    if (!providers.length) {
      this.store.patch(username, id, { status: 'error', error: '还没配好对话模型，暂时汇编不了知识库（请先在「模型」里配一个可用模型）' });
      this.runtimes.delete(id);
      return;
    }

    const files: KbCompileFile[] = [];
    let saveError = ''; // 成品 Word 为什么没存下

    // —— spawn 引擎 knowledge-base ——
    // 目录、解释器、环境变量与对话引擎同一处真源：各拼一份会漏掉受保护的数据根和「不读用户目录里的 Python 库」这两项
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'knowledge-base'], { cwd: engineDir, env: childEnv, windowsHide: true });
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: '启动汇编引擎失败：' + (e as Error).message });
      this.runtimes.delete(id);
      return;
    }
    rt.child = child;

    // —— 无进展看门狗（用户 2026-07-21 真机坑「整理了十几个小时还没好」）：引擎子进程可能挂在一次永不返回的
    //   模型调用上（服务端慢滴漏·socket 级超时永不触发）。任何事件都刷新计时；连续 30 分钟零事件＝卡死，
    //   杀子进程并如实标错（已做的不丢·点「继续整理」接着来），绝不让一条任务无声挂十几个小时。
    let lastEventAt = Date.now();
    let checkpointSeq = task.checkpointSeq || 0;
    const watchdog = setInterval(() => {
      if (!this.runtimes.has(id) || rt.cancelled) {
        clearInterval(watchdog);
        return;
      }
      if (Date.now() - lastEventAt > 30 * 60 * 1000) {
        clearInterval(watchdog);
        log.warn(`任务 ${id} 连续 30 分钟零事件，开始有界交接重启`);
        void this.restartAfterHandoff(task, rt, '连接卡死');
      }
    }, 60 * 1000);
    watchdog.unref();

    const finalize = (): void => {
      clearInterval(watchdog);
      this.autoRetries.delete(id); // 做完了清零重连账
      if (!this.runtimes.has(id) || rt.cancelled) return;
      const t = this.store.get(username, id);
      if (!t || !t.files.length) {
        // 走到 done 却一份 Word 都没存下：当异常处理（绝不留个「完成」却空手而归的任务）。
        this.store.patch(username, id, { status: 'error', error: saveError ? `成品 Word 没能存下，处理好后点「继续整理」：${saveError}` : '汇编结束却没拿到成品 Word，请重试' });
        this.runtimes.delete(id);
        return;
      }
      this.store.patch(username, id, {
        status: 'done',
        message: buildKbCompileDoneMessage({
          fileName: t.files[0].name,
          datRecovered: t.datRecovered,
          datUndecodable: t.datUndecodable,
          imgDescribed: t.imgDescribed,
          scanpdfRecognized: t.scanpdfRecognized,
          copyFailed: t.copyFailed,
        }),
        finishedAt: Date.now(),
      });
      this.runtimes.delete(id);
      log.info(`整理成知识库完成：用户 ${username} →「${t.kbType}知识库」${t.files.length} 份 → 媒体目录`);
    };

    const handleEvent = (ev: KbCompileEvent): void => {
      // 旧尝试的 stdout 可能在新进程起来后才吐尾部事件；运行时身份先挡住所有旧事件。
      if (this.runtimes.get(id) !== rt) return;
      // run_id 只用于引擎活跃/进度类事件；文件、统计、done 仍保持旧协议兼容。
      const scoped = ev.type === 'heartbeat' || ev.type === 'status' || ev.type === 'progress' || ev.type === 'recoverable_restart';
      if (scoped && ev.run_id !== runId) return;
      if (ev.type === 'heartbeat' || ev.type === 'status' || ev.type === 'progress') lastEventAt = Date.now();
      if (rt.cancelled) return; // 谁标的 cancelled 谁已经在停它了；这里再发一次信号反而会打断它收尾
      if (ev.type === 'heartbeat') {
        return;
      } else if (ev.type === 'progress') {
        const nextSeq = Math.max(0, Number(ev.checkpoint_seq) || 0);
        const generation = String(ev.generation || '');
        if (!generation) return;
        const before = this.store.get(username, id);
        this.store.applyProgress(username, id, {
          generation,
          checkpointSeq: nextSeq,
          stage: String(ev.stage || ''),
          completed: Math.max(0, Number(ev.completed) || 0),
          total: Math.max(0, Number(ev.total) || 0),
        });
        if (before?.checkpointGeneration === generation && nextSeq > checkpointSeq) {
          checkpointSeq = nextSeq;
          this.autoRetries.delete(id); // 同代 durable checkpoint 前进才清重试账；换代 seq=0 不冒充进展
        } else if (before?.checkpointGeneration !== generation) {
          checkpointSeq = nextSeq;
        }
      } else if (ev.type === 'status') {
        this.store.patch(username, id, { message: String(ev.text || '').slice(0, 300) });
      } else if (ev.type === 'file') {
        const display = (ev.name || `${task.kbType}知识库`) + (ev.ext ? '.' + ev.ext : '.docx');
        try {
          const url = this.media.saveFileB64(profileDir, ev.b64 || '', ev.ext || 'docx', ev.mime || DOCX_MIME, display);
          files.push({ name: display, url });
          this.store.patch(username, id, { files: [...files] });
        } catch (e) {
          // 成品 Word 没能存下：files 仍空，下面 finalize 会按异常处理（绝不留个「完成」却空手而归的任务）。
          saveError = (e as Error).message;
          log.warn('成品 Word 落盘失败：' + saveError);
        }
        // 同一份成品 Word 再落进用户那个资料文件夹（与分类件 / 提取的 md 并排，用户要「都在一个文件夹」）——
        // 纯旁路·try/catch 包死·失败绝不连累上面的同源下载（那才是主路径·下载与导入都不靠它）。
        try {
          const folder = this.userOutDir(task.dir);
          if (folder && ev.b64) {
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(path.join(folder, clampFileName(display)), Buffer.from(ev.b64, 'base64'));
          }
        } catch (e) {
          log.warn('成品 Word 落用户资料文件夹失败（不影响同源下载）：' + (e as Error).message);
        }
        // 成品整本正文 markdown 落本任务目录（供「一键导入知识库」切条入库）——与 Word 下载互不影响、失败只是导入会读不到。
        if (typeof ev.text === 'string' && ev.text.trim()) {
          try {
            const d = this.taskDir(id);
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, 'book.md'), ev.text, 'utf-8');
          } catch (e) {
            log.warn('成品正文落盘失败（不影响出 Word，仅一键导入会读不到）：' + (e as Error).message);
          }
        }
      } else if (ev.type === 'kb_stats') {
        this.store.patch(username, id, {
          materialsDir: ev.materials_dir || undefined,
          filesCount: ev.files || files.length,
        });
      } else if (ev.type === 'materials_stats') {
        // 归集/抽取阶段透出的战果——记到任务上，finalize 时在「知识库已生成」那句里如实告诉用户。
        // 归集和识图各来一条，只带自己的那几项：没带的保持原样，当成 0 会把前一条的盖掉
        const t = this.store.get(username, id);
        this.store.patch(username, id, {
          datRecovered: ev.dat_recovered ?? t?.datRecovered,
          datUndecodable: ev.dat_undecodable ?? t?.datUndecodable,
          copyFailed: ev.copy_failed ?? t?.copyFailed,
          imgDescribed: ev.img_described ?? t?.imgDescribed,
          scanpdfRecognized: ev.scanpdf_recognized ?? t?.scanpdfRecognized,
        });
      } else if (ev.type === 'done') {
        finalize();
      } else if (ev.type === 'recoverable_restart') {
        clearInterval(watchdog);
        void this.restartAfterHandoff(task, rt, '模型调用超时');
      } else if (ev.type === 'error') {
        clearInterval(watchdog);
        this.autoRetries.delete(id);
        if (this.runtimes.has(id)) {
          this.store.patch(username, id, { status: 'error', error: isDiskFull(ev.error || '') ? '磁盘满了，没能汇编完。腾出空间后点「继续整理」' : (ev.error || '汇编出错').slice(0, 400) });
          this.runtimes.delete(id);
        }
        stopEngineTree(child);
      }
    };

    const stdout = child.stdout;
    onChildLines(stdout, (line) => {
        let ev: KbCompileEvent;
        try {
          ev = JSON.parse(line) as KbCompileEvent;
        } catch {
          return; // 非 JSON 行（极少）跳过
        }
        handleEvent(ev);
    });
    child.stderr.on('data', () => {});
    child.on('error', (e) => {
      // ★ 运行时身份核对（用户 2026-08-03 真机坑）：看门狗杀旧进程→立刻重续新进程，旧进程的 error/close
      //   随后到达时 runtimes 里已是**新**运行时——不加身份核对就会把新进程误标 error 并删掉（真机：新引擎
      //   正在好好跑、任务却被写成「汇编意外中断」、消息冻结、done 事件被丢弃、新引擎成孤儿）。只有我自认账才收口。
      if (this.runtimes.get(id) === rt) {
        this.store.patch(username, id, { status: 'error', error: '汇编引擎错误：' + e.message });
        this.runtimes.delete(id);
      }
    });
    child.on('close', () => {
      clearInterval(watchdog);
      removeDirOfDeletedTask(this.store, id, this.taskDir(id)); // 任务已经删了的：引擎退出前又建出来的断点目录，到这时才删得干净
      setTimeout(() => {
        // 进程意外退出而没收到 done/error（如崩溃）→ 标记中断，请用户重试（重跑即重新汇编一份）。
        // 身份核对同 error 分支：在册运行时已被重续的新进程顶替时，旧进程的 close 绝不许误伤它。
        if (this.runtimes.get(id) === rt && !rt.cancelled) {
          this.store.patch(username, id, { status: 'error', error: '汇编意外中断（引擎进程提前退出）——请重新点「整理成知识库」重试' });
          this.runtimes.delete(id);
        }
      }, 300);
    });

    // —— 把汇编参数喂给引擎（payload 怎么拼见纯函数 buildKbCompilePayload，含两入口分水岭 extract_only）——
    try {
      const payload = buildKbCompilePayload(task, providers, { checkpointDir, runId });
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: '无法启动汇编：' + (e as Error).message });
      this.runtimes.delete(id);
    }
  }
}
