// C25-E · bigdata/fields-catalog.ts 补测（此前零测试）。
// 这张目录直接驱动「字段权限配置」页：编号撞了会串档、单价错了会算错钱、
// 默认开的那几项与「已接入的查询能力」对不上就会出现「界面勾着但点了没反应」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JX_FIELD_CATALOG } from '../../src/bigdata/fields-catalog.js';

test('C25·字段目录①：编号唯一（撞号＝两个字段共用一条权限开关，勾一个另一个跟着变）', () => {
  const seen = new Map<string, number>();
  for (const f of JX_FIELD_CATALOG) seen.set(f.id, (seen.get(f.id) || 0) + 1);
  const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  assert.deepEqual(dup, [], `编号必须唯一，重复的：${dup.join(', ')}`);
});

test('C25·字段目录②：每条五要素齐全且形状正确（id / cat / name 非空，price 是正有限小数）', () => {
  const bad: string[] = [];
  for (const f of JX_FIELD_CATALOG) {
    if (!f.id || typeof f.id !== 'string') bad.push(`${f.id}:id`);
    if (!f.cat || !/^\d+\./.test(f.cat)) bad.push(`${f.id}:cat「${f.cat}」应形如「1.基本信息」`);
    if (!f.name || typeof f.name !== 'string') bad.push(`${f.id}:name`);
    if (typeof f.price !== 'number' || !Number.isFinite(f.price) || f.price <= 0) bad.push(`${f.id}:price=${f.price}`);
  }
  assert.deepEqual(bad, [], `字段形状有问题：${bad.slice(0, 8).join(' / ')}`);
});

test('C25·字段目录③：单价只许是已知的三档（0.02 / 0.08 / 0.2）——冒出第四档就是抄错了价', () => {
  const known = new Set([0.02, 0.08, 0.2]);
  const odd = JX_FIELD_CATALOG.filter((f) => !known.has(f.price)).map((f) => `${f.id}=${f.price}`);
  assert.deepEqual(odd, [], `出现了目录外的单价：${odd.join(', ')}——真要加档，先改这条断言并说明依据`);
});

test('C25·字段目录④：条目数只涨不降（棘轮）——平台加字段可以，悄悄少一条不行', () => {
  // 2026-09-06 实测 144 条（与文件抬头「19 类共 144 字段」自洽）。
  assert.ok(JX_FIELD_CATALOG.length >= 144, `字段目录至少 144 条（2026-09-06 实测），现有 ${JX_FIELD_CATALOG.length} 条`);
});

test('C25·字段目录⑤：默认勾选的 6 项各自带「已接入的查询能力」，且能力名互不冲突', () => {
  const defaults = JX_FIELD_CATALOG.filter((f) => f.default);
  assert.equal(defaults.length, 6, `默认勾选应为 6 项（用户已开放且 app 已接入的），实得 ${defaults.length}`);
  const noCap = defaults.filter((f) => !f.capability).map((f) => f.id);
  assert.deepEqual(noCap, [], `默认勾选却没标已接入能力的：${noCap.join(', ')}——界面会勾着但点了没反应`);
  // 反向：没默认勾选的绝不许标 capability（标了就是「没开放却声称已接入」）
  const capNoDefault = JX_FIELD_CATALOG.filter((f) => !f.default && f.capability).map((f) => f.id);
  assert.deepEqual(capNoDefault, [], `未默认开放却标了已接入能力：${capNoDefault.join(', ')}`);
  const caps = new Set(defaults.map((f) => f.capability));
  assert.deepEqual([...caps].sort(), ['contacts', 'detail', 'mainBusiness', 'search', 'shareholder'], '五种已接入能力全在场（search 覆盖两个字段）');
});

test('C25·字段目录⑥：编号前缀与类目号一致（4.2.2.1 必须落在「4.」那一类，串了就是抄漏一行）', () => {
  const bad: string[] = [];
  for (const f of JX_FIELD_CATALOG) {
    const idTop = f.id.split('.')[0];
    const catTop = f.cat.split('.')[0];
    if (idTop !== catTop) bad.push(`${f.id} 落在「${f.cat}」`);
  }
  assert.deepEqual(bad, [], `编号一级号与类目号必须一致：${bad.slice(0, 6).join(' / ')}`);
});

test('C25·字段目录⑦：同一类目下的字段名不重复（重名会让权限页出现两行看起来一模一样的开关）', () => {
  const seen = new Map<string, number>();
  for (const f of JX_FIELD_CATALOG) {
    const k = `${f.cat}|${f.name}`;
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  assert.deepEqual(dup, [], `同类目下字段名重复：${dup.join(', ')}`);
});
