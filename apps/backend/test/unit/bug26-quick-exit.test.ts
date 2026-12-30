/**
 * 门禁：黑盒报告 BUG-26——子进程快速退出时 stdin 异步 EOF 绝不可顶垮后端主进程。
 *
 * 攻击样本（真跑·非模拟）：把「引擎」换成一个**立即退出的假子进程**（OWLAGENT_PYTHON 指向 node 自身，
 * node 不认 `-m` 参数 → 毫秒级退出，连 stdin 都没读），后端照 runRpaEngine 封装连发 N 次：
 * ① 每次都得回**普通失败回执**（不挂起、不抛天书）；
 * ② 全程零 uncaughtException——主进程稳如老狗；
 * ③ 附带实证攻击真实性：同样的秒退子进程、不打护栏的裸 spawn 写法，stdin 异步错误**确实**会冒泡成
 *    uncaughtException（若无全局安全网就是进程崩退）——证明这道局部护栏防的是真攻击，不是想象中的。
 * ④ 良性异常清单纯件（core/benign-errors.ts·全局安全网唯一真源）：EPIPE/流生命周期码在内、
 *    ENOENT 等真致命绝不混进去。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runRpaEngine } from '../../src/rpa/routes.js';
import { isBenignError, BENIGN_ERROR_CODES } from '../../src/core/benign-errors.js';

test('BUG-26 攻击样本：秒退假引擎连发 12 次，每次普通失败回执、零 uncaughtException', async () => {
  const old = process.env.OWLAGENT_PYTHON;
  process.env.OWLAGENT_PYTHON = process.execPath; // node 自身：不认 -m → 立即退出（ stdin 都没读）
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => { uncaught.push(e); };
  process.on('uncaughtException', onUncaught);
  try {
    const results: Array<{ ok: boolean; error?: string }> = [];
    // 先串行 6 发（覆盖「写完 stdin 才发现子进程没了」的 EOF 窗口）
    for (let i = 0; i < 6; i++) {
      results.push(await runRpaEngine('list', { probe: i }, 10_000));
    }
    // 再并发 6 发（密集秒退最容易撞异步 EPIPE）
    results.push(...await Promise.all(
      Array.from({ length: 6 }, (_, i) => runRpaEngine('list', { probe: 'c' + i }, 10_000)),
    ));
    assert.equal(results.length, 12);
    for (const r of results) {
      assert.equal(r.ok, false, '假引擎必须如实失败、绝不假成功');
      assert.ok(r.error && r.error.length > 0, '失败必须带回执原因');
    }
    // 给异步 EPIPE 留够冒泡窗口再断言（错误事件是子进程退出后下一拍才来）
    await new Promise((r2) => setTimeout(r2, 300));
    assert.deepEqual(uncaught, [], `绝不能有未捕获异常顶到进程层：${uncaught.map(String).join('; ')}`);
  } finally {
    process.removeListener('uncaughtException', onUncaught);
    if (old === undefined) delete process.env.OWLAGENT_PYTHON;
    else process.env.OWLAGENT_PYTHON = old;
  }
});

test('BUG-26 攻击真实性实证：裸写法（无护栏）的进程遇到秒退子进程真的崩退', async () => {
  // 在**子 Node 进程**里复刻修复前的裸写法（不写 stdin 的 error 监听、不装全局安全网），
  // 喂一个秒退子进程 + 8MB 大 payload 逼出管道异步错误——断言这个裸进程真的非零崩退、
  // 且崩因正是 stdin 写入的异步错误（实测 Windows 报 write EOF）。证明攻击真实存在，
  // 本后端的「局部护栏 + 全局良性清单」两道防的是真东西。
  const script = `
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
    c.stdin.write('x'.repeat(8 * 1024 * 1024));
    c.stdin.end();
    setTimeout(() => { console.log('SURVIVED'); process.exit(0); }, 800);
  `;
  const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(process.execPath, ['-e', script], { windowsHide: true });
    let out = ''; let err = '';
    p.stdout.on('data', (d: Buffer) => { out += d.toString('utf-8'); });
    p.stderr.on('data', (d: Buffer) => { err += d.toString('utf-8'); });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  assert.notEqual(r.code, 0, '裸写法进程必须真的崩掉（否则攻击样本不成立、护栏白防）');
  assert.ok(!r.out.includes('SURVIVED'), '裸进程没活到计时结束——被异步错误顶死了');
  assert.ok(/EOF|EPIPE|WRITE_AFTER_END|STREAM_DESTROYED/.test(r.err),
    `崩因必须是 stdin 管道异步错误（实测 stderr 节选：${r.err.slice(0, 200)}）`);
});

test('BUG-26 良性异常清单纯件：流生命周期码在内、真致命码绝不混入', () => {
  for (const code of ['EPIPE', 'EOF', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED']) {
    assert.ok(isBenignError({ code }), `${code} 必须是良性（单次调用级意外）`);
  }
  for (const code of ['ENOENT', 'EACCES', 'ENOMEM', 'ERR_ASSERTION']) {
    assert.ok(!isBenignError({ code }), `${code} 是真致命，绝不能进良性清单`);
  }
  assert.ok(!isBenignError(null));
  assert.ok(!isBenignError({}));
  assert.ok(!isBenignError(new Error('无码异常')), '没有 code 的异常不冒充良性');
});
