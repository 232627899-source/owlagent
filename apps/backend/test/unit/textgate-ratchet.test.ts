/**
 * C26（2026-09-06）· 源码文本闸棘轮的自测 —— 全部是**行为断言**：造一份临时仓库、真跑量具与闸、看输出。
 *
 * 为什么不是「grep 一下 textgate-count.mjs 里有没有写 readFileSync」：那正是这张卡要消灭的东西
 * （把断言条件在脑子里取反、源码照样含那串字，测试照绿）。这里每一条都真造输入、真跑、真看结果。
 *
 * 两组：
 *   ① 量具数得准不准 —— 夹具里摆十种写法（含三种今天仓库里还没有的），逐种验证都被数到。
 *      这是「分母自检」：上一批吃过亏的地方就是量具漏了一类，于是那条棘轮量不到它要量的东西。
 *   ② 闸判得对不对 —— 每条判据都造一次违例，看它当场红；违例移走再看它转绿。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

type GateOut = {
  violations: string[];
  gates: {
    scannedFiles: number; total: number; behavior: number; allAsserts: number;
    byFile: Record<string, number>;
    hiddenList: Array<{ file: string; line: number; text: string }>;
  };
  suppressions: { totals: Record<string, number>; byFile: Record<string, Record<string, number>> };
};

function runGate(fixtureRoot: string, extra: string[] = []): { out: GateOut; status: number | null } {
  const r = spawnSync('node', [path.join(root, 'scripts', 'textgate-gate.mjs'), '--root', fixtureRoot, '--json', '--min-scanned', '1', ...extra], {
    cwd: root, encoding: 'utf8', shell: false,
  });
  const text = (r.stdout || '').trim();
  assert.ok(text.startsWith('{'), `闸没有输出 json（stdout=${text.slice(0, 200)} / stderr=${(r.stderr || '').slice(0, 400)}）`);
  return { out: JSON.parse(text) as GateOut, status: r.status };
}

/** 造一份最小仓库：<tmp>/apps/backend/test/ 下放夹具文件，外加一份基线。 */
function makeFixture(files: Record<string, string>, baseline: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-textgate-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'textgate-baseline.json'), JSON.stringify(baseline, null, 2), 'utf8');
  return dir;
}

// ── 夹具素材：十种「读源码 → 断言」的写法，每种恰好一条断言 ─────────────────────
// 前七种是今天仓库里真实存在的写法（grep 尺子对其中四种完全无效）；
// 后三种是**今天仓库里还没有**的写法，摆在这里就是为了验证判据是「数据流到断言」而不是「见过的函数名清单」。
const HELPER_TS = `
import { readFileSync } from 'node:fs';
export function readSrc(p: string): string { return readFileSync(p, 'utf8'); }
`;

const STYLES_TS = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFileSync, readFileSync as rf, createReadStream, openAsBlob } from 'node:fs';
import { readSrc } from './helpers.js';

const F = __filename;

// ①直读
const s1 = readFileSync(F, 'utf8');
assert.ok(s1.length > 0, '①');
// ②改名 import
const s2 = rf(F, 'utf8');
assert.ok(s2.length > 0, '②');
// ③默认导入的命名空间成员
const s3 = fs.readFileSync(F, 'utf8');
assert.ok(s3.length > 0, '③');
// ④fs.promises.readFile
const s4 = await fs.promises.readFile(F, 'utf8');
assert.ok(s4.length > 0, '④');
// ⑤createReadStream
assert.ok(!!createReadStream(F), '⑤');
// ⑥本文件内的包装函数 + 在循环里调（一次计数背后是一整批断言的那种写法）
const rd = (p: string) => readFileSync(p, 'utf8');
for (const p of [F]) { assert.ok(rd(p).length > 0, '⑥'); }
// ⑦跨文件从 helper 导入的读源码函数
assert.ok(readSrc(F).length > 0, '⑦');
// ⑧动态取 fs 模块后读
const fsx = await import('node:fs');
assert.ok(fsx.readFileSync(F, 'utf8').length > 0, '⑧');
// ⑨读完再链式加工
const s9 = readFileSync(F, 'utf8').replace(/a/g, 'b');
assert.ok(s9.length > 0, '⑨');
// ⑩先声明后赋值
let s10: string;
s10 = readFileSync(F, 'utf8');
assert.ok(s10.length > 0, '⑩');
// ⑪没变量、直接读在断言参数里（仓库今天没有这种写法）
assert.ok(readFileSync(F, 'utf8').includes('assert'), '⑪');
// ⑫openAsBlob（仓库今天没人用）
assert.ok((await openAsBlob(F)).size > 0, '⑫');
// ⑬两层包装（仓库今天没有）
const rd1 = (p: string) => readFileSync(p, 'utf8');
const rd2 = (p: string) => rd1(p).trim();
assert.ok(rd2(F).length > 0, '⑬');

