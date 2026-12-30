// skills/package.ts 导出/导入/复制族（第三族）行为测试：
// sanitizeCapabilities/sanitizeSteps 白名单与规整、skillSig 判重口径、导出三包（剥离元数据/保原序/选导）、
// previewImportItems dry-run 四分、importWithResolutionInto 五路处置（新增/相同略过/覆盖备份/跳过/都留）、
// 复制与下发共享件（buildSkillCopyItem/serializeSkillsFrom/dispatchSkills）。离线零副作用（内存 UserSkills）。
import { test } from 'node:test';
import assert from 'node:assert';
import {
  SKILL_CAPABILITIES,
  MAX_STEPS,
  MAX_STEP_LEN,
  sanitizeCapabilities,
  sanitizeSteps,
  skillSig,
  toPackageSkills,
  exportAllSkills,
  exportManySkills,
  previewImportItems,
  importWithResolutionInto,
  importManySkills,
  buildSkillCopyItem,
  serializeSkillsFrom,
  dispatchSkills,
} from '../../src/skills/package.js';
import type { Skill, UserSkills } from '../../src/skills/store.js';

let seq = 0;
/** 造一条合法技能（id 自增·时间戳固定，字段可覆盖）。 */
function mkSkill(over: Partial<Skill> = {}): Skill {
  seq += 1;
  return {
    id: 's' + seq,
    name: '技能' + seq,
    prompt: '指令内容' + seq,
    enabled: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...over,
  };
}

function mkUser(list: Skill[] = []): UserSkills {
  return { list };
}

test('sanitizeCapabilities：只留白名单 tag·去重·按目录规范序·空→undefined', () => {
  const all = SKILL_CAPABILITIES.map((c) => c.tag);
  // 乱序 + 重复 + 非法混入 → 去重且按目录序输出
  const messy = [all[5], 'run_command', all[2], all[5], '  ', all[2], 'operate_computer'];
  assert.deepEqual(sanitizeCapabilities(messy), [all[2], all[5]], '非法 tag 丢弃·去重·规范序');
  // 字符串入参：逗号/顿号/换行分隔都吃
  assert.deepEqual(sanitizeCapabilities(`${all[0]},${all[1]}、${all[0]}`), [all[0], all[1]]);
  // 危险能力绝不进白名单（安全先行：声明也不注入）
  assert.equal(sanitizeCapabilities(['run_command', 'operate_computer']), undefined);
  assert.equal(sanitizeCapabilities([]), undefined);
  assert.equal(sanitizeCapabilities(''), undefined);
  assert.equal(sanitizeCapabilities(undefined), undefined);
});

test('sanitizeSteps：只按换行分步·trim 去空·截长限量·空→undefined', () => {
  assert.deepEqual(sanitizeSteps(' 第一步 \n\n第二步\n  \n第三步'), ['第一步', '第二步', '第三步'], '空行丢弃·逐条 trim');
  // 一步内的逗号/顿号绝不误拆（与触发词的逗号分隔刻意不同）
  assert.deepEqual(sanitizeSteps('先搜 A，再搜 B、最后汇总'), ['先搜 A，再搜 B、最后汇总']);
  // 超长一步截到 MAX_STEP_LEN
  const long = 'x'.repeat(MAX_STEP_LEN + 50);
  assert.equal(sanitizeSteps([long])![0].length, MAX_STEP_LEN, '超长截断防溢出');
  // 超量截尾：顺序在前者优先
  const many = Array.from({ length: MAX_STEPS + 5 }, (_, i) => '步骤' + i);
  assert.equal(sanitizeSteps(many)!.length, MAX_STEPS, '最多保留 MAX_STEPS 步');
  assert.equal(sanitizeSteps(['  ', '']), undefined);
  assert.equal(sanitizeSteps(undefined), undefined);
});

test('skillSig：名称不分大小写+内容指纹——连指令一字不差才算真重复', () => {
  assert.equal(skillSig('写作', '指令A'), skillSig(' 写作 ', '指令A'), '名称 trim+大小写不敏感');
  assert.notEqual(skillSig('写作', '指令A'), skillSig('写作', '指令B'), '同名不同指令＝两个技能（一个不少）');
  assert.notEqual(skillSig('写作', '指令A'), skillSig('翻译', '指令A'));
});

