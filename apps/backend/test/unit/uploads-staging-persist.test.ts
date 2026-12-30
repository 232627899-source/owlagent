// stability-22（2026-09-12 审查发现）：uploads 暂存区用量计数纯内存——后端重启后「暂存区报不存在 / 配额从零重计」。
// 修复：每次写完同步进 meta.json；内存读不到时读 meta，再没有就扫盘重建。重启即新家——账不能丢。
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { UploadStagingStore } from '../../src/uploads/staging.js';

test('stability-22：写 2 个文件 → 模拟重启（新 store）→ 计数读回正确（meta.json 落盘）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-staging-'));
  try {
    const st1 = new UploadStagingStore(dir);
    const { stagingId } = st1.begin('default');
    const r1 = await st1.writeFile('default', stagingId, 'a.txt', Readable.from([Buffer.from('甲的文件内容')]));
    const r2 = await st1.writeFile('default', stagingId, 'b.txt', Readable.from([Buffer.from('乙更长一点的内容')]));
    const wantBytes = r1.bytes + r2.bytes;
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'uploads-staging', 'default', stagingId, 'meta.json'), 'utf8')) as { files?: number; bytes?: number };
    assert.equal(meta.files, 2, 'meta.json 必须落盘 2 个文件');
    assert.equal(meta.bytes, wantBytes, 'meta.json 字节数与真写一致');

    // 模拟重启：全新 store（内存计数为空）
    const st2 = new UploadStagingStore(dir);
    const s = st2.stats('default', stagingId);
    assert.ok(s, '重启后暂存区统计必须读得回（不再报「不存在或已过期」）');
    assert.equal(s!.files, 2, '重启后文件数对得上');
    assert.equal(s!.bytes, wantBytes, '重启后字节数对得上（配额累计跨重启生效）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stability-22：meta.json 没了也能扫盘重建（兜底层）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-staging-'));
  try {
    const st1 = new UploadStagingStore(dir);
    const { stagingId } = st1.begin('default');
    await st1.writeFile('default', stagingId, 'x.txt', Readable.from([Buffer.from('一些内容')]));
    // 删掉 meta.json（极端：落盘被清）
    fs.rmSync(path.join(dir, 'uploads-staging', 'default', stagingId, 'meta.json'), { force: true });
    const st2 = new UploadStagingStore(dir);
    const s = st2.stats('default', stagingId);
    assert.ok(s, 'meta 没了也要能重建');
    assert.equal(s!.files, 1, '扫盘重建数对得上');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
