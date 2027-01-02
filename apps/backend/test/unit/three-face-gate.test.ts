/**
 * P3（2026-09-07 立闸 / 2026-09-08 返工）· 「三面清单」门禁的行为测试。
 *
 * 为什么必须有这道闸、也必须有这份测试（立闸当天实测）：对话面消费十一类引擎事件
 * （memory / schedule / skill / knowledge / todo / mcp_status / kbtask_start / bigdata_call /
 * coding_plan / memory_profile / memory_forget），定时任务面一类都不消费——而在这道闸立起来之前，
 * 没有任何一行代码或测试记下过「这是刻意的还是漏的」。
 * 清单只是台账，真正把「提醒」变成「门禁」的是这里逐条验的红。
 *
 * 全部是**行为断言**：造一份最小仓库、往里注入一处违例、真跑判据看它红不红；改回去再看它转绿。
 * 断言只落在 checkThreeFaces() 的返回值与子进程的退出码上，一条读源码文本的断言都没有
 * （新测试文件在 scripts/textgate-baseline.json 之外，文本断言上限是 0；范式抄的是
 * apps/backend/test/unit/single-source-gate.test.ts，不是 source-gates.test.ts）。
 *
 * 夹具里的「基线必须先绿、注入后必须红」是成对的：注入没生效时基线那半会照绿，红不了——
 * 所以每一处注入都另有一句「锚点漂了就抛」的守卫（抛异常不是断言，不进文本闸的账）。
 *
 * ——— 2026-09-08 第一轮返工补的用例，逐条对着复核点出来的假绿 ———
 *  · 反例语料逐条跑（★事件写法反例语料）：第一轮那 24 条在换 AST 之前实测 22 条能绕过去，
 *    其中六条是本仓当时正在用的真写法。它们是这道闸「按事实判不按写法判」的唯一分辨力来源。
 *  · 规则 i 首建时零覆盖（夹具没拷 legacy 目标文件、闸如实 skip，而 greenFixture 只看 violations）——
 *    夹具补拷那两份 test 文件、greenFixture() 加断言 skipped 为空，再补两条正反用例。
 *  · 规则 c 首建时零覆盖（用例从 presentIn 删面，[b] 必先红，断言又写成 c || b）——
 *    改成从 absentIn 删面（真正的「沉默的第三态」），断言只认 [c]，并反过来断言 [b] 不响。
 *  · 三条「一行洗白」（helperFiles / eventsIgnored / unclaimedFaces）各补正反用例。
 *  · 棘轮量错了东西（只记 id 与 todo 条数）——补 presentIn 面集合、decided 条数、每张登记表的条数。
 *  · 规则 a 一行注释就能装在场——补注释探针用例。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyDirSync } from '../../src/core/copy-dir.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

type AbsentGroup = { faces: string[]; status: string; reason: string; task?: string; evidence?: string };
type Cap = {
  id: string; event?: string; anchor?: string; antiAnchor?: string;
  faceAnchor?: Record<string, string>; presentIn: string[]; absentIn: AbsentGroup[];
};
type Canary = { id: string; from: string; code: string; names: string[] };
type Manifest = {
  eventShape: string;
  eventShapeCanaries: Array<{ line: string; name: string }>;
  eventShapeAntiCanaries: string[];
  eventDetectionCanaries: Canary[];
  faces: Record<string, { prefix: string; label: string }>;
  capabilities: Cap[];
  notEngineEvent: Array<{ file: string; name: string; reason: string }>;
  eventsIgnored: Array<{ file: string; name: string; reason: string }>;
  unclaimedFaces: Array<{ file: string; reason: string }>;
  helperFiles: Array<{ id: string; file: string; reason: string }>;
  sourceOfTruth: Array<{ id: string; file: string; reason: string }>;
  nameCollisions: Array<{ id: string; file: string; name: string; reason: string }>;
  typeUseWaivers: Array<{ file: string; via: string; expr: string; reason: string; count?: number }>;
  legacyAssertions: Array<{ file: string; capability: string; faceClaims: Array<{ face: string; claim: string; pattern: string }> }>;
};
type Report = {
  violations: string[];
  skipped: string[];
  from: string;
  stats: {
    from: string; faces: number; files: number; caps: number; events: number; hits: number;
    todos: number; decided: number; todoBaseline: number | null;
    registries: Record<string, number>; presentIn: Record<string, string[]>;
  };
  explain: { todos: Array<{ id: string; faces: string[] }>; decided: Array<{ id: string; faces: string[] }> };
};

const mod = await import(new URL('../../../../scripts/three-face.mjs', import.meta.url).href) as {
  checkThreeFaces: (root: string) => Report;
  loadThreeFaceManifest: (root: string) => Manifest;
};
const check = mod.checkThreeFaces;
/**
 * 读台账走门禁自己那把 loadThreeFaceManifest——不在这份测试里另开一条 fs 读法：
 * 一是台账只有一个真源，读它的口子也只该有一个；二是本文件里凡是 fs 读出来的值，
 * 源码文本闸的数据流量具会把它当成「断源码文本」的来源，而这里的断言全都断在
 * checkThreeFaces() 的返回值上，台账只是造夹具用的输入。
 */
const loadManifest = mod.loadThreeFaceManifest;

const dirs: string[] = [];
after(() => {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响判定 */ }
  }
});

/**
 * 最小仓库：整棵 apps/backend/src + 两份台账 + legacyAssertions 指着的那两份既有测试。
 * 整棵拷而不是逐条列文件：面是按目录前缀认的，逐条列就是枚举——新加一份面内文件、
 * 新拆一个族，夹具会悄悄跟不上，而那时夹具里的判据是「什么都没看见」的绿。
 * legacy 那两份必须拷：首建时没拷，闸如实 skip，规则 i 于是整条零覆盖（把它整条关掉 20/20 照绿）。
 */
function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-3face-'));
  dirs.push(dir);
  copyDirSync(path.join(root, 'apps/backend/src'), path.join(dir, 'apps/backend/src'));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  for (const f of ['three-face-manifest.json', 'three-face-baseline.json']) {
    fs.copyFileSync(path.join(root, 'docs', f), path.join(dir, 'docs', f));
  }
  for (const la of loadManifest(dir).legacyAssertions) {
    const abs = path.join(dir, la.file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(root, la.file), abs);
  }
  return dir;
}

