import { randomBytes } from 'node:crypto';
import type { KnowledgeScope } from './gateway.js';

/**
 * 知识库检索授权票（2026-09-21·优化清单第 1 条「让 AI 在干活中途能自己去查知识库」）。
 *
 * 引擎是同机子进程，没有登录态、也不知道自己在替哪个账号 / 哪个角色工作区干活。后端在每次拉起引擎时**随负载**下发一张
 * 只在内存里的一次性票（kb_grant）：票 → {账号, 工作区, 入口通道, 窗口}。引擎的 search_knowledge / read_knowledge_entry
 * 工具带着票回调 /api/knowledge-internal/*，后端凭票还原作用域、跑与轮前预取**同一条**检索管线（gatewayAssemble）——
 * 同一份风险过滤、同一份「只读本角色 + 本人订阅的共享库」口径，绝不多看一眼别人的库。
 *
 * 票只在内存、随进程消失；TTL 6 小时（长任务一跑就是几小时）；总数封顶防被撑爆；票号 24 字节随机、只走 stdin 负载与请求体，
 * 绝不进 URL、绝不进日志。子代理沿用父会话的票（作用域跟随父会话，与文件读权限同一口径）。
 */
export interface KnowledgeGrant extends KnowledgeScope {
  issuedAt: number;
  expiresAt: number;
}

const GRANT_TTL_MS = 6 * 60 * 60_000;
const MAX_GRANTS = 5000;
const grants = new Map<string, KnowledgeGrant>();
// 长对话只保护确实绑定本次作业的检索票。普通票继续遵守原来的过期时间。
type OwnerState = boolean | 'paused';
const live = new WeakMap<KnowledgeGrant, () => OwnerState>();

function ownerState(g: KnowledgeGrant): OwnerState {
  try {
    const state = live.get(g)?.();
    return state === 'paused' ? state : state === true;
  } catch { return false; }
}

export function bindActiveKnowledgeGrant(
  id: string | undefined, account: string, workspace: string, active: () => OwnerState, now = Date.now(),
): (() => void) | undefined {
  if (!id) return;
  const grant = grants.get(id);
  if (!grant || grant.expiresAt <= now || live.has(grant) ||
      grant.account !== account || grant.workspaceKey !== workspace || grant.channel !== 'web') return;
  live.set(grant, active);
  return () => {
    live.delete(grant);
    if (grants.get(id) === grant) grants.delete(id);
  };
}


function sweep(now: number): void {
  for (const [id, g] of grants) if (g.expiresAt <= now && ownerState(g) === false) grants.delete(id);
  // 仍超封顶（极端高并发）：按签发先后淘汰最老的——最老的多半早已跑完
  if (grants.size > MAX_GRANTS) {
    const ids = [...grants.entries()]
      .map(([id, g]) => ({ id, active: ownerState(g) !== false, issued: g.issuedAt }))
      .sort((a, b) => Number(a.active) - Number(b.active) || a.issued - b.issued)
      .slice(0, grants.size - MAX_GRANTS).map(({ id }) => id);
    for (const id of ids) grants.delete(id);
  }
}

/** 签一张票（每次拉起引擎签一张）。 */
export function issueKnowledgeGrant(scope: KnowledgeScope, now: number = Date.now()): string {
  const id = randomBytes(24).toString('hex');
  grants.set(id, { ...scope, issuedAt: now, expiresAt: now + GRANT_TTL_MS });
  sweep(now); // 先记后清：新票永远是最新签的，超封顶淘汰的只会是最老的
  return id;
}

/** 凭票还原作用域；票不存在 / 过期 / 形状不对 → undefined（调用方按 403 处理）。 */
export function resolveKnowledgeGrant(id: unknown, now: number = Date.now()): KnowledgeScope | undefined {
  if (typeof id !== 'string' || !/^[0-9a-f]{48}$/.test(id)) return undefined;
  const g = grants.get(id);
  if (!g) return undefined;
  const state = live.has(g) ? ownerState(g) : g.expiresAt > now;
  if (state === 'paused') return undefined;
  if (!state) {
    grants.delete(id);
    return undefined;
  }
  const { issuedAt: _i, expiresAt: _e, ...scope } = g;
  return scope;
}

export function revokeKnowledgeGrant(id: string): void {
  grants.delete(id);
}

export function _knowledgeGrantCountForTest(): number {
  return grants.size;
}

export function _resetKnowledgeGrantsForTest(): void {
  grants.clear();
}
