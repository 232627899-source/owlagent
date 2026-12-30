/**
 * C26（2026-09-06）· 引擎工具链收口的行为测试。
 *
 * 覆盖四件在这张卡里收口的事，**每一条都是行为断言**（真造输入、真调、真看输出），
 * 不是「grep 一下源码里有没有那串字」——那种写法把断言条件在脑子里取反、源码照样含那串字，测试照绿。
 *
 *   ① 解释器唯一真源 enginePython()：受控 venv 优先；venv 不在就回落全局并 WARN，**绝不抛错**
 *      （抛错＝刚 clone 的仓库连 compileall 都跑不了，那是拿拒绝替代本来能完成的活）。
 *   ② 硬地板现读 pyproject：读得到就用它，读不到返回 null ＝「不知道地板在哪」，而不是就地编一个数。
 *   ③ meetsFloor 按 (major, minor) 元组比：收口前那条式子会把 Python 4.0 判成不可用——本文件钉死它。
 *   ④ 跳过棘轮 judgeSkips：涨了要红、**条数持平但换了一条也要红**（2026-09-07 返工补的那条）、
 *      没量到要如实说未验（而不是当成 0）、比不了 id 时要如实说只比了条数。
 *   ⑤ 引擎静态检查在「跑不了 ruff」的环境里如实 SKIP 并退 0，且打出机器标记供 verify 记 status=skipped；
 *      装了 ruff 就必须真跑致命档，**并且盘上每一份 .py 都得进这一趟**（分母由本用例自己数一遍对账，
 *      不是信闸自报的一个魔数——2026-09-07 返工前那里是 `MIN_SCANNED = 200` 对实测 399 份）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const enginePythonMod = () => import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href);
const ratchetMod = () => import(new URL('../../../../scripts/engine-skip-ratchet.mjs', import.meta.url).href);

/** 造一个「只有 engine/pyproject.toml、没有 .venv」的临时仓库根。 */
function fixtureRoot(pyprojectBody: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-engpy-'));
  fs.mkdirSync(path.join(dir, 'engine'), { recursive: true });
  if (pyprojectBody !== null) fs.writeFileSync(path.join(dir, 'engine', 'pyproject.toml'), pyprojectBody, 'utf8');
  return dir;
}

test('解释器真源：本仓有受控 venv → 用它，且那个路径真的存在', async () => {
  const { enginePython } = await enginePythonMod();
  const r = enginePython(root, { quiet: true });
  if (!r.isVenv) {
    // 本机没建 venv 时如实跳过这一条（不假装通过，也不假红）——受控 venv 是可选的，回落那条腿另有用例。
    console.log('SKIP 本机没有 engine/.venv，跳过「用受控 venv」这一条（未验，不算绿）');
    return;
  }
  assert.ok(fs.existsSync(r.exe), `声称用受控 venv，那个解释器却不存在：${r.exe}`);
  assert.ok(r.exe.includes('.venv'), `受控 venv 的路径里该有 .venv：${r.exe}`);
});

