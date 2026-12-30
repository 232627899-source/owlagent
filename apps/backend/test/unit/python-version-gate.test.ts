/**
 * C26（2026-09-06）· Python 版本口径自洽闸的行为测试。
 *
 * 全部在**夹具仓库**上跑：造一份最小仓库（pyproject / .python-version / README / CI 矩阵），
 * 往里注入一处违例，看闸红不红；违例撤掉再看它转绿。绝不 grep 闸自己的源码——
 * 「源码里写了那串字」证明不了「那条判据真的在判」。
 *
 * 夹具是 git 仓库：闸的扫描范围是「git 认识的源码」，不 git init 的话它只会如实报「拿不到范围、跳过」，
 * 那样就测不到「未登记出现点当场红」这条最重要的判据了。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GATE = path.join(root, 'scripts', 'python-version-gate.mjs');

type GateOut = { violations: string[]; skipped: string[]; floor: string | null; suggested: string | null };

function runGate(fixture: string): { out: GateOut; status: number | null } {
  const r = spawnSync('node', [GATE, '--root', fixture, '--json'], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  const text = (r.stdout || '').trim();
  assert.ok(text.startsWith('{'), `闸没输出 json：stdout=${text.slice(0, 200)} stderr=${(r.stderr || '').slice(0, 300)}`);
  return { out: JSON.parse(text) as GateOut, status: r.status };
}

const README_OK = '# 夹具\n\n环境要求：Node.js 22 及以上；Python 3.10 及以上（官方验证版本 3.11）。\n';
const PYPROJECT_OK = '[project]\nname = "x"\nrequires-python = ">=3.10"\n';

/** 造一份最小仓库并 git init（闸按「git 认识的源码」定范围）。files 覆盖默认四件。 */
function makeFixture(files: Record<string, string | null> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-pyver-'));
  const all: Record<string, string | null> = {
    'engine/pyproject.toml': PYPROJECT_OK,
    'engine/.python-version': '3.11\n',
    'README.md': README_OK,
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    if (body === null) continue;
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', shell: false });
  git('init', '-q');
  git('add', '-A');
  return dir;
}

const cleanup = (d: string) => fs.rmSync(d, { recursive: true, force: true });

test('口径齐整的仓库：闸通过，且真读到了两份真源', () => {
  const dir = makeFixture();
  try {
    const { out, status } = runGate(dir);
    assert.deepEqual(out.violations, [], '齐整的仓库不该有违例：\n' + out.violations.join('\n'));
    assert.equal(status, 0);
    assert.equal(out.floor, '3.10', '没读到硬地板');
    assert.equal(out.suggested, '3.11', '没读到建议版本');
  } finally { cleanup(dir); }
});

test('★默认拒绝：在任意一份新文件里写下版本口径 → 当场红并点名；撤掉 → 转绿', () => {
  const dir = makeFixture();
  const sneaky = path.join(dir, 'scripts', 'installer.ps1');
  try {
    fs.mkdirSync(path.dirname(sneaky), { recursive: true });
    // 「第 N 处」就是这样自己撞上来的：闸没有「盯住已知那四处」的名单，它盯的是全量源码。
    fs.writeFileSync(sneaky, '# 安装脚本\nWrite-Host "需要 Python 3.12 才能跑引擎"\n', 'utf8');
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    const red = runGate(dir);
    assert.equal(red.status, 1, '新写下一处版本口径必须红');
    assert.ok(red.out.violations.some((v) => v.includes('scripts/installer.ps1') && v.includes('没有登记角色')),
      '违例里必须点名那份文件与行号：\n' + red.out.violations.join('\n'));

    fs.rmSync(sneaky);
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    const green = runGate(dir);
    assert.deepEqual(green.out.violations, [], '撤掉之后必须转绿（否则上面那条证明不了是它红的）');
    assert.equal(green.status, 0);
  } finally { cleanup(dir); }
});

test('★默认拒绝·没有版本窗口：陈旧口径（低于地板的旧数）同样当场红', () => {
  // 返工前判据是 /3\.(9|1[0-9])/ ——一个 3.9~3.19 的枚举窗口。端到端实测：往仓库里放一句
  // 「本机必须装 Python 3.8 以上才跑得起引擎」，闸打印「扫到 26 处 … 各处口径自洽」并退 0，
  // 与不放这份文件时一个数都不差。而闸自己当时的★默认拒绝只用 3.12（正落在窗口内），永远验不出来。
  // 这里逐个版本形状地钉：窗口外的旧数、窗口外的新数、以及 2 系列，一个都不许穿过。
  for (const ver of ['3.8', '2.7', '3.20', '4.0']) {
    const dir = makeFixture();
    const sneaky = path.join(dir, 'scripts', 'installer.ps1');
    try {
      fs.mkdirSync(path.dirname(sneaky), { recursive: true });
      fs.writeFileSync(sneaky, `# 安装脚本\nWrite-Host "需要 Python ${ver} 才能跑引擎"\n`, 'utf8');
      spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
      const { out, status } = runGate(dir);
      assert.equal(status, 1, `写下 Python ${ver} 必须红（版本区间窗口就是枚举，枚举之外的数会静默穿过）`);
      assert.ok(out.violations.some((v) => v.includes('scripts/installer.ps1') && v.includes(ver) && v.includes('没有登记角色')),
        `违例里要点名文件与那个版本号 ${ver}：\n` + out.violations.join('\n'));
    } finally { cleanup(dir); }
  }
});

test('★形状登记贴着 token 判：同一行混进耗时/容量，陈旧口径照样红（不许整行放行）', () => {
  const dir = makeFixture();
  const sneaky = path.join(dir, 'scripts', 'installer.ps1');
  try {
    fs.mkdirSync(path.dirname(sneaky), { recursive: true });
    // 「它压根不是版本号」那几条登记（IP / 耗时 / 容量 …）如果按行放行，这一行就整行免检了。
    fs.writeFileSync(sneaky, '# 安装脚本\nWrite-Host "Python 3.8 起冷启动省 0.5s、装包占 3.8GB"\n', 'utf8');
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    const { out, status } = runGate(dir);
    assert.equal(status, 1, '同一行里的耗时/容量不许把那个陈旧版本号一起赦免');
    assert.ok(out.violations.some((v) => v.includes('installer.ps1') && v.includes('3.8') && v.includes('没有登记角色')),
      '要点名的是那个版本号本身：\n' + out.violations.join('\n'));
    // 而且只该红一条：0.5（耗时）与 3.8GB（容量）都已按形状登记，不该跟着一起报。
    assert.equal(out.violations.filter((v) => v.includes('installer.ps1')).length, 1,
      '耗时与容量按形状登记后不该再报违例：\n' + out.violations.join('\n'));
  } finally { cleanup(dir); }
});

test('不是版本号的那几种（IP / 耗时 / 容量 / 第三方库版本）不误报', () => {
  const dir = makeFixture();
  const noise = path.join(dir, 'scripts', 'noise.ts');
  try {
    fs.mkdirSync(path.dirname(noise), { recursive: true });
    fs.writeFileSync(noise, [
      "// python 子进程回环地址 127.0.0.1:3067",
      "// 复用 python 启动，每轮省 ~0.4-0.5s",
      "// python 侧的包占 3.8GB，覆盖率 99.5%",
      "// python-somelib 1.2.0 的行为（第 4.4 节）",
      '', // 结尾空行
    ].join('\n'), 'utf8');
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    const { out, status } = runGate(dir);
    assert.deepEqual(out.violations, [], '这些都不是解释器版本口径，不该判红：\n' + out.violations.join('\n'));
    assert.equal(status, 0);
  } finally { cleanup(dir); }
});

test('★自洽：README 只写验证版本、不写硬地板 → 红（读者会以为低版本不能用）', () => {
  const dir = makeFixture({ 'README.md': '# 夹具\n\n环境要求：Node.js 22 及以上；Python 3.11（用于引擎能力）。\n' });
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1);
    assert.ok(out.violations.some((v) => v.includes('没写硬地板')), '要说清缺的是硬地板：\n' + out.violations.join('\n'));
  } finally { cleanup(dir); }
});

