/* 外部通道记录里的「依据来源」带上联网标题与记忆时效小标签（2026-09-25·与普通对话对齐）：
   原先打包进记录时只存 来源 / 引用 / 分数，联网标题和「一事一议·某事 / 有效到某天」小标签到不了记录页。钉死：
   ① 有就带（长度有上限）；② 没有就不凭空补键（老记录形态不变）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { envelopeOf } from '../../src/channels/gateway-reply.js';

test('记录里的依据来源带上联网标题与记忆时效小标签', () => {
  const env = envelopeOf({
    sources: [
      { source: 'mem', ref: '张总报价按含税算', score: 9999, note: '一事一议·张总报价' },
      { source: 'web', ref: 'https://www.gov.cn/1', title: '政策原文' },
      { source: 'kb-own', ref: '销售手册', score: 0.8 },
    ],
  });
  const src = env?.sources || [];
  assert.equal(src[0].note, '一事一议·张总报价');
  assert.equal(src[1].title, '政策原文');
  assert.ok(!('note' in src[2]) && !('title' in src[2]), '没有就不凭空补键（老记录形态不变）');
});

test('标题与小标签有长度上限', () => {
  const env = envelopeOf({ sources: [{ source: 'web', ref: 'https://a.example/', title: '题'.repeat(500), note: '签'.repeat(500) }] });
  assert.equal(env?.sources?.[0].title?.length, 120);
  assert.equal(env?.sources?.[0].note?.length, 60);
});
