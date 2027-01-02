import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { hasRunningTaskOf, markUnfinishedOnReboot, runTask, sweepTaskDirs } from '../core/task-store.js'; // 重启收尾单源（四族 executor 同款·2026-08-30）
import { buildProviders, runEngineChatText, engineSpawnConfig, onChildLines, stopEngineTree } from '../core/engine-run.js';
import { createLogger } from '../core/logger.js';
import type { ModelStore } from '../models/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
import { KbTaskStore, type KbTask, type KbTaskInput } from './store.js';
import { TaskTextCache } from './task-text-cache.js';
import { reduceSig, saveReduceCkpt, loadReduceCkpt } from './reduce-checkpoint.js';
import { batchKey, keepOnlyParts, noteSources, readBook, readDone, readParts, reconcile, rewindParts, sourcesOf, writePart, type DoneBatch, type SourceFile } from './parts.js';
import { gatewayCreateEntries, gatewayReplaceEntries, gatewayWrittenChange, gatewayWrittenOf, type KnowledgeScope } from '../knowledge/gateway.js';
import { isBusyError, isDiskFull, writeTextAtomic } from '../core/safe-store.js';

const log = createLogger('kbtask');

interface RunHandle {
  cancelled: boolean;
  cache?: TaskTextCache;
  child?: ChildProcessWithoutNullStreams;
}

interface ExtractEvent {
  type?: string;
  total?: number;
  done?: number;
  seq?: number;
  files?: string[];
  text?: string;
  files_done?: number;
  message?: string;
  error?: string;
}

const REDUCE_BUDGET = 50000; // 每次"汇总"喂给模型的片段总字数预算（留足上下文）
// 单次 map/reduce 模型调用的超时（用户 2026-08-11「批量整理也要防挂死」）：runEngineChatText 内置超时会杀子进程，
//   防某批调用挂在永不返回的模型上（服务端慢滴漏、socket 级超时永不触发）导致 inFlight 永不减、stdout 永不 resume、整条任务无声卡死。
//   单次模型调用引擎侧硬上限约 5 分钟，这里给 10 分钟裕量（大批合并可能较慢），超时即当"本批失败"走既有兜底（重试/拼接不丢内容）。
const KB_CALL_TIMEOUT_MS = 10 * 60_000;
// 每个执行实例固定用户、资料范围和模型链。只复用纯文本整理结果，不缓存聊天、工具操作或错误。
function organizeText(rt: RunHandle, providers: unknown[], prompt: string) {
  return (rt.cache ??= new TaskTextCache()).get(prompt, async () => {
    const { text, error } = await runEngineChatText(
      { providers, messages: [{ role: 'user', content: prompt }], plainText: true },
      { timeoutMs: KB_CALL_TIMEOUT_MS, lane: 'batch' },
    );
    return error || !text.trim() ? '' : text;
  });
}

export const KB_MAX = 1950000; // 单条知识库正文上限（后端 200 万，留余量）

/**
 * 批量整理的并发度 = 同时跑的本机 AI 进程数（每片段 spawn 一个引擎进程调模型）——**瓶颈在本机 CPU/内存**，不是模型 API 的 500/2500。
 * **按本机实际能承受的动态定、绝不写死**（要打包给别人用、还要上云端服务器）：取 **CPU 核数** 与 **可用内存预算**（每并发约 0.2GB、给系统/应用/浏览器留 2GB 余量）的**较小者**，
 * 下限 1——大机器/大内存自动升（按满核数）、小机 / 云 VPS 自动降，免用户手选。运维想显式指定可用环境变量 OWLAGENT_KB_MAX_CONC（云端按服务器规格设最稳）。大模型并发上限远高于此、不会被它卡。
 */
function autoConcurrency(): number {
  const envMax = Number(process.env.OWLAGENT_KB_MAX_CONC);
  if (Number.isFinite(envMax) && envMax >= 1) return Math.floor(envMax); // 运维/打包显式指定优先
  let cores = 4;
  let totalGB = 8;
  try {
    cores = os.cpus().length || 4;
  } catch {
    cores = 4;
  }
  try {
    totalGB = os.totalmem() / 1e9 || 8;
  } catch {
    totalGB = 8;
  }
  const byMem = Math.floor(Math.max(0, totalGB - 2) / 0.2); // 内存能开几个本机 AI 进程（每个约 0.2GB、留 2GB 余量）
  return Math.max(1, Math.min(cores, byMem)); // 核数与内存取小：按满核数、但内存不够就自动降
}

