// 一键升级 / 换回上一版：把打包脚本里的升级脚本原文取出来，在临时的假安装上真跑（试跑台见 upgrade-script.ps1）。
// 停止脚本、进程、磁盘余量是假的，换文件全是真的。Windows 上用系统自带的 PowerShell 5.1 和 robocopy；
// 别的系统装了 PowerShell 7 时也能跑：OWLAGENT_TEST_PWSH=<pwsh 的位置>。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const shell = windows ? 'powershell.exe' : process.env.OWLAGENT_TEST_PWSH || '';
const options = { skip: shell ? false : '只在 Windows 上跑，或用 OWLAGENT_TEST_PWSH 指明 PowerShell 7' };
const HARNESS = fileURLToPath(new URL('./upgrade-script.ps1', import.meta.url));

const DESKTOP = '启动 OwlAgent.cmd';
const CLOUD = '启动 OwlAgent-云服务器.cmd';
const CLOUD_OLD = '启动 OwlAgent-云服务器版.cmd';
const HTTPS = '启动 OwlAgent-HTTPS反向代理.cmd';

let base = '';
const packs: Record<string, string> = {};

type Plan = {
  holdBusyAtCopy?: number;
  holdLauncherAtCopy?: number;
  corruptBackup?: boolean;
  answers?: string[]; processes?: object[]; respawn?: object; failCopy?: number; dieAtCopy?: number; freeMB?: number; hold?: string;
};
type Options = Plan & { pack?: string; rollback?: boolean; yes?: boolean; noStop?: boolean; allowDowngrade?: boolean };

function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
/** 用系统的二进制比较器核对升级后的文件和试跑前留存的样本；不读取脚本源码。 */
function sameBytes(actual: string, expected: string): boolean {
  const compare = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'fc.exe') : 'cmp';
  const result = spawnSync(compare, [windows ? '/B' : '-s', actual, expected], {
    stdio: 'ignore', windowsHide: true, timeout: 10_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error('无法比较临时安装文件，退出码 ' + result.status);
  return result.status === 0;
}

const launcher = (version: number, port = 8787) => `@echo off\r\nrem v${version}\r\nset "OWLAGENT_PORT=${port}"\r\n`;
/** 假的停止脚本：记一笔是谁跑的，按 exit 收场；exit 为 0 时照真的那样留下停止标记。 */
const stopScript = (who: string, exit: number) => `param([switch]$Quiet, [switch]$NoFlag, [string]$ExtraPorts = '')
[IO.File]::WriteAllText((Join-Path $env:OWLAGENT_APP_DATA 'stop-${who}.log'), 'x' * [int]$env:OWLAGENT_PORT)
if(${exit} -eq 0){ [IO.File]::WriteAllText((Join-Path $env:OWLAGENT_APP_DATA 'backend.stop'), '') }
exit ${exit}
`;

/** 摆一份程序。每一版都有只属于自己的文件，共有的文件大小各不相同，混了两版一看便知。 */
function lay(dir: string, version: number, names: string[], port?: number): void {
  put(path.join(dir, 'app/apps/backend/dist/index.js'), 'x'.repeat(100 + version));
  put(path.join(dir, 'app/apps/backend/dist/build-info.json'), JSON.stringify({ commit: `v${version}`, builtAt: `2026-12-0${version}T04:00:00Z` }));
  put(path.join(dir, `app/only-v${version}.txt`), 'app');
  put(path.join(dir, 'runtime/node/node.exe'), 'x'.repeat(200 + version));
  put(path.join(dir, `runtime/only-v${version}.txt`), 'runtime');
  for (const name of names) put(path.join(dir, name), launcher(version, port));
}
function versionAt(dir: string): string {
  const size = (rel: string) => fs.statSync(path.join(dir, rel), { throwIfNoEntry: false })?.size;
  const marks = (v: number) => [size(`app/only-v${v}.txt`) !== undefined, size(`runtime/only-v${v}.txt`) !== undefined,
    size('app/apps/backend/dist/index.js') === 100 + v, size('runtime/node/node.exe') === 200 + v];
  const found = [1, 2].filter((v) => marks(v).some(Boolean));
  if (found.length === 1 && marks(found[0]).every(Boolean)) return `v${found[0]}`;
  return found.length ? '不完整' : '';
}

/** 一份用了一阵的安装，默认装着第 1 版。 */
function install(name: string, { version = 1, names = [DESKTOP], port = 1, flagged = false, helper = true, stopExit = 0 } = {}) {
  const old = path.join(base, name, '安装 目录');
  lay(old, version, names, port);
  put(path.join(old, 'data/app/对话.json'), '不能动');
  put(path.join(old, 'app/vendor/libreoffice/soffice.bin'), '用户自己装的组件');
  put(path.join(old, '_stop.ps1'), stopScript('old', stopExit));
  if (helper) put(path.join(old, 'app/scripts/verify-stop.mjs'), '');
  const flag = path.join(old, 'data/app/backend.stop');
  if (flagged) put(flag, '');
  return {
    old, flag, prev: path.join(old, '_upgrade-prev'),
    busy: path.join(old, '_upgrade-prev/upgrade-in-progress.txt'),
    mark: path.join(old, '_upgrade-prev/backup-ok.txt'),
  };
}
type Install = ReturnType<typeof install>;

function start(args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    // 从 pwsh 7 经 Node 调用系统 5.1 时，后者可能先找到 7 的 Utility 模块，连 Get-FileHash 都找不到。
    // 试跑台绕过了 .cmd，补上与双击「一键升级.cmd」相同的系统模块路径，只对该子进程生效。
    if (windows) {
      for (const k of Object.keys(childEnv)) if (k.toLowerCase() === 'psmodulepath') delete childEnv[k];
      childEnv.PSModulePath = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
    }
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HARNESS, ...args], { windowsHide: true, env: childEnv, cwd });
    let text = '';
    child.stdout.setEncoding('utf8').on('data', (part) => { text += part; });
    child.stderr.setEncoding('utf8').on('data', (part) => { text += part; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, text }));
  });
}
let runs = 0;
/** 拿试跑的升级包真跑 _verify-upgrade.ps1 里的用例。 */
async function verify(pack: string, plan: { cases: string[]; broken?: boolean }) {
  const planFile = path.join(base, `plan-${runs += 1}.json`);
  put(planFile, JSON.stringify(plan));
  return start(['-Verify', '-Dir', packs[pack], '-Primary', pack === 'cloud' ? CLOUD : DESKTOP, '-Plan', planFile, ...(pack === 'cloud' ? ['-Cloud'] : [])], {
    TEMP: base, OWLAGENT_UPGRADE_DIR: '', ...(windows ? {} : { SystemRoot: path.join(base, 'windows') }),
  });
}
async function go(s: Install, { pack = 'desktop', rollback, yes, noStop, allowDowngrade, ...plan }: Options = {}) {
  const planFile = path.join(base, `plan-${runs += 1}.json`);
  put(planFile, JSON.stringify(plan));
  const r = await start(['-Run', '-Dir', packs[pack], '-Old', s.old, '-Plan', planFile, ...(rollback ? ['-Rollback'] : [])], {
    OWLAGENT_UPGRADE_ALLOW_DOWNGRADE: allowDowngrade ? '1' : '',
    OWLAGENT_UPGRADE_YES: yes ? '1' : '', OWLAGENT_UPGRADE_NOSTOP: noStop ? '1' : '', OWLAGENT_APP_DATA: path.join(base, '别处的数据'),
    ...(windows ? {} : { SystemRoot: path.join(base, 'windows') }),
  });
  assert.equal(fs.statSync(path.join(s.old, 'data/app/对话.json')).size, Buffer.byteLength('不能动'), r.text);
  assert.ok(fs.existsSync(path.join(s.old, 'app/vendor/libreoffice/soffice.bin')), `用户自己装的组件不见了\n${r.text}`);
  return r;
}
/** 启动器是哪一版、端口是多少，例如 v2:9123。 */
const launcherAt = (text: string, name: string) => text.match(new RegExp(`^LAUNCHER ${name} rem (v\\d) set "OWLAGENT_PORT=(\\d+)"`, 'm'))?.slice(1).join(':');
const backend = (s: Install, pid = 4321) => ({
  ProcessId: pid, Name: 'node.exe', ExecutablePath: path.join(s.old, 'runtime/node/node.exe'),
  CommandLine: `"${path.join(s.old, 'runtime/node/node.exe')}" "${path.join(s.old, 'app/apps/backend/dist/index.js')}"`,
});
const supervisor = (s: Install) => ({ ...backend(s, 4000), CommandLine: `"${path.join(s.old, 'runtime/node/node.exe')}" "${path.join(s.old, 'app/scripts/supervisor.mjs')}"` });

