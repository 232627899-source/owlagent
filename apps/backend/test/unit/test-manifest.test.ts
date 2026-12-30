// RWR-B00 · 清单单测（先失败测试的落地形态）：现场跑 scripts/test-manifest.mjs，断言
// 资产全登记、无零字节/孤儿/重复、计数不低于审计基线、两个此前未接线的端到端文件已被目录规则覆盖、
// 前端检查不再因「无测试入口」而消失。清单本身坏了这里必须红。
import test from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
// 产物写进本进程私有的临时文件（--report），仓库里那份一个字节都不碰：
//   那份是共享件（textgate-gate 拿它当分母对账），同一趟 npm test 里有人正读着它，
//   这里再去写就挂成 `UNKNOWN: unknown error, open …report.json`，报文却是「清单发现问题」
//   （2026-09-08 实测踩到）；更坏的一面是读方撞上半份 JSON 会静默跳过整条判据。
//   棘轮不受影响——脚本照旧读仓库那份旧报告当基线，只是不再往它身上写；
//   仓库那份由 verify 的「清单」那一步（scripts/verify.mjs:206/236，都排在闸与测试之前）生成。
const repoReport = path.join(root, 'scripts', 'test-manifest.report.json');
const repoStatBefore = fs.existsSync(repoReport) ? fs.statSync(repoReport) : null;
const reportPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-manifest-')), 'test-manifest.report.json');
const r = spawnSync(process.execPath, ['scripts/test-manifest.mjs', '--report', reportPath], { cwd: root, encoding: 'utf8', shell: false });

test('清单可执行且通过（零字节/孤儿/重复/基线下降都会让它非 0 退出）', () => {
  assert.strictEqual(r.status, 0, '清单发现问题：\n' + r.stderr);
  assert.ok(fs.existsSync(reportPath), '必须产出机器可读报告');
});

test('--report 真把产物挪走：跑完之后仓库里那份既没被改写、大小也没变', () => {
  assert.ok(fs.existsSync(reportPath), '--report 指定的那份必须真产出（否则上面所有断言读的都是别人的旧报告）');
  if (!repoStatBefore) {
    console.log('  ⓘ 本环境还没有入库报告（干净克隆/打包验证目录），这条如实跳过');
    return;
  }
  // 只看 stat（大小/改动时间），不读内容——读内容会被文本闸的量具计成「文本断言」，
  //   而这条问的是「这一趟碰没碰它」，本来就不需要看内容。
  const now = fs.statSync(repoReport);
  assert.strictEqual(now.mtimeMs, repoStatBefore.mtimeMs,
    '仓库里那份清单报告在这一趟被改写了——--report 没生效（或者被谁去掉了）。'
    + '它是共享件：同一趟 npm test 里 textgate-gate 正拿它当分母对账，这边一写就是并发写读，'
    + '轻则这里挂成 UNKNOWN open 报「清单发现问题」，重则那边读到半份 JSON 静默跳过整条判据。');
  assert.strictEqual(now.size, repoStatBefore.size, '仓库里那份清单报告大小变了——同上，这一趟不该碰它');
});

test('基线计数：引擎标准≥133 / 引擎独立≥6 / 后端根≥25 / 后端 test≥25 / 前端≥1', () => {
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { counts: Record<string, number> };
  assert.ok(rep.counts.engineStd >= 133, `engineStd=${rep.counts.engineStd}`);
  assert.ok(rep.counts.engineLegacy >= 6, `engineLegacy=${rep.counts.engineLegacy}`);
  assert.ok(rep.counts.backendRoot >= 25, `backendRoot=${rep.counts.backendRoot}`);
  assert.ok(rep.counts.backendTest >= 25, `backendTest=${rep.counts.backendTest}`);
  assert.ok(rep.counts.frontend >= 1, `frontend=${rep.counts.frontend}`);
});

test('此前未接线的两个端到端文件已被目录规则登记（e2e-preview-proxy / e2e-videocrawl）', () => {
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { entries: Array<{ path: string; suite: string }> };
  const paths = rep.entries.map((e) => e.path);
  assert.ok(paths.some((p) => p.endsWith('e2e-preview-proxy.mjs')), 'e2e-preview-proxy.mjs 须在清单');
  assert.ok(paths.some((p) => p.endsWith('e2e-videocrawl.test.ts')), 'e2e-videocrawl.test.ts 须在清单');
});

