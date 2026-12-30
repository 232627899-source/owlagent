/**
 * P4（2026-09-07）· 健康域注册表（scripts/health-domains.mjs）的纯函数断言。
 *
 * 这张表是本卡的「默认拒绝」底座：六域的判据各是一个 **全函数**，
 * 任何入参都得落到 pass / soft / hard / unverified 之一，且**没见过的形状一律 unverified、绝不落 pass**。
 * 下面几条就是照这个性质写的——不是把已知会出错的情形一条条列出来，而是拿一堆乱七八糟的入参
 * （undefined / null / NaN / 空对象 / 没见过的档位名 / 缺字段）**穷举过一遍**。
 *
 * 2026-09-08 第 3 轮返工：那句「任何一个落到 pass 都当场红」上一轮是**假的**——
 * 循环体只断言 `VERDICTS.includes(v)`，而 pass 就在 VERDICTS 里。复核实测三条注入
 * （disk 对 {tier:'ok'} 判 pass / autostart 对 {registered:1} 判 pass / probe 对 {status:{}} 判 pass）
 * 全部 44/44 全绿。现在循环里逐条 `assert.notEqual(v, 'pass')`——JUNK 表里每一条按定义都不该绿。
 *
 * 另外一条是**对表**：这份 .mjs 里的磁盘档位兜底与 apps/backend/src/core/disk-monitor.ts 的 diskTier
 * 必须在同一批取样点上给出同一个答案。两份实现是被迫的（启动链脚本要能跑在还没构建的仓库上），
 * 但「漂了没人知道」不是被迫的——这条用例就是那颗钉子。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDiskSample, diskTier, diskThresholds, type DiskThresholds } from '../../src/core/disk-monitor.js';

const MOD = new URL('../../../../scripts/health-domains.mjs', import.meta.url).href;

type Verdict = 'pass' | 'soft' | 'hard' | 'unverified';
type SoftKind = 'config' | 'signal' | 'noise' | 'unverified';
interface Reg {
  VERDICTS: readonly string[];
  SOFT_KINDS: readonly string[];
  STRICT_SOFT_KINDS: readonly string[];
  DISK_ENV_KEYS: readonly string[];
  HEALTH_DOMAINS: {
    id: string; checkKey: string | null; segment: string; label: string; source: string; why: string;
    classify: (f: unknown) => string; softKind?: (f: unknown) => string;
    // 2026-09-09 收官轮：每一行印出来的字都由注册表这三支现拼（startup-check.mjs 里不再有人话字面量）
    //   返回值声明成 unknown 而不是 string：注册表是无类型的 .mjs，「一定返回字符串」是假设不是事实，
    //   而下面那条用例的全部意义就是「返回了垃圾时产品也得兜住」——写成 string 就只能靠类型抑制点喂样本了。
    reading?: (f: unknown) => unknown; assertLabel?: (f: unknown) => unknown; assertDetail?: (f: unknown) => unknown;
  }[];
  CHECK_META_KEYS: { key: string; why: string }[];
  HEALTH_RESPONSE_KEYS: { key: string; why: string }[];
  DOMAIN_ENTRY_KEYS: readonly string[];
  REGISTRY_KEYS: readonly string[];
  REGISTRY_OPTIONAL_KEYS: readonly string[];
  SOFT_ENTRY_KEYS: readonly string[];
  HARD_ENTRY_KEYS: readonly string[];
  LINE_ENTRY_KEYS: readonly string[];
  // required / optional 刻意收成 unknown：这条闸的一半射程就是「入参本身乱七八糟时也不许放行」，
  // 用例要能直接把 null / 字符串喂进去，不该为此写 `as unknown as string[]`（那是拿类型抑制点换用例）。
  auditEntryKeys: (entries: unknown, required: unknown, optional?: unknown) => { unknown: string[]; missing: string[] };
  auditResponseKeys: (keys: string[]) => { unknown: string[]; missing: string[] };
  classifyDomain: (id: string, fact: unknown) => Verdict;
  classifyAll: (facts: unknown) => Record<string, Verdict>;
  softKindOf: (id: string, fact: unknown, verdict: string) => SoftKind | null;
  strictWorthy: (kind: string) => boolean;
  auditCheckKeys: (keys: unknown) => { unknown: string[]; missing: string[] };
  auditPanelIds: (ids: unknown) => { unknown: string[]; missing: string[] };
  auditJudgement: (j: unknown) => { unknown: string[]; missing: string[] };
  // 三个入参都刻意收成 unknown：这道闸的一半射程就是「入参本身乱七八糟时也不许放行」，
  // 用例要能直接把 null / 字符串 / 少一个域的清单喂进去（同 auditEntryKeys 的口径）。
  auditLineShapes: (lines: unknown, verdicts: unknown, opts?: unknown) => { bad: string[] };
  LINE_MARKS: readonly string[];
  SUMMARY_LINE_FORMS: readonly { kind: string; re: RegExp; why: string }[];
  SUMMARY_COUNT_KEYS: readonly string[];
  LINE_TRUTH_KEYS: readonly string[];
  LINE_PREFIX: string;
  // 收官轮新增：期望值真源 + 注册表文案的三个取词器 + 伪造护栏的唯一判据
  expectedReport: (truth: unknown) => {
    lines: { id: string | null; text: string }[];
    verdicts: Record<string, string>;
    soft: { id: string; kind: string; text: string }[];
    hard: { id: string; text: string }[];
    counts: Record<string, number>;
    strayIds: string[];
  };
  domainReading: (id: string, fact: unknown) => string;
  chainAssertLabel: (id: string, fact: unknown) => string;
  chainAssertDetail: (id: string, fact: unknown) => string;
  wouldRedden: (id: string, fact: unknown, strict: unknown) => boolean;
  chainMismatch: (boolValue: unknown, verdict: string) => string | null;
  diskThresholdsFromEnv: (env?: NodeJS.ProcessEnv) => DiskThresholds;
  diskTierOf: (free: unknown, total: unknown, th?: DiskThresholds) => string | null;
  lockVerdict: (prev: unknown, now: number, alive: boolean, selfPid: number) => { take: boolean; why: string };
}
const load = async (): Promise<Reg> => (await import(MOD)) as Reg;

/** 一堆「没见过的形状」：判据要么认得出、要么如实说未验，绝不能拿它们当健康。 */
const JUNK: unknown[] = [
  undefined, null, 0, 1, -1, NaN, Infinity, '', 'pass', 'ok', true, false, [], [1, 2], {},
  { tier: 'brand-new-tier' }, { tier: 'ok' }, { tier: NaN }, { known: 'yes' }, { known: 1 },
  { registered: 'true' }, { registered: 1 }, { present: 1 }, { ageMs: '10' }, { ageMs: NaN },
  { status: '200' }, { status: {} }, { readable: 'yes' }, { enabled: 'on' },
  { readable: true }, { present: true }, { known: true }, { known: true, tier: undefined },
  // ★ 第 4 轮变异实测：把 isObj 的 `!Array.isArray(v)` 那一支去掉，三份门禁 61/61 全绿——
  //   因为 JUNK 里的 [] 与 [1,2] 身上没有任何域字段，走到后面照样落 unverified，分辨不了。
  //   数组**是可以挂属性的**（JSON.parse 造不出，但内部拼装的读数很容易变成这种形状），
  //   这一条同时带上六个域的「合格读数」字段：isObj 那一支一旦松掉，它会一路判出 pass。
  Object.assign([], {
    registered: true, supported: true, present: true, alive: true, takeover: false,
    ageMs: 1_000, status: 200, readable: true, enabled: true, overdue: false, lastError: '',
    known: true, tier: 'ok',
  }),
];

test('P4 注册表·全函数性质：任何入参都落四值之一，且「没见过的形状」一律 unverified，绝不落 pass', async () => {
  const reg = await load();
  assert.equal(reg.HEALTH_DOMAINS.length, 6, '当前登记 6 个域（新增读数时这条会红，逼着一起改判据与门禁）');
  let checked = 0;
  for (const d of reg.HEALTH_DOMAINS) {
    for (const f of JUNK) {
      const v = reg.classifyDomain(d.id, f);
      assert.ok(reg.VERDICTS.includes(v), `${d.id} 对入参 ${JSON.stringify(f) ?? String(f)} 返回了 ${String(v)}——必须是四值之一`);
      // ★ 这一行才是这条用例的分辨力所在：JUNK 表里没有一条是「合格读数」，
      //   任何一条落到 pass 都是拿绿色冒充未验。上一轮少了它，三条真注入全绿。
      assert.notEqual(v, 'pass', `${d.id} 对入参 ${JSON.stringify(f) ?? String(f)} 判了 pass——JUNK 表里没有一条该绿`);
      checked += 1;
    }
  }
  assert.equal(checked, reg.HEALTH_DOMAINS.length * JUNK.length, '穷举组数对不上——JUNK 表或注册表被人动过');
  assert.ok(checked >= 180, `穷举组数太少（${checked}），这条用例的射程被缩掉了`);
  // 逐条点名那些**最容易被写成 pass** 的：档位名没见过 / 只给了 known 没给档位 / 字段类型不对
  assert.equal(reg.classifyDomain('disk', { known: true, tier: 'brand-new-tier' }), 'unverified', '没见过的档位名绝不许当健康');
  assert.equal(reg.classifyDomain('disk', { known: true }), 'unverified');
  assert.equal(reg.classifyDomain('disk', { known: 'yes', tier: 'ok' }), 'unverified', 'known 不是真布尔真值＝没采到');
  assert.equal(reg.classifyDomain('backup', { readable: true }), 'unverified', '读得到却什么都没算出来＝未验');
  assert.equal(reg.classifyDomain('heartbeat', { present: true, ageMs: '10' }), 'unverified', '心跳读数不是数字＝未验');
  assert.equal(reg.classifyDomain('probe', { status: '200' }), 'unverified', '状态码是字符串＝没照约定采到');
  assert.equal(reg.classifyDomain('autostart', { registered: 'true' }), 'unverified');
  // 域名不认识也绝不放行（不认识 ≠ 健康）
  assert.equal(reg.classifyDomain('从来没有过的域', { known: true, tier: 'ok' }), 'unverified');
});

test('P4 注册表·classify 抛异常时落 unverified（判据自己坏了就是没验到，绝不因为异常变绿）', async () => {
  const reg = await load();
  const d = reg.HEALTH_DOMAINS.find((x) => x.id === 'disk')!;
  const saved = d.classify;
  try {
    d.classify = () => { throw new Error('判据炸了'); };
    assert.equal(reg.classifyDomain('disk', { known: true, tier: 'ok' }), 'unverified');
  } finally {
    d.classify = saved;
  }
  assert.equal(reg.classifyDomain('disk', { known: true, tier: 'ok' }), 'pass', '还原之后要能正常判——证明上一条不是恒 unverified');
});

/**
 * 四值收口 settle()（2026-09-08 第 3 轮返工补的用例）。
 * 上一轮 settle 是零覆盖的：把它改成恒等函数（`const settle = (v) => v`）→ 三份门禁 44/44 全绿，
 * 因为六个 classify 自己从来不返回四值以外的东西，这条兜底永远走不到。
 * 而它兜的正是「改坏了 / 忘了 return」——那种时候返回的是 undefined 或别的字符串，
 * 不收口就会被面板当成一个**没人认识的颜色**照单全收。
 */
test('P4 注册表·四值收口 settle：classify 返回四值之外的东西一律折成 unverified，绝不原样透出去', async () => {
  const reg = await load();
  const d = reg.HEALTH_DOMAINS.find((x) => x.id === 'disk')!;
  const saved = d.classify;
  try {
    for (const bogus of ['green', 'PASS', 'ok', '', 'unknown', undefined, null, 0, 1, true, {}, []] as unknown[]) {
      d.classify = () => bogus as string;
      const v = reg.classifyDomain('disk', { known: true, tier: 'ok' });
      assert.equal(v, 'unverified', `classify 返回 ${JSON.stringify(bogus) ?? String(bogus)} 时应收成 unverified，实测 ${String(v)}`);
    }
    // 返回的是四值之一时**原样透出**（证明 settle 不是「恒 unverified」那种假收口）
    for (const good of ['pass', 'soft', 'hard', 'unverified']) {
      d.classify = () => good;
      assert.equal(reg.classifyDomain('disk', { known: true, tier: 'ok' }), good);
    }
  } finally {
    d.classify = saved;
  }
  assert.equal(reg.classifyDomain('disk', { known: true, tier: 'ok' }), 'pass', '还原之后要能正常判');
});