test('★自洽：建议版本低于硬地板 → 红', () => {
  const dir = makeFixture({
    'engine/pyproject.toml': '[project]\nrequires-python = ">=3.12"\n',
    'README.md': '# 夹具\n\n环境要求：Node.js 22 及以上；Python 3.12 及以上（官方验证版本 3.11）。\n',
  });
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1);
    assert.ok(out.violations.some((v) => v.includes('低于硬地板')), out.violations.join('\n'));
  } finally { cleanup(dir); }
});

test('★自洽：CI 矩阵没跑建议版本 → 红（建议版本没人真跑＝等于没建议）', () => {
  const dir = makeFixture({ '.github/workflows/verify.yml': "name: verify\njobs:\n  x:\n    strategy:\n      matrix:\n        include:\n          - name: minimum\n            python: '3.10'\n          - name: other\n            python: '3.12'\n" });
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1);
    assert.ok(out.violations.some((v) => v.includes('CI 矩阵没跑建议版本')), out.violations.join('\n'));
  } finally { cleanup(dir); }
});

test('★自洽：CI 矩阵没跑硬地板 → 红（最低支持版不能被其他版本替代）', () => {
  const dir = makeFixture({ '.github/workflows/verify.yml': "name: verify\njobs:\n  x:\n    strategy:\n      matrix:\n        include:\n          - name: shipped\n            python: '3.11'\n" });
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1);
    assert.ok(out.violations.some((v) => v.includes('CI 矩阵没跑硬地板')), out.violations.join('\n'));
  } finally { cleanup(dir); }
});

