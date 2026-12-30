// C25-C · 面板冒烟脚本的可测部分（2026-09-06）。
//   冒烟本体要真拉浏览器、归 e2e 并行门禁跑；这里钉住三件在那趟真跑之前就该确定的事：
//   ① 面板清单从注册表现读、且 route 型 / 子页签被如实分类（分错就会把「点完跳路由」记成「打不开」）；
//   ② 脚本纪律（隔离守卫第一条 import、工件落临时目录、收尾走单源、入口守卫、不赌固定等待）；
//   ③ 闸的口径是**双向棘轮**且不会假红（打开数只涨不降、控制台 error 只降不涨）——
//      ★2026-09-06 返工：这一条改成**行为断言**（真造一份基线文件、真喂更差的实测值、真断言它退 1）。
//      原先六条清一色是源码文本 grep，把 `opened < baseline.opened` 的条件在脑子里取反，源码照样含那串字、测试照绿；
//      更要命的是它结构上发现不了「基线文件根本活不到下一轮」——那才是这道闸此前一辈子咬不住的真凶。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const testDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(testDir, 'headless-panel-smoke.mjs');
const REGISTRY = path.resolve(testDir, '..', '..', 'frontend', 'src', 'panels', 'registry.ts');
const REPO = path.resolve(testDir, '..', '..', '..');
const src = (): string => fs.readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n');

const mod = () => import('../headless-panel-smoke.mjs');
const load = async () => (await mod()).planPanels;

test('C25 面板冒烟①清单现读注册表，并如实分出「路由 / 子页签 / 独立面板」三类', async () => {
  const planPanels = await load();
  const all = planPanels(fs.readFileSync(REGISTRY, 'utf8'));
  assert.ok(all.length >= 27, `注册表应解析出 ≥27 项（实测 ${all.length}）——手抄一份短清单就必然漏`);
  assert.equal(new Set(all.map((p) => p.key)).size, all.length, '面板键不许重复');

  const byKey = new Map(all.map((p) => [p.key, p]));
  // route 型：点完是跳路由不是开面板——记成「打不开」就是给自己扣一笔冤枉账
  assert.equal(byKey.get('setup')!.kind, 'route', '★新手引导是 route:\'/setup\'，不是面板');
  // 子页签：与宿主面板共用 showKey，开出来的是宿主的 .overlay
  for (const [k, host] of [['brandStyle', 'memory'], ['folderkb', 'knowledge'], ['materials', 'knowledge']] as const) {
    assert.equal(byKey.get(k)!.kind, 'subtab', `★${k} 与宿主共用 showKey，是子页签不是独立面板`);
    assert.equal(byKey.get(k)!.hostOf, host, `${k} 的宿主是 ${host}`);
  }
  // 其余是独立面板
  for (const k of ['conversation', 'settings', 'models', 'rpa', 'knowledge', 'users', 'cleanup', 'memory']) {
    assert.equal(byKey.get(k)!.kind, 'panel', `${k} 应是独立面板`);
    assert.ok(byKey.get(k)!.showKey, `${k} 应解析出 showKey`);
  }
  const openable = all.filter((p) => p.kind !== 'route');
  assert.equal(openable.length, all.length - 1, '待开数＝总数减去 route 型那 1 项');
});

