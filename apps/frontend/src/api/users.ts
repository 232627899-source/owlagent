import { ui as uiText } from '../i18n/ui.js';
import { apiGet, apiFetch } from './client';

export const PERM_LABELS: Record<string, string> = {
  get chat() { return uiText('对话'); },
  get models() { return uiText('模型'); },
  get profiles() { return uiText('角色管理'); },
  get skills() { return uiText('技能'); },
  get memory() { return uiText('记忆'); },
  get group_chat() { return uiText('工作组'); },
  get jobs() { return uiText('定时任务'); },
  get channels() { return uiText('外部通道'); },
  get ai_big_data() { return uiText('AI大数据'); },
  get logs() { return uiText('运行日志'); },
  get usage() { return uiText('用量'); },
  get settings() { return uiText('设置'); },
  get files() { return uiText('文件'); },
  get studio() { return uiText('录屏创作'); },
  get terminal() { return uiText('编程功能'); },
  get operate_computer() { return uiText('控制电脑'); },
  get browser() { return uiText('操作浏览器'); },
  get gateways() { return uiText('网关管理'); },
  get plugins() { return uiText('插件'); },
};

export function isSwitchableUser(user: PublicUser): boolean {
  return user?.role === 'user' && !!user.username && !user.disabled && (!user.expiresAt || user.expiresAt >= Date.now());
}

export interface ModelAccess {
  mode: 'all' | 'allowlist';
  allow?: Array<{ provider: string; model: string }>;
}

export interface PublicUser {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
  modelAccess: ModelAccess;
  permissions: Record<string, boolean>;
  disabled: boolean;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  lastLoginAt?: number;
  builtin: boolean;
  /** ★security-14：登录连续失败被锁时的解锁时间点（epoch ms）；只在锁中才带（管理员视角）。 */
  lockedUntil?: number;
}

/** #6e 出厂内置角色（供「新建用户」勾选）：defaultSelected=true 的默认勾选（当前 8 个品牌角色全 true）。 */
export interface BuiltinRole {
  id: string;
  name: string;
  defaultSelected: boolean;
}

export function listUsers() {
  return apiGet<{ users: PublicUser[]; permissionKeys: string[]; builtinRoles?: BuiltinRole[] }>('/api/users');
}

export function createUser(body: {
  username: string;
  password: string;
  role?: 'admin' | 'user';
  permissions?: Record<string, boolean>;
  /** #6e 给新用户配备的内置角色 id 列表（缺省＝全部内置角色；空数组＝不配备任何内置角色）。 */
  roleIds?: string[];
}) {
  return apiFetch<{ user: PublicUser }>('/api/users', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function updateUser(
  username: string,
  patch: { password?: string; permissions?: Record<string, boolean>; disabled?: boolean },
) {
  return apiFetch<{ user: PublicUser }>(`/api/users/${encodeURIComponent(username)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteUser(username: string) {
  return apiFetch(`/api/users/${encodeURIComponent(username)}`, { method: 'DELETE' });
}

/** ★security-14：管理员手动解锁被登录失败锁住的账号（原先锁了只能干等 15 分钟）。 */
export function unlockUser(username: string) {
  return apiFetch<{ ok: boolean; wasLocked: boolean }>(`/api/users/${encodeURIComponent(username)}/unlock`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/** #438 批量授权回执：改了几人的功能权限 / 插件、跳过了哪些管理员、哪些用户没找到。 */
export interface BatchPermResult {
  ok: boolean;
  permissionUsers: number;
  pluginUsers: number;
  skippedAdmin: string[];
  notFound: string[];
}
/**
 * #438 批量授权：管理员一次性对所选多个用户改「功能权限 + 插件（工具）开关」。
 *  - permissions＝偏移补丁：只放要改的键（true=开 / false=关），没放的键原样保留；管理员恒全开会被跳过。
 *  - plugins.mode='all'＝全部工具开启（清空减法名单）；'custom'＝按 disabledUnits 关掉这些能力单元；不传＝不动插件。
 */
export function batchUpdatePermissions(body: {
  usernames: string[];
  permissions?: Record<string, boolean>;
  plugins?: { mode: 'all' | 'custom'; disabledUnits?: string[] };
}) {
  return apiFetch<BatchPermResult>('/api/users/batch-permissions', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** #6d 单角色「恢复出厂配置」回执：删了几条出厂旧件、按种子重建了几条（知识/技能/记忆各计）。 */
export interface RoleRestoreResult {
  id: string;
  name: string;
  knowledgeRemoved: number;
  knowledgeRestored: number;
  skillsRemoved: number;
  skillsRestored: number;
  memoryRemoved: number;
  memoryRestored: number;
}
/** #6d 整账号「恢复出厂配置」回执：动了哪些角色、备份落在哪。 */
export interface RestoreSummary {
  account: string;
  restored: boolean;
  backupDir?: string;
  roles: RoleRestoreResult[];
}

/**
 * #6d 恢复出厂配置：把该账号「已安装且白名单允许」的角色的知识库/记忆/技能刷回出厂种子（后端先备份、保留用户自建、不动人设）。
 * roleIds 省略＝该账号已安装角色全恢复；给了就只恢复其中这几个内置角色。
 */
export function restoreFactory(username: string, roleIds?: string[]) {
  return apiFetch<{ summary: RestoreSummary }>(`/api/users/${encodeURIComponent(username)}/restore-factory`, {
    method: 'POST',
    body: JSON.stringify(roleIds ? { roleIds } : {}),
  });
}

/** 账号改名·数据迁移回执（2026-09-21）：每一处动了什么、快照落在哪、旧名还残留在哪（空＝改干净了）。 */
export interface RenameReport {
  ok: boolean;
  from: string;
  to: string;
  dryRun: boolean;
  snapshotDir?: string;
  steps: Array<{ store: string; action: string; changed: number; note?: string }>;
  conflicts: string[];
  /** 目标名下别处已有旧数据、旧名在那一处没东西要搬（不拦，只提醒：新账号会看到那些旧数据）。 */
  warnings: string[];
  residuals: string[];
  note?: string;
}
export interface RenameResult {
  ok: boolean;
  dryRun?: boolean;
  from: string;
  to: string;
  report: RenameReport;
  /** 改名前吊销了 TA 几条登录会话（TA 要用新名字重新登录）。 */
  sessionsRevoked?: number;
  /** 改完是否全部热加载生效；false 时 notReloaded 列出没刷成的部件（重启一次程序即完全生效）。 */
  hotLoaded?: boolean;
  notReloaded?: string[];
}
/**
 * 账号改名（仅管理员）：账号 + 名下全部数据（对话/知识库/记忆/技能/定时任务/通道/交付物…）一起改到新名字下。
 * 后端先空跑核对、再做快照、再改、改完扫残留；目标名下已有任何数据一律拒绝（绝不合并）。dryRun=true 只算不改。
 */
export function renameUser(username: string, newUsername: string, dryRun = false) {
  return apiFetch<RenameResult>(`/api/users/${encodeURIComponent(username)}/rename`, {
    method: 'POST',
    body: JSON.stringify({ newUsername, dryRun }),
  });
}
