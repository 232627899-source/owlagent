// 引擎私有工作区隔离（2026-09-16·三面清单核实时发现）：定时任务与接口服务此前启动引擎时不设 OWLAGENT_FS_ROOT，
//   所有用户共用 <数据根>/workspace——甲的未收尾步骤计划 / 草稿续写点 / 抓取台账会被乙读到，还会挡住乙新报的计划。
//   ① 目录口径（纯函数）：不同用户 / 不同任务各一份、同一任务每次回到同一份、怪字符与穿越样本都落在工作区基目录里且互不撞车；
//   ② 定时任务执行器真把这份目录交给引擎（引擎替身截下 env），且绝不改动本进程自己的环境。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { once } from 'node:events';
import express from 'express';
import { createConvRouter } from '../../src/chat/conv-routes.js';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { ConversationStore } from '../../src/chat/conversations.js';
import { ChatJobManager } from '../../src/chat/jobs.js';
import { queryWorkspaceFiles } from '../../src/chat/workspace-files.js';
import { staticAdminAuth } from '../../src/auth/service.js';
import { journalName } from '../../src/core/strbits.js';
import { planOrphanJournalPrune } from '../../src/chat/journal-prune.js';
import { MemoryStore } from '../../src/memory/store.js';
import { createJobExecutor } from '../../src/jobs/executor.js';
import { jobWorkspaceRoot, apiWorkspaceRoot, conversationWorkspaceRoot } from '../../src/core/engine-run.js';
import type { Job } from '../../src/jobs/store.js';

