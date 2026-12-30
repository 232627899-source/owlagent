/**
 * P15 · 脚本外壳编码闸（scripts/script-shell-gate.mjs）的行为测试。
 *
 * 全部**真跑**：造一份临时仓库（真 `git init` + 真 `.gitattributes`）→ 往里放一份**只违一条判据**
 * 的壳 → spawn 真闸 → 看退出码与报文。一条源码文本断言都没有。
 *
 * 为什么每份夹具都是「满足其余全部、只犯这一条」，而不是造一坨什么都不对的东西：
 * 「拆了会红」不等于「挡得住」。造一份浑身是病的样本，任何一条判据活着它都红，
 * 于是这张表证明不了「第 B3 条真的在工作」——只证明了「闸没死透」。
 * 这一批栽在这个形状上不止一次，所以这里逐条隔离。
 */
import test from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GATE = path.join(root, 'scripts', 'script-shell-gate.mjs');

/** 合规的 .gitattributes：三种壳都声明了 eol=crlf。 */
const GA_OK = ['* text=auto eol=lf', '*.cmd text eol=crlf', '*.bat text eol=crlf', '*.ps1 text eol=crlf', ''].join('\n');

const CMD_OK = '@echo off\r\nrem plain ascii launcher\r\necho hello\r\n';
const PS1_BODY = '# 中文注释：BOM 在的时候这行才读得对\r\nWrite-Host "hi"\r\n';
const PS1_OK = `﻿${PS1_BODY}`;

type Files = Record<string, string | Buffer>;

/** 造一份最小仓库（真 git，因为判据 D 问的就是 git 自己），跑闸，回退出码与全部输出。 */
function runGate(files: Files, opts: { gitattributes?: string | null; git?: boolean } = {}): { status: number | null; out: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-shell-fx-'));
  const ga = opts.gitattributes === undefined ? GA_OK : opts.gitattributes;
  if (ga !== null) fs.writeFileSync(path.join(dir, '.gitattributes'), ga, 'utf8');
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  }
  if (opts.git !== false) {
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'fx']]) {
      spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    }
  }
  const r = spawnSync('node', [GATE, '--root', dir], { encoding: 'utf8' });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

test('P15 闸·真工作树：本仓当前必须全绿（新立的闸不许一上来就欠账）', () => {
  const r = spawnSync('node', [GATE], { cwd: root, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `脚本外壳闸必须在当前工作树全绿：\n${r.stdout}${r.stderr}`);
  // 扫到的份数不写死（写死一个数，日后加一支壳就得回来改，还容易忘），只钉「真的扫到东西了」——
  //   扫到 0 份＝范围漂了/发现规则坏了，那时闸是空转的绿，比红更危险。
  const m = /\.ps1 (\d+) 份 · \.cmd\/\.bat (\d+) 份/.exec(r.stdout);
  assert.ok(m, `闸必须自报扫到的份数，实得：\n${r.stdout}`);
  assert.ok(Number(m[1]) >= 1 && Number(m[2]) >= 1, `两类壳都得真扫到（实得 .ps1=${m[1]} .cmd/.bat=${m[2]}）——扫到 0 份就是空转的假绿`);
});

test('P15 控制组：样样合规的夹具必须绿（否则下面每一条红都说明不了问题）', () => {
  const r = runGate({ 'go.cmd': CMD_OK, 'run.ps1': PS1_OK });
  assert.strictEqual(r.status, 0, `控制组不该红：\n${r.out}`);
});

// ── 逐条隔离：每份夹具只犯一条 ──────────────────────────────────────────────
const CASES: Array<[string, Files, RegExp, { gitattributes?: string | null }?]> = [
  // A1：没 BOM 的 UTF-8，PowerShell 5.1 按本机 ANSI 码页读，中文当场乱码，而脚本照跑不误
  ['A1 .ps1 缺 UTF-8 BOM', { 'go.cmd': CMD_OK, 'run.ps1': PS1_BODY }, /缺 UTF-8 BOM/],
  // A2：补个 BOM 骗不了人——真存成 GBK，解码照样炸
  ['A2 .ps1 存成了 GBK（带 BOM 也不算数）',
    { 'go.cmd': CMD_OK, 'run.ps1': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a])]) },
    /不是合法 UTF-8/],
  // B1：cmd.exe 按控制台代码页解释字节，换台机器就是另一个字，那一行多半静默不执行
  ['B1 .cmd 混进中文', { 'go.cmd': '@echo off\r\necho 正在启动\r\n', 'run.ps1': PS1_OK }, /非 ASCII 字节/],
  // B2：BOM 被 cmd.exe 当成第一条命令的一部分，开头那句直接失败
  ['B2 .cmd 带了 BOM', { 'go.cmd': `﻿${CMD_OK}`, 'run.ps1': PS1_OK }, /带了 UTF-8 BOM/],
  // B3：本仓真踩过的那个组合，写在 双击看首屏.cmd 的文件头里，此前没人守
  ['B3 .cmd 切码页 + 标签跳转',
    { 'go.cmd': '@echo off\r\nchcp 65001 >nul\r\ngoto start\r\n:start\r\necho hi\r\n', 'run.ps1': PS1_OK },
    /标签\/跳转/],
  ['C 壳里混进控制字节', { 'go.cmd': '@echo off\r\necho a\x07b\r\n', 'run.ps1': PS1_OK }, /控制字节/],
  // D：行尾靠声明管。少了声明，`* text=auto eol=lf` 立刻接管，而仓库里一个字节都没变
  ['D .gitattributes 少了 .cmd 那条声明', { 'go.cmd': CMD_OK, 'run.ps1': PS1_OK }, /eol 属性是/,
    { gitattributes: '* text=auto eol=lf\n*.bat text eol=crlf\n*.ps1 text eol=crlf\n' }],
  ['D2 .gitattributes 整个不在', { 'go.cmd': CMD_OK, 'run.ps1': PS1_OK }, /eol 属性是/, { gitattributes: null }],
];

