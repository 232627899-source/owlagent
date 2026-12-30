// 「文件夹整理成知识库」用例共用的假提取引擎：说什么、什么时候退出，都由用例决定。不起真的 Python 进程。
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Vault } from '../../../src/core/vault.js';
import { ModelStore } from '../../../src/models/store.js';

let fakePid = 2_000_300_000; // 真机上不可能有的进程号：停引擎会按进程号查进程树，绝不能碰到真进程

export class FakeEngine extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly pid = ++fakePid;
  exitCode: number | null = null;
  input = '';
  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => { this.input += d.toString('utf8'); });
  }
  kill(): boolean { return true; }
  say(event: Record<string, unknown>): void { this.stdout.write(JSON.stringify(event) + '\n'); }
  batch(seq: number, filesDone: number, text = `第${seq}批原文`): void { this.say({ type: 'batch', seq, files: [`资料${seq}.docx`], text, files_done: filesDone }); }
  /** 进程没了。和真进程一样：吐过的话都被读走了才算关闭，读取被压着时 close 也跟着等。 */
  exit(code: number): void {
    this.exitCode = code;
    this.stdout.once('end', () => this.emit('close', code, null));
    this.stdout.end();
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function waitFor(what: string, ok: () => boolean, ms = 6_000): Promise<void> {
  for (const end = Date.now() + ms; !ok();) {
    if (Date.now() > end) assert.fail('等不到：' + what);
    await sleep(10);
  }
}

/** 临时数据根、配好的模型，加上每起一个引擎就多一个的 engines。用例结束全部还原。 */
export function fakeKbEngines(t: TestContext, conc = 4): { root: string; engines: FakeEngine[]; models: ModelStore } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kbtask-'));
  const engines: FakeEngine[] = [];
  const realSpawn = cp.spawn;
  // 假引擎的进程号也会记进台账（runtime/engine-pids.ts）。不指到临时目录，就会写进这台电脑真正的数据目录。
  const env = { OWLAGENT_KB_MAX_CONC: String(conc), OWLAGENT_APP_DATA: root };
  const before = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  Reflect.set(cp, 'spawn', () => { const c = new FakeEngine(); engines.push(c); return c; });
  syncBuiltinESMExports();
  t.after(() => {
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    for (const [k, v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('u', { type: 'openai-compatible', name: 'M', baseURL: 'https://api.deepseek.com/v1', models: ['m'], apiKey: 'K' });
  return { root, engines, models };
}

/** 把正在跑的这个任务的模型调用攥在手里：哪一批什么时候做完，由用例说了算。 */
export function heldModel(mgr: object, id: string): Map<number, (text: string) => void> {
  const held = new Map<number, (text: string) => void>();
  const rt = (Reflect.get(mgr, 'runtimes') as Map<string, { cache?: unknown }>).get(id);
  assert.ok(rt, '前提：任务在跑');
  rt.cache = { get: (prompt: string) => new Promise<string>((resolve) => { held.set(Number(/第(\d+)批原文/.exec(prompt)?.[1]), resolve); }) };
  return held;
}
