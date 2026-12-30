/* 日志少噪声（2026-09-27 第三份本机自检 F-21）：
   ① 写盘告警线：小文件（< 64KB）默认 200 毫秒才记（Windows 上小文件刷盘本就二三十毫秒）、大文件照旧 20 毫秒；
      显式配了 OWLAGENT_PERSIST_WARN_MS 就不分大小一律照配；
   ② 代登期间的对话自动保存：同一会话 5 分钟内第一次逐条记、后面的只计数、到点记一条合并（次数与最后一次时刻都在）；
      别的写操作照旧逐条记。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic, readJsonSafe } from '../../src/core/safe-store.js';
import { persistWarnMsFor, PERSIST_WARN_SMALL_BYTES, PERSIST_WARN_SMALL_MS_DEFAULT, PERSIST_WARN_MS_DEFAULT, PERSIST_WARN_MS_PER_MB } from '../../src/core/persist-timing.js';
import { auditImpersonation, _noteImpersonatedAutosaveForTest } from '../../src/auth/middleware.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('写盘告警线：小文件 200 毫秒、大文件 20 毫秒起按大小放宽；显式配了一律照配', () => {
  const old = process.env.OWLAGENT_PERSIST_WARN_MS;
  try {
    delete process.env.OWLAGENT_PERSIST_WARN_MS;
    assert.equal(persistWarnMsFor(4652), PERSIST_WARN_SMALL_MS_DEFAULT, '4.6KB 的告警台账：200 毫秒才算停顿');
    assert.equal(PERSIST_WARN_SMALL_MS_DEFAULT, 200);
    // 2026-09-27 系统体检：大文件按大小放宽（每兆多给 10 毫秒）——976KB 的记忆库写 21 毫秒、9MB 的技能库写 66 毫秒都不是停顿；
    //   64KB 起步仍是 20 毫秒左右，真停顿（几百毫秒）照样记
    assert.equal(persistWarnMsFor(PERSIST_WARN_SMALL_BYTES), 21, '64KB：20 毫秒起步');
    assert.equal(PERSIST_WARN_MS_DEFAULT, 20);
    assert.equal(PERSIST_WARN_MS_PER_MB, 10);
    assert.ok(persistWarnMsFor(976_561) > 21.1, '976KB 的记忆库写 21 毫秒不再记');
    assert.ok(persistWarnMsFor(8_758_818) > 66.5 && persistWarnMsFor(8_758_818) < 236, '9MB 的技能库写 66 毫秒不记；真停顿（236 毫秒）照样记');
    process.env.OWLAGENT_PERSIST_WARN_MS = '0';
    assert.equal(persistWarnMsFor(10), 0, '显式配了：不分大小一律照配');
    process.env.OWLAGENT_PERSIST_WARN_MS = ' ';
    assert.equal(persistWarnMsFor(10), PERSIST_WARN_SMALL_MS_DEFAULT, '空着＝没配');
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_PERSIST_WARN_MS;
    else process.env.OWLAGENT_PERSIST_WARN_MS = old;
  }
});

test('接在真写盘上：小文件卡四十来毫秒不记，大文件卡同样久照记', () => {
  const keys = ['OWLAGENT_PERSIST_WARN_MS', 'OWLAGENT_PERSIST_WARN_COOLDOWN_MS', 'OWLAGENT_RENAME_BASE_MS'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-lnt-'));
  const warns: string[] = [];
  const origErr = process.stderr.write;
  const origRename = fs.renameSync;
  const origNow = globalThis.performance.now;
  const times = [0, 1, 2, 3, 4, 44, 100, 101, 102, 103, 104, 144];
  let tick = 0;
  let busy = 0;
  delete process.env.OWLAGENT_PERSIST_WARN_MS;
  process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS = '0';
  process.env.OWLAGENT_RENAME_BASE_MS = '40';
  // 真实磁盘和重试仍执行；只把分段计时固定成两次相同的 44ms，避免并发压测把总耗时推过 200ms、改变这道题的题意。
  Object.assign(globalThis.performance, { now: () => times[Math.min(tick++, times.length - 1)] });
  Object.assign(process.stderr, {
    write: (s: string | Uint8Array, ...rest: unknown[]): boolean => {
      if (String(s).includes('落盘停顿')) {
        warns.push(String(s));
        return true;
      }
      return (origErr as (...a: unknown[]) => boolean).call(process.stderr, s, ...rest);
    },
  });
  Object.assign(fs, {
    renameSync: (a: fs.PathLike, b: fs.PathLike): void => {
      if (busy-- > 0) throw Object.assign(new Error('EBUSY: 测试注入'), { code: 'EBUSY' });
      origRename(a, b);
    },
  });
  try {
    busy = 1;
    writeJsonAtomic(path.join(dir, 'alerts-lnt.json'), { a: 'x'.repeat(4000) });
    assert.equal(warns.length, 0, `4KB 的小文件卡 44 毫秒：不记（实得 ${warns.join(' | ')}）`);
    busy = 1;
    writeJsonAtomic(path.join(dir, 'big-lnt.json'), { a: 'x'.repeat(PERSIST_WARN_SMALL_BYTES + 1000) });
    assert.equal(warns.length, 1, '大文件卡同样久：照记（会话库这类的停顿照样盯着）');
    assert.match(warns[0], /"totalMs":44,"warnMs":21\b/, '同一 44ms 在大文件阈值之上');
    assert.match(warns[0], /"renameMs":40\b/, '其中 40ms 来自被占用后的重试');
    assert.equal(readJsonSafe<{ a: string }>(path.join(dir, 'alerts-lnt.json'), { a: '' }).a.length, 4000, '写盘本身照旧成功');
  } finally {
    Object.assign(fs, { renameSync: origRename });
    Object.assign(process.stderr, { write: origErr });
    Object.assign(globalThis.performance, { now: origNow });
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 只截住带本测试专用标记（-lnt）的日志行，其余照常写出——测试框架自己的结果消息也走这条流，绝不能吞。 */
function captureStdout(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = process.stdout.write;
  Object.assign(process.stdout, {
    write: (s: string | Uint8Array, ...rest: unknown[]): boolean => {
      if (String(s).includes('-lnt')) {
        lines.push(String(s));
        return true;
      }
      return (orig as (...a: unknown[]) => boolean).call(process.stdout, s, ...rest);
    },
  });
  return { lines, restore: () => Object.assign(process.stdout, { write: orig }) };
}