before(async () => {
  if (!shell) return;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-win-up-')));
  if (!windows) {
    const sub = path.join(base, 'windows/System32/WindowsPowerShell/v1.0/powershell.exe');
    put(sub, `#!/bin/sh\nfor a; do shift; [ "$a" = -STA ] || set -- "$@" "$a"; done\nexec '${shell}' "$@"\n`);
    fs.chmodSync(sub, 0o755);
  }
  put(path.join(base, '停止脚本新版.ps1'), stopScript('new', 0));
  for (const [name, primary, names] of [['desktop', DESKTOP, [DESKTOP]], ['cloud', CLOUD, [CLOUD, HTTPS]]] as const) {
    const dir = path.join(base, `包-${name}`);
    packs[name] = dir;
    lay(path.join(dir, 'payload'), 2, [...names]);
    put(path.join(dir, 'payload/app/scripts/verify-stop.mjs'), '');
    put(path.join(dir, 'payload/_stop.ps1'), stopScript('new', 0));
    const r = await start(['-Prepare', '-Dir', dir, '-Primary', primary]);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /CMD 一键升级\.cmd ascii=True rollback=False/);
    assert.match(r.text, /CMD 换回上一版\.cmd ascii=True rollback=True/);
  }
});
after(() => { if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }); });

/** 逐项记录目录、文件和链接，不跟随链接。只有首次遍历时才留存文件副本。 */
function upgradeTree(dir: string, saveFile?: (file: string) => void): unknown[] {
  return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return [entry.name, 'link', fs.readlinkSync(file)];
    if (entry.isDirectory()) return [entry.name, 'directory', upgradeTree(file, saveFile)];
    saveFile?.(file);
    return [entry.name, 'file'];
  });
}

function preserveTree(watch: string) {
  // 样本放在观察目录之外。先确认目录和链接原样保留，再逐字节比较每份原件。
  const snapshots = fs.mkdtempSync(path.join(base, 'before-'));
  const copies = new Map<string, string>();
  const before = upgradeTree(watch, (file) => {
    const copy = path.join(snapshots, String(copies.size));
    fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
    copies.set(file, copy);
  });
  return () => {
    assert.deepEqual(upgradeTree(watch), before, '不能留下停止记录、标记、备份或改变目录和链接');
    for (const [file, copy] of copies) {
      assert.ok(sameBytes(file, copy), '被拦下后文件内容有变化，涉及 ' + path.relative(watch, file));
    }
  };
}

async function rejectUpgrade(dir: string, target: string, watch: string, rollback = false) {
  const plan = path.join(base, '拦截-' + (++runs) + '.json');
  put(plan, JSON.stringify({ dieAtCopy: 1 }));
  const unchanged = preserveTree(watch);
  const r = await start(['-Run', '-Dir', dir, '-Old', target, '-Plan', plan, ...(rollback ? ['-Rollback'] : [])], {
    OWLAGENT_UPGRADE_YES: '1', OWLAGENT_UPGRADE_NOSTOP: '', OWLAGENT_APP_DATA: path.join(base, '别处的数据'),
    ...(windows ? {} : { SystemRoot: path.join(base, 'windows') }),
  }, base);
  assert.equal(r.code, 2, r.text);
  assert.match(r.text, /选错了.*独立文件夹[\s\S]*未做任何改动/);
  assert.doesNotMatch(r.text, /已找到安装目录|正在备份|^ASK |^KILL /m);
  unchanged();
}

test('升级与换回均拒绝选中本包、其它升级包的程序副本及旧版备份', options, async () => {
  const here = path.join(base, '误选 (独立副本)');
  const dir = path.join(here, '当前包');
  const other = path.join(here, '另一份升级包');
  fs.cpSync(packs.desktop, dir, { recursive: true });
  fs.cpSync(packs.desktop, other, { recursive: true });
  const backup = install('误选 (独立副本)/_upgrade-prev/旧版');
  const payload = path.join(dir, 'payload');
  await rejectUpgrade(dir, dir, here);
  await rejectUpgrade(dir, payload, here);
  await rejectUpgrade(dir, path.join(other, 'payload'), here);
  await rejectUpgrade(dir, backup.old, here);
  // 从另一个工作目录传入相对路径，保留 .. 和尾分隔符。Windows 还混用大小写和正斜杠。
  const relative = path.relative(base, dir) + '/payload/../payload/';
  await rejectUpgrade(dir, windows ? relative.toUpperCase() : relative, here, true);
  await rejectUpgrade(dir, backup.old, here, true);
});

test('升级包和安装目录不能相互包含，相似前缀的相邻目录可正常升级和换回', options, async () => {
  const parent = install('父目录');
  const inside = path.join(parent.old, '解压的升级包');
  fs.cpSync(packs.desktop, inside, { recursive: true });
  await rejectUpgrade(inside, parent.old, parent.old);
  await rejectUpgrade(inside, parent.old, parent.old, true);
  const nested = install('父目录/安装 目录/解压的升级包/不应放这里');
  await rejectUpgrade(inside, nested.old, parent.old);

  const s = install('正常 (相似前缀) & 测试');
  packs.neighbor = s.old + '-升级包';
  fs.cpSync(packs.desktop, packs.neighbor, { recursive: true });
  const upgraded = await go(s, { pack: 'neighbor', yes: true });
  assert.deepEqual([upgraded.code, versionAt(s.old)], [0, 'v2'], upgraded.text);
  const restored = await go(s, { pack: 'neighbor', yes: true, rollback: true });
  assert.deepEqual([restored.code, versionAt(s.old)], [0, 'v1'], restored.text);
});

test('目录联接及路径中间的联接不能绕过升级和换回的目录检查', options, async () => {
  const s = install('联接测试');
  const here = path.dirname(s.old);
  const pack = path.join(s.old, '升级包');
  const alias = path.join(here, '包别名');
  const payloadAlias = path.join(here, '程序副本别名');
  fs.cpSync(packs.desktop, pack, { recursive: true });
  fs.symlinkSync(pack, alias, windows ? 'junction' : 'dir');
  fs.symlinkSync(path.join(pack, 'payload'), payloadAlias, windows ? 'junction' : 'dir');
  await rejectUpgrade(alias, s.old, here);
  await rejectUpgrade(packs.desktop, payloadAlias, here);
  await rejectUpgrade(packs.desktop, path.join(alias, 'payload'), here, true);
});

test('升级、换回、再升级：程序各是完整的一版，停止标记恢复原样，改过的端口一直沿用', options, async () => {
  const s = install('来回');
  const originalStop = path.join(base, '回滚前的停止脚本.ps1');
  fs.copyFileSync(path.join(s.old, '_stop.ps1'), originalStop, fs.constants.COPYFILE_EXCL);
  let r = await go(s, { answers: [''] });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev), fs.existsSync(s.mark), fs.existsSync(s.busy)], ['v2', 'v1', true, false], r.text);
  assert.equal(fs.existsSync(s.flag), false, '升级前没点过停止，标记要收走，不然开机自启和看护一直不启动');
  assert.ok(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')), '停止脚本没有按这份安装的数据目录跑');
  assert.match(r.text, /请不要关闭本窗口/);
  assert.match(r.text, /换回上一版\.cmd/);
  assert.equal(launcherAt(r.text, DESKTOP), 'v2:1');
  assert.ok(r.text.includes('双击「' + DESKTOP + '」启动使用。'));
  assert.doesNotMatch(r.text, /明文 HTTP|请沿用原访问方式/);
  assert.ok(sameBytes(path.join(s.prev, 'root/_stop.ps1'), originalStop), '备份必须保留旧版停止脚本');
  assert.ok(sameBytes(path.join(s.old, '_stop.ps1'), path.join(base, '停止脚本新版.ps1')), '升级应安装新版停止脚本');

  r = await go(s, { rollback: true, answers: [''] });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /现在用的：.*（v2）[\s\S]*要换回的：.*（v1）/);
  assert.equal(versionAt(s.old), 'v2', '直接回车是不换');

  r = await go(s, { rollback: true, answers: ['y'] });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([versionAt(s.old), fs.existsSync(s.busy), fs.existsSync(s.flag)], ['v1', false, false], r.text);
  assert.equal(fs.existsSync(path.join(s.old, 'owlagent-version.json')), false, '留着新版的记录，以后装中间版本会被当成降级');
  assert.equal(launcherAt(r.text, DESKTOP), 'v1:1');
  assert.ok(sameBytes(path.join(s.old, '_stop.ps1'), originalStop), '换回后停止脚本也要跟着回到旧版');

  r = await go(s, { yes: true });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev)], ['v2', 'v1'], r.text);
});

