/* 离线回归测试：SkillsStore（模块6 技能后端）——锁定按用户隔离(防串号/数据泄露)、CRUD、长度夹紧、上限。
   运行：cd apps/backend && npx tsx _skills_store_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { SkillsStore, MAX_NAME, MAX_PROMPT } from './src/skills/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-skills-'));
const store = new SkillsStore(dir);

// 1) 空用户 → 空列表
check('empty user has no skills', store.list('alice').skills.length === 0);

// 2) 缺名/缺指令 → 拒绝
check('reject empty name', store.create('alice', { name: '', prompt: 'x' }) === null);
check('reject empty prompt', store.create('alice', { name: 'n', prompt: '' }) === null);

// 3) 正常创建 → 有 id、enabled 默认 true、时间戳
const s = store.create('alice', { name: '整理纪要', category: '文档', prompt: '把记录整理成纪要' });
check('create returns skill', !!s);
check('default enabled=true', s!.enabled === true);
check('has id + timestamps', !!s!.id && s!.createdAt > 0 && s!.updatedAt > 0);
check('alice sees 1 skill', store.list('alice').skills.length === 1);

// 4) ★ 按用户隔离：bob 看不到 alice 的技能（防串号/泄露）
store.create('bob', { name: 'bob 的技能', prompt: 'bob only' });
check('bob isolated from alice', store.list('bob').skills.length === 1);
check('alice still only 1', store.list('alice').skills.length === 1);
check('bob cannot see alice skill', !store.list('bob').skills.some((x) => x.id === s!.id));

// 5) 更新 / 启停 / 删除
const u = store.update('alice', s!.id, { name: '会议纪要', enabled: false });
check('update name', u!.name === '会议纪要');
check('update enabled=false', u!.enabled === false);
check('setEnabled back to true', store.setEnabled('alice', s!.id, true)!.enabled === true);
check('cannot update across user', store.update('bob', s!.id, { name: 'x' }) === null);
check('remove ok', store.remove('alice', s!.id) === true);
check('remove gone', store.list('alice').skills.length === 0);

// 6) 长度夹紧：期望值不写死，直接用生产常量。这条断言当初被隔离，正是因为 FR4 把指令上限放开之后
//    测试还在断那个旧数字；改成 import 常量，产品再调也不会再过期。
const longName = 'n'.repeat(MAX_NAME + 20);
const longPrompt = 'p'.repeat(MAX_PROMPT + 1000);
const c = store.create('carol', { name: longName, prompt: longPrompt });
check(`name clamped to MAX_NAME(${MAX_NAME})`, c!.name.length === MAX_NAME);
check(`prompt clamped to MAX_PROMPT(${MAX_PROMPT})`, c!.prompt.length === MAX_PROMPT);

// 7) ★「数量一个不少」——这条断言的**极性是反的**，别照着老版本改回去。
//    老版本断的是 `cap at 100 skills`（第 101 条被拒）。那个上限**已被用户明令取消**：
//      · apps/backend/src/skills/store.ts:569 逐字「不设数量上限：用户的技能有多少装多少
//        （用户 2026-06-25 明令『一个不少』，并修复『同名就被挡掉、少导入一个』的 bug）」
//    所以正确的归还不是把 100 改成更大的数（还是在断一个不存在的上限），更不是把上限加回产品源码
//    （那是直接违反铁律 0）。反过来钉住「不设上限」这条能力本身，这样写的断言永不过期。
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-skills-nocap-'));
const cap = new SkillsStore(d);
const WANT = 105; // 比历史上限 100 多 5 条：正好落在「老上限会拒、现行不该拒」的区间里
let created = 0;
for (let i = 0; i < WANT; i++) if (cap.create('dave', { name: 'k' + i, prompt: 'v' })) created++;
check(`★不设数量上限：建 ${WANT} 条就该有 ${WANT} 条（一个不少）`, created === WANT && cap.list('dave').skills.length === WANT);
// 同名不同指令＝两个不同技能，都要装得进（配套修掉的那个「同名就被挡掉、少导入一个」的 bug）
check('同名但指令不同 → 两条都在（不许「同名就挡掉」）',
  !!cap.create('dave', { name: 'k0', prompt: '另一套指令' }) && cap.list('dave').skills.filter((x) => x.name === 'k0').length === 2);

// 8) 置顶 + 用量统计 + 排序（模块6 重点优化新逻辑：pinned > useCount 稳定排序）
const eA = store.create('eve', { name: 'A技能', prompt: 'pa' });
const eB = store.create('eve', { name: 'B技能', prompt: 'pb' });
const eC = store.create('eve', { name: 'C技能', prompt: 'pc' });
check('eve 初始 3 条', store.list('eve').skills.length === 3);
// recordUse：useCount 累加、记 lastUsedAt、**不动 updatedAt**（使用≠修改）
const beforeUpd = eA!.updatedAt;
const ru1 = store.recordUse('eve', eA!.id);
check('recordUse useCount=1', ru1!.useCount === 1);
check('recordUse 记 lastUsedAt', typeof ru1!.lastUsedAt === 'number' && ru1!.lastUsedAt! > 0);
check('recordUse 不动 updatedAt(使用≠修改)', ru1!.updatedAt === beforeUpd);
store.recordUse('eve', eA!.id); // A=2
store.recordUse('eve', eB!.id); // B=1，C=0
// 排序：无置顶时按 useCount 降序 → A(2) > B(1) > C(0)
check('按常用降序排列 A>B>C', JSON.stringify(store.list('eve').skills.map((x) => x.name)) === JSON.stringify(['A技能', 'B技能', 'C技能']));
// 置顶 C → 浮到最前（即便 useCount=0）；其余仍按常用
check('setPinned 成功', store.setPinned('eve', eC!.id, true)!.pinned === true);
const ord2 = store.list('eve').skills.map((x) => x.name);
check('置顶 C 浮到最前(即便用量0)', ord2[0] === 'C技能' && ord2[1] === 'A技能' && ord2[2] === 'B技能');
// 取消置顶 → delete pinned、回落常用排序
check('取消置顶 delete pinned', store.setPinned('eve', eC!.id, false)!.pinned === undefined);
check('取消置顶后回落 A>B>C', JSON.stringify(store.list('eve').skills.map((x) => x.name)) === JSON.stringify(['A技能', 'B技能', 'C技能']));
// create 带 pinned:true → 新建即置顶、排最前
const eP = store.create('eve', { name: 'P技能', prompt: 'pp', pinned: true });
check('create pinned:true 生效', eP!.pinned === true);
check('新建置顶项排最前', store.list('eve').skills[0].name === 'P技能');
// recordUse 不存在 id → null（不创建空记录）
check('recordUse 不存在 id → null', store.recordUse('eve', 'nope') === null);

// 清理临时目录
fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(d, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
