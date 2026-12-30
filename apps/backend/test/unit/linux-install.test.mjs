// Linux 安装脚本（发行工具/linux）真跑：程序、数据目录都是临时的；要管理员身份或系统服务的命令换成替身，
// 脚本里写死的系统目录也换成临时目录下的，绝不碰这台机器的 /etc、/usr 和 /opt。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const LINUX = path.join(REPO, '发行工具/linux');
const posix = { skip: process.platform === 'win32' ? '只用于 macOS / Linux' : false };
const { serverInstall } = await import(new URL('../../../../scripts/posix-upgrade.mjs', import.meta.url).href);
const { writeManifest } = await import(new URL('../../../../scripts/package-manifest.mjs', import.meta.url).href);
const { ownRecord } = await import(new URL('../../../../scripts/process-mark.mjs', import.meta.url).href);
const PROGRAM = ['app', 'owlagent-manifest.txt', 'owlagent-version.json', 'owlagent.sh', 'install.sh', 'uninstall.sh', 'runtime', 'starting.html', '使用说明.txt'];

function scene(t, { uid = 1000 } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-install-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const write = (file, text, mode = 0o644) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); fs.chmodSync(file, mode); };
  const system = path.join(base, 'system');
  for (const dir of ['run/systemd/system', 'etc/systemd/system', 'usr/local/bin', 'usr/bin']) fs.mkdirSync(path.join(system, dir), { recursive: true });
  const pack = path.join(base, '解压', 'OwlAgent');

  // 替身命令。cp 数到第 FAIL_CP 次就当磁盘写满。
  const bin = path.join(base, 'bin');
  const stub = (name, body) => write(path.join(bin, name), `#!/bin/sh\n${body}\n`, 0o755);
  stub('uname', '[ "$1" = -m ] && echo x86_64 || echo Linux');
  stub('getconf', 'echo "glibc 2.39"');
  // NEW_USER=1 当专用账号还没有建。SELINUX 是 getenforce 的回答。
  stub('id', `case "$1 \${2:-}" in "-u ") echo ${uid} ;; "-u "*) echo 990 ;; "-gn "*) echo svcgroup ;; *) [ -z "\${NEW_USER:-}" ] ;; esac`);
  stub('getenforce', 'echo "${SELINUX:-Disabled}"');
  stub('cp', `n=$(( $(cat '${base}/cp-count' 2>/dev/null || echo 0) + 1 )); echo $n > '${base}/cp-count'
[ "$n" != "\${FAIL_CP:-0}" ] || { echo "cp: No space left on device" >&2; exit 1; }
for a in "$@"; do shift; [ "$a" = --preserve=mode,timestamps ] && a=-p; set -- "$@" "$a"; done
exec /bin/cp "$@"`);
  // 落盘那一刻程序挪到位没有，记下来。SYNC_F=1 当这个系统的 sync 不认 -f。
  stub('sync', `[ "\${1:-}" != -f ] || [ -z "\${SYNC_F:-}" ] || exit 1
for d in "\${SYNC_ROOT:-}" ; do [ -e "$d/app" ] && at=挪好了 || at=还没挪; done; echo "sync $* $at" >> '${base}/calls'`);
  for (const name of ['chown', 'useradd', 'systemctl', 'restorecon', 'update-desktop-database']) stub(name, `echo ${name} "$@" >> '${base}/calls'`);
  const run = (script, args, env = {}) => {
    fs.rmSync(path.join(base, 'cp-count'), { force: true });
    const r = spawnSync('/bin/sh', [script, ...args], { encoding: 'utf8', input: '', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: base, TMPDIR: base, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8', ...env } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return { base, system, pack, run, write, stub, install: (args, env) => run(path.join(pack, 'install.sh'), args, env) };
}
function unpackTestBundle({ system, pack, write }) {
  const adapt = (file) => fs.readFileSync(file, 'utf8').replace(/(?<![\w@}])\/(?=run\/systemd\/system|etc\/systemd|etc\/owlagent|usr\/local\/bin|usr\/bin\/owlagentctl|sys\/fs\/selinux|opt\/\*|usr\/\*)/g, `${system}/`);

  // 安装包
  for (const name of ['install.sh', 'uninstall.sh']) write(path.join(pack, name), adapt(path.join(LINUX, name)), 0o755);
  for (const name of fs.readdirSync(path.join(LINUX, 'server'))) write(path.join(pack, 'app/deploy/linux', name), adapt(path.join(LINUX, 'server', name)));
  write(path.join(pack, 'app/deploy/linux/owlagent.svg'), '<svg/>');
  write(path.join(pack, 'app/scripts/package-manifest.mjs'), fs.readFileSync(path.join(REPO, 'scripts/package-manifest.mjs')));
  write(path.join(pack, 'owlagent.sh'), '#!/bin/sh\n', 0o755);
  write(path.join(pack, 'runtime/node/bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, 0o755);
  write(path.join(pack, 'runtime/python/bin/python3'), '#!/bin/sh\necho Python\n', 0o755);
  for (const name of ['starting.html', '使用说明.txt', 'cert/README.txt']) write(path.join(pack, name), name);
  write(path.join(pack, 'owlagent-version.json'), JSON.stringify({ product: 'OwlAgent', arch: 'x64', minGlibc: '2.28' }, null, 2));
  writeManifest(pack);
}

const commandLog = (s) => fs.readFileSync(path.join(s.base, 'calls'), 'utf8');
const listing = (dir) => fs.readdirSync(dir).sort();
const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);

test('桌面版：复制到一半磁盘满，残留清干净，腾出空间后同一条命令能装完', posix, (t) => {
  const s = scene(t);
  unpackTestBundle(s);
  const target = path.join(s.base, '我的 OwlAgent');
  s.write(path.join(target, 'data/app/对话.json'), '不能动');
  const failed = s.install(['--dir', target], { FAIL_CP: '2' });
  assert.equal(failed.code, 1);
  assert.match(failed.out, /磁盘空间[\s\S]*重新运行同一条命令/);
  assert.deepEqual(listing(target), ['data'], '不能留下装了一半的程序，否则重试时会让人去运行一个不存在的文件');

  const ok = s.install(['--dir', target], { SYNC_ROOT: target });
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual(listing(target), [...PROGRAM, 'cert', 'data'].sort());
  assert.match(commandLog(s), /^sync -f .*\/我的 OwlAgent\/\.owlagent-install 还没挪$/m, '内容先落盘再挪到位，装完马上断电也不会剩下一批空文件');
  assert.equal(fs.readFileSync(path.join(target, 'data/app/对话.json'), 'utf8'), '不能动');
  const again = s.install(['--dir', target]);
  assert.equal(again.code, 1);
  assert.match(again.out, /已经装过[\s\S]*owlagent\.sh" upgrade/);
});

test('桌面版：挪到位的途中断了，重试会接着安装；用户自己的同名文件夹绝不碰', posix, (t) => {
  const s = scene(t);
  unpackTestBundle(s);
  const target = path.join(s.base, 'half');
  s.stub('mv', 'case "$*" in *"/runtime "*) exit 1 ;; esac\nexec /bin/mv "$@"');
  const interrupted = s.install(['--dir', target]);
  assert.equal(interrupted.code, 1, interrupted.out);
  assert.ok(fs.existsSync(path.join(target, 'app/scripts/package-manifest.mjs')));
  assert.ok(fs.existsSync(path.join(target, '.owlagent-install/runtime/node/bin/node')));
  const inode = fs.statSync(path.join(target, 'app')).ino;
  s.stub('mv', 'exec /bin/mv "$@"');
  const ok = s.install(['--dir', target], { SYNC_ROOT: target, SYNC_F: '1' });
  assert.equal(ok.code, 0, ok.out);
  assert.match(commandLog(s), /^sync {2}挪好了$/m, '不认 -f 的系统退回普通的 sync');
  assert.match(ok.out, /上次没有安装完/);
  assert.equal(fs.statSync(path.join(target, 'app')).ino, inode, '已挪到位的文件夹没有被删除');
  assert.deepEqual(listing(target), [...PROGRAM, 'cert'].sort());

  const mine = path.join(s.base, 'project');
  s.write(path.join(mine, 'app/我的代码.txt'), '别删');
  const refused = s.install(['--dir', mine]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /已经有别的文件（app）/);
  assert.equal(fs.readFileSync(path.join(mine, 'app/我的代码.txt'), 'utf8'), '别删');
});

test('安装前核对临时目录。文件、链接和来历不明的同名目录都不能使已有内容被清除', posix, (t) => {
  for (const server of [false, true]) {
    const s = scene(t, { uid: server ? 0 : 1000 });
    unpackTestBundle(s);
    for (const kind of ['file', 'directory', 'link', 'stranger']) {
      const root = path.join(s.base, kind);
      const stage = path.join(root, '.owlagent-install');
      const project = path.join(root, 'app/notes');
      s.write(project, '原始资料');
      if (kind === 'file') s.write(stage, '手记');
      if (kind === 'link') fs.symlinkSync(path.join(root, 'app'), stage, 'dir');
      if (kind === 'directory' || kind === 'stranger') s.write(path.join(stage, 'runtime/item'), '项目自己的文件');
      if (kind === 'stranger') s.write(path.join(root, 'README'), '不要动');
      const before = listing(root);
      const r = s.install([...(server ? ['--server', '--http', '--no-start'] : []), '--dir', root]);
      assert.equal(r.code, 1, r.out);
      assert.deepEqual(listing(root), before);
      assert.equal(fs.readFileSync(project, 'utf8'), '原始资料');
      if (kind === 'file') assert.equal(fs.readFileSync(stage, 'utf8'), '手记');
      if (kind === 'link') assert.equal(fs.readlinkSync(stage), path.join(root, 'app'));
      if (kind === 'directory' || kind === 'stranger') assert.equal(fs.readFileSync(path.join(stage, 'runtime/item'), 'utf8'), '项目自己的文件');
    }
  }
});

test('目标指向解压目录内部时提前拒绝，允许明确选择当前目录就地安装', posix, (t) => {
  const s = scene(t);
  unpackTestBundle(s);
  const link = path.join(s.base, '解压别名');
  fs.symlinkSync(s.pack, link, 'dir');
  for (const source of [s.pack, link]) {
    const root = path.join(source, '副本', '下一级');
    const r = s.install(['--dir', root]);
    assert.equal(r.code, 1, r.out);
    assert.equal(fs.existsSync(path.join(source, '副本')), false);
  }
  assert.equal(s.install(['--dir', link]).code, 0);
  assert.equal(s.install(['--dir', '']).code, 2);
});

test('重装保留证书目录的个人文件，不写向别处的链接，不在非空目录继续安装', posix, (t) => {
  for (const server of [false, true]) {
    const s = scene(t, { uid: server ? 0 : 1000 });
    unpackTestBundle(s);
    const args = (dir) => [...(server ? ['--server', '--http', '--no-start'] : []), '--dir', dir];
    const elsewhere = path.join(s.base, 'saved');
    s.write(path.join(elsewhere, 'README.txt'), '备份');
    for (const key of ['cert', 'data', 'cert/README.txt', 'app', '..hidden']) {
      const dir = path.join(s.base, key.replaceAll('/', '-').replaceAll('.', '_'));
      const entry = path.join(dir, key);
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      const file = key === 'cert/README.txt';
      if (key === 'app') fs.symlinkSync(path.join(s.base, '不存在'), entry);
      else if (key === '..hidden') s.write(entry, '其他资料');
      else fs.symlinkSync(file ? path.join(elsewhere, 'README.txt') : elsewhere, entry);
      const before = listing(dir);
      const r = s.install(args(dir));
      assert.equal(r.code, 1, r.out);
      assert.deepEqual(listing(dir), before);
      assert.deepEqual(listing(elsewhere), ['README.txt']);
      assert.equal(fs.readFileSync(path.join(elsewhere, 'README.txt'), 'utf8'), '备份');
    }
    const dir = path.join(s.base, 'reinstall');
    s.write(path.join(dir, 'cert/README.txt'), '我的证书说明');
    const ok = s.install(args(dir));
    assert.equal(ok.code, 0, ok.out);
    assert.equal(fs.readFileSync(path.join(dir, 'cert/README.txt'), 'utf8'), '我的证书说明');
    const check = () => s.run(path.join(dir, 'install.sh'), ['--check']);
    const installed = check();
    assert.equal(installed.code, 0, installed.out);
    s.write(path.join(dir, 'starting.html'), '程序已改动');
    assert.equal(check().code, 3);
  }
});

test('桌面版卸载按完整启动命令核对菜单归属，能清理包含特殊字符的路径', posix, (t) => {
  for (const folder of ['包含 % 字符', '价格 $1', '有 " 引号', '带反斜线 \\ 的目录']) {
    const s = scene(t);
    unpackTestBundle(s);
    const root = path.join(s.base, folder);
    const entry = path.join(s.base, '.local/share/applications/owlagent.desktop');
    const icon = path.join(s.base, '.local/share/icons/hicolor/scalable/apps/owlagent.svg');
    const installed = s.install(['--dir', root]);
    assert.equal(installed.code, 0, installed.out);
    assert.equal(fs.existsSync(entry), true);
    const removed = s.run(path.join(root, 'uninstall.sh'), ['--yes']);
    assert.equal(removed.code, 0, removed.out);
    assert.equal(fs.existsSync(entry), false, folder);
    assert.equal(fs.existsSync(icon), false, folder);
  }
  const s = scene(t);
  unpackTestBundle(s);
  const root = path.join(s.base, 'current');
  const other = path.join(s.base, 'older') + root;
  for (const dir of [root, other]) assert.equal(s.install(['--dir', dir]).code, 0);
  const entry = path.join(s.base, '.local/share/applications/owlagent.desktop');
  const content = fs.readFileSync(entry, 'utf8');
  assert.equal(s.run(path.join(root, 'uninstall.sh'), ['--yes']).code, 0);
  assert.equal(fs.readFileSync(entry, 'utf8'), content);
});

test('复制后挪到一半再遇到内容变化时停止，恢复原文件以后可继续安装桌面版和服务器版', posix, (t) => {
  for (const server of [false, true]) {
    const s = scene(t, { uid: server ? 0 : 1000 });
    unpackTestBundle(s);
    const root = path.join(s.base, 'recover');
    const stage = path.join(root, '.owlagent-install');
    const args = [...(server ? ['--server', '--http', '--no-start'] : []), '--dir', root];
    const note = path.join(root, 'data/app/user');
    s.write(note, '保留');
    s.stub('mv', 'case "$*" in *"/owlagent.sh "*) exit 1 ;; esac\nexec /bin/mv "$@"');
    const failed = s.install(args);
    assert.equal(failed.code, 1, failed.out);
    assert.ok(fs.existsSync(path.join(stage, 'owlagent.sh')));
    s.stub('mv', 'exec /bin/mv "$@"');
    const file = path.join(root, 'runtime/python/bin/python3');
    const original = fs.readFileSync(file);
    const altered = Buffer.from(original);
    altered[altered.length - 1] ^= 1;
    fs.writeFileSync(file, altered);
    const saved = listing(stage);
    const pending = s.install(args);
    assert.equal(pending.code, 1, pending.out);
    assert.match(pending.out, /无法确认/);
    assert.deepEqual(listing(stage), saved);
    assert.deepEqual(fs.readFileSync(file), altered);
    fs.writeFileSync(file, original);
    const ok = s.install(args);
    assert.equal(ok.code, 0, ok.out);
    assert.equal(fs.existsSync(stage), false);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.equal(fs.readFileSync(note, 'utf8'), '保留');
    assert.equal(fs.existsSync(path.join(root, 'owlagent-server-install')), server);
  }
});

test('服务器版就地安装和卸载不删除解压目录里同名的个人文件夹', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const root = path.join(s.base, 'in-place');
  fs.cpSync(s.pack, root, { recursive: true });
  const note = path.join(root, '.owlagent-install/notes');
  s.write(note, '我的资料');
  const r = s.run(path.join(root, 'install.sh'), ['--server', '--http', '--no-start', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(note, 'utf8'), '我的资料');
  const removed = s.run(path.join(root, 'app/deploy/linux/uninstall-server.sh'), ['--yes']);
  assert.equal(removed.code, 0, removed.out);
  assert.equal(fs.readFileSync(note, 'utf8'), '我的资料');
});

test('卸载临时副本时不会删除原安装目录的菜单和个人暂存资料', posix, (t) => {
  const s = scene(t);
  unpackTestBundle(s);
  const root = path.join(s.base, 'current');
  const first = s.install(['--dir', root]);
  assert.equal(first.code, 0, first.out);
  const note = path.join(root, '.owlagent-install/notes');
  s.write(note, '尚未提交');
  const entry = path.join(s.base, '.local/share/applications/owlagent.desktop');
  const icon = path.join(s.base, '.local/share/icons/hicolor/scalable/apps/owlagent.svg');
  const alien = '[Desktop Entry]\nExec="/opt/another/owlagent.sh" start\nComment=以前装在 ' + root + '/owlagent.sh\n';
  fs.writeFileSync(entry, alien);
  const stop = s.run(path.join(root, 'uninstall.sh'), ['--yes']);
  assert.equal(stop.code, 0, stop.out);
  assert.equal(fs.readFileSync(note, 'utf8'), '尚未提交');
  assert.equal(fs.readFileSync(entry, 'utf8'), alien);
  assert.equal(fs.existsSync(icon), true);
});

test('云服务器：缺省权限很紧的机器上解压出来的包，装好后服务账号读得了；留下系统服务的标记', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  // umask 027 解压出来的样子：别的账号什么都读不了
  const tighten = (file) => { const st = fs.lstatSync(file); fs.chmodSync(file, st.isDirectory() || st.mode & 0o100 ? 0o750 : 0o640); if (st.isDirectory()) for (const n of fs.readdirSync(file)) tighten(path.join(file, n)); };
  tighten(s.pack);
  const root = path.join(s.base, 'srv', 'owlagent');
  const args = ['--server', '--http', '--user', 'nobody', '--no-start', '--dir', root];
  const failed = s.install(args, { FAIL_CP: '3' });
  assert.equal(failed.code, 1);
  assert.deepEqual(listing(root), [], '重试时不能卡在「已经有别的文件」');

  const old = process.umask(0o077);
  let ok;
  try { ok = s.install(args, { SYNC_ROOT: root }); } finally { process.umask(old); }
  assert.equal(ok.code, 0, ok.out);
  assert.match(commandLog(s), /^sync -f .*\.owlagent-install 还没挪$/m);
  assert.deepEqual(listing(root), [...PROGRAM, 'cert', 'data', 'owlagent-server-install'].sort());
  for (const [rel, want] of [['', '755'], ['app', '755'], ['app/scripts/package-manifest.mjs', '644'], ['runtime/node/bin/node', '755'], ['owlagent.sh', '755'], ['starting.html', '644'], ['data', '700'], ['cert', '750']]) {
    assert.equal(mode(path.join(root, rel)), want, rel || '安装根目录');
  }
  assert.equal(serverInstall(root, '/没有/这个单元'), true, '启动器要靠这个标记认出系统服务安装');
  const unit = fs.readFileSync(path.join(s.system, 'etc/systemd/system/owlagent.service'), 'utf8').split('\n');
  assert.ok(unit.includes('User=nobody'));
  const [before, main] = ['ExecStartPre=', 'ExecStart='].map((key) => unit.findIndex((line) => line.startsWith(key)));
  assert.equal(unit[before], `ExecStartPre=+-${s.system}/usr/local/bin/owlagentctl recover`, '服务账号改不了程序目录，断电之后的恢复要用管理员身份（+）先做');
  assert.ok(before < main);
  assert.deepEqual(unit.filter((line) => line.startsWith('Group=')), [], 'nobody 的主组不叫 nobody，写死组名服务一次都起不来');
  assert.match(commandLog(s), /chown -R nobody:svcgroup/);
  assert.match(fs.readFileSync(path.join(s.system, 'etc/owlagent/server.env'), 'utf8'), /^OWLAGENT_PUBLIC_MODE=1$/m);

  const desktop = s.run(path.join(root, 'uninstall.sh'), ['--yes']);
  assert.equal(desktop.code, 2, '桌面版的卸载不能拆系统服务');
  const removed = s.run(path.join(root, 'app/deploy/linux/uninstall-server.sh'), ['--yes']);
  assert.equal(removed.code, 0, removed.out);
  assert.deepEqual(listing(root), ['cert', 'data']);
  assert.equal(s.install(args).code, 0, '卸载后能原地装回来');
});

/** 能走到「已启动」的安装包：随包 node 对两次就绪查询都当场回答可以访问，别的照样真跑。 */
function startable(t) {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  s.write(path.join(s.pack, 'runtime/node/bin/node'), `#!/bin/sh\ncase "$1" in */launcher-state.mjs) echo "HOT 1 0" ;; -e) exit 0 ;; *) exec '${process.execPath}' "$@" ;; esac\n`, 0o755);
  writeManifest(s.pack);
  s.stub('runuser', 'shift 3\nexec "$@"');
  const root = path.join(s.base, 'srv/owlagent');
  return { ...s, root, ctl: path.join(s.system, 'usr/local/bin/owlagentctl'), link: path.join(s.system, 'usr/bin/owlagentctl'),
    args: ['--server', '--http', '--user', 'svc', '--dir', root], remove: () => s.run(path.join(root, 'app/deploy/linux/uninstall-server.sh'), ['--yes']) };
}

test('云服务器：PATH 里没有 /usr/local/bin（红帽系的 sudo 就是这样）也能装完并启动，之后 sudo 找得到 owlagentctl；卸载时一并删掉', posix, (t) => {
  const s = startable(t);
  const ok = s.install(s.args);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /已启动。/);
  assert.match(commandLog(s), /^systemctl start owlagent\.service$/m, '装完就该启动，不能只装不启');
  assert.match(ok.out, /日常操作：sudo owlagentctl start/);

  const found = spawnSync('/bin/sh', ['-c', 'command -v owlagentctl && owlagentctl help'], { encoding: 'utf8', env: { PATH: `${path.join(s.system, 'usr/bin')}:/usr/bin:/bin` } });
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /用法：sudo owlagentctl/);

  assert.equal(s.remove().code, 0);
  assert.deepEqual([listing(path.dirname(s.link)), listing(path.dirname(s.ctl))], [[], []]);
});