test('缺提交时间的旧版按构建时间判断降级，两份提交时间齐全时优先比较提交', options, async () => {
  const dir = path.join(base, '包-带提交日期');
  packs.dated = dir;
  lay(path.join(dir, 'payload'), 2, [DESKTOP]);
  const prepared = await start(['-Prepare', '-Dated', '-Dir', dir, '-Primary', DESKTOP]);
  assert.equal(prepared.code, 0, prepared.text);
  const s = install('版本记录补全');
  const record = path.join(s.old, 'owlagent-version.json');
  // 原包只有构建时间。补齐提交时间后重装同一构建，不能拿早几分钟的提交去比构建。
  put(record, JSON.stringify({ builtAt: '2026-12-29T04:04:10+08:00' }));
  const again = await go(s, { pack: 'dated', yes: true, noStop: true });
  assert.deepEqual([again.code, versionAt(s.old)], [0, 'v2'], again.text);
  for (const version of [
    { builtAt: '2026-12-29T04:04:11+08:00' },
    { commitTime: '2026-12-29T04:00:00+08:00', builtAt: '2026-12-29T04:03:59+08:00' },
    { commitTime: '2099-01-01T00:00:00+08:00' },
  ]) {
    put(record, JSON.stringify(version));
    const refused = await go(s, { pack: 'dated', yes: true, noStop: true });
    assert.deepEqual([refused.code, versionAt(s.old)], [4, 'v2'], refused.text);
  }
});

test('损坏的版本记录在停止之前拦下，明确允许降级也不能绕过日期校验', options, async () => {
  const s = install('时间异常', { flagged: true });
  put(path.join(s.old, 'cert/测试.txt'), '保留证书目录');
  const ready = await go(s, { yes: true, noStop: true });
  assert.deepEqual([ready.code, versionAt(s.old), versionAt(s.prev)], [0, 'v2', 'v1'], ready.text);
  const builtAt = '2026-12-01T04:00:00Z';
  for (const raw of [
    '{', '{}', JSON.stringify({ builtAt: '2026-02-29T04:00:00Z' }),
    JSON.stringify({ builtAt: '2026-12-01T04:00:00' }), JSON.stringify({ builtAt: [builtAt] }),
    JSON.stringify({ builtAt, commitTime: null }), JSON.stringify({ builtAt, commitTime: '\u200d' }),
    JSON.stringify({ builtAt, commitTime: '2026-12-01T04:00:00+14:01' }),
  ]) {
    put(path.join(s.old, 'owlagent-version.json'), raw);
    const unchanged = preserveTree(s.old);
    const r = await go(s, { yes: true, allowDowngrade: true });
    assert.equal(r.code, 4, r.text);
    assert.match(r.text, /无法核对已安装的版本时间/);
    assert.doesNotMatch(r.text, /正在备份|^ASK |^KILL /m);
    unchanged();
  }
  const back = await go(s, { yes: true, noStop: true, rollback: true });
  assert.deepEqual([back.code, versionAt(s.old)], [0, 'v1'], back.text);
});

test('清单时间必须带时区并精确到最多七位小数，按实际时刻比较，提交时间相同再比构建', options, async () => {
  const s = install('时间精度', { names: [CLOUD] });
  const dir = packs.precise = path.join(base, '包-时间精度');
  fs.cpSync(packs.cloud, dir, { recursive: true });
  const payload = path.join(dir, 'payload');
  let bytes = 0;
  const files: string[] = [];
  upgradeTree(payload, (file) => {
    const size = fs.statSync(file).size;
    bytes += size;
    files.push('size=' + size + '\t' + path.relative(payload, file).split(path.sep).join('/'));
  });
  const manifest = (...dates: string[]) => put(path.join(dir, 'payload-manifest.txt'), [
    'format=owlagent-upgrade-manifest-v1', ...dates, 'files=' + files.length, 'bytes=' + bytes, ...files, '',
  ].join('\r\n'));
  const built = 'builtAt=2024-02-29t23:59:59.1234567z';
  const commit = 'commitTime=2024-03-01T00:00:00+01:00';
  const run = { pack: 'precise', yes: true, noStop: true };
  for (const dates of [
    [commit], [built + ' '], ['builtAt=2024-02-29T23:59:59.12345678Z'],
    ['builtAt=0001-01-01T00:00:00+00:01'], [built, 'commitTime=2024-02-29'],
  ]) {
    manifest(...dates);
    const unchanged = preserveTree(s.old);
    const r = await go(s, { ...run, allowDowngrade: true });
    assert.equal(r.code, 3, r.text);
    assert.match(r.text, /升级包不完整.*版本时间/);
    unchanged();
  }
  manifest(built, commit, 'commit=v2');
  const record = path.join(s.old, 'owlagent-version.json');
  const commitTime = '2024-02-29T23:00:00Z';
  put(record, JSON.stringify({ builtAt: '2024-03-01T07:59:59.1234568+08:00', commitTime }));
  const unchanged = preserveTree(s.old);
  const refused = await go(s, run);
  assert.equal(refused.code, 4, refused.text);
  assert.match(refused.text, /这是降级.*\.1234567.*\.1234568/);
  unchanged();
  put(record, JSON.stringify({ builtAt: '2024-03-01T07:59:59.1234567+08:00', commitTime }));
  const same = await go(s, run);
  assert.deepEqual([same.code, versionAt(s.old)], [0, 'v2'], same.text);

  // 旧提交可能反而编译得更晚。只有记录和程序各自对得上，才由提交先后决定。
  const later = install('编译时间反向', { names: [CLOUD] });
  const info = 'app/apps/backend/dist/build-info.json';
  put(path.join(later.old, info), JSON.stringify({ commit: 'v1', builtAt: '2026-12-03T04:00:00Z' }));
  const oldStamp = { builtAt: '2026-12-03T04:10:00Z', commitTime: '2024-02-28T23:00:00Z' };
  for (const id of ['过期记录', 'v1']) {
    put(path.join(later.old, 'owlagent-version.json'), JSON.stringify({ ...oldStamp, commit: id }));
    const r = await go(later, run);
    assert.deepEqual([r.code, versionAt(later.old)], id === 'v1' ? [0, 'v2'] : [4, 'v1'], r.text);
  }
  put(path.join(payload, info), JSON.stringify({ commit: 'v2', builtAt: '2026-02-30T04:00:00Z' }));
  const broken = await go(s, { ...run, allowDowngrade: true });
  assert.equal(broken.code, 3, broken.text);
  assert.match(broken.text, /升级包不完整.*版本时间/);
});

test('交叉核对程序构建时间，缺少或残留旧安装记录都不能静默降级', options, async () => {
  const s = install('早期安装');
  const info = path.join(s.old, 'app/apps/backend/dist/build-info.json');
  put(info, JSON.stringify({ builtAt: '2026-12-02T04:00:00.0000001Z' }));
  for (const stale of [false, true]) {
    if (stale) put(path.join(s.old, 'owlagent-version.json'), JSON.stringify({ builtAt: '2001-01-01T00:00:00Z', commitTime: '' }));
    const unchanged = preserveTree(s.old);
    const r = await go(s, { yes: true });
    assert.equal(r.code, 4, r.text);
    assert.match(r.text, /这是降级/);
    unchanged();
  }
  const accepted = await go(s, { noStop: true, answers: ['DOWNGRADE', ''] });
  assert.deepEqual([accepted.code, versionAt(s.old), versionAt(s.prev)], [0, 'v2', 'v1'], accepted.text);
});

test('版本记录在同目录写完再替换，原记录的另一份硬链接仍保留原文', options, async () => {
  const s = install('版本记录更新');
  const original = path.join(base, '上次升级.json');
  const other = path.join(base, '另一份链接.json');
  const record = path.join(s.old, 'owlagent-version.json');
  put(original, JSON.stringify({ builtAt: '2001-01-01T00:00:00Z' }));
  fs.copyFileSync(original, other);
  fs.linkSync(other, record);
  const r = await go(s, { yes: true, noStop: true });
  assert.equal(r.code, 0, r.text);
  assert.ok(!sameBytes(record, original), '本次记录应写入新时间');
  assert.ok(sameBytes(other, original), '其他链接仍应保留旧记录');
});

test('早期记录只有提交时间且没有可比的程序时间时要求确认，完全没有元数据的旧版仍可升级', options, async () => {
  const s = install('无可比时间');
  fs.unlinkSync(path.join(s.old, 'app/apps/backend/dist/build-info.json'));
  put(path.join(s.old, 'owlagent-version.json'), JSON.stringify({ commitTime: '2001-01-01T00:00:00Z' }));
  const run = { yes: true, noStop: true };
  const blocked = await go(s, run);
  assert.deepEqual([blocked.code, versionAt(s.old), fs.existsSync(s.prev)], [4, 'v1', false], blocked.text);
  assert.match(blocked.text, /无法确认版本先后/);
  const accepted = await go(s, { ...run, allowDowngrade: true });
  assert.deepEqual([accepted.code, versionAt(s.old)], [0, 'v2'], accepted.text);
  const back = await go(s, { ...run, rollback: true });
  assert.deepEqual([back.code, versionAt(s.old)], [0, 'v1'], back.text);
  const again = await go(s, run);
  assert.deepEqual([again.code, versionAt(s.old)], [0, 'v2'], again.text);
});