test('CI 文件不在（干净克隆的常态）→ 如实跳过那条腿，不判红也不假装通过', () => {
  const dir = makeFixture(); // 没造 .github/workflows/verify.yml
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 0, 'CI 文件不入库是常态，缺了不该红');
    assert.ok(out.skipped.some((s) => s.includes('verify.yml') && s.includes('跳过')),
      '必须如实记一笔「这条腿跳过了」，而不是一声不吭当它过了：\n' + JSON.stringify(out.skipped));
  } finally { cleanup(dir); }
});

test('matrix.include 同时覆盖硬地板与随包版时那条腿真比过', () => {
  const dir = makeFixture({ '.github/workflows/verify.yml': "name: verify\njobs:\n  x:\n    strategy:\n      matrix:\n        include:\n          - name: minimum\n            node: 22.19.0\n            python: '3.10'\n          - name: shipped\n            node: 24\n            python: '3.11'\n" });
  try {
    const { out, status } = runGate(dir);
    assert.deepEqual(out.violations, [], out.violations.join('\n'));
    assert.equal(status, 0);
    assert.ok(!out.skipped.some((s) => s.includes('verify.yml')), 'CI 文件在场时不该再报「跳过」——那样这条腿就永远不生效了');
  } finally { cleanup(dir); }
});

test('兼容矩阵验收记录按历史事实登记，不改写现行支持口径', () => {
  const dir = makeFixture({
    'README.md': README_OK + '\n- **最低版本有真实验收依据**：Node.js 最低版本明确为 **22.19.0**；Python 3.10 与 3.11 分别完成全量测试，覆盖当前引擎代码。\n',
  });
  try {
    const { out, status } = runGate(dir);
    assert.deepEqual(out.violations, [], out.violations.join('\n'));
    assert.equal(status, 0);
  } finally { cleanup(dir); }
});

test('pip install 派生的 build/egg-info 不当成第二份版本口径', () => {
  const dir = makeFixture({
    'engine/build/lib/probe.py': '# 生成副本里的旧字样：Python 3.8\n',
    'engine/owlagent_engine.egg-info/PKG-INFO': 'Requires-Python: >=3.8\n',
  });
  try {
    const { out, status } = runGate(dir);
    assert.deepEqual(out.violations, [], out.violations.join('\n'));
    assert.equal(status, 0);
  } finally { cleanup(dir); }
});

test('防空转：真源全没了 → 红在「读不到」，而不是「没有违例」', () => {
  const dir = makeFixture({ 'engine/pyproject.toml': null, 'engine/.python-version': null, 'README.md': null });
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1, '什么都读不到时必须红——扫不到还全绿是最难发现的一种假绿');
    assert.ok(out.violations.some((v) => v.includes('门禁空转') || v.includes('读不到')), out.violations.join('\n'));
  } finally { cleanup(dir); }
});