test('导出三包：剥离 id/时间/用量·保持用户列表原顺序·选导 ids 去重与不存在跳过', () => {
  const a = mkSkill({ name: '甲', capabilities: ['web_search'], pinned: true });
  const b = mkSkill({ name: '乙' });
  const c = mkSkill({ name: '丙' });
  const u = mkUser([a, b, c]);
  const all = exportAllSkills(u);
  assert.equal(all.count, 3);
  assert.deepEqual(all.items.map((i) => i.name), ['甲', '乙', '丙'], '原顺序');
  assert.ok(!('id' in all.items[0]) && !('createdAt' in all.items[0]), '剥离元数据只留可复用本体');
  assert.equal(all.items[0].pinned, true, '置顶保留');
  assert.deepEqual(all.items[0].capabilities, ['web_search']);
  const some = exportManySkills(u, [c.id, a.id, c.id, '不存在']);
  assert.deepEqual(some.items.map((i) => i.name), ['甲', '丙'], '按列表原顺序而非 ids 顺序·去重·不存在静默跳过');
  assert.equal(toPackageSkills([]).count, 0, '空列表→空包');
});

test('previewImportItems：new/identical/conflict/invalid 四分·counts 与 conflictNames 对齐·只读不改库', () => {
  const exist = mkSkill({ name: '写作', prompt: '旧指令' });
  const u = mkUser([exist]);
  const before = u.list.length;
  const pv = previewImportItems(u, [
    { name: '全新', prompt: '新指令' },
    { name: '写作', prompt: '旧指令' }, // 同名同内容 → identical
    { name: '写作', prompt: '不一样的指令' }, // 同名不同内容 → conflict
    { name: '', prompt: 'x' }, // 非法
    { name: '缺指令' },
    '不是对象',
  ]);
  assert.deepEqual(pv.counts, { new: 1, identical: 1, conflict: 1, invalid: 3 });
  assert.deepEqual(pv.conflictNames, ['写作']);
  assert.equal(u.list.length, before, 'dry-run 绝不改库');
  assert.equal(pv.items[2].existingLen, exist.prompt.length);
  assert.equal(pv.items[2].incomingLen, '不一样的指令'.length);
});

test('importWithResolutionInto·新增：新技能浮到最前·全字段规整落库·changed=true', () => {
  const u = mkUser([mkSkill({ name: '旧' })]);
  const { res, changed } = importWithResolutionInto(u, 'u1', [
    { name: '新技能', prompt: '新指令', capabilities: ['web_search', 'bad_tag'], steps: '一\n二', pinned: true },
  ]);
  assert.equal(res.added, 1);
  assert.equal(changed, true);
  const s = u.list[0];
  assert.equal(s.name, '新技能', '导入的浮到最前');
  assert.deepEqual(s.capabilities, ['web_search'], '能力过白名单·非法丢弃');
  assert.deepEqual(s.steps, ['一', '二']);
  assert.equal(s.pinned, true);
  assert.ok(s.id && s.createdAt > 0, '重新生成 id 与时间戳（导入＝本机新建）');
});

test('importWithResolutionInto·相同略过：名称+指令一字不差→identicalSkipped·不翻倍（同包重导安全）', () => {
  const u = mkUser([mkSkill({ name: '写作', prompt: '同一指令' })]);
  const { res, changed } = importWithResolutionInto(u, 'u1', [{ name: '写作', prompt: '同一指令' }]);
  assert.equal(res.identicalSkipped, 1);
  assert.equal(res.added, 0);
  assert.equal(u.list.length, 1, '不翻倍');
  // 包内自撞：同批两条一模一样 → 第二条也被略过
  const r2 = importWithResolutionInto(u, 'u1', [
    { name: '全新', prompt: 'X' },
    { name: '全新', prompt: 'X' },
  ]);
  assert.equal(r2.res.added, 1);
  assert.equal(r2.res.identicalSkipped, 1);
  assert.equal(changed, false);
});

test('importWithResolutionInto·覆盖：旧版整本先进备份区（origin 标签对）·就地替换保留 id/createdAt', () => {
  const old = mkSkill({ name: '写作', prompt: '旧指令', createdAt: 1111, updatedAt: 1111 });
  const u = mkUser([old]);
  const { res, changed } = importWithResolutionInto(u, 'u1', [{ name: '写作', prompt: '新指令', category: '文案' }], { default: 'overwrite' });
  assert.equal(res.overwritten, 1);
  assert.equal(changed, true);
  assert.equal(u.list.length, 1, '就地替换不新增');
  const cur = u.list[0];
  assert.equal(cur.id, old.id, '保留 id');
  assert.equal(cur.createdAt, 1111, '保留 createdAt');
  assert.equal(cur.prompt, '新指令');
  assert.equal(cur.category, '文案');
  assert.ok(cur.updatedAt > 1111, 'updatedAt 刷新');
  const bk = (u.backups || [])[0];
  assert.ok(bk, '旧版进备份区（可回滚）');
  assert.equal(bk.prompt, '旧指令');
  assert.equal(bk.skillId, old.id);
  assert.equal(bk.origin, 'import-overwrite', '默认来源标签＝导入覆盖');
});

