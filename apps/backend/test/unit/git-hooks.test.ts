/**
 * T151 · git 钩子单测：commit-msg 拒品牌名（三种写法）与 AI 署名，正常消息放行；
 * pre-push 的逃生口写且只写一行日志；install-hooks 在非 git 目录不炸（绝不让 npm install 失败）。
 *
 * 直接跑 .mjs：Windows 上 sh 未必在 PATH，sh 壳只有一行 exec、由真 git 覆盖，判定逻辑全在 .mjs 里。
 * 品牌词一律从 docs/brand-words.txt 现读，绝不在测试源码里硬编码第三方产品名。
 *
 * 用例分两族，缺一不可（2026-09-07 复核点名「12 条新增用例没有一条让钩子真去问 git」之后补齐）：
 *   · **注入式**（runCommitMsg + OWL_HOOKS_TEST=1）：喂一份假暂存清单，专考判定分档，跑得快、不碰真仓库；
 *   · **真仓库**（realRepo + realCommit）：`git init` 造一个自带钩子的仓库、真 `git add` 真 `git commit`，
 *     钩子自己去问 `git diff --cached`——中文文件名的 C 引用转义、`--amend` 的空暂存这些坑只在这一族里露头。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDirSync } from '../../src/core/copy-dir.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const tmpDirs: string[] = [];

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'git ' + prefix));
  tmpDirs.push(d);
  return d;
}

after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 清不掉临时目录不影响判定 */ }
  }
});

/** 现读词表：硬禁词（不带 + ~ - 前缀的行）。 */
function denyWords(): string[] {
  const txt = fs.readFileSync(path.join(root, 'docs/brand-words.txt'), 'utf8');
  return txt
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+#.*$/, '').trim())
    .filter((l) => l && !l.startsWith('#') && !'+~-'.includes(l[0]));
}

