// 用真实入口脚本、临时安装目录和只打印参数的 Node 替身，确保 shell 不会切到同名的另一份安装。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const windows = process.platform === 'win32';
const shell = windows ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : '/bin/sh';
const skip = windows && !fs.existsSync(shell) ? 'Windows 需要 Git Bash 来执行 POSIX 入口' : false;

function fixture(t, installed) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-launch-path-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = '资料 [办公]';
  for (const [dir, id] of [['.', 'current'], ['other', 'other']]) {
    const root = path.join(base, dir, folder);
    const runtime = path.join(root, 'runtime/node/bin');
    const app = installed ? path.join(root, 'app') : root;
    fs.mkdirSync(runtime, { recursive: true });
    fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(app, 'scripts/posix-launcher.mjs'), '// fixture\n');
    fs.writeFileSync(path.join(runtime, 'node'), '#!/bin/sh\nprintf "%s\\n" "' + id + '" "$2"\n', { mode: 0o755 });
    for (const file of ['owlagent.sh', '双击看首屏.command', '停止.command']) {
      const dest = path.join(root, file);
      fs.copyFileSync(path.join(repo, file), dest);
      fs.chmodSync(dest, 0o755);
    }
  }
  if (!windows) fs.symlinkSync(folder + '/owlagent.sh', path.join(base, 'shortcut'));
  return (file, mode, search = '$PWD/other') => {
    const command = 'export CDPATH="' + search + '"; exec /bin/sh "$1" status';
    const r = spawnSync(shell, ['-c', command, 'path-check', file], {
      cwd: base, encoding: 'utf8', timeout: 20000, input: '\n',
      env: { ...process.env, BASH_ENV: '', ENV: '' },
    });
    assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout);
    assert.deepEqual(r.stdout.trim().split(/\r?\n/), ['current', mode], file);
  };
}

for (const installed of [false, true]) {
  test((installed ? '安装包' : '源码') + '的相对入口不受 CDPATH 输出和其他同名目录影响', { skip }, (t) => {
    const run = fixture(t, installed);
    run('资料 [办公]/owlagent.sh', 'status', '$PWD');
    run('资料 [办公]/owlagent.sh', 'status');
    run('./资料 [办公]/owlagent.sh', 'status');
    if (!windows) run('shortcut', 'status');
  });
}

for (const [file, action] of [['双击看首屏.command', 'start'], ['停止.command', 'stop']]) {
  test(file + ' 只操作脚本所在的目录', { skip }, (t) => {
    const run = fixture(t, false);
    run('资料 [办公]/' + file, action);
  });
}