// ══ 2026-09-07 第二轮返工补：**扫描范围原来比它自称的小两截** ═══════════════════════════
// ① 非 ASCII 路径：git ls-files 没加 -z、也没设 core.quotepath=false，中文路径回来的是 C 转义
//    带引号的形态，扩展名一并被引号带歪，整份文件从扫描范围里消失（本仓今天 10 条，含两支启动器 .cmd）。
// ② 「是不是文本」是一份扩展名名字清单：.sh / .vbs / .lock 一律不扫，而 engine/requirements.lock 就是 .lock。
// 下面两条各造一次真样本：同一句话换个文件名 / 换个后缀，闸必须照样看得见。
test('★扫描范围·非 ASCII 文件名：中文名文件里的陈旧口径照样当场红；撤掉 → 转绿', () => {
  const dir = makeFixture();
  const sneaky = path.join(dir, '双击看首屏.cmd'); // 与本仓真实存在的启动器同名形态
  try {
    fs.writeFileSync(sneaky, '@echo off\r\nrem 启动检查：本机必须装 Python 3.8 以上才跑得起引擎\r\n', 'utf8');
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    const red = runGate(dir);
    assert.equal(red.status, 1, '中文名文件里的版本口径必须看得见——启动器恰恰最容易写下这句话');
    assert.ok(red.out.violations.some((v) => v.includes('双击看首屏.cmd') && v.includes('3.8')),
      '违例要点名那份中文名文件：\n' + red.out.violations.join('\n'));

    fs.rmSync(sneaky);
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    assert.deepEqual(runGate(dir).out.violations, [], '撤掉之后必须转绿');
  } finally { cleanup(dir); }
});

test('★扫描范围·「是不是文本」按形状认：.sh / .vbs / .lock 里的口径照样红，二进制不扫', () => {
  for (const [name, body] of [['install.sh', '# 需要 Python 3.7\n'], ['setup.vbs', "' 需要 Python 3.6\n"], ['requirements.lock', 'python==3.5\n']] as const) {
    const dir = makeFixture();
    try {
      fs.writeFileSync(path.join(dir, name), body, 'utf8');
      spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
      const { out, status } = runGate(dir);
      assert.equal(status, 1, `${name} 里的版本口径必须看得见（扩展名清单式判据挡不住没想到的后缀）`);
      assert.ok(out.violations.some((v) => v.includes(name)), `要点名 ${name}：\n` + out.violations.join('\n'));
    } finally { cleanup(dir); }
  }
  // 反面：二进制文件不扫（判据是形状——开头一截里有 NUL），别把 .docx 里的字节当口径声明
  const dir = makeFixture();
  try {
    // 开头一截里真的带 NUL 字节——这才是「二进制」的形状判据，不是靠后缀名
    fs.writeFileSync(path.join(dir, 'doc.bin'), Buffer.concat([Buffer.from('Python 3.9 ', 'utf8'), Buffer.from([0, 1, 2])]));
    spawnSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', shell: false });
    assert.deepEqual(runGate(dir).out.violations, [], '带 NUL 的二进制不该被当成口径声明');
  } finally { cleanup(dir); }
});


const handoff = '换机开发说明.md';
const unixManifest = '发行工具/unix-runtimes.json';
const animation = '本地多模态/engines/animation3d/';
const ciPath = '.github/workflows/verify.yml';
const currentDev = {
  'engine/.python-version': '3.14\n',
  'README.md': README_OK.replace('官方验证版本 3.11', '官方验证版本 3.14'),
  [ciPath]: "matrix:\n  python: ['3.10', '3.11', '3.14']\n",
};

test('Windows 打包和升级只登记具体历史记录，当前声明、过期随包注释和同行新增版本都要核对', () => {
  const build = '发行工具/_build-package.ps1';
  const verify = '发行工具/_verify-upgrade.ps1';
  const history = '#   版本号不写死（2026-09-24 随包 Python 3.11.9 → 3.14.7）：按运行时里那个 python3xx.dll 认出版本，._pth / 标准库压缩包跟着它的名字走；';
  const step = 'Step "4.25/8 核对可选渲染组件来源并按锁安装文档 Python 库"';
  const dir = makeFixture({
    ...currentDev,
    [build]: [history, step].join('\n'),
    [verify]: '#   版本号不写死（2026-09-24 随包 3.11.9 → 3.14.7）：认和 python3xx.dll 同名的那份 ._pth；旧版本的 ._pth 必须已被镜像清掉（只许剩一份）。',
  });
  try {
    assert.deepEqual(runGate(dir).out.violations, []);
    fs.writeFileSync(path.join(dir, build), [
      history.replace('3.14.7', '3.14.6'),
      step + ' # Python 3.8',
      '#   engine\\.venv 是开发机的 Python 3.10 虚拟环境（随包 Python 是 3.11，永远加载不到），此前被整个拷进四个交付物：',
      '$bundledPython = "3.12.1"',
    ].join('\n'));
    const red = runGate(dir);
    assert.equal(red.status, 1);
    for (const [line, token] of [[1, '3.14.6'], [2, '3.8'], [3, '3.11'], [4, '3.12.1']]) {
      assert.ok(red.out.violations.some((v) => v.includes(build + ':' + line + ' ') && v.includes('「' + token + '」')));
    }
  } finally { cleanup(dir); }
});

