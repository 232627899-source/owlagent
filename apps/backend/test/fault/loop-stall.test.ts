/**
 * T97 · 运行期故障注入：事件循环卡死（scripts/fault-tests.mjs 的 runtime 分组，`npm run verify` 必跑）。
 *
 * 两条，分别对应卡片验收的前两项（这里跑的是**原尺寸**，单测里是快档缩比版）：
 *  ① 注入 45 秒同步忙循环 → 60 秒内以专属码 86 退出、diagnostics 有现场（监督器据此立刻拉起）；
 *  ② 真后端连续 60 秒被高频探活 → 零退出、零现场（「10 分钟高负载零误杀」的缩比版；
 *     完整 10 分钟版属真机验收，绝不在门禁里假绿）。
 *
 * 卡死只能注入到「自己的主线程」上——所以第①条用 test/unit/fixtures/loop-stall-stub.ts 这个夹具进程，
 * 真后端里**绝不为了测试塞任何钩子**。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('T97 故障注入①：45 秒同步忙循环 → 60 秒内以专属码 86 退出且现场落盘', { timeout: 240_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-fault-stall-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'test/unit/fixtures/loop-stall-stub.ts'], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: root,
      OWLAGENT_LOOP_STALL_MS: '30000', // 产品默认阈值，一字不改
      OWLAGENT_LOOP_STALL_GRACE_MS: '20000',
      STALL_FOR_MS: '45000', // 卡片验收原尺寸
      KEEPALIVE_MS: '120000',
    },
    stdio: 'ignore',
  });
  const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)));
  try {
    const t0 = Date.now();
    const code = await Promise.race([exited, wait(110_000).then(() => undefined)]);
    assert.notEqual(code, undefined, '注入 45 秒忙循环后必须自己退出（否则看门狗形同虚设）');
    const afterUnblockMs = Date.now() - t0 - 45_000;
    assert.ok(afterUnblockMs < 60_000, `忙循环结束后 60 秒内必须退出（实测 ${Math.round(afterUnblockMs / 1000)}s）`);
    assert.equal(code, 86, '必须是 T97 专属退出码 86');
    const dirs = fs.readdirSync(path.join(root, 'diagnostics')).filter((d) => d.startsWith('loop-stall-'));
    assert.equal(dirs.length, 1, 'diagnostics 下必须留下一份现场');
    const body = fs.readFileSync(path.join(root, 'diagnostics', dirs[0], '现场.md'), 'utf8');
    for (const k of ['心跳龄', '内存样本', '在跑的活', '最近日志目录']) {
      assert.ok(body.includes(k), `现场必须含「${k}」`);
    }
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('T97 故障注入②：真后端连续 60 秒高频探活 → 零误杀、零现场', { timeout: 240_000 }, async () => {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-fault-noguard-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), 'fault-t97-' + Math.random().toString(16).slice(2), 'utf8');

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
    },
    stdio: 'ignore',
  });
  let exitedCode: number | null | undefined;
  child.on('exit', (c) => { exitedCode = c; });
  try {
    // 等就绪
    let ready = false;
    for (let i = 0; i < 200 && !ready; i += 1) {
      try {
        const r = await fetch(BASE + '/api/health');
        if (r.ok) ready = true;
      } catch { /* 还没起来 */ }
      if (!ready) await wait(300);
    }
    assert.ok(ready, '隔离后端必须起得来');

    // 先把 T97 的三个新字段真跑一遍（源码闸只能证明代码里写了，这里证明真的出得来）
    const h = (await (await fetch(BASE + '/api/health', { cache: 'no-store' })).json()) as Record<string, unknown>;
    assert.ok(['normal', 'high', 'critical', 'rss-high'].includes(String(h.memTier)), '/api/health 必须带合法 memTier');
    assert.ok(Number.isFinite(h.rssMB as number) && (h.rssMB as number) > 0, '本机回环必须能看到 rssMB 真实数字');
    assert.equal(h.busy, 0, '空闲后端 busy 必须是 0');
    assert.ok((h.loopHeartbeatAgeMs as number) >= 0, '看门狗已起，心跳龄必须是真实数字（-1＝没起）');

    // 60 秒高频探活：每 100ms 打一次，中途绝不许被自己的看门狗弄死
    const t0 = Date.now();
    let hits = 0;
    let maxAge = 0;
    while (Date.now() - t0 < 60_000) {
      const j = (await (await fetch(BASE + '/api/health', { cache: 'no-store' })).json()) as { loopHeartbeatAgeMs: number };
      hits += 1;
      if (j.loopHeartbeatAgeMs > maxAge) maxAge = j.loopHeartbeatAgeMs;
      assert.equal(exitedCode, undefined, '高负载期间后端绝不许退出（零误杀）');
      await wait(100);
    }
    assert.ok(hits > 100, `必须真打了很多次（实测 ${hits} 次）`);
    assert.ok(maxAge < 30_000, `健康进程的心跳龄必须远小于卡死阈值（实测最高 ${maxAge}ms）`);
    assert.equal(fs.existsSync(path.join(appData, 'diagnostics')), false, '没卡就绝不许留现场目录');
    assert.equal(fs.existsSync(path.join(appData, 'loop-stall.flag')), false, '没卡就绝不许有停滞旗标');
  } finally {
    // 收尾（2026-09-10）：先等后端**真退出**再删目录。临时数据根的默认备份现在落在它自己的临时目录里，
    //   这条跑满 60 秒正好撞上备份首跳——刚打的包、台账还被进程（或刚扫到它的安全软件）拿着时就删，可能撞上 EBUSY（推断，未复现）。
    //   删目录带退避重试；实在删不掉就留着（在系统临时目录里），绝不让收尾这一步把上面的真结论盖掉。
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>((res) => {
        const t = setTimeout(res, 10_000);
        child.once('exit', () => { clearTimeout(t); res(); });
      });
      try { child.kill(); } catch { /* ignore */ }
      await gone;
    }
    try { rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* 占用中就留着 */ }
  }
});
