import os from 'node:os';

/**
 * 公平并发闸（用户 2026-06-27·云端多用户「按人排队、避免一个人占满」）。
 *
 * 背景：云端把后端给一群同事共用。每来一条对话就 spawn 一个引擎子进程（多为 I/O 等待——等远端模型 API
 * 返回，单进程约 80~120MB）。原先 spawn 不设任何总闸：高峰期一个人连发几十条，就能把内存/进程占满，
 * 把别人的请求挤死。本闸只做一件事：**当真的占满时，按公平顺序排队执行**——绝不丢任务、绝不限制任何一个人的
 * 工作量或时长（长任务铁律：能排队就绝不拒绝/截断）。没占满时 acquire 当场放行，零额外开销、行为与改造前一致。
 *
 * 公平算法：有空名额时，从队列里挑「**当前占用名额最少的那个 key（用户）**」的最早一位放行（least-running-first）。
 * 自动定时任务与交互请求共用每个人的占用计数。占用相同时优先交互，连续让行三次后轮到定时任务。
 * 同一个人、同一类请求内部仍是先到先得。
 *
 * 设计要点（绝不为「限流」牺牲可用性）：
 *   ① queue-not-drop：acquire 永远 resolve（拿到名额）或被调用方主动 abort，**从不**因「人多」而 reject；
 *   ② 无超时：排多久都等，长任务/慢模型绝不被闸打断；
 *   ③ release 幂等：同一名额多次归还只生效一次（close/error/finish 多路兜底归还也安全）；
 *   ④ 默认名额给得很宽（见 autoEngineConcurrency）：单人日常压根碰不到闸，只有真多人挤爆才排队。
 */

export class GateAbortedError extends Error {
  constructor() {
    super('排队等待已取消');
    this.name = 'GateAbortedError';
  }
}

export interface GateTicket {
  /** 拿到名额时 resolve 出「归还名额」的函数；在拿到之前被 abort() 则 reject(GateAbortedError)。 */
  readonly granted: Promise<() => void>;
  /** 是否「无需排队、当场拿到名额」——false 表示进了队列，调用方可据此给用户一句「正在排队」的提示。 */
  readonly admittedImmediately: boolean;
  /** 若仍在排队（尚未拿到名额）则放弃等待并让出位置；已拿到/已取消后再调用为 no-op。 */
  abort(): void;
}

type Priority = 'interactive' | 'scheduled';
type Queues = Map<string, { since: number; tickets: Set<Waiter> }>;
const MAX_INTERACTIVE_BURST = 3;

interface Waiter {
  key: string;
  resolve: (release: () => void) => void;
  order: number;
}

export class FairGate {
  private readonly max: number;
  private readonly running = new Map<string, number>(); // key → 当前占用名额数
  // 每人只比较队首。Map 按该队首次入队排列，since 是该队所有剩余项的序号下界。
  private readonly queues: Record<Priority, Queues> = { interactive: new Map(), scheduled: new Map() };
  private interactiveBurst = 0;
  private waiting = 0;
  private sequence = 0;
  private total = 0; // 当前占用名额总数

  constructor(maxConcurrency: number) {
    this.max = Number.isFinite(maxConcurrency) ? Math.max(1, Math.floor(maxConcurrency)) : 1;
  }

  /** 名额上限。 */
  get maxConcurrency(): number {
    return this.max;
  }

  /** 当前正在占用的名额总数（在跑的引擎数）。 */
  get activeCount(): number {
    return this.total;
  }

  /** 当前排队等待的请求数。 */
  get waitingCount(): number {
    return this.waiting;
  }

  /** 某用户当前占用的名额数（供公平/监控）。 */
  runningFor(key: string): number {
    return this.running.get(key) || 0;
  }

