// 同一个用户装了两份 OwlAgent：自启项的名字是固定的，乙不能动甲开的自启（scripts/posix-autostart.mjs）。
// 还有刷新页面以后，开启时给过的提醒要在。系统命令全部用假的，主目录是临时目录，绝不碰真机的登录项。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const { autostartHome, createAutostart, mergeCrontab } = await import(new URL('../../../../scripts/posix-autostart.mjs', import.meta.url).href);
const { sha256File } = await import(new URL('../../../../scripts/package-manifest.mjs', import.meta.url).href);

// 目录名里的双引号在 Windows 上不合法，而它正是要验的转义；这份功能本来也只用于 macOS / Linux。
const posix = { skip: process.platform === 'win32' && '只用于 macOS / Linux' };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-autostart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 一份安装。目录名故意带上几种格式里都要转义的字符。 */
function install(base, name) {
  const root = path.join(base, `${name} & 它's "100%"`);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  for (const file of ['supervisor.mjs', 'posix-launcher.mjs']) fs.writeFileSync(path.join(root, 'scripts', file), '');
  return root;
}

for (const [what, platform, env, userService] of [
  ['macOS 登录项', 'darwin', {}, true],
  ['Linux 桌面启动项', 'linux', { DISPLAY: ':0' }, true],
  ['Linux 用户服务', 'linux', {}, true],
  ['crontab', 'linux', {}, false],
]) {
  test(`${what}：甲开的自启，乙查到的是没开启，也关不掉它；甲删掉以后乙能清掉残项`, posix, async (t) => {
    const base = temp(t);
    const home = path.join(base, 'home');
    let table = '7 7 * * * /usr/bin/别的任务\n';
    const calls = [];
    const exec = async (cmd, args) => {
      const line = [path.basename(cmd), ...args].join(' ');
      calls.push(line);
      const reply = (o = {}) => ({ code: 0, out: '', missing: false, timedOut: false, ...o });
      if (!userService && line.startsWith('systemctl')) return reply({ code: 1 });
      if (line.includes('is-enabled')) return reply({ out: 'enabled' });
      if (line.includes('show-user')) return reply({ out: 'Linger=yes' });
      if (line.startsWith('launchctl print')) return reply({ code: 113 });
      if (line === 'crontab -l') return reply({ out: table.trim() });
      if (cmd === 'crontab') { table = fs.readFileSync(args[0], 'utf8'); return reply(); }
      return reply();
    };
    const open = (root) => createAutostart({
      root, node: '/opt/node 24/bin/node', home, platform, exec, uid: 501, layout: { bundled: false, installRoot: path.dirname(root) },
      env: { OWLAGENT_HOME: root, OWLAGENT_APP_DATA: path.join(home, '数 据'), PATH: '/usr/bin:/bin', ...env },
    });
    const roots = [install(base, '甲'), install(base, '乙')];
    const [first, second] = roots.map(open);
    assert.equal((await first.enable()).ok, true);
    assert.equal((await first.status()).on, true);

    const seen = await second.status();
    assert.deepEqual([seen.on, seen.foreign], [false, roots[0]], '乙自己没有开启，要说清楚是哪一份开的');
    const refused = await second.enable();
    assert.equal(refused.ok, false, '不能把甲的自启覆盖掉');
    assert.ok(refused.error.includes(roots[0]));
    calls.length = 0;
    const off = await second.disable();
    assert.equal(off.ok, true, '卸载脚本会先关自启，这里报失败会让卸载走不下去');
    assert.ok(off.note.includes(roots[0]) && off.note.includes('没有动它'));
    assert.deepEqual(calls.filter((l) => /launchctl disable|--user (?:disable|stop)|^crontab \//.test(l)), [], '名字是同一个，禁用命令会落到甲头上');
    assert.equal((await first.status()).on, true, '甲的自启必须还在');

    fs.rmSync(path.join(roots[0], 'scripts'), { recursive: true });
    assert.equal((await second.disable()).ok, true);
    assert.equal((await second.status()).on, false);
    assert.equal(table, '7 7 * * * /usr/bin/别的任务\n', '清掉残项，用户自己的行一字不动');
    for (const file of Object.values(first.files)) assert.equal(fs.existsSync(file), false, `${file} 是没人要的残项`);
    assert.equal((await second.enable()).ok, true, '甲不在了，乙可以接手');
    assert.equal((await second.status()).on, true);
  });
}

test('开启时给的提醒，刷新以后查询还在，是同一句话；没有要提醒的、没查成的都不乱说', posix, async (t) => {
  const open = (platform, env, reply) => {
    const base = temp(t);
    let table = '';
    return createAutostart({
      root: install(base, '甲'), node: '/opt/node', home: base, platform, uid: 501, layout: { bundled: false, installRoot: base },
      env: { OWLAGENT_APP_DATA: path.join(base, 'data'), PATH: '/usr/bin', ...env },
      exec: async (cmd, args) => {
        const line = [path.basename(cmd), ...args].join(' ');
        const out = { code: 0, out: '', missing: false, timedOut: false };
        if (line === 'crontab -l') return { ...out, out: table.trim() };
        if (cmd === 'crontab') table = fs.readFileSync(args[0], 'utf8');
        if (line.includes('is-enabled')) return { ...out, out: 'enabled' };
        return { ...out, ...reply?.(line) };
      },
    });
  };
  const linger = (value) => (line) => (line.includes('show-user') ? value : undefined);
  for (const [title, auto, want] of [
    ['服务器没开常驻', open('linux', {}, linger({ out: 'Linger=no' })), /要等 .+ 登录后才会启动[\s\S]*sudo loginctl enable-linger/],
    ['服务器开了常驻', open('linux', {}, linger({ out: 'Linger=yes' })), null],
    ['常驻没查成', open('linux', {}, linger({ code: -1, timedOut: true })), null],
    ['登录桌面时启动', open('linux', { DISPLAY: ':0' }), /登录桌面后自动启动/],
    ['crontab', open('linux', {}, (line) => (line.startsWith('systemctl') ? { code: 1 } : undefined)), /改用 crontab/],
    ['Mac 已经加载', open('darwin', {}), null],
    ['Mac 没有图形会话', open('darwin', {}, (line) => (/^launchctl (?:print|bootstrap)/.test(line) ? { code: 113 } : undefined)), /下次登录这台 Mac 时生效/],
  ]) {
    const on = await auto.enable();
    assert.equal(on.ok, true, title);
    const seen = await auto.status();
    assert.equal(seen.on, true, title);
    for (const [when, note] of [['开启时', on.note], ['刷新后', seen.note]]) {
      if (want) assert.match(note, want, `${title}：${when}`); else assert.equal(note, undefined, `${title}：${when}`);
    }
    await auto.disable();
    assert.equal((await auto.status()).note, undefined, `${title}：关掉以后不再提醒`);
  }
});

test('自启项里认得出是哪一份安装；认不出的不冒充', () => {
  assert.equal(autostartHome('随便一段文字'), '');
  assert.equal(autostartHome('Environment="PATH=/bin"\nEnvironment="OWLAGENT_HOME=/a \\"b\\" 5%%"'), '/a "b" 5%');
  assert.equal(mergeCrontab('甲 # owlagent-autostart\n乙 # owlagent-autostart', '', (row) => row.startsWith('甲')), '甲 # owlagent-autostart\n');
});

// 只模拟系统命令。临时目录里实际写表、备份及登录项，核对提交路径、写入参数和落盘内容。
function submittedTable(writes, file) {
  const call = writes.mock.calls.findLast((entry) => entry.arguments[0] === file);
  assert.ok(call, '提交的计划表必须在本次调用中生成');
  const [, table, options] = call.arguments;
  assert.equal(options.mode, 0o600);
  assert.ok(fs.lstatSync(file).isFile());
  assert.equal(sha256File(file), createHash('sha256').update(table).digest('hex'));
  return table;
}

function loginItem(file) {
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
  return { dev, ino, mode, size, mtimeNs, ctimeNs, digest: sha256File(file) };
}

const reply = (value = {}) => ({ code: 0, out: '', missing: false, timedOut: false, ...value });

function isolatedAutostart(t, platform, exec) {
  const home = temp(t);
  const root = path.join(home, '安装 目录');
  return createAutostart({
    root, node: '/opt/中文 安装/node', home, platform, exec, uid: 501,
    layout: { bundled: platform === 'darwin', installRoot: '/Applications/猫头鹰 助手.app/Contents/Resources' },
    env: { OWLAGENT_APP_DATA: path.join(home, '隔离 数据'), PATH: '/usr/bin:/bin' },
  });
}

test('自启保护：读取 crontab 失败时不替换任务、不冒充已关闭或已开启', async (t) => {
  for (const problem of [
    { code: 1, out: 'crontab: error reading crontab' },
    { code: 1, out: '权限不足' },
    { code: 1, out: '' },
    { code: 1, out: '0 7 * * * /bin/保留\n', diagnostic: 'no crontab for owl' },
    { code: 1, out: 'no crontab for owl\nPermission denied' },
    { code: 2, out: 'no crontab for owl' },
    { code: -1, timedOut: true },
  ]) {
    const auto = isolatedAutostart(t, 'linux', async (cmd, args) => {
      if (cmd === 'systemctl') return reply({ code: 1 });
      assert.deepEqual([cmd, ...args], ['crontab', '-l'], '读取失败后不能提交新表');
      return reply(problem);
    });
    assert.equal((await auto.status()).on, null);
    assert.equal((await auto.enable()).ok, false);
    assert.equal((await auto.disable()).ok, false);
  }
});

test('自启保护：只有明确无表才能新建，保留原有任务、首尾空白和备份，不把诊断写入表中', async (t) => {
  const existing = '\n# 说明\n  0 7 * * * /opt/已有任务   \n\n';
  const sent = t.mock.method(fs, 'writeFileSync');
  let table;
  const auto = isolatedAutostart(t, 'linux', async (cmd, args) => {
    if (cmd === 'systemctl') return reply({ code: 1 });
    assert.equal(cmd, 'crontab');
    if (args[0] === '-l') return table === undefined
      ? reply({ code: 1, diagnostic: 'no crontab for owl' })
      : reply({ out: table, diagnostic: 'warning' });
    table = submittedTable(sent, args[0]);
    return reply();
  });
  assert.equal((await auto.enable()).ok, true);
  assert.equal((await auto.status()).on, true);
  assert.equal((await auto.disable()).ok, true);
  assert.equal(table, '');
  table = existing;
  assert.equal((await auto.enable()).ok, true);
  assert.equal(table.startsWith(existing), true);
  const backup = path.resolve(auto.files.desktop, '../../../隔离 数据/crontab.backup');
  assert.equal(submittedTable(sent, backup), existing);
  assert.equal((await auto.disable()).ok, true);
  assert.equal(table, existing);
});

test('自启保护：已有配置读不出归属时报告未知，不覆盖、不删除，能读的旧配置仍可关闭', async (t) => {
  for (const [platform, key, desktop] of [['darwin', 'plist', false], ['linux', 'desktop', true], ['linux', 'service', false]]) {
    const home = temp(t), root = path.join(home, '本次 安装');
    const calls = [];
    const auto = createAutostart({
      root, home, platform, node: '/opt/node', uid: 501, layout: { bundled: false, installRoot: home },
      env: { OWLAGENT_APP_DATA: path.join(home, '数据'), ...(desktop ? { DISPLAY: ':1' } : {}) },
      exec: async (cmd, args) => {
        const op = [cmd, ...args].join(' ');
        if (op === 'systemctl --user show-environment') return reply();
        calls.push(op);
        if (op.includes('is-enabled')) return reply({ out: 'enabled' });
        if (op.includes('show-user')) return reply({ out: 'Linger=yes' });
        return reply();
      },
    });
    // 真正不存在（ENOENT）时能照常创建。
    const file = auto.files[key];
    assert.equal((await auto.status()).on, false);
    assert.equal((await auto.enable()).ok, true);
    assert.equal((await auto.status()).on, true);
    const before = loginItem(file);
    calls.length = 0;
    const read = fs.readFileSync;
    for (const code of ['EACCES', 'EIO', 'ENOENT']) {
      // 文件还在但读出 ENOENT，例如失效的符号链接。不能和以前从未创建过混淆。
      const stub = t.mock.method(fs, 'readFileSync', (name, ...args) => {
        if (name === file) throw Object.assign(new Error(code), { code });
        return read(name, ...args);
      });
      try {
        const status = await auto.status();
        assert.equal(status.on, null, key + ' ' + code);
        assert.ok(status.detail);
        assert.equal((await auto.enable()).ok, false);
        assert.equal((await auto.disable()).ok, false);
      } finally { stub.mock.restore(); }
      assert.deepEqual(calls, [], '没确认归属不能执行变更命令');
      assert.deepEqual(loginItem(file), before);
    }
    // 老版本未记录 OWLAGENT_HOME，能正常读取就仍允许用户关闭或重新开启。
    const legacy = { plist: '<plist><dict><key>Label</key><string>com.owlagent.watchdog</string></dict></plist>',
      desktop: '[Desktop Entry]\nExec=/opt/old\n', service: '[Service]\nExecStart=/opt/old\n' };
    fs.writeFileSync(file, legacy[key]);
    assert.equal((await auto.status()).on, true);
    assert.equal((await auto.disable()).ok, true);
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, legacy[key]);
    assert.equal((await auto.enable()).ok, true);
    assert.equal((await auto.disable()).ok, true);
    assert.equal(fs.existsSync(file), false);
  }
});

test('自启保护：Mac 启用失败时不写新登录项，禁用失败时保留原登录项，已禁用按关闭显示', async (t) => {
  let blocked = true, disabled = false;
  const auto = isolatedAutostart(t, 'darwin', async (cmd, args) => {
    assert.equal(cmd, '/bin/launchctl');
    if (args[0] === 'print-disabled') {
      return reply({ out: '"com.owlagent.watchdog2" => disabled\n"com.owlagent.watchdog" => ' + (disabled ? 'disabled' : 'enabled') });
    }
    assert.ok(['enable', 'disable'].includes(args[0]));
    assert.equal(args[1], 'gui/501/com.owlagent.watchdog');
    return reply(blocked ? { code: 5, out: '操作无权限' } : {});
  });
  assert.equal((await auto.enable()).ok, false);
  assert.equal(fs.existsSync(auto.files.plist), false);
  blocked = false;
  assert.equal((await auto.enable()).ok, true);
  assert.equal((await auto.status()).on, true);
  const saved = loginItem(auto.files.plist);
  blocked = true;
  assert.equal((await auto.disable()).ok, false);
  assert.deepEqual(loginItem(auto.files.plist), saved);
  disabled = true;
  assert.equal((await auto.status()).on, false);
  assert.equal((await auto.enable()).ok, false);
  assert.deepEqual(loginItem(auto.files.plist), saved);
  assert.equal((await auto.disable()).ok, true);
  assert.equal(fs.existsSync(auto.files.plist), false);
});

test('自启保护：Mac 无权查询禁用记录时状态未知，不能把旧文件当成已启用', async (t) => {
  let denied = false;
  const auto = isolatedAutostart(t, 'darwin', async (_, args) => {
    if (denied && args[0] === 'print-disabled') return reply({ code: 5, out: 'Input/output error' });
    return reply();
  });
  assert.equal((await auto.enable()).ok, true);
  denied = true;
  assert.equal((await auto.status()).on, null);
});

test('自启保护：同时或重复开启只提交一次，关闭兼容制表符分隔的旧记录', async (t) => {
  const before = '3 3 * * * /opt/其他任务 # owlagent-autostart-other\n';
  const sent = t.mock.method(fs, 'writeFileSync');
  let table = before;
  let writes = 0;
  const exec = async (cmd, args) => {
    if (cmd === 'systemctl') return reply({ code: 1 });
    assert.equal(cmd, 'crontab');
    if (args[0] === '-l') return reply({ out: table });
    await new Promise((resolve) => setImmediate(resolve));
    table = submittedTable(sent, args[0]);
    writes++;
    return reply();
  };
  const auto = isolatedAutostart(t, 'linux', exec);
  const results = await Promise.all([auto.enable(), auto.enable()]);
  assert.ok(results.every((r) => r.ok));
  assert.equal((await auto.enable()).ok, true);
  assert.equal(writes, 1);
  table = table.replaceAll(' # owlagent-autostart\n', '\t# owlagent-autostart\n');
  assert.equal((await auto.disable()).ok, true);
  assert.equal((await auto.disable()).ok, true);
  assert.equal(writes, 2);
  assert.equal(table, before);
});
