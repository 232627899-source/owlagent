/* 2026-10-18（A2）：调用关联 id —— 通道与对外接口没有作业 id，出事只能靠时间戳翻日志。
   这里只钉格式与唯一性；真正用它打日志的地方在 channels/engine-chat.ts 与 apiservice/routes.ts。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { newTraceId } from '../../src/core/trace.js';

test('形状：前缀-8 位十六进制', () => {
  assert.match(newTraceId('ch'), /^ch-[0-9a-f]{8}$/);
  assert.match(newTraceId(), /^t-[0-9a-f]{8}$/);
});

test('唯一：一千个里不该有重复（随机 32 位）', () => {
  // 2026-10-19：原先取 10,000 个——按生日界 n²/2/2³² ≈ 1.2%，也就是说**每跑几十次就会红一次**（pre-push 真撞上了）。
  //   取 1,000 个时碰撞概率 ≈ 0.01%，既守住了「不会明显重复」，又不给门禁埋一颗 1% 的定时炸弹。
  //   （真要做到绝对唯一得靠计数器/时间戳，那属于另一件事；这里只验随机源够不够用。）
  const seen = new Set<string>();
  for (let i = 0; i < 1_000; i++) seen.add(newTraceId('api'));
  assert.equal(seen.size, 1_000);
});
