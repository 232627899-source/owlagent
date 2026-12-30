/**
 * T97 · 事件循环卡死看门狗单测。
 *  · 纯函数（decideStallAction / renderStallReport / writeStallEvidence / watchdogTick）直打；
 *  · 三条真跑：软段拿到专属码 86、硬段真吊死也一定死、健康进程零误杀；
 *  · 外加一条「看门狗绝不拖住进程退出」——钉死「w.unref() 且不挂 message 监听」这条实测结论。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  decideStallAction,
  renderStallReport,
  writeStallEvidence,
  readHeartbeatSnapshot,
  watchdogTick,
  createTickState,
  loopHeartbeatAgeMs,
  markMainThreadBusy,
  SLOT,
  STALL_FLAG,
  HEARTBEAT_SNAPSHOT,
} from '../../src/runtime/loop-watchdog.js';

const BACKEND_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function tmpRoot(tag: string): string {
  return mkdtempSync(path.join(tmpdir(), `owl-t97-${tag}-`));
}

/** 起夹具子进程；返回 {child, exited}（exited 收 {code, signal}）。 */
function runStub(env: Record<string, string>): { child: ChildProcess; exited: Promise<{ code: number | null; signal: string | null }> } {
  const child = spawn(process.execPath, ['--import', 'tsx', 'test/unit/fixtures/loop-stall-stub.ts'], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, ...env },
    stdio: 'ignore',
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((res) => {
    child.on('exit', (code, signal) => res({ code, signal }));
  });
  return { child, exited };
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 真跑那几条的收尾：先让孩子真退出、再删它的数据根（2026-09-11 干净克隆里复现出一次 ENOTEMPTY）。
 *   原写法发完 kill 就立刻删目录——「零误杀」那条的孩子此刻还活着、还在往数据根里写心跳快照，
 *   删目录列完名字后又冒出新文件，rmSync 报目录非空：测试本身明明过了，却红在收尾。
 *   kill 在 Windows 上发出去以后进程还要一会儿才真没（句柄收尾），所以要等 exit 事件；删目录也带上重试。
 */
async function stopAndClean(child: ChildProcess, exited: Promise<unknown>, root: string): Promise<void> {
  try { child.kill(); } catch { /* ignore */ }
  await Promise.race([exited, wait(10_000)]);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

// —— 纯函数 ——

test('T97 decideStallAction 六态：种子未写不误判、举旗后主线程还在刷 ack 就绝不硬杀', () => {
  const base = { nowMs: 100_000, stallMs: 30_000, graceMs: 20_000, ackMs: 0, stallAtMs: 0 };
  // ① 种子还没写（心跳=0）——刚起来，绝不当成卡了 100 秒
  assert.equal(decideStallAction({ ...base, heartbeatMs: 0 }), 'none');
  // ② 心跳新鲜
  assert.equal(decideStallAction({ ...base, heartbeatMs: 95_000 }), 'none');
  // ③ 恰好等于阈值也不算（严格大于才算）
  assert.equal(decideStallAction({ ...base, heartbeatMs: 70_000 }), 'none');
  // ④ 超过阈值且没举过旗 → 举旗取证
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000 }), 'raise');
  // ⑤ 已举旗、主线程在宽限期内刷过 ack（它正在等在跑的活到检查点）→ 绝不硬杀
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000, stallAtMs: 70_000, ackMs: 95_000 }), 'none');
  // ⑥ 已举旗、一次 ack 都没有且超了宽限 → 真吊死，硬杀
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000, stallAtMs: 70_000, ackMs: 0 }), 'hard-kill');
  // ⑦ 已举旗、ack 停更超过宽限 → 同样硬杀
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000, stallAtMs: 70_000, ackMs: 75_000 }), 'hard-kill');
  // ⑧ 主线程声明了「已知重活窗口」（一键备份那种全同步打包）→ 窗口内一概不判，连已举旗的硬杀也不做
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000, blockUntilMs: 120_000 }), 'none');
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000, stallAtMs: 70_000, ackMs: 0, blockUntilMs: 120_000 }), 'none');
  // ⑨ 窗口一过就恢复原判据——绝不因为「忘了释放」把看门狗永久变成聋子
  assert.equal(decideStallAction({ ...base, heartbeatMs: 69_000, blockUntilMs: 99_999 }), 'raise');
});

test('T97 markMainThreadBusy：看门狗没起时返回空函数，调用方不必分支（一键备份路径绝不因此报错）', () => {
  const release = markMainThreadBusy(60_000);
  assert.equal(typeof release, 'function');
  release();
  release(); // 幂等
});