  /**
   * 实时负载快照（只读·供运维/排障看「现在到底忙不忙、是不是在排队」）。
   * **刻意不含任何用户名/对话键**（隐私）：只给聚合数字——在跑多少、排队多少、几人在用、最忙的一个人占了几个。
   * 据此就能判断"卡"是因为"占满排队了"还是"别的故障"，且能看出有没有人占得特别多（公平闸是否在起作用）。
   */
  snapshot(): {
    maxConcurrency: number;
    activeCount: number;
    waitingCount: number;
    distinctUsers: number;
    topRunning: number;
  } {
    let topRunning = 0;
    for (const n of this.running.values()) if (n > topRunning) topRunning = n;
    return {
      maxConcurrency: this.max,
      activeCount: this.total,
      waitingCount: this.waiting,
      distinctUsers: this.running.size,
      topRunning,
    };
  }

  /**
   * 申请一个名额。返回 ticket：`await ticket.granted` 拿到「归还函数」即获准执行；
   * 占满时进队列等待（绝不 reject），可用 `ticket.abort()` 在「还没轮到」时放弃（如用户中途取消）。
   */
  acquire(key: string, priority: Priority = 'interactive'): GateTicket {
    if (this.total < this.max) {
      return { granted: Promise.resolve(this.grant(key)), admittedImmediately: true, abort() {} };
    }
    const order = ++this.sequence;
    const queues = this.queues[priority];
    let queue = queues.get(key);
    if (!queue) {
      queue = { since: order, tickets: new Set() };
      queues.set(key, queue);
    }
    const { tickets } = queue;
    let abort!: () => void;
    const granted = new Promise<() => void>((resolve, reject) => {
      const waiter = { key, order, resolve };
      tickets.add(waiter);
      this.waiting++;
      abort = () => {
        if (this.remove(queues, tickets, waiter)) reject(new GateAbortedError());
      };
    });
    return { granted, admittedImmediately: false, abort };
  }

  private remove(queues: Queues, tickets: Set<Waiter>, waiter: Waiter): boolean {
    if (!tickets.delete(waiter)) return false;
    if (!tickets.size) queues.delete(waiter.key);
    if (!this.queues.scheduled.size) this.interactiveBurst = 0;
    this.waiting--;
    if (!this.waiting) this.sequence = 0;
    return true;
  }

  /** 发一个名额给某 key，并返回一个**幂等**的归还函数。 */
  private grant(key: string): () => void {
    this.total++;
    this.running.set(key, (this.running.get(key) || 0) + 1);
    let released = false;
    return () => {
      if (released) return; // 幂等：多路兜底归还只生效一次
      released = true;
      this.total = Math.max(0, this.total - 1);
      const n = (this.running.get(key) || 1) - 1;
      if (n > 0) this.running.set(key, n);
      else this.running.delete(key);
      if (this.waiting) this.pump(); // 让出名额 → 立刻按公平顺序放行下一位
    };
  }

  /** 每类请求只看各用户队首。最少占用者优先，同等占用取最早入队者。 */
  private next(queues: Queues): Waiter | undefined {
    let best: Waiter | undefined;
    let fewest = Infinity;
    for (const { since, tickets } of queues.values()) {
      if (best && fewest === 0 && since > best.order) break;
      const head = tickets.values().next().value!;
      const active = this.runningFor(head.key);
      if (!best || active < fewest || (active === fewest && head.order < best.order)) {
        best = head;
        fewest = active;
      }
    }
    return best;
  }

  private pump(): void {
    const interactive = this.next(this.queues.interactive);
    const scheduled = this.queues.scheduled.size ? this.next(this.queues.scheduled) : undefined;
    let best = interactive;
    if (scheduled && interactive) {
      const delta = this.runningFor(interactive.key) - this.runningFor(scheduled.key);
      if (delta > 0 || (delta === 0 && this.interactiveBurst >= MAX_INTERACTIVE_BURST)) {
        best = scheduled;
      } else if (delta === 0) this.interactiveBurst++;
    } else if (scheduled) best = scheduled;
    if (!best) return;
    if (best === scheduled) this.interactiveBurst = 0;
    const queues = best === scheduled ? this.queues.scheduled : this.queues.interactive;
    this.remove(queues, queues.get(best.key)!.tickets, best);
    best.resolve(this.grant(best.key));
  }
}