/** 往夹具里写一份文件（新建或整份替换）。 */
function put(dir: string, rel: string, body: string): void {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

/** 追加一段到夹具里的某份文件末尾。 */
function append(dir: string, rel: string, body: string): void {
  const abs = path.join(dir, rel);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8') + body, 'utf8');
}

/** 逐字替换；没替换成（锚点漂了）就抛——抛异常不是断言，注入没生效时不会静静地过去。 */
function replaceInFixture(dir: string, rel: string, from: string, to: string): void {
  const abs = path.join(dir, rel);
  const before = fs.readFileSync(abs, 'utf8');
  const next = before.split(from).join(to);
  if (next === before) throw new Error(`夹具锚点漂了，注入没生效：${rel} 里找不到 ${JSON.stringify(from)}`);
  fs.writeFileSync(abs, next, 'utf8');
}

/** 改夹具里的清单。 */
function editManifest(dir: string, fn: (m: Manifest) => void): void {
  const abs = path.join(dir, 'docs/three-face-manifest.json');
  const m = JSON.parse(fs.readFileSync(abs, 'utf8')) as Manifest;
  fn(m);
  fs.writeFileSync(abs, JSON.stringify(m, null, 2), 'utf8');
}

/**
 * 改夹具里的棘轮基线。
 * 「补一条豁免登记」这条洗白路本来就要配一次基线上调（那是设计里那两次看得见的编辑之一）——
 * 用例要钉的是「基线也调了之后还红不红」，所以这些用例必须把基线一起调上去，
 * 不然红的只是 [h] 棘轮，判不出被测的那条规则。
 */
type Baseline = { registries: Record<string, number>; presentIn: Record<string, string[]>; todos: number; decided: number };
function editBaseline(dir: string, fn: (b: Baseline) => void): void {
  const abs = path.join(dir, 'docs/three-face-baseline.json');
  const b = JSON.parse(fs.readFileSync(abs, 'utf8')) as Baseline;
  fn(b);
  fs.writeFileSync(abs, JSON.stringify(b, null, 2), 'utf8');
}

/** 取一条能力（取不到就抛：清单改名了这些用例全是空跑）。 */
function capOf(m: Manifest, id: string): Cap {
  const c = m.capabilities.find((x) => x.id === id);
  if (!c) throw new Error(`清单里没有能力「${id}」，这条用例已经在空跑`);
  return c;
}

/**
 * 在一份绿的夹具里就地造出「登记齐全的撞名例外」（规则 l 那个放行口的用武之地）。
 * 2026-11-23 起仓里没有现成的撞名例外，场景必须在夹具里显式造——不许指望现实里碰巧有一条：
 * 一份面外文件拿协议内容块的 type 与引擎事件同名的字面量比，notEngineEvent + nameCollisions + 基线三处一起登记。
 * 两道前置都用抛异常（不是断言）：探针没被当成事件消费、或登记齐了还不绿，后面的用例都是空跑，必须当场停。
 * 「探针本身会红」只在本文件第一次调用时核一遍（每核一次是一整趟闸）。
 */
const COLLIDE = { file: 'apps/backend/src/core/probe-collide.ts', name: 'tool_result', reason: '探针：协议内容块 type 与引擎事件同名两义' };
let collideProbeSeenRed = false;
function addCollision(dir: string): void {
  put(dir, COLLIDE.file, "export const isTR = (b: { type?: string }): boolean => b.type === 'tool_result';\n");
  if (!collideProbeSeenRed) {
    const bare = check(dir);
    if (!hasRule(bare, 'b')) throw new Error('撞名探针没被当成一次事件消费，这个场景没造出来：\n    ' + show(bare));
    collideProbeSeenRed = true;
  }
  editManifest(dir, (m) => {
    m.notEngineEvent.push({ ...COLLIDE });
    m.nameCollisions.push({ ...COLLIDE, id: 'event-tool_result' });
  });
  editBaseline(dir, (b) => { b.registries.notEngineEvent += 1; b.registries.nameCollisions += 1; });
  const green = check(dir);
  if (green.violations.length) throw new Error('撞名例外的夹具自己没立住，后面的用例全是空跑：\n    ' + show(green));
}

/**
 * 造出「真源文件住在缺席面里」这个场景（规则 j 的用武之地）。
 * 2026-09-16 起共用底座真取了名额（创作台重活排队），fair-gate 的 shared 面已在场——
 * 于是先在夹具里把那次取名额摘掉、把 shared 挪回缺席（并让基线跟着降一面，免得红的只是 [h] 棘轮），
 * 场景复原后再验规则 j 的边界。判据强度一分没减：验的仍是「没有显式登记就不算真源」「真源改了名例外就收回」。
 */
function fairGateSourceOfTruthScene(dir: string): void {
  replaceInFixture(
    dir,
    'apps/backend/src/core/engine-run.ts',
    "sharedEngineGate(), owner, () => runEngineStudioNow(",
    'standaloneGate, owner, () => runEngineStudioNow(',
  );
  editManifest(dir, (m) => {
    const cap = m.capabilities.find((c) => c.id === 'fair-gate');
    if (!cap) throw new Error('清单里没有 fair-gate 这条能力，这条用例已经在空跑');
    cap.presentIn = cap.presentIn.filter((f) => f !== 'shared');
    const decided = cap.absentIn.find((g) => g.faces.includes('groupchat'));
    if (!decided) throw new Error('fair-gate 里没有可挂靠的已定缺席组，这条用例已经在空跑');
    decided.faces.push('shared'); // 挂进既有的一组已定缺席：条数不变，不会顶到基线的「只许降」
  });
  editBaseline(dir, (b) => {
    b.presentIn['fair-gate'] = (b.presentIn['fair-gate'] || []).filter((f) => f !== 'shared');
  });
  const base = check(dir);
  // 前置条件（与本文件既有写法一致：前置用 throw、判据才用断言）——场景复原后夹具必须仍是绿的，
  //   否则下一步红的就不是被测的那条规则了。
  if (base.violations.length) throw new Error('场景复原后夹具不绿，这条用例会判错：\n    ' + show(base));
}

/**
 * 「清单上还有一条待办」的场景（2026-09-16 四面清单的待办清零后补的）：
 * 这条自检原本白捡现实——真仓库里常年有十几条待办，探针把它们一律改写成「已定」就能量到「已定只许降」这道棘轮。
 * 待办归零那天起，探针成了空操作、这条用例会假绿，所以场景改在夹具里显式造：
 * 挑一组多面的已定缺席，拆出一面单独记成待办——已定的组数不变、待办 0→1，基线的待办上限同步抬一条，夹具仍绿。
 * 造完再验的仍是原来那件事，判据一个字没放松。
 */
function pendingTodoScene(dir: string): void {
  editManifest(dir, (m) => {
    const cap = m.capabilities.find((c) => c.absentIn.some((g) => g.status === 'decided' && g.faces.length > 1));
    const group = cap?.absentIn.find((g) => g.status === 'decided' && g.faces.length > 1);
    if (!cap || !group) throw new Error('清单里找不到一组多面的已定缺席可拆，这条用例已经在空跑');
    const face = group.faces[group.faces.length - 1];
    group.faces = group.faces.slice(0, -1);
    cap.absentIn.push({ faces: [face], status: 'todo', reason: '探针：把这一面单独记成待办（场景复原用）', task: '探针：场景复原用，无需真做' });
  });
  editBaseline(dir, (b) => { b.todos += 1; }); // 待办只许降：造出来的这一条要先在基线上留位置，夹具才绿
  const base = check(dir);
  // 前置条件（与本文件既有写法一致：前置用 throw、判据才用断言）——场景复原后夹具必须仍是绿的。
  if (base.violations.length) throw new Error('场景复原后夹具不绿，这条用例会判错：\n    ' + show(base));
}

const hasRule = (r: Report, rule: string): boolean => r.violations.some((v) => v.startsWith(`[${rule}]`));
const mentions = (r: Report, s: string): boolean => r.violations.some((v) => v.includes(s));
const show = (r: Report): string => r.violations.slice(0, 4).join('\n    ');

/** 基线必须先绿，再注入——不然「注入后红了」可能红在别处。 */
function greenFixture(): string {
  const dir = fixture();
  const base = check(dir);
  assert.deepEqual(base.violations, [], '夹具基线必须先绿，否则后面「注入即红」判的不是注入那件事：\n    ' + show(base));
  assert.deepEqual(base.skipped, [], '夹具基线也不许有「如实跳过」——跳过意味着某条登记指着的文件没拷进来，'
    + `那条规则在这份夹具上整条空转（规则 i 首建时就是这么零覆盖的）：${JSON.stringify(base.skipped)}`);
  return dir;
}

test('★真仓库：清单与代码今天对得上（这道闸立完不许当场欠着账）', () => {
  const r = check(root);
  assert.deepEqual(r.violations, [], '三面清单与代码对不上：\n    ' + show(r));
  assert.deepEqual(r.skipped, [], `真仓库上不该有任何「如实跳过」——跳过意味着登记着的文件不在盘上：${JSON.stringify(r.skipped)}`);
  const tree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8', timeout: 10_000 });
  if (fs.existsSync(path.join(root, '.git')) || tree.stdout?.trim() === 'true') {
    assert.equal(r.from, 'git', '真仓库里文件清单应当来自 git（回落到盘上递归说明 git 那条腿断了）');
  } else {
    assert.equal(r.from, 'walk', '导出的源码应按磁盘实际内容检查');
  }
  assert.ok(r.stats.files > 200, `只扫到 ${r.stats.files} 份源码——扫不到就是这道闸在空转`);
  assert.ok(r.stats.hits > 100, `只发现 ${r.stats.hits} 处事件消费——发现闸空转时它也会报「没有违例」`);
  assert.ok(r.stats.caps >= 45 && r.stats.events >= 37, `能力 ${r.stats.caps} 条 / 事件类 ${r.stats.events} 条，比返工重立时少了`);
  assert.equal(r.stats.todos, r.stats.todoBaseline, '缺席待办的实数必须与基线相等（返工重立当天的账；此后只许降，降了就把基线一起调下来）');
});

test('源码导出与临时 Git 仓库覆盖相同源码，未跟踪的中文路径也会触发违例', () => {
  const dir = fixture();
  // 临时目录即使位于其他工作树中，也只能在本夹具内发现或新建仓库。
  const keys = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES'];
  const saved = keys.map(key => [key, process.env[key]] as const);
  try {
    for (const key of keys) delete process.env[key];
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    const exported = check(dir);
    assert.equal(exported.from, 'walk');
    assert.equal(exported.stats.from, 'walk');
    assert.deepEqual(exported.violations, []);
    assert.deepEqual(exported.skipped, []);
    assert.ok(exported.stats.files > 200 && exported.stats.hits > 100);
    const probe = 'apps/backend/src/jobs/新增 探针.ts';
    put(dir, probe, 'export const probe = () => persistDeliveryCalibers();\n');
    const red = check(dir);
    assert.equal(red.from, 'walk');
    assert.equal(red.stats.from, 'walk');
    assert.ok(hasRule(red, 'b') && mentions(red, probe), show(red));
    assert.equal(red.stats.files, exported.stats.files + 1);

    const init = spawnSync('git', ['init', '--quiet', '--template=', '.'], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
    assert.equal(init.status, 0, init.error?.message || init.stderr);
    const inGit = check(dir);
    assert.equal(inGit.from, 'git', '临时仓库必须实际走 Git 清单');
    const gitReport = (r: Report) => ({ ...r, from: 'git', stats: { ...r.stats, from: 'git' } });
    assert.deepEqual(inGit, gitReport(red));
    fs.rmSync(path.join(dir, probe));
    assert.deepEqual(check(dir), gitReport(exported));
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// ——————————————————————————————————————————————————————————————
// 反例语料：这道闸「按事实判、不按写法判」的分辨力全在这里
// ——————————————————————————————————————————————————————————————

test('★事件写法反例语料：65 条等价写法逐条打进对话面，条条必须红', () => {
  // 语料就存在台账的 eventDetectionCanaries 里（from=a 第一轮复核给的绕过样本 / from=b 本仓 grep 出的
  // 现存写法 / from=c 邻居形态 / from=d 第二轮复核自造并实测绕得过去的最近邻）。
  // 换 AST 之前对前 24 条实测：22 条**绿**，也就是绕得过去；只有 c2（msg.event.type）与
  // c7（this.ev.type）恰好被旧的行级正则数到。d 组那 9 条是第二轮补的（参数解构 / 嵌套解构 /
  // 数组解构 / 值保形方法链 / indexOf / 单段模板串 / Object.is），补进判据之前同样条条绿。
  // e 组那 8 条是第三轮把**传播的兜底**从 `return false` 改成「默认从严」之后才认出来的
  // （改形方法 / 拼接 / 带文本模板串 / 逗号表达式 / 对象字段 / 类字段 / 数组元素）——
  // 本轮实测：上一轮那版判据对这 8 条逐条抠出「空」。
  // f 组那 5 条是第五轮补的：**容器落在名字以外的地方**（类字段初始化 / 成员路径 / this /
  // 本文件里某个函数的返回值 / `new C().bag`）。第四轮的容器轴只在「左边是标识符」时记账，
  // 于是「抄进容器当字段」那条白名单的前提落空——这 5 条在第五轮开工那版判据上逐条实测
  // ＝整道闸零违例（既抠不出事件名、也不报 [m]），补完判据后 5/5 抠出事件名。
  // f6 / f7 是同一轮再往外推的两条：简写字段装着容器（{ inner }）、把容器 push 进一个局部
  // 数组再按下标取回来——也是改之前零违例、改之后抠出事件名。
  // g 组那 9 条是第六轮补的：第五轮头注写着「本文件之内的取回路径本轮已全部补账」，复核用
  // 13 条**同一份文件之内**的形状把这句话证伪了。这 9 条是其中抠得出事件名的那一半
  // （类 getter / 对象字面量里的箭头 / 类字段箭头 / 静态字段 / extends 链 / 函数别名 /
  //  形参默认值 / Object.assign / 写下标读点号），在第 6 轮开工那版判据上逐条实测
  // ＝整道闸零违例（既抠不出名字也不报 [m]＝真放行），补完记账入口后 9/9 抠出事件名。
  // 另外 3 条同族（类方法返回容器、成员路径接收者的两式 push）今天抠不出名字、但会当场报 [m]，
  // 由下面「★容器侧规则 m」那几条用例钉着。
  // 这条用例是那两次实测的固化：判据日后被改窄回「一条行级正则」，这里会一次红三十几条。
  const dir = greenFixture();
  const m0 = loadManifest(dir);
  const corpus = m0.eventDetectionCanaries;
  if (!corpus || corpus.length < 65) throw new Error(`台账里的反例语料只剩 ${corpus ? corpus.length : 0} 条，这条用例已经在空跑`);
  // 语料里混着几个真事件名（b6 与 c5 顺带写了 delta）——那些名字台账里有，发现闸不会为它们叫。
  // 每条语料至少有一个台账里没有的探针名，判定就落在那些名字上。
  const known = new Set(m0.capabilities.map((c) => c.event).filter((e): e is string => !!e));
  const probe = 'apps/backend/src/chat/__corpus_probe.ts';
  const missed: string[] = [];
  for (const c of corpus) {
    const want = c.names.filter((n) => !known.has(n));
    if (!want.length) throw new Error(`反例语料「${c.id}」里没有一个台账外的探针名，这条语料判不出东西`);
    put(dir, probe, `${c.code}\n`);
    const red = check(dir);
    if (!want.every((n) => mentions(red, n))) missed.push(`${c.id}[${c.from}]`);
    fs.rmSync(path.join(dir, probe), { force: true });
  }
  assert.deepEqual(missed, [], '这几条写法认不出来——它们都是实测能绕过旧行级正则的真写法，'
    + '认不出就等于那条判据又缩回「只认一种写法」：');
});

test('★反例语料自己也要被钉住：台账里的语料被删空 → 判据自检当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.eventDetectionCanaries = m.eventDetectionCanaries.slice(0, 3); });
  const red = check(dir);
  assert.ok(hasRule(red, 'g'), '语料被删剩几条就等于把分辨力删掉了，必须红：\n    ' + show(red));
});

test('★反例语料的期望值被改坏 → 判据自检当场红（语料不是摆设）', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.eventDetectionCanaries[0].names = ['__never_matched__']; });
  const red = check(dir);
  assert.ok(hasRule(red, 'g'), '语料与判据对不上时必须红：\n    ' + show(red));
});

test('★规则 k：旧行级正则在真代码上看得见、AST 看不见 → 当场红（AST 判据的回退自检）', () => {
  // 事件类能力的命中如今由 AST 直接给，不再另配一条「与发现闸同款」的正则——
  // 首建时 34 条事件能力的锚就是发现闸那条正则本身，两边同时瞎，交叉自检恒绿。
  // 换成 AST 之后，能对 AST 做交叉自检的是这条：把旧正则改成「对象字面量里的 type: '…'」，
  // 那是**发事件**不是**消费事件**，AST 不认——两套判据一分岔就必须叫。
  const dir = greenFixture();
  editManifest(dir, (m) => {
    m.eventShape = "\\btype: '([a-z_0-9]+)'";
    m.eventShapeCanaries = [{ line: "  const ev = { type: 'memory' };", name: 'memory' }];
    m.eventShapeAntiCanaries = ["if (ev.typeName === 'memory') {"];
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'k'), 'AST 是主判据，它看漏了旧正则看得见的东西必须当场叫：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 规则 a / b：在场必须由真代码证明，缺席必须扛得住反向覆盖
// ——————————————————————————————————————————————————————————————

test("★规则 a：定时任务面把记账 source 弄丢 → 当场红；改回来 → 绿", () => {
  const dir = greenFixture();
  replaceInFixture(dir, 'apps/backend/src/jobs/executor.ts', "source: 'job',", "source: 'scheduled',");
  const red = check(dir);
  assert.ok(hasRule(red, 'a'), '一面把能力弄丢了必须红：\n    ' + show(red));
  assert.ok(mentions(red, 'usage-record') && mentions(red, 'job'), '违例要点名是哪条能力的哪一面：\n    ' + show(red));

  replaceInFixture(dir, 'apps/backend/src/jobs/executor.ts', "source: 'scheduled',", "source: 'job',");
  assert.deepEqual(check(dir).violations, [], '改回来就该转绿（证明上面那条红的是这处改动，不是别的）');
});

test('同一内容的锚按各自文件归属，原地改写、换清单和删除文件均重新判断', () => {
  const dir = greenFixture();
  const allowed = 'apps/backend/src/chat/probe-anchor.ts';
  const absent = 'apps/backend/src/jobs/probe-anchor.ts';
  const original = capOf(loadManifest(dir), 'delivery-calibers').anchor;
  if (!original) throw new Error('缺少 delivery-calibers 的锚，无法构造换锚场景');
  const setAnchor = (name: string) => editManifest(dir, m => {
    capOf(m, 'delivery-calibers').anchor = '(?:' + original + '|' + name + '\\()';
  });
  const body = 'export const probe = () =>\r\n  probeSaved();\r\n';
  put(dir, allowed, body);
  put(dir, absent, body);
  assert.deepEqual(check(dir).violations, []);

  setAnchor('probeSaved');
  const red = check(dir);
  assert.ok(hasRule(red, 'b') && mentions(red, absent + ':2'), show(red));
  assert.ok(!mentions(red, allowed), show(red));

  // 等长替换，路径和文件大小都没有变化。随后只改清单，新锚必须在同一行重新命中。
  put(dir, absent, body.replace('probeSaved', 'probeOther'));
  assert.deepEqual(check(dir).violations, []);
  setAnchor('probeOther');
  const changed = check(dir);
  assert.ok(hasRule(changed, 'b') && mentions(changed, absent + ':2'), show(changed));
  fs.rmSync(path.join(dir, absent));
  assert.deepEqual(check(dir).violations, []);
});

test('★规则 a（非事件类能力）：一行注释就想装在场 → 当场红', () => {
  // 实测过的洗白路：删掉真调用、补一行「// 历史说明：这一面以前调 arbitrateContextBudget( 来做预算仲裁。」
  // 首建时的规则 a 只看锚出现过，这样就绿了。这条用例把那条路钉死。
  // 造法：共用底座面对 ctx-budget 是真缺席（预算在调用方那一侧算完、底座一处都没有）——只往那一面放一行注释、
  // 再把清单改成「在场」。判据若不剥注释，这就是一次成功的装在场。
  // （2026-09-16 原先借群聊面当探针，群聊补齐三件后换到另一面；2026-11-23 那一面随其接入路径下线撤掉，探针换到共用底座面，判据强度不变。）
  const dir = greenFixture();
  put(dir, 'apps/backend/src/core/probe-comment-only.ts',
    '// 历史说明：这一面以前调 arbitrateContextBudget( 来做预算仲裁，后来挪走了。\n'
    + 'export const probeNote = 1;\n');
  editManifest(dir, (m) => {
    const c = capOf(m, 'ctx-budget');
    c.presentIn = [...c.presentIn, 'shared'];
    c.absentIn = c.absentIn.map((g) => ({ ...g, faces: g.faces.filter((f) => f !== 'shared') })).filter((g) => g.faces.length);
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'a'), '只有注释提到锚不算在场，必须红：\n    ' + show(red));
  assert.ok(mentions(red, 'ctx-budget') && mentions(red, 'shared'), '违例要点名是哪条能力的哪一面：\n    ' + show(red));
});

test('★规则 b：清单说定时任务面刻意不落交付口径，代码里却调了 → 当场红', () => {
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    '\nexport const probeCalibers = (m: never, k: string, t: string) => persistDeliveryCalibers(m, k, t);\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'b'), '缺席的那一面被接上了必须红：\n    ' + show(red));
  assert.ok(mentions(red, 'delivery-calibers') && mentions(red, 'jobs/executor.ts'), '违例要点名文件：\n    ' + show(red));
});

test('★规则 b 的真样本：把调用藏进定时任务面自己的一份 helper 里，executor 只 import → 照样红', () => {
  // 只做上一条（直接往 executor.ts 里塞一行）＝判据没被真验：那种写法连纯字面 grep 都拦得住。
  // 「本地包一层 / 从这一面新拆一个族文件」才是 C26 那条闸被绕过去的原形——反向覆盖按目录前缀
  // 归属，所以 jobs/ 下任何一份文件里出现这条锚都算这一面出现了。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/jobs/probe-helper.ts',
    "import { persistDeliveryCalibers } from '../chat/delivery.js';\n"
    + 'export const jobCalibers = (m: never, k: string, t: string) => persistDeliveryCalibers(m, k, t);\n');
  append(dir, 'apps/backend/src/jobs/executor.ts',
    "\nimport { jobCalibers } from './probe-helper.js';\nexport const probeUse = jobCalibers;\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'b'), '包一层就绕过去＝这道闸白立：\n    ' + show(red));
  assert.ok(mentions(red, 'jobs/probe-helper.ts'), '违例要点名那份新拆出来的族文件：\n    ' + show(red));
});

test('★规则 b 的事件类真样本：把 memory 分支塞进定时任务面（且用旧正则看不见的写法）→ 当场红', () => {
  // 首建时规则 b 的两条真样本都打在**非事件类**锚上，而事件类占清单 81%，它们的反向覆盖
  // 当时其实是失效的（锚与发现闸是同一条正则）。这条补上事件类的同款真样本，
  // 并且刻意用 `ev?.type ===` 这种旧正则数不到的写法——只有 AST 判据才拦得住。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/jobs/probe-memory.ts',
    "export const probeMemory = (ev?: { type?: string; text?: string }): boolean => ev?.type === 'memory' && !!ev.text;\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'b'), '事件类能力的反向覆盖必须真的管用：\n    ' + show(red));
  assert.ok(mentions(red, 'event-memory') && mentions(red, 'jobs/probe-memory.ts'),
    '违例要点名是哪条事件能力、哪份文件：\n    ' + show(red));
});

test('★样本可分辨（事件类）：把 event-memory 的 presentIn 与 absentIn 整个对调 → 必须红', () => {
  // 首建时只在 delivery-calibers（非事件类）一条上做过对调，事件类从没对调过。
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const c = capOf(m, 'event-memory');
    const present = c.presentIn;
    const absent = c.absentIn.flatMap((g) => g.faces);
    c.presentIn = absent;
    c.absentIn = [{ faces: present, status: 'decided', reason: '对调探针：这两桶要是分辨不出来，这条就绿了', evidence: '对调探针' }];
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'a') && hasRule(red, 'b'),
    '对调之后既该有「说在场却找不到」也该有「说缺席却出现了」：\n    ' + show(red));
});

test('★样本可分辨（非事件类）：把 presentIn 与 absentIn 整个对调 → 必须红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const c = capOf(m, 'delivery-calibers');
    const present = c.presentIn;
    const absent = c.absentIn.flatMap((g) => g.faces);
    c.presentIn = absent;
    c.absentIn = [{ faces: present, status: 'decided', reason: '对调探针：这两桶要是分辨不出来，这条就绿了', evidence: '对调探针' }];
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'a') && hasRule(red, 'b'), '在场与缺席两桶必须是能分辨的，否则整条判据不作数：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 规则 g：发现闸（默认拒绝）
// ——————————————————————————————————————————————————————————————

test("★规则 g（发现闸）：对话面新加一个事件分支、变量名故意不叫 ev → 当场红并点名那个事件", () => {
  const dir = greenFixture();
  append(dir, 'apps/backend/src/chat/routes.ts',
    "\nexport const probeEvent = (payload: { type?: string }): boolean => payload.type === '__brandnew__';\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'g'), '未表态的新事件必须红：\n    ' + show(red));
  assert.ok(mentions(red, '__brandnew__'), '报文必须点名是哪个事件没表态：\n    ' + show(red));
});

test('★规则 g：面是按目录前缀认的——对话面新建一份文件也照样覆盖得到', () => {
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/probe-new-family.ts',
    "export const probe = (o: { type?: string }): boolean => o.type === '__freshfamily__';\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__freshfamily__'),
    '面若是手列的文件数组，新拆出来的族就自动逃出发现闸了：\n    ' + show(red));
});

test('★规则 g（孤儿闸）：新开一个执行器目录、既不进面也不登记 → 当场红', () => {
  const dir = greenFixture();
  put(dir, 'apps/backend/src/newexec/executor.ts',
    "export const probe = (ev: { type?: string }): boolean => ev.type === 'delta';\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, 'newexec/executor.ts'),
    '面外新开一个执行器不登记＝整张清单被绕开：\n    ' + show(red));
});

test('★规则 g：旧行级正则被改回「按变量名判」→ 它自己的自检样例当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.eventShape = "\\bev\\.type\\s*(?:===|!==)\\s*'([a-z_0-9]+)'"; });
  const red = check(dir);
  assert.ok(hasRule(red, 'g'), '判据被改窄时必须红，而不是安安静静少发现几处：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 规则 c / d：每一面都必须表态，缺席必须是有署名、有依据的决定
// ——————————————————————————————————————————————————————————————

test('★规则 c：把一面从 absentIn 里悄悄删掉（真正的「沉默的第三态」）→ 只有 c 拦得住', () => {
  // 首建时这条用例是从 **presentIn** 删 channel，而 channels/ 里代码还在 → [b] 必先红，
  // 断言又写成 hasRule(c) || hasRule(b)，靠 b 就过了：把规则 c 整条关掉，20/20 照样全绿。
  // 改成从 absentIn 删一面：那一面代码里本来就没有，[b] 不会响，只有 c 能捕捉。
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const c = capOf(m, 'delivery-calibers');
    c.absentIn = c.absentIn
      .map((g) => ({ ...g, faces: g.faces.filter((f) => f !== 'api') }))
      .filter((g) => g.faces.length);
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'c'), '「对那一面什么都不说」比「写缺席」更隐蔽，必须有人拦：\n    ' + show(red));
  assert.ok(!hasRule(red, 'b'), '这条样本要单独钉住 c：[b] 也响就说明样本没分辨力（首建时正是靠 b 蒙混过去的）：\n    ' + show(red));
  assert.ok(mentions(red, 'api'), '违例要点名是哪一面没表态：\n    ' + show(red));
});

test('★规则 d：缺席的理由被清空 → 当场红（缺席必须是有署名的决定，不是沉默）', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { capOf(m, 'delivery-calibers').absentIn[0].reason = ''; });
  const red = check(dir);
  assert.ok(hasRule(red, 'd'), '没写理由的缺席必须红：\n    ' + show(red));
});

