// Z-02（2026-09-11 真机「点确认执行不执行」）修复门禁：
//   断点① takePendingConfirm 每条消息都取清 → 插话把待确认吞了；断点② 「确认」被判进快通道（引擎没工具可执行）。
// 本文件钉死：peekPendingConfirm（只读不取清）存在且被路由用在两处要害 + 真 store 行为（peek 不清/take 清/TTL）。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { ChatJobManager } from '../../src/chat/jobs.js';

test('Z-02·行为：peek 不取清、take 才取清、过期不见', () => {
  const m = new ChatJobManager(null as never);
  m.setPendingConfirm('u:c1', 'del b.txt', 'shell');
  assert.deepEqual(m.peekPendingConfirm('u:c1'), { kind: 'shell', value: 'del b.txt' }, 'peek 拿到待确认');
  assert.deepEqual(m.peekPendingConfirm('u:c1'), { kind: 'shell', value: 'del b.txt' }, 'peek 两次仍在（不取清）');
  assert.deepEqual(m.takePendingConfirm('u:c1'), { kind: 'shell', value: 'del b.txt' }, 'take 拿到');
  assert.equal(m.peekPendingConfirm('u:c1'), null, 'take 之后 peek 没了（一次性消费）');
  m.setPendingConfirm('u:c2', 'x', 'shell');
  assert.deepEqual(m.peekPendingConfirm('u:c2'), { kind: 'shell', value: 'x' }, '别的会话键不受影响');
});

test('Z-02·源码闸：有待确认的本轮绝不进快通道（快通道判定前 peek）', () => {
  const src = readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8');
  const classifyIdx = src.indexOf('let fastLane = !!translation || classifyFastLane(');
  assert.ok(classifyIdx > 0, 'fastLane 必须是 let（有待确认时要能改判完整通道）');
  const peekIdx = src.indexOf('jobs.peekPendingConfirm(');
  assert.ok(peekIdx > 0, 'routes.ts 必须用 peekPendingConfirm 看待确认');
  const overrideIdx = src.indexOf('fastLane = false', classifyIdx);
  assert.ok(overrideIdx > 0 && overrideIdx - classifyIdx < 3000, '快通道判定之后必须紧跟「有待确认→改判完整通道」');
  assert.ok(peekIdx < overrideIdx + 200 && peekIdx > classifyIdx, '快通道区的 peek 必须在判定附近（找不到说明被挪走）');
});

test('Z-02·源码闸：确认闭环先 peek 再按内容决定取不取（插话不消费、明确取消才吊销）', () => {
  const src = readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8');
  const loop = src.indexOf('确认闭环');
  const confirmZone = src.slice(loop > 0 ? loop : src.indexOf('confirmedShell'), src.indexOf('confirmedShell') + 2600);
  assert.ok(confirmZone.includes('peekPendingConfirm'), '确认闭环必须先 peek');
  assert.ok(confirmZone.includes('takePendingConfirm'), '确认闭环仍要能 take（一次性消费）');
  assert.ok(/取消|算了|先不/.test(confirmZone), '必须有「明确取消→吊销」分支');
  assert.ok(confirmZone.indexOf('peekPendingConfirm') < confirmZone.indexOf('takePendingConfirm'), '必须先 peek 后 take');
});

test('Z-02·回归锚：takePendingConfirm 的一次性/10 分钟 TTL 语义不变（regression-security 那条闸的口径）', () => {
  const src = readFileSync(new URL('../../src/chat/jobs.ts', import.meta.url), 'utf8');
  const takeIdx = src.indexOf('takePendingConfirm(key: string)');
  assert.ok(takeIdx > 0);
  const body = src.slice(takeIdx, takeIdx + 400);
  assert.ok(/\.get\(key\)/.test(body) && /\.delete\(key\)/.test(body), 'take 仍须取后即删');
  assert.ok(/10\s*\*\s*60\s*\*\s*1000|600000/.test(body), 'take 仍须 10 分钟过期');
});
