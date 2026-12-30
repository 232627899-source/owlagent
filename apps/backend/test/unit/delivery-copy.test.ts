import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipDirectoryToChunks, readZipEntries, extractZipEntry } from '../../src/core/zip.js';
import { saveDeliveryCopy, saveDeliveryCopySync } from '../../src/chat/delivery.js';

test('同名第 100 次保存不覆盖前一版，异步和同步写入都使用独占创建', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-local-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const dest = { dir, scope: 'desktop' as const };
  for (let i = 1; i < 100; i++) {
    fs.writeFileSync(path.join(dir, i === 1 ? '报告.pptx' : '报告 (' + i + ').pptx'), '原文件' + i);
  }
  const file = saveDeliveryCopySync(dest, '报告.PPTX', 'pptx', Buffer.from('新增内容'));
  assert.equal(file, path.join(dir, '报告 (100).pptx'));
  const saved = await saveDeliveryCopy(dest, '报告', 'pptx', file);
  assert.equal(saved, path.join(dir, '报告 (101).pptx'));
  const parallel = await Promise.all(Array.from({ length: 24 }, (_, i) =>
    saveDeliveryCopy(dest, '同名.docx', 'docx', Buffer.from(String(i)))));
  assert.equal(new Set(parallel).size, 24);
  // 按生产备份流程打包、解压，逐一核对每个文件名和内容，包含旧文件、异步复制与并发写入的全部结果。
  const chunks: Buffer[] = [];
  const packed = await zipDirectoryToChunks(dir, chunk => { chunks.push(Buffer.from(chunk)); });
  const archive = Buffer.concat(chunks);
  const copies = new Map(readZipEntries(archive).map(e => [e.name, extractZipEntry(archive, e).toString('utf8')]));
  assert.equal(packed.fileCount, 125);
  assert.equal(copies.size, 125);
  for (let i = 1; i < 100; i++) assert.equal(copies.get(i === 1 ? '报告.pptx' : '报告 (' + i + ').pptx'), '原文件' + i);
  assert.equal(copies.get(path.basename(file)), '新增内容');
  assert.equal(copies.get(path.basename(saved)), '新增内容');
  parallel.forEach((p, i) => {
    assert.ok(p);
    assert.equal(copies.get(path.basename(p)), String(i));
  });
  assert.equal(await saveDeliveryCopy({ dir, scope: 'folder' }, '../跨目录.mp4', 'mp4', file), undefined);
  assert.equal(fs.readdirSync(dir).filter(s => s.endsWith('.mp4')).length, 1);
  await assert.rejects(saveDeliveryCopy(dest, '丢失', 'docx', path.join(dir, 'missing')), { code: 'ENOENT' });
});