test('换程序时中断导致构建记录只写了一半，重试按完整备份的构建时间判断', options, async () => {
  const s = install('构建记录中断');
  const run = { yes: true, noStop: true };
  const cut = await go(s, { ...run, dieAtCopy: 4 });
  assert.deepEqual([cut.code, fs.existsSync(s.busy), versionAt(s.prev)], [99, true, 'v1'], cut.text);
  put(path.join(s.old, 'app/apps/backend/dist/build-info.json'), '{');
  const retried = await go(s, run);
  assert.deepEqual([retried.code, versionAt(s.old), versionAt(s.prev), fs.existsSync(s.busy)], [0, 'v2', 'v1', false], retried.text);
});

test('构建记录相同但程序内容改变时，连续升级也能换回紧邻的上一版', options, async () => {
  const s = install('构建记录相同');
  const run = { yes: true, noStop: true };
  const ready = await go(s, run);
  assert.equal(ready.code, 0, ready.text);
  const rel = 'app/apps/backend/dist/index.js';
  const saved = path.join(base, '原程序.js');
  put(saved, 'm'.repeat(fs.statSync(path.join(s.old, rel)).size));
  fs.copyFileSync(saved, path.join(s.old, rel));
  for (let i = 0; i < 2; ++i) {
    const r = await go(s, run);
    assert.equal(r.code, 0, r.text);
    assert.ok(sameBytes(path.join(s.old, rel), path.join(packs.desktop, 'payload', rel)));
    assert.ok(sameBytes(path.join(s.prev, rel), saved), '上一次真正运行的程序必须保留');
  }
  const back = await go(s, { ...run, rollback: true });
  assert.equal(back.code, 0, back.text);
  assert.ok(sameBytes(path.join(s.old, rel), saved));
});

test('同一个升级包跑两遍：不拿新版盖掉旧版备份，磁盘紧也不用问；第二遍没换完也不混进旧版；换回得到的是旧版', options, async () => {
  const s = install('跑两遍', { port: 9123 });
  assert.equal((await go(s, { yes: true })).code, 0);
  let r = await go(s, { answers: [''], freeMB: 150 });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /现在装的就是这一版，沿用 .*（v1）/);
  assert.match(r.text, /上一版（.*（v1））的备份还在[\s\S]*就能换回去/);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev), fs.existsSync(s.mark)], ['v2', 'v1', true], r.text);

  // 复制出错，但文件都还完整：照常能用，停止标记恢复原样。
  r = await go(s, { yes: true, failCopy: 1 });
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /文件仍然完整，照常能用/);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev), launcherAt(r.text, DESKTOP), fs.existsSync(s.busy), fs.existsSync(s.flag)], ['v2', 'v1', 'v2:9123', false, false], r.text);

  // 缺了文件又没补上：说清不完整，标记留着；再跑一遍补齐，备份还是旧版。
  fs.rmSync(path.join(s.old, 'runtime/node/node.exe'));
  r = await go(s, { yes: true, failCopy: 1 });
  assert.match(r.text, /现在的程序不完整[\s\S]*换回旧版（.*（v1））/);
  assert.deepEqual([r.code, fs.existsSync(path.join(s.old, 'app/only-v1.txt')), fs.existsSync(s.busy), fs.existsSync(s.flag)], [1, false, true, true], r.text);
  r = await go(s, { yes: true });
  assert.deepEqual([r.code, versionAt(s.old), versionAt(s.prev), fs.existsSync(s.busy), fs.existsSync(s.flag)], [0, 'v2', 'v1', false, false], r.text);

  r = await go(s, { rollback: true, yes: true });
  assert.deepEqual([r.code, versionAt(s.old), launcherAt(r.text, DESKTOP)], [0, 'v1', 'v1:9123'], r.text);
});

test('装的本来就是这一版、没有更早的备份：照样备份，但不说能换回旧版', options, async () => {
  const s = install('本来就是新版', { version: 2 });
  const r = await go(s, { yes: true });
  assert.deepEqual([r.code, versionAt(s.old), versionAt(s.prev)], [0, 'v2', 'v2'], r.text);
  assert.match(r.text, /升级前的程序已备份在/);
  assert.doesNotMatch(r.text, /就能换回去/);
});

test('升级前点过停止的，升级后仍是停止；跳过自动停止时不碰标记', options, async () => {
  const s = install('点过停止', { flagged: true });
  assert.equal((await go(s, { yes: true })).code, 0);
  assert.ok(fs.existsSync(s.flag));
  const n = install('不停', { flagged: true });
  assert.equal((await go(n, { yes: true, noStop: true })).code, 0);
  assert.ok(fs.existsSync(n.flag));
});

test('换到一半断了电：重跑时沿用原来那份好的备份，再失败也还原得回旧版', options, async () => {
  const s = install('断电');
  let r = await go(s, { yes: true, dieAtCopy: 4 }); // 1、2 是备份，3 换 app，4 换 runtime
  assert.equal(r.code, 99, r.text);
  assert.deepEqual([versionAt(s.prev), fs.existsSync(s.busy), fs.existsSync(s.flag)], ['v1', true, true], r.text);
  assert.match(versionAt(s.old), /不完整/);

  // 重跑时后台停不下来、选了不强行结束：程序还是半套，标记不能收走，不然云端看护会把它拉起来。
  r = await go(s, { answers: ['', ''], processes: [backend(s)] });
  assert.match(r.text, /已取消[\s\S]*现在的程序不完整，做完之前请不要启动/);
  assert.deepEqual([r.code, fs.existsSync(s.busy), fs.existsSync(s.flag)], [1, true, true], r.text);

  r = await go(s, { answers: [''], failCopy: 2 });
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /上次升级没有做完，沿用 .*（v1）/);
  assert.match(r.text, /已自动还原到升级前的版本（.*（v1）/);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev), fs.existsSync(s.busy)], ['v1', 'v1', false], r.text);
  assert.equal(fs.existsSync(s.flag), false, '标记是上次断电留下的，不是用户点的停止');

  await go(s, { yes: true, dieAtCopy: 3 });
  r = await go(s, { yes: true });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev), fs.existsSync(s.busy), fs.existsSync(s.flag)], ['v2', 'v1', false, false], r.text);

  // 断在最后换启动文件那一步：程序已经是新版，这时再失败，启动文件也要跟着回到旧版。
  put(s.busy, 'stopFlag=0\r\n');
  r = await go(s, { yes: true, failCopy: 1 });
  assert.deepEqual([r.code, versionAt(s.old), launcherAt(r.text, DESKTOP), fs.existsSync(s.busy)], [1, 'v1', 'v1:1', false], r.text);
  assert.equal((await go(s, { yes: true })).code, 0);

  await go(s, { rollback: true, yes: true, dieAtCopy: 1 });
  assert.match(versionAt(s.old), /不完整/);
  r = await go(s, { rollback: true, yes: true });
  assert.deepEqual([r.code, versionAt(s.old)], [0, 'v1'], r.text);
});

test('备份校验失败时保留可用程序，修复后允许升级和换回', options, async () => {
  for (const [index, plan] of [{ failCopy: 1 }, { failCopy: 2 }, { corruptBackup: true }].entries()) {
    const s = install('备份异常 ' + index, { flagged: true });
    const file = path.join(s.old, 'data/用户文档.txt');
    put(file, '原件');
    const userCopy = path.join(base, '文档原件-' + index);
    fs.copyFileSync(file, userCopy, fs.constants.COPYFILE_EXCL);
    const r = await go(s, { yes: true, noStop: true, ...plan });
    assert.deepEqual([r.code, versionAt(s.old), launcherAt(r.text, DESKTOP)], [1, 'v1', 'v1:1'], r.text);
    assert.match(r.text, /备份/);
    assert.ok(sameBytes(file, userCopy));
    assert.equal(fs.existsSync(s.flag), true);
    assert.equal(fs.existsSync(s.mark) || fs.existsSync(s.busy), false);
    const next = await go(s, { yes: true, noStop: true });
    assert.deepEqual([next.code, versionAt(s.old)], [0, 'v2'], next.text);
    const back = await go(s, { yes: true, noStop: true, rollback: true });
    assert.deepEqual([back.code, versionAt(s.old)], [0, 'v1'], back.text);
  }
});