test('云服务器：/usr/bin 里已经有别人的同名文件，或者放不进去时，不动它，照样启动，提示一律写全路径', posix, (t) => {
  const cases = { 别人的同名文件: (link) => fs.writeFileSync(link, '别人的'), 别人的坏链接: (link) => fs.symlinkSync('/没有/这个文件', link) };
  if (process.getuid() !== 0) cases.目录只读 = (link) => fs.chmodSync(path.dirname(link), 0o500); // 管理员不受目录权限限制
  for (const [title, prepare] of Object.entries(cases)) {
    const s = startable(t);
    prepare(s.link);
    try {
      const look = () => listing(path.dirname(s.link)).map((name) => [name, fs.lstatSync(s.link).isSymbolicLink() ? fs.readlinkSync(s.link) : fs.readFileSync(s.link, 'utf8')]);
      const before = look();
      const ok = s.install(s.args);
      assert.equal(ok.code, 0, `${title}：${ok.out}`);
      assert.match(commandLog(s), /^systemctl start owlagent\.service$/m, title);
      assert.ok(ok.out.includes(`日常操作：sudo ${s.ctl} start`), `${title}：${ok.out}`);
      assert.doesNotMatch(ok.out, /sudo owlagentctl/, `${title}：照抄会得到「找不到命令」`);
      const again = s.install(s.args);
      assert.equal(again.code, 1);
      assert.ok(again.out.includes(`sudo ${s.ctl} upgrade`), again.out);
      assert.equal(s.remove().code, 0, title);
      assert.deepEqual(look(), before, `${title}：不是自己放的，装和卸都不能动`);
    } finally {
      fs.chmodSync(path.dirname(s.link), 0o755); // 不改回来，临时目录删不掉
    }
  }
});

