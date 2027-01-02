import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { KbTaskStore } from '../../src/kbtask/store.js';
import { ModelStore } from '../../src/models/store.js';
import { MediaStore } from '../../src/media/store.js';
import { Vault } from '../../src/core/vault.js';
import { CleanupSafetyError, CleanupStore } from '../../src/cleanup/store.js';
import { ChatlogTaskStore } from '../../src/chatlog/store.js';
import { runTask } from '../../src/core/task-store.js';
import { StudioJobsManager, StudioJobsStore, type StudioJob } from '../../src/studio/jobs.js';
import { fillDisk } from './fixtures/full-disk.js';

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-long-jobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fileVersion(file: string) {
  const { ino, size, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
  return { ino, size, mtimeNs, ctimeNs };
}

function fixture(t: TestContext) {
  const dir = temp(t);
  const file = path.join(dir, 'kbtasks.json');
  const store = new KbTaskStore(dir);
  const input = { folder: dir, kbTitle: '设备交接' };
  const task = store.create('u', 'w', input)!;
  return { file, store, task, dir, input };
}

test('空文件、错误结构和不完整行既不能触发清理，也不能被新任务覆盖', (t) => {
  const { store, file, input } = fixture(t);
  for (const raw of ['', '  ', '{}', '{"users":[]}', '{"users":{"u":[{}]}}', '{"users":{"u":[{"id":"x","username":"v"}]}}']) {
    fs.writeFileSync(file, raw);
    const before = fileVersion(file);
    assert.equal(store.knownIds(), null);
    assert.throws(() => store.create('u', 'w', input));
    assert.deepEqual(fileVersion(file), before);
  }
});

test('任务库短暂消失时保留完成状态与断点，文件恢复后一次补存', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { file, store, task, dir } = fixture(t);
  fs.renameSync(file, file + '.away');
  let cleaned = 0;
  store.patch('u', task.id, { status: 'done', filesProcessed: 30 });
  store.whenSaved(task.id, () => { cleaned++; });
  t.mock.timers.tick(20_000);
  assert.equal(cleaned, 0);
  assert.equal(fs.existsSync(file), false);
  fs.renameSync(file + '.away', file);
  t.mock.timers.tick(10_000);
  assert.equal(cleaned, 1);
  assert.equal(new KbTaskStore(dir).get('u', task.id)?.status, 'done');
});

test('补存只读一次记录，收尾函数报错也不影响其它任务或重复写盘', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { file, store, task, dir } = fixture(t);
  const free = fillDisk(t);
  store.patch('u', task.id, { status: 'done' });
  free();
  let cleaned = 0;
  store.whenSaved(task.id, () => { throw new Error('清理临时文件失败'); });
  store.whenSaved(task.id, () => { cleaned++; });
  const realRead = fs.readFileSync;
  let reads = 0;
  const reader = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file && ++reads > 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realRead(...args);
  });
  t.mock.timers.tick(10_000);
  reader.mock.restore();
  assert.equal(reads, 1);
  assert.equal(cleaned, 1);
  assert.equal(new KbTaskStore(dir).get('u', task.id)?.status, 'done');
});

test('离线补存不能把另一个用户的同号任务一起改掉', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { store, task, file, dir } = fixture(t);
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  original.users.v = [{ ...task, username: 'v', workspaceKey: 'v' }];
  fs.writeFileSync(file, JSON.stringify(original));
  const free = fillDisk(t);
  store.patch('u', task.id, { status: 'done', message: 'u 的进度' });
  free();
  const v = store.get('v', task.id);
  t.mock.timers.tick(10_000);
  assert.equal(v?.status, 'running');
  assert.equal(v?.message, undefined);
  assert.equal(new KbTaskStore(dir).get('v', task.id)?.status, 'running');
  assert.equal(new KbTaskStore(dir).get('u', task.id)?.status, 'done');
});

test('任务入口同步失败也会清掉运行标记并写入可读错误', async (t) => {
  const { store, task } = fixture(t);
  const running = new Set([task.id]);
  runTask(store, running, task, () => { throw new Error('本机工具不可用'); });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(running.size, 0);
  assert.equal(store.get('u', task.id)?.status, 'error');
  assert.match(store.get('u', task.id)?.error || '', /本机工具不可用/);
});