test('新备份写入失败时仍能用上次的完整备份换回，成功后只留最近一版', options, async () => {
  const s = install('已有完整备份');
  const upgraded = await go(s, { yes: true, noStop: true });
  assert.deepEqual([upgraded.code, versionAt(s.old)], [0, 'v2'], upgraded.text);
  const proof = path.join(base, '原备份记录.txt');
  fs.copyFileSync(s.mark, proof, fs.constants.COPYFILE_EXCL);
  const info = path.join(s.old, 'app/apps/backend/dist/build-info.json');
  const content = JSON.stringify({ commit: 'another-build', builtAt: '2026-12-02T06:00:00Z' });
  put(info, content);
  const current = path.join(base, '已有版本记录.json');
  fs.copyFileSync(info, current, fs.constants.COPYFILE_EXCL);
  // 当前程序比测试包晚两小时。先核实无人值守会被拦下，再明确允许这次降级来测试备份失败。
  const blocked = await go(s, { yes: true, noStop: true });
  assert.equal(blocked.code, 4, blocked.text);
  assert.ok(sameBytes(s.mark, proof));
  assert.ok(sameBytes(info, current));
  const failed = await go(s, { yes: true, noStop: true, allowDowngrade: true, failCopy: 2 });
  assert.deepEqual([failed.code, versionAt(s.old), versionAt(s.prev)], [1, 'v2', 'v1'], failed.text);
  assert.ok(sameBytes(s.mark, proof));
  assert.ok(sameBytes(info, current));
  const again = await go(s, { yes: true, noStop: true, allowDowngrade: true });
  assert.equal(again.code, 0, again.text);
  assert.ok(sameBytes(path.join(s.prev, 'app/apps/backend/dist/build-info.json'), current));
  assert.deepEqual(fs.readdirSync(s.old).filter((f) => f.startsWith('_upgrade-')), ['_upgrade-prev']);
  const back = await go(s, { yes: true, noStop: true, rollback: true });
  assert.equal(back.code, 0, back.text);
  assert.ok(sameBytes(info, current));
});

test('便携数据保护：app 下的便携标记或数据不得被镜像更新删除，普通 data 不受影响', options, async () => {
  for (const [index, rel] of ['app/portable.flag', 'app/data/app/用户资料.txt'].entries()) {
    const s = install('便携保护-' + index);
    const file = path.join(s.old, rel);
    const original = path.join(base, '便携原件-' + index);
    put(file, index === 0 ? '' : '个人原件');
    fs.copyFileSync(file, original, fs.constants.COPYFILE_EXCL);
    const r = await go(s, { yes: true, noStop: true });
    assert.deepEqual([r.code, versionAt(s.old), sameBytes(file, original)], [1, 'v1', true], r.text);
    assert.match(r.text, /便携/);
    assert.equal(fs.existsSync(s.flag) || fs.existsSync(s.mark) || fs.existsSync(s.busy), false);
  }
});

test('便携数据保护：升级后新增的资料阻止换回，早期备份里的资料也阻止再次升级', options, async () => {
  const s = install('便携保护换回', { flagged: true });
  const installed = await go(s, { yes: true, noStop: true });
  assert.equal(installed.code, 0, installed.text);
  const file = path.join(s.old, 'app/data/个人文件.txt');
  const copy = path.join(base, '换回前原件');
  put(file, '需要保留');
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
  const denied = await go(s, { yes: true, noStop: true, rollback: true });
  assert.deepEqual([denied.code, versionAt(s.old), versionAt(s.prev), sameBytes(file, copy)], [1, 'v2', 'v1', true], denied.text);
  assert.match(denied.text, /便携/);
  const earlier = path.join(s.prev, 'app/data/历史原件.txt');
  fs.renameSync(path.dirname(file), path.join(base, '已备份到外部'));
  put(earlier, '需要保留');
  for (const rollback of [false, true]) {
    const r = await go(s, { yes: true, noStop: true, rollback });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /便携/);
    assert.ok(sameBytes(earlier, copy));
    assert.deepEqual([versionAt(s.old), versionAt(s.prev), fs.existsSync(s.flag), fs.existsSync(s.busy)], ['v2', 'v1', true, false]);
  }
});

test('备份目录里有未登记的个人文件时停止，保留旧程序及原件', options, async () => {
  const s = install('自存备份');
  const file = path.join(s.prev, 'root/用户注释.txt');
  put(file, '自行保存');
  const original = path.join(base, '自行保存的注释.txt');
  fs.copyFileSync(file, original, fs.constants.COPYFILE_EXCL);
  const blocked = await go(s, { yes: true, noStop: true });
  assert.deepEqual([blocked.code, versionAt(s.old)], [1, 'v1'], blocked.text);
  assert.ok(sameBytes(file, original));
  assert.equal(fs.existsSync(s.mark) || fs.existsSync(s.busy), false);
  assert.match(blocked.text, /备份/);
});

test('备份做到一半断电、备份被动过、没带备份升级过：都不许换回，程序不动', options, async () => {
  const s = install('半套备份');
  assert.equal((await go(s, { yes: true, dieAtCopy: 2 })).code, 99);
  assert.equal(fs.existsSync(s.mark), false);
  let r = await go(s, { rollback: true });
  assert.deepEqual([r.code, versionAt(s.old)], [1, 'v1'], r.text);
  assert.match(r.text, /没有找到完整的旧版备份/);
  assert.match(r.text, /保留原安装目录[\s\S]*不能恢复没有备份的旧版[\s\S]*新的空文件夹/);
  assert.doesNotMatch(r.text, /用完整安装包覆盖安装/);

  assert.equal((await go(s, { yes: true })).code, 0);
  fs.rmSync(path.join(s.prev, 'runtime/node/node.exe'));
  r = await go(s, { rollback: true });
  assert.deepEqual([r.code, versionAt(s.old)], [1, 'v2'], r.text);

  // 上一次的备份还完整，这次磁盘不够没做备份：那份备份已经隔了一版，不能再当「上一版」。
  const t = install('没带备份');
  assert.equal((await go(t, { yes: true })).code, 0);
  assert.ok(fs.existsSync(t.mark));
  put(path.join(t.old, 'app/apps/backend/dist/build-info.json'), JSON.stringify({ commit: '中间版', builtAt: '2026-12-01T09:00:00Z' }));
  r = await go(t, { answers: ['y', ''], freeMB: 150 });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /不带备份继续升级/);
  assert.equal(fs.existsSync(t.mark), false);
  assert.doesNotMatch(r.text, /就能换回去/);
  // 腾出磁盘空间后可以再带备份升级，不能把上次明确作废的副本当成用户自存文件。
  const retry = await go(t, { yes: true, noStop: true });
  assert.equal(retry.code, 0, retry.text);
  assert.ok(fs.existsSync(t.mark));
  assert.deepEqual(fs.readdirSync(t.old).filter((f) => f.startsWith('_upgrade-')), ['_upgrade-prev']);
});

test('自动停止不提前换掉旧脚本，拒绝继续或备份中断时保留原件', options, async () => {
  const s = install('取消升级 (原件) & 本地');
  const stop = path.join(s.old, '_stop.ps1');
  const original = path.join(base, '取消前的停止脚本.ps1');
  fs.copyFileSync(stop, original, fs.constants.COPYFILE_EXCL);
  // 不能按通配符清理上次留下的文件。
  const existing = path.join(s.old, '_owl-stop-' + '1'.repeat(32) + '.ps1');
  put(existing, 'untouched');
  const sentinel = path.join(base, '已有文件副本.ps1');
  fs.copyFileSync(existing, sentinel, fs.constants.COPYFILE_EXCL);
  const names = fs.readdirSync(s.old).sort();
  const r = await go(s, { answers: ['', ''], processes: [backend(s)] });
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /已取消/);
  assert.doesNotMatch(r.text, /^KILL/m);
  assert.ok(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')), '本次停服仍应使用新版脚本');
  assert.ok(sameBytes(stop, original), '停止脚本须逐字节保留');
  assert.deepEqual(fs.readdirSync(s.old).sort(), names);
  assert.ok(sameBytes(existing, sentinel), '不能覆盖历史临时文件');
  assert.equal(fs.existsSync(s.flag), false);

  const interrupted = await go(s, { yes: true, dieAtCopy: 1 });
  assert.equal(interrupted.code, 99, interrupted.text);
  assert.ok(sameBytes(stop, original), '停止脚本须逐字节保留');
  assert.deepEqual(fs.readdirSync(s.old).filter(name => name.startsWith('_owl-stop-')), [path.basename(existing)]);
});

test('旧安装原先没有停止脚本，升级会补上，换回时恢复原状', options, async () => {
  const s = install('旧安装缺停止脚本');
  const stop = path.join(s.old, '_stop.ps1');
  fs.unlinkSync(stop);
  const upgraded = await go(s, { yes: true });
  assert.equal(upgraded.code, 0, upgraded.text);
  assert.ok(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')));
  assert.ok(sameBytes(stop, path.join(base, '停止脚本新版.ps1')), '应补上新版停止脚本');
  assert.equal(fs.existsSync(path.join(s.prev, 'root/_stop.ps1')), false);
  const reverted = await go(s, { rollback: true, yes: true });
  assert.equal(reverted.code, 0, reverted.text);
  assert.equal(versionAt(s.old), 'v1');
  assert.equal(fs.existsSync(stop), false);
  assert.deepEqual(fs.readdirSync(s.old).filter(name => name.startsWith('_owl-stop-')), []);
});

test('停不下来：后端还在就先问，不同意就不动程序；同意了先落停止标记再结束，新拉起来的也收掉', options, async () => {
  const s = install('停不下来', { helper: false, stopExit: 1 });
  let r = await go(s, { answers: ['', ''], processes: [supervisor(s), backend(s)] });
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /强行结束会打断正在做的任务/);
  assert.doesNotMatch(r.text, /^KILL/m);
  assert.deepEqual([versionAt(s.old), fs.existsSync(s.flag)], ['v1', false], r.text);
  assert.ok(fs.existsSync(path.join(s.old, 'data/app/stop-old.log')), '旧安装没有核对工具，要用它自带的停止脚本');
  assert.equal(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')), false);

  r = await go(s, { answers: ['', 'Y'], processes: [backend(s)], respawn: backend(s, 4322) });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /KILL 4321 停止标记=True[\s\S]*KILL 4322/);
  assert.deepEqual([versionAt(s.old), fs.existsSync(s.flag)], ['v2', false], r.text);

  const t = install('只剩看护', { stopExit: 1 });
  r = await go(t, { answers: [''], processes: [supervisor(t)] });
  assert.equal(r.code, 0, r.text);
  assert.doesNotMatch(r.text, /强行结束会打断/, '后端已经停了，只剩看护时不用问');
  const u = install('无人值守', { stopExit: 1 });
  r = await go(u, { yes: true, processes: [backend(u)] });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /强行结束会打断正在做的任务/);
});