test('P4 注册表·六域判定表（每档都给出一个真样本，改坏当场变色）', async () => {
  const reg = await load();
  const cases: [string, unknown, Verdict][] = [
    ['autostart', { registered: true, supported: true }, 'pass'],
    ['autostart', { registered: false, supported: true }, 'unverified'],
    ['autostart', { registered: false, supported: false }, 'unverified'],
    ['supervisor', { present: true, alive: true, takeover: false }, 'pass'],
    ['supervisor', { present: true, alive: true, takeover: true }, 'hard'],
    ['supervisor', { present: false }, 'unverified'],
    // ★ 第 4 轮变异实测：把 `f.takeover === false && f.alive === true` 的 `&& f.alive === true` 去掉 → 61/61 全绿。
    //   这条就是那半的现场：不该接管、但 pid 已经不在了＝两条读数打架，只能说「没验到」，绝不判过。
    ['supervisor', { present: true, alive: false, takeover: false }, 'unverified'],
    ['supervisor', { present: true, takeover: false }, 'unverified'],
    ['heartbeat', { present: true, ageMs: 9_000, takeover: false }, 'pass'],
    ['heartbeat', { present: true, ageMs: 61_000, takeover: false }, 'hard'],
    // 2026-09-08 返工：心跳这一行**只按 ageMs 判**。takeover 是 supervisor 那一行的事，
    // 掺进来就会印出「hard · 0s 前」（判定跟读数打架）。同一份事实，只翻 takeover 判定不许变色。
    ['heartbeat', { present: true, ageMs: 9_000, takeover: true }, 'pass'],
    ['heartbeat', { present: true, ageMs: 0, takeover: true }, 'pass'],
    ['heartbeat', { present: true, ageMs: 61_000, takeover: true }, 'hard'],
    ['heartbeat', { present: true, ageMs: 9_000 }, 'pass'], // 压根没给 takeover 也照判（它不参与）
    ['heartbeat', { present: true, ageMs: -1, takeover: false }, 'unverified'],
    // ★ 第 4 轮变异实测：把 heartbeat 的 `if (f.present !== true) return 'unverified'` 关成 `if (false)` → 61/61 全绿。
    //   这条是那一支的现场：**锁不在、却带着一个漂亮的心跳数字**（内部拼装出错就是这形状），
    //   没有那一支就会判成 pass ——拿绿色冒充「压根没有锁」。
    ['heartbeat', { present: false, ageMs: 1_000 }, 'unverified'],
    ['heartbeat', { ageMs: 1_000 }, 'unverified'],
    // 而 supervisor 那一行照旧只按「持锁者在不在」判：同一把锁的两条读数各报各的事实
    ['supervisor', { present: true, alive: true, takeover: true }, 'hard'],
    ['probe', { status: 200 }, 'pass'],
    ['probe', { status: 500 }, 'hard'],
    ['probe', { status: 0 }, 'hard'],
    ['probe', { status: null }, 'unverified'],
    ['backup', { readable: true, enabled: true, overdue: false, lastError: '' }, 'pass'],
    ['backup', { readable: true, enabled: true, overdue: true, lastError: '' }, 'soft'],
    ['backup', { readable: true, enabled: false, overdue: false, lastError: '' }, 'soft'],
    ['backup', { readable: true, enabled: true, overdue: false, lastError: '写盘失败', packFailed: true }, 'hard'],
    ['backup', { readable: true, enabled: true, overdue: false, lastError: '仓库快照未完成（数据包正常）', packFailed: false }, 'soft'],
    ['backup', { readable: false }, 'unverified'],
    // ★ 必修 4-3（第 4 轮）：「读得出、但开关不是真布尔」这一档上一轮 JUNK 表里一条都没有——
    //   把 `if (f.enabled !== true && f.enabled !== false) return 'unverified'` 关成 `if (false)`，
    //   三份门禁 59/59 全绿。这两条就是那条分支的现场（enabled 读不出来 ⇒ 没验到，绝不当成「关着」去落软报）。
    ['backup', { readable: true, enabled: 'on', overdue: false }, 'unverified'],
    // ★ 第 4 轮变异实测：把 `if (f.overdue === false) return 'pass'` 改成 `if (true)` → 61/61 全绿。
    //   这条是那一支的现场：开着、没报错、**却压根没算出超期没超期** ⇒ 只能说没验到，绝不判过。
    ['backup', { readable: true, enabled: true, lastError: '' }, 'unverified'],
    ['backup', { readable: true, enabled: true, overdue: 'no', lastError: '' }, 'unverified'],
    ['backup', { readable: true, enabled: 1, overdue: false }, 'unverified'],
    // 反向：同一组事实，只把 enabled 换成真布尔 ⇒ 立刻判得出来（证明上面两条不是「这条路永远未验」）
    ['backup', { readable: true, enabled: true, overdue: false }, 'pass'],
    ['backup', { readable: true, enabled: false, overdue: false }, 'soft'],
    ['disk', { known: true, tier: 'ok' }, 'pass'],
    ['disk', { known: true, tier: 'tight' }, 'soft'],
    ['disk', { known: true, tier: 'low' }, 'soft'],
    ['disk', { known: true, tier: 'critical' }, 'hard'],
    ['disk', { known: false, tier: null }, 'unverified'],
  ];
  for (const [id, fact, want] of cases) {
    assert.equal(reg.classifyDomain(id, fact), want, `${id} · ${JSON.stringify(fact)} 应判 ${want}`);
  }
  // classifyAll：一次判全部，没给事实的域一律 unverified（缺读数绝不当健康）
  const all = reg.classifyAll({ disk: { known: true, tier: 'ok' }, probe: { status: 500 } });
  assert.deepEqual(Object.keys(all).sort(), ['autostart', 'backup', 'disk', 'heartbeat', 'probe', 'supervisor']);
  assert.equal(all.disk, 'pass');
  assert.equal(all.probe, 'hard');
  assert.equal(all.backup, 'unverified', '压根没给事实的域必须落未验');
  assert.equal(reg.classifyAll(undefined).disk, 'unverified', '连 facts 都没有时同样落未验');

  // 备份那条硬红的判据是**事实**（这一轮有没有落成包），不是错误文案的措辞：
  //   同一句错误文案，packFailed 一翻，判定就得跟着翻。
  const err = '写盘失败';
  assert.equal(reg.classifyDomain('backup', { readable: true, enabled: true, overdue: false, lastError: err, packFailed: true }), 'hard');
  assert.equal(reg.classifyDomain('backup', { readable: true, enabled: true, overdue: false, lastError: err, packFailed: false }), 'soft');
});

test('P4 注册表·磁盘档位兜底与后端 disk-monitor 对表（两份实现不许漂）', async () => {
  const reg = await load();
  const th = diskThresholds({}); // 默认门槛：crit 2GB / low 10GB / ratio 5% / cap 20GB
  const mine = reg.diskThresholdsFromEnv({});
  assert.deepEqual({ ...mine }, { ...th }, '门槛的默认值必须逐字段相同（变量名也取自 disk-monitor）');

  const GB = 1e9;
  const points: [number, number][] = [
    [0, 100 * GB], [1 * GB, 100 * GB], [2 * GB, 100 * GB], [2 * GB + 1, 100 * GB],
    [5 * GB, 100 * GB], [10 * GB, 100 * GB], [10 * GB + 1, 100 * GB],
    [15 * GB, 1000 * GB], [19 * GB, 1000 * GB], [21 * GB, 1000 * GB], [43 * GB, 1000 * GB],
    [50 * GB, 100 * GB], [99 * GB, 100 * GB], [30 * GB, 40 * GB], [11 * GB, 12 * GB],
  ];
  for (const [free, total] of points) {
    const back = diskTier(buildDiskSample('/x', 'X', free, total), th);
    const script = reg.diskTierOf(free, total, mine);
    assert.equal(script, back, `取样点 free=${free} total=${total}：脚本侧判 ${String(script)}，后端判 ${back}——两份实现漂了`);
  }
  // 采不到的入参：脚本侧返回 null＝**不知道**（交给 classify 落 unverified）；
  // 后端 diskTier 对 known:false 的样本返回 'ok'（它的口径是「不知道就不吓人」，不进告警）。
  // 两边最终都不报警，但脚本侧要能把「不知道」和「安稳」分开——断言这个差别是**有意的**。
  for (const bad of [[-1, 100 * GB], [10 * GB, 0], [NaN, 100 * GB], [10 * GB, NaN]] as [number, number][]) {
    assert.equal(reg.diskTierOf(bad[0], bad[1], mine), null, `采不到就该返回 null：${JSON.stringify(bad)}`);
    assert.equal(diskTier(buildDiskSample('/x', 'X', bad[0], bad[1]), th), 'ok', '后端侧对「探不到」按 ok 处理（不吓人），这是它的既有口径');
  }
});

/**
 * 磁盘门槛的**四个**环境变量逐个对表（2026-09-08 返工补齐）。
 *
 * 上一轮这里只设了 CRIT_BYTES 与 LOW_BYTES 两个，另外两个（LOW_RATIO / LOW_RATIO_CAP）从没进过样本；
 * 实测把这两个名字**双双改成不存在的名字**，health-domains + startup-check 合计 23/23 全绿——
 * 两边都回落默认、判定完全相同，样本压根分辨不了。真机后果：谁按 OWLAGENT_DISK_LOW_RATIO 调过阈值，
 * 后端与启动链兜底会静默给出两个不同的档位。
 *
 * 现在每个变量都：① 挑一个**能让档位真翻面**的取样点；② 断言脚本侧与后端 diskTier 翻到同一档；
 * ③ 反向自检——把这个变量名改坏，档位必须**退回默认那一档**（证明上面那条断言真依赖这个名字）。
 */
test('P4 注册表·磁盘门槛四个环境变量逐个真读进去（每个都挑能让档位翻面的取样点 + 改名当场退回默认）', async () => {
  const reg = await load();
  const GB = 1e9;
  const dflt = diskThresholds({} as NodeJS.ProcessEnv);
  /** [变量名, 取值, free, total, 默认档, 生效后的档] —— 六列都得对上，少一列就分辨不出来。 */
  const table: [string, string, number, number, string, string][] = [
    ['OWLAGENT_DISK_CRIT_BYTES', String(50 * GB), 40 * GB, 1000 * GB, 'tight', 'critical'],
    ['OWLAGENT_DISK_LOW_BYTES', String(80 * GB), 50 * GB, 100 * GB, 'ok', 'low'],
    ['OWLAGENT_DISK_LOW_RATIO', '0.5', 30 * GB, 100 * GB, 'ok', 'tight'],
    ['OWLAGENT_DISK_LOW_RATIO_CAP', String(50 * GB), 43 * GB, 1000 * GB, 'tight', 'low'],
  ];
  assert.deepEqual([...reg.DISK_ENV_KEYS].sort(), table.map((t) => t[0]).sort(),
    '这张表必须覆盖 DISK_ENV_KEYS 里的每一个变量——少验一个，那个名字漂了就没人知道');
  for (const [key, value, free, total, wantDefault, wantWithEnv] of table) {
    // ① 不设这个变量：两侧都该是「默认那一档」
    assert.equal(reg.diskTierOf(free, total, reg.diskThresholdsFromEnv({} as NodeJS.ProcessEnv)), wantDefault,
      `${key} 的取样点 free=${free} total=${total} 在默认门槛下应是 ${wantDefault}`);
    assert.equal(diskTier(buildDiskSample('/x', 'X', free, total), dflt), wantDefault);
    assert.notEqual(wantDefault, wantWithEnv, `${key} 的取样点必须能让档位真翻面，否则这条断言分辨不了任何东西`);

    // ② 设上正确的变量名：两侧一起翻到 wantWithEnv（门槛真读进去了，且两份实现读的是同一个名字）
    const env = { [key]: value } as NodeJS.ProcessEnv;
    const mine = reg.diskThresholdsFromEnv(env);
    const back = diskThresholds(env);
    assert.deepEqual({ ...mine }, { ...back }, `${key} 生效后，两侧门槛必须逐字段相同`);
    assert.equal(reg.diskTierOf(free, total, mine), wantWithEnv, `${key}=${value} 之后脚本侧应判 ${wantWithEnv}`);
    assert.equal(diskTier(buildDiskSample('/x', 'X', free, total), back), wantWithEnv, `${key}=${value} 之后后端也应判 ${wantWithEnv}`);

    // ③ 反向自检：名字改坏 → 两侧都回落默认档。上面那条绿的原因确实是「这个名字被认了」。
    const typoEnv = { [`${key}_TYPO`]: value } as NodeJS.ProcessEnv;
    assert.equal(reg.diskTierOf(free, total, reg.diskThresholdsFromEnv(typoEnv)), wantDefault,
      `${key} 改名之后脚本侧必须退回默认档 ${wantDefault}（没退回＝这条用例根本没在验这个名字）`);
    assert.equal(diskTier(buildDiskSample('/x', 'X', free, total), diskThresholds(typoEnv)), wantDefault);
  }
  // 四个一起设：合起来仍要两侧逐字段相同（免得某一个只在单独设时才对得上）
  const allEnv = Object.fromEntries(table.map(([k, v]) => [k, v])) as NodeJS.ProcessEnv;
  assert.deepEqual({ ...reg.diskThresholdsFromEnv(allEnv) }, { ...diskThresholds(allEnv) });
});