test('兼容分支和 PowerShell 注释的数字不得掩盖另一条 Python 要求', () => {
  const engine = 'scripts/engine-python.mjs';
  const fallback = 'engine/owlagent_engine/filewrite.py';
  const safe = 'engine/owlagent_engine/fsafety.py';
  const note = '// 给 PowerShell 用：直接代跑。把路径打印出去再让它读，5.1 会按本机代码页解码，目录名有中文就错。';
  const dir = makeFixture({
    ...currentDev,
    [engine]: note,
    [fallback]: '# Python 3.10 / 3.11 尚无 isjunction。只看目录联接本身的标记，不跟随到目标。',
    [safe]: '# 用行首断言和前瞻捕获锁定第一处，避免含数千个重复词的行反复从头扫到尾。兼容 Python 3.10。',
  });
  try {
    assert.deepEqual(runGate(dir).out.violations, []);
    fs.writeFileSync(path.join(dir, engine), note + ' 要求 Python 3.8。');
    fs.writeFileSync(path.join(dir, fallback), '# Python 3.10 / 3.8 尚无 isjunction。只看目录联接本身的标记，不跟随到目标。');
    fs.writeFileSync(path.join(dir, safe), '# 兼容 Python 3.8。');
    const red = runGate(dir);
    assert.equal(red.status, 1);
    for (const f of [engine, fallback, safe]) {
      assert.ok(red.out.violations.some((v) => v.startsWith(f + ':') && v.includes('「3.8」')));
    }
  } finally { cleanup(dir); }
});

test('移交说明分别核对 Mac/Linux 下限、建议版本、Windows 命令与历史环境', () => {
  const unix = '需要 macOS 14 或 glibc 2.28 以上的 Linux，Node.js 22.19.0 以上，Python 3.10 以上（建议 3.14）。';
  const win = '本次验证使用 Node.js 24.15.0、npm 11.12.1 和 Python 3.14.7 x64。根项目要求 Node.js 22.19.0 或更高。';
  const command = 'py -3.14 -m venv engine\\.venv';
  const note = '如果没有安装 Python 启动器，把第一行的 `py -3.14` 换成指向 Python 3.14 的 `python.exe`。';
  const dir = makeFixture({ ...currentDev, [handoff]: [unix, win, command, note].join('\n') });
  try {
    const good = runGate(dir);
    assert.equal(good.status, 0);
    assert.deepEqual(good.out.skipped, []);
    fs.writeFileSync(path.join(dir, handoff), [
      unix.replace('Python 3.10', 'Python 3.11').replace('建议 3.14', '建议 3.12'),
      win.replace('3.14.7', '3.14.6'),
      command.replace('3.14', '3.13'),
      note.replace('指向 Python 3.14', '指向 Python 3.11'),
    ].join('\n'));
    const red = runGate(dir);
    assert.equal(red.status, 1);
    for (const [line, reason] of [[1, '硬地板 3.10'], [1, '建议版本 3.14'], [2, '「3.14.6」'], [3, '建议版本 3.14'], [4, '建议版本 3.14']]) {
      assert.ok(red.out.violations.some((v) => v.startsWith(handoff + ':' + line + ' ') && v.includes(String(reason))));
    }
  } finally { cleanup(dir); }
});

function unixFixture() {
  const targets: Record<string, { file: string; url: string }> = {};
  for (const [key, platform] of Object.entries({
    'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin',
    'linux-arm64': 'aarch64-unknown-linux-gnu', 'linux-x64': 'x86_64-unknown-linux-gnu',
  })) {
    const file = 'cpython-3.14.11+20261215-' + platform + '-install_only_stripped.tar.gz';
    targets[key] = { file, url: '/20261215/' + file.replace('+', '%2B') };
  }
  return { python: { version: '3.14.11', release: '20261215', targets } };
}

