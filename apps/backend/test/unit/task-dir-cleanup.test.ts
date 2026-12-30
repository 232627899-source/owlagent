/**
 * 删任务要删干净（2026-12-23）：点删除那一刻引擎刚收到停止、还没真的退出，它会把断点目录又建出来；任务记录已经没了，
 * 这个目录就一直留在数据目录里没人清。这里钉：① 引擎退出后再清一次（先中止再删除也一样）；② 只是中止、没删的，断点必须留着；
 * ③ 启动时清掉没有任务记录的目录，但任务库没读到时一个都不许动；④ 引擎退出那一刻同样：跑着的时候账号改了名、任务库读出来是空的，
 * 都不等于「任务删了」，断点和归档一个都不许动。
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
import { Vault } from '../../src/core/vault.js';
import { KbCompileTaskManager } from '../../src/kbcompile/executor.js';
import { KbCompileTaskStore } from '../../src/kbcompile/store.js';
import { MediaStore } from '../../src/media/store.js';
import { ModelStore } from '../../src/models/store.js';

let fakePid = 2_000_200_000; // 真机上不可能有的进程号

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly pid = ++fakePid;
  exitCode: number | null = null;
  constructor() { super(); this.stdin.resume(); }
  kill(): boolean { return true; }
  quit(): void { this.exitCode = 0; this.emit('close', 0, null); }
}

async function gone(dir: string): Promise<boolean> {
  for (let i = 0; i < 300 && fs.existsSync(dir); i += 1) await new Promise((r) => setTimeout(r, 10));
  return !fs.existsSync(dir);
}

function harness(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-taskdir-'));
  const engines: FakeChild[] = [];
  const realSpawn = cp.spawn;
  Reflect.set(cp, 'spawn', () => { const c = new FakeChild(); engines.push(c); return c; });
  syncBuiltinESMExports();
  t.after(() => {
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('u', { type: 'openai-compatible', name: 'M', baseURL: 'https://api.deepseek.com/v1', models: ['m'], apiKey: 'K' });
  const media = new MediaStore(root);
  const kb = () => new KbCompileTaskManager(new KbCompileTaskStore(root), media, models, undefined as never, undefined as never, root);
  const chatlog = () => new ChatlogTaskManager(new ChatlogTaskStore(root), media, undefined as never, undefined as never, root, models);
  const checkpoint = (id: string): string => path.join(root, 'kbcompile-out', id, 'checkpoint');
  /** 引擎写断点：每次写之前都会先把目录建好。 */
  const engineSaves = (id: string): void => {
    fs.mkdirSync(checkpoint(id), { recursive: true });
    fs.writeFileSync(path.join(checkpoint(id), 'manifest.json'), '{}');
  };
  return { root, engines, kb, chatlog, checkpoint, engineSaves };
}

test('删掉正在跑的「整理成知识库」：引擎退出前又建出来的断点目录，也会清掉；先中止再删除同样', async (t) => {
  const { root, engines, kb, engineSaves } = harness(t);
  for (const cancelFirst of [false, true]) {
    const mgr = kb();
    const task = mgr.start('u', 'u', 'u', { dir: path.join(root, '资料') });
    assert.ok(task);
    engineSaves(task.id);
    if (cancelFirst) mgr.cancel('u', task.id);
    assert.equal(mgr.remove('u', task.id), true);
    const dir = path.join(root, 'kbcompile-out', task.id);
    assert.equal(fs.existsSync(dir), false, '点删除时先删一次');
    engineSaves(task.id); // 引擎还活着，又写了一次断点
    engines.at(-1)!.quit();
    assert.ok(await gone(dir), `${cancelFirst ? '先中止再删' : '直接删'}：引擎退出后要再清一次`);
  }
});

test('只是中止、没有删除：引擎退出后断点必须留着，「继续整理」要靠它', async (t) => {
  const { root, engines, kb, checkpoint, engineSaves } = harness(t);
  const mgr = kb();
  const task = mgr.start('u', 'u', 'u', { dir: path.join(root, '资料') });
  assert.ok(task);
  engineSaves(task.id);
  mgr.cancel('u', task.id);
  engines[0].quit();
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(fs.existsSync(path.join(checkpoint(task.id), 'manifest.json')));
});

