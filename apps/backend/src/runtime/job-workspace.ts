/**
 * T105 · 「这轮作业是谁的」进程内登记表。
 *
 * 为什么单独一件、不直接问 ChatJobManager：`chat/jobs.ts` 现在正好卡在超大文件门禁封顶（2000 行·
 * regression-packaging.test.ts HOTSPOT_CAPS），往里加任何一行都会让必跑门禁当场红；而这张表本身
 * 就该是「多条起引擎的路径共用的一处真源」——日后哪条路径要接上身份，一行 registerJobWorkspace 即可。
 *
 * 用在哪：引擎经**内部令牌**回调 `/api/browser/*` 时带 `X-OwlAgent-Job: <作业 id>`，后端据此反查
 * 「这轮活是谁的」，再决定采集仓落哪个账号的分区、内置浏览器实例算谁在占用（公开模式）。
 *
 * 纪律：
 *  · 只在内存、只存 {username, workspaceKey}、不落盘、不进日志、不出接口；
 *  · 有界（超上限先淘汰最早登记的一批），作业 id 是 UUID/随机串、不可猜；
 *  · **查不到＝不认**，绝不猜身份、绝不回落到某个共用前缀（那等于把隔离又打开一道缝）。
 */
import { randomUUID } from 'node:crypto';

const MAX = 2000;

export interface JobOwner {
  username: string;
  workspaceKey: string;
}

const table = new Map<string, JobOwner>();

/** 登记一轮作业的归属（对话路由起作业时调）。同 id 重复登记＝覆盖，最后一次为准。 */
export function registerJobWorkspace(jobId: string, owner: JobOwner): void {
  const id = String(jobId || '');
  if (!id || !owner?.username) return;
  if (table.size >= MAX) {
    // 有界淘汰：一次砍掉最早的四分之一（Map 迭代即插入序），避免每次登记都做一次删除。
    for (const k of [...table.keys()].slice(0, Math.floor(MAX / 4))) table.delete(k);
  }
  table.set(id, { username: owner.username, workspaceKey: owner.workspaceKey || owner.username });
}

/**
 * 现起一个作业号并登记归属，返回这个号（给「没有现成作业 id」的路径用，如 RPA 执行口）。
 * 为什么 RPA 也必须有：RPA 的 `browser.*` 步骤经引擎 tool_browser 打的正是 /api/browser/*，
 * 它同样下发 allow_browser——不给它身份，公开模式下这些步骤会被实例占用者约束整片挡在门外（＝弱化能力）。
 * 号用 UUID：不可猜、不撞。
 */
export function mintJobWorkspace(owner: JobOwner): string {
  const id = randomUUID();
  registerJobWorkspace(id, owner);
  return id;
}

/** 反查一轮作业归谁；查不到返回 null（调用方据此拒绝，绝不猜）。 */
export function resolveJobWorkspace(jobId: string): JobOwner | null {
  return table.get(String(jobId || '')) || null;
}

/** 注销（可选）：作业收尾时调。不调也无妨——表有界、条目只是一对账号/工作区键。 */
export function unregisterJobWorkspace(jobId: string): void {
  table.delete(String(jobId || ''));
}

/** 单测用：清空登记表（生产链路一律不调）。 */
export function _resetJobWorkspaceTable(): void {
  table.clear();
}
