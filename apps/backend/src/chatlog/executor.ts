import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { hasRunningTaskOf, markUnfinishedOnReboot, removeDirOfDeletedTask, runTask, sweepTaskDirs } from '../core/task-store.js'; // 重启收尾单源（四族 executor 同款·2026-08-30）
import path from 'node:path';
import fs from 'node:fs';
import { createLogger } from '../core/logger.js';
import type { MediaStore } from '../media/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
import { gatewayCreateEntries } from '../knowledge/gateway.js';
import { ChatlogTaskStore, PLATFORM_LABELS, type ChatlogTask, type ChatlogTaskInput, type ChatlogFile } from './store.js';
import type { ModelStore } from '../models/store.js';
import { buildProviders, engineSpawnConfig, onChildLines, stopEngineTree } from '../core/engine-run.js';

const log = createLogger('chatlog');

export const KB_MAX = 1950000; // 单条知识库正文上限（后端 200 万，留余量）
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

interface RunHandle {
  cancelled: boolean;
  child?: ChildProcessWithoutNullStreams;
}

interface ChatlogEvent {
  type?: string;
  text?: string; // status
  content?: string; // text 块
  name?: string;
  mime?: string;
  ext?: string;
  b64?: string;
  // chatlog_stats
  platform?: string;
  conversations?: number;
  messages?: number;
  contacts?: number;
  span_from?: string;
  span_to?: string;
  archived_ok?: boolean | null;
  refined?: boolean;
  files?: number;
  warnings?: unknown[];
  error?: string;
}

/**
 * 「聊天记录整理→Word 原始档案」长任务编排（聊天记录整理大需求）：
 *  · spawn 引擎 chatlog：定位→取钥→解密→提取→整理→出 Word，**流式**回吐 status / text(纯文本档案块) / file(成品 Word) / chatlog_stats / done；
 *  · 成品 Word 落媒体目录（下载用），纯文本档案落任务目录 archive.txt（供「一键导入知识库」、逐条不删减）；
 *  · 解密明文用完即弃、绝不落盘（隐私底线）。聊天整理**不可断点续跑**（续跑要重新解密、需活微信现取钥）——重启即收尾、请用户重新开始。
 */
export class ChatlogTaskManager {
  private runtimes = new Map<string, RunHandle>();
  constructor(
    private store: ChatlogTaskStore,
    private media: MediaStore,
    private knowledge: KnowledgeStore,
    private knowledgeVec: KnowledgeVectorIndex,
    private appDataRoot: string,
    private models: ModelStore,
  ) {}

  /** 服务重启后：把没跑完的任务标记为「已中断」（聊天整理不可续跑——续跑要重新解密、需活微信现取钥）。 */
  recoverOnBoot(): void {
    markUnfinishedOnReboot(this.store, 'cancelled', '服务重启过，已中断——请重新点「开始整理」（聊天整理需现取密钥，无法断点续跑）');
    sweepTaskDirs(this.outRoot(), this.store.knownIds()); // 删到一半后端就退出的，产出目录在这里收掉
  }

  list(username: string): ChatlogTask[] {
    return this.store.list(username);
  }
  get(username: string, id: string): ChatlogTask | undefined {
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

  start(username: string, workspaceKey: string, profileDir: string, input: ChatlogTaskInput): ChatlogTask | null {
    const task = this.store.create(username, workspaceKey, profileDir, input);
    if (!task) return null;
    this.launch(task);
    return task;
  }

  cancel(username: string, id: string): ChatlogTask | null {
    // RWR-S01·先验权后动作：runtimes 只按任务 id 键控——必须先确认这任务真是这个用户的，
    // 才允许碰运行时（杀进程）。修复前：任何人拿别人的任务 id 来 cancel，会先把他人的引擎进程杀掉、
    // 然后才在 store.get 拿不到而 404——副作用发生在拒绝之前（文档卡预言的基线漏洞，真机复现实锤）。
    const owned = this.store.get(username, id);
    if (!owned) return null;
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.cancelled = true;
      if (rt.child) stopEngineTree(rt.child);
      this.runtimes.delete(id);
    }
    if (owned.status === 'running') return this.store.patch(username, id, { status: 'cancelled', message: '已中止' });
    return owned;
  }

  /** RWR-S01：跨用户按 id 找任务归属（只回属主用户名，不回内容）——路由层统一验权/审计用。 */
  ownerOf(id: string): string | undefined {
    return this.store.findById(id)?.username;
  }

