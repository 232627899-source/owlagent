// 同一技能在一轮里不再出现两份（2026-09-27 云端自检 F-07：「世昌售后服务智能体」一份完整、一份略短——初轮按关键词 / 向量注入的
//   那份已经喂给模型，技能判定晚到后补注又把整批重新渲一遍补进去；手动点选的那份放在消息前，自动注入又带一遍）。钉死：
//   ① 去掉已整段注入过的技能：那一行 + 下面缩进的分层行一并去掉；整块的说明行照留；
//   ② 一条技能都没剩 → 空串（不补、不注）；没有要去的 → 原样；
//   ③ 只列了名字的那条不算注入过——拿到全文照补；
//   ④ 晚到收集器照旧只放一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import { dropInjectedSkills, makeLateSkills, steerLateSkills, laneClock } from '../../src/chat/first-response.js';

const BLOCK = [
  '- 技能「世昌售后服务智能体」（接住客户问题）：先安抚再定位',
  '  ↳ 技能专属知识库（仅「世昌售后服务智能体」专属·调用即 100% 全量注入）：退换货政策……',
  '  ↳ 产出模板（套用此版式/范例）：回复模板……',
  '- 技能「世昌产品研发」：按配方逻辑回答',
  '  ↳ 可调用系统能力：出文件——需要时请直接调用对应能力',
  '（命中的技能较多，排后面的只留要点）',
  '- 技能「运营复盘」（每周复盘）：本轮只列了名字——要照它做，先调 load_rules（name 填「技能：运营复盘」）取全文（含它的专属知识库）再动手',
].join('\n');

test('去掉已整段注入过的技能：连它的分层行一起去；说明行与别的技能照留', () => {
  const out = dropInjectedSkills(BLOCK, ['世昌售后服务智能体']);
  assert.doesNotMatch(out, /世昌售后服务智能体/, '那一条与它的专属知识库、模板行一并去掉');
  assert.match(out, /^- 技能「世昌产品研发」：按配方逻辑回答\n {2}↳ 可调用系统能力/m, '别的技能连同分层行完整保留');
  assert.match(out, /（命中的技能较多，排后面的只留要点）/, '整块的说明行照留');
  assert.match(out, /技能「运营复盘」/);
});

test('一条技能都没剩 → 空串；没有要去的 → 原样', () => {
  assert.equal(dropInjectedSkills(BLOCK, ['世昌售后服务智能体', '世昌产品研发', '运营复盘']), '');
  assert.equal(dropInjectedSkills(BLOCK, []), BLOCK);
  assert.equal(dropInjectedSkills(BLOCK, ['不相干的技能']), BLOCK);
  assert.equal(dropInjectedSkills(undefined, ['x']), '');
});

test('晚到补注：初轮整段注入过的不再补，初轮只列了名字的拿到全文照补', () => {
  const late = [
    '- 技能「世昌售后服务智能体」（接住客户问题）：先安抚再定位',
    '  ↳ 产出模板（套用此版式/范例）：回复模板……',
    '- 技能「运营复盘」（每周复盘）：每周一复盘上周数据',
    '  ↳ 技能专属知识库（仅「运营复盘」专属·调用即 100% 全量注入）：复盘口径……',
  ].join('\n');
  const firstBatch = [
    { name: '世昌售后服务智能体', reason: '关键词', confidence: 'high' },
    { name: '运营复盘', reason: '与当前输入相关（本轮只列了名字，AI 要用时自取全文）', confidence: 'mid', nameOnly: true },
  ];
  const sent: string[] = [];
  steerLateSkills(late, firstBatch, (add) => sent.push(add)); // 与路由里晚到补注同一个入口
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /世昌售后服务智能体/, '初轮整段注入过的不补第二份');
  assert.match(sent[0], /每周一复盘上周数据/, '只列了名字的那条拿到全文照补');
  steerLateSkills(late, firstBatch.map((x) => ({ name: x.name })), (add) => sent.push(add));
  assert.equal(sent.length, 1, '全是注入过的 → 一个字都不补（不发空的「技能补注」）');
});

test('晚到收集器只放一次（先到先放、后到的丢掉）', () => {
  const late = makeLateSkills();
  const got: string[] = [];
  late.capture({ block: 'A', applied: [] });
  late.onArrive((r) => got.push(r.block));
  late.capture({ block: 'B', applied: [] });
  assert.deepEqual(got, ['A']);
});

test('装配计时：各路落定时记下从开始到它的毫秒；原样返回同一结果；失败的那路也记', async () => {
  let t = 1000;
  const clock = laneClock(() => t);
  const slow = new Promise<string>((r) => setTimeout(() => { t = 1300; r('记忆块'); }, 5));
  const bad = Promise.reject(new Error('知识库挂了'));
  const [mem, kb] = await Promise.allSettled([slow.finally(clock.stop('mem')), bad.finally(clock.stop('kb'))]);
  assert.deepEqual(mem, { status: 'fulfilled', value: '记忆块' });
  assert.equal(kb.status, 'rejected');
  assert.deepEqual(clock.lanes, { kb: 0, mem: 300 });
});
