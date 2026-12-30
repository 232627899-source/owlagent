/**
 * 门禁：长任务存储基类 JsonTaskStore + 重启收尾单源 markUnfinishedOnReboot（2026-08-30 收口·台账
 * 「剩余大件」store 四件套 + executor recoverOnBoot ×4）。四族（chatlog/kbcompile/kbtask/materials）
 * 的 CRUD/满员腾位/重启收尾原本四份逐字重复，现只在 core/task-store 一份——本门禁用**真 KbTaskStore**
 * （带 paused 态的那族）真跑落盘钉死行为（复审制度：功能断言必须有，文本/类型检查防不住行为级回归）：
 * ①CRUD 往返（create→list/get/findById/patch/remove，真 JSON 落盘读回）；
 * ②unfinished 尊重各族判定（kbtask 的 paused 也算未完成）；
 * ③满员腾位：50 条上限、只淘汰「已结束」、绝不删未完成；满员全未完成 → create 返 null；
 * ④markUnfinishedOnReboot：未完成的统一标记（kbtask 标 paused）、已结束的不动；
 * ⑤kbcompile 的 view() 读出归一：老记录缺进度字段 → list 补 0；
 * ⑥盘上写不进（磁盘写满、文件被占着）：改动留在内存里、界面看得到也说明没存下，写得进了自动补存，退出前也再写一次；
 * ⑦用「文件夹整理成知识库」真跑一遍：整理途中、汇总时、入库时磁盘写满，或者开跑前就出错，都要停下来说清楚，不能一直算在跑；
 *   腾出空间后续跑，东西要真的在盘上；「已完成」没存进盘时断点要留着。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markUnfinishedOnReboot } from '../../src/core/task-store.js';
import { KbTaskManager } from '../../src/kbtask/executor.js';
import { KbTaskStore } from '../../src/kbtask/store.js';
import { KbCompileTaskStore } from '../../src/kbcompile/store.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { fakeKbEngines, heldModel, sleep, waitFor } from './fixtures/fake-kb-engine.js';
import { fillDisk, holdFile } from './fixtures/full-disk.js';

test('基类.CRUD 往返：create→list/get/findById/patch/remove（真 JSON 落盘读回）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-crud-'));
  try {
    const s = new KbTaskStore(dir);
    const t = s.create('u1', 'ws1', { folder: 'D:/资料', kbTitle: '销售知识库' });
    assert.ok(t && t.id, '建任务成功');
    assert.equal(s.list('u1').length, 1, 'list 读回');
    assert.equal(s.get('u1', t!.id)!.kbTitle, '销售知识库', 'get 读回');
    assert.equal(s.findById(t!.id)!.username, 'u1', 'findById 回属主（RWR-S01 跨用户验权）');
    assert.equal(s.findById('不存在'), undefined, '查无此 id → undefined（与不是你的同罪）');
    const p = s.patch('u1', t!.id, { message: '提炼中…', filesProcessed: 12 });
    assert.equal(p!.message, '提炼中…');
    assert.equal(s.get('u1', t!.id)!.filesProcessed, 12, 'patch 落盘生效');
    assert.equal(s.patch('别人', t!.id, { message: 'x' }), null, '别人的用户名 patch 不动他人任务');
    assert.equal(s.remove('u1', t!.id), true, 'remove 删记录');
    assert.equal(s.get('u1', t!.id), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('基类.unfinished 尊重各族判定（kbtask：running 与 paused 都算未完成）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-unfinished-'));
  try {
    const s = new KbTaskStore(dir);
    const a = s.create('u1', 'ws1', { folder: 'D:/a', kbTitle: 'A' })!;
    const b = s.create('u1', 'ws1', { folder: 'D:/b', kbTitle: 'B' })!;
    const c = s.create('u1', 'ws1', { folder: 'D:/c', kbTitle: 'C' })!;
    s.patch('u1', b.id, { status: 'paused' });
    s.patch('u1', c.id, { status: 'done' });
    const ids = s.unfinished().map((t) => t.id).sort();
    assert.deepEqual(ids, [a.id, b.id].sort(), 'running+paused 未完成、done 不算');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('基类.满员腾位：只淘汰「已结束」、绝不删未完成；满员全未完成 → create 返 null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-evict-'));
  try {
    const s = new KbTaskStore(dir);
    // 造 49 条已结束（最旧→最新：oldest 结束于第 1 条）+ 1 条 running ＝ 恰满 50。
    const endedIds: string[] = [];
    for (let i = 0; i < 49; i++) {
      const t = s.create('u1', 'ws1', { folder: `D:/e${i}`, kbTitle: `E${i}` })!;
      s.patch('u1', t.id, { status: 'done' });
      endedIds.push(t.id);
    }
    const running = s.create('u1', 'ws1', { folder: 'D:/run', kbTitle: 'RUN' })!;
    assert.equal(s.list('u1').length, 50, '恰满 50');
    // 再建一条 → 淘汰最旧的已结束（E0），running 绝不动。
    const nv = s.create('u1', 'ws1', { folder: 'D:/new', kbTitle: 'NEW' });
    assert.ok(nv, '腾位成功新建');
    const nowIds = s.list('u1').map((t) => t.id);
    assert.ok(!nowIds.includes(endedIds[0]), '最旧的已结束被淘汰');
    assert.ok(nowIds.includes(running.id), 'running 绝不被淘汰');
    assert.ok(nowIds.includes(endedIds[1]), '其余已结束保留（只淘汰最旧一条）');
    // 满员全是未完成 → 不再新建（绝不删未完成去腾位）。
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-evict2-'));
    try {
      const s2 = new KbTaskStore(dir2);
      for (let i = 0; i < 50; i++) s2.create('u2', 'ws2', { folder: `D:/r${i}`, kbTitle: `R${i}` });
      assert.equal(s2.create('u2', 'ws2', { folder: 'D:/x', kbTitle: 'X' }), null, '满员全在跑 → 不再新建');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('单源.markUnfinishedOnReboot：未完成的统一标记 paused+人话说明、已结束的一根手指都不动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-reboot-'));
  try {
    const s = new KbTaskStore(dir);
    const a = s.create('u1', 'ws1', { folder: 'D:/a', kbTitle: 'A' })!;
    const b = s.create('u1', 'ws1', { folder: 'D:/b', kbTitle: 'B' })!;
    s.patch('u1', b.id, { status: 'paused' });
    const done = s.create('u1', 'ws1', { folder: 'D:/d', kbTitle: 'D' })!;
    s.patch('u1', done.id, { status: 'done', message: '完成' });
    const n = markUnfinishedOnReboot(s, 'paused', '服务重启过，已暂停——点「续跑」从断点接着整理');
    assert.equal(n, 2, '标记了两条未完成');
    assert.equal(s.get('u1', a.id)!.status, 'paused');
    assert.match(s.get('u1', a.id)!.message || '', /服务重启过/);
    assert.equal(s.get('u1', b.id)!.status, 'paused');
    assert.equal(s.get('u1', done.id)!.status, 'done', '已结束的不被重启收尾牵连');
    assert.equal(s.get('u1', done.id)!.message, '完成', '已完成的话术原样保留');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kbcompile.view 读出归一：老记录缺进度字段 → list/get 补 0（升级不炸老数据）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-view-'));
  try {
    const s = new KbCompileTaskStore(dir);
    // 手工落一条「老格式」记录（没有 checkpointSeq/progress* 等进度字段——升级前存的）。
    const file = path.join(dir, 'kbcompile-tasks.json');
    fs.writeFileSync(file, JSON.stringify({ users: { u1: [{
      id: 'old1', username: 'u1', workspaceKey: 'ws1', profileDir: 'u1', dir: 'D:/资料',
      origin: 'materials', kbType: '销售', targetWords: 100000, status: 'done',
      files: [], filesCount: 0, kbImported: false, entriesCreated: 0, createdAt: 1, updatedAt: 1,
    } ] } }), 'utf-8');
    const t = s.get('u1', 'old1')!;
    assert.equal(t.checkpointSeq, 0, '缺省 checkpointSeq 补 0');
    assert.equal(t.progressCompleted, 0, '缺省 progressCompleted 补 0');
    assert.equal(t.progressTotal, 0, '缺省 progressTotal 补 0');
    assert.equal(t.liveCompleted, 0, '缺省 liveCompleted 补 0');
    assert.equal(s.list('u1')[0].liveCompleted, 0, 'list 同样补 0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('磁盘写满时改状态：不抛错，读出来是新状态并说明没存下；腾出空间后自己补存进盘，不用等人打开面板', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-full-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new KbCompileTaskStore(dir);
  const { id } = s.create('u1', 'ws1', 'u1', { dir })!;
  const other = s.create('u1', 'ws1', 'u1', { dir })!;
  const onDisk = () => new KbCompileTaskStore(dir).get('u1', id); // 另开一份，读的是盘上的
  const freeUp = fillDisk(t);

  s.applyProgress('u1', id, { generation: 'g', checkpointSeq: 2, completed: 2, total: 9 });
  assert.equal(s.patch('u1', id, { status: 'error', error: '引擎退出了' })?.status, 'error');
  assert.match(String(s.get('u1', id)?.error), /^引擎退出了（磁盘满了，这条还没存下来/);
  assert.equal(s.list('u1').find((x) => x.id === other.id)?.message, '正在准备…', '别的任务不受影响');
  assert.equal(onDisk()?.status, 'running');
  assert.equal(s.reopen('u1', id)?.status, 'running');
  s.patch('u1', id, { status: 'done', message: '做完了' });

  t.mock.timers.tick(10_000);
  assert.equal(onDisk()?.status, 'running');
  freeUp();
  t.mock.timers.tick(10_000);
  const saved = onDisk();
  assert.deepEqual([saved?.status, saved?.message, saved?.error, saved?.checkpointSeq], ['done', '做完了', undefined, 2], '写不进那段时间的改动一样不少');
  assert.equal(s.get('u1', id)?.message, '做完了', '存下来了就不再提');
});

test('任务文件一直被别的程序占着：读列表不写盘、不停顿，不堆临时文件，说明里没有路径；放开后自己补存', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-held-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = new KbTaskStore(dir);
  const { id } = s.create('u1', 'ws1', { folder: 'D:/a', kbTitle: 'A' })!;
  const release = holdFile(t, /kbtasks\.json$/);
  const waits = t.mock.method(Atomics, 'wait', () => 'timed-out'); // 被占用时靠它停下来等，停多久整个后台就卡多久
  const writes = t.mock.method(fs, 'fsyncSync');
  s.patch('u1', id, { status: 'error', error: '引擎退出了' }); // 第一次照常重试
  const before = [waits.mock.callCount(), writes.mock.callCount()];
  assert.deepEqual(before, [6, 1]);

  for (let i = 0; i < 10; i += 1) s.list('u1');
  assert.deepEqual([waits.mock.callCount(), writes.mock.callCount()], before, '读列表不许写盘');
  for (let i = 0; i < 5; i += 1) s.patch('u1', id, { filesProcessed: i });
  t.mock.timers.tick(30_000);
  assert.equal(waits.mock.callCount(), before[0], '已经知道被占着，就不再停下来等');
  assert.deepEqual(fs.readdirSync(dir), ['kbtasks.json']);
  const error = String(s.get('u1', id)?.error);
  assert.match(error, /^引擎退出了（任务记录正被别的程序占用.*还没存下来/);
  assert.equal(error.includes('kbtasks'), false, error);

  release();
  t.mock.timers.tick(10_000);
  const saved = new KbTaskStore(dir).get('u1', id);
  assert.deepEqual([saved?.status, saved?.error, saved?.filesProcessed], ['error', '引擎退出了', 4]);
});

test('后台退出前：没存下的状态再写一次', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { id } = new KbTaskStore(dir).create('u1', 'ws1', { folder: 'D:/a', kbTitle: 'A' })!;
  const app = `
    import fs from 'node:fs';
    const { KbTaskStore } = await import(${JSON.stringify(new URL('../../src/kbtask/store.ts', import.meta.url).href)});
    const real = fs.openSync;
    fs.openSync = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    new KbTaskStore(${JSON.stringify(dir)}).patch('u1', '${id}', { status: 'done' });
    fs.openSync = real;
    process.exit(0);`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', app], { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(new KbTaskStore(dir).get('u1', id)?.status, 'done');
});

test('开机时磁盘是满的：没跑完的任务照样标成中断，不能让后台起不来', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-fullboot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { id } = new KbTaskStore(dir).create('u1', 'ws1', { folder: 'D:/a', kbTitle: 'A' })!;
  const s = new KbTaskStore(dir);
  fillDisk(t);
  assert.equal(markUnfinishedOnReboot(s, 'paused', '服务重启过'), 1);
  assert.equal(s.get('u1', id)?.status, 'paused');
});

/** 起一个整理任务，引擎是假的，模型的回答攥在手里。 */
function organizing(t: TestContext) {
  const { root, engines, models } = fakeKbEngines(t);
  /** 开一份管理器。再开一份等于后台重启过：任务和知识库都从盘上重新读。 */
  const open = (at = root) => new KbTaskManager(new KbTaskStore(at), models, new KnowledgeStore(at), undefined as never, at);
  const mgr = open();
  const { id } = mgr.start('u', 'u', { folder: root, kbTitle: '资料' })!;
  return { root, open, mgr, engines, id, model: heldModel(mgr, id) };
}
/** 知识库在盘上有哪几篇。 */
const storedIn = (root: string): string[] => new KnowledgeStore(root).list('u').entries.map((e) => `${e.title}：${e.content}`);

