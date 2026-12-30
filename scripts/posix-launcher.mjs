#!/usr/bin/env node
// macOS / Linux 的启动器：启动、停止、重启、状态、打开、开机自启、升级都走这一个文件。
// owlagent.sh、*.command、菜单栏程序、桌面菜单项都只是调它的薄壳，不另写一套判断。
//
// 与 Windows 那两份脚本（双击看首屏.cmd、_stop.ps1）守同样的规矩：
//   · 已在运行就只打开页面，正在启动就等它，都不是才冷启动；
//   · 绝不按端口杀进程：停止前逐项核对守卫档案（进程、映像、入口、创建时间、令牌），核不上就不动手；
//   · 先请后端把手上的活写完再退，等不到才强制结束，强制前重新核对一遍。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { layoutEnv, posixPath, startFileProblem } from './supervisor-policy.mjs';
import { createAutostart } from './posix-autostart.mjs';
import { forgetInterruption, requestLocalJson, serverMarked, serviceAccount, settleInterrupted } from './posix-upgrade.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MIN_NODE = [22, 19];
const USAGE = `用法：owlagent.sh <命令>
  start              启动并打开网页（缺省）。--no-open 不打开网页
  stop               停止。会先等正在进行的任务写完
  restart            停止后重新启动
  status             查看运行状态。--json 输出机器可读格式
  open               打开网页
  logs               打开日志文件夹
  autostart on|off   打开或关闭开机自启；autostart status 查看
  upgrade <安装包>   用新版安装包升级，数据和证书保留（仅 Linux 安装版）。--rollback 换回上一版
  components         查看可选组件；后面写组件名就安装，例如 components media
  run                在前台运行（给系统服务或容器用）`;

class Fail extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

const exists = (file) => { try { return fs.existsSync(file); } catch { return false; } };
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (line) => process.stdout.write(`${line}\n`);
process.stdout.on('error', () => {}); // 终端已经关掉时写不出去，不能因此中断正在做的事

/** 后台档案丢失时，只要命令行提到这份入口，就不能断言已经退出。 */
function mentionsEntry(owner, entry) {
  if (!owner) return false;
  if (owner.image && !/^node(?:js)?$/.test(path.basename(owner.image))) return false;
  if (owner.argv) return owner.argv.includes(entry);
  const line = owner.commandLine;
  const at = line.indexOf(entry);
  return at >= 0 && (!at || /[\s"]/.test(line[at - 1])) && /^(?:[\s"]|$)/.test(line.slice(at + entry.length));
}

