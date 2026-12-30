/**
 * 内部令牌只交给引擎：后端登记后不留在 process.env 里——否则内置浏览器、重启时的监督器、转码程序都会带着它启动，
 * macOS / Linux 上同一用户的任何程序都能从进程环境里读到（ps eww、/proc/<进程号>/environ）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Request } from 'express';
import { engineSpawnConfig } from '../../src/core/engine-run.js';
import { internalToken, internalTokenOk, setInternalToken } from '../../src/core/internal-token.js';

const TOKEN = 'unit-internal-token-0123456789';
const withHeader = (value: string): Request => Object.assign(Object.create(null), { header: () => value });

test('登记后：引擎拿得到、校验照常、别的子进程继承不到', () => {
  const keep = process.env.OWLAGENT_INTERNAL_TOKEN;
  try {
    process.env.OWLAGENT_INTERNAL_TOKEN = 'inherited-from-parent';
    setInternalToken(TOKEN);
    assert.equal(process.env.OWLAGENT_INTERNAL_TOKEN, undefined, '父进程带进来的旧值也要清掉');
    assert.equal(internalToken(), TOKEN);
    assert.equal(engineSpawnConfig().childEnv.OWLAGENT_INTERNAL_TOKEN, TOKEN);
    assert.equal(internalTokenOk(withHeader(TOKEN)), true);
    assert.equal(internalTokenOk(withHeader('x'.repeat(TOKEN.length))), false);
    assert.equal(internalTokenOk(withHeader('')), false);
    const child = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))'], { encoding: 'utf8' });
    assert.ok(!child.stdout.includes(TOKEN), '普通子进程的环境里没有它');
  } finally {
    setInternalToken('');
    if (keep !== undefined) process.env.OWLAGENT_INTERNAL_TOKEN = keep;
  }
});

test('没登记也没给：一律不放行，也不往引擎环境里塞空值', () => {
  const keep = process.env.OWLAGENT_INTERNAL_TOKEN;
  try {
    setInternalToken('');
    assert.equal(internalTokenOk(withHeader('anything')), false);
    assert.equal('OWLAGENT_INTERNAL_TOKEN' in engineSpawnConfig().childEnv, false);
  } finally {
    if (keep !== undefined) process.env.OWLAGENT_INTERNAL_TOKEN = keep;
  }
});
