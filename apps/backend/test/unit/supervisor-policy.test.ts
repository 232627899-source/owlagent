/**
 * T97 · 监督器重启策略（scripts/supervisor-policy.mjs）单测。
 * 纯函数三态 + 边界：卡死立刻拉起 / 配置错 78 停手 / 其余按既有退避一字不改。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
// @ts-expect-error 监督器是随包自带的纯 .mjs（无类型声明，刻意零依赖）
import { decideRespawn, holdBlocks, layoutEnv, lockVerdict, posixPath, startFileProblem, windowsLoopbackPorts } from '../../../../scripts/supervisor-policy.mjs';

test('有首页但缺少首屏脚本或样式时也要明确提示，纯后端不用网页', () => {
  const join = path.posix.join;
  const root = '/中文 程序';
  const frontend = '/自定义 网页';
  const files = new Map([
    [join(root, 'apps/backend/dist/index.js'), "import {createMinimalApp} from './server/bootstrap.js'; import {ProcessGuard} from './runtime/process-guard.js';"],
    [join(root, 'apps/backend/dist/runtime/process-guard.js'), "import {tryInstanceLock} from '../../../../scripts/instance-lock.mjs';"],
    [join(root, 'scripts/supervisor.mjs'), "import {tryInstanceLock} from './instance-lock.mjs'; import {exitLabel} from './supervisor-forensics.mjs';"],
    [join(root, 'scripts/instance-lock.mjs'), 'export const tryInstanceLock = () => {};'],
    [join(root, 'scripts/supervisor-forensics.mjs'), 'export const exitLabel = () => {};'],
    [join(root, 'apps/backend/dist/server/bootstrap.js'), "import {createRouteLoader} from './route-start.js'; await import('./business-services.js');"],
    [join(root, 'apps/backend/dist/server/route-start.js'), 'export const createRouteLoader = () => {};'],
    [join(root, 'apps/backend/dist/server/business-services.js'), 'export {};'],
    [join(frontend, 'index.html'), [
      '<!-- <script src="/assets/retired.js"></script> -->',
      '<script type="module" crossorigin src="/assets/index-f3.js"></script>',
      '<link rel="modulepreload" href="./assets/vendor.js?b=2">',
      '<link href="/assets/main.css#v1" rel="stylesheet">',
      '<link rel="icon" href="/optional.png">',
      '<script src="https://example.invalid/ignored.js"></script>',
    ].join('\n')],
    [join(frontend, 'assets/index-f3.js'), 'export {};'],
    [join(frontend, 'assets/vendor.js'), 'export {};'],
    [join(frontend, 'assets/main.css'), 'body {}'],
  ]);
  const inspect = (backendOnly = false, packaged = false) => startFileProblem({
    root, join, backendOnly, packaged, env: { OWLAGENT_FRONTEND_DIST: frontend },
    isFile: (name: string) => !!files.get(name),
    readText: (name: string) => {
      if (!files.has(name)) throw new Error('missing');
      return files.get(name);
    },
  });
  assert.equal(inspect(), '');
  for (const file of [...files.keys()]) {
    const old = files.get(file)!;
    files.delete(file);
    assert.match(inspect(), /npm run build/, file);
    assert.match(inspect(false, true), /安装/, file);
    assert.equal(!!inspect(true), file.startsWith(root + '/'), file);
    files.set(file, old);
  }
  files.set(join(frontend, 'assets/index-f3.js'), '');
  assert.match(inspect(), /网页/);
});

test('Windows 关停只向目标进程独占的回环监听端口发请求，优先用配置端口', () => {
  const snapshot = [
    '  TCP  0.0.0.0:9181       0.0.0.0:0       LISTENING     42',
    '  TCP  127.0.0.1:8787     0.0.0.0:0       LISTENING     73',
    '  TCP  127.0.0.1:8788     0.0.0.0:0       LISTENING     42',
    '  TCP  192.0.2.5:9000     0.0.0.0:0       LISTENING     42',
    '  TCP  [::1]:9199         [::]:0          LISTENING     42',
    '  TCP  127.0.0.1:9191     127.0.0.1:4700  ESTABLISHED   42',
    '  TCP  0.0.0.0:9001       0.0.0.0:0       LISTENING     42',
    '  TCP  127.0.0.1:9001     0.0.0.0:0       LISTENING     73',
  ].join('\r\n');
  assert.deepEqual(windowsLoopbackPorts(snapshot, 42, 8788), [8788, 9181]);
  assert.deepEqual(windowsLoopbackPorts(snapshot, 42, 8787), [9181, 8788]);
  assert.deepEqual(windowsLoopbackPorts(snapshot, 73, 9001), [8787]);
  assert.deepEqual(windowsLoopbackPorts('', 42, 8787), []);
  assert.deepEqual(windowsLoopbackPorts(snapshot, 0, 9001), []);
});

test('T97 decideRespawn：事件循环卡死 → 归档 loop-stall、立刻拉起、绝不退避', () => {
  const d = decideRespawn({ code: 1, ran: 5, stall: true, prevBackoff: 16 });
  assert.equal(d.respawn, true);
  assert.equal(d.delaySec, 0, '卡死已经耽误了用户，绝不再退避');
  assert.equal(d.archive, true);
  assert.equal(d.archiveKind, 'loop-stall');
  assert.ok(d.note.includes('卡死'));
});

test('T97 decideRespawn：配置错 78 → 归档 fatal-config 且不再自动重拉（重启治不好）', () => {
  const d = decideRespawn({ code: 78, ran: 1 });
  assert.equal(d.respawn, false);
  assert.equal(d.archive, true);
  assert.equal(d.archiveKind, 'fatal-config');
  assert.ok(d.note.includes('配置'), '停手时必须给出人话原因，绝不悄悄停机');
});

test('T97 decideRespawn：卡死优先于配置码（真卡死时退出码不可信）', () => {
  const d = decideRespawn({ code: 78, ran: 3, stall: true });
  assert.equal(d.archiveKind, 'loop-stall');
  assert.equal(d.respawn, true);
});

test('X-02 decideRespawn：fail-fast 二连瞬崩 → 停拉留现场（重启治不好）；首发/长跑/换码都不冤枉', () => {
  // 二连的第二连：同签名连死、每次存活不足 5 秒 → 停手（9/07 两次「外部终止→0 秒即死」实证：那是系统在下线）
  const stop = decideRespawn({ code: 3221226505, ran: 1.2, prevImmediateCrash: 1 });
  assert.equal(stop.respawn, false);
  assert.equal(stop.archive, true);
  assert.equal(stop.archiveKind, 'fail-fast');
  assert.equal(stop.notify, true, '停拉是大事，必须留告警（但告警尾巴要写明停拉，不许照旧说「已自动重启」）');
  assert.ok(stop.note.includes('停止自动重拉') && stop.note.includes('手动启动'), '停手必须给人话原因与手动路');

  // 首发瞬崩（此前没有连死记录）→ 照旧拉起（退避翻倍），绝不冤枉
  const first = decideRespawn({ code: 3221226505, ran: 1.2, prevImmediateCrash: 0 });
  assert.equal(first.respawn, true);
  assert.equal(first.archiveKind, 'fail-fast');
  assert.equal(first.delaySec, 4, '首发仍按既有退避公式，一字不改');

  // 不是「瞬」崩：同签名但活了 90 秒才死 → 真崩溃不是下线，照旧拉起
  const longRun = decideRespawn({ code: 3221226505, ran: 90, prevImmediateCrash: 3 });
  assert.equal(longRun.respawn, true);
  assert.equal(longRun.delaySec, 2, '长跑后死立即重启（与既有口径一致）');

  // 不是这个码：秒死的 1（如端口被占）→ 既有退避路，绝不被新规则误伤（自愈能力一分不削）
  const other = decideRespawn({ code: 1, ran: 1, prevImmediateCrash: 5 });
  assert.equal(other.respawn, true);
});

test('T97 decideRespawn：其余退出码的退避公式一字不改（归档口径 T11 起收紧，见下一例）', () => {
  // 短命快崩（fail-fast 3221226505）：归档 + 退避翻倍
  const a = decideRespawn({ code: 3221226505, ran: 5, prevBackoff: 2 });
  assert.equal(a.archive, true);
  assert.equal(a.archiveKind, 'fail-fast', 'T11 起 fail-fast 单独成档（原为 abnormal-exit）');
  assert.equal(a.delaySec, 4);
  // 长跑后正常退出：不归档、立即重启
  const b = decideRespawn({ code: 0, ran: 120, prevBackoff: 16 });
  assert.equal(b.archive, false);
  assert.equal(b.archiveKind, null);
  assert.equal(b.delaySec, 2);
  // 来路不明的 1：T11 起也归档（原判据 code !== 0 && code !== 1 会把它漏掉）；短命时退避封顶 30
  const c = decideRespawn({ code: 1, ran: 5, prevBackoff: 16 });
  assert.equal(c.archive, true, 'T11 起 1 也归档——「每次 exit≠0 都有取证目录」不许有例外');
  assert.equal(c.delaySec, 30, '退避上限 30 秒');
  // 被信号杀掉（code=null）：算异常、要归档
  const d = decideRespawn({ code: null, ran: 5, prevBackoff: 2 });
  assert.equal(d.archive, true);
  assert.equal(d.respawn, true);
});

test('T11 decideRespawn：退出码分档与「取证留、告警不发」的口径', () => {
  // 致命异常 70：归档 fatal + 要告警
  const fatal = decideRespawn({ code: 70, ran: 3 });
  assert.equal(fatal.archive, true);
  assert.equal(fatal.archiveKind, 'fatal');
  assert.equal(fatal.notify, true);
  assert.equal(fatal.respawn, true);
  // 一键重启 71：**取证照留、告警绝不发**——用户自己按的重启，收一条「异常退出」警报就是噪声
  const restart = decideRespawn({ code: 71, ran: 300 });
  assert.equal(restart.archive, true, '一键重启也留现场：事后查得出那次重启前后发生过什么');
  assert.equal(restart.archiveKind, 'restart');
  assert.equal(restart.notify, false, '按一次重启收一条告警＝告警可信度当场崩塌');
  assert.equal(restart.delaySec, 2, '长跑后重启立刻拉起，绝不退避');
  // 干净退出：既不归档也不告警
  const clean = decideRespawn({ code: 0, ran: 120 });
  assert.equal(clean.archive, false);
  assert.equal(clean.notify, false);
  // 卡死与配置错两支都要告警（真病，必须让人知道）
  assert.equal(decideRespawn({ code: 1, ran: 5, stall: true }).notify, true);
  assert.equal(decideRespawn({ code: 78, ran: 1 }).notify, true);
  // 分档互不相同——目录名靠它区分（验收：致命/一键重启/配置错各自归档）
  const kinds = [70, 71, 78, 3221226505].map((c) => decideRespawn({ code: c, ran: 3 }).archiveKind);
  assert.deepEqual(kinds, ['fatal', 'restart', 'fatal-config', 'fail-fast']);
});


// ── 单例锁：PID 活着**不等于**持锁者还在（2026-09-07 真机事故） ──────────────────
//   那次锁里 pid=24416，而那个 PID 此刻已经是**微信**（16:25 才启动）——原来的监督器早崩了，
//   系统把 PID 回收给了别的进程。旧判据只问「这个 PID 还活着吗」，于是每次启动都判
//   「锁被活着的监督器占着」→ 交接退出 → **谁也没把后端拉起来**，产品卡在「正在启动，马上就好…」
//   那一页，而且**自己永远好不了**（每次重试都重演同一遍）。用户那次卡了两个多小时。
//   识破它的证据一直就在锁里：心跳早已停了 134 分钟。下面第一条用的就是那次的原始数据。
test('启动链 · 单例锁：PID 被系统回收给别的进程时必须接管（真机事故原始数据）', () => {
  const NOW = 1788824000000;
  const v = lockVerdict({ pid: 24416, startedAt: NOW - 9_000_000, heartbeatAt: NOW - 8_074_000 }, NOW, true, 999);
  assert.equal(v.take, true, 'PID 活着但心跳停了两个多小时——那已经不是当初那个进程了，必须接管');
  assert.match(v.why, /心跳已经停了/, '日志要说清为什么接管，不然下次排障还得从头猜');
});

test('启动链 · 单例锁：正常持有者（心跳新鲜）绝不许被抢——抢了就是两个监督器同时跑', () => {
  const NOW = 1788824000000;
  assert.equal(lockVerdict({ pid: 100, startedAt: NOW - 60_000, heartbeatAt: NOW - 5_000 }, NOW, true, 999).take,
    false, '心跳 5 秒前＝正经在服务');
  assert.equal(lockVerdict({ pid: 100, startedAt: NOW - 600_000, heartbeatAt: NOW - 119_000 }, NOW, true, 999).take,
    false, '阈值内（119 秒）照旧让位——阈值取大不取小，宁可晚接管也不误接管');
  assert.equal(lockVerdict({ pid: 100, startedAt: NOW - 600_000, heartbeatAt: NOW - 121_000 }, NOW, true, 999).take,
    true, '越过 120 秒（连丢 12 拍）就认定它已经不在服务');
});

test('启动链 · 单例锁：其余几种情形各归其位（坏锁/自己的锁/PID 真不在/老格式）', () => {
  const NOW = 1788824000000;
  assert.equal(lockVerdict(null, NOW, true, 999).take, true, '锁内容坏了 → 接管（总不能因为读不懂就永远起不来）');
  assert.equal(lockVerdict({ pid: 999, heartbeatAt: NOW - 1000 }, NOW, true, 999).take, true, '锁本来就是自己的');
  assert.equal(lockVerdict({ pid: 100, heartbeatAt: NOW - 1000 }, NOW, false, 999).take, true, 'PID 真的不在');
  // 老格式（只有 startedAt 没有 heartbeatAt）：拿 startedAt 顶着用，别一刀切当陈旧
  assert.equal(lockVerdict({ pid: 100, startedAt: NOW - 3000 }, NOW, true, 999).take, false, '老格式且刚起 → 让位');
  assert.equal(lockVerdict({ pid: 100, startedAt: NOW - 9_000_000 }, NOW, true, 999).take, true, '老格式且很旧 → 接管');
});

test('macOS / Linux：原生层崩溃按信号认，二连瞬崩停拉；被强制结束、正常信号退出不算', () => {
  for (const signal of ['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL', 'SIGTRAP']) {
    assert.equal(decideRespawn({ code: null, signal, ran: 1, prevImmediateCrash: 0 }).respawn, true, `${signal} 首次照常拉起`);
    const again = decideRespawn({ code: null, signal, ran: 1, prevImmediateCrash: 1 });
    assert.deepEqual([again.respawn, again.archiveKind], [false, 'fail-fast'], signal);
    assert.equal(decideRespawn({ code: null, signal, ran: 90, prevImmediateCrash: 3 }).respawn, true, '跑了很久才崩的不停拉');
  }
  const killed = decideRespawn({ code: null, signal: 'SIGKILL', ran: 1, prevImmediateCrash: 5 });
  assert.deepEqual([killed.respawn, killed.archiveKind], [true, 'abnormal-exit'], '内存不足被系统结束：留证、照常拉起');
});

test('停拉记号：只拦自动拉起，用户主动启动和重启过电脑都放行', () => {
  const hold = { kind: 'fatal-config', code: 78, at: 1_000_000 };
  assert.equal(holdBlocks(hold, 'nanny', 900_000), true);
  assert.equal(holdBlocks(hold, 'task', 900_000), true);
  for (const who of ['', 'script', 'backend', undefined]) assert.equal(holdBlocks(hold, who, 900_000), false, `${who} 是用户主动启动`);
  assert.equal(holdBlocks(hold, 'task', 1_100_000), false, '记号是上次开机留下的');
  assert.equal(holdBlocks(null, 'task', 0), false);
  assert.equal(holdBlocks({}, 'task', 0), false);
});

test('停拉记号：连崩的过半小时放行一次，配置错的不过期（快速启动的 Windows 关机再开机，开机计时不清零）', () => {
  const at = 1_000_000_000_000;
  const boot = at - 3 * 86_400_000; // 三天前开的机：中间关过机，但计时没有清零
  const minutes = (n: number): number => at + n * 60_000;
  const crash = { kind: 'fail-fast', code: 3221226505, at };
  for (const who of ['task', 'nanny']) {
    assert.equal(holdBlocks(crash, who, boot, minutes(29)), true, '刚连崩过，先别拉');
    assert.equal(holdBlocks(crash, who, boot, minutes(31)), false, '无人值守的机器不能就此一直停着');
  }
  assert.equal(holdBlocks(crash, 'task', boot, minutes(-5)), false, '系统时间往回调过，年龄算不出来：放行');
  assert.equal(holdBlocks({ kind: 'fatal-config', code: 78, at }, 'task', boot, minutes(60 * 24 * 7)), true, '不改配置就好不了');
});

test('监督器锁：心跳停在本次开机之前，进程号活着也接管（号码早已换了主人）', () => {
  const now = 10_000_000;
  const prev = { pid: 4321, heartbeatAt: now - 60_000 };
  assert.equal(lockVerdict(prev, now, true, 1, now - 30_000).take, true);
  assert.equal(lockVerdict(prev, now, true, 1, now - 3_600_000).take, false, '本次开机内的新鲜心跳照旧让位');
  assert.equal(lockVerdict(prev, now, true, 1, now - 58_000).take, false, '开机时刻是换算值，差几秒不许误判');
  assert.equal(lockVerdict(prev, now, true, 1).take, false, '不知道开机时刻时口径不变');
});

test('安装布局：四种形态各自认对数据根和随包运行时；用户设过的变量一个不动', () => {
  const at = (platform: string, root: string, files: string[], env: Record<string, string> = {}, home = '/home/u') => {
    const p = platform === 'win32' ? path.win32 : path.posix;
    return layoutEnv({ root, home, platform, env, exists: (f: string) => files.includes(f), join: p.join, dirname: p.dirname, basename: p.basename });
  };
  const linux = at('linux', '/opt/OwlAgent/app', ['/opt/OwlAgent/runtime/node/bin/node', '/opt/OwlAgent/runtime/python/bin/python3', '/opt/OwlAgent/app/apps/frontend/dist']);
  assert.deepEqual(linux.env, {
    OWLAGENT_APP_DATA: '/opt/OwlAgent/data/app', OWLAGENT_HOME: '/opt/OwlAgent/app', OWLAGENT_AGENT_DATA: '/opt/OwlAgent/data/agent',
    OWLAGENT_PYTHON: '/opt/OwlAgent/runtime/python/bin/python3', OWLAGENT_FRONTEND_DIST: '/opt/OwlAgent/app/apps/frontend/dist',
  });
  const res = '/Applications/OwlAgent.app/Contents/Resources';
  const mac = at('darwin', `${res}/app`, [`${res}/runtime/node/bin/node`], {}, '/Users/u');
  assert.equal(mac.bundled, true);
  assert.equal(mac.env.OWLAGENT_APP_DATA, '/Users/u/.owlagent/app', '应用程序包更新时整个换掉，数据绝不能放在里面');
  const win = at('win32', 'D:\\OwlAgent\\app', ['D:\\OwlAgent\\runtime\\node\\node.exe', 'D:\\OwlAgent\\runtime\\python\\python.exe'], {}, 'C:\\Users\\u');
  assert.equal(win.env.OWLAGENT_APP_DATA, 'D:\\OwlAgent\\data\\app');
  assert.equal(win.env.OWLAGENT_PYTHON, 'D:\\OwlAgent\\runtime\\python\\python.exe');
  const repo = at('win32', 'D:\\src\\owlagent', [], {}, 'C:\\Users\\u');
  assert.deepEqual([repo.packaged, repo.env], [false, { OWLAGENT_APP_DATA: 'C:\\Users\\u\\.owlagent\\app' }], '仓库布局与原来的缺省值逐字相同');
  const portable = at('win32', 'D:\\src\\owlagent', ['D:\\src\\owlagent\\portable.flag'], {}, 'C:\\Users\\u');
  assert.deepEqual(portable.env, { OWLAGENT_APP_DATA: 'D:\\src\\owlagent\\data\\app', OWLAGENT_AGENT_DATA: 'D:\\src\\owlagent\\data\\agent' }, '便携模式的数据跟着程序走');
  const chosen = at('linux', '/opt/OwlAgent/app', ['/opt/OwlAgent/runtime/node/bin/node'], { OWLAGENT_APP_DATA: '/srv/owl', OWLAGENT_PYTHON: '/usr/bin/python3' });
  assert.equal(chosen.env.OWLAGENT_APP_DATA, undefined);
  assert.equal(chosen.env.OWLAGENT_PYTHON, undefined);
});

test('PATH 补全：只在末尾补存在且没列过的目录，用户原有顺序不变；Windows 原样返回', () => {
  const exists = (dir: string) => ['/opt/homebrew/bin', '/usr/bin', '/bin', '/Users/u/.local/bin'].includes(dir);
  assert.equal(posixPath({ current: '/my/tools:/usr/bin', home: '/Users/u', platform: 'darwin', exists }), '/my/tools:/usr/bin:/opt/homebrew/bin:/bin:/Users/u/.local/bin');
  assert.equal(posixPath({ current: '', home: '', platform: 'linux', exists }), '/usr/bin:/bin');
  assert.equal(posixPath({ current: 'C:\\x;D:\\y', home: '', platform: 'win32', exists }), 'C:\\x;D:\\y');
});
