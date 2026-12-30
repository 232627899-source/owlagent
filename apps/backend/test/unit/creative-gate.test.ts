import test from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { creativeGate, creativeLimits, GateAbortedError, withCreativeSlot } from '../../src/core/fair-gate.js';

test('预算同时考虑可用核数和内存', () => {
  assert.deepEqual(creativeLimits(2, 4), { image: 1, video: 1, preview: 1 });
  assert.equal(creativeLimits(64, 4).video, 1);
  assert.deepEqual(creativeLimits(64, 128), { image: 6, video: 3, preview: 2 });
});

test('断开只撤销排队任务，图片和预览仍可启动，报错后名额归还', async () => {
  process.env.OWLAGENT_VIDEO_CONCURRENCY = '1';
  const gate = creativeGate('video');
  const release = await gate.acquire('甲').granted;
  const client = new ServerResponse(new IncomingMessage(new Socket()));
  let called = false;
  const blocked = withCreativeSlot('video', '乙', async () => { called = true; }, client);
  assert.equal(gate.waitingCount, 1);
  assert.equal(await withCreativeSlot('image', '乙', async () => 1), 1);
  assert.equal(await withCreativeSlot('preview', '丙', async () => 2), 2);
  client.destroy();
  client.emit('close');
  await assert.rejects(blocked, GateAbortedError);
  assert.equal(client.listenerCount('close'), 0);
  assert.equal(called, false);
  assert.equal(gate.waitingCount, 0);
  release();
  await assert.rejects(withCreativeSlot('video', '丙', async () => { throw new Error('failure'); }));
  assert.equal(gate.activeCount, 0);
  assert.equal(await withCreativeSlot('video', '丁', async () => 3), 3);
});