/**
 * 「本机文件夹批量整理→知识库」长任务编排（篇18 大需求）：
 *  · spawn 引擎 extractdir 流式吐批 → 每批**并发**送模型提炼(map)，结果写**临时分段文件**（持久、可续跑、不堆内存）；
 *  · 全部提炼完 → **分层汇总(reduce)**：把所有分段合并、去重、精炼成**一篇**连贯文档（按目标字数收口）；
 *  · **最终只往知识库存这一篇**（不再每批一条，避免知识库塞进成百上千碎条目——用户 2026-06-16）；
 *  · 临时分段文件成功后清理；可中止、可从断点续跑（map 跳过已处理文件、reduce 从临时分段重跑）；
 *  · 有几批没整理成的，先把整理好的入库，断点和分段留着：点「续跑」只补没整理成的，重新汇总后就地更新原来那一篇；
 *    更新之前按原文指纹对账，上次整理进去的内容这次少了任何一样，就不动原来那篇。
 */
export class KbTaskManager {
  private runtimes = new Map<string, RunHandle>();
  constructor(
    private store: KbTaskStore,
    private modelStore: ModelStore,
    private knowledge: KnowledgeStore,
    private knowledgeVec: KnowledgeVectorIndex,
    private appDataRoot: string,
  ) {}

  /** 服务重启后：把上次没跑完的任务标记为「暂停」，等用户点「续跑」从断点继续（不自动猛跑、避免重启即抢资源）。 */
  recoverOnBoot(): void {
    markUnfinishedOnReboot(this.store, 'paused', '服务重启过，已暂停——点「续跑」从断点接着整理');
    sweepTaskDirs(this.partsRoot(), this.store.knownIds()); // 任务记录已经没了（满员时腾掉的、删到一半退出的），留着的分段在这里收掉
  }

  list(username: string): KbTask[] {
    return this.store.list(username);
  }
  get(username: string, id: string): KbTask | undefined {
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

  start(username: string, workspaceKey: string, input: KbTaskInput): KbTask | null {
    const task = this.store.create(username, workspaceKey, input);
    if (!task) return null;
    this.launch(task);
    return task;
  }

  private launch(task: KbTask): void {
    runTask(this.store, this.runtimes, task, (t) => this.run(t));
  }

  resume(username: string, id: string): KbTask | null {
    const t = this.store.get(username, id);
    if (!t) return null;
    // 只认「运行时真的在册」才算在跑（与 kbcompile、materials 同一口径）：库里写着进行中、引擎早没了的，点「续跑」要拉得起来
    if (this.runtimes.has(id) || (t.status === 'done' && !t.retryable)) return t;
    const blocked = this.retryBlocked(t);
    if (blocked) return this.store.patch(username, id, { message: blocked, error: t.status === 'error' ? blocked : undefined }); // 界面先看 error，不换掉就看不到这句
    const resumed = this.store.patch(username, id, { status: 'running', phase: t.status === 'done' ? 'mapping' : t.phase, finishedAt: undefined, error: undefined, message: '续跑中：从断点接着整理…' });
    if (resumed) this.launch(resumed);
    return resumed;
  }

  /** 入过库、来补那几批的，先看补得成补不成：补不成就说清楚原因，不白花模型调用。补到一半停下的也要看，用户可能在这期间改了那篇。 */
  private retryBlocked(t: KbTask): string | undefined {
    const finished = t.status === 'done';
    // 汇总稿写好、只差入库的放行：可能上次已经换好了、只是没来得及记账，入库那一步认得出来；这时也不用再花模型调用
    if (!finished && fs.existsSync(path.join(this.partsDir(t.id), 'final.md'))) return undefined;
    const change = t.stored && gatewayWrittenChange({ knowledge: this.knowledge }, this.scopeOf(t), t.stored.entries);
    if (change) {
      const what = change === 'edited' ? '改过了，续跑会盖掉你的修改' : '删掉了，续跑会把它又加回来';
      return `没有续跑：知识库里的「${t.kbTitle}」你已经${what}。想要补齐后的内容，请把这个文件夹重新整理一次，会另存成一篇`;
    }
    if (!finished) return undefined; // 中途停下的，汇总断点还要接着用，不能清
    try {
      keepOnlyParts(this.partsDir(t.id));
      return undefined;
    } catch (e) {
      return `没有续跑：断点里的文件动不了（${(e as Error).message}）。多半是正被别的程序打开，稍后再点一次「续跑」`;
    }
  }

  private scopeOf(t: KbTask): KnowledgeScope {
    return { account: t.username, workspaceKey: t.workspaceKey, channel: 'kbtask' };
  }

  cancel(username: string, id: string): KbTask | null {
    // ★T106·先验权后动作：runtimes 与 kbtask-parts 都只按任务 id 键控——必须先确认这任务真是这个用户的，
    // 才允许碰运行时（杀进程）或磁盘。修复前：B 拿 A 的 id 调 cancel 会先杀掉 A 正在跑的引擎子进程，
    // 之后才在 store.patch 拿不到而返回 null——副作用先于拒绝。与 chatlog/kbcompile/materials 三族同形。
    const owned = this.store.get(username, id);
    if (!owned) return null;
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.cancelled = true;
      if (rt.child) stopEngineTree(rt.child);
      this.runtimes.delete(id);
    }
    return this.store.patch(username, id, { status: 'cancelled', message: '已中止（可点「续跑」从断点继续）' });
  }