// —— 以下三条是**行为断言**（不碰任何文件内容），用来验证双账本的分母 ——
assert.equal(1 + 1, 2, '行为1');
assert.equal('a'.toUpperCase(), 'A', '行为2');
assert.ok([1, 2, 3].includes(2), '行为3');
`;

const TEXT_STYLES = 13;
const BEHAVIOR_STYLES = 3;

function baseFixture(): string {
  return makeFixture(
    { 'apps/backend/test/helpers.ts': HELPER_TS, 'apps/backend/test/styles.test.ts': STYLES_TS },
    {
      textAsserts: { total: TEXT_STYLES, behavior: BEHAVIOR_STYLES, byFile: { 'apps/backend/test/styles.test.ts': TEXT_STYLES } },
      behavior: BEHAVIOR_STYLES,
      suppressions: { totals: { expectError: 0, tsIgnore: 0, tsNocheck: 0, asAny: 0, asUnknownAs: 0 }, byFile: {} },
      allow: [],
    },
  );
}

test('量具：十三种「读源码→断言」的写法逐种都被数到（含三种仓库今天还没有的写法）', () => {
  const dir = baseFixture();
  try {
    const { out } = runGate(dir);
    assert.deepEqual(out.violations, [], '基准夹具本身不该有违例：\n' + out.violations.join('\n'));
    // 逐种验证的做法：把某一种从夹具里摘掉，总数必须正好少 1。少不了 1 ＝ 那种写法压根没被数到。
    assert.equal(out.gates.byFile['apps/backend/test/styles.test.ts'], TEXT_STYLES, '文本断言数与夹具里摆的种数不符');
    assert.equal(out.gates.behavior, BEHAVIOR_STYLES, '行为断言数（＝断言总数 − 文本断言）不对');
    assert.equal(out.gates.allAsserts, TEXT_STYLES + BEHAVIOR_STYLES, '断言总数不对');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('量具·逐种拆解：摘掉任意一种写法，计数必须正好少 1（少不了＝那种写法没被数到）', () => {
  const markers = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫', '⑬'];
  const missed: string[] = [];
  for (const m of markers) {
    // 把那一条断言换成一条等价的行为断言：读还在、断言还在，只是不再拿文件内容去断。
    const trimmed = STYLES_TS.replace(new RegExp(`assert\\.ok\\([^\\n]*'${m}'\\);`), `assert.ok(true, '${m}');`);
    assert.notEqual(trimmed, STYLES_TS, `夹具里找不到标记 ${m} 那条断言（夹具与本用例失同步）`);
    const dir = makeFixture(
      { 'apps/backend/test/helpers.ts': HELPER_TS, 'apps/backend/test/styles.test.ts': trimmed },
      { textAsserts: { total: TEXT_STYLES, behavior: BEHAVIOR_STYLES, byFile: { 'apps/backend/test/styles.test.ts': TEXT_STYLES } }, behavior: 0, suppressions: { totals: {}, byFile: {} }, allow: [] },
    );
    try {
      const { out } = runGate(dir);
      const n = out.gates.byFile['apps/backend/test/styles.test.ts'] ?? 0;
      if (n !== TEXT_STYLES - 1) missed.push(`${m}：摘掉后仍数出 ${n} 条（应为 ${TEXT_STYLES - 1}）`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  assert.deepEqual(missed, [], '有写法没被量具数到——分母漏了一类，棘轮就量不到它要量的东西：\n' + missed.join('\n'));
});

test('闸·反向自检：基线外的新文件带文本断言 → 当场红；移走 → 转绿', () => {
  const dir = baseFixture();
  const extra = path.join(dir, 'apps', 'backend', 'test', 'sneaky.test.ts');
  try {
    fs.writeFileSync(extra, "import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nassert.ok(readFileSync(__filename, 'utf8').includes('x'), '偷加一条文本闸');\n", 'utf8');
    const red = runGate(dir);
    assert.equal(red.status, 1, '偷加一条文本闸，闸必须非 0 退出');
    assert.ok(red.out.violations.some((v) => v.includes('sneaky.test.ts') && v.includes('基线外的新文件')), '违例里必须点名那个新文件：\n' + red.out.violations.join('\n'));
    fs.rmSync(extra);
    const green = runGate(dir);
    assert.equal(green.status, 0, '移走之后必须转绿（否则这条断言证明不了是它红的）');
    assert.deepEqual(green.out.violations, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·反向自检：同一文件里文本断言涨了 → 当场红（只许降不许涨）', () => {
  const dir = makeFixture(
    { 'apps/backend/test/helpers.ts': HELPER_TS, 'apps/backend/test/styles.test.ts': STYLES_TS },
    { textAsserts: { total: TEXT_STYLES - 1, behavior: BEHAVIOR_STYLES, byFile: { 'apps/backend/test/styles.test.ts': TEXT_STYLES - 1 } }, behavior: BEHAVIOR_STYLES, suppressions: { totals: {}, byFile: {} }, allow: [] },
  );
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1);
    assert.ok(out.violations.some((v) => /只许降不许涨/.test(v)), '违例里要说清「只许降」：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·反向自检：allow 豁免缺 reason → 当场红（理由是必填字段，不是提醒文字）', () => {
  const dir = baseFixture();
  const bl = path.join(dir, 'scripts', 'textgate-baseline.json');
  const extra = path.join(dir, 'apps', 'backend', 'test', 'sneaky.test.ts');
  fs.writeFileSync(extra, "import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nassert.ok(readFileSync(__filename, 'utf8').includes('x'), 'x');\n", 'utf8');
  try {
    const j = JSON.parse(fs.readFileSync(bl, 'utf8')) as { allow: unknown[] };
    // ① 有 cap、没 reason：闸必须红，且既红在「缺 reason」也红在「这条豁免不算数、文件仍超上限」。
    j.allow = [{ file: 'apps/backend/test/sneaky.test.ts', cap: 1 }];
    fs.writeFileSync(bl, JSON.stringify(j, null, 2), 'utf8');
    const noReason = runGate(dir);
    assert.equal(noReason.status, 1, '缺 reason 的豁免必须红');
    assert.ok(noReason.out.violations.some((v) => v.includes('缺非空 reason')), '要点名缺 reason：\n' + noReason.out.violations.join('\n'));
    assert.ok(noReason.out.violations.some((v) => v.includes('sneaky.test.ts') && !v.includes('缺非空 reason')), '缺 reason 的豁免不许生效——文件本身仍须被判超上限');
    // ② reason 是空白串也不算数（防「写个空格糊弄」）
    j.allow = [{ file: 'apps/backend/test/sneaky.test.ts', cap: 1, reason: '   ' }];
    fs.writeFileSync(bl, JSON.stringify(j, null, 2), 'utf8');
    assert.equal(runGate(dir).status, 1, '空白 reason 同样不算数');
    // ③ 写清理由后放行
    j.allow = [{ file: 'apps/backend/test/sneaky.test.ts', cap: 1, reason: '夹具用：验证带理由的豁免确实能放行', batch: 'C26-自测' }];
    fs.writeFileSync(bl, JSON.stringify(j, null, 2), 'utf8');
    const okRun = runGate(dir);
    assert.equal(okRun.status, 0, '写了理由就该放行：\n' + okRun.out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·反向自检：靠删断言把文本断言数做低 → 行为账本当场红（分母塌了藏不住）', () => {
  // 把三条行为断言删掉、同时删掉两条文本断言：文本账面「降了 2」看着像转换成果，
  // 实则一条都没转、还少了三条行为断言。双账本就是拦这个的。
  const gutted = STYLES_TS
    .replace(/assert\.equal\(1 \+ 1, 2, '行为1'\);/, '')
    .replace(/assert\.equal\('a'\.toUpperCase\(\), 'A', '行为2'\);/, '')
    .replace(/assert\.ok\(\[1, 2, 3\]\.includes\(2\), '行为3'\);/, '')
    .replace(/assert\.ok\(s1\.length > 0, '①'\);/, '')
    .replace(/assert\.ok\(s2\.length > 0, '②'\);/, '');
  const dir = makeFixture(
    { 'apps/backend/test/helpers.ts': HELPER_TS, 'apps/backend/test/styles.test.ts': gutted },
    { textAsserts: { total: TEXT_STYLES, behavior: BEHAVIOR_STYLES, byFile: { 'apps/backend/test/styles.test.ts': TEXT_STYLES } }, behavior: BEHAVIOR_STYLES, suppressions: { totals: {}, byFile: {} }, allow: [] },
  );
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1, '删断言必须红');
    assert.ok(out.violations.some((v) => v.includes('行为断言合计')), '要红在行为账本上：\n' + out.violations.join('\n'));
    assert.equal(out.gates.total, TEXT_STYLES - 2, '文本账面确实降了 2（这正是单账本看不出问题的地方）');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·反向自检：拿 as any / @ts-expect-error 压过类型检查 → 抑制点账本当场红', () => {
  const dir = baseFixture();
  const extra = path.join(dir, 'apps', 'backend', 'test', 'escape.test.ts');
  try {
    fs.writeFileSync(extra, "const x: unknown = 1;\nconst y = x as any;\n// @ts-expect-error 故意的\nconst z: number = 'a';\nexport { y, z };\n", 'utf8');
    const { out, status } = runGate(dir);
    assert.equal(status, 1, '新增抑制点必须红');
    assert.ok(out.violations.some((v) => v.includes('escape.test.ts') && v.includes('asAny')), 'as any 要被点名：\n' + out.violations.join('\n'));
    assert.ok(out.violations.some((v) => v.includes('escape.test.ts') && v.includes('expectError')), '@ts-expect-error 要被点名');
    assert.equal(out.suppressions.byFile['apps/backend/test/escape.test.ts'].asAny, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·反向自检：字符串字面量里写着 "as any" 不算抑制点（判据是语法不是 grep）', () => {
  const dir = baseFixture();
  const extra = path.join(dir, 'apps', 'backend', 'test', 'notescape.test.ts');
  try {
    fs.writeFileSync(extra, "export const doc = '不要写 x as any，也不要写 @ts-ignore';\n", 'utf8');
    const { status } = runGate(dir);
    assert.equal(status, 0, '只是提了一嘴这几个词的文件不该被判成抑制点');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·allow：同一文件文本与类型豁免各自生效，超过任一额度仍拒绝', () => {
  const file = 'apps/backend/test/dual.test.ts';
  const src = "import fs from 'node:fs';\nimport assert from 'node:assert/strict';\nconst value: unknown = 1;\nassert.ok(fs.readFileSync(__filename, 'utf8').length > 0);\nconst cast = value as unknown as { x: number };\nexport { cast };\n";
  const dir = makeFixture({ [file]: src }, {
    textAsserts: { total: 0, byFile: {} },
    behavior: 0,
    suppressions: { totals: { asUnknownAs: 1 }, byFile: {} },
    allow: [
      { file, cap: 1, reason: '一条真实的测试产物读取', batch: 'dual-kind' },
      { file, cap: 1, kind: 'suppression', reason: '一个故障注入替身', batch: 'dual-kind' },
    ],
  });
  try {
    const allowed = runGate(dir);
    assert.equal(allowed.status, 0, allowed.out.violations.join('\n'));
    fs.writeFileSync(path.join(dir, file), src + "\nassert.ok(fs.readFileSync(__filename, 'utf8').length > 0);\nconst second = value as unknown as { x: number };\n", 'utf8');
    const over = runGate(dir);
    assert.equal(over.status, 1);
    assert.ok(over.out.violations.some((v) => v.includes('源码文本断言')), '文本超额仍须拒绝');
    assert.ok(over.out.violations.some((v) => v.includes('asUnknownAs')), '类型替身超额仍须拒绝');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·防空转：扫不到文件时必须红，而不是「没有违例」', () => {
  const dir = makeFixture({}, { textAsserts: { total: 0, byFile: {} }, behavior: 0, suppressions: { totals: {}, byFile: {} }, allow: [] });
  try {
    const r = spawnSync('node', [path.join(root, 'scripts', 'textgate-gate.mjs'), '--root', dir, '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 1, '空目录必须红');
    assert.ok(/门禁空转/.test(r.stdout || ''), '要如实说是空转不是没违例：' + (r.stdout || '').slice(0, 300));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('闸·真仓库：当前仓库通过棘轮，且真扫到足够多的文件（守恒：合计＝各文件之和）', () => {
  const r = spawnSync('node', [path.join(root, 'scripts', 'textgate-gate.mjs'), '--json'], { cwd: root, encoding: 'utf8' });
  const out = JSON.parse((r.stdout || '{}').trim()) as GateOut;
  assert.deepEqual(out.violations, [], '本仓触发了文本闸棘轮：\n' + (out.violations || []).join('\n'));
  assert.ok(out.gates.scannedFiles >= 100, `只扫到 ${out.gates.scannedFiles} 份测试 .ts——扫不到＝门禁空转`);
  const sum = Object.values(out.gates.byFile).reduce((a, b) => a + b, 0);
  assert.equal(sum, out.gates.total, '守恒：文本断言合计必须等于各文件之和');
  assert.equal(r.status, 0);
});

// ══ 2026-09-07 返工补的第四组：**统计范围本身也上棘轮** ═══════════════════════════
// 复核实测的病：文本账只扫 apps/backend/test，抑制点账却还扫 apps/frontend/test 与后端根的
// `_*_test.ts`——把读源码断言原样搬进 apps/frontend/test，文本账凭空少 5 条、行为账一个数没动，
// 闸打印「棘轮通过」。一条都没转换，指标却「降了 5」。
// 光把两本账的范围并齐还不够：范围本身要是能被悄悄改小，棘轮照样是纸的。
// 下面三条各造一次「范围被改小」的违例，看闸红不红；再把违例撤掉，看它转绿。

test('★范围棘轮：基线记过、还在盘上的文件掉出统计范围 → 当场红并点名；搬回来 → 转绿', () => {
  const inScope = 'apps/backend/test/styles.test.ts';
  const outOfScope = 'apps/backend/nottest/moved.test.ts'; // 不在任何一条 SCAN_SPEC 里
  const baseline = {
    scope: { files: [inScope, outOfScope], perSpec: {} },
    textAsserts: { total: TEXT_STYLES, behavior: BEHAVIOR_STYLES, byFile: { [inScope]: TEXT_STYLES } },
    behavior: BEHAVIOR_STYLES,
    suppressions: { totals: {}, byFile: {} },
    allow: [],
  };
  const dir = makeFixture(
    { 'apps/backend/test/helpers.ts': HELPER_TS, [inScope]: STYLES_TS, [outOfScope]: "export const x = 1;\n" },
    baseline,
  );
  try {
    const red = runGate(dir);
    assert.equal(red.status, 1, '基线记过的文件掉出范围必须红——范围被改小＝指标凭空变好');
    assert.ok(red.out.violations.some((v) => v.includes('moved.test.ts') && v.includes('掉出去')),
      '违例里要点名掉出去的那份：\n' + red.out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // 反向：同一份文件放在范围内 → 绿（证明上面那条红的是「掉出范围」，不是别的）
  const dir2 = makeFixture(
    { 'apps/backend/test/helpers.ts': HELPER_TS, [inScope]: STYLES_TS, 'apps/backend/test/moved.test.ts': "export const x = 1;\n" },
    { ...baseline, scope: { files: [inScope, 'apps/backend/test/moved.test.ts'], perSpec: {} } },
  );
  try {
    const green = runGate(dir2);
    assert.deepEqual(green.out.violations, [], '搬回范围内就该绿：\n' + green.out.violations.join('\n'));
    assert.equal(green.status, 0);
  } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
});

test('★范围棘轮：基线里有份数的 spec 今天解析到 0 份 → 当场红（整条范围被摘掉）', () => {
  const dir = makeFixture(
    { 'apps/backend/test/helpers.ts': HELPER_TS, 'apps/backend/test/styles.test.ts': STYLES_TS },
    {
      // 基线说 frontend-test 那条范围原本有 6 份，而夹具里根本没有 apps/frontend/test
      scope: { files: [], perSpec: { 'backend-test': 2, 'frontend-test': 6 } },
      textAsserts: { total: TEXT_STYLES, behavior: BEHAVIOR_STYLES, byFile: { 'apps/backend/test/styles.test.ts': TEXT_STYLES } },
      behavior: BEHAVIOR_STYLES,
      suppressions: { totals: {}, byFile: {} },
      allow: [],
    },
  );
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1, '一整条统计范围被摘掉必须红');
    assert.ok(out.violations.some((v) => v.includes('frontend-test') && v.includes('0 份')),
      '要点名是哪条范围塌了：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('★范围棘轮·分母由清单钉住：测试资产清单里在跑的测试没进范围 → 当场红', () => {
  // 这一条是「范围不靠目录约定，靠『谁在真跑』这件事实」：清单自己另有只涨不降的棘轮，
  // 于是「把测试搬出统计范围」会在这里露馅，而不是靠 SCAN_SPECS 恰好收到了它。
  const files: Record<string, string> = {
    'apps/backend/test/helpers.ts': HELPER_TS,
    'apps/backend/test/styles.test.ts': STYLES_TS,
    'apps/backend/elsewhere/runs.test.ts': "export const y = 1;\n", // 清单说它在跑，却不在任何 SCAN_SPEC 里
    'scripts/test-manifest.report.json': JSON.stringify({
      entries: [
        { path: 'apps/backend/test/styles.test.ts', module: 'backend', suite: 'backend', level: 'ci' },
        { path: 'apps/backend/elsewhere/runs.test.ts', module: 'backend', suite: 'backend', level: 'ci' },
      ],
    }),
  };
  const baseline = {
    scope: { files: [], perSpec: {} },
    textAsserts: { total: TEXT_STYLES, behavior: BEHAVIOR_STYLES, byFile: { 'apps/backend/test/styles.test.ts': TEXT_STYLES } },
    behavior: BEHAVIOR_STYLES,
    suppressions: { totals: {}, byFile: {} },
    allow: [],
  };
  const dir = makeFixture(files, baseline);
  try {
    const { out, status } = runGate(dir);
    assert.equal(status, 1, '清单里在跑、却不在文本闸范围里的测试必须红');
    assert.ok(out.violations.some((v) => v.includes('runs.test.ts') && v.includes('测试资产清单')),
      '违例要点名是清单对账这条腿红的：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // 反向：把那份搬进范围内（apps/backend/test 下），清单不动 → 转绿
  const moved: Record<string, string> = { ...files };
  delete moved['apps/backend/elsewhere/runs.test.ts'];
  moved['apps/backend/test/runs.test.ts'] = "export const y = 1;\n";
  moved['scripts/test-manifest.report.json'] = JSON.stringify({
    entries: [
      { path: 'apps/backend/test/styles.test.ts', module: 'backend', suite: 'backend', level: 'ci' },
      { path: 'apps/backend/test/runs.test.ts', module: 'backend', suite: 'backend', level: 'ci' },
    ],
  });
  const dir2 = makeFixture(moved, baseline);
  try {
    const green = runGate(dir2);
    assert.deepEqual(green.out.violations, [], '搬进范围内就该绿：\n' + green.out.violations.join('\n'));
  } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
});

// ══ 2026-09-07 返工补的第五组：**断言侧的绑定写法 + 跨文件 re-export 桶 + fs.read** ══════
// 复核实测的三处漏网（当时文件头却写着「判据是数据流到断言，不是字面函数名」「helper 转发因此不会漏」）：
//   · `import { ok } from 'node:assert/strict'` 写的读源码断言，两本账都数不到（判据当时是 /^assert$/i 字面名）；
//   · `export { readSrc } from './deep.js'` 这种 re-export 桶整条断链——3 条读源码断言不但没进文本账，
//     还被记进了「只许涨」的行为分母（等于给绕过路径发奖励）；
//   · FS_CONTENT_READERS 当时自称「全集」，却独缺 fs.read。
// 上面那组十三种写法的夹具里一条都没有这三类，所以那句「逐条真验过」当时并不覆盖它们。这一组补上。
const DEEP_TS = `
import { readFileSync } from 'node:fs';
export function readSrc(p: string): string { return readFileSync(p, 'utf8'); }
`;
const BARREL_TS = "export { readSrc } from './deep.js';\n"; // re-export 桶：本文件自己一个字都不读

const VARIANTS_TS = `
import assert from 'node:assert/strict';
import { ok } from 'node:assert/strict';
import * as A from 'node:assert';
import a2 from 'node:assert';
import { readFileSync, read } from 'node:fs';
import { readSrc } from './barrel.js';

