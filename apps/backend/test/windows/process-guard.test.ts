// RWR-O04 · 进程守卫（单元级·真跑）：单实例锁 / 心跳接管 / 停止目标逐项核对（PID 复用与档案替换绝不误杀）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ProcessGuard, readSupervisorLock, supervisorMissing } from '../../src/runtime/process-guard.js';
import { tryInstanceLock } from '../../../../scripts/instance-lock.mjs';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-o04-'));
}

// 第一个进程停在「已检查、即将写档案」之间。第二个进程此时真的去争抢，
// 等它返回，第一个进程才能提交。双方都报出结果前不退出，不靠随机延时碰运气。
const raceGuard = `
  import fs from 'node:fs';
  import path from 'node:path';
  import { ProcessGuard } from ${JSON.stringify(new URL('../../src/runtime/process-guard.ts', import.meta.url).href)};
  const [root, role] = process.argv.slice(1);
  const file = path.join(root, 'backend-guard.json');
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const wait = (name) => {
    const until = Date.now() + 20000;
    while (!fs.existsSync(path.join(root, name))) {
      if (Date.now() > until) throw new Error('进程未到达同步点 ' + name);
      Atomics.wait(pause, 0, 0, 10);
    }
  };
  const write = fs.writeFileSync, rename = fs.renameSync;
  let paused = false;
  function hold() {
    if (paused) return;
    paused = true;
    write(path.join(root, 'committing'), '');
    wait('second');
  }
  if (role === 'first') {
    fs.renameSync = (src, dst) => {
      if (dst === file) hold();
      return rename(src, dst);
    };
    fs.writeFileSync = (target, data, options) => {
      if (target !== file || options?.flag !== 'wx') return write(target, data, options);
      const fd = fs.openSync(file, 'wx', options.mode);
      try {
        hold(); // 独占创建完成、JSON 还没写进去的瞬间
        write(fd, data);
      } finally { fs.closeSync(fd); }
    };
  } else wait('committing');
  const guard = new ProcessGuard(root, { port: 1 });
  try {
    const acquired = guard.acquire();
    process.stdout.write('acquired=' + acquired + '\\n');
    write(path.join(root, role), '');
    if (role === 'second') wait('first');
  } finally { guard.release(); }
`;