/**
 * 引擎子进程并发上限的「自动定档」（绝不写死，按本机/云端规格自适应）：
 *  · 引擎对话进程多为 **I/O 等待**（等远端模型 API）、不是本机 CPU 重活 → 放得比 kbtask 那种本机重算宽得多；
 *  · 真正的硬约束是**内存**（每进程约 0.12GB，留 1.5GB 给系统/后端/浏览器）与一个**核数相关的宽松上界**；
 *  · 取两者较小，再夹在 [4, 256]：单人日常碰不到（至少 4），云端大机器能自动放大，又不至于失控把机器挤爆。
 * 运维/打包可用 OWLAGENT_ENGINE_MAX_CONC 显式覆盖（云端按服务器规格设最稳）。
 */
export function autoEngineConcurrency(): number {
  const envMax = Number(process.env.OWLAGENT_ENGINE_MAX_CONC);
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
  // T114 常驻进程预留：**默认 0＝现有档位一字不动**——绝不因为加了常驻池就把并发上限调低（那是拿并发能力
  //   去换一个本该由「空闲 TTL 回收」解决的内存问题；回收是真把内存还回去，砍并发不是）。
  //   只有运维在内存吃紧的机器上显式设 OWLAGENT_ENGINE_RESIDENT_RESERVE=<n> 时才扣，且只扣 byMem、byCores 不动。
  const reserve = Math.max(0, Math.floor(Number(process.env.OWLAGENT_ENGINE_RESIDENT_RESERVE) || 0));
  const byMem = Math.floor(Math.max(0, totalGB - 1.5) / 0.12) - reserve; // 内存能容下几个引擎进程（每个约 0.12GB、留 1.5GB 余量）
  const byCores = cores * 8; // I/O 密集：每核可叠多个等待中的进程，给个核数相关的宽松上界
  const n = Math.min(byMem, byCores);
  return Math.max(4, Math.min(n, 256)); // 下限 4（单人体验绝不受限）、上限 256（防失控）
}

/**
 * 全后端**唯一**一道引擎并发闸（进程级单例）。
 *
 * 关键洞察（用户 2026-06-27·补全 Phase B）：能"占满整台机器"的不是某一个入口，而是**所有重型对话子进程的总和**。
 * 网页对话、接口服务(/api/v1)、外部通道(微信/企微/钉钉/飞书/QQ)、定时任务——这四类都会各自 spawn `chat` 引擎。
 * 若每个入口各设各的闸，一个人换个口子（比如猛刷接口、或外部群里狂发）照样能把机器占满、把别人挤死。
 * 所以这四类入口**必须共用同一道闸**、同一个名额池，才是真正的"按人公平排队、谁都占不满"。
 *
 * 不纳入这道闸的（刻意为之、避免误伤/死锁）：
 *   · engine-run 的 runEngineChatText（编程预检要秒回、批量整理已有 autoConcurrency 自限、群聊编排）——它是"非闸快车道"；
 *   · 对话内嵌工具子进程（docgen/pptx2pdf/videoparse）——快进快出，且 docgen 在对话作业内部调用，
 *     若纳入会与作业已持的名额**嵌套自锁**。绝不纳入。
 *
 * 2026-09-16 用户拍板「只给重活排队、交互操作永远立刻跑」后补进来的一条：
 *   · 创作台的引擎调用（engine-run 的 runEngineStudio：转码/拼接/字幕/封面/导出，超时上限 30 分钟）**纳入**——
 *     它是共用底座上唯一的长活；调用方只有 studio/（routes / media-routes / jobs 逐条核实过，都不在任何已持名额的作业内部），
 *     没有嵌套自锁之虞。语音朗读/语音输入/翻译、品牌分析、模型能力探测仍不纳入：那些是用户在界面上等着看反应的路径，一律立刻跑。
 */