test('Unix 发行清单必须覆盖四个目标，主次版本须与建议版一致，同一补丁版本须同时出现在清单、文件和地址', () => {
  const manifest = unixFixture();
  const dir = makeFixture({ ...currentDev, [unixManifest]: JSON.stringify(manifest, null, 2) });
  try {
    assert.deepEqual(runGate(dir).out.violations, []);
    const targets = manifest.python.targets;
    targets['darwin-x64'].url = targets['darwin-x64'].url.replace('3.14.11', '3.14.10');
    targets['darwin-arm64'].file = targets['darwin-x64'].file;
    targets['linux-arm64'].file = targets['linux-arm64'].file.replace('3.14.11', '3.14.9');
    delete targets['linux-x64'];
    fs.writeFileSync(path.join(dir, unixManifest), JSON.stringify(manifest, null, 2));
    const drift = runGate(dir);
    assert.equal(drift.status, 1);
    for (const target of ['darwin-x64', 'darwin-arm64', 'linux-arm64', 'linux-x64']) {
      assert.ok(drift.out.violations.some((v) => v.includes(unixManifest) && v.includes(target)));
    }
    const stale = unixFixture();
    stale.python.version = '3.13.11';
    fs.writeFileSync(path.join(dir, unixManifest), JSON.stringify(stale, null, 2));
    assert.ok(runGate(dir).out.violations.some((v) => v.includes(unixManifest) && v.includes('建议版本 3.14')));
  } finally { cleanup(dir); }
});

test('三维组件路径与库版本逐项登记，不能放过相邻声明、替换库版本或同名副本', () => {
  const bundle = animation + 'bundle.json';
  const docs = animation + 'docs/版本和来源.txt';
  const copy = animation + 'app/bundle.json';
  const component = '"python": "runtime/blender/5.2/python/bin/python.exe",';
  const libs = 'Blender 自带的 Python 3.13.13 也在里面（runtime\\blender\\5.2\\python\\），连同 numpy 2.3.4、zstandard 0.25.0、requests 2.32.3 等，各自的许可在 runtime\\blender\\license\\ 里。';
  const dir = makeFixture({ ...currentDev, [bundle]: component, [docs]: libs, [copy]: '' });
  try {
    assert.deepEqual(runGate(dir).out.violations, []);
    fs.writeFileSync(path.join(dir, bundle), component + ' "enginePython": "3.8"');
    fs.writeFileSync(path.join(dir, docs), libs.replace('2.3.4', '2.3.5').replace('3.13.13', '3.13.12'));
    fs.writeFileSync(path.join(dir, copy), component);
    const red = runGate(dir);
    assert.equal(red.status, 1);
    assert.equal(red.out.violations.length, 4);
    for (const [file, version] of [[bundle, '3.8'], [docs, '2.3.5'], [docs, '3.13.12'], [copy, '5.2']]) {
      assert.ok(red.out.violations.some((v) => v.startsWith(file + ':') && v.includes('「' + version + '」')));
    }
  } finally { cleanup(dir); }
});

test('README 中更长的版本号不能冒充下限，CI 注释也不能代替实际矩阵', () => {
  const dir = makeFixture({
    'README.md': README_OK.replace('3.10', '3.100').replace('3.11', '3.110'),
    [ciPath]: "matrix:\n  python: ['3.10'] # Python 3.11\n",
  });
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1);
    for (const reason of ['没写硬地板 3.10', '没写官方验证版本 3.11', 'CI 矩阵没跑建议版本 3.11']) {
      assert.ok(out.violations.some((v) => v.includes(reason)), out.violations.join('\n'));
    }
  } finally { cleanup(dir); }
});

test('真仓库：当前仓库口径自洽（这条一红，说明有人改了某处版本号没同步其余）', () => {
  const r = spawnSync('node', [GATE, '--json'], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  const out = JSON.parse((r.stdout || '{}').trim()) as GateOut;
  assert.deepEqual(out.violations, [], '本仓 Python 版本口径不自洽：\n' + (out.violations || []).join('\n'));
  assert.equal(r.status, 0);
});
