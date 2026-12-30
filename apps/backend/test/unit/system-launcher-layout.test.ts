/**
 * 打包审查（2026-09-10）第 3 / 11 / 14 / 20 条 · 启动器布局的**行为**断言
 * （真造安装目录、真跑判定 / 路由 / 写出来的启动项，不读源码）。
 *
 *   ③⑭ 开机自启：桌面包的监督器把后端 cwd 定在 <安装根>\app，后端原先靠 cwd 判「是不是安装包」→ 永远判成开发版，
 *       写出指向 <安装根>\app\run-backend-hidden.vbs（不存在）的启动项，设置页却显示「已开」；
 *       开发 / 回落分支还不带 OWLAGENT_PYTHON，同事电脑没装 Python 时引擎整片挂掉。
 *   ⑪⑳ 一键重启：只认桌面启动器名，云端包（云服务器版 / HTTPS 域名版启动器）点「一键重启后端生效」永远 500。
 *
 * 本文件**不读任何产物文件的内容**：启动项全文取自 startupCmdFor 的返回值（路由写盘调的就是它），
 * 路由那一层看状态码 / 回执 / 文件在不在；Windows 上再**真跑一次路由写出来的启动项**，
 * 看它唤起的启动器（夹具）有没有真的在安装根里跑起来、跑完窗口关没关。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';
import {
  __setSchtasksExecForTest,
  createSystemRouter,
  findPackagedLauncher,
  findRestartLaunchers,
  foreignStartupHome,
  isLegacyStartupItem,
  launcherSearchRoots,
  mentionsVbsGuard,
  needsSupervisor,
  refreshedStartupItem,
  startupCmdFor,
  type PosixAutostart,
} from '../../src/chat/system-routes.js';
import { SERVER_MARK } from '../../src/runtime/install-guard.js';
import { autostartTaskState, registerAutostartProbe } from '../../src/runtime/autostart-probe.js';
import { readSupervisorLock } from '../../src/runtime/process-guard.js';
import { registerShutdownHandler } from '../../src/core/runtime-scope.js';
import { mockRes, runRouteChain } from '../regression-helpers.js';

const WIN = process.platform === 'win32';
const ADMIN = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };

// 文件名照打包脚本真实写出的名字（_build-package.ps1 / _build-cloud-package.ps1），不从被测模块里取——
// 从被测模块取名字，名单漏了一支测试也跟着漏，那就是自己证自己。
const DESKTOP_LAUNCHER = '启动 OwlAgent.cmd';
const CLOUD_LAUNCHER = '启动 OwlAgent-云服务器版.cmd';
const HTTPS_LAUNCHER = '启动 OwlAgent-HTTPS域名版.cmd';
const PKG_STOP = '停止 OwlAgent.cmd';

/**
 * 夹具启动器（纯 ASCII、以 `exit /b 0` 收尾——与仓库那份单一模板启动器同一种收尾）：
 * 跑起来就在自己所在目录（安装根）落 launched.flag；再看自己是跑在 `cmd /K` 下（`exit /b` 之后窗口不关）
 * 还是 `cmd /c` 下（跑完即关），各落一个旗标。只看文件在不在，不读内容。
 * 认出是 /K 时，旗标落完就自己 `exit` 把那个窗口关掉——用例照样红，但回退时不在桌面上留窗口。
 */
const FAKE_LAUNCHER = [
  '@echo off',
  'type nul > "%~dp0launched.flag"',
  'echo %CMDCMDLINE% | findstr /I /C:" /K " >nul',
  'if errorlevel 1 (type nul > "%~dp0closed-after-run.flag") else (type nul > "%~dp0window-left-open.flag" & exit)',
  'exit /b 0',
  '',
].join('\r\n');

/** 临时根：带中文与空格（同事的安装路径就常长这样）。 */
function tmpBase(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-自启 '));
}

function touch(p: string, body = ''): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

/** 照打包脚本的真实布局造一个桌面安装包：启动器 / 停止脚本 / vbs 在安装根，程序在 app\，随包运行时在 runtime\。 */
function makeDesktopPackage(base: string): { root: string; app: string; launcher: string } {
  const root = path.join(base, 'OwlAgent 安装根');
  const app = path.join(root, 'app');
  touch(path.join(root, 'runtime', 'node', 'node.exe'));
  touch(path.join(root, 'runtime', 'python', 'python.exe'));
  touch(path.join(root, DESKTOP_LAUNCHER), FAKE_LAUNCHER);
  touch(path.join(root, PKG_STOP), '@echo off\r\n');
  touch(path.join(root, 'run-backend-hidden.vbs'), "' fixture\r\n");
  touch(path.join(app, 'scripts', 'supervisor.mjs'), '// fixture\n');
  fs.mkdirSync(path.join(app, 'apps', 'backend', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'app'), { recursive: true });
  return { root, app, launcher: path.join(root, DESKTOP_LAUNCHER) };
}

/** 云端安装包：安装根里有停止脚本 + 给定的几支启动器 + 随包运行时，程序在 app\。 */
function makeCloudPackage(base: string, launchers: string[]): { root: string; app: string } {
  const root = path.join(base, 'OwlAgent 云端');
  const app = path.join(root, 'app');
  touch(path.join(root, 'runtime', 'node', 'node.exe'));
  touch(path.join(root, 'runtime', 'python', 'python.exe'));
  touch(path.join(root, PKG_STOP), '@echo off\r\n');
  for (const n of launchers) touch(path.join(root, n), '@echo off\r\n');
  fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'app'), { recursive: true });
  return { root, app };
}

