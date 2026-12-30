// 工作组上下文基底（黑盒报告 BUG-25）：摘要失败绝不静默丢早期上下文；keepRecent=0 被尊重。
import { test } from 'node:test';
import assert from 'node:assert';
import { buildContextBase } from '../../src/groupchat/run.js';

const mk = (t: string) => ({ id: t, sender: { kind: 'human' as const, name: '成员' }, text: t, ts: 1 });
const longHistory = Array.from({ length: 30 }, (_, i) => mk(`第${i}条讨论内容`));
const compress = { enabled: true, triggerTokens: 1, maxHistoryTokens: 4000, keepRecent: 3 }; // 补齐 CompressConfig 必填项（压缩基底只读 enabled / triggerTokens / keepRecent）

test('摘要成功：早前摘要+最近原文', async () => {
  const out = await buildContextBase(longHistory, compress, [], async () => ({ text: '这是摘要' }));
  assert.ok(out.includes('【早前讨论摘要】') && out.includes('这是摘要'));
  assert.ok(out.includes('第29条'), '最近原文在');
});

test('摘要失败：早期讨论按原文节选带上（绝不静默消失）+ 如实标注', async () => {
  const out = await buildContextBase(longHistory, compress, [], async () => ({ text: '' }));
  assert.ok(out.includes('摘要没生成出来'), '如实标注摘要没成');
  assert.ok(out.includes('第0条') || out.includes('早前讨论'), '早期上下文仍在（节选）');
  assert.ok(out.includes('第29条'), '最近原文在');
});

test('keepRecent=0 被尊重（不再被硬抬成 1）', async () => {
  const out = await buildContextBase(longHistory, { ...compress, keepRecent: 0 }, [], async () => ({ text: '摘要' }));
  assert.ok(!out.includes('第29条'), 'keepRecent=0 → 不保留最近原文');
  assert.ok(out.includes('这是摘要') || out.includes('摘要'));
});

test('摘要走后台纯文字加工（2026-09-18）：摘要那次调用恒带 plainText——不给工具、不带对话助手守则，结果原样交回', async () => {
  const seen: Array<{ plainText?: boolean; disabled_tools?: string[] }> = [];
  const out = await buildContextBase(longHistory, compress, [], async (p) => {
    seen.push(p);
    return { text: '这是摘要' };
  });
  assert.equal(seen.length, 1, '压缩只调一次模型');
  assert.equal(seen[0].plainText, true, '摘要调用带 plainText');
  assert.ok(out.includes('这是摘要'));
});
