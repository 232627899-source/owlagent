import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';
import { isBusyError, isDiskFull, readJsonSafe, writeJsonAtomic } from './safe-store.js';
import { readReferenceJson, referenceArray, referenceObject, referenceUrl } from '../cleanup/reference-store.js';

const log = createLogger('task-store');

/** 长任务记录公共面：四族任务（chatlog/kbcompile/kbtask/materials）和视频成片都带这几样。 */
export interface StoredTask {
  id: string;
  username: string; // 任务归属（按用户）
  status: string;
  message?: string;
  error?: string;
  updatedAt: number;
}

interface TaskFileStore<T> {
  users: Record<string, T[]>;
}

/** 还有改动没写进盘的任务库，各自的补存。后台退出前都再写一次；process.exit 也走这里，只能做同步的事。 */
const unsavedStores = new Set<() => void>();
process.on('exit', () => {
  for (const flush of unsavedStores) flush();
});

/**
 * ★JSON 长任务存储基类（2026-08-30 收口·台账「剩余大件」store 四件套）：chatlog / kbcompile / kbtask /
 * materials 四族的 `{users: Record<用户, 任务[]>}` 文件形状与 list/get/findById/unfinished/patch/remove +
 * 单用户 50 条「满员腾位」原本四份逐字重复（只差任务类型 / 文件名 / 未完成判定）——同一逻辑只留一处。
 *
 * 子类只给三样：①文件名（构造参数）；②isTaskUnfinished 判定（多数＝running；kbtask 把 paused 也算——
 * 腾位口径随之统一为「非未完成才可淘汰」，与四族原口径逐字等价）；③各自的 create（用 beginCreate 拿列表）
 * 与域方法（如 kbcompile 的 applyProgress/reopen）。可选覆写 view() 做「读出归一」（kbcompile 补老字段缺省）。
 * findById 原本只有 chatlog 有（RWR-S01 跨用户验权）——基类统一提供，其它三族也获得同款能力。
 */
export abstract class JsonTaskStore<T extends StoredTask> {
  protected readonly file: string;
  protected readonly maxTasks: number;
  /** 没写进盘的改动，按任务号留在内存里：读的时候盖上去，写得进了一起落盘。 */
  private readonly unsaved = new Map<string, Partial<T>>();
  /** 为什么写不进，给用户看的。 */
  private trouble = '';
  /** 有没写进盘的，隔一会儿再写一次，不用等人打开面板。 */
  private retry: ReturnType<typeof setInterval> | undefined;
  /** 等记录写进盘才能做的收尾，见 whenSaved。 */
  private afterSave: Array<() => void> = [];

  constructor(appDataRoot: string, filename: string, maxTasks = 50) {
    this.file = path.join(appDataRoot, filename);
    this.maxTasks = maxTasks;
  }

  protected load(): TaskFileStore<T> {
    const d = readJsonSafe<TaskFileStore<T>>(this.file, { users: {} });
    d.users ||= {};
    if (this.unsaved.size) for (const t of Object.values(d.users).flat()) Object.assign(t, this.unsaved.get(t.id));
    return d;
  }
  /** retries：文件被占用时重试几次，每次都会让整个后台停下来等。不给就按默认的，最多停一秒多。 */
  protected save(d: TaskFileStore<T>, retries?: number): void {
    writeJsonAtomic(this.file, d, { retries, dropTmp: true });
    this.unsaved.clear();
    clearInterval(this.retry);
    this.retry = undefined;
    unsavedStores.delete(this.flush);
    for (const fn of this.afterSave.splice(0)) fn();
  }
  private readonly flush = (): void => {
    if (!this.knownIds()) return; // 文件没了、坏了或者读不出来：这时写，会拿一份空的盖上去
    try {
      this.save(this.load(), 0);
    } catch {
      /* 还是写不进，下次再试 */
    }
  };

  /** 这个任务的改动写进盘之后才做 fn，已经写进去了就马上做。删断点这类事要等记账成功：账没记上、断点又没了，重启后只能从头再来。 */
  whenSaved(id: string, fn: () => void): void {
    if (this.unsaved.has(id)) this.afterSave.push(fn);
    else fn();
  }

  /** 读出归一（补老记录缺省字段之类）；默认原样。list/get/findById 走这里；unfinished/patch 保持库内原样。 */
  protected view(t: T): T {
    return t;
  }

  /** 还没写进盘的要告诉用户：现在重启 OwlAgent，这条进度就没了。界面先显示 error，没有才显示 message。 */
  private shown(t: T): T {
    const v = this.view(t);
    if (!this.unsaved.has(t.id)) return v;
    const field = v.error ? 'error' : 'message';
    return { ...v, [field]: `${v[field] ?? ''}（${this.trouble}）` };
  }

  list(username: string): T[] {
    return (this.load().users[username] || []).map((t) => this.shown(t));
  }
  get(username: string, id: string): T | undefined {
    const t = (this.load().users[username] || []).find((x) => x.id === id);
    return t ? this.shown(t) : undefined;
  }

