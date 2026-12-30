/* 知识库查不到时明说（2026-09-26 本机自检 F-14：库里没有的问题，模型拿到的是版式一样的三条无关资料，弱模型拿着硬答）。钉死：
   ① 问题里的实词片段在返回的资料里一处都对不上 → 资料最前面先写一句「知识库里没有直接相关的资料…可能无关」；资料照给、一条不少；
   ② 有一条对得上（标题 / 标签 / 正文任一处）→ 不加这句，资料块一字不变；
   ③ 同一处出资料：每轮自动带上的资料（单库 / 多库聚合）与对话中途「查知识库」（同一条检索管线）都一样；
   ④ 问题拆不出实词（全是虚词 / 标点）或一条资料都没有 → 不下判断。
   全部真跑（临时目录里的真知识库 + 假向量索引扮演「意思上最接近」的那几条）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { KB_WEAK_NOTE, pickKnowledgeForChat } from '../../src/knowledge/assemble.js';
import { gatewayAssemble } from '../../src/knowledge/gateway.js';
import { kbWeakMatch } from '../../src/knowledge/fusion.js';

const ASK = '星槐集团哪一年成立';

function fresh(): { kb: KnowledgeStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-weak-'));
  const kb = new KnowledgeStore(dir);
  for (const u of ['u', 'u2']) kb.setVectorEnabled(u, true);
  return { kb, dir };
}

/** 往库里放几条和「星槐集团」毫不相干的资料，假向量索引把它们当成「意思上最接近」的返回。 */
function seedUnrelated(kb: KnowledgeStore, key: string): { vec: unknown; ids: string[] } {
  const a = kb.create(key, { title: '协会圈子渗透', content: '先进行业协会，再靠会员活动认识采购负责人，半年内做成三单。' } as never)!;
  const b = kb.create(key, { title: '国货情怀', content: '讲清楚工艺来历与老师傅的故事，比打折更能打动回头客。' } as never)!;
  const hits = [a, b].map((e, i) => ({ entryId: e.id, text: e.content, score: 0.5 - i * 0.1 }));
  return { vec: { hasVectors: async () => true, search: async (_u: string, _q: string, k: number) => hits.slice(0, k), indexedEntryIds: async () => new Set(hits.map((h) => h.entryId)) }, ids: [a.id, b.id] };
}

test('判定：问题里的实词一处都对不上才算；有一处对上、问题拆不出实词、没有资料都不算', () => {
  const unrelated = [{ title: '协会圈子渗透', text: '先进行业协会……' }, { title: '国货情怀', text: '讲清楚工艺来历……' }];
  assert.equal(kbWeakMatch(ASK, unrelated), true);
  assert.equal(kbWeakMatch(ASK, [...unrelated, { title: '集团大事记', text: '星槐集团成立于 2004 年' }]), false, '正文里有一处对上');
  assert.equal(kbWeakMatch(ASK, [{ title: '星槐集团简介', text: '……' }]), false, '标题对上也算');
  assert.equal(kbWeakMatch(ASK, [{ title: '客户', tags: ['星槐集团'], text: '……' }]), false, '标签对上也算');
  assert.equal(kbWeakMatch('？？', unrelated), false, '拆不出实词：不下判断');
  assert.equal(kbWeakMatch(ASK, []), false, '一条都没有：另有「没查到」的说法，不在这里判');
});

test('每轮自动带上的资料：对不上 → 先说一句「没有直接相关」、资料照给；对得上 → 一字不变', async () => {
  const { kb, dir } = fresh();
  try {
    const { vec } = seedUnrelated(kb, 'u');
    const weak = await pickKnowledgeForChat(kb, vec as never, 'u', ASK);
    assert.ok(weak.block.includes(KB_WEAK_NOTE), '开头先写明');
    assert.ok(weak.block.indexOf(KB_WEAK_NOTE) < weak.block.indexOf('协会圈子渗透'), '这句在资料前面');
    assert.equal(weak.items.length, 2, '资料一条不少');
    assert.ok(weak.block.includes('国货情怀'));
    const ok = await pickKnowledgeForChat(kb, vec as never, 'u', '协会圈子怎么渗透');
    assert.ok(ok.block.includes('协会圈子渗透'));
    assert.ok(!ok.block.includes(KB_WEAK_NOTE), '对得上的不加这句');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('多库聚合与对话中途查知识库走的是同一处：一样先说明', async () => {
  const { kb, dir } = fresh();
  try {
    const { vec } = seedUnrelated(kb, 'u');
    seedUnrelated(kb, 'u2');
    const merged = await pickKnowledgeForChat(kb, vec as never, 'u', ASK, ['u2']);
    const at = merged.block.indexOf(KB_WEAK_NOTE);
    assert.ok(at > 0 && at < merged.block.indexOf('1. '), '聚合路径同样先说明（在第一条资料前面）');
    assert.ok(merged.items.length >= 2);
    const mid = await gatewayAssemble({ knowledge: kb, vectorIndex: vec as never }, { account: 'u', workspaceKey: 'u', channel: 'web' }, ASK);
    assert.ok(mid.block.includes(KB_WEAK_NOTE), '中途查知识库（引擎回调同一条管线）也先说明');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