for (const stale of [true, false]) {
  test('两个独立进程同时' + (stale ? '接管旧档案' : '首次启动') + '，只有一个能进入账号初始化', async () => {
    const dir = tmpRoot();
    try {
      if (stale) fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({
        pid: 99_999_999, token: 'a'.repeat(24), image: process.execPath, startedAt: 1, heartbeatAt: 1,
      }));
      const run = (role: string) => new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', raceGuard, dir, role], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000,
          env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_AGENT_DATA: path.join(dir, 'agent') },
        });
        let error = '', output = '';
        child.stdout.on('data', (chunk) => { output += String(chunk); });
        child.stderr.on('data', (chunk) => { error += String(chunk); });
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve(output) : reject(new Error(role + ' 退出码 ' + code + ' ' + error)));
      });
      const roles = ['first', 'second'];
      const results = await Promise.allSettled(roles.map(run));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      assert.deepStrictEqual(results.map(result => result.status === 'fulfilled' && result.value.trim().split('\n').filter(line => line.startsWith('acquired='))), [['acquired=true'], ['acquired=false']]);
      assert.ok(!fs.readdirSync(dir).some((name) => name.startsWith('backend-guard.json')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('写入者中途退出能恢复，活写入者不因超时丢锁，重复释放不误删后来者', async () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'backend-guard.json');
  const lockUrl = new URL('../../../../scripts/instance-lock.mjs', import.meta.url).href;
  const script = `
    import { tryInstanceLock } from ${JSON.stringify(lockUrl)};
    if (!tryInstanceLock(process.argv[1])) process.exit(2);
    console.log('ready');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, file], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  try {
    await waitChildReady(child);
    fs.utimesSync(file + '.lck', 1, 1);
    assert.strictEqual(tryInstanceLock(file), null, '持有者活着时不能按锁文件年龄接管');
    await stopChild(child);
    const first = tryInstanceLock(file);
    assert.ok(first, '进程退出即允许回收');
    first();
    const second = tryInstanceLock(file);
    assert.ok(second);
    first();
    assert.strictEqual(tryInstanceLock(file), null, '旧持有者二次释放不影响后来的持有者');
    second();
    fs.mkdirSync(file + '.lck'); // 删除标记后、删除空目录前退出
    const last = tryInstanceLock(file);
    assert.ok(last);
    last();
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 观察真实文件的替换、删除和原位写入。失败时也不将包含停机令牌的档案正文带进日志。
function guardVersion(file: string) {
  const { ino, mtimeNs, size } = fs.statSync(file, { bigint: true });
  return { ino, mtimeNs, size };
}

test('档案提交尚未结束，旧实例不能写心跳或删除档案', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = tmpRoot();
  const file = path.join(dir, 'backend-guard.json');
  const guard = new ProcessGuard(dir);
  t.after(() => {
    guard.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.ok(guard.acquire());
  const record = guard.verifyStopTarget();
  assert.ok(record.ok);
  const version = () => guardVersion(file);
  const original = version();
  const unlock = tryInstanceLock(file);
  assert.ok(unlock);
  try {
    t.mock.timers.tick(10_000);
    assert.deepStrictEqual(version(), original);
    assert.ok(guard.verifyToken(record.token));
    guard.release();
    assert.deepStrictEqual(version(), original);
    assert.ok(new ProcessGuard(dir).verifyToken(record.token));
  } finally { unlock(); }
});

test('进程号和令牌相同，入口或映像已变化，心跳不覆盖异常记录，退出也不删除', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = tmpRoot();
  const file = path.join(dir, 'backend-guard.json');
  const guard = new ProcessGuard(dir);
  t.after(() => {
    guard.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.ok(guard.acquire());
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const change of [
    { image: path.join(dir, 'other.exe') },
    { entry: path.join(dir, 'other.js') },
    { processCreatedAt: original.processCreatedAt - 3_600_000, startMark: 'changed' },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...original, ...change }));
    const replaced = guardVersion(file);
    t.mock.timers.tick(20_000);
    assert.deepEqual(guardVersion(file), replaced, '不能用心跳把异常档案改成可停止');
    assert.equal(new ProcessGuard(dir).verifyStopTarget().ok, false);
  }
  // 同一身份恢复后可以续写心跳，但退出前仍需再核一次。
  fs.writeFileSync(file, JSON.stringify({ ...original, heartbeatAt: 1 }));
  const restored = guardVersion(file);
  t.mock.timers.tick(10_000);
  assert.notDeepEqual(guardVersion(file), restored);
  const live = new ProcessGuard(dir).verifyStopTarget();
  assert.ok(live.ok && live.heartbeatStaleMs < 10_000);
  fs.writeFileSync(file, JSON.stringify({ ...original, entry: path.join(dir, 'new.js') }));
  const other = guardVersion(file);
  guard.release();
  assert.deepEqual(guardVersion(file), other);
});

test('目录被短暂占用时重试释放，无法识别的目录保持原样', t => {
  const dir = tmpRoot();
  const file = path.join(dir, 'backend-guard.json');
  const lock = file + '.lck';
  const rmdir = fs.rmdirSync;
  let retries = 0;
  try {
    const unlock = tryInstanceLock(file);
    assert.ok(unlock);
    t.mock.method(fs, 'rmdirSync', (target: fs.PathLike) => {
      if (target === lock && retries++ === 0) throw Object.assign(new Error('占用中'), { code: 'EPERM' });
      rmdir(target);
    });
    unlock();
    assert.equal(retries, 2);
    fs.mkdirSync(lock);
    const other = path.join(lock, 'other.txt');
    fs.writeFileSync(other, '保留');
    const original = fs.statSync(other, { bigint: true });
    assert.throws(() => tryInstanceLock(file), /无法识别/);
    const kept = fs.statSync(other, { bigint: true });
    assert.deepStrictEqual([kept.ino, kept.size, kept.mtimeNs], [original.ino, original.size, original.mtimeNs]);
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(lock)]);
  } finally {
    t.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读取守卫遇到磁盘错误，不得当成空目录接管', t => {
  const dir = tmpRoot();
  const file = path.join(dir, 'backend-guard.json');
  const read = fs.readFileSync;
  try {
    fs.writeFileSync(file, '原内容');
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      if (args[0] === file) throw Object.assign(new Error('读取失败'), { code: 'EIO' });
      return read(...args);
    });
    assert.throws(() => new ProcessGuard(dir).acquire(), { code: 'EIO' });
    assert.equal(read(file, 'utf8'), '原内容');
  } finally {
    t.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acquire 成功写档案（PID/token/映像/心跳齐全）；verifyStopTarget 核验通过', () => {
  const dir = tmpRoot();
  try {
    const g = new ProcessGuard(dir);
    assert.strictEqual(g.acquire(), true);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'backend-guard.json'), 'utf8'));
    assert.strictEqual(rec.pid, process.pid);
    assert.match(rec.token, /^[0-9a-f]{24}$/);
    assert.ok(rec.image.includes('node'), '映像=当前 node');
    assert.ok(path.isAbsolute(rec.image), '必须记录完整映像路径，不是 node.exe basename');
    const expectedEntry = process.argv[1] && path.normalize(process.argv[1]);
    assert.strictEqual(rec.entry, expectedEntry && (process.platform === 'win32' ? expectedEntry.toLowerCase() : expectedEntry));
    assert.strictEqual(rec.cwd, process.cwd());
    assert.ok(rec.processCreatedAt > 0 && rec.processCreatedAt <= rec.startedAt);
    assert.ok(rec.heartbeatAt > 0);
    const v = g.verifyStopTarget();
    assert.strictEqual(v.ok, true);
    if (v.ok) {
      assert.strictEqual(v.pid, process.pid);
      assert.strictEqual(v.token, rec.token, '令牌只作为内存核验结果交给本机停止调用方');
    }
    g.release();
    assert.strictEqual(g.verifyStopTarget().ok, false, '释放后不再有停止目标');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('守卫档案被替换（映像不符）→ verifyStopTarget 拒绝（绝不对其动手）', () => {
  const dir = tmpRoot();
  try {
    const g = new ProcessGuard(dir);
    g.acquire();
    const f = path.join(dir, 'backend-guard.json');
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    rec.image = 'some-other-program.exe'; // 篡改：映像换成别人的
    rec.pid = process.pid;
    fs.writeFileSync(f, JSON.stringify(rec));
    const v = new ProcessGuard(dir).verifyStopTarget();
    assert.strictEqual(v.ok, false);
    if (!v.ok) assert.ok(v.reason.includes('image-mismatch'), v.reason);
    g.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PID 已死 / 无档案 → 拒绝并给原因（不退化为按端口）', () => {
  const dir = tmpRoot();
  try {
    assert.strictEqual(new ProcessGuard(dir).verifyStopTarget().ok, false); // 无档案
    const f = path.join(dir, 'backend-guard.json');
    fs.writeFileSync(f, JSON.stringify({ pid: 99999999, token: 'x', image: process.execPath, startedAt: 1, heartbeatAt: Date.now() }));
    const v = new ProcessGuard(dir).verifyStopTarget();
    assert.strictEqual(v.ok, false);
    if (!v.ok) assert.strictEqual(v.reason, 'pid-not-alive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('停止核验遇退出竞态：仅查询失败且 PID 已消失才算幂等，其余原因不放宽', () => {
  const dir = tmpRoot();
  try {
    const g = new ProcessGuard(dir);
    assert.strictEqual(g.acquire(), true);
    const aliveResults = [true, false, true, true];
    let aliveCalls = 0;
    Object.assign(g, {
      isAlive: () => aliveResults[Math.min(aliveCalls++, aliveResults.length - 1)],
      targetIdentity: () => ({ ok: false, reason: 'image-query-failed（模拟进程在查询前退出）' }),
    });
    const stopped = g.verifyStopTarget();
    assert.strictEqual(stopped.ok, false);
    if (!stopped.ok) assert.strictEqual(stopped.reason, 'pid-not-alive');

    Object.assign(g, { targetIdentity: () => ({ ok: false, reason: 'image-mismatch（仍须拒绝）' }) });
    const mismatch = g.verifyStopTarget();
    assert.strictEqual(mismatch.ok, false);
    if (!mismatch.ok) assert.ok(mismatch.reason.includes('image-mismatch'));

    Object.assign(g, { targetIdentity: () => ({ ok: false, reason: 'image-query-failed（存活但查询失败仍须拒绝）' }) });
    const unknown = g.verifyStopTarget();
    assert.strictEqual(unknown.ok, false);
    if (!unknown.ok) assert.ok(unknown.reason.includes('image-query-failed'));
    g.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T94 verifyToken：档案里的 token 通过；空/等长错值/长度不同/无档案一律拒（本机关停接口的唯一门槛）', () => {
  const dir = tmpRoot();
  try {
    assert.strictEqual(new ProcessGuard(dir).verifyToken('随便什么'), false, '无档案时任何令牌都不认');
    const g = new ProcessGuard(dir);
    assert.strictEqual(g.acquire(), true);
    const token = JSON.parse(fs.readFileSync(path.join(dir, 'backend-guard.json'), 'utf8')).token as string;
    assert.strictEqual(g.verifyToken(token), true, '档案里的 token 必须认');
    assert.strictEqual(new ProcessGuard(dir).verifyToken(token), true, '另开一个实例读档案也认（关停接口就是这么用的）');
    assert.strictEqual(g.verifyToken(''), false, '空令牌拒');
    assert.strictEqual(g.verifyToken(token + 'x'), false, '长度不同拒');
    assert.strictEqual(g.verifyToken('0'.repeat(token.length)), false, '等长但值不同拒');
    assert.strictEqual(g.verifyToken(undefined), false, '缺令牌拒');
    assert.strictEqual(g.verifyToken(12345), false, '非字符串拒');
    g.release();
    assert.strictEqual(g.verifyToken(token), false, '释放后档案没了，老令牌也不再认');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('单实例锁：活实例（心跳新鲜）在场 → 第二个 acquire 让位（false）；心跳超时（卡死）→ 接管（true）', () => {
  const dir = tmpRoot();
  try {
    const first = new ProcessGuard(dir);
    assert.strictEqual(first.acquire(), true);
    const second = new ProcessGuard(dir);
    assert.strictEqual(second.acquire(), false, '重复启动必须让位');
    // 模拟卡死：把心跳拨到 2 分钟前 → 第三个实例应接管
    const f = path.join(dir, 'backend-guard.json');
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    rec.heartbeatAt = Date.now() - 120_000;
    fs.writeFileSync(f, JSON.stringify(rec));
    const third = new ProcessGuard(dir);
    assert.strictEqual(third.acquire(), true, '卡死（心跳超时）允许接管');
    third.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-25-C basename / 创建时间 / 启动入口篡改分别拒绝，且原因准确', () => {
  const cases: Array<{ name: string; reason: string; mutate: (rec: any) => void }> = [
    { name: 'basename', reason: 'image-mismatch', mutate: (rec) => { rec.image = path.basename(process.execPath); } },
    { name: 'creation', reason: 'process-start-mismatch', mutate: (rec) => { rec.processCreatedAt = Date.now() + 60_000; } },
    { name: 'entry', reason: 'entry-mismatch', mutate: (rec) => { rec.entry = path.join(path.dirname(process.argv[1]), 'other-backend.js'); } },
  ];
  for (const c of cases) {
    const dir = tmpRoot();
    try {
      const g = new ProcessGuard(dir);
      assert.strictEqual(g.acquire(), true, c.name);
      const f = path.join(dir, 'backend-guard.json');
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
      c.mutate(rec);
      fs.writeFileSync(f, JSON.stringify(rec));
      const v = new ProcessGuard(dir).verifyStopTarget();
      assert.strictEqual(v.ok, false, c.name);
      if (!v.ok) assert.ok(v.reason.includes(c.reason), `${c.name}: ${v.reason}`);
      g.release();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('P1-25-C UTF-8 BOM 守卫仍可读取；原进程令牌被替换则立即拒绝', () => {
  const dir = tmpRoot();
  try {
    const g = new ProcessGuard(dir);
    g.acquire();
    const f = path.join(dir, 'backend-guard.json');
    const original = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(f, '\uFEFF' + original, 'utf8');
    assert.strictEqual(new ProcessGuard(dir).verifyStopTarget().ok, true, '合法 UTF-8 BOM 不该让正常停止能力消失');
    const rec = JSON.parse(original);
    rec.token = '0'.repeat(24);
    fs.writeFileSync(f, JSON.stringify(rec));
    const changed = g.verifyStopTarget();
    assert.strictEqual(changed.ok, false);
    if (!changed.ok) assert.ok(changed.reason.includes('token-mismatch'), changed.reason);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitChildReady(child: ReturnType<typeof spawn>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程 10 秒未就绪')), 10_000);
    child.stdout!.once('data', () => { clearTimeout(timer); resolve(); });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`子进程提前退出：${code}`)); });
  });
}

async function stopChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill();
  await exited;
}

test('P1-25-C 真实同 Node 外部 PID：完整映像相同但入口不同仍拒绝，且不动它', async () => {
  const dir = tmpRoot();
  const entry = path.join(dir, 'external entry.mjs');
  fs.writeFileSync(entry, "console.log('READY'); setInterval(() => {}, 1 << 30);\n");
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    await waitChildReady(child);
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({
      pid: child.pid, token: 'a'.repeat(24), image: process.execPath, startedAt: now, heartbeatAt: now,
    }));
    const v = new ProcessGuard(dir, { expectedEntry: path.join(dir, 'owned-backend', 'index.js') }).verifyStopTarget();
    assert.strictEqual(v.ok, false);
    if (!v.ok) assert.ok(v.reason.includes('entry-mismatch'), v.reason);
    assert.strictEqual(child.exitCode, null, 'verifyStopTarget 只做核验，绝不对外部 PID 动手');
    assert.strictEqual(child.killed, false);
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-25-C 相对入口按记录 cwd 解析：合法后端仍可核验通过', async () => {
  const dir = tmpRoot();
  const entryDir = path.join(dir, '后端 入口');
  fs.mkdirSync(entryDir);
  const entry = path.join(entryDir, 'index.js');
  fs.writeFileSync(entry, "console.log('READY'); setInterval(() => {}, 1 << 30);\n");
  const child = spawn(process.execPath, ['index.js'], { cwd: entryDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    await waitChildReady(child);
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({
      pid: child.pid, token: 'a'.repeat(24), image: process.execPath, startedAt: now, heartbeatAt: now,
      entry, cwd: entryDir,
    }));
    const v = new ProcessGuard(dir, { expectedEntry: entry }).verifyStopTarget();
    assert.strictEqual(v.ok, true, JSON.stringify(v));
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— T91 · 外层监督器锁读数（readSupervisorLock / supervisorMissing）：/api/health 与 30s 看护定时器共用的唯一真源 ——
//    这几条钉死的是「绝不新增误报」这条铁律 0 口径：没部署监督器的环境（开发直跑 / 全部 e2e / 干净环境验证）
//    一律不判失联；只有「锁在、但 pid 已死或心跳过期」才算失联。
function writeLock(dir: string, rec: unknown): void {
  fs.writeFileSync(path.join(dir, 'supervisor.lock'), typeof rec === 'string' ? rec : JSON.stringify(rec), 'utf8');
}

test('T91 readSupervisorLock：无锁文件 → exists=false / ageMs=-1，且**不判失联**（开发直跑、e2e、净室验证不许被打扰）', () => {
  const dir = tmpRoot();
  try {
    const s = readSupervisorLock(dir);
    assert.strictEqual(s.exists, false);
    assert.strictEqual(s.pid, null);
    assert.strictEqual(s.alive, false);
    assert.strictEqual(s.stale, false);
    assert.strictEqual(s.ageMs, -1);
    assert.strictEqual(s.launcher, '');
    assert.strictEqual(supervisorMissing(s), false, '没部署监督器 ≠ 监督器失联——判 true 就是满屏误报');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 readSupervisorLock：锁在但 pid 已死 → alive=false → 判失联（监督器被强杀、锁没人收）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: 99999999, startedAt: 1, heartbeatAt: Date.now() });
    const s = readSupervisorLock(dir);
    assert.strictEqual(s.exists, true);
    assert.strictEqual(s.pid, 99999999);
    assert.strictEqual(s.alive, false);
    assert.strictEqual(supervisorMissing(s), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 readSupervisorLock：心跳 61s 前（pid 还活着）→ stale=true → 判失联（监督器卡死）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() - 61_000 });
    const s = readSupervisorLock(dir);
    assert.strictEqual(s.alive, true);
    assert.strictEqual(s.stale, true);
    assert.ok(s.ageMs >= 61_000, `心跳年龄应 ≥61s（实测 ${s.ageMs}ms）`);
    assert.strictEqual(supervisorMissing(s), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 readSupervisorLock：心跳 5s 前 → 一切正常、不判失联，且带出拉起来源', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() - 5_000, launcher: 'task' });
    const s = readSupervisorLock(dir);
    assert.strictEqual(s.alive, true);
    assert.strictEqual(s.stale, false);
    assert.ok(s.ageMs >= 5_000 && s.ageMs < 60_000, `心跳年龄应在 5~60s（实测 ${s.ageMs}ms）`);
    assert.strictEqual(s.heartbeatAt !== null, true);
    assert.strictEqual(s.launcher, 'task');
    assert.strictEqual(supervisorMissing(s), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 readSupervisorLock：旧格式锁（无 heartbeatAt·现网实测存在）→ ageMs=-1、stale=false，只按 pid 存活判——绝不误报「已 N 小时无心跳」', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: Date.now() - 8 * 3600_000 });
    const alive = readSupervisorLock(dir);
    assert.strictEqual(alive.ageMs, -1, '旧格式锁的心跳年龄＝未知，绝不拿 startedAt 顶替');
    assert.strictEqual(alive.stale, false);
    assert.strictEqual(alive.heartbeatAt, null);
    assert.strictEqual(supervisorMissing(alive), false, '升级 dist 但监督器还没重启的那段时间里不许乱亮横幅');
    // 旧格式 + 死 pid 仍然要能被发现
    writeLock(dir, { pid: 99999999, startedAt: Date.now() - 8 * 3600_000 });
    assert.strictEqual(supervisorMissing(readSupervisorLock(dir)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 readSupervisorLock：锁文件坏 JSON → exists=true 但不判死不判活（不冤枉）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, 'not-json');
    const s = readSupervisorLock(dir);
    assert.strictEqual(s.exists, true);
    assert.strictEqual(s.pid, null);
    assert.strictEqual(s.alive, false);
    assert.strictEqual(s.ageMs, -1);
    assert.strictEqual(supervisorMissing(s), false);
    // pid 字段不是整数（被塞了字符串）也一样：读不懂就不冤枉
    writeLock(dir, { pid: 'x', heartbeatAt: Date.now() });
    assert.strictEqual(supervisorMissing(readSupervisorLock(dir)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 readSupervisorLock：now 可注入（不依赖真实时钟）——同一份锁在 61s 后判失联', () => {
  const dir = tmpRoot();
  try {
    const hb = Date.now();
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: hb });
    assert.strictEqual(supervisorMissing(readSupervisorLock(dir, hb + 1_000)), false);
    assert.strictEqual(supervisorMissing(readSupervisorLock(dir, hb + 61_000)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— T97 端口归属核对：心跳超时也不一定就该抢档案——占用者还活着且端口还在它手上，抢了反而更坏 ——
test('T97 acquire：端口占用者＝档案 pid 且存活 → 干净让位、绝不覆盖活实例的令牌', async () => {
  const dir = tmpRoot();
  const net = await import('node:net');
  const srv = net.createServer();
  const port: number = await new Promise((res) => srv.listen(0, '127.0.0.1', () => res((srv.address() as { port: number }).port)));
  try {
    const g = new ProcessGuard(dir, { port });
    assert.strictEqual(g.acquire(), true);
    const f = path.join(dir, 'backend-guard.json');
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    const tokenBefore = rec.token;
    rec.heartbeatAt = Date.now() - 120_000; // 心跳拨老：看上去「疑似卡死」
    fs.writeFileSync(f, JSON.stringify(rec));
    const second = new ProcessGuard(dir, { port });
    assert.strictEqual(second.acquire(), false, '端口还在原主人手上就该让位（抢了会把活实例的令牌覆盖掉，优雅关停当场失效）');
    const differentPort = new ProcessGuard(dir, { port: 1 });
    assert.strictEqual(differentPort.acquire(), false, '切换端口不能绕开数据目录里的活实例');
    Object.assign(differentPort, { targetIdentity: () => ({ ok: false, reason: 'image-query-failed' }) });
    assert.strictEqual(differentPort.acquire(), false, '原实例仍在监听，只是身份查询暂时失败，不得接管');
    Object.assign(second, { portOwnedBy: () => null });
    assert.strictEqual(second.acquire(), false, '端口查询不可用、原进程身份核对通过，不得按超时接管');
    assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).token, tokenBefore, '让位者绝不许改动档案里的令牌');
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T97 acquire：端口无人听 → 照旧接管（既有自愈一点没少）', () => {
  const dir = tmpRoot();
  try {
    const g = new ProcessGuard(dir, { port: 1 }); // 1 号端口必然没人在听
    assert.strictEqual(g.acquire(), true);
    const f = path.join(dir, 'backend-guard.json');
    const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
    rec.heartbeatAt = Date.now() - 120_000;
    fs.writeFileSync(f, JSON.stringify(rec));
    const second = new ProcessGuard(dir, { port: 1 });
    assert.strictEqual(second.acquire(), true, '心跳超时且端口没人听＝真残留，必须接管');
    second.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('守卫令牌绝不进日志（2026-09-15 优化盘点）：就绪行照常报 pid，令牌一个字符都不带——令牌只躺在守卫档案里', () => {
  const dir = tmpRoot();
  const lines: string[] = [];
  const origWrite = process.stdout.write;
  const restore = () => Object.defineProperty(process.stdout, 'write', { configurable: true, writable: true, value: origWrite });
  try {
    const g = new ProcessGuard(dir);
    Object.defineProperty(process.stdout, 'write', {
      configurable: true,
      writable: true,
      value: (chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      },
    });
    let ok = false;
    try {
      ok = g.acquire();
    } finally {
      restore();
    }
    assert.strictEqual(ok, true);
    assert.strictEqual(g.verifyStopTarget().ok, true, '守卫照常就位（档案与令牌照旧落盘——停止脚本/本机关停接口靠它）');
    // 令牌是 24 位十六进制：日志里任何一行都不许出现这样一串（只看日志本身，不去读档案比对）
    assert.ok(!lines.some((l) => /[0-9a-f]{24}/i.test(l)), '令牌绝不许出现在任何一行日志里');
    const ready = lines.filter((l) => l.includes('进程守卫就绪'));
    if (ready.length) assert.ok(ready[0].includes(`pid=${process.pid}`), '就绪行照常报 pid（排障看得到守卫起来了）');
    g.release();
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T97 ProcessGuard 构造第二参可省：既有调用方一字不用改', () => {
  const dir = tmpRoot();
  try {
    const g = new ProcessGuard(dir); // 老签名
    assert.strictEqual(g.acquire(), true);
    g.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('新实例接管后，旧实例的心跳、令牌校验和退出不再干涉新实例', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = tmpRoot();
  const first = new ProcessGuard(dir);
  const next = new ProcessGuard(dir);
  t.after(() => {
    first.release();
    next.release();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(first.acquire(), true);
  const file = path.join(dir, 'backend-guard.json');
  const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...prev, heartbeatAt: Date.now() - 120000 }));
  assert.equal(next.acquire(), true);
  const current = next.verifyStopTarget();
  assert.ok(current.ok);
  assert.equal(first.verifyToken(current.token), false);
  t.mock.timers.tick(10000);
  first.release();
  assert.equal(next.verifyToken(current.token), true);
  assert.equal(next.verifyStopTarget().ok, true);
});
