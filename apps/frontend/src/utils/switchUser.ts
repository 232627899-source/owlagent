import { ui as uiText } from '../i18n/ui.js';
import type { Router } from 'vue-router';
import type { useAuthStore } from '../stores/auth';
import { impersonate } from '../api/admin';
import { apiGet } from '../api/client';

// 项目续接需要在路由重挂后打开指定会话。普通切换不应带入上一次的目标。
export const PENDING_OPEN_CONV_KEY = 'owlagent.pendingOpenConv';

export async function switchUser(
  auth: ReturnType<typeof useAuthStore>,
  router: Pick<Router, 'push'>,
  username: string,
  conversationId?: string,
): Promise<void> {
  const admin = auth.user;
  if (!admin || !auth.canSwitchUser) {
    throw new Error(uiText('请先用管理员账号登录。'));
  }
  if (!username || username === admin.username) throw new Error(uiText('请选择其他用户。'));
  if (auth.switchingTo) throw new Error(uiText('正在切换用户，请稍候。'));
  const token = auth.token;
  const epoch = auth.identityEpoch;
  let switchedToken: string;
  auth.switchingTo = username;
  try {
    const r = await impersonate(username);
    if (auth.token !== token || auth.identityEpoch !== epoch || auth.user?.username !== admin.username ||
        !auth.canSwitchUser) {
      throw new Error(uiText('登录账号已变化，请重新选择。'));
    }
    const target = r?.target;
    if (r?.ok !== true || typeof r.token !== 'string' || !r.token.trim() || r.token === token || target?.username !== username ||
        target.role !== 'user' || target.disabled || !target.permissions || typeof target.permissions !== 'object' ||
        Array.isArray(target.permissions)) {
      throw new Error(uiText('未能确认目标账号，已保留当前登录。'));
    }
    if (conversationId) sessionStorage.setItem(PENDING_OPEN_CONV_KEY, conversationId);
    else sessionStorage.removeItem(PENDING_OPEN_CONV_KEY);
    auth.beginImpersonation(r.token, {
      username: target.username, role: target.role, profileDir: target.profileDir, permissions: target.permissions,
    }, admin.username);
    auth.bumpIdentityEpoch();
    switchedToken = r.token;
  } finally {
    auth.switchingTo = '';
  }
  // 身份已切换。首次配置的探测不阻塞返回管理员，结果只对本次登录有效。
  try {
    const s = await apiGet<{ hasModel: boolean; needsOnboarding?: boolean }>('/api/models/state');
    if (auth.token !== switchedToken || auth.identityEpoch !== epoch + 1) return;
    if (s.needsOnboarding ?? !s.hasModel) {
      sessionStorage.removeItem(PENDING_OPEN_CONV_KEY);
      void router.push('/setup');
    }
  } catch { /* 模型探测失败不撤销已完成的切换。 */ }
}