const F = __filename;
const a3 = require('node:assert');

// A 默认导入（与上一组同款，摆在这里是为了同一把尺下的对照）
assert.ok(readFileSync(F, 'utf8').length > 0, 'A');
// B 具名导入 ok（仓库今天 0 处这么写——正因如此它是零成本、无痕迹的潜伏绕过口）
ok(readFileSync(F, 'utf8').length > 0, 'B');
// C 命名空间导入
A.ok(readFileSync(F, 'utf8').length > 0, 'C');
// D 默认导入改名
a2.ok(readFileSync(F, 'utf8').length > 0, 'D');
// E require 形态
a3.ok(readFileSync(F, 'utf8').length > 0, 'E');
// F 经 re-export 桶转发的读源码 helper（桶自己一个字都不读）
assert.ok(readSrc(F).length > 0, 'F');
// G fs.read（返工前 FS_CONTENT_READERS 自称「全集」却独缺它）
assert.ok(read(0, Buffer.alloc(1), 0, 1, null, () => {}) !== undefined, 'G');

// 一条纯行为断言：验这一组里「数得出文本、也数得出行为」，不是把整份文件都判脏
assert.equal(2 + 2, 4, 'behaviour');
`;

const VARIANT_MARKERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];

function variantFixture(body: string): string {
  return makeFixture(
    {
      'apps/backend/test/deep.ts': DEEP_TS,
      'apps/backend/test/barrel.ts': BARREL_TS,
      'apps/backend/test/variants.test.ts': body,
    },
    {
      textAsserts: { total: VARIANT_MARKERS.length, behavior: 1, byFile: { 'apps/backend/test/variants.test.ts': VARIANT_MARKERS.length } },
      behavior: 1,
      suppressions: { totals: {}, byFile: {} },
      allow: [],
    },
  );
}

test('★量具·断言绑定与 re-export 桶：七种写法逐种都被数到，且行为分母没被污染', () => {
  const dir = variantFixture(VARIANTS_TS);
  try {
    const { out } = runGate(dir);
    assert.equal(out.gates.byFile['apps/backend/test/variants.test.ts'], VARIANT_MARKERS.length,
      '七种写法应当一条不落地进文本账：' + JSON.stringify(out.gates.byFile));
    assert.equal(out.gates.behavior, 1, '那条纯行为断言应当留在行为账里（多了＝有读源码断言被误记成行为断言）');
    assert.deepEqual(out.violations, [], '基准夹具本身不该有违例：' + out.violations.join(' | '));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ══ 2026-09-08 · 裸标识符不许只凭名字算「读文件」 ═════════════════════════════════════
// 真踩过的假红：FS_CONTENT_READERS 里有 `read` 这种极常见的短名，而 isReadCall 拿 calleeName
// 匹配它时不区分 `fs.read(...)` 与一个恰好叫 read 的局部助手。
// unit/system-health-route.test.ts 第 1097 行那个 test 块里写着
//   `const read = async (id) => byId((await callHealth(ADMIN)).body, id).reading;`
// ——它调的是 HTTP 路由、一处文件都不读——于是整块 19 条**行为**断言被记成源码文本断言，
// 把「文本断言只许降」的棘轮顶红。判据按名字判、不按事实判，这是本仓反复栽的同一个形状。
//
// ★四条样本**各占一份夹具**，绑定不许互相串味。第一版把它们塞在同一份文件里，
//   结果 `import { readFileSync }` 让这个名字在整份文件里都被认得，`fs.readFileSync(...)`
//   靠 import 绑定就过了——把名字表整条删掉照样绿（反向自检当场打穿）。拆开之后每条各考一件事：
//   ① bare.test.ts   局部 read()            → 行为账（退回「名字表也吃裸标识符」→ 红）
//   ② member.test.ts fs.readFileSync()      → 文本账（把名字表整条删掉 → 红）
//   ③ named.test.ts  import 具名后裸调       → 文本账（漏掉 import 绑定 → 红）
//   ④ destr.test.ts  从 fs 解构后裸调        → 文本账（漏掉解构绑定 → 红）
const BARE_LOCAL_TS = `
import assert from 'node:assert/strict';
// 一个恰好叫 read 的局部助手：调的是内存里的东西，一处文件都不读 → 这三条都该是**行为**断言
const read = (id: string): string => ({ a: '甲', b: '乙' } as Record<string, string>)[id] ?? '';
assert.equal(read('a'), '甲');
assert.equal(read('b'), '乙');
assert.equal(read('c'), '');
`;

const MEMBER_TS = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.match(fs.readFileSync(__filename, 'utf8'), /甲/);
`;