/**
 * envNum 的两条守卫（2026-09-08 第 4 轮变异实测补的）。
 * 上一轮它们**互相遮住了对方**：`if (raw === undefined || raw === null || String(raw).trim() === '') return dflt`
 * 与 `if (!Number.isFinite(n) || n < 0) return dflt` 各自关成 `if (false)`，三份门禁 61/61 全绿——
 * 因为原有样本只用「正确取值」和「改错名字」，改错名字走的是 undefined 那条，被第二条兜住了。
 * 真机后果：`OWLAGENT_DISK_CRIT_BYTES=` （空值）会让门槛变成 0，1GB 可用的盘从 critical 掉成 low，
 * 面板与启动链就不再报「再写就可能丢东西」。这里挑的取样点每一条都能让档位真翻面。
 */
test('P4 注册表·磁盘门槛的坏取值一律回落默认（空串/空白/非数字/负数/布尔），且与 disk-monitor 同口径', async () => {
  const reg = await load();
  const GB = 1e9;
  const dflt = diskThresholds({} as NodeJS.ProcessEnv);
  // 取样点：可用 1GB / 共 100GB。默认门槛下 crit=2GB ⇒ critical；
  // 一旦 crit 被坏取值算成 0 或 NaN，就会掉成 low——档位真翻面，样本分辨得出来。
  const FREE = 1 * GB;
  const TOTAL = 100 * GB;
  assert.equal(reg.diskTierOf(FREE, TOTAL, reg.diskThresholdsFromEnv({} as NodeJS.ProcessEnv)), 'critical', '默认门槛下这个取样点是 critical');
  for (const bad of ['', '   ', '\t\n', 'abc', '低', '-1', '-5000000000', 'NaN', 'Infinity', '1e', 'true']) {
    const env = { OWLAGENT_DISK_CRIT_BYTES: bad } as NodeJS.ProcessEnv;
    const mine = reg.diskThresholdsFromEnv(env);
    assert.deepEqual({ ...mine }, { ...dflt }, `OWLAGENT_DISK_CRIT_BYTES=${JSON.stringify(bad)} 应整份回落默认门槛`);
    assert.equal(reg.diskTierOf(FREE, TOTAL, mine), 'critical',
      `OWLAGENT_DISK_CRIT_BYTES=${JSON.stringify(bad)} 时档位必须还是 critical（回落失败会掉成 low ＝ 不再报「再写就可能丢东西」）`);
    assert.deepEqual({ ...diskThresholds(env) }, { ...dflt }, `后端 disk-monitor 对同一个坏取值也必须回落默认（两份口径不许漂）`);
  }
  // null / undefined（对象里根本没有这个键）同样回落
  assert.deepEqual({ ...reg.diskThresholdsFromEnv({ OWLAGENT_DISK_CRIT_BYTES: undefined } as NodeJS.ProcessEnv) }, { ...dflt });
  assert.deepEqual({ ...reg.diskThresholdsFromEnv() }, { ...reg.diskThresholdsFromEnv(process.env) },
    '不传 env 时读 process.env（这是它的缺省口径）');
  // 反向自检：**合法**取值照样读得进去（证明上面那些绿不是「这个变量永远不生效」）
  assert.equal(reg.diskThresholdsFromEnv({ OWLAGENT_DISK_CRIT_BYTES: String(50 * GB) } as NodeJS.ProcessEnv).critBytes, 50 * GB);
  assert.equal(reg.diskTierOf(40 * GB, 1000 * GB, reg.diskThresholdsFromEnv({ OWLAGENT_DISK_CRIT_BYTES: String(50 * GB) } as NodeJS.ProcessEnv)), 'critical');
  // 0 是**合法**取值（等于「关掉这条门槛」），不许被当成坏值回落
  assert.equal(reg.diskThresholdsFromEnv({ OWLAGENT_DISK_CRIT_BYTES: '0' } as NodeJS.ProcessEnv).critBytes, 0);
  assert.equal(reg.diskTierOf(FREE, TOTAL, reg.diskThresholdsFromEnv({ OWLAGENT_DISK_CRIT_BYTES: '0' } as NodeJS.ProcessEnv)), 'low',
    'crit 显式设成 0 时这个取样点才该掉成 low——这正是坏取值不许触发的那个结果');
});

/**
 * 软报分级（2026-09-08 返工新增）：STRICT 下**只升该盯的那些**。
 * 病因：`STRICT=1 + FAKE_DISK=unknown` 与 `+ tight` 实测都退 1，而磁盘域的 why 自己写着
 * 「开发机常年紧张，硬红会把门禁弄失信」；把「不知道」当成「坏了」去红，和当成绿一样是错判
 * （disk-monitor.ts 的既有口径就是「探不到按 ok 处理、绝不吓人」）。
 */
test('P4 软报分级：config/signal 在 STRICT 下升红，noise（磁盘 tight）与 unverified 不升', async () => {
  const reg = await load();
  assert.deepEqual([...reg.STRICT_SOFT_KINDS].sort(), ['config', 'signal'], 'STRICT 只升这两档');
  const cases: [string, unknown, Verdict, SoftKind, boolean][] = [
    ['disk', { known: true, tier: 'tight' }, 'soft', 'noise', false],
    ['disk', { known: true, tier: 'low' }, 'soft', 'signal', true],
    ['disk', { known: false, tier: null }, 'unverified', 'unverified', false],
    ['backup', { readable: true, enabled: false, overdue: false, lastError: '' }, 'soft', 'config', true],
    ['backup', { readable: true, enabled: true, overdue: true, lastError: '' }, 'soft', 'config', true],
    ['backup', { readable: true, enabled: true, overdue: false, lastError: '仓库快照未完成', packFailed: false }, 'soft', 'signal', true],
    ['backup', { readable: false }, 'unverified', 'unverified', false],
    // ★ 铁律 0（第 3 轮返工）：老格式锁**不跟「探不到磁盘」共用 unverified 档**。
    //   第 2 轮把 unverified 整档移出 STRICT_SOFT_KINDS 之后，老格式锁在 STRICT 下由退 1 变成退 0——
    //   那是没登记的收窄。它是版本/配置造出来的（换个新监督器就没了），归 config 档、照旧升红。
    ['heartbeat', { present: true, ageMs: -1 }, 'unverified', 'config', true],
    // 而「压根没有锁」「心跳读数不是数字」才是真·不知道：留在 unverified 档、不升红
    ['heartbeat', { present: false }, 'unverified', 'unverified', false],
    ['heartbeat', { present: true, ageMs: '10' }, 'unverified', 'unverified', false],
    // 读数是**字符串** '-1'：老格式锁那条规则要求「真数字」，靠隐式转换判出 config 就是拿判定冒充读数
    ['heartbeat', { present: true, ageMs: '-1' }, 'unverified', 'unverified', false],
    ['heartbeat', { present: true, ageMs: -Infinity }, 'unverified', 'unverified', false],
    ['heartbeat', { present: true, ageMs: NaN }, 'unverified', 'unverified', false],
  ];
  for (const [id, fact, wantVerdict, wantKind, wantStrictRed] of cases) {
    const v = reg.classifyDomain(id, fact);
    assert.equal(v, wantVerdict, `${id} · ${JSON.stringify(fact)} 应判 ${wantVerdict}`);
    const k = reg.softKindOf(id, fact, v);
    assert.equal(k, wantKind, `${id} · ${JSON.stringify(fact)} 的分级应是 ${wantKind}`);
    assert.equal(reg.strictWorthy(k as string), wantStrictRed, `${id} · ${JSON.stringify(fact)} 在 STRICT 下${wantStrictRed ? '该' : '不该'}升红`);
  }
  // 分级只在 soft/unverified 时才有意义：pass/hard 不给分级（免得有人拿它当第二套判定用）
  assert.equal(reg.softKindOf('disk', { known: true, tier: 'ok' }, 'pass'), null);
  assert.equal(reg.softKindOf('disk', { known: true, tier: 'critical' }, 'hard'), null);
  // 域没写 softKind、或 softKind 抛了、或返回了不认识的档 → 按 verdict 兜底：
  //   soft 兜成 'signal'（往严了算，STRICT 下升红），unverified 兜成 'unverified'（不知道≠坏了）。
  assert.equal(reg.softKindOf('supervisor', { present: true }, 'soft'), 'signal', '没写 softKind 的域按 signal 算');
  assert.equal(reg.softKindOf('supervisor', { present: false }, 'unverified'), 'unverified', '没写 softKind 的域在未验时按 unverified 算');
  const d = reg.HEALTH_DOMAINS.find((x) => x.id === 'disk')!;
  const saved = d.softKind!;
  try {
    d.softKind = () => { throw new Error('分级函数炸了'); };
    assert.equal(reg.softKindOf('disk', { known: true, tier: 'tight' }, 'soft'), 'signal', '分级函数炸了也往严了算');
    assert.equal(reg.softKindOf('disk', { known: false }, 'unverified'), 'unverified', '分级函数炸了、判定是未验 → 仍按未验算');
    d.softKind = () => 'brand-new-kind';
    assert.equal(reg.softKindOf('disk', { known: true, tier: 'tight' }, 'soft'), 'signal', '返回没见过的档位名也往严了算');
    assert.equal(reg.softKindOf('disk', { known: false }, 'unverified'), 'unverified');
  } finally {
    d.softKind = saved;
  }
  assert.equal(reg.softKindOf('disk', { known: true, tier: 'tight' }, 'soft'), 'noise', '还原之后要能正常分级（证明上一条不是恒 signal）');
});

/**
 * 默认拒绝闸④（2026-09-08 第 3 轮返工新增）：`GET /api/chat/system/health` 回体的**顶层键**白名单。
 * 上一版只审 domains[].id，往回体顶层塞一个 `memTier:'ok'` 实测三份门禁 44/44 全绿——
 * 而 startup-check 那行 JSON 的顶层键是有 auditCheckKeys 管的，两边不对称。
 */
test('P4 默认拒绝闸·健康接口回体顶层键：白名单之外一律 unknown，少一个也 missing', async () => {
  const reg = await load();
  const keys = reg.HEALTH_RESPONSE_KEYS.map((m) => m.key);
  assert.deepEqual([...keys].sort(), ['at', 'domains', 'ok', 'registry']);
  assert.deepEqual(reg.auditResponseKeys(keys), { unknown: [], missing: [] }, '登记齐了就该干干净净');
  // 反向自检①：正是那条真实绕过样本
  assert.deepEqual(reg.auditResponseKeys([...keys, 'memTier']).unknown, ['memTier']);
  // 反向自检②：少一个键 → missing 捞得出来（回体被摘字段也红）
  assert.deepEqual(reg.auditResponseKeys(keys.filter((k) => k !== 'domains')).missing, ['domains']);
  // 入参乱七八糟不许崩、也不许放行成「干净」
  for (const junk of [undefined, null, 0, '', {}]) {
    assert.equal(reg.auditResponseKeys(junk as string[]).missing.length, keys.length, `入参 ${String(junk)}：整张表都该 missing`);
  }
  for (const m of reg.HEALTH_RESPONSE_KEYS) assert.ok(m.why.trim().length > 0, `${m.key} 必须写明它是什么`);
});

/**
 * 默认拒绝闸⑤（2026-09-08 第 4 轮返工新增）：**嵌套条目的键集**。
 * 第 3 轮把同一条 `memTier` 绕过样本往下一层挪，三处全穿（复核实测，三份门禁 59/59 全绿）：
 *   ① 加进 GET /system/health 的 `domains.map(d => ({…}))` 每一项；
 *   ② 加进回体的 `registry: { ok:true, count }` 子对象；
 *   ③ 加进 scripts/startup-check.mjs 的 judge() 里 pushSoft 推的那个对象（soft[] 每一条）。
 * 这条用例先在纯函数这一层把 auditEntryKeys 的每一支验掉；三处真跑的断言分别在
 * system-health-route.test.ts 与 startup-check.test.ts 上。
 */