test('手上有活时，动手之前先说清楚哪些会等、哪些会被中断', options, async (t) => {
  let health: object = {};
  const server = http.createServer((_request, response) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(health)); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const s = install('有活', { port: (server.address() as AddressInfo).port });
  const say = async (body: object) => { health = body; return (await go(s)).text.split('ASK ')[0]; };
  assert.match(await say({ product: 'OwlAgent', busy: 2, background: 0 }), /手上有 2 个任务在做，升级时会先等它们写完/);
  assert.match(await say({ product: 'OwlAgent', busy: 0, background: 1 }), /现在升级会中断它们/);
  assert.match(await say({ product: 'OwlAgent', busy: 0 }), /说不清后台有没有/);
  assert.doesNotMatch(await say({ product: 'OwlAgent', busy: 0, background: 0 }), /在做/);
  assert.doesNotMatch(await say({ product: '别的程序', busy: 3 }), /在做/);
});

test('连新版都装不下时不动手；只是不够做备份时照旧问一句', options, async () => {
  const s = install('磁盘');
  const big = path.join(packs.desktop, 'payload/app/big.bin');
  const wide = install('磁盘-大包');
  put(big, 'x'.repeat(2 * 1024 * 1024));
  try {
    assert.equal((await start(['-Prepare', '-Dir', packs.desktop, '-Primary', DESKTOP])).code, 0);
    const r = await go(wide, { yes: true, freeMB: 90 });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /磁盘只剩约 90 MB，升级至少还要 102 MB。没有做任何改动/);
    assert.deepEqual([versionAt(wide.old), fs.existsSync(wide.prev)], ['v1', false]);
  } finally {
    fs.rmSync(big);
    assert.equal((await start(['-Prepare', '-Dir', packs.desktop, '-Primary', DESKTOP])).code, 0);
  }
  const r = await go(s, { answers: [''], freeMB: 150 });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /ASK .*不带备份继续升级/);
  assert.equal(versionAt(s.old), 'v1');
});

test('旧名字启动器的云端安装：能升级，端口带到新名字，旧名字还能用；换回去也对。桌面版升级包仍然不认它', options, async () => {
  const s = install('云端旧名字', { names: [CLOUD_OLD], port: 9123 });
  let r = await go(s, { yes: true });
  assert.deepEqual([r.code, versionAt(s.old)], [2, 'v1'], r.text);

  r = await go(s, { pack: 'cloud', yes: true });
  assert.equal(r.code, 0, r.text);
  assert.equal(versionAt(s.old), 'v2', r.text);
  assert.deepEqual([CLOUD, CLOUD_OLD, HTTPS].map((name) => launcherAt(r.text, name)), ['v2:9123', 'v2:9123', 'v2:8787'], r.text);
  assert.match(r.text, /以后改端口，请改新名字那份/);
  assert.ok(r.text.includes('请沿用原访问方式。'));
  assert.ok(r.text.includes('HTTPS 请双击「' + HTTPS + '」启动。'));
  assert.ok(r.text.includes('明文 HTTP 仅限可信隔离网络。'));
  assert.doesNotMatch(r.text, /像平时一样，双击「启动 OwlAgent-云服务器/);
  assert.equal(fs.statSync(path.join(s.old, 'data/app/stop-new.log')).size, 9123, '停止时用的不是旧启动器里的端口');

  r = await go(s, { pack: 'cloud', rollback: true, yes: true });
  assert.equal(r.code, 0, r.text);
  assert.equal(versionAt(s.old), 'v1', r.text);
  assert.deepEqual([CLOUD, CLOUD_OLD, HTTPS].map((name) => launcherAt(r.text, name)), [undefined, 'v1:9123', undefined], '新版才有的启动文件要收走');
  assert.match(r.text, new RegExp(`双击「${CLOUD_OLD}」启动`));
  assert.match(r.text, /请先核对原 HTTPS 入口/);
  assert.ok(!r.text.includes('双击「' + HTTPS + '」启动'), '回到没有该启动器的旧版后不应指向不存在的文件');
});

test('打包时跑的升级验证：桌面版和云端版的用例都跑得完、全过；用例自己出错只记一条红，不中断整道验证', options, async () => {
  const cases = ['Invoke-DowngradeCase', 'Invoke-InterruptedCase', 'Invoke-RollbackCase', 'Invoke-RenamedLauncherCase'];
  for (const [pack, sign] of [['desktop', /桌面版升级包拒绝云端安装/], ['cloud', /云端升级包认得旧名字的安装/]] as const) {
    const r = await verify(pack, { cases });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /^VERIFY 通过 [1-9]\d 失败 0$/m, r.text);
    assert.match(r.text, sign);
  }
  const r = await verify('desktop', { cases: ['Invoke-RenamedLauncherCase'], broken: true });
  assert.match(r.text, /\[FAIL\] \[旧名字\] 量具跑完 试跑台故意出错[\s\S]*VERIFY 通过 0 失败 1/);
});

test('同一个安装目录开了两个升级窗口：后开的停下，不动文件；先开的照常做完', options, async () => {
  const s = install('两个窗口');
  const hold = path.join(base, '等着');
  const first = go(s, { answers: [''], hold });
  while (!fs.existsSync(hold)) await new Promise((resolve) => { setTimeout(resolve, 100); });
  const second = await go(s, { yes: true });
  assert.equal(second.code, 5, second.text);
  assert.match(second.text, /另一个窗口正在升级这个文件夹/);
  assert.equal(versionAt(s.old), 'v1');
  fs.rmSync(hold);
  const r = await first;
  assert.deepEqual([r.code, versionAt(s.old)], [0, 'v2'], r.text);
});

