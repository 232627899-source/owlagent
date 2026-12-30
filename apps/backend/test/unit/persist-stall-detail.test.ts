// 「落盘停顿」告警看得出卡了多久、慢在哪一步（2026-09-27 云端自检 F-06：搜日志只看到「file… bytes… string…」就被截断，
//   看不出停了多久；写入和刷盘并在一个数里，分不清是磁盘慢还是文件被占用在重试）。钉死：
//   ① 卡了多久、阈值多少、最慢的是哪一步排在最前面；刷盘、建目录单独列出；原有各段字段照旧都在；
//   ② 改名撞「被占用」重试过：写明重试了几次，最慢那步点名是改名被占用；退避用尽改复制覆盖也写明；
//   ③ 写盘本身一字不变：内容照旧、临时文件照旧清掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic, writeTextAtomic, renameWithRetry, readJsonSafe, slowestPart } from '../../src/core/safe-store.js';

const ENV_KEYS = ['OWLAGENT_PERSIST_WARN_MS', 'OWLAGENT_PERSIST_WARN_COOLDOWN_MS', 'OWLAGENT_RENAME_RETRIES', 'OWLAGENT_RENAME_BASE_MS'] as const;

function withEnv(env: Partial<Record<(typeof ENV_KEYS)[number], string>>, body: (warns: string[], dir: string) => void, busyTimes = 0): void {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persist-stall-'));
  const warns: string[] = [];
  const origWrite = process.stderr.write;
  const origRename = fs.renameSync;
  let calls = 0;
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, env);
  Object.assign(process.stderr, {
    write: (s: string | Uint8Array): boolean => {
      if (String(s).includes('[WARN]')) warns.push(String(s));
      return true;
    },
  });
  Object.assign(fs, {
    renameSync: (a: fs.PathLike, b: fs.PathLike): void => {
      calls += 1;
      if (calls <= busyTimes) throw Object.assign(new Error('EBUSY: 测试注入'), { code: 'EBUSY' });
      origRename(a, b);
    },
  });
  try {
    body(warns, dir);
  } finally {
    Object.assign(fs, { renameSync: origRename });
    Object.assign(process.stderr, { write: origWrite });
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const stallLine = (warns: string[]): string => {
  const hit = warns.filter((w) => w.includes('落盘停顿'));
  assert.equal(hit.length, 1, `应恰好一条落盘停顿（实得 ${hit.length} 条）`);
  return hit[0];
};
const noTmpLeft = (dir: string): boolean => fs.readdirSync(dir).every((x) => !x.includes('.tmp-'));

test('卡了多久、阈值、最慢一步排最前；刷盘与建目录单列；原有各段照旧', () => {
  withEnv({ OWLAGENT_PERSIST_WARN_MS: '0', OWLAGENT_PERSIST_WARN_COOLDOWN_MS: '0' }, (warns, dir) => {
    const f = path.join(dir, 'a.json');
    writeJsonAtomic(f, { v: '内容' });
    const line = stallLine(warns);
    assert.match(line, /落盘停顿 \{"totalMs":[\d.]+,"warnMs":0,"slowest":"(建目录|序列化|写入|刷盘|改名)","file":"a\.json"/);
    for (const k of ['bytes', 'stringifyMs', 'writeMs', 'fsyncMs', 'renameMs', 'mkdirMs']) assert.match(line, new RegExp(`"${k}":[\\d.]+`), k);
    assert.doesNotMatch(line, /renameRetries|renameCopied/);
    assert.deepEqual(readJsonSafe(f, null), { v: '内容' });
    assert.ok(noTmpLeft(dir));
  });
});

test('改名被占用重试过：写明次数，最慢那步点名改名被占用', () => {
  withEnv({ OWLAGENT_PERSIST_WARN_MS: '0', OWLAGENT_PERSIST_WARN_COOLDOWN_MS: '0', OWLAGENT_RENAME_BASE_MS: '40' }, (warns, dir) => {
    const f = path.join(dir, 'b.token');
    writeTextAtomic(f, 'x');
    const line = stallLine(warns);
    // 2026-10-18：原先还断言「slowest 必是改名」——CI 慢盘上 fsync 148ms > 注入的改名 120ms，那条当场红（纯环境时序，不是回归）。
    //   最慢谁属由「哪个数最大」决定，改由纯函数 slowestPart 的单测钉死（见文件末尾）；这里只钉与磁盘快慢无关的事实。
    assert.match(line, /"renameMs":[\d.]+/, '改名耗时必须在读数里');
    assert.match(line, /"renameRetries":2/);
    assert.doesNotMatch(line, /renameCopied/);
    assert.equal(fs.statSync(f).size, 1, '内容照旧写进去了');
    assert.ok(noTmpLeft(dir));
  }, 2);
});

test('退避用尽改复制覆盖：告警写明；返回值如实报重试次数与是否复制', () => {
  withEnv({ OWLAGENT_PERSIST_WARN_MS: '0', OWLAGENT_PERSIST_WARN_COOLDOWN_MS: '0', OWLAGENT_RENAME_RETRIES: '1', OWLAGENT_RENAME_BASE_MS: '40' }, (warns, dir) => {
    const f = path.join(dir, 'c.json');
    writeJsonAtomic(f, [1, 2]);
    const line = stallLine(warns);
    // 同上：最慢谁属交给 slowestPart 单测；这里只钉「复制覆盖」这件事被如实记下
    assert.match(line, /"renameCopied":true/);
    assert.match(line, /"renameRetries":1,"renameCopied":true/);
    assert.deepEqual(readJsonSafe(f, null), [1, 2]);
    assert.ok(noTmpLeft(dir));
  }, 99);
  withEnv({}, (_warns, dir) => {
    const src = path.join(dir, 'src.tmp');
    fs.writeFileSync(src, 'y');
    assert.deepEqual(renameWithRetry(src, path.join(dir, 'dst')), { retries: 0, copied: false });
  });
});

test('没超阈值：一条都不打（默认阈值照旧）', () => {
  withEnv({ OWLAGENT_PERSIST_WARN_MS: '600000' }, (warns, dir) => {
    writeJsonAtomic(path.join(dir, 'd.json'), { ok: true });
    assert.equal(warns.filter((w) => w.includes('落盘停顿')).length, 0);
  });
});

// —— 最慢那步的点名（纯函数·2026-10-18）——
//   为什么不靠真跑磁盘：CI 那次红就是因为慢盘上 fsync 148ms > 注入的改名 120ms，
//   「谁最慢」被环境翻转。这里直接喂数字，钉住三种点名的原文。
test('slowestPart：改名被占用重试 → 点名里带次数；复制覆盖 → 带「后改复制覆盖」', () => {
  assert.equal(slowestPart(1, 2, 120, { retries: 2 }), '改名（文件被占用、重试 2 次）');
  assert.equal(slowestPart(1, 2, 120, { retries: 1, copied: true }), '改名（文件被占用、重试 1 次后改复制覆盖）');
});

test('slowestPart：刷盘更慢就点「刷盘」，改名没重试就叫「改名」', () => {
  assert.equal(slowestPart(1, 200, 120, { fsyncMs: 150 }), '刷盘');
  assert.equal(slowestPart(1, 10, 5, {}), '写入');
  assert.equal(slowestPart(1, 10, 5, { retries: 0, fsyncMs: 0 }), '写入');
});
