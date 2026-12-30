/* 2026-10-18 审查（P1-7）：
   接口服务原先每调一次 /api/v1 就整份 load＋save＋fsync（lastUsedAt），吞吐被单线程刷盘钉死；现在攒批、按分钟落盘。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiServiceStore } from '../../src/apiservice/store.js';

test('touch 不再每次都落盘：攒到 flush 才写回 lastUsedAt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-apiserv-'));
  try {
    const store = new ApiServiceStore(dir);
    const created = store.createKey('alice', '网关');
    assert.ok(created);
    const key = created.plainKey;
    assert.equal(store.listKeys('alice').keys[0].lastUsedAt, undefined, '刚建出来没有最近使用时间');
    store.touch(key);
    assert.equal(store.listKeys('alice').keys[0].lastUsedAt, undefined, 'touch 只进内存，不立刻写盘');
    store.flushTouch();
    const after = store.listKeys('alice').keys[0].lastUsedAt;
    assert.ok(typeof after === 'number' && after > 0, 'flush 之后写回真实时间戳');
    // 再 touch + 再 flush：时间戳要更新（不是只写一次）
    const first = after;
    store.touch(key);
    store.flushTouch();
    const second = store.listKeys('alice').keys[0].lastUsedAt;
    assert.ok((second ?? 0) >= first, '后续使用照常刷新');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flushTouch 对没 touch 过的密钥是无操作（不白写盘、不造脏数据）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-apiserv2-'));
  try {
    const store = new ApiServiceStore(dir);
    store.createKey('bob', 'x');
    const file = path.join(dir, 'apiservice.json');
    const before = fs.statSync(file);
    store.flushTouch();
    const after = fs.statSync(file);
    assert.equal(after.size, before.size, '没东西可写就不写盘（体积不变）');
    assert.equal(after.mtimeMs, before.mtimeMs, '没东西可写就不写盘（mtime 不变）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
