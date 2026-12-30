/* 2026-10-18：媒体目录可能是 junction 到另一块盘（真机：<数据根>/files → D:\…），
   而磁盘看护默认只看数据根所在卷——那块盘写满时档位照旧 ok，写文件却开始失败。
   这里钉住「额外目录会被纳入采样」这条接线。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diskSnapshot, setDiskRootsExtra, diskRootsInUse } from '../../src/core/disk-monitor.js';

test('setDiskRootsExtra：额外目录会出现在采样里（同盘按卷去重）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-diskextra-'));
  try {
    setDiskRootsExtra([dir]);
    // ① 看护面里确实多了这一条（同卷会被采样去重，故这里直接看「要采哪些」）
    assert.ok(diskRootsInUse().some((r) => path.resolve(r) === path.resolve(dir)), '额外目录必须进看护面');
    // ② 真采样照常能跑；同卷（本机临时目录都在 C:）按卷去重后只剩一条——这是设计，不是漏采
    const snap = diskSnapshot();
    assert.ok(snap.samples.length >= 1, '至少有一条采样');
  } finally {
    setDiskRootsExtra([]); // 复位，绝不把测试目录留给后面的用例
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
