/**
 * C26（2026-09-07 返工）· 测试目录类型检查那道闸的**输入集棘轮**的行为测试。
 *
 * 复核实测的病：那道闸的「默认拒绝一切放宽」只管 compilerOptions，完全不管输入集——
 * 把 apps/backend/tsconfig.test.json 的 include 从 [src/**, test/**\/*.ts, _*_test.ts]
 * 收窄成 [src/**, test/unit/*.ts]，234 条诊断当场只剩 10 条、零违例照绿；
 * 只加一条 exclude 也能让 140 条凭空消失。原因是 exclude 根本不出现在 compilerOptions 里，
 * 而 include 当时只被一句 `/test\//.test(inc)` 看着——那句判据本身就是「源码字面量断言」的形状。
 *
 * 现在判据换成「拿编译器自己算出来的实际输入文件列表跟台账对账」。本文件钉两件事：
 *   ① 判据本身（checkInputs 是纯函数，喂几组数直接看它答什么）——四种情形逐一造；
 *   ② **真台账里真的有那份输入清单**。少了它，上面那条判据在真仓库里就是空转：
 *      台账没记 inputs，checkInputs 一条都不判，闸照绿——那才是最难发现的一种假。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

// URL 形态的动态 import：测试档 rootDir 是 apps/，静态引用仓库根的 scripts/ 会撞 TS6059，
// 而为了引一个工具件去放宽编译选项，正是这张卡要消灭的东西。
type Pass = { label: string; pass: string; ran: boolean; inputs: string[] };
type Baseline = { inputs?: Record<string, string[]>; configs?: Record<string, { include: string[]; exclude: string[] }>; total?: number };
const gateMod = () => import(new URL('../../../../scripts/typecheck-test.mjs', import.meta.url).href) as Promise<{
  checkInputs: (results: Pass[], baseline: Baseline, root: string) => string[];
  readBaseline: (root?: string) => Baseline;
  relativizeConfigPaths: (root: string, list: string[]) => string[];
}>;

/** 造一个临时目录，里面放几份空文件——「还在盘上」这件事是 checkInputs 的判据之一。 */
function withFiles(rels: string[], fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-tcin-'));
  try {
    for (const rel of rels) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, '// fixture\n', 'utf8');
    }
    fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const mkPass = (inputs: string[]): Pass => ({ label: '后端测试目录类型检查', pass: 'backend', ran: true, inputs });

test('★输入集棘轮：台账记过、还在盘上的文件不再是这趟的输入 → 当场红并点名', async () => {
  const { checkInputs } = await gateMod();
  withFiles(['a.ts', 'b.ts'], (dir) => {
    const baseline: Baseline = { inputs: { backend: ['a.ts', 'b.ts'] } };
    // 这一趟只收了 a.ts —— b.ts 还在盘上却掉出了输入集（收窄 include / 加 exclude 就长这样）
    const v = checkInputs([mkPass(['a.ts'])], baseline, dir);
    assert.equal(v.length, 1, `应当正好一条违例：${JSON.stringify(v)}`);
    assert.match(v[0]!, /b\.ts/, '违例必须点名掉出去的那份，否则红了也只能靠猜');
    assert.match(v[0]!, /覆盖面被砍/, '要说清这是「覆盖面被砍」，不是「诊断变少了」');
    // 反向：两份都收进来 → 一条违例都没有（证明上面那条红的是「掉出输入集」）
    assert.deepEqual(checkInputs([mkPass(['a.ts', 'b.ts'])], baseline, dir), []);
  });
});

test('输入集棘轮：文件真被删了 → 这里不判（那由测试资产清单那道只涨不降的棘轮管，两处别互相冒充）', async () => {
  const { checkInputs } = await gateMod();
  withFiles(['a.ts'], (dir) => {
    // 台账里有 gone.ts，盘上已经没有了：不是「覆盖面被砍」，是「文件被删了」
    const v = checkInputs([mkPass(['a.ts'])], { inputs: { backend: ['a.ts', 'gone.ts'] } }, dir);
    assert.deepEqual(v, [], '删文件不该在这道闸里红——判据各管各的，混在一起两边都说不清');
  });
});

test('输入集棘轮·防空转：这一趟一个输入文件都没收到 → 判红（全绿也是空转）', async () => {
  const { checkInputs } = await gateMod();
  withFiles([], (dir) => {
    const v = checkInputs([mkPass([])], { inputs: { backend: [] } }, dir);
    assert.equal(v.length, 1, `应当红在空转：${JSON.stringify(v)}`);
    assert.match(v[0]!, /0 份/);
    assert.match(v[0]!, /空转/, '要如实说是空转，而不是「没有违例」');
  });
});

test('输入集棘轮：台账里没登记这一趟 → 如实不判（首次立账/夹具），不拿「没登记」当「通过」', async () => {
  const { checkInputs } = await gateMod();
  withFiles(['a.ts'], (dir) => {
    assert.deepEqual(checkInputs([mkPass(['a.ts'])], {}, dir), [], '没登记就别判——但也别声称比过了');
    assert.deepEqual(checkInputs([{ ...mkPass([]), ran: false }], { inputs: { backend: ['a.ts'] } }, dir), [],
      '这趟压根没跑起来时不在这里判（那由「没跑起来＝未验」那条判据管）');
  });
});