test('前端检查已迁移且被唯一登记（不再因缺少测试入口而消失）', () => {
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { entries: Array<{ path: string; suite: string }> };
  const fe = rep.entries.filter((e) => e.suite === 'frontend');
  assert.ok(fe.length >= 1 && fe.some((e) => e.path.endsWith('test/command.test.ts')), 'command.test.ts 须在 frontend 套件');
  assert.ok(!fs.existsSync(path.join(root, 'apps/frontend/_command_test.ts')), '旧根目录检查文件应已迁走（不留双份）');
});

// ── T152：工具件≠测试。共享 helper / 隔离启动器 / 守卫 / 探针 / 冒烟脚手架归 level=tool，
//    仍登记在册（零字节、丢失照样红），只是不再冒充「一支测试」把基线撑成假数。
type ManifestEntry = { path: string; suite: string; level: string; module: string };
const readEntries = (): ManifestEntry[] =>
  (JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { entries: ManifestEntry[] }).entries;

test('T152 工具件归 tool 不计测试：regression-helpers / _iso-guard / _run-rpa-isolated（_probe_*、_smoke_* 若在也一样）', () => {
  const entries = readEntries();
  const find = (suffix: string) => entries.find((e) => e.path.endsWith(suffix));
  for (const f of ['test/regression-helpers.ts', 'test/_iso-guard.mjs', 'test/_run-rpa-isolated.mjs']) {
    const e = find(f);
    assert.ok(e, `${f} 必须仍登记在册（归 tool ≠ 从清单里消失）`);
    assert.equal(e!.level, 'tool', `${f} 必须是 level=tool`);
    assert.equal(e!.suite, 'backend-tool', `${f} 必须是 suite=backend-tool`);
  }
  // 存在才断：T146 会把 _smoke_t8*.mjs 改名成 e2e-customers-*.mjs，改完这里自动不管
  for (const f of ['test/_probe_wizard_live.mjs', 'test/_smoke_t81.mjs', 'test/_smoke_t82.mjs', 'test/_smoke_t83.mjs']) {
    const e = find(f);
    if (e) assert.equal(e.level, 'tool', `${f} 还在的话必须是 level=tool`);
  }
});

test('T152 通用规则：apps/backend/test 下 _ 前缀的非 .test.ts 一律 tool；backend 套件里一个工具件都不许有', () => {
  const entries = readEntries();
  const underscored = entries.filter((e) => e.module === 'backend' && /\/test\/_[^/]+$/.test(e.path));
  assert.ok(underscored.length >= 3, `_ 前缀工具件至少应有 3 个（实测 ${underscored.length}）`);
  const stray = underscored.filter((e) => e.level !== 'tool');
  assert.deepEqual(stray.map((e) => e.path), [], '这些 _ 前缀工具件没归 tool');
  assert.equal(
    entries.some((e) => e.suite === 'backend' && e.path.endsWith('regression-helpers.ts')),
    false,
    'backendTest 计数里绝不许再含 regression-helpers.ts（它是共享 helper 不是测试）',
  );
});

test('T152 计数与套件一致：backend 套件条目数 === counts.backendTest，且 tool 档非空', () => {
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
    entries: ManifestEntry[]; counts: Record<string, number>; byLevel: Record<string, number>;
  };
  assert.equal(rep.entries.filter((e) => e.suite === 'backend').length, rep.counts.backendTest, 'backend 套件条目数必须与 counts.backendTest 对得上');
  assert.equal(rep.entries.filter((e) => e.suite === 'backend-tool').length, rep.counts.backendTool, 'backend-tool 条目数必须与 counts.backendTool 对得上');
  assert.ok((rep.byLevel.tool || 0) >= 3, `tool 档不该是空的（实测 ${rep.byLevel.tool || 0}）`);
  assert.ok(rep.counts.backendTest >= 25, `剔掉工具件后 backendTest 仍不得跌破基线 25（实测 ${rep.counts.backendTest}）`);
});

test('每个文件只属一个套件（清单脚本内已判重，这里复核报告一致性）', () => {
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { entries: Array<{ path: string }>; total: number };
  const uniq = new Set(rep.entries.map((e) => e.path));
  assert.strictEqual(uniq.size, rep.entries.length, '报告内出现重复登记');
  assert.strictEqual(uniq.size, rep.total, 'total 计数与条目一致');
});