test('云服务器：开着 SELinux、装在 /opt 以外，先登记位置再换标签；没有登记工具就在动手之前停下；/opt 和没开 SELinux 的机器照旧', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const root = path.join(s.base, 'srv/owl.agent');
  const spec = `${root.replaceAll('.', '\\.')}(/.*)?`;
  const args = (dir) => ['--server', '--http', '--user', 'svc', '--no-start', '--dir', dir];
  const on = { SELINUX: 'Enforcing', NEW_USER: '1' };
  const calls = () => { const file = path.join(s.base, 'calls'); const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; fs.rmSync(file, { force: true }); return text.split('\n'); };
  const remove = (dir) => { const r = s.run(path.join(dir, 'app/deploy/linux/uninstall-server.sh'), ['--yes']); assert.equal(r.code, 0, r.out); return calls(); };
  const semanage = (lines) => lines.filter((line) => line.startsWith('semanage '));

  const refuse = (env) => {
    const r = s.install(args(root), env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /SELinux[\s\S]*\/opt[\s\S]*policycoreutils-python-utils/);
    assert.deepEqual(calls(), [''], '账号和服务都不能先建出来');
    assert.deepEqual(listing(root), []);
  };
  refuse(on);
  // 没有 getenforce 命令时看内核给的开关
  s.stub('getenforce', 'exit 127');
  s.write(path.join(s.system, 'sys/fs/selinux/enforce'), '1');
  refuse({ NEW_USER: '1' });
  fs.rmSync(path.join(s.system, 'sys'), { recursive: true });
  s.stub('getenforce', 'echo "${SELINUX:-Disabled}"');

  // 缺省位置本来就能运行，不需要登记工具
  const opt = path.join(s.system, 'opt/owlagent');
  assert.equal(s.install(args(opt), on).code, 0);
  assert.deepEqual(semanage([...calls(), ...remove(opt)]), []);

  const tool = `echo semanage "$@" >> '${s.base}/calls'\n[ "$2" != -a ] || [ -z "\${KNOWN:-}" ] || { echo already defined >&2; exit 1; }\n[ -z "\${BROKEN:-}" ] || { echo 登记库坏了 >&2; exit 1; }`;
  s.stub('semanage', tool);
  const unit = path.join(s.system, 'etc/systemd/system/owlagent.service');
  const shared = path.join(s.base, 'disk');
  s.write(path.join(shared, 'other/文件'), '别人的');
  assert.match(s.install(args(shared), on).out, /已经有别的文件（other）/);
  assert.deepEqual(semanage(calls()), [], '登记了，别人的文件以后也会被换掉标签');
  const broken = s.install(args(root), { ...on, BROKEN: '1' });
  assert.equal(broken.code, 1);
  assert.match(broken.out, /没能登记[\s\S]*登记库坏了/);
  assert.equal(fs.existsSync(unit), false);
  calls();

  for (const known of ['', '1']) { // 第二遍当作以前登记过
    const ok = s.install(args(root), { ...on, KNOWN: known });
    assert.equal(ok.code, 0, ok.out);
    const lines = calls();
    const done = semanage(lines);
    assert.deepEqual(done, ['-a', ...(known ? ['-m'] : [])].map((how) => `semanage fcontext ${how} -t usr_t ${spec}`));
    assert.ok(lines.indexOf(`restorecon -R ${root}`) > lines.indexOf(done.at(-1)), lines.join('\n'));
    assert.deepEqual(semanage(remove(root)), [`semanage fcontext -d ${spec}`]);
  }

  // 登记删不掉，照样卸载干净
  assert.equal(s.install(args(root), on).code, 0);
  s.stub('semanage', 'exit 1');
  remove(root);
  assert.deepEqual(listing(root), ['cert', 'data']);
  s.stub('semanage', tool);

  // 登记了却换不了标签：服务一定起不来，不能当没看见
  s.stub('restorecon', 'echo 换不了 >&2; exit 1');
  const stuck = s.install(args(root), on);
  assert.equal(stuck.code, 1);
  assert.match(stuck.out, /换不了[\s\S]*SELinux[\s\S]*重新运行同一条命令/);
  assert.equal(fs.existsSync(unit), false);
  calls();

  // 只记录不拦的机器：不登记，换标签没成也照旧往下装
  const loose = s.install(args(root), { SELINUX: 'Permissive' });
  assert.equal(loose.code, 0, loose.out);
  assert.deepEqual(semanage([...calls(), ...remove(root)]), []);
});

