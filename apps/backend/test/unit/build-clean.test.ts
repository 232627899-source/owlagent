import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

function npmCli(): string {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter((p): p is string => !!p);
  const found = candidates.find((p) => fs.existsSync(p));
  assert.ok(found, '必须找到 npm-cli.js，测试才能真跑 package.json 的 build 入口');
  return found;
}

function envWithoutGit(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const systemRoot = env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(systemRoot, 'System32'), systemRoot);
  } else {
    dirs.push('/bin'); // npm 跑脚本要用 sh
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') env[key] = dirs.join(path.delimiter);
  }
  return env;
}

function makeCopy(): { root: string; backend: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'OwlAgent P2-05 中文 空格 '));
  const backend = path.join(root, 'apps', 'backend');
  fs.mkdirSync(path.join(backend, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(BACKEND, 'package.json'), path.join(backend, 'package.json'));
  fs.copyFileSync(path.join(BACKEND, 'tsconfig.json'), path.join(backend, 'tsconfig.json'));
  fs.copyFileSync(path.join(REPO, 'scripts', 'gen-build-info.mjs'), path.join(root, 'scripts', 'gen-build-info.mjs'));
  fs.writeFileSync(path.join(root, 'README.md'), '# 临时构建副本\n', 'utf8');
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(backend, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return { root, backend };
}

function build(backend: string) {
  return spawnSync(process.execPath, [npmCli(), 'run', 'build'], {
    cwd: backend,
    env: envWithoutGit(),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 90_000,
  });
}

function assertBuilt(backend: string, result: ReturnType<typeof build>): void {
  assert.equal(result.status, 0, `临时副本构建必须成功\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}\nerror:${String(result.error || '')}`);
  assert.ok(fs.existsSync(path.join(backend, 'dist', 'build-info.json')), '成功构建后才应生成 build-info.json');
}

test('P2-05 构建：中文/空格临时副本连续构建，删源后旧 js/map 必须消失', { timeout: 120_000 }, () => {
  const { root, backend } = makeCopy();
  try {
    const src = path.join(backend, 'src');
    fs.writeFileSync(path.join(src, 'keep.ts'), "export const keep: string = 'fresh';\n", 'utf8');
    fs.writeFileSync(path.join(src, 'remove.ts'), "export const removed: string = 'old';\n", 'utf8');
    assertBuilt(backend, build(backend));
    assert.ok(fs.existsSync(path.join(backend, 'dist', 'remove.js')));
    assert.ok(fs.existsSync(path.join(backend, 'dist', 'remove.js.map')));

    fs.rmSync(path.join(src, 'remove.ts'));
    assertBuilt(backend, build(backend));
    assert.ok(fs.existsSync(path.join(backend, 'dist', 'keep.js')), '保留源码必须真编出 js');
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'remove.js')), false, '删除源码后旧 js 不得残留');
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'remove.js.map')), false, '删除源码后旧 source map 不得残留');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P2-05 构建：预置陈旧 dist + 编译错误必须非零，旧产物和新 build-info 都不得冒充成功', { timeout: 120_000 }, () => {
  const { root, backend } = makeCopy();
  try {
    const src = path.join(backend, 'src');
    fs.writeFileSync(path.join(src, 'keep.ts'), "export const keep: string = 'valid';\n", 'utf8');
    assertBuilt(backend, build(backend));

    fs.writeFileSync(path.join(backend, 'dist', 'stale-sentinel.js'), 'module.exports = "STALE";\n', 'utf8');
    fs.writeFileSync(path.join(backend, 'dist', 'stale-sentinel.js.map'), '{"version":3,"sources":["stale.ts"]}\n', 'utf8');
    fs.writeFileSync(path.join(src, 'keep.ts'), "export const keep: number = 'deliberate compile error';\n", 'utf8');
    const failed = build(backend);
    assert.notEqual(failed.status, 0, `编译错误必须让 build 非零\nstdout:\n${failed.stdout}\nstderr:\n${failed.stderr}`);
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'stale-sentinel.js')), false, '编译前必须清掉陈旧 js');
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'stale-sentinel.js.map')), false, '编译前必须清掉陈旧 map');
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'keep.js')), false, 'noEmitOnError：编译错误不得留下看似新鲜的 js');
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'keep.js.map')), false, 'noEmitOnError：编译错误不得留下看似新鲜的 map');
    assert.equal(fs.existsSync(path.join(backend, 'dist', 'build-info.json')), false, '编译失败后不得执行 gen-build-info，也不得保留上一轮构建信息');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