  /** ★T106·RWR-S01：跨用户按 id 找任务归属（只回属主用户名、不回内容）——路由层统一验权/审计用。 */
  ownerOf(id: string): string | undefined {
    return this.store.findById(id)?.username;
  }

  remove(username: string, id: string): boolean {
    // ★T106：同上——rmSync(partsDir(id)) 原先无条件执行，B 能把 A 的断点分段整目录删光（续跑从此断档）。
    if (!this.store.get(username, id)) return false;
    if (this.runtimes.has(id)) this.cancel(username, id); // 没在跑的不改状态：记录万一删不掉（磁盘满），还是原来的样子
    const ok = this.store.remove(username, id);           // 删不掉就在这里报错，断点还没动
    try {
      fs.rmSync(this.partsDir(id), { recursive: true, force: true });
    } catch {
      /* 下次启动时 sweepTaskDirs 会清 */
    }
    return ok;
  }

  private partsRoot(): string {
    return path.join(this.appDataRoot, 'kbtask-parts');
  }

  private partsDir(id: string): string {
    return path.join(this.partsRoot(), id);
  }

  /** map 阶段：把一批原始资料提炼成"分段知识"。 */
  private mapPrompt(task: KbTask, batchText: string): string {
    const lines: string[] = [];
    lines.push(`你在帮用户把一批本地资料整理进「${task.kbTitle}」知识库。`);
    if (task.focus) lines.push(`重点关注：${task.focus}。与重点相关的内容要更细、更全；无关的可略。`);
    lines.push(
      '把下面这批资料**提炼成条理清晰、可检索的知识要点**：保留关键事实/数据/流程/话术/规定，去掉冗余、寒暄与无关内容；' +
        '用简洁中文「小标题 + 要点」组织。**只输出整理后的正文**，不要客套、不要解释你在做什么、不要提"这批资料"。',
    );
    lines.push('\n——以下是这批原始资料——\n');
    lines.push(batchText);
    return lines.join('\n');
  }

  /** reduce 阶段：把多段已整理内容合并成一篇连贯、不重复的知识库文档。 */
  private async reduceCall(group: string[], task: KbTask, providers: unknown[], isFinal: boolean, rt: RunHandle): Promise<string> {
    const lines: string[] = [];
    lines.push(`你在把已整理的多段知识，合并成「${task.kbTitle}」知识库的连贯内容。`);
    if (task.focus) lines.push(`重点关注：${task.focus}。`);
    if (isFinal && task.targetWords) lines.push(`这是最终汇总，请把篇幅控制在约 ${task.targetWords} 字。`);
    lines.push(
      '把下面这些片段**合并成一篇条理清晰、不重复的知识库文档**：相同主题归并、删掉重复、保留关键事实/数据/流程/话术；' +
        '用清晰的中文小标题 + 层级组织。**只输出正文**，不要客套、不要解释你在做什么。',
    );
    lines.push('\n——以下是各片段（用 --- 分隔）——\n');
    lines.push(group.join('\n\n---\n\n'));
    // plainText（2026-09-18）：后台纯文字加工——不给工具、不带对话助手守则与工具指南（每段少喂约 6 万字），结果原样交回
    //   （工具指南里「把资料整理成知识库＝必须调 make_knowledge_base_doc」恰好撞上这里的措辞；尾注 / 补写也不再混进知识正文）。
    const text = await organizeText(rt, providers, lines.join('\n'));
    return text || group.join('\n\n');
  }