/** 数据目录写不进去时会怎样（磁盘写满、变成只读都是这个样子）。用完改回来，临时目录才删得掉。 */
function readOnly(dir, fn) {
  fs.chmodSync(dir, 0o500);
  try { return fn(); } finally { fs.chmodSync(dir, 0o700); }
}

/** 装好的 owlagentctl。换成服务账号的那一步记进 calls，再照样执行。 */
function control(t) {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const root = path.join(s.base, 'opt');
  const ctl = path.join(s.base, 'owlagentctl');
  s.write(ctl, fs.readFileSync(path.join(LINUX, 'server/owlagentctl'), 'utf8').replaceAll('@@ROOT@@', root).replaceAll('@@USER@@', 'svc').replaceAll('/etc/owlagent', `${s.base}/etc`), 0o755);
  s.write(path.join(s.base, 'etc/server.env'), 'OWLAGENT_PORT=8787\n');
  s.write(path.join(s.base, 'bin/runuser'), `#!/bin/sh\necho "runuser $*" >> '${s.base}/calls'\nshift 3\nexec "$@"\n`, 0o755);
  const calls = () => { const text = commandLog(s).trim().split('\n'); fs.rmSync(path.join(s.base, 'calls')); return text; };
  return { ...s, root, data: path.join(root, 'data/app'), calls, ctl: (args, env) => s.run(ctl, args, env) };
}