// ══ T154 · 递归入册 / runner 归属 / 棘轮基线（2026-09-06）══
//   卡面写「47 个子目录测试」是当时的数，实测 90 个（unit 68 / security 8 / jobs 4 / runtime 3 /
//   storage 2 / contract 1 / windows 3 / fault 1——卡面连 fault 目录都没提）。断言按实测下限写。
type T154Entry = { path: string; suite: string; level: string; module: string; runner: string };
const readRep = () =>
  JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
    entries: T154Entry[]; counts: Record<string, number>; byLevel: Record<string, number>;
    byRunner: Record<string, number>; coveredByRequired: string[]; ratchet: Record<string, number>; floor: Record<string, number>;
  };

test('T154 递归入册：后端 test 的八个子目录 .test.ts 全部在册（此前一个都没进清单）', () => {
  const rep = readRep();
  const sub = rep.entries.filter((e) => e.suite === 'backend' && /\/test\/[^/]+\//.test(e.path) && e.path.endsWith('.test.ts'));
  assert.ok(sub.length >= 90, `子目录 .test.ts 至少 90 个（实测 ${sub.length}）——递归入册不许退回只列顶层`);
  for (const d of ['unit', 'security', 'jobs', 'runtime', 'storage', 'contract', 'windows', 'fault']) {
    assert.ok(sub.some((e) => e.path.includes(`/test/${d}/`)), `子目录 ${d}/ 一条都没入册`);
  }
});

test('T154 runner 归属：六类运行器每类 ≥1，且 ci 级里一条「登记未接线」都没有', () => {
  const rep = readRep();
  for (const r of ['npm-test-glob', 'fault-tests', 'e2e-parallel', 'engine-discover', 'legacy', 'frontend']) {
    assert.ok((rep.byRunner[r] || 0) >= 1, `运行器 ${r} 一条都没有（实测 ${rep.byRunner[r] || 0}）`);
  }
  const orphans = rep.entries.filter((e) => e.level === 'ci' && e.runner === 'none').map((e) => e.path);
  assert.deepEqual(orphans, [], '这些在册的测试没有任何运行器会跑它（要么接线，要么如实降档）');
  assert.ok(rep.coveredByRequired.length >= 400, `必跑门禁覆盖的文件集不该这么小（实测 ${rep.coveredByRequired.length}）`);
});

test('P1-25-C Windows 原生受控停止在册且确实接入 required runner', () => {
  const rep = readRep();
  const native = rep.entries.find((e) => e.path === 'scripts/test-windows-native.ps1');
  assert.ok(native, 'Windows 原生停止脚本必须从手动暗资产进入清单');
  assert.strictEqual(native.runner, 'windows-native');
  assert.strictEqual((native as T154Entry & { platform: string }).platform, 'win32');
  assert.ok(rep.coveredByRequired.includes('scripts/test-windows-native.ps1'));
});

test('T154 分档豁免：tool / daily 允许 runner=none，且不把清单判红', () => {
  const rep = readRep();
  assert.ok(rep.entries.some((e) => e.level === 'tool' && e.runner === 'none'), '工具件本就不该有运行器');
  assert.ok(rep.entries.some((e) => e.level === 'daily' && e.runner === 'none'), 'daily 档（渲染预览类）同样豁免 runner=none');
  assert.strictEqual(r.status, 0, '有 tool/daily 的仓库照样必须整体退 0');
});

// C26（2026-09-06 立·2026-09-07 返工）：这条原本断的是「stale 档必须还在（7 支历史独立检查各有归还卡片）」。
// 那 7 支已经按现行合同刷新完毕并**归还**，stale 档因此清空——原断言变成了「必须还有欠账」，
// 恰好把还完账判成失败。
//
// 返工改的是判据形状：原先写成 `assert.deepEqual(stale, [])`（「stale 档必须为空」），
// 而 scripts/legacy-stale.mjs 的注释同时承诺「今后再有需要隔离的检查，往这里加一行，两处判据自动跟上」——
// 真照那句话加一行，这条断言会当场红，等于把登记册封死。两处对不上，且注释那面是对的那面。
// 现在断的是**登记册与实际隔离态严丝合缝**：
//   ① 每一份处在 stale 档的，都必须在登记册里带非空理由（谁偷偷隔离回去、又不写理由，当场红）；
//   ② 登记册里写下的每一条，都必须真的落在 stale 档（登记了却没生效＝登记册是摆设）；
//   ③ 归还过的那几份，不许再出现在登记册里（归还是不可逆的账，回头要走新卡片）。
// 这比「必须为空」更严：既拦住偷偷隔离，也拦住「登记册与实际两张皮」，还不把登记册封死。
// （分档豁免的判据是同一个 `level === 'ci'` 条件，上面 tool / daily 两条仍在走它，机制没有失去看护。）
test('C26 归还的历史独立检查全部在跑（原七份·其中一份随所属功能下线一起删除）；隔离登记册与实际 stale 档严丝合缝', async () => {
  const rep = readRep();
  const RETURNED = [
    '_knowledge_store_test.ts', '_memory_store_test.ts', '_skills_store_test.ts',
    '_vector_store_test.ts', '_wecom_stream_test.ts',
    '_anthropic_effort_test.py',
  ];
  // 登记册＝唯一真源（run-legacy-tests.mjs 与 test-manifest.mjs 都读它）。用 URL 形态的动态 import：
  // 测试档的 rootDir 是 apps/，静态引用仓库根的 scripts/ 会撞 TS6059，而为引一个工具件去放宽编译选项
  // 正是这张卡要消灭的东西。
  const { STALE } = await import(new URL('../../../../scripts/legacy-stale.mjs', import.meta.url).href) as {
    STALE: Map<string, string>;
  };
  const staleNow = rep.entries.filter((e) => e.level === 'stale').map((e) => e.path);
  const base = (p: string) => p.split('/').pop() ?? p;
  // ①②合成一条断言（两边各查一遍，问题带前缀报出来）：分开写更好读，但那会让「源码文本断言」这本账
  // 多出一条——本用例断的是**清单这份机器产物**、不是源码文字，不该拿它去占那本账的额度。
  const mismatch = [
    ...staleNow.filter((p) => !((STALE.get(base(p)) ?? '').trim()))
      .map((p) => `隔离却没登记理由：${p}（往 scripts/legacy-stale.mjs 里写清理由与归还卡片）`),
    ...[...STALE.keys()].filter((n) => !staleNow.some((p) => base(p) === n))
      .map((n) => `登记了隔离、清单里却不是 stale：${n}（两张皮，判据没跟上登记）`),
  ];
  assert.deepEqual(mismatch, [], '隔离登记册与实际 stale 档对不上：\n' + mismatch.join('\n'));
  const backInStale = RETURNED.filter((n) => STALE.has(n));
  assert.deepEqual(backInStale, [], '这几份是已经归还的历史检查，不许再被登记回隔离态（要隔离请走新卡片）');
  for (const name of RETURNED) {
    const e = rep.entries.find((x) => x.path.endsWith('/' + name));
    assert.ok(e, `${name} 从清单里消失了——归还不等于删文件`);
    assert.equal(e!.level, 'ci', `${name} 必须是 ci 级（归还＝真的进必跑门禁）`);
    assert.equal(e!.runner, 'legacy', `${name} 必须由 legacy 运行器真跑（在册却没人跑＝在册的假绿）`);
  }
});

test('T154 子目录工具件归 tool：fixtures/** 与 manual/** 不冒充「一支测试」', () => {
  const rep = readRep();
  const must = ['test/fixtures/headless-isoguard-guarded.mjs', 'test/unit/fixtures/loop-stall-stub.ts', 'test/manual/speed-probe.ts'];
  for (const f of must) {
    const e = rep.entries.find((x) => x.path.endsWith(f));
    assert.ok(e, `${f} 必须登记在册（归 tool ≠ 从清单里消失）`);
    assert.equal(e!.level, 'tool', `${f} 必须是 level=tool（桩件/手动探针不是一支测试）`);
  }
  assert.ok((rep.counts.backendTool || 0) >= 12, `工具件应 ≥12（实测 ${rep.counts.backendTool}）`);
});

// ── 夹具跑：验「删一支测试就变红」。**绝不动工作树**——靠 --root 在临时仓库副本上跑。 ──
//    夹具是合成的最小仓库（文件都是一行占位），只要各套件数量过得了硬地板即可，跑得快也不脏工作树。
function buildFixture(): string {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-manifest-fx-'));
  const w = (relPath: string, content = '// fixture\n') => {
    const abs = path.join(fx, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  for (let i = 0; i < 140; i++) w(`engine/tests/test_fx${i}.py`, '# fx\n'); // 硬地板 133
  for (let i = 0; i < 8; i++) w(`engine/_fx${i}_test.py`, '# fx\n'); // 硬地板 7
  for (let i = 0; i < 26; i++) w(`apps/backend/_fx${i}_test.ts`); // 硬地板 25
  for (let i = 0; i < 30; i++) w(`apps/backend/test/unit/fx${i}.test.ts`); // → npm-test-glob
  w('apps/backend/test/fault/fx-stall.test.ts'); // → fault-tests
  w('apps/backend/test/e2e-fx.mjs'); // → e2e-parallel
  w('apps/backend/test/headless-fx.mjs'); // → e2e-parallel
  w('apps/backend/test/fixtures/fx-stub.mjs'); // → tool
  w('apps/backend/test/manual/fx-probe.ts'); // → tool
  w('apps/frontend/test/fx.test.ts'); // 硬地板 1
  w('scripts/test-windows-native.ps1', '# Windows native fixture\n');
  // 后端 package.json 的 test glob 必须与真仓一致（runner 判定现读它，抄一份就漂）
  const realPkg = fs.readFileSync(path.join(root, 'apps/backend/package.json'), 'utf8');
  w('apps/backend/package.json', realPkg);
  return fx;
}
const runManifest = (fx: string) =>
  spawnSync(process.execPath, ['scripts/test-manifest.mjs', '--root', fx], { cwd: root, encoding: 'utf8', shell: false });

test('T154 棘轮：夹具里删一份 unit 测试 → 清单当场非 0 退出，且失败跑不许把棘轮写低', () => {
  const fx = buildFixture();
  try {
    const first = runManifest(fx);
    assert.strictEqual(first.status, 0, '夹具本身必须先是干净的：\n' + first.stdout + first.stderr);
    const fxReport = path.join(fx, 'scripts', 'test-manifest.report.json');
    const rep1 = JSON.parse(fs.readFileSync(fxReport, 'utf8')) as { counts: Record<string, number>; ratchet: Record<string, number> };
    assert.strictEqual(rep1.ratchet.backendTest, rep1.counts.backendTest, '首跑后棘轮＝实测计数（只涨不降的起点）');

    fs.rmSync(path.join(fx, 'apps/backend/test/unit/fx0.test.ts'));
    const second = runManifest(fx);
    assert.notStrictEqual(second.status, 0, '删掉一支测试后清单必须红——这正是棘轮存在的意义');
    assert.ok(/跌破基线/.test(second.stderr), '错误里必须说清是「跌破基线」：' + second.stderr.slice(0, 400));
    const rep2 = JSON.parse(fs.readFileSync(fxReport, 'utf8')) as { ratchet: Record<string, number> };
    assert.strictEqual(rep2.ratchet.backendTest, rep1.ratchet.backendTest, '失败跑绝不许把棘轮往下写（否则再跑一次就假绿）');

    const third = runManifest(fx);
    assert.notStrictEqual(third.status, 0, '第二次跑仍必须红（棘轮没被冲掉）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 工具件不计测试：夹具里删一个 fixtures 桩件，backendTest 计数一点不动、仍然绿', () => {
  const fx = buildFixture();
  try {
    const first = runManifest(fx);
    assert.strictEqual(first.status, 0, '夹具本身必须先是干净的');
    const fxReport = path.join(fx, 'scripts', 'test-manifest.report.json');
    const before = (JSON.parse(fs.readFileSync(fxReport, 'utf8')) as { counts: Record<string, number> }).counts.backendTest;
    fs.rmSync(path.join(fx, 'apps/backend/test/fixtures/fx-stub.mjs'));
    const second = runManifest(fx);
    assert.strictEqual(second.status, 0, '删一个 tool 件不该让清单变红（它本来就不是一支测试）');
    const after = (JSON.parse(fs.readFileSync(fxReport, 'utf8')) as { counts: Record<string, number> }).counts.backendTest;
    assert.strictEqual(after, before, 'tool 件绝不许计进 backendTest（计了就是把基线撑成假数）');
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('T154 登记未接线判红：夹具里放一支没人跑的后端测试 → 清单当场非 0 并点名它', () => {
  const fx = buildFixture();
  try {
    assert.strictEqual(runManifest(fx).status, 0, '夹具本身必须先是干净的');
    // 名字既不匹配 npm test 的 glob，也不是 e2e/headless-*，更不在 test/fault 下 ⇒ 零运行器
    fs.writeFileSync(path.join(fx, 'apps/backend/test/nobody-runs-me.mjs'), '// orphan\n', 'utf8');
    const r2 = runManifest(fx);
    assert.notStrictEqual(r2.status, 0, '在册却没人跑＝假绿，必须红');
    assert.ok(/登记未接线/.test(r2.stderr) && /nobody-runs-me\.mjs/.test(r2.stderr), '错误必须点名那个文件：' + r2.stderr.slice(0, 400));
  } finally {
    fs.rmSync(fx, { recursive: true, force: true });
  }
});