test('整理到一半磁盘写满 → 停在断点上说清楚，不再往下白花模型调用；腾出空间后状态补存进盘，续跑从断点接着', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { root, mgr, engines, id, model } = organizing(t);
  for (const seq of [1, 2, 3]) engines[0].batch(seq, seq * 3);
  engines[0].say({ type: 'done' });
  await waitFor('都交给模型', () => model.size === 3);
  model.get(1)!('要点一');
  await waitFor('第一批写成分段', () => mgr.get('u', id)?.partNo === 1);
  const freeUp = fillDisk(t);
  model.get(2)!('要点二');
  await waitFor('停下来', () => mgr.runningCount() === 0);
  model.get(3)!('要点三');
  await sleep(50);
  const [shown] = mgr.list('u');
  assert.equal(shown.status, 'paused', '不能一直显示「整理中」');
  assert.match(String(shown.message), /磁盘满了.*续跑.*还没存下来/);
  assert.deepEqual([mgr.runningCount(), mgr.hasRunningOf('u')], [0, false], '停了就不能再算在跑');

  freeUp();
  t.mock.timers.tick(10_000);
  assert.doesNotMatch(String(mgr.list('u')[0].message), /还没存下来/);
  const reread = new KbTaskStore(root).get('u', id); // 换一份从盘上读，等于重启过
  assert.deepEqual([reread?.status, reread?.checkpointFiles], ['paused', 3]);
  assert.equal(mgr.resume('u', id)?.status, 'running');
  await waitFor('新引擎收到参数', () => engines[1]?.input.includes('skip_files'));
  assert.equal((JSON.parse(engines[1].input) as { skip_files: number }).skip_files, 3);
  mgr.cancel('u', id);
});

