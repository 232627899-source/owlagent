import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { testConcurrencyArgs } from '../../../../scripts/test-concurrency.mjs';

test('测试并发参数缺省沿用项目设置，显式值转为 Node 选项', () => {
  assert.deepEqual(testConcurrencyArgs({}), []);
  assert.deepEqual(testConcurrencyArgs({ OWLAGENT_TEST_CONCURRENCY: '' }), []);
  assert.deepEqual(testConcurrencyArgs({ OWLAGENT_TEST_CONCURRENCY: ' 4 ' }), ['--', '--test-concurrency=4']);
});

test('后端全量入口把并发数交给 Node，各测试匹配式仍全部执行', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-suite 并发 '));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const backend = fileURLToPath(new URL('../../', import.meta.url));
  const [bin, runner] = JSON.parse(fs.readFileSync(path.join(backend, 'package.json'), 'utf8')).scripts.test.split(/\s+/);
  assert.equal(bin, 'node');
  const targets = ['第一组 *.test.ts', '第二组 *.test.mjs'];
  for (const pattern of targets) {
    fs.writeFileSync(path.join(tmp, pattern.replace('*', '例')), "import test from 'node:test'; test('样本', () => {});");
  }
  // 读测试主进程的 execArgv。仅看 npm 打印的命令行，识别不出落在 glob 后面的无效参数。
  const reporter = path.join(tmp, 'probe.mjs');
  fs.writeFileSync(reporter, `
    export default async function* probe(events) {
      for await (const { type, data } of events) {
        if (type === 'test:summary' && !data.file) yield JSON.stringify({
          flags: process.execArgv.filter(x => x.startsWith('--test-concurrency=')),
          targets: process.argv.slice(1), passed: data.counts.passed,
        });
      }
    }
  `);
  const env: NodeJS.ProcessEnv = { ...process.env, OWLAGENT_TEST_CONCURRENCY: '1' };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [path.resolve(backend, runner), `--test-reporter=${pathToFileURL(reporter).href}`, ...targets], {
    env, cwd: tmp, encoding: 'utf8', timeout: 60_000, shell: false,
  });
  assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout);
  assert.deepEqual(JSON.parse(r.stdout), { flags: ['--test-concurrency=1'], targets, passed: 2 });
});

test('测试并发拒绝无效值，不允许借降负载跳过测试', () => {
  for (const value of ['0', '-1', '33', '1.5', 'Infinity', 'not-a-number']) {
    assert.throws(() => testConcurrencyArgs({ OWLAGENT_TEST_CONCURRENCY: value }), /1–32/);
  }
});