test('★规则 d：已定缺席的 evidence 被清空 → 当场红（署名结论必须有读过的文件:行）', () => {
  // 首建时把五条「旧正则看不见」的消费写成了「刻意缺席（已定）」，被 chat/jobs.ts 当场证伪。
  // 现在 decided 必须带 evidence：拿不出亲自读过的依据，就只能记 todo。
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const g = capOf(m, 'delivery-calibers').absentIn.find((x) => x.status === 'decided');
    if (!g) throw new Error('delivery-calibers 没有 decided 缺席组，这条用例已经在空跑');
    delete g.evidence;
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'd'), '没有依据的「已定缺席」必须红：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 规则 i：既有散闸对账（首建时整条零覆盖）
// ——————————————————————————————————————————————————————————————

test('★规则 i：既有散闸里那条断言被删掉 → 当场红（清单不许变成孤证）', () => {
  // 首建时夹具没拷这两份 test 文件，闸如实 skip、greenFixture 只看 violations，
  // 于是把 `for (const la of asArray(m.legacyAssertions))` 换成 `for (const la of [])`，20/20 照样全绿。
  const dir = greenFixture();
  const la = loadManifest(dir).legacyAssertions[0];
  const claim = la.faceClaims.find((c) => c.claim === 'present');
  if (!claim) throw new Error('legacyAssertions[0] 里没有 present 断言，这条用例已经在空跑');
  const abs = path.join(dir, la.file);
  const text = fs.readFileSync(abs, 'utf8');
  const re = new RegExp(claim.pattern);
  const hit = text.match(re);
  if (!hit) throw new Error(`夹具锚点漂了：${la.file} 里找不到 /${claim.pattern}/`);
  fs.writeFileSync(abs, text.split(hit[0]).join('/* 探针：这条既有断言被删掉了 */'), 'utf8');
  const red = check(dir);
  assert.ok(hasRule(red, 'i'), '既有散闸被删掉时，清单这一侧必须叫：\n    ' + show(red));
  assert.ok(mentions(red, la.capability), '违例要点名是哪条能力的对账断了：\n    ' + show(red));
});

test('★规则 i：既有散闸说「在场」、清单改成「缺席」→ 两处口径漂了，当场红', () => {
  const dir = greenFixture();
  const la = loadManifest(dir).legacyAssertions[0];
  const claim = la.faceClaims.find((c) => c.claim === 'present');
  if (!claim) throw new Error('legacyAssertions[0] 里没有 present 断言，这条用例已经在空跑');
  editManifest(dir, (m) => {
    const c = capOf(m, la.capability);
    c.presentIn = c.presentIn.filter((f) => f !== claim.face);
    c.absentIn.push({ faces: [claim.face], status: 'decided', reason: '对账探针：清单单方面改口', evidence: '对账探针' });
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'i'), '清单单方面改口时必须叫（否则两处会各说各话）：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 规则 j / l / h：三条「一行洗白」的路
// ——————————————————————————————————————————————————————————————

test('★规则 j：缺席面里包一层 helper、再补一条 helperFiles 登记 → 洗不白，当场红', () => {
  // 实测过的洗白路：新建 jobs/probe-helper.ts 调 persistDeliveryCalibers → [b] 红；
  // 补一条 helperFiles → 全绿。helperFiles 排在面归属判断之前，且没有守卫。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/jobs/probe-helper.ts',
    "import { persistDeliveryCalibers } from '../chat/delivery.js';\n"
    + 'export const jobCalibers = (m: never, k: string, t: string) => persistDeliveryCalibers(m, k, t);\n');
  editManifest(dir, (m) => {
    m.helperFiles.push({ id: 'delivery-calibers', file: 'apps/backend/src/jobs/probe-helper.ts', reason: '洗白探针：一条登记就想把缺席面里的调用豁免掉' });
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'j'), 'helperFiles 不许指进这条能力自己声明缺席的面：\n    ' + show(red));
  assert.ok(mentions(red, 'jobs/probe-helper.ts'), '违例要点名那份被豁免的文件：\n    ' + show(red));
});

test('★规则 j 的另一半：真源文件住在缺席面里是放行的（不然基线夹具本身就红了）', () => {
  // fair-gate 的 helperFiles 有一条指着 core/fair-gate.ts，而 core/ 正是它声明缺席的 shared 面——
  // 那份文件自己 `export function acquireEngineSlot(`，是这条能力的真源，不是「在缺席面里调用」。
  // 这条用例把那个例外钉住：把真源里的声明改个名（不再是锚指的符号），例外就不成立，规则 j 当场红。
  const dir = greenFixture();
  fairGateSourceOfTruthScene(dir); // 共用底座已接公平闸，先把「真源住在缺席面」的场景在夹具里造出来
  const hasSourceOfTruthEntry = loadManifest(dir).helperFiles
    .some((e) => e.id === 'fair-gate' && e.file === 'apps/backend/src/core/fair-gate.ts');
  if (!hasSourceOfTruthEntry) throw new Error('清单里没有 fair-gate → core/fair-gate.ts 那条真源登记，这条用例已经在空跑');
  replaceInFixture(dir, 'apps/backend/src/core/fair-gate.ts',
    'export function acquireEngineSlot(', 'export function acquireEngineSlotRenamed(');
  replaceInFixture(dir, 'apps/backend/src/core/fair-gate.ts',
    'export function sharedEngineGate(', 'export function sharedEngineGateRenamed(');
  const red = check(dir);
  assert.ok(hasRule(red, 'j'), '例外只对「自己声明了锚指符号」的真源文件成立，改了名就该收回：\n    ' + show(red));
});

test('★规则 l：往缺席面塞一条事件、再补一条 eventsIgnored「刻意不计」→ 洗不白，当场红', () => {
  // 实测过的洗白路：往 jobs/executor.ts 真加 ev.type === 'memory' → [b] 红；
  // 补一条 eventsIgnored {file,name,reason} → 全绿，而清单仍写着「job 面刻意缺席」——台账主动说假话。
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    "\nexport const probeMem = (ev: { type?: string }): boolean => ev.type === 'memory';\n");
  const beforeIgnore = check(dir);
  assert.ok(hasRule(beforeIgnore, 'b'), '先确认这一步确实红了（不然下一步的「补登记」什么都没洗）：\n    ' + show(beforeIgnore));
  editManifest(dir, (m) => {
    m.eventsIgnored.push({ file: 'apps/backend/src/jobs/executor.ts', name: 'memory', reason: '洗白探针：是引擎事件但刻意不计' });
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'l'), '一边说这一面缺席、一边在这一面登记「有但不计」，台账在说假话，必须红：\n    ' + show(red));
});

test('★棘轮：新开一个面外执行器、补一条 unclaimedFaces 登记 → 条数超基线，当场红', () => {
  // 实测过的洗白路：新开 apps/backend/src/newface/executor.ts 消费 memory + delta → [b][g] 四条红；
  // 补一条 unclaimedFaces → 全绿，整张矩阵对这个新启动面一句话不说。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/newface/executor.ts',
    "export const probe = (ev: { type?: string }): boolean => ev.type === 'memory' || ev.type === 'delta';\n");
  const beforeReg = check(dir);
  assert.ok(hasRule(beforeReg, 'g'), '先确认这一步确实红了：\n    ' + show(beforeReg));
  editManifest(dir, (m) => {
    m.unclaimedFaces.push({ file: 'apps/backend/src/newface/executor.ts', reason: '洗白探针：整份文件不进四面账' });
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'h'), '准许清单的条数只许降：加一条豁免必须同时改基线（两次看得见的编辑）：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 规则 h：棘轮量的必须是「这条能力在几个面在场」，不是只有 id 与待办条数
// ——————————————————————————————————————————————————————————————

test('★规则 h：把一面的能力弄丢、再把清单里那一面挪进 absentIn → 基线棘轮当场红', () => {
  // 首建时的基线只记 capabilityIds 与 todos 条数。实测：把 jobs/executor.ts 的
  // arbitrateContextBudget( 改名 → [a] 红；再把清单里 ctx-budget 的 job 面挪进 absentIn
  // （decided + 一句 reason）→ 全绿；id 集合没变、todos 没变、基线一个字不用动。
  const dir = greenFixture();
  replaceInFixture(dir, 'apps/backend/src/jobs/executor.ts', 'arbitrateContextBudget(', 'arbitrateContextBudgetGone(');
  const beforeEdit = check(dir);
  assert.ok(hasRule(beforeEdit, 'a'), '先确认这一步确实红了：\n    ' + show(beforeEdit));
  editManifest(dir, (m) => {
    const c = capOf(m, 'ctx-budget');
    c.presentIn = c.presentIn.filter((f) => f !== 'job');
    c.absentIn.push({ faces: ['job'], status: 'decided', reason: '洗白探针：改完代码顺手把这一面改成刻意缺席', evidence: '洗白探针' });
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'h'), '在场面只许增不许减，这条棘轮就是拦这个的：\n    ' + show(red));
  assert.ok(mentions(red, 'ctx-budget'), '违例要点名是哪条能力掉了面：\n    ' + show(red));
});

test('★规则 h：把所有待办一律改写成「已定」（代码一行不动）→ 当场红', () => {
  // 首建时只卡 todos 只许降：17 条 todo 全改成 decided，17→0，反而更绿。
  const dir = greenFixture();
  pendingTodoScene(dir); // 真仓库的待办已清零，先在夹具里造出「还有一条待办」，否则下面那一刀是空操作
  editManifest(dir, (m) => {
    for (const c of m.capabilities) {
      for (const g of c.absentIn) {
        if (g.status !== 'todo') continue;
        g.status = 'decided';
        g.evidence = '洗白探针：把待办直接写成已定';
        delete g.task;
      }
    }
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'h'), '「已定缺席」也要进棘轮，不然把待办改写成已定就是一次免费的洗白：\n    ' + show(red));
});

test('★规则 h：清单里删掉一条能力 → id 集合棘轮当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.capabilities = m.capabilities.filter((c) => c.id !== 'delivery-calibers'); });
  const red = check(dir);
  assert.ok(hasRule(red, 'h') && mentions(red, 'delivery-calibers'),
    '记账 / 交付 / 上下文这些没有发现机制的能力，被删掉时只有这条棘轮拦得住：\n    ' + show(red));
});

test('★规则 h：把一条已定缺席改成待办 → 待办只许降，当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const g = capOf(m, 'delivery-calibers').absentIn[0];
    g.status = 'todo';
    g.task = '探针：新增一条待办';
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'h'), '新增待办意味着有一面的能力刚被拿掉，必须先说清为什么：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 其余：面的前缀、清单缺失、陈旧登记、--explain
// ——————————————————————————————————————————————————————————————

test('★规则 e：面的目录前缀漂了 → 解析到 0 份文件时如实红，不是「没有违例」', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.faces.job.prefix = 'apps/backend/src/jobs-moved/'; });
  const red = check(dir);
  assert.ok(hasRule(red, 'e'), '前缀指空＝这一面的判据全部空转：\n    ' + show(red));
});

