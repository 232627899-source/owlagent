// T94 · 关停前先落盘（单元级·真跑）：会话冲刷登记表 / 关停编排登记与请求 / 致命路径源码闸 / 在途重活计数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationStore, flushAllConversations } from '../../src/chat/conversations.js';
import { shardSeg } from '../../src/core/strbits.js';
import { registerShutdownHandler, requestShutdown, hasShutdownHandler } from '../../src/core/runtime-scope.js';
import {
  enterInflight,
  inflightCount,
  inflightBreakdown,
  onInflightIdle,
  registerJobsProbe,
  activeWorkCount,
} from '../../src/runtime/inflight.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t94-'));
}

test('exit 路径：save 后不等防抖窗口，flushAllConversations 立刻把新值同步落盘（幂等·不重复写）', () => {
  const dir = tmpRoot();
  try {
    const store = new ConversationStore(dir);
    // X-04 起对话库按会话分片：这条会话落在它自己的分片文件里
    const file = path.join(dir, 'conversations', shardSeg('关停验收用户'), shardSeg('conv-t94') + '.json');
    store.upsert('关停验收用户', {
      id: 'conv-t94',
      title: '关停前最后一句',
      messages: [{ role: 'user', content: '这句必须活下来' }],
      updatedAt: Date.now(),
    });
    // 防抖窗口 400ms 内：盘上要么没这个文件、要么还是旧内容——关键是不能因为「还没到点」就丢。
    flushAllConversations();
    assert.ok(fs.existsSync(file), '冲刷后会话库必须已落盘');
    assert.equal(new ConversationStore(dir).getOne('关停验收用户', 'conv-t94')?.messages[0]?.content, '这句必须活下来', '盘上必须含刚写入的新值（新开实例读回）');
    // 幂等：pending 已清，再冲一次不再写盘（比 mtime）
    const m1 = fs.statSync(file).mtimeMs;
    flushAllConversations();
    assert.equal(fs.statSync(file).mtimeMs, m1, '重复冲刷不再写盘（flushNow 幂等）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registerFlush：把会话冲刷登记进作用域，作用域释放时自动落盘', async () => {
  const dir = tmpRoot();
  try {
    const store = new ConversationStore(dir);
    const releases: Array<() => void> = [];
    store.registerFlush({ track: (rel) => releases.push(rel) });
    assert.equal(releases.length, 1, '冲刷必须登记进作用域（关停排空时自动跑）');
    store.upsert('作用域用户', {
      id: 'conv-scope',
      title: '排空前最后一版',
      messages: [{ role: 'assistant', content: '排空也要落盘' }],
      updatedAt: Date.now(),
    });
    releases[0]!(); // 模拟 drainAllScopes 逆序释放到这一条
    assert.equal(new ConversationStore(dir).getOne('作用域用户', 'conv-scope')?.messages[0]?.content, '排空也要落盘', '作用域释放必须触发落盘（新开实例读回）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关停编排：登记前 requestShutdown 如实回 false；登记后按 mode/waitMs/reason 原样转交', () => {
  registerShutdownHandler(null);
  assert.equal(hasShutdownHandler(), false, '未登记时如实报「关停编排未就绪」');
  assert.equal(requestShutdown('now', 0, 'test'), false, '没人登记时绝不假装已发起关停');

  const calls: Array<{ mode: string; waitMs: number; reason: string }> = [];
  registerShutdownHandler((mode, waitMs, reason) => {
    calls.push({ mode, waitMs, reason });
  });
  assert.equal(hasShutdownHandler(), true);
  assert.equal(requestShutdown('now', 0, 'shutdown-api'), true);
  assert.equal(calls.length, 1, '关停实现必须被调用一次');
  assert.deepEqual(calls[0], { mode: 'now', waitMs: 0, reason: 'shutdown-api' });
  assert.equal(requestShutdown('graceful', 600_000, 'restart-backend'), true);
  assert.deepEqual(calls[1], { mode: 'graceful', waitMs: 600_000, reason: 'restart-backend' });
  registerShutdownHandler(null); // 复原，别影响同进程内其它测试
});

test('致命路径源码闸：index.ts 崩退前先冲刷会话，且 flush 在 process.exit(1) 之前', () => {
  const idx = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  const at = idx.indexOf('未捕获致命异常');
  assert.ok(at > 0, 'index.ts 必须仍有致命异常处理器');
  const tail = idx.slice(at);
  const iFlush = tail.indexOf('flushAllConversations()');
  // 2026-09-05：T11 给退出码分了档（70 致命 / 71 重启 / 78 配置错 / 86 卡死），致命路径不再写死 process.exit(1)。
  //   这道闸真正要守的是「冲刷排在退出之前」，不是那个字面数字——改成认任何 process.exit(...)，
  //   同时把「致命档必须是监督器认得的非零码」一并钉住（退成 0 会让监督器不再拉起＝崩了就没了）。
  const mExit = /process\.exit\((\d+)\)/.exec(tail);
  assert.ok(iFlush > 0, '致命路径必须先冲刷会话');
  assert.ok(mExit && mExit.index > iFlush, '冲刷必须排在退出之前（崩退也不丢最后一次持久化）');
  assert.ok(Number(mExit[1]) !== 0, `致命路径退出码必须非零（实得 ${mExit[1]}），否则监督器不会拉起`);
});

test('在途重活计数：登记 +1 / 注销归零回调 / 重复注销幂等不为负 / 与作业探针相加不重复计数', () => {
  registerJobsProbe(null);
  assert.equal(inflightCount(), 0, '起点必须是零（前面的测试没有泄漏计数）');

  const leave = enterInflight('scheduled');
  assert.equal(inflightCount(), 1, '定时任务在跑＝1');
  assert.equal(activeWorkCount(), 1, '没有作业探针时，活跃数＝在途数');
  assert.equal(inflightBreakdown().scheduled, 1, '按类别明细可查');

  let idle = 0;
  onInflightIdle(() => { idle += 1; });
  assert.equal(idle, 0, '还有活在跑时不许回调「已归零」');

  leave();
  assert.equal(inflightCount(), 0, '注销后归零');
  assert.equal(idle, 1, '归零回调恰好一次');
  leave();
  assert.equal(inflightCount(), 0, '重复注销幂等，计数绝不为负');

  // 不重复计数：网页对话作业走探针、其余四类走 inflight，两边相加即真值
  registerJobsProbe(() => 2);
  const leaveRpa = enterInflight('rpa');
  assert.equal(activeWorkCount(), 3, '2 个网页对话作业 + 1 个 RPA＝3');
  leaveRpa();
  assert.equal(activeWorkCount(), 2);

  // 探针抛错按 0 计，绝不因为探针出问题就把关停卡死
  registerJobsProbe(() => { throw new Error('探针故障'); });
  assert.equal(activeWorkCount(), 0, '探针异常按 0 计（绝不挡关停）');
  registerJobsProbe(null);
});

test('已归零时 onInflightIdle 立刻回调（关停等待不会白等）', () => {
  registerJobsProbe(null);
  let hit = 0;
  onInflightIdle(() => { hit += 1; });
  assert.equal(hit, 1, '已经没活在跑 → 立刻回调');
});
