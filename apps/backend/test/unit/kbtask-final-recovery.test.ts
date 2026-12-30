import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KbTaskStore, type KbTask } from '../../src/kbtask/store.js';
import { KbTaskManager, KB_MAX } from '../../src/kbtask/executor.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { joinChunkDetails } from '../../src/core/strbits.js';

type RunHandle = { cancelled: boolean };
type InternalManager = {
  runtimes: Map<string, RunHandle>;
  reducePhase(task: KbTask, live: KbTask, rt: RunHandle, providers: unknown[]): Promise<void>;
  reduceToOne: unknown;
};

test('P1-21 kbtask：final.md 先完整原子保存，第二块失败非 done，恢复只补缺块且完成才清目录', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-p121-kbtask-'));
  try {
    const store = new KbTaskStore(root);
    const knowledge = new KnowledgeStore(root);
    const mgr = new KbTaskManager(store, undefined as never, knowledge, undefined as never, root);
    const internal = Object.create(KbTaskManager.prototype) as InternalManager;
    Object.assign(internal, mgr);
    const task = store.create('alice', 'role-a', { folder: root, kbTitle: '完整成稿' })!;
    const dir = path.join(root, 'kbtask-parts', task.id);
    fs.mkdirSync(dir, { recursive: true });
    const finalDoc = '龙'.repeat(KB_MAX) + '尾';
    assert.equal(finalDoc.length, 1_950_001);
    fs.writeFileSync(path.join(dir, 'part_000001.txt'), finalDoc, 'utf8');

    const originalCreate = knowledge.create;
    let createCalls = 0;
    let failSecond = true;
    knowledge.create = function (username, input, opts) {
      createCalls += 1;
      if (failSecond && createCalls === 2) return null;
      return originalCreate.call(this, username, input, opts);
    };

    const firstRun: RunHandle = { cancelled: false };
    internal.runtimes.set(task.id, firstRun);
    await internal.reducePhase(task, { ...task }, firstRun, []);
    const failed = store.get('alice', task.id)!;
    assert.notEqual(failed.status, 'done', '第二块失败绝不能标 done');
    assert.equal(failed.entriesCreated, 1, '只记实际已存在的第一块');
    assert.equal(knowledge.list('role-a').entries.length, 1);
    assert.equal(createCalls, 2, '首轮确实在第二块注入失败');
    const finalPath = path.join(dir, 'final.md');
    assert.equal(fs.readFileSync(finalPath, 'utf8'), finalDoc, '入库前 final.md 必须完整保存，不能 KB_MAX 截尾');
    assert.ok(fs.existsSync(path.join(dir, 'part_000001.txt')), '失败保留分段目录');
    const firstId = knowledge.list('role-a').entries[0].id;

    failSecond = false;
    let reduceCalls = 0;
    internal.reduceToOne = async () => {
      reduceCalls += 1;
      throw new Error('恢复入库不得重新调模型汇总');
    };
    const retryRun: RunHandle = { cancelled: false };
    internal.runtimes.set(task.id, retryRun);
    await internal.reducePhase(task, { ...failed }, retryRun, []);
    assert.equal(reduceCalls, 0, '已有 final.md 时恢复只入库，不再 reduce/调模型');
    assert.equal(createCalls, 3, '恢复只 create 缺失的第二块，第一块不重复');
    const done = store.get('alice', task.id)!;
    assert.equal(done.status, 'done');
    assert.equal(done.phase, 'done');
    assert.equal(done.entriesCreated, 2);
    const entries = knowledge.list('role-a').entries;
    assert.equal(entries.length, 2, '恢复后第一块不重复，条目总数为二');
    assert.ok(entries.some((e) => e.id === firstId));
    const restored = joinChunkDetails(
      entries
        .sort((a, b) => a.chunk!.index - b.chunk!.index)
        .map((e) => ({ content: e.content, separatorBefore: e.chunk!.separatorBefore })),
    );
    assert.equal(restored, finalDoc);
    assert.ok(restored.endsWith('尾'));
    assert.ok(!fs.existsSync(dir), '全部块成功后才清 final.md 与分段目录');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('汇总途中点了中止 / 删除：状态保持「已中止」不被改成出错，删掉的分段目录不会又写出来，接着续跑的那一趟不受影响', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kbtask-stop-'));
  try {
    const store = new KbTaskStore(root);
    const mgr = new KbTaskManager(store, undefined as never, new KnowledgeStore(root), undefined as never, root);
    const internal = Object.create(KbTaskManager.prototype) as InternalManager;
    Object.assign(internal, mgr);
    const begin = (): { task: KbTask; dir: string; rt: RunHandle } => {
      const task = store.create('alice', 'role-a', { folder: root, kbTitle: '资料' })!;
      const dir = path.join(root, 'kbtask-parts', task.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'part_000001.txt'), '一段正文', 'utf8');
      const rt: RunHandle = { cancelled: false };
      internal.runtimes.set(task.id, rt);
      return { task, dir, rt };
    };

    const a = begin();
    const next: RunHandle = { cancelled: false };
    internal.reduceToOne = async () => {
      mgr.cancel('alice', a.task.id);
      internal.runtimes.set(a.task.id, next); // 用户紧接着又点了续跑
      return '';
    };
    await internal.reducePhase(a.task, { ...a.task }, a.rt, []);
    assert.equal(store.get('alice', a.task.id)!.status, 'cancelled', '旧的一趟收到中止就该走人，不许再改状态');
    assert.equal(internal.runtimes.get(a.task.id), next, '续跑的那一趟还在册');

    const b = begin();
    internal.reduceToOne = async () => { mgr.remove('alice', b.task.id); return '半成品'; };
    await internal.reducePhase(b.task, { ...b.task }, b.rt, []);
    assert.equal(fs.existsSync(b.dir), false);
    assert.equal(store.get('alice', b.task.id), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