test('★真台账里真的有输入清单：少了它，上面那条棘轮在真仓库里就是空转', async () => {
  const { readBaseline } = await gateMod();
  const b = readBaseline(root);
  for (const pass of ['backend', 'frontend']) {
    const list = (b.inputs || {})[pass];
    assert.ok(Array.isArray(list) && list.length >= 100,
      `台账里没有 ${pass} 那趟的输入清单（或少得不像话：${Array.isArray(list) ? list.length : '缺失'} 份）——`
      + '没有清单，checkInputs 一条都不判，闸就永远绿');
  }
  const backend = (b.inputs || {}).backend || [];
  // 这三类各至少一份：把 include 收窄成只剩一类，是最省事的「覆盖面被砍」，得看得见
  assert.ok(backend.some((f) => f.startsWith('apps/backend/test/')), '台账里一份 apps/backend/test/ 下的文件都没有');
  assert.ok(backend.some((f) => /^apps\/backend\/_[^/]+_test\.ts$/.test(f)), '台账里一份后端根的 _*_test.ts 都没有（那 25 支是必跑门禁真跑的）');
  assert.ok(backend.some((f) => f.startsWith('apps/backend/src/')), '台账里一份 apps/backend/src/ 下的文件都没有');
  for (const cwdRel of ['apps/backend', 'apps/frontend']) {
    const c = (b.configs || {})[cwdRel];
    assert.ok(c && Array.isArray(c.include), `${cwdRel} 的 include 没进台账——改输入集就看不见了`);
    assert.ok(c && Array.isArray(c.exclude), `${cwdRel} 的 exclude 没进台账——加一条 exclude 就能悄悄砍覆盖面`);
  }
});

// ══ 2026-09-07 第二轮返工补：台账里不许再钉**本机绝对路径** ═════════════════════════════
// 复核端到端实测：apps/backend/tsconfig.json 里根本没写 exclude，是 tsc 由 outDir 自动补的，
// 而 `tsc --showConfig` 把它解析成以工程所在位置为锚的**绝对路径**。于是台账里钉进了
// `D:/AI项目/owlagent/apps/backend/dist`。把同一份 tsconfig 复制到另一个路径下跑同一句
// --showConfig，exclude 就变成那个路径（include 一字不差）——这道闸在任何不是本机那个位置的
// 地方都会红，且无解（--write 只会把新机器的路径写死进去，两个位置永远不可能同时绿）。
// 干净克隆、CI、打包验证目录、本仓当前挂着的多个 worktree 全中招——收口引入的能力弱化（铁律 0）。
test('★路径无关：include / exclude 入台账前折成仓库相对路径（换个位置跑不许因此变红）', async () => {
  const { relativizeConfigPaths } = await gateMod();
  const win = path.sep === '\\';
  const abs = path.join(root, 'apps', 'backend', 'dist');
  assert.deepEqual(relativizeConfigPaths(root, [abs]), ['apps/backend/dist'],
    '仓库内的绝对路径必须折成仓库相对路径，否则台账钉的是「这台机器」而不是「这个仓库」');
  assert.deepEqual(relativizeConfigPaths(root, ['src/**/*', 'test/**/*.ts']), ['src/**/*', 'test/**/*.ts'],
    '本来就是相对的原样不动');
  const outside = win ? 'C:/somewhere/else/dist' : '/somewhere/else/dist';
  assert.deepEqual(relativizeConfigPaths(root, [outside]), [outside],
    '仓库之外的绝对路径折不动，就原样保留——不假装折得动');
  // 同一份配置在两个不同的仓库根下，折完必须得到同一个答案（这才是「换个位置也对得上」）
  const rootA = win ? 'D:/repo-a' : '/repo-a';
  const rootB = win ? 'C:/Users/somebody/My Projects/repo-b' : '/home/somebody/My Projects/repo-b';
  assert.deepEqual(
    relativizeConfigPaths(rootA, [`${rootA}/apps/backend/dist`]),
    relativizeConfigPaths(rootB, [`${rootB}/apps/backend/dist`]),
    '同一份 tsconfig 在两个位置解析出的绝对路径，折完必须一模一样',
  );
});

test('★真台账里一条本机绝对路径都没有（有一条，这道闸在别的位置就永远红）', async () => {
  const { readBaseline } = await gateMod();
  const b = readBaseline(root);
  for (const [cwdRel, c] of Object.entries(b.configs || {})) {
    for (const key of ['include', 'exclude'] as const) {
      for (const v of c[key] || []) {
        assert.equal(path.isAbsolute(v), false,
          `台账 configs.${cwdRel}.${key} 里钉着绝对路径「${v}」——换台机器/换个目录跑就必红，且 --write 也解不开`);
        assert.equal(/^[A-Za-z]:[\\/]/.test(v), false, `台账 configs.${cwdRel}.${key} 里钉着盘符路径「${v}」`);
      }
    }
  }
});
