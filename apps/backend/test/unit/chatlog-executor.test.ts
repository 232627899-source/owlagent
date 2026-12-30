import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { ChatlogTaskManager } from '../../src/chatlog/executor.js';
import { ChatlogTaskStore, type ChatlogTask } from '../../src/chatlog/store.js';
import { MediaStore } from '../../src/media/store.js';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;

  constructor() {
    super();
    this.stdin.resume();
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

interface Harness {
  mgr: ChatlogTaskManager;
  store: ChatlogTaskStore;
  child: FakeChild;
  task: ChatlogTask;
  root: string;
  archive?: fs.WriteStream;
}

async function withHarness(
  options: { save?: MediaStore['saveFileB64']; archive?: (root: string) => fs.WriteStream },
  run: (harness: Harness) => void | Promise<void>,
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-chatlog-executor-'));
  const store = new ChatlogTaskStore(root);
  const media = new MediaStore(root);
  Reflect.set(media, 'saveFileB64', options.save || (() => '/media/chatlog.docx'));
  const mgr = new ChatlogTaskManager(store, media, undefined as never, undefined as never, root, undefined as never);
  const child = new FakeChild();
  const realSpawn = cp.spawn;
  const realCreateWriteStream = fs.createWriteStream;
  const archive = options.archive?.(root);
  Reflect.set(cp, 'spawn', () => child);
  syncBuiltinESMExports();
  if (archive) Reflect.set(fs, 'createWriteStream', () => archive);
  try {
    const task = mgr.start('alice', 'workspace-a', 'profile-a', { platform: 'wechat', baseTitle: '测试聊天档案' });
    assert.ok(task);
    await run({ mgr, store, child, task, root, archive });
  } finally {
    Reflect.set(cp, 'spawn', realSpawn);
    Reflect.set(fs, 'createWriteStream', realCreateWriteStream);
    syncBuiltinESMExports();
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.destroy();
    archive?.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function emit(child: FakeChild, event: Record<string, unknown>): void {
  child.stdout.write(JSON.stringify(event) + '\n');
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('等待 chatlog 任务收尾超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('chatlog 没有 file 事件时，即使引擎声明 done 也必须报零成品错误', async () => {
  await withHarness({}, async ({ store, child, task }) => {
    emit(child, { type: 'chatlog_stats', conversations: 2, messages: 8 });
    emit(child, { type: 'done', files: 3 });
    await waitFor(() => store.get('alice', task.id)?.status === 'error');

    const state = store.get('alice', task.id)!;
    assert.equal(state.status, 'error');
    assert.match(state.error || '', /没有产出.*Word/);
    assert.match(state.error || '', /file 事件/);
    assert.deepEqual(state.files, []);
  });
});

test('chatlog 媒体保存全失败必须报错，部分成功仍保留实际文件和警告', async () => {
  let failedSaves = 0;
  await withHarness({
    save: () => {
      failedSaves += 1;
      throw new Error('测试磁盘不可写');
    },
  }, async ({ store, child, task }) => {
    emit(child, { type: 'file', name: '第一册', ext: 'docx', b64: 'YQ==' });
    emit(child, { type: 'file', name: '第二册', ext: 'docx', b64: 'Yg==' });
    emit(child, { type: 'done' });
    await waitFor(() => store.get('alice', task.id)?.status === 'error');

    const state = store.get('alice', task.id)!;
    assert.equal(failedSaves, 2);
    assert.equal(state.status, 'error');
    assert.match(state.error || '', /2 份 Word.*全部保存失败/);
    assert.match(state.error || '', /测试磁盘不可写/);
    assert.deepEqual(state.files, []);
    assert.equal(state.warnings.length, 2);
    assert.deepEqual(state.warnings, [
      '有一份 Word 没能存下：测试磁盘不可写',
      '有一份 Word 没能存下：测试磁盘不可写',
    ]);
  });

  let saveAttempt = 0;
  const archiveWrites: string[] = [];
  await withHarness({
    save: () => {
      saveAttempt += 1;
      if (saveAttempt === 2) throw new Error('第二册测试保存失败');
      return '/media/first.docx';
    },
    archive: (root) => {
      const stream = fs.createWriteStream(path.join(root, 'archive-success.txt'), { encoding: 'utf8' });
      const write = stream.write.bind(stream);
      Reflect.set(stream, 'write', (chunk: string | Uint8Array, ...args: unknown[]) => {
        archiveWrites.push(chunk.toString());
        return Reflect.apply(write, stream, [chunk, ...args]);
      });
      return stream;
    },
  }, async ({ store, child, task }) => {
    emit(child, { type: 'file', name: '第一册', ext: 'docx', b64: 'YQ==' });
    emit(child, { type: 'file', name: '第二册', ext: 'docx', b64: 'Yg==' });
    emit(child, { type: 'text', content: '部分成功归档正文' });
    emit(child, { type: 'done' });
    await waitFor(() => store.get('alice', task.id)?.status === 'done');

    const state = store.get('alice', task.id)!;
    assert.equal(state.status, 'done');
    assert.deepEqual(state.files, [{ name: '第一册.docx', url: '/media/first.docx' }]);
    assert.match(state.message || '', /出 1 份 Word/);
    assert.equal(state.warnings.length, 1);
    assert.deepEqual(state.warnings, ['有一份 Word 没能存下：第二册测试保存失败']);
    assert.deepEqual(archiveWrites, ['部分成功归档正文\n']);
  });
});

test('chatlog 归档流异步错误幂等收尾，迟到与重复回调不得标 done 或删除后续 runtime', async () => {
  await withHarness({
    archive: (root) => {
      const stream = fs.createWriteStream(path.join(root, 'archive-failure.txt'), { encoding: 'utf8' });
      Reflect.set(stream, '_write', (
        _chunk: unknown,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ) => {
        setImmediate(() => callback(new Error('测试归档异步写盘失败')));
      });
      return stream;
    },
    save: () => '/media/kept.docx',
  }, async ({ mgr, store, child, task, archive }) => {
    assert.ok(archive);
    emit(child, { type: 'file', name: '已保存', ext: 'docx', b64: 'YQ==' });
    emit(child, { type: 'text', content: '归档正文' });
    emit(child, { type: 'done' });
    await waitFor(() => store.get('alice', task.id)?.status === 'error');

    const failed = store.get('alice', task.id)!;
    assert.equal(failed.status, 'error');
    assert.match(failed.error || '', /归档.*测试归档异步写盘失败/);
    assert.deepEqual(failed.files, [{ name: '已保存.docx', url: '/media/kept.docx' }]);

    const runtimes: Map<string, { cancelled: boolean; child?: FakeChild }> = Reflect.get(mgr, 'runtimes');
    assert.equal(runtimes.has(task.id), false);
    const nextRuntime = { cancelled: false };
    runtimes.set(task.id, nextRuntime);

    archive.emit('error', new Error('重复归档错误'));
    emit(child, { type: 'done' });
    child.emit('close', 0, null);
    await new Promise((resolve) => setTimeout(resolve, 350));

    const afterLateCallbacks = store.get('alice', task.id)!;
    assert.equal(afterLateCallbacks.status, 'error');
    assert.match(afterLateCallbacks.error || '', /测试归档异步写盘失败/);
    assert.deepEqual(afterLateCallbacks.files, [{ name: '已保存.docx', url: '/media/kept.docx' }]);
    assert.equal(runtimes.get(task.id), nextRuntime);
    runtimes.delete(task.id);
  });
});

test('整理范围反向时不创建任务，同一时刻可用', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-range-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ChatlogTaskStore(dir);
  const start = (until: number) => store.create('user', 'space', dir, { scope: 'range', since: 2000, until });
  assert.equal(start(1999), null);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(start(2000)?.until, 2000);
});
