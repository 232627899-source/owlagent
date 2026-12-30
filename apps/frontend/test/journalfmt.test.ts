// 会话日志「模型调用」「工具耗时」两种条目的可读写法（2026-09-25 自检 F-22）：纯函数，行为级钉死。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelCallText, durText, toolTimesText } from '../src/utils/journalfmt';

test('durText：不到 1 秒写毫秒，10 秒内留一位小数，再长取整', () => {
  assert.equal(durText(320), '320 毫秒');
  assert.equal(durText(3240), '3.2 秒');
  assert.equal(durText(41_500), '42 秒');
});

test('modelCallText：模型 / 首字 / 共多久 / token / 固定说明 / 工具各花多久、没成的标出、最慢的点名', () => {
  const s = modelCallText({
    model: 'deepseek-chat', ttftMs: 820, totalMs: 4200, inTok: 12000, outTok: 350, cachedTok: 9000, sysChars: 18000, toolChars: 22000,
    tools: [{ name: 'web_fetch', ms: 3200, ok: true }, { name: 'make_image', ms: 41_500, ok: true }, { name: 'read_file', ms: 90, ok: false }],
  });
  for (const want of ['deepseek-chat', '首字 820 毫秒', '共 4.2 秒', '输入 12000 · 输出 350 token（缓存命中 9000）', '固定说明 18000 字 + 工具说明 22000 字',
    'web_fetch 3.2 秒', 'make_image 42 秒', 'read_file 90 毫秒（没成）', '最慢的是 make_image']) {
    assert.ok(s.includes(want), `应含「${want}」：${s}`);
  }
});

test('modelCallText：没拿到 token 如实写口径；没跑工具不提工具；认不出的工具条目不收', () => {
  const s = modelCallText({ model: 'm', totalMs: 1500, tokenNote: '本次上游未返回 token，按字符数口径记账', tools: [{ name: 'x' }, null] });
  assert.ok(s.includes('本次上游未返回 token'));
  assert.ok(!s.includes('这之前跑的工具'));
  assert.ok(!modelCallText({ model: 'm', tools: [{ name: 'web_search', ms: 800, ok: true }] }).includes('最慢'), '只有一个工具不用点名最慢');
});

test('toolTimesText：这一轮最后跑的工具（之后没再调模型）同一种写法；认不出就如实说', () => {
  const s = toolTimesText({ tools: [{ name: 'make_video', ms: 95_000, ok: true }, { name: 'clarify', ms: 5, ok: true }] });
  assert.equal(s, '这一轮最后跑的工具：make_video 95 秒、clarify 5 毫秒——最慢的是 make_video');
  assert.equal(toolTimesText({ tools: [{ name: 'x' }] }), '这一轮最后跑的工具：（没有可读的记录）');
});
