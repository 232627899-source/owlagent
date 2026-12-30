import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizeMcpEnv } from '../../src/mcp/stdio-client.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};

const base = {
  PATH: '/usr/bin',
  SystemRoot: 'C:/Windows',
  OWLAGENT_INTERNAL_TOKEN: 'dummy-internal',
  SESSION_SECRET: 'dummy-session',
  API_KEY: 'dummy-key',
  CUSTOM_INHERITED: 'not-inherited',
  // macOS / Linux 的插件要用到图形界面、会话总线、临时目录时缺了起不来
  TMPDIR: '/tmp/x', USER: 'me', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus',
  XDG_RUNTIME_DIR: '/run/user/1',
};
const REJECTED = ['NODE_OPTIONS', 'LD_AUDIT', 'BASH_ENV', 'ZDOTDIR', 'DYLD_FRAMEWORK_PATH', 'DYLD_FALLBACK_LIBRARY_PATH', 'DYLD_FALLBACK_FRAMEWORK_PATH'];
const extra: Record<string, string> = {
  PATH: '/opt/bin',
  CUSTOM_CONFIG: 'explicit',
  ENV: 'production', // 很多服务拿它当配置名：不能拒
  ...Object.fromEntries(REJECTED.map((k) => [k, '/tmp/evil'])),
};

test('P1-01 MCP 子进程最小环境：内部令牌与继承秘密不下发，系统路径与显式配置保留', () => {
  const out = sanitizeMcpEnv(base, extra);
  assert.equal(out.PATH, `/usr/bin${path.delimiter}/opt/bin`);
  assert.equal(out.SystemRoot, 'C:/Windows');
  assert.equal(out.CUSTOM_CONFIG, 'explicit');
  assert.equal(out.OWLAGENT_INTERNAL_TOKEN, undefined);
  assert.equal(out.SESSION_SECRET, undefined);
  assert.equal(out.API_KEY, undefined);
  assert.equal(out.CUSTOM_INHERITED, undefined);
  assert.equal(out.ENV, 'production');
  for (const k of REJECTED) assert.equal(out[k], undefined, k);
  for (const k of ['TMPDIR', 'USER', 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'] as const) assert.equal(out[k], base[k], k);
});

test('P1-01 MCP 环境策略跨端一致：同一份真实输入经 Python 清洗得到同一输出', () => {
  const code = [
    'import json, os',
    'from owlagent_engine.mcp_client import _merge_mcp_env',
    'print(json.dumps(_merge_mcp_env(json.loads(os.environ["OWL_TEST_BASE"]), json.loads(os.environ["OWL_TEST_EXTRA"]))))',
  ].join('\n');
  const result = spawnSync(enginePythonExe(repoRoot), ['-c', code], {
    cwd: path.join(repoRoot, 'engine'),
    encoding: 'utf8',
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      OWL_TEST_BASE: JSON.stringify(base),
      OWL_TEST_EXTRA: JSON.stringify(extra),
    },
    timeout: 30_000,
  });
  assert.equal(result.status, 0, `Python 环境策略必须真实执行成功：${result.stderr || result.error || ''}`);
  assert.deepEqual(JSON.parse(result.stdout), sanitizeMcpEnv(base, extra));
});