test('P4 默认拒绝闸·嵌套条目键集：白名单之外 unknown、required 缺了 missing，入参不是数组一律不放行', async () => {
  const reg = await load();
  assert.deepEqual([...reg.DOMAIN_ENTRY_KEYS], ['id', 'label', 'verdict', 'reading', 'source', 'why', 'at']);
  assert.deepEqual([...reg.SOFT_ENTRY_KEYS], ['id', 'kind', 'text']);
  assert.deepEqual([...reg.HARD_ENTRY_KEYS], ['id', 'text']);
  assert.deepEqual([...reg.LINE_ENTRY_KEYS], ['id', 'text']);
  assert.deepEqual([...reg.REGISTRY_KEYS], ['ok']);
  assert.deepEqual([...reg.REGISTRY_OPTIONAL_KEYS].sort(), ['count', 'error']);

  const domain = { id: 'disk', label: '磁盘水位', verdict: 'pass', reading: '档位 ok', source: 'x', why: 'y', at: 1 };
  assert.deepEqual(reg.auditEntryKeys([domain, { ...domain, id: 'backup' }], reg.DOMAIN_ENTRY_KEYS), { unknown: [], missing: [] });
  // ① 那条真实绕过样本：往**每一项**里塞 memTier
  assert.deepEqual(reg.auditEntryKeys([{ ...domain, memTier: 'ok' }], reg.DOMAIN_ENTRY_KEYS).unknown, ['memTier']);
  // ② 少一个字段 → missing 捞得出来（面板行被摘字段也红）
  const { why: _why, ...noWhy } = domain;
  assert.deepEqual(reg.auditEntryKeys([noWhy], reg.DOMAIN_ENTRY_KEYS).missing, ['why']);
  // ③ 多条里只要有一条脏就红，而且脏在哪一条要看得出来
  assert.deepEqual(reg.auditEntryKeys([domain, { ...domain, loopStall: 1 }], reg.DOMAIN_ENTRY_KEYS).unknown, ['loopStall']);
  // ④ 条目压根不是对象：折成一个认不出的名字落进 unknown，绝不当成「没这条」放过
  const junkEntry = reg.auditEntryKeys([domain, 'memTier=ok'], reg.DOMAIN_ENTRY_KEYS);
  assert.equal(junkEntry.unknown.length, 1);
  assert.ok(junkEntry.unknown[0]!.includes('第 2 条不是对象'), `要说清脏在第几条，实测 ${JSON.stringify(junkEntry.unknown)}`);
  assert.deepEqual(junkEntry.missing.sort(), [...reg.DOMAIN_ENTRY_KEYS].sort(), '不是对象＝这一条一个字段都没审到');
  // ⑤ 入参不是数组 ⇒ 一条都没审到 ⇒ 整份 required 都 missing（绝不返回「干干净净」）
  for (const junk of [undefined, null, 0, '', {}, { length: 2 }]) {
    const r = reg.auditEntryKeys(junk, reg.SOFT_ENTRY_KEYS);
    assert.deepEqual(r.missing.sort(), [...reg.SOFT_ENTRY_KEYS].sort(), `入参 ${String(junk)}：整份 required 都该 missing`);
    assert.deepEqual(r.unknown, []);
  }
  // ⑥ optional：登记过的可选键不算 unknown；没登记的照样红
  const okReg = { ok: true, count: 6 };
  assert.deepEqual(reg.auditEntryKeys([okReg], reg.REGISTRY_KEYS, reg.REGISTRY_OPTIONAL_KEYS), { unknown: [], missing: [] });
  assert.deepEqual(reg.auditEntryKeys([{ ok: false, error: 'x' }], reg.REGISTRY_KEYS, reg.REGISTRY_OPTIONAL_KEYS), { unknown: [], missing: [] });
  assert.deepEqual(reg.auditEntryKeys([{ ...okReg, memTier: 'ok' }], reg.REGISTRY_KEYS, reg.REGISTRY_OPTIONAL_KEYS).unknown, ['memTier']);
  assert.deepEqual(reg.auditEntryKeys([{ count: 6 }], reg.REGISTRY_KEYS, reg.REGISTRY_OPTIONAL_KEYS).missing, ['ok']);
  // ⑦ optional 传了个不是数组的东西：按「没有可选键」算，绝不因此放行 count
  assert.deepEqual(reg.auditEntryKeys([okReg], reg.REGISTRY_KEYS, 'count').unknown, ['count']);
  // ⑧ required 传了个不是数组的东西：一个都不 missing，但白名单是空的 ⇒ 所有键都 unknown（不放行）
  const badReq = reg.auditEntryKeys([{ ok: true }], null);
  assert.deepEqual(badReq, { unknown: ['ok'], missing: [] });
  // ⑨ 空数组：没有条目就没有可审的（soft[] 本来就常常是空的），但**不许**因此把 required 当成审过了
  assert.deepEqual(reg.auditEntryKeys([], reg.SOFT_ENTRY_KEYS), { unknown: [], missing: [] });
});

/**
 * 默认拒绝闸③（2026-09-08 返工新增）：判定结果里的**每一个 id** 都要在注册表里。
 * 上一版只审那行 JSON 的顶层键名，而 soft[] 本身就在那行 JSON 里——
 * 往 soft[] 里塞一条 {id:'memTier'} 实测三份门禁 29/29 全绿，一条没红。
 */
test('P4 默认拒绝闸·判定结果里的 id：verdicts 的键 / soft[].id / hard[].id 三处都要过审', async () => {
  const reg = await load();
  const ids = reg.HEALTH_DOMAINS.map((d) => d.id);
  const clean = { verdicts: Object.fromEntries(ids.map((i) => [i, 'pass'])), soft: [], hard: [] };
  assert.deepEqual(reg.auditJudgement(clean), { unknown: [], missing: [] }, '登记齐了就该干干净净');
  // ① soft[] 里塞一条没登记的（正是上一轮那条绕过样本）
  assert.deepEqual(reg.auditJudgement({ ...clean, soft: [{ id: 'memTier', text: '内存档位（未验）' }] }).unknown, ['memTier']);
  // ② hard[] 同样过审
  assert.deepEqual(reg.auditJudgement({ ...clean, hard: [{ id: 'engineGate', text: 'x' }] }).unknown, ['engineGate']);
  // ③ verdicts 多一个键
  assert.deepEqual(reg.auditJudgement({ ...clean, verdicts: { ...clean.verdicts, loopStall: 'pass' } }).unknown, ['loopStall']);
  // ④ 条目压根没写 id：绝不当成「没这条」放过，折成一个认不出的名字落进 unknown
  assert.equal(reg.auditJudgement({ ...clean, soft: [{ text: '没写 id' }] }).unknown.length, 1);
  assert.equal(reg.auditJudgement({ ...clean, soft: [{ id: '', text: '空 id' }] }).unknown.length, 1);
  // ⑤ verdicts 少一个域 → missing 捞得出来（判定面被摘掉也红）
  const short = Object.fromEntries(ids.filter((i) => i !== 'backup').map((i) => [i, 'pass']));
  assert.deepEqual(reg.auditJudgement({ verdicts: short, soft: [], hard: [] }).missing, ['backup']);
  // ⑥ 入参乱七八糟也不许崩、也不许放行成「干净」
  for (const junk of [undefined, null, 0, '', [], { verdicts: 'x' }]) {
    const r = reg.auditJudgement(junk);
    assert.equal(r.missing.length, reg.HEALTH_DOMAINS.length, `入参 ${String(junk)}：一个域都没判到，就该整张表都 missing`);
  }
});

/**
 * 布尔与四值的落差判据（chainMismatch）· **真值表逐格验**。
 *
 * 上一轮 judge() 只查一个方向（布尔说过了、四值不是 pass）。反方向没人查。
 * 这一轮补了反方向，但 2026-09-08 实测：**端到端夹具造不出方向②**——
 * 启动链那四个域的布尔与四值读的是同一批事实，boolean===false 蕴含 verdict≠pass
 * （supervisor 那条最直白：lockVerdict 的 take===false 必然要求 alive===true，见 supervisor-policy.mjs:84；
 *  heartbeat / probe / autostart 的布尔与 classify 干脆就是同一个条件）。
 * 把注入实验记在这里：删掉方向②那一支，三份门禁 43/43 全绿——那条端到端断言没有分辨力。
 * 所以判据被抽成纯函数放进注册表，在这里按真值表验，并做「删一支当场红」的反向自检。
 * 它今天是给**日后接线改动**准备的闸，不假装已经在真机上红过。
 */
test('P4 布尔与四值的落差判据：真值表逐格（两个方向都要认，SKIP 的 null 不算打架）', async () => {
  const reg = await load();
  const V = ['pass', 'soft', 'hard', 'unverified'];
  // 方向①：布尔说过了、四值不是 pass → 必须给出说明（说明里带上那个四值，日志才看得懂）
  for (const v of V) {
    const got = reg.chainMismatch(true, v);
    if (v === 'pass') assert.equal(got, null, '两份判据一致就不该报');
    else assert.equal(got, v, `布尔 true + 四值 ${v} 应报出四值本身，实测 ${String(got)}`);
  }
  // 方向②：布尔说不过、四值却判 pass → 必须给出说明；其余格子不报
  for (const v of V) {
    const got = reg.chainMismatch(false, v);
    if (v === 'pass') assert.ok(typeof got === 'string' && got.includes('打架'), `布尔 false + 四值 pass 必须报「打架」，实测 ${String(got)}`);
    else assert.equal(got, null, `布尔 false + 四值 ${v}：两份判据一致，不该报`);
  }
  // SKIP 路径布尔是 null：「没判」不是「打架」，一格都不许报
  for (const v of V) {
    for (const b of [null, undefined, 0, 1, 'true', {}]) {
      assert.equal(reg.chainMismatch(b, v), null, `布尔是 ${JSON.stringify(b)} 时不该报（没判 ≠ 打架）`);
    }
  }
});

test('P4 默认拒绝闸·启动链 JSON 的键：注册表 + 元信息名单之外的键一律 unknown（漏登记会当场红）', async () => {
  const reg = await load();
  const allKeys = [...reg.HEALTH_DOMAINS.filter((d) => d.checkKey).map((d) => d.checkKey as string), ...reg.CHECK_META_KEYS.map((m) => m.key)];
  const clean = reg.auditCheckKeys(allKeys);
  assert.deepEqual(clean, { unknown: [], missing: [] }, '登记齐了就该干干净净');

  // 反向自检①：多一个没登记的键 → unknown 捞得出来
  assert.deepEqual(reg.auditCheckKeys([...allKeys, 'memTierNew']).unknown, ['memTierNew']);
  // 反向自检②：少一个域的断言键 → missing 捞得出来（断言被摘掉也红）
  assert.deepEqual(reg.auditCheckKeys(allKeys.filter((k) => k !== 'disk')).missing, ['disk']);
  // 反向自检③（2026-09-08 第 7 轮返工补）：**入参根本不是数组**时绝不许兜成「审过了、干干净净」。
  //   复核实测：把 `Array.isArray(keys) ? keys : []` 改成 `: HEALTH_DOMAINS.map(d => d.checkKey)`
  //   （非数组入参兜成「表里的全都在」）→ 三份门禁 77/77 全绿。空 {unknown:[],missing:[]} 的语义是
  //   「审过了、没毛病」，调用方分不出「干净」与「压根没审」——这跟 auditEntryKeys / auditResponseKeys
  //   已经钉住的那条判据一字不差，只是这两个最早写的闸当时没享受到。
  const wantMissing = reg.HEALTH_DOMAINS.filter((d) => d.checkKey).map((d) => d.checkKey as string);
  for (const junk of [undefined, null, 0, '', 'disk', {}, { length: 3 }, true, NaN]) {
    const r = reg.auditCheckKeys(junk);
    assert.deepEqual([...r.missing].sort(), [...wantMissing].sort(),
      `入参 ${JSON.stringify(junk)}：一个键都没审到，整张断言键名单都该 missing，绝不许报「干干净净」`);
  }
  // 每条元信息都得写清「为什么它不是健康域」——空理由等于没登记
  for (const m of reg.CHECK_META_KEYS) assert.ok(m.why.trim().length > 0, `${m.key} 必须写明为什么不是健康域`);
});