test('★没有「清单不存在就跳过」的后门：台账被删掉 → 当场红', () => {
  const dir = greenFixture();
  fs.rmSync(path.join(dir, 'docs/three-face-manifest.json'));
  const red = check(dir);
  assert.ok(red.violations.length > 0, '清单被删掉时报「没有违例」＝把整道闸关了');
});

test('★规则 d：unclaimedFaces 不许拿去豁免面内文件', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => {
    m.unclaimedFaces.push({ file: 'apps/backend/src/jobs/executor.ts', reason: '越权探针：拿面外登记去豁免面内文件' });
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'd'), '拿 unclaimedFaces 豁免面内文件＝把那一面整份摘出清单：\n    ' + show(red));
});

test('★登记表不许留陈旧条目：删掉一条面外文件的登记 → 那份文件回到未表态，当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.unclaimedFaces = m.unclaimedFaces.filter((e) => !e.file.includes('rpa/routes.ts')); });
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, 'rpa/routes.ts'), '面外文件必须整份登记：\n    ' + show(red));
});

test('★登记表不许留陈旧条目：删掉一条 notEngineEvent 登记 → 协议内容块回到未表态，当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const before = m.notEngineEvent.length;
    m.notEngineEvent = m.notEngineEvent.filter((e) => e.name !== 'image_url');
    if (m.notEngineEvent.length === before) throw new Error('清单里已没有 image_url 这条登记，这条用例已经在空跑');
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, 'image_url'), '未登记一律红，这才是那几张登记表安全的前提：\n    ' + show(red));
});

test('★--explain 只多打印，退出码与不带参数逐位一致（不许长成下一个逃生口）', () => {
  const gate = path.join(root, 'scripts', 'three-face.mjs');
  const plain = spawnSync('node', [gate], { cwd: root, encoding: 'utf8', shell: false, timeout: 180_000 });
  const explain = spawnSync('node', [gate, '--explain'], { cwd: root, encoding: 'utf8', shell: false, timeout: 180_000 });
  assert.equal(explain.status, plain.status, '--explain 改了退出码＝多了一条「跑这个参数就绿」的路');
  assert.ok((explain.stdout || '').length > (plain.stdout || '').length, '--explain 应当真的多打印分歧表，而不是什么都没多');
  assert.match(explain.stdout || '', /缺席待办/, '分歧表要把待办打出来给人看');

  // 夹具里注入一处违例，两种跑法必须都非 0（不是「不带参数才红」）。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/probe-explain.ts',
    "export const probe = (o: { type?: string }): boolean => o.type === '__explainprobe__';\n");
  const redPlain = spawnSync('node', [gate, '--root', dir], { cwd: root, encoding: 'utf8', shell: false, timeout: 180_000 });
  const redExplain = spawnSync('node', [gate, '--root', dir, '--explain'], { cwd: root, encoding: 'utf8', shell: false, timeout: 180_000 });
  assert.equal(redPlain.status, 1, '注入违例后不带参数必须非 0');
  assert.equal(redExplain.status, 1, '注入违例后带 --explain 也必须非 0');
});

// ——————————————————————————————————————————————————————————————
// 2026-09-08 第二轮返工补的用例
// 下面每一条对应的都是**上一轮实测过的假绿**：改动照做、台账不动，整道闸 exit 0。
// ——————————————————————————————————————————————————————————————

test('★规则 a（事件类能力·这条招牌能力曾对 82% 的清单无效）：把真分支原地改写成注释、台账一个字不改 → 当场红', () => {
  // 复核端到端实测（上一轮）：把 channels/engine-chat.ts 里唯一那处
  // `else if (ev.type === 'status' && ev.text) {…}` 原地改写成注释——外部通道面真的不再转发进度了——
  // `node scripts/three-face.mjs` 打印「✓ 每条能力的每一面都有表态」exit 0，source-gates 也 8/8 exit 0。
  // 根因：事件类能力的在场判定无条件吃旧行级正则的命中，而旧正则不分注释 / 字符串。
  // 对照组（同一份夹具里整行删掉）当时是红的——证明那次「绿」正是注释造成的。
  const dir = greenFixture();
  replaceInFixture(dir, 'apps/backend/src/channels/engine-chat.ts',
    "        else if (ev.type === 'status' && ev.text) {",
    "        // else if (ev.type === 'status' && ev.text) {");
  const red = check(dir);
  assert.ok(hasRule(red, 'a'), '注释里的那句不算在场，事件类能力也一样：\n    ' + show(red));
  assert.ok(mentions(red, 'event-status') && mentions(red, 'channel'), '违例要点名是哪条事件能力的哪一面：\n    ' + show(red));
});

test('★规则 a（事件类）：往缺席面丢一份只含一行注释的文件、台账改成在场 → 当场红', () => {
  // 上一轮的第三组实测：往 apps/backend/src/groupchat/ 放一份只含一行注释的文件、台账改成在场 → exit 0。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/groupchat/probe-comment-event.ts',
    "// 历史说明：这一面以前有 ev.type === 'memory' 这条分支，后来挪走了。\n"
    + 'export const probeNote = 1;\n');
  editManifest(dir, (m) => {
    const c = capOf(m, 'event-memory');
    c.presentIn = [...c.presentIn, 'groupchat'];
    c.absentIn = c.absentIn.map((g) => ({ ...g, faces: g.faces.filter((f) => f !== 'groupchat') })).filter((g) => g.faces.length);
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'a'), '一行注释装在场，事件类也不许：\n    ' + show(red));
  assert.ok(mentions(red, 'event-memory') && mentions(red, 'groupchat'), '违例要点名能力与面：\n    ' + show(red));
});

test('★规则 g 的另一侧：面内文件的注释里写一句未登记的事件名 → 不许因此逼人加登记', () => {
  // 同一根因的过严那一半：旧正则命中不分注释，于是注释里随口写一句 `ev.type === '没登记的名字'`
  // 就把 [g] 逼红。逼出来的只会是一条本不该存在的准许登记，而准许清单越长这道闸越松。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/probe-comment-noise.ts',
    "// 排错笔记：上游那版曾经发过 ev.type === '__commentnoise__' 这种事件，本仓从没接过。\n"
    + 'export const probeNoise = 1;\n');
  const r = check(dir);
  assert.deepEqual(r.violations, [], '注释里的那句不是一次消费，不该要求登记：\n    ' + show(r));
});

test('★规则 f：把锚放宽到匹上自己的 antiAnchor → 当场红（规则 f 上一轮整条零覆盖）', () => {
  // 上一轮实测：把 V(rule,msg) 对 rule==='f' 直接 return，35/35 全绿——规则 f 一条用例都没有。
  // 它管的是「锚被放宽 → 一堆假在场」的唯一防线：锚不是合法正则 / 缺 antiAnchor /
  // 锚匹上了自己的 antiAnchor / presentIn 面没有对应 faceAnchor / 事件类的 antiAnchor 被 AST 当成消费。
  const dir = greenFixture();
  editManifest(dir, (m) => { capOf(m, 'delivery-calibers').anchor = 'persistDeliveryCalibers'; });
  const red = check(dir);
  assert.ok(hasRule(red, 'f'), '锚放宽到连自己的 antiAnchor（那句 import）都匹上了，必须红：\n    ' + show(red));
  assert.ok(mentions(red, 'delivery-calibers'), '违例要点名是哪条能力的锚被放宽了：\n    ' + show(red));
});

test('★规则 f：把 antiAnchor 删掉 → 当场红（没有反例，锚被放宽成通配时不会有人叫）', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { delete capOf(m, 'delivery-calibers').antiAnchor; });
  const red = check(dir);
  assert.ok(hasRule(red, 'f') && mentions(red, 'antiAnchor'), '缺 antiAnchor 必须红：\n    ' + show(red));
});

test('★规则 f：presentIn 加一面却不给这一面的 faceAnchor → 当场红（没有锚就没法验它真在场）', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => {
    const c = capOf(m, 'usage-record');
    c.presentIn = [...c.presentIn, 'shared'];
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'f'), '声明在场却没有这一面的锚，这一面的判定是空转：\n    ' + show(red));
  assert.ok(mentions(red, 'usage-record') && mentions(red, 'faceAnchor'), '违例要点名能力与缺的那把锚：\n    ' + show(red));
});

test('★规则 f：事件类能力的 antiAnchor 被 AST 判成一次消费 → 当场红', () => {
  // 事件类没有正则锚，它的「锚」就是 AST 判据本身：antiAnchor 要挑一句「长得像但确实不是」的样例，
  // 挑成一句真消费就证明不了判据没被放宽。
  const dir = greenFixture();
  editManifest(dir, (m) => { capOf(m, 'event-memory').antiAnchor = "if (ev.type === 'memory') {"; });
  const red = check(dir);
  assert.ok(hasRule(red, 'f') && mentions(red, 'event-memory'), 'antiAnchor 自己就是一次消费，必须红：\n    ' + show(red));
});

test('★规则 l 的另一把手：往缺席面塞一条事件、改登记进 notEngineEvent（连基线一起调）→ 洗不白，当场红', () => {
  // 上一轮实测的三步：往 jobs/executor.ts 加
  //   `export const probeMem = (ev: {type?:string}) => ev.type === 'memory';` → [b] 红；
  //   补一条 notEngineEvent → 只剩 [h] 棘轮红；基线 22→23 → **exit 0、violations 空**，
  //   而台账仍写着「job 面刻意缺席 event-memory」。走 eventsIgnored 的同样两步则被 [l] 逮住——
  //   两张表是同一扇门的两把手，规则 l 当时只吃其中一张。
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    "\nexport const probeMem = (ev: {type?:string}) => ev.type === 'memory';\n");
  const beforeIgnore = check(dir);
  assert.ok(hasRule(beforeIgnore, 'b'), '先确认这一步确实红了：\n    ' + show(beforeIgnore));
  editManifest(dir, (m) => {
    m.notEngineEvent.push({ file: 'apps/backend/src/jobs/executor.ts', name: 'memory', reason: '洗白探针：说它压根不是引擎事件' });
  });
  editBaseline(dir, (b) => { b.registries.notEngineEvent += 1; });
  const red = check(dir);
  assert.ok(hasRule(red, 'l'), 'notEngineEvent 说「不是引擎事件」，清单却把这个名字认领成引擎事件，必须红：\n    ' + show(red));
  assert.ok(mentions(red, 'event-memory') && mentions(red, 'jobs/executor.ts'), '违例要点名能力与文件：\n    ' + show(red));
  assert.ok(!hasRule(red, 'h'), '基线已经一起调上去了，这里红的必须是 [l] 本身，不是棘轮：\n    ' + show(red));
});

test('★规则 l：nameCollisions（撞名例外）留了陈旧条目 → 当场红', () => {
  // 撞名例外是这道闸唯一放行「capability 认领的名字出现在 notEngineEvent 里」的口子，
  // 它自己也得有人看着：对应的 notEngineEvent 被删掉、或指着的能力换了名字，都要当场叫。
  // 2026-11-23 起仓里没有现成的撞名例外（原有的那处随其接入路径下线撤掉），这里自己造一处同名两义再撤登记。
  const dir = greenFixture();
  addCollision(dir); // 登记齐全（notEngineEvent + nameCollisions + 基线）→ 绿，助手里已核过
  const probe = COLLIDE;
  editManifest(dir, (m) => { m.notEngineEvent = m.notEngineEvent.filter((e) => e.file !== probe.file); });
  const red = check(dir);
  assert.ok(hasRule(red, 'l') && mentions(red, 'tool_result'), '例外空转了必须叫：\n    ' + show(red));
});

test('★规则 j：一行别名冒充真源（连 sourceOfTruth 一起登记）→ 洗不白，当场红', () => {
  // 上一轮实测：新建 jobs/probe-helper.ts，`import { persistDeliveryCalibers as real } …`
  // + `export const persistDeliveryCalibers = real;` + 真调用 → 补 helperFiles + 基线 13→14 → exit 0，
  // 台账仍写「job 面刻意缺席」。根因：真源例外的判据是「顶层声明的名字里有一个能被锚匹上」，
  // 而当时的 topLevelDeclaredNames() 把 `export const X = ...` 也算顶层声明。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/jobs/probe-helper.ts',
    "import { persistDeliveryCalibers as real } from '../chat/delivery.js';\n"
    + 'export const persistDeliveryCalibers = real;\n'
    + 'export const jobCalibers = (m: never, k: string, t: string) => persistDeliveryCalibers(m, k, t);\n');
  const beforeReg = check(dir);
  assert.ok(hasRule(beforeReg, 'b'), '先确认这一步确实红了：\n    ' + show(beforeReg));
  editManifest(dir, (m) => {
    m.helperFiles.push({ id: 'delivery-calibers', file: 'apps/backend/src/jobs/probe-helper.ts', reason: '洗白探针：一行别名冒充真源' });
    m.sourceOfTruth.push({ id: 'delivery-calibers', file: 'apps/backend/src/jobs/probe-helper.ts', reason: '洗白探针：连真源都一起登记' });
  });
  editBaseline(dir, (b) => { b.registries.helperFiles += 1; b.registries.sourceOfTruth += 1; });
  const red = check(dir);
  assert.ok(hasRule(red, 'j'), '别名赋值不是真源：登记齐了也不放行：\n    ' + show(red));
  assert.ok(mentions(red, 'jobs/probe-helper.ts'), '违例要点名那份文件：\n    ' + show(red));
  assert.ok(!hasRule(red, 'h'), '基线已经一起调上去了，这里红的必须是 [j] 本身：\n    ' + show(red));
});

test('★规则 j：真源例外必须在 sourceOfTruth 里显式登记——把那条登记删掉 → 当场红', () => {
  // 例外从「隐式（文件里恰好声明过一个能被锚匹上的名字）」改成「显式登记 + 真是 function/class 声明」，
  // 两条缺一不可。这条钉住前一半。
  const dir = greenFixture();
  fairGateSourceOfTruthScene(dir); // 同上：先复原「真源住在缺席面」的场景，再验「没有显式登记就不算真源」
  editManifest(dir, (m) => { m.sourceOfTruth = m.sourceOfTruth.filter((e) => e.id !== 'fair-gate'); });
  const red = check(dir);
  assert.ok(hasRule(red, 'j') && mentions(red, 'core/fair-gate.ts'), '没有显式登记就不是真源：\n    ' + show(red));
});

