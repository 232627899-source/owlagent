import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { ChatlogTaskStore } from '../../src/chatlog/store.js';
import { ChatlogTaskManager } from '../../src/chatlog/executor.js';
import { KbCompileTaskStore } from '../../src/kbcompile/store.js';
import { KbCompileTaskManager } from '../../src/kbcompile/executor.js';

const KB_MAX = 1_950_000;

test('P1-21 chatlog/kbcompile：统一分块续传，kbImported 仅全部块完成才为真', async (t) => {
  for (const kind of ['chatlog', 'kbcompile'] as const) {
    await t.test(kind, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `owl-p121-${kind}-`));
      try {
        const knowledge = new KnowledgeStore(root);
        const originalCreate = knowledge.create;
        let calls = 0;
        let failSecond = true;
        knowledge.create = function (username, input, opts) {
          calls += 1;
          if (failSecond && calls === 2) return null;
          return originalCreate.call(this, username, input, opts);
        };
        const text = '甲'.repeat(KB_MAX) + '尾';
        let importToKb: () => Promise<{ ok: boolean; entries?: number; error?: string }>;
        let taskState: () => { kbImported: boolean; entriesCreated: number };

        if (kind === 'chatlog') {
          const store = new ChatlogTaskStore(root);
          const mgr = new ChatlogTaskManager(store, undefined as never, knowledge, undefined as never, root, undefined as never);
          const task = store.create('alice', 'role-a', 'alice', { platform: 'wechat', baseTitle: '聊天档案' })!;
          store.patch('alice', task.id, { status: 'done' });
          const dir = path.join(root, 'chatlog-out', task.id);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'archive.txt'), text, 'utf8');
          importToKb = () => mgr.importToKb('alice', task.id);
          taskState = () => store.get('alice', task.id)!;
        } else {
          const store = new KbCompileTaskStore(root);
          const mgr = new KbCompileTaskManager(store, undefined as never, undefined as never, knowledge, undefined as never, root);
          const task = store.create('alice', 'role-a', 'alice', { dir: root, kbType: '服务', title: '汇编成稿' })!;
          store.patch('alice', task.id, { status: 'done' });
          const dir = path.join(root, 'kbcompile-out', task.id);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'book.md'), text, 'utf8');
          importToKb = () => mgr.importToKb('alice', task.id);
          taskState = () => store.get('alice', task.id)!;
        }

        const first = await importToKb();
        assert.equal(first.ok, false, '第二块失败时整批不得报成功');
        assert.equal(first.entries, 1);
        assert.equal(taskState().kbImported, false, '只有部分块成功不能标 kbImported');
        assert.equal(taskState().entriesCreated, 1);
        assert.equal(knowledge.list('role-a').entries.length, 1);

        failSecond = false;
        const second = await importToKb();
        assert.equal(second.ok, true, second.error);
        assert.equal(second.entries, 2);
        assert.equal(taskState().kbImported, true, '全部块成功才标 kbImported');
        assert.equal(taskState().entriesCreated, 2);
        assert.equal(knowledge.list('role-a').entries.length, 2, '续传不重复第一块');
        assert.equal(calls, 3, '两次调用合计只实际写入两块');

        const again = await importToKb();
        assert.equal(again.ok, true);
        assert.equal(again.entries, 2);
        assert.equal(knowledge.list('role-a').entries.length, 2, '完成后重复点击不翻倍');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