test('T97 renderStallReport：四项一项不少，快照过期时如实注明「取自最后一次心跳」', () => {
  const body = renderStallReport({
    ageMs: 45_000,
    stallMs: 30_000,
    pid: 4321,
    at: 1_700_000_000_000,
    mem: { rssMB: 812, heapUsedMB: 401, heapLimitMB: 4096, ratio: 0.1 },
    snapshot: { at: 1_700_000_000_000 - 45_000, busy: 2, breakdown: { channel: 1, scheduled: 1, apiservice: 0, rpa: 0 }, logDir: 'D:/x/logs', entry: 'src/index.ts' },
  });
  assert.ok(body.includes('心跳龄：45 秒'), '必须报心跳龄');
  assert.ok(body.includes('rssMB=812') && body.includes('heapUsedMB=401'), '必须报内存样本');
  assert.ok(body.includes('在跑的活：2 个'), '必须报活跃作业数');
  assert.ok(body.includes('D:/x/logs'), '必须报最近日志目录');
  assert.ok(body.includes('取自最后一次心跳（45000ms 前）'), '诚实收口：快照是最后一次心跳时的，不许冒充实时');
  // 连快照都没有时，如实说取不到，绝不编一个 0
  const none = renderStallReport({ ageMs: 1000, stallMs: 500, pid: 1, at: 0, mem: { rssMB: 0, heapUsedMB: 0, heapLimitMB: 0, ratio: 0 }, snapshot: null });
  assert.ok(none.includes('取不到'));
  assert.ok(none.includes('未开启文件日志'));
});