  /** 分层汇总成一篇：反复把相邻片段按预算分组合并，直到只剩一篇；必要时按目标字数做最终精炼。 */
  private async reduceToOne(parts: string[], task: KbTask, providers: unknown[], rt: RunHandle, onMsg: (m: string) => void): Promise<string> {
    const CONC = autoConcurrency(); // 自动按本机匹配，免手选；不超模型并发上限（模型上限远高于本机可承受的进程数）
    const dir = this.partsDir(task.id);
    const sig = reduceSig(parts); // 源分段签名：续跑时源没变才认断点，变了就从头汇总（非回归）
    let cur = parts.slice();
    let round = 0;
    const saved = loadReduceCkpt(dir, sig);
    if (saved) {
      // 上次汇总到一半被停下——从已落盘的那一轮接着合，省掉重复的模型调用（绝不从头重来）。
      cur = saved.segments;
      round = saved.round;
      onMsg(`正在汇总成一篇（接上次断点：已完成第 ${round} 轮，余 ${cur.length} 段继续）…`);
    }
    while (cur.length > 1 && !rt.cancelled) {
      round += 1;
      onMsg(`正在汇总成一篇（第 ${round} 轮，合并 ${cur.length} 段）…`);
      // 按预算把相邻片段分组
      const groups: string[][] = [];
      let i = 0;
      while (i < cur.length) {
        const g = [cur[i]];
        let len = cur[i].length;
        i += 1;
        while (i < cur.length && len + cur[i].length + 8 <= REDUCE_BUDGET) {
          g.push(cur[i]);
          len += cur[i].length + 8;
          i += 1;
        }
        groups.push(g);
      }
      if (groups.length >= cur.length) {
        // 没法再合并（每段都超预算）→ 直接拼接收口，避免死循环
        break;
      }
      // 同一层各组并发合并（提速）
      const next: string[] = new Array(groups.length);
      let gi = 0;
      const workers = Array.from({ length: Math.min(CONC, groups.length) }, async () => {
        while (!rt.cancelled) {
          const k = gi++;
          if (k >= groups.length) return;
          const g = groups[k];
          next[k] = g.length === 1 ? g[0] : await this.reduceCall(g, task, providers, false, rt);
        }
      });
      await Promise.all(workers);
      if (rt.cancelled) return '';
      cur = next;
      saveReduceCkpt(dir, sig, round, cur); // 每完成一轮即落盘：中途停可从这一轮之后续合，不必从头
    }
    let final = cur.join('\n\n');
    const target = task.targetWords && task.targetWords > 0 ? task.targetWords : 0;
    if (!rt.cancelled && target && final.length > target * 1.5 && final.length <= REDUCE_BUDGET) {
      onMsg('正在做最终精炼…');
      const condensed = await this.reduceCall([final], task, providers, true, rt);
      if (condensed.trim()) final = condensed;
    }
    return final;
  }

