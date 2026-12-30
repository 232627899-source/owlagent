// macOS / Linux 的开机自启（Windows 走 register-autostart.ps1，两边语义一致）。
//
// 用哪种办法，看这台机器是什么：
//   · macOS：当前用户的登录项（~/Library/LaunchAgents）。安装版通过应用程序本身启动，系统权限提示里显示的就是 OwlAgent；
//   · Linux 有图形桌面：登录桌面时启动（~/.config/autostart）。操作电脑要用到桌面会话的环境，系统服务里拿不到；
//   · Linux 没有图形桌面（服务器）：systemd 用户服务，每 5 分钟检查一次；没有 systemd 用户服务时退到 crontab。
//
// 三条约定（与 Windows 相同）：
//   ① 关掉自启只影响下一次开机，绝不顺带停掉正在用的程序；
//   ② 点过「停止」的不会被自启拉回来（监督器见到 backend.stop 就退出）；
//   ③ 装不上就如实说装不上和原因，绝不假装已开启。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const DEFAULT_LABEL = 'com.owlagent.watchdog';
const CRON_MARK = '# owlagent-autostart';
const CARRY = ['OWLAGENT_HOME', 'OWLAGENT_APP_DATA', 'OWLAGENT_AGENT_DATA', 'OWLAGENT_FRONTEND_DIST', 'OWLAGENT_PYTHON',
  'OWLAGENT_PORT', 'OWLAGENT_COMPONENTS_DIR', 'PATH', 'LANG'];

