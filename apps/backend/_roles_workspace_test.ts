/* 离线回归测试：角色=独立工作区（⑧）纯逻辑底座 roles/workspace —— 锁定修正后规则：
   创建的角色一律独立键 r:<id>、绝不占用用户名；选中角色→其独立键；无选中/选中不存在→用户名(默认助手=既有数据)。
   运行：cd apps/backend && npx tsx _roles_workspace_test.ts  （临时脚本，跑完保留作回归守卫，不进 dist） */
import {
  resolveWorkspaceKey,
  defaultWorkspaceKey,
  newRoleWorkspaceKey,
  isDefaultWorkspace,
  ROLE_WS_PREFIX,
  type RoleRef,
} from './src/roles/workspace.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const u = 'wanglaoshi';

// 1) 没有任何角色 → 用户名（默认助手＝既有数据）
check('no roles → username', resolveWorkspaceKey(u, [], undefined) === u);
check('no roles, activeId given → still username', resolveWorkspaceKey(u, [], 'x') === u);

// 2) 默认助手键＝用户名；新角色键带前缀且≠用户名
check('defaultWorkspaceKey = username', defaultWorkspaceKey(u) === u);
const k2 = newRoleWorkspaceKey('abc123');
check('newRoleWorkspaceKey 前缀正确', k2 === ROLE_WS_PREFIX + 'abc123');
check('★ 新角色键 ≠ 用户名（独立、不与默认助手共享）', k2 !== u);

// 3) 构造：两个角色（都是独立键，没有谁占用用户名）
const roles: RoleRef[] = [
  { id: 'sales', workspaceKey: newRoleWorkspaceKey('sales') },
  { id: 'support', workspaceKey: newRoleWorkspaceKey('support') },
];
check('★ 角色一律独立、绝不占用用户名', roles.every((r) => r.workspaceKey !== u));
check('active=sales → r:sales', resolveWorkspaceKey(u, roles, 'sales') === ROLE_WS_PREFIX + 'sales');
check('active=support → r:support', resolveWorkspaceKey(u, roles, 'support') === ROLE_WS_PREFIX + 'support');

// 4) ★ 没选中 → 用户名（默认助手，既有数据），绝不回退到"第一个角色"（修上线后 bug）
check('★ no active → 用户名(默认助手)', resolveWorkspaceKey(u, roles, undefined) === u);
check('★ active 不存在 → 用户名(默认助手)', resolveWorkspaceKey(u, roles, 'ghost') === u);

// 5) isDefaultWorkspace 判定
check('isDefaultWorkspace(username) true', isDefaultWorkspace(u, u) === true);
check('isDefaultWorkspace(r:xxx) false', isDefaultWorkspace(u, ROLE_WS_PREFIX + 'x') === false);

// 6) 空用户名 → 空键（防串号）
check('empty username → empty key', resolveWorkspaceKey('', roles, 'sales') === '');

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
