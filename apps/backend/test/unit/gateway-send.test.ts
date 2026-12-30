// C25-E · channels/gateway-send.ts 补测（此前零测试）。
// 「markdown 优先 → 失败退纯文本」的分段回发骨架（钉钉/飞书共用）。
//
// ★口径说明（按**代码实况**写断言，不按想当然）：源码里只有「markdown 第一段就失败」才整体退纯文本；
//   第 1 段已发成功、第 2 段抛错时，代码 break 后 `if (sent) return 'markdown'`——后续段既不发 markdown
//   也不退纯文本。文件头注释写的是「段间发送失败即停（不刷乱序后续段），绝不丢**已发**内容」，
//   即这是有意的取舍（拿「不乱序」换「后续段不补发」）。本支只把现状钉住并写清，
//   **不为了让某条漂亮的断言变绿去改这条通道的重发语义**——那要用户拍板。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendChunkedMarkdownReply } from '../../src/channels/gateway-send.js';
import type { createLogger } from '../../src/core/logger.js';

/** 只记账的 log 桩（warn 的措辞也顺带钉住：失败要留痕，不许静默）。 */
function memLog() {
  const warns: string[] = [];
  const log = { warn: (m: string) => void warns.push(m), info: () => {}, error: () => {}, debug: () => {} };
  return { log: log as unknown as ReturnType<typeof createLogger>, warns };
}

/** 记账式假发送：可指定「第几次调用抛错」。 */
function fakeSender(failAt: number[] = []) {
  const sent: string[] = [];
  let n = 0;
  return {
    sent,
    calls: () => n,
    fn: async (chunk: string): Promise<void> => {
      n++;
      if (failAt.includes(n)) throw new Error(`第 ${n} 段模拟失败`);
      sent.push(chunk);
    },
  };
}

const base = (o: Partial<Parameters<typeof sendChunkedMarkdownReply>[0]> = {}) => ({
  raw: '', plain: '', markdownMax: 3500, plainMax: 1800,
  sendMarkdown: async () => {}, sendPlain: async () => {},
  label: '测试通道', markdownLabel: 'markdown', log: memLog().log,
  ...o,
});

test('C25·分段回发①markdown 全程成功 → 返回 markdown，纯文本一次都不发（不重复打扰用户）', async () => {
  const md = fakeSender();
  const pl = fakeSender();
  const form = await sendChunkedMarkdownReply(base({ raw: '# 标题\n正文', plain: '标题 正文', sendMarkdown: md.fn, sendPlain: pl.fn }));
  assert.equal(form, 'markdown', '走出 markdown 形态');
  assert.deepEqual(md.sent, ['# 标题\n正文'], 'markdown 原文一次发出');
  assert.equal(pl.calls(), 0, '★纯文本一次都不发——发了用户就会收到两条一样的话');
});

test('C25·分段回发②markdown 第一段就失败 → 整体退纯文本，返回 plain，且正文一个字不丢', async () => {
  const md = fakeSender([1]);
  const pl = fakeSender();
  const lg = memLog();
  const plain = '这是拍平后的纯文本正文，中文标点都在。';
  const form = await sendChunkedMarkdownReply(base({ raw: '# 标题\n正文', plain, sendMarkdown: md.fn, sendPlain: pl.fn, log: lg.log }));
  assert.equal(form, 'plain', '退回纯文本形态');
  assert.equal(pl.sent.join(''), plain, '★纯文本正文逐字发出，一个字不丢');
  assert.equal(md.sent.length, 0, 'markdown 一段都没发出去');
  assert.equal(lg.warns.length, 1, '失败留一条 warn（绝不静默吞掉）');
  assert.match(lg.warns[0]!, /测试通道.*markdown.*退回纯文本/, 'warn 里要能看出是哪条通道、什么形态、退到哪去');
});

test('C25·分段回发③超长 markdown 按段发多次，每段都不超过上限，且非空白字符逐字保序不丢', async () => {
  const md = fakeSender();
  // 造一段 9000 字、每 100 字一个换行的长文：既走多段，又能落到「按换行切」那条分支
  const raw = Array.from({ length: 90 }, (_, i) => `第${i}行`.padEnd(100, '字')).join('\n');
  const form = await sendChunkedMarkdownReply(base({ raw, plain: raw, markdownMax: 3500, sendMarkdown: md.fn }));
  assert.equal(form, 'markdown', '仍是 markdown');
  assert.ok(md.sent.length >= 3, `9000 字按 3500 上限应切出至少 3 段，实得 ${md.sent.length} 段`);
  for (const [i, c] of md.sent.entries()) assert.ok(c.length <= 3500, `第 ${i + 1} 段长度 ${c.length} 超过上限 3500（超了平台会整条拒收）`);
  // 切分只会吃掉切点处的换行符，正文字符必须一个不少、顺序不变
  assert.equal(md.sent.join('').replace(/\s/g, ''), raw.replace(/\s/g, ''), '★分段拼回后正文字符逐字相等（绝不丢字、绝不乱序）');
});

