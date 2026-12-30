import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MediaStore } from '../../src/media/store.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-publish-'));
  const before = process.env.OWLAGENT_FILES_ROOT;
  delete process.env.OWLAGENT_FILES_ROOT;
  const media = new MediaStore(root);
  if (before !== undefined) process.env.OWLAGENT_FILES_ROOT = before;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('硬链接不可用'), { code: 'EPERM' }); });
  const save = (text: string, key?: string) =>
    media.saveFileB64('user', Buffer.from(text).toString('base64'), 'txt', 'text/plain', undefined, undefined, key);
  return { root, media, save };
}

test('不支持硬链接时，路径和内存输入各保留一份独立成品，缓存无重复副本', t => {
  const { root, media, save } = setup(t);
  const src = path.join(root, 'sample.txt');
  fs.writeFileSync(src, 'abc');
  const a = media.resolveUrlToPath(save('abc'))!;
  const b = media.resolveUrlToPath(media.saveFileFromPath('user', src, 'txt', 'text/plain'))!;
  assert.notEqual(a, b);
  assert.equal(fs.statSync(a).size, 3);
  fs.unlinkSync(a);
  assert.equal(fs.statSync(b).size, 3);
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(b), '.content')), []);
});

test('幂等冲突拒绝覆盖，失败落盘不会留下占位文件或临时文件', t => {
  const { media, save } = setup(t);
  const url = save('first', 'task-a');
  assert.equal(save('first', 'task-a'), url);
  assert.throws(() => save('different', 'task-a'), /拒绝覆盖/);
  const dest = media.resolveUrlToPath(url)!;
  const dir = path.dirname(dest);
  const initial = fs.readdirSync(dir);
  t.mock.method(fs, 'renameSync', () => { throw new Error('写入中断'); });
  assert.throws(() => save('other'), /写入中断/);
  assert.deepEqual(fs.readdirSync(dir), initial);
  assert.equal(fs.statSync(dest).size, 5);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.content')), []);
});
