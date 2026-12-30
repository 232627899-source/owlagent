import { parentPort, workerData } from 'node:worker_threads';
import { CleanupStore } from './store.js';
import { conversationReferences } from '../chat/conv-shards.js';

/**
 * 清理扫描的**工作线程**（2026-10-18）：那次扫描要 stat 四万多个文件（媒体 33k + 工作区 7k + 浏览器目录 7k），
 * 实测一次 **约 7 秒**——而这套走的是 readdirSync/statSync，跑在主线程上会把整个后端（含正在流式的对话）冻住 7 秒。
 *
 * 这里把「只读扫描」整段搬到工作线程：主线程只收一个 JSON。**删除仍然留在主线程**（破坏性动作不走后台，免得失去可见性）。
 * 主线程提供其他库的引用快照。会话库在本线程逐条检查，避免清理预热时停顿。
 */
interface ScanJob {
  filesRoot: string;
  olderThanDays?: unknown;
  liveBuckets?: string[];
  observeRoot?: string;
  observeDirs?: Array<{ name: string; dir: string }>;
  workspaceRoot?: string;
  convIds: string[];
  conversationRoot?: string;
  refUrls: string[];
  sweepContent: boolean;
}

const job = workerData as ScanJob;
const store = new CleanupStore(job.filesRoot, {
  ...(job.observeRoot ? { observeRoot: job.observeRoot } : {}),
  ...(job.observeDirs ? { observeDirs: job.observeDirs } : {}),
  ...(job.workspaceRoot ? { workspaceRoot: job.workspaceRoot } : {}),
  convIds: () => job.convIds,
  refUrls: () => job.refUrls,
});

try {
  if (job.conversationRoot) job.refUrls = job.refUrls.concat(conversationReferences(job.conversationRoot));
  const result = store.scan(job.olderThanDays, job.liveBuckets);
  parentPort?.postMessage({ ok: true, result });
} catch (e) {
  parentPort?.postMessage({ ok: false, error: (e as Error).message || String(e) });
}