test('汇总时磁盘写满 → 标成出错并说明原因，不再算在跑；腾出空间后续跑拉得起来', async (t) => {
  const { mgr, engines, id, model } = organizing(t);
  const freeUp = fillDisk(t, /final\.md/);
  engines[0].batch(1, 3);
  engines[0].say({ type: 'done' });
  await waitFor('交给模型', () => model.size === 1);
  model.get(1)!('要点一');
  await waitFor('停下来', () => mgr.runningCount() === 0);
  const shown = mgr.get('u', id);
  assert.equal(shown?.status, 'error', '不能一直显示「汇总中」');
  assert.match(String(shown?.error), /磁盘满了.*腾出空间后点「续跑」/);
  freeUp();
  assert.equal(mgr.resume('u', id)?.status, 'running');
  assert.deepEqual([mgr.runningCount(), engines.length], [1, 2]);
  mgr.cancel('u', id);
});

for (const [what, block, why] of [['磁盘写满', fillDisk, /^磁盘满了.*点「续跑」/], ['知识库文件被占着', holdFile, /^要写的文件正被别的程序占用.*点「续跑」/]] as const) test(`存进知识库那一刻${what} → 标成出错，不把路径甩给用户；放开后续跑，那一篇要真的在盘上`, async (t) => {
  const { root, mgr, engines, id, model } = organizing(t);
  new KnowledgeStore(root).create('u', { title: '原有的', content: '旧资料' });
  const freeUp = block(t, /[\\/]knowledge[\\/]/);
  engines[0].batch(1, 3);
  engines[0].say({ type: 'done' });
  await waitFor('交给模型', () => model.size === 1);
  model.get(1)!('要点一');
  await waitFor('停下来', () => mgr.runningCount() === 0);
  const failed = mgr.get('u', id);
  assert.equal(failed?.status, 'error');
  assert.match(String(failed?.error), why);
  assert.equal(failed?.error?.includes(root), false, failed?.error);
  freeUp();
  mgr.resume('u', id);
  await waitFor('做完', () => mgr.get('u', id)?.status === 'done');
  assert.equal(engines.length, 1, '汇总稿已经写好，不用再读一遍文件夹');
  assert.deepEqual(storedIn(root), ['资料：要点一', '原有的：旧资料']);
});