function movie(i: number, username = 'u', workspaceKey = 'w'): StudioJob {
  return { username, workspaceKey, profileDir: 'profile', kind: 'text-video', text: '交接记录',
    id: String(i), status: 'running', updatedAt: i, createdAt: i };
}

test('30 个后台成片都在执行时拒绝第 31 个，已有任务一个不少，其他用户可继续', (t) => {
  const root = temp(t);
  const store = new StudioJobsStore(root);
  const manager = new StudioJobsManager(store, new ModelStore(root, new Vault(root)), new MediaStore(root));
  for (let i = 1; i <= 30; i++) store.add(movie(i));
  const ids = store.list('u').map((j) => j.id);
  const out = manager.startTextVideo('u', 'w', 'profile', { text: '下一条' });
  assert.ok('error' in out && out.error);
  assert.equal(manager.runningCount(), 0);
  assert.deepEqual(store.list('u').map((j) => j.id), ids);
  store.add(movie(32, 'v', 'v'));
  assert.equal(store.list('v').length, 1);
  store.patch('u', '25', { status: 'done' });
  store.patch('u', '12', { status: 'done' });
  store.add(movie(33));
  assert.equal(store.get('u', '12'), undefined);
  assert.ok(store.get('u', '25'));
  assert.ok(store.get('u', '1'));
});

test('成片列表和详情只返回当前工作区，避免显示其他角色的稿件', (t) => {
  const root = temp(t);
  const store = new StudioJobsStore(root);
  const mgr = new StudioJobsManager(store, new ModelStore(root, new Vault(root)), new MediaStore(root));
  store.add(movie(1, 'u', '甲'));
  store.add(movie(2, 'u', '乙'));
  store.add(movie(3, 'v', '甲'));
  assert.deepEqual(mgr.list('u', '甲').map((j) => j.id), ['1']);
  assert.equal(mgr.get('u', '2', '甲'), undefined);
  assert.equal(mgr.get('v', '1', '甲'), undefined);
});

test('工具中断提示在结束帧之前写入，在线接收、刷新重放和越界续接均正确结束', () => {
  const seen: string[] = [];
  const job: ChatJob = {
    profileDir: '', convId: 'demo', model: 'local',
    id: 'long', username: 'u', workspaceKey: 'w', external: true, done: false,
    pendingTools: new Map([['导出', [Date.now() - 9000]]]), lines: [],
    subs: new Set([(line: string) => seen.push(line)]),
  };
  const mgr = Object.create(ChatJobManager.prototype) as ChatJobManager;
  Object.assign(mgr, { jobs: new Map([[job.id, job]]), journalWrite: () => {} });
  mgr['emit'](job, '{"type":"end"}');
  job.done = true;
  assert.deepEqual(seen.map((s) => JSON.parse(s).type), ['status', 'end']);
  assert.deepEqual(job.lines, seen);
  for (const offset of [0, 1, 2, 1e9]) {
    const replay: string[] = [];
    mgr.subscribe('long', 'u', (s) => replay.push(s), offset, 'w');
    assert.deepEqual(replay, offset === 0 ? seen : seen.slice(-1));
  }
  assert.equal(mgr.subscribe('long', 'u', () => assert.fail(), 2, 'other'), null);
});

test('服务重启批量收尾 12 名用户的 120 条任务只写一次，保留完成结果与原始断点', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'studio-jobs.json');
  const users = Object.fromEntries(Array.from({ length: 12 }, (_, u) => [
    'u' + u, Array.from({ length: 11 }, (_, i) => ({
      ...movie(u * 100 + i, 'u' + u), ...(i === 10 ? { status: 'done', url: 'video-' + u } : {}),
    })),
  ]));
  fs.writeFileSync(file, JSON.stringify({ users }));
  const rename = t.mock.method(fs, 'renameSync');
  const store = new StudioJobsStore(dir);
  assert.equal(rename.mock.calls.filter(({ arguments: args }) => args[1] === file).length, 1);
  for (let u = 0; u < 12; u++) {
    const jobs = store.list('u' + u);
    assert.equal(jobs.filter((item) => item.status === 'error' && item.finishedAt).length, 10);
    assert.equal(jobs.find((item) => item.status === 'done')?.url, 'video-' + u);
  }
});