test('解释器真源·铁律 0：venv 不在 → 回落全局 + 不抛错（绝不因此拒跑）', async () => {
  const { enginePython, GLOBAL_PYTHON } = await enginePythonMod();
  const dir = fixtureRoot('[project]\nrequires-python = ">=3.10"\n');
  const previous = process.env.OWLAGENT_PYTHON;
  try {
    // 只测未配置解释器时的回退。调用方指定解释器时的优先顺序由下一个测试覆盖。
    delete process.env.OWLAGENT_PYTHON;
    const r = enginePython(dir, { quiet: true }); // 不抛错本身就是断言的一部分：抛了这里就直接失败
    assert.equal(r.isVenv, false, 'venv 不在却说自己用了受控 venv');
    assert.equal(r.exe, GLOBAL_PYTHON, '回落时应当用全局解释器名');
    assert.equal(r.from, 'global');
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_PYTHON;
    else process.env.OWLAGENT_PYTHON = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('★解释器真源·三层顺序：受控 venv > OWLAGENT_PYTHON > 全局默认名', async () => {
  // 2026-09-07 返工把三份逐字重复的解析（两份安全平价检查 + RPA 桩测试）并到这份真源上。
  // 那三份原本认 OWLAGENT_PYTHON，真源当时不认——直接换过去就等于把「用环境变量指定解释器」
  // 这个能力从那三处砍掉（弱化）。所以真源补了这一层，顺序在这里钉死。
  const { enginePython } = await enginePythonMod();
  const old = process.env.OWLAGENT_PYTHON;
  const dir = fixtureRoot('[project]\nrequires-python = ">=3.10"\n'); // 没有 .venv
  try {
    process.env.OWLAGENT_PYTHON = '/tmp/some-other-python';
    const noVenv = enginePython(dir, { quiet: true });
    assert.equal(noVenv.exe, '/tmp/some-other-python', 'venv 不在时必须认 OWLAGENT_PYTHON');
    assert.equal(noVenv.from, 'env');
    // 空串不算「设了」（防「设成空字符串把解释器名清成空」）
    process.env.OWLAGENT_PYTHON = '   ';
    assert.equal(enginePython(dir, { quiet: true }).from, 'global', '空白值不算设过，应回落全局默认名');
    // venv 在场时 venv 优先（本仓有 venv 才验得动这一条）
    process.env.OWLAGENT_PYTHON = '/tmp/some-other-python';
    const here = enginePython(root, { quiet: true });
    if (here.isVenv) {
      assert.equal(here.from, 'venv', '受控 venv 在场时必须压过环境变量——它是本仓自己装的、版本可控');
      assert.notEqual(here.exe, '/tmp/some-other-python');
    } else {
      console.log('SKIP 本机没有 engine/.venv，跳过「venv 压过环境变量」这一条（未验，不算绿）');
    }
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_PYTHON; else process.env.OWLAGENT_PYTHON = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('命令行 --run：直接代跑，中文参数和退出码原样带到（打包脚本靠它，不再自己拼解释器路径）', () => {
  const script = path.join(root, 'scripts', 'engine-python.mjs');
  const ok = spawnSync(process.execPath, [script, '--run', '-I', '-c', 'import sys; sys.stdout.reconfigure(encoding="utf-8"); print("|".join(sys.argv[1:]))', '甲 乙', 'x'], { encoding: 'utf8' });
  assert.equal(ok.stdout.trim(), '甲 乙|x', ok.stderr);
  assert.equal(spawnSync(process.execPath, [script, '--run', '-I', '-c', 'raise SystemExit(7)']).status, 7);
});

test('硬地板现读 pyproject：写什么读到什么（改了 pyproject，守卫自动跟上）', async () => {
  const { requiresPythonFloor } = await enginePythonMod();
  const dir = fixtureRoot('[project]\nname = "x"\nrequires-python = ">=3.12"\n');
  try {
    const f = requiresPythonFloor(dir);
    assert.deepEqual({ major: f!.major, minor: f!.minor }, { major: 3, minor: 12 }, '没把 pyproject 里的地板读出来');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('硬地板读不到 → 返回 null（「不知道」，绝不就地编一个数当成第二份口径）', async () => {
  const { requiresPythonFloor, meetsFloor } = await enginePythonMod();
  const dir = fixtureRoot(null); // 连 pyproject 都没有
  try {
    assert.equal(requiresPythonFloor(dir), null, '读不到就该说读不到');
    // 而「不知道地板」的处置是放行，不是拒跑——不知道不等于不合格。
    assert.equal(meetsFloor({ major: 3, minor: 8, patch: 0, text: '3.8.0' }, null), true,
      '地板未知时必须放行：读不到一份 toml 就让引擎整套测试失联，那是用拒绝替代本来能完成的活');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('版本地板按 (major,minor) 元组比 —— Python 4.0 必须判为「可用」（收口前的真 bug）', async () => {
  const { meetsFloor } = await enginePythonMod();
  const floor = { major: 3, minor: 10, text: '3.10' };
  const v = (major: number, minor: number) => ({ major, minor, patch: 0, text: `${major}.${minor}.0` });
  // ★ 这一条就是钉那个 bug 的：老写法「大版本位<3 || 小版本位<10」会把 4.0 判成不可用。
  assert.equal(meetsFloor(v(4, 0), floor), true, 'Python 4.0 高于 3.10，必须可用——大版本一升就自动拒跑是 bug');
  assert.equal(meetsFloor(v(4, 9), floor), true);
  assert.equal(meetsFloor(v(3, 10), floor), true, '正好等于地板：可用');
  assert.equal(meetsFloor(v(3, 11), floor), true);
  assert.equal(meetsFloor(v(3, 9), floor), false, '低于地板：不可用');
  assert.equal(meetsFloor(v(2, 7), floor), false);
  assert.equal(meetsFloor(null, floor), false, '版本取不到 ＝ 真没法判，不许放行');
});

test('跳过棘轮：涨了要红，并点名新增的那几条', async () => {
  const { judgeSkips } = await ratchetMod();
  const base = { skipped: 1, skippedIds: ['tests.a.A.test_one'] };
  const grew = judgeSkips(
    { skipped: 3, detail: [{ id: 'tests.a.A.test_one', reason: '老的' }, { id: 'tests.b.B.test_new', reason: '缺依赖' }, { id: 'tests.c.C.test_new2', reason: '非 Windows' }] },
    base,
  );
  assert.equal(grew.status, 'grew');
  assert.deepEqual(grew.fresh.map((d: { id: string }) => d.id), ['tests.b.B.test_new', 'tests.c.C.test_new2'],
    '要点名新变成跳过的那几条——只报总数的话，红了也只能靠猜');
  assert.match(grew.message, /只许降不许涨/);
});

test('★跳过棘轮·身份互换：条数持平但换了一条 → 必须红并点名（2026-09-07 复核实测的漏网之鱼）', async () => {
  const { judgeSkips } = await ratchetMod();
  // 返工前只比条数：「修好一条 + 新跳一条」＝总数不变＝status 'ok'、fresh 空、一个字都不打印。
  // 实测原样：judgeSkips({skipped:1,detail:[{id:'…test_proxy_allowlist'}]},
  //                     {skipped:1,skippedIds:['…test_symlink_escape_caught_by_realpath']})
  //           → {"status":"ok","fresh":[]}。这里钉的就是它。
  const base = { skipped: 1, skippedIds: ['test_capability_policy.TestCapabilityPolicy.test_symlink_escape_caught_by_realpath'] };
  const swapped = judgeSkips(
    { skipped: 1, detail: [{ id: 'tests.test_net.TestNet.test_proxy_allowlist', reason: '临时关掉' }] },
    base,
  );
  assert.equal(swapped.status, 'grew', '条数一样但跳的不是同一批用例，绝不该判绿');
  assert.deepEqual(swapped.fresh.map((d: { id: string }) => d.id), ['tests.test_net.TestNet.test_proxy_allowlist'],
    '要逐条点名新跳的那条——只报总数的话，红了也只能靠猜');
  assert.equal(swapped.idsCompared, true, '两边都有 id，就必须如实标明这趟比过 id');
  // 反向：同一条 id 持平 → 绿（证明上面那条红是「身份换了」红的，不是「持平」红的）
  const same = judgeSkips({ skipped: 1, detail: [{ id: base.skippedIds[0]!, reason: '老的' }] }, base);
  assert.equal(same.status, 'ok', '同一条跳过持平必须绿');
  assert.match(same.message, /都在基线名单里/);
});

test('跳过棘轮：拿不到 id 时只比条数，且必须如实说「这趟没比 id」（不许拿没比冒充比过）', async () => {
  const { judgeSkips } = await ratchetMod();
  const noIdsInBaseline = judgeSkips({ skipped: 5, detail: [] }, { skipped: 5 });
  assert.equal(noIdsInBaseline.status, 'ok');
  assert.equal(noIdsInBaseline.idsCompared, false, '基线没记 id 就是没比过 id');
  assert.match(noIdsInBaseline.message, /只比了条数/, '没比 id 这件事必须写在结论里');
  const noDetail = judgeSkips({ skipped: 3, detail: [] }, { skipped: 5, skippedIds: ['a'] });
  assert.equal(noDetail.idsCompared, false, '文本回落解析给不出明细时同样是「没比 id」');
  assert.match(noDetail.message, /只比了条数/);
});

test('跳过棘轮：降了/持平是绿；没量到是「未验」而不是「跳过 0 条」', async () => {
  const { judgeSkips } = await ratchetMod();
  const base = { skipped: 5, skippedIds: [] };
  assert.equal(judgeSkips({ skipped: 5, detail: [] }, base).status, 'ok', '持平且没有新 id 才该绿');
  assert.equal(judgeSkips({ skipped: 0, detail: [] }, base).status, 'ok', '修好几条跳过是好事，不该逼人回来改基线才准绿');
  // ★ 分清「没量到」与「量到 0」：写 0 等于声称「这趟一条都没跳过」，那是编的。
  const un = judgeSkips({ skipped: null, detail: [] }, base);
  assert.equal(un.status, 'unmeasured');
  assert.match(un.message, /未验/);
  assert.notEqual(un.status, 'ok', '没量到绝不许当成通过');
});

test('引擎静态检查：跑不了 ruff → 打机器标记、如实说未验、退 0（不判红也不冒充绿）', () => {
  const bogus = path.join(os.tmpdir(), 'owl-no-such-python-' + process.pid + '.exe');
  const r = spawnSync('node', [path.join(root, 'scripts', 'engine-lint.mjs'), '--python', bogus], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 120_000,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  assert.equal(r.status, 0, `跑不了 ruff 的环境必须退 0（判红＝干净克隆从此跑不了 verify）：${out.slice(0, 300)}`);
  assert.match(out, /\[verify-skip\]/, ' 必须打机器标记，verify 据此在结果 json 里记 status=skipped');
  assert.match(out, /未验/, '必须如实说「未验」，不许把跳过说成通过');
  assert.doesNotMatch(out, /通过（致命档/, '跳过的那一趟不许打印「通过」');
});

test('★引擎静态检查·分母是事实不是魔数：盘上每一份 .py 都进了这一趟（本用例自己数一遍对账）', () => {
  // 返工前这里的防空转是 `MIN_SCANNED = 200`，而实测扫到 399 份——范围漂掉一半都不会红；
  // 补漏的写法则是点名 engine 根的 `_*.py`（.gitignore 里那一条挡住的**已知**那一处），
  // 将来任何一条新的忽略规则都会静悄悄再摘掉一批。现在分母改成「盘上有多少份 .py」这件事实。
  // 本用例**自己独立走一遍盘**，再拿闸打印的对账数字比——两边各算各的，对不上就说明有一边在编。
  const SKIP = new Set(['.venv', 'venv', '__pycache__', '.git', 'node_modules', '.ruff_cache', '.mypy_cache', '.pytest_cache', '.tox']);
  const countPy = (dir: string): number => {
    let n = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP.has(e.name)) n += countPy(path.join(dir, e.name)); continue; }
      if (e.name.endsWith('.py')) n += 1;
    }
    return n;
  };
  const onDisk = countPy(path.join(root, 'engine'));
  assert.ok(onDisk > 0, '引擎目录下一份 .py 都没有？那是本用例自己的路径错了');

  const r = spawnSync('node', [path.join(root, 'scripts', 'engine-lint.mjs')], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 600_000,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (/\[verify-skip\]/.test(out)) {
    console.log('SKIP 本机没装 ruff，跳过「范围对账」这一条（未验，不算绿）');
    return;
  }
  const m = /盘上 (\d+) 份 \.py，ruff 自己发现 (\d+) 份，显式补进 (\d+) 份[^，]*，本趟实扫 (\d+) 份/.exec(out);
  assert.ok(m, `闸必须每趟报出范围对账（盘上/发现/补进/实扫），否则没人看得见范围漂没漂：${out.slice(0, 400)}`);
  assert.equal(Number(m![1]), onDisk, '闸报的「盘上 N 份」与本用例自己数的对不上——有一边的分母是编的');
  assert.ok(Number(m![4]) >= onDisk, `实扫 ${m![4]} 份 < 盘上 ${onDisk} 份：有文件被忽略规则摘掉了还没补回来`);
  assert.equal(r.status, 0, `范围对账通过时这一趟应当整体退 0：${out.slice(0, 600)}`);
});

test('引擎静态检查：本仓装了 ruff 时真跑致命档且通过（装了就必须真验，不许一路 SKIP 蒙混）', () => {
  const r = spawnSync('node', [path.join(root, 'scripts', 'engine-lint.mjs')], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 600_000,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (/\[verify-skip\]/.test(out)) {
    console.log('SKIP 本机没装 ruff，跳过「真跑致命档」这一条（未验，不算绿）');
    assert.equal(r.status, 0);
    return;
  }
  assert.equal(r.status, 0, `引擎静态检查（致命档）未过：${out.slice(0, 1200)}`);
  assert.match(out, /致命档/);
});
