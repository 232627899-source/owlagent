// 知识库两处（2026-09-27 第三份本机自检）：
//   F-02 两字词拼成的短查询（「价格异议」「报价 档位」）：几个词同时出现才算强信号——标题两个 / 标题一个正文一个 / 正文 300 字内两个；
//        只有一个词对得上、或隔得老远，照旧不算（垃圾二元组防污染口径不变）；摘要落在同时出现的那一段。
//   F-15 问题里点名的那一家（「星槐集团 成立时间」）在返回的几条里一处都找不到：资料块开头明说库里没有它、下面只是通用资料。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore, shortWords, coOccur } from '../../src/knowledge/store.js';
import { kbMissingEntities, kbEntityNote } from '../../src/knowledge/fusion.js';

function withStore(body: (k: KnowledgeStore) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-2c-'));
    try {
      await body(new KnowledgeStore(root));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test('F-02 两字词：只拆短查询、按两字一拆、问句虚词不算', () => {
  assert.deepEqual(shortWords('价格异议'), ['价格', '异议']);
  assert.deepEqual(shortWords('报价 档位'), ['报价', '档位']);
  assert.deepEqual(shortWords('价格 异议 太贵'), ['价格', '异议', '太贵']);
  assert.deepEqual(shortWords('客户嫌贵怎么办'), [], '奇数长像自然语句：不拆（不认跨词边界的两字）');
  assert.deepEqual(shortWords('价格太高吗'), [], '五个字（奇数长）：同样不拆');
  assert.deepEqual(shortWords('价格'), [], '只有一个词：不走这条（纯两字整词另有一条）');
  assert.deepEqual(shortWords('这个 我们'), [], '虚词不算词');
  assert.deepEqual(shortWords('客户嫌贵觉得价格太高怎么回应'), [], '太长的不拆');
});

test('F-02 同时出现：标题两个 / 标题一个正文一个 / 正文 300 字内两个；只对上一个或隔得太远都不算', () => {
  const w = ['价格', '异议'];
  assert.ok(coOccur('价格异议处理', '无关正文', w));
  assert.deepEqual(coOccur('异议处理库', '客户嫌价格太高', w), ['客户嫌价格太高'.indexOf('价格')], '标题一个、正文一个');
  assert.ok(coOccur('话术库', '先说价格，再处理异议', w));
  assert.equal(coOccur('话术库', '价格' + '。'.repeat(400) + '异议', w), null, '隔了 400 字：不算同时出现');
  assert.equal(coOccur('价格表', '各型号价格一览', w), null, '只对上一个词：不算');
});

test('F-02 真检索：「价格异议」查得到异议处理库、摘要落在同时出现那段；只有「价格」的资料不带进来', withStore((k) => {
  k.create('u', { title: '异议处理库（高频 8 问）', content: '开场白。'.repeat(300) + '第一问：客户嫌贵、觉得价格太高——先认同，再讲价值。' } as never);
  k.create('u', { title: '价格表', content: '各型号价格一览：标准版 88 元。' } as never);
  const r = k.retrieveForChat('u', '价格异议', 4).results;
  assert.deepEqual(r.map((x) => x.title), ['异议处理库（高频 8 问）'], '只带同时出现的那条');
  assert.match(r[0].snippet, /客户嫌贵、觉得价格太高/, '摘要落在同时出现的那一段（不是开头的开场白）');
  assert.equal(k.retrieveForChat('u', '价格 天气', 4).results.length, 0, '不相干的两个词拼在一起：一条都不算');
}));

test('F-15 点名的那一家：返回里一处都找不到才算没有；「我们公司」这类不算；书名号括起来的也认', () => {
  const generic = [{ title: '企业成立时间与发展阶段', text: '企业一般经历初创、成长、成熟三个阶段。' }];
  assert.deepEqual(kbMissingEntities('星槐集团 成立时间', generic), ['星槐集团']);
  assert.deepEqual(kbMissingEntities('请问星槐集团的成立时间', generic), ['星槐集团'], '去掉「请问」这类开头');
  assert.deepEqual(kbMissingEntities('星槐集团 成立时间', [{ title: '星槐集团简介', text: '成立于 2004 年' }]), [], '库里有它：不提');
  assert.deepEqual(kbMissingEntities('我们公司的报销流程', generic), [], '「我们公司」不是点名哪一家');
  assert.deepEqual(kbMissingEntities('《劳动合同法》第几条讲试用期', generic), ['劳动合同法']);
  assert.deepEqual(kbMissingEntities('首电邀约话术', generic), [], '没点名任何一家：不提');
  const note = kbEntityNote('星槐集团 成立时间', generic);
  assert.match(note, /库里没找到「星槐集团」本身/);
  assert.match(note, /只是和「成立时间」相关的通用资料/);
  assert.equal(kbEntityNote('首电邀约话术', generic), '');
});

test('F-15 注入块开头带上这句（网页对话、外部通道、定时任务、干活中途查知识库同一个出口）', withStore(async (k) => {
  k.create('u', { title: '企业成立时间与发展阶段', content: '企业成立时间怎么查：看营业执照上的成立日期。' } as never);
  const { pickKnowledgeForChat } = await import('../../src/knowledge/assemble.js');
  const r = await pickKnowledgeForChat(k, undefined, 'u', '星槐集团 成立时间', [], undefined);
  assert.ok(r.block.includes('成立日期'), '通用资料照常给');
  assert.match(r.block, /库里没找到「星槐集团」本身/);
  const r2 = await pickKnowledgeForChat(k, undefined, 'u', '企业成立时间', [], undefined);
  assert.ok(!r2.block.includes('库里没找到'), '没点名哪一家：一字不加');
}));