test('owlagentctl stop：停止标记写不进去也要停下来，并说明重启后会自动启动；写得进去时不多说', { skip: posix.skip || (process.getuid() === 0 && '管理员不受目录权限限制') }, (t) => {
  const s = control(t);
  fs.mkdirSync(s.data, { recursive: true });
  const flag = path.join(s.data, 'backend.stop');
  const fine = s.ctl(['stop']);
  assert.equal(fine.code, 0, fine.out);
  assert.equal(fine.out.trim(), '已停止。');
  assert.equal(fs.existsSync(flag), true);
  assert.deepEqual(s.calls(), [`runuser -u svc -- touch ${flag}`, 'systemctl stop owlagent.service'], '先落标记再停');

  fs.chmodSync(flag, 0o400);
  const again = readOnly(s.data, () => s.ctl(['stop']));
  assert.equal(again.code, 0, again.out);
  assert.equal(again.out.trim(), '已停止。', '标记本来就在，等于记下了');
  s.calls();

  fs.rmSync(flag);
  const full = readOnly(s.data, () => s.ctl(['stop']));
  assert.equal(full.code, 0, full.out);
  assert.match(full.out, /已停止。[\s\S]*没能记下停止标记[\s\S]*重启机器后会自动启动[\s\S]*sudo owlagentctl stop/);
  assert.ok(s.calls().includes('systemctl stop owlagent.service'), '写不了标记，服务也必须停');
});

