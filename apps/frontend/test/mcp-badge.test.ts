/* 源码闸：MCP 面板「待管理员启用」徽章 + 一键启用 + 白名单编辑行（T101·升级方案 W10·2026-09-04）。
   前端测试跑在 tsx --test（没有 vue 插件、import 不了 .vue），所以按源码文本钉——
   钉的是「这三件 UI 一件都不能悄悄消失」：后端把不放行的 stdio 条目挡下来了，
   面板要**如实告诉用户为什么没连上、并给出恢复的路**，绝不静默失效让人以为坏了。 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = (p: string): string =>
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', p), 'utf8');

test('T101 McpPanel：pendingAdmin 渲染「待管理员启用」徽章 + 一句人话说明', () => {
  const v = src('src/components/McpPanel.vue');
  assert.ok(/data-testid="mcp-pending-admin"/.test(v), '徽章要有稳定的 testid，供无头验收定位');
  assert.ok(
    /<span v-if="s\.pendingAdmin"[^>]*data-testid="mcp-pending-admin"[^>]*>待管理员启用<\/span>/.test(v),
    '徽章必须绑在 s.pendingAdmin 上、文案就是「待管理员启用」',
  );
  assert.ok(
    /v-if="s\.pendingAdmin" class="tnote"/.test(v) && /审批当前命令、参数与环境/.test(v),
    '被挡的条目要说清「为什么没连上、怎么恢复」，不得再声称单凭白名单即可恢复',
  );
  assert.ok(/v-if="isAdmin && pending\.length"/.test(v), '管理员必须看到跨工作区迁移清单');
  assert.ok(/@click="adminEnable\(item\.server, item\.workspaceKey\)"/.test(v), '迁移审批必须携带目标工作区，不能误批到自己名下');
  assert.ok(/export function listMcpPendingAdmin\(\)/.test(src('src/api/mcp.ts')), '迁移清单必须真接后端 API');
});

test('T101 McpPanel：管理员才看得到「一键启用」按钮与白名单编辑行（普通用户视角零打扰）', () => {
  const v = src('src/components/McpPanel.vue');
  assert.ok(
    /<button v-if="isAdmin && s\.pendingAdmin"[^>]*data-testid="mcp-admin-enable"[^>]*>一键启用<\/button>/.test(v),
    '「一键启用」必须同时满足「是管理员」与「这条待启用」两个条件才出现',
  );
  assert.ok(/@click="adminEnable\(s\)"/.test(v), '按钮要真接上 adminEnable');
  // 白名单编辑行：v-if="isAdmin" 与该输入框必须在同一块（普通用户根本渲染不出这一行）
  const rowMatch = v.match(/<div v-if="isAdmin" class="frow allowrow">[\s\S]*?<\/div>\s*<\/div>/);
  assert.ok(rowMatch, '白名单编辑行必须整块挂在 v-if="isAdmin" 下');
  assert.ok(/data-testid="mcp-allowlist-input"/.test(rowMatch![0]), '输入框在这一块里面');
  assert.ok(/@click="saveAllowlist"/.test(rowMatch![0]), '保存按钮在这一块里面');
  assert.ok(/const isAdmin = computed\(\(\) => auth\.user\?\.role === 'admin'\)/.test(v), 'isAdmin 取自登录态角色');
  assert.ok(/if \(!isAdmin\.value\) return;/.test(v), '非管理员不去拉白名单（拉了必 403、徒增噪音）');
});

test('T101 api/mcp.ts：pendingAdmin/adminApproved 字段与三个封装齐备', () => {
  const a = src('src/api/mcp.ts');
  assert.ok(/pendingAdmin\?: boolean;/.test(a), 'McpServer 要有 pendingAdmin（后端 list 带回来的徽章依据）');
  assert.ok(/adminApproved\?: boolean;/.test(a), 'McpServer 要有 adminApproved（管理员已背书）');
  assert.ok(/export function getMcpAllowlist\(\)/.test(a) && /'\/api\/mcp\/allowlist'/.test(a), '要有读白名单封装');
  assert.ok(/export function setMcpAllowlist\(allowlist: string\[\]\)/.test(a), '要有写白名单封装');
  assert.ok(/export function adminEnableMcp\(id: string, workspaceKey\?: string, expectedVersion\?: number\)/.test(a), '要有一键启用封装（可带别人的工作区）');
  assert.ok(/\/admin-enable/.test(a), '一键启用打到 /admin-enable');
});