test('「已完成」没存进盘 → 断点先留着：这时重启，续跑直接收尾，不用从头再来；补存成功后断点才清掉', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { root, open, mgr, engines, id, model } = organizing(t);
  const parts = path.join(root, 'kbtask-parts', id);
  engines[0].batch(1, 3);
  engines[0].say({ type: 'done' });
  await waitFor('交给模型', () => model.size === 1);
  const release = holdFile(t, /kbtasks\.json$/);
  model.get(1)!('要点一');
  await waitFor('做完', () => mgr.runningCount() === 0);
  assert.match(String(mgr.get('u', id)?.message), /^完成.*还没存下来/);
  assert.ok(fs.existsSync(path.join(parts, 'final.md')), '账没记上，断点不能删');
  release();

  const copy = `${root}-重启`; // 照着这一刻的盘另开一份，等于突然断电再开机
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(root, copy, { recursive: true });
  const again = open(copy);
  again.recoverOnBoot();
  assert.equal(again.get('u', id)?.status, 'paused');
  again.resume('u', id);
  await waitFor('收尾', () => again.runningCount() === 0);
  assert.match(String(again.get('u', id)?.message), /^完成/);
  assert.equal(engines.length, 1, '不用再读文件夹、再调模型');
  assert.deepEqual(storedIn(copy), ['资料：要点一']);
  assert.equal(fs.existsSync(path.join(copy, 'kbtask-parts', id)), false);

  t.mock.timers.tick(10_000);
  assert.equal(open().get('u', id)?.status, 'done');
  assert.equal(fs.existsSync(parts), false, '记上账就该清掉');
});