/** 发信号还要确认它是 Node 运行的入口。只把这个路径当作参数的编辑器、检查工具等不能算看护。 */
function runsEntry(owner, entry, command) {
  if (!owner?.image || !mentionsEntry(owner, entry)) return false;
  let flags, first;
  if (owner.argv) {
    const at = owner.argv.indexOf(entry, 1);
    if (at < 1) return false;
    flags = owner.argv.slice(1, at);
    first = owner.argv[at + 1];
  } else {
    // macOS 的 ps 没有参数分隔符。先按完整路径切开，保留应用目录和 Node 路径中的空格。
    const at = owner.commandLine.indexOf(entry);
    const prefix = owner.commandLine.slice(0, at).replace(/"$/, '').trimEnd();
    // 优先认 lsof 给出的完整映像名。安装目录叫「node 项目」时，第一个 /node 并不是可执行文件。
    const image = [owner.image, '"' + owner.image + '"'].find((name) =>
      prefix === name || (prefix.startsWith(name) && /\s/.test(prefix[name.length])));
    // 通过别名或符号链接启动时，ps 里可能只写了 node，仍按原规则检查后续参数。
    const node = image ? null : /(?:^"?|\/)node(?:js)?"?(?=\s|$)/.exec(prefix);
    if (!image && !node) return false;
    const options = prefix.slice(image ? image.length : node.index + node[0].length).trim();
    flags = options ? options.split(/\s+/) : [];
    first = owner.commandLine.slice(at + entry.length).replace(/^"/, '').trimStart().split(/\s+/)[0];
  }
  if (command && first !== command) return false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--') return i === flags.length - 1;
    if (!flag.startsWith('-') || /^(?:-[epc]|--(?:eval|print|check|test|run|prof-process)(?:=|$))/.test(flag)) return false;
    if (/^(?:-r|-C|--(?:require|import|loader|experimental-loader|conditions|env-file|env-file-if-exists|title|report-directory|max-old-space-size))$/.test(flag)
      && ++i >= flags.length) return false;
  }
  return true;
}

const runsSupervisor = (owner) => runsEntry(owner, path.join(HERE, 'supervisor.mjs'))
  || runsEntry(owner, path.join(HERE, 'posix-launcher.mjs'), 'run');

async function ourWatcher(layout, lock, maxAge) {
  const age = Date.now() - Number(lock?.heartbeatAt);
  if (!(age >= 0 && age < maxAge)) return false;
  const { posixProcessIdentity } = await fromDist({ layout }, 'runtime', 'posix-process.js');
  return runsSupervisor(posixProcessIdentity(lock.pid));
}

/** 双击图标或换一个终端时，之前启动用的环境变量不一定还在。不能凭一份旧锁去探别的端口。 */
async function runningPort(layout, data) {
  const lock = readJson(path.join(data, 'supervisor.lock'));
  if (!Number.isInteger(lock?.port) || lock.port < 1 || lock.port > 65535) return null;
  return await ourWatcher(layout, lock, 90_000) ? lock.port : null;
}

/** 布局与环境：缺的变量补上缺省值，用户设过的不动。 */
async function setup(command) {
  const layout = layoutEnv({ root: ROOT, home: os.homedir(), platform: process.platform, env: process.env, exists, stat: fs.statSync, ...path });
  Object.assign(process.env, layout.env);
  process.env.PATH = posixPath({ current: process.env.PATH, home: os.homedir(), platform: process.platform, exists });
  const data = path.resolve(process.env.OWLAGENT_APP_DATA);
  if (!process.env.OWLAGENT_PORT && ['start', 'open', 'status', 'stop', 'restart', 'upgrade'].includes(command)) {
    process.env.OWLAGENT_PORT = String(await runningPort(layout, data) || 8787);
  }
  process.env.OWLAGENT_PORT ||= '8787';
  const port = Number(process.env.OWLAGENT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Fail(`端口设置不对：OWLAGENT_PORT=${process.env.OWLAGENT_PORT}`, 2);
  process.env.OWLAGENT_APP_DATA = data;
  return { layout, port, data, url: `http://127.0.0.1:${port}/`, logs: path.join(data, 'logs'), entry: path.join(ROOT, 'apps', 'backend', 'dist', 'index.js') };
}

/** 从编译产物取模块。没编译或包不完整时说清楚，不让用户看一屏英文堆栈。 */
async function fromDist(ctx, ...parts) {
  const file = path.join(ROOT, 'apps', 'backend', 'dist', ...parts);
  if (!exists(file)) {
    throw new Fail(ctx.layout.packaged ? `程序文件不完整（缺少 ${file}），请重新安装。` : '后端还没有编译。请先在源码目录运行：npm ci && npm run build', 3);
  }
  return import(pathToFileURL(file).href);
}

function get(ctx, route, timeout = 2500) {
  return requestLocalJson(ctx.port, route, { timeout });
}

/** 运行状态的唯一判据在 launcher-state.mjs（三个平台共用），这里只起它、读一行结果。 */
function judge() {
  const r = spawnSync(process.execPath, [path.join(HERE, 'launcher-state.mjs')], { encoding: 'utf8', timeout: 15_000 });
  const m = /^(HOT|STARTING|COLD) (-?\d+) (-?\d+)$/m.exec(r.stdout || '');
  if (!m) throw new Fail(`没能判断运行状态：${(r.stderr || '').trim().split('\n')[0] || '启动状态检查没有结果'}`, 3);
  return { state: m[1], owner: Number(m[2]) };
}

function openTarget(target) {
  const graphical = process.platform === 'darwin' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
  if (!graphical) return false;
  const cmd = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  try {
    const child = spawn(cmd, [target], { detached: true, stdio: 'ignore' });
    child.on('error', () => say(`没能自动打开，请手动访问 ${target}`));
    child.unref();
    return true;
  } catch { return false; }
}

function openPage(ctx) {
  if (!openTarget(ctx.url)) say(`在浏览器中打开 ${ctx.url}`);
}

function tail(file, lines) {
  try { return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n'); } catch { return ''; }
}

/** 守卫档案里记的后端进程号：端口上应答的是不是自己这一份，就看监听的是不是它。 */
const guardPid = (ctx) => readJson(path.join(ctx.data, 'backend-guard.json'))?.pid ?? null;

/** 等自己这一份起来。应答的可能是别的用户或另一份安装，那不算起来了，要说清楚端口被谁占着。 */
async function waitAlive(ctx, ms, waitForRoutes, cold) {
  let warmupUntil = 0;
  const { posixListeners } = await fromDist(ctx, 'runtime', 'posix-process.js');
  const stopFlag = path.join(ctx.data, 'backend.stop');
  let foreignSince = 0;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    if (exists(stopFlag)) return false;
    const health = await get(ctx, '/api/health', 1500);
    if (health?.product !== 'OwlAgent' || health.alive !== true) {
      foreignSince = 0;
      const hold = readJson(path.join(ctx.data, 'supervisor-hold.json'));
      if (hold && !exists(path.join(ctx.data, 'supervisor.lock'))) {
        const reason = hold.kind === 'fatal-config' ? '后台配置有误' : '后台启动后连续异常退出';
        throw new Fail(reason + '，已停止自动重启。请查看 ' + path.join(ctx.logs, 'backend-boot.out') + '，处理后再启动。', 3);
      }
      continue;
    }
    const listeners = posixListeners([ctx.port]);
    const owner = listeners?.get(ctx.port);
    if (!listeners || (owner && owner === guardPid(ctx))) {
      // 后台启动命令返回后，调用方可能立即访问服务或替换程序。旧版没有这个字段，仍按存活判断。
      if (!waitForRoutes || health.routes_ready === undefined) return true;
      if (health.routes_ready === true) {
        // 仅新拉起的后台短等首次资料写入，避免交还终端后第一个请求撞上这段同步写盘。
        // 大库回填可能很久。路由可用后最多再观察5秒，保留总时限，已有进程不等。
        if (!cold || health.ready !== false) return true;
        warmupUntil ||= Math.min(Date.now() + 5_000, end - 2_000);
        if (Date.now() >= warmupUntil) return true;
      }
      foreignSince = 0;
      continue;
    }
    if (owner === undefined) continue; // 刚应答完就不听了：正在换班
    foreignSince ||= Date.now();
    if (Date.now() - foreignSince > 3_000) throw await portBusy(ctx, owner);
  }
  return false;
}

async function describeOwner(ctx, pid) {
  const owl = (await get(ctx, '/api/health'))?.product === 'OwlAgent';
  if (pid <= 0) return owl ? '另一个用户正在运行的 OwlAgent' : '另一个用户的程序';
  if (owl) return `另一份正在运行的 OwlAgent（进程号 ${pid}）`;
  const { posixProcessIdentity } = await fromDist(ctx, 'runtime', 'posix-process.js');
  const who = posixProcessIdentity(pid);
  return who ? `${path.basename(who.image)}（进程号 ${pid}）` : `进程号 ${pid}`;
}

async function portBusy(ctx, owner) {
  const how = ctx.layout.bundled ? '请先退出它，再打开 OwlAgent。如果是另一个用户开着的，请切换到那个用户退出。'
    : '请先关闭它，或者换一个端口再启动，例如：OWLAGENT_PORT=8788 ./owlagent.sh';
  return new Fail(`端口 ${ctx.port} 被${await describeOwner(ctx, owner)}占用。${how}`);
}

/** 占着端口的就是自己这一份：要么正在停止，要么卡住了。都不能说成别人，也不能让用户去换端口。 */
function selfBusy(ctx, pid, stopping) {
  const again = ctx.layout.bundled ? '请过一会儿再打开 OwlAgent。' : '要等它停完接着启动，请运行：owlagent.sh restart';
  return new Fail(stopping ? `OwlAgent 正在停止，等手上的任务写完就会退出。${again}`
    : `OwlAgent 的后台没有响应（进程号 ${pid}）。${ctx.layout.bundled ? '请先退出 OwlAgent，再重新打开。' : '请运行：owlagent.sh restart'}`);
}

/** 云服务器安装归 systemd 管。这些命令如果在旁边动手，会多出一个不设防、还共用同一份数据的后台，所以只告诉用户该用哪条命令。 */
const SERVICE_COMMANDS = { start: 'start', stop: 'stop', restart: 'restart', open: 'status', status: 'status', logs: 'logs', run: 'start' };

/** 动手之前先核对：装的是系统服务、或者账号不对，就说清楚该怎么做，什么都不动。 */
async function checkInstall(ctx, command, args) {
  const root = ctx.layout.installRoot;
  // 只认安装标记，和后端的 install-guard.ts 一样。用户自己写的服务单元也从 owlagent.sh run 启动，那台机器上没有 owlagentctl。
  if (serverMarked(root) && !(command === 'run' && process.env.OWLAGENT_LAUNCHER === 'systemd')) {
    if (SERVICE_COMMANDS[command]) throw new Fail(`这里装的是系统服务，请改用：sudo owlagentctl ${SERVICE_COMMANDS[command]}`, 2);
    if (command === 'autostart') throw new Fail('这里装的是系统服务，开机启动由 systemd 负责。查看状态请用：sudo owlagentctl status', 2);
    if (command === 'components' && args.length && process.getuid() === 0) {
      throw new Fail(`请用运行服务的账号安装组件，否则服务读不了：sudo -u ${serviceAccount() || '<运行服务的账号>'} "${path.join(root, 'owlagent.sh')}" components ${args.join(' ')}`, 2);
    }
  }
  const starts = ['start', 'restart', 'open', 'run'].includes(command);
  const writes = ['autostart', 'components'].includes(command) && args.length && args[0] !== 'status' && process.getuid() === 0;
  if (!starts && !writes) return;
  const guard = await fromDist(ctx, 'runtime', 'install-guard.js');
  const facts = guard.installFacts(ROOT, ctx.data);
  const refusal = starts ? guard.startRefusal(facts) : guard.rootRefusal(facts);
  if (refusal) throw new Fail(refusal, command === 'run' ? 78 : 1); // 78：systemd 见到它不会反复重启
  const notice = guard.rootNotice(facts);
  if (notice) process.stderr.write(`${notice}\n`);
}

/** 上次升级半路断了电留下的残局，动手之前先收拾。程序因此换回了旧版时，用现在的那一份把同一条命令重新跑一遍，返回它的退出码。 */
async function settle(ctx, argv, auto) {
  if (!ctx.layout.packaged) return null;
  const root = ctx.layout.installRoot;
  let restored;
  try { restored = settleInterrupted(root, { data: ctx.data, port: ctx.port }); }
  catch (e) { throw new Fail(`上次升级没有完成，现在也没能恢复：${e.message}\n请用安装时的账号重新运行一次。数据没有改动。`, 3); }
  if (!auto) forgetInterruption(root);
  if (!restored) return null;
  process.stderr.write('上次升级没有完成，已经恢复成升级前的程序。\n');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv], { stdio: 'inherit' });
  process.on('SIGINT', () => {}); // 终端已经直接发给它了，再转一次会被当成「马上停」
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  return new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Fail(`恢复之后没能重新启动：${e.message}`)));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** 没退出就换了程序文件：在跑的还是旧的那一份。两边的编译时刻都读得到、又不一样才算；源码目录随时会重新编译，不看。 */
async function outdated(ctx) {
  const installed = ctx.layout.packaged && readJson(path.join(ROOT, 'apps', 'backend', 'dist', 'build-info.json'))?.builtAt;
  if (!installed || typeof installed !== 'string') return false;
  const running = (await getForRenewal(ctx, '/api/version'))?.buildAt;
  return typeof running === 'string' && running.length > 0 && running !== installed;
}

