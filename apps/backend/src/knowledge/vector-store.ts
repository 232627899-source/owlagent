import { Worker } from 'node:worker_threads';

/** 空闲多久收线（分钟）；0＝关闭。默认 30 分钟——「空着」而不是「慢」。 */
function idleUnloadMs(): number {
  const raw = (process.env.OWL_EMBED_IDLE_MIN || '').trim();
  if (!raw) return 30 * 60_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 30 * 60_000;
  return Math.round(n * 60_000);
}
import { fileURLToPath } from 'node:url';
import { createLogger } from '../core/logger.js';
import { prepareTsWorker } from '../runtime/ts-worker.js';
import { embedderStatus, warmupEmbedder, embedInProcess, setLocalEmbedVia, LOCAL_EMBEDDING, type EmbedderStatus, type KbEmbedding } from './embedder.js';
// T117：嵌入源健康表在工作线程里是另一份模块实例——两向同步，让「一次 404 全进程只打一次请求」名副其实。
import { onHealthChange, merge as mergeHealth, snapshot as healthSnapshot, type EmbedHealth } from './embed-health.js';
import * as core from './vector-core.js';
import { type VecState, type SearchHit } from './vector-core.js';

export { chunkText } from './vector-core.js';
export type { SearchHit } from './vector-core.js';
export type { KbEmbedding } from './embedder.js';

/**
 * 知识库向量索引（用户 2026-06-13 起；2026-06-27 检索移出主线程）。
 *
 * 公开接口一字未改、调用方无感；内部改为**优先在独立工作线程里跑**——嵌入（ONNX 前向，原会同步占用
 * 后端主线程）与余弦 Top-K 遍历都搬到工作线程，多人同时检索/建大文档索引都不再卡后端主事件循环。
 *
 * 防回归三道闸（绝不为"加速"牺牲可用性）：
 *   ① 工作线程懒启动 + `unref`：不影响进程退出（测试不挂）；
 *   ② 工作线程不可用 / 崩溃 / 掉线 → 透明降级到**主线程跑同一套核函数**（vector-core），行为与改造前完全一致；
 *   ③ 算法逻辑只在 vector-core 一处，工作线程与降级路共用，结果一字不差。
 */
const log = createLogger('knowledge-vec');

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

type WorkerOp =
  | 'ensureLoaded'
  | 'reloadUser'
  | 'invalidateAll'
  | 'stopBuilding'
  | 'indexEntry'
  | 'removeEntry'
  | 'removeEntries'
  | 'clear'
  | 'hasVectors'
  | 'chunkCount'
  | 'indexedEntryIds'
  | 'search'
  | 'reconcile'
  | 'embedLocal'
  | 'warmup'
  | 'status'
  | 'shutdown';

const MAX_WORKER_FAILURES = 3; // 反复崩溃（如模型 OOM）就永久降级主线程，不再无谓重启

/** 工作线程好好的，是这件事本身没做成（比如云端向量模型限流）。 */
class RefusedByWorker extends Error {}

export class KnowledgeVectorIndex {
  private readonly appDataRoot: string;
  private worker: Worker | null = null;
  private workerBroken = false; // 永久降级标志（超过失败上限后置位）
  private modelReady = false; // 工作线程广播「模型已加载」后置真；线程换新/退出即复位
  private failures = 0;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  /** 降级（主线程）运行态：仅在工作线程不可用时使用；与盘上文件一致（工作线程每次操作都已落盘）。 */
  private fallback: VecState | null = null;
  /** 嵌入源解析器（bootstrap 注入）：按工作区键取"当前该用哪个嵌入源"（内置本地 / 用户配的云端向量模型）。 */
  private resolver: ((username: string) => KbEmbedding) | null = null;
  /** T117：嵌入源健康表变更订阅的注销钩子（只订一次，进程内长驻）。 */
  private healthOff: (() => void) | null = null;
  /** #9：自然退出前的礼貌收线是否已挂/已做完（beforeExit 会反复触发，必须幂等）。 */
  private beforeExitHooked = false;
  private shutdownDone = false;