test('T97 writeStallEvidence：落现场目录 + 停滞旗标；落不下去也绝不抛（看门狗不许成为新的崩溃源）', () => {
  const root = tmpRoot('evidence');
  try {
    const dir = writeStallEvidence(root, '# 正文', { pid: 999, at: Date.now(), ageMs: 31_000 });
    assert.ok(dir && fs.existsSync(path.join(dir, '现场.md')), '现场必须落盘');
    assert.ok(path.basename(dir!).startsWith('loop-stall-'), '目录名必须带 loop-stall- 前缀（监督器与人都按它找）');
    const flag = JSON.parse(fs.readFileSync(path.join(root, STALL_FLAG), 'utf8'));
    assert.equal(flag.pid, 999);
    assert.equal(flag.dir, dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // 数据根是个文件而不是目录 → mkdir 必失败；只准返回 null，绝不抛
  const f = path.join(tmpdir(), `owl-t97-notadir-${Date.now()}`);
  fs.writeFileSync(f, 'x');
  try {
    assert.equal(writeStallEvidence(f, 'x', { pid: 1, at: Date.now(), ageMs: 1 }), null);
  } finally {
    rmSync(f, { force: true });
  }
});

test('T97 watchdogTick：raise 落现场并举旗、恢复即不再动、真吊死才叫 kill（kill 注入，绝不真杀测试进程）', () => {
  const root = tmpRoot('tick');
  try {
    const view = new BigInt64Array(new SharedArrayBuffer(8 * 5)); // 5 槽：心跳/旗标/ack/取证计数/已知重活窗口
    const cfg = { appDataRoot: root, stallMs: 2000, graceMs: 2000 };
    const said: string[] = [];
    let kills = 0;
    const hooks = { kill: () => { kills += 1; }, say: (m: string) => said.push(m) };
    // 心跳还是 0：一动不动（绝不把刚起来当卡死）
    assert.equal(watchdogTick(view, cfg, 10_000, hooks), 'none');
    // 主线程写下心跳，随后卡住
    Atomics.store(view, SLOT.HEARTBEAT, BigInt(10_000));
    assert.equal(watchdogTick(view, cfg, 11_000, hooks), 'none');
    assert.equal(watchdogTick(view, cfg, 13_001, hooks), 'raise');
    assert.equal(Number(Atomics.load(view, SLOT.STALL_AT)), 13_001, '举旗必须落到共享内存里');
    assert.equal(Number(Atomics.load(view, SLOT.EVIDENCE_SEQ)), 1);
    assert.ok(said.some((m) => m.includes('事件循环已卡死')), '要在监督器收得到的通道上说一声人话');
    const dirs = fs.readdirSync(path.join(root, 'diagnostics'));
    assert.equal(dirs.length, 1);
    // 主线程恢复了、开始刷 ack → 绝不硬杀（它可能正在等在跑的活到检查点）
    Atomics.store(view, SLOT.ACK, BigInt(14_000));
    assert.equal(watchdogTick(view, cfg, 15_500, hooks), 'none');
    assert.equal(kills, 0);
    // 主线程从此再无声息，超了宽限 → 硬杀
    assert.equal(watchdogTick(view, cfg, 17_000, hooks), 'hard-kill');
    assert.equal(kills, 1);
    // 现场里读得回主线程最后一次快照（这里没有快照，如实返回 null）
    assert.equal(readHeartbeatSnapshot(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('睡眠唤醒不误判卡死（2026-09-15 优化盘点）：心跳龄与宽限期都从「整机恢复」那一刻重新起算，真卡死照样抓得到', () => {
  const base = { nowMs: 10_000_000, heartbeatMs: 0, stallAtMs: 0, ackMs: 0, stallMs: 30_000, graceMs: 20_000 };
  const slept = base.nowMs - 2_100_000; // 合盖睡了 35 分钟，心跳停在入睡那一刻
  // 醒来第一拍：心跳龄 2100 秒——但刚恢复（resumedAt=now）→ 绝不 raise
  assert.equal(decideStallAction({ ...base, heartbeatMs: slept, resumedAtMs: base.nowMs }), 'none');
  // 不带 resumedAt（老口径）同一组数就是 raise——证明上一行的 none 来自新判据，不是阈值被放松
  assert.equal(decideStallAction({ ...base, heartbeatMs: slept }), 'raise');
  // 醒来后主线程真卡住、再没写过心跳：恢复后超过 stallMs 照样 raise（判据一点没松）
  assert.equal(decideStallAction({ ...base, nowMs: base.nowMs + 29_000, heartbeatMs: slept, resumedAtMs: base.nowMs }), 'none');
  assert.equal(decideStallAction({ ...base, nowMs: base.nowMs + 30_001, heartbeatMs: slept, resumedAtMs: base.nowMs }), 'raise');
  // 已举旗后整机睡过：宽限期同样从恢复时刻重算，醒来第一拍绝不硬杀；宽限过后仍一声不吭才硬杀
  const flagged = { ...base, heartbeatMs: 1, stallAtMs: base.nowMs - 3_000_000, ackMs: 0 };
  assert.equal(decideStallAction(flagged), 'hard-kill', '老口径同一组数会硬杀');
  assert.equal(decideStallAction({ ...flagged, resumedAtMs: base.nowMs }), 'none');
  assert.equal(decideStallAction({ ...flagged, nowMs: base.nowMs + 20_001, resumedAtMs: base.nowMs }), 'hard-kill');
});

test('睡眠唤醒不误判卡死：watchdogTick 带节拍账时，自己断档＝整机睡过 → 不取证、不举旗、说人话；醒后真卡死照样取证', () => {
  const root = tmpRoot('suspend');
  try {
    const view = new BigInt64Array(new SharedArrayBuffer(8 * 5));
    const cfg = { appDataRoot: root, stallMs: 2000, graceMs: 2000 };
    const said: string[] = [];
    let kills = 0;
    const hooks = { kill: () => { kills += 1; }, say: (m: string) => said.push(m) };
    const st = createTickState(10_000);
    Atomics.store(view, SLOT.HEARTBEAT, BigInt(10_000));
    assert.equal(watchdogTick(view, cfg, 10_000, hooks, st), 'none');
    assert.equal(watchdogTick(view, cfg, 11_000, hooks, st), 'none');
    // 合盖：两条线程一起停了 600 秒，醒来第一拍
    assert.equal(watchdogTick(view, cfg, 611_000, hooks, st), 'none', '整机睡过不是卡死');
    assert.equal(st.resumedAtMs, 611_000);
    assert.ok(said.some((m) => m.includes('睡眠')), '要在监督器收得到的通道上说清是整机睡过');
    assert.equal(Number(Atomics.load(view, SLOT.STALL_AT)), 0, '绝不举旗');
    assert.equal(fs.existsSync(path.join(root, 'diagnostics')), false, '绝不落「卡死现场」');
    // 醒后主线程真卡住（心跳停在 10_000 再没动）：恢复后超过 stallMs → 照样 raise 并取证
    assert.equal(watchdogTick(view, cfg, 612_000, hooks, st), 'none');
    assert.equal(watchdogTick(view, cfg, 613_001, hooks, st), 'raise', '醒后真卡死照样抓得到');
    assert.equal(fs.readdirSync(path.join(root, 'diagnostics')).length, 1, '落了一份现场');
    assert.ok(said.some((m) => m.includes('卡死约 2 秒')), '报出的卡死时长从醒来算起，不把 600 秒睡眠算进去');
    assert.equal(kills, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T97 loopHeartbeatAgeMs：看门狗没起时返回 -1，绝不用 0 冒充健康', () => {
  assert.equal(loopHeartbeatAgeMs(), -1);
});

// —— 真跑（子进程） ——

test('T97 软段：45 秒级卡死 → 主线程一恢复就以专属码 86 退出，现场四项齐全', { timeout: 90_000 }, async () => {
  const root = tmpRoot('soft');
  const { child, exited } = runStub({
    OWLAGENT_APP_DATA: root,
    OWLAGENT_LOOP_STALL_MS: '2000',
    OWLAGENT_LOOP_STALL_GRACE_MS: '30000',
    STALL_FOR_MS: '5000',
    KEEPALIVE_MS: '60000',
  });
  try {
    // ★预算按慢机放宽（2026-09-14·远端 CI 实证）：40s 是空机口径——干净 runner 上后端冷启就吃掉十几秒，
    //   检测+30s 宽限+关停链走完必超 40s 冤红；75s 仍在测试自己的 90s 上限内，判据语义一字没动。
    const r = await Promise.race([exited, wait(75_000).then(() => null)]);
    assert.ok(r, '75 秒内必须已经退出（软段应当在卡死结束后立刻走关停链·预算已按慢机放宽）');
    assert.equal(r!.code, 86, '必须是 T97 专属退出码 86（与配置错 78、一键重启 1 分得开）');
    const diag = path.join(root, 'diagnostics');
    const dirs = fs.readdirSync(diag).filter((d) => d.startsWith('loop-stall-'));
    assert.equal(dirs.length, 1, 'diagnostics 下必须有且只有一份 loop-stall 现场');
    const body = fs.readFileSync(path.join(diag, dirs[0], '现场.md'), 'utf8');
    for (const k of ['心跳龄', '内存样本', '在跑的活', '最近日志目录']) {
      assert.ok(body.includes(k), `现场必须含「${k}」`);
    }
    assert.ok(fs.existsSync(path.join(root, HEARTBEAT_SNAPSHOT)), '主线程必须落过心跳快照');
  } finally {
    await stopAndClean(child, exited, root);
  }
});

test('T97 硬段：主线程真·永久吊死 → 工作线程强制结束进程并留下停滞旗标', { timeout: 90_000 }, async () => {
  const root = tmpRoot('hard');
  const { child, exited } = runStub({
    OWLAGENT_APP_DATA: root,
    OWLAGENT_LOOP_STALL_MS: '2000',
    OWLAGENT_LOOP_STALL_GRACE_MS: '2000',
    STALL_FOR_MS: '120000',
    KEEPALIVE_MS: '0',
  });
  try {
    const r = await Promise.race([exited, wait(75_000).then(() => null)]); // 75s：同软段口径按慢机放宽（远端 CI 实证 40s 冤红）
    // 退出码刻意不钉：Windows 上 TerminateProcess 恒给 1，POSIX 给 SIGKILL——断言「进程没了」才是本质
    assert.ok(r, '75 秒内进程必须已经不在了（这才叫看门狗真会咬人·预算已按慢机放宽）');
    const flag = JSON.parse(fs.readFileSync(path.join(root, STALL_FLAG), 'utf8'));
    assert.equal(flag.pid, child.pid, '旗标必须记的是这个孩子的 pid（监督器据此认领，绝不张冠李戴）');
    assert.ok(fs.existsSync(path.join(flag.dir, '现场.md')), '旗标指向的现场必须真的在');
  } finally {
    await stopAndClean(child, exited, root);
  }
});

test('T97 零误杀：心跳一直正常的进程，看门狗一根手指都不许动', { timeout: 60_000 }, async () => {
  const root = tmpRoot('clean');
  const { child, exited } = runStub({
    OWLAGENT_APP_DATA: root,
    OWLAGENT_LOOP_STALL_MS: '2000',
    OWLAGENT_LOOP_STALL_GRACE_MS: '2000',
    STALL_FOR_MS: '0',
    KEEPALIVE_MS: '20000',
  });
  try {
    const early = await Promise.race([exited, wait(10_000).then(() => null)]);
    assert.equal(early, null, '健康进程 10 秒内绝不许被弄死');
    assert.equal(fs.existsSync(path.join(root, STALL_FLAG)), false, '没卡就不许有停滞旗标');
    assert.equal(fs.existsSync(path.join(root, 'diagnostics')), false, '没卡就不许有现场目录');
  } finally {
    await stopAndClean(child, exited, root);
  }
});

test('T97 看门狗绝不拖住进程退出（w.unref 且不挂 message 监听——挂了就再也退不出来）', { timeout: 60_000 }, async () => {
  const root = tmpRoot('exit');
  const { child, exited } = runStub({
    OWLAGENT_APP_DATA: root,
    OWLAGENT_LOOP_STALL_MS: '30000',
    STALL_FOR_MS: '0',
    KEEPALIVE_MS: '0',
  });
  try {
    const r = await Promise.race([exited, wait(25_000).then(() => null)]);
    assert.ok(r, '没活干的进程必须自然退出——看门狗的线程与定时器都不许 ref 住事件循环');
    assert.equal(r!.code, 0, '自然退出就该是 0');
  } finally {
    await stopAndClean(child, exited, root);
  }
});