/** 把一组环境变量与 cwd 换成夹具的（值为 undefined＝删掉这个变量），返回还原函数。 */
function sandbox(vars: Record<string, string | undefined>, cwd?: string): () => void {
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const oldCwd = process.cwd();
  if (cwd) process.chdir(cwd);
  return () => {
    process.chdir(oldCwd);
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** 摆一把活着的监督器锁：路由看到看护在，就不会真去起一个监督器（测试里起了没人收）。 */
function liveSupervisorLock(appData: string): void {
  fs.mkdirSync(appData, { recursive: true });
  fs.writeFileSync(path.join(appData, 'supervisor.lock'), JSON.stringify({ pid: process.pid, heartbeatAt: Date.now(), launcher: 'test' }));
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cond();
}

const rmTree = (p: string): void => fs.rmSync(p, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

/** 从包分支的启动项里取出「被唤起的那支启动器」的路径；没有这一行返回 null。 */
function launchedTarget(content: string): string | null {
  const m = /^start "" \/min cmd \/d \/c call "(.+)"$/m.exec(content);
  return m ? m[1] : null;
}

/** 本机控制台代码页（取不到返回空串）。启动项按 GBK 写、面向中文 Windows（936）。 */
function consoleCodePage(): string {
  const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'chcp'], { encoding: 'latin1', windowsHide: true, timeout: 10_000 });
  const m = /(\d{3,5})/.exec(String(r.stdout || ''));
  return m ? m[1] : '';
}

/** 脚本外壳规矩（scripts/script-shell-gate.mjs 文件头）对「生成的启动项」逐条真验。 */
function assertShellRules(content: string, label: string): void {
  assert.ok(content.endsWith('\r\n') && !/\r(?!\n)|(?<!\r)\n/.test(content), `${label}：只许 CRLF 行尾`);
  assert.ok(!/(^|[\s&(])chcp(\s|$)/im.test(content), `${label}：不许切码页`);
  assert.ok(!/^[ \t]*:[A-Za-z_]/m.test(content), `${label}：不许有标签`);
  assert.ok(!/(^|[\s&(])goto(\s|$)/im.test(content), `${label}：不许有跳转`);
  // 路径里的中文躲不掉（启动器文件名就是中文），路径全在引号里；引号以外必须纯 ASCII（注释也是）
  const outsideQuotes = content.replace(/"[^"\r\n]*"/g, '');
  assert.ok(/^[\t\r\n\x20-\x7e]*$/.test(outsideQuotes), `${label}：引号以外必须纯 ASCII，实得：\n${outsideQuotes}`);
  const gbk = iconv.encode(content, 'gbk');
  assert.ok(!(gbk[0] === 0xef && gbk[1] === 0xbb && gbk[2] === 0xbf), `${label}：不许带 BOM`);
  assert.equal(iconv.decode(gbk, 'gbk'), content, `${label}：按 GBK 写盘必须一字不丢`);
}

test('③⑭ 桌面包：监督器把 cwd 定在 <安装根>\\app 时，自启项仍唤起安装根里真实存在的启动器', () => {
  const base = tmpBase();
  const pkg = makeDesktopPackage(base);
  const restore = sandbox({ OWLAGENT_HOME: pkg.app }, pkg.app);
  try {
    assert.equal(findPackagedLauncher(), pkg.launcher, '必须认出程序根上一层（安装根）里的桌面启动器');
    const content = startupCmdFor(path.join(pkg.app, 'scripts', 'supervisor.mjs'));
    const target = launchedTarget(content);
    assert.equal(target, pkg.launcher, `启动项唤起的必须是安装根的启动器，实得：\n${content}`);
    assert.ok(target !== null && fs.existsSync(target), '启动项指向的启动器必须真实存在');
    assert.ok(!content.includes('run-backend-hidden.vbs'),
      '安装包布局下不许再落进开发分支（那一支写的是 <安装根>\\app\\run-backend-hidden.vbs，包里没有这个文件）');
    const lines = content.split('\r\n');
    const stopAt = lines.indexOf(`if exist "${path.join(pkg.root, 'data', 'app', 'backend.stop')}" exit /b 0`);
    assert.ok(stopAt > 0 && stopAt < lines.findIndex((l) => l.startsWith('start ')), `点过「停止」的要在叫起启动器之前就退出：\n${content}`);
    assertShellRules(content, '包分支启动项');
  } finally {
    restore();
    rmTree(base);
  }
});

test('自启路径含百分号和感叹号时，能认清安装归属，只替换自己的原版旧脚本', () => {
  const base = tmpBase();
  const pkg = makeDesktopPackage(path.join(base, '测试 [目录] %OWL_TEST_ALIAS% !extra! %%'));
  const other = makeDesktopPackage(path.join(base, '另一个 %OWL_TEST_ALIAS%'));
  const restore = sandbox({ OWLAGENT_HOME: pkg.app }, pkg.app);
  const sup = path.join(pkg.app, 'scripts', 'supervisor.mjs');
  const refresh = (text: string): string | null => refreshedStartupItem(text, sup, path.join(pkg.root, 'data', 'app'), base);
  // 上个版本实际写入登录目录的文本，包含旧版已有的停止标记检查。
  const prior = (dir: string): string => [
    '@echo off',
    'rem OwlAgent logon autostart (turned on in Settings): wake the launcher in the install root.',
    'rem The launcher sets up the bundled runtime itself and decides hot / starting / cold start.',
    'rem Stop was pressed - stay stopped until the user starts OwlAgent again.',
    `if exist "${path.join(dir, 'data', 'app', 'backend.stop')}" exit /b 0`,
    `start "" /min cmd /d /c call "${path.join(dir, DESKTOP_LAUNCHER)}"`,
    '',
  ].join('\r\n');
  try {
    const text = startupCmdFor(sup);
    assertShellRules(text, '含特殊字符的登录启动项');
    assert.notEqual(text, prior(pkg.root));
    assert.equal(refresh(prior(pkg.root)), text, '旧版第一次升级应修正路径');
    assert.equal(refresh(text), null, '重复启动不再重写');
    assert.equal(refresh(prior(other.root)), null, '不改另一份安装的脚本');
    assert.equal(refresh(prior(pkg.root) + 'rem manually edited\r\n'), null, '保留手动修改');
    assert.equal(foreignStartupHome(text, [pkg.root]), '');
    assert.equal(foreignStartupHome(text, [other.root]), pkg.root);
  } finally {
    restore();
    rmTree(base);
  }
});

test('自启目录含变量名时只启动目标安装，有停止标记时两个都不启动', {
  skip: !WIN || consoleCodePage() !== '936',
}, () => {
  const base = tmpBase();
  try {
    for (const folder of ['%OWL_TEST_ALIAS%', '!OWL_TEST_ALIAS!', '[安装] & (x) %OWL_TEST_ALIAS% !OWL_TEST_ALIAS!']) {
      const home = path.join(base, String(folder.length) + (folder.startsWith('%') ? 'a' : 'b'));
      const pkg = makeDesktopPackage(path.join(home, folder));
      const other = makeDesktopPackage(path.join(home, folder.replace(/[%!]OWL_TEST_ALIAS[%!]/g, 'sibling')));
      for (const install of [pkg, other]) {
        touch(install.launcher, '@echo off\r\nsetlocal DisableDelayedExpansion\r\ntype nul > "%~dp0ran.flag"\r\nexit /b 0\r\n');
      }
      const restore = sandbox({ OWLAGENT_HOME: pkg.app }, pkg.app);
      try {
        assert.equal(findPackagedLauncher(), pkg.launcher);
        const item = startupCmdFor(path.join(pkg.app, 'scripts', 'supervisor.mjs'));
        assert.ok(!/supervisor\.mjs/i.test(item) && item.includes('start "" /min cmd '));
        // 仍然由 start 拉起实际子命令，测试时在同一个隐藏控制台里等它跑完。
        fs.writeFileSync(path.join(home, 'login.cmd'), iconv.encode(item.replace('start "" /min cmd ', 'start "" /b /wait cmd '), 'gbk'));
        const flag = path.join(pkg.root, 'data', 'app', 'backend.stop');
        for (const mode of ['/v:off', '/v:on']) {
          for (const stopped of [false, true]) {
            if (stopped) touch(flag, 'held');
            else fs.rmSync(flag, { force: true });
            const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', mode, '/c', 'login.cmd'], {
              cwd: home, windowsHide: true, timeout: 15_000, encoding: 'latin1',
              env: { ...process.env, OWL_TEST_ALIAS: 'sibling', OWLAGENT_LOGIN_CMD: '%OWL_TEST_ALIAS%' },
            });
            assert.equal(r.status, 0, r.stderr);
            assert.equal(fs.existsSync(path.join(other.root, 'ran.flag')), false, '不能启动名字碰巧相同的相邻副本');
            const ran = path.join(pkg.root, 'ran.flag');
            assert.equal(fs.existsSync(ran), !stopped);
            assert.equal(fs.existsSync(flag), stopped);
            fs.rmSync(ran, { force: true });
          }
        }
      } finally {
        restore();
      }
    }
  } finally {
    rmTree(base);
  }
});


test('③⑭ 桌面包：OWLAGENT_HOME 没设（程序根按模块位置反推）时，cwd 的上一层照样认得出安装根', () => {
  const base = tmpBase();
  const pkg = makeDesktopPackage(base);
  const restore = sandbox({ OWLAGENT_HOME: undefined }, pkg.app);
  try {
    assert.ok(launcherSearchRoots().includes(path.resolve(pkg.root)), '候选目录里必须有 cwd 的上一层');
    assert.equal(findPackagedLauncher(), pkg.launcher);
    assert.equal(launchedTarget(startupCmdFor(path.join(pkg.app, 'scripts', 'supervisor.mjs'))), pkg.launcher);
  } finally {
    restore();
    rmTree(base);
  }
});

test('⑪⑳ 云端包（IP 直连 + HTTPS 两支启动器都在，cwd＝安装根）：一键重启认得出；开机自启照旧挑 IP 直连版', () => {
  const base = tmpBase();
  const pkg = makeCloudPackage(base, [CLOUD_LAUNCHER, HTTPS_LAUNCHER]);
  const restore = sandbox({ OWLAGENT_HOME: pkg.app }, pkg.root);
  try {
    assert.deepEqual(findRestartLaunchers(), { dir: path.resolve(pkg.root), stop: PKG_STOP, start: CLOUD_LAUNCHER });
    assert.equal(findPackagedLauncher(), path.join(pkg.root, CLOUD_LAUNCHER), '两支都在时挑 IP 直连版（与改动前一致）');
  } finally {
    restore();
    rmTree(base);
  }
});

test('⑪⑳ 云端包只有 HTTPS 域名版启动器：一键重启与开机自启都认得出它', () => {
  const base = tmpBase();
  const pkg = makeCloudPackage(base, [HTTPS_LAUNCHER]);
  const restore = sandbox({ OWLAGENT_HOME: pkg.app }, pkg.root);
  try {
    assert.deepEqual(findRestartLaunchers(), { dir: path.resolve(pkg.root), stop: PKG_STOP, start: HTTPS_LAUNCHER });
    assert.equal(findPackagedLauncher(), path.join(pkg.root, HTTPS_LAUNCHER));
  } finally {
    restore();
    rmTree(base);
  }
});

test('判定不放宽：没有 runtime\\node 不算安装根；启动器不成对不算能一键重启；开发版启动器永远不算包启动器', () => {
  const base = tmpBase();
  try {
    touch(path.join(base, DESKTOP_LAUNCHER));
    assert.equal(findRestartLaunchers([base]), null, '只有启动器、没有停止脚本：不成对');
    assert.equal(findPackagedLauncher([base]), null, '没有随包 node：不算安装根');
    touch(path.join(base, PKG_STOP));
    assert.deepEqual(findRestartLaunchers([base]), { dir: base, stop: PKG_STOP, start: DESKTOP_LAUNCHER });
    assert.equal(findPackagedLauncher([base]), null, '有了停止脚本也还是没有随包 node：不算安装根');
    fs.mkdirSync(path.join(base, 'runtime', 'node'), { recursive: true });
    assert.equal(findPackagedLauncher([base]), path.join(base, DESKTOP_LAUNCHER));

    const repo = path.join(base, 'repo');
    touch(path.join(repo, '停止.cmd'));
    touch(path.join(repo, '双击看首屏.cmd'));
    fs.mkdirSync(path.join(repo, 'runtime', 'node'), { recursive: true });
    assert.deepEqual(findRestartLaunchers([repo]), { dir: repo, stop: '停止.cmd', start: '双击看首屏.cmd' }, '仓库版一键重启照旧认得出');
    assert.equal(findPackagedLauncher([repo]), null, '仓库版启动器即便旁边有 runtime\\node 也不算包启动器');
    assert.equal(findRestartLaunchers([path.join(base, '空目录')]), null);
  } finally {
    rmTree(base);
  }
});

test('③⑭ 开发 / 回落分支：当前实例带着的 OWLAGENT_HOME / OWLAGENT_PYTHON / OWLAGENT_FRONTEND_DIST 在拉起监督器之前设好；没带的一个不编', () => {
  const base = tmpBase();
  const home = path.join(base, '开发 仓库');
  const sup = path.join(home, 'scripts', 'supervisor.mjs');
  const py = path.join(base, '随包 运行时', 'python.exe');
  const dist = path.join(home, 'apps', 'frontend', 'dist');
  const appData = path.join(base, '数据', 'app');
  const agentData = path.join(base, '数据', 'agent');
  touch(sup, '// fixture\n');
  touch(py);
  fs.mkdirSync(dist, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  const common = { OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData, OWLAGENT_PORT: '18787' };
  try {
    const restore = sandbox({ ...common, OWLAGENT_HOME: home, OWLAGENT_PYTHON: py, OWLAGENT_FRONTEND_DIST: dist }, home);
    try {
      assert.equal(findPackagedLauncher(), null, '夹具里没有 runtime\\node：必须走开发分支');
      const content = startupCmdFor(sup);
      const lines = content.split('\r\n');
      const launchAt = lines.findIndex((l) => l.startsWith(`if exist "${sup}" (start "" /min "`));
      assert.ok(launchAt > 0, `必须有拉起监督器那一行：\n${content}`);
      for (const [k, v] of [['OWLAGENT_HOME', home], ['OWLAGENT_PYTHON', py], ['OWLAGENT_FRONTEND_DIST', dist]] as const) {
        const at = lines.indexOf(`set "${k}=${v}"`);
        assert.ok(at > 0 && at < launchAt, `${k} 必须在拉起监督器之前设好（实得第 ${at} 行、拉起在第 ${launchAt} 行）：\n${content}`);
      }
      // 既有的两道闸原样在、且都在拉起之前：点过「停止」绝不复活；端口已有人在听不重复拉起
      const stopAt = lines.indexOf('if exist "%APP%\\backend.stop" exit /b 0');
      const listenAt = lines.findIndex((l) => l.startsWith('netstat -ano | findstr ":18787" | findstr "LISTENING"'));
      assert.ok(stopAt > 0 && stopAt < launchAt, '「有意停止」旗标闸必须在拉起之前');
      assert.ok(listenAt > 0 && listenAt < launchAt, '端口占用闸必须在拉起之前、且跟当前实例的端口走');
      assert.ok(lines.includes(`set "APP=${appData}"`) && lines.includes(`set "OWLAGENT_AGENT_DATA=${agentData}"`));
      assertShellRules(content, '开发分支启动项');
    } finally {
      restore();
    }
    const restore2 = sandbox({ ...common, OWLAGENT_HOME: undefined, OWLAGENT_PYTHON: undefined, OWLAGENT_FRONTEND_DIST: undefined }, home);
    try {
      const content = startupCmdFor(sup);
      for (const k of ['OWLAGENT_HOME', 'OWLAGENT_PYTHON', 'OWLAGENT_FRONTEND_DIST']) {
        assert.ok(!content.includes(`set "${k}=`), `当前实例没带 ${k} 时不许编一个值写进去：\n${content}`);
      }
    } finally {
      restore2();
    }
  } finally {
    rmTree(base);
  }
});

test('③⑭ 路由真跑（Windows）：包布局下 PUT /system/autostart 落盘的启动项，真跑一次能把安装根的启动器唤起来、跑完窗口即关', { skip: !WIN }, async (t) => {
  const base = tmpBase();
  const pkg = makeDesktopPackage(base);
  const startupDir = path.join(base, 'startup');
  const restore = sandbox({
    OWLAGENT_HOME: pkg.app,
    OWLAGENT_APP_DATA: path.join(pkg.root, 'data', 'app'),
    OWLAGENT_STARTUP_DIR: startupDir, // 改道：绝不写进真机的启动文件夹
    OWLAGENT_AUTOSTART_DRYRUN: '1', // 隔离验收态：绝不碰真机计划任务
    OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentWatchdogUnitTest',
  }, pkg.app);
  try {
    const router = createSystemRouter(); // 启动目录在建路由时定：必须在改道之后建
    const startupFile = path.join(startupDir, 'OwlAgent.cmd');
    const put = mockRes(ADMIN);
    runRouteChain(router, 'put', '/system/autostart', { body: { on: true } }, put);
    assert.equal(put.statusCode, 200, JSON.stringify(put.body));
    assert.equal((put.body as { on?: boolean }).on, true);
    assert.ok(fs.existsSync(startupFile), '启动项必须真落进（改道后的）启动文件夹');
    const got = mockRes(ADMIN);
    runRouteChain(router, 'get', '/system/autostart', { body: {} }, got);
    assert.equal((got.body as { on?: boolean }).on, true);

    const cp = consoleCodePage();
    await t.test('真跑写出来的启动项', {
      skip: cp === '936' ? false : `本机控制台代码页是 ${cp || '未知'}：启动项按 GBK 写、面向中文 Windows，这一段只在 936 上真跑（前面的判定与落盘照验）`,
    }, async () => {
      // 保证这条用例**永远不会在测试里拉起真的监督器**（判定一旦回退，写出来的就是开发分支，那一支会去起仓库里的
      // scripts/supervisor.mjs）：真跑之前先确认写出来的叫起的就是夹具启动器——不是就在这里红掉，根本不跑。
      const written = iconv.decode(fs.readFileSync(startupFile), 'gbk');
      assert.equal(launchedTarget(written), pkg.launcher, '写出来的必须是安装包分支，否则不许真跑启动项');
      assert.ok(!/supervisor\.mjs/i.test(written));
      // 在夹具之外的目录里跑：被 start 起来的窗口继承这个 cwd，别让它把夹具目录占住删不掉
      const logon = (): void => {
        const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${startupFile}""`], {
          cwd: os.tmpdir(), windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', timeout: 30_000,
        });
        assert.equal(r.status, 0);
      };
      const stopFlag = path.join(pkg.root, 'data', 'app', 'backend.stop');
      touch(stopFlag, 'stop');
      logon();
      assert.equal(await waitFor(() => fs.existsSync(path.join(pkg.root, 'launched.flag')), 3_000), false, '点过「停止」的，重新登录不许自己启动');
      assert.ok(fs.existsSync(stopFlag), '停止标记只有用户自己启动时才清');
      fs.rmSync(stopFlag);
      logon();
      assert.ok(await waitFor(() => fs.existsSync(path.join(pkg.root, 'launched.flag')), 15_000),
        '启动项必须真把安装根里的启动器唤起来');
      const closed = path.join(pkg.root, 'closed-after-run.flag');
      const leftOpen = path.join(pkg.root, 'window-left-open.flag');
      assert.ok(await waitFor(() => fs.existsSync(closed) || fs.existsSync(leftOpen), 10_000), '启动器必须跑到收尾');
      assert.ok(fs.existsSync(closed) && !fs.existsSync(leftOpen),
        '启动器必须跑在 cmd /c 下（跑完即关）——跑在 cmd /K 下，每次登录任务栏里都会留一个最小化的黑窗口');
    });

    const off = mockRes(ADMIN);
    runRouteChain(router, 'put', '/system/autostart', { body: { on: false } }, off);
    assert.equal((off.body as { on?: boolean }).on, false);
    assert.ok(!fs.existsSync(startupFile), '关闭后启动项必须真删掉');
  } finally {
    restore();
    rmTree(base);
  }
});

test('⑪⑳ 路由真跑：云端包（只有云服务器版 / 只有 HTTPS 域名版启动器）点「一键重启」不再 500，并真的经关停编排发起重启', async () => {
  for (const launcher of [CLOUD_LAUNCHER, HTTPS_LAUNCHER]) {
    const base = tmpBase();
    const pkg = makeCloudPackage(base, [launcher]);
    const calls: string[] = [];
    // 桩住关停编排：一键重启应答后 800ms 走 requestShutdown；没有登记的话会走保底 process.exit(71) 把测试进程带走
    registerShutdownHandler((_mode, _waitMs, reason) => { calls.push(reason); });
    liveSupervisorLock(path.join(pkg.root, 'data', 'app'));
    const restore = sandbox({ OWLAGENT_HOME: pkg.app, OWLAGENT_APP_DATA: path.join(pkg.root, 'data', 'app') }, pkg.root);
    try {
      const res = mockRes(ADMIN);
      runRouteChain(createSystemRouter(), 'post', '/system/restart-backend', { body: {} }, res);
      assert.equal(res.statusCode, 200, `${launcher}：一键重启不许 500，实得 ${JSON.stringify(res.body)}`);
      assert.equal((res.body as { ok?: boolean }).ok, true);
      assert.ok(await waitFor(() => calls.length > 0, 5_000), `${launcher}：应答之后必须真的发起重启`);
      assert.deepEqual(calls, ['restart-backend']);
    } finally {
      restore();
      await waitFor(() => calls.length > 0, 3_000); // 等那个定时器真落到桩上再撤桩（撤早了＝保底退出）
      registerShutdownHandler(null);
      rmTree(base);
    }
  }
});

test('⑪⑳ 判定不放宽：候选目录里找不到成对的停止脚本 + 启动器时照旧 500、绝不发起重启（没有看护时重启＝停机）', { skip: !WIN && 'macOS / Linux 不靠启动器文件，重启由监督器拉起' }, async () => {
  const base = tmpBase();
  const deep = path.join(base, 'a', 'b', 'c', 'd');
  fs.mkdirSync(deep, { recursive: true });
  touch(path.join(base, 'a', CLOUD_LAUNCHER)); // 只有启动器、没有停止脚本：不成对
  const calls: string[] = [];
  registerShutdownHandler((_mode, _waitMs, reason) => { calls.push(reason); });
  liveSupervisorLock(path.join(base, 'data'));
  const restore = sandbox({ OWLAGENT_HOME: deep, OWLAGENT_APP_DATA: path.join(base, 'data') }, deep);
  try {
    // 候选目录＝d、c、b、a（全在夹具里），a 里只有启动器
    assert.ok(launcherSearchRoots().every((d) => d.startsWith(path.resolve(base))), '候选目录必须全落在夹具里（不然这条反例不作数）');
    const res = mockRes(ADMIN);
    runRouteChain(createSystemRouter(), 'post', '/system/restart-backend', { body: {} }, res);
    assert.equal(res.statusCode, 500);
    await new Promise((r) => setTimeout(r, 1_200));
    assert.deepEqual(calls, [], '找不到看护就绝不发起重启');
  } finally {
    restore();
    registerShutdownHandler(null);
    rmTree(base);
  }
});

test('早期版本的 vbs 看护：只认这份安装自己的那一个，别的安装、别的脚本不算', () => {
  const roots = ['D:\\OwlAgent 安装根\\app', 'D:\\OwlAgent 安装根'];
  assert.equal(mentionsVbsGuard('"C:\\Windows\\System32\\wscript.exe" "d:\\owlagent 安装根\\RUN-BACKEND-HIDDEN.VBS"', roots), true);
  assert.equal(mentionsVbsGuard('wscript.exe "D:\\另一份\\run-backend-hidden.vbs"', roots), false);
  assert.equal(mentionsVbsGuard('wscript.exe "D:\\OwlAgent 安装根\\别的.vbs"\r\n', roots), false);
  assert.equal(mentionsVbsGuard('', roots), false);
});

test('启动文件夹里的旧式自启项才换写法：已经走监督器的、别的安装的、用着另一份数据的都不碰', () => {
  const root = 'D:\\OwlAgent';
  const home = 'C:\\Users\\u';
  const usual = 'C:\\Users\\u\\.owlagent\\app';
  const legacy = (at = root, ...sets: string[]): string => ['@echo off', ...sets, `start "" wscript.exe "${at}\\run-backend-hidden.vbs"`, ''].join('\r\n');
  const judge = (text: string, data = usual): boolean => isLegacyStartupItem(text, data, home, [root]);
  assert.equal(judge(legacy()), true);
  assert.equal(judge(legacy(root, 'set "APP=%USERPROFILE%\\.owlagent\\app"', 'set "OWLAGENT_APP_DATA=%APP%"')), true);
  assert.equal(judge(legacy(root, 'set "OWLAGENT_APP_DATA=D:\\数据\\app"'), 'd:\\数据\\APP'), true);
  assert.equal(judge(legacy(), 'C:\\Temp\\测试数据'), false, '临时数据起的实例绝不能把用户的自启改成指向临时目录');
  assert.equal(judge(legacy(root, 'set "OWLAGENT_APP_DATA=D:\\数据\\app"')), false);
  assert.equal(judge(legacy('D:\\另一份')), false);
  assert.equal(judge('if exist "D:\\OwlAgent\\scripts\\supervisor.mjs" (start x) else (start "" wscript.exe "D:\\OwlAgent\\run-backend-hidden.vbs")'), false);
});

test('自启项是谁开的：另一份还在的安装开的才算别人的；自己的、那一份已经删掉的、认不出的都不算', () => {
  const own = ['E:\\OwlAgent 新版\\app', 'E:\\OwlAgent 新版'];
  const pkg = (at: string): string => `@echo off\r\nstart "" /min cmd /d /c call "${at}\\启动 OwlAgent.cmd"\r\n`;
  const dev = (at: string): string => `if exist "${at}\\scripts\\supervisor.mjs" (start "" /min "C:\\node\\node.exe" "${at}\\scripts\\supervisor.mjs") else (start "" wscript.exe "${at}\\run-backend-hidden.vbs")`;
  const vbs = (at: string): string => `start "" wscript.exe "${at}\\run-backend-hidden.vbs"`;
  const owner = (text: string, exists = true): string => foreignStartupHome(text, own, () => exists);
  for (const item of [pkg, dev, vbs]) {
    assert.equal(owner(item('D:\\OwlAgent')), 'D:\\OwlAgent');
    assert.equal(owner(item('D:\\OwlAgent'), false), '', '那一份的文件夹已经删掉了，残留的能关能开');
    assert.equal(owner(item('e:/owlagent 新版')), '', '大小写、斜杠方向不同也是自己');
  }
  assert.equal(owner(dev('E:\\OwlAgent 新版\\app')), '', '程序根也算自己');
  assert.equal(owner(pkg('D:\\OwlAgent').replace('启动 OwlAgent.cmd', '启动 OwlAgent-云服务器版.cmd')), 'D:\\OwlAgent', '云端启动器同样认得');
  assert.equal(owner('start "" "D:\\别的程序\\run.cmd"'), '');
  assert.equal(owner(''), '');
});

test('启动时更新旧自启项：安装包的启动项没有看停止标记就补上，还是叫起原来那支启动器；别的一律不碰', () => {
  const base = tmpBase();
  const pkg = makeCloudPackage(base, [CLOUD_LAUNCHER, HTTPS_LAUNCHER]);
  const other = makeDesktopPackage(base);
  const restore = sandbox({ OWLAGENT_HOME: pkg.app }, pkg.root);
  const refresh = (text: string): string | null => refreshedStartupItem(text, path.join(pkg.app, 'scripts', 'supervisor.mjs'), path.join(pkg.root, 'data', 'app'), base);
  const item = (launcher: string): string => `@echo off\r\nstart "" /min cmd /d /c call "${launcher}"\r\n`;
  try {
    const https = path.join(pkg.root, HTTPS_LAUNCHER);
    const now = refresh(item(https));
    assert.ok(now);
    assert.equal(launchedTarget(now), https, '用的是域名版启动器，不能给换成另一种运行方式');
    assert.ok(now.includes(`if exist "${path.join(pkg.root, 'data', 'app', 'backend.stop')}" exit /b 0`));
    assertShellRules(now, '更新后的启动项');
    assert.equal(refresh(now), null, '已经是现在的写法');
    assert.equal(refresh(item(other.launcher)), null, '另一份安装的');
    assert.equal(refresh(item(path.join(pkg.root, '启动 OwlAgent-没有这支.cmd'))), null, '那支启动器已经不在了');
    assert.equal(refresh(''), null);
  } finally {
    restore();
    rmTree(base);
  }
});

test('路由（Windows 口径）：自启是另一份安装开的 → 不显示成已开启；开启时说清楚、关闭时不删；那一份删掉了就照常能开能关', async () => {
  const base = tmpBase();
  const other = makeDesktopPackage(base);
  const startupDir = path.join(base, 'startup');
  const startupFile = path.join(startupDir, 'OwlAgent.cmd');
  const dataDir = path.join(base, 'data');
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const restore = sandbox({ OWLAGENT_HOME: undefined, OWLAGENT_APP_DATA: dataDir, OWLAGENT_STARTUP_DIR: startupDir, OWLAGENT_AUTOSTART_DRYRUN: '1' });
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const theirs = iconv.encode(`@echo off\r\nstart "" /min cmd /d /c call "${other.launcher}"\r\n`, 'gbk');
  try {
    fs.mkdirSync(startupDir);
    fs.mkdirSync(dataDir);
    fs.writeFileSync(startupFile, theirs);
    fs.writeFileSync(path.join(dataDir, 'autostart-task.json'), '{}'); // 看护任务的名字也是固定的：这是那一份的
    const router = createSystemRouter();
    const call = (method: string, body: object = {}): { code: number; body: Record<string, unknown> } => {
      const res = mockRes(ADMIN);
      runRouteChain(router, method, '/system/autostart', { body }, res);
      return { code: res.statusCode, body: res.body as Record<string, unknown> };
    };
    assert.deepEqual(call('get').body, { ok: true, supported: true, on: false, task: false, foreign: other.root });
    const on = call('put', { on: true });
    assert.equal(on.code, 500);
    assert.ok(String(on.body.error).startsWith(`另一份 OwlAgent（${other.root}）已经开启了开机自启，请先在那一份里关闭`), String(on.body.error));
    const off = call('put', { on: false });
    assert.deepEqual(off.body, { ok: true, on: false, task: false, foreign: other.root, note: `开机自启是另一份 OwlAgent（${other.root}）开的，没有动它。` });
    assert.deepEqual(fs.readFileSync(startupFile), theirs, '别人的一个字节都不动');
    assert.ok(fs.existsSync(path.join(dataDir, 'autostart-task.json')), '那一份的看护任务也不许删');

    // 「重启后会不会自己回来」的提醒：回来的是那一份，不能算这一份的
    delete process.env.OWLAGENT_AUTOSTART_DRYRUN;
    __setSchtasksExecForTest((_c, _a, _o, cb) => cb(new Error('没有这个任务')));
    assert.equal(await autostartTaskState(), false);
    __setSchtasksExecForTest((_c, _a, _o, cb) => cb(null));
    assert.equal(await autostartTaskState(), null, '任务在，但说不清是谁的');
    process.env.OWLAGENT_AUTOSTART_DRYRUN = '1';

    fs.rmSync(other.launcher);
    assert.equal(call('get').body.on, true, '那一份已经删掉：残留的当自己的，关得掉');
    assert.equal(call('put', { on: false }).body.on, false);
    assert.equal(fs.existsSync(startupFile), false);
    assert.equal(call('put', { on: true }).body.on, true);
    assert.equal(call('get').body.foreign, undefined, '自己开的不能认成别人的');
  } finally {
    __setSchtasksExecForTest(null);
    registerAutostartProbe(null);
    Object.defineProperty(process, 'platform', realPlatform);
    restore();
    rmTree(base);
  }
});

test('一键重启：没有监督器在看着、又有早期版本的 vbs 看护时，不再起一个监督器跟它抢；没有 vbs 才拉起', () => {
  const base = tmpBase();
  const lockFile = path.join(base, 'supervisor.lock');
  const gone = spawnSync(process.execPath, ['-e', '']).pid; // 已经退出的进程
  try {
    const cases: [string, string | null][] = [
      ['没有锁', null],
      ['关机时监督器被直接结束，锁留在盘上', JSON.stringify({ pid: gone, heartbeatAt: Date.now() })],
      ['锁读不懂', '{写了一半'],
      ['心跳早就停了', JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() - 10 * 60_000 })],
    ];
    for (const [title, text] of cases) {
      fs.rmSync(lockFile, { force: true });
      if (text !== null) fs.writeFileSync(lockFile, text);
      const lock = readSupervisorLock(base);
      assert.equal(needsSupervisor(lock, () => true), false, `${title}：vbs 会把后端拉起来`);
      assert.equal(needsSupervisor(lock, () => false), true, `${title}：没有人看着，重启就成了停机`);
    }
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
    assert.equal(needsSupervisor(readSupervisorLock(base), () => assert.fail('监督器好好的，不必再查一次系统')), false);
  } finally {
    rmTree(base);
  }
});

test('GET /system/autostart 的回包（macOS / Linux）：没查成、另一份开的、有提醒的，三种情形分得开', { skip: WIN && 'Windows 走启动文件夹和计划任务，回包另有用例' }, async () => {
  type Status = Awaited<ReturnType<PosixAutostart['status']>>;
  const call = async (method: 'get' | 'put', auto: Partial<PosixAutostart> | Error, body: object = {}): Promise<Record<string, unknown>> => {
    const router = createSystemRouter({ posixAutostart: async () => { if (auto instanceof Error) throw auto; return auto as PosixAutostart; } });
    const res = mockRes(ADMIN);
    runRouteChain(router, method, '/system/autostart', { body }, res);
    assert.ok(await waitFor(() => res.body !== undefined, 5_000));
    return res.body as Record<string, unknown>;
  };
  const get = (s: Status): Promise<Record<string, unknown>> => call('get', { status: async () => s });
  const head = { ok: true, supported: true };

  assert.deepEqual(await get({ on: true, mechanism: 'launchd', detail: '/位置' }), { ...head, on: true, task: true, mechanism: 'launchd' });
  assert.deepEqual(await get({ on: false, mechanism: 'crontab', detail: '' }), { ...head, on: false, task: false, mechanism: 'crontab' });
  assert.deepEqual(await get({ on: null, mechanism: 'systemd', detail: '没能查询' }), { ...head, on: null, task: false, mechanism: 'systemd', taskError: '没能查询' });
  assert.ok((await get({ on: null, mechanism: 'systemd', detail: '' })).taskError, '没查成一定要说原因');
  assert.deepEqual(await get({ on: false, mechanism: 'launchd', detail: '开机自启是另一份开的', foreign: '/甲/app' }),
    { ...head, on: false, task: false, mechanism: 'launchd', foreign: '/甲/app' }, '已经查清楚了，不能带「没查成」的原因');
  assert.deepEqual(await get({ on: true, mechanism: 'systemd', detail: '/位置', note: '要等登录后才会启动' }),
    { ...head, on: true, task: true, mechanism: 'systemd', note: '要等登录后才会启动' }, '刷新页面走的是这条路，提醒要在');
  assert.deepEqual(await call('get', new Error('找不到脚本')), { ok: true, supported: false, on: null, task: false, taskError: '找不到脚本' });

  const off = await call('put', { disable: async () => ({ ok: true, mechanism: 'launchd', foreign: '/甲/app', note: '没有动它' }) }, { on: false });
  assert.deepEqual(off, { ok: true, on: false, task: false, mechanism: 'launchd', foreign: '/甲/app', note: '没有动它' });
});

test('云服务器安装：开机启动归 systemd 管，查询、设置、健康页都这么说，一次都不去碰自启脚本；没有安装标记时照旧', { skip: WIN && '云服务器安装只有 Linux 有' }, async () => {
  const base = tmpBase();
  const app = path.join(base, 'app');
  fs.mkdirSync(app);
  fs.mkdirSync(path.join(base, 'data', 'app'), { recursive: true });
  fs.symlinkSync(fileURLToPath(new URL('../../../../scripts', import.meta.url)), path.join(app, 'scripts')); // 健康页的判据在这里面
  const restore = sandbox({ OWLAGENT_HOME: app, OWLAGENT_APP_DATA: path.join(base, 'data', 'app'), OWLAGENT_AUTOSTART_DRYRUN: undefined });
  const used: string[] = [];
  const fake: PosixAutostart = {
    status: async () => { used.push('status'); return { on: false, mechanism: 'crontab', detail: '' }; },
    enable: async () => { used.push('enable'); return { ok: true, mechanism: 'crontab' }; },
    disable: async () => { used.push('disable'); return { ok: true, mechanism: 'crontab' }; },
  };
  const router = createSystemRouter({ posixAutostart: async () => fake });
  const call = async (method: string, url: string, body: object = {}): Promise<{ code: number; body: Record<string, unknown> }> => {
    const res = mockRes(ADMIN);
    runRouteChain(router, method, url, { body }, res);
    assert.ok(await waitFor(() => res.body !== undefined, 5_000));
    return { code: res.statusCode, body: res.body as Record<string, unknown> };
  };
  const health = async (): Promise<string[]> => {
    const { body } = await call('get', '/system/health');
    const row = (body.domains as { id: string; verdict: string; reading: string }[]).find((d) => d.id === 'autostart');
    assert.ok(row, JSON.stringify(body));
    return [row.verdict, row.reading];
  };
  try {
    touch(path.join(base, SERVER_MARK));
    const why = '这里装的是系统服务，开机启动由 systemd 负责';
    assert.deepEqual((await call('get', '/system/autostart')).body,
      { ok: true, supported: false, on: null, task: false, taskError: `${why}。查看状态请用：sudo owlagentctl status` });
    for (const on of [true, false]) {
      const put = await call('put', '/system/autostart', { on });
      assert.equal(put.code, 500);
      assert.ok(String(put.body.error).includes(why), String(put.body.error));
    }
    assert.deepEqual(await health(), ['unverified', why]);
    assert.deepEqual(used, [], '绝不能去改服务账号的 crontab');

    fs.rmSync(path.join(base, SERVER_MARK));
    assert.equal((await call('get', '/system/autostart')).body.on, false);
    assert.equal((await call('put', '/system/autostart', { on: true })).code, 200);
    assert.deepEqual(await health(), ['unverified', '开机自启没有开启']);
    assert.deepEqual(used, ['status', 'enable', 'status']);
  } finally {
    restore();
    rmTree(base);
  }
});