test('owlagentctl restart：马上就要启动，不写停止标记，写不进数据盘也照样重启；标记删不掉时说清楚为什么起不来', { skip: posix.skip || (process.getuid() === 0 && '管理员不受目录权限限制') }, (t) => {
  const s = control(t);
  fs.mkdirSync(s.data, { recursive: true });
  // 两次查询都当场回答「可以访问」。
  s.write(path.join(s.root, 'runtime/node/bin/node'), '#!/bin/sh\necho "HOT 1 0"\n', 0o755);
  s.write(path.join(s.base, 'bin/systemctl'), `#!/bin/sh\necho "systemctl $*" >> '${s.base}/calls'\n[ "$1" != is-enabled ]\n`, 0o755);
  const r = readOnly(s.data, () => s.ctl(['restart']));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /已停止。[\s\S]*已启动。/);
  assert.doesNotMatch(r.out, /停止标记/);
  const lines = s.calls();
  assert.ok(lines.indexOf('systemctl stop owlagent.service') < lines.indexOf('systemctl start owlagent.service') && lines.includes('systemctl stop owlagent.service'), lines.join('\n'));

  fs.writeFileSync(path.join(s.data, 'backend.stop'), '');
  const stuck = readOnly(s.data, () => s.ctl(['start']));
  assert.equal(stuck.code, 1);
  assert.match(stuck.out, /停止标记删不掉[\s\S]*只读/);
  assert.equal(s.calls().includes('systemctl start owlagent.service'), false, '标记还在时 systemd 会跳过启动，等也白等');
});

test('owlagentctl start：系统不让运行程序文件、又开着 SELinux 时，说明和安装位置有关；别的失败不乱猜', posix, (t) => {
  const s = control(t);
  s.stub('systemctl', '[ "$1" != show ] || echo "ExecMainStatus=${STATUS}"');
  s.stub('journalctl', 'echo 日志');
  const start = (STATUS, SELINUX) => { const r = s.ctl(['start'], { STATUS, SELINUX }); assert.equal(r.code, 1, r.out); assert.match(r.out, /没有启动成功/); return r.out; };
  const blocked = start('203', 'Enforcing');
  assert.match(blocked, /SELinux[\s\S]*\/opt/);
  assert.ok(blocked.includes(`sudo ${s.root}/app/deploy/linux/uninstall-server.sh`), blocked);
  assert.doesNotMatch(start('1', 'Enforcing'), /SELinux/);
  assert.doesNotMatch(start('203', 'Permissive'), /SELinux/);
});