/** 起一个系统命令。timedOut 与「命令说不行」分开：没查成绝不当成「没有」。 */
function run(cmd, args, timeout = 8_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      const missing = err?.code === 'ENOENT';
      const result = { code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, missing, timedOut: !!err && (err.killed === true || err.signal != null) };
      // 读出的计划表还要原样写回，不能去掉首尾空格，也不能把错误提示混进任务。
      if (cmd === 'crontab' && args[0] === '-l') resolve({ ...result, out: stdout || '', diagnostic: (stderr || '').trim() });
      else resolve({ ...result, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** LaunchAgent 全文（纯函数）。 */
export function renderLaunchAgent({ label, args, env, cwd, logFile, interval }) {
  const dict = Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${dict}
  </dict>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>RunAtLoad</key><true/>
${interval ? `  <key>StartInterval</key><integer>${interval}</integer>\n` : ''}  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`;
}

/** systemd 单元里的一个参数：双引号包住，转义反斜杠、引号，% 和 $ 各写两遍。 */
export const systemdQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
const systemdEnv = (k, v) => `Environment="${k}=${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

/** systemd 用户服务与定时器全文（纯函数）。 */
export function renderSystemdUnits({ args, env, cwd }) {
  const service = `[Unit]
Description=OwlAgent 后台看护
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${String(cwd).replace(/%/g, '%%')}
${Object.entries(env).map(([k, v]) => systemdEnv(k, v)).join('\n')}
ExecStart=${args.map(systemdQuote).join(' ')}
Restart=on-failure
RestartSec=5
# 先只通知监督器，由它请后端把手上的活写完；超时后系统再清掉剩下的进程。
KillMode=mixed
TimeoutStopSec=40

[Install]
WantedBy=default.target
`;
  const timer = `[Unit]
Description=OwlAgent 每 5 分钟检查一次后台是否在运行

[Timer]
OnStartupSec=1min
OnUnitInactiveSec=5min

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

/** 桌面登录启动项的 Exec 参数转义（先按 Exec 规则加引号，再按 .desktop 字符串规则转义反斜杠）。 */
export const desktopQuote = (s) => `"${String(s).replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`.replace(/\\/g, '\\\\');

export function renderDesktopEntry({ name, comment, args, icon, extra = [] }) {
  return ['[Desktop Entry]', 'Type=Application', 'Version=1.0', `Name=${name}`, `Comment=${comment}`,
    `Exec=${args.map(desktopQuote).join(' ')}`, ...(icon ? [`Icon=${icon}`] : []), 'Terminal=false', ...extra, ''].join('\n');
}

const cronEntry = (row) => /[ \t]# owlagent-autostart\s*$/.test(row) && !row.trimStart().startsWith('#');

// 读表失败不能当成空表。命令使用 LC_ALL=C，只有明确回答「尚无计划表」才允许新建。
function cronError({ code, missing, timedOut, out, diagnostic }) {
  if (timedOut) return '读取 crontab 超时。';
  if (missing || code === 0) return '';
  const message = diagnostic ?? out; // 测试替身和旧接口可能只提供合并后的输出
  if (code === 1 && (!out || diagnostic === undefined) && /^(?:crontab: )?no crontab for \S+$/.test(message?.trim())) return '';
  return '没能读取 crontab，请检查当前用户的权限和计划任务服务。';
}

/** crontab 新内容：只动带标记的那两行，别的行一字不改。line 为空＝移除。keep 返回 true 的行即使带标记也留着。 */
export function mergeCrontab(current, line, keep = () => false) {
  const kept = String(current || '').split('\n').filter((row) => !cronEntry(row) || keep(row));
  if (kept.at(-1) === '') kept.pop(); // 最后一个换行符在返回时补回，用户自己留的空行不删
  const added = line ? [`@reboot ${line} ${CRON_MARK}`, `*/5 * * * * ${line} ${CRON_MARK}`] : [];
  const rows = [...kept, ...added];
  return rows.length ? `${rows.join('\n')}\n` : '';
}
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** 自启项里写着的程序根目录；认不出返回空串。四种写法各按自己的转义规则还原，路径里有特殊字符也认得出。 */
export function autostartHome(text) {
  const plist = /<key>OWLAGENT_HOME<\/key>\s*<string>([^<]+)</.exec(text);
  if (plist) return plist[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const desktop = /^X-OwlAgent-Home=(.+)$/m.exec(text);
  if (desktop) return desktop[1];
  const unit = /^Environment="OWLAGENT_HOME=((?:[^"\\\n]|\\.)+)"/m.exec(text);
  if (unit) return unit[1].replace(/%%/g, '%').replace(/\\(.)/g, '$1');
  const cron = /'((?:[^']|'\\'')+)\/scripts\/posix-launcher\.mjs' start /.exec(text);
  return cron ? cron[1].replace(/'\\''/g, "'").replace(/\\%/g, '%') : '';
}

// 同一后台的两个窗口可能同时切换自启。先后读取最新状态，避免互相覆盖或重复提交。
let pending = Promise.resolve();
const serialize = (change) => () => {
  const current = pending.then(change);
  pending = current.catch(() => {});
  return current;
};

/**
 * @param {object} o
 *   layout  supervisor-policy.mjs 的 layoutEnv 结果；root 程序根；node 用哪个 node；env 当前实例的环境变量
 *   home / platform / exec 仅测试注入
 */
export function createAutostart({ root, layout, node, env = process.env, home = os.homedir(), platform = process.platform, exec = run, uid = process.getuid?.() }) {
  const label = String(env.OWLAGENT_AUTOSTART_TASK_NAME || '').replace(/[^\w.-]/g, '') || DEFAULT_LABEL;
  const unit = label === DEFAULT_LABEL ? 'owlagent' : label;
  const programPaths = path.posix.isAbsolute(root) ? path.posix : path;
  const supervisor = programPaths.join(root, 'scripts', 'supervisor.mjs');
  const launcher = programPaths.join(root, 'scripts', 'posix-launcher.mjs');
  const data = env.OWLAGENT_APP_DATA;
  // 只带当前实例真带着的值，不替用户编缺省；端口之类没设过就不写，以后改缺省值不会被这里钉死。
  const carry = Object.fromEntries(CARRY.filter((k) => env[k]).map((k) => [k, env[k]]));
  // /usr/bin/open 的参数属于 macOS，不能由宿主系统补盘符。下面实际读写的配置文件仍用本机路径。
  const appBundle = layout.bundled ? path.posix.resolve(layout.installRoot, '..', '..') : '';
  const files = {
    plist: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    desktop: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'autostart', `${unit}.desktop`),
    service: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user', `${unit}.service`),
    timer: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user', `${unit}.timer`),
  };
  const has = (f) => { try { return fs.existsSync(f); } catch { return false; } };
  const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, text, { mode: 0o644 }); fs.renameSync(`${f}.tmp`, f); };
  const drop = (f) => fs.rmSync(f, { force: true });

  /**
   * 自启项是不是属于另一份**还在**的安装，是就返回那一份的位置。自启项的名字是固定的，两份安装会撞在一起：
   * 那一份的，这里不抢、不删，也不当成自己开启了。那一份已经删掉的不算，留下的残项照样能清掉。
   */
  function foreignHome(text) {
    const other = autostartHome(text);
    return other && other !== root && has(path.join(other, 'scripts', 'supervisor.mjs')) ? other : '';
  }
  // 空串表示未设置或可读的旧版配置，null 表示无法查明归属。不能替用户覆盖或移除后者。
  function foreignOwner(f) {
    try { return foreignHome(fs.readFileSync(f, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') {
        try { if (!fs.lstatSync(f, { throwIfNoEntry: false })) return ''; }
        catch { /* 连目录项也无法核实 */ }
      }
      return null; // 包括仍在原位但目标已失效的符号链接
    }
  }
  const ownerError = '无法读取开机自启配置，未能确认它属于哪份安装。请检查文件权限。';
  const unknownOwner = (mechanism) => ({ on: null, mechanism, detail: ownerError });
  const keepUnknown = (mechanism) => ({ ok: false, mechanism, error: ownerError });
  const taken = (how, other) => ({ ok: false, mechanism: how, error: `另一份 OwlAgent（${other}）已经开启了开机自启，请先在那一份里关闭。` });
  const theirs = (other) => `开机自启是另一份 OwlAgent（${other}）开的，这一份没有开启`;
  const cronRows = (cron) => (cron.code === 0 ? cron.out.split('\n').filter(cronEntry) : []);

  // launchd 的禁用记录独立于 plist。只认这一项，不能把相近名字的任务当成本程序。
  async function launchDisabled() {
    const r = await exec('/bin/launchctl', ['print-disabled', `gui/${uid}`]);
    if (r.code === 113) return false; // 当前没有图形登录项，沿用下次登录时加载的做法
    if (r.code !== 0) return null;
    return r.out.split('\n').some((line) => /^\s*"([^"]+)"\s*=>\s*(?:disabled|true)\s*[,;]?\s*$/.exec(line)?.[1] === label);
  }

  async function mechanism() {
    if (platform === 'darwin') return 'launchd';
    if (env.WAYLAND_DISPLAY || env.DISPLAY || env.XDG_CURRENT_DESKTOP) return 'desktop';
    const probe = await exec('systemctl', ['--user', 'show-environment']);
    return probe.code === 0 ? 'systemd' : 'crontab';
  }

  /**
   * 已经开启、但有一件事用户要知道时的提醒。开启时和以后每次查询说同一句话，刷新页面不会丢。
   * 没查成就不提醒，不能猜着说。
   */
  async function reminder(how) {
    if (how === 'desktop') return '登录桌面后自动启动。';
    if (how === 'crontab') return '这台机器没有 systemd 用户服务，已改用 crontab：开机启动，每 5 分钟检查一次。';
    if (how === 'launchd') {
      if (appBundle) return ''; // 安装版本来就等下次登录才加载
      const r = await exec('/bin/launchctl', ['print', `gui/${uid}/${label}`]);
      return r.code === 0 || r.timedOut || r.missing ? '' : '已写入登录项，下次登录这台 Mac 时生效。';
    }
    const user = String(os.userInfo().username);
    const r = await exec('loginctl', ['show-user', user, '--property=Linger']);
    return r.timedOut || r.out.includes('Linger=yes') ? '' : `已开启，但要等 ${user} 登录后才会启动。想开机就启动，请管理员运行一次：sudo loginctl enable-linger ${user}`;
  }
  const noted = (note) => (note ? { note } : {});

  /** on：true 已开启 / false 没开启 / null 没查成。foreign：自启项是另一份安装开的，它在哪里。note：已开启时的提醒。 */
  async function status() {
    if (platform === 'darwin') {
      const foreign = foreignOwner(files.plist);
      if (foreign === null) return unknownOwner('launchd');
      if (foreign) return { on: false, mechanism: 'launchd', detail: theirs(foreign), foreign };
      const disabled = has(files.plist) ? await launchDisabled() : true;
      if (disabled === null) return { on: null, mechanism: 'launchd', detail: '没能查询登录项的禁用状态。' };
      const on = !disabled;
      return { on, mechanism: 'launchd', detail: on ? files.plist : '', ...noted(on && await reminder('launchd')) };
    }
    const desktop = foreignOwner(files.desktop);
    if (desktop === null) return unknownOwner('desktop');
    if (has(files.desktop) && !desktop) return { on: true, mechanism: 'desktop', detail: files.desktop, note: await reminder('desktop') };
    const service = foreignOwner(files.service);
    if (service === null) return unknownOwner('systemd');
    let foreign = desktop || service;
    if (has(files.service) && !service) {
      const r = await exec('systemctl', ['--user', 'is-enabled', `${unit}.timer`]);
      if (r.timedOut || r.missing) return { on: null, mechanism: 'systemd', detail: '没能查询 systemd 用户服务的状态' };
      const on = r.out.split('\n')[0] === 'enabled';
      return { on, mechanism: 'systemd', detail: files.service, ...noted(on && await reminder('systemd')) };
    }
    const cron = await exec('crontab', ['-l']);
    const error = cronError(cron);
    if (error) return { on: null, mechanism: 'crontab', detail: error };
    const rows = cronRows(cron);
    const on = rows.some((row) => !foreignHome(row));
    foreign ||= rows.map(foreignHome).find(Boolean) || '';
    if (on) return { on, mechanism: 'crontab', detail: '', note: await reminder('crontab') };
    return { on, mechanism: await mechanism(), detail: foreign ? theirs(foreign) : '', ...(foreign ? { foreign } : {}) };
  }

  async function enable() {
    const how = await mechanism();
    const mark = { ...carry, OWLAGENT_HOME: root };
    if (how === 'launchd') {
      const other = foreignOwner(files.plist);
      if (other === null) return keepUnknown(how);
      if (other) return taken(how, other);
      const args = appBundle ? ['/usr/bin/open', '-g', '-j', appBundle, '--args', '--background'] : [node, supervisor, '--launcher', 'task'];
      const target = `gui/${uid}`;
      const enabled = await exec('/bin/launchctl', ['enable', `${target}/${label}`]);
      if (enabled.code !== 0 || await launchDisabled()) {
        return { ok: false, mechanism: how, error: '未能启用登录项，请检查本机用户的登录项权限。' };
      }
      write(files.plist, renderLaunchAgent({
        label, args, env: mark, cwd: layout.bundled ? home : root, logFile: path.join(data, 'logs', 'autostart.log'),
        // 安装版由菜单栏程序自己每 5 分钟检查一次；反复 open 它会被当成用户又点了一次图标。
        interval: appBundle ? 0 : 300,
      }));
      fs.mkdirSync(path.join(data, 'logs'), { recursive: true });
      // 安装版此刻就在运行，不必马上加载：一加载就会再打开一次应用，用户面前会平白多弹一个网页。系统下次登录时自己会加载。
      if (appBundle) return { ok: true, mechanism: how };
      const loaded = await exec('/bin/launchctl', ['print', `${target}/${label}`]);
      // 已经加载着的不重载：重载要先卸载，会连带结束由它拉起、正在用的进程。新内容下次登录生效。
      if (loaded.code !== 0) {
        const r = await exec('/bin/launchctl', ['bootstrap', target, files.plist]);
        if (r.code !== 0) {
          const check = await exec('/bin/launchctl', ['print', `${target}/${label}`]);
          // 没有图形登录会话（例如远程命令行）时加载不了，但文件已就位，下次登录照样生效。
          if (check.code !== 0) return { ok: true, mechanism: how, note: `已写入登录项，下次登录这台 Mac 时生效（这次没能立即加载：${r.out.slice(0, 200) || `代码 ${r.code}`}）` };
        }
      }
      return { ok: true, mechanism: how };
    }
    if (how === 'desktop') {
      const other = foreignOwner(files.desktop);
      if (other === null) return keepUnknown(how);
      if (other) return taken(how, other);
      write(files.desktop, renderDesktopEntry({
        name: 'OwlAgent', comment: '登录桌面后在后台启动 OwlAgent',
        args: ['/usr/bin/env', ...Object.entries(carry).filter(([k]) => k !== 'PATH' && k !== 'LANG').map(([k, v]) => `${k}=${v}`), node, launcher, 'start', '--background', '--auto'],
        extra: ['X-GNOME-Autostart-enabled=true', `X-OwlAgent-Home=${root}`],
      }));
      return { ok: true, mechanism: how, note: await reminder(how) };
    }
    if (how === 'systemd') {
      const other = foreignOwner(files.service);
      if (other === null) return keepUnknown(how);
      if (other) return taken(how, other);
      // 服务里监督器必须一直在前台：它若自己转到后台再退出，systemd 会把整组进程一起清掉。
      const units = renderSystemdUnits({ args: [node, supervisor, '--launcher', 'task'], cwd: root, env: { ...mark, OWLAGENT_SUP_DETACHED: '1', OWLAGENT_LAUNCHER: 'task', OWLAGENT_NO_NANNY: '1' } });
      write(files.service, units.service);
      write(files.timer, units.timer);
      for (const args of [['daemon-reload'], ['enable', `${unit}.service`, `${unit}.timer`], ['start', `${unit}.timer`]]) {
        const r = await exec('systemctl', ['--user', ...args]);
        if (r.code !== 0) return { ok: false, mechanism: how, error: `systemctl --user ${args.join(' ')} 失败：${r.out.slice(0, 300) || `代码 ${r.code}`}` };
      }
      // 没人登录时也要跑，得开「常驻用户服务」。开不了就说清楚，不当成功。
      await exec('loginctl', ['enable-linger']);
      return { ok: true, mechanism: how, ...noted(await reminder(how)) };
    }
    const line = [...Object.entries(carry).filter(([k]) => k !== 'LANG').map(([k, v]) => `${k}=${shellQuote(v)}`), shellQuote(node), shellQuote(launcher), 'start', '--background', '--auto', '>/dev/null', '2>&1'].join(' ').replace(/%/g, '\\%');
    const r = await setCrontab(line);
    return r.ok ? { ok: true, mechanism: how, note: await reminder(how) } : { ok: false, mechanism: how, error: r.error };
  }

  async function setCrontab(line) {
    const cur = await exec('crontab', ['-l']);
    if (cur.missing) return { ok: false, error: '这台机器既没有 systemd 用户服务，也没有 crontab，无法设置开机自启。' };
    const error = cronError(cur);
    if (error) return { ok: false, error };
    const before = cur.code === 0 ? cur.out : '';
    if (line) {
      const other = cronRows(cur).map(foreignHome).find(Boolean);
      if (other) return { ok: false, error: taken('crontab', other).error };
    }
    const next = mergeCrontab(before, line, (row) => !!foreignHome(row));
    if (next === before) return { ok: true };
    if (before && data) { fs.mkdirSync(data, { recursive: true }); fs.writeFileSync(path.join(data, 'crontab.backup'), before.endsWith('\n') ? before : `${before}\n`, { mode: 0o600 }); }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-cron-'));
    const tmp = path.join(dir, 'table');
    try {
      fs.writeFileSync(tmp, next, { mode: 0o600, flag: 'wx' });
      const r = await exec('crontab', [tmp]);
      return r.code === 0 ? { ok: true } : { ok: false, error: `写入 crontab 失败：${r.out.slice(0, 300)}` };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function disable() {
    const removed = [];
    /** 遇到另一份安装开的就不动它，并说明白。 */
    const leave = (mechanism, foreign) => ({ ok: true, mechanism, removed, foreign, note: `开机自启是另一份 OwlAgent（${foreign}）开的，没有动它。` });
    if (platform === 'darwin') {
      const foreign = foreignOwner(files.plist);
      if (foreign === null) return keepUnknown('launchd');
      if (foreign) return leave('launchd', foreign);
      if (has(files.plist)) {
        // 只禁用、不卸载。禁用失败保留原文件；系统已禁用时只需清理文件。
        if (!(await launchDisabled())) {
          const result = await exec('/bin/launchctl', ['disable', `gui/${uid}/${label}`]);
          if (result.code !== 0) return { ok: false, mechanism: 'launchd', error: '未能禁用登录项，已保留原登录项。' };
        }
        drop(files.plist);
        removed.push('launchd');
      }
      return { ok: true, mechanism: 'launchd', removed };
    }
    const desktop = foreignOwner(files.desktop), service = foreignOwner(files.service);
    if (desktop === null) return keepUnknown('desktop');
    if (service === null) return keepUnknown('systemd');
    let foreign = desktop || service;
    if (has(files.desktop) && !desktop) { drop(files.desktop); removed.push('desktop'); }
    if ((has(files.service) || has(files.timer)) && !service) {
      // 不带 --now：正在跑的服务照常跑到用户自己停止。定时器只负责检查，可以立刻停。
      await exec('systemctl', ['--user', 'disable', `${unit}.service`, `${unit}.timer`]);
      await exec('systemctl', ['--user', 'stop', `${unit}.timer`]);
      drop(files.timer);
      drop(files.service);
      await exec('systemctl', ['--user', 'daemon-reload']);
      removed.push('systemd');
    }
    const cron = await exec('crontab', ['-l']);
    const error = cronError(cron);
    if (error) return { ok: false, mechanism: 'crontab', error };
    const rows = cronRows(cron);
    foreign ||= rows.map(foreignHome).find(Boolean) || '';
    if (rows.some((row) => !foreignHome(row))) {
      const r = await setCrontab('');
      if (!r.ok) return { ok: false, mechanism: 'crontab', error: r.error };
      removed.push('crontab');
    }
    const how = removed[0] || await mechanism();
    return foreign && !removed.length ? leave(how, foreign) : { ok: true, mechanism: how, removed };
  }

  // 隔离验收（OWLAGENT_AUTOSTART_DRYRUN=1）和单元测试里，绝不去碰这台机器真正的登录项、systemd 和 crontab，
  // 只把「本来要注册什么」写进数据目录，开、关、查都看这份文件。与 Windows 的计划任务同一个约定。
  // 测试自己注入了 exec 的不走这里：那样也碰不到真机。单元测试里没开演练的，一律当没开启、也不许设。
  if (exec === run && (env.OWLAGENT_AUTOSTART_DRYRUN === '1' || process.env.NODE_TEST_CONTEXT)) {
    const file = path.join(data || path.join(os.tmpdir(), 'owlagent-autostart-dryrun'), 'autostart-task.json');
    const how = platform === 'darwin' ? 'launchd' : 'systemd';
    if (env.OWLAGENT_AUTOSTART_DRYRUN !== '1') {
      const refuse = async () => ({ ok: false, mechanism: how, error: '测试里不注册真的开机自启项' });
      return { files, label, status: async () => ({ on: false, mechanism: how, detail: '' }), enable: refuse, disable: refuse };
    }
    return {
      files, label,
      status: async () => ({ on: has(file), mechanism: how, detail: has(file) ? file : '' }),
      enable: async () => { write(file, `${JSON.stringify({ task: label, supervisor, launcher: 'task', mechanism: how, env: { ...carry, OWLAGENT_HOME: root } }, null, 2)}\n`); return { ok: true, mechanism: how }; },
      disable: async () => { const was = has(file); drop(file); return { ok: true, mechanism: how, removed: was ? [how] : [] }; },
    };
  }

  return { status, enable: serialize(enable), disable: serialize(disable), files, label };
}
