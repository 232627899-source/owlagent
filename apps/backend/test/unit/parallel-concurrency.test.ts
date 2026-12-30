// e2e 并行门禁的并发数按核数定（2026-09-15 优化盘点·第一批）：≥8 核 2 路、否则 1 路；传参与环境变量可覆盖。
//   远端托管机 2 核跑 2 路实证：并发阶段大面积冤红、串行复验又转绿，每路白耗两小时——放行口径本来就是「串行跑绿」，判据一字不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));

/** 干跑（--list·不起任何进程）读头行报的并发数。 */
function listedConcurrency(extraEnv: Record<string, string>, args: string[] = []): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OWL_UI_BASE;
  delete env.OWLAGENT_APP_DATA;
  delete env.OWL_ALLOW_LIVE;
  delete env.OWL_TEST_ARTIFACTS;
  delete env.OWL_E2E_CONCURRENCY;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [path.join('test', 'e2e-parallel.mjs'), ...args, '--list'], { cwd: BACKEND, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `干跑必须成功：${r.stderr || ''}`);
  const m = /并发 (\d+)/.exec(r.stdout || '');
  assert.ok(m, `干跑头行要报并发数：${r.stdout || ''}`);
  return m[1];
}

test('默认按核数：≥8 核 2 路（开发机行为不变）、核数少就 1 路', () => {
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  assert.equal(listedConcurrency({}), cores >= 8 ? '2' : '1');
});

test('覆盖顺序：显式传参 > OWL_E2E_CONCURRENCY > 按核数', () => {
  assert.equal(listedConcurrency({ OWL_E2E_CONCURRENCY: '1' }), '1', '环境变量压过按核数');
  assert.equal(listedConcurrency({ OWL_E2E_CONCURRENCY: '1' }, ['2']), '2', '显式传参压过环境变量');
});