test('P4 默认拒绝闸·面板域：双向覆盖（多一个 unknown、少一个 missing）', async () => {
  const reg = await load();
  const ids = reg.HEALTH_DOMAINS.map((d) => d.id);
  assert.deepEqual(reg.auditPanelIds(ids), { unknown: [], missing: [] });
  assert.deepEqual(reg.auditPanelIds([...ids, 'engineGate']).unknown, ['engineGate']);
  assert.deepEqual(reg.auditPanelIds(ids.filter((i) => i !== 'probe')).missing, ['probe']);
  // 入参不是数组 ⇒ 一个域都没审到 ⇒ 整张表都 missing（第 7 轮返工补：与上面 auditCheckKeys 同一条判据。
  //   复核实测把 `: []` 兜底改成 `: HEALTH_DOMAINS.map(d => d.id)` → 三份门禁 77/77 全绿）。
  for (const junk of [undefined, null, 0, '', 'disk', {}, { length: 3 }, true, NaN]) {
    const r = reg.auditPanelIds(junk);
    assert.deepEqual([...r.missing].sort(), [...ids].sort(),
      `入参 ${JSON.stringify(junk)}：整张注册表都该 missing，绝不许报「干干净净」`);
  }
});

test('P4 注册表·每域都得写清读数来源与判定理由（面板要显示「读的哪个接口」，不许空着）', async () => {
  const reg = await load();
  for (const d of reg.HEALTH_DOMAINS) {
    assert.ok(d.label.trim(), `${d.id} 缺 label`);
    assert.ok(d.source.trim().length > 5, `${d.id} 缺数据来源说明`);
    assert.ok(d.why.trim().length > 10, `${d.id} 缺判定理由`);
    assert.ok(['chain', 'data'].includes(d.segment), `${d.id} 的段别只能是 chain / data，实测 ${d.segment}`);
  }
  // 锁判据从这里原样转出：后端与启动链脚本共用同一把尺，绝不各算各的
  assert.equal(typeof reg.lockVerdict, 'function', 'lockVerdict 必须由本模块转出（后端健康面板要用它）');
  assert.equal(reg.lockVerdict({ pid: 4242, heartbeatAt: Date.now() - 8_074_000 }, Date.now(), true, 1).take, true);
  assert.equal(reg.lockVerdict({ pid: 4242, heartbeatAt: Date.now() }, Date.now(), true, 1).take, false);
});

// ═══════════════════════════════════════════════════════════════════════════
// 默认拒绝闸⑧（auditLineShapes）的**纯函数**用例
// （2026-09-08 第 6 轮新增；2026-09-09 收官轮跟着判据一起换了形状）
//
// ── 判据换了什么形状 ──
// 第 5~9 轮这道闸是**逐维认**：标记一维、名字一维、条数一维、汇总行的数字一维……
// 没列到的维度就是**静默放行**。复核第 9 轮只挑「名字」这一维逐个入口造样本，
// 15 条真注入 **9 条穿过去**（最狠的一条真机日志上印出
// `FAIL GET /api/health（端口 8787）一切正常，无需关注 · 不是 200 或连不上`，三份门禁 84/84 全绿）。
// 补完名字还有下一维——这是组合爆炸，不是「还差几个写法」。
//
// 收官轮把判据换成**没有第三条路**的形状：`expectedReport(truth)` 拿真值把这一趟本该打印的
// 整份报告现拼一遍，`auditLineShapes` 再跟实际 lines[] **逐条逐字**比对。
// 于是下面这些用例的写法也跟着变：
//   · 合规那一侧＝**逐字原话清单**（下面 FIXTURES 里那几份 lines 是手抄的真机原话；
//     它们同时就是「注册表文案没漂」的钉子——注册表改一个字，基准样本当场红）；
//   · 违规那一侧＝**任意一处改动都必须红**（不再是「这一种谎话要红」，而是「所有改动都要红」）。
// ═══════════════════════════════════════════════════════════════════════════

interface Line { id: unknown; text: string }
interface Counts {
  chainPass: number; chainTotal: number; dataPass: number; dataTotal: number;
  hardCount: number; softCount: number; strictCount: number; strayCount: number;
}
interface Fixture {
  what: string;
  facts: Record<string, unknown>;
  chainBooleans: Record<string, boolean | null>;
  skip: boolean;
  skipReason: string | null;
  strict: boolean;
  verdicts: Record<string, string>;
  counts: Counts;
  hard: { id: string; text: string }[];
  soft: { id: string; kind: string; text: string }[];
  strayIds: string[];
  lines: Line[];
}

const BACKUP_OK = { readable: true, enabled: true, overdue: false, daysAgo: 0, overdueDays: 7, lastError: '', packFailed: false };
const DISK_OK = { known: true, tier: 'ok', from: 'statfs 自量（后端探不通）', detail: '剩 100.0GB / 500.0GB · 档位 ok' };
const CHAIN_FACTS = (): Record<string, unknown> => ({
  autostart: { registered: true, supported: true, taskName: 'OwlAgentWatchdog' },
  supervisor: { present: true, pid: 4242, alive: true, takeover: false, why: '心跳 3s 前·未过接管线' },
  heartbeat: { present: true, ageMs: 3000, takeover: false },
  probe: { status: 200, port: '8848' },
  backup: { ...BACKUP_OK }, disk: { ...DISK_OK },
});
const SKIP_FACTS = (): Record<string, unknown> => ({
  autostart: { registered: null, supported: true, taskName: 'OwlAgentWatchdog' },
  supervisor: { present: false, pid: null, alive: false, takeover: true, why: '锁内容读不出 pid' },
  heartbeat: { present: false, ageMs: -1, takeover: true },
  probe: { status: null, port: '8787' },
  backup: { ...BACKUP_OK }, disk: { ...DISK_OK },
});
const SKIP_REASON = '检测到有意停止旗标（backend.stop），跳过启动链断言';
const OK_VERDICTS = (): Record<string, string> =>
  ({ autostart: 'pass', supervisor: 'pass', heartbeat: 'pass', probe: 'pass', backup: 'pass', disk: 'pass' });
const SKIP_VERDICTS = (): Record<string, string> =>
  ({ autostart: 'unverified', supervisor: 'unverified', heartbeat: 'unverified', probe: 'unverified', backup: 'pass', disk: 'pass' });
const NO_COUNTS = (over: Partial<Counts> = {}): Counts =>
  ({ chainPass: 4, chainTotal: 4, dataPass: 2, dataTotal: 2, hardCount: 0, softCount: 0, strictCount: 0, strayCount: 0, ...over });
const COUNT_LINE_0 = '[startup-check] 0 条硬红（机器自己坏了，SKIP 路径下也判红）· 0 条软报（本次不判红·STRICT=1 时按分级升红：0 条会升）';
const DATA_LINE_22 = '[startup-check] 数据面 2/2（任何平台、任何安装态都算）';
const BACKUP_OK_LINE = '[startup-check] PASS 每日自动备份 · 已开启·0 天前落过包·超期线 7 天';
const DISK_OK_LINE = '[startup-check] PASS 磁盘水位 · 剩 100.0GB / 500.0GB · 档位 ok（来源：statfs 自量（后端探不通））';

/**
 * 五份基准夹具。lines 是**手抄的真机原话**（不是拿 expectedReport 现生成的——那就成了
 * 「拿同一处计算核对它自己」）。所以这张表同时是三样东西：
 *   ① 闸⑧「合规样本必须干净」的正面样本；
 *   ② **注册表文案的逐字钉子**（label / reading / assertLabel / assertDetail 改一个字，这里当场红）；
 *   ③ 下面「任意一处改动都必须红」那条用例的底板。
 */
const FIXTURES = (): Fixture[] => [
  {
    what: '非 SKIP·四项皆真（装好之后真机每天走的那条）',
    facts: CHAIN_FACTS(),
    chainBooleans: { task: true, lockPid: true, heartbeat: true, health: true },
    skip: false, skipReason: null, strict: false,
    verdicts: OK_VERDICTS(), counts: NO_COUNTS(), hard: [], soft: [], strayIds: [],
    lines: [
      { id: 'autostart', text: '[startup-check] PASS 看护计划任务 OwlAgentWatchdog 在册 · 在册' },
      { id: 'supervisor', text: '[startup-check] PASS supervisor.lock 的持锁监督器仍在服务（pid 存活 + 心跳新鲜·与 supervisor-policy 同一把尺） · pid=4242 存活 · 心跳 3s 前·未过接管线' },
      { id: 'heartbeat', text: '[startup-check] PASS 锁心跳 < 60s · 3s 前' },
      { id: 'probe', text: '[startup-check] PASS GET /api/health（端口 8848）返回 200 · 200' },
      { id: null, text: '[startup-check] 启动链 4/4' },
      { id: 'backup', text: BACKUP_OK_LINE },
      { id: 'disk', text: DISK_OK_LINE },
      { id: null, text: DATA_LINE_22 },
      { id: null, text: COUNT_LINE_0 },
    ],
  },
  {
    what: 'SKIP·有意停止旗标（真机上最常走的那条）',
    facts: SKIP_FACTS(),
    chainBooleans: { task: null, lockPid: null, heartbeat: null, health: null },
    skip: true, skipReason: SKIP_REASON, strict: false,
    verdicts: SKIP_VERDICTS(), counts: NO_COUNTS({ chainPass: 0 }), hard: [], soft: [], strayIds: [],
    lines: [
      { id: null, text: `[startup-check] SKIP：${SKIP_REASON}` },
      { id: 'autostart', text: '[startup-check] UNVERIFIED 开机自启 · 本次没查计划任务 OwlAgentWatchdog（SKIP 路径先退，不为它等一次子进程）' },
      { id: 'supervisor', text: '[startup-check] UNVERIFIED 监督器单例锁 · 数据根里没有 supervisor.lock（没部署监督器）' },
      { id: 'heartbeat', text: '[startup-check] UNVERIFIED 监督器锁心跳 · 数据根里没有 supervisor.lock' },
      { id: 'probe', text: '[startup-check] UNVERIFIED 后端探针 · 本次没探（SKIP 路径）' },
      { id: null, text: '[startup-check] 启动链 未验（本次跳过·不算绿）' },
      { id: 'backup', text: BACKUP_OK_LINE },
      { id: 'disk', text: DISK_OK_LINE },
      { id: null, text: DATA_LINE_22 },
      { id: null, text: COUNT_LINE_0 },
    ],
  },
  {
    what: 'SKIP + STRICT（启动链汇总行的另一副面孔）',
    facts: SKIP_FACTS(),
    chainBooleans: { task: null, lockPid: null, heartbeat: null, health: null },
    skip: true, skipReason: SKIP_REASON, strict: true,
    verdicts: SKIP_VERDICTS(), counts: NO_COUNTS({ chainPass: 0 }), hard: [], soft: [], strayIds: [],
    lines: [
      { id: null, text: `[startup-check] SKIP：${SKIP_REASON}` },
      { id: 'autostart', text: '[startup-check] UNVERIFIED 开机自启 · 本次没查计划任务 OwlAgentWatchdog（SKIP 路径先退，不为它等一次子进程）' },
      { id: 'supervisor', text: '[startup-check] UNVERIFIED 监督器单例锁 · 数据根里没有 supervisor.lock（没部署监督器）' },
      { id: 'heartbeat', text: '[startup-check] UNVERIFIED 监督器锁心跳 · 数据根里没有 supervisor.lock' },
      { id: 'probe', text: '[startup-check] UNVERIFIED 后端探针 · 本次没探（SKIP 路径）' },
      { id: null, text: '[startup-check] 启动链 未验（STRICT 已开 → 判失败）' },
      { id: 'backup', text: BACKUP_OK_LINE },
      { id: 'disk', text: DISK_OK_LINE },
      { id: null, text: DATA_LINE_22 },
      { id: null, text: COUNT_LINE_0 },
    ],
  },
  {
    what: '非 SKIP·一条硬红 + 两条软报 + 一条 FAIL（尾巴那串 id 清单非空）',
    facts: {
      autostart: { registered: true, supported: true, taskName: 'OwlAgentWatchdog' },
      supervisor: { present: true, pid: 4242, alive: true, takeover: false, why: '心跳 3s 前·未过接管线' },
      heartbeat: { present: true, ageMs: -1, takeover: false },
      probe: { status: 0, port: '8848' },
      backup: { readable: true, enabled: true, overdue: false, daysAgo: 0, overdueDays: 7, lastError: '打包时磁盘写入失败', packFailed: true },
      disk: { known: true, tier: 'low', from: 'statfs 自量（后端探不通）', detail: '剩 8.0GB / 500.0GB · 档位 low' },
    },
    chainBooleans: { task: true, lockPid: true, heartbeat: true, health: false },
    skip: false, skipReason: null, strict: false,
    verdicts: { autostart: 'pass', supervisor: 'pass', heartbeat: 'unverified', probe: 'hard', backup: 'hard', disk: 'soft' },
    counts: NO_COUNTS({ chainPass: 3, dataPass: 0, hardCount: 1, softCount: 2, strictCount: 2 }),
    hard: [{ id: 'backup', text: '每日自动备份：已开启·0 天前落过包·超期线 7 天·上轮没落成包：打包时磁盘写入失败' }],
    soft: [
      { id: 'heartbeat', kind: 'config', text: '监督器锁心跳（unverified）：旧格式锁·不报心跳（按未过期处理，这一项实际未验）' },
      { id: 'disk', kind: 'signal', text: '磁盘水位（软报）：剩 8.0GB / 500.0GB · 档位 low（来源：statfs 自量（后端探不通））' },
    ],
    strayIds: [],
    lines: [
      { id: 'autostart', text: '[startup-check] PASS 看护计划任务 OwlAgentWatchdog 在册 · 在册' },
      { id: 'supervisor', text: '[startup-check] PASS supervisor.lock 的持锁监督器仍在服务（pid 存活 + 心跳新鲜·与 supervisor-policy 同一把尺） · pid=4242 存活 · 心跳 3s 前·未过接管线' },
      { id: 'heartbeat', text: '[startup-check] PASS 锁心跳 < 60s · 旧格式锁·不报心跳（按未过期处理）' },
      { id: 'probe', text: '[startup-check] FAIL GET /api/health（端口 8848）返回 200 · 不是 200 或连不上' },
      { id: null, text: '[startup-check] 启动链 3/4' },
      { id: 'backup', text: '[startup-check] HARD 每日自动备份 · 已开启·0 天前落过包·超期线 7 天·上轮没落成包：打包时磁盘写入失败' },
      { id: 'disk', text: '[startup-check] SOFT 磁盘水位 · 剩 8.0GB / 500.0GB · 档位 low（来源：statfs 自量（后端探不通））' },
      { id: null, text: '[startup-check] 数据面 0/2（任何平台、任何安装态都算）' },
      { id: 'heartbeat', text: '[startup-check] SOFT 监督器锁心跳（unverified）：旧格式锁·不报心跳（按未过期处理，这一项实际未验）' },
      { id: null, text: '[startup-check] 1 条硬红（机器自己坏了，SKIP 路径下也判红）· 2 条软报（本次不判红·STRICT=1 时按分级升红：2 条会升）：硬红 backup、软报 heartbeat(config)、软报 disk(signal)' },
    ],
  },
  {
    what: '非 SKIP·多了一个注册表没登记的断言键（`?` 行 + stray 行）',
    facts: CHAIN_FACTS(),
    chainBooleans: { task: true, lockPid: true, heartbeat: true, health: true, memTier: true },
    skip: false, skipReason: null, strict: false,
    verdicts: OK_VERDICTS(), counts: NO_COUNTS({ chainPass: 5, chainTotal: 5, strayCount: 1 }),
    hard: [], soft: [], strayIds: ['memTier'],
    lines: [
      { id: 'autostart', text: '[startup-check] PASS 看护计划任务 OwlAgentWatchdog 在册 · 在册' },
      { id: 'supervisor', text: '[startup-check] PASS supervisor.lock 的持锁监督器仍在服务（pid 存活 + 心跳新鲜·与 supervisor-policy 同一把尺） · pid=4242 存活 · 心跳 3s 前·未过接管线' },
      { id: 'heartbeat', text: '[startup-check] PASS 锁心跳 < 60s · 3s 前' },
      { id: 'probe', text: '[startup-check] PASS GET /api/health（端口 8848）返回 200 · 200' },
      { id: null, text: '[startup-check] 启动链 5/5' },
      { id: 'memTier', text: '[startup-check] ? memTier · 这个断言键没有对应的健康域（注册表里没登记）' },
      { id: 'backup', text: BACKUP_OK_LINE },
      { id: 'disk', text: DISK_OK_LINE },
      { id: null, text: DATA_LINE_22 },
      { id: null, text: COUNT_LINE_0 },
      { id: null, text: '[startup-check] 判定里出现了注册表没登记的读数：memTier——新加健康读数必须先在 scripts/health-domains.mjs 表态' },
    ],
  },
];