  remove(username: string, id: string): boolean {
    // ★T106：与 kbtask 同一处补漏——rmSync(taskDir(id)) 原先无条件执行（路由层有统一闸兜着、HTTP 上打不到，
    // 但执行器自身应「先验权后动作」自洽，别把安全全押在上层）。
    if (!this.store.get(username, id)) return false;
    this.cancel(username, id);
    try {
      fs.rmSync(this.taskDir(id), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return this.store.remove(username, id);
  }

  private outRoot(): string {
    return path.join(this.appDataRoot, 'chatlog-out');
  }

  private taskDir(id: string): string {
    return path.join(this.outRoot(), id);
  }

  /** 「一键导入知识库」：把整理好的纯文本档案按 ≤195 万字切条，逐条入库（逐条不删减、按会话/行不截断）。 */
  async importToKb(username: string, id: string): Promise<{ ok: boolean; entries?: number; error?: string }> {
    const task = this.store.get(username, id);
    if (!task) return { ok: false, error: '任务不存在' };
    if (task.status !== 'done') return { ok: false, error: '请等整理完成后再导入知识库' };
    if (task.kbImported) return { ok: true, entries: task.entriesCreated };
    let text = '';
    try {
      text = fs.readFileSync(path.join(this.taskDir(id), 'archive.txt'), 'utf-8');
    } catch {
      return { ok: false, error: '可导入的内容已不在（可能已清理）——请重新整理后再导入' };
    }
    if (!text.trim()) return { ok: false, error: '没有可导入的内容' };
    const wk = task.workspaceKey || username;
    const label = PLATFORM_LABELS[task.platform] || task.platform;
    const result = gatewayCreateEntries(
      { knowledge: this.knowledge, vectorIndex: this.knowledgeVec },
      { account: username, workspaceKey: wk, channel: 'chatlog' },
      {
        title: task.baseTitle,
        content: text,
        tags: ['聊天记录', label],
        source: `${task.baseTitle}（聊天记录整理）`,
      },
      { batchId: `chatlog:${id}`, maxChars: KB_MAX },
    );
    this.store.patch(username, id, { kbImported: result.complete, entriesCreated: result.entries.length });
    if (!result.complete) {
      return { ok: false, entries: result.entries.length, error: `知识导入未完成（第 ${result.failedPart || 1}/${result.total} 部分）——再次导入只补缺失部分` };
    }
    log.info(`聊天记录导入知识库：用户 ${username}「${task.baseTitle}」→ ${result.entries.length} 条`);
    return { ok: true, entries: result.entries.length };
  }

  private launch(task: ChatlogTask): void {
    runTask(this.store, this.runtimes, task, (t) => this.run(t));
  }

  private async run(task: ChatlogTask): Promise<void> {
    const rt: RunHandle = { cancelled: false };
    this.runtimes.set(task.id, rt);
    const { username, id } = task;
    const profileDir = task.profileDir || username;
    const files: ChatlogFile[] = [];
    const warnings: string[] = [];
    let fileEvents = 0;
    let settled = false;
    let doneStarted = false;

    const ownsRuntime = (): boolean => this.runtimes.get(id) === rt;
    const releaseRuntime = (): void => {
      if (ownsRuntime()) this.runtimes.delete(id);
    };
    const stopChild = (): void => {
      if (rt.child) stopEngineTree(rt.child);
    };
    const finishError = (error: string): void => {
      if (settled || rt.cancelled || !ownsRuntime()) return;
      settled = true;
      const t = this.store.get(username, id);
      this.store.patch(username, id, {
        status: 'error',
        error: error.slice(0, 400),
        warnings: warnings.length ? warnings : t?.warnings || [],
      });
      releaseRuntime();
      stopChild();
    };

    const dir = this.taskDir(id);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ignore */
    }
    const archivePath = path.join(dir, 'archive.txt');
    let archiveStream: fs.WriteStream | null = null;
    const ensureStream = (): fs.WriteStream => {
      if (!archiveStream) {
        archiveStream = fs.createWriteStream(archivePath, { encoding: 'utf-8' });
        archiveStream.on('error', (e) => {
          finishError('纯文本归档写入失败：' + (e instanceof Error ? e.message : String(e)));
        });
      }
      return archiveStream;
    };

    const finalize = (): void => {
      if (settled || rt.cancelled || !ownsRuntime()) return;
      const t = this.store.get(username, id);
      if (!files.length) {
        const reason = fileEvents === 0
          ? '整理没有产出任何 Word 文件：引擎未发送 file 事件——请重试；若持续出现请检查引擎日志'
          : `整理没有产出任何 Word 文件：${fileEvents} 份 Word 全部保存失败（${warnings.join('；') || '媒体保存未返回错误详情'}）——请检查媒体目录后重试`;
        finishError(reason);
        return;
      }
      const convN = t?.conversations || 0;
      const msgN = t?.messages || 0;
      const okMark = t?.archivedOk === false ? '（对账略有出入，请抽看）' : '';
      settled = true;
      this.store.patch(username, id, {
        status: 'done',
        message: `整理完成：${convN} 个会话、${msgN.toLocaleString()} 条消息，出 ${files.length} 份 Word${okMark}——可下载查看，确认无误可一键导入知识库`,
        warnings: warnings.length ? warnings : t?.warnings || [],
        finishedAt: Date.now(),
      });
      releaseRuntime();
      log.info(`聊天记录整理完成：用户 ${username}「${task.baseTitle}」→ ${files.length} 份 Word（${msgN} 条）`);
    };
    const finishDone = (): void => {
      if (settled || doneStarted || rt.cancelled || !ownsRuntime()) return;
      doneStarted = true;
      if (!archiveStream) {
        finalize();
        return;
      }
      const stream = archiveStream;
      if (stream.closed) {
        finalize();
        return;
      }
      stream.once('close', finalize);
      try {
        stream.end();
      } catch (e) {
        finishError('纯文本归档写入失败：' + (e as Error).message);
      }
    };

    // —— spawn 引擎 chatlog ——（解释器 / UTF-8 / 代理 / 数据根 / 引擎不读用户目录的库：与其它各路同一个出处，2026-09-27 收口；
    //   此前这里自己抄了一份、漏了数据根与后加的开关——裸全局 python 的坑见 resolveEnginePython 头注）
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'chatlog'], { cwd: engineDir, env: childEnv, windowsHide: true });
    } catch (e) {
      finishError('启动整理引擎失败：' + (e as Error).message);
      return;
    }
    rt.child = child;

    const handleEvent = (ev: ChatlogEvent): void => {
      if (rt.cancelled) {
        stopChild();
        return;
      }
      if (settled || !ownsRuntime()) return;
      if (ev.type === 'status') {
        this.store.patch(username, id, { message: String(ev.text || '').slice(0, 300) });
      } else if (ev.type === 'text') {
        if (typeof ev.content === 'string' && ev.content) {
          try {
            ensureStream().write(ev.content + '\n');
          } catch (e) {
            finishError('纯文本归档写入失败：' + (e as Error).message);
          }
        }
      } else if (ev.type === 'file') {
        fileEvents += 1;
        try {
          const display = (ev.name || '聊天档案') + (ev.ext ? '.' + ev.ext : '');
          const url = this.media.saveFileB64(profileDir, ev.b64 || '', ev.ext || 'docx', ev.mime || DOCX_MIME, display);
          files.push({ name: display, url });
          this.store.patch(username, id, { files: [...files] });
        } catch (e) {
          warnings.push('有一份 Word 没能存下：' + (e as Error).message);
        }
      } else if (ev.type === 'chatlog_stats') {
        this.store.patch(username, id, {
          conversations: ev.conversations || 0,
          messages: ev.messages || 0,
          contacts: ev.contacts || 0,
          spanFrom: ev.span_from || '',
          spanTo: ev.span_to || '',
          archivedOk: ev.archived_ok === null || ev.archived_ok === undefined ? undefined : !!ev.archived_ok,
          refined: ev.refined === undefined ? undefined : !!ev.refined,
          warnings: Array.isArray(ev.warnings) ? ev.warnings.map((w) => String(w)).slice(0, 20) : [],
        });
      } else if (ev.type === 'done') {
        finishDone();
      } else if (ev.type === 'error') {
        finishError(ev.error || '整理出错');
      }
    };

    const stdout = child.stdout;
    onChildLines(stdout, (line) => {
        let ev: ChatlogEvent;
        try {
          ev = JSON.parse(line) as ChatlogEvent;
        } catch {
          return; // 非 JSON 行（极少）跳过
        }
        handleEvent(ev);
    });
    child.stderr.on('data', () => {});
    child.on('error', (e) => {
      finishError('整理引擎错误：' + e.message);
    });
    child.on('close', () => {
      if (rt.cancelled) archiveStream?.destroy(); // 中止 / 删除时归档文件还开着：不关就一直占着，Windows 上目录也删不掉
      removeDirOfDeletedTask(this.store, id, dir); // 任务已经删了的：点删除那一刻没删干净的，到这时再收一次
      setTimeout(() => {
        // 进程意外退出而没收到 done/error（如崩溃）→ 标记中断，请用户重试（不可续跑）。
        if (settled || doneStarted || rt.cancelled || !ownsRuntime()) return;
        try {
          archiveStream?.end();
        } catch (e) {
          finishError('纯文本归档写入失败：' + (e as Error).message);
          return;
        }
        finishError('整理意外中断（引擎进程提前退出）——请重新点「开始整理」');
      }, 300);
    });

    // 对话模型回退链：传给引擎做「成品精炼」（全局速览+各会话分节+目录）。取不到（用户没配模型）→ 空数组，
    //   引擎据此平稳退回逐条「原始档案」，绝不报错、绝不假装成品。
    let providers: unknown[] = [];
    try {
      providers = buildProviders(this.models, username);
    } catch {
      providers = [];
    }

    // —— 把整理参数喂给引擎（snake_case 对齐 cmd_chatlog 读的键）——
    try {
      child.stdin.write(
        JSON.stringify({
          platform: task.platform,
          since: task.since ?? null,
          until: task.until ?? null,
          chat: task.chat ?? null,
          sender: task.sender ?? null,
          target_words: task.targetWords ?? null,
          base_title: task.baseTitle,
          with_handbook: task.withHandbook ?? true,
          restart_client: task.restartClient === true,
          providers,
          wait: 90,
        }),
      );
      child.stdin.end();
    } catch (e) {
      finishError('无法启动整理：' + (e as Error).message);
    }
  }
}
