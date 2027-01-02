import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { creativeGate } from '../../src/core/fair-gate.js';
import { backgroundWorkCount } from '../../src/runtime/inflight.js';
import { ensurePreviewProxy, previewCachePath } from '../../src/studio/preview-proxy.js';

class Transcoder extends EventEmitter {
  readonly stdout = new PassThrough();
  stopped = false;
  constructor(readonly args: string[]) { super(); }
  finish(code = 0) {
    fs.writeFileSync(this.args.at(-1)!, 'complete');
    this.stdout.end('frame=2\nprogress=end\n');
    this.emit('close', code);
  }
  kill() {
    this.stopped = true;
    this.emit('close', null);
  }
}

test('预览排队按账号共享限额，慢速视频继续，卡死让位，改过的素材可再转', async (t) => {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'owl-proxy-'));
  const prev = process.env.OWLAGENT_PREVIEW_CONCURRENCY;
  const original = cp.spawn;
  const children: Transcoder[] = [];
  let now = 0;
  const minute = () => { now += 60_000; t.mock.timers.tick(60_000); };
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    process.env.OWLAGENT_PREVIEW_CONCURRENCY = '1';
    const gate = creativeGate('preview');
    const base = backgroundWorkCount();
    assert.equal(gate.maxConcurrency, 1);
    Reflect.set(cp, 'spawn', (_exe: string, args: string[]) => {
      const c = new Transcoder(args);
      children.push(c);
      return c;
    });
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.mock.method(performance, 'now', () => now);
    const sources = ['甲', '乙', '丙'].map(name => {
      const src = path.join(dir, name, '工位.mkv');
      fs.mkdirSync(path.dirname(src));
      fs.writeFileSync(src, name);
      return src;
    });
    const [a, b, c] = sources;
    const first = ensurePreviewProxy(dir, a);
    assert.equal(first, ensurePreviewProxy(dir, a));
    const stalled = ensurePreviewProxy(dir, b);
    const replaced = ensurePreviewProxy(dir, c);
    await turn();
    assert.equal(backgroundWorkCount(), base + 3);
    assert.equal(children.length, 1);
    assert.equal(gate.waitingCount, 2);
    assert.match(children[0].args.join(' '), /force_divisible_by=2/);
    for (let i = 1; i <= 60; i++) {
      children[0].stdout.write('fra');
      children[0].stdout.write('me=' + i + '\r\n');
      minute();
    }
    assert.equal(children[0].stopped, false);
    children[0].finish();
    assert.equal(await first, true);
    await turn();
    assert.equal(children.length, 2);
    for (let i = 0; i < 32; i++) {
      children[1].stdout.write('frame=1\nprogress=continue\n');
      minute();
    }
    assert.equal(children[1].stopped, true);
    assert.equal(await stalled, false);
    await turn();
    assert.equal(children.length, 3);
    fs.writeFileSync(c, '新素材，不可发布旧画面');
    children[2].finish();
    assert.equal(await replaced, false);
    assert.equal(fs.existsSync(previewCachePath(dir, c)), false);
    assert.equal(await ensurePreviewProxy(dir, b), false, '同一份故障素材有退避');
    assert.equal(children.length, 3);
    fs.writeFileSync(b, '已更换素材');
    const fixed = ensurePreviewProxy(dir, b);
    await turn();
    assert.equal(children.length, 4);
    children[3].finish();
    assert.equal(await fixed, true);
    assert.equal(gate.activeCount + gate.waitingCount, 0);
    assert.equal(backgroundWorkCount(), base);
    assert.equal(fs.readdirSync(path.dirname(previewCachePath(dir, a))).some(f => f.includes('.tmp-')), false);
  } finally {
    Reflect.set(cp, 'spawn', original);
    syncBuiltinESMExports();
    if (prev === undefined) delete process.env.OWLAGENT_PREVIEW_CONCURRENCY;
    else process.env.OWLAGENT_PREVIEW_CONCURRENCY = prev;
    if (path.dirname(fs.realpathSync(dir)) === parent) fs.rmSync(dir, { recursive: true, force: true });
  }
});