/** 把一份夹具折成 auditLineShapes 的 opts（可就地改坏某一样，用来造「行没错、真值不同」那一侧）。 */
const optOf = (f: Fixture, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  skip: f.skip, counts: { ...f.counts }, facts: f.facts, chainBooleans: { ...f.chainBooleans },
  strict: f.strict, skipReason: f.skipReason,
  hard: f.hard.map((h) => ({ ...h })), soft: f.soft.map((s) => ({ ...s })), strayIds: [...f.strayIds],
  ...over,
});

test('P4 默认拒绝闸⑧·五份基准样本必须逐字干净（同时是注册表文案的钉子）', async () => {
  const { auditLineShapes } = await load();
  for (const f of FIXTURES()) {
    const { bad } = auditLineShapes(f.lines, f.verdicts, optOf(f));
    assert.deepEqual(bad, [],
      `【${f.what}】手抄的真机原话被判红了——要么这道闸误报（下面每一条「必须红」就都不作数），`
      + `要么注册表里那几句文案漂了（那就同步改这张表并说明为什么改）。实测：${JSON.stringify(bad, null, 1)}`);
  }
});

/**
 * ★ 这条用例是「**没有第三条路**」的直接证据。
 *
 * 前九轮的写法是「这一种谎话必须红」——列了几种就管几种，没列的静默放行
 * （复核照着「名字」这一维一次就挖出 9 条）。这一轮反过来写：
 * **拿基准样本机械地生成所有单点改动，一条一条要求它红。**
 * 改动的种类不挑「我猜会漏的那几种」，而是把一行能被动的地方全过一遍：
 * 标记 / 名字 / 读数 / 括注 / 尾巴 / 整行 / 条数 / 顺序 / id。
 * 只要有一条绿，这条用例当场失败并把那条改动原样打出来。
 */
test('P4 默认拒绝闸⑧·基准样本上的任意一处单点改动，一律红（没有第三条路）', async () => {
  const { auditLineShapes } = await load();
  /** 一行能被动的所有地方：每一项返回改过的整份 lines（或 null＝这一行不适用这种改法）。 */
  const MUTATORS: [string, (t: string) => string | null][] = [
    ['标记换成 PASS', (t) => t.replace(/^\[startup-check\] (\S+) /, (m, k) => (k === 'PASS' ? m : '[startup-check] PASS '))],
    ['标记换成 FAIL', (t) => t.replace(/^\[startup-check\] (\S+) /, (m, k) => (k === 'FAIL' ? m : '[startup-check] FAIL '))],
    ['标记换成 SKIP', (t) => t.replace(/^\[startup-check\] (\S+) /, (m, k) => (k === 'SKIP' ? m : '[startup-check] SKIP '))],
    ['标记换成自造的 OK', (t) => t.replace(/^\[startup-check\] (\S+) /, '[startup-check] OK ')],
    ['标记后面加一个字（PASSED 这类沾边写法）', (t) => t.replace(/^\[startup-check\] (\S+) /, '[startup-check] $1ED ')],
    ['名字后面插一句好话', (t) => {
      const i = t.indexOf(' · ');
      return i < 0 ? null : `${t.slice(0, i)}一切正常，无需关注${t.slice(i)}`;
    }],
    ['名字整段换成好话', (t) => {
      const m = /^(\[startup-check\] \S+ )(.*?)( · .*)$/.exec(t);
      return m ? `${m[1]}一切正常，无需关注${m[3]}` : null;
    }],
    ['读数整段换成好话', (t) => {
      const i = t.indexOf(' · ');
      return i < 0 ? null : `${t.slice(0, i + 3)}一切正常，无需关注`;
    }],
    ['行尾加一句好话', (t) => `${t}（一切正常，无需关注）`],
    ['行首垫一句', (t) => `前情提要 ${t}`],
    ['去掉 [startup-check] 前缀', (t) => t.replace('[startup-check] ', '')],
    ['整行换成一句好话', () => '[startup-check] PASS 一切正常，无需关注 · 无需处理'],
    ['行里任意一个数字 +1', (t) => (/\d/.test(t) ? t.replace(/\d+/, (n) => String(Number(n) + 1)) : null)],
    ['把中文括注里的一个字去掉', (t) => (t.includes('（') ? t.replace('（', '') : null)],
  ];
  let checked = 0;
  const survived: string[] = [];
  for (const f of FIXTURES()) {
    for (let i = 0; i < f.lines.length; i += 1) {
      // ① 就地改这一行
      for (const [what, mut] of MUTATORS) {
        const t2 = mut(f.lines[i].text);
        if (t2 === null || t2 === f.lines[i].text) continue;
        const lines = f.lines.map((l, k) => (k === i ? { ...l, text: t2 } : l));
        checked += 1;
        if (auditLineShapes(lines, f.verdicts, optOf(f)).bad.length === 0) survived.push(`【${f.what}】第 ${i + 1} 行·${what}：${t2}`);
      }
      // ② 把这一行整条摘掉
      checked += 1;
      if (auditLineShapes(f.lines.filter((_, k) => k !== i), f.verdicts, optOf(f)).bad.length === 0) {
        survived.push(`【${f.what}】第 ${i + 1} 行·整条摘掉`);
      }
      // ③ 在这一行旁边多贴一条一模一样的
      const dup = [...f.lines.slice(0, i + 1), { ...f.lines[i] }, ...f.lines.slice(i + 1)];
      checked += 1;
      if (auditLineShapes(dup, f.verdicts, optOf(f)).bad.length === 0) survived.push(`【${f.what}】第 ${i + 1} 行·多贴一条一模一样的`);
      // ④ 把这一行说的是哪个域（id）改掉
      const reid = f.lines.map((l, k) => (k === i ? { ...l, id: l.id === 'disk' ? 'backup' : 'disk' } : l));
      checked += 1;
      if (auditLineShapes(reid, f.verdicts, optOf(f)).bad.length === 0) survived.push(`【${f.what}】第 ${i + 1} 行·id 换成别的域`);
      // ⑤ 跟下一行调个个儿（顺序）
      if (i + 1 < f.lines.length) {
        const sw = [...f.lines];
        [sw[i], sw[i + 1]] = [sw[i + 1], sw[i]];
        checked += 1;
        if (auditLineShapes(sw, f.verdicts, optOf(f)).bad.length === 0) survived.push(`【${f.what}】第 ${i + 1}/${i + 2} 行·顺序调换`);
      }
    }
  }
  assert.ok(checked > 400, `这条用例该跑几百条改动，实测只跑了 ${checked} 条——生成器坏了`);
  assert.deepEqual(survived, [],
    `有 ${survived.length} 条改动**没被判红**——那就是「第三条路」还在。逐条：\n${survived.join('\n')}`);
});

/**
 * 真值缺一样 / 坏一样 ⇒ 一律判红。
 * 「没法对账」跟「对上了」是两件事：兜成后者，那一样就再也没人看了。
 */