test('★规则 j：sourceOfTruth 留了空转条目（helperFiles 里没有对应的一条）→ 当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => {
    m.helperFiles = m.helperFiles.filter((e) => !(e.id === 'fair-gate' && e.file === 'apps/backend/src/core/fair-gate.ts'));
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'j'), '例外表越长这道闸越松，空转的例外必须删：\n    ' + show(red));
});

test('★语料不许被整份掉包：33 条全换成同款最弱写法 → 必备 id 清单当场红', () => {
  // 上一轮实测：把语料全换成同款最弱写法（`ev.type === '__dupN__'`）→ exit 0，
  // 因为自检只卡「条数 ≥ 20」与「每条 names 抠得出」。必备 id 写死在判据一侧，掉包就红。
  const dir = greenFixture();
  editManifest(dir, (m) => {
    m.eventDetectionCanaries = m.eventDetectionCanaries.map((c, i) => ({
      id: `dup${i}`,
      from: 'x',
      code: `export const p${i} = (ev: { type?: string }): boolean => ev.type === '__dup${i}__';`,
      names: [`__dup${i}__`],
    }));
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'g'), '语料被整份掉包成同款最弱写法必须红：\n    ' + show(red));
});

test('★语料不许缩水：砍回上一轮那 24 条（条数仍然不少）→ 照样红并点名少了哪条', () => {
  // 上一轮的判据是 `canaries.length < 20`，所以 24 条砍到 20 条 exit 0，而头注写着「24 条…不许缩水」。
  // 现在按 id 逐条点名：少哪一条报哪一条。
  const dir = greenFixture();
  editManifest(dir, (m) => { m.eventDetectionCanaries = m.eventDetectionCanaries.filter((c) => !c.id.startsWith('d')); });
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, 'd1-param-destructure'),
    '按条数卡是空话：必备 id 少一条就得点名报出来：\n    ' + show(red));
});

test('★规则 d：把所有 decided 的 evidence 一律改成占位符 → 当场红（依据必须形如 路径:行号）', () => {
  // 上一轮实测：把 71 条 evidence 一律改成 "x" → exit 0，而规则 d 的报文写着
  // 「必须给出亲自读过的 文件:行 做依据」。判据只判「非空字符串」，那句话就只是句话。
  const dir = greenFixture();
  editManifest(dir, (m) => {
    for (const c of m.capabilities) for (const g of c.absentIn) if (g.status === 'decided') g.evidence = 'x';
  });
  const red = check(dir);
  assert.ok(hasRule(red, 'd') && mentions(red, '路径:行号'), '占位符不是依据：\n    ' + show(red));
});

// —— 下面四条是**变异测试逼出来的**：把对应的分支关掉之后整套用例照样全绿，说明那几处零覆盖 ——

test('★规则 l：nameCollisions 指着一条不认领这个名字的能力 → 当场红', () => {
  // 变异测试逼出来的：把「nameCollisions 指错能力」那一支关掉（改成 if (false)），整套用例照样绿。
  // 撞名例外是唯一放行「capability 认领的名字出现在 notEngineEvent 里」的口子，指错了就等于白放行。
  const dir = greenFixture();
  addCollision(dir);
  editManifest(dir, (m) => { m.nameCollisions[0].id = 'delivery-calibers'; });
  const red = check(dir);
  assert.ok(hasRule(red, 'l') && mentions(red, 'delivery-calibers'), '例外指错能力必须叫：\n    ' + show(red));
});

test('★棘轮：sourceOfTruth 的条数必须真进 registries——把基线上限调低一条 → 当场红', () => {
  // 变异测试逼出来的：把 registryCounts.sourceOfTruth 写死成 0，整套用例照样绿——
  // 那张真源例外表就成了「随手可加、没人看着」的一张表，而它是规则 j 唯一的放行口。
  const dir = greenFixture();
  editBaseline(dir, (b) => { b.registries.sourceOfTruth -= 1; });
  const red = check(dir);
  assert.ok(hasRule(red, 'h') && mentions(red, 'sourceOfTruth'), 'sourceOfTruth 也要进棘轮：\n    ' + show(red));
});

test('★棘轮：nameCollisions 的条数必须真进 registries——把基线上限调低一条 → 当场红', () => {
  // 同上：撞名例外表不进棘轮，就等于「一行登记洗白撞名」不用付第二次编辑的代价。
  // 仓里现在一条撞名例外都没有：0 条对 -1 的上限照样红，把条数写死成 0 的变异也照样红＝判不出来。
  // 所以先在夹具里造一条（1 条、上限 1），再把上限调回 0——「条数没真进 registries」才会露出来。
  const dir = greenFixture();
  addCollision(dir);
  editBaseline(dir, (b) => { b.registries.nameCollisions -= 1; });
  const red = check(dir);
  assert.ok(hasRule(red, 'h') && mentions(red, 'nameCollisions'), 'nameCollisions 也要进棘轮：\n    ' + show(red));
});

test('★规则 k：整段字符串字面量里的那句不算「旧正则看得见」→ 不许因此逼 AST 认它', () => {
  // 变异测试逼出来的：把 rset 的「排掉整段字符串」那一半关掉（只排注释），整套用例照样绿。
  // 真代码的判定在两侧必须同口径：`const doc = "…ev.type === 'x'…";` 是一句字符串、不是一次消费——
  // 旧正则会数到它，AST 不会，规则 k 于是天天误报，逼着人去把 AST 判据放宽（那才是真正的损失）。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/probe-string-noise.ts',
    "export const doc = \"排错文档：上游那版写的是 ev.type === '__stringnoise__'\";\n");
  const r = check(dir);
  assert.deepEqual(r.violations, [], '整段字符串里的那句既不是一次消费、也不该逼 AST 去认：\n    ' + show(r));
});

// —— 两张新例外表自己的形状校验：它们是规则 j / 规则 l 唯一的放行口，登记表本身写坏了必须叫 ——

test('★规则 d：sourceOfTruth 的每一条都要能站住（缺 reason / 缺 file / 带通配符 / 重复）→ 逐条当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.sourceOfTruth[0].reason = '   '; });
  assert.ok(hasRule(check(dir), 'd'), '空 reason 的例外＝没写为什么，不放行');

  const dir2 = greenFixture();
  editManifest(dir2, (m) => { m.sourceOfTruth[0].file = 'apps/backend/src/core/*.ts'; });
  assert.ok(hasRule(check(dir2), 'd'), '通配符会把一整批文件一次豁免掉，不放行');

  const dir3 = greenFixture();
  editManifest(dir3, (m) => { m.sourceOfTruth.push({ ...m.sourceOfTruth[0] }); });
  editBaseline(dir3, (b) => { b.registries.sourceOfTruth += 1; });
  assert.ok(hasRule(check(dir3), 'd'), '同一个 (能力, 文件) 对重复登记必须叫（不然棘轮可以被灌水撑大）');
});

test('★规则 d：nameCollisions 的每一条都要能站住（缺 id / 缺 reason / 带通配符 / 重复）→ 逐条当场红', () => {
  const dir = greenFixture();
  addCollision(dir);
  editManifest(dir, (m) => { delete (m.nameCollisions[0] as { id?: string }).id; });
  assert.ok(hasRule(check(dir), 'd'), '撞名例外必须点名撞的是哪条能力');

  const dir2 = greenFixture();
  addCollision(dir2);
  editManifest(dir2, (m) => { m.nameCollisions[0].reason = ''; });
  assert.ok(hasRule(check(dir2), 'd'), '空 reason 的例外＝没写为什么，不放行');

  const dir3 = greenFixture();
  addCollision(dir3);
  editManifest(dir3, (m) => { m.nameCollisions[0].name = 'te*t'; });
  assert.ok(hasRule(check(dir3), 'd'), '通配符不放行');

  const dir4 = greenFixture();
  addCollision(dir4);
  editManifest(dir4, (m) => { m.nameCollisions.push({ ...m.nameCollisions[0] }); });
  editBaseline(dir4, (b) => { b.registries.nameCollisions += 1; });
  assert.ok(hasRule(check(dir4), 'd'), '重复登记必须叫');
});

test('★规则 j：sourceOfTruth 指着清单里没有的能力 → 当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.sourceOfTruth[0].id = '__no_such_cap__'; });
  const red = check(dir);
  assert.ok(hasRule(red, 'j') && mentions(red, '__no_such_cap__'), '例外指着不存在的能力＝这条例外没人看得懂：\n    ' + show(red));
});

test('★规则 l：notEngineEvent / nameCollisions 里形状坏掉的条目不许被静静跳过', () => {
  // l0 的两处入口守卫（`!e || typeof e.file !== 'string' …`）本来是防崩的，但「防崩」不该变成
  // 「写坏了就当没看见」——形状坏掉的登记必须先被规则 d 逮住，闸才不会在这里空转。
  const dir = greenFixture();
  editManifest(dir, (m) => { delete (m.notEngineEvent[0] as { name?: string }).name; });
  assert.ok(hasRule(check(dir), 'd'), 'notEngineEvent 条目缺 name 必须红，而不是被守卫静静跳过');

  const dir2 = greenFixture();
  addCollision(dir2);
  editManifest(dir2, (m) => { delete (m.nameCollisions[0] as { file?: string }).file; });
  assert.ok(hasRule(check(dir2), 'd'), 'nameCollisions 条目缺 file 必须红');
});

// ——————————————————————————————————————————————————————————————
// 2026-09-08 第三轮返工补的用例：发现判据的两处**兜底**从「放行」翻成「从严 / 要个交代」。
// 前两轮判据的形状一直是白名单（先正则、后 AST 节点种类），「没写进 if 链的形状就静静放行」没变。
// 下面每一条都是「上一轮那版判据实测整份零违例、本轮必须红」的形态。
// ——————————————————————————————————————————————————————————————

/** 规则 m 的探针：往对话面丢一份文件，返回那趟的结果。 */
function mProbe(dir: string, body: string): Report {
  put(dir, 'apps/backend/src/chat/__m_probe.ts', body);
  return check(dir);
}

test('★传播兜底（改形方法）：String(ev.type).replace(…) 与事件名比，打进定时任务面 → 当场红', () => {
  // 上一轮的传播白名单是 STR_PRESERVING（trim / toLowerCase / …），.replace / .slice 不在里头，
  // 于是「改形之后再比」整份零违例。本轮传播的兜底改成「值是从 .type 算出来的就继续带污点」。
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    "\nexport const probeReplace = (ev: { type?: string }): boolean => String(ev.type).replace('_x', '') === 'memory';\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'b') && mentions(red, 'event-memory') && mentions(red, 'jobs/executor.ts'),
    '改形方法之后再比，照样是一次按事件名分支：\n    ' + show(red));
});

test('★传播兜底（存进对象字段再取出来比）：打进定时任务面 → 当场红', () => {
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    '\nexport function probeField(ev: { type?: string }): boolean {\n'
    + '  const bag = { t: ev.type };\n'
    + "  return bag.t === 'memory';\n}\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'b') && mentions(red, 'event-memory'),
    '容器断了链，但按同一条路径取出来时要认得回来：\n    ' + show(red));
});

test('★传播兜底（类字段）：this.t = String(ev.type) 之后再比 → 当场红', () => {
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    "\nexport class ProbeSelf {\n  t = '';\n"
    + '  take(ev: { type?: string }): void { this.t = String(ev.type); }\n'
    + "  hit(): boolean { return this.t === 'memory'; }\n}\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'b') && mentions(red, 'event-memory'), '类字段那条路也要接得回来：\n    ' + show(red));
});