  /** RWR-S01：跨用户按 id 找任务（只回属主+任务本体，供路由层统一验权；查无此 id → undefined＝与不是你的同罪）。 */
  findById(id: string): { username: string; task: T } | undefined {
    for (const [username, list] of Object.entries(this.load().users)) {
      const t = list.find((x) => x.id === id);
      if (t) return { username, task: this.view(t) };
    }
    return undefined;
  }

  /**
   * 盘上那份任务库里的全部任务号。文件不在、是空的、读不出、形状不对，一律返回 null：
   * 这是给「清掉没有记录的产出目录」用的，绝不能把「没读到」当成「一个任务都没有」。
   */
  knownIds(): Set<string> | null {
    try {
      const { users } = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as Partial<TaskFileStore<T>>;
      return users && typeof users === 'object' ? new Set(Object.values(users).flatMap((list) => list.map((t) => t.id))) : null;
    } catch {
      return null;
    }
  }

  /** 所有用户里「还没结束」的任务——服务重启后收尾用。各族判定见 isTaskUnfinished。 */
  unfinished(): T[] {
    const out: T[] = [];
    for (const list of Object.values(this.load().users)) {
      for (const t of list) if (this.isTaskUnfinished(t)) out.push(t);
    }
    return out;
  }
  /** 未完成判定（各族不同：多数＝running；kbtask 把 paused 也算——满员腾位随之只淘汰「非未完成」的）。 */
  protected abstract isTaskUnfinished(t: T): boolean;