/** 刚开始监听时偶尔来不及应答。只对没有收到有效响应的读取再试一次，已有的任务数不能丢掉。 */
async function getForRenewal(ctx, route) {
  const result = await get(ctx, route);
  return result === null && !exists(path.join(ctx.data, 'backend.stop')) ? get(ctx, route) : result;
}

/** 这份数据目录牵涉到的几个进程怎么认，只写在这里。停止、换新版、查状态都用它。 */
async function processes(ctx) {
  const { ProcessGuard } = await fromDist(ctx, 'runtime', 'process-guard.js');
  const proc = await fromDist(ctx, 'runtime', 'posix-process.js');
  const alive = (pid) => { if (!proc.isSinglePid(pid)) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  /** 锁文件里记的进程。号码已经被别的程序用上的不算；还在、但这会儿查不到命令行的，command 是空的，不能对它发信号。 */
  const holder = (file, what) => {
    const pid = readJson(path.join(ctx.data, file))?.pid;
    const owner = alive(pid) ? proc.posixProcessIdentity(pid) : null;
    const command = owner?.commandLine || '';
    return what.test(command) || (!command && alive(pid)) ? { pid, command, owner } : null;
  };
  return {
    proc, alive,
    verify: () => new ProcessGuard(ctx.data, { port: ctx.port, expectedEntry: ctx.entry }).verifyStopTarget(),
    supervisor: () => holder('supervisor.lock', /supervisor\.mjs|posix-launcher\.mjs"?\s+run\b/), // 前台运行时，启动器自己就是监督器
    nanny: () => holder('nanny.lock', /nanny-main\.js/),
  };
}

/** 重启会不会打断手上的活。会、或者说不准，返回该怎么说；没有活返回空。 */
function pendingWork(ctx, health) {
  const again = ctx.layout.bundled ? '选「重新启动」' : '运行 owlagent.sh restart 来换上';
  if (health?.routes_ready === false) return '服务还在启动，启动完成后再' + again;
  if (health?.busy > 0 || health?.background > 0) return `手上还有任务在做，做完后再${again}`;
  // 旧版后台不报 background，数不到知识库整理、视频成片这些，不能当成没有。
  return health?.product === 'OwlAgent' && health.alive === true && health.busy === 0 && health.background === 0
    ? '' : `不能确定手上有没有任务在做，空闲时再${again}`;
}

/**
 * 在跑的还是旧程序：能不能替用户重启到新版（auto），不能的话该怎么换（how，命令行和菜单都照它说）。
 * elsewhere＝在跑的是另一处安装启动的，换的不是它的程序。health 是 /api/health 的应答。
 */
async function renewal(ctx, health) {
  const { verify, supervisor, proc } = await processes(ctx);
  const real = (file) => { try { return fs.realpathSync(file); } catch { return file; } };
  const target = verify();
  const record = readJson(path.join(ctx.data, 'backend-guard.json'));
  const work = pendingWork(ctx, health);
  const how = work || '重新启动后生效';
  if (!target.ok && (target.reason.startsWith('entry-mismatch') || (record?.entry && real(record.entry) !== real(ctx.entry)))) return { elsewhere: true, how };
  // 在这里停掉前台运行的，用户的服务会当成正常结束、不再拉起，容器会直接退出；另起的一套也不归它们管。
  const watcher = supervisor();
  if (/posix-launcher\.mjs/.test(watcher?.command)) return { how: 'OwlAgent 由你自己的服务、容器或终端在前台运行，请在那边重启它来换上' };
  if (watcher && !watcher.command) return { how, why: '查不到是谁在管着后台' };
  // 程序目录被挪走再放新的，核对一定不过。监督器认得自己起的后端，由它来停；它也不在，就没有谁能认出来了。
  if (target.ok || watcher) {
    // 等待期间端口可能换了主人。即使健康响应看起来空闲，也得确认它来自本次要停的进程。
    if (!work && (!(record?.pid > 1) || proc.posixListeners([ctx.port])?.get(ctx.port) !== record.pid)) {
      return { how, why: '无法确认端口仍由本安装的后台使用' };
    }
    return { auto: !work, how };
  }
  return { how: `但认不出正在运行的旧版，请先结束它（进程号 ${record?.pid}），再打开 OwlAgent`, why: target.reason };
}

/** 换成新程序要重启。手上有活在做、或者没把握停得对，就不动它，说清楚原因和怎么换，返回 false。 */
async function renew(ctx) {
  const plan = await renewal(ctx, await getForRenewal(ctx, '/api/health'));
  if (exists(path.join(ctx.data, 'backend.stop'))) throw selfBusy(ctx, guardPid(ctx), true);
  if (plan.elsewhere) return false;
  if (!plan.auto) { say(`新版已经装好，${plan.how}${plan.why ? `。没有自动重启的原因：${plan.why}` : ''}。`); return false; }
  say('程序已经换成新版，正在重新启动……');
  try { await stop(ctx, { restarting: true }); } catch (e) {
    if (!(e instanceof Fail)) throw e;
    say(`没能换成新版：${e.message}`); // 旧版还在运行，照旧打开它的页面
    return false;
  }
  return true;
}

/** 状态字段与命令行打印的判定同名：HOT 在运行、STARTING 正在启动、COLD 没有运行。菜单栏程序和升级脚本都按这三个词认。 */
/** auto＝开机自启或定时检查拉起的：点过「停止」就保持停止，也不清「重启治不好」的记号。 */
async function start(ctx, { background, auto }, renewed = false) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    throw new Fail(`Node.js 版本太低：当前 ${process.versions.node}，需要 ${MIN_NODE.join('.')} 或更高。`);
  }
  await fromDist(ctx, 'runtime', 'posix-process.js');
  const stopFlag = path.join(ctx.data, 'backend.stop');
  const wasStopped = exists(stopFlag);
  if ((auto || renewed) && wasStopped) return say('上次是手动停止的，保持停止。');
  const { state, owner } = judge();
  if (state === 'COLD') {
    if (!wasStopped && exists(stopFlag)) return say('已经手动停止，保持停止。');
    if (owner && owner === guardPid(ctx)) throw selfBusy(ctx, owner, exists(stopFlag));
    if (owner) throw await portBusy(ctx, owner);
    fs.mkdirSync(ctx.logs, { recursive: true });
    if (wasStopped) fs.rmSync(stopFlag, { force: true });
    const env = { ...process.env, OWLAGENT_LAUNCHER: auto ? 'task' : 'script' };
    delete env.OWLAGENT_SUP_DETACHED;
    const r = spawnSync(process.execPath, [path.join(HERE, 'supervisor.mjs')], { cwd: ROOT, env, stdio: 'ignore', timeout: 15_000 });
    if (r.status !== 0) throw new Fail(`后台没能启动（代码 ${r.status ?? r.signal}）。日志在 ${ctx.logs}`);
  }
  // HOT 只确认后端存活。并发启动时，上一条命令启动的进程也可能尚未装好路由。
  const waitForRoutes = background && !auto;
  let ready = state === 'HOT' && !waitForRoutes;
  if (!ready) {
    holdSignals(); // 监督器已经起来了，这时按 Ctrl+C 只是不再等
    // 首次运行系统要检查每个新程序文件，可能要几十秒；平时一秒以内。
    // 手动静默启动要等路由可用。开浏览器和自启仍尽早返回，均不等重型初始化。
    ready = await waitAlive(ctx, 90_000, waitForRoutes, state === 'COLD');
  }
  if (exists(stopFlag)) {
    if (auto) return say('已经手动停止，保持停止。');
    throw selfBusy(ctx, owner, true);
  }
  if (!ready) {
    const hint = tail(path.join(ctx.logs, 'backend-boot.out'), 8);
    throw new Fail(`等了 90 秒，OwlAgent 还没有就绪。后台会继续尝试启动。\n日志在 ${ctx.logs}${hint ? `\n最近的启动输出：\n${hint}` : ''}`);
  }
  // 等到的也可能是旧版。和已在运行时一样核对版本，一次打开最多换一次，避免反复停启。
  if (!auto && state !== 'COLD') {
    const different = await outdated(ctx);
    if (exists(stopFlag)) throw selfBusy(ctx, owner, true);
    if (different && renewed) say('重新启动后仍在运行旧版，请核对安装目录。');
    else if (different && await renew(ctx)) return start(ctx, { background, auto }, true);
  }
  if (!background) openPage(ctx);
  say(state === 'HOT' ? 'OwlAgent 已在运行。' : `OwlAgent 已启动 ${ctx.url}`);
}