test('★传播兜底（数组元素）：const a = [ev.type] 之后按下标取出来比 → 当场红', () => {
  const dir = greenFixture();
  append(dir, 'apps/backend/src/jobs/executor.ts',
    '\nexport function probeArr(ev: { type?: string }): boolean {\n'
    + '  const bucket = [ev.type];\n'
    + "  return bucket[0] === 'memory';\n}\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'b') && mentions(red, 'event-memory'), '数组元素那条路也要接得回来：\n    ' + show(red));
});

test('★规则 m（用法兜底·查表分派）：HANDLERS[String(ev.type)]?.() → 当场红，不再是零违例', () => {
  // 上一轮头注把它列进「已知认不出」——认不出的代价是**整份零违例**：一个执行器可以把十一类事件
  // 全用查表分派接掉，这道闸一句话都不说。现在它抠不出事件名，但会当场要一个交代。
  const dir = greenFixture();
  const red = mProbe(dir,
    'const HANDLERS: Record<string, () => void> = {};\n'
    + 'export const probeTable = (ev: { type?: string }): void => HANDLERS[String(ev.type)]?.();\n');
  assert.ok(hasRule(red, 'm'), '查表分派必须要个交代：\n    ' + show(red));
  assert.ok(mentions(red, '__m_probe.ts'), '违例要点名文件：\n    ' + show(red));
});

test('★规则 m（用法兜底·跨函数）：hit(String(ev.type)) → 当场红', () => {
  const dir = greenFixture();
  const red = mProbe(dir,
    "const hit = (t: string): boolean => t === 'memory';\n"
    + 'export const probeCross = (ev: { type?: string }): boolean => hit(String(ev.type));\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '传给 hit()'), '跨函数流出去必须要个交代：\n    ' + show(red));
});

test('★规则 m（用法兜底·事件名不是字面量）：ev.type === NAMES.memory → 当场红', () => {
  const dir = greenFixture();
  const red = mProbe(dir,
    "const NAMES = { memory: 'memory' };\n"
    + 'export const probeConst = (ev: { type?: string }): boolean => ev.type === NAMES.memory;\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '算出来的名字'), '抠不出名字就要个交代：\n    ' + show(red));
});

test('★规则 m（用法兜底·方法算出来的真假值）：if (String(ev.type).startsWith(…)) → 当场红', () => {
  const dir = greenFixture();
  const red = mProbe(dir,
    'export function probeStarts(ev: { type?: string }): number {\n'
    + "  if (String(ev.type).startsWith('mem')) return 1;\n  return 0;\n}\n");
  assert.ok(hasRule(red, 'm') && mentions(red, '真假值'), '按前缀分支也是按名字分支：\n    ' + show(red));
});

test('★规则 m（用法兜底·数组回调）：[…].some((v) => v === ev.type) → 当场红', () => {
  const dir = greenFixture();
  const red = mProbe(dir,
    "export const probeSome = (ev: { type?: string }): boolean => ['memory'].some((v) => v === ev.type);\n");
  assert.ok(hasRule(red, 'm'), '回调形参不在污点集里、抠不出名字，就得有人说一句：\n    ' + show(red));
});

test('★规则 m（用法兜底·当返回值流出这个函数）：export function f(ev) { return ev.type; } → 当场红', () => {
  const dir = greenFixture();
  const red = mProbe(dir,
    'export function probeOut(ev: { type?: string }): string | undefined {\n  return ev.type;\n}\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '流出这个函数'), '跨文件那条路要有人说一句：\n    ' + show(red));
});

// ——————————————————————————————————————————————————————————————
// 2026-09-08 第六轮返工：**容器侧**的规则 m。
// 病根：collectUnaccounted 的第五道闸是 `isTainted(n)`，而容器污点走 containerKeys 那条独立的账，
// **永远不满足 isTainted**——于是「容器进去、容器出来」的整条链对规则 m 结构性不可见：
// 抠不出事件名不说，连一句 [m] 都没有，是真放行。下面每一条都是「第 6 轮开工那版判据上实测
// ＝整道闸零违例、本轮必须红」的形态。
// ——————————————————————————————————————————————————————————————

test('★容器侧规则 m（类方法返回容器）：class C { mk() { return { t: ev.type }; } } → 当场红', () => {
  // 值版（`get t() { return ev.type; }`）第五轮就报 [m]，容器版一声不吭——同一条逃逸路径两侧待遇不一致。
  const dir = greenFixture();
  const red = mProbe(dir,
    'export class PMk {\n'
    + '  mk(ev: { type?: string }): { t?: string } { return { t: ev.type }; }\n}\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '容器当返回值流出这个函数'),
    '容器当返回值流出一个没进账的函数，必须要个交代：\n    ' + show(red));
});

test('★容器侧规则 m（成员路径上的 push）：holder.arr.push({ t: ev.type }) → 当场红', () => {
  // STORE_METHODS 那本账只认「接收者是裸标识符」；接收者换成一条成员路径就记不下来。
  // 为什么不干脆按路径记（那样能抠出事件名）：实测代价太大，写在 scripts/three-face.mjs 的记号里。
  const dir = greenFixture();
  const red = mProbe(dir,
    'export function pPush(ev: { type?: string }): void {\n'
    + '  const holder: { arr: Array<{ t?: string }> } = { arr: [] };\n'
    + '  holder.arr.push({ t: ev.type });\n}\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '接不回来的接收者'),
    '存进一条接不回来的路径，必须要个交代：\n    ' + show(red));
});

test('★容器侧规则 m（容器交出去没人接）：send({ t: ev.type }); → 当场红', () => {
  // 「没人接」是判据的原话：本闸把「交出去再拿回来」建模成「返回值装着同一份容器」
  // （`structuredClone({t: ev.type}).t` 那条语料靠的就是这个），所以只有**结果落不到任何账上**
  // 才算真逃逸。这条钉的是最常见的那一式：整句就是一次调用，回来的东西直接扔掉。
  // 已知边界（写在 scripts/three-face.mjs 头注里）：把它写成 `=> send({t: ev.type})`（当返回值交出去）时，
  // 判据按上面那个建模认为「pSend 返回一个容器」，于是不报——本轮实测确认，是这条建模的代价。
  const dir = greenFixture();
  const red = mProbe(dir,
    'const send = (o: { t?: string }): void => undefined;\n'
    + 'export function pSend(ev: { type?: string }): void { send({ t: ev.type }); }\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '容器传给 send()'),
    '容器交给另一个函数、回来的东西没人接＝真逃出去了：\n    ' + show(red));
});

test('★标签模板（跨卡通病·自查补的）：sink`evt:${String(ev.type)}`; → 当场红「传给 sink()」', () => {
  // TaggedTemplateExpression 的根在 **.tag** 上、**没有 .expression**：按调用那条路去取根会当场断链。
  // 自查实测：改之前这一式整份零违例，而同义的 `sink('evt:' + String(ev.type));` 报 [m]「传给 sink()」
  // ——同一件事两种写法两种待遇，正是判据里最容易长出暗门的地方。
  const dir = greenFixture();
  const red = mProbe(dir,
    'declare function sink(s: TemplateStringsArray, ...v: unknown[]): void;\n'
    + 'export function pTag(ev: { type?: string }): void { sink`evt:${String(ev.type)}`; }\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '传给 sink()（标签模板）'),
    '标签模板也是把污点交给另一个函数：\n    ' + show(red));
});

test('★容器侧规则 m 的三条报文分支：算出来的类字段 / 形参默认值上的解构 / yield 各要一个交代', () => {
  // 第六轮机械对账（把每条分支改成 throw 跑一遍）查出来的：这三条**可达但当时零覆盖**——
  // 没有任何语料或用例走过它们，删掉哪一条都不会有闸叫。补在这里。
  const dir = greenFixture();
  const red = mProbe(dir,
    'declare const evc: { type?: string };\n'
    + "export class PCalcField { ['computed' + 'Key'] = { t: evc.type }; }\n"
    + 'export function pParamPat(ev: { type?: string }, { bag } = { bag: { t: ev.type } }): boolean {\n'
    + '  return !!bag;\n}\n'
    + 'export function* pYieldBag(ev: { type?: string }): Generator<{ t?: string }> {\n'
    + '  yield { t: ev.type };\n}\n');
  for (const why of ['容器落在一个判据接不回来的类字段上', '容器当形参默认值', '容器当 yield 交出这个生成器']) {
    assert.ok(mentions(red, why), `这条分支没人走过就等于零覆盖：缺「${why}」\n    ` + show(red));
  }
});

test('★容器侧规则 m 的兜底：throw { t: ev.type } → 「容器用法认不出（ThrowStatement）」', () => {
  // 兜底那一支是这条轴的**默认拒绝**：没见过的用法得到的是一条 [m]，不是静静放行。
  // 变异实测：把这一句改成 `return null`，本仓门禁与整套语料都照绿——所以必须有这条用例钉着。
  const dir = greenFixture();
  const red = mProbe(dir,
    'export function pThrow(ev: { type?: string }): void { throw { t: ev.type }; }\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '容器用法认不出'),
    '没见过的容器用法必须要个交代：\n    ' + show(red));
});

test('★标签模板（容器版）：tagSink`x${{ t: ev.type }}`; → 当场红「容器传给 tagSink()」', () => {
  // 标签模板的插值是**原样**交给标签函数的实参（不是拼成 [object Object]），
  // 而 x 的父节点是 TemplateSpan、再上两层才是那次调用——只按「父节点是调用」判会整条断链。
  const dir = greenFixture();
  const red = mProbe(dir,
    'declare function tagSink(s: TemplateStringsArray, ...v: unknown[]): void;\n'
    + 'export function pTagBag(ev: { type?: string }): void { tagSink`x${{ t: ev.type }}`; }\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '容器传给 tagSink()（标签模板）'),
    '容器经标签模板交出去也是交出去：\n    ' + show(red));
});

/**
 * ——— 第 11 轮：普通模板串这一条按「三档」重新归位（不许红 / 必须红 拆成两条用例）———
 *
 * 第 10 轮这条用例断言的是「`` return `x${{ t: ev.type }}` `` 一条都不许红」，理由写的是
 * 「没有标签的模板串把容器拼成 [object Object]，里面的事件名并没有交给谁」。
 * **那条理由只对对象容器成立**：数组容器的 toString 会把元素原样拼出来
 * （`` `${[ev.type]}` === 'memory' `` 是真的），而容器一旦落在名字上（`const a = …; \`${a}\``），
 * 判据**分不清**它是数组还是对象——所以第 10 轮把 taintOf 的模板串那一支改成了 holds，
 * 于是这条用例与判据当场打架（本轮开工时它就是后端全量里那两条红之一）。
 *
 * 三档归位（逐条写理由，一个样本都没删）：
 *   · 第 1 档「判据真能看清它没在按事件名分支」→ 留在**不许红**：
 *     模板串算出来**没有任何人接**（父节点是 ExpressionStatement、且 discardedHandOff 认定它不是
 *     一次调用）。凭什么看得清：这个值没有接收者，既不可能被拿去比、也不可能流出本函数——
 *     「看得清」靠的是**语法位置**，不是靠猜里面拼出来的是什么。
 *   · 第 2 档「判据看不清、值确实流出了本函数的射程」→ 挪进**必须红**：当返回值流出、当实参交出去。
 *     数组容器那一条（`` `x${[ev.type]}` ``）是**真的**把事件名拼进了串里，对象容器那一条判据分不清，
 *     两条一起报，由人在 typeUseWaivers 里逐条签字。
 */
test('★普通模板串·第 1 档（判据看得清）：算出来没人接 → 不许红（过严会逼出没意义的登记）', () => {
  const dir = greenFixture();
  const r = mProbe(dir,
    'export function pPlainTplDrop(ev: { type?: string }): void { `x${{ t: ev.type }}`; }\n');
  assert.deepEqual(r.violations, [], '模板串算出来没人接＝这个值走不到任何地方，不该要交代：\n    ' + show(r));
});

test('★普通模板串·第 2 档（判据看不清、值流出本函数）：当返回值 / 当实参 → 必须红', () => {
  // 三条样本各自单跑，报文各自钉住——合在一份文件里跑会互相盖住谁红了。
  for (const [body, why] of [
    // 对象容器：拼出来是 [object Object]，可判据看不见这个串去了哪，也分不清它是不是数组容器
    ['export function pTplRet(ev: { type?: string }): string { return `x${{ t: ev.type }}`; }\n',
      '当返回值流出这个函数'],
    // 数组容器：toString 把元素原样拼出来，事件名**真的**在这个串里
    ['export function pTplArr(ev: { type?: string }): string { return `x${[ev.type]}`; }\n',
      '当返回值流出这个函数'],
    // 交给另一个函数：与值污点那一侧的「传给 f()」同一件事
    ['declare function say(s: string): void;\n'
      + 'export function pTplCall(ev: { type?: string }): void { say(`x${{ t: ev.type }}`); }\n',
      '传给 say()'],
  ] as Array<[string, string]>) {
    const dir = greenFixture();
    const red = mProbe(dir, body);
    assert.ok(hasRule(red, 'm') && mentions(red, why),
      `模板串把值带出了本函数的射程，判据看不见它去了哪，必须要一句交代（缺「${why}」）：\n    ` + show(red));
  }
});

test('★标签模板不许误伤：res.type`html` 不是一次 type 读（方法名撞字段名的标签模板版）', () => {
  const dir = greenFixture();
  const r = mProbe(dir,
    'declare const res: { type: (s: TemplateStringsArray) => void };\n'
    + 'export function pTagType(): void { res.type`html`; }\n');
  assert.deepEqual(r.violations, [], '标签模板形态的方法调用不是读事件判别式：\n    ' + show(r));
});

test('★容器侧规则 m 的另一半（过严会逼出没意义的登记）：落在账上的容器一律不许红', () => {
  // 默认拒绝的代价是误报。这条钉住「五个记账入口真记下来了就别再要交代」——
  // 以及「交出去再拿回来」（`structuredClone({…})` 接住返回值）那一支不算逃逸。
  const dir = greenFixture();
  const r = mProbe(dir,
    'export function pKeep(ev: { type?: string }): number {\n'
    + '  const bag = { t: ev.type };\n'                              // ① 落在局部名上
    + '  const holder: { bag?: { t?: string } } = {};\n'
    + '  holder.bag = { t: ev.type };\n'                             // ② 落在成员路径上
    + '  const mk = () => ({ t: ev.type });\n'                       // ③ 落在本文件里一个函数的返回值上
    + '  const arr: Array<{ t?: string }> = [];\n'
    + '  arr.push({ t: ev.type });\n'                                // ④ 存进一个裸名字
    + '  const back = structuredClone({ t: ev.type });\n'            // ⑤ 交出去再拿回来，返回值被接住
    + '  if (bag.t) return 1;\n'                                     // 取回来那一下只判真假＝没按事件名分支
    + '  if (holder.bag && holder.bag.t) return 2;\n'
    + '  if (mk().t) return 3;\n'
    + '  if (arr[0] && arr[0].t) return 4;\n'
    + '  if (back.t) return 5;\n'
    + '  return 0;\n'
    + '}\n');
  assert.deepEqual(r.violations, [], '落在账上的容器不该被要交代（否则逼出来的只会是一堆没意义的例外）：\n    ' + show(r));
});

test('★容器侧规则 m 不许把「取出来那一下」重复要两遍交代（与值污点那一趟别打架）', () => {
  // 从容器身上取到它装着的那个键＝值污点，由值那一趟的规则 m 管；容器这一趟不许再要一次。
  const dir = greenFixture();
  const red = mProbe(dir,
    'const hit = (t: string): boolean => t === \'memory\';\n'
    + 'export function pOnce(ev: { type?: string }): boolean {\n'
    + '  const bag = { t: ev.type };\n'
    + '  return hit(String(bag.t));\n}\n');
  const ms = red.violations.filter((v) => v.startsWith('[m]'));
  assert.equal(ms.length, 1, '同一处只该要一次交代，实际报了 ' + ms.length + ' 条：\n    ' + show(red));
  assert.ok(ms[0].includes('传给 hit()'), '该由值污点那一趟报「传给 hit()」：\n    ' + ms[0]);
});

/**
 * ——— 第 11 轮：这条守卫按「三档」重新归位，`sink({ t: ev.type })` 那一个样本挪走 ———
 *
 * 第 10 轮这条用例把 7 个样本捆在一起断言「一条都不该红」，其中 `sink({ t: ev.type })`
 * 与判据当场打架（本轮开工时它是后端全量那两条红的另一条）。逐条归位的结果：
 *   · 第 1 档（判据真能看清它没在按事件名分支）→ 6 个样本**留在不许红**，各自的「凭什么看得清」
 *     写在下面每一行的行尾注里——都是**语法位置**上就分得清的，不是「大概不是事件」。
 *   · 第 2 档（判据看不清、值确实流出本函数的射程）→ `sink({ t: ev.type })` **挪进下一条必须红**：
 *     整份容器当实参交给了另一个函数，判据不做跨函数分析，看不见 sink 拿它去干什么。
 *     这条用例原来的注释里已经写着「污点当实参交出去是判据的已知盲区、本轮起会当场红」——
 *     值那一侧（`hit(String(ev.type))`）早就红了，容器这一侧没道理有第二条路。
 * **一个样本都没删**：7 个原样都在，只是分到了两条用例里。
 */
test('★规则 m 的另一半·第 1 档（判据看得清）：抄字段 / 判真假 / 与数字比 / switch 一律不许红', () => {
  // 默认拒绝的代价是误报，误报的解法是**显式白名单**，不是把兜底改回放行。
  // 这条钉住 classifyTaintedUse 里那份结构白名单：本仓最常见的几种「读了 .type 但不是按事件名分支」
  // 不许被 [m] 逼着登记（逼出来的只会是一堆没意义的例外，而例外表越长这道闸越松）。
  const dir = greenFixture();
  const r = mProbe(dir,
    // 抄进另一个容器当字段：外层那个字面量真被记成了容器，取回来那一下由容器轴接着——判据看得见这本账
    'export const probeCopy = (p: { type?: string; url?: string }) => ({ type: p.type, url: p.url });\n'
    // 直接拿这个值判真假：判的是「有没有」，与它是哪个名字无关
    + 'export function probeTruthy(ev: { type?: string }): number { if (ev.type) return 1; return 0; }\n'
    // 与数字字面量比：数字不是事件名，且这条算式里没有任何字符串字面量（bearsName 当场验）
    + 'export const probeNum = (it: { type?: number }): boolean => it.type === 2;\n'
    // 与 undefined 比：判的是「有没有这个字段」
    + 'export const probeNull = (it: { type?: string }): boolean => it.type === undefined;\n'
    // includes：这是**汇点**，事件名就是那个字面量，账记在规则 g 那边（清单里没有就红）
    + "export const probeIn = (ev: { type?: string }): boolean => ['delta'].includes(String(ev.type));\n"
    // switch：这也是汇点，case 上的字面量就是事件名
    + 'export function probeSwitch(ev: { type?: string }): number {\n'
    + "  switch (ev.type) { case 'delta': return 1; default: return 0; }\n}\n");
  assert.deepEqual(r.violations, [], '这几种都不是按事件名分支，一条都不该红：\n    ' + show(r));
});

test('★规则 m 的另一半·第 2 档（判据看不清）：整份容器当实参交给另一个函数 → 必须红', () => {
  // 与上一条成对。`sink` 就写在同一份文件里，可判据**不做跨函数分析**——「同文件」不等于「看得见」。
  // 值那一侧的同款（`hit(String(ev.type))` → [m]「传给 hit()」）另有用例钉着；
  // 本仓真代码里这一族逐条登记在 typeUseWaivers（`容器传给 attachMediaParams()` 那五条等）。
  const dir = greenFixture();
  const red = mProbe(dir,
    'const sink = (o: { t?: string }): void => undefined;\n'
    + 'export const probeObj = (ev: { type?: string }): void => sink({ t: ev.type });\n');
  assert.ok(hasRule(red, 'm') && mentions(red, '容器传给 sink()'),
    '容器当实参交出去，判据不跟进去，必须要一句交代：\n    ' + show(red));
});

test('★第 11 轮·容器当下标去查表（`o[bag]` / `o[bag] = v` / `o?.[bag]`）→ 必须红', () => {
  // 到第 10 轮为止这条出口的理由写的是「容器当下标：拼成 [object Object]，事件名没出来」——
  // 那句话**只对对象容器成立**。数组容器的 toString 会把元素拼出来：`const a = [ev.type]; o[a]`
  // 在运行期就是 `o['memory']`，一次按事件名查表分派；而容器落在名字上之后判据**分不清**是哪种，
  // 所以这一整格一律要一句交代（值污点那一侧对应的分类写的正是「当下标去查表」）。
  // 五个成员逐条钉住（第 11 轮开工那版实测**五条全绿**）。
  const bodies = [
    // ① 数组字面量直接当下标
    'export function pIdx1(ev: { type?: string }, o: Record<string, number>): number {\n'
    + '  return o[[ev.type] as unknown as string];\n}\n',
    // ② 对象字面量当下标（判据分不清它和 ① 的差别，所以同样要交代）
    'export function pIdx2(ev: { type?: string }, o: Record<string, number>): number {\n'
    + '  return o[{ t: ev.type } as unknown as string];\n}\n',
    // ③ 先落在名字上再当下标——这一格判据连「是数组还是对象」都看不见
    'export function pIdx3(ev: { type?: string }, o: Record<string, number>): number {\n'
    + '  const a = [ev.type];\n  return o[a as unknown as string];\n}\n',
    // ④ 当**赋值目标**的下标
    'export function pIdx4(ev: { type?: string }, o: Record<string, number>): void {\n'
    + '  const a = [ev.type];\n  o[a as unknown as string] = 1;\n}\n',
    // ⑤ 可选链下标
    'export function pIdx5(ev: { type?: string }, o?: Record<string, number>): number | undefined {\n'
    + '  const a = [ev.type];\n  return o?.[a as unknown as string];\n}\n',
  ];
  for (const body of bodies) {
    const dir = greenFixture();
    const red = mProbe(dir, body);
    assert.ok(hasRule(red, 'm') && mentions(red, '容器当下标去查表'),
      '容器当下标＝一次可能按事件名查表的分派，必须要交代：\n    ' + show(red));
  }
});

test('★第 11 轮·拿事件名当键查一张表、结果只判真假 → 必须红（名字藏在表里，不在算式里）', () => {
  // 同一族里「结果被调用」（`H[String(ev.type)]?.()`）与「结果流出」（`return H[…]`）一直是红的，
  // 唯独「结果只用来判真假」整条静默——差别只在**结果有没有人接**，与第 10 轮在
  // ExpressionStatement 那条踩到的是同一个坑。三条在第 11 轮开工那版实测全绿。
  const bodies = [
    // ① `ev.type in H`：名字当键去问「在不在这张表里」
    'declare const H: Record<string, () => void>;\n'
    + 'export function pTbl1(ev: { type?: string }): number { if (ev.type in H) return 1; return 0; }\n',
    // ② 查出来直接判真假
    'declare const H: Record<string, () => void>;\n'
    + 'export function pTbl2(ev: { type?: string }): number { if (H[String(ev.type)]) return 1; return 0; }\n',
    // ③ 查出来先落进一个局部名，再判真假——这一跳靠 nameBearing 把「查过表」带下去
    'declare const H: Record<string, () => void>;\n'
    + 'export function pTbl3(ev: { type?: string }): number {\n'
    + '  const h = H[String(ev.type)];\n  if (h) return 1;\n  return 0;\n}\n',
  ];
  for (const body of bodies) {
    const dir = greenFixture();
    const red = mProbe(dir, body);
    assert.ok(hasRule(red, 'm') && mentions(red, '拿事件名当键查的表'),
      '按事件名查表分派，判据看不见那张表里有哪些名字，必须要交代：\n    ' + show(red));
  }
});

test('★第 11 轮·上一条的另一半（过严会逼出没意义的登记）：严格相等的那几格一律不许红', () => {
  // 「凭什么看得清」在这里是**语言规则**，不是感觉：`switch` / `case` / `===` 用的都是严格相等，
  // 对象（含数组）与字符串恒不等，这几格不可能按事件名分成任何一支。
  // 对照：松散相等 `==` 会先 toString，那一格**不在**这条里——它是汇点，当场抠得出事件名。
  const dir = greenFixture();
  const r = mProbe(dir,
    // ① 拿整个容器去 switch
    'export function pStrict1(ev: { type?: string }): number {\n'
    + '  const a = [ev.type];\n  switch (a) { default: return 0; }\n}\n'
    // ② 容器站在 case 那一侧
    + 'export function pStrict2(ev: { type?: string }, s: string): number {\n'
    + '  const a = [ev.type];\n'
    + '  switch (s) { case a as unknown as string: return 1; default: return 0; }\n}\n'
    // ③ 容器与字符串严格比：恒 false
    + "export function pStrict3(ev: { type?: string }): boolean {\n"
    + "  const a = [ev.type];\n  return (a as unknown) === 'memory';\n}\n"
    // ④ 拿容器判真假
    + 'export function pStrict4(ev: { type?: string }): number {\n'
    + '  const a = [ev.type];\n  if (a) return 1;\n  return 0;\n}\n'
    // ⑤ `'t' in bag`：问的是容器有没有这个**字段名**，字段名不是事件名
    + "export function pStrict5(ev: { type?: string }): boolean {\n"
    + "  const b = { t: ev.type };\n  return 't' in b;\n}\n");
  assert.deepEqual(r.violations, [], '严格相等这几格是看得清的，不该被逼出登记：\n    ' + show(r));
});

test('★规则 m 的例外表：补一条 typeUseWaivers 就转绿，但基线不动时 [h] 棘轮先叫（两次看得见的编辑）', () => {
  const dir = greenFixture();
  const red = mProbe(dir,
    "const hit = (t: string): boolean => t === 'memory';\n"
    + 'export const probeCross = (ev: { type?: string }): boolean => hit(String(ev.type));\n');
  assert.ok(hasRule(red, 'm'), '先确认这一步确实红了：\n    ' + show(red));
  editManifest(dir, (m) => {
    m.typeUseWaivers.push({
      file: 'apps/backend/src/chat/__m_probe.ts', via: '传给 hit()', expr: 'String(ev.type)',
      reason: '用例夹具：验「补一条登记要配一次基线上调」',
    });
  });
  const stillRed = check(dir);
  assert.ok(!hasRule(stillRed, 'm'), '登记之后 [m] 该消了：\n    ' + show(stillRed));
  assert.ok(hasRule(stillRed, 'h') && mentions(stillRed, 'typeUseWaivers'),
    '只改清单不改基线时，棘轮必须叫——这张表要真进棘轮：\n    ' + show(stillRed));
  editBaseline(dir, (b) => { b.registries.typeUseWaivers += 1; });
  const green = check(dir);
  assert.deepEqual(green.violations, [], '两次编辑都做了才准绿：\n    ' + show(green));
});

test('★规则 d：typeUseWaivers 的每一条都要能站住（缺 via / 缺 expr / 缺 reason / 带通配符 / 重复）→ 逐条当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { delete (m.typeUseWaivers[0] as { via?: string }).via; });
  assert.ok(hasRule(check(dir), 'd'), '缺 via＝没说判据把它归成哪一类，不放行');

  const dir2 = greenFixture();
  editManifest(dir2, (m) => { delete (m.typeUseWaivers[0] as { expr?: string }).expr; });
  assert.ok(hasRule(check(dir2), 'd'), '缺 expr＝整份文件豁免，不放行');

  const dir3 = greenFixture();
  editManifest(dir3, (m) => { m.typeUseWaivers[0].reason = '  '; });
  assert.ok(hasRule(check(dir3), 'd'), '空 reason 的例外＝没写为什么，不放行');

  const dir4 = greenFixture();
  editManifest(dir4, (m) => { m.typeUseWaivers[0].file = 'apps/backend/src/chat/*.ts'; });
  assert.ok(hasRule(check(dir4), 'd'), '通配符会把一整批文件一次豁免掉，不放行');

  const dir5 = greenFixture();
  editManifest(dir5, (m) => { m.typeUseWaivers.push({ ...m.typeUseWaivers[0] }); });
  editBaseline(dir5, (b) => { b.registries.typeUseWaivers += 1; });
  assert.ok(hasRule(check(dir5), 'd'), '同一处用法重复登记必须叫（不然棘轮可以被灌水撑大）');

  const dir6 = greenFixture();
  editManifest(dir6, (m) => { delete (m.typeUseWaivers[0] as { file?: string }).file; });
  assert.ok(hasRule(check(dir6), 'd'), '缺 file 必须红，而不是被守卫静静跳过');
});

test('★规则 d：typeUseWaivers 留了陈旧条目（那处用法已经没了）→ 当场红', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.typeUseWaivers[0].expr = '__never_there__'; });
  const red = check(dir);
  assert.ok(hasRule(red, 'd') && mentions(red, '__never_there__'),
    '陈旧的例外会在日后无声放行一处真消费：\n    ' + show(red));
});

