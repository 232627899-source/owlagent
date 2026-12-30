import { defineStore } from 'pinia';

export interface AuthUser {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
  permissions: Record<string, boolean>;
}

const TOKEN_KEY = 'owlagent.token';
// 模块F·代登：进入代登时把「真实管理员的会话令牌」另存一份，供退出代登 / 刷新后回到管理员自身。
//   当前令牌(TOKEN_KEY)切成代登令牌、PRIOR_KEY 暂存管理员令牌；退出时把 PRIOR_KEY 写回 TOKEN_KEY。
const PRIOR_KEY = 'owlagent.priorToken';

/** 登录态：会话令牌 + 当前用户。令牌持久化到 localStorage。 */
export const useAuthStore = defineStore('auth', {
  state: () => ({
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null as AuthUser | null,
    bootHasModel: undefined as boolean | undefined,
    // 只保留当前会话的后续去向。刷新时根据服务端状态重新判断。
    pendingPasswordChange: null as { needsOnboarding: boolean } | null,
    // 模块F·代登：处于代登态时记录发起的真实管理员用户名（由 /api/auth/me 的 impersonatedBy 回填）；非代登态为空。
    impersonatedBy: '',
    // 模块F·代登：代登期间暂存的管理员令牌（持久化，刷新后退出仍可回到管理员）。
    priorToken: localStorage.getItem(PRIOR_KEY) || '',
    // 身份纪元：每切换一次身份（代登进/出）就自增。App 用它作 <router-view> 的 key——
    //   key 一变，整棵路由子树按新身份干净重挂，效果等同过去的整页刷新，但不销毁网页文档，
    //   于是正在进行的屏幕录制（getDisplayMedia）不被打断（用户 2026-07-18）。
    identityEpoch: 0,
    // 账号页、用户管理和跨账号项目续接共用一把锁，防止连续申请多个身份。
    switchingTo: '',
  }),
  getters: {
    isAuthenticated: (s): boolean => !!s.token && !!s.user,
    isImpersonating: (s): boolean => !!s.impersonatedBy,
    canSwitchUser: (s): boolean => !!s.token && s.user?.role === 'admin' && !s.impersonatedBy,
  },
  actions: {
    setSession(token: string, user: AuthUser | null) {
      // 正常登录 / 引导令牌：一律是干净的非代登会话——清掉任何残留的代登暂存，避免串台。
      this.bootHasModel = undefined;
      this.pendingPasswordChange = null;
      this.token = token;
      this.user = user;
      this.impersonatedBy = '';
      this.priorToken = '';
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(PRIOR_KEY);
    },
    /** 刷新「我是谁」：更新当前用户与代登态（impersonatedBy 来自后端 /me）；不动令牌（令牌切换只在代登进入/退出时发生）。 */
    applyMe(user: AuthUser | null, impersonatedBy?: string) {
      this.user = user;
      this.impersonatedBy = impersonatedBy || '';
    },
    /** 身份纪元自增：切换身份后调用，驱动路由子树按新身份重挂（代刷新，但不整页刷新，录制不断）。 */
    bumpIdentityEpoch() {
      this.identityEpoch++;
    },
    /** 模块F·进入代登：暂存管理员令牌 → 切到代登令牌 + 目标身份。随后自增身份纪元让路由子树按目标身份重挂（不整页刷新，录制不断）。 */
    beginImpersonation(impToken: string, target: AuthUser, adminName: string) {
      // ★暂存幂等（C25·2026-09-06 竞态修复）：只在「当前还不是代登态」时写 priorToken。
      //   竞态实证：两条 POST /api/admin/impersonate 几乎同时发出时都还带**管理员令牌**（前端尚未切），
      //   后端 denyNesting 只看请求里的 impersonatedBy，两条都合法都签发；回来跑两遍本方法，
      //   第二遍会把 priorToken 写成第一遍的**代登令牌** → 管理员令牌被永久覆盖（连 localStorage 一起），
      //   此后「退出代登」只退回另一个普通用户，管理员必须重新登录。
      //   所有切换入口在这里统一保留原管理员令牌。
      //   能力一分不减——仍然允许「代登态里换目标」（后端哪天放开嵌套也不会丢管理员令牌），
      //   只是**最初那份**管理员令牌永远不被后来的代登令牌盖掉。
      if (!this.impersonatedBy && !this.priorToken) this.priorToken = this.token; // 暂存真实管理员令牌
      this.bootHasModel = undefined;
      this.pendingPasswordChange = null;
      this.token = impToken;
      this.user = target;
      this.impersonatedBy = adminName;
      localStorage.setItem(PRIOR_KEY, this.priorToken);
      localStorage.setItem(TOKEN_KEY, impToken);
    },
    /** 模块F·退出代登：把令牌切回此前暂存的管理员令牌，清掉代登态。随后由横幅重新拉取 /me 复位管理员身份并自增纪元重挂（不整页刷新，录制不断）。 */
    endImpersonation() {
      if (this.priorToken) {
        this.token = this.priorToken;
        localStorage.setItem(TOKEN_KEY, this.priorToken);
      }
      this.priorToken = '';
      this.impersonatedBy = '';
      localStorage.removeItem(PRIOR_KEY);
    },
    clear() {
      this.bootHasModel = undefined;
      this.pendingPasswordChange = null;
      this.token = '';
      this.user = null;
      this.impersonatedBy = '';
      this.priorToken = '';
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(PRIOR_KEY);
    },
    /** 前端侧权限判断（管理员恒真）；后端仍是权威闸门，这里只用于界面显隐。 */
    can(key: string): boolean {
      if (!this.user) return false;
      if (this.user.role === 'admin') return true;
      return !!this.user.permissions[key];
    },
  },
});