test('owlagentctl recover（服务启动前自动跑）：没有升级留下的东西就什么都不做；有就用管理员身份恢复，不去停正要启动的服务', posix, (t) => {
  const s = control(t);
  assert.deepEqual([s.ctl(['recover']).code, s.ctl(['recover']).out], [0, '']);

  // 真的摆一份换到一半的程序：账本说正在换，app 已经是新的，runtime 还是旧的。
  const lay = (dir, version) => {
    for (const name of ['posix-upgrade.mjs', 'process-mark.mjs', 'package-manifest.mjs']) s.write(path.join(dir, 'app/scripts', name), fs.readFileSync(path.join(REPO, 'scripts', name)));
    s.write(path.join(dir, 'app/scripts/posix-launcher.mjs'), '// 启动器\n');
    s.write(path.join(dir, 'runtime/node/bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, 0o755);
    for (const part of ['app', 'runtime']) s.write(path.join(dir, part, version), ''); // 用文件名记是哪一版
  };
  const now = () => ['app', 'runtime'].map((part) => ['旧', '新'].filter((version) => fs.existsSync(path.join(s.root, part, version))).join());
  const mix = (phase) => {
    fs.rmSync(s.root, { recursive: true, force: true });
    lay(s.root, '旧');
    lay(path.join(s.root, '.owlagent-upgrade/new'), '新');
    fs.mkdirSync(path.join(s.root, '_upgrade-prev'));
    fs.renameSync(path.join(s.root, 'app'), path.join(s.root, '_upgrade-prev/app'));
    fs.renameSync(path.join(s.root, '.owlagent-upgrade/new/app'), path.join(s.root, 'app'));
    s.write(path.join(s.root, `.owlagent-upgrade/journal-${phase}.json`), JSON.stringify({ names: ['app', 'runtime'], had: ['app', 'runtime'], hadPrev: false, rollback: false }));
    assert.deepEqual(now(), ['新', '旧']);
  };
  for (const phase of ['swapping', 'undo']) {
    mix(phase);
    fs.rmSync(path.join(s.base, 'calls'), { force: true });
    const r = s.ctl(['recover']);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(now(), ['旧', '旧'], phase);
    assert.deepEqual(listing(s.root), ['app', 'runtime']);
    assert.equal(fs.existsSync(path.join(s.base, 'calls')), false, '在服务自己的启动步骤里去停它，会把这次启动也取消掉');
  }

  // 升级还在进行时，它自己也会启动服务来试新版：这时不许插手。
  mix('swapping');
  s.write(path.join(s.root, '.owlagent-upgrade/pid'), ownRecord());
  assert.equal(s.ctl(['recover']).code, 0);
  assert.deepEqual(now(), ['新', '旧']);
});

test('owlagentctl upgrade：换到一半断了电、程序还在 _upgrade-prev 里时，从那里取升级脚本；空文件不算', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const root = path.join(s.base, 'opt');
  const ctl = path.join(s.base, 'owlagentctl');
  s.write(ctl, fs.readFileSync(path.join(LINUX, 'server/owlagentctl'), 'utf8').replaceAll('@@ROOT@@', root), 0o755);
  const program = (dir) => { s.write(path.join(dir, 'runtime/node/bin/node'), '#!/bin/sh\necho "$0 $*"\n', 0o755); s.write(path.join(dir, 'app/scripts/posix-upgrade.mjs'), '// 升级脚本\n'); };
  const prev = path.join(root, '_upgrade-prev');
  program(prev);
  assert.equal(s.run(ctl, ['upgrade', '新包.tar.gz']).out.trim(), `${prev}/runtime/node/bin/node ${prev}/app/scripts/posix-upgrade.mjs --root ${root} 新包.tar.gz`);
  s.write(path.join(root, 'runtime/node/bin/node'), '', 0o755);
  s.write(path.join(root, 'app/scripts/posix-upgrade.mjs'), '');
  assert.match(s.run(ctl, ['upgrade', '新包.tar.gz']).out, /_upgrade-prev\/runtime\/node\/bin\/node .*_upgrade-prev\/app\/scripts\/posix-upgrade\.mjs/, '断电留下的空文件带着执行权限，用它等于什么都没做');
  program(root);
  assert.equal(s.run(ctl, ['upgrade', '新包.tar.gz']).out.trim(), `${root}/runtime/node/bin/node ${root}/app/scripts/posix-upgrade.mjs --root ${root} 新包.tar.gz`);
});

test('服务器安装先核对十进制端口。前导零不改变端口值，端口重复或越界时不能动目标目录', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const dest = path.join(s.base, 'ports');
  const run = (...args) => s.install(['--server', '--https', '--dir', dest, '--no-start', ...args]);
  for (const args of [
    ['--https-port', '00'],
    ['--https-port', '08787'],
    ['--http-port', '00443'],
    ['--http-port', '0008787'],
    ['--port', '65536'],
    ['--port', '9'.repeat(30)],
    ['--https-port', '00444', '--https-port', '8443'],
  ]) {
    const r = run(...args);
    assert.ok(r.code > 0, r.out);
    assert.equal(fs.existsSync(dest), false);
  }
  const ok = run('--port', '0008787', '--https-port', '00443', '--http-port', '00');
  assert.equal(ok.code, 0, ok.out);
  assert.ok(fs.existsSync(path.join(dest, 'owlagent-server-install')));
});

test('只检查不能变成服务器安装，选项错序、缺值和重复目标也不能写入文件', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const target = path.join(s.base, 'mock-install');
  const prior = path.join(s.base, 'first');
  const service = ['--server', '--http', '--no-start', '--dir', target];
  for (const args of [
    ['--check', ...service],
    ['--dir', prior, ...service],
    [...service, '--dir', prior],
  ]) {
    const r = s.install(args);
    assert.equal(r.code, 2, r.out);
    assert.equal(fs.existsSync(path.join(s.base, 'calls')), false);
    assert.equal(fs.existsSync(path.join(s.system, 'etc/systemd/system/owlagent.service')), false);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(prior), false);
  }

  const desk = scene(t);
  unpackTestBundle(desk);
  // 即使旧脚本误把选项当成相对路径，也只会写进当前测试的临时目录。
  const script = path.join(desk.base, 'run-in-home.sh');
  desk.write(script, 'cd -- "$HOME" || exit 1\nexec /bin/sh "$@"\n');
  for (const args of [['--dir', '--check'], ['--dir', '--server'], ['--dir', 'first', '--dir', 'second']]) {
    const r = desk.run(script, [path.join(desk.pack, 'install.sh'), ...args]);
    assert.equal(r.code, 2, r.out);
  }
  assert.equal(desk.install(['--check']).code, 0);
  for (const name of ['--check', '--server', 'first', 'second', '.local', 'calls']) {
    assert.equal(fs.existsSync(path.join(desk.base, name)), false, name);
  }
});

test('桌面版就地安装先检查数据位置，拒绝非目录和其他目录的链接', posix, (t) => {
  const s = scene(t);
  unpackTestBundle(s);
  const elsewhere = path.join(s.base, 'saved');
  const data = path.join(s.pack, 'data');
  s.write(path.join(elsewhere, 'note'), '个人资料');
  fs.symlinkSync(elsewhere, data, 'dir');
  const link = s.install([]);
  assert.equal(link.code, 1, link.out);
  assert.equal(fs.readlinkSync(data), elsewhere);
  fs.unlinkSync(data);
  s.write(data, '不能替换');
  const before = fs.statSync(data);
  const file = s.install([]);
  assert.equal(file.code, 1, file.out);
  assert.deepEqual(fs.statSync(data), before);
  assert.deepEqual(listing(elsewhere), ['note']);
  assert.equal(fs.existsSync(path.join(s.base, '.local')), false);
  fs.unlinkSync(data);
  fs.mkdirSync(data);
  assert.equal(s.install([]).code, 0);
});

