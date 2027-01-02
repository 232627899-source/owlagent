import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { MediaStore } from '../../src/media/store.js';

async function setup(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'owl-model-check-'));
  const old = process.env.OWLAGENT_FILES_ROOT;
  process.env.OWLAGENT_FILES_ROOT = root;
  t.after(async () => {
    if (old === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = old;
    await fs.rm(root, { recursive: true, force: true });
  });
  return new MediaStore(root);
}

test('原始文件按账号交付，重复回执只返回同一个地址，内容冲突不覆盖', async t => {
  const media = await setup(t);
  const body = Buffer.from('model blob');
  const run = async (payload: Buffer) => {
    const transfer = await media.createModelTransfer('owner/default');
    try {
      await fs.writeFile(transfer.file, payload, { flag: 'wx' });
      return await transfer.publish(payload.length, 'glb', 'model/gltf-binary', '测试模型.glb', 'threed:k1');
    } finally {
      await transfer.close();
      await assert.rejects(fs.stat(transfer.file));
    }
  };
  const url = await run(body);
  assert.equal(await run(body), url);
  await assert.rejects(run(Buffer.from('other blob')), /拒绝覆盖/);
  const saved = media.resolveOwnedUrl('owner/default', url);
  assert.ok(saved);
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(saved)) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), body);
  assert.ok(!media.resolveOwnedUrl('other/default', url));
});

test('三维模型缺字节、空文件和其他文件的硬链接不能交付', async t => {
  const media = await setup(t);
  const staged = await media.createModelTransfer('test');
  const commit = (bytes: number) => staged.publish(bytes, 'glb', 'model/gltf-binary', '测试.glb', 'threed:k2');
  try {
    await fs.writeFile(staged.file, '');
    await assert.rejects(commit(0), /不完整/);
    await fs.writeFile(staged.file, 'abc');
    await assert.rejects(commit(8), /不完整/);
    await fs.link(staged.file, staged.file + '.copy');
    await assert.rejects(commit(3), /不完整/);
  } finally {
    await staged.close();
  }
});
