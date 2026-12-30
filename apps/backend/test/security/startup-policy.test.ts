// RWR-O04 · 启动策略：不安全组合必须拒绝（非回环+未开公开模式＝最关键的一条）；可信代理警示。
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ProcessGuard } from '../../src/runtime/process-guard.js';
import assert from 'node:assert';
import { checkStartupPolicy, isLoopbackHost } from '../../src/config/startup-policy.js';

test('非回环绑定但未启用公开模式 → 拒绝启动（堵「显式地址绕过公开模式」）', () => {
  for (const host of ['0.0.0.0', '192.168.1.10', '8.8.8.8', '::']) {
    const r = checkStartupPolicy({ host, publicMode: false });
    assert.strictEqual(r.ok, false, host);
    assert.ok(r.refusals.length >= 1);
    assert.ok(r.refusals[0].includes(host) || r.refusals[0].includes('公开模式'), host + ' 的拒绝理由要点名');
  }
});

test('回环地址（127.0.0.1/::1/localhost）本地模式照常放行', () => {
  assert.strictEqual(checkStartupPolicy({ host: '127.0.0.1', publicMode: false }).ok, true);
  assert.strictEqual(checkStartupPolicy({ host: '::1', publicMode: false }).ok, true);
  assert.strictEqual(checkStartupPolicy({ host: 'localhost', publicMode: false }).ok, true);
  assert.ok(isLoopbackHost('127.0.0.1') && isLoopbackHost('LOCALHOST') && !isLoopbackHost('127.0.0.2'));
});

test('公开模式：弱口令清单非空即拒；未声明可信代理给警示', () => {
  const weak = checkStartupPolicy({ host: '0.0.0.0', publicMode: true, passwordLengths: [12, 5, 7], trustProxyDeclared: false });
  assert.strictEqual(weak.ok, false);
  assert.ok(weak.refusals[0].includes('口令'));
  assert.ok(weak.warnings.some((w) => w.includes('OWLAGENT_TRUST_PROXY')), '代理头警示要给出可操作的环境变量');
  const strong = checkStartupPolicy({ host: '0.0.0.0', publicMode: true, passwordLengths: [12, 16], trustProxyDeclared: true });
  assert.strictEqual(strong.ok, true);
  assert.strictEqual(strong.warnings.length, 0);
});

test('index 接线源码闸：启动必过策略（exit 78 配置错）+ 守卫单实例让位（exit 0）', async () => {
  const src = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('checkStartupPolicy({'), '启动必须组合校验');
  assert.ok(src.includes('process.exit(78)'), '不安全组合退出码 78（监督器不重启）');
  // 2026-09-05：T97 给守卫加了第二参 { port } 用于「心跳超时接管前先核对端口归属」，构造写法从裸单参变成带选项。
  //   门禁本意是「启动必须取守卫」，加选项没弱化这一点——放宽到两种写法都认，同时钉住端口确实被传进去（防日后被顺手删掉，那会让接管重新变成盲抢）。
  assert.ok(/new ProcessGuard\(roots\.appDataRoot\s*[,)]/.test(src) && src.includes('guard.acquire()'), '启动获取守卫');
  assert.ok(/new ProcessGuard\(roots\.appDataRoot,\s*\{[^}]*port/.test(src), '守卫带上端口（接管前按端口归属核对，别盲抢活实例）');
  assert.ok(src.includes("process.exit(0); // 已有实例在跑"), '重复启动干净让位');
  const stopPs1 = fs.readFileSync(new URL('../../../../_stop.ps1', import.meta.url), 'utf8');
  assert.ok(stopPs1.includes('backend-guard.json') && stopPs1.includes('image'), '停止脚本按守卫档案+映像核验');
  assert.ok(!stopPs1.includes('Get-NetTCPConnection -LocalPort 8787') || stopPs1.includes('fallback'), '端口杀只作过渡兜底且有警示');
});

test('运行真实入口时，策略拒绝和实例让位都发生在账号写入前，账号损坏也会释放守卫', { timeout: 140_000 }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-start-'));
  const app = path.join(home, 'app');
  fs.mkdirSync(app);
  const lock = new ProcessGuard(app, { port: 1 });
  const entry = new URL('../../src/index.ts', import.meta.url).href;
  const script = `
    import net from 'node:net';
    net.Server.prototype.listen = function () { process.exit(92); };
    await import(${JSON.stringify(entry)});
  `;
  const run = (host: string, expected: number) => {
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 40_000, encoding: 'utf8',
      env: {
        ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
        OWLAGENT_APP_DATA: app, OWLAGENT_AGENT_DATA: path.join(home, 'agent'), OWLAGENT_HOME: home,
        OWLAGENT_NO_NANNY: '1', OWLAGENT_PORT: '0', OWLAGENT_HOST: host,
        OWLAGENT_PUBLIC_MODE: '0', OWLAGENT_PROXY_PROTOCOL: '0',
      },
    });
    assert.ifError(child.error);
    assert.equal(child.status, expected, child.stderr.slice(-400));
    for (const file of ['.token', 'initial-admin-password.txt', '.vault-key', 'backend-guard.json.lck']) {
      assert.equal(fs.existsSync(path.join(app, file)), false, file);
    }
  };
  const users = path.join(app, 'users.json');
  const record = path.join(app, 'backend-guard.json');
  try {
    run('0.0.0.0', 78);
    assert.equal(fs.existsSync(users) || fs.existsSync(record), false);
    assert.equal(lock.acquire(), true);
    const before = fs.statSync(record, { bigint: true });
    run('127.0.0.1', 0);
    assert.equal(fs.existsSync(users), false);
    const after = fs.statSync(record, { bigint: true });
    assert.deepStrictEqual([after.ino, after.mtimeNs, after.size], [before.ino, before.mtimeNs, before.size]);
    lock.release();
    fs.writeFileSync(users, '{');
    run('127.0.0.1', 70);
    assert.equal(fs.statSync(users).size, 1);
    assert.equal(fs.existsSync(record), false);
  } finally {
    lock.release();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