let sharedGate: FairGate | null = null;
export function sharedEngineGate(): FairGate {
  if (!sharedGate) sharedGate = new FairGate(autoEngineConcurrency());
  return sharedGate;
}

/**
 * 申请一个引擎名额（供 Promise 式入口用：接口服务/外部通道/定时任务）。返回「归还函数」。
 * 用法铁律：`const rel = await acquireEngineSlot(key); try { ...spawn 一次 chat... } finally { rel(); }`
 * —— 因这些入口的跑引擎函数**永远 resolve（自吞所有异常）**，finally 必到、名额一定归还，绝不泄漏、绝不死锁。
 * key＝公平维度：网页/接口用「用户名」、外部通道用「对话键」≈ 一个联系人，于是"一个人占不满"。
 */
export function acquireEngineSlot(key: string, priority: Priority = 'interactive'): Promise<() => void> {
  return sharedEngineGate().acquire(key, priority).granted;
}

/** 在启动 Python 之前排队。预览和导出独立，图片模型的等待不占视频编码名额。 */
export type CreativeKind = 'image' | 'video' | 'preview';
export interface CreativeClient {
  readonly destroyed: boolean;
  once(event: 'close', callback: () => void): unknown;
  off(event: 'close', callback: () => void): unknown;
}

export function creativeLimits(cores: number, gib: number) {
  const n = Math.max(1, Math.min(cores, Math.floor(gib)));
  return {
    video: Math.max(1, Math.min(3, Math.floor(n / 6))),
    image: Math.max(1, Math.min(6, Math.floor(n / 2))),
    preview: Math.max(1, Math.min(2, Math.floor(n / 4))),
  };
}

const creativeGates = new Map<CreativeKind, FairGate>();
export function creativeGate(kind: CreativeKind): FairGate {
  let gate = creativeGates.get(kind);
  if (!gate) {
    const limits = creativeLimits(os.availableParallelism(), os.totalmem() / 2 ** 30);
    const configured = Number(process.env['OWLAGENT_' + kind.toUpperCase() + '_CONCURRENCY']);
    const cap = Number.isSafeInteger(configured) && configured > 0 ? Math.min(16, configured) : limits[kind];
    gate = new FairGate(cap);
    creativeGates.set(kind, gate);
  }
  return gate;
}

export async function withCreativeSlot<T>(
  kind: CreativeKind | null, owner: string, task: () => Promise<T>,
  client?: CreativeClient, status?: (message: string) => void,
): Promise<T> {
  return kind ? withFairSlot(creativeGate(kind), owner, task, client, status) : task();
}

/** 按账号公平排队。断开时撤销尚未派发的任务，派发后无论成功失败都归还名额。 */
export async function withFairSlot<T>(
  gate: FairGate, owner: string, task: () => Promise<T>,
  client?: CreativeClient, status?: (message: string) => void, priority: Priority = 'interactive',
): Promise<T> {
  if (client?.destroyed) throw new GateAbortedError();
  const ticket = gate.acquire(owner, priority);
  if (!ticket.admittedImmediately) {
    client?.once('close', ticket.abort);
    try { status?.('同类任务正在运行，已排队，轮到后自动开始。'); } catch { /* 进度不影响执行 */ }
  }
  let release: (() => void) | undefined;
  try {
    release = await ticket.granted;
    if (client?.destroyed) throw new GateAbortedError();
    return await task();
  } finally {
    client?.off('close', ticket.abort);
    release?.();
  }
}

// 限制所有工作区后台回顾的总量。先等后台名额，再按低优先级占共享引擎名额，等候时不占前台资源。
let extractionGate: FairGate | undefined;
export function withExtractionSlot<T>(owner: string, task: () => Promise<T>, client: CreativeClient): Promise<T> {
  const engines = sharedEngineGate();
  extractionGate ??= new FairGate(engines.maxConcurrency >= 6 ? 2 : 1);
  return withFairSlot(extractionGate, owner,
    () => withFairSlot(engines, owner, task, client, undefined, 'scheduled'), client);
}