test('★棘轮：typeUseWaivers 的条数必须真进 registries——把基线上限调低一条 → 当场红', () => {
  const dir = greenFixture();
  editBaseline(dir, (b) => { b.registries.typeUseWaivers -= 1; });
  const red = check(dir);
  assert.ok(hasRule(red, 'h') && mentions(red, 'typeUseWaivers'), '第七张准许清单也要进棘轮：\n    ' + show(red));
});

test('★规则 m 不许对「整份文件已声明不进四面账」的文件空喊（unclaimedFaces 的语义）', () => {
  // 面外整份登记过的文件（models/store.ts 那一批）本来就不进四面账，规则 m 不该再要一遍交代——
  // 否则同一件事要登记两处，例外表白白变长。
  const dir = greenFixture();
  const m0 = loadManifest(dir);
  const target = m0.unclaimedFaces[0].file;
  append(dir, target,
    "\nexport const probeUnclaimed = (ev: { type?: string }): boolean => ['memory'].some((v) => v === ev.type);\n");
  const r = check(dir);
  assert.ok(!hasRule(r, 'm'), target + ' 已整份登记过，不该再被 [m] 要一次交代：\n    ' + show(r));
});

test('★差集检查：上一轮当作「不该认出来」的那条模板串，本轮是一次真消费', () => {
  // 上一轮 eventDetectionAntiCanaries 里有一条带字面文本的模板串比较，断言的是「判据不许认出它」
  // ——那是**旧**行为。本轮传播兜底改严之后它是一次真消费，那条 antiCanary 留着就成了一根
  // 逼判据放宽的反向棘轮，所以挪成语料 e1（期望值是拼好的整串）。这条把「挪对了」钉住。
  const dir = greenFixture();
  const red = mProbe(dir,
    'export const probeConcat = (ev: { type?: string }): boolean => `evt:${ev.type}` === \'evt:memory\';\n');
  assert.ok(hasRule(red, 'g') && mentions(red, 'evt:memory'),
    '拼接后的比较是一次真消费，抠出来的是整串 evt:memory：\n    ' + show(red));
});

test('★必备 id 里 e 组少一条也要点名（不是只有整份掉包才红）', () => {
  const dir = greenFixture();
  editManifest(dir, (m) => { m.eventDetectionCanaries = m.eventDetectionCanaries.filter((c) => c.id !== 'e6-object-field'); });
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, 'e6-object-field'), '少哪条报哪条：\n    ' + show(red));
});

test('★方法名撞字段名不算一次 type 读：res.type(…) / page.keyboard.type(…) 不许被算成事件消费', () => {
  // 污点源是「读一个 type 字段」，不是「调一个叫 type 的方法」。本仓 server/bootstrap.ts:1320/1330
  // 与 browser/manager.ts:967 就是后者；认错了会凭空多出两处「未交代」，逼人登记不存在的事。
  const dir = greenFixture();
  const r = mProbe(dir,
    'type Res = { status: (n: number) => Res; type: (s: string) => Res; send: (s: string) => void };\n'
    + "export const probeMethod = (res: Res): void => { res.status(404).type('text/plain').send('x'); };\n");
  assert.deepEqual(r.violations, [], '调一个叫 type 的方法不是一次事件消费：\n    ' + show(r));
});

// ——— 变异表逼出来的几条（本轮把判据逐个分支关掉跑一遍，仍绿的地方补用例补到红）———

