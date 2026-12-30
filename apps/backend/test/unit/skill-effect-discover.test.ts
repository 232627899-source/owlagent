/* 技能成效账 + 自动发现该存成技能的事（优化清单第 6 条·2026-09-21）——全部行为级：
   ① 审计记录带对账钥匙（convId + assistantAt）、老调用方不传照旧；② 成效账：钥匙精确对上会话里那条回复的 👍/👎，老条目计次不计赞踩；
   ③ 自动发现纯函数：取样（跳过太短 / 中途补充 / 有技能的轮）、聚簇、候选四道闸、忽略键稳定、兜底触发词、草稿解析；
   ④ 编排：桩模型起草 / 模型报错只给触发词 / 没模型如实；⑤ 小存储：结果落盘、采纳忽略进 handled；⑥ 真路由：effect / discover 四条 + 没接线 503。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillAuditStore } from '../../src/skills/audit.js';
import { computeSkillEffects } from '../../src/skills/effect.js';
import { collectSamples, clusterSamples, candidateClusters, discoverKey, sharedTriggers, parseDraft, buildDraftPrompt, tokenDup, runDiscovery, DiscoverStore, type RequestSample } from '../../src/skills/discover.js';
import { SkillsStore } from '../../src/skills/store.js';
import { createSkillsRouter } from '../../src/skills/routes.js';
import { lastHandlerFor, mockRes, callHandler } from '../regression-helpers.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skfx-'));

test('审计记录：带 convId + assistantAt 就记下（形状不对不记）；老调用方不传照旧没有这两个字段', () => {
  const dir = tmp();
  try {
    const a = new SkillAuditStore(dir);
    a.record('ws', '写周报', [{ name: '周报', confidence: 'high', reason: 'r' }], { convId: 'c1', assistantAt: 1000 });
    a.record('ws', '写周报2', [{ name: '周报', confidence: 'high', reason: 'r' }], { convId: '', assistantAt: -1 });
    a.record('ws', '写周报3', [{ name: '周报', confidence: 'high', reason: 'r' }]);
    const l = a.list('ws');
    assert.deepEqual(l.map((e) => [e.convId, e.assistantAt]), [[undefined, undefined], [undefined, undefined], ['c1', 1000]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('成效账：钥匙精确对上那条回复的 👍/👎（同会话别的回复不串）、老条目计次不计赞踩、踩的原因去重最多 5 条、note 如实', () => {
  const audit = [
    { at: 30, query: 'q3', skills: [{ name: 'A', confidence: '', reason: '' }], convId: 'c1', assistantAt: 300 },
    { at: 20, query: 'q2', skills: [{ name: 'A', confidence: '', reason: '' }, { name: 'B', confidence: '', reason: '' }], convId: 'c1', assistantAt: 200 },
    { at: 10, query: 'q1', skills: [{ name: 'B', confidence: '', reason: '' }] },
    { at: 5, query: 'q0', skills: [{ name: 'C', confidence: '', reason: '' }], convId: 'c9', assistantAt: 999 },
  ];
  const convs = [
    { id: 'c1', messages: [
      { role: 'user', at: 199 },
      { role: 'assistant', at: 200, feedback: { rating: 'down', reason: '格式不对' } },
      { role: 'user', at: 299 },
      { role: 'assistant', at: 300, feedback: { rating: 'up' } },
      { role: 'assistant', at: 301, feedback: { rating: 'down', reason: '别的回复的踩不该算给 q3' } },
    ] },
  ];
  const r = computeSkillEffects(audit, convs);
  assert.deepEqual(r.entries, [{ at: 30, matched: true, outcome: 'up' }, { at: 20, matched: true, outcome: 'down' }, { at: 10, matched: false }, { at: 5, matched: false }]);
  assert.equal(r.total, 4);
  assert.equal(r.matched, 2);
  assert.equal(r.rated, 2);
  const A = r.skills.find((s) => s.name === 'A')!;
  const B = r.skills.find((s) => s.name === 'B')!;
  assert.deepEqual([A.applied, A.up, A.down, A.downReasons, A.lastAt], [2, 1, 1, ['格式不对'], 30]);
  assert.deepEqual([B.applied, B.up, B.down, B.downReasons], [2, 0, 1, ['格式不对']]);
  assert.equal(r.skills[0].name, 'A', '按用得多排前');
  assert.match(r.note, /4 轮.*2 轮的回复被你评价过/);
  assert.match(computeSkillEffects([], []).note, /还没有/);
  assert.match(computeSkillEffects([audit[2]], []).note, /还没被评价过/);
});

test('自动发现·取样与聚簇：跳过太短 / 太长 / 中途补充；紧随其后的回复在审计里＝这轮有技能；文字档判等聚成簇、簇内按时间', () => {
  const convs = [
    { id: 'c1', messages: [
      { role: 'user', content: '帮我把这份客户需求调研表整理成汇报PPT', at: 1 },
      { role: 'assistant', content: 'ok', at: 2 },
      { role: 'user', content: '短', at: 3 },
      { role: 'user', content: '补充一句', at: 4, steer: true },
      { role: 'user', content: '再帮我把客户需求调研表整理成汇报 PPT', at: 5 },
      { role: 'assistant', content: 'ok', at: 6 },
    ] },
    { id: 'c2', messages: [{ role: 'user', content: '把客户需求调研表整理成汇报PPT，要有封面', at: 7 }, { role: 'assistant', content: 'ok', at: 8 }, { role: 'user', content: '今天天气怎么样', at: 9 }] },
  ];
  const samples = collectSamples(convs, new Set(['c1:2']));
  assert.deepEqual(samples.map((s) => [s.convId, s.at, s.skilled]), [['c1', 1, true], ['c1', 5, false], ['c2', 7, false], ['c2', 9, false]]);
  const clusters = clusterSamples(samples, (i, j) => tokenDup(samples[i].text, samples[j].text));
  assert.equal(clusters.length, 1);
  assert.deepEqual(clusters[0].map((s) => s.at), [1, 5, 7], '三条同类聚成一簇、按时间升序；「今天天气」单独不成簇');
});

test('自动发现·候选四道闸：次数 / 跨会话数 / 过半有技能不提 / 现有触发词覆盖不提 / 忽略过不提；键稳定；兜底触发词；草稿解析容错', () => {
  const mk = (convId: string, at: number, text: string, skilled = false): RequestSample => ({ convId, at, text, skilled });
  const base = [mk('c1', 1, '把客户需求调研表整理成汇报PPT'), mk('c2', 2, '把客户需求调研表整理成汇报 PPT'), mk('c3', 3, '客户需求调研表整理成汇报PPT，要封面')];
  const ok0 = candidateClusters([base], { handled: new Set(), existingTriggers: [] });
  assert.equal(ok0.length, 1);
  assert.equal(candidateClusters([base.slice(0, 2)], { handled: new Set(), existingTriggers: [] }).length, 0, '不足 3 次');
  assert.equal(candidateClusters([[mk('c1', 1, 'x 事'), mk('c1', 2, 'x 事'), mk('c1', 3, 'x 事')]], { handled: new Set(), existingTriggers: [] }).length, 0, '只在一个会话里');
  assert.equal(candidateClusters([[mk('c1', 1, '写周报', true), mk('c2', 2, '写周报', true), mk('c3', 3, '写周报')]], { handled: new Set(), existingTriggers: [] }).length, 0, '过半已有技能在管');
  assert.equal(candidateClusters([base], { handled: new Set(), existingTriggers: ['调研表'] }).length, 0, '现有触发词已覆盖');
  const key = discoverKey(base);
  assert.equal(key, discoverKey([...base].reverse()), '键与顺序无关');
  assert.equal(key.length, 16);
  assert.equal(candidateClusters([base], { handled: new Set([key]), existingTriggers: [] }).length, 0, '忽略过不再提');
  const trig = sharedTriggers(base);
  assert.ok(trig.length >= 1 && trig.length <= 6, `兜底触发词 1~6 个（实得 ${trig.join('/')}）`);
  assert.deepEqual(parseDraft('```json\n{"name":" 调研表转PPT ","triggers":["调研表","汇报PPT","", 5],"prompt":" 步骤…"}\n```'), { name: '调研表转PPT', triggers: ['调研表', '汇报PPT'], prompt: '步骤…' });
  assert.equal(parseDraft('{"name":"x"}'), null, '没有做法说明＝空壳，不认');
  assert.equal(parseDraft('不是 JSON'), null);
  const p = buildDraftPrompt(['a', 'b']);
  assert.ok(p.system.includes('不要编造') && p.user === '1. a\n2. b');
});

test('自动发现·编排：桩模型起草进结果；模型报错 → 只给触发词并如实备注；没模型 → 如实备注；没候选 → note 如实', async () => {
  const mk = (convId: string, at: number, text: string): RequestSample => ({ convId, at, text, skilled: false });
  const samples = [mk('c1', 1, '把客户需求调研表整理成汇报PPT'), mk('c2', 2, '把客户需求调研表整理成汇报 PPT'), mk('c3', 3, '客户需求调研表整理成汇报PPT，要封面'), mk('c9', 4, '今天天气怎么样')];
  const good = await runDiscovery({ samples: () => samples, existingTriggers: () => [], handled: new Set(), ask: async () => '{"name":"调研表转PPT","triggers":["调研表"],"prompt":"读表→分页→出 PPT"}' });
  assert.equal(good.method, 'token');
  assert.equal(good.suggestions.length, 1);
  assert.deepEqual(good.suggestions[0].draft, { name: '调研表转PPT', triggers: ['调研表'], prompt: '读表→分页→出 PPT' });
  assert.equal(good.suggestions[0].drafted, 'model');
  assert.deepEqual([good.suggestions[0].count, good.suggestions[0].convs], [3, 3]);
  assert.match(good.note, /发现 1 类/);
  const bad = await runDiscovery({ samples: () => samples, existingTriggers: () => [], handled: new Set(), ask: async () => { throw new Error('还没配置可用模型'); } });
  assert.equal(bad.suggestions[0].drafted, 'triggers-only');
  assert.ok(bad.suggestions[0].draft.triggers.length >= 1 && bad.suggestions[0].draft.prompt === '');
  assert.match(bad.suggestions[0].note || '', /还没配置可用模型/);
  assert.match(bad.note, /草稿没让模型写成/);
  const none = await runDiscovery({ samples: () => samples, existingTriggers: () => [], handled: new Set() });
  assert.match(none.suggestions[0].note || '', /没配模型/);
  const empty = await runDiscovery({ samples: () => [], existingTriggers: () => [], handled: new Set() });
  assert.match(empty.note, /还没有可以分析/);
  // 向量档：给了 embed 就按余弦聚（这里用桩向量：前三条同向、第四条正交）
  const vec = await runDiscovery({ samples: () => samples, existingTriggers: () => [], handled: new Set(), embed: async (texts) => texts.map((t) => new Float32Array(t.includes('天气') ? [0, 1] : [1, 0])) });
  assert.equal(vec.method, 'vector');
  assert.equal(vec.suggestions.length, 1);
});

test('小存储 + 真路由：effect 读会话对账；discover 四条（列 / 跑 / 忽略 / 采纳建成技能）；没接线 → 503', async () => {
  const dir = tmp();
  try {
    const skills = new SkillsStore(dir);
    const ws = 'ws1';
    skills.recordAudit(ws, '写周报', [{ name: '周报', confidence: 'high', reason: 'r' }], { convId: 'c1', assistantAt: 200 });
    const convs = [{ id: 'c1', messages: [{ role: 'user', content: '写周报', at: 199 }, { role: 'assistant', content: 'ok', at: 200, feedback: { rating: 'up' } }] }];
    const auth = { username: 'u', workspaceKey: ws, role: 'user', permissions: { skills: true } };
    const bare = createSkillsRouter(skills);
    const r503 = mockRes(auth);
    await callHandler(lastHandlerFor(bare, 'get', '/effect'), {}, r503);
    assert.equal(r503.statusCode, 503);
    const r503b = mockRes(auth);
    await callHandler(lastHandlerFor(bare, 'post', '/discover/run'), { body: {} }, r503b);
    assert.equal(r503b.statusCode, 503);

    const dstore = new DiscoverStore(dir);
    const sug = { key: 'k1', samples: ['把调研表整理成PPT'], count: 3, convs: 3, lastAt: 9, draft: { name: '调研表转PPT', triggers: ['调研表'], prompt: '读表→出 PPT' }, drafted: 'model' as const };
    const router = createSkillsRouter(skills, undefined, undefined, undefined, {
      listConversations: () => convs,
      discover: async () => ({ suggestions: [sug], method: 'token', note: '发现 1 类' }),
      discoverStore: dstore,
    });
    const fx = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/effect'), {}, fx);
    assert.equal(fx.statusCode, 200);
    assert.deepEqual((fx.body as { skills: Array<{ name: string; up: number }> }).skills.map((s) => [s.name, s.up]), [['周报', 1]]);

    const run = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/discover/run'), { body: {} }, run);
    assert.equal(run.statusCode, 200);
    assert.equal((run.body as { suggestions: unknown[] }).suggestions.length, 1);
    const list = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'get', '/discover'), {}, list);
    assert.equal((list.body as { suggestions: Array<{ key: string }> }).suggestions[0].key, 'k1', '跑完落盘、再读得到');
    assert.ok(typeof (list.body as { lastRunAt: number }).lastRunAt === 'number');
    // 采纳：做法说明空 → 400；按草稿（改了名字）→ 建成技能、从提议里摘掉、进 handled
    const bad = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/discover/adopt'), { body: { key: 'k1', prompt: '   ', name: '' } }, bad);
    assert.equal(bad.statusCode, 200, '空串按「没改」处理、用草稿的（草稿本身有做法）');
    assert.equal((bad.body as { skill: { name: string; triggers?: string } }).skill.name, '调研表转PPT');
    assert.equal(skills.list(ws).skills.length, 1);
    assert.equal(skills.list(ws).skills[0].triggers, '调研表');
    assert.deepEqual(dstore.get(ws).suggestions, []);
    assert.deepEqual(dstore.get(ws).handled, ['k1']);
    const gone = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/discover/adopt'), { body: { key: 'k1' } }, gone);
    assert.equal(gone.statusCode, 404);
    // 忽略另一条
    dstore.setSuggestions(ws, [{ ...sug, key: 'k2', draft: { name: '', triggers: ['x'], prompt: '' }, drafted: 'triggers-only' }]);
    const dis = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/discover/dismiss'), { body: { key: 'k2' } }, dis);
    assert.equal(dis.statusCode, 200);
    assert.deepEqual(dstore.get(ws).handled, ['k1', 'k2']);
    // 只有触发词的草稿采纳时不填做法 → 400 让用户填
    dstore.setSuggestions(ws, [{ ...sug, key: 'k3', draft: { name: '', triggers: ['x'], prompt: '' }, drafted: 'triggers-only' }]);
    const need = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/discover/adopt'), { body: { key: 'k3' } }, need);
    assert.equal(need.statusCode, 400);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
