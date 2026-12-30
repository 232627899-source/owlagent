// 启动入口 owlagent.sh 自己的几件事：缺文件时说得清楚；升级换到一半断了电，先把程序恢复完整再启动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const posix = { skip: process.platform === 'win32' ? '只用于 macOS / Linux' : false };
const { swapIn } = await import(new URL('../../../../scripts/posix-upgrade.mjs', import.meta.url).href);

function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sh-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const run = (root, env = {}) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OWLAGENT_/.test(k)));
  const r = spawnSync('/bin/sh', [path.join(root, 'owlagent.sh'), 'status'], { encoding: 'utf8', env: { ...clean, HOME: root, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('程序文件缺了：中文提示完整，退出码是 3，和语言环境无关', posix, (t) => {
  const root = temp(t);
  fs.copyFileSync(path.join(REPO, 'owlagent.sh'), path.join(root, 'owlagent.sh'));
  for (const LC_ALL of ['zh_CN.UTF-8', 'en_US.UTF-8', 'C']) {
    const r = run(root, { LC_ALL });
    assert.equal(r.code, 3, `${LC_ALL}：${r.err}`);
    assert.match(r.err, /程序文件不完整：找不到 .*posix-launcher\.mjs。请重新解压安装包。/);
  }
});

test('脚本外壳闸：变量后面紧跟中文必须写花括号，写成 ${名字} 的放行', posix, (t) => {
  const gate = (text) => {
    const root = temp(t);
    fs.writeFileSync(path.join(root, 'a.sh'), `#!/bin/sh\n${text}\n`);
    fs.writeFileSync(path.join(root, '没有扩展名'), `#!/bin/sh\n${text}\n`);
    const r = spawnSync(process.execPath, [path.join(REPO, 'scripts/script-shell-gate.mjs'), '--root', root], { encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) } });
    return { code: r.status, hits: `${r.stdout}${r.stderr}`.split('\n').filter((line) => line.includes('变量 $dir')).length };
  };
  assert.deepEqual(gate('echo "在 $dir。"'), { code: 1, hits: 2 });
  assert.deepEqual(gate('echo "在 ${dir}。 $dir ，$dir/里"'), { code: 0, hits: 0 });
});

/** 摆一份能真跑的程序：启动器打印自己和运行环境各是哪一版，两边对不上就是新旧混着跑了。 */
function lay(dir, version) {
  fs.mkdirSync(path.join(dir, 'app/scripts'), { recursive: true });
  for (const name of ['posix-upgrade.mjs', 'process-mark.mjs', 'package-manifest.mjs']) fs.copyFileSync(path.join(REPO, 'scripts', name), path.join(dir, 'app/scripts', name));
  fs.writeFileSync(path.join(dir, 'app/scripts/posix-launcher.mjs'), `import fs from 'node:fs';\nconsole.log('启动器${version} 运行环境' + fs.readFileSync(new URL('../../runtime/版本', import.meta.url), 'utf8') + ' ' + process.argv.slice(2).join(' '));\n`);
  fs.mkdirSync(path.join(dir, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, 'runtime/node/bin/node'));
  fs.writeFileSync(path.join(dir, 'runtime/版本'), version);
  fs.writeFileSync(path.join(dir, 'owlagent-version.json'), JSON.stringify({ commit: version }));
  fs.copyFileSync(path.join(REPO, 'owlagent.sh'), path.join(dir, 'owlagent.sh'));
  fs.chmodSync(path.join(dir, 'owlagent.sh'), 0o755);
}
const NAMES = ['app', 'owlagent-version.json', 'owlagent.sh', 'runtime'];

/** 换程序做到第 n 个动作时断电：之后的动作，包括出错处理，都没有机会执行。返回有没有断成（没断成＝全做完了）。 */
function swapUntil(n, root, fresh) {
  const names = ['renameSync', 'mkdirSync', 'rmSync', 'linkSync', 'copyFileSync', 'writeSync'];
  const real = Object.fromEntries(names.map((name) => [name, fs[name]]));
  let count = 0;
  for (const name of names) fs[name] = (...args) => { if ((count += 1) > n) throw new Error('断电'); return real[name](...args); };
  try { swapIn(root, fresh); } catch { /* 断电 */ } finally { Object.assign(fs, real); }
  return count > n;
}

test('升级时在每个动作上断电：入口脚本一直在，再运行它，跑起来的总是完整的同一版', posix, (t) => {
  for (const again of [false, true]) {
    const seen = new Set();
    for (let n = 0; ; n++) {
      const root = path.join(temp(t), '安装 目录');
      lay(root, '旧');
      if (again) lay(path.join(root, '_upgrade-prev'), '更旧');
      const work = path.join(root, '.owlagent-upgrade');
      lay(path.join(work, 'new'), '新');
      const cut = swapUntil(n, root, path.join(work, 'new'));
      const missing = ['app', 'runtime'].filter((name) => !fs.existsSync(path.join(root, name)));
      const r = run(root);
      assert.equal(r.code, 0, `第 ${n} 个动作前断电：${r.err}`);
      assert.equal(r.out.trim(), cut ? '启动器旧 运行环境旧 status' : '启动器新 运行环境新 status', `第 ${n} 个动作前断电`);
      if (/正在恢复程序/.test(r.err)) {
        seen.add(missing.join() || '两边都在');
        assert.deepEqual(fs.readdirSync(root).sort(), [...(again ? ['_upgrade-prev'] : []), ...NAMES], `第 ${n} 个动作前断电`);
        assert.ok(fs.statSync(path.join(root, 'owlagent.sh')).mode & 0o100, '入口脚本要还能直接运行');
      }
      if (!cut) break;
    }
    assert.deepEqual([...seen].sort(), ['app', 'runtime', '两边都在'], '缺一块的、两边都在却对不上的，都要断到过');
  }
});

test('全换好以后断电：文件完整就照常用新版；启动要用的文件是空的，用留着的旧版换回来', posix, (t) => {
  for (const empty of ['', 'app/scripts/posix-launcher.mjs', 'runtime/node/bin/node']) {
    const root = path.join(temp(t), '安装 目录');
    lay(root, '旧');
    const work = path.join(root, '.owlagent-upgrade');
    lay(path.join(work, 'new'), '新');
    assert.equal(swapUntil(Infinity, root, path.join(work, 'new')), false);
    if (empty) {
      fs.rmSync(path.join(root, empty));
      fs.writeFileSync(path.join(root, empty), '', { mode: 0o755 }); // 空的却带着执行权限：dash 会当它运行成功，一个字都不说
    }
    const r = run(root);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), empty ? '启动器旧 运行环境旧 status' : '启动器新 运行环境新 status', empty || '完整');
    assert.equal(/正在恢复程序/.test(r.err), !!empty);
  }
});

test('随包的运行环境是空文件、又没有升级记录可以恢复：不能一声不响地当成启动成功', posix, (t) => {
  const root = temp(t);
  lay(root, '旧');
  fs.rmSync(path.join(root, 'runtime/node/bin/node'));
  fs.writeFileSync(path.join(root, 'runtime/node/bin/node'), '', { mode: 0o755 });
  const r = run(root, { OWLAGENT_NODE: process.execPath });
  assert.equal(r.out.trim(), '启动器旧 运行环境旧 status', '空的不算，接着找下一个能用的');
});
