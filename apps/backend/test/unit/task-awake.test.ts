import test from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createTaskAwakeGuard } from '../../src/runtime/task-awake.js';

function fakeRequest() {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdin, stdout, kills: 0, kill() { this.kills++; return true; } });
  return child;
}

test('持续忙碌才申请系统唤醒，多个任务共享，旧请求的迟到事件不会释放下一次请求', () => {
  const requests: ReturnType<typeof fakeRequest>[] = [];
  const guard = createTaskAwakeGuard(() => '', () => {
    const child = fakeRequest();
    requests.push(child);
    return child;
  }, true);
  guard.sample(true, 1);
  guard.sample(false, 5000);
  guard.sample(true, 5500);
  guard.sample(true, 10_000);
  assert.equal(requests.length, 0);
  guard.sample(true, 12_000);
  assert.equal(guard.state(), 'starting');
  const first = requests[0];
  first.stdout.write('1');
  assert.equal(guard.state(), 'active');
  guard.sample(true, 120_000);
  assert.equal(requests.length, 1);
  guard.sample(false, 121_000);
  assert.equal(guard.state(), 'idle');
  assert.ok(first.stdin.writableEnded);
  guard.sample(true, 125_000);
  guard.sample(true, 132_000);
  const second = requests[1];
  second.stdout.write('1');
  first.emit('close', 0, null);
  assert.equal(guard.state(), 'active');
  guard.close();
  guard.close();
  assert.ok(second.stdin.writableEnded);
  second.emit('close', 0, null);
  guard.sample(true, 150_000);
  guard.sample(true, 170_000);
  assert.equal(requests.length, 2);
});

test('控制进程不可用时继续运行作业，限频重试，关闭选项完全不启动子进程', () => {
  let starts = 0;
  const launch = (): never => { starts++; throw new Error('unsupported'); };
  for (const enabled of [false, true]) {
    const guard = createTaskAwakeGuard(() => '', launch, enabled);
    guard.sample(true, 0);
    for (let i = 1; i <= 60; i++) guard.sample(true, i * 3000);
    assert.equal(starts, Number(enabled));
    assert.equal(guard.state(), enabled ? 'unavailable' : 'disabled');
    guard.sample(true, 307_000);
    guard.close();
    assert.equal(starts, enabled ? 2 : 0);
  }
});

test('无回应或提前退出的控制进程不能误报已唤醒，管道报错不会引发主进程退出', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cause of ['close', 'timeout', 'pipe']) {
    const child = fakeRequest();
    const guard = createTaskAwakeGuard(() => '', () => child, true);
    guard.sample(true, 0);
    guard.sample(true, 7000);
    if (cause === 'timeout') t.mock.timers.tick(10_001);
    if (cause === 'close') child.emit('close', 0, null);
    if (cause === 'pipe') child.stdin.emit('error', new Error('EPIPE'));
    assert.equal(guard.state(), 'unavailable');
    t.mock.timers.tick(3100);
    assert.equal(child.kills, cause === 'close' ? 0 : 1);
    child.emit('close', 0, null);
    guard.close();
  }
});