const NAMED_IMPORT_TS = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
assert.match(readFileSync(__filename, 'utf8'), /乙/);
`;

const DESTRUCTURE_TS = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { readFileSync: rd } = fs;
assert.match(rd(__filename, 'utf8'), /丙/);
`;

const READCALL_CASES: [string, string, number, number][] = [
  ['bare.test.ts', BARE_LOCAL_TS, 0, 3],
  ['member.test.ts', MEMBER_TS, 1, 0],
  ['named.test.ts', NAMED_IMPORT_TS, 1, 0],
  ['destr.test.ts', DESTRUCTURE_TS, 1, 0],
];

test('★量具·裸标识符不许只凭名字算读：叫 read 的局部助手是行为断言，三种真读一条不少', () => {
  for (const [name, body, wantText, wantBehavior] of READCALL_CASES) {
    const rel = `apps/backend/test/${name}`;
    const dir = makeFixture(
      { [rel]: body },
      {
        textAsserts: { total: wantText, behavior: wantBehavior, byFile: wantText ? { [rel]: wantText } : {} },
        behavior: wantBehavior,
        suppressions: { totals: {}, byFile: {} },
        allow: [],
      },
    );
    try {
      const { out } = runGate(dir);
      assert.equal(out.gates.byFile[rel] ?? 0, wantText,
        `${name}：文本账应当是 ${wantText} 条——` + JSON.stringify(out.gates.byFile));
      assert.equal(out.gates.behavior, wantBehavior,
        `${name}：行为账应当是 ${wantBehavior} 条（对不上＝又按名字把两本账串了位）`);
      assert.deepEqual(out.violations, [], `${name} 夹具本身不该有违例：` + out.violations.join(' | '));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

// ══ 2026-09-07 第二轮返工补的第六组：**断言那半也要传播** ══════════════════════════════
// 复核实测的病根是一个**不对称**：读那半按数据流走（本地包装函数、跨文件 helper、re-export 桶
// 都追得过去），断言那半只认「本文件直接从 node:assert 绑进来的名字」。于是：
//   · 本地包一层 `const must = (c) => { assert.ok(c) }`，5 条读源码断言从文本账消失（5→0）、
//     行为账反而 +1（3→4）——闸打印「✓ 棘轮通过」，把这次绕过记成进步；
//   · `t.assert.ok(...)`（node:test 自带的 TestContext 断言面）两本账都数不到（6 条一个数不动）。
// 这一组把「断言转发」的四种形态与 t.assert 一起验：每一种都必须进文本账。
const ASSERT_HELPER_TS = `
import assert from 'node:assert/strict';
export function must(cond: boolean, m: string): void { assert.ok(cond, m); }
`;
const ASSERT_BARREL_TS = "export { must } from './asserthelper.js';\n"; // 桶自己一条断言都没有

const FORWARD_TS = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { must } from './assertbarrel.js';

const F = __filename;
const SRC = readFileSync(F, 'utf8');

// H 本地包装函数（复核实测的那条零成本绕过口）
const shouldBe = (cond: boolean, m: string) => { assert.ok(cond, m); };
shouldBe(SRC.includes('H'), 'H');
// I 本地包装的函数声明形态
function verify(cond: boolean, m: string): void { assert.ok(cond, m); }
verify(SRC.includes('I'), 'I');
// J 跨文件 + 经 re-export 桶转发的断言 helper（桶自己一个字都不读、一条断言都没有）
must(SRC.includes('J'), 'J');
// K 两层包装
const alsoCheck = (cond: boolean, m: string) => { shouldBe(cond, m); };
alsoCheck(SRC.includes('K'), 'K');

// 一条纯行为断言：验这一组「数得出文本、也数得出行为」，不是把整份文件都判脏
assert.equal(3 + 3, 6, 'behaviour');
`;

const FORWARD_MARKERS = ['H', 'I', 'J', 'K'];

function forwardFixture(body: string, baselineText: number, baselineBehavior: number): string {
  return makeFixture(
    {
      'apps/backend/test/asserthelper.ts': ASSERT_HELPER_TS,
      'apps/backend/test/assertbarrel.ts': ASSERT_BARREL_TS,
      'apps/backend/test/forward.test.ts': body,
    },
    {
      textAsserts: { total: baselineText, behavior: baselineBehavior, byFile: { 'apps/backend/test/forward.test.ts': baselineText } },
      behavior: baselineBehavior,
      suppressions: { totals: {}, byFile: {} },
      allow: [],
    },
  );
}

test('★量具·断言转发：本地包装 / 函数声明 / 跨文件经桶转发 / 两层包装，四种都进文本账', () => {
  // 行为账里应当有 5 条：那条 3+3、helper 里的 assert.ok、本文件三个包装体各一条（shouldBe/verify/alsoCheck 的体内那条）
  const dir = forwardFixture(FORWARD_TS, FORWARD_MARKERS.length, 5);
  try {
    const { out } = runGate(dir);
    assert.equal(out.gates.byFile['apps/backend/test/forward.test.ts'], FORWARD_MARKERS.length,
      '四种断言转发写法应当一条不落地进文本账（少一条＝那种写法又成了零成本绕过口）：' + JSON.stringify(out.gates.byFile));
    assert.deepEqual(out.violations, [], '基准夹具本身不该有违例：' + out.violations.join(' | '));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('★量具·断言转发·逐种拆解：摘掉任意一种，文本计数正好少 1（少不了＝那种写法没被数到）', () => {
  const missed: string[] = [];
  for (const m of FORWARD_MARKERS) {
    // 把那条断言的第一个入参换成常量：断言还在（行为账 +1），只是不再拿文件内容去断（文本账 -1）。
    const trimmed = FORWARD_TS.split('\n').map((line) => {
      if (!line.includes(`SRC.includes('${m}'), '${m}');`)) return line;
      return `${line.slice(0, line.indexOf('('))}(true, '${m}');`;
    }).join('\n');
    assert.notEqual(trimmed, FORWARD_TS, `夹具里找不到标记 ${m} 那条断言（夹具与本用例失同步）`);
    const dir = forwardFixture(trimmed, FORWARD_MARKERS.length, 5);
    try {
      const { out } = runGate(dir);
      const n = out.gates.byFile['apps/backend/test/forward.test.ts'] ?? 0;
      if (n !== FORWARD_MARKERS.length - 1) missed.push(`${m}：摘掉后仍数出 ${n} 条（应为 ${FORWARD_MARKERS.length - 1}）`);
      if (out.gates.behavior !== 6) missed.push(`${m}：摘掉后行为断言 ${out.gates.behavior} 条（应为 6——它该转成行为断言，而不是消失）`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  assert.deepEqual(missed, [], '有断言转发写法没被量具数到——包一层就能把文本账清零：' + missed.join(' | '));
});

test('★量具·包一层不许让指标变好：同一批读源码断言，直写与包装两种形态的文本账必须一样', () => {
  // 这一条直接复现复核实测的那次绕过：文本 5 → 0、行为 3 → 4，两本账同时给出「做得很好」。
  const direct = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const F = __filename;
const SRC = readFileSync(F, 'utf8');
assert.ok(SRC.includes('a'), '1');
assert.ok(SRC.includes('b'), '2');
assert.ok(SRC.includes('c'), '3');
assert.ok(SRC.includes('d'), '4');
assert.ok(SRC.includes('e'), '5');
assert.equal(1 + 1, 2, 'x');
`;
  const wrapped = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const F = __filename;
const SRC = readFileSync(F, 'utf8');
const must2 = (cond: boolean, m: string) => { assert.ok(cond, m); };
must2(SRC.includes('a'), '1');
must2(SRC.includes('b'), '2');
must2(SRC.includes('c'), '3');
must2(SRC.includes('d'), '4');
must2(SRC.includes('e'), '5');
assert.equal(1 + 1, 2, 'x');
`;
  const measure = (body: string): { text: number; behavior: number } => {
    const dir = makeFixture(
      { 'apps/backend/test/probe.test.ts': body },
      { textAsserts: { total: 99, behavior: 0, byFile: { 'apps/backend/test/probe.test.ts': 99 } }, behavior: 0, suppressions: { totals: {}, byFile: {} }, allow: [] },
    );
    try {
      const { out } = runGate(dir);
      return { text: out.gates.total, behavior: out.gates.behavior };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const a = measure(direct);
  const b = measure(wrapped);
  assert.equal(a.text, 5, `直写形态应当数出 5 条文本断言，实测 ${a.text}`);
  assert.equal(b.text, a.text,
    `包一层之后文本断言变成了 ${b.text}（直写是 ${a.text}）——包装函数一旦让文本账掉下去，`
    + '「只许降」那条棘轮就会把这次绕过记成进步');
  assert.ok(b.behavior >= a.behavior, '包装体里那条 assert 本身是真断言，进行为账不算错');
});

test('★量具·t.assert.*（node:test 的 TestContext 断言面）：按形状认，两本账都数得到', () => {
  const body = `
import test from 'node:test';
import { readFileSync } from 'node:fs';
const F = __filename;
test('x', (t) => {
  const SRC = readFileSync(F, 'utf8');
  t.assert.ok(SRC.includes('a'), '1');
  t.assert.ok(SRC.includes('b'), '2');
  t.assert.ok(SRC.includes('c'), '3');
  t.assert.equal(1 + 1, 2, 'behaviour');
});
`;
  const dir = makeFixture(
    { 'apps/backend/test/tctx.test.ts': body },
    { textAsserts: { total: 3, behavior: 1, byFile: { 'apps/backend/test/tctx.test.ts': 3 } }, behavior: 1, suppressions: { totals: {}, byFile: {} }, allow: [] },
  );
  try {
    const { out } = runGate(dir);
    assert.equal(out.gates.byFile['apps/backend/test/tctx.test.ts'], 3,
      `t.assert.* 的读源码断言必须进文本账（实测 ${out.gates.byFile['apps/backend/test/tctx.test.ts'] ?? 0}）——`
      + '返工前 rootIdentifier(t.assert.ok) 是 t，既不在名字表里也不匹配兜底，6 条断言一个数都不动');
    assert.equal(out.gates.behavior, 1, '那条 t.assert.equal(1+1,2) 该留在行为账里');
    assert.deepEqual(out.violations, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('★量具·逐种拆解（第二组）：摘掉任意一种，文本计数正好少 1、行为计数正好多 1', () => {
  const missed: string[] = [];
  for (const m of VARIANT_MARKERS) {
    // 把那一条断言的**参数**换成常量：断言还在（行为账 +1），只是不再拿文件内容去断（文本账 -1）。
    // 少不了 1 ＝ 那种写法压根没被数到；行为账没多 1 ＝ 那条断言根本没被认成断言。
    const trimmed = VARIANTS_TS.split('\n').map((line) => {
      if (!line.includes(`'${m}');`)) return line;
      return `${line.slice(0, line.indexOf('('))}(true, '${m}');`;
    }).join('\n');
    assert.notEqual(trimmed, VARIANTS_TS, `夹具里找不到标记 ${m} 那条断言（夹具与本用例失同步）`);
    const dir = variantFixture(trimmed);
    try {
      const { out } = runGate(dir);
      const n = out.gates.byFile['apps/backend/test/variants.test.ts'] ?? 0;
      if (n !== VARIANT_MARKERS.length - 1) missed.push(`${m}：摘掉后仍数出 ${n} 条（应为 ${VARIANT_MARKERS.length - 1}）`);
      if (out.gates.behavior !== 2) missed.push(`${m}：摘掉后行为断言 ${out.gates.behavior} 条（应为 2——它该转成行为断言，而不是消失）`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  assert.deepEqual(missed, [], '有写法没被量具数到——两本账就都不作数：' + missed.join(' | '));
});

// ── ⑤b 断言合计只许涨（2026-09-10 立·docs/known-gaps.md 第 1 条的配套）────────────
//   这两条一起看才说明问题：**同一个改动**，另两道棘轮都不叫，只有合计那道叫。
//   若只写第一条（合计红了），证明不了它是「多出来的一道判据」——也可能只是跟着别人一起红。
test('⑤b 改写成量具认不出的形状：文本账变好、行为账不动 → 只有「合计只许涨」这一道叫', () => {
  // 夹具：把一条**认得出**的读源码断言，换成量具认不出的形状（数组元素取出来调）。
  //   量具的 isAssertCall 认不出它 ⇒ 它既不进文本账、也不进行为账 ⇒ 合计少 1。
  const REWRITTEN = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const F = __filename;
const fns = [assert.ok];
const s = readFileSync(F, 'utf8');
fns[0](s.includes('x'), '换个写法，量具就数不到了');
assert.equal(1 + 1, 2, '行为');
assert.equal(2 + 2, 4, '行为');
`;
  const dir = makeFixture(
    { 'apps/backend/test/styles.test.ts': REWRITTEN },
    // 基线按「改写之前」记：文本 1 条、行为 2 条、合计 3 条
    { textAsserts: { total: 1, behavior: 2, allAsserts: 3, byFile: { 'apps/backend/test/styles.test.ts': 1 } }, behavior: 2, suppressions: { totals: {}, byFile: {} }, allow: [] },
  );
  try {
    const { out, status } = runGate(dir);
    // 先把「另两道确实不叫」钉死——这才是这条判据存在的理由
    assert.equal(out.gates.total, 0, '文本账应当降到 0（改写之后量具认不出它了）');
    assert.ok(out.gates.total <= 1, '文本账没涨，「只许降」那道棘轮满意');
    assert.ok(out.gates.behavior >= 2, `行为账不该掉（实得 ${out.gates.behavior}）——「只许涨」那道棘轮也满意`);
    // 再断合计那道真的叫了
    assert.equal(status, 1, `合计少了一条，必须判红：\n${JSON.stringify(out.gates)}\n${out.violations.join('\n')}`);
    assert.ok(out.violations.some((v) => /断言合计/.test(v)), '违例里要点名「断言合计」：\n' + out.violations.join('\n'));
    assert.ok(!out.violations.some((v) => /行为断言合计/.test(v)), '行为那道不该跟着叫（叫了就说明这条夹具没造对）：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('⑤c 主修落地：当初「三本账都不动、谁也拦不住」的那条，现在被默认拒绝接住了', () => {
  // 这条**故意断言「绿」**。它记的不是成果，是这个洞还开着的那一半：
  //   「文本断言只许降」这道闸的用意是不许再添读源码断言；用一种量具认不出的写法添，
  //   文本账不涨、行为账不动、合计也不动——三道棘轮谁都不叫。
  //   合计那道只堵得住「改写」，堵不住「新增」。主修见 docs/known-gaps.md 第 1 条
  //   （换维度做默认拒绝：认不出的报出来让人签字，「认不出所以放过」这一支不许存在）。
  //   等主修落地，这条测试就该翻成「必须红」——它是那件事的进度标尺。
  const ADDED = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const F = __filename;
const s1 = readFileSync(F, 'utf8');
assert.ok(s1.includes('x'), '本来就有的那条');
const fns = [assert.ok];
const s2 = readFileSync(F, 'utf8');
fns[0](s2.includes('y'), '新添的读源码断言——量具认不出，账面纹丝不动');
assert.equal(1 + 1, 2, '行为');
assert.equal(2 + 2, 4, '行为');
`;
  const dir = makeFixture(
    { 'apps/backend/test/styles.test.ts': ADDED },
    { textAsserts: { total: 1, behavior: 2, allAsserts: 3, byFile: { 'apps/backend/test/styles.test.ts': 1 } }, behavior: 2, suppressions: { totals: {}, byFile: {} }, allow: [] },
  );
  try {
    const { out, status } = runGate(dir);
    // 三本账**依旧**一个都不动——这一点没变，也变不了：量具本来就认不出这条调用是断言。
    assert.equal(out.gates.total, 1, '文本账仍然没涨（量具认不出它是断言，这一点主修也改不了）');
    assert.equal(out.gates.allAsserts, 3, '合计仍然没动——三本账对「新增认不出形状的断言」始终无感');
    // 变的是：认不出**不再等于放过**。它被原样报出来，等人签字。
    assert.equal(out.gates.hiddenList.length, 1, `那条调用必须被报出来（实得 ${out.gates.hiddenList.length} 条）`);
    assert.match(out.gates.hiddenList[0].text, /fns\[0\]/, '报文里要能看出是哪一处');
    assert.equal(status, 1, `闸必须红——这正是第 8 轮那条「进度标尺」翻面的时刻：\n${out.violations.join('\n')}`);
    assert.ok(out.violations.some((v) => v.includes('运行期才挑出来的')), '红的理由要说清是默认拒绝那一条：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── 反例语料：把断言函数藏起来再取出来调，量具今天一种都认不出 ──────────────────
//   台账第 1 条的主修就是要堵这一类。按纪律，语料先行：**先证明这些写法今天确实是绿的**
//   （＝洞真实存在），再改判据，再看它们条条变红。倒过来做的话，写出来的语料
//   恰好等于实现的盲区，而不等于真实存在的漏洞。
const HEAD = [
  "import assert from 'node:assert/strict';",
  "import { readFileSync } from 'node:fs';",
  'const F = __filename;',
  "const SRC = readFileSync(F, 'utf8');",
  '',
].join('\n');

test('语料先行·分清哪几种今天已经认得出、哪几种认不出（主修的靶子是后者）', () => {
  // 这条**故意断言现状**，不是断言成果。等主修落地，「认不出」那半就该翻成「条条被报出来」。
  //   起初我按印象写「七种一种都认不出」，一跑量具数到 2——又一次没量就写下。
  //   于是拆成两份夹具各量各的，把「哪几种今天已经认得出」这件事钉死。
  const measure = (body: string) => {
    const dir = makeFixture(
      { 'apps/backend/test/styles.test.ts': HEAD + body },
      { textAsserts: { total: 99, behavior: 0, allAsserts: 99, byFile: { 'apps/backend/test/styles.test.ts': 99 } }, behavior: 0, suppressions: { totals: {}, byFile: {} }, allow: [] },
    );
    try {
      const g = runGate(dir).out.gates;
      return { ...g, hidden: g.hiddenList || [] };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };

  // 甲：被调链的根字面就是 assert，名字判据够得着 → 今天就认得出
  const seen = measure([
    "assert.ok.apply(null, [SRC.includes('assert'), 'apply']);",
    "assert.ok.call(null, SRC.includes('assert'), 'call');",
  ].join('\n'));
  assert.equal(seen.total, 2, `apply / call 转发今天就认得出（根字面是 assert），实得 ${seen.total}`);

  // 乙：函数被藏进容器、被别名接走、或由别的表达式现挑 → 名字判据整体失明
  const unseen = measure([
    'const arr = [assert.ok];',
    "arr[0](SRC.includes('assert'), '数组里取');",
    'const bag: Record<string, (c: unknown, m?: string) => void> = { chk: assert.ok };',
    "const key = 'chk';",
    "bag[key](SRC.includes('assert'), '对象里按变量键取');",
    'const bound = assert.ok.bind(null);',
    "bound(SRC.includes('assert'), '先 bind 再按普通名字调');",
    'const pick = () => assert.ok;',
    "pick()(SRC.includes('assert'), '由函数返回断言函数就地调');",
    'const flag = true;',
    "(flag ? assert.ok : assert.fail)(SRC.includes('assert'), '三元里现挑');",
  ].join('\n'));
  // 主修落地后，这五种各有各的去处，一种都不再隐形：
  //   · 先 bind 再按普通名字调 → 值传播认出来，**进文本账**（它的被调是个普通名字，形状上看不出异常，
  //     只能靠「这个值本身就是断言函数」这条传播）；
  //   · 其余四种（数组取 / 对象按变量键取 / 函数返回值就地调 / 三元现挑）→ 被调是运行期才挑的，
  //     判据不猜它是不是断言，**连位置一起报出来等签字**。
  assert.equal(unseen.total, 1, `bind 别名那条现在进了文本账（实得 ${unseen.total}）——值传播认出它了`);
  assert.equal(unseen.hidden.length, 4, `另外四种被报出来等签字（实得 ${unseen.hidden.length} 条）：\n`
    + unseen.hidden.map((h) => `      ${h.line}: ${h.text}`).join('\n'));
  const shapes = unseen.hidden.map((h) => h.text).join(' | ');
  for (const must of ['arr[0]', 'bag[key]', 'pick()', '?']) {
    assert.ok(shapes.includes(must), `报出来的四条里应当有 ${must} 这种形状，实得：${shapes}`);
  }
});

test('主修·默认拒绝：没在 hiddenAllow 里签字 → 当场红；签了 → 转绿', () => {
  // 判据的分量全在这条：不签字就过不去。签字是判据，不是提醒文字。
  const body = HEAD + [
    'const arr = [assert.ok];',
    "arr[0](SRC.includes('assert'), '藏起来的一条读源码断言');",
  ].join('\n');
  const base = (hiddenAllow: unknown) => ({
    textAsserts: { total: 99, behavior: 0, allAsserts: 99, byFile: { 'apps/backend/test/styles.test.ts': 99 } },
    behavior: 0, suppressions: { totals: {}, byFile: {} }, allow: [], hiddenAllow,
  });

  const red = makeFixture({ 'apps/backend/test/styles.test.ts': body }, base([]));
  try {
    const { out, status } = runGate(red);
    assert.equal(status, 1, `没签字必须红：\n${out.violations.join('\n')}`);
    assert.ok(out.violations.some((v) => v.includes('运行期才挑出来的')), '违例要说清是哪一类：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(red, { recursive: true, force: true }); }

  // 签了字（带非空理由）就该放行——否则这条判据就成了「一律不许」，那是弱化能力不是收口。
  //   行号不自己算：先跑一次拿闸报出来的那个行号，再照它签。
  //   这样顺带把「报出来的行号就是能签的行号」也钉住了——报一个签不上的行号等于没法收口。
  const probe = makeFixture({ 'apps/backend/test/styles.test.ts': body }, base([]));
  let reported: { file: string; line: number };
  try {
    const list = runGate(probe).out.gates.hiddenList;
    assert.equal(list.length, 1, `应当只报出一处（实得 ${list.length}）`);
    reported = { file: list[0].file, line: list[0].line };
  } finally { fs.rmSync(probe, { recursive: true, force: true }); }

  const green = makeFixture({ 'apps/backend/test/styles.test.ts': body },
    base([{ ...reported, reason: '夹具：这处是有意摆的样本，不是在藏断言' }]));
  try {
    const { out } = runGate(green);
    assert.ok(!out.violations.some((v) => v.includes('运行期才挑出来的')), '照闸报的行号签了字，就不该再为这条报违例：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(green, { recursive: true, force: true }); }

  // 签字缺理由＝没签：理由是必填字段，不是话术。
  const noReason = makeFixture({ 'apps/backend/test/styles.test.ts': body },
    base([{ ...reported, reason: '   ' }]));
  try {
    const { out, status } = runGate(noReason);
    assert.equal(status, 1, '理由是空白＝没签，必须红');
    assert.ok(out.violations.some((v) => v.includes('缺非空 reason')), '要点名「理由必填」：\n' + out.violations.join('\n'));
  } finally { fs.rmSync(noReason, { recursive: true, force: true }); }
});
