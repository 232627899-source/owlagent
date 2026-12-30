import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import express from 'express';
import { MediaStore } from '../../src/media/store.js';
import { MediaStorageError } from '../../src/media/storage.js';

async function download(root: string, url: string) {
  const app = express();
  app.use('/api/media', express.static(root));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const res = await fetch('http://127.0.0.1:' + address.port + url);
    assert.equal(res.status, 200);
    return await res.text();
  } finally {
    server.close();
  }
}

function sandbox(t: test.TestContext) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-volume-'));
  const root = path.join(app, 'files');
  const target = path.join(app, '挂载 盘');
  const prior = process.env.OWLAGENT_FILES_ROOT;
  delete process.env.OWLAGENT_FILES_ROOT;
  t.after(() => {
    if (prior !== undefined) process.env.OWLAGENT_FILES_ROOT = prior;
    else delete process.env.OWLAGENT_FILES_ROOT;
    // 仅删除测试自身建立的符号链接，随后移除受控临时目录。
    if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(root);
    fs.rmSync(app, { recursive: true, force: true });
  });
  return { app, root, target };
}

test('附件目录指向已清空的盘时仍可启动，不重定向写入，接回后立即可用', async t => {
  const { app, root, target } = sandbox(t);
  fs.mkdirSync(target);
  fs.symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir');
  fs.rmdirSync(target);
  const store = new MediaStore(app);
  assert.equal(store.directory, root);
  assert.equal(store.storage.available(), false);
  const unavailable = (e: unknown) => {
    assert.ok(e instanceof MediaStorageError);
    assert.equal(e.code, 'MEDIA_STORAGE_UNAVAILABLE');
    assert.ok(!e.message.includes(app));
    return true;
  };
  assert.throws(() => store.saveFileB64('alice', 'YWJj', 'txt'), unavailable);
  assert.throws(() => store.scratchDir('alice'), unavailable);
  assert.throws(() => store.recordingsDir('alice'), unavailable);
  assert.throws(() => store.transcriptCacheDir('alice', 'abc'), unavailable);
  await assert.rejects(store.saveStream('alice', Readable.from(['data'])), unavailable);
  assert.equal(fs.lstatSync(root).isSymbolicLink(), true);
  assert.equal(fs.existsSync(target), false);
  assert.equal(store.purgeStaleScratch(), 0);
  assert.deepEqual(store.sweepOrphanContent(), { files: 0, bytes: 0 });
  fs.mkdirSync(target);
  const { url, diskPath } = await store.saveStream('alice', Readable.from(['data']), { name: 'a.txt' });
  assert.equal(store.storage.available(), true);
  assert.ok(fs.realpathSync(diskPath).startsWith(fs.realpathSync(target) + path.sep));
  assert.equal(await download(root, url), 'data');
  assert.equal(store.resolveOwnedUrl('alice', url), diskPath);
  assert.equal(store.resolveOwnedUrl('bob', url), null);
  fs.unlinkSync(root); // 移除测试链接，原文件仍在临时目标里。
  assert.throws(() => store.saveFileB64('alice', 'YWJj', 'txt'), unavailable);
  assert.equal(fs.existsSync(root), false, '不能在链接位置另建文件夹导致附件分散');
  assert.equal(store.deleteByUrl('alice', url).ok, false);
  fs.symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await download(root, url), 'data');
  assert.equal(store.storage.writeError(new Error('bad input')) instanceof MediaStorageError, false);
  const conflict = store.storage.writeError(Object.assign(new Error(diskPath), { code: 'ENOSPC' }));
  assert.ok(conflict instanceof MediaStorageError);
  assert.match(conflict.message, /空间不足/);
  assert.ok(!conflict.message.includes(app));
});

test('配置的外部存储为普通文件时保护原件，不回退到默认目录', async t => {
  const { app, root, target } = sandbox(t);
  process.env.OWLAGENT_FILES_ROOT = target;
  fs.writeFileSync(target, 'keep');
  const store = new MediaStore(app);
  assert.equal(store.storage.available(), false);
  assert.throws(() => store.saveFileB64('alice', 'YWJj', 'txt'), MediaStorageError);
  assert.equal(fs.existsSync(root), false);
  assert.equal(await download(app, '/api/media/' + encodeURIComponent(path.basename(target))), 'keep');
});

test('第一次启动创建目录，单个用户目录异常不影响他人保存', async t => {
  const { app, root } = sandbox(t);
  const store = new MediaStore(app);
  assert.ok(fs.statSync(root).isDirectory());
  fs.writeFileSync(path.join(root, store.userSeg('alice')), 'keep');
  assert.throws(() => store.saveFileB64('alice', 'YWJj', 'txt'), MediaStorageError);
  assert.equal(store.storage.available(), true);
  const url = store.saveFileB64('bob', 'YWJj', 'txt');
  assert.ok(store.resolveOwnedUrl('bob', url));
  assert.equal(await download(root, url), 'abc');
});

test('按本次选中的附件交付，已删除或跨账号的文件不会换成别的附件', async t => {
  const { sendProductsToWechat, resolveConvertSource, isPureSendToWechat } = await import('../../src/chat/routes.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const media = new MediaStore(dir);
  const access = { username: 'alice', profileDir: 'alice', role: 'user' as const, publicMode: true };
  const put = (user: string, text: string) =>
    media.saveFileB64(user, Buffer.from(text).toString('base64'), 'pptx', undefined, '交接方案');
  const first = { url: put('alice', 'first'), name: '交接方案.pptx' };
  const other = { url: put('bob', 'other'), name: '交接方案.pptx' };
  const last = { url: put('alice', 'last'), name: '交接方案.pptx' };
  const sent: string[] = [];
  const local = { sendProductToWechat: async (account: string, _kind: string, buf: Buffer, name: string) => {
    sent.push([account, name, buf.toString()].join('/'));
    return { ok: true };
  } };
  const send = (...targets: typeof first[]) => sendProductsToWechat('r:alice-role', media, local, targets, access);
  assert.equal(isPureSendToWechat('把视频内容详细分析报告.docx发我微信', [{ name: '视频内容详细分析报告.docx' }]), true);
  assert.equal(isPureSendToWechat('把年度总结报告发我微信', [{ name: '年度总结报告.docx' }]), true);
  assert.equal(isPureSendToWechat('修改交接方案.pptx再发到微信', [first]), false);
  assert.equal(isPureSendToWechat('生成《交接方案.pptx》再发到微信', [first]), false);
  assert.equal(isPureSendToWechat('把PPT转成PDF发我微信', [first]), false);
  assert.equal(resolveConvertSource(media, [first], access)!.diskPath, media.resolveOwnedUrl('alice', first.url));
  assert.equal(await download(media.directory, first.url), 'first');
  assert.equal(resolveConvertSource(media, [other], access), null);
  assert.equal(resolveConvertSource(media, [], access), null);
  await send();
  await send(other);
  await send(first, other);
  assert.deepEqual(sent, []);
  await send(first, first);
  assert.deepEqual(sent, ['r:alice-role/交接方案.pptx/first']);
  assert.ok(media.deleteByUrl('alice', first.url).deleted);
  assert.equal(resolveConvertSource(media, [first], access), null);
  await send(first);
  await send(last, first);
  assert.equal(sent.length, 1, '目标缺失时没有发送残余文件和其他对话的同名文件');
  await send(last);
  assert.equal(sent.at(-1), 'r:alice-role/交接方案.pptx/last');
});
