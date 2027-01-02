/* 2026-10-18 审查（P1-5）：盘上作业留档原来只在启动时扫一次——24/7 常驻进程里，关页/断网留下的作业
   永远不出盘也不出索引（重启一次才回收）。本闸钉运行期清理用同一把尺：已送达 1 天 / 未接走 7 天 / 坏文件就地清。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanPersistedDir, sweepPersistedDir, startPersistedSweep } from '../../src/chat/job-restore.js';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { ConversationStore } from '../../src/chat/conversations.js';

type ReconcileDriver = {
  conversations: ConversationStore;
  reconcileJobToConversation(job: ChatJob): boolean;
};

function realReconcile(conversations: ConversationStore): (job: ChatJob) => boolean {
  const manager = Object.create(ChatJobManager.prototype) as ReconcileDriver;
  manager.conversations = conversations;
  return (job) => manager.reconcileJobToConversation(job);
}

const DAY = 24 * 60 * 60 * 1000;

function writeJob(dir: string, id: string, opts: { acked?: boolean; broken?: boolean; ageMs?: number; events?: unknown[] } = {}): string {
  const f = path.join(dir, `${id}.ndjson`);
  const meta = JSON.stringify({ __meta__: { id, username: 'u', workspaceKey: 'u', profileDir: '', convId: 'c', model: 'm' } });
  const end = JSON.stringify({ type: 'end' });
  const ack = JSON.stringify({ __ack__: 1 });
  const body = opts.broken ? 'not-json-at-all\n' : [meta, ...(opts.events ?? [{ type: 'delta', text: 'hi' }]).map((event) => JSON.stringify(event)), end, ...(opts.acked ? [ack] : [])].join('\n') + '\n';
  fs.writeFileSync(f, body, 'utf8');
  const t = (Date.now() - (opts.ageMs ?? 0)) / 1000;
  fs.utimesSync(f, t, t);
  return f;
}

test('sweepPersistedDir：未接走超 7 天清、已送达超 1 天清、新的与坏文件各自照尺处理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-sweep-'));
  try {
    const old = writeJob(dir, 'old-unacked', { ageMs: 8 * DAY });
    const acked = writeJob(dir, 'old-acked', { acked: true, ageMs: 2 * DAY });
    const fresh = writeJob(dir, 'fresh-unacked', { ageMs: 1 * DAY });
    const broken = writeJob(dir, 'broken', { broken: true, ageMs: 0 });
    const { removed } = sweepPersistedDir(dir);
    assert.deepEqual(removed.sort(), ['old-acked', 'old-unacked']);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(acked), false);
    assert.equal(fs.existsSync(fresh), true, '7 天内、还没人接走的必须留着（晚刷新/关机过夜不丢）');
    assert.equal(fs.existsSync(broken), false, '坏文件已移出正常扫描');
    assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('broken.ndjson.corrupt-'), '坏文件必须留证隔离，不能删除唯一副本'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startPersistedSweep：到点回调被清掉的 id，且 stop 后不再跑', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-sweep2-'));
  try {
    writeJob(dir, 'old-unacked', { ageMs: 8 * DAY });
    const seen: string[][] = [];
    const timer = startPersistedSweep(dir, (ids) => seen.push(ids), { everyMs: 20 });
    await new Promise((r) => setTimeout(r, 90));
    clearInterval(timer);
    assert.ok(seen.length >= 1, '到点必须真跑过');
    assert.deepEqual(seen[0], ['old-unacked']);
    const runs = seen.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(seen.length, runs, 'clearInterval 之后不再回调');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-10 事件完整但未 finish：无订阅恢复恰好补一条，重复扫描不重复', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-reconcile-'));
  try {
    const jobsDir = path.join(root, 'chat-jobs');
    fs.mkdirSync(jobsDir);
    writeJob(jobsDir, 'complete-before-finish');
    const conversations = new ConversationStore(root);
    const reconcile = realReconcile(conversations);
    const scan = scanPersistedDir(jobsDir, 50, reconcile);
    assert.equal(scan.jobs.length, 1);
    assert.equal(scan.indexed.length, 0);
    assert.equal(scan.interrupted, 0);
    const messages = conversations.getOne('u', 'c')?.messages || [];
    assert.equal(messages.filter((m) => m.role === 'assistant' && m.jobId === 'complete-before-finish' && m.content === 'hi').length, 1);
    assert.equal(scanPersistedDir(jobsDir, 50, reconcile).jobs.length, 1);
    assert.equal(conversations.getOne('u', 'c')?.messages.filter((m) => m.role === 'assistant').length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('会话恢复时按作业补齐来源和统计，多轮重扫不重复，不回退已保存的正文', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-sources-'));
  try {
    const dir = path.join(root, 'chat-jobs');
    fs.mkdirSync(dir);
    const store = new ConversationStore(root);
    const scan = () => scanPersistedDir(dir, 50, realReconcile(store));
    const stats = { mem: 1, kb: 0, skill: 0, memTruncated: false, kbTruncated: true, empty: false };
    const memory = { source: 'mem', ref: '同名', note: '本轮', score: 0.75 };
    const web = { source: 'web', ref: '同名', title: '网页标题' };
    // 旧记录中的非字符串字段不能用于拼接去重键，也不能清掉原记录。
    // 老记录来自未校验的历史 JSON，来源类型可能不是字符串。
    const legacy = JSON.parse('{"source":{"toString":null},"ref":"旧记录"}');
    const start = { type: 'sources', items: [memory], stats };
    const answer = { type: 'delta', text: '答复' };

    // 只有来源、没有正文或产物的空回合仍不单独落库。
    writeJob(dir, 'empty', { events: [start] });
    scan();
    assert.equal(store.getOne('u', 'c')?.messages.length ?? 0, 0);

    // 客户端先提交带来源的空助手。后端完成后补上正文和新来源，不能覆盖已有记录。
    assert.ok(store.appendMessageDurable('u', 'c', {
      role: 'assistant', content: '', at: 1, jobId: 'early', sources: [legacy, memory], sourceStats: stats,
    }));
    writeJob(dir, 'early', { events: [
      start, { type: 'sources', items: [{ ...memory, note: '重复' }, web, web] }, answer,
    ] });
    scan();
    const first = store.getOne('u', 'c')!.messages;
    assert.equal(first.length, 1);
    assert.equal(first[0].content, '答复');
    assert.deepEqual(first[0].sources, [legacy, memory, web]);
    assert.deepEqual(first[0].sourceStats, stats);

    // 后端先有完整正文、客户端在重试前关页。重放作业时仅补缺少的来源。
    assert.ok(store.appendMessageDurable('u', 'c', {
      role: 'assistant', content: '答复已扩展', at: 2, jobId: 'missed',
    }));
    writeJob(dir, 'missed', { events: [start, answer] });
    writeJob(dir, 'plain');
    scan();
    const revision = store.getOne('u', 'c')!.revision;
    scan();
    const recovered = new ConversationStore(root).getOne('u', 'c')!;
    assert.equal(recovered.revision, revision);
    assert.equal(recovered.messages.length, 3);
    const repaired = recovered.messages.find((m) => m.jobId === 'missed')!;
    assert.equal(repaired.content, '答复已扩展');
    assert.deepEqual(repaired.sources, [memory]);
    assert.deepEqual(repaired.sourceStats, stats);
    const plain = recovered.messages.find((m) => m.jobId === 'plain')!;
    assert.equal(plain.sources, undefined);
    assert.equal(plain.sourceStats, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('浏览器未提交时服务端保存来源，过滤无效字段，跨事件去重后仍保留超过 40 条的来源', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-source-limit-'));
  try {
    const dir = path.join(root, 'chat-jobs');
    fs.mkdirSync(dir);
    const stats = { mem: 0, kb: 1, skill: 0, memTruncated: false, kbTruncated: false, empty: false };
    const first = { source: 'kb-own', ref: '文档', score: 0 };
    const sources = Array.from({ length: 60 }, (_, i) => ({ source: 'web', ref: '网页-' + i }));
    writeJob(dir, 'standalone', { events: [
      { type: 'sources', items: [null, {}, { source: 'web', ref: ' ' }, { source: 'other', ref: '未知' },
        { ...first, raw: '不保存' }, first], stats: { ...stats, raw: '不保存' } },
      ...sources.map((item) => ({ type: 'sources', items: [item, item] })),
      { type: 'delta', text: '完成' },
    ] });
    const store = new ConversationStore(root);
    const scan = () => scanPersistedDir(dir, 50, realReconcile(store));
    scan();
    const revision = store.getOne('u', 'c')!.revision;
    scan();
    const recovered = new ConversationStore(root).getOne('u', 'c')!;
    assert.equal(recovered.revision, revision);
    assert.equal(recovered.messages.length, 1);
    assert.deepEqual(recovered.messages[0].sources, [first, ...sources]);
    assert.deepEqual(recovered.messages[0].sourceStats, stats);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-10 超过内存上限也先真实对账，所有作业各只有一条权威副本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-reconcile-cap-'));
  try {
    const jobsDir = path.join(root, 'chat-jobs');
    fs.mkdirSync(jobsDir);
    for (let i = 0; i < 52; i++) writeJob(jobsDir, `over-cap-${String(i).padStart(2, '0')}`, { ageMs: i * 1000 });
    const conversations = new ConversationStore(root);
    const scan = scanPersistedDir(jobsDir, 50, realReconcile(conversations));
    assert.equal(scan.jobs.length, 50);
    assert.equal(scan.indexed.length, 2);
    assert.equal(new Set([...scan.jobs.map((j) => j.id), ...scan.indexed.map((m) => m.id)]).size, 52);
    const messages = conversations.getOne('u', 'c')?.messages || [];
    assert.equal(messages.filter((m) => m.role === 'assistant').length, 52);
    assert.equal(new Set(messages.map((m) => m.jobId)).size, 52);
    scanPersistedDir(jobsDir, 50, realReconcile(new ConversationStore(root)));
    assert.equal(new ConversationStore(root).getOne('u', 'c')?.messages.filter((m) => m.role === 'assistant').length, 52);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-10 过期记录对账失败保留唯一 NDJSON，成功后才允许清理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-reconcile-failure-'));
  try {
    const jobsDir = path.join(root, 'chat-jobs');
    fs.mkdirSync(jobsDir);
    const file = writeJob(jobsDir, 'retention-after-reconcile', { ageMs: 8 * DAY });
    const conversations = new ConversationStore(root);
    const durable = conversations.appendMessageDurable.bind(conversations);
    let fail = true;
    Object.assign(conversations, {
      appendMessageDurable: (...args: Parameters<ConversationStore['appendMessageDurable']>) => {
        if (fail) return false;
        return durable(...args);
      },
    });
    const reconcile = realReconcile(conversations);
    const blocked = scanPersistedDir(jobsDir, 50, reconcile);
    assert.deepEqual(blocked.indexed.map((m) => m.id), ['retention-after-reconcile']);
    assert.equal(fs.existsSync(file), true, '没有权威副本时不得清理唯一事件记录');
    assert.equal(conversations.getOne('u', 'c'), undefined);
    fail = false;
    const fresh = Date.now() / 1000;
    fs.utimesSync(file, fresh, fresh);
    assert.equal(scanPersistedDir(jobsDir, 50, reconcile).jobs.length, 1);
    assert.equal(conversations.getOne('u', 'c')?.messages.filter((m) => m.jobId === 'retention-after-reconcile').length, 1);
    const expired = (Date.now() - 8 * DAY) / 1000;
    fs.utimesSync(file, expired, expired);
    assert.deepEqual(sweepPersistedDir(jobsDir, Date.now(), reconcile).removed, ['retention-after-reconcile']);
    assert.equal(fs.existsSync(file), false);
    assert.equal(new ConversationStore(root).getOne('u', 'c')?.messages.filter((m) => m.role === 'assistant').length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('断电截断半行时能接着读，偏移不跳位，再启动不重复追加中断说明', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-jobs-torn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'torn.ndjson');
  fs.writeFileSync(file, [
    JSON.stringify({ __meta__: { id: 'torn', username: 'u', convId: 'c', assistantAt: 1700000123456 } }),
    JSON.stringify({ type: 'delta', text: '已完成的前半段' }),
    '{"type":"delta","text":"断',
  ].join('\n'));
  const read = () => scanPersistedDir(dir, 10).jobs[0];
  const first = read();
  const frames = first.lines.map(line => JSON.parse(line));
  assert.equal(frames[0].text, '已完成的前半段');
  assert.equal(frames[1].type, 'status', '损坏帧也保留一个偏移量');
  assert.equal(frames.at(-1).type, 'end');
  assert.equal(frames.filter(f => f.type === 'end').length, 1);
  assert.equal(first.assistantAt, 1700000123456);
  const length = fs.statSync(file).size;
  assert.deepEqual(read().lines, first.lines);
  assert.equal(fs.statSync(file).size, length);
});

test('回复正文里的 __ack__ 不是送达回执，启动扫描和每小时清理使用相同规则', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [{ type: 'delta', text: '__ack__' }, { type: 'status', __ack__: 1, text: '运行中' }];
  const file = writeJob(dir, 'not-acked', { events, ageMs: 2 * DAY });
  assert.deepEqual(sweepPersistedDir(dir).removed, []);
  const scan = scanPersistedDir(dir, 1);
  assert.equal(scan.jobs.length, 1);
  assert.equal(scan.jobs[0].ackedEnd, false);
  assert.equal(scan.jobs[0].lines.length, 3);
  assert.equal(fs.existsSync(file), true);
});

test('在途任务的留档即使时间异常也不做中断修复和删除', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = writeJob(dir, 'running', { ageMs: 9 * DAY });
  const before = fs.statSync(file);
  const reads = t.mock.method(fs, 'readFileSync');
  assert.deepEqual(sweepPersistedDir(dir, Date.now(), () => true, id => id === 'running').removed, []);
  assert.equal(reads.mock.calls.some(call => call.arguments[0] === file), false);
  const after = fs.statSync(file);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('已返回结果后、正式会话写入前重启，带回原回复时间和实际模型，不采信多余字段', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-model-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conv = new ConversationStore(dir);
  const jobs = path.join(dir, 'chat-jobs');
  fs.mkdirSync(jobs);
  const replyModel = { provider: '业务服务', model: 'test-vision', fallback: true };
  const data = [
    { __meta__: { id: 'end', username: 'alice', workspaceKey: 'a', convId: 'c', assistantAt: 1700000123456 } },
    { type: 'delta', text: '答复' },
    { type: 'end', replyModel: { ...replyModel, extra: 'drop' } },
  ];
  fs.writeFileSync(path.join(jobs, 'end.ndjson'), data.map(o => JSON.stringify(o, null, 0).replaceAll('":', '": ')).join('\n'));
  const scan = scanPersistedDir(jobs, 10, realReconcile(conv));
  assert.equal(scan.interrupted, 0);
  assert.equal(scan.jobs[0].lines.at(-1), JSON.stringify({ type: 'end', replyModel }));
  const msg = conv.getOne('a', 'c')?.messages[0];
  assert.equal(msg?.at, 1700000123456);
  assert.deepEqual(msg.replyModel, replyModel);
  assert.equal(conv.getOne('b', 'c'), undefined);
});
