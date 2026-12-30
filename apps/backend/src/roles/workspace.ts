/**
 * 角色 = 独立工作区（05 篇模块4 升级 / 用户 2026-06-13 ⑧）——纯逻辑底座。
 *
 * 目标：一个用户可绑定多个「角色」，每个角色是一套**独立工作区**（各自的记忆/技能/模型/知识库/
 * 通道/网关/插件/MCP/日志/对话）。所有"按角色隔离"的数据都用一个稳定的「工作区键 workspaceKey」分区。
 *
 * ★零风险迁移基石：用户的「默认角色」工作区键 = 用户名本身。于是**现有的、按用户名落盘的数据，
 *   原样成为该用户默认角色的数据**——不搬动、不复制、永不丢失，也永远不会因切角色而"凭空消失"
 *   （直击 paths.ts 血泪：数据可移植、判错不致消失）。新建角色才拿到全新的空工作区键。
 *
 * 本文件是**纯函数 + 类型**，不碰任何现有存储/数据，可离线自验；后续各 store 改造时统一复用此解析。
 */

/** 一个角色在工作区维度的最小引用（真正的角色实体含名称/人设等，在角色存储里）。 */
export interface RoleRef {
  id: string;
  /** 该角色的工作区键：所有按角色隔离的数据都用它分区。默认角色＝用户名（沿用既有数据，零迁移）。 */
  workspaceKey: string;
  /** 是否为该用户的默认/主角色（其工作区键＝用户名，承载既有数据）。 */
  isDefault?: boolean;
}

/** 新角色工作区键的统一前缀（与"用户名即默认角色键"区分开，永不相撞）。 */
export const ROLE_WS_PREFIX = 'r:';

/** 新角色的工作区键：稳定且与默认角色（用户名）不相撞。 */
export function newRoleWorkspaceKey(roleId: string): string {
  return ROLE_WS_PREFIX + roleId;
}

/** 某用户「默认角色」的工作区键＝用户名本身（既有数据原样成为默认角色的数据，零迁移）。 */
export function defaultWorkspaceKey(username: string): string {
  return username;
}

/**
 * 解析「当前工作区键」：给定用户名、其角色列表、当前选中角色 id → 数据分区键。
 * 规则（用户 2026-06-13 修正：创建的角色一律独立、绝不占用默认；「默认助手」＝未选角色＝用户名）：
 *  1) 选中某存在的角色 → 用该角色的 workspaceKey（一律 r:<id>，独立空间）；
 *  2) 没选中 / 选中的角色不存在 → **回退用户名**（＝默认助手＝既有数据）。
 * 注意：绝不再把"第一个角色/某角色"当默认（否则该角色会和默认助手共享同一份数据，正是上线后发现的 bug）。
 */
export function resolveWorkspaceKey(username: string, roles: RoleRef[], activeId?: string): string {
  if (!username) return '';
  if (activeId && roles && roles.length) {
    const active = roles.find((r) => r.id === activeId);
    if (active && active.workspaceKey) return active.workspaceKey;
  }
  return username; // 无选中角色 → 默认助手工作区（用户名，承载既有数据）
}

/** 该工作区键是否为某用户的「默认角色」（即等于用户名，承载既有数据）。 */
export function isDefaultWorkspace(username: string, workspaceKey: string): boolean {
  return !!username && workspaceKey === username;
}