test('C25 面板冒烟②脚本纪律：隔离守卫第一条 import、工件落临时目录、收尾走单源、入口守卫', () => {
  const s = src();
  const first = s.search(/^\s*import\b/m);
  const guard = s.search(/^\s*import\s+(?:\{[^}]*\}\s+from\s+)?'\.\/_iso-guard\.mjs'/m);
  assert.ok(guard >= 0 && first === guard, '隔离守卫必须是第一条 import（否则模块体会抢先写盘）');
  assert.ok(s.includes("artifactsDir('panel-smoke')"), '报告必须落 <tmp>/owl-test-artifacts/panel-smoke/（绝不脏仓库工作树）');
  assert.ok(s.includes("from './_smoke-teardown.mjs'") && s.includes('finishSmoke') && s.includes('registerSmokeCleanup'),
    '收尾必须走 _smoke-teardown 单源（自己挂 process.on(exit) 去 kill 句柄在 Windows 上会撞 uv 断言）');
  assert.ok(!/process\.on\(\s*['"]exit['"]/.test(s), '★不许自己挂退出钩子（那正是 _smoke-teardown 存在的理由）');
  assert.ok(/if \(process\.argv\[1\][\s\S]{0,120}import\.meta\.url\) \{/.test(s), '必须用「入口就是本文件」判定包住 main()——否则被 import 时会开跑');
  assert.ok(s.includes("from './headless-responsive-audit.mjs'"), '面板清单从体检脚本 import parsePanels 现读注册表（唯一真源）');
});

test('C25 面板冒烟③★不赌固定等待：一律等真条件（并行门禁两路同跑，固定等待必漂）', () => {
  const s = src();
  assert.ok(!/waitForTimeout\(/.test(s), '★不许出现 waitForTimeout——并行跑时机器忙，等固定毫秒必然偶发假红（这两天连修三支就栽在这）');
  assert.ok(s.includes(".waitFor({ state: 'visible'"), '开面板要等元素真的可见');
  assert.ok(s.includes(".waitFor({ state: 'detached'"), '关面板要等元素真的消失（而不是按完 Escape 就当关掉了）');
  assert.ok(/ACT_MS/.test(s) && /Number\(process\.env\.OWL_SMOKE_ACT_MS \|\| \d+\)/.test(s),
    '每次交互要有上限（面板 N 秒还打不开就是发现本身，不该按 Playwright 默认 30 秒干等把单件预算烧穿）');
});

test('C25 面板冒烟④★闸＝双向棘轮·**行为断言**：先建基线，再喂一个更差的实测值，必须当场退 1', async () => {
  const { applyRatchet, readBaseline } = await mod();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-panel-ratchet-'));
  const f = path.join(dir, 'panel-smoke-baseline.json');
  try {
    // ① 首轮＝建基线，退 0（绝不给一份从没人看过的输出立零容差闸——那必天天假红、闸迟早被关掉）
    let v = applyRatchet(f, { opened: 12, consoleErrorCount: 5 });
    assert.equal(v.firstRun, true, '第一次跑＝建基线轮');
    assert.equal(v.code, 0, '建基线轮退 0');
    assert.ok(fs.existsSync(f), '★基线真的落成了文件（不落文件＝下一轮又是「首轮」，闸永远咬不住）');
    assert.deepEqual({ o: readBaseline(f)!.opened, e: readBaseline(f)!.consoleErrorCount }, { o: 12, e: 5 }, '基线记的是本轮实测值');

    // ② ★第二轮喂一个更差的实测值：打开数掉了一个 → 必须退 1（这一条就是复核说「结构上不可能发现」的那件事）
    v = applyRatchet(f, { opened: 11, consoleErrorCount: 5 });
    assert.equal(v.code, 1, '★打开数从 12 掉到 11 → 判红');
    assert.match(v.regressions.join(' / '), /打开数从 12 降到 11/, '判红理由说得出具体数字');
    assert.equal(readBaseline(f)!.opened, 12, '★判红时绝不把基线降下去（降了就等于自己给自己放水）');

    // ③ 控制台 error 涨了 → 同样退 1
    v = applyRatchet(f, { opened: 12, consoleErrorCount: 6 });
    assert.equal(v.code, 1, '★控制台 error 从 5 涨到 6 → 判红');
    assert.match(v.regressions.join(' / '), /控制台 error 从 5 涨到 6/, '判红理由点名是哪一项');

    // ④ 持平 → 退 0 且不抬基线
    v = applyRatchet(f, { opened: 12, consoleErrorCount: 5 });
    assert.equal(v.code, 0, '持平不判红');
    assert.equal(v.raised, false, '持平不抬基线');

    // ⑤ 有进步 → 退 0 并把基线抬上去；抬完再喂旧值必须判红（棘轮只上不下）
    v = applyRatchet(f, { opened: 14, consoleErrorCount: 2 });
    assert.equal(v.code, 0, '有进步不判红');
    assert.equal(v.raised, true, '有进步就抬基线');
    assert.deepEqual({ o: readBaseline(f)!.opened, e: readBaseline(f)!.consoleErrorCount }, { o: 14, e: 2 }, '基线被抬到新水位');
    assert.equal(applyRatchet(f, { opened: 12, consoleErrorCount: 5 }).code, 1, '★抬完再退回旧水位 → 判红（抬完再也放不回来）');

    // ⑥ 基线文件坏了/缺字段 → 当没有基线重建，绝不因为读不出基线就把这轮判红（也绝不拿 undefined 去比大小）
    fs.writeFileSync(f, '{坏 JSON', 'utf8');
    assert.equal(applyRatchet(f, { opened: 1, consoleErrorCount: 9 }).firstRun, true, '坏基线 → 重建，不判红');
    fs.writeFileSync(f, JSON.stringify({ opened: 3 }), 'utf8');
    assert.equal(readBaseline(f), null, '★缺 consoleErrorCount 的半截基线当没有（拿 undefined 比大小恒为 false ＝一条隐形假绿）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25 面板冒烟④b★基线必须活得过隔离跑法的 teardown：落仓库内可提交的位置，不在临时目录也不在工件目录', async () => {
  const { BASELINE_FILE } = await mod();
  const s = src();
  // 真凶复盘：基线原先与报告一起落 artifactsDir，而 _run-rpa-isolated.mjs 每轮 teardown 会 rmSync 整个数据根，
  // 于是每轮都是「首轮建基线 → 退 0」。所以这里钉的是**落点**，不是源码里有没有那串字。
  assert.equal(path.dirname(BASELINE_FILE), path.join(REPO, 'scripts'), '★基线落 <仓库>/scripts/（与 coverage-report.json 同规格·随提交入库）');
  const tmpRoot = fs.realpathSync(os.tmpdir());
  assert.equal(fs.realpathSync(path.dirname(BASELINE_FILE)).startsWith(tmpRoot), false, '★基线绝不许落临时目录（隔离跑法每轮把它删光）');
  assert.equal(/artifactsDir\([^)]*\)[\s\S]{0,80}baseline/.test(s), false, '★脚本里不许再把基线写进工件目录');
  assert.ok(/writeFileSync\(path\.join\(OUT, 'report\.json'\)/.test(s), '报告仍落工件目录（每轮一份现场，临时即可）');
  // 入库性：被 .gitignore 挡住的基线＝每台机器各有一份，棘轮照样从零开始
  const r = spawnSync('git', ['check-ignore', '-q', BASELINE_FILE], { cwd: REPO });
  if (r.status === 0 || r.status === 1) {
    assert.equal(r.status, 1, '★基线路径不许被 .gitignore 挡住（挡住＝入不了库＝棘轮永远从零开始）');
  }
});

test('C25 面板冒烟④c 脚本纪律：没有排除名单、打不开的单独记账、环境问题退 2', () => {
  const s = src();
  // 只禁「真的定义了一张排除名单」，不禁注释里提到这个词（注释里正解释着为什么不能有这东西）
  assert.ok(!/(const|let|var)\s+(EXCLUDE|EXCLUDED|SKIP_PANELS|IGNORE)\b|EXCLUDE\s*[:=]\s*[[{]/.test(s),
    '★脚本里不许定义任何排除名单——把打不开的面板塞进去凑通过率正是要防的事');
  assert.ok(/notOpened/.test(s) && /不计通过也不计违规|既不算通过也不算违规/.test(s),
    '★打不开的必须单独记 notOpened 并写明「不计通过也不计违规」，绝不混进「没违规」');
  assert.ok(/process\.exit\(2\)/.test(s), '环境跑不起来退 2（与违规判红分开——环境问题不该算成产品缺陷）');
});

test('C25 面板冒烟⑤四件断言逐条在场：打开成功 / 不是白板 / 控制台零报错 / 关闭后归零', () => {
  const s = src();
  assert.ok(/rec\.opened = true/.test(s), '① 打开成功');
  assert.ok(/innerText\(\)[\s\S]{0,200}trim\(\)\.length > 0/.test(s), '② .overlay 里有实际文字（不是白板）');
  assert.ok(/page\.on\('console'[\s\S]{0,200}'error'/.test(s) && /page\.on\('pageerror'/.test(s), '③ 控制台 error 与未捕获异常都收');
  assert.ok(/rec\.closedClean = left === 0/.test(s), '④ 关闭后 .overlay 计数归零（关不干净会让后面的面板连坐打不开）');
  assert.ok(/panel: current/.test(s), '每条控制台报错要带上「当时正在开哪个面板」——不带就定位不到');
});

test('C25 面板冒烟⑥体检脚本一个字都没被改成硬闸（两支的分工必须泾渭分明）', () => {
  const audit = fs.readFileSync(path.join(testDir, 'headless-responsive-audit.mjs'), 'utf8');
  assert.ok(!/process\.exit\(1\)/.test(audit), '★三宽体检脚本仍然永远不判红（T154 卡面口径：首轮只报数不改）——把它改成硬闸就是越界');
  assert.ok(audit.includes("artifactsDir('responsive')"), '体检脚本的工件目录没被动过');
  assert.ok(audit.includes('export function parsePanels'), 'parsePanels 仍是导出的（冒烟脚本 import 它现读注册表）');
});
