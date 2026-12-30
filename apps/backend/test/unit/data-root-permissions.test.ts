// 每次调用都使用独立的内存目录和环境。chmod、mkdir、stat 绝不转发到宿主机。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const base = path.resolve(os.tmpdir(), 'Owl 测试空间');
const program = path.join(base, '搬迁 后', 'app');
const home = path.join(base, '用户 目录');
const flag = path.join(program, 'portable.flag');
const paths = await (async () => {
  const saved = process.env.OWLAGENT_HOME;
  try {
    process.env.OWLAGENT_HOME = program;
    return await import('../../src/config/paths.js');
  } finally {
    if (saved === undefined) delete process.env.OWLAGENT_HOME;
    else process.env.OWLAGENT_HOME = saved;
  }
})();

type Disk = {
  modes: Map<string, number>;
  denied: Set<string>;
  created: string[];
  changes: [string, number][];
  env: NodeJS.ProcessEnv;
  marker: 'file' | 'directory' | 'absent';
  inspected: number;
};

function simulate(platform: 'linux' | 'darwin' | 'win32', run: (disk: Disk) => void) {
  const d: Disk = {
    modes: new Map(), denied: new Set(), created: [], changes: [], env: {},
    marker: 'absent', inspected: 0,
  };
  const undo: (() => void)[] = [];
  const replace = (obj: object, name: string, value: unknown) => {
    const descriptor = Object.getOwnPropertyDescriptor(obj, name)!;
    Object.defineProperty(obj, name, { configurable: true, value });
    undo.push(() => { Object.defineProperty(obj, name, descriptor); });
  };
  try {
    replace(process, 'env', d.env);
    replace(process, 'platform', platform);
    replace(os, 'homedir', () => home);
    replace(fs, 'existsSync', (p: string) => p === flag ? d.marker !== 'absent' : d.modes.has(p));
    replace(fs, 'statSync', (p: string) => {
      if (d.denied.has(p)) throw new Error('EACCES');
      if (p === flag) {
        d.inspected++;
        return { isFile: () => d.marker === 'file' };
      }
      if (!d.modes.has(p)) throw new Error('ENOENT');
      return { mode: d.modes.get(p) };
    });
    replace(fs, 'mkdirSync', (p: string, options: { recursive: boolean }) => {
      assert.equal(options.recursive, true);
      if (!d.modes.has(p)) {
        d.created.push(p);
        d.modes.set(p, 0o755);
      }
    });
    replace(fs, 'chmodSync', (p: string, mode: number) => {
      d.changes.push([p, mode]);
      if (d.denied.has('write:' + p)) throw new Error('EROFS');
      d.modes.set(p, mode);
    });
    run(d);
  } finally {
    for (const restore of undo.reverse()) restore();
  }
}

test('默认账号和角色按平台分别选址，便携标记须为可查询的文件，显式配置逐项优先', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    simulate(platform, (d) => {
      const app = path.join(home, '.owlagent/app');
      const agent = path.join(home, platform === 'darwin' ? 'Library/Application Support' : '.local/share', 'OwlAgent/agent');
      const portable = path.join(program, 'data');
      d.modes.set(portable, 0o755);
      d.marker = 'directory';
      assert.equal(paths.PROGRAM_ROOT, program);
      assert.equal(paths.resolveAppDataRoot(), app);
      assert.equal(paths.resolveAgentDataRoot(), agent);
      d.env.XDG_DATA_HOME = path.join(home, '单独 XDG');
      assert.equal(paths.resolveAgentDataRoot(), platform === 'darwin' ? agent : path.join(d.env.XDG_DATA_HOME, 'OwlAgent/agent'));
      d.env.LOCALAPPDATA = path.join(home, '本地 应用');
      assert.equal(paths.resolveAgentDataRoot(), path.join(d.env.LOCALAPPDATA, 'OwlAgent/agent'));
      d.marker = 'file';
      d.denied.add(flag);
      assert.equal(paths.isPortableMode(), false);
      d.denied.delete(flag);
      d.inspected = 0;
      assert.deepEqual(paths.resolveDataRoots({ ensure: false }), {
        programRoot: program, portable: true,
        appDataRoot: path.join(portable, 'app'), agentDataRoot: path.join(portable, 'agent'),
      });
      assert.equal(d.inspected, 1);
      d.env.OWLAGENT_APP_DATA = path.join(base, '另选 账号');
      assert.equal(paths.resolveAppDataRoot(), d.env.OWLAGENT_APP_DATA);
      assert.equal(paths.resolveAgentDataRoot(), path.join(portable, 'agent'));
      d.env.OWLAGENT_AGENT_DATA = path.join(base, '另选 角色');
      assert.equal(paths.resolveAgentDataRoot(), d.env.OWLAGENT_AGENT_DATA);
      delete d.env.OWLAGENT_APP_DATA;
      d.marker = 'absent';
      assert.equal(paths.resolveAppDataRoot(), app);
      assert.deepEqual([d.created, d.changes], [[], []]);
    });
  }
});

