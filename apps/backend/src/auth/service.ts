import { AccountStore, isAccountUsable, type Account } from './accounts.js';
import { TokenStore } from './tokens.js';
import { LoginLock } from './login-lock.js';
import { adminPermissions, effectivePermissions, type PermissionMap } from './permissions.js';

/** 鉴权通过后注入请求上下文的当前主体信息。 */
export interface AuthInfo {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
  permissions: PermissionMap;
  via: 'static' | 'session';
  /**
   * ⑧ 当前角色的「工作区键」：按角色隔离的数据（记忆/技能/模型/知识库/通道/网关/插件/MCP/日志/对话）
   * 都用它分区。默认角色＝用户名（承载既有数据）。由 attachAuth 每请求按"当前选中角色"实时解析；
   * 缺省回退用户名（保证既有数据永不丢/空）。账户/角色注册表等"用户级"数据仍用 username。
   */
  workspaceKey: string;
  /**
   * 模块F·代登：处于「管理员免密代登」态时，记录发起的真实管理员用户名（username 已是被代登的目标）。
   * 普通登录/静态令牌主体不带此字段。下游据此留痕（强制审计）与拒绝高危账户操作（改密码/账户安全设置 §8.3）。
   */
  impersonatedBy?: string;
}

/** 对外暴露的用户信息（绝不含密码哈希/盐）。 */
export interface PublicUser {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
  permissions: PermissionMap;
  modelAccess: Account['modelAccess'];
  disabled: boolean;
  expiresAt?: number;
  lastLoginAt?: number;
}

export function toPublicUser(a: Account): PublicUser {
  return {
    username: a.username,
    role: a.role,
    profileDir: a.profileDir,
    // 登录 / 「我是谁」/ 本地引导令牌响应给前端的权限，与 UI、鉴权共用读时计算唯一口径：
    //   管理员恒全开、普通用户补默认滤废弃键——绝不回放可能过期的存储快照（详见 effectivePermissions 注释）。
    permissions: effectivePermissions(a.role, a.permissions),
    modelAccess: a.modelAccess,
    disabled: a.disabled,
    expiresAt: a.expiresAt,
    lastLoginAt: a.lastLoginAt,
  };
}

/** 静态令牌主体 = 内置管理员（绑定 default、全权限）。workspaceKey 默认用户名，attachAuth 会按当前角色细化。 */
export function staticAdminAuth(): AuthInfo {
  return {
    username: 'admin',
    role: 'admin',
    profileDir: 'default',
    permissions: adminPermissions(),
    via: 'static',
    workspaceKey: 'admin',
  };
}

/**
 * 鉴权服务容器：聚合账户、令牌、登录锁，并持有部署模式。
 * 公开/云端模式（10 篇标记触发）下禁用静态令牌、强制登录；P1 先默认本地模式。
 */
export class AuthService {
  readonly accounts: AccountStore;
  readonly tokens: TokenStore;
  readonly lock: LoginLock;
  readonly publicMode: boolean;

  constructor(appDataRoot: string, opts?: { publicMode?: boolean }) {
    this.accounts = new AccountStore(appDataRoot);
    this.tokens = new TokenStore(appDataRoot);
    this.lock = new LoginLock(appDataRoot);
    this.publicMode = opts?.publicMode ?? false;
  }

  init(): void {
    this.accounts.ensureBuiltinAdmin();
    this.accounts.runStartupMigrations(); // 一次性补齐：存量用户开启「角色/人设」权限，看见出厂自带的 8 角色
    this.accounts.sweepStaleInitialPassword(); // ★X-16：死口令清扫——admin 改过密码后，初始密码文件即删（不再躺盘上）
    if (!this.publicMode) this.tokens.getStaticToken();
  }

  /** 账户当前是否可登录（未禁用、未过期）——判定本体在 accounts.ts 的 isAccountUsable（★T106 收成一处真源）。 */
  isUsable(a: Account): boolean {
    return isAccountUsable(a);
  }
}
