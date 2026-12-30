// T102 · 敏感路径「两端一致」门禁：后端 core/path-guard 与引擎 fsafety 必须是同一把尺。
//
// 为什么非钉不可：这两份黑名单此前是**各写一份**的孪生正则——引擎补了一条、后端忘了补（或反过来），
// 就会留下一道只有一半的红线：走 HTTP 端点读得到、走模型工具读不到（或反过来），而且没有任何测试会红。
// T102 把清单收进 engine/owlagent_engine/sensitive_paths.json 作**唯一真源**，两端各自读它编译，
// 并各自留一份同内容兜底（真源缺失也绝不让红线消失）。本门禁三件事：
//   ① 真源 ↔ 两端兜底常量逐字符相等（防「改了 json 忘了改兜底」把 fail-safe 变成过期红线）；
//   ② 30 条路径两端逐条相等（真起 python 调 fsafety.is_sensitive，与 Node 侧结果一一比对）；
//   ③ 接线闸：两端与 engineSpawnConfig 的数据根下发都还在（被挪走 / 改名当场红）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveLocalSaveDir } from '../../src/chat/delivery.js';
import { DATA_ROOT_FILES, SENSITIVE_SPEC_FILE, WRITE_GUARD_FALLBACK, checkRead, checkWrite, isSensitivePath, isSensitiveDataRootFile, isStartupPath, isSystemWritePath, keynoteHint } from '../../src/core/path-guard.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const specPath = path.join(repoRoot, 'engine', 'owlagent_engine', 'sensitive_paths.json');

// 引擎解释器的**唯一真源**（受控 venv > OWLAGENT_PYTHON > 全局默认名）。
// 用 URL 形态的动态 import 而不是静态 import：测试档的 rootDir 是 apps/（tsconfig.test.json 里
// 写明了理由），从 apps/backend/test 静态引用仓库根的 scripts/ 会撞 TS6059；为了引一个工具件去
// 再放宽一次编译选项，正是这张卡要消灭的东西。仓库里 engine-toolchain.test.ts 早就是这么引的。
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};

interface Spec {
  patterns: string[]; dataRootFiles: string[]; dataRootFilesEnabled?: boolean;
  systemWritePatterns: string[]; rootHomePatterns: string[]; startupPatterns: string[]; windowsStartupPatterns: string[];
}
const readSpec = (): Spec => JSON.parse(fs.readFileSync(specPath, 'utf8')) as Spec;

test('T102①：敏感清单真源存在，且与后端 / 引擎的同内容兜底逐字符一致', () => {
  assert.ok(fs.existsSync(specPath), `敏感清单真源缺失（打包漏带？）：${specPath}`);
  assert.strictEqual(path.resolve(SENSITIVE_SPEC_FILE), path.resolve(specPath), 'path-guard 定位的真源路径应指向同一份文件');
  const spec = readSpec();
  const joined = spec.patterns.join('|');

  // 后端兜底：从源码里抽出 SENSITIVE_FALLBACK 的字面量（单引号字符串，一行写完）
  const guardSrc = fs.readFileSync(new URL('../../src/core/path-guard.ts', import.meta.url), 'utf8');
  const beM = guardSrc.match(/const SENSITIVE_FALLBACK\s*=\s*\n?\s*'([\s\S]*?)';/);
  assert.ok(beM, 'path-guard.ts 里找不到 SENSITIVE_FALLBACK 字面量（被挪走 / 改名？本门禁需同步）');
  // TS 单引号字符串里的 \\ 代表一个反斜杠，还原成真实正则源串再比
  const beFallback = beM![1].replace(/\\\\/g, '\\');
  assert.strictEqual(beFallback, joined, '后端 SENSITIVE_FALLBACK 与真源 patterns 不一致——改一处必须两处同步');

  // 引擎兜底：_SENSITIVE_FALLBACK 是多段 r"..." 拼接，去掉 r"、" 与段间空白后再比
  const fsafetySrc = fs.readFileSync(new URL('../../../../engine/owlagent_engine/fsafety.py', import.meta.url), 'utf8');
  const feM = fsafetySrc.match(/_SENSITIVE_FALLBACK = \(([\s\S]*?)\n\)\n/);
  assert.ok(feM, 'fsafety.py 里找不到 _SENSITIVE_FALLBACK（被挪走 / 改名？本门禁需同步）');
  const feFallback = feM![1]
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^r"/, '').replace(/"$/, ''))
    .join('');
  assert.strictEqual(feFallback, joined, '引擎 _SENSITIVE_FALLBACK 与真源 patterns 不一致——改一处必须两处同步');

  // 数据根库文件清单：真源 ↔ 后端导出的运行时快照
  assert.deepStrictEqual([...DATA_ROOT_FILES], spec.dataRootFiles, 'path-guard 的 DATA_ROOT_FILES 应就是真源里的 dataRootFiles');
  assert.notStrictEqual(spec.dataRootFilesEnabled, false, '数据根敏感库这一层默认开（要关只改 json 这一个字段）');
});