test('记录删不掉（任务文件被占着、磁盘满）→ 照实报错，做完的还是做完的，断点也还在；放开后再删就好', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { root, open, mgr, engines, id, model } = organizing(t);
  engines[0].batch(1, 3);
  engines[0].say({ type: 'done' });
  await waitFor('交给模型', () => model.size === 1);
  model.get(1)!('要点一');
  await waitFor('做完', () => mgr.runningCount() === 0);
  const paused = mgr.start('u', 'u', { folder: root, kbTitle: '停着的' })!.id;
  const second = heldModel(mgr, paused);
  for (const seq of [1, 2]) engines[1].batch(seq, seq * 3);
  await waitFor('第二个交给模型', () => second.size === 2);
  second.get(1)!('要点一');
  const parts = path.join(root, 'kbtask-parts', paused);
  await waitFor('写了断点', () => mgr.get('u', paused)?.partNo === 1);
  mgr.cancel('u', paused);

  const release = holdFile(t, /kbtasks\.json$/);
  assert.throws(() => mgr.remove('u', id));
  assert.throws(() => mgr.remove('u', paused));
  assert.equal(mgr.get('u', id)?.status, 'done', '不能变成「已中止」：点续跑会整个重做，还存不进知识库');
  assert.ok(fs.existsSync(parts), '还写着能续跑，断点就不能先删');
  release();
  t.mock.timers.tick(10_000);
  assert.equal(open().get('u', id)?.status, 'done');
  assert.deepEqual([mgr.remove('u', id), mgr.remove('u', paused)], [true, true]);
  assert.deepEqual([open().list('u').length, fs.existsSync(parts)], [0, false]);
});

test('开跑前就出错（比如模型配置读不出来）→ 标成出错，不能一直算在跑', async (t) => {
  const { root } = fakeKbEngines(t);
  const broken = { getConfig: () => { throw new Error('模型配置读不出来'); } } as never;
  const mgr = new KbTaskManager(new KbTaskStore(root), broken, undefined as never, undefined as never, root);
  const task = mgr.start('u', 'u', { folder: root, kbTitle: '资料' });
  await waitFor('收尾', () => mgr.runningCount() === 0, 1_000);
  const shown = mgr.get('u', String(task?.id));
  assert.equal(shown?.status, 'error');
  assert.match(String(shown?.error), /模型配置读不出来/);
});
