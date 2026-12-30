/**
 * 一键补挂（T81·2026-09-04）：把现有账号按用户名匹配/建档到客户档案——纯函数（可离线单测），
 * 路由层拿 plan 去落盘。策略（保守·绝不误挂）：
 *  · 已挂（customerId 有值且档案存在）→ skip-already；
 *  · 用户名与某客户名完全一致 → exact（复用该档案）；
 *  · 用户名与唯一候选互含（如「世昌-水产」含「世昌」）→ fuzzy-unique；
 *  · 多个候选互含 → ambiguous（列候选，留给管理员手动指定，绝不猜）；
 *  · 无匹配 → none（apply 时新建同名档案再挂——一键补挂的本意：19 个客户账号一键都有档案）。
 * 幂等：重复跑对已挂账号零动作。
 */
export interface LinkPlanItem {
  username: string;
  linkedCustomerId?: string;
  action: 'skip-admin' | 'skip-already' | 'exact' | 'fuzzy-unique' | 'ambiguous' | 'none';
  customerId?: string; // exact/fuzzy-unique 时=将挂的档案 id；none 时缺（apply 新建）
  customerName?: string; // 候选/新建用的名字
  candidates?: Array<{ id: string; name: string }>; // ambiguous 时列全
}

export function planCustomerLinks(
  accounts: Array<{ username: string; customerId?: string; role?: string }>,
  customers: Array<{ id: string; name: string }>,
  opts: { createWhenNone?: boolean } = {},
): LinkPlanItem[] {
  const createWhenNone = opts.createWhenNone !== false; // 缺省：无匹配也建档（一键补挂）
  return accounts.map((a) => {
    if (a.role === 'admin') return { username: a.username, action: 'skip-admin' as const }; // 管理员=操作员不是客户（内置 admin 也不该建档案）
    if (a.customerId && customers.some((c) => c.id === a.customerId)) {
      return { username: a.username, linkedCustomerId: a.customerId, action: 'skip-already' as const };
    }
    const exact = customers.find((c) => c.name === a.username);
    if (exact) return { username: a.username, action: 'exact' as const, customerId: exact.id, customerName: exact.name };
    const fuzzy = customers.filter((c) => c.name.includes(a.username) || a.username.includes(c.name));
    if (fuzzy.length === 1) {
      return { username: a.username, action: 'fuzzy-unique' as const, customerId: fuzzy[0].id, customerName: fuzzy[0].name };
    }
    if (fuzzy.length > 1) {
      return {
        username: a.username,
        action: 'ambiguous' as const,
        candidates: fuzzy.map((c) => ({ id: c.id, name: c.name })),
      };
    }
    return {
      username: a.username,
      action: 'none' as const,
      customerName: createWhenNone ? a.username : undefined,
    };
  });
}
