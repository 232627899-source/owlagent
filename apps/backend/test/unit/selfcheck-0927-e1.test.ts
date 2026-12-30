/**
 * 2026-09-27 第四轮两份自检（云端 14 条 + 本机 18 条）——后端这一侧，全部真跑：
 *  ① 知识库「字面一处都对不上」与检索同一把尺：两字词拼成的「价格异议」同时出现就不算对不上（本机 F-06）；
 *  ② 「库里没找到点名那一家」只在短问题里认，长消息（自检规程、贴进来的材料）和一堆「」引用都不认；主题截断不截半句（本机 F-04 / 云端 F-11）；
 *  ③ 摘录选段避开目录行（「标题 + 页码」）：有正文命中先给正文（本机 F-07）；
 *  ④ 回忆既往对话只看说出来的话：助手消息里的 <think> 思考块不搜、不摘（本机 F-11）；
 *  ⑤ 对话模型链带上最近一次密钥巡检结论（会诊试运行据此说清谁会答不上·本机 F-08）；
 *  ⑥ 体检把知识库重名列出是哪几组、来源一不一样（云端 F-13）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { kbWeakMatch, kbMissingEntities, kbEntityNote, tocLineAt } from '../../src/knowledge/fusion.js';
import { ConversationStore } from '../../src/chat/conversations.js';
import { liveFirst, deadMark } from '../../src/core/engine-run.js';
import { setKeyHealth } from '../../src/models/health-state.js';
import { dataHealth } from '../../src/selfcheck/data-health.js';

function tmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `owl-e1-${tag}-`));
}

test('① 两字词组合：「价格异议」在同一条里同时出现就不算「一处都对不上」；真不相干的照旧提醒', () => {
  const items = [{ title: '销售话术总表', text: '价格政策一览……遇到异议应对时先认同再讲价值。' }];
  assert.equal(kbWeakMatch('价格异议', items), false, '价格、异议都在：不是对不上');
  assert.equal(kbWeakMatch('价格异议', [{ title: '天气预报', text: '明天多云。' }]), true, '都不在：照旧提醒');
});

test('② 点名那一家：长消息、一堆「」引用都不认；短问题照旧认；主题按词边界截', () => {
  const generic = [{ title: '企业成立时间与发展阶段', text: '企业一般经历初创、成长、成熟三个阶段。' }];
  const longMsg = '你是跑在 OwlAgent 里的大模型，请用你手上的工具把 OwlAgent 当成一个天天要用它干活的真实用户来实测。' +
    '「库里没有的那一家公司」「系统体检」「隔几轮再用」「核实三问」要逐项测到，星槐集团 成立时间也问一下。';
  assert.deepEqual(kbMissingEntities(longMsg, generic), [], '长消息不是在点名哪一家');
  assert.deepEqual(kbMissingEntities('「长江线」「黄河线」「珠江线」「淮河线」有什么区别', generic), [], '四个「」一起：在引用、不是点名');
  assert.deepEqual(kbMissingEntities('「长江线」「黄河线」有什么区别', generic), ['长江线', '黄河线'], '两三个照旧认');
  assert.deepEqual(kbMissingEntities('星槐集团 电话', generic), ['星槐集团'], '短问题照旧认');
  const note = kbEntityNote('星槐集团 成立时间和发展历程以及上市之后的主营业务变化情况怎么样', generic);
  assert.match(note, /库里没找到「星槐集团」本身/);
  assert.doesNotMatch(note, /相关的」?通用资料.*半句/);
});

test('③ 摘录选段：目录行上的命中往后排，先给正文那一段', () => {
  const root = tmp('kb');
  try {
    const k = new KnowledgeStore(root);
    // 目录里连着几行都有这个词、正文只提一次、也不在同名小节下——不避开目录，就会挑中排在前面的目录行
    const body = '目录\n3.1 定价原则\t6\n3.2 定价原则细则\t7\n3.3 定价原则案例\t8\n' + '前言说明。'.repeat(200) +
      '\n商业模式\n我们的定价原则是永远对着人工市场价报价，按价值收费、不打价格战。\n' + '其他内容。'.repeat(150);
    k.create('u', { title: 'OwlAgent 商业模式', content: body } as never);
    const r = k.retrieveForChat('u', '定价原则', 4).results;
    assert.equal(r.length, 1);
    assert.match(r[0].snippet, /永远对着人工市场价报价/, '摘录是正文那一段');
    assert.ok(tocLineAt(body, body.indexOf('定价原则')), '目录行认得出');
    assert.ok(!tocLineAt(body, body.indexOf('定价原则是')), '正文行不是目录');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('④ 回忆既往对话：助手消息里的思考块不搜、不摘；说出来的话照样找得到', () => {
  const root = tmp('conv');
  try {
    const cs = new ConversationStore(root);
    cs.upsert('u', {
      id: 'c1', title: '随便聊聊', updatedAt: Date.now() - 5000,
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '<think>The right response: briefly acknowledge the 报价方案 request.</think>好的，收到。' },
      ],
    } as never);
    cs.upsert('u', {
      id: 'c2', title: '另一段', updatedAt: Date.now() - 9000,
      messages: [{ role: 'user', content: '帮我改一下报价方案的交货期' }, { role: 'assistant', content: '已改好。' }],
    } as never);
    const hits = cs.recall('u', '上次说的报价方案', { limit: 5 });
    assert.deepEqual(hits.map((h) => h.id), ['c2'], '只在思考块里出现的那条不算');
    assert.doesNotMatch(JSON.stringify(hits), /briefly acknowledge/i, '摘出来的片段里没有思考过程');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('⑤ 对话模型链带上最近一次密钥巡检结论；没巡检过一个键都不加', () => {
  const store = { getApiKey: () => 'k' } as never;
  const list = [{ id: 'p1', type: 'openai' }, { id: 'p2', type: 'openai' }];
  setKeyHealth([]);
  assert.deepEqual(liveFirst(store, 'u', list).map((p) => deadMark(p)), [{}, {}], '没巡检过：发给引擎的内容一字不变');
  setKeyHealth([{ username: 'u', providerId: 'p2', name: '乙', baseURL: 'http://b', ok: false, keyInvalid: true, at: 123 }]);
  try {
    const marks = liveFirst(store, 'u', list).map((p) => deadMark(p));
    assert.deepEqual(marks[1], { keyCheck: { ok: false, keyInvalid: true, at: 123 } });
    assert.deepEqual(marks[0], {});
    assert.deepEqual(liveFirst(store, '别人', list).map((p) => deadMark(p)), [{}, {}], '只认自己账号的巡检');
  } finally {
    setKeyHealth([]);
  }
});

test('⑥ 体检：知识库重名列出是哪几组、来源一不一样', () => {
  const root = tmp('dh');
  try {
    const snap = {
      admin: [
        { id: '1', title: '报价单', content: 'a', source: 'x.docx' },
        { id: '2', title: '报价单', content: 'b', source: 'y.docx' },
        { id: '3', title: '手册', content: 'c', source: 'z.docx' },
        { id: '4', title: '手册', content: 'd', source: 'z.docx' },
      ],
    };
    const h = dataHealth(root, { seedManifest: 8, knowledge: { snapshotAll: () => snap as never } });
    assert.equal(h.knowledge.duplicates, 2);
    assert.ok(h.knowledge.dupExamples.some((s) => s.includes('「报价单」×2（来源不同）')), JSON.stringify(h.knowledge.dupExamples));
    assert.ok(h.knowledge.dupExamples.some((s) => s.includes('「手册」×2（来源相同）')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
