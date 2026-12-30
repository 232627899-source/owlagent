import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationStore } from '../../src/chat/conversations.js';
import { CleanupSafetyError, CleanupStore } from '../../src/cleanup/store.js';

function makeOldFile(root: string, name: string): string {
  const file = path.join(root, 'files', 'alice', 'images', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, name);
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
  return file;
}

test('会话分片缺 messages 时常规读取可降级，真实清理链在首次删除前 fail closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanup-missing-messages-'));
  try {
    const conversations = new ConversationStore(root);
    conversations.upsert('alice', {
      id: 'c1', title: '缺字段', updatedAt: 1,
      messages: [{ role: 'user', content: '保留图片', images: ['/api/media/alice/images/keep.png'] }],
    });
    conversations.flushNow();
    const shard = path.join(root, 'conversations', 'alice', 'c1.json');
    const damaged = JSON.parse(fs.readFileSync(shard, 'utf8')) as Record<string, unknown>;
    delete damaged.messages;
    fs.writeFileSync(shard, JSON.stringify(damaged));

    const loose = new ConversationStore(root);
    assert.deepEqual(loose.getOne('alice', 'c1')?.messages, []);
    assert.throws(() => loose.allMediaUrlsForCleanup(), /会话消息.*不是数组/);

    const referenced = makeOldFile(root, 'keep.png');
    const unreferenced = makeOldFile(root, 'orphan.png');
    const cleanup = new CleanupStore(path.join(root, 'files'), {
      refUrls: () => loose.allMediaUrlsForCleanup(),
    });
    assert.throws(() => cleanup.clean({ olderThanDays: 1, dryRun: false }), CleanupSafetyError);
    assert.equal(fs.existsSync(referenced), true, '引用文件不得在快照不完整时删除');
    assert.equal(fs.existsSync(unreferenced), true, '任何候选都不得先于完整引用快照删除');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('合法空 messages 与正常引用可完成真实清理，只删无引用文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanup-empty-messages-'));
  try {
    const conversations = new ConversationStore(root);
    conversations.upsert('alice', { id: 'empty', title: '空会话', updatedAt: 1, messages: [] });
    conversations.upsert('alice', {
      id: 'referenced', title: '有引用', updatedAt: 2,
      messages: [{ role: 'user', content: '图片', images: ['/api/media/alice/images/keep.png'] }],
    });
    conversations.flushNow();
    assert.deepEqual(conversations.allMediaUrlsForCleanup(), ['/api/media/alice/images/keep.png']);

    const referenced = makeOldFile(root, 'keep.png');
    const unreferenced = makeOldFile(root, 'orphan.png');
    const cleanup = new CleanupStore(path.join(root, 'files'), {
      refUrls: () => conversations.allMediaUrlsForCleanup(),
    });
    const result = cleanup.clean({ olderThanDays: 1, dryRun: false });
    assert.equal(result.deletedCount, 1);
    assert.equal(fs.existsSync(referenced), true);
    assert.equal(fs.existsSync(unreferenced), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('后台预览在线程中核对会话引用，删除前重新检查新增引用，分片损坏时不删文件', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanup-snapshot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const conversations = new ConversationStore(root);
  const file = makeOldFile(root, 'keep.png');
  const late = makeOldFile(root, 'late.png');
  const other = makeOldFile(root, 'channel.png');
  const orphan = makeOldFile(root, 'extra.png');
  const post = (id: string, name: string) => conversations.upsert('alice', {
    id, title: id, updatedAt: 500, messages: [{ role: 'user', content: '收货', images: ['/api/media/alice/images/' + name] }],
  });
  post('shipping', 'keep.png');
  conversations.flushNow();
  const shard = path.join(root, 'conversations', 'alice', 'shipping.json');
  const cleanup = new CleanupStore(path.join(root, 'files'), {
    refUrls: defer => ['/api/media/alice/images/channel.png', ...conversations.allMediaUrlsForCleanup(defer)],
  });
  const spy = t.mock.method(fs, 'readFileSync');
  const scan = await cleanup.scanOffThread(1, ['alice']);
  assert.equal(spy.mock.calls.filter(c => c.arguments[0] === shard).length, 0);
  spy.mock.restore();
  assert.equal(scan.referenceCheck, 'on');
  assert.equal(scan.referenced.count, 2);
  assert.equal(scan.expiredCount, 2);
  assert.ok([file, late, other, orphan].every(f => fs.existsSync(f)));
  post('added', 'late.png');
  const done = cleanup.clean({ olderThanDays: 1, dryRun: false });
  assert.equal(done.deletedCount, 1);
  assert.equal(fs.existsSync(orphan), false);
  assert.ok([file, late, other].every(f => fs.existsSync(f)));
  const finalCandidate = makeOldFile(root, 'other.png');
  fs.writeFileSync(shard, '{bad');
  await assert.rejects(cleanup.scanOffThread(1, ['alice']), /会话分片不可完整读取/);
  assert.throws(() => cleanup.clean({ olderThanDays: 1, dryRun: false }), CleanupSafetyError);
  assert.ok([file, late, other, finalCandidate, shard].every(f => fs.existsSync(f)));
});
