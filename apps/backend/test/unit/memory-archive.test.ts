/* 记忆·满了归档不淘汰 + 整并（优化清单第 5 条·2026-09-21）：全部行为级——临时数据根、真 MemoryStore、真路由、桩模型。
   ① 归档族纯函数：溢出按老口径排序但不再删、恢复刷新时刻、彻底删、整并落库（时效不一 / 交付偏好不合）；
   ② 整并编排：解析容错、硬信息守卫、桩模型三种回答（合 / 空 / 丢字）与模型报错都如实进回执；
   ③ 库：add / 批量导入超 200 → 在册封顶 200、其余全在归档（一条不丢）、溢出钩子被叫；导出带归档、导入仍归档；
   ④ 路由：看 / 恢复 / 彻底删 / 整并（没接模型链 503）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore, MAX_ITEMS, type MemoryItem } from '../../src/memory/store.js';
import { archiveOverflow, restoreArchived, purgeArchived, listArchived, applyConsolidation, type ArchiveHost } from '../../src/memory/archive.js';
import { buildConsolidatePrompt, parseConsolidateReply, preservesTokens, runConsolidation } from '../../src/memory/consolidate.js';
import { createMemoryRouter } from '../../src/memory/routes.js';
import { lastHandlerFor, mockRes, callHandler } from '../regression-helpers.js';

const mk = (text: string, at: number, extra: Partial<MemoryItem> = {}): MemoryItem => ({ text, at, ...extra });
const host = (facts: MemoryItem[] = [], preferences: MemoryItem[] = []): ArchiveHost => ({ facts, preferences });

test('归档纯函数：溢出按「已更正最后 / 重要优先 / 时近」排序，尾部整体进归档而不是删；不溢出不动', () => {
  const u = host([mk('老的不重要', 1), mk('老但重要', 2, { imp: true }), mk('已更正的旧值', 9, { supersededAt: 10 }), mk('新的', 8), mk('更新的', 9)]);
  assert.deepEqual(archiveOverflow(u, 'fact', u.facts, 10, 100), [], '不溢出＝空');
  const out = archiveOverflow(u, 'fact', u.facts, 3, 100);
  assert.deepEqual(u.facts.map((f) => f.text), ['老但重要', '更新的', '新的'], '在册正好 cap 条：重要的在前、其余按时近');
  assert.deepEqual(out.map((e) => e.text), ['老的不重要', '已更正的旧值'], '让位的：最旧最不重要的 + 已被更正的旧值（排最后、最先让位）');
  assert.equal(u.archived?.length, 2);
  assert.ok(u.archived!.every((e) => e.reason === 'overflow' && e.kind === 'fact' && e.archivedAt === 100));
});

test('归档纯函数：恢复＝回在册且时刻刷成现在（下次溢出不先拿它开刀）、去掉归档字段；带正文定位同毫秒撞 at；彻底删只删得到那一条', () => {
  const u = host([], [mk('偏好A', 5)]);
  archiveOverflow(u, 'preference', u.preferences, 0, 50);
  assert.equal(u.preferences.length, 0);
  assert.equal(listArchived(u).length, 1);
  assert.equal(restoreArchived(u, 5, '不是这句', 999), null, '带了正文却对不上 → 不动');
  const back = restoreArchived(u, 5, '偏好A', 999);
  assert.ok(back && back.at === 999 && !('archivedAt' in back) && !('reason' in back) && !('kind' in back));
  assert.equal(u.preferences[0].text, '偏好A');
  assert.equal(listArchived(u).length, 0);
  archiveOverflow(u, 'preference', u.preferences, 0, 60);
  assert.equal(purgeArchived(u, 999, '别的'), false);
  assert.equal(purgeArchived(u, 999, '偏好A'), true);
  assert.equal(listArchived(u).length, 0);
});

test('整并落库：来源逐条归档（reason=consolidated·mergedInto）、合成句进在册（重要度任一 / 自动标全是 / 分类取首）；时效不一、交付偏好、来源没了都不合', () => {
  const u = host([
    mk('张总要蓝色', 1, { auto: true, category: 'project' }),
    mk('张总喜欢蓝色主色', 2, { auto: true, imp: true }),
    mk('李总要红色', 3),
    mk('本周促销', 4, { validity: 'temporal', validUntil: 99 }),
    mk('默认成 Word', 5, { deliveryFormat: 'docx' as never }),
  ]);
  assert.equal(applyConsolidation(u, 'fact', [1, 4], '合', 100), null, '时效不一不合');
  assert.equal(applyConsolidation(u, 'fact', [1, 5], '合', 100), null, '交付偏好不参与');
  assert.equal(applyConsolidation(u, 'fact', [1, 404], '合', 100), null, '来源没了不合');
  assert.equal(applyConsolidation(u, 'fact', [1], '合', 100), null, '少于两条不合');
  assert.equal(applyConsolidation(u, 'fact', [1, 2], '   ', 100), null, '空句不合');
  const r = applyConsolidation(u, 'fact', [1, 2], '张总要求用蓝色主色', 100)!;
  assert.equal(r.archived, 2);
  assert.deepEqual(r.merged, { text: '张总要求用蓝色主色', at: 100, imp: true, auto: true, category: 'project' });
  assert.deepEqual(u.facts.map((f) => f.text), ['李总要红色', '本周促销', '默认成 Word', '张总要求用蓝色主色']);
  assert.deepEqual(u.archived!.map((e) => [e.text, e.reason, e.mergedInto]), [['张总要蓝色', 'consolidated', 100], ['张总喜欢蓝色主色', 'consolidated', 100]]);
});

test('整并编排·纯函数：提示词逐组编号；回复容忍围栏与废话、丢弃坏组号；硬信息守卫抓丢字（数字串 / 英文型号）', () => {
  const p = buildConsolidatePrompt([{ kind: 'fact', items: [{ at: 1, text: 'a' }, { at: 2, text: 'b' }] }, { kind: 'preference', items: [{ at: 3, text: 'c' }, { at: 4, text: 'd' }] }]);
  assert.ok(p.user.includes('第 1 组（事实）') && p.user.includes('第 2 组（偏好）') && p.user.includes('  2. d'));
  assert.ok(p.system.includes('不许新增') && p.system.includes('text 留空'));
  assert.deepEqual(parseConsolidateReply('好的：\n```json\n[{"group":1,"text":" 合成 "},{"group":"x","text":"坏"},{"group":2,"text":""}]\n```\n完'), [{ group: 1, text: '合成' }, { group: 2, text: '' }]);
  assert.deepEqual(parseConsolidateReply('没有数组'), []);
  assert.deepEqual(parseConsolidateReply('[1,2'), []);
  assert.deepEqual(preservesTokens(['张三 13812345678 周二', '张三是 PT-200 型号的客户'], '张三（13812345678，周二联系）是 pt-200 客户'), { ok: true, missing: [] });
  const bad = preservesTokens(['张三 13812345678 周二', 'PT-200'], '张三周二联系');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing, ['13812345678', '200', 'pt-200'], '型号里的数字串与型号本身都算硬信息（都丢了就都报）');
});

test('整并编排·桩模型：一组合成、一组模型判「不是一件事」、一组丢了硬信息、一组落不了 → 回执逐组如实；模型报错 → model=false 一条不动', async () => {
  const groups = [
    { kind: 'fact' as const, items: [{ at: 1, text: '张总要蓝色' }, { at: 2, text: '张总喜欢蓝色主色' }] },
    { kind: 'fact' as const, items: [{ at: 3, text: '李总要红色' }, { at: 4, text: '王总要绿色' }] },
    { kind: 'fact' as const, items: [{ at: 5, text: '电话 13800000000' }, { at: 6, text: '联系电话是 13800000000' }] },
    { kind: 'preference' as const, items: [{ at: 7, text: '喜欢 Word' }, { at: 8, text: '偏好 Word 格式' }] },
  ];
  const applied: string[] = [];
  const rep = await runConsolidation({
    groups: async () => groups,
    ask: async () => '[{"group":1,"text":"张总要求用蓝色主色"},{"group":2,"text":""},{"group":3,"text":"电话已记"},{"group":4,"text":"偏好 Word 格式"}]',
    apply: (kind, ats, text) => {
      applied.push(`${kind}:${ats.join(',')}:${text}`);
      return kind === 'preference' ? null : { archived: ats.length };
    },
  });
  assert.equal(rep.groups, 4);
  assert.equal(rep.merged, 1);
  assert.equal(rep.archived, 2);
  assert.deepEqual(applied, ['fact:1,2:张总要求用蓝色主色', 'preference:7,8:偏好 Word 格式'], '守卫没过的那组根本不落库');
  assert.deepEqual(rep.skipped.map((s) => s.group), [2, 3, 4]);
  assert.match(rep.skipped[0].reason, /不是同一件事/);
  assert.match(rep.skipped[1].reason, /13800000000/);
  assert.match(rep.skipped[2].reason, /时效|来源/);
  assert.equal(rep.model, true);
  assert.match(rep.note, /整并了 1 组/);
  const dead = await runConsolidation({ groups: async () => groups, ask: async () => { throw new Error('还没配置可用模型'); }, apply: () => ({ archived: 9 }) });
  assert.equal(dead.model, false);
  assert.equal(dead.merged, 0);
  assert.equal(dead.skipped.length, 4);
  assert.match(dead.note, /没答上来.*一条都没动/);
  const none = await runConsolidation({ groups: async () => [], ask: async () => '[]', apply: () => null });
  assert.match(none.note, /不需要整并/);
  const junk = await runConsolidation({ groups: async () => groups.slice(0, 1), ask: async () => '我不会', apply: () => ({ archived: 2 }) });
  assert.equal(junk.model, false);
  assert.match(junk.note, /读不出结果/);
});

test('库：记到第 201 条不再删——在册正好 200、挤出的在归档（一条不丢·重要的留在册）；溢出钩子被叫；批量导入 300 条同理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-memarch-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'u';
    const hooks: string[] = [];
    store.onOverflow = (u, kind, n) => hooks.push(`${u}:${kind}:${n}`);
    // 正文互不包含（add() 的确定性去重按包含判「同一件事」：「事实#1」会被「事实#10」吞掉，这里用「第 i 号完」避开）
    for (let i = 0; i < MAX_ITEMS; i++) store.add(ws, 'fact', `事实第${i}号完`, i === 0);
    assert.deepEqual(hooks, []);
    assert.equal(store.list(ws).facts.length, MAX_ITEMS, '前置：200 条都在册');
    store.add(ws, 'fact', '第二百零一条');
    const l = store.list(ws);
    assert.equal(l.facts.length, MAX_ITEMS);
    const ar = store.withUser(ws, (u) => listArchived(u), false);
    assert.equal(ar.length, 1, '正好挤出一条');
    assert.ok(l.facts.some((f) => f.text === '事实第0号完' && f.imp), '重要的那条留在册');
    assert.ok(l.facts.some((f) => f.text === '第二百零一条'));
    assert.deepEqual(hooks, ['u:fact:1']);
    assert.equal(l.facts.length + ar.length, MAX_ITEMS + 1, '一条不丢');
    // 批量导入 300 条
    const many = Array.from({ length: 300 }, (_, i) => ({ kind: 'fact', text: `批量#${i}` }));
    const res = store.importWithResolution('w2', many, { default: 'keep' });
    assert.equal(res.added, 300);
    assert.equal(store.list('w2').facts.length, MAX_ITEMS);
    assert.equal(store.withUser('w2', (u) => listArchived(u), false).length, 100, '溢出的 100 条全在归档');
    // 导出带归档、导入仍归档
    const pkg = store.exportAll('w2');
    const archivedItems = pkg.items.filter((it) => it.archived);
    assert.equal(archivedItems.length, 100);
    assert.ok(archivedItems.every((it) => it.archived === 'overflow' && it.kind === 'fact'));
    const res3 = store.importWithResolution('w3', pkg.items, { default: 'keep' });
    assert.equal(res3.added, 300);
    assert.equal(store.list('w3').facts.length, MAX_ITEMS);
    assert.equal(store.withUser('w3', (u) => listArchived(u), false).length, 100, '归档随包走、导入仍是归档');
    // 恢复一条 → 在册 201（刻意不再挤别的）、归档 99；再记一条 → 又按老口径挤一条
    const one = store.withUser('w2', (u) => listArchived(u), false)[0];
    const back = store.withUser('w2', (u) => restoreArchived(u, one.at, one.text));
    assert.ok(back);
    assert.equal(store.list('w2').facts.length, MAX_ITEMS + 1);
    assert.equal(store.withUser('w2', (u) => listArchived(u), false).length, 99);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('路由：看归档 / 恢复（带正文）/ 彻底删（404 如实）/ 整并（没接模型链 503；接了回回执）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-memarch-r-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'ws1';
    for (let i = 0; i <= MAX_ITEMS; i++) store.add(ws, 'preference', `偏好第${i}号完`);
    const auth = { username: 'ws1', workspaceKey: ws, role: 'user', permissions: { memory: true } };
    const r0 = createMemoryRouter(store);
    const res503 = mockRes(auth);
    await callHandler(lastHandlerFor(r0, 'post', '/consolidate'), { body: {} }, res503);
    assert.equal(res503.statusCode, 503);
    const router = createMemoryRouter(store, undefined, undefined, async () => ({ groups: 1, merged: 1, archived: 2, skipped: [], model: true, note: '整并了 1 组' }));
    const listRes = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/archived'), {}, listRes);
    const items = (listRes.body as { items: Array<{ at: number; text: string; reason: string }> }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].reason, 'overflow');
    const bad = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/archived/restore'), { body: { at: items[0].at, text: '不是这句' } }, bad);
    assert.equal(bad.statusCode, 404);
    const ok = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/archived/restore'), { body: { at: items[0].at, text: items[0].text } }, ok);
    assert.equal(ok.statusCode, 200);
    assert.equal((ok.body as { list: { preferences: unknown[] } }).list.preferences.length, MAX_ITEMS + 1);
    const gone = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/archived/:at'), { params: { at: String(items[0].at) }, query: {} }, gone);
    assert.equal(gone.statusCode, 404, '已恢复的那条归档里没有了');
    store.add(ws, 'preference', '再挤一条'); // 在册 202 > 200 → 这次挤出两条（恢复那次刻意没挤别的，账在这里一起算）
    const again = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/archived'), {}, again);
    const items2 = (again.body as { items: Array<{ at: number; text: string }> }).items;
    assert.equal(items2.length, 2);
    const del = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/archived/:at'), { params: { at: String(items2[0].at) }, query: { text: items2[0].text } }, del);
    assert.equal(del.statusCode, 200);
    assert.deepEqual(store.withUser(ws, (u) => listArchived(u).map((e) => e.text), false), [items2[1].text], '只彻底删了点的那条');
    const con = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/consolidate'), { body: {} }, con);
    assert.equal(con.statusCode, 200);
    assert.equal((con.body as { note: string }).note, '整并了 1 组');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