for (const [name, files, expect, opts] of CASES) {
  test(`P15 反例·${name} → 当场红且报文点到点子上`, () => {
    const r = runGate(files, opts || {});
    assert.notStrictEqual(r.status, 0, `${name} 必须判红，实得绿：\n${r.out}`);
    assert.match(r.out, expect, `${name} 红了，但报文没点到点子上（人要靠这句话判断怎么修）：\n${r.out}`);
  });
}

// ── 判据 E：凡自己拼 git ls-files，必须带 core.quotepath=false ──────────────────
//   病根实测（2026-09-10）：本仓有 10 条被跟踪路径含非 ASCII，不带这个开关时 git 回来的是
//   C 转义带引号的形态，扩展名变成 `.md"`/`.cmd"`，按后缀过滤时整份文件从范围里消失。
//   当天就靠这条查出两处真缺陷（备份的未跟踪清单、打包回归里「验收散图不许入库」那道闸）。
test('P15 判据 E·不带开关的 git ls-files → 当场红并点名那一行', () => {
  const r = runGate({
    'go.cmd': CMD_OK,
    'run.ps1': PS1_OK,
    'tool.mjs': "const r = spawnSync('git', ['ls-files', '--others'], { cwd: root });\n",
  });
  assert.notStrictEqual(r.status, 0, `不带 core.quotepath=false 必须判红：\n${r.out}`);
  assert.match(r.out, /tool\.mjs:1/, `报文必须点名文件与行号：\n${r.out}`);
});

test('命令解析器比较 Git 子命令时不误报，同文件实际读取清单仍核对参数', () => {
  const comparison = 'if program == "git" and texts[:1] == ["ls-files"]:\n    pass\n';
  const badCall = 'subprocess.run(["git", "ls-files", "-z"])\n';
  const ok = runGate({
    'go.cmd': CMD_OK,
    'run.ps1': PS1_OK,
    'engine/owlagent_engine/shellsyntax.py': comparison,
  });
  assert.strictEqual(ok.status, 0, ok.out);
  const bad = runGate({
    'go.cmd': CMD_OK,
    'run.ps1': PS1_OK,
    'engine/owlagent_engine/shellscan.py': badCall,
    'engine/owlagent_engine/shellsyntax.py': comparison + badCall,
  });
  assert.notStrictEqual(bad.status, 0, bad.out);
  assert.match(bad.out, /shellscan\.py:1 /);
  assert.match(bad.out, /shellsyntax\.py:3 /);
  assert.doesNotMatch(bad.out, /shellsyntax\.py:1 /);
});

