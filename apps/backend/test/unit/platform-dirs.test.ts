/**
 * 平台层里「在哪儿」的那几件事（2026-12-23）：桌面 / 下载目录、浏览文件夹的起点、系统选文件夹窗口、PATH 补全、
 * 机器标识、超长文件名、存桌面失败时的说法。系统命令一律用假执行器；macOS 真机上另有只读的真跑用例。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { delocalizeHomePath, parseUserDirsFile, resolveUserDir, userDirCandidates } from '../../src/core/platform/user-dirs.js';
import { browseRoots, mountedVolumes } from '../../src/core/platform/browse-roots.js';
import { parsePickedPath, pickCommands, pickFolder } from '../../src/core/platform/pick-folder.js';
import { completedPath } from '../../src/core/platform/path-env.js';
import { readMachineId } from '../../src/core/platform/machine-id.js';
import { decodeToolOutput, type ToolResult, type ToolRunner } from '../../src/core/platform/run-tool.js';
import { clampFileName } from '../../src/core/strbits.js';
import { localSaveFailure, saveDeliveryCopySync } from '../../src/chat/delivery.js';

const res = (over: Partial<ToolResult> = {}): ToolResult => ({ code: 0, stdout: '', stderr: '', missing: false, timedOut: false, ...over });
const missing = res({ code: null, missing: true });
function runner(answer: (file: string, args: string[]) => ToolResult) {
  const calls: string[] = [];
  const r: ToolRunner = {
    run: async (f, a) => { calls.push(f); return answer(f, a); },
    runSync: (f, a) => { calls.push(f); return answer(f, a); },
  };
  return Object.assign(r, { calls });
}
function tmpHome(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-dirs-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Linux 桌面：问得到 xdg-user-dir 就用它；它回主目录本身＝没配置，要丢弃', (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '桌面'));
  fs.mkdirSync(path.join(home, 'Desktop'));
  const ask = (stdout: string) => resolveUserDir('desktop', { platform: 'linux', home, runner: runner(() => res({ stdout })) });
  assert.equal(ask(path.join(home, '桌面') + '\n'), path.join(home, '桌面'));
  assert.equal(ask(home + '\n'), path.join(home, 'Desktop'), '回的是主目录：绝不能把文件撒到主目录里');
});

test('Linux 桌面：没有 xdg-user-dir 命令 → 读配置文件；配置也没有 → 认 ~/桌面；都没有 → null', (t) => {
  const home = tmpHome(t);
  const saved = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => { if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved; });
  const get = (kind: 'desktop' | 'download') => resolveUserDir(kind, { platform: 'linux', home, runner: runner(() => missing) });
  assert.equal(get('desktop'), null, '没有桌面就如实说没有，绝不自己建一个');
  fs.mkdirSync(path.join(home, '桌面'));
  assert.equal(get('desktop'), path.join(home, '桌面'));
  fs.mkdirSync(path.join(home, 'my desk'));
  fs.mkdirSync(path.join(home, '.config'));
  fs.writeFileSync(path.join(home, '.config', 'user-dirs.dirs'), '# 注释\nXDG_DESKTOP_DIR="$HOME/my desk"\nXDG_DOWNLOAD_DIR="$HOME/"\n');
  assert.equal(get('desktop'), path.join(home, 'my desk'));
  assert.equal(get('download'), null, '指向主目录＝用户关掉了这个目录');
});

test('user-dirs.dirs：绝对路径、转义、后写的为准、相对路径不认', () => {
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="/data/桌面"', 'desktop', '/home/u'), '/data/桌面');
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="$HOME/a\\"b"', 'desktop', '/home/u'), '/home/u/a"b');
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="$HOME/a"\nXDG_DESKTOP_DIR="$HOME/b"', 'desktop', '/home/u'), '/home/u/b');
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="desk"', 'desktop', '/home/u'), '');
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="$HOME/资料/../桌面"', 'desktop', '/home/u'), '/home/u/桌面');
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="$HOMES/桌面"', 'desktop', '/home/u'), '');
  assert.equal(parseUserDirsFile('XDG_DESKTOP_DIR="$HOME/"', 'desktop', '/home/u'), '');
});

test('Windows 桌面：先注册表（展开变量），再主目录下的常见位置；macOS 一条命令都不起', () => {
  const saved = process.env.USERPROFILE;
  process.env.USERPROFILE = 'C:\\Users\\u';
  try {
    const reg = runner(() => res({ stdout: '\r\nHKEY_CURRENT_USER\\...\r\n    Desktop    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive\\桌面\r\n' }));
    const c = userDirCandidates('desktop', { platform: 'win32', home: '/h', runner: reg });
    assert.deepEqual(c, ['C:\\Users\\u\\OneDrive\\桌面', path.join('/h', 'Desktop'), path.join('/h', 'OneDrive', 'Desktop')]);
  } finally {
    if (saved === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved;
  }
  const none = runner(() => missing);
  assert.deepEqual(userDirCandidates('desktop', { platform: 'darwin', home: '/h', runner: none }), ['/h/Desktop']);
  assert.deepEqual(none.calls, []);
  assert.deepEqual(userDirCandidates('desktop', { platform: 'win32', home: 'D:\\用户', runner: none }),
    ['D:\\用户\\Desktop', 'D:\\用户\\OneDrive\\Desktop']);
  const xdg = runner(() => res({ stdout: '/home/U\n' }));
  assert.deepEqual(userDirCandidates('desktop', { platform: 'linux', home: '/home/u', runner: xdg }),
    ['/home/U', '/home/u/Desktop', '/home/u/桌面']);
});

test('中文 Windows 的命令输出是 GBK：照样读得出中文路径', () => {
  const gbk = Buffer.from([0x43, 0x3a, 0x5c, 0xd7, 0xc0, 0xc3, 0xe6]); // C:\桌面
  assert.equal(decodeToolOutput(gbk, 'win32'), 'C:\\桌面');
  assert.equal(decodeToolOutput(Buffer.from('/home/u/桌面'), 'win32'), '/home/u/桌面');
});

test('macOS：照访达里的中文名写 ~/桌面/x → 换成磁盘上的真名；真有中文目录、别的系统都不动', (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, 'Desktop'));
  const mac = (p: string): string => delocalizeHomePath(path.join(home, p), { platform: 'darwin', home });
  assert.equal(mac('桌面/周报'), path.join(home, 'Desktop', '周报'));
  assert.equal(mac('下载/a'), path.join(home, '下载', 'a'), '真名目录不存在就不瞎换');
  assert.equal(delocalizeHomePath(path.join(home, '桌面'), { platform: 'linux', home }), path.join(home, '桌面'));
  fs.mkdirSync(path.join(home, '桌面'));
  assert.equal(mac('桌面/周报'), path.join(home, '桌面', '周报'));
});

test('浏览起点：每一项都真实存在、都能再列一层；非 Windows 不再是空的', () => {
  const roots = browseRoots();
  assert.ok(roots.length >= 2, JSON.stringify(roots));
  for (const r of roots) assert.ok(fs.statSync(r.path).isDirectory(), r.path);
  if (process.platform !== 'win32') assert.ok(roots.some((r) => r.path === '/'));
  assert.ok(roots.some((r) => r.name === '主目录'));
});

test('外接盘：macOS 看 /Volumes（指回系统盘的那项不重复列），Linux 看 /media/<用户> 与 /mnt', () => {
  const tree: Record<string, string[]> = { '/Volumes': ['Macintosh HD', '资料 盘', '.hidden'], '/media/u': ['USB'], '/mnt': ['data', 'note.txt'] };
  const deps = {
    user: 'u',
    readdir: (d: string) => tree[d] ?? [],
    isDir: (p: string) => !p.endsWith('.txt'),
    realpath: (p: string) => (p === '/Volumes/Macintosh HD' ? '/' : p),
  };
  assert.deepEqual(mountedVolumes({ ...deps, platform: 'darwin' }), [{ name: '资料 盘', path: '/Volumes/资料 盘' }]);
  assert.deepEqual(mountedVolumes({ ...deps, platform: 'linux' }).map((v) => v.path), ['/media/u/USB', '/mnt/data']);
});

test('选文件夹：解析输出——中文、空格、末尾斜杠；取消、超时、没有图形桌面、没装工具各有各的说法', async () => {
  assert.equal(parsePickedPath('/Users/u/我的 资料/\n'), '/Users/u/我的 资料');
  assert.equal(parsePickedPath('/\n'), '/');
  assert.equal(parsePickedPath('乱七八糟'), '');
  const linux = { platform: 'linux' as const, env: { DISPLAY: ':0' }, home: '/home/u' };
  assert.deepEqual(await pickFolder({ ...linux, runner: runner(() => res({ stdout: '/mnt/data/\n' })) }), { path: '/mnt/data' });
  assert.deepEqual(await pickFolder({ ...linux, runner: runner(() => res({ code: 1 })) }), { path: '' }, '取消不是错误');
  assert.match(String((await pickFolder({ ...linux, runner: runner(() => res({ code: null, timedOut: true })) })).error), /超时/);
  const none = await pickFolder({ ...linux, env: {}, runner: runner(() => res()) });
  assert.ok(none.noDialog && /图形桌面/.test(String(none.error)));
  const bare = runner(() => missing);
  const r = await pickFolder({ ...linux, runner: bare });
  assert.ok(r.noDialog && /zenity/.test(String(r.error)));
  assert.deepEqual(bare.calls, ['zenity', 'kdialog'], '一个没有就试另一个');
  assert.deepEqual(pickCommands('linux', { DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'KDE' }, '/h').map((c) => c.file), ['kdialog', 'zenity']);
  const mac = { platform: 'darwin' as const, env: {}, home: '/Users/u' };
  assert.deepEqual(await pickFolder({ ...mac, runner: runner(() => res({ code: 1, stderr: 'execution error: 用户已取消。 (-128)' })) }), { path: '' });
  assert.match(String((await pickFolder({ ...mac, runner: runner(() => res({ code: 1, stderr: 'execution error: boom (-1700)' })) })).error), /-1700/);
});

test('PATH 补全：只补真实存在、还没有的，补在末尾；Windows 原样', () => {
  const have = new Set(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/home/u/.local/bin', '/snap/bin', '/rt/bin']);
  const deps = { home: '/home/u', nodeDir: '/rt/bin', isDir: (p: string) => have.has(p) };
  assert.equal(completedPath('/usr/bin:/bin', { ...deps, platform: 'darwin' }), '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/home/u/.local/bin:/rt/bin');
  assert.equal(completedPath('/mine:/usr/bin', { ...deps, platform: 'linux' }), '/mine:/usr/bin:/usr/local/bin:/bin:/home/u/.local/bin:/snap/bin:/rt/bin', '用户自己的排在最前');
  const full = completedPath('/usr/bin', { ...deps, platform: 'linux' });
  assert.equal(completedPath(full, { ...deps, platform: 'linux' }), full, '重复补不会越来越长');
  assert.equal(completedPath('C:\\x', { ...deps, platform: 'win32' }), 'C:\\x');
  assert.equal(completedPath('/bin', { platform: 'linux', home: '/home/u', nodeDir: '.', isDir: p => p === '.' }), '/bin');
});

test('机器标识：macOS 取硬件编号、Linux 取 machine-id，换网络改主机名也不变；Windows 就是主机名', () => {
  const uuid = '9B1DEB4D-3B7D-4BAD-9BDD-2B0D7B3DCB6D';
  assert.equal(readMachineId({ platform: 'darwin', runner: runner(() => res({ stdout: `  "IOPlatformUUID" = "${uuid}"\n` })) }), uuid.toLowerCase());
  assert.equal(readMachineId({ platform: 'linux', readFile: () => 'a'.repeat(32) + '\n' }), 'a'.repeat(32));
  const host = os.hostname().toLowerCase();
  assert.equal(readMachineId({ platform: 'linux', readFile: () => { throw new Error('没有'); } }), host);
  assert.equal(readMachineId({ platform: 'linux', readFile: () => '' }), host, '容器里常是空文件');
  assert.equal(readMachineId({ platform: 'win32', runner: runner(() => { throw new Error('Windows 不起进程'); }) }), host);
});

test('超长文件名：Linux 按 255 字节截、留扩展名、不劈开字符，只差末尾的两个不撞；别的系统与短名一字不动', () => {
  const long = '销'.repeat(100);
  const a = clampFileName(`${long}甲.docx`, 'linux');
  const b = clampFileName(`${long}乙.docx`, 'linux');
  for (const n of [a, b]) {
    assert.ok(Buffer.byteLength(n) <= 255, `${Buffer.byteLength(n)}`);
    assert.ok(n.endsWith('.docx') && !n.includes('\ufffd'));
  }
  assert.notEqual(a, b);
  const emoji = clampFileName('😀'.repeat(80) + '.txt', 'linux');
  assert.equal(emoji, Buffer.from(emoji).toString('utf8'), '不许留下半个字符');
  assert.equal(clampFileName(`${long}.docx`, 'darwin'), `${long}.docx`);
  assert.equal(clampFileName('周报.docx', 'linux'), '周报.docx');
});

test('一百个汉字的成品名真能存下来', (t) => {
  const dir = tmpHome(t);
  const saved = saveDeliveryCopySync({ dir, scope: 'desktop' }, '销'.repeat(100), 'docx', Buffer.from('x'));
  assert.ok(saved && fs.existsSync(saved));
  assert.equal(fs.readFileSync(String(saved), 'utf8'), 'x');
});

test('没存成：说清原因、怎么办、文件在哪', () => {
  const e = (code: string) => Object.assign(new Error('raw'), { code });
  assert.match(localSaveFailure(e('EPERM'), '/Users/u/Desktop', 'darwin'), /隐私与安全性.*下载卡片/);
  assert.doesNotMatch(localSaveFailure(e('EACCES'), '/home/u/桌面', 'linux'), /隐私与安全性/);
  assert.match(localSaveFailure(e('ENOSPC'), '/x', 'linux'), /空间不够/);
});

test('macOS 真机：机器标识取得到、前后一致', { skip: process.platform === 'darwin' ? false : '只有 macOS 有 ioreg' }, () => {
  const id = readMachineId();
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(readMachineId(), id);
});
