import { createHash } from 'node:crypto';

/**
 * 角色目录名（04 篇命名规则）：
 * - 内置管理员 admin → 固定 `default`。
 * - 其余 → `<前缀>-<用户名规整>-<哈希>`：前缀 a(管理员)/u(普通用户)。
 *
 * 中文用户名规整成 ASCII 后可能变空或与他人重名 → 追加用户名摘要前 8 位作哈希后缀，
 * 保证不同用户**永不撞目录**（血泪第 7 条）。首字符由前缀保证为字母。
 */
export function profileDirName(username: string, role: 'admin' | 'user'): string {
  if (username === 'admin') return 'default';
  const prefix = role === 'admin' ? 'a' : 'u';
  const slug = username
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const hash = createHash('sha256').update(username).digest('hex').slice(0, 8);
  const name = slug ? `${prefix}-${slug}-${hash}` : `${prefix}-${hash}`;
  return name.slice(0, 40);
}