  /** reduce 阶段总流程：读临时分段 →（续跑补齐的先对账，没有更全就不动原来那篇）→ 汇总成一篇 → 只入库这一篇（续跑补齐的，就地更新原来那一篇）→ 清理临时分段。 */
  private async reducePhase(task: KbTask, live: KbTask, rt: RunHandle, providers: unknown[]): Promise<void> {
    const { username, id } = task;
    const dir = this.partsDir(id);
    const finalPath = path.join(dir, 'final.md');
    const last = live.stored; // 有值＝之前入过库，这次是来补齐的
    let failed = live.batchErrors; // 还有几批没整理成
    let missed = live.missed ?? []; // 是哪几批
    let unseen = 0; // 其中有几批，这次连原文都没读到
    let at = { files: live.checkpointFiles, part: live.checkpointPart ?? live.partNo }; // 下次「续跑」从哪里读起
    /**
     * 收工：账记进盘了才清理，没记进去就等补存成功再清。retry＝还有没整理成的批次、能补：只清汇总稿，断点和分段留给「续跑」；
     * 否则整个目录都清掉。清理没成不要紧，续跑前和删任务时都会再清。
     */
    const finish = (message: string, fields: Partial<KbTask> = {}, retry = failed > 0): void => {
      this.store.patch(username, id, {
        status: 'done',
        phase: 'done',
        filesProcessed: Math.max(live.filesProcessed, live.totalFiles),
        batchErrors: failed,
        missed: undefined,
        checkpointFiles: at.files,
        checkpointPart: at.part,
        message,
        finishedAt: Date.now(),
        ...fields,
        ...(retry ? { retryable: true } : { retryable: undefined, stored: undefined }),
      });
      this.runtimes.delete(id);
      this.store.whenSaved(id, () => {
        const now = this.store.get(username, id);
        if (!now || now.status !== 'done') return; // 等补存的时候用户又点了续跑，那一趟还要用
        try {
          if (retry) keepOnlyParts(dir);
          else fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }, username);
    };
    const leftover = (): string =>
      failed ? `，${failed} 批没整理成${unseen ? `（其中 ${unseen} 批的原文这次没读到）` : ''}——点「续跑」会接着重试这几批` : '';
    try {
      this.store.patch(username, id, { phase: 'reducing', message: '文件提取完成，正在汇总成一篇知识库文档…' });
      let finalDoc = '';
      const parts = readParts(dir);
      const keys = [...new Set(parts.map((p) => p.key))];
      if (fs.existsSync(finalPath)) {
        finalDoc = fs.readFileSync(finalPath, 'utf8');
      } else {
        if (last) {
          const { fuller, gone, waiting } = reconcile(readBook(dir), last, keys, missed);
          if ((gone.length || waiting.length) && task.checkpointFiles > 0) {
            // 断点记的是「跳过前几个文件」，前面少了文件，后面的就挪进了跳过的范围。先退回上次入库时的断点重读，还没读到就从头读，读完再下结论。
            // 整理好的都留着，同一批原文再来不用再调模型
            const from = task.checkpointFiles > last.files ? last.files : 0;
            const again = this.store.patch(username, id, { phase: 'mapping', checkpointFiles: from, checkpointPart: last.part, message: '续跑中：再核对一遍前面的文件…' });
            this.runtimes.delete(id);
            if (again) this.launch(again);
            return;
          }
          unseen = waiting.length;
          failed += unseen;
          missed = [...missed, ...waiting];
          if (unseen || !fuller) at = { files: last.files, part: last.part }; // 有原文没读到，断点不能停在它后面，退回上次的；整理好的都留着，重读不用再调模型
          if (gone.length) {
            const names = [...new Set(gone.map((x) => x.path).filter(Boolean))];
            const what = names.length ? `${names.length} 个文件（比如「${shortFile(names[0])}」）` : `${gone.length} 批`;
            finish(
              `没有更新知识库里那篇：上次整理进去的内容，有 ${what}这次没读到一样的，换成新稿反而会变少。` +
                '文件要是改过、挪走了，或者暂时读不出来，恢复原样后再点「续跑」就会接着补；想按现在的文件来，请把这个文件夹重新整理一次，会另存成一篇',
              {},
              true,
            );
            return;
          }
          if (!fuller) {
            finish(`${failed ? '这次没能补得更全' : '没有要补的内容了'}，知识库里那篇保持原样${leftover()}`);
            return;
          }
        }
        if (!parts.length) {
          this.store.patch(username, id, { status: 'error', error: failed ? `${failed} 批资料都没整理成，稍后点「续跑」再试一次` : '没提取到可整理的内容（文件夹里可能没有可读文档）' });
          this.runtimes.delete(id);
          return;
        }
        // 汇总稿写好、没来得及入库就退出的，下次直接入库，不再读文件夹：缺哪几批、从哪里接着读，现在就要记下
        this.store.patch(username, id, { batchErrors: failed, missed, checkpointFiles: at.files, checkpointPart: at.part });
        finalDoc = await this.reduceToOne(parts.map((p) => p.text), task, providers, rt, (m) => this.store.patch(username, id, { message: m }));
        if (rt.cancelled) return; // 汇总途中被中止或删除：不许把「已中止」改成出错，也不许把已删掉的目录又写出来
        if (!finalDoc.trim()) {
          this.store.patch(username, id, { status: 'error', error: '汇总没产出内容' });
          this.runtimes.delete(id);
          return;
        }
        writeTextAtomic(finalPath, finalDoc);
      }
      if (rt.cancelled) return;
      const deps = { knowledge: this.knowledge, vectorIndex: this.knowledgeVec };
      const input = {
        title: task.kbTitle,
        content: finalDoc,
        tags: task.tags,
        source: `${task.kbTitle}（本机文件夹整理）`,
      };
      const options = { batchId: id, maxChars: KB_MAX };
      const result = last
        ? gatewayReplaceEntries(deps, this.scopeOf(task), input, last.entries, options)
        : gatewayCreateEntries(deps, this.scopeOf(task), input, options);
      if (result.reason === 'edited' || result.reason === 'removed') {
        const what = result.reason === 'edited' ? '改过' : '删掉';
        finish(`整理好了，但没有存进知识库：「${task.kbTitle}」在这期间被你${what}了，没有动它。想要新整理的内容，请把这个文件夹重新整理一次，会另存成一篇`, {}, false);
        return;
      }
      if (!result.complete) {
        const where = result.failedPart ? `第 ${result.failedPart}/${result.total} 部分` : '知识条目';
        this.store.patch(username, id, {
          status: 'error',
          phase: 'reducing',
          entriesCreated: result.entries.length,
          error: `知识入库未完成（${where}：${result.reason || 'write_failed'}）——续跑只补缺失部分`,
        });
        this.runtimes.delete(id);
        return;
      }
      finish(`完成：${last ? '补好后更新了原来那篇' : '整理成 1 篇'}知识库文档（约 ${finalDoc.length.toLocaleString()} 字，${result.total} 个部分）${leftover()}`, {
        entriesCreated: result.entries.length,
        stored: { entries: gatewayWrittenOf(result.entries), keys, missed, ...at },
      });
      log.info(`知识库整理完成：用户 ${username}「${task.kbTitle}」→ ${result.total} 个知识部分（${finalDoc.length} 字，来自 ${parts.length} 段）`);
    } catch (e) {
      if (this.runtimes.get(id) !== rt) return; // 已被中止，或者用户又点了续跑：册子里那份是别人的
      const error = isDiskFull(e) ? '磁盘满了，没能写完。腾出空间后点「续跑」，会从断点接着做'
        : isBusyError(e) ? '要写的文件正被别的程序占用，或者设成了只读，没能写完。放开后点「续跑」，会从断点接着做'
        : '汇总出错：' + (e as Error).message;
      this.store.patch(username, id, { status: 'error', error });
      this.runtimes.delete(id);
    }
  }

  private async run(task: KbTask): Promise<void> {
    const rt: RunHandle = { cancelled: false };
    this.runtimes.set(task.id, rt);
    const { username, workspaceKey: _wk, id } = task;

    const providers = buildProviders(this.modelStore, username);
    if (!providers.length) {
      this.store.patch(username, id, { status: 'error', error: '没有可用的模型，请先在「模型」里配置默认模型' });
      this.runtimes.delete(id);
      return;
    }

    const dir = this.partsDir(id);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ignore */
    }

    if (fs.existsSync(path.join(dir, 'final.md'))) {
      // 汇总稿已经写好、只差入库：直接接着入库，不用再读一遍文件夹
      await this.reducePhase(task, { ...task }, rt, providers);
      return;
    }

    // 从断点接着跑：没整理成的批次都在断点后面，会全部重来，所以失败数从零数起
    const keep = task.checkpointPart ?? task.partNo;
    const book = readBook(dir);
    const missed: string[] = [];
    let done: Map<string, DoneBatch>;
    let live: KbTask;
    try {
      const parts = rewindParts(dir, keep);
      done = parts.done;
      const from: Partial<KbTask> = { partNo: parts.kept, checkpointPart: parts.kept, batchErrors: 0, missed };
      if (parts.kept < keep) {
        log.warn(`任务 ${id} 断点以内的分段缺了，从头读文件夹`);
        Object.assign(from, { checkpointFiles: 0, filesProcessed: 0 });
        if (task.stored) from.stored = { ...task.stored, files: 0, part: 0 }; // 分段重新编了号，上次入库时的断点对不上了
      }
      task = { ...task, ...from }; // task 记的是这一趟从哪里读起，live 随着进度往前走
      live = { ...task };
      this.store.patch(username, id, from);
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: `断点里的分段动不了（${(e as Error).message}）。多半是正被别的程序打开，稍后再点「续跑」` });
      this.runtimes.delete(id);
      return;
    }
    let lastPersist = 0;
    const persist = (fields: Partial<KbTask>, force = false): void => {
      Object.assign(live, fields);
      const now = Date.now();
      if (force || now - lastPersist > 1200) {
        lastPersist = now;
        this.store.patch(username, id, fields);
      }
    };

    // —— spawn 引擎 extractdir ——
    // 目录、解释器、环境变量与对话引擎同一处真源：各拼一份会漏掉受保护的数据根和「不读用户目录里的 Python 库」这两项
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'extractdir'], { cwd: engineDir, env: childEnv, windowsHide: true });
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: '启动提取引擎失败：' + (e as Error).message });
      this.runtimes.delete(id);
      return;
    }
    rt.child = child;

    const CONC = autoConcurrency(); // 自动按本机匹配，免手选；不超模型并发上限（模型上限远高于本机可承受的进程数）
    let inFlight = 0;
    let paused = false;
    let walkDone = false;
    let reduceStarted = false;
    let childClosed = false; // 提取引擎已经退出，它吐的最后几行也处理完了
    const buffer = new Map<number, { text: string; filesDone: number; key: string; sources: SourceFile[] }>();
    let nextWrite = 1;

    // 这一趟还算不算数：册子里登记的就是它、也没被中止。中止后又续跑时，旧引擎迟到的事件、error、close 都不许动新的那一趟
    const current = (): boolean => this.runtimes.get(id) === rt && !rt.cancelled;

    const stdout = child.stdout; // 背压 pause/resume 由 maybePause/maybeResume 按流控（分帧走 onChildLines·内部自 setEncoding）

    const maybePause = (): void => {
      if (!paused && inFlight + buffer.size >= CONC) {
        stdout.pause();
        paused = true;
      }
    };
    const maybeResume = (): void => {
      // 一批都没在飞时必须放行：中间丢过一行，后面的批次会一直排在 buffer 里，光看个数就再也读不到引擎后面的话了
      if (paused && (inFlight === 0 || inFlight + buffer.size < CONC) && !rt.cancelled) {
        stdout.resume();
        paused = false;
      }
    };
    const maybeStartReduce = (): void => {
      if (walkDone && inFlight === 0 && buffer.size === 0 && !reduceStarted && current()) {
        reduceStarted = true;
        void this.reducePhase(task, live, rt, providers);
      }
    };
    /**
     * 提取引擎退出了、汇总却开始不了（没说「提取完了」，或者中间丢过一批）→ 标成可续跑。
     * 引擎退出时、每一批做完时都要问一遍：只在退出那一刻问，那时还有批次在等模型的话，之后就再也没人收尾，任务一直停在「整理中」。
     * 不看 buffer 空不空：断点只推进到连续写成的那一批，还排着队的续跑时会重做，不会丢。
     */
    const settleInterrupted = (): void => {
      if (!childClosed || reduceStarted || inFlight > 0 || !current()) return;
      this.store.patch(username, id, { status: 'paused', message: '提取意外中断，可点「续跑」从断点继续' });
      this.runtimes.delete(id);
    };

    /** 磁盘满了：再往下读，每一批都存不下来，只是白花模型调用。停在断点上，等用户腾出空间再续跑。 */
    const pauseForDisk = (): void => {
      rt.cancelled = true;
      stopEngineTree(child);
      this.runtimes.delete(id);
      this.store.patch(username, id, { status: 'paused', message: '磁盘满了，整理好的内容存不下来，先停在这里。腾出空间后点「续跑」，会从断点接着做' });
    };

    // 有序写临时分段：把 buffer 里连续的 nextWrite 依次写成 part 文件（保证断点单调、续跑不丢/少重）。
    // 2026-08-23 评审修复（主张②属实）：断点只在「分段结果可靠落盘」后提交——模型失败/写盘失败的批次
    //   不进断点（断点停在缺口前·续跑从缺口起重跑＝失败批次可重放），绝不让失败资料被断点永久跳过。
    let checkpointGap = false; // 一旦出现失败批次：其后的成功批次也不再推进断点（保连续覆盖）
    const drainWrite = (): void => {
      const now = this.runtimes.get(id);
      if (now && now !== rt) return; // 出错后用户又点了续跑：新的一趟按同样的编号写分段、记断点，这里再写就把它的盖掉了
      while (buffer.has(nextWrite)) {
        const item = buffer.get(nextWrite)!;
        buffer.delete(nextWrite);
        noteSources(dir, book, item.key, item.sources);
        let written = false;
        if (!rt.cancelled && item.text.trim() && done.get(item.key)?.counted) {
          written = true; // 断点以内已经存着这一批（一个大文件拆成几批、停在中间时会遇到）
        } else if (!rt.cancelled && item.text.trim()) {
          live.partNo += 1;
          try {
            writePart(dir, live.partNo, item.key, item.text);
            written = true;
          } catch (e) {
            if (isDiskFull(e)) return pauseForDisk();
            live.batchErrors += 1;
            missed.push(item.key);
          }
        } else if (!item.text.trim()) {
          live.batchErrors += 1; // 该批没提炼出内容
          missed.push(item.key);
        }
        if (written) {
          if (!checkpointGap) live.checkpointFiles = Math.max(live.checkpointFiles, item.filesDone);
          if (!checkpointGap) live.checkpointPart = live.partNo;
        } else {
          checkpointGap = true; // 缺口出现：断点停在缺口前，续跑重跑缺口批次（绝不静默跳过）
        }
        nextWrite += 1;
        persist({ partNo: live.partNo, checkpointFiles: live.checkpointFiles, checkpointPart: live.checkpointPart, batchErrors: live.batchErrors }, true);
      }
    };

    const organize = async (seq: number, text: string, filesDone: number, files: readonly string[]): Promise<void> => {
      inFlight += 1;
      const key = batchKey(text);
      const sources = sourcesOf(text, files);
      try {
        if (rt.cancelled) return;
        const prompt = this.mapPrompt(task, text);
        let organized = await readDone(done.get(key)); // 上次整理好的，直接用
        // 失败重试一次（隔 3s）：长任务里某批遇到瞬时网络/限流时不至于直接丢内容。
        for (let attempt = 1; attempt <= 2 && !organized && !rt.cancelled; attempt += 1) {
          organized = await organizeText(rt, providers, prompt);
          if (organized) break;
          if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
        }
        if (rt.cancelled) return;
        buffer.set(seq, { text: organized, filesDone, key, sources });
      } catch {
        buffer.set(seq, { text: '', filesDone, key, sources });
      } finally {
        inFlight -= 1;
        drainWrite();
        maybeResume();
        maybeStartReduce();
        settleInterrupted();
      }
    };

    const handleEvent = (ev: ExtractEvent): void => {
      if (!current()) return; // 被中止的引擎：停它的那一处已经在收了，这里不再发信号打断它收尾
      if (ev.type === 'start') {
        persist({ totalFiles: ev.total || 0, phase: 'mapping', message: '正在遍历文件夹、逐批提炼…' }, true);
      } else if (ev.type === 'progress') {
        persist({ filesProcessed: Math.max(live.checkpointFiles, ev.done || 0) });
      } else if (ev.type === 'batch') {
        const files = Array.isArray(ev.files) ? ev.files : [];
        if (files.length) persist({ currentFile: shortFile(files[files.length - 1]) });
        void organize(ev.seq || 0, ev.text || '', ev.files_done || 0, files);
        maybePause();
      } else if (ev.type === 'done') {
        walkDone = true;
        maybeStartReduce();
      } else if (ev.type === 'error') {
        this.store.patch(username, id, { status: 'error', error: ev.message || ev.error || '提取出错' });
        this.runtimes.delete(id);
        stopEngineTree(child);
      }
    };

    onChildLines(stdout, (line) => {
        let ev: ExtractEvent;
        try {
          ev = JSON.parse(line) as ExtractEvent;
        } catch {
          return; // 非 JSON 行（极少）跳过
        }
        handleEvent(ev);
    });
    child.stderr.on('data', () => {});
    child.on('error', (e) => {
      if (current()) {
        this.store.patch(username, id, { status: 'error', error: '提取引擎错误：' + e.message });
        this.runtimes.delete(id);
      }
    });
    child.on('close', () => {
      setTimeout(() => {
        childClosed = true;
        maybeStartReduce();
        settleInterrupted();
      }, 300);
    });

    try {
      child.stdin.write(
        JSON.stringify({ dir: task.folder, batch_chars: task.batchChars, max_file_mb: 300, skip_files: live.checkpointFiles || 0 }),
      );
      child.stdin.end();
    } catch (e) {
      this.store.patch(username, id, { status: 'error', error: '无法启动提取：' + (e as Error).message });
      this.runtimes.delete(id);
    }
  }
}

function shortFile(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts.slice(-2).join('/');
}
