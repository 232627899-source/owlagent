// macOS / Linux 开机自启（scripts/posix-autostart.mjs）：系统命令全部用假的，主目录是临时目录，绝不碰真机的登录项。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

interface Reply { code?: number; out?: string; missing?: boolean; timedOut?: boolean }
interface Result { ok: boolean; mechanism: string; error?: string; note?: string }
interface Autostart {
  status(): Promise<{ on: boolean | null; mechanism: string; detail: string; note?: string }>;
  enable(): Promise<Result>;
  disable(): Promise<Result>;
  files: Record<'plist' | 'desktop' | 'service' | 'timer', string>;
}
interface Module {
  createAutostart(o: object): Autostart;
  renderLaunchAgent(o: object): string;
  renderDesktopEntry(o: object): string;
  renderSystemdUnits(o: object): { service: string; timer: string };
  mergeCrontab(current: string, line: string): string;
}
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
const mod = await import(new URL('../../../../scripts/posix-autostart.mjs', import.meta.url).href) as Module;

function setup(t: { after(fn: () => void): void }, o: { platform: string; env?: Record<string, string>; bundled?: string; reply?: (line: string) => Reply | undefined; root?: string }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-autostart-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const exec = async (cmd: string, args: string[]) => {
    const line = [path.basename(cmd), ...args].join(' ');
    calls.push(line);
    return { code: 0, out: '', missing: false, timedOut: false, ...o.reply?.(line) };
  };
  const auto = mod.createAutostart({
    root: o.root ?? ROOT, node: '/opt/node 24/bin/node', home, platform: o.platform, exec, uid: 501,
    layout: { bundled: !!o.bundled, installRoot: o.bundled ?? path.dirname(ROOT) },
    env: { OWLAGENT_APP_DATA: path.join(home, '数 据'), PATH: '/usr/bin:/bin', ...o.env },
  });
  return { auto, calls, home };
}

test('macOS：开启写登录项并加载；关闭只影响下次登录，绝不卸载正在用的那一份', async (t) => {
  const { auto, calls, home } = setup(t, { platform: 'darwin', root: '/opt/猫头鹰 应用', reply: (l) => (l.startsWith('launchctl print') ? { code: 113 } : undefined) });
  assert.equal((await auto.status()).on, false);
  assert.equal((await auto.enable()).ok, true);
  assert.equal((await auto.status()).on, true);
  assert.ok(calls.some((l) => l.startsWith('launchctl bootstrap gui/501 ')));
  assert.equal(path.dirname(auto.files.plist), path.join(home, 'Library', 'LaunchAgents'));
  const text = fs.readFileSync(auto.files.plist, 'utf8');
  assert.match(text, /<string>\/opt\/猫头鹰 应用\/scripts\/supervisor\.mjs<\/string>\s*<string>--launcher<\/string>\s*<string>task<\/string>/);
  assert.match(text, /<key>StartInterval<\/key><integer>300<\/integer>/);
  calls.length = 0;
  assert.equal((await auto.disable()).ok, true);
  assert.equal((await auto.status()).on, false);
  assert.equal(calls.some((l) => /bootout|unload|kill/.test(l)), false, '关个开关不能把正在用的程序停了');
});

test('macOS：已经加载着的任务不重载（重载会先结束正在用的进程）', async (t) => {
  const { auto, calls } = setup(t, { platform: 'darwin' });
  assert.equal((await auto.enable()).ok, true);
  assert.equal(calls.some((l) => /bootstrap|bootout/.test(l)), false);
});

test('macOS 安装版：通过应用程序本身在后台启动，不带定时重复打开', async (t) => {
  const { auto, calls } = setup(t, { platform: 'darwin', bundled: '/Applications/OwlAgent.app/Contents/Resources', reply: (l) => (l.startsWith('launchctl print') ? { code: 113 } : undefined) });
  assert.equal((await auto.enable()).ok, true);
  assert.equal(calls.some((l) => l.includes('bootstrap')), false, '应用正开着，立刻加载会再打开它一次、多弹一个网页');
  const text = fs.readFileSync(auto.files.plist, 'utf8');
  assert.match(text, /<string>\/usr\/bin\/open<\/string>/);
  assert.match(text, /<string>\/Applications\/OwlAgent\.app<\/string>/);
  assert.match(text, /<string>--background<\/string>/);
  assert.equal(text.includes('StartInterval'), false);
});

test('macOS：登录项内容合法，特殊字符转义正确', { skip: process.platform !== 'darwin' }, (t) => {
  const file = path.join(os.tmpdir(), `owl-plist-${process.pid}.plist`);
  t.after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, mod.renderLaunchAgent({ label: 'a.b', args: ['/x & y/<n>"o"', '中 文'], env: { K: '1&2' }, cwd: '/', logFile: '/tmp/l', interval: 300 }));
  assert.equal(spawnSync('/usr/bin/plutil', ['-lint', file]).status, 0);
  const read = spawnSync('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(read.stdout), ['/x & y/<n>"o"', '中 文']);
});