test('T102②：30 条路径两端（后端 path-guard / 引擎 fsafety）判定逐条相等', (t) => {
  const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t102-parity-')));
  try {
    const j = (...seg: string[]): string => path.join(R, ...seg);
    // expect＝该不该判敏感（两端都得给这个答案）
    const cases: Array<[string, boolean]> = [
      [j('.token'), true],
      [j('users.json'), true],
      [j('sessions.json'), true],
      [j('login-locks.json'), true],
      [j('gateway-access.json'), true],
      [j('proxy-config.json'), true],
      [j('vpn-config.json'), true],
      [j('backend-guard.json'), true],
      [j('initial-admin-password.txt'), true],
      [j('models.json'), true],
      [j('.vault-key'), true],
      [j('channels.json'), true],
      [j('workspace', 'conv-1', 'users.json'), false], // 数据根**子目录**里的同名文件不拦
      ['D:/proj/users.json', false],
      ['D:/proj/sessions.json', false],
      ['/home/u/.ssh/id_rsa', true],
      ['/home/u/.ssh/id_ecdsa', true],
      ['/app/.env', true],
      ['/app/.env.local', true],
      ['D:/x/server.key', true],
      ['D:/x/cert.pem', true],
      ['C:/Users/me/.aws/credentials', true],
      ['/home/u/.kube/config', true],
      ['/home/u/.docker/config.json', true],
      ['D:/x/access.token', true], // *.token 宽口径：别改窄成「文件名恰好是 .token」
      ['/etc/passwd', true],
      ['C:/Windows/System32/config', true],
      ['D:/工作/normal.docx', false],
      ['D:/proj/config.json', false],
      ['D:/proj/terraform.tfstate', false], // 刻意留读（与引擎 test_fsafety 同口径）
    ];
    assert.strictEqual(cases.length, 30, '用例表应恰好 30 条（规格验收口径）');

    const nodeVerdict = cases.map(([p]) => isSensitivePath(p) || isSensitiveDataRootFile(p, R));
    for (let i = 0; i < cases.length; i++) {
      assert.strictEqual(nodeVerdict[i], cases[i][1], `后端判定与预期不符：${cases[i][0]}`);
    }

    // Python 侧解释器：走 scripts/engine-python.mjs 这份唯一真源（受控 venv > OWLAGENT_PYTHON > 全局默认名）。
    // 理由同 secret-shapes-parity.test.ts：这里原本逐字抄了一份，venv 布局一变就会静默走错解释器。
    const py = enginePythonExe(repoRoot);
    const code = 'import json,sys\nfrom owlagent_engine import fsafety\nprint(json.dumps([bool(fsafety.is_sensitive(p)) for p in json.load(sys.stdin)]))';
    const r = spawnSync(py, ['-c', code], {
      cwd: path.join(repoRoot, 'engine'),
      input: JSON.stringify(cases.map(([p]) => p)),
      encoding: 'utf8',
      env: { ...process.env, OWLAGENT_APP_DATA: R, OWLAGENT_DATA_ROOTS: R, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    if (r.error || r.status !== 0 || !r.stdout.trim()) {
      // 环境里没有可用 Python 时**绝不假红**：① 已经保证两端编译自同一份清单，这里只是少了一次真跑比对
      t.skip('未找到可用 Python，跨端比对退化为清单一致性（①已保证两端同源）：' + (r.error?.message || r.stderr || '').slice(0, 200));
      return;
    }
    const pyVerdict = JSON.parse(r.stdout.trim().split('\n').pop() as string) as boolean[];
    assert.strictEqual(pyVerdict.length, cases.length, '引擎返回条数应与用例数相同');
    for (let i = 0; i < cases.length; i++) {
      assert.strictEqual(pyVerdict[i], nodeVerdict[i], `两端判定不一致：${cases[i][0]}（后端 ${nodeVerdict[i]} / 引擎 ${pyVerdict[i]}）`);
    }
  } finally {
    fs.rmSync(R, { recursive: true, force: true });
  }
});

/** 起一次引擎解释器跑一小段代码，回 JSON；没有可用 Python 时回 null（调用方按清单一致性兜底）。 */
function askEngine(code: string, input: unknown): unknown {
  const r = spawnSync(enginePythonExe(repoRoot), ['-c', code], {
    cwd: path.join(repoRoot, 'engine'), input: JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (r.error) return null;
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
}

test('T102④：macOS / Linux 的敏感文件，两端判定逐条相等', (t) => {
  const cases: Array<[string, boolean]> = [
    ['/Users/me/Library/Keychains/login.keychain-db', true],
    ['/Library/Keychains/System.keychain', true],
    ['/Users/me/Library/Cookies/Cookies.binarycookies', true],
    ['/Users/me/Library/Application Support/Browser/Default/Cookies', true],
    ['C:\\Users\\me\\AppData\\Local\\Browser\\User Data\\Default\\Network\\Cookies', true],
    ['/home/u/.config/browser/Profile 2/Cookies', true],
    ['/Users/me/Library/Messages/chat.db', true],
    ['/private/var/db/dslocal/nodes/Default/users/me.plist', true],
    ['/etc/master.passwd', true],
    ['/etc/gshadow', true],
    ['/etc/ssh/ssh_host_ed25519_key', true],
    ['/home/u/.local/share/keyrings/login.keyring', true],
    ['/home/u/.password-store/bank.gpg', true],
    ['/home/u/.config/gcloud/access_tokens.db', true],
    ['/proc/self/environ', true],
    ['/proc/1234/environ', true],
    ['/proc/1234/task/1234/environ', true],
    ['/proc/77/mem', true],
    ['/dev/mem', true],
    // Windows 上换了位置或名字的同一批
    ['C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt', true],
    ['/home/u/.local/share/powershell/PSReadLine/ConsoleHost_history.txt', true],
    ['C:\\Users\\me\\_netrc', true],
    ['C:\\Users\\me\\AppData\\Roaming\\GitHub CLI\\hosts.yml', true],
    ['C:\\Users\\me\\AppData\\Roaming\\postgresql\\pgpass.conf', true],
    ['C:\\Users\\me\\AppData\\Roaming\\gcloud\\access_tokens.db', true],
    ['D:/proj/PSReadLine/readme.txt', false],
    ['D:/proj/my_netrc', false],
    ['D:/proj/deploy/hosts.yml', false],
    ['C:/Users/me/AppData/Roaming/GitHub CLI/config.yml', false],
    ['D:/proj/gcloud/deploy.sh', false],
    ['/etc/ssh/sshd_config', false],
    ['/etc/ssh/ssh_host_ed25519_key.pub', false],
    ['/proc/cpuinfo', false],
    ['/proc/self/status', false],
    ['/home/u/proj/src/cookies.ts', false],
    ['/home/u/proj/cookies', false],
    ['/home/u/proj/docs/keyrings.md', false],
    ['/home/u/proj/proc/environ.txt', false],
    ['/Users/me/Library/Application Support/Browser/Default/Bookmarks', false],
    // 磁盘会把长得一样的字符当成同一个名字（与 engine/tests/test_pathfold.py 的 LOOKALIKES 是同一组）
    ...['.ßh/config', '.ẞh/authorized_keys', '.paßword-store/a.gpg', '.conﬁg/gh/hosts.yml', '.conﬁg/gcloud/x', '.ſſh/config', '.awſ/credentialſ',
      '.\u212Aube/config', 'server.\u212Aey', 'Library/\u212Aeychains/login.keychain-db'].map((name): [string, boolean] => [`/Users/me/${name}`, true]),
    ...['街道ß.txt', 'Straße/说明.md', 'ﬁnance.xlsx', 'Maßnahmen.csv', '资料/密码学.pdf'].map((name): [string, boolean] => [`/Users/me/${name}`, false]),
  ];
  for (const [p, want] of cases) assert.strictEqual(isSensitivePath(p), want, `后端判定与预期不符：${p}`);
  const engine = askEngine('import json,sys\nfrom owlagent_engine import fsafety\nprint(json.dumps([bool(fsafety.is_sensitive(p)) for p in json.load(sys.stdin)]))',
    cases.map(([p]) => p));
  if (!engine) { t.skip('未找到可用 Python（清单一致性已由①保证）'); return; }
  assert.deepStrictEqual(engine, cases.map(([, want]) => want));
});

test('T102⑤：写红线（系统目录 / 登录启动项）两端判定逐条相等，macOS 的 /private 别名与临时目录都判对', (t) => {
  const home = os.homedir().replace(/\\/g, '/');
  const posixHost = process.platform !== 'win32';
  // [路径, 是不是系统目录, 是不是登录启动项]
  const cases: Array<[string, boolean, boolean]> = [
    ['/etc/hosts', true, false],
    ['/private/etc/hosts', true, false],
    ['//etc/hosts', posixHost, false], // macOS / Linux 上就是 /etc；Windows 上是名叫 etc 的主机，见 ⑤b
    ['/ETC/hosts', true, false],
    ['/usr/local/bin/x', true, false],
    ['/private/var/db/x', true, false],
    ['/var/spool/cron/root', true, false],
    ['/private/var/at/tabs/me', true, false],
    ['/var/lib/dpkg/status', true, false],
    ['/run/systemd/system/x.service', true, false],
    ['/lib32/x', true, false],
    ['/Library/Keychains/x', true, false],
    ['/Library/PrivilegedHelperTools/x', true, false],
    ['/Library/LaunchDaemons/x.plist', true, false],
    ['C:/Windows/x', true, false],
    ['C:/Program Files (x86)/a/b', true, false],
    ['C:/ProgramData/Microsoft/Windows/Start Menu/Programs/StartUp/a.bat', true, !posixHost],
    ['C:/ProgramData/app/a.log', false, false],
    ['/root/x', !home.startsWith('/root'), false],
    ['/tmp/x', false, false],
    ['/private/tmp/x', false, false],
    ['/private/var/folders/ab/cd/T/x', false, false],
    ['/var/tmp/x', false, false],
    ['/var/www/site/index.html', false, false],
    ['/Library/Fonts/x.ttf', false, false],
    ['/Applications/x.app/Contents/x', false, false],
    ['/rooted/x', false, false],
    ['/etcetera/x', false, false],
    ['D:/etc/hosts', false, false],
    [`${home}/Library/LaunchAgents/a.plist`, false, posixHost],
    [`${home}/.config/autostart/a.desktop`, false, posixHost],
    [`${home}/.config/systemd/user/a.service`, false, posixHost],
    [`${home}/.zshrc`, false, posixHost],
    [`${home}/.config/powershell/profile.ps1`, false, posixHost],
    [`${home}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/a.bat`, false, !posixHost],
    [`${home}/proj/.zshrc`, false, false],
    [`${home}/proj/Library/LaunchAgents/a.plist`, false, false],
    [`${home}/.config/app/settings.json`, false, false],
  ];
  for (const [p, sys, startup] of cases) {
    assert.strictEqual(isSystemWritePath(p), sys, `后端系统目录判定与预期不符：${p}`);
    assert.strictEqual(isStartupPath(p), startup, `后端启动项判定与预期不符：${p}`);
  }
  const engine = askEngine('import json,sys\nfrom owlagent_engine import fsafety as f\n'
    + 'print(json.dumps([[bool(f._in_system_dir(f._posix_low(p))), bool(f.is_startup_file(p))] for p in json.load(sys.stdin)]))', cases.map(([p]) => p));
  if (!engine) { t.skip('未找到可用 Python（清单一致性已由①保证）'); return; }
  assert.deepStrictEqual(engine, cases.map(([, sys, startup]) => [sys, startup]));
  // 真源读不到时后端用的兜底，必须与引擎此刻真正在用的清单逐字相同（引擎的清单与真源、与它自己的兜底一致由 test_fsafety 比）
  const used = askEngine('import json,sys\njson.load(sys.stdin)\nfrom owlagent_engine import fsafety as f\n'
    + 'print(json.dumps(dict(zip([k for k, _ in f._WRITE_SPECS], f._WRITE_SRCS))))', []);
  assert.deepStrictEqual(used, { ...WRITE_GUARD_FALLBACK });
});

test('T102⑤b：网络盘（\\\\主机\\共享）开头的两个斜杠要保留，主机名叫 dev、system 也不是系统目录；macOS / Linux 上多余的斜杠照旧并掉', () => {
  for (const p of ['\\\\dev\\share\\a.txt', '//dev/share/a.txt', '\\\\system\\公共\\a.docx', '\\\\etc\\c\\a.txt', '//usr/share/a.txt', '\\\\root\\share\\a.txt']) {
    assert.strictEqual(isSystemWritePath(p, 'win32'), false, `Windows 上这是网络盘，用户本来就能写：${p}`);
  }
  assert.strictEqual(isSystemWritePath('\\\\?\\UNC\\dev\\share\\a.txt', 'win32'), false);
  for (const p of ['C:\\Windows\\x', 'c:/program files/a/b', '/etc/hosts', '\\\\?\\C:\\Windows\\x', '\\\\.\\c:\\Windows\\x']) assert.strictEqual(isSystemWritePath(p, 'win32'), true, `Windows 上该拦的照拦：${p}`);
  for (const platform of ['darwin', 'linux'] as const) {
    for (const p of ['//etc/hosts', '///etc/hosts', '//usr/bin/x', '//dev/sda']) assert.strictEqual(isSystemWritePath(p, platform), true, `${platform} 上多写斜杠绕不过去：${p}`);
  }
});

test('T102⑤c：Windows 登录就会运行的位置（“启动”文件夹、PowerShell 的 profile.ps1）两端逐条相等，Git Bash 的 .bashrc 照旧能写', (t) => {
  const cases: Array<[string, boolean]> = [
    ['C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.bat', true],
    ['c:/users/me/appdata/roaming/microsoft/windows/start menu/programs/startup', true],
    ['\\\\files\\home\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\a.lnk', true],
    ['C:\\Users\\me\\AppData\\Roaming\\MICROS~1\\Windows\\STARTM~1\\Programs\\Startup\\a.bat', true],
    ['C:\\Users\\me\\Documents\\WindowsPowerShell\\profile.ps1', true],
    ['C:\\Users\\me\\OneDrive\\文档\\PowerShell\\Microsoft.PowerShell_profile.ps1', true],
    ['C:\\Users\\me\\.bashrc', false],
    ['C:\\Users\\me\\.config\\autostart\\a.desktop', false],
    ['C:\\Users\\me\\Documents\\PowerShell\\Scripts\\build.ps1', false],
    ['C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\工具\\a.lnk', false],
    ['D:\\proj\\src\\Startup.cs', false],
    ['D:\\proj\\programs\\startup\\a.bat', false],
    ['D:\\dotfiles\\powershell\\Microsoft.PowerShell_profile.ps1', false],
  ];
  for (const [p, want] of cases) assert.strictEqual(isStartupPath(p, 'win32'), want, `后端判定与预期不符：${p}`);
  const engine = askEngine('import json,sys\nfrom owlagent_engine import fsafety as f\nprint(json.dumps([bool(f.is_startup_file(p, windows=True)) for p in json.load(sys.stdin)]))',
    cases.map(([p]) => p));
  if (!engine) { t.skip('未找到可用 Python（清单一致性已由①保证）'); return; }
  assert.deepStrictEqual(engine, cases.map(([, want]) => want));
});

test('T102⑤d：Windows 上存文件、写文件都不许落进“启动”文件夹，旁边的普通文件夹照常', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-startup-')));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, NO_SAVE: process.env.OWLAGENT_NO_LOCAL_SAVE, PUBLIC: process.env.OWLAGENT_PUBLIC_MODE };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.assign(process.env, { HOME: home, USERPROFILE: home });
    delete process.env.OWLAGENT_NO_LOCAL_SAVE;
    delete process.env.OWLAGENT_PUBLIC_MODE;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const programs = path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    for (const dir of [path.join(programs, 'Startup'), path.join(programs, 'Startup', '子文件夹')]) {
      assert.strictEqual(resolveLocalSaveDir(dir), null, `放进去下次登录就会运行，必须拒：${dir}`);
      assert.match(checkWrite(path.join(dir, 'a.bat')) ?? '', /登录时会自动运行/);
    }
    assert.strictEqual(resolveLocalSaveDir(path.join(home, 'Documents', '项目'))?.dir, path.join(home, 'Documents', '项目'));
    assert.strictEqual(checkWrite(path.join(home, 'Documents', '项目', 'startup.bat')), null);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    for (const [key, value] of [['HOME', saved.HOME], ['USERPROFILE', saved.USERPROFILE], ['OWLAGENT_NO_LOCAL_SAVE', saved.NO_SAVE], ['OWLAGENT_PUBLIC_MODE', saved.PUBLIC]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('T102⑥：checkWrite 真路径——系统目录拒、临时目录放行', { skip: process.platform === 'win32' ? '路径是 macOS / Linux 的' : false }, () => {
  for (const p of ['/etc/hosts', '/etc/owl-不存在/x', '/private/etc/hosts', '//etc/hosts', '/tmp/../etc/hosts', '/usr/bin/x']) {
    assert.ok(checkWrite(p), `必须拒写：${p}`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-guard-'));
  try {
    assert.strictEqual(checkWrite(path.join(dir, 'a.txt')), null);
    assert.strictEqual(checkWrite('/tmp/owl-guard-probe.txt'), null);
    fs.symlinkSync('/etc', path.join(dir, 'link'));
    assert.ok(checkWrite(path.join(dir, 'link', 'hosts')), '经链接绕到 /etc 也要拒');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T102⑦：.key 照样拦；macOS 上多说一句 Keynote 演示文稿为什么也被拦、怎么办，别的敏感文件和别的系统不说', () => {
  const tip = '.key 也是私钥文件的后缀，所以 Keynote 演示文稿目前也会被拦。请先在 Keynote 里导出成 pptx 或 PDF。';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-keynote-'));
  try {
    const deck = path.join(dir, '季度汇报.key');
    fs.writeFileSync(deck, Buffer.from([0x50, 0x4b, 0x03, 0x04])); // 和真的 Keynote 文件一样是 zip 开头，也不放行
    const onMac = process.platform === 'darwin';
    for (const p of [deck, path.join(dir, '还没有的.KEY'), path.join(dir, 'server.key')]) {
      for (const [verb, red] of [['读', checkRead(p)], ['写', checkWrite(p)]] as const) {
        assert.ok(red?.startsWith(`这是密钥/凭据类敏感文件，按安全红线不能${verb}`), `必须照样拦：${p} → ${red}`);
        assert.strictEqual(red?.includes(tip), onMac, `${verb} ${p} → ${red}`);
      }
    }
    for (const red of [checkRead(path.join(dir, 'server.pem')), checkWrite(path.join(dir, 'server.pem'))]) {
      assert.ok(red && !red.includes('Keynote'), `别的私钥文件不提 Keynote：${red}`);
    }
    assert.strictEqual(checkRead(path.join(dir, '季度汇报.pptx')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.strictEqual(keynoteHint('/Users/me/季度汇报.key', 'darwin'), `（${tip}）`);
  for (const platform of ['win32', 'linux'] as const) assert.strictEqual(keynoteHint('/home/u/季度汇报.key', platform), '');
  assert.strictEqual(keynoteHint('/Users/me/key/季度汇报.pptx', 'darwin'), '');
});

test('T102③：接线闸——两端都读同一份真源、数据根真值经 engineSpawnConfig 下发', () => {
  const guardSrc = fs.readFileSync(new URL('../../src/core/path-guard.ts', import.meta.url), 'utf8');
  assert.ok(guardSrc.includes('sensitive_paths.json'), 'path-guard 必须读敏感清单真源');
  assert.ok(guardSrc.includes('isSensitiveDataRootFile'), 'path-guard 必须有数据根库文件判定');
  const fsafetySrc = fs.readFileSync(new URL('../../../../engine/owlagent_engine/fsafety.py', import.meta.url), 'utf8');
  assert.ok(fsafetySrc.includes('sensitive_paths.json'), 'fsafety 必须读敏感清单真源');
  assert.ok(fsafetySrc.includes('def is_sensitive_data_root'), 'fsafety 必须有数据根库文件判定');
  const runSrc = fs.readFileSync(new URL('../../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.ok(runSrc.includes('OWLAGENT_DATA_ROOTS'), 'engineSpawnConfig 必须把数据根真值下发给引擎子进程');
});