test('新建的自定义数据根与默认位置会收为 0700，已有共享目录仅告警，不修改同名前缀目录', () => {
  simulate('linux', (d) => {
    const app = path.join(home, '.owlagent-copy/app');
    const agent = path.join(base, '其他位置/角色');
    d.env.OWLAGENT_APP_DATA = app;
    d.env.OWLAGENT_AGENT_DATA = agent;
    d.modes.set(app, 0o775);
    assert.deepEqual(paths.resolveDataRoots(), {
      programRoot: program, portable: false, appDataRoot: app, agentDataRoot: agent, wideOpen: [app],
    });
    assert.deepEqual(d.created, [agent]);
    assert.deepEqual(d.changes, [[agent, 0o700]]);
    assert.equal(d.modes.get(app), 0o775);
    assert.deepEqual(paths.resolveDataRoots().wideOpen, [app]);
    assert.deepEqual(d.changes, [[agent, 0o700]]);
    delete d.env.OWLAGENT_AGENT_DATA;
    const owned = [
      path.join(home, '.owlagent/app'), paths.resolveAgentDataRoot(),
      path.join(program, 'data/agent'), path.join(path.dirname(program), 'data/app'),
    ];
    for (const dir of owned) {
      d.modes.set(dir, 0o755);
      assert.equal(paths.secureDataRoot(dir, false), false);
      assert.equal(d.modes.get(dir), 0o700);
    }
    assert.equal(d.changes.length, owned.length + 1);
  });
});

test('只读目录与查询失败会提示，已安全的目录不重复修改；Windows 由系统管理权限', () => {
  simulate('darwin', (d) => {
    const app = paths.resolveAppDataRoot();
    const agent = paths.resolveAgentDataRoot();
    d.modes.set(app, 0o755);
    d.modes.set(agent, 0o700);
    d.denied.add('write:' + app);
    assert.deepEqual(paths.resolveDataRoots().wideOpen, [app]);
    assert.deepEqual(d.changes, [[app, 0o700]]);
    assert.equal(d.modes.get(app), 0o755);
    d.denied.add(agent);
    assert.equal(paths.secureDataRoot(agent, false), true);
    assert.equal(d.changes.length, 1);
  });
  simulate('win32', (d) => {
    d.env.LOCALAPPDATA = path.join(home, 'Local');
    const result = paths.resolveDataRoots();
    assert.equal(result.wideOpen, undefined);
    assert.deepEqual(d.created, [result.appDataRoot, result.agentDataRoot]);
    assert.deepEqual(d.changes, []);
  });
});

test('公开模式仅提示网页取件，进程空闲策略按部署选择，允许显式设为零', () => {
  simulate('linux', ({ env }) => {
    assert.equal(paths.isPublicMode(), false);
    assert.equal(paths.alsoAvailableHint(), '桌面与网页端');
    assert.equal(paths.residentWorkerIdleTtlMs(), 2 * 3600_000);
    env.OWLAGENT_PUBLIC_MODE = '1';
    assert.equal(paths.isPublicMode(), true);
    assert.equal(paths.alsoAvailableHint(), '网页端');
    for (const bad of ['-1', 'Infinity', 'bad']) {
      env.OWLAGENT_CHAT_WORKER_IDLE_MS = bad;
      assert.equal(paths.residentWorkerIdleTtlMs(), 15 * 60_000);
    }
    for (const ms of [0, 1234]) {
      env.OWLAGENT_CHAT_WORKER_IDLE_MS = String(ms);
      assert.equal(paths.residentWorkerIdleTtlMs(), ms);
    }
  });
});