test('Linux 有桌面：写桌面登录启动项，开启时不碰系统服务', async (t) => {
  const { auto, calls } = setup(t, { platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } });
  const r = await auto.enable();
  assert.deepEqual([r.ok, r.mechanism], [true, 'desktop']);
  assert.equal((await auto.status()).on, true);
  assert.equal(calls.some((l) => l.startsWith('systemctl')), false);
  assert.match(fs.readFileSync(auto.files.desktop, 'utf8'), /^Exec=.*"start" "--background" "--auto"$/m);
  await auto.disable();
  assert.equal(fs.existsSync(auto.files.desktop), false);
});

test('桌面启动项与系统服务：空格、引号、百分号、美元符都按各自规则转义', () => {
  const entry = mod.renderDesktopEntry({ name: 'n', comment: 'c', args: ['/a b/$x%"q'] });
  assert.match(entry, /^Exec="\/a b\/\\\\\$x%%\\\\"q"$/m);
  const { service } = mod.renderSystemdUnits({ args: ['/a b/$x%"q'], env: { K: '5%"' }, cwd: '/w%' });
  assert.match(service, /^ExecStart="\/a b\/\$\$x%%\\"q"$/m);
  assert.match(service, /^Environment="K=5%%\\""$/m);
  assert.match(service, /^WorkingDirectory=\/w%%$/m);
});

test('Linux 服务器：用户服务前台运行监督器；没开常驻时如实说明，不当作开机就能启动', async (t) => {
  const { auto, calls } = setup(t, { platform: 'linux', reply: (l) => (l.includes('is-enabled') ? { out: 'enabled' } : l.includes('show-user') ? { out: 'Linger=no' } : undefined) });
  const r = await auto.enable();
  assert.deepEqual([r.ok, r.mechanism], [true, 'systemd']);
  assert.match(String(r.note), /enable-linger/);
  assert.equal((await auto.status()).note, r.note, '刷新以后还是同一句提醒');
  const unit = fs.readFileSync(auto.files.service, 'utf8');
  assert.match(unit, /^Environment="OWLAGENT_SUP_DETACHED=1"$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  calls.length = 0;
  await auto.disable();
  assert.equal(calls.some((l) => l.includes('--now') || /stop owlagent\.service/.test(l)), false, '关自启不能停掉正在跑的服务');
});

test('Linux：查询超时回报「没查成」，不当成没开启', async (t) => {
  const { auto } = setup(t, { platform: 'linux', reply: (l) => (l.includes('is-enabled') ? { code: -1, timedOut: true } : l.includes('show-user') ? { out: 'Linger=yes' } : undefined) });
  await auto.enable();
  assert.equal((await auto.status()).on, null);
});

test('Linux 没有用户服务：退到 crontab，用户原有的行一字不动；连 crontab 都没有就明说', async (t) => {
  let table = '5 5 * * * /usr/bin/keep me\n';
  const { auto } = setup(t, { platform: 'linux', reply: (l) => {
    if (l.startsWith('systemctl')) return { code: 1 };
    if (l === 'crontab -l') return { out: table.trim() };
    if (l.startsWith('crontab ')) { table = fs.readFileSync(l.slice(8), 'utf8'); return {}; }
    return undefined;
  } });
  const r = await auto.enable();
  assert.deepEqual([r.ok, r.mechanism], [true, 'crontab']);
  assert.equal(table.split('\n').filter((l) => l.includes('# owlagent-autostart')).length, 2);
  await auto.enable();
  assert.equal(table.split('\n').filter((l) => l.includes('# owlagent-autostart')).length, 2, '重复开启不许越加越多');
  await auto.disable();
  assert.equal(table, '5 5 * * * /usr/bin/keep me\n');
  const none = setup(t, { platform: 'linux', reply: () => ({ code: -1, missing: true }) });
  const failed = await none.auto.enable();
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /无法设置开机自启/);
});

test('另一份还在的安装已开启自启时不抢；那份已删掉就接手', async (t) => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, 'scripts'));
  fs.writeFileSync(path.join(other, 'scripts', 'supervisor.mjs'), '');
  const { auto } = setup(t, { platform: 'darwin' });
  fs.mkdirSync(path.dirname(auto.files.plist), { recursive: true });
  fs.writeFileSync(auto.files.plist, `<key>OWLAGENT_HOME</key><string>${other}</string>`);
  const refused = await auto.enable();
  assert.equal(refused.ok, false);
  assert.ok(String(refused.error).includes(other));
  fs.rmSync(path.join(other, 'scripts'), { recursive: true });
  assert.equal((await auto.enable()).ok, true);
});
