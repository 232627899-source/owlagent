import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { liveChecks } from '../../../../发行工具/verify-unix.mjs';
import { writeManifest } from '../../../../scripts/package-manifest.mjs';

// 验收器读取真实的临时安装目录和文件清单。进程、端口和响应全部由本场景提供。
async function exercise(platform, options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-验收 ')));
  try {
    const root = path.join(dir, '安装 位置');
    const home = path.join(dir, '主 目录');
    const put = (name, value = 'sample') => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, value);
      return file;
    };
    const version = { product: 'OwlAgent', version: '0.1.0', builtAt: '2026-12-27T07:00:00Z' };
    const html = '<script src="/assets/app.js"></script>';
    const node = put('runtime/node/bin/node');
    put('owlagent.sh');
    put('owlagent-version.json', JSON.stringify(version));
    put('data/app/.token');
    put('data/app/seed-state.json', '{}');
    put('app/apps/frontend/dist/index.html', html);
    put('app/apps/frontend/dist/assets/app.js');
    fs.mkdirSync(home);
    const backup = path.join(home, 'test.zip');
    fs.writeFileSync(backup, 'backup');
    const outside = path.join(dir, 'other');
    fs.writeFileSync(outside, 'outside');
    const sibling = root + '-copy';
    fs.writeFileSync(sibling, 'another install');
    writeManifest(root);

    const events = [], issues = [], signals = [];
    let second = false;
    const failure = new Error('本轮首次异常');
    const owner = () => (second ? options.laterUid : options.uid) ?? 1000;
    const id = { image: node, commandLine: node + ' --test', createdAt: 50000, startMark: platform === 'linux' ? 'boot:5000' : undefined };
    const tools = {
      isSinglePid: (pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff,
      posixProcessTable() {
        if (options.noTable) return null;
        if (options.empty) return [];
        return [{ pid: 42 }, ...(options.left ? [{ pid: 71, command: node }] : [])];
      },
      posixListeners: () => new Map([[43210, 70]]),
      posixProcessIdentity(pid) {
        if (pid === 70) return id;
        if (options.missing || (second && options.gone)) return null;
        if (options.foreign || (second && options.changed)) return { ...id, image: outside };
        if (options.sibling) return { ...id, image: sibling };
        if (options.escape) return { ...id, image: root + path.sep + '..' + path.sep + 'other' };
        return second ? { ...id, ...options.later } : id;
      },
    };
    const host = {
      process: { platform, arch: 'arm64', pid: 42, getuid: () => 1000, geteuid: () => 1000, kill: (...args) => signals.push(args) },
      procStatus: () => 'Uid:\t1000\t' + owner() + '\t1000\t1000\n',
      procExe: () => options.otherExe ? outside : node,
      tools: () => tools, freePort: () => 43210, sleep: async () => {},
      spawn() {
        events.push('start');
        if (options.startThrows) throw failure;
        return { once() {}, kill: () => signals.push('invalid child') };
      },
      spawnSync(file, args) {
        if (file === '/bin/ps') return { status: options.noUid ? 1 : 0, stdout: '   1000  ' + owner() + '\n' };
        const command = args[0];
        if (command === 'start' || command === 'stop') events.push(command);
        if (command === 'start' && options.startThrows) throw failure;
        if (command === 'stop' && options.stopThrows) throw Error('停止失败');
        const stdout = command === 'status' ? '{"state":"HOT"}' : command === '--dry-run' ? (second ? 'LAUNCH-JUDGE=COLD' : 'LAUNCH-JUDGE=HOT') : '';
        const status = command === 'start' && options.timeout ? null :
          (command === 'start' && options.startFails) || (command === 'stop' && options.stopFails) ? 1 : 0;
        return { status, stdout };
      },
      check(name, ok) {
        if (name === '停止后没有残留进程') {
          second = true;
          if (options.replaced) {
            fs.renameSync(node, node + '.old');
            put('runtime/node/bin/node');
          }
        }
        if (!ok) issues.push(name);
        return !!ok;
      },
      waitHealth() {
        if (options.waitThrows) throw failure;
        return { status: 200, json: { product: 'OwlAgent', alive: true, ready: !options.waitFails } };
      },
      request(port, route) {
        if (port !== 43210) throw Error('未使用隔离端口');
        if (route === '/api/health') { events.push('port'); if (options.portThrows) throw Error('探活失败'); return null; }
        if (route === '/api/version') return { status: 200, json: { ...version, buildAt: version.builtAt } };
        if (route === '/') return { status: 200, body: Buffer.from(html) };
        if (route === '/assets/app.js') return { status: 200, type: 'javascript', body: Buffer.from('sample') };
        return { json: { targetDir: home, ok: true, file: backup } };
      },
    };
    const call = liveChecks(root, '', { HOME: home, TMPDIR: dir }, options.direct ? 'direct' : 'launcher', 'arm64', host);
    if (options.startThrows || options.waitThrows) await assert.rejects(call, (e) => e === failure);
    else await call;
    return { events, issues, signals };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

test('验收器在启动、就绪或收尾失败时尝试停止且不覆盖原始错误', async () => {
  for (const [options, expected] of [
    [{ startFails: true }, ['启动']], [{ timeout: true }, ['启动']],
    [{ waitFails: true }, ['服务就绪']], [{ waitFails: true, stopFails: true }, ['服务就绪', '停止']],
    [{ startFails: true, stopFails: true }, ['启动', '停止']], [{ waitThrows: true }, []],
    [{}, []], [{ stopFails: true }, ['停止']], [{ startThrows: true }, []],
    [{ startThrows: true, stopThrows: true }, ['停止']], [{ waitThrows: true, stopThrows: true }, ['停止']],
    [{ startThrows: true, portThrows: true }, ['端口已经放开']],
    [{ startThrows: true, stopThrows: true, portThrows: true }, ['停止', '端口已经放开']],
    [{ startFails: true, left: true }, ['启动', '停止后没有残留进程']],
  ]) {
    const result = await exercise('darwin', options);
    assert.deepEqual(result.events, ['start', 'stop', 'port']);
    assert.deepEqual(result.issues, expected, JSON.stringify(options));
    assert.deepEqual(result.signals, []);
  }
  for (const startThrows of [true, false]) {
    const result = await exercise('linux', { direct: true, startThrows });
    assert.deepEqual(result.events, ['start', 'port']);
    assert.ok(result.issues.includes('停止'));
    assert.deepEqual(result.signals, []);
  }
});

for (const platform of ['darwin', 'linux']) test(platform + ' 清理须二次核对同用户、安装目录、实际映像和进程身份', async () => {
  const clean = await exercise(platform);
  assert.deepEqual(clean.issues, []);
  assert.deepEqual(clean.signals, []);
  const valid = await exercise(platform, { left: true });
  assert.deepEqual(valid.issues, ['停止后没有残留进程']);
  assert.deepEqual(valid.signals, [[71, 'SIGKILL']]);
  for (const options of [
    { foreign: true }, { noTable: true }, { empty: true }, { missing: true }, { sibling: true }, { escape: true },
    { uid: 0 }, { laterUid: 2000 }, { gone: true }, { changed: true },
    { later: { createdAt: 50100 } }, { later: { commandLine: 'another' } }, { replaced: true },
    ...(platform === 'linux' ? [{ otherExe: true }, { later: { startMark: 'boot:7000' } }] : [{ noUid: true }]),
  ]) {
    const result = await exercise(platform, { left: true, ...options });
    assert.deepEqual(result.issues, ['停止后没有残留进程'], JSON.stringify(options));
    assert.deepEqual(result.signals, [], JSON.stringify(options));
  }
});
