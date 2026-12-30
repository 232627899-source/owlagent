/* 工具耗时进台账（chat/usage-collect·2026-09-25 自检 F-22「每轮哪个工具最慢」）：引擎每条记账事件带着上一次记账之后跑过的工具
   （名字 / 毫秒 / 成没成）。钉死：
   ① 三样齐全的才收，认不出的一条不收；一条都认不出＝没有；
   ② 按轮累加：跑了几次、共多久、几次没成、最慢是谁；一次工具都没跑＝这几列都不出现（不拿 0 冒充）；
   ③ 两轮合并（外部通道整轮重试）：次数 / 耗时相加，最慢取两轮里更慢的；
   ④ 会话日志的「模型调用」那一条带上工具耗时（前端写成人话）；一轮最后几件工具之后没再调模型的，引擎收尾补带一条
      tools_only——只进工具列、不算模型调用，日志里另成一条「工具耗时」；
   ⑤ 真落进用量台账（记账口只收认得的列——漏登记就被悄悄丢掉）：没跑工具的轮次一个键都不写；
   ⑥ 首响耗时卡要的「最拖时间的工具」：按它当本轮最慢时累计花掉的时间排、前 3、窗外不算。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseUsageEvent, UsageAcc, mergeUsageBits, takeUsageLine } from '../../src/chat/usage-collect.js';
import { recordTurnUsage } from '../../src/chat/job-usage.js';
import { UsageStore } from '../../src/usage/store.js';

function withUsage(fn: (u: UsageStore) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-tooltimes-'));
  try {
    fn(new UsageStore(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ev = (tools: unknown) => ({ type: 'usage', model: 'm', usage_present: false, total_ms: 1000, tools });

test('只收三样齐全的工具耗时；一条都认不出＝没有', () => {
  const b = parseUsageEvent(ev([{ name: 'web_fetch', ms: 3200, ok: true }, { name: 'x' }, { name: 'y', ms: -1, ok: true }, { name: 'z', ms: 5 }, { name: 'w', ms: 5, ok: 'yes' }, null, { name: 'make_image', ms: 41500, ok: false }]));
  assert.deepEqual(b?.tools, [{ name: 'web_fetch', ms: 3200, ok: true }, { name: 'make_image', ms: 41500, ok: false }]);
  assert.equal(parseUsageEvent(ev([{ name: 'x' }]))?.tools, undefined);
  assert.equal(parseUsageEvent(ev(undefined))?.tools, undefined);
});

test('按轮累加：次数 / 共多久 / 没成几次 / 最慢是谁；没跑工具这几列都不出现', () => {
  const acc = new UsageAcc();
  acc.add(parseUsageEvent(ev([{ name: 'web_search', ms: 800, ok: true }])));
  acc.add(parseUsageEvent(ev([{ name: 'make_image', ms: 41500, ok: true }, { name: 'read_file', ms: 90, ok: false }])));
  acc.add(parseUsageEvent(ev(undefined)));
  const r = acc.toRecord();
  assert.equal(r.toolCalls, 3);
  assert.equal(r.toolMs, 42390);
  assert.equal(r.toolErr, 1);
  assert.equal(r.slowTool, 'make_image');
  assert.equal(r.slowToolMs, 41500);
  const none = new UsageAcc();
  none.add(parseUsageEvent(ev(undefined)));
  const n = none.toRecord();
  for (const k of ['toolCalls', 'toolMs', 'toolErr', 'slowTool', 'slowToolMs'] as const) assert.equal(n[k], undefined, `${k} 不拿 0 冒充`);
});

test('两轮合并：次数 / 耗时相加，最慢取更慢的那一轮', () => {
  const m = mergeUsageBits({ toolCalls: 2, toolMs: 5000, slowTool: 'web_fetch', slowToolMs: 4000 }, { toolCalls: 1, toolMs: 9000, toolErr: 1, slowTool: 'make_video', slowToolMs: 9000 });
  assert.equal(m?.toolCalls, 3);
  assert.equal(m?.toolMs, 14000);
  assert.equal(m?.toolErr, 1);
  assert.equal(m?.slowTool, 'make_video');
  const k = mergeUsageBits({ modelCalls: 1 }, { modelCalls: 1 });
  assert.equal(k?.slowTool, undefined, '两轮都没跑工具：不凭空补出');
});

test('会话日志的「模型调用」那一条带上工具耗时', () => {
  const logged: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const job = { model: 'm' };
  const ate = takeUsageLine(JSON.stringify(ev([{ name: 'web_fetch', ms: 3200, ok: true }])), job, (kind, _src, data) => logged.push({ kind, data: data as Record<string, unknown> }));
  assert.equal(ate, true);
  assert.equal(logged[0]?.kind, 'model_call');
  assert.deepEqual(logged[0]?.data.tools, [{ name: 'web_fetch', ms: 3200, ok: true }]);
});

test('收尾补带的工具耗时（最后几件工具之后没再调模型）：只进工具列、不算一次模型调用；会话日志另成一条「工具耗时」', () => {
  const tail = { type: 'usage', tools_only: true, tools: [{ name: 'clarify', ms: 5, ok: true }, { name: 'make_video', ms: 95_000, ok: false }] };
  const acc = new UsageAcc();
  acc.add(parseUsageEvent(ev([{ name: 'web_search', ms: 800, ok: true }])));
  acc.add(parseUsageEvent(tail));
  const r = acc.toRecord();
  assert.equal(r.modelCalls, 1, '补带的那条不是一次模型调用');
  assert.equal(r.durMs, 1000, '模型耗时只算真调用那次');
  assert.equal(r.toolCalls, 3);
  assert.equal(r.toolErr, 1);
  assert.equal(r.slowTool, 'make_video');
  const logged: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const job: { model: string; usageAcc?: UsageAcc } = { model: 'm' };
  assert.equal(takeUsageLine(JSON.stringify(tail), job, (kind, _src, data) => logged.push({ kind, data: data as Record<string, unknown> })), true, '照样吞下、不外发');
  assert.deepEqual(logged.map((x) => x.kind), ['tool_times'], '不冒充「模型调用」');
  assert.deepEqual(logged[0].data.tools, tail.tools);
  assert.equal(job.usageAcc?.toRecord().modelCalls, undefined, '只有补带那条时：一次模型调用都没有，不凭空记一笔');
});

test('真落进用量台账：对话收尾记账带上工具列；没跑工具的轮次一个键都不写', () => {
  withUsage((u) => {
    const acc = new UsageAcc();
    acc.add(parseUsageEvent(ev([{ name: 'make_image', ms: 41500, ok: true }, { name: 'read_file', ms: 90, ok: false }])));
    recordTurnUsage(u, { username: 'u1', workspaceKey: 'u1', model: 'm', lines: [], usageAcc: acc });
    recordTurnUsage(u, { username: 'u1', workspaceKey: 'u1', model: 'm', lines: [], usageAcc: acc, external: true });
    const bare = new UsageAcc();
    bare.add(parseUsageEvent(ev(undefined)));
    recordTurnUsage(u, { username: 'u1', workspaceKey: 'u1', model: 'm', lines: [], usageAcc: bare });
    const bj = new Date(Date.now() + 8 * 3600_000); // 台账按北京时间分月
    const evs = u.monthEvents('u1', bj.getUTCFullYear(), bj.getUTCMonth() + 1);
    assert.equal(evs.length, 2);
    assert.equal(evs[0].toolCalls, 2);
    assert.equal(evs[0].toolMs, 41590);
    assert.equal(evs[0].toolErr, 1);
    assert.equal(evs[0].slowTool, 'make_image');
    assert.equal(evs[0].slowToolMs, 41500);
    for (const k of ['toolCalls', 'toolMs', 'toolErr', 'slowTool', 'slowToolMs']) assert.ok(!(k in evs[1]), `${k}：没跑工具就不落这一列`);
  });
});

test('最拖时间的工具：按当最慢时累计花掉的时间排、前 3、窗外不算；没跑过工具＝空', () => {
  withUsage((u) => {
    assert.deepEqual(u.latencyOf(['u1'], 7).slowTools, []);
    const rec = (slowTool: string, slowToolMs: number): void => u.record('u1', { model: 'm', outChars: 1, ok: true, toolCalls: 1, toolMs: slowToolMs, slowTool, slowToolMs });
    for (let i = 0; i < 5; i++) rec('web_search', 800);
    rec('make_image', 40000);
    rec('make_image', 36000);
    rec('read_file', 50);
    rec('make_video', 9000);
    const r = u.latencyOf(['u1'], 7);
    assert.deepEqual(r.slowTools.map((t) => t.name), ['make_image', 'make_video', 'web_search'], '按累计时间排，只留前 3');
    assert.deepEqual(r.slowTools[0], { name: 'make_image', rounds: 2, p50Ms: 38000, totalMs: 76000 });
    assert.equal(r.slowTools[2].rounds, 5);
    assert.deepEqual(u.latencyOf(['u1'], 7, Date.now() + 14 * 86400_000).slowTools, [], '超出天数窗的一律不算');
  });
});
