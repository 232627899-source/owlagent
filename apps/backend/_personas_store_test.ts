/* 离线回归测试：PersonaStore（模块4 角色/人设后端）——锁定 activeId 状态机(自动选首/删活退选/取消选中)
   + 按用户隔离 + activePrompt + 夹紧/上限。运行：cd apps/backend && npx tsx _personas_store_test.ts
   （置于 backend 根，tsconfig.include 只含 src/** 故不进 dist；跑完保留作回归守卫） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { PersonaStore } from './src/personas/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-personas-'));
const store = new PersonaStore(dir);

// 1) 空用户：无角色、无选中
check('empty: no personas', store.list('alice').personas.length === 0);
check('empty: activeId undefined', store.list('alice').activeId === undefined);

// 2) 缺名/缺人设 → 拒绝
check('reject empty name', store.create('alice', { name: '', prompt: 'x' }) === null);
check('reject empty prompt', store.create('alice', { name: 'n', prompt: '' }) === null);

// 3) 创建第一个 → 自动选中(activeId = 首个)
const a = store.create('alice', { name: '测温专家', prompt: '你是测温产品专家' })!;
check('first persona auto-active', store.list('alice').activeId === a.id);
check('activePrompt = a.prompt', store.activePrompt('alice') === a.prompt);

// 4) 创建第二个 → 选中保持在首个(不抢)
const b = store.create('alice', { name: '招商顾问', prompt: '你是招商顾问' })!;
check('alice has 2', store.list('alice').personas.length === 2);
check('active stays on first(a)', store.list('alice').activeId === a.id);

// 5) ★按用户隔离：bob 看不到 alice，跨用户选中无效
const bp = store.create('bob', { name: 'bob 角色', prompt: 'bob only' })!;
check('bob isolated', store.list('bob').personas.length === 1);
check('bob active = bob persona', store.list('bob').activeId === bp.id);
check('alice active unchanged', store.list('alice').activeId === a.id);
check('cross-user activate fails', store.setActive('bob', a.id) === false);

// 6) 切换选中 + activePrompt 跟随
check('setActive to b', store.setActive('alice', b.id) === true);
check('activePrompt follows b', store.activePrompt('alice') === b.prompt);

// 7) 取消选中(回默认) → 无选中、prompt 空
check('deactivate ok', store.setActive('alice', null) === true);
check('activeId cleared', store.list('alice').activeId === undefined);
check('activePrompt empty when none', store.activePrompt('alice') === '');

// 8) ★删除“当前选中”的角色 → 选中顺延到剩余首个(不残留悬空 activeId)
store.setActive('alice', b.id); // active = b ; list 顺序 [b, a]
check('remove active b', store.remove('alice', b.id) === true);
check('active falls back to remaining first(a)', store.list('alice').activeId === a.id);
check('activePrompt = a after fallback', store.activePrompt('alice') === a.prompt);

// 9) 删到空 → activeId undefined
check('remove last', store.remove('alice', a.id) === true);
check('empty again, no active', store.list('alice').personas.length === 0 && store.list('alice').activeId === undefined);

// 10) activate 不存在的 id → false
check('activate missing id fails', store.setActive('alice', 'nope') === false);

// 11) 夹紧：name ≤ 40、prompt ≤ 2000
const c = store.create('carol', { name: 'n'.repeat(60), prompt: 'p'.repeat(3000) })!;
check('name clamped 40', c.name.length === 40);
check('prompt clamped 2000', c.prompt.length === 2000);

// 12) 上限 50
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-personas-cap-'));
const cap = new PersonaStore(d2);
let made = 0;
for (let i = 0; i < 55; i++) if (cap.create('dave', { name: 'k' + i, prompt: 'v' })) made++;
check('cap at 50', made === 50 && cap.list('dave').personas.length === 50);

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(d2, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