test('代登期间的对话自动保存：第一次逐条记，后面只计数，到点记一条合并（次数、最后一次都在）', async () => {
  const cap = captureStdout();
  try {
    for (let i = 0; i < 5; i += 1) _noteImpersonatedAutosaveForTest('管理员', '世昌', '/api/chat/conversations/c1-lnt', 150);
    _noteImpersonatedAutosaveForTest('管理员', '世昌', '/api/chat/conversations/c2-lnt', 150);
    const first = cap.lines.filter((l) => l.includes('代登·写操作') && !l.includes('合并'));
    assert.equal(first.length, 2, '每个会话第一次都逐条记（c1、c2 各一条）');
    await sleep(260);
    const merged = cap.lines.filter((l) => l.includes('自动保存合并'));
    assert.equal(merged.length, 1, 'c1 后面 4 次合成一条；c2 只有一次，不多记');
    assert.match(merged[0], /"times":4/);
    assert.match(merged[0], /conversations\/c1-lnt/);
    assert.match(merged[0], /lastAt/);
  } finally {
    cap.restore();
  }
});

test('别的写操作照旧逐条记', () => {
  const cap = captureStdout();
  try {
    const res = { locals: { auth: { username: '世昌', impersonatedBy: '管理员' } } } as Partial<Response> as Response;
    let nexts = 0;
    for (let i = 0; i < 3; i += 1) {
      auditImpersonation({ method: 'POST', path: '/api/chat/send-lnt' } as Request, res, () => { nexts += 1; });
    }
    auditImpersonation({ method: 'GET', path: '/api/chat/conversations/c9-lnt' } as Request, res, () => { nexts += 1; });
    assert.equal(nexts, 4, '中间件照常放行');
    assert.equal(cap.lines.filter((l) => l.includes('/api/chat/send-lnt')).length, 3, '发消息这类写操作一条不合并');
    assert.equal(cap.lines.filter((l) => l.includes('c9-lnt')).length, 0, '读操作本就不记');
  } finally {
    cap.restore();
  }
});
