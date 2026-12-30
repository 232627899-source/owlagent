import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MediaTaskScanner } from '../../src/media/task-scanner.js';
import { MediaTaskStore, type MediaTask } from '../../src/media/task-store.js';
import { MediaStore } from '../../src/media/store.js';
import { ConversationStore } from '../../src/chat/conversations.js';
import { ScheduledInbox } from '../../src/chat/scheduled-inbox.js';

import express from 'express';
import { once } from 'node:events';
import { createMediaGuard } from '../../src/media/guard.js';
import { AuthService } from '../../src/auth/service.js';

test('P1-22 后台3D保存、会话和通知逐级失败均保留，重试只有一个文件和一条消息', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-delivery-'));
  const previous = process.env.OWLAGENT_FILES_ROOT;
  delete process.env.OWLAGENT_FILES_ROOT;
  try {
    const store = new MediaTaskStore(root);
    const media = new MediaStore(root);
    const conversations = new ConversationStore(root);
    const inbox = new ScheduledInbox(root);
    conversations.appendMessage('alice', 'conv-a', { role: 'user', content: '做模型', at: 1 }, { createTitle: '模型' });
    const task = store.add({ kind: 'threed', taskId: 'platform-1', model: 'model', format: 'glb', title: '机器人', hasImage: false, convId: 'conv-a', workspaceKey: 'alice', profileDir: 'alice', username: 'alice' })!;
    const originalSave = media.saveFileB64.bind(media);
    let failSave = true;
    let saves = 0;
    Object.assign(media, {
      saveFileB64: (...args: Parameters<MediaStore['saveFileB64']>) => {
        saves += 1;
        if (failSave) {
          failSave = false;
          throw new Error('模拟磁盘写失败');
        }
        return originalSave(...args);
      },
    });
    const originalDurable = conversations.appendMessageDurable.bind(conversations);
    let failConversation = true;
    let durableCalls = 0;
    Object.assign(conversations, {
      appendMessageDurable: (...args: Parameters<ConversationStore['appendMessageDurable']>) => {
        durableCalls += 1;
        if (failConversation) {
          failConversation = false;
          return false;
        }
        return originalDurable(...args);
      },
    });
    let failInbox = true;
    const originalEnqueue = inbox.enqueue.bind(inbox);
    Object.assign(inbox, {
      enqueue: (...args: Parameters<ScheduledInbox['enqueue']>) => {
        if (failInbox) {
          failInbox = false;
          throw new Error('模拟通知写失败');
        }
        return originalEnqueue(...args);
      },
    });
    let polls = 0;
    const bytes = Buffer.from('glTF-real-test-payload');
    const scanner = new MediaTaskScanner({
      store, media, conversations, inbox,
      resolveThreed: () => ({ baseURL: 'https://example.invalid', apiKey: 'not-a-real-key' }),
      poll: async () => {
        polls += 1;
        return { status: 'succeeded', file: { b64: bytes.toString('base64'), ext: 'glb', mime: 'model/gltf-binary' } };
      },
    });
    await scanner.tick();
    assert.equal(store.all().length, 1, '保存失败必须留账');
    assert.equal(store.all()[0].deliveryStage, 'saving');
    assert.equal(store.all()[0].lastError, '产物保存或会话交付未完成：模拟磁盘写失败');
    await scanner.tick();
    assert.equal(store.all()[0].deliveryStage, 'conversation');
    assert.equal(store.all()[0].lastError, '产物保存或会话交付未完成：会话写盘后回读未确认');
    assert.ok(store.all()[0].deliveryUrl, '会话失败时已保存文件地址必须保留');
    assert.equal(conversations.list('alice')[0].messages.filter((m) => m.jobId?.startsWith('threed-')).length, 0);
    await scanner.tick();
    assert.equal(store.all()[0].deliveryStage, 'notifying', '通知失败后留在通知阶段');
    assert.equal(store.all()[0].lastError, '会话已保存，实时通知待重试：模拟通知写失败');
    assert.equal(store.all().length, 1, '通知失败不能清账');
    await scanner.tick();
    assert.equal(store.all().length, 0, '完整交付后才清账');
    assert.equal(polls, 2, '文件已保存后，重试写会话和通知都不再查询平台');
    assert.equal(saves, 2, '文件写失败重试一次；后续复用已保存文件');
    assert.equal(durableCalls, 2, '会话失败重试一次；通知重试不重复写会话');
    const messages = conversations.list('alice')[0].messages.filter((m) => m.jobId === `threed-success-${task.id}`);
    assert.equal(messages.length, 1, '整个恢复过程只产生一条交付消息');
    const url = messages[0].docs?.[0].url;
    assert.ok(url);
    assert.equal(fs.readFileSync(media.resolveUrlToPath(url!)!, 'utf8'), bytes.toString('utf8'), '最终文件字节不变');
    const fileDir = path.dirname(media.resolveUrlToPath(url!)!);
    assert.equal(fs.readdirSync(fileDir).filter((name) => name.endsWith('.glb')).length, 1, '最终只有一个模型文件');
    assert.equal(inbox.takeAll('alice').length, 1, '实时通知恰好一条');
    assert.equal(originalSave('alice', bytes.toString('base64'), 'glb', 'model/gltf-binary', '机器人.glb', undefined, `threed:${task.id}`), url, '媒体幂等键复用原地址');
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-22 媒体幂等键不能覆盖不同字节，台账阶段重启后仍在', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-idempotency-'));
  const previous = process.env.OWLAGENT_FILES_ROOT;
  delete process.env.OWLAGENT_FILES_ROOT;
  try {
    const media = new MediaStore(root);
    const url = media.saveFileB64('alice', Buffer.from('one').toString('base64'), 'glb', 'model/gltf-binary', 'one.glb', undefined, 'same-task');
    assert.equal(media.saveFileB64('alice', Buffer.from('one').toString('base64'), 'glb', 'model/gltf-binary', 'one.glb', undefined, 'same-task'), url);
    assert.throws(() => media.saveFileB64('alice', Buffer.from('two').toString('base64'), 'glb', 'model/gltf-binary', 'two.glb', undefined, 'same-task'), /不同文件/);
    const store = new MediaTaskStore(root);
    const task: MediaTask | null = store.add({ kind: 'threed', taskId: 'platform-2', model: 'model', format: 'glb', title: '模型', hasImage: false, convId: 'conv-a', workspaceKey: 'alice', profileDir: 'alice', username: 'alice' });
    store.update(task!.id, { deliveryStage: 'saved', deliveryUrl: url, deliveryAt: 123 });
    assert.deepEqual(new MediaTaskStore(root).all()[0].deliveryStage, 'saved');
    assert.equal(new MediaTaskStore(root).all()[0].deliveryUrl, url);
    assert.equal(new MediaTaskStore(root).all()[0].deliveryAt, 123);
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('三维查询按工作区轮转。一个慢下载不挡其他用户，重复事件和跨轮扫描只取一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-queue-'));
  try {
    const store = new MediaTaskStore(root);
    const add = (owner: string, id = 'same') => store.add({
      kind: 'threed', model: 'model', format: 'glb', title: '搬运车', taskId: id, hasImage: false,
      wheelRig: true, convId: 'shared-conv-id', workspaceKey: owner, profileDir: owner, username: owner,
    })!;
    const first = add('slow');
    assert.equal(add('slow').id, first.id);
    add('slow', 'next');
    for (let i = 0; i < 11; i++) add('user-' + i);
    assert.equal(store.all().length, 13);
    const media = new MediaStore(root);
    const conversations = new ConversationStore(root);
    const inbox = new ScheduledInbox(root);
    let release!: () => void;
    const block = new Promise<void>(ok => { release = ok; });
    let finish!: () => void;
    const others = new Promise<void>(ok => { finish = ok; });
    // 等待文件写入、会话和通知均落地，而非只等服务商返回结果。
    const remove = store.remove.bind(store);
    store.remove = id => {
      remove(id);
      if (store.all().length === 2) setImmediate(finish);
    };
    function glb(owner: string) {
      const json = JSON.stringify({ asset: { version: '2.0', generator: owner } });
      const body = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
      const header = Buffer.alloc(20);
      header.write('glTF');
      header.writeUInt32LE(2, 4);
      header.writeUInt32LE(20 + body.length, 8);
      header.writeUInt32LE(body.length, 12);
      header.write('JSON', 16);
      return Buffer.concat([header, body]);
    }
    const seen = new Set<string>(), active = new Set<string>();
    let peak = 0;
    const scanner = new MediaTaskScanner({
      store, media, conversations, inbox,
      resolveThreed: owner => ({ baseURL: 'https://example.invalid', apiKey: owner }),
      poll: async (task, conn) => {
        assert.equal(task.workspaceKey, conn.apiKey);
        assert.ok(!active.has(task.workspaceKey));
        assert.ok(!seen.has(task.id));
        active.add(task.workspaceKey);
        seen.add(task.id);
        peak = Math.max(peak, active.size);
        if (task.id === first.id) await block;
        active.delete(task.workspaceKey);
        return { status: 'succeeded', file: {
          b64: glb(task.workspaceKey).toString('base64'), wheelResult: 'fitted',
        } };
      },
    });
    const slow = scanner.tick();
    const overlap = scanner.tick();
    try {
      const timeout = AbortSignal.timeout(15_000);
      await Promise.race([others, slow.then(() => assert.fail('首个任务仍在等待')),
        once(timeout, 'abort').then(() => assert.fail('其他账号未在时限内收到模型'))]);
      await overlap;
      assert.ok(peak >= 2 && peak <= 3);
      add('late');
      await scanner.tick();
      assert.equal(store.all().length, 2, '慢用户有两项待处理，其余用户已送达');
    } finally {
      release();
    }
    await slow;
    assert.equal(store.all().length, 0);
    assert.equal(seen.size, 14);
    const app = express();
    const auth = new AuthService(root, { publicMode: true });
    app.use((req, res, next) => {
      const owner = req.get('x-test-owner');
      res.locals.auth = { username: owner, profileDir: owner, role: 'user' };
      next();
    });
    app.use('/api/media', createMediaGuard(auth, media), express.static(media.directory));
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = 'http://127.0.0.1:' + address.port;
      for (const owner of ['late', 'slow', ...Array.from({ length: 11 }, (_, i) => 'user-' + i)]) {
        const messages = conversations.list(owner)[0].messages;
        assert.equal(messages.length, owner === 'slow' ? 2 : 1);
        assert.equal(inbox.takeAll(owner).length, messages.length);
        const doc = messages[0].docs![0];
        assert.match(messages[0].content, /独立转动/);
        const mine = await fetch(origin + doc.url, { headers: { 'x-test-owner': owner } });
        assert.equal(mine.status, 200);
        assert.deepEqual(Buffer.from(await mine.arrayBuffer()), glb(owner));
        const folder = conversations.workspacePath('shared-conv-id', owner)!;
        const copies = fs.readdirSync(folder).sort();
        assert.equal(copies.length, messages.length);
        for (const message of messages) {
          const key = /模型-[a-f0-9]{12}\.glb/.exec(message.content)?.[0];
          assert.ok(key && copies.includes(key));
          const local = fs.statSync(path.join(folder, key));
          assert.equal(local.size, glb(owner).length);
          assert.equal(local.nlink, 1);
        }
        const other = await fetch(origin + doc.url, { headers: { 'x-test-owner': 'another' } });
        assert.equal(other.status, 403);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(ok => server.close(() => ok()));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('满队列保留其他同事的任务、已经保存的文件和轮数组装参数，重启后仍有背压', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-media-full-'));
  try {
    const store = new MediaTaskStore(root);
    const add = (name: string, taskId: string) => store.add({
      kind: 'threed', taskId, model: 'agv', format: 'glb', title: '车体', hasImage: false,
      wheelRig: true, wheelCount: 4, username: name, workspaceKey: name, profileDir: name, convId: 'same',
    })!;
    const first = add('bob', '0');
    const saved = add('alice', '0');
    store.update(saved.id, { deliveryStage: 'notifying', wheelResult: 'converted' });
    for (let i=1; i<=198; i++) add('alice', String(i));
    assert.ok(store.isFull());
    assert.equal(add('bob','0').id, first.id);
    add('alice','199');
    const restarted = new MediaTaskStore(root);
    assert.ok(restarted.isFull());
    const remaining = restarted.all();
    assert.equal(remaining.length, 200);
    assert.equal(remaining.find(t => t.id === saved.id)?.wheelResult, 'converted');
    assert.equal(remaining.find(t => t.id === first.id)?.wheelCount, 4);
    assert.equal(remaining.some(t => t.taskId === '1'), false);
    restarted.remove(saved.id);
    const restored = new MediaTaskStore(root);
    assert.equal(restored.isFull(), true, '挪入等候区的已付费任务应自动补入');
    assert.equal(restored.all().filter(t => t.taskId === '1').length, 1);
    restored.remove(first.id);
    assert.equal(restored.isFull(), false);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