/** 一个「干净的 git 目录」：里面没有任何续做标记，供 runCommitMsg 默认注入。 */
let cleanGitDir = '';
function cleanGitDirOnce(): string {
  if (!cleanGitDir) {
    cleanGitDir = tmp('owl-hooks-cleangit-');
    fs.writeFileSync(path.join(cleanGitDir, 'COMMIT_EDITMSG'), 'x\n', 'utf8');
    fs.writeFileSync(path.join(cleanGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  }
  return cleanGitDir;
}

/**
 * 跑一次 commit-msg 钩子。
 *
 * 四个注入口是**必须**的，少一个测试就会飘或者污染真仓库（T92）：
 *   · OWL_COMMIT_FILES —— 钩子默认去问真暂存区，而跑测试时那里可能是任意内容，判定会跟着飘；
 *   · OWL_COMMIT_GIT_DIR —— 不注入就会去读真仓库的 .git；本地正卡在 rebase/merge 中途时，
 *     一批「必须被拦」的用例会集体翻成免检放行（响的红，但白白浪费一轮排查）；
 *   · OWL_COMMIT_REPORT_DIR —— 不注入就会去读真的 qa_reports/；
 *   · OWL_HOOKS_LOG_DIR —— 不注入就会往真的 logs/ 写留痕与对账日志。
 * 前两个能直接改判定结果，所以钩子把它们锁在 OWL_HOOKS_TEST=1 后面，这里必须显式打开
 *（「不开开关就一律忽略」本身由「钩子 26」在**真仓库**里正面考一遍）。
 * 注意这几条注入式用例照不到「钩子自己去问 git」那条真路径——那条由钩子 24／25 用真仓库真提交覆盖。
 * 默认清单给一个后端源码文件：既让「三段判定」真的参与判定（免检会把这几条测空），
 * 又让品牌词/AI 署名那两条照旧只考它们自己那一段。
 */
function runCommitMsg(message: string, env: Record<string, string> = {}) {
  const dir = tmp('owl-hooks-msg-');
  const file = path.join(dir, 'COMMIT_EDITMSG');
  fs.writeFileSync(file, message, 'utf8');
  const r = spawnSync(process.execPath, ['scripts/git-hooks/commit-msg.mjs', file], {
    cwd: env.OWL_COMMIT_REPORT_DIR ? reportRepo() : root,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: {
      ...process.env,
      OWL_HOOKS_SKIP: '',
      OWL_HOOKS_REQUIRE_COUNTS: '',
      OWL_HOOKS_TEST: '1',
      OWL_COMMIT_FILES: 'apps/backend/src/a.ts',
      OWL_COMMIT_GIT_DIR: cleanGitDirOnce(),
      OWL_COMMIT_REPORT_DIR: tmp('owl-hooks-rep-'),
      OWL_HOOKS_LOG_DIR: tmp('owl-hooks-hlog-'),
      ...env,
    },
  });
  return { ...r, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/**
 * 跑一条 git —— **一律 shell:false**。
 *
 * 2026-09-07 实测到的假绿：这几条用例原先用 `shell: false, windowsHide: true`（Windows 上＝true），而 shell:true 只做字符串
 * 拼接、不加引号，于是 `-m '起底：后端 1/1 · 引擎 1/1 · 前端 1/1'` 被 cmd 在空格处劈成七八个参数，
 * git 报 `pathspec '1/1' did not match…`、退 1 → realRepo 返回 null → 依赖它的**五条**用例
 * 全部打着「本机 git 不可用」跳过，一条都没真跑过（而本机 git 明明是好的）。
 * 同一个坑 scripts/run-legacy-tests.mjs 里已经踩过一次并留了注释，这里补上。
 * shell:false 下由 libuv 自己按 PATH/PATHEXT 找 git.exe，参数原样交给子进程，含空格与中文都不劈。
 */
function git(dir: string, args: string[]) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
}

/** 本机到底有没有 git（只判这一件事——别拿它去兜别的失败，那会把真故障说成「环境不支持」）。 */
function gitAvailable(): boolean {
  const r = git(root, ['--version']);
  return !r.error && r.status === 0 && /git version/i.test(r.stdout || '');
}

/**
 * 造一个自带钩子的真 git 仓库：把 scripts/ 与词表拷进去、core.hooksPath 指到仓库内。
 * 这样跑的是**生产真正会走的那条路**——钩子自己去问 `git diff --cached`，一个注入口都不设。
 *
 * 任何一步失败就当场 assert.fail 并带上 git 的原话：绝不再像旧版那样返回 null，
 * 让「造仓库失败」伪装成「本机没有 git」而被记成跳过。「真的没装 git」由调用方先用
 * gitAvailable() 判掉——两件事分开报，才不会互相顶替。
 */
function realRepo(prefix: string): string {
  const dir = tmp(prefix);
  const step = (args: string[]) => {
    const r = git(dir, args);
    assert.ok(!r.error && r.status === 0,
      `造测试仓库时 \`git ${args.join(' ')}\` 失败：${r.error?.message || ''}${r.stdout || ''}${r.stderr || ''}`);
  };
  step(['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) {
    step(['config', k, v]);
  }
  copyDirSync(path.join(root, 'scripts'), path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.copyFileSync(path.join(root, 'docs/brand-words.txt'), path.join(dir, 'docs/brand-words.txt'));
  step(['add', '-A']);
  step(['commit', '-q', '--no-verify', '-m', '起底：后端 1/1 · 引擎 1/1 · 前端 1/1']);
  step(['config', 'core.hooksPath', 'scripts/git-hooks']);
  return dir;
}

// 留档对账必须能查询真实 HEAD。导出源码不带 .git，给只读的对账用例共用一份有真实提交的临时仓库。
let reports: string | undefined;
function reportRepo(): string {
  return reports ??= realRepo('owl-hooks-reports-');
}

/** 在真仓库里提交一次（走真钩子）。 */
function realCommit(dir: string, message: string, extraArgs: string[] = []) {
  const r = git(dir, ['commit', ...extraArgs, '-m', message]);
  return { ...r, out: `${r.stdout || ''}${r.stderr || ''}` };
}

test('T151 钩子 1：提交说明含第三方品牌名，三种写法各自被拒（3/3）', () => {
  const words = denyWords();
  const cn = words.find((w) => /[一-龥]/.test(w));
  const en = words.find((w) => /^[\x20-\x7e]+$/.test(w));
  assert.ok(cn && en, '词表里必须同时有中文名与英文名硬禁词，三写法测试才成立');

  const samples = [
    `剪辑器按 ${cn} 式重排片段`, // 正文直提·中文名
    `editor: align clip behaviour with ${en}`, // 正文直提·英文名
    `剪辑器快捷处理收尾（${cn}式可叠加效果）`, // 括号夹带
  ];
  for (const msg of samples) {
    const r = runCommitMsg(msg);
    assert.notEqual(r.status, 0, `含品牌名必须被拒：${msg}\n${r.out}`);
    assert.match(r.out, /第三方品牌名/, `拒绝理由必须点名品牌词：${msg}`);
  }
});

test('T151 钩子 2：提交说明含 AI 署名被拒（1/1）', () => {
  const r = runCommitMsg('修个小问题\n\nCo-Authored-By: 某助手 <noreply@anthropic.com>\n');
  assert.notEqual(r.status, 0, 'AI 署名必须被拒');
  assert.match(r.out, /AI 署名/);
});

test('T151 钩子 3：正常提交说明放行（含三段式口径）', () => {
  const r = runCommitMsg('T151 源码门禁上线：后端 1273/1273 · 引擎 5197/5197 · 前端 1/1');
  assert.equal(r.status, 0, `正常消息必须放行：\n${r.out}`);
});

test('T151 钩子 4：允许清单里的模型名不被误伤', () => {
  const r = runCommitMsg('模型目录补 GPT 与 DeepSeek 两个新档：后端 1/1 · 引擎 1/1 · 前端 1/1');
  assert.equal(r.status, 0, `允许词绝不能被当成品牌违例：\n${r.out}`);
});

test('T92 钩子 5：文档类提交免检放行（继承 T151 钩子 5 的意图）', () => {
  // 本条继承 T151 钩子 5 的意图——「文档/回滚提交本来就没有三段数字，不许被拦」。
  // 当年靠「整条判定关掉」实现，T92 换成「按暂存文件豁免」：覆盖只增不减，
  // 文档提交照样放行，而真改了代码却不写计数的提交从此拦得住（见下面的钩子 10）。
  const r = runCommitMsg('刷新编号状态表', { OWL_COMMIT_FILES: 'docs/t-status.md' });
  assert.equal(r.status, 0, `只动文档的提交必须放行：\n${r.out}`);
  assert.match(r.out, /免检/);
  assert.match(r.out, /文档/);
});

test('T151 钩子 6：pre-push 逃生口跳过门禁并只留一行日志', () => {
  const logDir = tmp('owl-hooks-log-');
  const r = spawnSync(process.execPath, ['scripts/git-hooks/pre-push.mjs'], {
    cwd: root,
    encoding: 'utf8',
    shell: false, windowsHide: true,
    env: { ...process.env, OWL_HOOKS_SKIP: '1', OWL_HOOKS_LOG_DIR: logDir },
  });
  assert.equal(r.status, 0, `逃生口必须放行：\n${r.stdout}${r.stderr}`);
  const logFile = path.join(logDir, 'hooks-bypass.log');
  assert.ok(fs.existsSync(logFile), '逃生口必须留痕（能查是谁在什么分支绕过的）');
  const lines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1, '逃生口必须且只留一行');
  assert.match(lines[0], /pre-push/);
  assert.match(lines[0], /OWL_HOOKS_SKIP/);
});

test('T151 钩子 7：commit-msg 逃生口同样留痕一行', () => {
  const logDir = tmp('owl-hooks-log2-');
  const dir = tmp('owl-hooks-msg2-');
  const file = path.join(dir, 'COMMIT_EDITMSG');
  fs.writeFileSync(file, `随便写点什么 ${denyWords()[0]}`, 'utf8'); // 明知含品牌词，验证逃生口确实绕过判定
  const r = spawnSync(process.execPath, ['scripts/git-hooks/commit-msg.mjs', file], {
    cwd: root,
    encoding: 'utf8',
    shell: false, windowsHide: true,
    env: { ...process.env, OWL_HOOKS_SKIP: '1', OWL_HOOKS_LOG_DIR: logDir },
  });
  assert.equal(r.status, 0, '逃生口必须放行');
  const lines = fs.readFileSync(path.join(logDir, 'hooks-bypass.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1, '逃生口必须且只留一行');
  assert.match(lines[0], /commit-msg/);
});

test('T151 钩子 8：install-hooks 在非 git 目录只跳过，绝不让 npm install 失败', () => {
  const dir = tmp('owl-hooks-nogit-');
  const r = spawnSync(process.execPath, ['scripts/install-hooks.mjs', '--root', dir], {
    cwd: root, encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.equal(r.status, 0, 'prepare 钩子在非 git 目录必须 exit 0（装依赖不许被门禁拖垮）');
  assert.match(`${r.stdout}${r.stderr}`, /跳过安装/);
});

test('T151 钩子 9：install-hooks 在真 git 仓库把 core.hooksPath 指到 scripts/git-hooks', (t) => {
  const dir = tmp('owl-hooks-git-');
  const init = git(dir, ['init', '-q']);
  if (init.error || init.status !== 0) {
    // 本机没有可用 git 时**标成跳过**，不是 return——return 会被 node 的运行器记成 pass，
    // 这张卡自己就是在给 pass/total 立口径，不该先往 pass 里掺没跑过的条目。
    t.skip('本机 git 不可用，core.hooksPath 正向用例未跑');
    return;
  }
  const r = spawnSync(process.execPath, ['scripts/install-hooks.mjs', '--root', dir], {
    cwd: root, encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.equal(r.status, 0);
  const got = git(dir, ['config', '--get', 'core.hooksPath']);
  assert.equal((got.stdout || '').trim(), 'scripts/git-hooks', 'core.hooksPath 必须指到仓库内相对路径（搬机器也不失效）');
});

// ── T92 · 验证三段升硬门禁：以下全部是行为断言（真喂消息、真看退出码与输出）────────────

test('T92 钩子 10：真改了代码却一段计数都不写 → 当场拦，并点名是哪一段、给出三条出路', () => {
  const r = runCommitMsg('顺手修个小问题', { OWL_COMMIT_FILES: 'apps/backend/src/a.ts,apps/backend/test/b.test.ts' });
  assert.notEqual(r.status, 0, `改了后端却不写计数必须被拦：\n${r.out}`);
  assert.match(r.out, /「后端」/, '必须点名缺的是哪一段');
  assert.match(r.out, /apps\/backend\/src\/a\.ts/, '必须说得出是哪个暂存文件触发的');
  assert.match(r.out, /三条出路/, '拒绝时必须给出路——只说「缺段」不给路＝把本来能提交的活堵死');
  assert.match(r.out, /—（未跑）/, '出路里必须含「诚实占位」这条（绝不逼人编数字）');
  assert.match(r.out, /OWL_COMMIT_COUNTS_SKIP=1/, '出路里必须含留痕绕过');
  // 「这道闸保证不了数字为真」是**行为**，不是措辞：同一次改动随手编一个数字照样放行。
  //（旧写法是 assert.doesNotMatch(r.out, /保证数字为真/)——对输出措辞做反向 grep，
  //  换个说法就绿，量不到任何行为。）
  const madeUp = runCommitMsg('顺手修个小问题：后端 3/3', { OWL_COMMIT_FILES: 'apps/backend/src/a.ts' });
  assert.equal(madeUp.status, 0, '编的数字照样放行——这正说明闸只管形状，管不了数字为真');
});

test('T92 钩子 11：按改动面裁剪——只动引擎、只写引擎段就放行', () => {
  const r = runCommitMsg('C1 重排保真（2026-09-07）：引擎 5959/5959', { OWL_COMMIT_FILES: 'engine/owlagent_engine/docx.py' });
  assert.equal(r.status, 0, `只动引擎写引擎段必须放行（别逼人为没跑的面编数字）：\n${r.out}`);
});

test('T92 钩子 12：诚实占位「—（未跑）」算写了，放行', () => {
  const r = runCommitMsg('只改了引擎里的注释：引擎 —（本次没跑）', { OWL_COMMIT_FILES: 'engine/owlagent_engine/docx.py' });
  assert.equal(r.status, 0, `诚实占位必须认：\n${r.out}`);
});

test('T92 钩子 13：写了数字却不是 N/N 照样拦（有数字就得写成通过数/总数）', () => {
  const r = runCommitMsg('收口一下：后端 1942', { OWL_COMMIT_FILES: 'apps/backend/src/a.ts' });
  assert.notEqual(r.status, 0, '「后端 1942」不许当成写好了');
  assert.match(r.out, /不是「通过数\/总数」/);
});

test('T92 钩子 14：三段豁免对品牌词一律无效（文档提交照样禁品牌名）', () => {
  const r = runCommitMsg(`文档补一段：${denyWords()[0]}`, { OWL_COMMIT_FILES: 'docs/x.md' });
  assert.notEqual(r.status, 0, '文档免检只免三段判定，品牌词照拒');
  assert.match(r.out, /第三方品牌名/);
});

test('T92 钩子 15：细粒度逃生口 OWL_COMMIT_COUNTS_SKIP 放行且只留一行 skip=COUNTS', () => {
  const logDir = tmp('owl-hooks-log3-');
  const r = runCommitMsg('急事先提交', { OWL_COMMIT_COUNTS_SKIP: '1', OWL_HOOKS_LOG_DIR: logDir });
  assert.equal(r.status, 0, `逃生口必须放行：\n${r.out}`);
  const lines = fs.readFileSync(path.join(logDir, 'hooks-bypass.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1, '逃生口必须且只留一行');
  assert.match(lines[0], /commit-msg/);
  assert.match(lines[0], /skip=COUNTS\b/, '留痕要认得出是哪一档绕过');
});

test('T92 钩子 16：显式关（OWL_HOOKS_REQUIRE_COUNTS=0）放行且只留一行 skip=COUNTS_OFF', () => {
  const logDir = tmp('owl-hooks-log4-');
  const r = runCommitMsg('打包验证目录里提交', { OWL_HOOKS_REQUIRE_COUNTS: '0', OWL_HOOKS_LOG_DIR: logDir });
  assert.equal(r.status, 0, `显式关必须放行（打包验证目录/外部克隆环境要用）：\n${r.out}`);
  const lines = fs.readFileSync(path.join(logDir, 'hooks-bypass.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /skip=COUNTS_OFF/);
});

test('T92 钩子 17：OWL_HOOKS_REQUIRE_COUNTS 空串与不设值一样＝开（老调用方的语义不许被悄悄改掉）', () => {
  const empty = runCommitMsg('顺手修个小问题', { OWL_HOOKS_REQUIRE_COUNTS: '' });
  assert.notEqual(empty.status, 0, '空串必须落在「开」这一侧');
  const forced = runCommitMsg('顺手修个小问题', { OWL_HOOKS_REQUIRE_COUNTS: '1' });
  assert.notEqual(forced.status, 0, '1/true/yes 是强制开，老脚本原样可用');
});

test('T92 钩子 18：git 正在续做一次操作（merge/rebase…）时三段判定免检', () => {
  const gitDir = tmp('owl-hooks-gitdir-');
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), 'deadbeef\n', 'utf8');
  const r = runCommitMsg('并回门禁修偏分支', { OWL_COMMIT_GIT_DIR: gitDir });
  assert.equal(r.status, 0, `merge 中途必须免检（commit-msg 也会被 git-merge 调用）：\n${r.out}`);
  assert.match(r.out, /MERGE_HEAD/);

  // 反面：同一个目录里没有标记时不许免检（免检判据不能是「读到目录就放行」）
  const clean = tmp('owl-hooks-gitdir2-');
  fs.writeFileSync(path.join(clean, 'COMMIT_EDITMSG'), 'x\n', 'utf8');
  const r2 = runCommitMsg('顺手修个小问题', { OWL_COMMIT_GIT_DIR: clean });
  assert.notEqual(r2.status, 0, '没有续做标记就该照常判定');
});

test('T92 钩子 19：与机器留档对账只警告、绝不拦，并把差异记一行', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const head = git(reportRepo(), ['rev-parse', '--short', 'HEAD']);
  const sha = (head.stdout || '').trim();
  assert.ok(!head.error && head.status === 0, `git rev-parse 失败：${head.stderr || ''}`);
  assert.match(sha, /^[0-9a-f]{6,}$/, '对账仓库必须有真实提交');
  const repDir = tmp('owl-hooks-rep2-');
  const logDir = tmp('owl-hooks-log5-');
  fs.writeFileSync(path.join(repDir, `verify-${sha}-20260907-0101.json`), JSON.stringify({
    generatedAt: '2026-09-07T01:01:00.000Z',
    suite: 'required',
    status: 'passed',
    counts: { backend: { pass: 1941, total: 1942, skipped: 1 }, engine: null, frontend: null },
  }), 'utf8');

  const bad = runCommitMsg('收口（2026-09-07）：后端 9999/9999', { OWL_COMMIT_REPORT_DIR: repDir, OWL_HOOKS_LOG_DIR: logDir });
  assert.equal(bad.status, 0, '对不上也绝不拦——只改一个面时另一面本来就没跑，拦了就是把能提交的活堵死');
  assert.match(bad.out, /对不上/);
  assert.match(bad.out, /1941\/1942/, '要把机器那边的真数字摆出来');
  const mism = fs.readFileSync(path.join(logDir, 'commit-counts-mismatch.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(mism.length, 1, '差异要留痕且只留一行');

  const good = runCommitMsg('收口（2026-09-07）：后端 1941/1942', { OWL_COMMIT_REPORT_DIR: repDir, OWL_HOOKS_LOG_DIR: tmp('owl-hooks-log6-') });
  assert.equal(good.status, 0);
  assert.match(good.out, /一致/);
});

test('T92 钩子 20：没有机器留档时如实说一句「无从对账」，不拦也不假装对过账', () => {
  const r = runCommitMsg('收口（2026-09-07）：后端 1942/1942', { OWL_COMMIT_REPORT_DIR: tmp('owl-hooks-rep3-') });
  assert.equal(r.status, 0);
  assert.match(r.out, /没找到本次提交对应的机器留档/);
});

test('T92 钩子 21：提交骨架不许走 commit.template——那条 config 在没有模板的副本里会让 git commit 直接 fatal', (t) => {
  assert.ok(fs.existsSync(path.join(root, '.gitmessage')), '模板文件必须在磁盘上');
  if (!gitAvailable()) { t.skip('本机没装 git，提交骨架用例未跑（标成跳过，不掺进 pass）'); return; }
  const dir = tmp('owl-hooks-git2-');
  const init = git(dir, ['init', '-q']);
  assert.ok(!init.error && init.status === 0, `git init 失败：${init.stderr || ''}`);
  // 先把「旧版会设的那条」手工设上，模拟已经被旧版 install-hooks 装过的机器/worktree。
  git(dir, ['config', 'commit.template', '.gitmessage']);
  const r = spawnSync(process.execPath, ['scripts/install-hooks.mjs', '--root', dir], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(r.status, 0, 'prepare 钩子任何情况下都必须 exit 0');
  const got = git(dir, ['config', '--get', 'commit.template']);
  assert.equal((got.stdout || '').trim(), '', '装钩子时必须把我们自己设的 commit.template=.gitmessage 拆掉（它是个哑雷）');
});

test('T92 钩子 22：没有 .gitmessage 的工作副本里，git commit 照样做得成（铁律 0：不许把能提交变成提交不了）', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-tplfatal-');
  // 副本里没有 .gitmessage（realRepo 只拷 scripts/ 与词表）。装一遍钩子，再走**编辑器模式**提交：
  // 旧实现在这一步是 `fatal: could not read '.gitmessage'`、exit 128，提交彻底做不成（真机复现过）。
  spawnSync(process.execPath, ['scripts/install-hooks.mjs', '--root', dir], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true });
  assert.ok(!fs.existsSync(path.join(dir, '.gitmessage')), '前提先自证：这个副本里确实没有模板文件');
  fs.writeFileSync(path.join(dir, 'scripts', 'note.txt'), 'x\n', 'utf8');
  git(dir, ['add', '-A']);
  const ed = path.join(dir, 'ed.sh');
  fs.writeFileSync(ed, '#!/bin/sh\necho "收口一下：后端 1/1" >> "$1"\n', 'utf8');
  const r = spawnSync('git', ['commit'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: `sh "${ed.replace(/\\/g, '/')}"` },
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  assert.doesNotMatch(out, /could not read/, `提交不许因为读不到模板而 fatal：\n${out}`);
  assert.equal(r.status, 0, `编辑器模式提交必须做得成：\n${out}`);
});

test('T92 钩子 23：prepare-commit-msg 只在不带 -m 时带骨架，带 -m 时一个字不加', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-tpl-');
  fs.copyFileSync(path.join(root, '.gitmessage'), path.join(dir, '.gitmessage'));
  const msgFile = path.join(dir, 'MSG');

  // 来源为空＝普通 git commit（要开编辑器）：骨架必须带出来。
  fs.writeFileSync(msgFile, '', 'utf8');
  const a = spawnSync(process.execPath, ['scripts/git-hooks/prepare-commit-msg.mjs', msgFile], { cwd: dir, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(a.status, 0);
  const withTpl = fs.readFileSync(msgFile, 'utf8');
  assert.match(withTpl, /验证三段/, `骨架必须带出来：\n${withTpl}`);
  assert.ok(withTpl.split('\n').filter((l) => l.trim() && !l.startsWith('#')).length === 0, '骨架必须全是 # 注释行，一个字都不许漏进提交说明');

  // 来源是 message（git commit -m）：一个字都不许加。
  fs.writeFileSync(msgFile, '收口：后端 1/1\n', 'utf8');
  // 用临时仓库里的 Git 对照原始字节，同时检查钩子没有替换或重写消息文件。
  const identity = () => {
    const digest = git(dir, ['hash-object', '--no-filters', msgFile]);
    assert.equal(digest.status, 0, digest.stderr);
    assert.ok(digest.stdout.trim());
    const { ino, mtimeNs } = fs.statSync(msgFile, { bigint: true });
    return { digest: digest.stdout.trim(), ino, mtimeNs };
  };
  const before = identity();
  const b = spawnSync(process.execPath, ['scripts/git-hooks/prepare-commit-msg.mjs', msgFile, 'message'], { cwd: dir, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(b.status, 0);
  assert.deepEqual(identity(), before, '-m 提交不读模板，钩子不得改动提交说明');
});
test('T92 钩子 24：真走 git diff --cached 那条路——中文名文件必须归对面（git 默认把路径做 C 转义）', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-cjk-');
  // 前提先自证：git 默认（core.quotepath=true）确实把非 ASCII 路径输出成 "…\345\217\257…"。
  // 这就是上面全部 12 条注入式用例照不到的那条真路径——它们喂的是手写 ASCII 字符串。
  fs.mkdirSync(path.join(dir, 'apps/backend/src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps/backend/src/中文模块.ts'), 'export const a = 1;\n', 'utf8');
  git(dir, ['add', 'apps/backend/src/中文模块.ts']);
  const quoted = git(dir, ['diff', '--cached', '--name-only']);
  assert.match(quoted.stdout || '', /^"apps\/backend\/src\/\\\d{3}/m, `前提：git 默认输出的是 C 引用形式：\n${quoted.stdout}`);

  // 动了后端却只写前端段：必须被拦、必须点名「后端」。旧版在这里是 exit 0 放行。
  const bad = realCommit(dir, '收口（2026-09-07）：前端 237/237');
  assert.notEqual(bad.status, 0, `中文名的后端文件必须照样归到后端面：\n${bad.out}`);
  assert.match(bad.out, /「后端」/, '必须点名缺的是后端段');
  assert.match(bad.out, /apps\/backend\/src\/中文模块\.ts/, '点名依据要给人看得懂的路径，不是八进制转义');

  // 补齐后端段就该放行
  const good = realCommit(dir, '收口（2026-09-07）：前端 237/237 · 后端 1/1');
  assert.equal(good.status, 0, `补齐后端段就该放行：\n${good.out}`);

  // 纯文档提交（中文名）：必须免检放行。旧版在这里是 exit 1 误拦（扩展名成了 .md 加一个引号）。
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/说明文档.md'), '# x\n', 'utf8');
  git(dir, ['add', 'docs/说明文档.md']);
  const doc = realCommit(dir, '刷新说明文档');
  assert.equal(doc.status, 0, `纯文档提交不许被拦（哪怕文件名是中文）：\n${doc.out}`);
  assert.match(doc.out, /免检/);
});

test('T92 钩子 25：--amend 只改说明时判定必须与刚才那次 commit 一致（空暂存不等于不知道改了什么）', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-amend-');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/note.md'), 'a\n', 'utf8');
  git(dir, ['add', 'docs/note.md']);
  const first = realCommit(dir, '文档补一段说明');
  assert.equal(first.status, 0, `纯文档提交必须放行：\n${first.out}`);
  // 同一条内容、同一份说明，只改一个错别字：旧版在这里 exit 1（空暂存被并进「拿不到清单」那一档），
  // 于是同一笔改动 commit 放行、紧接着 amend 被拦——自相矛盾。
  const amend = realCommit(dir, '文档补一段说眀', ['--amend']);
  assert.equal(amend.status, 0, `commit 放行、紧接着 amend 被拦＝自相矛盾：\n${amend.out}`);
  assert.match(amend.out, /免检/, 'amend 时也应当认出这是纯文档改动');

  // 反面：amend 一笔真改了后端的提交，说明里不写后端段 → 照样要拦（别把 amend 变成万能免检）。
  fs.mkdirSync(path.join(dir, 'apps/backend/src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps/backend/src/b.ts'), 'export const b = 1;\n', 'utf8');
  git(dir, ['add', '-A']);
  assert.equal(realCommit(dir, '改了点后端：后端 1/1').status, 0);
  const amendBad = realCommit(dir, '改了点后端', ['--amend']);
  assert.notEqual(amendBad.status, 0, `amend 一笔后端提交、说明里没有后端段就该拦：\n${amendBad.out}`);
  assert.match(amendBad.out, /「后端」/);
});

test('T92 钩子 26：两个注入口没有 OWL_HOOKS_TEST=1 一律不生效（它们比三个正规逃生口还强、还不留痕）', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-inject-');
  fs.writeFileSync(path.join(dir, 'scripts', 'x.mjs'), '// x\n', 'utf8'); // scripts/** 算后端面
  git(dir, ['add', '-A']);
  const msgFile = path.join(dir, 'MSG');
  fs.writeFileSync(msgFile, '顺手修个小问题\n', 'utf8');
  const mergeDir = tmp('owl-hooks-fakemerge-');
  fs.writeFileSync(path.join(mergeDir, 'MERGE_HEAD'), 'deadbeef\n', 'utf8');
  const logDir = tmp('owl-hooks-injlog-');
  const run = (env: Record<string, string>) => {
    const r = spawnSync(process.execPath, ['scripts/git-hooks/commit-msg.mjs', msgFile], {
      cwd: dir,
      encoding: 'utf8',
      shell: false, windowsHide: true,
      env: {
        ...process.env,
        OWL_HOOKS_SKIP: '',
        OWL_HOOKS_REQUIRE_COUNTS: '',
        OWL_HOOKS_TEST: '',
        OWL_COMMIT_FILES: '',
        OWL_COMMIT_GIT_DIR: '',
        OWL_HOOKS_LOG_DIR: logDir,
        ...env,
      },
    });
    return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  };
  const byFiles = run({ OWL_COMMIT_FILES: 'README.md' });
  assert.notEqual(byFiles.status, 0, `没开开关时 OWL_COMMIT_FILES 不许生效（否则一行环境变量就能免检）：\n${byFiles.out}`);
  assert.match(byFiles.out, /忽略 OWL_COMMIT_FILES/, '忽略了要喊一声，别悄悄忽略');
  const byGitDir = run({ OWL_COMMIT_GIT_DIR: mergeDir });
  assert.notEqual(byGitDir.status, 0, `没开开关时 OWL_COMMIT_GIT_DIR 不许生效（否则伪造一个 MERGE_HEAD 就免检）：\n${byGitDir.out}`);
  assert.match(byGitDir.out, /忽略 OWL_COMMIT_GIT_DIR/);
  // 反面：开了开关就该照旧生效（注入口本身没被砍掉——上面十几条用例还得靠它）
  const on = run({ OWL_HOOKS_TEST: '1', OWL_COMMIT_FILES: 'README.md' });
  assert.equal(on.status, 0, `OWL_HOOKS_TEST=1 时注入口必须照旧可用：\n${on.out}`);
  assert.match(on.out, /OWL_HOOKS_TEST=1/, '开了开关要在输出里喊一声「这次判的不是真仓库状态」');
});

test('T92 钩子 27：留档里这一面是 null / 是残缺时，绝不打「✓ 一致」', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const head = git(reportRepo(), ['rev-parse', '--short', 'HEAD']);
  const sha = (head.stdout || '').trim();
  assert.ok(!head.error && head.status === 0, `git rev-parse 失败：${head.stderr || ''}`);
  assert.match(sha, /^[0-9a-f]{6,}$/, '对账仓库必须有真实提交');

  // 一、这一面机器侧是 null：手打一个编出来的数也没什么可比的，旧版却照打「✓ 三段与机器留档一致」。
  //（这里原先手打的是 9999/8888。2026-09-07 给计数分支补上 pass≤total 之后，那个数本身就成了
  //  「格式不对」当场被拦，走不到对账这一步——换成 9999/9999，考的还是同一件事：编的数字 + 留档没这一面。）
  const dirNull = tmp('owl-hooks-rep-null-');
  fs.writeFileSync(path.join(dirNull, `verify-${sha}-20260907-0101.json`), JSON.stringify({
    generatedAt: '2026-09-07T01:01:00.000Z',
    suite: 'required',
    status: 'passed',
    counts: { backend: null, engine: { pass: 5959, total: 5959 }, frontend: null },
  }), 'utf8');
  const a = runCommitMsg('收口（2026-09-07）：后端 9999/9999', { OWL_COMMIT_REPORT_DIR: dirNull });
  assert.equal(a.status, 0, '对账永不拦');
  assert.doesNotMatch(a.out, /✓/, `一段都没真比过就不许打任何 ✓：\n${a.out}`);
  assert.match(a.out, /无从对账/, '要如实说这份留档里没有这一面的机器计数');

  // 二、这一面标着 partial（那一趟没跑完）：数字在，但不许当完整结果比。
  const dirPartial = tmp('owl-hooks-rep-partial-');
  fs.writeFileSync(path.join(dirPartial, `verify-${sha}-20260907-0102.json`), JSON.stringify({
    generatedAt: '2026-09-07T01:02:00.000Z',
    suite: 'required',
    status: 'passed',
    counts: { backend: { pass: 800, total: 800, partial: true }, engine: null, frontend: null },
  }), 'utf8');
  const b = runCommitMsg('收口（2026-09-07）：后端 800/800', { OWL_COMMIT_REPORT_DIR: dirPartial });
  assert.equal(b.status, 0);
  assert.doesNotMatch(b.out, /✓/, `残缺计数不许被当成对上了：\n${b.out}`);
  assert.match(b.out, /partial/);

  // 三、反面：真有一面比得动时，✓ 那句话必须照打（别把「不许假装」写成「一律不说」）
  const dirReal = tmp('owl-hooks-rep-real-');
  fs.writeFileSync(path.join(dirReal, `verify-${sha}-20260907-0103.json`), JSON.stringify({
    generatedAt: '2026-09-07T01:03:00.000Z',
    suite: 'required',
    status: 'passed',
    counts: { backend: { pass: 1942, total: 1942 }, engine: null, frontend: null },
  }), 'utf8');
  const c = runCommitMsg('收口（2026-09-07）：后端 1942/1942', { OWL_COMMIT_REPORT_DIR: dirReal });
  assert.match(c.out, /✓/, `真比过就该说对上了：\n${c.out}`);
  assert.match(c.out, /真比过的 1 段/, '要说清到底比过几段');
});

test('T92 钩子 28：三个面的 pass 口径不同（引擎把跳过算作通过），两种读法都得认，别天天灌噪音', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const head = git(reportRepo(), ['rev-parse', '--short', 'HEAD']);
  const sha = (head.stdout || '').trim();
  assert.ok(!head.error && head.status === 0, `git rev-parse 失败：${head.stderr || ''}`);
  assert.match(sha, /^[0-9a-f]{6,}$/, '对账仓库必须有真实提交');
  const dir = tmp('owl-hooks-rep-sem-');
  fs.writeFileSync(path.join(dir, `verify-${sha}-20260907-0103.json`), JSON.stringify({
    generatedAt: '2026-09-07T01:03:00.000Z',
    suite: 'required',
    status: 'passed',
    counts: {
      // 后端：node 运行器口径，跳过不算通过 → 手写「1942/1942」（把跳过也算上）应当被认成对得上
      backend: { pass: 1941, total: 1942, skipped: 1, passCountsSkipped: false },
      // 引擎：unittest 口径，跳过算进通过 → 手写「5958/5959」（把跳过刨掉）也应当被认成对得上
      engine: { pass: 5959, total: 5959, skipped: 1, passCountsSkipped: true },
      frontend: null,
    },
  }), 'utf8');
  const logDir = tmp('owl-hooks-log-sem-');
  const r = runCommitMsg('收口（2026-09-07）：后端 1942/1942 · 引擎 5958/5959', {
    OWL_COMMIT_REPORT_DIR: dir,
    OWL_HOOKS_LOG_DIR: logDir,
    OWL_COMMIT_FILES: 'apps/backend/src/a.ts,engine/a.py',
  });
  assert.equal(r.status, 0, `对账永不拦：\n${r.out}`);
  assert.doesNotMatch(r.out, /对不上/, `两种读法都该认，不许判成对不上：\n${r.out}`);
  assert.ok(!fs.existsSync(path.join(logDir, 'commit-counts-mismatch.log')), '认得出就别往 mismatch 日志灌噪音');

  // 反面：真对不上的还是要报（别把「两种读法」写成「怎么写都算对」）
  const logDir2 = tmp('owl-hooks-log-sem2-');
  const bad = runCommitMsg('收口（2026-09-07）：后端 1900/1942', {
    OWL_COMMIT_REPORT_DIR: dir,
    OWL_HOOKS_LOG_DIR: logDir2,
    OWL_COMMIT_FILES: 'apps/backend/src/a.ts',
  });
  assert.equal(bad.status, 0);
  assert.match(bad.out, /对不上/, '真差着数就得报出来');
  assert.ok(fs.existsSync(path.join(logDir2, 'commit-counts-mismatch.log')),
    '真对不上就得留痕（「只留一行」已由钩子 19 钉住，这里不重复读回文件内容）');
});

test('T92 钩子 29：多文件清单必须按 NUL 切分——这一条正面咬住 `-z`', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-multi-');
  fs.mkdirSync(path.join(dir, 'apps/backend/src'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), '*.tmp\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'apps/backend/src/a.ts'), 'export const a = 1;\n', 'utf8');
  git(dir, ['add', '.gitignore', 'apps/backend/src/a.ts']);
  // 前提先自证：git 排出来的第一条是 .gitignore——它既不算文档也归不了面。
  // 这就是「撤掉 -z 会坏在哪」的着力点：少了 -z，两条会被换行粘成
  // 「.gitignore\napps/backend/src/a.ts」这**一个**假路径，它掉进「未识别」桶 →
  // 必填从「点名后端」松成「至少写一段」→ 下面这条只写前端段的提交就放行了。
  // 2026-09-07 在隔离副本里把 -z 单独撤掉实测过：同一条提交从 exit 1 变成 exit 0。
  // （中文名那条坑不能用来咬 -z：normPath 里的 C 引用反解是第二道，撤掉 -z 它照样把路径还原，
  //   四个方向全绿——钩子 24 咬的是那第二道，不是这一道。）
  const listed = git(dir, ['diff', '--cached', '--name-only']);
  assert.equal((listed.stdout || '').trim().split(/\r?\n/)[0], '.gitignore',
    `前提：git 列出来的第一条必须是 .gitignore：\n${listed.stdout}`);

  const bad = realCommit(dir, '收口（2026-09-07）：前端 1/1');
  assert.notEqual(bad.status, 0, `两个文件里有后端源码，只写前端段必须被拦：\n${bad.out}`);
  assert.match(bad.out, /「后端」/, '必须点名缺的是后端段——认得出面才点得出名');
  assert.match(bad.out, /apps\/backend\/src\/a\.ts/, '点名依据必须是那个真文件，不是粘成一坨的假路径');

  const good = realCommit(dir, '收口（2026-09-07）：前端 1/1 · 后端 1/1');
  assert.equal(good.status, 0, `补齐后端段就该放行：\n${good.out}`);
});

test('T92 钩子 30：--allow-empty 这一笔什么都没改，不许拿上一笔的面来点名', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const dir = realRepo('owl-hooks-allowempty-');
  fs.mkdirSync(path.join(dir, 'apps/backend/src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps/backend/src/real.ts'), 'export const a = 1;\n', 'utf8');
  git(dir, ['add', '-A']);
  assert.equal(realCommit(dir, '改了后端：后端 1/1').status, 0, '前提：上一笔真改了后端并提交成功');

  // 一段都不写：两种解释都不满足，照样拦（并集不是「怎么写都行」）。
  const none = realCommit(dir, '只写一句话，不改任何文件', ['--allow-empty']);
  assert.notEqual(none.status, 0, `一段都不写还是要拦：\n${none.out}`);

  // 这一笔真的没改任何文件，而上一版拿「HEAD^ 到索引」的文件当依据 → 要求写「后端」段，
  // 于是「写任意一段就行」这条本来走得通的路被堵死（2026-09-07 真机实测 exit=1）。
  const ok = realCommit(dir, '触发一次流水线：前端 1/1', ['--allow-empty']);
  assert.equal(ok.status, 0, `什么都没改的提交写了一段就该放行：\n${ok.out}`);
  assert.match(ok.out, /allow-empty/, '要如实说清这一笔为什么两种解释都算数');
});

test('T92 钩子 31：留档里 partial 写成字符串、或那一面有失败条目时，绝不打「✓ 一致」', (t) => {
  if (!gitAvailable()) { t.skip('本机没装 git，未跑（标成跳过，不掺进 pass）'); return; }
  const head = git(reportRepo(), ['rev-parse', '--short', 'HEAD']);
  const sha = (head.stdout || '').trim();
  assert.ok(!head.error && head.status === 0, `git rev-parse 失败：${head.stderr || ''}`);
  assert.match(sha, /^[0-9a-f]{6,}$/, '对账仓库必须有真实提交');
  const report = (dirPrefix: string, backend: unknown) => {
    const d = tmp(dirPrefix);
    fs.writeFileSync(path.join(d, `verify-${sha}-20260907-0101.json`), JSON.stringify({
      generatedAt: '2026-09-07T01:01:00.000Z', suite: 'required', status: 'passed',
      counts: { backend, engine: null, frontend: null },
    }), 'utf8');
    return d;
  };

  // 一、partial 写成字符串 "true"：留档是别的程序写的 JSON，同一个意思会有别的写法。
  // 上一版判据是 `=== true`，实测这一形状直接绕过守卫、照打「✓ 三段中真比过的 1 段…一致」。
  const a = runCommitMsg('收口（2026-09-07）：后端 800/800', {
    OWL_COMMIT_REPORT_DIR: report('owl-hooks-rep-pstr-', { pass: 800, total: 800, partial: 'true' }),
  });
  assert.equal(a.status, 0, '对账永不拦');
  assert.doesNotMatch(a.out, /✓/, `partial 换个写法就不算残缺＝给不标准写法开了道免检门：\n${a.out}`);
  assert.match(a.out, /partial/);

  // 二、那一面有失败条目：两种读法里「跳过计入通过」那一种恰好凑得上手打的数，于是拿到一个假 ✓。
  // 跳过算不算通过是**口径**问题（两种读法都算数），失败的条目不是口径问题，是真没过。
  const b = runCommitMsg('收口（2026-09-07）：后端 1941/1942', {
    OWL_COMMIT_REPORT_DIR: report('owl-hooks-rep-failed-', { pass: 1940, total: 1942, failed: 1, skipped: 1, passCountsSkipped: false }),
  });
  assert.equal(b.status, 0);
  assert.doesNotMatch(b.out, /✓/, `那一趟败了 1 条，不许对出一个「一致」来：\n${b.out}`);
  assert.match(b.out, /1 条失败/, '要说清是因为有失败条目才不比');

  // 三、反面：明确写着「没有这回事」时照样比得动——别把「默认拒绝」写成「一律不比」。
  const c = runCommitMsg('收口（2026-09-07）：后端 1942/1942', {
    OWL_COMMIT_REPORT_DIR: report('owl-hooks-rep-clean-', { pass: 1942, total: 1942, partial: false, failed: 0 }),
  });
  assert.equal(c.status, 0);
  assert.match(c.out, /✓/, `留档干净时该说对上了：\n${c.out}`);
  assert.match(c.out, /真比过的 1 段/);
});

test('T92 钩子 32：注入口真用上了就照样留一行痕（开关只是第一道）', () => {
  // 注入口能把任意提交判成免检，比三个正规逃生口更强；它们仨都会 logBypass，它却曾经一行不写。
  const logDir = tmp('owl-hooks-injlog2-');
  const r = runCommitMsg('顺手修个小问题', { OWL_COMMIT_FILES: 'README.md', OWL_HOOKS_LOG_DIR: logDir });
  assert.equal(r.status, 0, `注入成文档清单就走免检——这正是它比正规逃生口更强的地方：\n${r.out}`);
  const lines = fs.readFileSync(path.join(logDir, 'hooks-bypass.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1, '真用上注入口必须且只留一行');
  assert.match(lines[0], /commit-msg/);
  assert.match(lines[0], /skip=TEST_INJECTION:OWL_COMMIT_FILES/, '留痕要认得出是哪个注入口');

  // 反面：开了 OWL_HOOKS_TEST=1 但一个注入口都没真设值时不许留痕——
  // 否则每条测试都白白多出一行，留痕反而没人看了。
  const logDir2 = tmp('owl-hooks-injlog3-');
  const clean = runCommitMsg('收口（2026-09-07）：后端 1/1 · 引擎 1/1 · 前端 1/1', {
    OWL_COMMIT_FILES: '', OWL_COMMIT_GIT_DIR: '', OWL_HOOKS_LOG_DIR: logDir2,
  });
  assert.equal(clean.status, 0, `三段写全的提交必须放行：\n${clean.out}`);
  assert.ok(!fs.existsSync(path.join(logDir2, 'hooks-bypass.log')), '没真用上注入口就不该留痕');
});
