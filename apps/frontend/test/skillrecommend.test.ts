// skillrecommend 岗位推荐目录数据族（SkillsPanel 第五族下沉）行为测试：
// 目录装配（自定义优先·内置减隐藏·已拥有剔除·按名去重）、按部门分组（只留搜索看得见的）、拉取失败退纯内置不炸、
// 隐藏/恢复/删除自定义、一键装齐（catalogPkg 富层六层齐全·装齐互斥·话术·失败上屏）。API 面整面注入假实现。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import fs from 'node:fs';
import { useSkillRecommend, type SkillRecommendApi, type CatalogItem } from '../src/utils/skillrecommend';
import { _seedSkillCatalogForTest } from '../src/data/skill-catalog';

// 2026-10-19（P3-2）：目录改按需加载后，Node 里没有 fetch——直接把真目录（public/skill-catalog.json）灌进去，
//   测试跑的仍是那 127 条真数据，不是造的小样本。
_seedSkillCatalogForTest(JSON.parse(fs.readFileSync(new URL('../public/skill-catalog.json', import.meta.url), 'utf8')));
import type { Skill } from '../src/api/skills';

function mkSkill(name: string, over: Partial<Skill> = {}): Skill {
  return { id: 'id-' + name, name, prompt: '指令' + name, enabled: true, createdAt: 1, updatedAt: 1, ...over } as Skill;
}

function mkFx(over: Partial<SkillRecommendApi> = {}, have: Skill[] = []) {
  const skills = ref<Skill[]>(have);
  const error = ref('');
  const ioMsg = ref('');
  const calls: string[] = [];
  const api: SkillRecommendApi = {
    listCatalog: async () => ({ skills: [mkSkill('自定义王牌', { category: '销售', capabilities: ['web_search'] })], hidden: ['全能话术王'] }),
    setHidden: async (names) => { calls.push('setHidden:' + names.join(',')); return { skills: [], hidden: names }; },
    deleteEntry: async (id) => { calls.push('deleteEntry:' + id); return { skills: [], hidden: [] }; },
    runImport: async (pkg) => {
      calls.push('import:' + (pkg as { count: number }).count);
      return { skills: [], imported: (pkg as { count: number }).count } as never;
    },
    ...over,
  };
  const matchQ = (s: Partial<Skill>) => (s.name || '').includes('') && true;
  const ctl = useSkillRecommend({ skills, error, ioMsg }, matchQ, api);
  return { api, calls, ctl, skills, error, ioMsg };
}

// 兜住 window.confirm（deleteCustom 用）
(globalThis as { window?: unknown }).window = { confirm: () => true };

test('目录装配：自定义优先·内置减隐藏·已拥有剔除·__custom/__id 标记与富层带上', async () => {
  const f = mkFx({}, [mkSkill('全能话术王·已装版')]);
  await f.ctl.loadRecommendCatalog();
  const names = f.ctl.available.value.map((s) => s.name);
  assert.ok(names.includes('自定义王牌'), '管理员自定义条目进目录');
  assert.ok(!names.includes('全能话术王'), '管理员隐藏的内置项不出现');
  const custom = f.ctl.available.value.find((s) => s.name === '自定义王牌') as CatalogItem;
  assert.equal(custom.__custom, true);
  assert.equal(custom.__id, 'id-自定义王牌');
  assert.deepEqual(custom.capabilities, ['web_search'], '富层带上（装齐六层齐全）');
  // 已拥有的（按名）被剔除
  const f2 = mkFx({}, [mkSkill('自定义王牌')]);
  await f2.ctl.loadRecommendCatalog();
  assert.ok(!f2.ctl.available.value.some((s) => s.name === '自定义王牌'), '已添加的不再推荐');
});

