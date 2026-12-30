/* 2026-10-18 审查（P1-2）：外部通道/接口服务跑引擎时只等子进程 close，引擎挂死则永不 settle、
   共享名额永不归还（池满后网页对话一起饿死）。本闸钉引擎侧看门狗的三条口径：
   ①有输出就不杀（长任务不误杀）；②连续零输出到点只杀一次；③stop 之后不再触发。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { runEngineChatText } from '../../src/core/engine-run.js';
import { startEngineNoProgressWatchdog } from '../../src/core/no-progress.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('有输出就刷新计时：tick 之间 touch 一次 → 永不判卡死', async () => {
  let stalls = 0;
  const w = startEngineNoProgressWatchdog(() => { stalls += 1; }, { idleMs: 60, tickMs: 20 });
  for (let i = 0; i < 8; i++) { await sleep(15); w.touch(); }
  w.stop();
  assert.equal(stalls, 0, '一直在出字的任务绝不能被误杀');
});

test('连续零输出到点 → 只触发一次', async () => {
  let stalls = 0;
  const w = startEngineNoProgressWatchdog(() => { stalls += 1; }, { idleMs: 40, tickMs: 15 });
  await sleep(160);
  w.stop();
  assert.equal(stalls, 1, '判卡死只报一次，不反复回调');
});

test('stop 之后不再触发（收尾路径清干净）', async () => {
  let stalls = 0;
  const w = startEngineNoProgressWatchdog(() => { stalls += 1; }, { idleMs: 30, tickMs: 10 });
  w.stop();
  await sleep(120);
  assert.equal(stalls, 0);
});

test('onStall 自己抛错不外溢（看门狗绝不连累收尾）', async () => {
  const w = startEngineNoProgressWatchdog(() => { throw new Error('boom'); }, { idleMs: 20, tickMs: 10 });
  await sleep(80);
  w.stop();
  assert.ok(true, '没抛到外面就算过');
});

test('一次性引擎调用给了 idleMs：一直没输出就结束并标明卡住，半截正文留着；一直有输出的，总时长再长也不动它', async (t) => {
  const realSpawn = cp.spawn;
  t.after(() => { Reflect.set(cp, 'spawn', realSpawn); syncBuiltinESMExports(); });
  /** 每隔 40 毫秒吐一行，吐完 lines 之后：ends 就正常退出，否则再也不出声。 */
  const run = (lines: object[], ends: boolean) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough().resume(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 2_000_500_000, kill: () => true });
    Reflect.set(cp, 'spawn', () => child);
    syncBuiltinESMExports();
    void (async () => {
      for (const line of lines) { await sleep(40); child.stdout.write(JSON.stringify(line) + '\n'); }
      if (ends) child.emit('close', 0, null);
    })();
    return runEngineChatText({}, { idleMs: 200 });
  };
  const busy = await run([...Array.from({ length: 12 }, () => ({ type: 'status', text: '在查资料' })), { type: 'delta', text: '说完了' }], true);
  assert.deepEqual([busy.text, busy.error, busy.stalled], ['说完了', undefined, undefined], '总共跑了半秒多，远超 200 毫秒，但一直有动静');
  const stuck = await run([{ type: 'delta', text: '说到一半' }], false);
  assert.deepEqual([stuck.text, stuck.stalled], ['说到一半', true]);
  assert.ok(stuck.error);
});
