/**
 * 账号改名前要把后台长任务也问一遍（2026-12-23）：跑着的任务一直按开跑时的用户名写进度和结果，这时改名，后面的都写不进新名下，
 * 任务就一直停在「进行中」。原先只拦对话。这里用假子进程真起四种整理任务，再加视频成片和定时任务：在跑的点得出名字，
 * 别人的不算，停掉了就放行，库里写着「进行中」、引擎早没了的也不拦。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { ChatlogTaskManager } from '../../src/chatlog/executor.js';
import { ChatlogTaskStore } from '../../src/chatlog/store.js';
import { runningTasksReason } from '../../src/core/task-store.js';
import { Vault } from '../../src/core/vault.js';
import { JobScheduler } from '../../src/jobs/scheduler.js';
import { KbCompileTaskManager } from '../../src/kbcompile/executor.js';
import { KbCompileTaskStore } from '../../src/kbcompile/store.js';
import { KbTaskManager } from '../../src/kbtask/executor.js';
import { KbTaskStore } from '../../src/kbtask/store.js';
import { MaterialsTaskManager } from '../../src/materials/executor.js';
import { MaterialsTaskStore } from '../../src/materials/store.js';
import { ModelStore } from '../../src/models/store.js';
import { ExecutionAttemptStore } from '../../src/runtime/execution-attempt.js';
import { StudioJobsManager, StudioJobsStore } from '../../src/studio/jobs.js';

let fakePid = 2_000_400_000; // 真机上不可能有的进程号

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly pid = ++fakePid;
  constructor() { super(); this.stdin.resume(); }
  kill(): boolean { return true; }
}

function tempRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rename-busy-'));
  const realSpawn = cp.spawn;
  Reflect.set(cp, 'spawn', () => new FakeChild());
  syncBuiltinESMExports();
  t.after(() => {
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('四种整理任务：在跑的都点得出名字；别人名下的不算；停掉了就放行；引擎早没了的不拦', (t) => {
  const root = tempRoot(t);
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('u', { type: 'openai-compatible', name: 'M', baseURL: 'https://api.deepseek.com/v1', models: ['m'], apiKey: 'K' });
  const none = undefined as never;
  const kbStore = new KbTaskStore(root);
  const kbTask = new KbTaskManager(kbStore, models, none, none, root);
  const kbCompile = new KbCompileTaskManager(new KbCompileTaskStore(root), none, models, none, none, root);
  const materials = new MaterialsTaskManager(new MaterialsTaskStore(root), models);
  const chatlog = new ChatlogTaskManager(new ChatlogTaskStore(root), none, none, none, root, models);
  const families = [['文件夹整理', kbTask], ['汇编', kbCompile], ['微信资料', materials], ['聊天记录', chatlog]] as const;
  assert.equal(runningTasksReason('u', families), undefined, '什么都没跑');

  const stops: Array<() => unknown> = [];
  const folder = kbTask.start('u', 'u', { folder: root, kbTitle: '资料' });
  assert.ok(folder);
  stops.push(() => kbTask.cancel('u', folder.id));
  const book = kbCompile.start('u', 'u', 'u', { dir: path.join(root, '资料') });
  assert.ok(book);
  stops.push(() => kbCompile.cancel('u', book.id));
  const files = materials.start('u', 'u', { dest: path.join(root, '资料') });
  assert.ok(files);
  stops.push(() => materials.cancel('u', files.id));
  const talk = chatlog.start('u', 'u', 'u', { platform: 'wechat', baseTitle: '档案' });
  assert.ok(talk);
  stops.push(() => chatlog.cancel('u', talk.id));

  // 换新版前要知道一共有几个在跑，不分是谁的
  const counts = (): number[] => families.map(([, m]) => m.runningCount());
  assert.deepEqual(counts(), [1, 1, 1, 1]);

  const why = String(runningTasksReason('u', families));
  for (const [name] of families) assert.ok(why.includes(`「${name}」`), `${name} 在跑却没拦：${why}`);
  assert.equal(runningTasksReason('别人', families), undefined);

  for (const [i, stop] of stops.entries()) {
    stop();
    const left = String(runningTasksReason('u', families) ?? '');
    assert.deepEqual(families.map(([name]) => left.includes(`「${name}」`)), families.map((_, k) => k > i), '停掉哪个就不再拦哪个');
    assert.deepEqual(counts(), families.map((_, k) => (k > i ? 1 : 0)), '停掉哪个就不再数哪个');
  }
  kbStore.patch('u', folder.id, { status: 'running' });
  assert.equal(runningTasksReason('u', families), undefined, '引擎早没了、状态没人改的，不能把改名一直拦住');
});

test('视频成片、定时任务正在执行时也算在跑，做完就放行', async (t) => {
  const root = tempRoot(t);
  const mine = (id: string) => ({ list: (u: string) => (u === 'u' ? [{ id }] : []) }) as never;
  const studio = new StudioJobsManager(new StudioJobsStore(root), { resolveRole: () => null } as never, undefined as never);
  assert.equal(studio.hasRunningOf('u'), false);
  const film = studio.startTextVideo('u', 'w', 'p', { text: '交接说明' });
  assert.ok('id' in film);
  assert.deepEqual([studio.hasRunningOf('u'), studio.hasRunningOf('别人'), studio.runningCount()], [true, false, 1]);
  studio.cancel('u', film.id, 'w');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(studio.get('u', film.id, 'w')?.status, 'cancelled');
  assert.equal(studio.hasRunningOf('u'), false);

  const attempts = new ExecutionAttemptStore(root);
  const scheduler = new JobScheduler(mine('j1'), async () => ({}), attempts);
  assert.equal(scheduler.hasRunningOf('u'), false);
  const lease = attempts.claim('j1', 'u', '2026-12-23T08:00');
  assert.deepEqual([scheduler.hasRunningOf('u'), scheduler.hasRunningOf('别人')], [true, false]);
  attempts.finish(lease.attemptId, { summary: '好了' });
  assert.equal(scheduler.hasRunningOf('u'), false);
});
