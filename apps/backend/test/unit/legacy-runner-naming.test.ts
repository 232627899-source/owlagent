// 遗留独立检查运行器「失败项点名」的行为测试（2026-09-13）。
// 由来：verify-1f27cb33-1050 档的遗留独立检查红了一次，汇总只剩「失败 1 项」四个字——哪一项没写，
// 查无可查（又是「红得像真问题」那族病：断案先要有名字）。修法＝运行器把失败项连同退出码/信号逐条点名。
// 本测试用 --root 夹具驱动真跑：一绿一红两份 python 独立检查，断退出码与点名行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../../../../scripts/run-legacy-tests.mjs', import.meta.url));

function buildFixture(): string {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-legacy-runner-'));
  fs.mkdirSync(path.join(fx, 'engine'), { recursive: true });
  fs.mkdirSync(path.join(fx, 'apps', 'backend'), { recursive: true });
  fs.writeFileSync(path.join(fx, 'engine', '_ok_test.py'), 'print("fine")\n', 'utf8');
  fs.writeFileSync(path.join(fx, 'engine', '_boom_test.py'), 'import sys; print("kaboom"); sys.exit(3)\n', 'utf8');
  return fx;
}

test('遗留运行器：有失败时退出 1 且把失败项点名（文件名+退出码），全绿时不多话', () => {
  const fx = buildFixture();
  try {
    const red = spawnSync(process.execPath, [RUNNER, '--root', fx], { encoding: 'utf8', timeout: 120_000 });
    assert.strictEqual(red.status, 1, '有失败项必须 exit 1：' + (red.stderr || '').slice(0, 300));
    assert.ok(/失败的是/.test(red.stdout), '失败必须有点名段：' + red.stdout.slice(-400));
    assert.ok(/_boom_test\.py（status=3）/.test(red.stdout), '点名要带来的那份文件名与它的退出码：' + red.stdout.slice(-400));
    assert.ok(!/_ok_test\.py（/.test(red.stdout), '绿的那项不许被冤枉进点名段');

    // 全绿路径：删掉红的那份再跑——exit 0 且不印点名段
    fs.rmSync(path.join(fx, 'engine', '_boom_test.py'));
    const green = spawnSync(process.execPath, [RUNNER, '--root', fx], { encoding: 'utf8', timeout: 120_000 });
    assert.strictEqual(green.status, 0, '全绿必须 exit 0：' + (green.stderr || '').slice(0, 300));
    assert.ok(!/失败的是/.test(green.stdout), '全绿时不多话（点名段不该出现）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});