test('旧版备份缺少主启动器时，换回前须拒绝，保留还能启动的新版', options, async () => {
  const s = install('备份启动器缺失');
  const a = await go(s, { yes: true, noStop: true });
  assert.equal(a.code, 0, a.text);
  fs.unlinkSync(path.join(s.prev, 'root', DESKTOP));
  const r = await go(s, { rollback: true, yes: true });
  assert.deepEqual([r.code, versionAt(s.old), launcherAt(r.text, DESKTOP), fs.existsSync(s.busy)], [1, 'v2', 'v2:1', false], r.text);
  assert.match(r.text, /没有找到完整的旧版备份/);
  assert.equal(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')), false, '不能提前停服务');
});

test('旧版备份文件长度不变但内容损坏时不能宣称换回成功', options, async () => {
  const s = install('备份同大小');
  const upgraded = await go(s, { yes: true, noStop: true });
  assert.equal(upgraded.code, 0, upgraded.text);
  const oldMain = path.join(s.prev, 'app/apps/backend/dist/index.js');
  put(oldMain, 'y'.repeat(fs.statSync(oldMain).size));
  const r = await go(s, { rollback: true, yes: true });
  assert.deepEqual([r.code, versionAt(s.old), launcherAt(r.text, DESKTOP)], [1, 'v2', 'v2:1'], r.text);
  assert.match(r.text, /没有找到完整的旧版备份/);
  assert.equal(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')), false);
});

test('程序文件大小和时间都一样也要装上新内容，换回时同样恢复原件', options, async () => {
  const s = install('相同时间和字节');
  const rel = 'app/apps/backend/dist/index.js';
  const target = path.join(s.old, rel);
  const copy = path.join(base, '原件.js');
  const pack = packs.equal = path.join(base, '包-时间相同');
  fs.cpSync(packs.desktop, pack, { recursive: true });
  const source = path.join(pack, 'payload', rel);
  put(target, 'o'.repeat(fs.statSync(source).size));
  fs.copyFileSync(target, copy);
  // NTFS 还会比较文件的变更时间。隔开两次设置，让同一修改时间覆盖这种分支。
  fs.utimesSync(target, 1700000000, 1700000000);
  await new Promise((resolve) => { setTimeout(resolve, 25); });
  fs.utimesSync(source, 1700000000, 1700000000);
  const interrupted = await go(s, { pack: 'equal', yes: true, noStop: true, failCopy: 4 });
  assert.equal(interrupted.code, 1, interrupted.text);
  assert.match(interrupted.text, /已自动还原到升级前的版本/);
  assert.ok(sameBytes(target, copy), '自动还原时不能把同时间同长度的新版文件留下');
  const a = await go(s, { pack: 'equal', yes: true, noStop: true });
  assert.equal(a.code, 0, a.text);
  assert.ok(sameBytes(target, source), '升级后实际保留了旧内容');
  const b = await go(s, { pack: 'equal', rollback: true, yes: true, noStop: true });
  assert.equal(b.code, 0, b.text);
  assert.ok(sameBytes(target, copy), '换回时未能恢复原件');
});

test('低磁盘时不带备份升级若中断，不能把隔了一版的旧备份当上一版', options, async () => {
  const s = install('低磁盘中断');
  const upgraded = await go(s, { yes: true, noStop: true });
  assert.equal(upgraded.code, 0, upgraded.text);
  put(path.join(s.old, 'app/apps/backend/dist/build-info.json'), JSON.stringify({ commit: '中间版', builtAt: '2026-12-01T09:00:00Z' }));
  const cut = await go(s, { yes: true, noStop: true, freeMB: 150, dieAtCopy: 1 });
  assert.equal(cut.code, 99, cut.text);
  assert.match(cut.text, /不带备份继续升级/);
  assert.ok(fs.existsSync(s.busy));
  const reverted = await go(s, { rollback: true, yes: true, noStop: true });
  assert.equal(reverted.code, 1, reverted.text);
  assert.match(reverted.text, /没有找到完整的旧版备份/);
  const retried = await go(s, { yes: true, noStop: true });
  assert.deepEqual([retried.code, versionAt(s.old), fs.existsSync(s.busy), fs.existsSync(s.mark)], [0, 'v2', false, false], retried.text);
});

test('升级清单截断后即使前面几份文件都存在，也要在停止服务前拦下', options, async () => {
  const s = install('清单截断');
  const dir = packs.truncated = path.join(base, '包-清单截断');
  fs.cpSync(packs.desktop, dir, { recursive: true });
  put(path.join(dir, 'payload-manifest.txt'), 'format=owlagent-upgrade-manifest-v1\r\nfiles=2\r\nbytes=304\r\nsize=102\tapp/apps/backend/dist/index.js\r\n');
  fs.unlinkSync(path.join(dir, 'payload/runtime/node/node.exe'));
  const r = await go(s, { pack: 'truncated', yes: true });
  assert.deepEqual([r.code, versionAt(s.old), fs.existsSync(s.prev)], [3, 'v1', false], r.text);
  assert.match(r.text, /升级包不完整/);
  assert.equal(fs.existsSync(path.join(s.old, 'data/app/stop-new.log')), false);
});

test('同一分钟两次构建，初次与重复升级都能换回紧邻的上一版', options, async () => {
  const meta = 'app/apps/backend/dist/build-info.json';
  const dir = packs.rebuilt = path.join(base, '同分钟再次打包');
  fs.cpSync(packs.desktop, dir, { recursive: true });
  put(path.join(dir, 'payload', meta), JSON.stringify({ commit: 'v2', builtAt: '2026-12-02T04:00:05Z' }));
  const prepared = await start(['-Prepare', '-Dir', dir, '-Primary', DESKTOP]);
  assert.equal(prepared.code, 0, prepared.text);
  const saved = path.join(packs.desktop, 'payload', meta);
  for (const version of [1, 2]) {
    const s = install('同分钟打包' + version, { version });
    if (version === 1) assert.equal((await go(s, { yes: true, noStop: true })).code, 0);
    assert.ok(sameBytes(path.join(s.old, meta), saved));
    for (let i = 0; i < 2; ++i) {
      const r = await go(s, { pack: 'rebuilt', yes: true, noStop: true });
      assert.equal(r.code, 0, r.text);
      assert.ok(sameBytes(path.join(s.old, meta), path.join(dir, 'payload', meta)));
      assert.ok(sameBytes(path.join(s.prev, meta), saved), '两次构建的分钟相同，备份也必须是紧邻的上一版');
    }
    const back = await go(s, { pack: 'rebuilt', yes: true, noStop: true, rollback: true });
    assert.equal(back.code, 0, back.text);
    assert.ok(sameBytes(path.join(s.old, meta), saved));
  }
});

test('新格式记录损坏时拒绝换回，旧格式的早期备份可以正常使用', options, async () => {
  const s = install('早期手册兼容');
  const upgraded = await go(s, { yes: true, noStop: true });
  assert.equal(upgraded.code, 0, upgraded.text);
  fs.truncateSync(s.mark, fs.statSync(s.mark).size - 73);
  const broken = await go(s, { rollback: true, yes: true, noStop: true });
  assert.deepEqual([broken.code, versionAt(s.old)], [1, 'v2'], broken.text);
  assert.match(broken.text, /没有找到完整的旧版备份/);

  // 旧格式只登记 app 和 runtime 的数量、总大小，另有 root 目录存放启动文件。
  const files: number[] = [];
  for (const dir of [path.join(s.prev, 'app'), path.join(s.prev, 'runtime')]) {
    for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      const info = fs.statSync(path.join(dir, name));
      if (info.isFile()) files.push(info.size);
    }
  }
  put(s.mark, 'version=legacy\r\nsavedAt=2026-12-01 10:12\r\nfiles=' + files.length + '\r\nbytes=' + files.reduce((a, b) => a + b) + '\r\nadded=\r\n');
  const back = await go(s, { yes: true, noStop: true, rollback: true });
  assert.deepEqual([back.code, versionAt(s.old), launcherAt(back.text, DESKTOP)], [0, 'v1', 'v1:1'], back.text);
  assert.match(back.text, /早期备份没有内容摘要/);
});

test('桌面版和云服务器版不能交叉升级或换回，误留另一版的启动器也不能选中', options, async () => {
  const desk = install('桌面混入云端启动器', { names: [DESKTOP, CLOUD] });
  const cloud = install('云端混入桌面启动器', { names: [CLOUD, HTTPS, DESKTOP] });
  put(path.join(cloud.old, 'owlagent-https-proxy.js'), 'cloud');
  put(path.join(cloud.old, 'cloud-supervisor.ps1'), 'cloud');
  for (const [s, pack] of [[desk, 'cloud'], [cloud, 'desktop']] as const) {
    for (const rollback of [true, false]) {
      const r = await go(s, { pack, yes: true, rollback, noStop: true });
      assert.deepEqual([r.code, versionAt(s.old), fs.existsSync(s.prev)], [2, 'v1', false], r.text);
    }
  }
});

test('中断标记被占用时不提前报成功，停止标记和旧版备份保留到重试结束', { skip: !windows }, async () => {
  const s = install('中断标记被占用');
  const locked = await go(s, { yes: true, holdBusyAtCopy: 3 });
  assert.deepEqual([locked.code, fs.existsSync(s.busy), fs.existsSync(s.flag), versionAt(s.prev)], [1, true, true, 'v1'], locked.text);
  const retry = await go(s, { yes: true });
  assert.deepEqual([retry.code, fs.existsSync(s.busy), fs.existsSync(s.flag), versionAt(s.prev)], [0, false, false, 'v1'], retry.text);
  const rollback = await go(s, { rollback: true, yes: true, holdBusyAtCopy: 1 });
  assert.deepEqual([rollback.code, fs.existsSync(s.busy), fs.existsSync(s.flag)], [1, true, true], rollback.text);
  const done = await go(s, { rollback: true, yes: true });
  assert.deepEqual([done.code, fs.existsSync(s.busy), fs.existsSync(s.flag), versionAt(s.old)], [0, false, false, 'v1'], done.text);
});

test('根文件被同名目录或目录链接占用时，在停服务前拦下，升级和换回都不写入其中', options, async () => {
  for (const rollback of [false, true]) {
    const s = install('根目录冲突-' + rollback);
    if (rollback) assert.equal((await go(s, { yes: true, noStop: true })).code, 0);
    const other = path.join(base, '另存-' + rollback);
    const stop = path.join(s.old, '_stop.ps1');
    fs.unlinkSync(stop);
    put(path.join(rollback ? other : stop, '_stop.ps1'), '保留原件');
    if (rollback) fs.symlinkSync(other, stop, windows ? 'junction' : 'dir');
    const unchanged = preserveTree(s.old);
    const outside = rollback ? preserveTree(other) : undefined;
    const r = await go(s, { yes: true, rollback });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /无法替换根目录程序文件/);
    assert.doesNotMatch(r.text, /正在停止|升级成功|已换回旧版/);
    unchanged();
    outside?.();
  }
});