test('拉取失败：退化为纯内置静态目录·绝不报错挡面板', async () => {
  const f = mkFx({ listCatalog: async () => { throw new Error('网络断'); } });
  await f.ctl.loadRecommendCatalog();
  assert.equal(f.error.value, '', '失败也不上错误条');
  assert.equal(f.ctl.recommendCustom.value.length, 0);
  assert.ok(f.ctl.available.value.length > 0, '内置目录照常出');
});

test('按部门分组：同部门归一组·保留目录顺序', async () => {
  const f = mkFx();
  await f.ctl.loadRecommendCatalog();
  const groups = f.ctl.availableGroups.value;
  assert.ok(groups.length > 1, '多部门分组');
  const sale = groups.find((g) => g.category === '销售');
  assert.ok(sale && sale.items.some((s) => s.name === '自定义王牌'), '自定义条目归到自己部门');
});

test('隐藏/恢复/删除自定义：走对应 API 并整体换回目录', async () => {
  const f = mkFx();
  await f.ctl.loadRecommendCatalog();
  const builtin = f.ctl.available.value.find((s) => !s.__custom)!;
  await f.ctl.hideBuiltin(builtin);
  assert.deepEqual(f.calls[0], 'setHidden:全能话术王,' + builtin.name, '隐藏＝在现有名单上追加');
  await f.ctl.restoreHidden('全能话术王');
  assert.ok(f.calls[1].startsWith('setHidden:') && !f.calls[1].includes('全能话术王'), '恢复＝从名单剔除');
  await f.ctl.deleteCustom({ name: '自定义王牌', __id: 'id-自定义王牌', __custom: true } as CatalogItem);
  assert.deepEqual(f.calls[2], 'deleteEntry:id-自定义王牌');
  // 内置项（无 __id）删除早退不打接口
  const n = f.calls.length;
  await f.ctl.deleteCustom({ name: '内置项' } as CatalogItem);
  assert.equal(f.calls.length, n, '无 __id 早退');
});

test('一键装齐：catalogPkg 富层齐全·按部门装·互斥·话术；装全部', async () => {
  const f = mkFx();
  await f.ctl.loadRecommendCatalog();
  await f.ctl.installDept({ category: '销售', items: [{ name: '销售技', category: '销售', description: '销售岗常用话术', prompt: 'p', capabilities: ['web_search'], steps: ['一', '二'] }] });
  assert.deepEqual(f.calls[0], 'import:1');
  assert.equal(f.ioMsg.value, '已为「销售」岗位一键装齐 1 个技能');
  // 装齐包富层检查
  let pkgSeen: unknown = null;
  const g = mkFx({ runImport: async (pkg) => { pkgSeen = pkg; return { skills: [], imported: 0 } as never; } });
  await g.ctl.loadRecommendCatalog();
  await g.ctl.installAll();
  const pkg = pkgSeen as { kind: string; count: number; items: Array<Record<string, unknown>> };
  assert.equal(pkg.kind, 'owlagent-skills-package', '与导出/导入同口径包');
  const customItem = pkg.items.find((it) => it.name === '自定义王牌')!;
  assert.deepEqual(customItem.capabilities, ['web_search'], '装齐不装空壳·富层带上');
  assert.equal(g.ioMsg.value, '推荐技能你已全部拥有', '装 0 个＝全部已拥有话术');
  // 互斥：装齐中再装早退
  const h = mkFx();
  h.ctl.installing.value = '销售';
  await h.ctl.installDept({ category: '客服', items: [{ name: 'x', category: '客服', description: '夹具条目', prompt: 'p' }] });
  assert.equal(h.calls.length, 0, '装齐中互斥');
  // 失败上屏
  const k = mkFx({ runImport: async () => { throw new Error('后端拒了'); } });
  await k.ctl.loadRecommendCatalog();
  await k.ctl.installDept({ category: '销售', items: [{ name: 'x', category: '销售', description: '夹具条目', prompt: 'p' }] });
  assert.equal(k.error.value, '后端拒了');
  assert.equal(k.ctl.installing.value, null, '失败也放闸');
});
