import { parentPort, workerData } from 'node:worker_threads';
import * as core from './vector-core.js';
import { warmupEmbedder, embedderStatus, embedInProcess, LOCAL_EMBEDDING, type KbEmbedding } from './embedder.js';
// T117：嵌入源健康表在本线程是**另一份模块实例**——两向同步，免得「主线程冷却了、工作线程还在照打」。
import { onHealthChange, merge as mergeHealth, type EmbedHealth } from './embed-health.js';

/**
 * 知识库向量检索·**工作线程**（用户 2026-06-27·检索移出主线程）：
 * 把"嵌入（ONNX 前向，CPU 密集、原会同步占用后端主线程）+ 余弦 Top-K 遍历"放到这条独立线程里跑，
 * 多人同时检索 / 建大文档索引，都不再卡后端主事件循环——网页端、各 IM 通道照常秒级响应。
 *
 * 协议：主线程发 { id, op, args }，这里执行同名核函数后回 { id, ok, result } 或 { id, ok:false, error }。
 * 状态（向量内存索引 + 模型）只此一份、由本线程独占，绝无两份数据各读各的之虞。
 */

const appDataRoot = (workerData && (workerData as { appDataRoot?: string }).appDataRoot) || '';
const state = core.createState(appDataRoot);
let announcedReady = false; // 本线程是否已广播过「模型就绪」

type Op =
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

interface Req {
  id: number;
  op: Op;
  args: unknown[];
}

/** 主线程传来的嵌入源描述（postMessage 结构化克隆的普通对象）；缺省内置本地。 */
function embArg(v: unknown): KbEmbedding {
  const o = v as KbEmbedding | undefined;
  return o && typeof o.sig === 'string' && o.sig ? o : LOCAL_EMBEDDING;
}

async function handle(op: Op, args: unknown[]): Promise<unknown> {
  switch (op) {
    case 'ensureLoaded':
      core.ensureLoaded(state);
      return true;
    // ★T110 热导入不丢：外部把向量文件整批换掉后，工作线程里那份内存索引也得跟着刷，否则查到的还是旧的
    case 'reloadUser':
      return core.reloadUser(state, args[0] as string);
    case 'invalidateAll':
      core.invalidateAll(state);
      return true;
    case 'stopBuilding':
      core.stopBuilding(state, args[0] as string | undefined);
      return true;
    case 'indexEntry':
      await core.indexEntry(state, args[0] as string, args[1] as string, args[2] as string, embArg(args[3]));
      return true;
    case 'removeEntry':
      core.removeEntry(state, args[0] as string, args[1] as string);
      return true;
    case 'removeEntries':
      core.removeEntries(state, args[0] as string, args[1] as string[]);
      return true;
    case 'clear':
      core.clear(state, args[0] as string);
      return true;
    case 'hasVectors':
      return core.hasVectors(state, args[0] as string, embArg(args[1]));
    case 'chunkCount':
      return core.chunkCount(state, args[0] as string);
    case 'indexedEntryIds':
      return core.indexedEntryIds(state, args[0] as string);
    case 'search':
      return core.search(state, args[0] as string, args[1] as string, args[2] as number | undefined, embArg(args[3]));
    case 'reconcile':
      return core.reconcileInfo(state, args[0] as string, embArg(args[1]), args[2] as boolean | undefined);
    case 'embedLocal': // 2026-09-22 两份模型合一：主线程的内置本地嵌入（记忆去重 / 技能签名与匹配 / 召回回落）也送到这里算——模型全进程只此一份
      return embedInProcess(args[0] as string[]);
    case 'warmup':
      return warmupEmbedder();
    case 'status':
      return embedderStatus();
    default:
      throw new Error(`未知操作：${op}`);
  }
}

// T117：本线程学到的嵌入源健康（永久错冷却 / 云端自报每批上限）即刻回送主线程——
//   一次 404 全进程只打一次请求、只刷一条日志，面板拿到的也是同一份真相。
onHealthChange((entries) => parentPort?.postMessage({ health: entries }));

parentPort?.on('message', (msg: Req | { healthSync: Array<[string, EmbedHealth]> }) => {
  // 主线程下发的健康表：并进本线程（只取更"新"的那份，见 embed-health.merge）。
  const sync = (msg as { healthSync?: Array<[string, EmbedHealth]> }).healthSync;
  if (sync) {
    mergeHealth(sync);
    return;
  }
  const req = msg as Req;
  // #9 根修（2026-09-13）：主线程自然退出前的礼貌收线——回执后关端口，让本线程事件循环**自然排空**。
  //   自然退出的 isolate 才把 V8 覆盖样本落盘；被主进程带着死（unref 线程）/terminate 强杀都保不住。
  if (req.op === 'shutdown') {
    try { parentPort?.postMessage({ id: req.id, ok: true, result: true }); } catch { /* 端口已关 */ }
    setImmediate(() => { try { parentPort?.close(); } catch { /* 已关 */ } });
    return;
  }
  void (async () => {
    try {
      const result = await handle(req.op, req.args);
      parentPort?.postMessage({ id: req.id, ok: true, result });
      // 2026-10-18：模型一旦真加载好就广播一次——主线程据此在 /api/health 上区分「线程在跑」与「模型已加载」
      //   （后者才是那 ~700MB 常驻的来源）。只广播变化，不刷屏。
      if (!announcedReady && embedderStatus().status === 'ready') {
        announcedReady = true;
        parentPort?.postMessage({ modelReady: true });
      }
    } catch (e) {
      parentPort?.postMessage({ id: req.id, ok: false, error: (e as Error).message || String(e) });
    }
  })();
});
