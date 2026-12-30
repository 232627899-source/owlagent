import { exitImpersonation } from '../api/admin';
import { apiGet } from '../api/client';
import type { useAuthStore } from '../stores/auth';
import type { AuthUser } from '../stores/auth';

/**
 * 退出代登的完整动作（2026-08-30 从 ImpersonationBanner.doExit 抽出单源——横幅退役、顶部角色 chip 代登态接管）：
 * 切回管理员令牌 → 重新拉 /me 复位身份 → 自增身份纪元让路由子树按管理员干净重挂（不整页刷新·录制不断）。
 * 失败＝什么都没变，返回 false 让调用方提示重试。
 */
export async function exitImpersonationFully(auth: ReturnType<typeof useAuthStore>): Promise<boolean> {
  try {
    await exitImpersonation(); // 须用「当前」代登令牌调用——后端据此销毁该令牌并留痕
  } catch {
    return false;
  }
  auth.endImpersonation(); // 令牌切回真实管理员（这一步只切令牌、不动 user）
  try {
    const me = await apiGet<{ user: AuthUser; impersonatedBy?: string }>('/api/auth/me');
    auth.applyMe(me.user, me.impersonatedBy);
    auth.bumpIdentityEpoch();
    return true;
  } catch {
    // 令牌已切回管理员，但复位「我是谁」失败（罕见·多为瞬时网络）——整页刷新兜底重建管理员上下文，确保身份绝不停在错位状态。
    location.reload();
    return true;
  }
}