test('删掉正在跑的聊天记录整理：归档文件关掉、目录清干净', async (t) => {
  const { root, engines, chatlog } = harness(t);
  const mgr = chatlog();
  const task = mgr.start('u', 'u', 'u', { platform: 'wechat', baseTitle: '档案' });
  assert.ok(task);
  const dir = path.join(root, 'chatlog-out', task.id);
  engines[0].stdout.write(JSON.stringify({ type: 'text', content: '一段正文' }) + '\n');
  for (let i = 0; i < 300 && !fs.existsSync(path.join(dir, 'archive.txt')); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(path.join(dir, 'archive.txt')), '前提：归档文件已经开着');
  assert.equal(mgr.remove('u', task.id), true);
  fs.mkdirSync(dir, { recursive: true }); // Windows 上文件还开着时目录删不掉，会留下这个空壳
  engines[0].quit();
  assert.ok(await gone(dir));
});

test('任务没删、只是按旧用户名查不到（跑着的时候账号改了名）或任务库读出来是空的 → 引擎退出后断点、归档都还在', async (t) => {
  const { root, engines, kb, chatlog, checkpoint, engineSaves } = harness(t);
  for (const [why, spoil] of [
    ['账号改了名，任务记录搬到了新名下', (file: string) => {
      const d = JSON.parse(fs.readFileSync(file, 'utf8')) as { users: Record<string, Array<{ username: string }>> };
      d.users['新名字'] = d.users.u.map((x) => ({ ...x, username: '新名字' }));
      delete d.users.u;
      fs.writeFileSync(file, JSON.stringify(d));
    }],
    ['任务库是空文件', (file: string) => { fs.writeFileSync(file, ''); }],
  ] as const) {
    const book = kb().start('u', 'u', 'u', { dir: path.join(root, '资料') });
    assert.ok(book);
    engineSaves(book.id);
    const talk = chatlog().start('u', 'u', 'u', { platform: 'wechat', baseTitle: '档案' });
    assert.ok(talk);
    const archive = path.join(root, 'chatlog-out', talk.id, 'archive.txt');
    engines.at(-1)!.stdout.write(JSON.stringify({ type: 'text', content: '一段正文' }) + '\n');
    const archived = (): boolean => fs.existsSync(archive) && fs.readFileSync(archive, 'utf8').includes('一段正文');
    for (let i = 0; i < 300 && !archived(); i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(archived(), '前提：归档已经写了内容');

    for (const f of ['kbcompile-tasks.json', 'chatlog-tasks.json']) spoil(path.join(root, f));
    for (const e of engines.slice(-2)) e.quit();
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(fs.existsSync(path.join(checkpoint(book.id), 'manifest.json')), `${why}：整理成知识库的断点没了，只能从头再来`);
    assert.ok(archived(), `${why}：聊天记录的归档没了`);
  }
});

test('启动时清掉没有任务记录的产出目录；有记录的一个不动；任务库没读到时什么都不删', async (t) => {
  const { root, kb, chatlog, engineSaves } = harness(t);
  const store = new KbCompileTaskStore(root);
  const kept = store.create('u', 'u', 'u', { dir: path.join(root, '资料') });
  assert.ok(kept);
  const file = path.join(root, 'kbcompile-tasks.json');
  const saved = fs.readFileSync(file);
  const orphan = path.join(root, 'kbcompile-out', 'orphan');
  engineSaves(kept.id);
  engineSaves('orphan');
  const archive = path.join(root, 'chatlog-out', 'old');
  fs.mkdirSync(archive, { recursive: true });

  for (const [why, body] of [['文件不在', null], ['半写事故留下的空文件', ''], ['形状不对', '{"users":null}']] as const) {
    if (body === null) fs.rmSync(file);
    else fs.writeFileSync(file, body);
    try { kb().recoverOnBoot(); } catch { /* 坏文件会拒绝启动，同样不许删东西 */ }
    chatlog().recoverOnBoot(); // 聊天整理的任务库从没建过
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(orphan) && fs.existsSync(archive), `${why}：没读到任务库，不能当成一个任务都没有`);
  }
  fs.writeFileSync(file, saved);
  kb().recoverOnBoot();
  assert.ok(await gone(orphan));
  assert.ok(fs.existsSync(path.join(root, 'kbcompile-out', kept.id, 'checkpoint', 'manifest.json')), '有记录的断点一个字不动');
});
