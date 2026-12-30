/* 离线回归测试：PersonaStore × 工作区键（⑧·修正版）——锁定：
   每个创建的角色一律独立键 r:<id>（绝不占用用户名）；选中角色→其独立空间；未选中/回到默认→用户名(默认助手=既有数据)；
   旧数据里"误占用户名"的角色（上线后发现的 bug）被迁移成独立键。
   运行：cd apps/backend && npx tsx _personas_workspace_test.ts （临时脚本，跑完保留作回归守卫，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PersonaStore } from './src/personas/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-pw-'));
const store = new PersonaStore(dir);

// 1) ★ 新用户第一个角色 → 独立键 r:<id>（绝不占用用户名/默认），且自动选中
const a = store.create('alice', { name: '招商话术顾问', prompt: 'p1' })!;
check('★ 第一个角色也是独立键 r:id（不占用用户名）', a.workspaceKey === 'r:' + a.id && a.workspaceKey !== 'alice');
check('选中a(自动) → activeWorkspaceKey = a 的独立键', store.activeWorkspaceKey('alice') === a.workspaceKey);

// 2) 第二个角色 → 也是独立键；两个角色互不相同、都不等于用户名
const b = store.create('alice', { name: '测温专家', prompt: 'p2' })!;
check('第二个角色独立键', b.workspaceKey === 'r:' + b.id);
check('★ 两角色互不相同且都≠用户名', a.workspaceKey !== b.workspaceKey && a.workspaceKey !== 'alice' && b.workspaceKey !== 'alice');

// 3) 切到 b → b 的独立空间；切到 a → a 的独立空间（各自独立）
store.setActive('alice', b.id);
check('切到b → b 独立空间', store.activeWorkspaceKey('alice') === b.workspaceKey);
store.setActive('alice', a.id);
check('切到a → a 独立空间', store.activeWorkspaceKey('alice') === a.workspaceKey);

// 4) ★ 回到默认（取消选中）→ 用户名（默认助手＝既有数据），绝不等于任何角色的空间
store.setActive('alice', null);
check('★ 回到默认 → 用户名(默认助手)', store.activeWorkspaceKey('alice') === 'alice');
check('★ 默认助手 ≠ 任一角色空间', a.workspaceKey !== 'alice' && b.workspaceKey !== 'alice');

// 5) 无任何角色的用户 → 用户名
check('无角色用户 → 用户名', store.activeWorkspaceKey('bob') === 'bob');

// 6) promptByWorkspaceKey：按独立键反查到角色人设；用户名(默认助手)无角色→空串
check('promptByWorkspaceKey(a键) → a 人设', store.promptByWorkspaceKey(a.workspaceKey) === 'p1');
check('promptByWorkspaceKey(b键) → b 人设', store.promptByWorkspaceKey(b.workspaceKey) === 'p2');
check('★ promptByWorkspaceKey(用户名=默认助手) → 空串(无角色占用)', store.promptByWorkspaceKey('alice') === '');

// 7) ★ 迁移修 bug：旧数据里有角色"误占用户名"(workspaceKey===用户名) → load 后改成独立键；默认助手仍=用户名
const oldData = {
  users: {
    carol: {
      list: [
        { id: 'c1', name: '误占默认的角色', prompt: 'x', createdAt: 1, updatedAt: 1, workspaceKey: 'carol' },
        { id: 'c2', name: '正常独立角色', prompt: 'y', createdAt: 2, updatedAt: 2, workspaceKey: 'r:c2' },
      ],
      activeId: 'c1',
    },
  },
};
fs.writeFileSync(path.join(dir, 'personas.json'), JSON.stringify(oldData), 'utf8');
const store2 = new PersonaStore(dir);
const carol = store2.list('carol').personas;
check('★ 迁移：误占用户名的c1 → 改成独立键 r:c1', carol.find((p) => p.id === 'c1')?.workspaceKey === 'r:c1');
check('迁移：c2 独立键不变 r:c2', carol.find((p) => p.id === 'c2')?.workspaceKey === 'r:c2');
check('★ 迁移后选中c1 → 独立空间 r:c1（不再与默认同数据）', store2.activeWorkspaceKey('carol') === 'r:c1');
store2.setActive('carol', null);
check('★ 迁移后回到默认 → 用户名(carol，既有数据)', store2.activeWorkspaceKey('carol') === 'carol');
check('★ 迁移后默认助手(carol) 无角色占用 → promptByWorkspaceKey 空', store2.promptByWorkspaceKey('carol') === '');

fs.rmSync(dir, { recursive: true, force: true });
console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