test('成片任务库不能读取时不会妨碍其他功能启动，不能从空文件写入新记录', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'studio-jobs.json');
  fs.writeFileSync(file, '');
  const before = fileVersion(file);
  const store = new StudioJobsStore(dir);
  assert.equal(store.knownIds(), null);
  assert.throws(() => store.add(movie(1)));
  assert.deepEqual(fileVersion(file), before);
});

function expired(root: string, filename: string) {
  const dir = path.join(root, 'files', 'alice', 'files');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, filename);
  fs.writeFileSync(file, '业务素材 ' + filename);
  const old = new Date(Date.now() - 100 * 86400_000);
  fs.utimesSync(file, old, old);
  return { file, url: '/api/media/alice/files/' + encodeURIComponent(filename) };
}

test('默认清理实际保留成片与运行中素材，结束后释放原素材保护', (t) => {
  const root = temp(t);
  const store = new StudioJobsStore(root);
  const film = expired(root, '输出 01.mp4');
  const source = expired(root, '原件 #02.mp4');
  const other = expired(root, 'orphan.mp4');
  store.add({ ...movie(1, 'alice'), status: 'done', url: film.url });
  store.add({ ...movie(2, 'alice'), kind: 'oneclick', srcPaths: [source.file] });
  const cleanup = new CleanupStore(path.join(root, 'files'), { refUrls: () => store.allFileUrlsForCleanup() });
  const run = () => {
    const preview = cleanup.clean({ olderThanDays: 30 });
    return cleanup.clean({ olderThanDays: 30, dryRun: false, previewId: preview.previewId });
  };
  const result = run();
  assert.equal(fs.existsSync(film.file), true);
  assert.equal(fs.existsSync(source.file), true);
  assert.equal(fs.existsSync(other.file), false);
  assert.equal(result.referencedSkipped.count, 2);
  store.patch('alice', '2', { status: 'cancelled' });
  run();
  assert.equal(fs.existsSync(source.file), false);
  assert.equal(fs.existsSync(film.file), true);
});

test('写盘失败时同时保护磁盘记录和待补存的新成品，文件失联时禁止误删', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = temp(t);
  const store = new ChatlogTaskStore(root);
  const file = path.join(root, 'chatlog-tasks.json');
  const task = store.create('alice', 'w', 'alice', {})!;
  const old = expired(root, '第一册.docx');
  const next = expired(root, '第二册.docx');
  store.patch('alice', task.id, { files: [{ name: '第一册', url: old.url }] });
  const free = fillDisk(t);
  store.patch('alice', task.id, { status: 'done', files: [{ name: '第二册', url: next.url }] });
  free();
  const cleanup = new CleanupStore(path.join(root, 'files'), { refUrls: () => store.allFileUrlsForCleanup() });
  const preview = cleanup.clean({ olderThanDays: 30 });
  assert.equal(preview.referencedSkipped.count, 2);
  fs.renameSync(file, file + '.away');
  assert.throws(() => cleanup.clean({ olderThanDays: 30, dryRun: false, previewId: preview.previewId }), CleanupSafetyError);
  assert.equal(fs.existsSync(next.file), true);
  fs.renameSync(file + '.away', file);
  t.mock.timers.tick(10_000);
  assert.deepEqual(store.allFileUrlsForCleanup(), [next.url]);
});

test('并行的同名工具只收到一条结果时，其余调用必须保留到真正完成', () => {
  const manager = Object.create(ChatJobManager.prototype) as ChatJobManager;
  Object.assign(manager, { journalWrite() {} });
  const job: ChatJob = { id: 'parallel', username: 'u', workspaceKey: 'w', convId: 'q',
    profileDir: 'p', model: 'm', lines: [], subs: new Set(), done: false };
  const record = (type: string, name = '导出') => manager['journalAppend'](job, JSON.stringify({ type, name }));
  record('tool');
  record('tool');
  record('tool_result');
  record('tool_result', '读取');
  assert.equal(job.pendingTools?.get('导出')?.length, 1);
  record('tool_result');
  assert.equal(job.pendingTools?.size, 0);
});