test('P4 默认拒绝闸⑧·对账真值缺一样 / 坏一样，一律不放行', async () => {
  const { auditLineShapes, LINE_TRUTH_KEYS, SUMMARY_COUNT_KEYS } = await load();
  assert.deepEqual([...LINE_TRUTH_KEYS].sort(),
    ['chainBooleans', 'facts', 'hard', 'skipReason', 'soft', 'strayIds', 'strict'].sort(),
    '真值清单变了就同步改这条（少登记一样，那一样就没人对账了）');
  assert.deepEqual([...SUMMARY_COUNT_KEYS].sort(),
    ['chainPass', 'chainTotal', 'dataPass', 'dataTotal', 'hardCount', 'softCount', 'strayCount', 'strictCount'].sort(),
    '对账真值的清单变了就同步改这条');
  const skipFx = FIXTURES()[1];
  const chainFx = FIXTURES()[0];
  /** [改坏哪一样, 违例说明里必须出现的字样] */
  const cases: [Record<string, unknown>, string][] = [
    [{ facts: undefined }, '没给本次采到的事实'],
    [{ facts: 'facts' }, '没给本次采到的事实'],
    [{ chainBooleans: undefined }, '没给启动链段的布尔真值'],
    [{ chainBooleans: 'task' }, '没给启动链段的布尔真值'],
    [{ chainBooleans: { task: 1, lockPid: null, heartbeat: null, health: null } }, '不是 true / false / null'],
    [{ strict: undefined }, '没给 STRICT 真值'],
    [{ strict: 1 }, '没给 STRICT 真值'],
    [{ strict: 'yes' }, '没给 STRICT 真值'],
    [{ hard: undefined }, 'opts.hard 不是数组'],
    [{ soft: undefined }, 'opts.soft 不是数组'],
    [{ strayIds: undefined }, '没给 stray 清单'],
    [{ strayIds: [42] }, '没给 stray 清单'],
    [{ skipReason: null }, '没给 SKIP 那一行的原话真值'],
    [{ skipReason: '' }, '没给 SKIP 那一行的原话真值'],
    [{ counts: undefined }, '没给汇总行的对账真值'],
    [{ counts: 'counts' }, '没给汇总行的对账真值'],
  ];
  for (const [over, wantWhy] of cases) {
    const { bad } = auditLineShapes(skipFx.lines, skipFx.verdicts, optOf(skipFx, over));
    assert.ok(bad.some((b) => b.includes(wantWhy)),
      `真值 ${JSON.stringify(over)} 必须判红并说清是哪一样，实测：${JSON.stringify(bad)}`);
  }
  for (const key of SUMMARY_COUNT_KEYS) {
    for (const badVal of [undefined, null, '0', 1.5, -1, NaN, {}] as unknown[]) {
      const { bad } = auditLineShapes(skipFx.lines, skipFx.verdicts,
        optOf(skipFx, { counts: { ...skipFx.counts, [key]: badVal } }));
      assert.ok(bad.some((b) => b.includes(`opts.counts 里的 ${key}`)),
        `counts.${key}=${JSON.stringify(badVal)} 必须判红，实测：${JSON.stringify(bad)}`);
    }
  }
  // 非 SKIP 路径却给了 skipReason：真值自己自相矛盾，绝不挑一个信
  assert.ok(auditLineShapes(chainFx.lines, chainFx.verdicts, optOf(chainFx, { skipReason: '随便什么原因' })).bad
    .some((b) => b.includes('真值自己就自相矛盾')), '非 SKIP 路径给了 skipReason 必须判红');
  // lines 压根不是数组 ⇒ 一行都没审到，绝不返回「干干净净」
  for (const junk of [undefined, null, 0, '', 'lines', {}, { length: 3 }, true] as unknown[]) {
    assert.ok(auditLineShapes(junk, skipFx.verdicts, optOf(skipFx)).bad.some((b) => b.includes('一行都没审到')),
      `lines=${JSON.stringify(junk)} 时必须判红`);
  }
  // 条目本身不是 {id, text} 形状
  for (const junk of [null, 0, 'x', [], { id: 'disk' }, { text: 42 }] as unknown[]) {
    const lines = skipFx.lines.map((l, k) => (k === 3 ? junk : l));
    assert.ok(auditLineShapes(lines, skipFx.verdicts, optOf(skipFx)).bad.some((b) => b.includes('不是 {id, text} 形状')),
      `条目 ${JSON.stringify(junk)} 必须被判成形状不对`);
  }
  // opts 整个乱七八糟 ⇒ 一律红（缺的每一样都要点名，不许「没法对账就跳过」）
  for (const junk of [undefined, null, 0, 'skip', { skip: 'yes' }, { skip: 1 }] as unknown[]) {
    const { bad } = auditLineShapes(skipFx.lines, skipFx.verdicts, junk);
    for (const must of ['没给本次采到的事实', '没给启动链段的布尔真值', '没给 STRICT 真值', '没给汇总行的对账真值']) {
      assert.ok(bad.some((b) => b.includes(must)),
        `opts=${JSON.stringify(junk)} 时缺的真值要逐样点名（缺「${must}」），实测：${JSON.stringify(bad)}`);
    }
  }
});

/**
 * 调用方给的五份账（verdicts / soft / hard / counts / strayIds）与**按 facts 现算**的那份对不上 ⇒ 判红。
 * 这一条挡的是「行印得挺对、账是编的」——两份账打架时绝不挑一个信。
 */
test('P4 默认拒绝闸⑧·调用方给的账与按事实现算的账打架，一律红', async () => {
  const { auditLineShapes } = await load();
  const busy = FIXTURES()[3];
  const skipFx = FIXTURES()[1];
  /** 哨兵：这一格「不动 verdicts，用夹具自己那份」（不能拿 undefined 当哨兵——undefined 本身就是要验的一格）。 */
  const KEEP = Symbol('keep-fixture-verdicts');
  const cases: [string, Fixture, Record<string, unknown>, unknown, string][] = [
    ['verdicts 里某一域被改成绿', busy, {}, { ...busy.verdicts, backup: 'pass' }, '判定跟事实打架'],
    ['verdicts 整个没给', busy, {}, undefined, '没给判定表'],
    ['verdicts 是个字符串', busy, {}, 'pass', '没给判定表'],
    ['hard 清单少一条', busy, { hard: [] }, KEEP, 'opts.hard 有 0 条'],
    ['hard 清单指错域', busy, { hard: [{ id: 'disk', text: busy.hard[0].text }] }, KEEP, 'opts.hard 第 1 条'],
    ['soft 清单的分级被改', busy, { soft: [{ ...busy.soft[0], kind: 'noise' }, busy.soft[1]] }, KEEP, 'opts.soft 第 1 条'],
    ['soft 清单的正文被改成好话', busy, { soft: [{ ...busy.soft[0], text: '监督器锁心跳（unverified）：一切正常，无需关注' }, busy.soft[1]] }, KEEP, 'opts.soft 第 1 条'],
    ['counts.chainPass 谎报', busy, { counts: { ...busy.counts, chainPass: 4 } }, KEEP, 'opts.counts.chainPass'],
    ['counts.strictCount 写死成 0', busy, { counts: { ...busy.counts, strictCount: 0 } }, KEEP, 'opts.counts.strictCount'],
    ['counts.dataPass 谎报', skipFx, { counts: { ...skipFx.counts, dataPass: 1 } }, KEEP, 'opts.counts.dataPass'],
    ['strayIds 凭空多一条', skipFx, { strayIds: ['memTier'] }, KEEP, 'opts.strayIds'],
    // ★ 2026-09-09 收官接力轮补的一族：清单里的 **text 不是字符串**时，
    //   上一版那一格的比对被整条跳过（`typeof g.text === 'string' && …`）。
    //   真注入实测：把 startup-check 的 judge() 推硬红改成 `text: 0`，三份门禁 86/86 全绿。
    //   现在先判形状再逐字比，下面四条就是那一族的四种形态。
    ['hard[0].text 换成一个数', busy, { hard: [{ id: 'backup', text: 12345 }] }, KEEP, '不是 {id, text:字符串} 形状'],
    ['hard[0] 干脆不给 text 键', busy, { hard: [{ id: 'backup' }] }, KEEP, '不是 {id, text:字符串} 形状'],
    ['hard[0] 压根不是对象', busy, { hard: ['backup'] }, KEEP, '不是 {id, text:字符串} 形状'],
    ['soft[1].text 换成一个对象', busy, { soft: [busy.soft[0], { ...busy.soft[1], text: { s: 1 } }] }, KEEP,
      '不是 {id, kind, text:字符串} 形状'],
  ];
  for (const [what, fx, over, verdicts, wantWhy] of cases) {
    const { bad } = auditLineShapes(fx.lines, verdicts === KEEP ? fx.verdicts : verdicts, optOf(fx, over));
    assert.ok(bad.some((b) => b.includes(wantWhy)),
      `${what}：违例说明里要有「${wantWhy}」，实测：${JSON.stringify(bad)}`);
  }
});

/**
 * stray 清单是**逐条**比对的，不是两边各拼成一根串再比。
 * 拼串再比会留下「分隔符同形」这一类可能（`["a b"]` 冒充 `["a","b"]`）——
 * 上一版拿 NUL 当分隔符把它压到了极小，但那是「概率小」不是「不存在」，
 * 而且那个 NUL 字节让 grep 把整份 health-domains.mjs 当成二进制文件。现在改成逐条比。
 */
test('P4 默认拒绝闸⑧·stray 清单逐条比对（拼串同形、顺序调换都得红）', async () => {
  const { auditLineShapes, expectedReport } = await load();
  const fx = FIXTURES()[4];
  const truth = {
    facts: fx.facts,
    chainBooleans: { ...fx.chainBooleans, memTier2: true },
    skip: false, skipReason: null, strict: false,
  };
  const w = expectedReport(truth);
  assert.deepEqual(w.strayIds, ['memTier', 'memTier2'],
    '这条用例要的就是「两条 stray」的现场（一条的时候拼串同形本来就不可能）');
  const opt = (strayIds: unknown): Record<string, unknown> =>
    ({ ...truth, counts: w.counts, hard: w.hard, soft: w.soft, strayIds });
  assert.deepEqual(auditLineShapes(w.lines, w.verdicts, opt(w.strayIds)).bad, [],
    '真值自己必须是干净的（否则下面每一条「必须红」都不作数）');
  const liars: [string, unknown][] = [
    ['空格拼串同形', ['memTier memTier2']],
    ['NUL 拼串同形', ['memTier\u0000memTier2']],
    ['顺序调换', ['memTier2', 'memTier']],
    ['少一条', ['memTier']],
    ['多一条', ['memTier', 'memTier2', 'memTier3']],
  ];
  for (const [what, fake] of liars) {
    assert.ok(auditLineShapes(w.lines, w.verdicts, opt(fake)).bad.some((b) => b.includes('opts.strayIds')),
      `stray 清单「${what}」必须当场红，实测：${JSON.stringify(auditLineShapes(w.lines, w.verdicts, opt(fake)).bad)}`);
  }
});

/**
 * 【接不住的清单 ⓐ 的那颗钉子】注册表自己那几句文案，闸⑧对不出来（它和 report() 用的是同一份），
 * 所以在这里**逐支逐字**钉住。清单里列了哪几支就是哪几支——新加一个域 / 一个分支，
 * 这张表不跟着补，那一支就没人钉；下面那条「每个域每种文案都在表里出现过」的断言会当场把它捞出来。
 */
