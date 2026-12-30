/** 受控能力清单（04 篇权限矩阵）。**铁律：每一项都必须对应一个真实功能、并真受其管**——
 *  要么后端路由 requirePermission(该键) 设防、要么经对话能力旗标交引擎按其开关工具、要么是它专属的入口显隐；
 *  绝不留「目录里有勾选框、却控制不了任何东西」的装饰性空挡（那会误导管理员、违背「权限要和功能对应」）。
 *  terminal＝「编程功能」（让 AI 跑命令 / 写改本机文件，即编程链的真执行）；
 *  operate_computer＝「控制电脑」（看屏幕 + 代点击/打字，驱动本机桌面）；browser＝「操作浏览器」（驱动内置浏览器开/读网页）。
 *  这三项是高危能力，默认关；由管理员在「用户管理」里显式授予某账号后，后端据此放行、引擎据此才暴露对应工具（真控、非装饰）。
 *  注：用户管理本身按「角色＝管理员」设防（见 users/routes.ts），非一条可下放的权限位，故不入此清单。 */
export const PERMISSION_KEYS = [
  'chat',
  'models',
  'profiles',
  'skills',
  'memory',
  'group_chat',
  'jobs',
  'channels',
  'ai_big_data',
  'logs',
  'usage',
  'settings',
  'files',
  'studio',
  'terminal',
  'operate_computer',
  'browser',
  'gateways',
  'plugins',
] as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export type PermissionMap = Record<PermissionKey, boolean>;

/** 普通用户默认权限：日常自助所需开，涉他人/系统级/高危关（04 篇矩阵）。 */
export const DEFAULT_USER_PERMISSIONS: PermissionMap = {
  chat: true,
  models: true,
  // 角色/人设＝纯自助能力（管理「自己的」AI 角色，不涉他人/不系统级/不高危），按「日常自助所需开」默认开；
  // 且新用户出厂即播 8 个专家角色（各带一套记忆/知识库/技能），关着这位会让出厂角色全被挡在 requirePermission('profiles')
  // 之外（GET /api/personas → 403、顶栏切换角色 chip 也被 v-if 隐藏），用户看不到本应拥有的出厂角色（用户 2026-06-30 实机指出）。
  profiles: true,
  skills: true,
  memory: true,
  group_chat: false,
  jobs: true,
  channels: true,
  ai_big_data: false,
  logs: true,
  usage: true,
  settings: true,
  files: true,
  studio: true, // 录屏创作（智能封面/字幕/剪辑/海报等 AI 编排）——自助内容创作，默认开
  terminal: false, // 编程功能（跑命令/写改文件）——高危，默认关
  operate_computer: false, // 控制电脑（看屏幕/代点击打字）——高危，默认关
  browser: false, // 操作浏览器（驱动内置浏览器）——高危，默认关
  gateways: false,
  plugins: true,
};

/** 管理员恒为全开。 */
export function adminPermissions(): PermissionMap {
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true])) as PermissionMap;
}

/** 把外部传入的权限并到默认值上，过滤未知键、保证与权威清单 PERMISSION_KEYS 一致（不漏项、不混入已废弃键）。 */
export function normalizePermissions(input?: Partial<PermissionMap>): PermissionMap {
  const out: PermissionMap = { ...DEFAULT_USER_PERMISSIONS };
  if (input) {
    for (const k of PERMISSION_KEYS) {
      if (typeof input[k] === 'boolean') out[k] = input[k] as boolean;
    }
  }
  return out;
}

/**
 * 读时计算「当前生效权限」——这是所有「读取某账户权限」的**唯一口径**：UI 展示（toPublicAccount/toPublicUser）、
 * 登录 / 「我是谁」响应、以及鉴权注入（attachAuth → requirePermission / 能力旗标）都必须走它，
 * 绝不各处直接回放可能过期的 account.permissions（用户 2026-06-23 实机踩坑：内置 admin 的存储快照早于
 * operate_computer / browser 两键创建——缺这两键、还残留废弃键，直接回放就出现「管理员的控制电脑/操作浏览器没勾」，
 * 与「管理员恒为全开」自相矛盾）。把这条逻辑收成一处，杜绝某个边界忘了归一化而悄悄回潮（同一逻辑只留一处）。
 *   - 管理员：恒返回当前全量全开 adminPermissions()（对任何时候建的 admin 都成立，日后再加权限键管理员也自动就有）。
 *   - 普通用户：把存储快照并到当前清单默认值上 normalizePermissions——缺某个「默认开」的新键时按默认开（与 UI 显示一致、
 *     enforcement 不会比 UI 更紧），而高危键默认关、缺键即关（始终朝安全侧），已显式授予的原样保留、已废弃键滤除。
 */
export function effectivePermissions(
  role: 'admin' | 'user',
  stored?: Partial<PermissionMap>,
): PermissionMap {
  return role === 'admin' ? adminPermissions() : normalizePermissions(stored);
}