test('升级、换回和云端旧名称均以独立文件替换，其他硬链接不变，中文方括号路径可用', options, async () => {
  for (const [pack, name] of [['desktop', DESKTOP], ['cloud', CLOUD_OLD]]) {
    const s = install('甲 [20] & (乙) ! # % +' + pack, { names: [name], port: 9123 });
    const own = path.join(s.old, name);
    const orig = path.join(base, pack + '-启动原件');
    fs.copyFileSync(own, orig);
    const shared = path.join(base, pack + '-原件的硬链接');
    fs.linkSync(own, shared);
    const a = await go(s, { pack, yes: true, noStop: true });
    assert.deepEqual([a.code, launcherAt(a.text, name)], [0, 'v2:9123'], a.text);
    assert.ok(sameBytes(shared, orig), '不能改写旧启动文件的另一份硬链接');
    const copy = path.join(base, pack + '-升级后原件');
    fs.copyFileSync(own, copy);
    const sharedNew = path.join(base, pack + '-新版的硬链接');
    fs.linkSync(own, sharedNew);
    const b = await go(s, { pack, yes: true, noStop: true, rollback: true });
    assert.deepEqual([b.code, launcherAt(b.text, name)], [0, 'v1:9123'], b.text);
    assert.ok(sameBytes(sharedNew, copy), '换回时也要保护硬链接');
    assert.ok(sameBytes(own, orig) && sameBytes(shared, orig));
  }
});

test('启动器在升级前或换回前被占用时保留现状，升级中途被占用则自动还原程序和根文件', { skip: !windows }, async () => {
  const s = install('启动器占用', { port: 9911 });
  const stop = path.join(s.old, '_stop.ps1');
  const original = path.join(base, '停止脚本原件.ps1');
  fs.copyFileSync(stop, original);
  const untouched = preserveTree(s.old);
  const blocked = await go(s, { yes: true, holdLauncherAtCopy: 0 });
  assert.equal(blocked.code, 1, blocked.text);
  assert.match(blocked.text, /无法替换根目录程序文件/);
  untouched();

  const late = await go(s, { yes: true, holdLauncherAtCopy: 3 });
  assert.equal(late.code, 1, late.text);
  assert.match(late.text, /启动文件没有换完[\s\S]*已自动还原到升级前的版本/);
  assert.deepEqual([versionAt(s.old), versionAt(s.prev), launcherAt(late.text, DESKTOP)], ['v1', 'v1', 'v1:9911']);
  assert.deepEqual([fs.existsSync(s.flag), fs.existsSync(s.busy), fs.existsSync(s.mark)], [false, false, true]);
  assert.ok(sameBytes(stop, original), '已换过的停止脚本须跟着还原');
  assert.deepEqual(fs.readdirSync(s.old).filter(f => f.endsWith('.tmp')), []);

  const retry = await go(s, { yes: true, noStop: true });
  assert.deepEqual([retry.code, versionAt(s.old), versionAt(s.prev)], [0, 'v2', 'v1'], retry.text);
  const upgraded = preserveTree(s.old);
  const back = await go(s, { yes: true, rollback: true, holdLauncherAtCopy: 0 });
  assert.equal(back.code, 1, back.text);
  upgraded();
  assert.equal((await go(s, { yes: true, rollback: true, noStop: true })).code, 0);
  assert.ok(sameBytes(stop, original));
});

test('根文件被标为隐藏时，升级与换回仍核对并替换，不能漏掉后报成功', { skip: !windows }, async () => {
  const s = install('隐藏的停止文件');
  const packageRoot = packs.hidden = path.join(base, '包-隐藏文件');
  fs.cpSync(packs.desktop, packageRoot, { recursive: true });
  const own = path.join(s.old, '_stop.ps1');
  const payload = path.join(packageRoot, 'payload/_stop.ps1');
  const original = path.join(base, '隐藏前原件.ps1');
  fs.copyFileSync(own, original);
  for (const file of [payload, own]) {
    const attr = spawnSync(path.join(process.env.SystemRoot!, 'System32', 'attrib.exe'), ['+h', file], { windowsHide: true });
    assert.equal(attr.status, 0);
  }
  const run = { yes: true, noStop: true, pack: 'hidden' };
  const r = await go(s, run);
  assert.equal(r.code, 0, r.text);
  assert.ok(sameBytes(own, payload) && sameBytes(path.join(s.prev, 'root/_stop.ps1'), original));
  const restored = await go(s, { ...run, rollback: true });
  assert.equal(restored.code, 0, restored.text);
  assert.ok(sameBytes(own, original));
});

test('升级中断且主启动器缺失时，仅在中断记录和完整备份都匹配时恢复启动器及自定端口', options, async () => {
  for (const rollback of [false, true]) {
    const s = install('中断丢失主启动器-' + rollback, { port: 9123 });
    const run = { yes: true, noStop: true };
    const cut = await go(s, { ...run, dieAtCopy: 4 });
    assert.deepEqual([cut.code, versionAt(s.prev)], [99, 'v1'], cut.text);
    fs.unlinkSync(path.join(s.old, DESKTOP));
    const unchanged = preserveTree(s.old);
    const wrong = await go(s, { ...run, pack: 'cloud', rollback });
    assert.equal(wrong.code, 2, wrong.text);
    unchanged();
    const retried = await go(s, { ...run, rollback });
    const want = rollback ? 'v1' : 'v2';
    assert.deepEqual([retried.code, versionAt(s.old), launcherAt(retried.text, DESKTOP), fs.existsSync(s.busy)],
      [0, want, want + ':9123', false], retried.text);
    fs.unlinkSync(path.join(s.old, DESKTOP));
    const missing = await go(s, { ...run, rollback });
    assert.equal(missing.code, 2, missing.text);
    put(s.busy, 'hasBackup=1\r\nstopFlag=0\r\n');
    put(path.join(s.prev, 'root', DESKTOP), '损坏');
    const invalid = preserveTree(s.old);
    const refused = await go(s, { ...run, rollback });
    assert.equal(refused.code, 2, refused.text);
    invalid();
  }
});

test('仅更新运行时或单个程序文件时也要备份紧邻的上一版，重复升级不能覆盖它', options, async () => {
  for (const [rel, tag] of [['runtime/node/node.exe', '运行时'], ['app/only-v2.txt', '单个程序文件']]) {
    const s = install(tag + '单独变化');
    const run = { yes: true, noStop: true };
    assert.equal((await go(s, run)).code, 0);
    const file = path.join(s.old, rel);
    put(file, rel.endsWith('.exe') ? 'r'.repeat(fs.statSync(file).size) : '程序长度改变');
    const original = path.join(base, '原' + tag);
    fs.copyFileSync(file, original);
    for (let i = 0; i < 2; i++) {
      const r = await go(s, run);
      assert.equal(r.code, 0, r.text);
      assert.ok(sameBytes(path.join(s.prev, rel), original));
      assert.ok(sameBytes(file, path.join(packs.desktop, 'payload', rel)));
    }
    const back = await go(s, { ...run, rollback: true });
    assert.equal(back.code, 0, back.text);
    assert.ok(sameBytes(file, original));
  }
});

test('压缩包名带方括号时按字面核对，清单不符或目标为目录时保留旧包和相邻文件', { skip: !windows }, () => {
  const packer = fileURLToPath(new URL('../../../../发行工具/_pack-zip.ps1', import.meta.url));
  const dir = path.join(base, '打包验证');
  const src = path.join(dir, '更新 [20]');
  const dest = src + '.zip';
  const adjacent = path.join(dir, '更新 2.zip');
  const sample = path.join(dir, '邻居原件');
  put(adjacent, '保留相邻文件');
  fs.copyFileSync(adjacent, sample);
  put(path.join(src, 'p/start.cmd'), '@echo off\r\n');
  put(path.join(src, 'payload/item.txt'), 'xyz');
  put(path.join(src, 'payload-manifest.txt'), '# test\r\nsize=3\titem.txt\r\n');
  // 组件夹具只核实 ZIP 文件名和清单，不依赖完整安装包。5.1 不能自动转交本机 pwsh。
  const sys = path.join(process.env.SystemRoot!, 'System32');
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (['path', 'psmodulepath'].includes(key.toLowerCase())) delete env[key];
  env.PATH = [sys, path.join(sys, 'WindowsPowerShell/v1.0')].join(path.delimiter);
  const run = (target: string) => spawnSync(shell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', packer,
    '-Pkg', src, '-Zip', target, '-ComponentOnly', '-StartName', 'p/start.cmd',
  ], { env, windowsHide: true, timeout: 60_000 }).status;
  assert.equal(run(dest), 0);
  assert.ok(fs.statSync(dest).size > 0 && sameBytes(sample, adjacent));
  assert.equal(run(dest), 0, '允许验证后替换同名旧包');
  const previous = path.join(dir, '上次可用包');
  fs.copyFileSync(dest, previous);
  const folder = path.join(dir, '同名目录.zip');
  fs.mkdirSync(folder);
  assert.equal(run(folder), 1);
  assert.deepEqual(fs.readdirSync(folder), []);
  put(path.join(src, 'payload/extra.txt'), '未登记');
  assert.equal(run(dest), 1);
  assert.ok(sameBytes(previous, dest) && sameBytes(sample, adjacent));
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.partial')), []);
});
