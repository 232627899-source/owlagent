// RWR-D06 · 待发队列去重：同一去重键最多形成一个用户可见投递；投递中崩溃 → delivered-unknown 等核对（不重发）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DispatchQueueStore } from '../../src/storage/dispatch-queue-store.js';

function tmpStore(): { store: DispatchQueueStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-d06d-'));
  return { store: new DispatchQueueStore(dir), dir };
}

test('去重铁律：同 dedupKey 第二次入队被拒——投递后崩溃→重跑→不会重复发给用户', () => {
  const { store, dir } = tmpStore();
  try {
    const key = 'daily-report:2026-08-16T08:00';
    assert.strictEqual(store.enqueue({ dedupKey: key, username: 'alice', platform: 'wechat', text: '早报内容' }), true);
    // 投递完成
    store.markDelivering(key);
    store.markDelivered(key);
    // 崩溃后重跑、再次入队同键 → 拒（用户只会收到一条）
    assert.strictEqual(store.enqueue({ dedupKey: key, username: 'alice', platform: 'wechat', text: '早报内容' }), false);
    assert.strictEqual(store.pendingFor('alice', 'wechat').length, 0, '无待投（已投过）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('投递中崩溃（delivering 残留）→ 重启恢复标 delivered-unknown·等核对·绝不自动重发', () => {
  const { store, dir } = tmpStore();
  try {
    const key = 'flash-news:fk-1';
    store.enqueue({ dedupKey: key, username: 'bob', platform: 'wecom', text: '快讯' });
    store.markDelivering(key); // 投递中……崩了
    const stuck = store.recoverStuck(); // 重启恢复
    assert.strictEqual(stuck.length, 1);
    assert.strictEqual(stuck[0].state, 'delivered-unknown');
    // 恢复后：不自动重发（没有 pending 项）；同键再入队仍被拒（防人工核对前重跑又投）
    assert.strictEqual(store.pendingFor('bob', 'wecom').length, 0);
    assert.strictEqual(store.enqueue({ dedupKey: key, username: 'bob', platform: 'wecom', text: '快讯' }), false);
    // 状态可查（审计/面板）
    assert.strictEqual(store.listAll()[0].state, 'delivered-unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('正常投递流水：pending → delivering → delivered；按用户+平台取待投；空投递不入队', () => {
  const { store, dir } = tmpStore();
  try {
    store.enqueue({ dedupKey: 'k1', username: 'u1', platform: 'wechat', text: 'A' });
    store.enqueue({ dedupKey: 'k2', username: 'u1', platform: 'wechat', text: 'B' });
    store.enqueue({ dedupKey: 'k3', username: 'u2', platform: 'wechat', text: 'C' });
    assert.strictEqual(store.enqueue({ dedupKey: '', username: 'u', platform: 'p', text: 'x' }), false, '空键不入');
    assert.strictEqual(store.enqueue({ dedupKey: 'k4', username: 'u', platform: 'p', text: '  ' }), false, '空文本不入');
    const u1 = store.pendingFor('u1', 'wechat');
    assert.strictEqual(u1.length, 2);
    assert.deepStrictEqual(u1.map((x) => x.dedupKey), ['k1', 'k2'], '入队时间正序');
    store.markDelivering('k1');
    assert.strictEqual(store.pendingFor('u1', 'wechat').length, 1, 'delivering 不再是待投');
    assert.strictEqual(store.markDelivering('k1'), false, '同键不能重复领取');
    store.markDelivered('k1');
    assert.strictEqual(store.listAll().find((x) => x.dedupKey === 'k1')?.state, 'delivered');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('持久：入队后新实例（模拟重启）能看到同一条——去重键跨重启有效', () => {
  const { dir } = tmpStore();
  try {
    const s1 = new DispatchQueueStore(dir);
    s1.enqueue({ dedupKey: 'persist:key', username: 'u', platform: 'wechat', text: '重启前入队' });
    const s2 = new DispatchQueueStore(dir); // 「重启」
    assert.strictEqual(s2.pendingFor('u', 'wechat').length, 1);
    assert.strictEqual(s2.enqueue({ dedupKey: 'persist:key', username: 'u', platform: 'wechat', text: '重启后同键' }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