test('P15 判据 E·带了开关就放行（别把修好的写法也拦下来）', () => {
  const r = runGate({
    'go.cmd': CMD_OK,
    'run.ps1': PS1_OK,
    'tool.mjs': "const r = spawnSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], { cwd: root });\n",
  });
  assert.strictEqual(r.status, 0, `带了开关的正确写法不该红：\n${r.out}`);
});

test('P15 判据 E·名单里的 "ls-files" 不是调用，不许误报（这条是实测踩出来的）', () => {
  // 第一版判据只认「带引号的 'ls-files'」，头一趟就误报了 engine/owlagent_engine/fsafety.py：
  //   那里有一张「哪些 git 子命令是只读的」白名单集合，"ls-files" 是那张表的**成员**，不是谁的参数。
  //   收窄成「前后三行里还得有 git 这个词」之后才不再误报。
  //   这条测试钉的就是那次收窄——不然下次有人把窗口放宽，误报会悄悄回来。
  const r = runGate({
    'go.cmd': CMD_OK,
    'run.ps1': PS1_OK,
    'allow.py': '_always_read = {\n    "status", "log", "diff", "show", "rev-parse", "ls-files",\n    "shortlog", "rev-list",\n}\n',
  });
  assert.strictEqual(r.status, 0, `名单成员不是调用，不该判红：\n${r.out}`);
});

test('P15 中文文件名的壳也在扫描面里（本仓两支启动器就是中文名）', () => {
  // 这条不是锦上添花：C26 栽过一次——自己拼 `git ls-files` 不加 -z/quotepath=false，
  //   中文路径回来是 C 转义带引号的形态，扩展名变成 `.cmd"`，**整份文件从扫描范围里消失**，
  //   闸看着全绿却一个壳都没检查。这里造一个中文名的坏壳，它必须被抓到。
  const r = runGate({ '双击看首屏.cmd': '@echo off\r\necho 启动中\r\n', 'run.ps1': PS1_OK });
  assert.notStrictEqual(r.status, 0, `中文名的壳必须一样被检查：\n${r.out}`);
  assert.match(r.out, /双击看首屏\.cmd/, `报文必须点名那份中文名文件（点不出名字＝它压根没进扫描面）：\n${r.out}`);
});

test('P15 没有 git 的环境如实跳过，绝不假红也绝不假绿', () => {
  // 干净的源码导出副本 / 打包验证目录里没有 .git。那里既不该红（跑不了不等于违规），
  //   也不该假装验过——所以要求它**说出来自己跳过了哪条**。
  const r = runGate({ 'go.cmd': CMD_OK, 'run.ps1': PS1_OK }, { git: false });
  assert.strictEqual(r.status, 0, `没有 git 不该判红：\n${r.out}`);
  assert.match(r.out, /跳过/, `必须如实说出跳过了什么：\n${r.out}`);
  // 但编码那几条不靠 git，没有 git 也照样得管——这条防「没 git 就整道闸摆烂」
  const bad = runGate({ 'go.cmd': '@echo off\r\necho 中文\r\n', 'run.ps1': PS1_OK }, { git: false });
  assert.notStrictEqual(bad.status, 0, `没有 git 时，编码那几条判据仍必须有效：\n${bad.out}`);
});

test('P15 接进了源码门禁：坏壳会把整道 source-gates 带红并点名第 ⑨ 项', () => {
  // 单跑绿不算数——判据得真挂在必跑的那道闸上。这条钉的就是「接线没断」。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-shell-wired-'));
  fs.writeFileSync(path.join(dir, '.gitattributes'), GA_OK, 'utf8');
  fs.writeFileSync(path.join(dir, 'go.cmd'), Buffer.from('@echo off\r\necho 中文\r\n', 'utf8'));
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'fx']]) {
    spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  }
  const r = spawnSync('node', [path.join(root, 'scripts', 'source-gates.mjs'), '--root', dir], { cwd: root, encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  assert.notStrictEqual(r.status, 0, `坏壳必须把 source-gates 整道带红：\n${out}`);
  assert.match(out, /⑨/, `报文必须点名第 ⑨ 项（点不出来就说明它没真接进 ITEMS）：\n${out}`);
});