test('云服务器写入服务配置时磁盘满，修复后可重试，注册失败也能按提示卸载再装', posix, (t) => {
  for (const step of ['unit', 'enable']) {
    const s = scene(t, { uid: 0 });
    unpackTestBundle(s);
    const root = path.join(s.base, 'service');
    const unit = path.join(s.system, 'etc/systemd/system/owlagent.service');
    const args = ['--server', '--http', '--no-start', '--dir', root];
    const note = path.join(root, 'data/app/note');
    s.write(note, '继续使用');
    const oldFile = fs.statSync(note);
    if (step === 'unit') {
      s.stub('sed', 'case "$*" in *"/app/deploy/linux/owlagent.service"*) echo "[Unit]"; echo "No space left on device" >&2; exit 1 ;; esac\nexec /bin/sed "$@"');
    } else {
      s.stub('systemctl', '[ "$1" != enable ] || exit 1');
    }
    const failure = s.install(args);
    assert.notEqual(failure.code, 0, failure.out);
    if (step === 'unit') {
      assert.equal(fs.existsSync(unit), false, '只有文件头的单元文件不能留作已经装好的服务');
      assert.deepEqual(listing(path.dirname(unit)), []);
      s.stub('sed', 'exec /bin/sed "$@"');
    } else {
      assert.match(failure.out, /uninstall-server/);
      s.stub('systemctl', 'exit 0');
      const removed = s.run(path.join(root, 'app/deploy/linux/uninstall-server.sh'), ['--yes']);
      assert.equal(removed.code, 0, removed.out);
      assert.equal(fs.existsSync(unit), false);
    }
    const ok = s.install(args);
    assert.equal(ok.code, 0, ok.out);
    const saved = fs.statSync(note);
    assert.deepEqual([saved.ino, saved.size, saved.mtimeMs], [oldFile.ino, oldFile.size, oldFile.mtimeMs]);
    assert.equal(fs.existsSync(path.join(root, '.owlagent-install')), false);
    assert.equal(fs.existsSync(unit), true);
  }
});

test('桌面菜单位置是用户已有的链接时，不写到链接所指的文件，程序仍能独立安装', posix, (t) => {
  for (const rel of ['applications/owlagent.desktop', 'icons/hicolor/scalable/apps/owlagent.svg']) {
    const s = scene(t);
    unpackTestBundle(s);
    const root = path.join(s.base, 'my-app');
    const menu = path.join(s.base, '.local/share', rel);
    const note = path.join(s.base, 'saved', path.basename(rel));
    s.write(note, '原文件');
    const before = fs.statSync(note);
    fs.mkdirSync(path.dirname(menu), { recursive: true });
    fs.symlinkSync(note, menu);
    const r = s.install(['--dir', root]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(fs.statSync(note), before);
    assert.equal(fs.readlinkSync(menu), note);
    assert.ok(fs.existsSync(path.join(root, 'owlagent.sh')));
    const gone = s.run(path.join(root, 'uninstall.sh'), ['--yes']);
    assert.equal(gone.code, 0, gone.out);
    assert.equal(fs.readlinkSync(menu), note);
    assert.deepEqual(fs.statSync(note), before);
  }
});

test('云服务器注册前先核对已有命令和环境配置，不覆写其他目录的资料', posix, (t) => {
  for (const item of ['usr/local/bin/owlagentctl', 'etc/owlagent/server.env']) {
    const s = scene(t, { uid: 0 });
    unpackTestBundle(s);
    const root = path.join(s.base, 'new');
    const existing = path.join(s.system, item);
    const args = ['--server', '--http', '--no-start', '--dir', root];
    s.write(existing, '保留原有资料');
    const before = fs.statSync(existing);
    const r = s.install(args);
    assert.notEqual(r.code, 0, r.out);
    const after = fs.statSync(existing);
    assert.deepEqual([after.ino, after.size, after.mtimeMs], [before.ino, before.size, before.mtimeMs]);
    assert.equal(fs.existsSync(path.join(root, 'app')), false);
    assert.equal(fs.existsSync(path.join(s.system, 'etc/systemd/system/owlagent.service')), false);
    const saved = path.join(s.base, 'my-backup');
    fs.renameSync(existing, saved);
    fs.symlinkSync(saved, existing);
    const linked = s.install(args);
    assert.notEqual(linked.code, 0, linked.out);
    assert.equal(fs.readlinkSync(existing), saved);
    assert.equal(fs.statSync(saved).size, before.size);
    assert.equal(fs.statSync(saved).mtimeMs, before.mtimeMs);
  }
});

test('服务器卸载时不能把注释里的旧启动路径当作当前服务归属', posix, (t) => {
  const s = scene(t, { uid: 0 });
  unpackTestBundle(s);
  const root = path.join(s.base, 'service');
  const unit = path.join(s.system, 'etc/systemd/system/owlagent.service');
  const args = ['--server', '--http', '--no-start', '--dir', root];
  const ok = s.install(args);
  assert.equal(ok.code, 0, ok.out);
  const other = '[Service]\n# ExecStart=' + root + '/owlagent.sh run\nExecStart=/opt/another/owlagent.sh run\n';
  fs.writeFileSync(unit, other);
  const before = fs.statSync(unit);
  const result = s.run(path.join(root, 'app/deploy/linux/uninstall-server.sh'), ['--yes']);
  assert.equal(result.code, 2, result.out);
  assert.equal(fs.statSync(unit).size, before.size);
  assert.equal(fs.statSync(unit).mtimeMs, before.mtimeMs);
  assert.equal(fs.existsSync(path.join(root, 'app')), true);
  assert.doesNotMatch(commandLog(s), /^systemctl stop /m);
});