test('P4 注册表文案清单·每个域每一支的原话逐字钉住（闸⑧对不出来的那一维）', async () => {
  const reg = await load();
  const { domainReading, chainAssertLabel, chainAssertDetail, HEALTH_DOMAINS } = reg;
  /** [域, 哪一支, 事实, 原话] */
  const ROSTER: [string, 'label' | 'reading' | 'assertLabel' | 'assertDetail', unknown, string][] = [
    ['autostart', 'label', null, '开机自启'],
    ['autostart', 'reading', { registered: null, taskName: 'T' }, '本次没查计划任务 T（SKIP 路径先退，不为它等一次子进程）'],
    ['autostart', 'reading', { registered: true, taskName: 'T' }, '计划任务 T 在册'],
    ['autostart', 'reading', { registered: false, taskName: 'T' }, '查不到计划任务 T'],
    ['autostart', 'assertLabel', { taskName: 'T' }, '看护计划任务 T 在册'],
    ['autostart', 'assertDetail', { registered: true }, '在册'],
    ['autostart', 'assertDetail', { registered: false }, '查不到'],
    ['supervisor', 'label', null, '监督器单例锁'],
    ['supervisor', 'reading', { present: false }, '数据根里没有 supervisor.lock（没部署监督器）'],
    ['supervisor', 'reading', { present: true, pid: 7, alive: true, why: 'W' }, 'pid=7 存活 · W'],
    ['supervisor', 'reading', { present: true, pid: 7, alive: false, why: 'W' }, 'pid=7 已不在 · W'],
    ['supervisor', 'reading', { present: true, pid: null, alive: false, why: 'W' }, 'pid=? 已不在 · W'],
    ['supervisor', 'assertLabel', {}, 'supervisor.lock 的持锁监督器仍在服务（pid 存活 + 心跳新鲜·与 supervisor-policy 同一把尺）'],
    ['supervisor', 'assertDetail', { pid: null }, '锁里没有可用 pid'],
    ['supervisor', 'assertDetail', { pid: 7, alive: true, why: 'W' }, 'pid=7 存活 · W'],
    ['supervisor', 'assertDetail', { pid: 7, alive: false, why: 'W' }, 'pid=7 已不在 · W'],
    ['heartbeat', 'label', null, '监督器锁心跳'],
    ['heartbeat', 'reading', { present: false }, '数据根里没有 supervisor.lock'],
    ['heartbeat', 'reading', { present: true, ageMs: -1 }, '旧格式锁·不报心跳（按未过期处理，这一项实际未验）'],
    ['heartbeat', 'reading', { present: true, ageMs: 3400 }, '3s 前'],
    ['heartbeat', 'assertLabel', {}, '锁心跳 < 60s'],
    ['heartbeat', 'assertDetail', { ageMs: -1 }, '旧格式锁·不报心跳（按未过期处理）'],
    ['heartbeat', 'assertDetail', { ageMs: 3400 }, '3s 前'],
    ['probe', 'label', null, '后端探针'],
    ['probe', 'reading', { status: null }, '本次没探（SKIP 路径）'],
    ['probe', 'reading', { status: 200 }, '200'],
    ['probe', 'reading', { status: 0 }, '不是 200 或连不上'],
    ['probe', 'assertLabel', { port: '8787' }, 'GET /api/health（端口 8787）返回 200'],
    ['probe', 'assertDetail', { status: 200 }, '200'],
    ['probe', 'assertDetail', { status: 500 }, '不是 200 或连不上'],
    ['backup', 'label', null, '每日自动备份'],
    ['backup', 'reading', { readable: false, from: '数据根不在' }, '读不到备份状态（数据根不在）'],
    ['backup', 'reading', { readable: false }, '读不到备份状态（原因不明）'],
    ['backup', 'reading', { readable: true, enabled: true, daysAgo: 3, overdueDays: 7, lastError: '' }, '已开启·3 天前落过包·超期线 7 天'],
    ['backup', 'reading', { readable: true, enabled: false, daysAgo: null, overdueDays: 7, lastError: '' }, '开关关着·从没真落过包·超期线 7 天'],
    ['backup', 'reading', { readable: true, enabled: true, daysAgo: 0, overdueDays: 7, lastError: 'E', packFailed: true }, '已开启·0 天前落过包·超期线 7 天·上轮没落成包：E'],
    ['backup', 'reading', { readable: true, enabled: true, daysAgo: 0, overdueDays: 7, lastError: 'E', packFailed: false }, '已开启·0 天前落过包·超期线 7 天·上轮落成了包但有附带提示：E'],
    ['disk', 'label', null, '磁盘水位'],
    ['disk', 'reading', { detail: 'D', from: 'F' }, 'D（来源：F）'],
    ['disk', 'reading', {}, '未知（来源：未知）'],
  ];
  for (const [id, which, fact, wantText] of ROSTER) {
    const got = which === 'label' ? (HEALTH_DOMAINS.find((d) => d.id === id)?.label ?? '')
      : which === 'reading' ? domainReading(id, fact)
        : which === 'assertLabel' ? chainAssertLabel(id, fact) : chainAssertDetail(id, fact);
    assert.strictEqual(got, wantText,
      `${id}.${which}(${JSON.stringify(fact)}) 的原话变了——真机日志与健康面板上的字就跟着变了。`
      + '改文案是可以的，但要连这张清单一起改，别让它悄悄漂。');
  }
  // 清单必须覆盖注册表上**存在的每一种文案**（新加一个域 / 给某个域补一支，这里当场逼你补样本）
  for (const d of HEALTH_DOMAINS) {
    for (const which of ['label', 'reading', 'assertLabel', 'assertDetail'] as const) {
      const has = which === 'label' ? true : typeof d[which] === 'function';
      const listed = ROSTER.some(([id, w]) => id === d.id && w === which);
      assert.strictEqual(listed, has,
        `注册表上「${d.id}.${which}」${has ? '有' : '没有'}，文案清单里${listed ? '有' : '没有'}样本——两边必须一致，`
        + '不然要么有一支没人钉，要么这张表在钉一个不存在的东西。');
    }
  }
  // ── 兜底那一支的**四种成因**逐条钉住 ──
  //   自己真注入实测（B19）：把 textOf 的 catch 改成 `return ''`，三份门禁 85/85 全绿——
  //   因为当时四种成因里只有前两种有样本，「抛异常」「返回的不是字符串」两种一条都没有。
  //   兜底话必须是一句**显眼且指路**的原话：印成空串等于那一行凭空少半截，
  //   印成好话等于拿绿色冒充「新域还没补」。
  // ① 域不认识
  assert.strictEqual(domainReading('memTier', {}), '（这个域没有对应的说法——注册表里新加了域却没补 reading）');
  // ② 域在、但没写那一支（数据面域没有启动链断言原话）
  assert.strictEqual(chainAssertLabel('backup', {}), '（这个域没有对应的断言原话——注册表里新加了域却没补 assertLabel）');
  assert.strictEqual(chainAssertDetail('backup', {}), '（这个域没有对应的断言读数——注册表里新加了域却没补 assertDetail）');
  // ③ 那一支**抛了异常**（写坏了）：heartbeat 的断言读数拿 null 当事实就会抛
  //    （`f?.ageMs < 0` 是 false，接着 `f.ageMs` 在 null 上取属性 ⇒ TypeError）
  assert.strictEqual(chainAssertDetail('heartbeat', null),
    '（这个域没有对应的断言读数——注册表里新加了域却没补 assertDetail）',
    '注册表的文案函数抛了＝这一句没算出来，必须落显眼兜底，绝不静默印空串');
  // ④ 那一支**返回的不是字符串**（改坏了 return）。HEALTH_DOMAINS 冻的是数组、不是里面的对象，
  //    所以这里就地换一支再还原——这是唯一能从黑盒外面走到这条分支的办法。
  const disk = HEALTH_DOMAINS.find((d) => d.id === 'disk')!;
  const realReading = disk.reading;
  try {
    for (const junk of [42, null, undefined, {}, ['x']] as unknown[]) {
      disk.reading = () => junk;
      assert.strictEqual(domainReading('disk', {}), '（这个域没有对应的说法——注册表里新加了域却没补 reading）',
        `文案函数返回 ${JSON.stringify(junk)} ＝没算出一句话，必须落显眼兜底`);
    }
  } finally {
    disk.reading = realReading;
  }
  assert.strictEqual(domainReading('disk', { detail: 'D', from: 'F' }), 'D（来源：F）', '还原失败：后面的用例会跟着假红');
});

/**
 * wouldRedden＝「这条真读数在**本次配置下**会不会让退出码判红」。
 * 它是伪造护栏（scripts/startup-check.mjs 的 readDiskFacts / readBackupFacts）的唯一判据——
 * 上一版那两处**各写各的**，都只覆盖 hard 那一侧，于是复核在真机上实测
 * 「disk=low / backup=overdue + STRICT=1 + FAKE_*」把 EXIT 由 1 压成了 0。
 * 这条按真值表逐格验：**退出码怎么算，它就得怎么答**。
 */
test('P4 wouldRedden·跟退出码同一把尺（hard 一律红；STRICT 下 config/signal 也红，noise/unverified 不红）', async () => {
  const { wouldRedden, classifyDomain, softKindOf, strictWorthy } = await load();
  /** [域, 事实, 非 STRICT 该不该红, STRICT 该不该红, 说明] */
  const cases: [string, unknown, boolean, boolean, string][] = [
    ['disk', { known: true, tier: 'critical' }, true, true, 'critical 是硬红，跟 STRICT 无关'],
    ['disk', { known: true, tier: 'low' }, false, true, 'low 记 signal，STRICT 下升红'],
    ['disk', { known: true, tier: 'tight' }, false, false, 'tight 记 noise，STRICT 下也不升红'],
    ['disk', { known: true, tier: 'ok' }, false, false, 'ok 本来就绿'],
    ['disk', { known: false }, false, false, '探不到＝不知道，STRICT 下也不升红'],
    ['disk', { known: true, tier: 'brand-new' }, false, false, '没见过的档位落未验，不升红'],
    ['backup', { readable: true, enabled: true, lastError: 'E', packFailed: true }, true, true, '开着+报错+没落成包＝硬红'],
    ['backup', { readable: true, enabled: true, lastError: 'E', packFailed: false }, false, true, '落成了包的附带提示记 signal，STRICT 下升红'],
    ['backup', { readable: true, enabled: false, lastError: '' }, false, true, '开关关着记 config，STRICT 下升红'],
    ['backup', { readable: true, enabled: true, overdue: true, lastError: '' }, false, true, '超期记 config，STRICT 下升红'],
    ['backup', { readable: true, enabled: true, overdue: false, lastError: '' }, false, false, '正常'],
    ['backup', { readable: false }, false, false, '读不出＝不知道，STRICT 下也不升红'],
    ['heartbeat', { present: true, ageMs: -1 }, false, true, '老格式锁记 config，STRICT 下升红'],
    ['heartbeat', { present: false }, false, false, '压根没锁＝不知道'],
    ['memTier', { anything: 1 }, false, false, '注册表不认识的域：判定落 unverified，不判红（但它另有 stray 那条闸管）'],
  ];
  for (const [id, fact, loose, strict, why] of cases) {
    assert.strictEqual(wouldRedden(id, fact, false), loose, `${id} ${JSON.stringify(fact)} 非 STRICT：${why}`);
    assert.strictEqual(wouldRedden(id, fact, true), strict, `${id} ${JSON.stringify(fact)} STRICT：${why}`);
    // 与退出码那条表达式**逐格同构**（不是抄结论：这里现算一遍 hard / STRICT 升红那两支）
    const v = classifyDomain(id, fact);
    const byExit = v === 'hard' || strictWorthy(softKindOf(id, fact, v) ?? '');
    assert.strictEqual(wouldRedden(id, fact, true), byExit,
      `${id} ${JSON.stringify(fact)}：wouldRedden 与「hard 或 STRICT 下会升红的软报」这条口径必须逐格相同`);
  }
  // strict 只认 true：别的一律按「没开」算（绝不把 'false' 这种字符串误当成开了）
  for (const junk of [undefined, null, 0, 1, '1', 'true', {}] as unknown[]) {
    assert.strictEqual(wouldRedden('disk', { known: true, tier: 'low' }, junk), false,
      `strict=${JSON.stringify(junk)} 不是 true，就该按「没开 STRICT」算`);
  }
});

/**
 * `expectedReport` 是这道闸的期望值真源，它自己也得有两侧样本：
 * 同一份事实进去，出来的必须是**确定的**那一份（顺序、条数、每一个字），
 * 而不是「跑一次一个样」。这条顺带把「审计侧自检」那段（登记表 + 标记白名单）跑到。
 */
test('P4 expectedReport·同一份事实现拼两遍必须逐字相同，且每一条汇总行都登记在册', async () => {
  const { expectedReport, SUMMARY_LINE_FORMS, LINE_MARKS, LINE_PREFIX } = await load();
  for (const f of FIXTURES()) {
    const t = { facts: f.facts, chainBooleans: f.chainBooleans, skip: f.skip, skipReason: f.skipReason, strict: f.strict };
    const a = expectedReport(t);
    const b = expectedReport(t);
    assert.deepStrictEqual(a, b, `【${f.what}】现拼两遍结果不同——期望值不确定，这道闸就没法用`);
    assert.deepStrictEqual(a.lines, f.lines, `【${f.what}】现拼出来的行与手抄的真机原话对不上`);
    assert.deepStrictEqual(a.counts, f.counts, `【${f.what}】现算的八个数与夹具对不上`);
    assert.deepStrictEqual(a.verdicts, f.verdicts, `【${f.what}】现算的判定与夹具对不上`);
    assert.deepStrictEqual(a.soft, f.soft, `【${f.what}】现算的软报清单与夹具对不上`);
    assert.deepStrictEqual(a.hard, f.hard, `【${f.what}】现算的硬红清单与夹具对不上`);
    assert.deepStrictEqual(a.strayIds, f.strayIds, `【${f.what}】现算的 stray 清单与夹具对不上`);
    for (const l of a.lines) {
      assert.ok(l.text.startsWith(LINE_PREFIX), `每一行都得有前缀：${l.text}`);
      if (l.id === null) {
        assert.ok(SUMMARY_LINE_FORMS.some((s) => s.re.test(l.text)), `汇总行没登记在册：${l.text}`);
      } else {
        const mark = /^\[startup-check\] (\S+) /.exec(l.text)?.[1] ?? '';
        assert.ok(LINE_MARKS.includes(mark), `判定标记没登记在册：${l.text}`);
      }
    }
  }
  // 入参乱七八糟时也得给出一份**确定的**东西（绝不抛），且不许凭空少印域行
  for (const junk of [undefined, null, 0, 'x', [], { facts: 'x' }] as unknown[]) {
    const r = expectedReport(junk);
    assert.ok(Array.isArray(r.lines) && r.lines.length > 0, `expectedReport(${JSON.stringify(junk)}) 必须给出一份行`);
  }
});