test('C25·分段回发④无换行的超长文本硬切：分段拼回与原文逐字节相等（这条路径连空白都不丢）', async () => {
  const md = fakeSender();
  const raw = 'A'.repeat(4000) + 'B'.repeat(4000);
  await sendChunkedMarkdownReply(base({ raw, plain: raw, markdownMax: 3500, sendMarkdown: md.fn }));
  assert.equal(md.sent.join(''), raw, '★没有换行点时走硬切，拼回必须与原文一模一样');
});

test('C25·分段回发⑤raw 为空（或只有空白）→ 直接走纯文本，不试 markdown', async () => {
  const md = fakeSender();
  const pl = fakeSender();
  const form = await sendChunkedMarkdownReply(base({ raw: '   \n  ', plain: '纯文本内容', sendMarkdown: md.fn, sendPlain: pl.fn }));
  assert.equal(form, 'plain', '空 markdown → plain');
  assert.equal(md.calls(), 0, 'markdown 一次都不试（省一次必然失败的往返）');
  assert.deepEqual(pl.sent, ['纯文本内容'], '纯文本照发');
});

test('C25·分段回发⑥stopped 判停：连接已断就不再刷剩余段（这是「别在用户已经走了之后继续刷屏」）', async () => {
  const md = fakeSender();
  const pl = fakeSender();
  let stop = false;
  const raw = 'x'.repeat(9000);
  const form = await sendChunkedMarkdownReply(base({
    raw, plain: raw, markdownMax: 3500, sendMarkdown: async (c: string) => { await md.fn(c); stop = true; },
    sendPlain: pl.fn, stopped: () => stop,
  }));
  assert.equal(md.sent.length, 1, '第一段发完就判停 → 只发了一段');
  assert.equal(form, 'markdown', '已发出去的算数，返回 markdown');
  assert.equal(pl.calls(), 0, '判停后不再改走纯文本重刷一遍');
});

test('C25·分段回发⑦纯文本路径中途失败：停在失败那段，已发的不回滚也不重发（绝不丢已发内容）', async () => {
  const pl = fakeSender([2]);
  const lg = memLog();
  const plain = 'y'.repeat(5000);
  const form = await sendChunkedMarkdownReply(base({ raw: '', plain, plainMax: 1800, sendPlain: pl.fn, log: lg.log }));
  assert.equal(form, 'plain', '仍报 plain');
  assert.equal(pl.sent.length, 1, '第 2 段失败即停，只有第 1 段发出去了');
  assert.equal(lg.warns.length, 1, '失败留一条 warn');
});

test('C25·分段回发⑧【现状钉死·待用户拍板】markdown 首段成功、次段失败 → 返回 markdown 且停发后续，不退纯文本', async () => {
  // 这条不是「应该如此」的主张，而是把**当前语义**钉住，好让任何人改动它时必须先看见这条断言。
  // 取舍原文（gateway-send.ts 文件头）：「段间发送失败即停（不刷乱序后续段），绝不丢已发内容」。
  // 代价：第 2 段之后的内容既没发 markdown 也没退纯文本 —— 与「绝不丢字」正面冲突。
  // 本卡只补测试、不改语义；这条取舍已作为待拍板项交上去。
  const md = fakeSender([2]);
  const pl = fakeSender();
  const raw = 'z'.repeat(9000);
  const form = await sendChunkedMarkdownReply(base({ raw, plain: raw, markdownMax: 3500, sendMarkdown: md.fn, sendPlain: pl.fn }));
  assert.equal(form, 'markdown', '当前语义：只要有一段发成功就报 markdown');
  assert.equal(md.sent.length, 1, '只有第 1 段真的发出去了');
  assert.equal(pl.calls(), 0, '★当前语义：不退纯文本——即后两段的内容这一轮没送达（这正是待拍板的那条取舍）');
});
