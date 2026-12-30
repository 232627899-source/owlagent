import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';
import * as alerts from '../../src/core/alerts.js';

type FailureState = {
  failures: number;
  lastError: string;
  nextAttemptAt: number;
  timer: NodeJS.Timeout | null;
};
type PersistDriver = {
  persistAppend(job: ChatJob, line: string): void;
  persistFlush(file?: string): void;
  persistRemove(id: string): void;
  persistBuf: Map<string, string[]>;
  persistBufBytes: number;
  persistTimer: NodeJS.Timeout | null;
  persistFailures?: Map<string, FailureState>;
};
type Clock = { now(): number; advance(ms: number): void };

async function withManager(
  run: (mgr: ChatJobManager, drv: PersistDriver, tmp: string, clock: Clock) => void | Promise<void>,
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-persist-retry-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  const realNow = Date.now;
  let now = realNow();
  process.env.OWLAGENT_APP_DATA = tmp;
  Date.now = () => now;
  alerts._resetAlertsForTest();
  alerts.initAlerts(tmp);
  const mgr = new ChatJobManager(new MemoryStore(tmp));
  const drv = Object.create(ChatJobManager.prototype) as PersistDriver;
  Object.assign(drv, mgr);
  try {
    await run(mgr, drv, tmp, { now: () => now, advance: (ms) => { now += ms; } });
  } finally {
    if (drv.persistTimer) clearTimeout(drv.persistTimer);
    for (const state of drv.persistFailures?.values() || []) {
      if (state?.timer) clearTimeout(state.timer);
    }
    drv.persistBuf.clear();
    Date.now = realNow;
    alerts._resetAlertsForTest();
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function interceptAppends(shouldFail: (file: string) => boolean) {
  const real = fs.appendFileSync;
  const calls: Array<{ file: string; chunk: string }> = [];
  fs.appendFileSync = ((file: unknown, data: unknown, ...rest: unknown[]) => {
    const name = String(file);
    const chunk = String(data);
    calls.push({ file: name, chunk });
    if (shouldFail(name)) throw Object.assign(new Error('EPERM: 测试注入落盘失败'), { code: 'EPERM' });
    return Reflect.apply(real, fs, [file, data, ...rest]);
  }) as typeof fs.appendFileSync;
  return { calls, restore: () => { fs.appendFileSync = real; } };
}

function job(id: string): ChatJob {
  return { id } as ChatJob;
}

function rows(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

const delta = (text: string) => JSON.stringify({ type: 'delta', text });
const end = JSON.stringify({ type: 'end' });

test('P1-14 第一次 EPERM、第二次成功：全部事件恰好一次且顺序不变', async () => {
  await withManager(async (_mgr, drv, tmp, clock) => {
    const file = path.join(tmp, 'chat-jobs', 'retry-once.ndjson');
    const events = [delta('甲'), delta('乙'), delta('丙')];
    let deny = true;
    const fault = interceptAppends((name) => deny && name === file);
    try {
      for (const line of events) drv.persistAppend(job('retry-once'), line);
      drv.persistFlush(file);
      deny = false;
      clock.advance(60_000);
      drv.persistFlush(file);
      drv.persistFlush(file);
      assert.deepEqual(rows(file), events.map((line) => JSON.parse(line) as Record<string, unknown>));
      assert.equal(fault.calls.filter((c) => c.file === file).length, 2, '失败后只重试这一批，不多写也不漏写');
    } finally {
      fault.restore();
    }
  });
});

test('P1-14 delta 写失败后，后续 end 不得越过失败批形成假完整记录', async () => {
  await withManager(async (_mgr, drv, tmp, clock) => {
    const file = path.join(tmp, 'chat-jobs', 'retry-end.ndjson');
    let deny = true;
    const fault = interceptAppends((name) => deny && name === file);
    try {
      drv.persistAppend(job('retry-end'), delta('不能丢的正文'));
      drv.persistFlush(file);
      deny = false;
      clock.advance(60_000);
      drv.persistAppend(job('retry-end'), end);
      assert.deepEqual(rows(file), [{ type: 'delta', text: '不能丢的正文' }, { type: 'end' }]);
    } finally {
      fault.restore();
    }
  });
});

test('P1-14 一个文件持续失败不阻塞另一个文件落盘', async () => {
  await withManager(async (_mgr, drv, tmp, clock) => {
    const fileA = path.join(tmp, 'chat-jobs', 'retry-a.ndjson');
    const fileB = path.join(tmp, 'chat-jobs', 'retry-b.ndjson');
    let deny = true;
    const fault = interceptAppends((name) => deny && name === fileA);
    try {
      drv.persistAppend(job('retry-a'), delta('A'));
      drv.persistAppend(job('retry-b'), delta('B'));
      drv.persistFlush();
      assert.deepEqual(rows(fileB), [{ type: 'delta', text: 'B' }]);
      assert.equal(fault.calls.filter((c) => c.file === fileA).length, 1);
      drv.persistFlush();
      assert.equal(fault.calls.filter((c) => c.file === fileA).length, 1, '退避期内不反复打失败文件，也不影响其它文件');
      deny = false;
      clock.advance(60_000);
      drv.persistFlush(fileA);
      assert.deepEqual(rows(fileA), [{ type: 'delta', text: 'A' }]);
    } finally {
      fault.restore();
    }
  });
});

test('P1-14 持续失败产生无正文告警，退避定时器 unref，恢复后清告警', async () => {
  await withManager(async (_mgr, drv, tmp, clock) => {
    const file = path.join(tmp, 'chat-jobs', 'retry-alert.ndjson');
    const secret = '绝不能出现在告警里的正文';
    let deny = true;
    const fault = interceptAppends((name) => deny && name === file);
    try {
      drv.persistAppend(job('retry-alert'), delta(secret));
      drv.persistFlush(file);
      drv.persistFlush(file);
      assert.equal(fault.calls.filter((c) => c.file === file).length, 1, '退避期内不立即重试');
      clock.advance(60_000);
      drv.persistFlush(file);
      clock.advance(60_000);
      drv.persistFlush(file);

      const key = 'chat-job-persist:retry-alert';
      const issue = alerts.issues().find((item) => item.key === key);
      assert.ok(issue, '连续失败必须进入健康告警');
      assert.ok(!JSON.stringify(issue).includes(secret), '告警与元信息都不得泄露事件正文');
      const state = drv.persistFailures?.get(file);
      assert.equal(state?.failures, 3);
      assert.match(state?.lastError || '', /EPERM/);
      assert.ok((state?.nextAttemptAt || 0) > clock.now(), '每文件记录下一次可重试时刻');
      assert.equal(state?.timer?.hasRef(), false, '失败重试定时器不得吊住进程');

      deny = false;
      clock.advance(60_000);
      drv.persistFlush(file);
      assert.equal(alerts.issues().some((item) => item.key === key), false, '写盘恢复后清除告警');
      assert.deepEqual(rows(file), [{ type: 'delta', text: secret }]);
      assert.equal(drv.persistFailures?.has(file), false);
    } finally {
      fault.restore();
    }
  });
});

test('P1-14 persistRemove 先冲刷；带失败批时不得 unlink，恢复后可再清理', async () => {
  await withManager(async (_mgr, drv, tmp, clock) => {
    const id = 'retry-remove';
    const file = path.join(tmp, 'chat-jobs', `${id}.ndjson`);
    const header = JSON.stringify({ __meta__: { id, username: 'u', workspaceKey: 'u', profileDir: 'default', convId: 'c', model: 'm' } });
    fs.writeFileSync(file, header + '\n');
    let deny = true;
    const fault = interceptAppends((name) => deny && name === file);
    try {
      drv.persistAppend(job(id), delta('待写但不能丢'));
      drv.persistRemove(id);
      assert.equal(fs.existsSync(file), true, '失败批仍待写时唯一副本必须保留');
      assert.deepEqual(rows(file), [JSON.parse(header) as Record<string, unknown>]);
      deny = false;
      clock.advance(60_000);
      drv.persistRemove(id);
      assert.equal(fs.existsSync(file), false, '恢复后先写完再删除，不允许遗留待写批');
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(fs.existsSync(file), false, '删除后定时器不得把文件补写回来');
    } finally {
      fault.restore();
    }
  });
});