function post(ctx, route, token, body) {
  // 令牌只走请求头，不能写进命令行和网址。
  return requestLocalJson(ctx.port, route, { timeout: 10_000, token, payload: JSON.stringify(body) });
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let onCancel = null;
/** 接住 Ctrl+C 和关掉终端，换成 fn 来收场；不给就还原成系统缺省的直接结束。 */
function holdSignals(fn = null) {
  for (const s of SIGNALS) { if (onCancel) process.off(s, onCancel); if (fn) process.on(s, fn); }
  onCancel = fn;
}

/** restarting＝停完马上再启动。从落下停止标记到新的监督器起来，中途被打断都由 cancel 收场，不能停在那里又不说。 */
async function stop(ctx, { restarting = false } = {}) {
  const { proc, alive, verify, supervisor, nanny } = await processes(ctx);
  const engines = await fromDist(ctx, 'runtime', 'engine-pids.js');
  /** 命令行确实是它，才返回进程号：下面会对这个号码发信号。 */
  const sure = (find, match) => () => { const found = find(); return found && match(found.owner) ? found.pid : 0; };
  const supervisorPid = sure(supervisor, runsSupervisor);
  const nannyPid = sure(nanny, (owner) => runsEntry(owner, path.join(ROOT, 'apps/backend/dist/core/nanny-main.js')));
  const term = (pid) => {
    // 查进程和发信号之间它可能已经退出，绝不向 0（整个进程组）发信号。
    if (!proc.isSinglePid(pid) || pid === 1 || pid === process.pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已经退出 */ }
  };
  /** 等它自己退；到时间还在就请它退。 */
  const retire = async (find, ms) => {
    for (const end = Date.now() + ms; find() && Date.now() < end;) await sleep(200);
    const pid = find();
    if (pid) { term(pid); for (const end = Date.now() + 5_000; find() && Date.now() < end;) await sleep(200); }
  };
  // 先落旗标：监督器、看护进程、开机自启见到它都不会再把后端拉起来。
  // 磁盘写满时落不下来，照样要能停；有的文件系统会留下一个空文件，那也算落下了（各处只看文件在不在）。
  const flag = path.join(ctx.data, 'backend.stop');
  const flagged = exists(flag);
  let unmarked = '';
  /** 收回自己写的标记，否则监督器过几秒照样会停掉后端，开机自启也不再管它。原来就有的是用户点过停止，留着。 */
  const unmark = () => { if (!flagged) fs.rmSync(flag, { force: true }); };
  let asked = false; // 请后端退出的通知发出去了，收不回来
  let down = false; // 后端已经退了
  const cancel = () => {
    unmark(); // 先收回再看：监督器在后端退出时才看标记，那时没有标记就会把它再拉起来
    const again = `需要时请${ctx.layout.bundled ? '重新打开 OwlAgent' : '运行 owlagent.sh start'}`;
    const watched = supervisor();
    if (down || !(watched || alive(guardPid(ctx)))) say(`已取消。OwlAgent 已经停下，还没有重新启动，${again}。`);
    else if (flagged) say(`已取消。之前点过「停止」，手上的任务做完后 OwlAgent 会停下，${again}。`);
    else if (watched) say('已取消重启。OwlAgent 会继续运行；如果已经开始停止，手上的任务做完后会自己重新启动。');
    else say(asked ? `已取消等待。后台已经收到停止通知，手上的任务做完后会停下，${again}。` : '已取消重启，OwlAgent 照常运行。');
    process.exit(130);
  };
  if (restarting) holdSignals(cancel);
  try {
    fs.mkdirSync(ctx.data, { recursive: true });
    fs.writeFileSync(flag, 'stop');
  } catch (e) {
    if (!exists(flag)) unmarked = e.code === 'ENOSPC' || e.code === 'EDQUOT' ? '磁盘已经写满' : `写不进 ${ctx.data}（${e.code || e.message}）`;
  }
  if (unmarked) term(nannyPid()); // 没有旗标可看，看护会在后端退出后把整套拉回来，所以先请它退
  /** 没停成。 */
  const giveUp = (why) => { unmark(); holdSignals(); return new Fail(why); };
  // 守卫文件丢了、端口也改过时，当前端口空闲不能证明后台已退出。只用入口判断是否仍在，
  // 不能凭入口发信号。档案损坏、进程表查不到也不能当成「没有在运行」。
  const confirmedGone = (result) => {
    if (result.reason === 'no-guard-file') {
      if (exists(path.join(ctx.data, 'backend-guard.json'))) return false;
    } else if (result.reason !== 'pid-not-alive') return false;
    const rows = proc.posixProcessTable();
    if (!rows) return false;
    return !rows.some(({ pid, command }) => command.includes(ctx.entry)
      && mentionsEntry(proc.posixProcessIdentity(pid) || { commandLine: command }, ctx.entry));
  };
  /**
   * 核对不过的进程，一个信号都不发。监督器认得自己起的后端，见到标记会请它写完再退，这里只等。返回后端是不是真的退了。
   * 监督器每 5 秒看一次标记；有任务时它最多等 10 分钟。
   */
  const leftToSupervisor = async () => {
    const limit = Date.now() + 620_000;
    let told = false;
    for (let end = Date.now() + 30_000; supervisor() && Date.now() < Math.min(end, limit); await sleep(500)) {
      const busy = (await get(ctx, '/api/health'))?.busy;
      if (!(busy > 0)) continue;
      end = Date.now() + 30_000;
      if (!told) say(`正在等 ${busy} 个任务写完，最多等 10 分钟……`);
      told = true;
    }
    return !supervisor() && confirmedGone(verify());
  };
  // 冷启动头几百毫秒里监督器在、守卫档案还没写出来：等它写出来再核对，别当成「没在运行」。
  let target = verify();
  for (let i = 0; i < 20 && !target.ok && target.reason === 'no-guard-file' && supervisorPid(); i++) { await sleep(250); target = verify(); }
  let stopped = target.ok;

  if (target.ok) {
    const { pid, token } = target;
    // 启动和停止时配置的端口可能不同。守卫核对的是进程，不能据此认定配置的端口还归它。
    if (typeof proc.posixLoopbackPorts !== 'function') throw giveUp(ctx.layout.packaged
      ? '程序文件版本不一致，无法核对后台端口。请用完整安装包修复。'
      : '编译后的后台与启动器版本不一致，无法核对后台端口。请在源码目录重新运行 npm run build。');
    const ports = proc.posixLoopbackPorts(pid, ctx.port);
    if (!ports) throw giveUp('没能核对后台实际监听的端口，没有发送停止请求。');
    let port = ports[0];
    if (ports.length > 1) {
      port = undefined;
      for (const candidate of ports) {
        const health = await get({ port: candidate }, '/api/health', 1500);
        if (health?.product === 'OwlAgent' && health.alive === true) { port = candidate; break; }
      }
      if (!port || !proc.posixLoopbackPorts(pid, port)?.includes(port)) throw giveUp('没能确认哪个端口是 OwlAgent 的后台，没有发送停止请求。');
    }
    asked = Boolean(port);
    const reply = port ? await post({ port }, '/api/chat/system/shutdown', token, { mode: 'graceful', waitMs: 600_000 }) : null;
    if (reply?.ok === false) throw giveUp('后台拒绝了停止请求，请核对运行档案。没有结束任何进程。');
    const waitMs = reply?.running > 0 && Number.isFinite(reply.waitMs) && reply.waitMs > 0 ? Math.min(reply.waitMs, 600_000) + 10_000 : 10_000;
    if (reply?.running > 0) say(`正在等 ${reply.running} 个任务写完，最多等 ${Math.ceil(waitMs / 60_000)} 分钟……`);
    for (const end = Date.now() + (reply ? waitMs : 0); alive(pid) && Date.now() < end;) await sleep(200);
    // 两次等待期间进程都可能已退出、号码已被别的程序用上，每次发信号前都重新核对。
    const confirmTarget = () => {
      const again = verify();
      if (!again.ok || again.pid !== pid || again.token !== token) throw giveUp(`重新核对没有通过（${again.reason || '守卫身份已变化'}），没有结束任何进程。`);
    };
    if (alive(pid)) {
      confirmTarget();
      term(pid);
      for (const end = Date.now() + 8_000; alive(pid) && Date.now() < end;) await sleep(200);
      if (alive(pid)) { confirmTarget(); proc.killPosixTree(pid); await sleep(500); }
      if (alive(pid)) throw giveUp(`后端没能结束（进程号 ${pid}）。`);
    }
  } else if (!confirmedGone(target)) {
    stopped = !unmarked && await leftToSupervisor();
    if (!stopped) throw giveUp(`没能确认后台进程的身份（${target.reason}），没有结束任何进程。`);
  }
  down = true;
  // 监督器见到旗标自己退；冷启动途中没有后端可等时，直接请它退。没落下旗标时它几秒后就会再拉起后端，不等，马上请它退：
  // 它收到信号会先让手里的后端收尾，最多 20 秒。
  if (unmarked && supervisorPid()) { term(supervisorPid()); await retire(supervisorPid, 25_000); } else await retire(supervisorPid, 12_000);
  await retire(nannyPid, 3_000);
  const ledger = engines.snapshotOrphanLedger(ctx.data);
  const reclaimed = await engines.reclaimOrphanEngines(ctx.data, ledger);
  if (restarting) return unmark();
  say(`${stopped ? 'OwlAgent 已停止' : 'OwlAgent 没有在运行'}${reclaimed ? `，并清理了 ${reclaimed} 个遗留进程` : ''}。`);
  if (unmarked) say(`${unmarked}，没能记下停止标记，开机自启或定时检查可能会把它再启动起来。处理好之后请再运行一次 stop。`);
}

function autostartFor(ctx) {
  return createAutostart({ root: ROOT, layout: ctx.layout, node: process.execPath });
}

/** enabled 为 null＝没查成，不等于没开启。 */
async function autostartState(ctx) {
  const { on, ...rest } = await autostartFor(ctx).status();
  return { enabled: on, ...rest };
}

async function status(ctx) {
  const { state, owner } = judge();
  const health = state === 'HOT' ? await get(ctx, '/api/health') : null;
  const lock = readJson(path.join(ctx.data, 'supervisor.lock'));
  const version = readJson(path.join(ctx.layout.installRoot, 'owlagent-version.json'));
  const pid = guardPid(ctx);
  const stoppedByUser = exists(path.join(ctx.data, 'backend.stop'));
  const foreign = state !== 'HOT' && owner !== 0 && owner !== pid;
  return {
    ok: true,
    state,
    pid,
    // 点过停止、后台还在写完手上的任务
    ...(stoppedByUser && owner > 0 && owner === pid ? { stopping: true } : {}),
    ...(health && await outdated(ctx) ? { outdated: true, outdatedHint: (await renewal(ctx, health)).how } : {}),
    ready: health?.ready === true,
    busy: Number(health?.busy) || 0,
    port: ctx.port,
    ...(foreign ? { portOwner: await describeOwner(ctx, owner) } : {}),
    url: ctx.url,
    supervisor: { pid: lock?.pid ?? null, alive: await ourWatcher(ctx.layout, lock, 60_000) },
    stoppedByUser,
    autostart: await autostartState(ctx),
    packaged: ctx.layout.packaged,
    version: version?.version || version?.build || null,
    data: ctx.data,
    logs: ctx.logs,
  };
}

async function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const [command = 'start', ...rest] = argv.filter((a) => !a.startsWith('--'));
  if (flags.has('--help') || command === 'help') return say(USAGE);
  if (process.platform === 'win32') throw new Fail('Windows 请用「双击看首屏.cmd」或「启动 OwlAgent.cmd」。', 2);
  const ctx = await setup(command);
  // --background 是登录项和定时检查用的叫法，与 --no-open 是一回事。
  const options = { background: flags.has('--background') || flags.has('--no-open'), auto: flags.has('--auto') };
  if (flags.has('--dry-run')) { await fromDist(ctx, 'runtime', 'posix-process.js'); return say(`LAUNCH-JUDGE=${judge().state}`); }
  await checkInstall(ctx, command, rest);
  if (['start', 'stop', 'restart', 'open', 'run'].includes(command)) {
    const code = await settle(ctx, argv, options.auto);
    if (code !== null) { process.exitCode = code; return undefined; }
  }
  // 在 restart 停掉可用的旧进程之前核对新文件。即使入口损坏，stop 仍可单独核验和收尾。
  if (['start', 'restart', 'open', 'run'].includes(command)) {
    const problem = startFileProblem({
      root: ROOT, env: process.env, packaged: ctx.layout.packaged, join: path.join, backendOnly: command === 'run',
      readText: fs.readFileSync,
      isFile: (file) => { try { const stat = fs.statSync(file); return stat.isFile() && stat.size > 0; } catch { return false; } },
    });
    if (problem) throw new Fail(problem, command === 'run' ? 78 : 3);
  }
  switch (command) {
    case 'start': return start(ctx, options);
    case 'stop': return stop(ctx);
    case 'restart': await stop(ctx, { restarting: true }); return start(ctx, options);
    case 'open': {
      if (judge().state === 'HOT') return openPage(ctx);
      return start(ctx, options);
    }
    case 'logs': fs.mkdirSync(ctx.logs, { recursive: true }); return openTarget(ctx.logs) ? undefined : say(ctx.logs);
    case 'status': {
      const s = await status(ctx);
      if (flags.has('--json')) return say(JSON.stringify(s));
      const label = { HOT: s.ready ? '正在运行' : '正在运行，还在加载', STARTING: '正在启动', COLD: s.stopping ? '正在停止，等手上的任务写完' : '没有运行' }[s.state] + (s.portOwner ? `，端口 ${s.port} 被${s.portOwner}占用` : '');
      say(`状态    ${label}`);
      if (s.state === 'HOT') say(`网址    ${s.url}`);
      if (s.outdated) say(`新版    已经装好，${s.outdatedHint}`);
      say(`开机自启 ${s.autostart.enabled === null ? `没能查到（${s.autostart.detail}）` : s.autostart.enabled ? '已开启' : '未开启'}${s.autostart.foreign ? `（另一份 OwlAgent 开着，在 ${s.autostart.foreign}）` : ''}`);
      say(`数据    ${s.data}`);
      return say(`日志    ${s.logs}`);
    }
    case 'autostart': {
      const auto = autostartFor(ctx);
      const action = rest[0] || 'status';
      if (!['on', 'off', 'status'].includes(action)) throw new Fail(USAGE, 2);
      const r = action === 'on' ? await auto.enable() : action === 'off' ? await auto.disable() : await autostartState(ctx);
      if (flags.has('--json')) say(JSON.stringify(r));
      else if (r.error) throw new Fail(r.error);
      else if (action === 'status') say(r.enabled === null ? r.detail : r.enabled ? `开机自启已开启。${r.note || ''}` : r.foreign ? `${r.detail}。` : '开机自启未开启。');
      else say(r.foreign ? r.note : `开机自启已${action === 'on' ? '开启' : '关闭'}。${r.note || ''}`);
      if (r.error) process.exitCode = 1;
      return undefined;
    }
    case 'upgrade': {
      // 停止、换程序、启动、失败换回都在那个文件里；它有自己的参数，原样交过去。
      const { main: upgrade } = await import('./posix-upgrade.mjs');
      process.exitCode = await upgrade(argv.slice(argv.indexOf('upgrade') + 1));
      return undefined;
    }
    case 'components': {
      // 组件清单、下载、校验都在安装器里；它有自己的参数，原样交过去。没写组件名就只列出来。
      const { main: components } = await import('./install-optional.mjs');
      const args = argv.slice(argv.indexOf('components') + 1);
      process.exitCode = await components(args.length && args.some((a) => a !== '--json') ? args : ['--list', ...args]);
      return undefined;
    }
    case 'run': {
      // 前台运行＝本进程就是监督器：系统服务和容器盯着的正是这个进程。
      fs.rmSync(path.join(ctx.data, 'backend.stop'), { force: true });
      // 外层的终端或服务管理程序就是看护。再起一个独立的看护进程，它收不到停止信号，会在后台把整套又拉起来。
      Object.assign(process.env, { OWLAGENT_SUP_DETACHED: '1', OWLAGENT_LAUNCHER: process.env.OWLAGENT_LAUNCHER || 'script', OWLAGENT_NO_NANNY: process.env.OWLAGENT_NO_NANNY || '1' });
      say(`OwlAgent 在前台运行 ${ctx.url}，按 Ctrl+C 停止。`);
      await import('./supervisor.mjs');
      return undefined;
    }
    default: throw new Fail(`不认识的命令：${command}\n${USAGE}`, 2);
  }
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`${err instanceof Fail ? err.message : `出错了：${err?.stack || err}`}\n`);
  process.exitCode = err instanceof Fail ? err.code : 1;
});