test('importWithResolutionInto·跳过与都留：skip 不动旧版·keep 新旧两份都留；perName 优先于 default', () => {
  const u = mkUser([mkSkill({ name: 'A', prompt: '旧A' }), mkSkill({ name: 'B', prompt: '旧B' })]);
  const { res } = importWithResolutionInto(u, 'u1', [
    { name: 'A', prompt: '新A' },
    { name: 'B', prompt: '新B' },
  ], { default: 'skip', perName: { B: 'keep' } });
  assert.equal(res.skipped, 1, 'A 按 default 跳过');
  assert.equal(res.kept, 1, 'B 按 perName 都留');
  assert.equal(u.list.length, 3);
  assert.equal(u.list.find((s) => s.name === 'A')!.prompt, '旧A', 'skip 的旧版原样不动');
  const bs = u.list.filter((s) => s.name === 'B');
  assert.deepEqual(bs.map((s) => s.prompt).sort(), ['新B', '旧B'], 'keep＝新旧两份都在');
  assert.notEqual(bs[0].id, bs[1].id, '副本独立 id');
});

test('importWithResolutionInto·非法与空批：invalid 计数·空批/空用户→changed=false 不动库', () => {
  const u = mkUser([]);
  const r1 = importWithResolutionInto(u, 'u1', [{ name: '', prompt: 'x' }, { name: 'y' }, null, 42]);
  assert.equal(r1.res.invalid, 4);
  assert.equal(r1.changed, false);
  const r2 = importWithResolutionInto(u, 'u1', []);
  assert.equal(r2.changed, false);
  const r3 = importWithResolutionInto(u, '', [{ name: 'a', prompt: 'b' }]);
  assert.equal(r3.changed, false, '空用户名不动库');
  assert.equal(u.list.length, 0);
});

test('importManySkills 兼容封装＝default keep：同名不同内容都留·一字不差才略过', () => {
  const u = mkUser([mkSkill({ name: '写作', prompt: '旧指令' })]);
  const { res } = importManySkills(u, 'u1', [
    { name: '写作', prompt: '新指令' },
    { name: '写作', prompt: '旧指令' },
  ]);
  assert.equal(res.kept, 1);
  assert.equal(res.identicalSkipped, 1);
  assert.equal(u.list.length, 2);
});

test('buildSkillCopyItem/serializeSkillsFrom：剥离元数据成可复用本体·找不到的 id 静默跳过', () => {
  const src = mkSkill({ name: '原型', prompt: '指令', capabilities: ['make_document'], pinned: true });
  const item = buildSkillCopyItem(src);
  assert.ok(!('id' in item) && !('createdAt' in item), '剥离 id/时间');
  assert.equal(item.name, '原型');
  assert.deepEqual(item.capabilities, ['make_document']);
  const items = serializeSkillsFrom((id) => (id === src.id ? src : undefined), [src.id, '不存在']);
  assert.equal(items.length, 1, '不存在静默跳过·绝不中断整批');
  assert.equal(items[0].name, '原型');
});

test('dispatchSkills：跨工作区下发走统一导入管道·覆盖时旧版进目标自己的备份区（origin=admin-dispatch）', () => {
  const srcSkill = mkSkill({ name: '下发技', prompt: '新指令' });
  const getSkill = (id: string) => (id === srcSkill.id ? srcSkill : undefined);
  const target = mkUser([mkSkill({ name: '下发技', prompt: '目标旧版' })]);
  const { res, changed } = dispatchSkills(target, 'u2', getSkill, [srcSkill.id], { default: 'overwrite' });
  assert.equal(res.overwritten, 1);
  assert.equal(changed, true);
  const bk = (target.backups || [])[0];
  assert.equal(bk.origin, 'admin-dispatch', '来源标签＝管理员下发');
  assert.equal(bk.prompt, '目标旧版', '目标自己的旧版可回滚');
  // 一条都没命中 → 空明细·绝不报错中断
  const r2 = dispatchSkills(target, 'u2', () => undefined, ['x', 'y']);
  assert.deepEqual(r2.res, { added: 0, overwritten: 0, skipped: 0, kept: 0, identicalSkipped: 0, invalid: 0 });
  assert.equal(r2.changed, false);
});