test('★规则 m 例外表：同一份文件两处未交代、只登记一处 → 另一处照样红', () => {
  // 变异「例外表按文件整份放行（不看 via/expr）」曾经整套仍绿——例外表按文件放行等于一处登记
  // 把这份文件里所有认不出的用法一起豁免了。这条把粒度钉在 (文件, via, expr) 上。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__m_probe.ts',
    "const hitA = (t: string): boolean => t === 'memory';\n"
    + "const hitB = (t: string): boolean => t === 'schedule';\n"
    + 'export const p1 = (ev: { type?: string }): boolean => hitA(String(ev.type));\n'
    + 'export const p2 = (ev: { type?: string }): boolean => hitB(String(ev.type));\n');
  editManifest(dir, (m) => {
    m.typeUseWaivers.push({
      file: 'apps/backend/src/chat/__m_probe.ts', via: '传给 hitA()', expr: 'String(ev.type)',
      reason: '用例夹具：只登记其中一处',
    });
  });
  editBaseline(dir, (b) => { b.registries.typeUseWaivers += 1; });
  const red = check(dir);
  assert.ok(hasRule(red, 'm') && mentions(red, 'hitB'), '没登记的那一处必须照样红：\n    ' + show(red));
});

test('★规则 m 例外表：同一份文件里两处**逐字相同**的用法，一条登记只盖一处（count 说了算）', () => {
  // 这张表的键是 (文件, via, expr)，**没有行号**（钉行号会随无关改动天天误报）。
  // 代价是「再抄一份一模一样的写法就白拿一次放行」——第六轮返工实测撞上三对（本仓 image-routes.ts
  // 与 studio/routes.ts），于是补了 count：写几就只准几处，多一处红、写大了也红。
  const dir = greenFixture();
  const twice = "const hit = (t: string): boolean => t === 'memory';\n"
    + 'export const pA = (ev: { type?: string }): boolean => hit(String(ev.type));\n'
    + 'export const pB = (ev: { type?: string }): boolean => hit(String(ev.type));\n';
  const red = mProbe(dir, twice);
  assert.ok(hasRule(red, 'm'), '先确认这两处确实红了：\n    ' + show(red));
  editManifest(dir, (m) => {
    m.typeUseWaivers.push({
      file: 'apps/backend/src/chat/__m_probe.ts', via: '传给 hit()', expr: 'String(ev.type)',
      reason: '用例夹具：验「一条登记只盖一处」',
    });
  });
  editBaseline(dir, (b) => { b.registries.typeUseWaivers += 1; });
  const still = check(dir);
  assert.ok(hasRule(still, 'm') && mentions(still, '今天有 2 处'),
    '只登记一处时，第二处必须照样红（不然逐字抄一遍就能白拿放行）：\n    ' + show(still));

  editManifest(dir, (m) => { m.typeUseWaivers[m.typeUseWaivers.length - 1].count = 2; });
  const green = check(dir);
  assert.deepEqual(green.violations, [], 'count 写成实际处数才准绿：\n    ' + show(green));

  editManifest(dir, (m) => { m.typeUseWaivers[m.typeUseWaivers.length - 1].count = 3; });
  const tooMany = check(dir);
  assert.ok(hasRule(tooMany, 'm') && mentions(tooMany, '只准了 3 处'),
    'count 写大＝提前批准「以后随便加」，也得红：\n    ' + show(tooMany));

  editManifest(dir, (m) => { m.typeUseWaivers[m.typeUseWaivers.length - 1].count = 0; });
  assert.ok(hasRule(check(dir), 'd'), 'count 不是 ≥1 的整数时当场红');
});

test('★整段字符串字面量里的事件写法不算一次消费（过严会逼出没意义的登记）', () => {
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__str_probe.ts',
    'export const doc = "上游那版写的是 ev.type === \'__strnoise__\'，本仓没接过";\n');
  const r = check(dir);
  assert.deepEqual(r.violations, [], '整段字符串里的那句不是一次消费：\n    ' + show(r));
});

test('★同一行既有真代码又有注释里的同一个名字 → 仍按真代码算（要登记）', () => {
  // 变异「同一行同名命中的 code 取最后一处而不是取或」曾经整套仍绿：那样写的话，
  // 在真调用后面补一句同名注释就能把这处命中降级成「不是真代码」，规则 g 与规则 a 一起失灵。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__mix_probe.ts',
    "export const pmix = (ev: { type?: string }): boolean => ev.type === '__mix__'; // ev.type === '__mix__'\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__mix__'), '真代码那一处不该被同行的注释盖掉：\n    ' + show(red));
});

test('★Object.is 的接收者必须叫 Object：自家的 is() 抠不出事件名，走规则 m 要交代', () => {
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__m_probe.ts',
    'const Checker = { is: (a: unknown, b: unknown): boolean => a === b };\n'
    + "export const pis = (ev: { type?: string }): boolean => Checker.is(ev.type, 'memory');\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'm') && mentions(red, '传给 is()'),
    '随便一个 is() 不是身份比较，抠不出名字就要个交代：\n    ' + show(red));
});

test('★typeof 守卫不许被算成一条名叫「string」的事件（旧行级正则会，AST 不会）', () => {
  // 本轮踩到的过严：`typeof ev.type === 'string'` 被旧行级正则匹成「一条名叫 string 的事件」，
  // 面内文件写一句 typeof 守卫就被规则 g 逼着登记一条根本不存在的事件。
  // 发现闸这边按 AST 的账把它减掉（规则 k 早就把它当已知差异减掉了，这是同一处口径的两个说法）。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__typeof_probe.ts',
    "export const pto = (ev: { type?: unknown }): boolean => typeof ev.type === 'string';\n");
  const r = check(dir);
  assert.deepEqual(r.violations, [], 'typeof 守卫不是一次事件消费：\n    ' + show(r));
});

test('★带括号 / as 包一层的比较：算一次消费，且不许同时被规则 m 再要一次交代', () => {
  // 本轮踩到的过严：汇点那边只把 unwrap 之后的里层记成「已交代」，而带污点的**极大**表达式
  // 是外面那对括号——于是同一处既算了一次事件消费、又被规则 m 判成「没交代」。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__paren_probe.ts',
    "export const ppa = (ev: { type?: string }): boolean => (ev.type) === '__parenevt__';\n");
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__parenevt__'), '括号包一层照样是一次消费：\n    ' + show(red));
  assert.ok(!hasRule(red, 'm'), '同一处不许既算消费又被要一次交代：\n    ' + show(red));
});

/**
 * ——— 2026-09-09 第 9 轮返工补的用例：**同族清单**，一族一条钉着 ———
 * 前几轮的病是「修实例、没修类」：补一条判据接住复核指名的那个写法，同一类里只差一个 token 的
 * 孪生形状全没过尺子。本轮把三族的入口逐个真造样本跑了一遍（结果与代价写在 scripts/three-face.mjs
 * 头注「第 9 轮」那一节，样本逐条落在 eventDetectionCanaries 的 h1–h26）。
 * 这里挑每族**最能代表那条修法**的一条钉成行为断言——语料自检管「判据认不认得出」，
 * 这几条管「整道闸端到端红不红」。
 */
test('★族①：把函数存进数组再取回来调用（`const arr=[mk]; arr[0]().t`）——当场红并点名', () => {
  // 第 9 轮开工那版（提交 a554b9e1）实测：整道闸零违例。对照组是第六轮补的对象字段那一支
  // （`const api = { m: mk }`），只差一个 token 却当场红——这就是「修实例没修类」的现场。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__fnarr_probe.ts',
    'export function pfa(ev: { type?: string }): boolean {\n'
    + '  const mk = () => ({ t: ev.type });\n'
    + '  const arr = [mk];\n'
    + "  return arr[0]().t === '__fnarr__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__fnarr__'),
    '函数存进数组再取回来调，事件名照样要抠得出来：\n    ' + show(red));
});

test('★族①：对象字面量里的**方法**返回容器（`{ m() { return {t: ev.type}; } }`）——当场红并点名', () => {
  // 这一条同时钉着 returnedContainerKeys 的「不下钻进嵌套函数」清单：从前只列了三种函数 + 两种类，
  // 漏了 MethodDeclaration / GetAccessor / SetAccessor / Constructor，里层方法的 return 被算成外层
  // 函数自己的 return，收据发出去了、账却记在外层——既漏报这一条，又凭空造一次误红（见下一条）。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__objm_probe.ts',
    'export function pom(ev: { type?: string }): boolean {\n'
    + '  const api = { m() { return { t: ev.type }; } };\n'
    + "  return api.m().t === '__objm__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__objm__'),
    '对象字面量里的方法返回容器，取回来那一下要认得回来：\n    ' + show(red));
});

test('★族①·反向：里层方法的 return 不许扣到外层函数头上（凭空造一次事件消费＝误红）', () => {
  // returnedContainerKeys 的头注自己写着「跟错了会把污点乱扣一通」——第 9 轮之前它警告的病
  // 正好发生在它自己身上：outer 明明返回 boolean，却被记成「返回一个装着 t 的容器」，
  // 于是 `(outer(ev) as any).t === '…'` 被抠出一个事件名。这里断言那个名字**不许**出现。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__misattr_probe.ts',
    'export function pouter(ev: { type?: string }): boolean {\n'
    + '  const api = { m() { return { t: ev.type }; } };\n'
    + '  return Object.keys(api.m()).length > 0;\n'
    + '}\n'
    + 'export function preader(ev: { type?: string }): boolean {\n'
    + "  return (pouter(ev) as any).t === '__misattr__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(!mentions(red, '__misattr__'),
    'pouter 返回的是 boolean，不许被记成「返回一个装着 t 的容器」：\n    ' + show(red));
});

test('★族②：`&&` 产出的容器（`cond && { t: ev.type }`）——当场红并点名', () => {
  // 第 9 轮开工那版实测零违例，只把 `&&` 换成 `||` 就当场点名。病根是同一件事抄了三份：
  // containerOf 手写 `|| ?? ,`，classifyContainerUse 见到任何二元式都放行给「结果那一层」，
  // 而结果那一层根本不装着。现在三处共用 CONTAINER_CARRY_OPS 一份真源。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__and_probe.ts',
    'export function pand(ev: { type?: string }, cond: unknown): boolean {\n'
    + '  const c = cond && { t: ev.type };\n'
    + "  return (c as { t?: string }).t === '__andevt__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__andevt__'),
    '`&&` 挑出来的那一支照样装着事件名：\n    ' + show(red));
});

test('★族③：`this[\'bag\'] = 容器` 的下标写法要进类账（类外取同一个字段接得回来）', () => {
  // 第六轮把 pathText 的静态下标归一了（写下标读点号那半），紧跟的 noteClassContainer 却只认点号
  // ——同一处修法的孪生形状，第 9 轮开工那版实测零违例。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__thisidx_probe.ts',
    'class CTI { bag: unknown; constructor(ev: { type?: string }) { this[\'bag\'] = { t: ev.type }; } }\n'
    + 'export function pti(ev: { type?: string }): boolean {\n'
    + '  const c = new CTI(ev);\n'
    + "  return (c.bag as { t?: string }).t === '__thisidx__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__thisidx__'),
    '写下标与写点号是同一件事，类账两种写法都要认：\n    ' + show(red));
});

test('★族③：`arr[arr.length] = 容器` 的动态下标——基座整个按 ANY 键记，读回来接得上', () => {
  // 两本路径账的键是路径原文：写 `arr[arr.length]`、读 `arr[0]` 对不上＝收据发了、账取不回来。
  // 第 9 轮开工那版实测零违例。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__dynidx_probe.ts',
    'export function pdi(ev: { type?: string }): boolean {\n'
    + '  const arr: { t?: string }[] = [];\n'
    + '  arr[arr.length] = { t: ev.type };\n'
    + "  return arr[0].t === '__dynidx__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__dynidx__'),
    '折不出静态键的下标要把基座整个记成容器：\n    ' + show(red));
});

test('★族③：容器落到一个 setter 上要多跟一跳（形参 → setter 体里的那本账）', () => {
  // `class C { set o(v) { this.bag = v } }` + `c.o = 容器`：只按 `c.o` 记，读回来写 `c.bag` 就接不上。
  // 本轮先试过「有 setter 就别记账、让它落到规则 m」——那样会**丢能力**（见下一条用例），已撤。
  // 终局是两条一起记：`c.o` 那条照旧，另把 setter 的形参也认作收下了这份东西。
  // 本仓 setter 用量 0 处，所以这一跳的代价实测为零。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__setter_probe.ts',
    'class CST { bag: unknown; set o(v: unknown) { this.bag = v; } }\n'
    + 'export function pst(ev: { type?: string }): boolean {\n'
    + '  const c = new CST();\n'
    + '  c.o = { t: ev.type };\n'
    + "  return (c.bag as { t?: string }).t === '__setterevt__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__setterevt__'),
    'setter 体里落到哪本账上，就要从哪本账读得回来：\n    ' + show(red));
});

test('★族③·另一半：补 setter 那一跳不许把原来那条路跟丢（铁律 0：能力只增不减）', () => {
  // `c.o = ev.type` 之后**读同一个 `c.o`**（getter/setter 成对的常见写法）在开工那版就是当场红的。
  // 本轮一度写成「有 setter 就不记账、落到规则 m」，这条形状当场从红掉回零违例——那是用「拒绝」
  // 替代「本来能完成的活」。改成两条一起记之后它照旧红。这条用例就是那次真踩的看守。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__setread_probe.ts',
    'class CSR { bag: unknown; set o(v: unknown) { this.bag = v; } get o(): unknown { return this.bag; } }\n'
    + 'export function psr(ev: { type?: string }): boolean {\n'
    + '  const c = new CSR();\n'
    + '  c.o = ev.type;\n'
    + "  return c.o === '__setreadevt__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__setreadevt__'),
    '写 `c.o` 读 `c.o` 这条路本来就红，不许因为补 setter 那一跳把它跟丢：\n    ' + show(red));
});

test('★族①·过严那一半：落在对象字面量键上的 getter / 方法不许被要第二次交代', () => {
  // 收据这件事有两个方向的坏法：不发（漏报）与**发空头**（记进一本谁也读不回来的账）。
  // 第 9 轮把对象字面量的 getter / 方法改成「按这个字段名记进那个字面量的键」之后，
  // 里层那个 return 是真有账的——这时若忘了补收据，同一处会既抠出事件名、又被规则 m 再要一次交代。
  // 变异实测：把 walk 里那一支补收据的调用关掉，这两处当场多出一条
  // 「容器当返回值流出这个函数」——本用例就是那条变异的唯一看守。
  const dir = greenFixture();
  put(dir, 'apps/backend/src/chat/__objacc_probe.ts',
    'export function pget(ev: { type?: string }): boolean {\n'
    + '  const api = { get o() { return { t: ev.type }; } };\n'
    + "  return api.o.t === '__objget__';\n"
    + '}\n'
    + 'export function pmeth(ev: { type?: string }): boolean {\n'
    + '  const api = { m() { return { t: ev.type }; } };\n'
    + "  return api.m().t === '__objmeth__';\n"
    + '}\n');
  const red = check(dir);
  assert.ok(hasRule(red, 'g') && mentions(red, '__objget__') && mentions(red, '__objmeth__'),
    '两处都要抠得出事件名：\n    ' + show(red));
  assert.ok(!red.violations.some((v) => v.startsWith('[m]') && v.includes('__objacc_probe')),
    '已经落在账上的容器不许再被要一次交代（过严会逼出没意义的登记）：\n    ' + show(red));
});
