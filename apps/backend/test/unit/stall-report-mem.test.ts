/**
 * 2026-09-24 自检 R02：卡死现场的内存数字要说对。
 *   9/19 那次现场写着「堆已用 7MB / 4288MB（0%）」——那是看门狗线程自己的堆（工作线程里量 heapUsed 只算本线程），
 *   主线程真正的堆一个字没记；常驻 18.8GB 是整进程的真值。现在：常驻标明「实时·整进程」，看门狗线程的堆标明不是主线程的，
 *   另给主线程最后一次心跳时的堆 / 堆外 / ArrayBuffer，以及卡住前主线程声明过的「已知重活」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStallReport } from '../../src/runtime/loop-watchdog.js';

const base = { ageMs: 1_201_000, stallMs: 30_000, pid: 4584, at: 1_790_000_000_000 };

test('现场：常驻标「整进程·实时」、看门狗线程的堆标明不是主线程的；原有字段一个不少', () => {
  const body = renderStallReport({ ...base, mem: { rssMB: 18844, heapUsedMB: 7, heapLimitMB: 4288, ratio: 0.001 }, snapshot: null });
  assert.ok(body.includes('rssMB=18844') && body.includes('heapUsedMB=7'), '原有两个读数照旧在');
  assert.ok(body.includes('整进程常驻') && body.includes('实时'));
  assert.ok(body.includes('不是主线程的'), '看门狗线程的堆必须标明，不许再冒充主线程');
});

test('现场：快照里有主线程内存与已知重活 → 一并写出；老快照（没有这两项）照旧能出现场', () => {
  const snap = {
    at: base.at - 1_200_000,
    busy: 1,
    breakdown: { scheduled: 1 },
    logDir: null,
    entry: 'index.js',
    mem: { heapUsedMB: 312, externalMB: 17800, arrayBuffersMB: 17750 },
    busyReason: '备份打包（工作线程起不来，退回主线程打包）',
  };
  const body = renderStallReport({ ...base, mem: { rssMB: 18844, heapUsedMB: 7, heapLimitMB: 4288, ratio: 0 }, snapshot: snap });
  assert.ok(body.includes('堆已用 312MB') && body.includes('堆外 external 17800MB') && body.includes('ArrayBuffer 17750MB'), '主线程三项内存');
  assert.ok(body.includes('已知重活：备份打包'), '卡住前声明过的已知重活写明是它');
  const old = { at: base.at - 5000, busy: 0, breakdown: {}, logDir: null, entry: '' };
  const body2 = renderStallReport({ ...base, mem: { rssMB: 600, heapUsedMB: 7, heapLimitMB: 4288, ratio: 0 }, snapshot: old });
  assert.ok(!body2.includes('主线程内存') && !body2.includes('已知重活'), '老快照没有这两项：不编数字');
});