  /**
   * 空闲卸载（2026-10-18 架构审查 S2b 的后续）：嵌入工作线程把 ONNX 模型常驻在内存里——
   * 实测首次检索后进程常驻从 ~318MB 涨到 ~604MB（堆才 130MB，差额全在原生侧的这一份）。
   * 本机/低配云机上，一整天不检索也一直占着这 ~280MB；趁**完全空闲**时把线程礼貌收线，下次检索再拉起（约 1–2 秒，透明）。
   * ★能力不降：只是「空着的时候让出来」，任何在途请求都不许被收（pending 非空一律不动）。
   * 默认 30 分钟；OWL_EMBED_IDLE_MIN=0 可关掉这条（回到「加载后常驻到进程结束」的老行为）。
   */
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private lastUsedAt = Date.now();

  /** 该不该趁空闲收线：有线程、没有在途、且静了够久。纯判据（单测直接调）。 */
  public static shouldIdleUnload(p: { hadWorker: boolean; pending: number; idleMs: number; thresholdMs: number }): boolean {
    if (!p.hadWorker || p.pending > 0) return false;
    if (!(p.thresholdMs > 0)) return false; // 0/负数＝关闭
    return p.idleMs >= p.thresholdMs;
  }

  /** 起一个 unref 的巡检器（不拖住进程退出）；已经起过就复用。 */
  private armIdleUnload(): void {
    const thresholdMs = idleUnloadMs();
    if (!(thresholdMs > 0) || this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      const idleMs = Date.now() - this.lastUsedAt;
      const ok = KnowledgeVectorIndex.shouldIdleUnload({ hadWorker: !!this.worker, pending: this.pending.size, idleMs, thresholdMs });
      if (!ok) return;
      log.info(`知识库向量线程已空闲 ${Math.round(idleMs / 60000)} 分钟，收线让出内存（下次检索自动再拉起）`);
      void this.shutdownWorker();
    }, Math.min(5 * 60_000, Math.max(60_000, Math.floor(thresholdMs / 4))));
    this.idleTimer.unref?.();
  }

  constructor(appDataRoot: string) {
    this.appDataRoot = appDataRoot;
  }

  /** 注入嵌入源解析器（用户 2026-07-03·向量模型可切换）。不注入＝一律内置本地，行为与从前完全一致。 */
  setEmbeddingResolver(fn: (username: string) => KbEmbedding): void {
    this.resolver = fn;
  }

  /** 解析某工作区当前的嵌入源；解析器没配/抛错一律回内置本地——检索链路绝不因配置问题断掉。 */
  private embFor(username: string): KbEmbedding {
    try {
      return this.resolver ? this.resolver(username) : LOCAL_EMBEDDING;
    } catch {
      return LOCAL_EMBEDDING;
    }
  }

  /** 工作线程是否还活着（2026-10-18：给 /api/health 用——它常驻时整进程 RSS 会高出 ~700MB，运维一眼对上号）。
   *  只读布尔，**不触发拉起**（绝不让一次探活把模型加载进来）。 */
  hasWorker(): boolean {
    return !!this.worker;
  }

  /** 模型是否已真正加载（工作线程广播过来的；线程不在＝false）。它才是那 ~700MB 常驻的来源。 */
  hasModel(): boolean {
    return !!this.worker && this.modelReady;
  }

  /** 取/起工作线程；起不来或已永久降级返回 null（调用方据此走主线程降级路）。 */
  private getWorker(): Worker | null {
    if (this.workerBroken) return null;
    if (this.worker) return this.worker;
    try {
      const isTs = fileURLToPath(import.meta.url).endsWith('.ts');
      const launch = prepareTsWorker(new URL(isTs ? './vector-worker.ts' : './vector-worker.js', import.meta.url), isTs);
      let w: Worker;
      try {
        w = new Worker(launch.url, {
          workerData: { appDataRoot: this.appDataRoot },
          ...(isTs ? { execArgv: [] } : {}),
        });
      } catch (error) {
        launch.cleanup();
        throw error;
      }
      w.once('exit', launch.cleanup);
      w.unref(); // 绝不因这条线程拖住进程退出（node --test 才能正常结束）
      w.on('message', (m: { id: number; ok: boolean; result?: unknown; error?: string; health?: Array<[string, EmbedHealth]> }) => {
        if (m.health) return mergeHealth(m.health); // T117：工作线程学到的嵌入源健康并进主线程（面板据此显示）
        if ((m as { modelReady?: boolean }).modelReady) { this.modelReady = true; return; }
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.ok) p.resolve(m.result);
        else p.reject(new RefusedByWorker(m.error || '工作线程返回错误'));
      });
      w.on('error', (e) => this.onWorkerDown(e));
      w.on('exit', (code) => {
        // #9：礼貌收线后的自然退出不是「异常」——摘引用即可，绝不算失败次数（否则收线会把线程冤成永久降级）
        if (this.shutdownDone) { if (this.worker === w) { this.worker = null; this.modelReady = false; } return; }
        if (code !== 0) this.onWorkerDown(new Error(`工作线程退出码 ${code}`));
        else this.onWorkerDown(new Error('工作线程已退出'), true);
      });
      this.worker = w;
      this.shutdownDone = false; // 新线程上岗，收线闸重新武装
      // #9 根修（2026-09-13）：主线程**自然**退出的最后一刻，给工作线程发「收线」并等它自然收尾——
      //   unref 线程随主进程死会把 V8 覆盖样本整份弄丢（vector-worker.ts 间歇 0 覆盖的真凶）；
      //   自然退出才有 beforeExit，显式 process.exit 走不到这里（生产路径不受影响）。
      if (!this.beforeExitHooked) {
        this.beforeExitHooked = true;
        process.on('beforeExit', () => { void this.shutdownWorker(); });
      }
      // T117：主线程学到的健康即刻下发；开线程那一刻先灌一次当前快照（免得新线程从零开始又白打一次请求）。
      if (!this.healthOff) this.healthOff = onHealthChange((entries) => { try { this.worker?.postMessage({ healthSync: entries }); } catch { /* 线程已走：下次起线程时再灌 */ } });
      try { w.postMessage({ healthSync: healthSnapshot() }); } catch { /* 灌不进不影响检索 */ }
      log.info('知识库向量检索工作线程已启动（嵌入与余弦在独立线程跑，不占主线程）');
      return w;
    } catch (e) {
      this.workerBroken = true;
      log.warn(`向量检索工作线程启动失败，降级到主线程：${(e as Error).message}`);
      return null;
    }
  }

  /** 工作线程崩溃/退出：拒绝所有在途请求（让它们走降级），并视失败次数决定是否永久降级。 */
  private onWorkerDown(err: Error, quiet = false): void {
    if (this.worker) {
      this.worker = null;
      this.modelReady = false;
      this.failures++;
      if (!quiet) log.warn(`向量检索工作线程异常（${this.failures}/${MAX_WORKER_FAILURES}）：${err.message}`);
      if (this.failures >= MAX_WORKER_FAILURES) {
        this.workerBroken = true;
        log.warn('向量检索工作线程反复异常，永久降级到主线程（功能不受影响、仅检索回到主线程计算）');
      }
    }
    // 在途请求一律拒绝 → 由各方法 catch 后走主线程降级，绝不让检索悬挂或失败。
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
    // 降级态需从盘重读，确保拿到工作线程最后落盘的数据。
    if (this.fallback) this.fallback.loaded = false;
  }

  /**
   * #9 根修·礼貌收线（幂等）：请工作线程自己关端口自然收尾，并等它走完——
   *   线程自然退出时 isolate 正常析构，V8 覆盖样本才落盘（被 unref 拖死/terminate 都保不住）。
   *   铁律 0 护栏：最多等 5 秒，没走完就 terminate 兜底——退出绝不许被这条线程拖死。
   */
  async shutdownWorker(): Promise<void> {
    const w = this.worker;
    if (!w || this.shutdownDone) return;
    this.shutdownDone = true;
    try { w.postMessage({ id: ++this.seq, op: 'shutdown', args: [] }); } catch { /* 线程已走 */ }
    // 收线是「被请求的活」：等待期间计时器必须**带引用**把事件循环留住（否则 loop 一空、进程带着悬空的 await 就退，
    // 收线反倒成了空话）；最多 5 秒，没走完就 terminate 兜底——退出绝不许被这条线程拖死（铁律 0）。
    // 正常走完要立刻 clearTimeout，不然这颗带引用的 5 秒雷反过来把退出拖满 5 秒。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => { w.once('exit', () => resolve(true)); }),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 5000); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!exited && this.worker === w) {
      try { await w.terminate(); } catch { /* 兜底也失败就算了——进程反正要退 */ }
    }
  }

  private request<T>(w: Worker, op: WorkerOp, args: unknown[]): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        w.postMessage({ id, op, args });
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  private fb(): VecState {
    if (!this.fallback) this.fallback = core.createState(this.appDataRoot);
    return this.fallback;
  }

  /** 工作线程优先、失败降级主线程：两条路调用的都是 vector-core 的同一函数，结果一致。 */
  private async run<T>(op: WorkerOp, args: unknown[], fallback: () => T | Promise<T>): Promise<T> {
    this.lastUsedAt = Date.now();
    const w = this.getWorker();
    if (w) this.armIdleUnload();
    if (!w) return fallback();
    try {
      return await this.request<T>(w, op, args);
    } catch (e) {
      // 事情没做成就如实报错。换主线程再做一遍的话，它手上那份索引是旧的，一存盘就把工作线程写好的盖掉。只算向量的两件不碰文件，照旧换。
      if (e instanceof RefusedByWorker && op !== 'embedLocal' && op !== 'warmup') throw e;
      return fallback();
    }
  }

  ensureLoaded(): Promise<void> {
    return this.run('ensureLoaded', [], () => core.ensureLoaded(this.fb()));
  }

  /**
   * ★T110 单工作区热重载（交接包导入落位后调）：返回重读到的块数，-1＝没读成（调用方如实报「没能热加载」）。
   * ★两份运行态都刷：工作线程那份 + 降级态 fallback 那份。只刷工作线程会留裂缝——
   *   一旦工作线程随后崩溃降级，刚导入的向量就凭空消失。fallback 还没建过就不建（fb() 会建，这里刻意不调）。
   */
  async reloadUser(username: string): Promise<number> {
    if (this.fallback) core.reloadUser(this.fallback, username);
    return this.run('reloadUser', [username], () => core.reloadUser(this.fb(), username));
  }

  /** ★T110 全量失效（一键恢复落位后调）：两份运行态一起丢，下次使用各自懒加载重读。 */
  async invalidateAll(): Promise<boolean> {
    if (this.fallback) core.invalidateAll(this.fallback);
    return this.run('invalidateAll', [], () => {
      core.invalidateAll(this.fb());
      return true;
    });
  }

  /** 停下正在建的索引；不传用户名就全部停。见 vector-core。 */
  async stopBuilding(username?: string): Promise<boolean> {
    if (this.fallback) core.stopBuilding(this.fallback, username);
    return this.run('stopBuilding', [username], () => {
      core.stopBuilding(this.fb(), username);
      return true;
    });
  }

  indexEntry(username: string, entryId: string, content: string): Promise<void> {
    const emb = this.embFor(username);
    return this.run('indexEntry', [username, entryId, content, emb], () =>
      core.indexEntry(this.fb(), username, entryId, content, emb),
    );
  }

  removeEntry(username: string, entryId: string): Promise<void> {
    return this.run('removeEntry', [username, entryId], () => core.removeEntry(this.fb(), username, entryId));
  }

  removeEntries(username: string, entryIds: string[]): Promise<void> {
    return this.run('removeEntries', [username, entryIds], () => core.removeEntries(this.fb(), username, entryIds));
  }

  clear(username: string): Promise<void> {
    return this.run('clear', [username], () => core.clear(this.fb(), username));
  }

  hasVectors(username: string): Promise<boolean> {
    const emb = this.embFor(username);
    return this.run('hasVectors', [username, emb], () => core.hasVectors(this.fb(), username, emb));
  }

  chunkCount(username: string): Promise<number> {
    return this.run('chunkCount', [username], () => core.chunkCount(this.fb(), username));
  }

  /** 已建完索引的条目号，查漏建和诊断里的覆盖率用。向量文件这会儿读不出来就抛 VEC_FILE_UNREADABLE。 */
  async indexedEntryIds(username: string): Promise<Set<string>> {
    const ids = await this.run('indexedEntryIds', [username], () => core.indexedEntryIds(this.fb(), username));
    if (!ids) throw new Error(core.VEC_FILE_UNREADABLE);
    return new Set(ids);
  }

  search(username: string, query: string, topK = 4): Promise<SearchHit[]> {
    const emb = this.embFor(username);
    return this.run('search', [username, query, topK, emb], () => core.search(this.fb(), username, query, topK, emb));
  }

  /** 换源重建状态（stale＝旧向量待重建 / rebuilding＝重建在途 / failed＝上次没建成、正走关键词回退等重试）；kick=true 顺手踢一脚后台重建（去重+冷却）。 */
  reconcile(username: string, kick = false): Promise<{ stale: boolean; rebuilding: boolean; failed: boolean }> {
    const emb = this.embFor(username);
    return this.run('reconcile', [username, emb, kick], () => core.reconcileInfo(this.fb(), username, emb, kick));
  }

  /** 当前该工作区用的嵌入源描述（给状态接口回显"本地/云端哪个模型"用；不含密钥字段外露）。 */
  embeddingInfo(username: string): { mode: 'local' | 'remote'; model: string; sig?: string } {
    const emb = this.embFor(username);
    // T117：额外回一个 sig（嵌入源签名·绝不含密钥）——面板据它取这个源的健康（云端原话 + 冷却到点）。只加字段，现有解构调用零影响。
    return emb.remote ? { mode: 'remote', model: emb.remote.model, sig: emb.sig } : { mode: 'local', model: 'bge-small-zh', sig: emb.sig };
  }

  /**
   * 用工作线程里那份模型给主线程算**内置本地**嵌入（2026-09-22·两份模型合一）：记忆近义去重、技能签名与匹配、记忆语义召回回落、
   * 技能自动发现等原本各自在主线程 embed() 再加载一份同样的模型（裸量近 300 MB）、ONNX 前向同步占住主事件循环；现在统一送到这条
   * 线程算，主线程零模型。工作线程不可用 / 崩溃 → 回落**进程内**真算（embedInProcess——绝不绕回 embed()，那会和接力口互相递归），
   * 能力与从前完全一致（铁律 0）。
   */
  embedLocal(texts: string[]): Promise<Float32Array[]> {
    if (!texts.length) return Promise.resolve([]);
    return this.run('embedLocal', [texts], () => embedInProcess(texts));
  }

  /** 把本进程所有 embed()（内置本地嵌入）接到本索引的工作线程：bootstrap 启动时调一次；不调（单测桩）＝原样进程内算。 */
  adoptLocalEmbedding(): void {
    setLocalEmbedVia((texts) => this.embedLocal(texts));
  }

  /** 预热嵌入模型（"开启智能检索"时调）：在工作线程里加载，不占主线程；降级时主线程加载。 */
  warmup(): Promise<boolean> {
    return this.run('warmup', [], () => warmupEmbedder());
  }

  /** 模型状态（未启用/下载中/就绪/出错）：取工作线程那份；降级时取主线程那份。 */
  status(): Promise<{ status: EmbedderStatus; error: string }> {
    return this.run('status', [], () => embedderStatus());
  }
}