const within = (base: string, p: string): boolean => {
  const rel = path.relative(base, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function job(id: string): Job {
  const now = Date.now();
  return { id, name: '每日行业简报', schedule: '', prompt: '整理今天的行业新闻', enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] };
}

test('引擎私有工作区①：定时任务按「工作区键 + 任务号」、接口服务按工作区键各一份；同一任务每次同一份；怪字符 / 穿越样本都落在基目录里且互不撞车', () => {
  const env = { OWLAGENT_APP_DATA: path.join(os.tmpdir(), 'owl-ws-iso-root') };
  const base = path.join(path.resolve(env.OWLAGENT_APP_DATA), 'workspace');

  const wangJob1 = jobWorkspaceRoot(env, 'wang', 'job1');
  const liJob1 = jobWorkspaceRoot(env, 'li', 'job1');
  const wangJob2 = jobWorkspaceRoot(env, 'wang', 'job2');
  assert.ok(wangJob1 && liJob1 && wangJob2);
  assert.equal(new Set([wangJob1, liJob1, wangJob2]).size, 3, '不同用户的同名任务、同一用户的不同任务，各一份');
  assert.equal(jobWorkspaceRoot(env, 'wang', 'job1'), wangJob1, '同一任务每次都回到同一份（断点续做不丢）');
  for (const p of [wangJob1, liJob1, wangJob2]) assert.ok(within(base, p), `落在工作区基目录里：${p}`);

  const oddKeys = ['用户', 'a b', 'a_b', '../../etc', 'x/..\\y', '..'];
  const oddRoots = oddKeys.map((k) => jobWorkspaceRoot(env, k, '../job'));
  for (const r of oddRoots) assert.ok(r && within(base, r), `怪字符 / 穿越样本也落在工作区基目录里：${r}`);
  assert.equal(new Set(oddRoots).size, oddKeys.length, '只差不安全字符的键（如「a b」与「a_b」）不会落进同一份目录');

  assert.equal(jobWorkspaceRoot(env, '', 'job1'), null, '缺工作区键 → 不设（回落引擎默认，与旧行为一致）');
  assert.equal(jobWorkspaceRoot(env, 'wang', ''), null, '缺任务号 → 不设');

  const apiWang = apiWorkspaceRoot(env, 'wang');
  assert.ok(apiWang && within(base, apiWang), '接口服务的目录也在工作区基目录里');
  assert.notEqual(apiWang, apiWorkspaceRoot(env, 'li'), '接口服务按调用者各一份');
  assert.ok(![wangJob1, liJob1, wangJob2].includes(apiWang), '接口服务与定时任务不共用目录');
  assert.equal(apiWorkspaceRoot(env, ''), null, '接口服务缺工作区键 → 不设');

  assert.equal(conversationWorkspaceRoot(env, 'c1'), path.join(base, 'conv-c1'), '对话工作区的口径逐字节不变');
});

test('引擎私有工作区②：定时任务执行器把本任务的私有目录交给引擎（每个用户 / 每个任务各一份、同一任务每次同一份），本进程自己的环境一个字不改', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-ws-')));
  const prevAppData = process.env.OWLAGENT_APP_DATA;
  const prevFsRoot = process.env.OWLAGENT_FS_ROOT;
  process.env.OWLAGENT_APP_DATA = root; // 目录口径跟着数据根走；万一有东西落盘也只落在临时目录
  try {
    const models = new ModelStore(root, new Vault(root));
    for (const u of ['wang', 'li']) {
      models.upsertProvider(u, { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    }
    const seen: string[] = [];
    const exec = createJobExecutor(models, new MemoryStore(root), {
      runEngine: async (_py, _dir, env) => {
        seen.push(String(env.OWLAGENT_FS_ROOT || ''));
        return { summary: '简报已生成', fullText: '简报已生成' };
      },
    });

    for (const [user, id] of [['wang', 'job1'], ['li', 'job1'], ['wang', 'job2'], ['wang', 'job1']] as const) {
      const r = await exec(user, job(id), undefined);
      assert.equal(r.error, undefined, `执行器照常收尾：${r.error || ''}`);
    }
    assert.equal(seen.length, 4, '每次运行都交给引擎一次');
    assert.ok(seen.every((p) => p && within(path.join(root, 'workspace'), p)), '每次都设了私有目录，且都在本数据根的工作区里');
    assert.equal(new Set(seen.slice(0, 3)).size, 3, '不同用户的同名任务、同一用户的不同任务，各用一份');
    assert.equal(seen[3], seen[0], '同一任务再跑一次回到同一份');
    assert.equal(process.env.OWLAGENT_FS_ROOT, prevFsRoot, '只改这一次交给引擎的环境，本进程自己的环境不动');
  } finally {
    if (prevAppData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevAppData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同号对话的文件、日志和删除互不影响，换角色后不沿用上一角色的文件', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-private-media-')));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const conv = new ConversationStore(root);
    const authOf = (key: string) => ({ ...staticAdminAuth(), workspaceKey: key, username: key.split('-')[0] });
    app.use(express.json(), (req, res, next) => {
      res.locals.auth = authOf(req.get('x-test-key')!);
      next();
    }, createConvRouter(conv, undefined));
    const request = (key: string, url: string, body?: object) => fetch('http://127.0.0.1:' + address.port + url, {
      headers: { 'x-test-key': key, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    });
    const checkJournal = async (key: string, convId: string) => {
      const res = await request(key, '/journal?convId=' + convId);
      assert.equal(res.status, 200);
      const { events } = await res.json() as { events: { data: { owner: string } }[] };
      assert.deepEqual(events.map(e => e.data.owner), [key]);
    };
    const jobs = new ChatJobManager(new MemoryStore(root));
    const id = 'clip-01';
    const keys = ['alice', 'alice-designer', 'bob', 'admin'];
    const dirs = keys.map(key => conversationWorkspaceRoot(process.env, id, key)!);
    const old = conversationWorkspaceRoot(process.env, id)!;
    const jdir = path.join(root, 'journals');
    const aged = new Date(Date.now() - 12 * 86400000);
    assert.equal(new Set([old, ...dirs]).size, keys.length + 1);
    assert.notEqual(conversationWorkspaceRoot(process.env, 'A'.repeat(90)+'x', keys[0]),
      conversationWorkspaceRoot(process.env, 'A'.repeat(90)+'y', keys[0]));
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'old.txt'), 'old');
    for (const [n, key] of keys.entries()) {
      conv.appendMessage(key, id, { role: 'user', content: key, at: n+1 }, { createTitle: key });
      fs.mkdirSync(dirs[n], { recursive: true });
      fs.writeFileSync(path.join(dirs[n], key+'.txt'), key);
      fs.utimesSync(dirs[n], aged, aged);
      const job = { id: 'job-'+key, convId: id, workspaceKey: key, username: key.split('-')[0] };
      jobs.journalWrite(job as Parameters<ChatJobManager['journalWrite']>[0], 'test', 'media', { owner: key });
      fs.utimesSync(path.join(jdir, journalName(key,id)+'.ndjson'), aged, aged);
    }
    assert.equal(await conv.purgeOrphanWorkspaces(), 0);
    assert.equal(planOrphanJournalPrune(jdir, conv.allIds(true)).files.length, 0);
    const survivors = [path.join(old, 'old.txt'), ...dirs.slice(1).map((dir, i) => path.join(dir, keys[i+1]+'.txt'))];
    const fileState = () => survivors.map(f => {
      const { ino, size, mtimeMs } = fs.statSync(f);
      return { ino, size, mtimeMs };
    });
    const before = fileState();
    for (const key of keys) {
      const hits = await queryWorkspaceFiles(authOf(key), { convId: id });
      assert.deepEqual(hits.files.map(f => f.path), [key+'.txt']);
      await checkJournal(key, id);
    }
    const fork = await request(keys[0], '/fork', { convId: id });
    assert.equal(fork.status, 200);
    const { id: copyId } = await fork.json() as { id: string };
    assert.ok(copyId && copyId !== id);
    assert.equal((await request(keys[0], '/conversations/delete', { ids: [id] })).status, 200);
    assert.equal((await request(keys[0], '/journal?convId=' + id)).status, 404);
    assert.equal((await request(keys[1], '/journal?convId=' + copyId)).status, 404);
    await checkJournal(keys[0], copyId);
    assert.equal(fs.existsSync(dirs[0]), false);
    assert.equal(fs.existsSync(path.join(jdir, journalName(keys[0],id)+'.ndjson')), false);
    assert.equal(await conv.purgeOrphanWorkspaces(), 0);
    assert.deepEqual(fileState(), before);
    for (const key of keys.slice(1)) await checkJournal(key, id);
    assert.deepEqual(planOrphanJournalPrune(jdir, conv.allIds(true)).files, []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (prev == null) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