  /**
   * 本族任务产出物引用的媒体 URL 全集（垃圾清理的**引用护栏**用·只读）。
   * 四族共用这一处：带 `files` 的（聊天记录整理成品 Word / 知识库汇编成品 Word）自然有值，不带的返回空——
   * 天然安全，哪天它们开始落成品也不必再改 store。
   * 这些成品在各自面板里还挂着下载链接，被清理掉就是当场死链，必须算「仍被引用」。读不出 → 空数组。
   */
  allFileUrls(): string[] {
    try {
      const out: string[] = [];
      for (const list of Object.values(this.load().users || {})) {
        for (const t of list || []) {
          const files = (t as unknown as { files?: Array<{ url?: string }> }).files;
          for (const f of files || []) if (f?.url) out.push(f.url);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  allFileUrlsForCleanup(): string[] {
    const data = referenceObject(readReferenceJson(this.file, { users: {} }), '整理任务');
    const out: string[] = [];
    for (const [username, rawTasks] of Object.entries(referenceObject(data.users, '整理任务 users'))) {
      for (const rawTask of referenceArray(rawTasks, `整理任务 ${username}`)) {
        const files = referenceObject(rawTask, `整理任务 ${username}`).files;
        for (const rawFile of referenceArray(files ?? [], `整理任务 ${username}.files`)) {
          const url = referenceObject(rawFile, `整理任务 ${username}.files`).url;
          if (url !== undefined) out.push(referenceUrl(url, `整理任务 ${username}.files`));
        }
      }
    }
    return out;
  }

  /** create 第一步：验属主非空 → 读库 → 拿（必要时建）该用户列表 → 满员腾位（淘汰最旧的「已结束」＝非未完成
   *  任务，绝不删未完成的；满员全是未完成 → null 不再新建）。子类把新任务 unshift 进 list 后 save(d)。 */
  protected beginCreate(username: string): { d: TaskFileStore<T>; list: T[] } | null {
    if (!username) return null;
    const d = this.load();
    const list = (d.users[username] ||= []);
    while (list.length >= this.maxTasks) {
      let removed = false;
      for (let i = list.length - 1; i >= 0; i--) {
        if (!this.isTaskUnfinished(list[i])) {
          list.splice(i, 1);
          removed = true;
          break;
        }
      }
      if (!removed) return null;
    }
    return { d, list };
  }

  /**
   * 部分字段更新（执行器持续回写进度/产出/统计/状态）。写不进盘（磁盘写满、文件被占着）也不抛，改动先留在内存里。
   * 抛出去的话，执行器后面的收尾就不做了：任务一直算在跑，界面一直停在「进行中」。在引擎输出的回调里抛，整个后端都会重启。
   */
  patch(username: string, id: string, fields: Partial<T>): T | null {
    const change: Partial<T> = { ...fields, updatedAt: Date.now() };
    let t: T | undefined;
    try {
      const d = this.load();
      t = (d.users[username] || []).find((x) => x.id === id);
      if (!t) return null;
      Object.assign(t, change);
      this.save(d, this.unsaved.size ? 0 : undefined); // 上一次就没写进去的，不再停下来等
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException;
      this.trouble = isDiskFull(e) ? '磁盘满了，这条还没存下来，腾出空间后会自动补存'
        : isBusyError(e) ? '任务记录正被别的程序占用，或者设成了只读，这条还没存下来，放开后会自动补存'
        : `任务记录写不进去（${code || '原因在日志里'}），这条还没存下来`;
      if (!this.unsaved.size) log.warn(`${this.trouble}：${message}`);
      this.unsaved.set(id, Object.assign({}, this.unsaved.get(id), change));
      unsavedStores.add(this.flush);
      if (!this.retry) {
        this.retry = setInterval(this.flush, 10_000);
        this.retry.unref();
      }
    }
    return t ?? null;
  }

  remove(username: string, id: string): boolean {
    const d = this.load();
    const list = d.users[username] || [];
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
    this.save(d);
    return true;
  }
}

/**
 * ★服务重启收尾单源（四族 executor.recoverOnBoot 的公共体）：把所有未完成任务统一标记为给定状态 + 人话说明。
 * 各族语义差异（能不能续跑）体现在调用方给的状态与文案：不可续跑的标 cancelled、可续跑的 kbtask 标 paused。
 * status 按各族任务的状态字面量联合类型校验（传错状态名直接编译红）。
 */
export function markUnfinishedOnReboot<T extends StoredTask>(store: JsonTaskStore<T>, status: T['status'], message: string): number {
  let n = 0;
  for (const t of store.unfinished()) {
    // {status, message} 都是 T 的合法字段（StoredTask 带 status；四族任务都带可选 message）——
    // 泛型上 TS 证不了这层包含关系，落一针窄化断言（运行时字段真实存在）。
    store.patch(t.username, t.id, { status, message } as unknown as Partial<T>);
    n++;
  }
  return n;
}

/**
 * 任务记录已经删了、引擎也退出之后，把它的产出目录再删一次。
 * 点删除那一刻引擎多半还活着：它会把断点目录重新建出来（macOS / Linux），或者正开着里面的文件、删不掉（Windows）。
 * 不等结果、不挡调用方；文件可能还被杀软扫着，所以带重试。
 */
export function removeTaskDir(dir: string): void {
  fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, (err) => {
    if (err) log.warn(`任务的产出目录没删掉（${err.message}）——下次启动会再清一次：${dir}`);
  });
}

/**
 * 引擎退出后的补删：盘上的任务库里确实没有这个任务了，才再删一次它的产出目录。断点、成品正文都在里面，删错就是几小时白做，所以：
 *  · 跨用户按任务号查——跑着的时候账号改了名，任务记录搬到了新名下，按旧用户名查不到不等于删了；
 *  · 任务库没读到（被占用、是空的、坏了）就不删。真漏掉的，下次启动 sweepTaskDirs 会收。
 */
export function removeDirOfDeletedTask(store: { knownIds(): ReadonlySet<string> | null }, id: string, dir: string): void {
  const known = store.knownIds();
  if (known && !known.has(id)) removeTaskDir(dir);
}

/**
 * 在后台跑一个长任务。没人等它的结果，中途抛出来的错要在这里收尾：从在跑名单里去掉、标成出错，
 * 不然它一直算在跑，界面一直停在「进行中」。
 */
export function runTask<T extends StoredTask>(store: JsonTaskStore<T>, runtimes: { delete(id: string): boolean }, task: T, run: (task: T) => Promise<void>): void {
  run(task).catch((e: unknown) => {
    log.error(`后台任务 ${task.id} 中途出错`, e);
    runtimes.delete(task.id);
    store.patch(task.username, task.id, { status: 'error', error: `没能做下去：${(e as Error).message}` } as unknown as Partial<T>);
  });
}

/** 这个用户名下有没有正在跑的任务：只认运行时真的在册的，库里写着「进行中」、引擎早没了的不算。 */
export function hasRunningTaskOf(store: { list(username: string): Array<{ id: string }> }, runtimes: { readonly size: number; has(id: string): boolean }, username: string): boolean {
  return runtimes.size > 0 && store.list(username).some((t) => runtimes.has(t.id));
}

/**
 * 账号改名前问一圈后台长任务：这个用户名下还有哪几种在跑（人话；没有就是 undefined）。
 * 跑着的任务一直按开跑时的用户名写进度和结果，这时改名，后面的都写不进新名下，任务会一直停在「进行中」。
 */
export function runningTasksReason(username: string, families: ReadonlyArray<readonly [name: string, manager: { hasRunningOf(username: string): boolean }]>): string | undefined {
  const busy = families.filter(([, m]) => m.hasRunningOf(username)).map(([name]) => `「${name}」`);
  return busy.length ? `还有${busy.join('、')}在跑（着急就先把它停掉）` : undefined;
}

/** 启动时清掉 root 下没有任务记录的产出目录（删任务时后端中途退出留下的）。任务库没读到（known 为 null）就一个都不动。 */
export function sweepTaskDirs(root: string, known: ReadonlySet<string> | null): string[] {
  if (!known) return [];
  let names: string[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !known.has(e.name)).map((e) => e.name);
  } catch {
    return []; // 从没用过这个功能：目录都还没有
  }
  for (const name of names) removeTaskDir(path.join(root, name));
  if (names.length) log.info(`清掉 ${names.length} 个没有任务记录的产出目录：${root}`);
  return names;
}
