/**
 * 对话里点停止（Windows）：强制结束拦不住，引擎正按着 Ctrl 或左键时来不及松手，之后用户每次点击都带着 Ctrl。
 * 这一轮能动鼠标键盘的，先留一小会儿让它看到停止标记自己松键；别的照旧马上结束。
 * 子进程和结束进程树的命令都是桩，在哪个系统上都能跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 真机上不可能有的进程号。 */
let fakePid = 2_100_000_000;

class StubChild extends EventEmitter {
  readonly pid = ++fakePid;
  readonly signals: unknown[] = [];
  killed = false;
  exitCode: number | null = null;
  signalCode = null;
  kill(signal?: unknown): boolean { this.signals.push(signal); this.killed = true; return true; }
  quit(): void { this.exitCode = 0; this.emit('exit', 0, null); }
}

test('这一轮开了「操作电脑」就先等引擎松键，自己退了不再强制结束；没开的照旧马上结束', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cancel-win-'));
  const savedData = process.env.OWLAGENT_APP_DATA;
  const realExec = cp.execFile;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  process.env.OWLAGENT_APP_DATA = tmp;
  const killed: number[] = [];
  const children = new Map<number, StubChild>();
  Reflect.set(cp, 'execFile', (file: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
    assert.equal(file, 'taskkill');
    killed.push(Number(args.at(-1)));
    children.get(Number(args.at(-1)))?.quit();
    cb(null, '');
  });
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const jobs: ChatJob[] = [];
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    Object.assign(mgr, { emit: () => undefined, journalWrite: () => undefined, journalAppend: () => undefined });
    const stop = (id: string, act: boolean): StubChild => {
      const child = new StubChild();
      children.set(child.pid, child);
      const job: ChatJob = {
        id, username: 'A', workspaceKey: 'A', profileDir: 'default', convId: id, model: 'm', lines: [], done: false, subs: new Set(),
        child: child as EventEmitter as ChildProcess,
        spawnOpts: {
          username: 'A', workspaceKey: 'A', profileDir: 'default', convId: id, model: 'm', engineDir: '.', py: 'python', childEnv: {},
          payload: { providers: [], memory: null, messages: [], ...(act ? { allow_operate_act: true } : {}) },
        },
      };
      (mgr as unknown as { jobs: Map<string, ChatJob> }).jobs.set(id, job);
      jobs.push(job);
      assert.equal(mgr.cancel(id, 'A'), true);
      assert.equal(child.killed, true, '当场就要记成已停，常驻工位才不会把下一句话派给它');
      return child;
    };

    const plain = stop('plain', false);
    await sleep(50);
    assert.deepEqual(killed, [plain.pid], '没开的不多等');

    const polite = stop('polite', true);
    await sleep(100);
    assert.equal(killed.length, 1, '要给它时间松键');
    polite.quit();
    const stuck = stop('stuck', true);
    await sleep(900);
    assert.deepEqual(killed, [plain.pid, stuck.pid], '自己退了的不再动；等满了还没退的照样结束');
  } finally {
    for (const j of jobs) j.done = true;
    Object.defineProperty(process, 'platform', realPlatform);
    Reflect.set(cp, 'execFile', realExec);
    syncBuiltinESMExports();
    if (savedData === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = savedData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
