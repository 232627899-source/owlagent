import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  resolveEnginePython,
  formatEngineStartError,
  formatEngineExitNotice,
} from '../../src/core/engine-run.js';
import { ChatWorkerPool } from '../../src/chat/worker-pool.js';
import { readShardsStrict, SHARD_FORMAT, writeUserShards } from '../../src/chat/conv-shards.js';
import { CleanupStore } from '../../src/cleanup/store.js';
import { createCleanupRouter } from '../../src/cleanup/routes.js';
import { ProcessGuard } from '../../src/runtime/process-guard.js';
import { queryWorkspaceFiles } from '../../src/chat/workspace-files.js';
import { adminPermissions } from '../../src/auth/permissions.js';

const enginePythonMod = () =>
  import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as Promise<{
    venvPythonPath: (root?: string) => string;
    isVenvUsable: (venvExe: string) => boolean;
    enginePython: (root?: string, opts?: { quiet?: boolean }) => { exe: string; isVenv: boolean; from: string };
    GLOBAL_PYTHON: string;
  }>;

test('跨电脑拷贝：engine/.venv 的 pyvenv.cfg 指向不存在的原电脑路径时自动跳过并优先采用随包 runtime/python', async () => {
  const { venvPythonPath, isVenvUsable, enginePython, GLOBAL_PYTHON } = await enginePythonMod();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-portable-py-'));
  const savedEnv = process.env.OWLAGENT_PYTHON;
  delete process.env.OWLAGENT_PYTHON;
  try {
    const venvExe = venvPythonPath(dir);
    fs.mkdirSync(path.dirname(venvExe), { recursive: true });
    fs.writeFileSync(venvExe, 'stub');
    const cfgPath = path.resolve(path.dirname(venvExe), '..', 'pyvenv.cfg');
    const missingForeignHome = path.join(dir, 'nonexistent-colleague-pc', 'Python314');
    fs.writeFileSync(cfgPath, `home = ${missingForeignHome}\nversion = 3.14.7\n`, 'utf8');

    assert.equal(isVenvUsable(venvExe), false, '指向其他电脑缺失目录的 venv 必须判为不可用');
    assert.equal(resolveEnginePython(dir), GLOBAL_PYTHON, '坏 venv 应跳过并回退这个系统的默认名字（Windows 是 python，macOS / Linux 是 python3）');
    assert.equal(enginePython(dir, { quiet: true }).exe, GLOBAL_PYTHON);

    // 放入随包便携 Python（如安装包 app/ 上一层的 runtime/python）后应自动命中
    const installRoot = path.join(dir, 'pkg');
    const appDir = path.join(installRoot, 'app');
    const foreignAppVenv = venvPythonPath(appDir);
    fs.mkdirSync(path.dirname(foreignAppVenv), { recursive: true });
    fs.writeFileSync(foreignAppVenv, 'stub');
    fs.writeFileSync(path.resolve(path.dirname(foreignAppVenv), '..', 'pyvenv.cfg'), `home = ${missingForeignHome}\n`, 'utf8');

    const bundledRel = process.platform === 'win32'
      ? path.join('runtime', 'python', 'python.exe')
      : path.join('runtime', 'python', 'bin', 'python3');
    const bundledExe = path.join(installRoot, bundledRel);
    fs.mkdirSync(path.dirname(bundledExe), { recursive: true });
    fs.writeFileSync(bundledExe, 'portable-py');

    assert.equal(resolveEnginePython(appDir), bundledExe, '安装包 app 目录应自动定位上一层的 runtime/python');
    const picked = enginePython(appDir, { quiet: true });
    assert.equal(picked.exe, bundledExe);
    assert.equal(picked.from, 'bundled');
  } finally {
    if (savedEnv === undefined) delete process.env.OWLAGENT_PYTHON;
    else process.env.OWLAGENT_PYTHON = savedEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('跨电脑无 Python 时：ChatWorkerPool.prewarm 遇到 spawn ENOENT 绝不冒泡 uncaughtException 杀掉后端', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-prewarm-enoent-'));
  const pool = new ChatWorkerPool();
  const uncaught: Error[] = [];
  const onUncaught = (err: Error): void => {
    uncaught.push(err);
  };
  process.on('uncaughtException', onUncaught);
  try {
    pool.prewarm('colleague', {
      engineDir: dir,
      py: path.join(dir, 'definitely-missing-python-binary'),
      childEnv: { ...process.env },
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(uncaught.length, 0, '预热子进程 ENOENT 绝不能变成未捕获异常导致后端退出');
    assert.equal(pool.get('colleague'), undefined, '启动失败的子进程不应留在常驻池内阻塞后续回退');
  } finally {
    process.off('uncaughtException', onUncaught);
    pool.stopReaper();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺 Python 或坏虚拟环境退出码转成明确中文指引', () => {
  const enoent = Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' });
  const startMsg = formatEngineStartError(enoent);
  assert.ok(startMsg.includes('runtime/python') && startMsg.includes('环境要求'));

  const exit106 = formatEngineExitNotice(106, '默认提示');
  assert.ok(exit106.includes('106') && exit106.includes('runtime/python'));
  assert.equal(formatEngineExitNotice(1, '默认提示'), '默认提示');
});

test('会话分片严格读取跳过 .repair-backup 备份目录，不再触发清理扫描报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-shards-backup-'));
  try {
    fs.writeFileSync(path.join(dir, '_format.json'), JSON.stringify({ format: SHARD_FORMAT }), 'utf8');
    writeUserShards(dir, 'admin', [{ id: 'c-1', updatedAt: 1000 }], 'all', []);
    // 模拟修复脚本留下的 .repair-backup 目录（内部无 _order.json）
    const backupDir = path.join(dir, '.repair-backup');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'c-1.bak.json'), '{"id":"c-1"}', 'utf8');

    const res = readShardsStrict<{ id: string; updatedAt: number }>(dir);
    assert.equal(res.users.admin?.length, 1);
    assert.equal(res.users.admin?.[0]?.id, 'c-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('清理路由后台 warm() 失败时绝不回落主线程同步扫盘阻塞事件循环，显式 /scan 仍正常兜底', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-cleanup-warm-'));
  let mainThreadScans = 0;
  class ProbeCleanupStore extends CleanupStore {
    override async scanOffThread(): Promise<ReturnType<CleanupStore['scan']>> {
      throw new Error('模拟工作线程暂不可用');
    }
    override scan(olderThanDaysRaw?: unknown, liveBuckets?: string[]): ReturnType<CleanupStore['scan']> {
      mainThreadScans += 1;
      return super.scan(olderThanDaysRaw, liveBuckets);
    }
  }
  try {
    const store = new ProbeCleanupStore(dir);
    const router = createCleanupRouter(store);
    await router.warm();
    assert.equal(mainThreadScans, 0, '后台预热失败时绝不能回落主线程同步扫描冻住 HTTP 服务');

    // 管理员主动点开面板调 GET /scan 时，若工作线程不可用仍保底返回结果
    const app = express();
    app.use((_req, res, next) => {
      res.locals.auth = { username: 'admin', role: 'admin', permissions: ['settings'] };
      next();
    });
    app.use('/api/cleanup', router);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address() as { port: number };
      const resp = await fetch(`http://127.0.0.1:${addr.port}/api/cleanup/scan`);
      assert.equal(resp.status, 200);
      assert.equal(mainThreadScans, 1);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('开机重启后残留过期 backend-guard.json 且端口空闲时：acquire 直接接管，不拉起 PowerShell 查询映像阻塞启动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-guard-fastboot-'));
  try {
    const staleGuard = {
      pid: process.pid,
      token: '0123456789abcdef01234567',
      image: process.execPath,
      startedAt: Date.now() - 3600_000,
      heartbeatAt: Date.now() - 3600_000,
    };
    fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify(staleGuard), 'utf8');
    let imageChecks = 0;
    class ProbeGuard extends ProcessGuard {
      override imageMatches(): boolean {
        imageChecks += 1;
        return true;
      }
    }
    const guard = new ProbeGuard(dir, { port: 1 });
    assert.equal(guard.acquire(), true);
    assert.equal(imageChecks, 0, '过期心跳且目标端口空闲时不应执行慢速映像核对');
    guard.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工作区 @ 文件检索：排除 .lockb 二进制锁文件并正常命中代码文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ws-files-'));
  const savedAppData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = dir;
  try {
    const convDir = path.join(dir, 'workspace', 'conv-c100');
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, 'bun.lockb'), 'binary', 'utf8');
    fs.writeFileSync(path.join(convDir, 'main.ts'), 'export const x = 1;\n', 'utf8');
    const res = await queryWorkspaceFiles(
      {
        username: 'admin',
        role: 'admin',
        profileDir: 'admin',
        permissions: adminPermissions(),
        via: 'session',
        workspaceKey: 'admin',
      },
      { convId: 'c100', q: '' },
    );
    const paths = res.files.map((f) => f.path);
    assert.ok(paths.includes('main.ts'));
    assert.ok(!paths.includes('bun.lockb'), '.lockb 二进制锁文件不应进入 @ 联想列表');
  } finally {
    if (savedAppData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = savedAppData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动与守护脚本语法门禁：supervisor / forensics / policy / engine-python 均通过 node --check 解析', () => {
  const scriptsDir = fileURLToPath(new URL('../../../../scripts/', import.meta.url));
  for (const name of [
    'supervisor.mjs',
    'supervisor-policy.mjs',
    'supervisor-forensics.mjs', 'instance-lock.mjs',
    'engine-python.mjs',
    'startup-check.mjs',
  ]) {
    execFileSync(process.execPath, ['--check', path.join(scriptsDir, name)], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
  }
});

test('启动器防卡死：残留 guard/lock 的 PID 被其他 node.exe 复用但心跳已过期时判 COLD，不卡在 starting.html', { skip: process.platform !== 'win32' }, () => {
  const launcher = fileURLToPath(new URL('../../../../双击看首屏.cmd', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-launcher-stale-pid-'));
  try {
    const expired = Date.now() - 3_600_000;
    fs.writeFileSync(
      path.join(dir, 'backend-guard.json'),
      JSON.stringify({ pid: process.pid, token: 'x'.repeat(24), image: process.execPath, startedAt: expired, heartbeatAt: expired }, null, 1),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'supervisor.lock'),
      JSON.stringify({ pid: process.pid, startedAt: expired, heartbeatAt: expired, launcher: 'script', ppid: process.ppid }),
      'utf8',
    );
    const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${launcher}" --dry-run"`], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: '65431' },
    });
    assert.match(String(r.stdout || ''), /LAUNCH-JUDGE=COLD/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


