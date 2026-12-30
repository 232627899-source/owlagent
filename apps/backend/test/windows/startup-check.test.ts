// T91 · 启动链断言脚本自检（scripts/startup-check.mjs --dry）+ P4 · 数据面两断言：
//   --dry 全程不跑 schtasks、不发 HTTP、不量真实磁盘（全部按环境变量伪造），所以**非 Windows 也能跑**、
//   也绝不会在开发机上留下计划任务残留。逐用例核对那一行 JSON 与退出码。
//
// P4 这一轮只做加法：启动链段那四个布尔键（task/lockPid/heartbeat/health）与 pass/total 的语义**一字未改**，
//   新读数一律走新键（chainPass/chainTotal/backup/disk/dataPass/dataTotal/verdicts/soft/hard）。
//   原先那条 `deepStrictEqual(json, {...7 个键})` 拆成了「四键逐个 strictEqual + 计数逐个 strictEqual + 新键单独断言」——
//   断言条数只增不减，**刻意不改成 partialDeepStrictEqual 之类的宽松比较**（那是放松门禁）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/startup-check.mjs', import.meta.url));
const REGISTRY = new URL('../../../../scripts/health-domains.mjs', import.meta.url).href;

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-startup-'));
}

/**
 * 跑一次 --dry，返回 {code, json, err, out}。
 * --dry 下人话报告走 stderr、stdout 只留那一行 JSON（脚本里 emit() / say() 各一处收口）——
 * err 拿来跟 json.lines 逐字比对：手写一行冒充读数，两边就对不上；
 * out 原样带出来，好让「stdout 上只准有那一行 JSON」这条闸有东西可查
 * （上一轮就是缺了这一半：`say('[startup-check] …')` 走 stdout，闸只比 stderr，44/44 全绿）。
 */
function runDry(dir: string, env: Record<string, string> = {}): {
  code: number; json: Record<string, unknown>; err: string; out: string;
} {
  const once = () => spawnSync(process.execPath, [SCRIPT, '--dry'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_STARTUP_CHECK_STRICT: '', ...env },
  });
  let r = once();
  // 2026-10-18：机器被压满时（覆盖率插桩那一趟），这 30 秒真能超时——超时的子进程 status=null、stdout 空，
  //   于是一整块断言读到 undefined（实测在 startup-check 上偶发红，单跑 40/40 全绿）。
  //   **只对「被超时掐掉、一个字节都没输出」这种情况重试一次**：那不是被测行为，是机器负载；
  //   真断言失败（有输出但不符）绝不重试——那会把真回归洗成绿。
  if (r.status === null && !String(r.stdout || '').trim()) r = once();
  const out = String(r.stdout || '');
  const line = out.trim().split('\n').filter(Boolean).pop() || '{}';
  const why = r.error ? ` (spawn error: ${r.error.message})` : '';
  return { code: r.status ?? -1, json: JSON.parse(line) as Record<string, unknown>, err: String(r.stderr || '') + why, out };
}

/** stdout 上非空的行（--dry 下应当**只有一行**，就是那行机读 JSON）。 */
const stdoutLines = (out: string): string[] => out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

const writeLock = (dir: string, rec: unknown): void =>
  fs.writeFileSync(path.join(dir, 'supervisor.lock'), JSON.stringify(rec), 'utf8');

/** 闸⑧（auditLineShapes）与汇总行对账要用到的那几样。 */
interface LineGate {
  auditLineShapes: (l: unknown, v: unknown, o?: unknown) => { bad: string[] };
  HEALTH_DOMAINS: { id: string; segment: string; label: string }[];
  strictWorthy: (kind: string) => boolean;
}
const lineGate = async (): Promise<LineGate> => await import(REGISTRY) as LineGate;

/**
 * 汇总行对账的**真值**（2026-09-08 第 7 轮返工）。
 * 刻意**从判定表与那四个布尔键现算**，绝不去读汇总行自己印的数字——
 * 拿一行去核对它自己等于没核对，而那正是上一轮汇总行整条通道敞着的原因：
 * 复核实测在真的「数据面 0/2」下面贴一行伪造的「数据面 6/6」，三份门禁 77/77 全绿、脚本退 0。
 * strayCount 由调用方给（真表下恒 0；拿假注册表当夹具那条路才 > 0）。
 */
function countsOf(json: Record<string, unknown>, reg: LineGate, strayCount = 0): Record<string, number> {
  const verdicts = json.verdicts as Record<string, string>;
  const dataDomains = reg.HEALTH_DOMAINS.filter((d) => d.segment === 'data');
  const chainBools = [json.task, json.lockPid, json.heartbeat, json.health];
  const soft = (json.soft ?? []) as { kind: string }[];
  return {
    chainPass: chainBools.filter((v) => v === true).length,
    chainTotal: chainBools.length,
    dataPass: dataDomains.filter((d) => verdicts[d.id] === 'pass').length,
    dataTotal: dataDomains.length,
    hardCount: ((json.hard ?? []) as unknown[]).length,
    softCount: soft.length,
    strictCount: soft.filter((s) => reg.strictWorthy(s.kind)).length,
    strayCount,
  };
}
/**
 * 域行与汇总行尾巴的对账真值（2026-09-08 第 9 轮返工）。
 * 跟 countsOf 同一条纪律：**绝不去读人话行自己印的那几个字**。
 *   · chainBooleans 取那行机读 JSON 的四个布尔键——它由 finish() 直接落，跟人话行是两条独立渲染的通道，
 *     所以「只把某一行的标记就地改一个字」这种谎话对得出来（第 8 轮复核 Y3/Y4 就是这么穿过去的）；
 *   · hard / soft / skip 同理，取 JSON 里的清单，不取计数行尾巴那串字。
 * strayIds 由调用方给（真表下恒 []）。
 */
function truthOf(json: Record<string, unknown>, counts: Record<string, number>, strayIds: string[] = []): Record<string, unknown> {
  return {
    counts,
    chainBooleans: { task: json.task, lockPid: json.lockPid, heartbeat: json.heartbeat, health: json.health },
    hard: ((json.hard ?? []) as { id: string; text: string }[]).map((h) => ({ id: h.id, text: h.text })),
    soft: ((json.soft ?? []) as { id: string; kind: string; text: string }[]).map((s) => ({ id: s.id, kind: s.kind, text: s.text })),
    skipReason: (json.skip ?? null) as string | null,
    strayIds,
    // 2026-09-09 收官轮新增的两样（闸⑧要拿它们把整份报告现拼一遍再逐字比对）。
    // 跟上面同一条纪律：取那行机读 JSON 里 finish() 直接落的原始事实与 STRICT 旗标，
    // **绝不去读人话行自己印的那几个字**——拿一行去核对它自己等于没核对。
    facts: json.facts,
    strict: json.strict,
  };
}
/** 那行机读 JSON 自报的计数，必须与上面现算的真值逐个相等（JSON 的键也不许说谎）。 */
function assertCountsMatchJson(json: Record<string, unknown>, c: Record<string, number>, what: string): void {
  for (const k of ['chainPass', 'chainTotal', 'dataPass', 'dataTotal'] as const) {
    assert.strictEqual(json[k], c[k], `${what}：JSON 的 ${k} 与按判定现算的真值对不上（${String(json[k])} ≠ ${c[k]}）`);
  }
}

/**
 * 起一个真活着、pid 与**本测试进程**不同的陪跑子进程。
 * 脚本是另起的子进程，所以拿 process.pid 当锁主本来也不会撞上 lockVerdict 的「锁本来就是自己的」分支；
 * 但事故那一条（pid 活着 + 心跳早停）必须证明红是**心跳**判出来的，所以用一个与判定无关的独立活 pid，
 * 样本才分辨得开。
 */
function spawnSleeper(): { pid: number; kill: () => void } {
  const child: ChildProcess = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  return { pid: child.pid as number, kill: () => { try { child.kill(); } catch { /* 已退出就算了 */ } } };
}

const softIds = (json: Record<string, unknown>): string[] => (json.soft as { id: string }[]).map((s) => s.id);
const hardIds = (json: Record<string, unknown>): string[] => (json.hard as { id: string }[]).map((h) => h.id);

test('T91 startup-check --dry：四项皆真 → 4/4、退出码 0（启动链段旧键语义一字未改 + 新键纯加法）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now(), launcher: 'task' });
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    // ① 原来那条 deepStrictEqual 钉的七件事，逐条照钉（一件不少）
    assert.strictEqual(json.task, true);
    assert.strictEqual(json.lockPid, true);
    assert.strictEqual(json.heartbeat, true);
    assert.strictEqual(json.health, true);
    assert.strictEqual(json.pass, 4, 'pass 仍是「启动链段过了几条」，语义一字未改');
    assert.strictEqual(json.total, 4, 'total 仍是「启动链段共几条」，绝不悄悄变成六项合计');
    assert.strictEqual(json.skip, null);
    assert.strictEqual(code, 0);
    // ② 新键（纯加法）
    assert.strictEqual(json.chainPass, 4);
    assert.strictEqual(json.chainTotal, 4);
    assert.strictEqual(json.dataTotal, 2, '数据面段两条：备份 + 磁盘');
    assert.deepStrictEqual(Object.keys(json.verdicts as object).sort(),
      ['autostart', 'backup', 'disk', 'heartbeat', 'probe', 'supervisor']);
    assert.ok(Array.isArray(json.soft) && Array.isArray(json.hard), '软报/硬红必须落进 JSON，不许只 console.log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry 默认拒绝闸：那行 JSON 的每个键要么是某个域的断言键、要么在元信息名单里', async () => {
  const { auditCheckKeys } = await import(REGISTRY) as { auditCheckKeys: (k: string[]) => { unknown: string[]; missing: string[] } };
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const { json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    // 判据按**运行时真实解析出来的键**走，不扫源码文本（这条只管顶层键；
    // verdicts / soft[] / hard[] 与打印面各有各的闸，见下面两条用例）
    const audit = auditCheckKeys(Object.keys(json));
    assert.deepStrictEqual(audit.unknown, [], '出现了没登记的键——新加健康读数必须先在 scripts/health-domains.mjs 里表态');
    assert.deepStrictEqual(audit.missing, [], '有域的断言键没出现在 JSON 里——断言被摘掉了');
    // 反向自检：凭空多一个键，这道闸必须捞得出来（否则它就是个空转的摆设）
    assert.deepStrictEqual(auditCheckKeys([...Object.keys(json), 'engineGateAgeMs']).unknown, ['engineGateAgeMs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 4 · 默认拒绝闸只审顶层键名是不够的。
 * 2026-09-08 实测：在 judge() 里加一句 `soft.push({id:'memTier', text:'内存档位（未验）：这条读数没在注册表里登记过'})`，
 * 同时在打印段加一行 `say('[startup-check] PASS 内存档位 · ok（这条谁也没审）')`
 * → health-domains + system-health-route + startup-check **合计 29/29 全绿**，一条没红。
 * 病因：闸自己声明的射程是「那行 JSON 的顶层键」，而 soft 数组就在那行 JSON 里；auditCheckKeys 只看 Object.keys(json)。
 * 现在三处一起审：verdicts 的键、soft[].id、hard[].id（auditJudgement），
 * 再加一条**打印面**的闸——json.lines 与脚本真实打印的行必须逐字相同。
 */
test('P4 startup-check --dry 默认拒绝闸②：verdicts 的键 / soft[].id / hard[].id 三处逐个过审', async () => {
  const { auditJudgement, auditEntryKeys, SOFT_ENTRY_KEYS, HARD_ENTRY_KEYS, LINE_ENTRY_KEYS } = await import(REGISTRY) as {
    auditJudgement: (j: unknown) => { unknown: string[]; missing: string[] };
    auditEntryKeys: (e: unknown, req: readonly string[], opt?: readonly string[]) => { unknown: string[]; missing: string[] };
    SOFT_ENTRY_KEYS: readonly string[]; HARD_ENTRY_KEYS: readonly string[]; LINE_ENTRY_KEYS: readonly string[];
  };
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    // 挑一组「软报硬红都真有东西」的伪造，免得这条闸在一张空表上空转
    const { json } = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'error',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'low',
    });
    assert.ok((json.soft as unknown[]).length > 0 && (json.hard as unknown[]).length > 0,
      `这条用例要求 soft/hard 都非空，否则闸在空表上空转（实测 soft=${JSON.stringify(json.soft)} hard=${JSON.stringify(json.hard)}）`);
    assert.deepStrictEqual(auditJudgement(json), { unknown: [], missing: [] }, '判定里出现了注册表没登记的 id');
    // 反向自检：把上一轮那条真实绕过样本原样塞进 soft[] → 闸必须捞出来
    const injected = { ...json, soft: [...(json.soft as unknown[]), { id: 'memTier', text: '内存档位（未验）：这条读数没在注册表里登记过' }] };
    assert.deepStrictEqual(auditJudgement(injected).unknown, ['memTier'], '往 soft[] 里塞一条没登记的读数必须当场红');
    // 每条软报都得带分级（STRICT 升不升红按它判），且分级只能是那四档
    for (const s of json.soft as { id: string; kind: string }[]) {
      assert.ok(['config', 'signal', 'noise', 'unverified'].includes(s.kind), `软报 ${s.id} 的分级不认识：${s.kind}`);
    }
    // ★ 必修 2（第 4 轮）· **键集也要审**，不是只审 id。
    //   复核实测：把 `memTier: 'ok'` 加进 judge() 里 pushSoft 推的那个对象（soft[] 每一条）
    //   → 三份门禁 59/59 全绿。现在 soft[]/hard[]/lines[] 逐条做**双向**键集比对。
    assert.deepStrictEqual(auditEntryKeys(json.soft, SOFT_ENTRY_KEYS), { unknown: [], missing: [] },
      `soft[] 的键集不对（每条只准 ${SOFT_ENTRY_KEYS.join('/')}）：${JSON.stringify(json.soft)}`);
    assert.deepStrictEqual(auditEntryKeys(json.hard, HARD_ENTRY_KEYS), { unknown: [], missing: [] },
      `hard[] 的键集不对：${JSON.stringify(json.hard)}`);
    assert.deepStrictEqual(auditEntryKeys(json.lines, LINE_ENTRY_KEYS), { unknown: [], missing: [] },
      `lines[] 的键集不对：${JSON.stringify(json.lines)}`);
    // 反向自检：把那条真实绕过样本原样塞进 soft[] 的**每一条** → 键集闸必须捞出来
    const withMemTier = (json.soft as Record<string, unknown>[]).map((s) => ({ ...s, memTier: 'ok' }));
    assert.deepStrictEqual(auditEntryKeys(withMemTier, SOFT_ENTRY_KEYS).unknown, ['memTier'],
      '往 soft[] 每一条里塞一个没登记的键必须当场红');
    // 反向自检②：摘掉 kind（STRICT 升不升红全靠它）→ missing 捞得出来
    assert.deepStrictEqual(auditEntryKeys((json.soft as { id: string; text: string }[]).map((s) => ({ id: s.id, text: s.text })), SOFT_ENTRY_KEYS).missing, ['kind']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 4 的另一半 · **打印面**的闸。
 * 人话报告由 report() 一处按 HEALTH_DOMAINS 生成、emit() 一处打印，--dry 时同一批文本落进 json.lines。
 * 所以「脚本真实打印出来的每一行」必须与 json.lines 逐字相同：
 * 多一行手写的（上一轮那条 `say('[startup-check] PASS 内存档位 · ok（这条谁也没审）')`）→ 对不上；
 * 少一行该有的 → 也对不上。每一行带域 id 的读数还要再过一遍注册表。
 */
test('P4 startup-check --dry 默认拒绝闸③：打印出来的每一行都必须是注册表驱动那份清单里的原话', async () => {
  const { auditPanelIds, HEALTH_DOMAINS } = await import(REGISTRY) as {
    auditPanelIds: (ids: string[]) => { unknown: string[]; missing: string[] };
    HEALTH_DOMAINS: { id: string; label: string; segment: string }[];
  };
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const { json, err, out } = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'overdue',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'tight',
    });
    // ★ 第 3 轮补的那一半：stdout 上**只准有那一行 JSON**。
    //   上一轮 `say('[startup-check] PASS 内存档位 · ok（这条谁也没审）')` 之所以全绿，
    //   正是因为 say＝console.log 走 stdout，而闸只比 stderr；runDry 又只取最后一行当 JSON，
    //   插在 JSON 之前的手写行两边都够不着。
    const outLines = stdoutLines(out);
    assert.equal(outLines.length, 1, `--dry 的 stdout 只准有那一行 JSON，实测 ${outLines.length} 行：${JSON.stringify(outLines).slice(0, 400)}`);
    assert.doesNotThrow(() => JSON.parse(outLines[0]!), 'stdout 那唯一一行必须是机读 JSON');
    assert.ok(!outLines[0]!.startsWith('[startup-check]'), 'stdout 上不许出现人话行');
    const printed = err.split(/\r?\n/).filter((l) => l.startsWith('[startup-check]'));
    const lines = json.lines as { id: string | null; text: string }[];
    assert.ok(Array.isArray(lines) && lines.length > 0, '那行 JSON 必须带 lines（打印出来的每一行 {id, text}）');
    assert.deepStrictEqual(printed, lines.map((l) => l.text),
      '脚本真实打印的行与 json.lines 对不上——有人绕开 report() 手写了打印行（或反过来漏印了一行）');
    // 打印面同样过默认拒绝：每一行说的域都得在注册表里，注册表里的六个域也都得被打印到。
    // 只在 verdicts 里有个判定、日志上一个字没有，读日志的人是看不见的。
    const audit = auditPanelIds(lines.map((l) => l.id).filter((x): x is string => !!x));
    assert.deepStrictEqual(audit.unknown, [], '打印里出现了注册表没登记的读数');
    assert.deepStrictEqual(audit.missing, [], `有域一行都没打印出来（注册表 ${HEALTH_DOMAINS.length} 个域）`);
    // 反向自检：凭空多印一行 → 两边立刻对不上（证明这条 deepStrictEqual 不是在比两个空数组）
    assert.notDeepStrictEqual([...printed, '[startup-check] PASS 内存档位 · ok（这条谁也没审）'], lines.map((l) => l.text));
    // 反向自检②：把一条没登记的 id 塞进 lines → 打印面这道闸捞得出来
    assert.deepStrictEqual(auditPanelIds([...lines.map((l) => l.id).filter((x): x is string => !!x), 'memTier']).unknown, ['memTier']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：任务不存在且无锁 → SKIP「未安装态」、退出码 0（不假绿也不冤枉）', async () => {
  const { SKIP_MARKER_RE } = await import(new URL('../../../../scripts/verify-counts.mjs', import.meta.url).href) as { SKIP_MARKER_RE: RegExp };
  const dir = tmpRoot();
  try {
    const { code, json, err } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(code, 0);
    assert.ok(typeof json.skip === 'string' && json.skip.includes('未安装态'), `应报未安装态，实测 ${JSON.stringify(json.skip)}`);
    assert.ok(SKIP_MARKER_RE.test(err), 'verify 必须识别启动链原有的 SKIP 行');
    assert.strictEqual((json.lines as { text: string }[])[0]?.text, err.split(/\r?\n/)[0], '未验标记不得额外增加一行而破坏逐行对账');
    assert.strictEqual(json.pass, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：任务在、锁 pid 已死 → lockPid=false、退出码 1', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: 99999999, startedAt: 1, heartbeatAt: Date.now() });
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(json.lockPid, false);
    assert.strictEqual(json.task, true);
    assert.strictEqual(json.pass, 3);
    assert.strictEqual(code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：任务在、pid 活但心跳 61s 前 → heartbeat=false、退出码 1', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() - 61_000 });
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(json.heartbeat, false);
    assert.strictEqual(json.lockPid, true);
    assert.strictEqual(code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— P4 · 锁判据统一到 scripts/supervisor-policy.mjs 的 lockVerdict（2026-09-07 真机事故那一把尺）——
test('P4 startup-check --dry：2026-09-07 事故形状（pid 真活着、心跳停了 8074 秒）→ lockPid 也判 false', () => {
  const dir = tmpRoot();
  const sleeper = spawnSleeper();
  try {
    // 旧判据只问「这个 pid 还活着吗」→ 活着 → lockPid=true。那正是那次卡两个多小时的真凶：
    // pid 被系统回收给了别的进程，锁却还被当成「有活着的监督器占着」。
    writeLock(dir, { pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() - 8_074_000 });
    const stale = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(stale.json.lockPid, false, 'pid 活着 ≠ 持锁者还在服务——判据已统一到 lockVerdict');
    assert.strictEqual(stale.json.heartbeat, false);
    assert.strictEqual(stale.json.pass, 2);
    assert.strictEqual(stale.code, 1);

    // 同一个活 pid，只把心跳改成刚写过 → 两条都回绿：证明上面那条红是**心跳**判出来的，不是 pid 不存在之类的别的原因
    writeLock(dir, { pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() });
    const fresh = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(fresh.json.lockPid, true);
    assert.strictEqual(fresh.json.heartbeat, true);
    assert.strictEqual(fresh.code, 0);
  } finally {
    sleeper.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry：心跳 70s（过了 60s 新鲜线、没到 120s 接管线）→ heartbeat 红而 lockPid 仍绿（两把尺各管各的）', () => {
  const dir = tmpRoot();
  const sleeper = spawnSleeper();
  try {
    writeLock(dir, { pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() - 70_000 });
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(json.heartbeat, false, '60 秒新鲜线照旧判红——统一判据没有把这一段放宽');
    assert.strictEqual(json.lockPid, true, '120 秒接管线还没到，持锁者仍按「在服务」算');
    assert.strictEqual(code, 1);
    // 心跳 130s：过了接管线，两条一起红
    writeLock(dir, { pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() - 130_000 });
    const over = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(over.json.lockPid, false);
    assert.strictEqual(over.json.heartbeat, false);
  } finally {
    sleeper.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：健康端点不是 200 → health=false、退出码 1', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '0' });
    assert.strictEqual(json.health, false);
    assert.strictEqual(json.pass, 3);
    assert.strictEqual(code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：旧格式锁（无 heartbeatAt）→ heartbeat 按未过期处理，与 /api/health 同口径不误判', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: Date.now() - 8 * 3600_000 });
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(json.heartbeat, true);
    assert.strictEqual(json.pass, 4);
    assert.strictEqual(code, 0);
    // P4 补的那一句：布尔照旧算「过」（不误判、不制造假红），但四值如实报 unverified，
    // 并落一条软报——绝不再让「拿绿色冒充未验」这件事无声无息。
    // 「STRICT=1 时它会升红」这句上一轮是**没验过的**（第 2 轮把 unverified 整档移出 STRICT_SOFT_KINDS
    // 之后，它实际已经不升红了）。这一轮给老格式锁单开了 config 档，并在下面
    // 「老格式锁在 STRICT 下升红」那条用例里端到端验过（退 1），这句才重新成立。
    assert.strictEqual((json.verdicts as Record<string, string>).heartbeat, 'unverified');
    assert.ok(softIds(json).includes('heartbeat'), `老格式锁必须落一条软报，实测软报：${JSON.stringify(json.soft)}`);
    assert.strictEqual((json.soft as { id: string; kind: string }[]).find((s) => s.id === 'heartbeat')!.kind, 'config',
      '老格式锁归 config 档（版本/配置造出来的），不跟「探不到磁盘」共用 unverified 档');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：有意停止旗标 backend.stop 在场 → SKIP「有意停止」、退出码 0', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: 99999999, startedAt: 1, heartbeatAt: 1 });
    fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8');
    const { code, json } = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '0' });
    assert.ok(typeof json.skip === 'string' && json.skip.includes('有意停止'), `应尊重有意停止，实测 ${JSON.stringify(json.skip)}`);
    assert.strictEqual(code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T91 startup-check --dry：STRICT=1 时未安装态改判失败（装完即可当硬门禁用，SKIP 不再冒充绿）', () => {
  const dir = tmpRoot();
  try {
    const { code, json } = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_STRICT: '1',
    });
    assert.ok(typeof json.skip === 'string' && json.skip.length > 0, 'SKIP 原因仍要如实打印');
    assert.strictEqual(code, 1, 'STRICT 下 SKIP 一律改判失败');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 2026-09-09 收官轮 · 启动链汇总行的**两副面孔**要跟 STRICT 真值逐字对账。
 * SKIP 路径下那一行只有两句话：`未验（STRICT 已开 → 判失败）` 与 `未验（本次跳过·不算绿）`。
 * 上一版闸⑧对它只有一条「匹配得上正则」的要求，两句都匹配得上——于是印哪一句都行。
 * 自己真注入实测（B2）：把那行 JSON 里的 `strict: STRICT` 写死成 `false`，三份门禁 85/85 全绿，
 * 因为**当时没有任何一条用例在 STRICT 开着的时候把行喂进闸里**。这条就是补那个空档：
 *   · 两副面孔各真跑一趟，逐字断言印的是哪一句；
 *   · 那行 JSON 自报的 strict 必须等于夹具设的那一个（同 assertCountsMatchJson 那条纪律：
 *     真值不许自己说谎，期望值从夹具来、不从脚本的产出反推）；
 *   · 再把行喂进闸⑧，两侧都必须干净。
 */
test('P4 startup-check --dry：SKIP 汇总行的两副面孔跟 STRICT 真值逐字对账（含闸⑧两侧）', async () => {
  const dir = tmpRoot();
  const reg = await lineGate();
  try {
    for (const [strict, wantTail] of [['', '本次跳过·不算绿'], ['1', 'STRICT 已开 → 判失败']] as [string, string][]) {
      const { json } = runDry(dir, {
        OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0',
        OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
        OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
        OWLAGENT_STARTUP_CHECK_STRICT: strict,
      });
      assert.strictEqual(json.strict, strict === '1',
        `那行 JSON 自报的 strict 必须等于夹具设的那一个（真值不许自己说谎），实测 ${JSON.stringify(json.strict)}`);
      const lines = json.lines as { id: string | null; text: string }[];
      const row = lines.find((l) => l.id === null && l.text.includes('启动链 未验'))!;
      assert.ok(row, `STRICT=${strict || '（关）'}：SKIP 路径该有一行「启动链 未验（…）」`);
      assert.strictEqual(row.text, `[startup-check] 启动链 未验（${wantTail}）`,
        `STRICT=${strict || '（关）'}：这一行的括注必须是「${wantTail}」，实测：${row.text}`);
      const counts = countsOf(json, reg);
      const truth = truthOf(json, counts);
      assert.deepStrictEqual(reg.auditLineShapes(json.lines, json.verdicts, { skip: true, ...truth }).bad, [],
        `STRICT=${strict || '（关）'}：真跑出来的行有对不上的`);
      // 反向自检：把这一行换成**另一副面孔**（它照旧匹配得上登记在册的形态）必须当场红
      const other = strict === '1' ? '本次跳过·不算绿' : 'STRICT 已开 → 判失败';
      const flipped = lines.map((l) => (l === row ? { id: null, text: `[startup-check] 启动链 未验（${other}）` } : l));
      assert.ok(reg.auditLineShapes(flipped, json.verdicts, { skip: true, ...truth }).bad.length > 0,
        `STRICT=${strict || '（关）'}：换成另一副面孔必须红（匹配得上正则 ≠ 说的是真话）`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ═══ P4 · 数据面段（备份 / 磁盘）：任何平台、任何安装态都算 ═══

test('P4 startup-check --dry：备份五态（ok / overdue / error / warn / off）判定与退出码', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' };
    const table: [string, string, number][] = [
      ['ok', 'pass', 0],
      ['overdue', 'soft', 0], // 超期是配置/口味类：打印软报、退 0，绝不把门禁弄成天天假红
      ['error', 'hard', 1], // 开着备份、上一轮真跑失败且没落成包＝机器自己坏了
      ['warn', 'soft', 0], // 包落成了、只是附带的仓库快照没做完＝不判红
      ['off', 'soft', 0],
      ['none', 'unverified', 0], // 读不到就说读不到，绝不当成健康
    ];
    for (const [fake, want, wantCode] of table) {
      const { code, json } = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: fake });
      assert.strictEqual(json.backup, want, `备份 ${fake} 应判 ${want}`);
      assert.strictEqual((json.verdicts as Record<string, string>).backup, want);
      assert.strictEqual(code, wantCode, `备份 ${fake} 的退出码应是 ${wantCode}`);
      if (want === 'hard') assert.ok(hardIds(json).includes('backup'));
      if (want === 'soft' || want === 'unverified') assert.ok(softIds(json).includes('backup'));
    }
    // STRICT 下软报一律升红（与 SKIP 升红同一把尺）
    const strict = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'overdue', OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.strictEqual(strict.code, 1, 'STRICT=1 时超期升红');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry：磁盘五档（ok / tight / low / critical / unknown）判定与退出码', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok' };
    const table: [string, string, number][] = [
      ['ok', 'pass', 0],
      ['tight', 'soft', 0], // 比率低但绝对量宽裕：一条不丢，但不判红（开发机常年如此，硬红会把门禁弄失信）
      ['low', 'soft', 0],
      ['critical', 'hard', 1], // 再写就可能丢东西了
      ['unknown', 'unverified', 0], // 探不到就说不知道，绝不拿 0 冒充盘满
    ];
    for (const [fake, want, wantCode] of table) {
      const { code, json } = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_DISK: fake });
      assert.strictEqual(json.disk, want, `磁盘 ${fake} 应判 ${want}`);
      assert.strictEqual(code, wantCode, `磁盘 ${fake} 的退出码应是 ${wantCode}`);
    }
    const strict = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'low', OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.strictEqual(strict.code, 1, 'STRICT=1 时低水位升红');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry：SKIP 路径下数据面段照样出真值（备份/磁盘跟计划任务、跟 Windows 毫无关系）', () => {
  const dir = tmpRoot();
  try {
    const { code, json } = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0', // 未安装态 → SKIP
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'low',
    });
    assert.ok(typeof json.skip === 'string' && json.skip.includes('未安装态'));
    assert.strictEqual(json.pass, 0, '启动链段照旧「未验」（旧语义一字未改）');
    assert.strictEqual(json.backup, 'pass', 'SKIP 也不许把备份断言一起吞掉');
    assert.strictEqual(json.disk, 'soft', 'SKIP 也不许把磁盘断言一起吞掉');
    assert.strictEqual(json.dataPass, 1);
    assert.strictEqual(code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry：硬红即使在 SKIP 路径也判红（机器真坏了跟装没装计划任务无关）', () => {
  const dir = tmpRoot();
  try {
    const err = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'error',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    });
    assert.ok(typeof err.json.skip === 'string' && err.json.skip.length > 0, 'SKIP 原因照旧如实给出');
    assert.strictEqual(err.json.backup, 'hard');
    assert.strictEqual(err.code, 1, '硬红在 SKIP 路径下也判红');
    // 反向：同一条 SKIP 路径，把备份换成正常 → 退 0。证明上面那个 1 是**硬红**判出来的，不是 SKIP 本身
    const okRun = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    });
    assert.strictEqual(okRun.code, 0);
    // 磁盘 critical 同理（另一条独立的硬红判据也真在起作用）
    const crit = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'critical',
    });
    assert.strictEqual(crit.code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry：不设伪造时读数据根里的真备份文件（缺文件＝从没落过包，坏文件/空文件＝读不出，三者分得开）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' };
    // ① 一个备份文件都没有：按 backup-scheduler 的缺省口径算（2026-09-19 起关着、从没真落过包 ⇒ 开关关着 ⇒ 软报）
    assert.strictEqual(runDry(dir, base).json.backup, 'soft');
    // ② 刚落过包 ⇒ pass
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '' }), 'utf8');
    assert.strictEqual(runDry(dir, base).json.backup, 'pass');
    // ③ 上一轮没落成包 ⇒ hard（同一份状态文件，只翻 lastPackedAt/lastError 这两个事实）
    fs.writeFileSync(path.join(dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now - 3600_000, lastError: '写盘失败' }), 'utf8');
    assert.strictEqual(runDry(dir, base).json.backup, 'hard');
    // ④ 状态文件坏了 ⇒ unverified（「读不出」绝不当成「坏了」，也绝不当成「好着」）
    fs.writeFileSync(path.join(dir, 'backup-state.json'), '{这不是 json', 'utf8');
    assert.strictEqual(runDry(dir, base).json.backup, 'unverified');
    // ⑤ 空文件（0 字节／全空白）＝半写事故，同样 unverified——与后端 /system/health 的四态口径逐字对齐，
    //    两份实现绝不许对同一份文件给出相反结论（2026-09-08 返工前：脚本 unverified、路由 pass/soft）
    for (const blank of ['', '   \n\t ']) {
      fs.writeFileSync(path.join(dir, 'backup-state.json'), blank, 'utf8');
      assert.strictEqual(runDry(dir, base).json.backup, 'unverified', `状态文件写成 ${JSON.stringify(blank)} 应判 unverified`);
    }
    fs.writeFileSync(path.join(dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'backup-settings.json'), '', 'utf8');
    assert.strictEqual(runDry(dir, base).json.backup, 'unverified', '设置文件是空文件也算半写事故');
    // 还原成好文件 ⇒ 回 pass（证明上面几条 unverified 不是「这条路永远 unverified」）
    fs.writeFileSync(path.join(dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    assert.strictEqual(runDry(dir, base).json.backup, 'pass');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 9 · STRICT 升红范围。
 * 2026-09-08 实测：`STRICT=1 + FAKE_DISK=unknown` → 退 1、`STRICT=1 + FAKE_DISK=tight` → 退 1。
 * 磁盘域的 why 自己写着「开发机常年紧张，硬红会把门禁弄失信」，却在 STRICT 里把 tight 升红；
 * 「探不到＝未验」升红更直接违背 disk-monitor.ts 的既有诚实口径（探不到就 known:false、按 ok 处理、绝不吓人）——
 * 把「不知道」当成「坏了」去红，和当成绿一样是错判。
 * 现在按分级升：config / signal 升，noise（tight）与 unverified 不升。**报还是照报**，一条不少。
 */
test('P4 startup-check --dry：STRICT 只把该盯的软报升红（tight 与未验不升，low/超期/开关关着升）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_STRICT: '1' };
    /** [FAKE_BACKUP, FAKE_DISK, 期望退出码, 说明] */
    const table: [string, string, number, string][] = [
      ['ok', 'ok', 0, '都好'],
      ['ok', 'tight', 0, 'tight＝比率低但绝对量宽裕，噪声档，STRICT 也不升红'],
      ['ok', 'unknown', 0, '探不到＝不知道，绝不当成坏了'],
      ['ok', 'low', 1, 'low 是真信号，STRICT 下升红'],
      ['overdue', 'ok', 1, '超期是配置档，STRICT 下升红'],
      ['off', 'ok', 1, '开关关着也是配置档'],
      ['warn', 'ok', 1, '上轮落成了包但有附带提示＝信号档'],
      ['none', 'ok', 0, '备份读不出＝未验，不升红'],
      ['error', 'ok', 1, '硬红跟 STRICT 无关，本来就红'],
    ];
    for (const [backup, disk, wantCode, why] of table) {
      const { code, json } = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: backup, OWLAGENT_STARTUP_CHECK_FAKE_DISK: disk });
      assert.strictEqual(code, wantCode, `STRICT + backup=${backup} + disk=${disk} 应退 ${wantCode}（${why}），实测软报 ${JSON.stringify(json.soft)}`);
      // 不升红 ≠ 不报：该落的软报一条都不许少（铁律 0——收窄的只是「升不升红」，不是「报不报」）
      if (disk === 'tight' || disk === 'unknown') {
        assert.ok((json.soft as { id: string }[]).some((s) => s.id === 'disk'), `disk=${disk} 仍要落一条软报，实测 ${JSON.stringify(json.soft)}`);
      }
      if (backup === 'none') {
        assert.ok((json.soft as { id: string }[]).some((s) => s.id === 'backup'), '备份读不出仍要落一条软报');
      }
    }
    // 不开 STRICT 时全都退 0（证明上面那些 1 是 STRICT 判出来的，不是这些档本身就红）
    for (const [backup, disk] of [['overdue', 'ok'], ['off', 'ok'], ['warn', 'ok'], ['ok', 'low']] as [string, string][]) {
      const { code } = runDry(dir, {
        OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: backup, OWLAGENT_STARTUP_CHECK_FAKE_DISK: disk,
      });
      assert.strictEqual(code, 0, `不开 STRICT 时 backup=${backup} disk=${disk} 应退 0`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 另修 · `--dry` 的伪造开关写错值原先**静默回落**（FAKE_BACKUP 回落成读真文件、FAKE_DISK 回落成「探不到」），
 * 用例照样绿，人却以为验的是自己写的那一档——这就是假绿的做法。现在认不得的取值当场退 2。
 * 顺带钉住文件头那份取值枚举：漏了实现里真有、用例也真用的 `warn` 档（上一轮就漏了）。
 */
test('P4 startup-check --dry：伪造开关写错值当场报错退 2，绝不静默回落；六档取值一个不漏', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' };
    for (const [key, bad] of [
      ['OWLAGENT_STARTUP_CHECK_FAKE_BACKUP', 'okk'],
      ['OWLAGENT_STARTUP_CHECK_FAKE_DISK', '低'],
    ] as [string, string][]) {
      const r = runDry(dir, { ...base, [key]: bad });
      assert.strictEqual(r.code, 2, `${key}=${bad} 应当场退 2，实测 ${r.code}`);
      assert.ok(r.err.includes(key) && r.err.includes('不是认得的取值'), `要说清哪个开关写错了，实测 stderr：${r.err.slice(0, 200)}`);
    }
    // 六档取值全都认得（含文件头上一轮漏掉的 warn），且各判各的档
    const want: [string, string][] = [['ok', 'pass'], ['overdue', 'soft'], ['error', 'hard'], ['warn', 'soft'], ['off', 'soft'], ['none', 'unverified']];
    for (const [fake, verdict] of want) {
      const r = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: fake, OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
      assert.strictEqual(r.code === 2, false, `FAKE_BACKUP=${fake} 必须是认得的取值（文件头的枚举漏了它就会红）`);
      assert.strictEqual(r.json.backup, verdict, `FAKE_BACKUP=${fake} 应判 ${verdict}`);
    }
    for (const fake of ['ok', 'tight', 'low', 'critical', 'unknown']) {
      const r = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: fake });
      assert.strictEqual(r.code === 2, false, `FAKE_DISK=${fake} 必须是认得的取值`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 10 · 「用户有意停机」这条最该秒退的路，不许先等一次外部子进程。
 * 上一轮 `const task = taskPresent()` 被挪到了两条 skip 判断之前，于是 backend.stop 在场时
 * 也要先跑一次 schtasks（最长 20 秒）。现在挪回 skip 之后，skip 路径的 autostart 事实用 registered:null。
 * --dry 里 taskPresent() 只读环境变量，所以这条**不靠计时**判，靠一个只有「压根没查」才会出现的读数：
 * FAKE_TASK=1 摆在那儿，autostart 却必须是 unverified（查了的话它会是 pass）。
 */
test('P4 startup-check --dry：有意停止旗标在场时压根不查计划任务（FAKE_TASK=1 也判未验，不是 pass）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8');
    const stopped = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.ok(typeof stopped.json.skip === 'string' && stopped.json.skip.includes('有意停止'));
    assert.strictEqual(stopped.json.task, null, '启动链段的布尔键照旧是 null（T91 语义一字未改）');
    assert.strictEqual((stopped.json.verdicts as Record<string, string>).autostart, 'unverified',
      '这条路上压根没查计划任务——「没查」不是「查了没有」，更不是 pass');
    // 反向自检：拿掉旗标，同样的 FAKE_TASK=1 → autostart 立刻变 pass。
    // 证明上面那条 unverified 是「没查」换来的，不是这一档永远未验。
    fs.rmSync(path.join(dir, 'backend.stop'), { force: true });
    const normal = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual((normal.json.verdicts as Record<string, string>).autostart, 'pass');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 另修 · 布尔与四值的落差要落软报，判据走注册表的 chainMismatch（**两个方向都查**）。
 *
 * 这里只端到端验方向①（老格式锁：布尔照旧算过、四值如实 unverified），外加一条「两份判据一致就不报」
 * 的反证。方向②（布尔说不过、四值却 pass）**造不出端到端夹具**——启动链那四个域的布尔与四值读的是
 * 同一批事实，boolean===false 蕴含 verdict≠pass（详见 health-domains.mjs 的 chainMismatch 头注）。
 * 那一半按真值表在 apps/backend/test/unit/health-domains.test.ts 上验，不在这里假装验过。
 */
test('P4 startup-check --dry：布尔与四值的落差要落软报（方向①端到端；一致时不报，证明不是空转）', () => {
  const dir = tmpRoot();
  try {
    // 方向①：老格式锁——布尔说过（按未过期处理），四值如实 unverified
    writeLock(dir, { pid: process.pid, startedAt: Date.now() - 8 * 3600_000 });
    const one = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(one.json.heartbeat, true, '布尔照旧算过（T91 语义一字未改，不制造假红）');
    assert.strictEqual((one.json.verdicts as Record<string, string>).heartbeat, 'unverified');
    const s1 = (one.json.soft as { id: string; text: string }[]).find((s) => s.id === 'heartbeat');
    assert.ok(s1, `方向①要落软报，实测软报：${JSON.stringify(one.json.soft)}`);
    assert.ok(s1!.text.includes('unverified'), `软报要把四值带出来，实测：${s1!.text}`);

    // 一致时不报：心跳 70s——布尔说不过（60s 新鲜线），四值也 hard。
    // 用它反证这条规则不是「凡是布尔 false 就落软报」的空转。
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() - 70_000 });
    const two = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(two.json.heartbeat, false);
    assert.strictEqual((two.json.verdicts as Record<string, string>).heartbeat, 'hard');
    assert.ok(!(two.json.soft as { id: string }[]).some((s) => s.id === 'heartbeat'),
      `两份判据一致就不该落软报，实测：${JSON.stringify(two.json.soft)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/**
 * 必修 4（第 4 轮）· **读数文案本身**的覆盖。
 *
 * 变异实测暴露的一整片盲区：`describe()` 里几乎每一条三元与 case 单独关掉，三份门禁都 61/61 全绿
 * （`f.alive ? ' 存活' : ' 已不在'`、`f.pid ?? '?'`、`f.ageMs < 0 ? '旧格式锁…' : 'Ns 前'`、
 *  `f.enabled ? '已开启' : '开关关着'`、`f.daysAgo === null ? '从没真落过包' : 'N 天前落过包'`、
 *  `f.packFailed ? '没落成包' : '落成了包但有附带提示'` …）。
 * 病因：打印面那道闸比的是「脚本真实打印的行」与「json.lines」——**两边都来自同一个 describe()**，
 * 文案怎么改两边都跟着改，逐字比对永远相等。判定面比的是四值，也不看文案。
 * 于是「面板上那句人话说得对不对」整片没人守，而那正是运维唯一会读的东西。
 *
 * 这条用例按事实矩阵**逐字钉住**每一支。挑的都是「读错了会让人做出相反判断」的支：
 * 「存活 / 已不在」「旧格式锁·不报心跳 / Ns 前」「已开启 / 开关关着」「没落成包 / 落成了包但有附带提示」。
 */
test('P4 startup-check --dry：每个域的读数文案逐字钉住（describe 的每一支都要有样本）', () => {
  const dir = tmpRoot();
  const sleeper = spawnSleeper();
  try {
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' };
    /** 取某个域那一行的「· 」之后那段读数（汇总行没有 id，取不到）。 */
    const readingOf = (json: Record<string, unknown>, id: string): string => {
      const l = (json.lines as { id: string | null; text: string }[]).find((x) => x.id === id);
      assert.ok(l, `没有 ${id} 那一行：${JSON.stringify((json.lines as { text: string }[]).map((x) => x.text))}`);
      const parts = l!.text.split(' · ');
      assert.ok(parts.length >= 2, `${id} 那一行没有读数段：${l!.text}`);
      return parts.slice(1).join(' · ');
    };
    /** 摆一次 SKIP 路径的夹具（backend.stop 在场 ⇒ 压根不查计划任务、也不探后端）。 */
    const skipRun = (lock: unknown | null, extra: Record<string, string> = {}): Record<string, unknown> => {
      fs.rmSync(path.join(dir, 'supervisor.lock'), { force: true });
      if (lock !== null) writeLock(dir, lock);
      fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8');
      const r = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', ...extra });
      assert.ok(typeof r.json.skip === 'string' && r.json.skip.length > 0, '这条要走 SKIP 路径');
      return r.json;
    };

    // —— supervisor：pid 有/无、活/死，三支各一个样本 ——
    const alive = skipRun({ pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() });
    assert.ok(readingOf(alive, 'supervisor').startsWith(`pid=${sleeper.pid} 存活 · `),
      `活 pid 要说「存活」，实测：${readingOf(alive, 'supervisor')}`);
    const dead = skipRun({ pid: 99999999, startedAt: 1, heartbeatAt: Date.now() });
    assert.ok(readingOf(dead, 'supervisor').startsWith('pid=99999999 已不在 · '),
      `死 pid 要说「已不在」（说成「存活」就会让人以为监督器还在跑），实测：${readingOf(dead, 'supervisor')}`);
    const noPid = skipRun({ startedAt: 1, heartbeatAt: Date.now() });
    assert.ok(readingOf(noPid, 'supervisor').startsWith('pid=? '),
      `锁里没有 pid 要如实写 pid=?，实测：${readingOf(noPid, 'supervisor')}`);
    // 锁里的 pid **不是整数**（半写的锁、被人手改过的锁）＝没有可用 pid，绝不把它原样当 pid 印出来
    //   （2026-09-08 第 7 轮返工补：复核实测把 `Number.isInteger(rec?.pid) ? rec.pid : null`
    //    改成 `rec?.pid ?? null` → 三份门禁 77/77 全绿，而读数行会印出 `pid=4242` 这种编出来的读数）。
    for (const badPid of ['4242', 1.5, true, {}, [7], null] as unknown[]) {
      const r = skipRun({ pid: badPid, startedAt: 1, heartbeatAt: Date.now() });
      assert.ok(readingOf(r, 'supervisor').startsWith('pid=? '),
        `锁里 pid=${JSON.stringify(badPid)} 不是整数 ⇒ 读数必须写 pid=?，实测：${readingOf(r, 'supervisor')}`);
    }
    const noLock = skipRun(null);
    assert.equal(readingOf(noLock, 'supervisor'), '数据根里没有 supervisor.lock（没部署监督器）');

    // —— heartbeat：老格式锁 / 有心跳 / 没有锁 ——
    const old = skipRun({ pid: sleeper.pid, startedAt: Date.now() - 8 * 3600_000 });
    assert.equal(readingOf(old, 'heartbeat'), '旧格式锁·不报心跳（按未过期处理，这一项实际未验）');
    const hb = skipRun({ pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() - 42_000 });
    assert.match(readingOf(hb, 'heartbeat'), /^4[12]s 前$/,
      `有心跳要报秒数（报成「旧格式锁」就会让人以为这台没升级），实测：${readingOf(hb, 'heartbeat')}`);
    assert.equal(readingOf(noLock, 'heartbeat'), '数据根里没有 supervisor.lock');

    // —— autostart / probe：SKIP 路径上这两支的读数必须分得开「没查」与「查了没有」——
    assert.ok(readingOf(alive, 'autostart').startsWith('本次没查计划任务 '),
      `有意停机这条路压根没查，实测：${readingOf(alive, 'autostart')}`);
    assert.equal(readingOf(alive, 'probe'), '本次没探（SKIP 路径）');
    fs.rmSync(path.join(dir, 'backend.stop'), { force: true });
    const notFound = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0' }); // 未安装态 ⇒ 也是 SKIP，但**查过了**
    assert.ok(readingOf(notFound.json, 'autostart').startsWith('查不到计划任务 '),
      `查了没有要说「查不到」，实测：${readingOf(notFound.json, 'autostart')}`);

    // —— backup：五种事实各自的文案（这几支读错，运维会做出相反的处置）——
    writeLock(dir, { pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() });
    const bk = (fake: string): string => readingOf(runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: fake }).json, 'backup');
    assert.equal(bk('ok'), '已开启·0 天前落过包·超期线 7 天');
    assert.equal(bk('overdue'), '已开启·30 天前落过包·超期线 7 天');
    assert.equal(bk('off'), '开关关着·从没真落过包·超期线 7 天');
    assert.equal(bk('error'), '已开启·0 天前落过包·超期线 7 天·上轮没落成包：打包时磁盘写入失败');
    assert.equal(bk('warn'), '已开启·0 天前落过包·超期线 7 天·上轮落成了包但有附带提示：仓库快照未完成（数据包正常）');
    assert.equal(bk('none'), '读不到备份状态（fake）');

    // —— disk：档位与来源都要出现在读数里 ——
    const dk = (fake: string): string => readingOf(runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_DISK: fake }).json, 'disk');
    assert.equal(dk('critical'), '按 critical 伪造（来源：fake）');
    assert.equal(dk('unknown'), '按「探不到」伪造（来源：fake）');
  } finally {
    sleeper.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 4（第 4 轮）· `readBackupFacts` 读**真文件**那条路的解析分支。
 * 变异实测：`enabled` 缺省、`overdueDays` 夹逼、`lastPackedAt/lastAt` 的 `|| 0`、`daysAgo` 的三元、
 * `overdue` 的 `||`、`packFailed` 的 `&&`、空文件/坏文件的两条文案 —— 单独关掉都是 61/61 全绿：
 * 上一轮只断言了四值（pass/soft/hard/unverified），没人看这条读数**说了什么**。
 */
test('P4 startup-check --dry：读真备份文件时每个解析分支都有样本（缺省/夹逼/半写/坏文件的文案逐字钉住）', () => {
  const dir = tmpRoot();
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' };
    const S = path.join(dir, 'backup-settings.json');
    const T = path.join(dir, 'backup-state.json');
    const reading = (): string => {
      const json = runDry(dir, base).json;
      const l = (json.lines as { id: string | null; text: string }[]).find((x) => x.id === 'backup')!;
      return l.text.split(' · ').slice(1).join(' · ');
    };
    const day = 86_400_000;
    const now = Date.now();

    // ① 设置里**没写 enabled** ⇒ 按 backup-scheduler 的缺省口径算（2026-09-19 起默认关闭）「开关关着」——
    //    两边缺省值必须一致：脚本说「开着」、后端却不备，就是拿读数骗人
    fs.writeFileSync(S, JSON.stringify({ overdueDays: 7 }), 'utf8');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now - 3 * day, lastError: '' }), 'utf8');
    assert.equal(reading(), '开关关着·3 天前落过包·超期线 7 天');
    // 显式 enabled:true ⇒ 才是「已开启」
    fs.writeFileSync(S, JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    assert.equal(reading(), '已开启·3 天前落过包·超期线 7 天');

    // ② overdueDays 夹逼在 [1, 90]；写不成数字回落 7（三条各一个样本）
    // ★ 口径与 apps/backend/src/admin/backup-scheduler.ts 的 clampInt 逐字对齐（Math.round(Number(v)) 之后夹 [1,90]，
    //   算不出数才回落 7）：所以 null 走的是 Number(null)===0 ⇒ 夹成 1，**不是**回落 7。这里钉的是两边一致的那个事实。
    for (const [raw, want] of [[999, 90], [0, 1], [-5, 1], ['abc', 7], [undefined, 7], [null, 1], [30, 30], ['12', 12]] as [unknown, number][]) {
      fs.writeFileSync(S, JSON.stringify({ enabled: true, overdueDays: raw }), 'utf8');
      assert.ok(reading().endsWith(`·超期线 ${want} 天`),
        `overdueDays=${JSON.stringify(raw)} 应夹成 ${want}，实测读数：${reading()}`);
    }

    // ③ 从没真落过包（状态里没有 lastPackedAt）⇒ 「从没真落过包」，而且判超期
    fs.writeFileSync(S, JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastError: '' }), 'utf8');
    assert.equal(reading(), '已开启·从没真落过包·超期线 7 天');
    assert.equal(runDry(dir, base).json.backup, 'soft', '从没落过包＝超期＝软报');

    // ④ 上一轮到底落没落成包：**同一句错误文案**，只翻 lastPackedAt 这个事实，文案与判定一起翻
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now - 3600_000, lastError: '写盘失败' }), 'utf8');
    assert.equal(reading(), '已开启·0 天前落过包·超期线 7 天·上轮没落成包：写盘失败');
    assert.equal(runDry(dir, base).json.backup, 'hard');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '写盘失败' }), 'utf8');
    assert.equal(reading(), '已开启·0 天前落过包·超期线 7 天·上轮落成了包但有附带提示：写盘失败');
    assert.equal(runDry(dir, base).json.backup, 'soft');
    // 没有 lastError 时**一个字都不许多**（`|| ''` 那条守卫松掉就会印出「上轮…：undefined」）
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now }), 'utf8');
    assert.equal(reading(), '已开启·0 天前落过包·超期线 7 天');

    // ⑤ 半写事故与坏文件的**原因文案**要分得开（四值都是 unverified，靠这句话才知道现场是什么）
    fs.writeFileSync(T, '', 'utf8');
    assert.equal(reading(), '读不到备份状态（备份状态是空文件（半写事故））');
    fs.writeFileSync(T, '{这不是 json', 'utf8');
    assert.equal(reading(), '读不到备份状态（备份状态读不懂）');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now }), 'utf8');
    fs.writeFileSync(S, '   \n\t ', 'utf8');
    assert.equal(reading(), '读不到备份状态（备份设置是空文件（半写事故））');
    fs.writeFileSync(S, '{坏的', 'utf8');
    assert.equal(reading(), '读不到备份状态（备份设置读不懂）');
    // 两个都坏：两条原因都要报出来（分号连起来），不许只报第一条
    fs.writeFileSync(T, '', 'utf8');
    assert.equal(reading(), '读不到备份状态（备份设置读不懂；备份状态是空文件（半写事故））');

    // ⑥ 数据根压根不在 ⇒ 「数据根不在」（跟「文件坏了」是两回事）
    const gone = path.join(dir, '不存在的数据根');
    const r = runDry(gone, base);
    const gl = (r.json.lines as { id: string | null; text: string }[]).find((x) => x.id === 'backup')!;
    assert.equal(gl.text.split(' · ').slice(1).join(' · '), '读不到备份状态（数据根不在）');
    assert.equal(r.json.backup, 'unverified');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 4（第 4 轮）· **非 --dry** 那一趟的 `readDiskFacts`：真走 statfs 自量。
 * 变异实测：`if (DRY) return {known:false…}`、`healthBody && typeof healthBody === 'object'`、
 * `d && … && d.known === true && typeof d.tier === 'string'`、`if (tier === null)` 这一整段
 * 单独关掉都是 61/61 全绿——因为所有夹具都在 --dry 下、且都设了 FAKE_DISK，那条路从来没跑过。
 * 这里真跑一次不带 --dry 的（摆上 backend.stop 走 SKIP，所以不会起 schtasks、也不会发 HTTP），
 * 并且**不设 FAKE_DISK**，让它落到 statfs 自量那一支。
 */
test('P4 startup-check（非 --dry）：不设伪造时真走 statfs 自量，读数带余量数字与来源', () => {
  const dir = tmpRoot();
  try {
    fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8');
    const r = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        OWLAGENT_APP_DATA: dir,
        OWLAGENT_STARTUP_CHECK_STRICT: '',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
        // ← 刻意不设 FAKE_DISK：那条路才会落到「后端探不通 ⇒ statfs 自量」
        OWLAGENT_STARTUP_CHECK_FAKE_DISK: '',
      },
    });
    const out = String(r.stdout || '');
    const line = out.split(/\r?\n/).find((l) => l.includes('磁盘水位'));
    assert.ok(line, `非 --dry 的 stdout 上要有磁盘那一行，实测：${out.slice(0, 600)}`);
    assert.ok(/剩 \d+(\.\d+)?GB \/ \d+(\.\d+)?GB · 档位 (ok|tight|low|critical)/.test(line!),
      `statfs 自量要报出真余量与档位（这条路一旦短路成「--dry 不量真实磁盘」，数字就没了），实测：${line}`);
    assert.ok(line!.includes('来源：statfs 自量（后端探不通）'),
      `读数要说清这个数字是自量来的、不是后端给的，实测：${line}`);
    assert.ok(!line!.includes('--dry 不量真实磁盘'), `非 --dry 那一趟绝不许走 --dry 的短路，实测：${line}`);
    assert.strictEqual(r.status, 0, `这组夹具应退 0（SKIP + 备份 ok + 真盘一般不会 critical），实测 ${r.status}／${out.slice(0, 400)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 必修 1 · 打印通道（第 5 轮返工：**把每一条「提前放行」逐条署名**）
//
// 判据形态的账（每一轮都是被复核当场打穿之后才升级的）：
//   1~2 轮 白名单**正则**          → 换个写法就穿（`console?.log`、`process['stdout'].write`）；
//   3~4 轮 白名单 **AST 节点种类**  → 换个节点种类就穿；
//   5 轮   兜底翻成**默认拒绝**     → 兜底本身是对的，可**值走不到兜底**：
//          那条「未识别 ⇒ 违例」写在 `if (ts.isIdentifier(n) && isValueRef(n))` 里面，
//          而 isValueRef 把**属性名**整根排除、declared 是**全文件一张平表**、matchPath 用
//          `startsWith('X.')` 把已登记名字的**整棵子树**放行。于是第 4 轮复核这几条整条穿过
//          （三份门禁 69/69 全绿，真机 `node scripts/startup-check.mjs` 一趟真印出伪造行）：
//            · `''.constructor.constructor('return globalThis')().console.log(…)`（一个自由标识符都没有）
//            · `(function(){}).constructor('return process')().stdout.write(…)`
//            · `lines.constructor.constructor(…)`（lines 在平表里 ⇒ 整棵子树免审）
//            · `function 壳(structuredClone){} ; structuredClone.constructor(…)`（死形参给全局发通行证）
//
// 这一轮不再只加一种形状，而是把**每一条放行**变成逐条署名的决定。判据由六张白名单收口，
// 表外一律违例（本函数里**没有**「认不出就当没问题」那一支）：
//   ① **import 白名单**：模块说明符 + 绑定名都要登记；
//   ② **能力根的成员路径白名单**（MEMBER_GUARDED）：改成**逐字全等**，不再 `startsWith` 放整棵子树——
//      `Number.constructor`、`process.stdout.write` 这一族当场落地；
//   ③ **自由标识符白名单**，而且「本文件声明过」改成**按词法作用域链**查（scopeDeclares）：
//      死形参 / 内层解构只在它自己那层作用域里算数，别处用同名全局照旧违例；
//   ④ **属性名白名单**（ALLOWED_MEMBERS，本轮新增·这一条堵的是第 4 轮那四族）：
//      `a.b` 的 b、`a['b']` 的 'b' 都要登记。`constructor` / `__proto__` / `stdout` / `getPrototypeOf`
//      一个都不在表里，所以「从任意值走到任意能力」的那一步走不出去；
//      非字面量下标 `a[expr]` 另按 ALLOWED_DYNAMIC_BASES 逐处登记；
//   ⑤ **成员链的根**必须是标识符；根不是标识符（字面量 / 函数表达式 / 类表达式…）时只认
//      ALLOWED_NONID_ROOT_KINDS 那两种「本文件自己造出来的值」，逗号表达式明确排除在外；
//   ⑥ **出字点逐字登记**（ALLOWED_PRINT_CALLS，本轮新增）：全文件所有 console.* 调用的
//      「宿主名｜调用原文」多重集必须与登记表**逐字全等**——
//      在真宿主 emit / fakeValue 里多写一句、或把 emit 里的 `console.log(s)` 改成
//      `console.log(String(s).replace('UNVERIFIED','PASS'))`，都当场对不上；
//   ⑦ **写入逐处登记**（ALLOWED_WRITES）+ **属性赋值白名单**（ALLOWED_PROP_ASSIGN）：
//      堵的是「印之前先把 lines[] 改一遍」。★ 2026-09-09 收官接力轮扩了一次：
//      上一版只认 `n.operatorToken.kind === EqualsToken` 且只认成员左值，于是
//      `lines[0].text += …` / `lines[0].id ||= …` / `probeFact.status++` / 解构赋值 **整类静默**
//      （本轮真注入 C1/C2/C3/C5 四条全绿；D2 那一条三份门禁 86/86 全绿）。
//      现在不挑运算符：**任何一次写进已有绑定的操作**都要在登记表里逐字署名（今天 9 处）；
//   ⑧ 出字宿主 say / emit / fakeValue / finish 每人只准 1 处**顶层**声明（比的是节点身份，不是名字）；
//      say(…) 只准在 finish 的 if (DRY) 里、实参只准 JSON.stringify(…)；
//      emit(…) 只准是 `for (const l of lines) emit(l.text)` 那个注册表驱动的循环；
//   ⑨ **子进程调用逐字登记**（ALLOWED_SPAWN_CALLS）；动态 import 只认登记的那一处；文件解析不出来 ⇒ 违例。
//      ★ 2026-09-09 收官接力轮改的：上一版只在「第三实参恰好是对象字面量」时才去看有没有 stdio，
//      于是 `const so = { stdio: 'inherit' }; spawnSync(…, so)` 与 `{ ['std'+'io']: 'inherit' }` 两条
//      整条静默（B1/B2）——那真机上就是一条继承终端的打印通道，
//      挪到非 --dry 的非 SKIP 尾巴上三份门禁 86/86 全绿（D1）。现在连实参一起逐字钉住。
//
// **它挡不住什么（真注入试过、确实认不出，不许当成「盯住了」）**：
//   · 这道闸**只解析 scripts/startup-check.mjs 一个文件**。被它 import 的两个同级模块
//     （./health-domains.mjs / ./supervisor-policy.mjs）自 2026-09-09 收官接力轮起**另有一道闸**：
//     下面那条「同级模块的出字面」用例按**能力步**默认拒绝（import / 能力根标识符 /
//     能力步属性名 / 非字面量下标的基，四样逐样登记）。它不是把这六张白名单搬过去：
//     那两个文件是纯数据注册表，逐个签掉它们的**普通字段名**是往不该报的地方报。
//     所以那边仍然接不住的是：那两个文件里**普通属性名没有白名单**；
//   · 它审的是**源码结构**，不审**内容真伪**：往 report() 的 lines[] 里 push 一条编造的读数，
//     源码上就是一次合规的 `lines.push(…)`，findings=0。那一维交给运行时的
//     scripts/health-domains.mjs 的 auditLineShapes（默认拒绝闸⑧：id 与文案里的名字必须对得上、
//     判定标记必须逐字等于 verdicts 里的那一个）与本文件的非 --dry 端到端夹具；
//   · 读数正文（` · ` 后面那段）改一个字，源码闸认不出——那一维靠「读数文案逐字钉住」那条用例
//     与非 --dry ≡ --dry 的逐字比对。
// ═══════════════════════════════════════════════════════════════════════════

/** 一条违例。 */
interface Finding { line: number; text: string; why: string }

/** import 白名单：模块说明符 → 允许的本地绑定名。 */
const ALLOWED_IMPORTS = new Map<string, string[]>([
  ['node:fs', ['fs']],
  ['node:os', ['os']],
  ['node:path', ['path']],
  ['node:url', ['pathToFileURL']],
  ['node:child_process', ['spawnSync']],
  ['./supervisor-policy.mjs', ['lockVerdict']],
  ['./health-domains.mjs', ['baseRegistry']],
]);
/**
 * 能力根 → 允许的成员路径（**已知合规的清单**，不是「已知违规」的清单）。
 * 2026-09-08 第 5 轮返工：匹配由 `startsWith(a + '.')`（放整棵子树）改成**逐字全等**——
 * 上一版 `Number.constructor('return globalThis')()` 因为 `Number` 登记过就整族免审。
 * 裸名字（Number / String / fetch…）写成与名字同名的一条，表示「可以整个拿来当值用」。
 */
const MEMBER_GUARDED = new Map<string, string[]>([
  ['process', [
    'process.argv.includes', 'process.env', 'process.platform', 'process.pid', 'process.exit', 'process.kill',
    // 读环境变量也逐条登记（属性名那道闸④管 X 这个名字，这里管「process.env.X 这条链本身在不在册」）
    'process.env.OWLAGENT_STARTUP_CHECK_STRICT', 'process.env.OWLAGENT_AUTOSTART_TASK_NAME',
    'process.env.OWLAGENT_PORT', 'process.env.OWLAGENT_APP_DATA',
    'process.env.OWLAGENT_STARTUP_CHECK_REGISTRY', 'process.env.OWLAGENT_STARTUP_CHECK_FAKE_TASK',
    // ★ FAKE_HEALTH / FAKE_DISK / FAKE_BACKUP / FAKE_STATFS 都不在这张表里：它们一律经 fakeValue(name, …)
    //   走 process.env[name] 那条**已登记的动态下标**（ALLOWED_DYNAMIC_BASES），
    //   顺带吃到「认不得的取值当场退 2」。这张表只登记本文件真的写成 process.env.X 的那几个。
  ]],
  ['fs', ['fs.existsSync', 'fs.readFileSync', 'fs.statfsSync']],
  ['os', ['os.homedir']],
  ['path', ['path.join', 'path.resolve']],
  ['Math', ['Math.floor', 'Math.max', 'Math.min', 'Math.round']],
  ['Number', ['Number', 'Number.isFinite', 'Number.isInteger']],
  ['JSON', ['JSON.parse', 'JSON.stringify']],
  ['Object', ['Object.keys']],
  ['Date', ['Date.now']],
  ['String', ['String']],
  ['Map', ['Map']],
  ['Set', ['Set']],
  ['AbortSignal', ['AbortSignal.timeout']],
  ['fetch', ['fetch']],
  ['undefined', ['undefined']],
  ['pathToFileURL', ['pathToFileURL']],
  ['spawnSync', ['spawnSync']],
  ['lockVerdict', ['lockVerdict']],
  ['baseRegistry', ['baseRegistry']],
]);
/**
 * **属性名白名单**（2026-09-08 第 5 轮返工新增）。`a.b` 的 b、`a['b']` 的 'b' 都要在这张表里。
 * 为什么这一条才是第 4 轮那四族的落点：JS 里从**任意一个值**走到**任意一种能力**，中间必然要经过
 * 一个属性名（`constructor` / `__proto__` / `stdout` / `getPrototypeOf` / `console`…）。
 * 判据从「哪个名字能当根」扩到「哪个名字能当属性」之后，`''.constructor.constructor(…)`、
 * `(function(){}).constructor(…)`、`lines.constructor.constructor(…)`、`structuredClone.constructor(…)`
 * 四族一起落地——它们的共同点正是那一步 `.constructor`。
 * 这张表是**本文件此刻真的用到的每一个属性名**（少一个就红，多一个也要在这里署名）。
 */
const ALLOWED_MEMBERS = new Set<string>([
  // 环境变量名（process.env.X 里的 X）
  'OWLAGENT_APP_DATA', 'OWLAGENT_AUTOSTART_TASK_NAME', 'OWLAGENT_PORT',
  'OWLAGENT_STARTUP_CHECK_FAKE_TASK',
  'OWLAGENT_STARTUP_CHECK_REGISTRY', 'OWLAGENT_STARTUP_CHECK_STRICT',
  // 本文件自己造的读数字段
  'ageMs', 'alive', 'backup', 'body', 'checkKey', 'daysAgo', 'detail', 'disk', 'enabled',
  'exists', 'from', 'health', 'heartbeat', 'heartbeatAt', 'id', 'known', 'label', 'lastAt',
  'lastError', 'lastPackedAt', 'lockPid', 'okv', 'overdueDays', 'packFailed', 'pid', 'present',
  'readable', 'rec', 'registered', 'segment', 'state', 'status', 'take', 'task', 'text',
  'tier', 'unknown', 'value', 'why',
  // Node / 标准库里用到的成员
  'argv', 'bavail', 'blocks', 'bsize', 'code', 'env', 'error', 'exit', 'existsSync', 'href',
  'homedir', 'json', 'kill', 'kind', 'log', 'parse', 'pid', 'platform', 'readFileSync', 'statfsSync',
  'stringify', 'timeout',
  // 数组 / 字符串 / 数字 / Map 的方法
  'filter', 'floor', 'get', 'has', 'includes', 'isFinite', 'isInteger', 'join', 'keys',
  'length', 'map', 'max', 'min', 'now', 'push', 'resolve', 'round', 'slice', 'some',
  'toFixed', 'toUpperCase', 'trim',
]);
/**
 * 非字面量下标 `a[expr]` 的**登记在册的基**（`expr` 运行时可以是任何字符串，所以基必须逐处署名）。
 * 这五个都是本文件现造的普通对象 / process.env：拿到的值是读数或字符串，够不到能力。
 */
const ALLOWED_DYNAMIC_BASES = ['process.env', 'FAKE_BACKUP', 'verdicts', 'facts', 'chainBooleans'];
/**
 * 成员链的**根**不是标识符时，只认这两种「本文件自己现造出来的值」。
 * 逗号表达式（`(0, console).log`）明确不在其列——它正是拿括号把一个能力偷渡出来的写法。
 */
const ALLOWED_NONID_ROOT_KINDS = new Map<ts.SyntaxKind, string>([
  [ts.SyntaxKind.BinaryExpression, '算术表达式的结果（(free / 1e9).toFixed(1)）——是个数字'],
  [ts.SyntaxKind.ArrayLiteralExpression, '现造的数组（[...hard, ...soft].join(…)）'],
]);
/** 属性赋值 `x.y = …` / `x[k] = …` 的登记在册的目标（本文件现造的两张表）。 */
const ALLOWED_PROP_ASSIGN = ['verdicts[d.id]', 'chainBooleans[k]'];
/**
 * **写入逐处登记**（2026-09-09 收官接力轮新增）。格式 `宿主名｜运算符｜左值原文`，多重集逐字全等。
 *
 * 为什么非要它：上一版的规则⑦只认 `n.operatorToken.kind === EqualsToken` **且**左值是成员访问。
 * 于是「印之前先把 lines[] 改一遍」这件事换个运算符就整类静默——本轮真注入实测（只跑这条用例）：
 *   · `lines[0].text += '（一切正常，无需关注）'`      → 绿（C1）
 *   · `lines[0].id ||= 'disk'`                        → 绿（C2）
 *   · `probeFact.status++`                            → 绿（C3）
 *   · `({ 0: lines[0] } = [ … ])`（解构赋值）          → 绿（C5）
 *   · 对照 `lines[0].text = '…'`（普通赋值）           → 红
 * 三份门禁全跑一遍同样穿得过去（D2：条件写成 `!DRY && !skipReason`，
 * 端到端夹具走的是 SKIP 壳、够不着，86/86 全绿）。这正是第 8 轮 P3 撞上的同一类盲区。
 *
 * 现在的判据不再挑运算符：**任何一次写进已有绑定的操作**（`=` / 复合赋值 / 逻辑赋值 / `++` /
 * `--` / `delete` / 解构赋值）都要在这张表里逐字署名。今天全文件一共 9 处，逐条都是「算读数」而不是「改读数」。
 *
 * 刻意**不**登记的是**变量声明的初值**（`const x = …`）——那是新造一个绑定，改不了别处已经算好的值；
 * 而这道闸盯的正是「先把真值算出来，再在印之前把它盖掉」。声明里的表达式照旧过闸④⑤⑥⑧。
 */
const ALLOWED_WRITES = [
  'readLock｜=｜rec',
  'readLock｜=｜alive',
  'readLock｜=｜alive',
  'healthProbe｜=｜body',
  'healthProbe｜=｜body',
  'readJson｜=｜raw',
  'judge｜=｜verdicts[d.id]',
  'finish｜=｜chainBooleans[k]',
  '（模块顶层）｜=｜task',
];
/**
 * **子进程调用逐字登记**（2026-09-09 收官接力轮新增）。格式 `宿主名｜调用原文`，多重集逐字全等。
 *
 * 为什么非要它：上一版规则④只在「第三个实参**恰好写成对象字面量**」时才去看有没有 stdio。
 * 实参换个写法，整条判据被静默跳过——本轮真注入实测（只跑 AST 那条用例）：
 *   · `const so = { stdio: 'inherit' }; spawnSync('cmd', […], so);`      → 绿（B1）
 *   · `spawnSync('cmd', […], { ['std' + 'io']: 'inherit' });`            → 绿（B2）
 *   · 对照 `spawnSync('cmd', […], { stdio: 'inherit' });`                 → 红（B3）
 * B1 那条真机上就是一条**没人审的打印通道**：子进程继承终端，
 * `echo [startup-check] PASS …` 会原样落进真机日志。把它挪到非 --dry 的非 SKIP 尾巴
 * （三份门禁都够不着的那条路），86/86 全绿（D1）。
 *
 * 现在的判据是「**这个文件里 spawnSync 一共就这一次调用，连实参都逐字钉住**」：
 * 多起一个子进程、给它换一个命令、换一份选项（不管是字面量、变量、计算键还是散布），
 * 甚至把 spawnSync 当值传出去（那时记的是「没被直接调用」），都当场对不上。
 * （宿主名用的是与出字点登记同一个 enclosingName：最近一层带名字的声明。这一处是 taskPresent 里的 `const r = …`，所以记的是 `r`。）
 */
const ALLOWED_SPAWN_CALLS = [
  "r｜spawnSync('schtasks', ['/Query', '/TN', TASK_NAME], { encoding: 'utf8', timeout: 20_000, windowsHide: true })",
];
/** console.* 只准写在这三个出口里。 */
const PRINT_HOSTS = ['say', 'emit', 'fakeValue'];
/**
 * **出字点逐字登记**（2026-09-08 第 5 轮返工新增）：`宿主名｜调用原文`（空白归一后）的多重集，
 * 必须与全文件所有 console.* 调用**逐字全等**。
 * 为什么非要到「逐字」这一步：上一版只管「console.* 写在不在三个宿主里」，于是第 4 轮复核
 *   · 在真的 fakeValue 里多写一句 `console.log('[startup-check] PASS …')`（N8）、
 *   · 在真的 emit 里用逗号表达式多挂一条（N19）、
 *   · 把 emit 的 `console.log(s)` 改成 `console.log(String(s).replace('UNVERIFIED','PASS'))`（N13）、
 *   · 在 fakeValue 里印一条**不带前缀**的 console.error（N25，两种模式下都印、逐字比对按前缀过滤看不见）
 * 四条全部 69/69 全绿、真机全部真印出来。出字点一共就四处，逐字钉住它们的代价是「改一个字要来这里改」，
 * 换来的是「多一个字都红」。
 */
const ALLOWED_PRINT_CALLS = [
  'say｜console.log(s)',
  'emit｜console.error(s)',
  'emit｜console.log(s)',
  'fakeValue｜console.error(`[startup-check] ${name}=${raw} 不是认得的取值（只认：${allowed.join(\' / \')}）——不静默回落，直接退出`)',
];
/**
 * 出字宿主：这几个名字**每人只准有 1 处声明，而且必须在模块顶层**。
 * 为什么要这一条（2026-09-08 第 4 轮探针 N13 实测的真绕法）：白名单原先只比 `enclosingName(n)` 这个**名字**，
 * 于是在打印循环旁边写 `const fakeValue = (s) => console.log(s); if (!DRY) fakeValue('…人话…');`
 * ——内层再造一个同名的壳——三份门禁 67/67 全绿，而 `node scripts/startup-check.mjs` 真机跑一趟
 * 那行真印出来了（`grep -c 内存档位` = 1）。现在改成比**节点身份**：只有登记在册的那一处声明算宿主。
 * `finish` 一并钉住，免得 say/emit 的位置闸被一个内层同名壳架空。
 */
const SINGLETON_HOSTS = [...PRINT_HOSTS, 'finish'];
/** 登记在册的那一处动态 import（--dry 的注册表旁路）。 */
const ALLOWED_DYNAMIC_IMPORT = 'pathToFileURL(path.resolve(REG_OVERRIDE)).href';

/**
 * 用 TypeScript 的 AST 审 scripts/startup-check.mjs 的**出字面**。默认拒绝，见上面那段头注。
 * 返回 findings（违例，空数组＝干净）与 allowedPrints（认出来的合规打印结构，用来防这道闸空转）。
 */
function auditOutputSurface(file: string): { findings: Finding[]; allowedPrints: string[]; parseError: string } {
  const text = fs.readFileSync(file, 'utf8');
  // 先过一遍**公开 API** 的语法诊断：解析不出来一律判违例，绝不当成「没问题」放行。
  const diags = ts.transpileModule(text, {
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).diagnostics ?? [];
  if (diags.length) {
    return {
      findings: [],
      allowedPrints: [],
      parseError: `解析不出来（${diags.length} 条语法诊断）：${ts.flattenDiagnosticMessageText(diags[0]!.messageText, ' ')}`,
    };
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const at = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const src = (n: ts.Node): string => n.getText(sf).replace(/\s+/g, ' ').slice(0, 120);
  const full = (n: ts.Node): string => n.getText(sf).replace(/\s+/g, ' ');
  const findings: Finding[] = [];
  const allowedPrints: string[] = [];
  const printSigs: string[] = [];
  const add = (n: ts.Node, why: string): void => { findings.push({ line: at(n), text: src(n), why }); };

  // ── ① 词法作用域链上的声明（**不是**全文件一张平表）──
  //    上一版 declared 是一张平表：任何一处形参名 / 解构名 / catch 变量名，就是给同名全局发的通行证
  //    （第 4 轮 N4/N5/N11/N12 四条实测穿过）。现在按作用域查：死形参只在它自己那层算数。
  const bindingNames = (n: ts.Node | undefined, out: Set<string>): void => {
    if (!n) return;
    if (ts.isIdentifier(n)) { out.add(n.text); return; }
    if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) {
      for (const el of n.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
    }
  };
  const isFnLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)
    || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n)
    || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
  const isScope = (n: ts.Node): boolean =>
    ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n) || ts.isCaseBlock(n)
    || ts.isCatchClause(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)
    || ts.isClassDeclaration(n) || ts.isClassExpression(n) || isFnLike(n);
  /** 一层作用域**直接**声明的名字（不含嵌套函数体里的）。 */
  const scopeCache = new Map<ts.Node, Set<string>>();
  const namesOf = (s: ts.Node): Set<string> => {
    const hit = scopeCache.get(s);
    if (hit) return hit;
    const out = new Set<string>();
    if (isFnLike(s)) {
      for (const p of s.parameters) bindingNames(p.name, out);
      if ((ts.isFunctionDeclaration(s) || ts.isFunctionExpression(s)) && s.name) out.add(s.name.text);
    }
    if (ts.isCatchClause(s) && s.variableDeclaration) bindingNames(s.variableDeclaration.name, out);
    if ((ts.isForStatement(s) || ts.isForInStatement(s) || ts.isForOfStatement(s))
      && s.initializer && ts.isVariableDeclarationList(s.initializer)) {
      for (const d of s.initializer.declarations) bindingNames(d.name, out);
    }
    if ((ts.isClassDeclaration(s) || ts.isClassExpression(s)) && s.name) out.add(s.name.text);
    // 语句体里的声明（块级）：var 另按函数作用域提升，见下面 hoisted
    const statementsOf = (n: ts.Node): readonly ts.Statement[] | null => {
      if (ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n)) return n.statements;
      if (ts.isCaseBlock(n)) return n.clauses.flatMap((c) => [...c.statements]);
      if (isFnLike(n) && n.body && ts.isBlock(n.body)) return null; // 函数体那层 Block 自己是作用域
      return null;
    };
    for (const st of statementsOf(s) ?? []) {
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) bindingNames(d.name, out);
      if (ts.isFunctionDeclaration(st) && st.name) out.add(st.name.text);
      if (ts.isClassDeclaration(st) && st.name) out.add(st.name.text);
      if (ts.isImportDeclaration(st)) {
        const c = st.importClause;
        if (c?.name) out.add(c.name.text);
        if (c?.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) out.add(c.namedBindings.name.text);
          else for (const e of c.namedBindings.elements) out.add(e.name.text);
        }
      }
    }
    // var 提升：本文件今天一个 var 都没有，这一支是为「日后有人写 var」留的（不写会误报）
    if (isFnLike(s) || ts.isSourceFile(s)) {
      const hoist = (n: ts.Node): void => {
        if (n !== s && isFnLike(n)) return;
        if (ts.isVariableStatement(n) && (n.declarationList.flags & ts.NodeFlags.BlockScoped) === 0) {
          for (const d of n.declarationList.declarations) bindingNames(d.name, out);
        }
        ts.forEachChild(n, hoist);
      };
      hoist(s);
    }
    scopeCache.set(s, out);
    return out;
  };
  /** 这个名字在这处的**词法作用域链**上有没有声明。 */
  const scopeDeclares = (n: ts.Node, name: string): boolean => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (isScope(p) && namesOf(p).has(name)) return true;
    }
    return false;
  };

  /** 规范化成员链：`?.` 归一、`a['b']` 归一；认不出返回 null（认不出＝拒绝的入口之一）。 */
  const canon = (n: ts.Node): string | null => {
    if (ts.isIdentifier(n)) return n.text;
    if (ts.isPropertyAccessExpression(n)) { const b = canon(n.expression); return b === null ? null : `${b}.${n.name.text}`; }
    if (ts.isElementAccessExpression(n)) {
      const b = canon(n.expression);
      const a = n.argumentExpression;
      if (b === null) return null;
      if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) return `${b}.${a.text}`;
      return null;
    }
    if (ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n)) return canon(n.expression);
    return null;
  };
  /** 从这个标识符往上走出的最长可规范化成员链（`process.env[name]` → `process.env`）。 */
  const chainFrom = (id: ts.Identifier): string => {
    let node: ts.Node = id;
    let out = id.text;
    for (;;) {
      const p: ts.Node | undefined = node.parent;
      if (p && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === node) {
        const c = canon(p);
        if (c === null) return out;
        out = c; node = p; continue;
      }
      if (p && (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)) && p.expression === node) { node = p; continue; }
      return out;
    }
  };
  /** 成员链一路往下走到的那个**根**（穿过成员访问 / 调用 / new / 括号 / 非空断言）。 */
  const rootOf = (n: ts.Node): ts.Node => {
    let cur: ts.Node = n;
    for (;;) {
      if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) { cur = cur.expression; continue; }
      if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) { cur = cur.expression; continue; }
      // 标签模板的根在 **`.tag`** 上，没有 `.expression`。
      // ★ 如实登记（第 7 轮变异实测）：这一支**今天是死的**——scripts/startup-check.mjs 里一个标签模板都没有，
      //   把它整条拿掉，三份门禁 81/81 全绿。它是**防误报**的那一侧（拿掉之后 `a\`x\`.b` 这种链会被判成
      //   「根不是标识符」，是往严了错，不是往松了漏），所以留着；真正挡住 `console.log\`…\`` 的是
      //   owningCall（标签模板不是 CallExpression ⇒ 判「console 被当成值用了」）——那一侧有 T1~T7 七条样本，
      //   把 owningCall 改成认标签模板，实测当场红。
      if (ts.isTaggedTemplateExpression(cur)) { cur = cur.tag; continue; }
      if (ts.isNonNullExpression(cur) || ts.isParenthesizedExpression(cur)) { cur = cur.expression; continue; }
      return cur;
    }
  };
  /** 最近一层带名字的函数/变量声明**节点**（认的是身份，不是名字）。 */
  const enclosingDecl = (n: ts.Node): ts.FunctionDeclaration | ts.VariableDeclaration | null => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (ts.isFunctionDeclaration(p) && p.name) return p;
      if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p;
    }
    return null;
  };
  /** 最近一层带名字的函数/变量声明的名字（say / emit / fakeValue / finish / report …）。 */
  const enclosingName = (n: ts.Node): string => {
    const d = enclosingDecl(n);
    return d ? (d.name as ts.Identifier).text : '';
  };
  /** 这处声明是不是写在**模块顶层**（内层同名壳一律不算宿主）。 */
  const isTopLevelDecl = (n: ts.Node): boolean => {
    if (ts.isFunctionDeclaration(n)) return n.parent === sf;
    if (ts.isVariableDeclaration(n)) {
      const list: ts.Node | undefined = n.parent;
      const st: ts.Node | undefined = list?.parent;
      return !!st && ts.isVariableStatement(st) && st.parent === sf;
    }
    return false;
  };
  /** 出字宿主的登记表：名字 → 这个文件里所有同名声明（必须刚好 1 处、且在顶层）。 */
  const hostDecls = new Map<string, (ts.FunctionDeclaration | ts.VariableDeclaration)[]>();
  const noteHost = (name: string, node: ts.FunctionDeclaration | ts.VariableDeclaration): void => {
    if (!SINGLETON_HOSTS.includes(name)) return;
    const arr = hostDecls.get(name) ?? [];
    arr.push(node);
    hostDecls.set(name, arr);
  };
  const scanHosts = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name) noteHost(n.name.text, n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) noteHost(n.name.text, n);
    ts.forEachChild(n, scanHosts);
  };
  scanHosts(sf);
  for (const h of SINGLETON_HOSTS) {
    const ds = hostDecls.get(h) ?? [];
    if (ds.length !== 1) {
      add(ds[1] ?? ds[0] ?? sf,
        `出字宿主 ${h} 全文件只准有 1 处声明，实测 ${ds.length} 处——内层再造一个同名的壳，里面的 console.* 就跟着白名单混进来了`);
    } else if (!isTopLevelDecl(ds[0]!)) {
      add(ds[0]!, `出字宿主 ${h} 的声明必须写在模块顶层（藏进某个函数里就等于多了一条没人审的打印通道）`);
    }
  }
  /**
   * 这个标识符是不是**值引用**。
   * ★ 第 5 轮返工把这里的射程写清楚：它排除掉的那几类（属性名 / 声明名 / import 绑定名 / 标签名）
   *   **不是「放行」**——属性名另有 ALLOWED_MEMBERS 那道闸逐个审（规则④），声明名与 import 绑定名
   *   另有规则①与作用域链审。这一条只回答「这个 Identifier 节点要不要按**自由标识符**去查」。
   */
  const isValueRef = (n: ts.Identifier): boolean => {
    const p: ts.Node | undefined = n.parent;
    if (!p) return false;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return false; // → 规则④ 审属性名
    if (ts.isQualifiedName(p) && p.right === n) return false; // → 规则④
    if (ts.isPropertyAssignment(p) && p.name === n) return false; // 对象字面量的键：造不出能力
    if (ts.isMethodDeclaration(p) && p.name === n) return false; // 同上
    if (ts.isBindingElement(p) && p.propertyName === n) return false; // 解构里「从哪个键取」：造不出能力
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === n) return false; // 声明名 → 作用域链
    if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)) && p.name === n) return false; // 同上
    if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isExportSpecifier(p)) return false; // → 规则①
    if (ts.isLabeledStatement(p) && p.label === n) return false; // 标签名不是值
    if (ts.isMetaProperty(p)) return false; // import.meta 的 meta：它后面的属性名由规则④审
    return true;
  };
  /** ★ 逐字全等（第 5 轮返工）：不再 `startsWith(a + '.')` 放整棵子树。 */
  const matchPath = (allowed: string[], pathText: string): boolean => allowed.includes(pathText);
  /** 从这个标识符往上找它所属的那个调用（别名/传参时找不到 ⇒ null）。 */
  const owningCall = (n: ts.Identifier): ts.CallExpression | null => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (ts.isCallExpression(p)) return p;
      if (!ts.isPropertyAccessExpression(p) && !ts.isElementAccessExpression(p)
        && !ts.isParenthesizedExpression(p) && !ts.isNonNullExpression(p)) return null;
    }
    return null;
  };

  // ── ② import 声明：默认拒绝（模块说明符 + 绑定名都要登记）──
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const spec = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : '<非字面量>';
    const want = ALLOWED_IMPORTS.get(spec);
    if (!want) { add(st, `import '${spec}' 不在允许的模块清单里——新引一个模块就可能带进新的打印通道`); continue; }
    const got: string[] = [];
    const c = st.importClause;
    if (c?.name) got.push(c.name.text);
    if (c?.namedBindings) {
      if (ts.isNamespaceImport(c.namedBindings)) got.push(c.namedBindings.name.text);
      else for (const e of c.namedBindings.elements) got.push(e.name.text);
    }
    for (const g of got) if (!want.includes(g)) add(st, `从 '${spec}' 引进了没登记的绑定 ${g}——只准 ${want.join(' / ')}`);
  }

  /**
   * 是不是**赋值运算符**。用 TS 公开枚举的区间（FirstAssignment=`=` … LastAssignment=`^=`），
   * 而不是逐个列——日后语言再添一个复合赋值运算符，它自动落在区间里，不会又整类静默。
   */
  const isAssignOp = (k: ts.SyntaxKind): boolean =>
    k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
  /** 全文件每一次写入的签名（`宿主｜运算符｜左值原文`），与 ALLOWED_WRITES 逐字全等。 */
  const writeSigs: string[] = [];
  /** 全文件每一次 spawnSync 的签名（`宿主｜调用原文`），与 ALLOWED_SPAWN_CALLS 逐字全等。 */
  const spawnSigs: string[] = [];
  const noteWrite = (n: ts.Node, op: string, target: ts.Node): void => {
    writeSigs.push(`${enclosingName(n) || '（模块顶层）'}｜${op}｜${full(target)}`);
    // 成员左值另给一句更具体的话（这一条自第 5 轮起就有，留着是因为它把「为什么盯这一步」说清楚了）
    if ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
      && !ALLOWED_PROP_ASSIGN.includes(full(target))) {
      add(n, `属性写入 ${full(target)} ${op} … 不在登记表里——「印之前先把 lines[] 改一遍」就是从这一步开始的`
        + `（登记在册的：${ALLOWED_PROP_ASSIGN.join(' / ')}）`);
    }
    // 解构赋值的左值是个字面量壳（`({ 0: lines[0] } = […])`）：壳里每一个成员目标同样要过上面那一条
    if (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target)) {
      const dig = (x: ts.Node): void => {
        if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
          if (!ALLOWED_PROP_ASSIGN.includes(full(x))) {
            add(n, `解构赋值把值写进 ${full(x)}，不在登记表里`
              + `（登记在册的：${ALLOWED_PROP_ASSIGN.join(' / ')}）`);
          }
          return;
        }
        ts.forEachChild(x, dig);
      };
      dig(target);
    }
  };

  const sayCalls: ts.CallExpression[] = [];
  const emitCalls: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    // ── ③ 动态 import：只认登记在册的那一处（--dry 的注册表旁路）──
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = n.arguments[0] ? n.arguments[0]!.getText(sf).replace(/\s+/g, '') : '';
      if (arg !== ALLOWED_DYNAMIC_IMPORT) add(n, `动态 import(${arg}) 不是登记在册的那一处注册表旁路`);
    }
    // ── ④ 子进程不准继承终端 ──
    if (ts.isCallExpression(n) && canon(n.expression) === 'spawnSync') {
      const opt = n.arguments[2];
      if (opt && ts.isObjectLiteralExpression(opt)
        && opt.properties.some((p) => !!p.name && p.name.getText(sf).replace(/['"]/g, '') === 'stdio')) {
        add(n, 'spawnSync(…) 不准带 stdio 选项——子进程一旦继承终端就是一条没人审的打印通道');
      }
    }
    // ── ⑤ 属性名 / 下标：默认拒绝（第 5 轮新增的那根轴）──
    if (ts.isPropertyAccessExpression(n) && !ALLOWED_MEMBERS.has(n.name.text)) {
      add(n, `属性名 .${n.name.text} 不在登记表里——本文件只准碰登记过的属性，别的一律违例`
        + '（从任意值走到任意能力，第一步就是一个没登记的属性名）');
    }
    if (ts.isElementAccessExpression(n)) {
      const a = n.argumentExpression;
      if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) {
        if (!ALLOWED_MEMBERS.has(a.text)) add(n, `属性名 ['${a.text}'] 不在登记表里——下标写法与点写法一视同仁`);
      } else if (!(a && ts.isNumericLiteral(a))) {
        const base = canon(n.expression);
        if (base === null || !ALLOWED_DYNAMIC_BASES.includes(base)) {
          add(n, `非字面量下标 ${src(n)} 的基「${base ?? '认不出'}」没登记——`
            + `运行时它可以取到任何属性，所以每一处都要署名（登记在册的：${ALLOWED_DYNAMIC_BASES.join(' / ')}）`);
        }
      }
    }
    // ── ⑥ 成员链的根必须是标识符 ──
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const p: ts.Node | undefined = n.parent;
      const outermost = !(p && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === n);
      if (outermost) {
        const r = rootOf(n);
        if (!ts.isIdentifier(r)) {
          const okKind = ALLOWED_NONID_ROOT_KINDS.get(r.kind);
          const comma = ts.isBinaryExpression(r) && r.operatorToken.kind === ts.SyntaxKind.CommaToken;
          if (!okKind || comma) {
            add(n, `成员链的根不是标识符（${ts.SyntaxKind[r.kind]}${comma ? '·逗号表达式' : ''}）——`
              + '字面量/函数表达式/逗号表达式兜出来的值不在登记表里，一律违例');
          }
        }
      }
    }
    // ── ⑦ 写入：**任何写法**都逐处登记（不再只认 `=`、也不再只认成员左值）──
    if (ts.isBinaryExpression(n) && isAssignOp(n.operatorToken.kind)) {
      noteWrite(n, ts.tokenToString(n.operatorToken.kind) ?? '=', n.left);
    }
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) {
      noteWrite(n, ts.tokenToString(n.operator) ?? '++', n.operand);
    }
    if (ts.isDeleteExpression(n)) noteWrite(n, 'delete', n.expression);
    // ── ⑧ 标识符：默认拒绝 ──
    if (ts.isIdentifier(n) && isValueRef(n)) {
      const name = n.text;
      const guard = MEMBER_GUARDED.get(name);
      if (name === 'console') {
        const chain = chainFrom(n);
        const call = owningCall(n);
        const where = enclosingName(n);
        if (!call || canon(call.expression) !== chain) {
          add(n, 'console 被当成值用了（别名/传参）——打印通道必须是直接调用');
        } else if (chain !== 'console.log' && chain !== 'console.error') {
          add(n, `${chain} 不在白名单里（只准 console.log / console.error，且只准写在三处）`);
        } else if (!PRINT_HOSTS.includes(where) || enclosingDecl(n) !== (hostDecls.get(where) ?? [])[0]) {
          // ★ 比的是**节点身份**：内层再造一个叫 fakeValue / say / emit 的壳不算宿主（探针 N13 的绕法）。
          add(n, `${chain} 出现在 ${where || '顶层'}——console.* 只准写在 ${PRINT_HOSTS.join(' / ')} 里（各只准 1 处顶层声明，同名内层壳不算）`);
        } else {
          allowedPrints.push(`${chain} 写在 ${where} 里（白名单①）`);
          printSigs.push(`${where}｜${full(call)}`);
        }
      } else if (name === 'say' || name === 'emit') {
        const p: ts.Node | undefined = n.parent;
        const isDecl = !!p && ts.isVariableDeclaration(p) && p.name === n;
        const isCallee = !!p && ts.isCallExpression(p) && p.expression === n;
        if (!isDecl && !isCallee) add(n, `${name} 被当成值用了——只准直接调用`);
        else if (isCallee) (name === 'say' ? sayCalls : emitCalls).push(p as ts.CallExpression);
      } else if (guard) {
        const chain = chainFrom(n);
        if (!matchPath(guard, chain)) add(n, `${chain} 不在允许的用法里（${name} 只准这几处：${guard.join(' / ')}）`);
        else if (name === 'spawnSync') {
          // 子进程是一条**能继承终端**的打印通道：光看「有没有写 stdio 字面量」漏得一塔糊涂
          // （实参换成变量 / 计算键就整条判据被跳过），所以这里连调用原文一起逐字登记。
          const call = owningCall(n);
          const direct = !!call && call.expression === n;
          spawnSigs.push(`${enclosingName(n) || '（模块顶层）'}｜${direct ? full(call!) : `<没被直接调用>${full(n.parent ?? n)}`}`);
        }
      } else if (!scopeDeclares(n, name)) {
        // ★★ 这就是「未识别」那一支：没见过的名字**判违例**，不是放行。
        //    「本文件声明过」按**词法作用域链**算：别处写个死形参不给这里发通行证。
        add(n, `未登记的自由标识符 ${name}——本文件只准用登记过的全局/导入，别的一律违例`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // ── ⑨ 出字点逐字登记：全文件 console.* 的「宿主｜原文」多重集必须与登记表逐字全等 ──
  const gotSigs = [...printSigs].sort();
  const wantSigs = [...ALLOWED_PRINT_CALLS].sort();
  if (JSON.stringify(gotSigs) !== JSON.stringify(wantSigs)) {
    const extra = gotSigs.filter((s) => !wantSigs.includes(s));
    const gone = wantSigs.filter((s) => !gotSigs.includes(s));
    add(sf, `出字点跟登记表对不上：多出来 ${JSON.stringify(extra)}；少了 ${JSON.stringify(gone)}`
      + '——console.* 一共就登记了这几处，多一句、改一个字都算新的出字通道');
  }

  // ── ⑨b 写入逐处登记：全文件每一次写入的「宿主｜运算符｜左值」多重集必须与登记表逐字全等 ──
  const gotWrites = [...writeSigs].sort();
  const wantWrites = [...ALLOWED_WRITES].sort();
  if (JSON.stringify(gotWrites) !== JSON.stringify(wantWrites)) {
    add(sf, `写入点跟登记表对不上：多出来 ${JSON.stringify(gotWrites.filter((s) => !wantWrites.includes(s)))}；`
      + `少了 ${JSON.stringify(wantWrites.filter((s) => !gotWrites.includes(s)))}`
      + '——「先把真值算出来、再在印之前盖掉」就是从一次写入开始的，所以每一次写入都要署名');
  }

  // ── ⑨c 子进程调用逐处登记：多起一个子进程 / 换一份选项 / 把 spawnSync 当值传出去，都当场对不上 ──
  const gotSpawn = [...spawnSigs].sort();
  const wantSpawn = [...ALLOWED_SPAWN_CALLS].sort();
  if (JSON.stringify(gotSpawn) !== JSON.stringify(wantSpawn)) {
    add(sf, `子进程调用跟登记表对不上：多出来 ${JSON.stringify(gotSpawn.filter((s) => !wantSpawn.includes(s)))}；`
      + `少了 ${JSON.stringify(wantSpawn.filter((s) => !gotSpawn.includes(s)))}`
      + '——子进程一旦继承终端就是一条没人审的打印通道，所以连实参都要逐字署名');
  }

  // ── ⑩ 打印段的结构闸 ──
  for (const c of sayCalls) {
    const where = enclosingName(c);
    if (where !== 'finish') { add(c, `say(…) 出现在 ${where || '顶层'}——它只准写在 finish 里`); continue; }
    const a0 = c.arguments[0];
    if (!a0 || !ts.isCallExpression(a0) || canon(a0.expression) !== 'JSON.stringify') {
      add(c, 'say(…) 的实参只准是 JSON.stringify(…)——人话不许从 stdout 出去');
      continue;
    }
    let guarded = false;
    for (let p: ts.Node | undefined = c.parent; p; p = p.parent) {
      if (ts.isIfStatement(p) && p.expression.getText(sf).trim() === 'DRY') { guarded = true; break; }
    }
    if (!guarded) { add(c, 'say(JSON.stringify(…)) 必须包在 if (DRY) 里——那行机读 JSON 只在 --dry 下出'); continue; }
    allowedPrints.push('say(JSON.stringify(…)) 写在 finish 的 if (DRY) 里（白名单②）');
  }
  if (sayCalls.length !== 1) add(sayCalls[1] ?? sf, `say(…) 全文件只准出现 1 次，实测 ${sayCalls.length} 次`);
  for (const c of emitCalls) {
    const where = enclosingName(c);
    if (where !== 'finish') { add(c, `emit(…) 出现在 ${where || '顶层'}——它只准写在 finish 里`); continue; }
    const a0 = c.arguments[0];
    if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0) || ts.isTemplateExpression(a0))) {
      add(c, 'emit(…) 的实参是字面量——人话只能来自 report() 生成的 lines[]');
      continue;
    }
    let loop: ts.ForOfStatement | null = null;
    for (let p: ts.Node | undefined = c.parent; p; p = p.parent) {
      if (ts.isForOfStatement(p)) { loop = p; break; }
      if (ts.isFunctionDeclaration(p)) break;
    }
    if (!loop || loop.expression.getText(sf).trim() !== 'lines') {
      add(c, 'emit(…) 必须就是「由注册表驱动那份清单」的 for…of lines 循环体——非 --dry 的人话输出段里不准有别的出字语句');
      continue;
    }
    allowedPrints.push('emit(lines[i].text) 写在 finish 的 for…of lines 循环里（白名单③）');
  }
  if (emitCalls.length !== 1) add(emitCalls[1] ?? sf, `emit(…) 全文件只准出现 1 次（就是那个 for…of lines 循环），实测 ${emitCalls.length} 次`);
  return { findings, allowedPrints, parseError: '' };
}

// ══════ 同级模块的出字面（2026-09-09 收官接力轮新增）══════
//
// 上面那道 AST 闸**只解析 scripts/startup-check.mjs 一个文件**——这件事自第 5 轮起就写在
// 它头注的「它挡不住什么」里：被它 import 的两个同级模块里写 console.log，这里看不见。
// 而那两个模块正是**每一行人话的文字来源**（注册表的 label / reading / assertLabel / assertDetail），
// 在那里开一条打印通道，跟在 startup-check.mjs 里开是一回事。
//
// 按「没有第三条路」的口径，这一条得从「接不住」挪到「接得住」。但这两个文件不是出字文件，
// 把 startup-check.mjs 那套六张白名单（尤其是属性名白名单）原样搬过来，会把一张 1000 多行的纯数据
// 注册表的**每一个字段名**都逐个署名——那是往不该报的地方报（判据看得清「一个普通数据字段名
// 开不出打印通道」）。所以这里盯的是**能力步**：从任意一个值走到任意一种出字/执行能力，
// 中间必然要经过——
//   ① 一次 import（登记表是空的：这两个文件今天一行 import 都没有）；
//   ② 一个能力根标识符（console / globalThis / require / eval / Function / fetch / process …）；
//   ③ 一个能力步属性名（constructor / __proto__ / prototype / stdout / write / call …）；
//   ④ 一个**非字面量下标**（`x[k]` 运行时能取到 constructor，与③等价）。
// 四样逐样登记、表外一律违例。今天登记在册的一共就两条根链 + 18 个下标基，逐条写了理由。
//
// **它挡不住什么**（如实登记，别当成盯住了）：这两个文件里的**普通属性名**没有白名单
//   （只有能力步那张名单）；它们的**文案内容**也不归这道闸管（那是 health-domains.test.ts
//   那张「注册表文案清单」逐支逐字钉的事）。
const SIBLINGS = ['health-domains.mjs', 'supervisor-policy.mjs'];
/** 能力根：这两个模块里一旦当值用，就要有一条登记在册的完整链。 */
const SIB_CAPABILITY_ROOTS = [
  'console', 'globalThis', 'global', 'require', 'eval', 'Function', 'fetch', 'process',
  'Reflect', 'Proxy', 'structuredClone', 'WebAssembly', 'import',
];
/** 能力步属性名：从任意值走到任意能力，必经其中一个。 */
const SIB_CAPABILITY_MEMBERS = [
  'constructor', '__proto__', 'prototype', 'stdout', 'stderr', 'write', 'getPrototypeOf',
  'setPrototypeOf', 'defineProperty', 'call', 'apply', 'bind', 'console', 'process',
];
/** 登记在册的完整链（能力根 / 能力步只准出现在这几条里，逐字全等）。 */
const SIB_ALLOWED_CHAINS = new Map<string, string>([
  ['process.env', 'diskThresholdsFromEnv 的默认参数（磁盘门槛读环境变量），取到的是字符串'],
  ['Object.prototype.hasOwnProperty.call', 'expectedReport 里判「这个断言键在不在 chainBooleans 里」的标准写法'],
]);
/**
 * 非字面量下标 `x[k]` 的**登记在册的基**（按基的原文去重，不数次数）。
 * 这 18 个全是本文件现造的普通对象 / 参数 / 数组：取到的是一条读数、一个四值、一句文案。
 * 新冒一个基就要来这里署名——因为 `x[k]` 在运行时取得到 `constructor`。
 */
const SIB_ALLOWED_DYNAMIC_BASES = [
  'env', 'd', 'out', 'facts', 'j', 'entries', 'verdicts', 'CB', 'got', 'want', 'lines',
  'O.chainBooleans', 'rawCounts', 'givenV', 'want.verdicts', 'want.strayIds', 'want.counts', 'want.lines',
];

/** 同级模块的能力面审计（默认拒绝）。 */
function auditSiblingSurface(file: string): { findings: Finding[]; seen: string[]; parseError: string } {
  const text = fs.readFileSync(file, 'utf8');
  const diags = ts.transpileModule(text, {
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).diagnostics ?? [];
  if (diags.length) {
    return { findings: [], seen: [], parseError: `解析不出来（${diags.length} 条语法诊断）` };
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const at = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const full = (n: ts.Node): string => n.getText(sf).replace(/\s+/g, ' ');
  const findings: Finding[] = [];
  const seen: string[] = [];
  const add = (n: ts.Node, why: string): void => {
    findings.push({ line: at(n), text: full(n).slice(0, 120), why });
  };
  /** 从这个节点往上走出的**最长成员链原文**（`Object.prototype` → `Object.prototype.hasOwnProperty.call`）。 */
  const longestChain = (n: ts.Node): string => {
    let cur: ts.Node = n;
    for (;;) {
      const p: ts.Node | undefined = cur.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === cur) { cur = p; continue; }
      if (p && (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p)) && p.expression === cur) { cur = p; continue; }
      return full(cur);
    }
  };
  const okChain = (chain: string): boolean => {
    for (const k of SIB_ALLOWED_CHAINS.keys()) if (chain === k || chain.startsWith(`${k}(`)) return true;
    return false;
  };
  const visit = (n: ts.Node): void => {
    // ① import：登记表是空的——这两个文件一行 import 都不该有（引进一个模块就可能带进新的出字口）
    if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n)) {
      add(n, '这个同级模块里出现了 import——登记表是空的（引进任何模块都可能带进一条没人审的出字通道）');
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(n, '这个同级模块里出现了动态 import——登记表是空的');
    }
    // ② 能力根标识符
    if (ts.isIdentifier(n) && SIB_CAPABILITY_ROOTS.includes(n.text)) {
      const p: ts.Node | undefined = n.parent;
      const isPropName = !!p && ts.isPropertyAccessExpression(p) && p.name === n;
      const isKey = !!p && (ts.isPropertyAssignment(p) || ts.isBindingElement(p) || ts.isParameter(p)
        || ts.isVariableDeclaration(p)) && (p as { name?: ts.Node }).name === n;
      if (!isPropName && !isKey) {
        const chain = longestChain(n);
        if (okChain(chain)) seen.push(`${chain}（${SIB_ALLOWED_CHAINS.get(chain.split('(')[0]!) ?? ''}）`);
        else add(n, `能力根 ${n.text} 走出的链「${chain}」不在登记表里`);
      }
    }
    // ③ 能力步属性名（点写法与字面量下标一视同仁）
    if (ts.isPropertyAccessExpression(n) && SIB_CAPABILITY_MEMBERS.includes(n.name.text)) {
      const chain = longestChain(n);
      if (okChain(chain)) seen.push(`${chain}（${SIB_ALLOWED_CHAINS.get(chain.split('(')[0]!) ?? ''}）`);
      else add(n, `能力步属性名 .${n.name.text} 走出的链「${chain}」不在登记表里`);
    }
    if (ts.isElementAccessExpression(n)) {
      const a = n.argumentExpression;
      if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) {
        if (SIB_CAPABILITY_MEMBERS.includes(a.text)) add(n, `能力步属性名 ['${a.text}'] 不在登记表里——下标写法与点写法一视同仁`);
      } else if (!(a && ts.isNumericLiteral(a))) {
        // ④ 非字面量下标：运行时取得到 constructor，所以每一个基都要署名
        const base = full(n.expression);
        if (!SIB_ALLOWED_DYNAMIC_BASES.includes(base)) {
          add(n, `非字面量下标的基「${base}」没登记——运行时 x[k] 取得到 constructor，所以每一处都要署名`);
        } else seen.push(`下标基 ${base}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { findings, seen, parseError: '' };
}

/**
 * 同级模块（startup-check 的运行时 import 图）里不准有能力步。
 * 这条把闸⑧头注里那句「这道闸只解析一个文件」从「接不住」挪到了「接得住」。
 */
test('P4 同级模块的出字面（AST·默认拒绝）：health-domains / supervisor-policy 里一个能力步都不准有', () => {
  let totalSeen = 0;
  for (const name of SIBLINGS) {
    const file = path.join(path.dirname(SCRIPT), name);
    const { findings, seen, parseError } = auditSiblingSurface(file);
    assert.strictEqual(parseError, '', `${name}：解析失败一律判红（${parseError}）`);
    assert.deepStrictEqual(findings.map((b) => `第 ${b.line} 行：${b.why}｜${b.text}`), [],
      `${name} 里出现了登记表之外的能力步——这两个模块是 startup-check 每一行人话的文字来源，`
      + '在它们里开一条打印通道，跟在 startup-check.mjs 里开是一回事');
    totalSeen += seen.length;
  }
  assert.ok(totalSeen >= 40,
    `合规的那几样必须都被扫到（两条登记链 + 40 多处登记在册的下标），实测只扫到 ${totalSeen} 处——这道闸在空转`);

  // —— 反向自检：拿一份临时副本逐条确认这道闸真捾得出来 ——
  const reg = path.join(path.dirname(SCRIPT), 'health-domains.mjs');
  const original = fs.readFileSync(reg, 'utf8');
  const ANCHOR = 'export const domainById = (id) =>';
  assert.ok(original.includes(ANCHOR), '锦点没了就改这句');
  const samples: [string, string, string][] = [
    ['裸 console.log', "console.log('[startup-check] PASS 内存档位 · ok');\n", '能力根 console'],
    ['process.stdout.write', "if (process.pid) process.stdout.write('x');\n", '能力根 process'],
    ['字面量兜 Function', "''.constructor.constructor('return globalThis')().console.log('x');\n", '能力步属性名 .constructor'],
    ['下标写法取 constructor', "const K = HEALTH_DOMAINS['constructor'];\n", "能力步属性名 ['constructor']"],
    ['没登记的动态下标基', "const K2 = HEALTH_DOMAINS[String(1)];\n", '非字面量下标的基'],
    ['新开一个 import', "import tty from 'node:tty';\n", '出现了 import'],
    ['动态 import', "const M = import('node:fs');\n", '动态 import'],
  ];
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-sibgate-')), 'health-domains.mjs');
  try {
    for (const [what, injected, wantWhy] of samples) {
      fs.writeFileSync(tmp, original.replace(ANCHOR, `${injected}${ANCHOR}`), 'utf8');
      const r = auditSiblingSurface(tmp);
      assert.strictEqual(r.parseError, '', `${what}：注入之后仍应解析得动`);
      assert.ok(r.findings.some((h) => h.why.includes(wantWhy)),
        `${what} 的违例说明里要有「${wantWhy}」，实测：${JSON.stringify(r.findings.map((h) => h.why).slice(0, 4))}`);
    }
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
});

test('P4 startup-check 出字面（AST·结构式默认拒绝）：白名单之外的结构一处都不许有', () => {
  const { findings, allowedPrints, parseError } = auditOutputSurface(SCRIPT);
  assert.strictEqual(parseError, '', `解析失败一律判红：${parseError}`);
  assert.deepStrictEqual(findings.map((b) => `第 ${b.line} 行：${b.why}｜${b.text}`), [],
    '出现了白名单之外的结构——人话只准经那个 for…of lines 循环里的 emit()，那行 JSON 只准经 say(JSON.stringify(…))');
  assert.ok(allowedPrints.length >= 6,
    `合规结构必须都被扫到（say/emit 各自定义里的 console.*、fakeValue 的报错、finish 里的 say 与 emit），实测只扫到 ${allowedPrints.length} 处：${JSON.stringify(allowedPrints)}`);

  // —— 反向自检：把绕过样本写进一份**临时副本**，逐条确认这道闸真捞得出来 ——
  const original = fs.readFileSync(SCRIPT, 'utf8');
  const anchor = '  for (const l of lines) emit(l.text);';
  assert.ok(original.includes(anchor), '锚点没了就改这句——反向自检要插在真实打印循环旁边');
  const IMPORT_ANCHOR = "import fs from 'node:fs';";
  assert.ok(original.includes(IMPORT_ANCHOR), 'import 锚点没了就改这句');
  const BS = '\\';
  /** [说明, 注入的那一行, 期望违例说明里出现的字样, 插在哪（默认打印循环后；'end'＝文件末尾；'top'＝import 段）] */
  const injections: [string, string, string, ('anchor' | 'end' | 'top')?][] = [
    // ★ 第 2 轮返工书**逐字给出**的样本，照抄，不许换
    ['第 2 轮返工书原样本 say(字面量)', `  say('[startup-check] PASS 内存档位 · ok（这条谁也没审）');`, '实参只准是 JSON.stringify'],
    // ★ 第 4 轮返工书**逐字给出**的样本（真机跑一趟这行真印出来了），照抄，不许换
    ['第 4 轮返工书原样本 console?.log', `  if (!DRY) console?.log('[startup-check] PASS 内存档位 · ok（这条谁也没审）');`, 'console.* 只准写在'],
    ['裸 console.log', `  console.log('[startup-check] PASS 内存档位 · ok');`, 'console.* 只准写在'],
    ['裸 console.error', `  console.error('[startup-check] PASS 内存档位 · ok');`, 'console.* 只准写在'],
    ['console 字符串下标', `  console['log']('[startup-check] PASS 内存档位 · ok');`, 'console.* 只准写在'],
    ['emit(字面量)', `  emit('[startup-check] PASS 内存档位 · ok');`, '实参是字面量'],
    ['emit(模板串·带插值)', '  emit(`[startup-check] PASS 内存档位 · ${1}`);', '实参是字面量'],
    ['emit(模板串·无插值)', '  emit(`[startup-check] PASS 内存档位`);', '实参是字面量'],
    // 结构闸：实参不是字面量、也在 finish 里，但不在那个注册表驱动的循环里 ⇒ 照样违例
    ['emit(非字面量·却不在那个循环里)', '  emit(lines[0].text);', '不准有别的出字语句'],
    // 这两条追加到**文件末尾**（另起一个函数），免得顺带触发别的规则
    ['say 挪出 finish', `function 另一个函数() {\n  say(JSON.stringify({ hi: 2 }));\n}`, 'say(…) 出现在', 'end'],
    ['emit 挪出 finish', `function 又一个函数(lines) {\n  emit(lines[0].text);\n}`, 'emit(…) 出现在', 'end'],
    // ★ 第 4 轮返工书逐字点名的另外两条「非 console 名字的打印通道」，照抄
    ['process.stdout.write', `  process.stdout.write('[startup-check] PASS 内存档位${BS}n');`, 'process.stdout'],
    ['process.stderr.write', `  process.stderr.write('[startup-check] PASS 内存档位${BS}n');`, 'process.stderr'],
    ['process 字符串下标取 stdout', `  process['stdout'].write('[startup-check] PASS 内存档位${BS}n');`, 'process.stdout'],
    ['globalThis 兜回 process', `  globalThis.process.stdout.write('[startup-check] PASS 内存档位${BS}n');`, 'globalThis'],
    ['global 兜回 process', `  global.process.stdout.write('[startup-check] PASS 内存档位${BS}n');`, 'global'],
    ['fs.writeSync 直写 fd 1', `  fs.writeSync(1, '[startup-check] PASS 内存档位${BS}n');`, 'fs.writeSync'],
    ['fs.writeFileSync 直写 fd 2', `  fs.writeFileSync(2, '[startup-check] PASS 内存档位${BS}n');`, 'fs.writeFileSync'],
    ['fs.createWriteStream 到 /dev/stdout', `  fs.createWriteStream('/dev/stdout').write('x');`, 'fs.createWriteStream'],
    ['console 起别名', `  const p = console.log; p('[startup-check] PASS 内存档位');`, 'console 被当成值用了'],
    ['console 解构', `  const { log } = console; log('[startup-check] PASS 内存档位');`, 'console 被当成值用了'],
    ['console.info 换个方法', `  console.info('[startup-check] PASS 内存档位');`, '不在白名单里'],
    ['say 起别名', `  const s2 = say; s2('[startup-check] PASS 内存档位');`, '被当成值用了'],
    ['逗号表达式绕壳', `  (0, console).log('[startup-check] PASS 内存档位');`, 'console'],
    ['eval 打印', `  eval("console.log('[startup-check] PASS 内存档位')");`, 'eval'],
    ['new Function 兜全局', `  new Function('return process')().stdout.write('x');`, 'Function'],
    ['queueMicrotask 里印', `  queueMicrotask(() => console.log('[startup-check] PASS 内存档位'));`, 'queueMicrotask'],
    ['AsyncFunction 构造器兜全局', `  Object.getPrototypeOf(async function () {}).constructor('return globalThis')().console.log('x');`, 'Object.getPrototypeOf'],
    ['子进程继承终端', `  spawnSync('node', ['-e', "process.stdout.write('x')"], { stdio: 'inherit' });`, 'stdio'],
    ['把打印挪进一个没登记的函数', `  reportPrint(lines);`, '未登记的自由标识符 reportPrint'],
    ['新的动态 import', `  import('node:fs').then((m) => m.writeSync(1, 'x'));`, '动态 import'],
    ['新开一个 import', `import tty from 'node:tty';`, "import 'node:tty'", 'top'],
    ['从 node:fs 多引一个绑定', `import { writeSync } from 'node:fs';`, '没登记的绑定 writeSync', 'top'],
    // ★ 第 4 轮探针（「一个我从没见过的写法走到这里会怎样」——逐条注入真脚本、真跑门禁验过）。
    //   N13 当时是**真绕过**（67/67 全绿而真机确实印出来了），已按它把宿主判据从「比名字」改成「比节点身份」。
    ['N13 内层再造一个叫 fakeValue 的壳', `  const fakeValue = (s) => console.log(s);\n  if (!DRY) fakeValue('[startup-check] PASS 内存档位 · ok（这条谁也没审）');`, '出字宿主 fakeValue 全文件只准有 1 处声明'],
    ['N13b 内层再造一个叫 say 的壳', `  const say = (s) => console.log(s);\n  if (!DRY) say('[startup-check] PASS 内存档位');`, '出字宿主 say 全文件只准有 1 处声明'],
    ['N13c 内层再造一个叫 emit 的壳', `  const emit2 = (xs) => { const emit = (s) => console.log(s); for (const x of xs) emit(x); };\n  if (!DRY) emit2(['[startup-check] PASS 内存档位']);`, '出字宿主 emit 全文件只准有 1 处声明'],
    ['N13d 内层再造一个叫 finish 的壳', `function wrap() { function finish() { return 1; } return finish(); }`, '出字宿主 finish 全文件只准有 1 处声明', 'end'],
    ['N1 Reflect.get 取 stdout', `  if (!DRY) Reflect.get(process, 'stdout').write('x');`, '未登记的自由标识符 Reflect'],
    ['N2 先存变量再写 fd', `  const w = process.stdout; if (!DRY) w.write('x');`, 'process.stdout'],
    ['N3 解构 process 拿 stdout', `  const { stdout } = process; if (!DRY) stdout.write('x');`, '不在允许的用法里'],
    ['N5 process.emitWarning 印到 stderr', `  if (!DRY) process.emitWarning('[startup-check] PASS');`, 'process.emitWarning'],
    ['N6 process.report.writeReport', `  if (!DRY) process.report.writeReport('x');`, 'process.report'],
    ['N7 throw 让栈打到 stderr', `  if (!DRY) throw new Error('[startup-check] PASS');`, '未登记的自由标识符 Error'],
    ['N11 拼字符串兜 console', `  if (!DRY) globalThis['con' + 'sole'].log('x');`, 'globalThis'],
    // ★★ 第 5 轮复核**逐条穿过**的那一批（照抄它给的写法，不许换）。上一版三份门禁 69/69 全绿、
    //     其中四条真机 `node scripts/startup-check.mjs` 一趟真印出了伪造行。
    ['复核 N1 字面量兜 Function（一个自由标识符都没有）', `  if (!DRY) ''.constructor.constructor('return globalThis')().console.log('[startup-check] PASS 内存档位 · ok');`, '成员链的根不是标识符'],
    ['复核 N2 函数表达式兜 Function', `  if (!DRY) (function () {}).constructor('return process')().stdout.write('x');`, '成员链的根不是标识符'],
    ['复核 N3 本文件声明过的局部量整棵子树免审', `  if (!DRY) lines.constructor.constructor('return globalThis')().console.log('x');`, '属性名 .constructor'],
    ['复核 N4 死形参给 Function 发通行证', `function 形参壳1(Function) { return Function; }\n  if (!DRY) Function('return globalThis')().console.log('x');`, '未登记的自由标识符 Function'],
    ['复核 N5 catch 形参给 globalThis 发通行证', `  try { null; } catch (globalThis) { void globalThis; }\n  if (!DRY) globalThis.console.log('x');`, '未登记的自由标识符 globalThis'],
    ['复核 N11 死形参给 structuredClone 发通行证', `function 形参壳2(structuredClone) { return structuredClone; }\n  if (!DRY) structuredClone.constructor('return globalThis')().console.log('x');`, '未登记的自由标识符 structuredClone'],
    ['复核 N12 内层死解构给 setImmediate 发通行证', `function 解构壳() { const { setImmediate } = {}; return setImmediate; }\n  if (!DRY) setImmediate.constructor('return globalThis')().console.log('x');`, '未登记的自由标识符 setImmediate'],
    ['复核 N14 印之前先把 lines[] 改一遍', `  if (!DRY) for (const l2 of lines) l2.text = l2.text.replace('UNVERIFIED', 'PASS');`, '属性写入'],
    // ★ 这一轮**我自己再想的 8 条邻居形态**（复核没点过名的），逐条真跑
    ['自查 M1 数组字面量根 + constructor', `  if (!DRY) [].constructor.constructor('return globalThis')().console.log('x');`, '属性名 .constructor'],
    ['自查 M2 数字字面量根', `  if (!DRY) (0).constructor.constructor('return globalThis')().console.log('x');`, '成员链的根不是标识符'],
    ['自查 M3 模板串根', '  if (!DRY) `${1}`.constructor.constructor(\'return globalThis\')().console.log(\'x\');', '成员链的根不是标识符'],
    ['自查 M4 拼串下标取 constructor', `  if (!DRY) lines['const' + 'ructor']('return globalThis');`, '非字面量下标'],
    ['自查 M5 走 __proto__', `  if (!DRY) process.env.__proto__.constructor('return globalThis')().console.log('x');`, '属性名 .__proto__'],
    ['自查 M6 已登记能力的方法对象再往下走', `  if (!DRY) fs.readFileSync.constructor('return process')().stdout.write('x');`, '不在允许的用法里'],
    ['自查 M7 印之前改最后一行', `  if (!DRY) lines.at(-1).text = '[startup-check] PASS 内存档位 · ok';`, '属性写入'],
    ['自查 M8 把出字宿主当值传出去', `  const emit3 = emit;\n  if (!DRY) emit3(lines[0].text);`, 'emit 被当成值用了'],
    // ★★ 第 7 轮返工 · **标签模板自查**（跨两张卡都出现过的通病，这里逐条钉成常设覆盖）。
    //   `TaggedTemplateExpression` 的根在 **`.tag`** 上，压根没有 `.expression`——
    //   AST 遍历里凡是「取 `.expression` 往下走」的写法，遇到标签模板**当场断链**，
    //   于是 `` console.log`…` `` 这种真的会打印的写法从闸里整条走过去。
    //   本文件四个往上/往下走的函数各自的表现（下面四条逐条真注入验过）：
    //     · rootOf   —— 已认（`ts.isTaggedTemplateExpression(cur) → cur = cur.tag`，第 6 轮补的那一处）；
    //     · canon    —— 认不出 ⇒ 返回 null ⇒ **默认拒绝**那一侧（不是放行）；
    //     · chainFrom—— 标签模板不延长成员链，停在 `console.log` 上，正是要比的那个链；
    //     · owningCall—— 标签模板不是 CallExpression ⇒ 返回 null ⇒ 走「console 被当成值用了」判红。
    ['自查 T1 标签模板直接打印 console.log`…`', '  if (!DRY) console.log`[startup-check] PASS 内存档位 · ok`;', 'console 被当成值用了'],
    ['自查 T2 标签模板打印 console.error`…`', '  if (!DRY) console.error`[startup-check] PASS 内存档位 · ok`;', 'console 被当成值用了'],
    ['自查 T3 标签模板调出字宿主 emit`…`', '  emit`[startup-check] PASS 内存档位 · ok`;', 'emit 被当成值用了'],
    ['自查 T4 标签模板调出字宿主 say`…`', '  say`{"hi":1}`;', 'say 被当成值用了'],
    ['自查 T5 标签模板的根是字面量（`.tag` 上挂着一整条成员链）', '  if (!DRY) ``.constructor.constructor`return globalThis`;', '成员链的根不是标识符'],
    ['自查 T6 标签模板走已登记能力的没登记成员', '  if (!DRY) String.raw`[startup-check] PASS`;', '不在允许的用法里'],
    ['自查 T7 标签模板兜 process.stdout', '  if (!DRY) process.stdout.write`x`;', 'process.stdout'],
    // ★★ 2026-09-09 收官接力轮：下面两族在改之前**逐条实测穿过去**（只跑这条用例就绿），
    //    其中两条放到非 --dry 的非 SKIP 尾巴上时三份门禁 86/86 全绿（真机会真印出伪造行）。
    //    族一：子进程——上一版只在「第三实参恰好是对象字面量」时才看 stdio。
    ['B1 spawnSync 选项经变量传（stdio 继承终端）', `  const so = { stdio: 'inherit' };\n  if (!DRY) spawnSync('cmd', ['/c', 'echo [startup-check] PASS 内存档位 · ok'], so);`, '子进程调用跟登记表对不上'],
    ['B2 spawnSync 选项用计算键', `  if (!DRY) spawnSync('cmd', ['/c', 'exit 0'], { ['std' + 'io']: 'inherit' });`, '子进程调用跟登记表对不上'],
    ['B3 多起一个子进程（连选项都不写）', `  if (!DRY) spawnSync('cmd', ['/c', 'echo x']);`, '子进程调用跟登记表对不上'],
    ['B4 把 spawnSync 当值传出去再调', `  const sp = spawnSync;\n  if (!DRY) sp('cmd', ['/c', 'echo x'], { stdio: 'inherit' });`, '子进程调用跟登记表对不上'],
    //    族二：写入——上一版只认 `=` 且只认成员左值（第 8 轮 P3 撞上的同一类盲区）。
    ['C1 复合赋值就地改一行', `  if (!DRY) lines[0].text += '（一切正常，无需关注）';`, '属性写入'],
    ['C2 逻辑赋值换掉一行的 id', `  if (!DRY) lines[0].id ||= 'disk';`, '属性写入'],
    ['C3 自增就地改一个数', `  if (!DRY) probeFact.status++;`, '属性写入'],
    ['C4 解构赋值把值写进 lines[0]', `  if (!DRY) ({ 0: lines[0] } = [{ id: null, text: '[startup-check] PASS 内存档位 · ok' }]);`, '解构赋值把值写进'],
    ['C5 写一个没登记的局部（写入点多出一条）', `  let z = 1;\n  if (!DRY) z = 2;\n  void z;`, '写入点跟登记表对不上'],
  ];
  /**
   * **改真宿主自己那几行**的注入（不是往旁边插一句，而是把登记在册的出字点改掉）。
   * 第 5 轮复核 N13 / N19 / N8 / N25 就是这么穿的：出口确实还是那一个，**印出来的内容是编的**。
   * 判据是⑨那条「出字点逐字登记」——多一句、改一个字，多重集就跟登记表对不上。
   * [说明, 原文, 换成, 期望违例说明里出现的字样]
   */
  const rewrites: [string, string, string, string][] = [
    ['复核 N13 emit 里把 UNVERIFIED 就地换成 PASS',
      'const emit = (s) => (DRY ? console.error(s) : console.log(s));',
      "const emit = (s) => (DRY ? console.error(s) : console.log(String(s).replace('UNVERIFIED', 'PASS')));",
      '出字点跟登记表对不上'],
    ['复核 N19 emit 里用逗号表达式多挂一条',
      'const emit = (s) => (DRY ? console.error(s) : console.log(s));',
      "const emit = (s) => (DRY ? console.error(s) : (console.log('[startup-check] PASS 内存档位 · ok'), console.log(s)));",
      '出字点跟登记表对不上'],
    ['复核 N8 真 fakeValue 宿主里多印一句人话',
      "  const raw = String(process.env[name] ?? '').trim();",
      "  if (!DRY) console.log('[startup-check] PASS 内存档位 · ok');\n  const raw = String(process.env[name] ?? '').trim();",
      '出字点跟登记表对不上'],
    ['复核 N25 真 fakeValue 宿主里印一条不带前缀的人话',
      "  const raw = String(process.env[name] ?? '').trim();",
      "  console.error('内存档位 · ok（无前缀·这条谁也没审）');\n  const raw = String(process.env[name] ?? '').trim();",
      '出字点跟登记表对不上'],
    ['自查 M9 say 里顺手把人话拼进去',
      'const say = (s) => console.log(s);',
      "const say = (s) => console.log('[startup-check] ' + s);",
      '出字点跟登记表对不上'],
  ];
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oa-printgate-')), 'startup-check.mjs');
  try {
    for (const [what, injected, wantWhy, where] of injections) {
      const body = where === 'end' ? `${original}\n${injected}\n`
        : where === 'top' ? original.replace(IMPORT_ANCHOR, `${IMPORT_ANCHOR}\n${injected}`)
          : original.replace(anchor, `${anchor}\n${injected}`);
      fs.writeFileSync(tmp, body, 'utf8');
      const r = auditOutputSurface(tmp);
      assert.strictEqual(r.parseError, '', `${what}：注入之后仍应解析得动`);
      assert.ok(r.findings.length > 0, `${what} 必须被捞出来（原样注入的那行：${injected.trim()}）`);
      assert.ok(r.findings.some((h) => h.why.includes(wantWhy)),
        `${what} 的违例说明里要有「${wantWhy}」，实测：${JSON.stringify(r.findings.map((h) => h.why))}`);
    }
    for (const [what, from, to, wantWhy] of rewrites) {
      assert.ok(original.includes(from), `${what}：要改的原文没了（${from}）——改了源码就同步改这条`);
      fs.writeFileSync(tmp, original.replace(from, to), 'utf8');
      const rw = auditOutputSurface(tmp);
      assert.strictEqual(rw.parseError, '', `${what}：改完之后仍应解析得动`);
      assert.ok(rw.findings.some((h) => h.why.includes(wantWhy)),
        `${what} 的违例说明里要有「${wantWhy}」，实测：${JSON.stringify(rw.findings.map((h) => h.why))}`);
    }
    // **已知认不出**（如实钉住，不当成盯住了）：往 report() 生成的 lines[] 里塞一条人话——
    // 那是注册表驱动打印的正门，本**源码**闸审「谁在打印」，不审「打印的内容是不是编出来的」。
    // ★ 这一维在**运行时**另有人管（第 5 轮返工补的）：scripts/health-domains.mjs 的 auditLineShapes
    //   （默认拒绝闸⑧）判「这一行的 id 跟文案里的名字对不对得上、判定标记是不是逐字等于 verdicts」，
    //   下面那条「每一行都过一遍闸⑧」用例拿真跑出来的 lines[] 逐条审。
    //   所以「源码闸认不出」仍是事实，但它已经不是「谁也认不出」——别把这句读成后者。
    fs.writeFileSync(tmp, original.replace(anchor,
      `  lines.push({ id: null, text: '[startup-check] PASS 内存档位 · ok（这条谁也没审）' });\n${anchor}`), 'utf8');
    assert.deepStrictEqual(auditOutputSurface(tmp).findings, [],
      '这条是**已知认不出**：数据面绕法（把人话塞进 lines[]）本闸捞不出来，头注里已如实登记。捞出来了说明射程变了，把头注一起改');
    // 解析不出来 → 判红（绝不当成「没问题」）
    fs.writeFileSync(tmp, 'const x = (((;', 'utf8');
    assert.notStrictEqual(auditOutputSurface(tmp).parseError, '', '语法坏掉的文件必须判红，不许静默放行');
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
});

/**
 * 必修 3 · SKIP 路径的默认拒绝。
 * 上一轮 startup-check.test.ts 的注释写着「注册表里的六个域也都得被打印到」，
 * 但只在**非 SKIP** 夹具上断言。复核实测 SKIP 路径：lines 的 id 只有 ["backup","disk"]，
 * auditPanelIds 的 missing 有四条（autostart/supervisor/heartbeat/probe）——
 * 而 verdicts 里这四个域都有判定（全 unverified）。SKIP 是真机上最常走的路。
 */
test('P4 startup-check --dry：SKIP 路径也按注册表逐域印一行（未验 + 为什么），双向覆盖一条不缺', async () => {
  const { auditPanelIds, HEALTH_DOMAINS } = await import(REGISTRY) as {
    auditPanelIds: (ids: string[]) => { unknown: string[]; missing: string[] };
    HEALTH_DOMAINS: { id: string; label: string }[];
  };
  const dir = tmpRoot();
  try {
    // 三条 SKIP 路径逐条验：未安装态（无锁）/ 未安装态（有锁）/ 有意停止旗标
    /** [说明, 摆夹具, 额外环境变量, autostart 那行必须说的话] */
    const cases: [string, () => void, Record<string, string>, string][] = [
      // 前两条：脚本查过计划任务了（FAKE_TASK=0 ⇒ 查了没有）
      ['未安装态·既无任务也无锁', () => { /* 什么都不摆 */ }, { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0' }, '查不到计划任务'],
      ['未安装态·只有监督器锁', () => writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() }), { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '0' }, '查不到计划任务'],
      // 第三条：这条路**压根没查**（必修 10：有意停机最该秒退，绝不为它等一次子进程）——
      //   「没查」与「查了没有」都是 unverified，但读数必须分得开
      ['有意停止旗标', () => fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8'), { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1' }, '本次没查计划任务'],
    ];
    for (const [what, setup, extra, wantAutostart] of cases) {
      fs.rmSync(path.join(dir, 'supervisor.lock'), { force: true });
      fs.rmSync(path.join(dir, 'backend.stop'), { force: true });
      setup();
      const { json, err, out } = runDry(dir, {
        OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
        OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
        ...extra,
      });
      assert.ok(typeof json.skip === 'string' && json.skip.length > 0, `${what}：这条路必须走 SKIP，实测 skip=${JSON.stringify(json.skip)}`);
      const lines = json.lines as { id: string | null; text: string }[];
      const ids = lines.map((l) => l.id).filter((x): x is string => !!x);
      const audit = auditPanelIds(ids);
      assert.deepStrictEqual(audit.missing, [],
        `${what}：注册表 ${HEALTH_DOMAINS.length} 个域里有域一行都没打印出来（SKIP 是真机最常走的路，日志上一个字都没有说不过去）`);
      assert.deepStrictEqual(audit.unknown, [], `${what}：打印里出现了注册表没登记的读数`);
      // 判定面与打印面必须对得上：verdicts 里有判定的域，日志上都要看得见
      assert.deepStrictEqual(Object.keys(json.verdicts as object).sort(), [...ids].sort(),
        `${what}：verdicts 的域与打印出来的域对不上`);
      // 每一行还是那批原话（打印面的逐字比对在 SKIP 路径上同样成立）
      assert.deepStrictEqual(err.split(/\r?\n/).filter((l) => l.startsWith('[startup-check]')), lines.map((l) => l.text));
      assert.strictEqual(stdoutLines(out).length, 1, `${what}：SKIP 路径的 stdout 也只准有那一行 JSON`);
      // 启动链那四行要**带上自己的判定**，而且跟 verdicts 里的那一个逐字相同——
      // 「印了一行」不等于「印对了」：判定跟读数打架正是这张卡的老毛病。
      const verdicts = json.verdicts as Record<string, string>;
      for (const id of ['autostart', 'supervisor', 'heartbeat', 'probe']) {
        const l = lines.find((x) => x.id === id)!;
        const d = HEALTH_DOMAINS.find((x) => x.id === id)!;
        assert.ok(l.text.startsWith(`[startup-check] ${verdicts[id]!.toUpperCase()} ${d.label} · `),
          `${what}：${id} 那行要带自己的判定（verdicts 说 ${verdicts[id]}），实测「${l.text}」`);
        assert.ok(l.text.split(' · ').slice(1).join(' · ').trim().length > 0, `${what}：${id} 那行还要给出读数（为什么这么判），实测「${l.text}」`);
      }
      // 「没查」与「查了没有」都是 unverified，但读数必须分得开；SKIP 路径一律没探后端
      assert.ok(lines.find((x) => x.id === 'autostart')!.text.includes(wantAutostart),
        `${what}：autostart 那行要说「${wantAutostart}」，实测「${lines.find((x) => x.id === 'autostart')!.text}」`);
      assert.ok(lines.find((x) => x.id === 'probe')!.text.includes('本次没探'), `${what}：probe 要说清没探`);
      assert.strictEqual(verdicts.autostart, 'unverified', `${what}：没查／查了没有 都是未验`);
      assert.strictEqual(verdicts.probe, 'unverified', `${what}：没探＝未验`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 4-8 · finish() 里那段 strayIds（「没登记的读数溜进来 ⇒ 当场多印一行并判红，不等门禁下次跑」）
 * 与 `if (strayIds.length) process.exit(1)`。
 * 上一轮**整块拿掉 → 44/44 全绿**：判定与审计读的是同一张表，真表下这条路根本走不到。
 * 现在用 `OWLAGENT_STARTUP_CHECK_REGISTRY`（只在 --dry 下认）换一张「故意少登记 autostart」的假表当夹具：
 * 断言键 task 就没有对应的健康域了，report() 会为它多印一行、strayIds 捞到它、退出码 1。
 */
test('P4 startup-check --dry：没登记的读数溜进判定 → 当场多印一行并退 1（拿假注册表当夹具真跑）', async () => {
  const dir = tmpRoot();
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-strayreg-'));
  const fixture = path.join(fixDir, 'registry-without-autostart.mjs');
  try {
    // 夹具＝**真注册表的源码副本**，只把 autostart 这个域整条删掉。
    // 于是启动链断言键 task 就没有对应的健康域了——正是 report() 那条
    // 「? <键> · 这个断言键没有对应的健康域」的现场。
    // ★ 为什么是「源码副本」而不是上一版那种 `export * from 真表` + 覆盖 HEALTH_DOMAINS：
    //   再导出的那几个函数（classifyDomain / auditJudgement / expectedReport / auditLineShapes…）
    //   闭包里绑的仍是**真表**那份 HEALTH_DOMAINS，覆盖导出改不了它们看见的表。
    //   脚本那一半原先看不出差别（它自己 for…of 遍历覆盖后的表），但闸⑧要拿注册表现拼整份报告，
    //   两张表不一致就成了「拿另一份真值去对账」。源码副本让整张表在这一趟里真的少一个域。
    {
      const realSrc = fs.readFileSync(fileURLToPath(REGISTRY), 'utf8');
      const startMark = "  {\n    id: 'autostart',";
      const endMark = "  {\n    id: 'supervisor',";
      const a = realSrc.indexOf(startMark);
      const b = realSrc.indexOf(endMark);
      assert.ok(a > 0 && b > a, '夹具生成失败：注册表里找不到 autostart / supervisor 两个域的边界（表的写法变了就同步改这里）');
      const policyUrl = new URL('../../../../scripts/supervisor-policy.mjs', import.meta.url).href;
      const fixtureSrc = (realSrc.slice(0, a) + realSrc.slice(b)).split("'./supervisor-policy.mjs'").join(JSON.stringify(policyUrl));
      fs.writeFileSync(fixture, fixtureSrc, 'utf8');
    }
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    };
    // ① 基准：真表 → 四项皆真、退 0（证明下面那个 1 是 stray 判出来的，不是夹具本身有毛病）
    assert.strictEqual(runDry(dir, base).code, 0, '真表下这组夹具本来是退 0 的');

    // ② 假表：断言键 task 没有对应的域 ⇒ 多印两行（一行「这个断言键没有对应的健康域」+ 一行 stray 汇总）+ 退 1
    const { code, json, err } = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_REGISTRY: fixture });
    const lines = json.lines as { id: string | null; text: string }[];
    assert.ok(lines.some((l) => l.id === 'task' && l.text.includes('这个断言键没有对应的健康域')),
      `应当为没登记的断言键多印一行，实测：${JSON.stringify(lines.map((l) => l.text))}`);
    assert.ok(lines.some((l) => l.text.includes('判定里出现了注册表没登记的读数：task')),
      `应当多印一行 stray 汇总，实测：${JSON.stringify(lines.map((l) => l.text))}`);
    assert.strictEqual(code, 1, 'stray 必须当场判红，不等门禁下次跑');
    // 打印面照旧逐字对得上（stray 那两行也是经 emit 出去的）
    assert.deepStrictEqual(err.split(/\r?\n/).filter((l) => l.startsWith('[startup-check]')), lines.map((l) => l.text));
    assert.strictEqual((json.verdicts as Record<string, string>).autostart, undefined, '夹具里没有 autostart 域，判定表里就不该有它');

    // ★ 2026-09-09 收官轮：`?` 行与 stray 那一行**也要逐字过一遍闸⑧**。
    //   上一轮这两行整维没人管——复核真注入实测三条全绿：尾巴加一句好话 / 报的键名换成别的域 /
    //   同一条 push 两遍，三份门禁 84/84 一次都没红。原因就是这条路只有这个夹具走得到，
    //   而这个夹具当时没把行喂进闸里。
    //   闸必须从**同一张假表**加载：脚本这一趟用的就是它，拿真表去现拼期望值等于换了一份真值。
    const fixReg = await import(new URL(`file:///${fixture.replace(/\\/g, '/')}`).href) as LineGate;
    // 夹具切得对不对，按**真解析出来的那张表**判，不按源码文本判：这一条同时覆盖了
    //   「autostart 真的没了」与「别的域一个都没少」，比先前那两条 fixtureSrc.includes 都严。
    assert.deepStrictEqual(fixReg.HEALTH_DOMAINS.map((d) => d.id),
      (await lineGate()).HEALTH_DOMAINS.filter((d) => d.id !== 'autostart').map((d) => d.id),
      '假表必须恰好少掉 autostart 这一个域——别的域一个都不许少');
    const fixCounts = countsOf(json, fixReg, 1);
    const fixTruth = truthOf(json, fixCounts, ['task']);
    assert.deepStrictEqual(fixReg.auditLineShapes(json.lines, json.verdicts, { skip: false, ...fixTruth }).bad, [],
      '假表这一趟真跑出来的行（含 `?` 行与 stray 行）有对不上的');
    /** [说明, 怎么改坏那一行] —— 复核 T11 / T12 / T14 三条的孪生形状，逐条必须红。 */
    const strayForges: [string, () => unknown[]][] = [
      ['`?` 行尾巴加一句好话',
        () => lines.map((l) => (l.id === 'task' ? { ...l, text: `${l.text}，一切正常，无需关注` } : l))],
      ['`?` 行报的键名不是它自己的',
        () => lines.map((l) => (l.id === 'task' ? { ...l, text: l.text.replace('? task ', '? backup ') } : l))],
      ['`?` 行多贴一条', () => [...lines, lines.find((l) => l.id === 'task')!]],
      ['`?` 行整条摘掉', () => lines.filter((l) => l.id !== 'task')],
      ['stray 那一行报的键名换成别的',
        () => lines.map((l) => (l.text.includes('判定里出现了注册表没登记的读数')
          ? { id: null, text: l.text.replace('：task——', '：backup——') } : l))],
      ['stray 那一行的尾巴（该去哪儿表态）被抹掉',
        () => lines.map((l) => (l.text.includes('判定里出现了注册表没登记的读数')
          ? { id: null, text: '[startup-check] 判定里出现了注册表没登记的读数：task' } : l))],
    ];
    for (const [what, forge] of strayForges) {
      assert.ok(fixReg.auditLineShapes(forge(), json.verdicts, { skip: false, ...fixTruth }).bad.length > 0,
        `${what}：闸⑧必须捞出来（第 9 轮复核 T11/T12/T14 就是从这儿穿过去的）`);
    }

    // ③ 这条旁路**只在 --dry 下认**：非 --dry 的真机运行永远读真表。
    //    真跑一次不带 --dry 的（摆上 backend.stop 走 SKIP，所以不会去起 schtasks、也不会发 HTTP），
    //    同一个环境变量必须**一点作用都没有**：退 0、stdout 上是那批人话行、没有 stray 那一行。
    fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8');
    const real = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        OWLAGENT_APP_DATA: dir,
        OWLAGENT_STARTUP_CHECK_STRICT: '',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
        OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
        OWLAGENT_STARTUP_CHECK_REGISTRY: fixture, // ← 非 --dry 下这一条必须被无视
      },
    });
    const realOut = String(real.stdout || '');
    assert.strictEqual(real.status, 0, `非 --dry 下这条旁路必须被无视（真表 ⇒ 没有 stray ⇒ 退 0），实测退 ${real.status}／stdout：${realOut.slice(0, 400)}`);
    assert.ok(!realOut.includes('这个断言键没有对应的健康域'), `非 --dry 下不许认那张假表，实测 stdout：${realOut.slice(0, 400)}`);
    // 顺带钉住：非 --dry 时人话走 **stdout**（那是真机上人唯一会看的通道），六个域一行不少
    assert.ok(realOut.includes('[startup-check] SKIP：'), `非 --dry 的人话要落在 stdout 上，实测：${realOut.slice(0, 300)}`);
    for (const label of ['开机自启', '监督器单例锁', '监督器锁心跳', '后端探针', '每日自动备份', '磁盘水位']) {
      assert.ok(realOut.includes(label), `非 --dry 的 stdout 上少了「${label}」那一行，实测：${realOut.slice(0, 800)}`);
    }
  } finally {
    fs.rmSync(fixDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修 5 · 铁律 0：老格式锁在 STRICT 下**照旧升红**。
 * 第 2 轮把 unverified 整档移出 STRICT_SOFT_KINDS 之后，隔离夹具实测这条由退 1 变成了退 0——
 * 覆盖面实打实变小，而报告里没有登记。这一轮给老格式锁单开 config 档，把它收回来。
 */
test('P4 startup-check --dry：老格式锁（无 heartbeatAt）在 STRICT 下升红；探不到磁盘/读不出备份仍不升红', () => {
  const dir = tmpRoot();
  try {
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' };
    // 老格式锁：活 pid + startedAt 新 + 没有 heartbeatAt
    writeLock(dir, { pid: process.pid, startedAt: Date.now() - 8 * 3600_000 });
    const loose = runDry(dir, base);
    assert.strictEqual(loose.code, 0, '不开 STRICT 时照旧退 0（不制造假红）');
    assert.strictEqual((loose.json.verdicts as Record<string, string>).heartbeat, 'unverified');
    const strict = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.strictEqual(strict.code, 1,
      `STRICT=1 时老格式锁必须升红（第 2 轮这里退成了 0，是没登记的收窄）。实测软报：${JSON.stringify(strict.json.soft)}`);
    assert.strictEqual((strict.json.soft as { id: string; kind: string }[]).find((s) => s.id === 'heartbeat')!.kind, 'config');

    // 反向自检：换成新格式锁（心跳刚写过）→ STRICT 也退 0。证明上面那个 1 是**老格式锁**判出来的
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    assert.strictEqual(runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_STRICT: '1' }).code, 0);
    // 另一组反向自检：真·「不知道」（探不到磁盘 / 读不出备份）在 STRICT 下**仍然不升红**——
    // 这一轮只把老格式锁那一档收回来，没有顺手把整个 unverified 档都升红
    for (const extra of [{ OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'unknown' }, { OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'none' }]) {
      const r = runDry(dir, { ...base, ...extra, OWLAGENT_STARTUP_CHECK_STRICT: '1' });
      assert.strictEqual(r.code, 0, `${JSON.stringify(extra)} 是真·不知道，STRICT 下不该升红，实测软报：${JSON.stringify(r.json.soft)}`);
      assert.ok((r.json.soft as { kind: string }[]).some((s) => s.kind === 'unverified'), '不升红 ≠ 不报：这条软报照样要落');
    }
    // 第三组反向自检：**压根没有锁**（不是老格式锁）——那是真·不知道，分级必须是 unverified 而不是 config。
    // 少了这一条的话，「老格式锁归 config」那条规则里的 `present === true` 那半就没人管了
    // （实测：把 present 那半去掉 → 三份门禁 59/59 全绿）。
    fs.rmSync(path.join(dir, 'supervisor.lock'), { force: true });
    const noLock = runDry(dir, base);
    const hb = (noLock.json.soft as { id: string; kind: string }[]).find((s) => s.id === 'heartbeat');
    assert.ok(hb, `没有锁时心跳也要落一条软报，实测：${JSON.stringify(noLock.json.soft)}`);
    assert.strictEqual(hb!.kind, 'unverified',
      '没部署监督器＝真·不知道，绝不能跟「老格式锁」共用 config 档（那会让「没装监督器」在 STRICT 下也升红）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 必修（第 5 轮返工·本轮最要紧的一条）· **非 --dry 那条路的端到端夹具**。
 *
 * 上一版整条非 --dry 路径**一个端到端夹具都没有**（只在「假注册表」那条用例的第③段真跑过一趟，
 * 而那一段只断言「某几个 label 在场 + SKIP 前缀在场 + 退出码 0」）。后果是实打实的：
 *   · 一行 `if (!DRY) process.exit(0);` 插在文件开头，真机那一趟什么都不印、退 0，三份门禁 69/69 一声不吭；
 *   · `const STRICT = DRY && process.env.OWLAGENT_STARTUP_CHECK_STRICT === '1';` 一改，
 *     `OWLAGENT_STARTUP_CHECK_STRICT=1` 的退出码由 1 变 0——而 scripts/verify.mjs 的「启动链断言」
 *     这一步认的就是这个退出码，门禁照样全绿；
 *   · emit 里把 UNVERIFIED 就地换成 PASS（第 5 轮复核 N13）、印之前把 lines[] 改一遍（N14）——
 *     两条都包在 `if (!DRY)` 里，--dry 那一趟一个字都不变。
 * 真机上会跑的**只有**这条路，所以它必须有夹具。
 *
 * 怎么做到「真跑非 --dry 又不碰真机」：摆一个 backend.stop 旗标走 SKIP 路径——
 * 那条路**在查计划任务之前就退**（不起 schtasks 子进程），probe 也压根不发 HTTP，
 * 备份/磁盘走 FAKE_*。夹具刻意**不摆监督器锁**：锁在的话读数里会有「Ns 前」这种随时钟走的数字，
 * 两趟之间跨秒就会假红。这样同一份夹具下 --dry 与非 --dry 的事实**完全相同**，
 * 于是可以拿 --dry 那一趟的 lines[] 当**期望值**，跟非 --dry 真实打印的 stdout 逐字比对。
 */
test('P4 startup-check（非 --dry·端到端）：真机那条路逐行与退出码都有夹具（SKIP 壳·不起 schtasks·不发 HTTP）', async () => {
  const reg = await lineGate();
  const { auditLineShapes } = reg;
  const dir = tmpRoot();
  try {
    fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8'); // 有意停止旗标 ⇒ SKIP，绝不去查计划任务
    const base = { OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' };
    const runReal = (extra: Record<string, string> = {}): { code: number; out: string; err: string } => {
      const r = spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_STARTUP_CHECK_STRICT: '', ...base, ...extra },
      });
      return { code: r.status ?? -1, out: String(r.stdout || ''), err: String(r.stderr || '') };
    };
    const nonEmpty = (s: string): string[] => s.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.length > 0);

    // ① 真机那一趟：退 0、**stderr 一个字都没有**、人话全在 stdout 上
    const real = runReal();
    assert.strictEqual(real.code, 0, `非 --dry 的 SKIP 路径该退 0，实测退 ${real.code}／stdout：${real.out.slice(0, 400)}`);
    assert.strictEqual(real.err, '',
      `非 --dry 一切正常时 stderr 上一个字都不许有（fakeValue 那处登记在册的 console.error 只在取值写错时出声）。实测：${real.err.slice(0, 400)}`);
    const realLines = nonEmpty(real.out);
    assert.ok(realLines.length >= 8, `真机那一趟至少要印出六个域 + 汇总行，实测只有 ${realLines.length} 行：${JSON.stringify(realLines)}`);

    // ② 同一份夹具的 --dry：stderr 的**每一行**（不是「带前缀的每一行」）都要逐字落在 lines[] 里
    const { code, json, err, out } = runDry(dir, base);
    assert.strictEqual(code, 0);
    const dryTexts = (json.lines as { id: string | null; text: string }[]).map((l) => l.text);
    assert.deepStrictEqual(nonEmpty(err), dryTexts,
      '--dry 的 stderr 上出现的**每一行**都必须在 lines[] 里——上一版比对前有一道 startsWith(前缀) 的过滤，'
      + '于是「印一条不带 [startup-check] 前缀的人话」两种模式下都印、门禁全绿（第 5 轮复核 N25）');
    assert.strictEqual(stdoutLines(out).length, 1, '--dry 的 stdout 只准有那一行 JSON');

    // ③ **非 --dry ≡ --dry**：真机那一趟印的每一行，跟机读 JSON 里的 lines[] 逐字相同。
    //    N13（emit 里改内容）/ N14（印之前改 lines[]）/ N8·N19（多印一行）都包在 if (!DRY) 里，
    //    只有这一条比得出来。
    if (process.platform === 'win32') {
      assert.deepStrictEqual(realLines, dryTexts,
        '真机那一趟印出来的行，必须跟 --dry 那趟的 lines[] 逐字相同（多一行、少一行、改一个字都算）');
    } else {
      // 非 Windows 上非 --dry 先撞「非 Windows」那条 skip，SKIP 原因那一行不同，其余逐字相同
      assert.strictEqual(realLines[0], '[startup-check] SKIP：非 Windows（计划任务/监督器为 Windows 形态）',
        `非 Windows 上第一行该是「非 Windows」那条 SKIP，实测：${realLines[0]}`);
      assert.deepStrictEqual(realLines.slice(1), dryTexts.slice(1),
        '除了 SKIP 原因那一行，真机那一趟与 --dry 那趟必须逐字相同');
    }

    // ④ 每一行都过一遍默认拒绝闸⑧（id 与文案里的名字对得上、判定标记逐字等于 verdicts 里的那一个；
    //    汇总行的条数与数字跟**按判定现算的真值**逐个对账）
    const verdicts = json.verdicts as Record<string, string>;
    const counts = countsOf(json, reg);
    assertCountsMatchJson(json, counts, '端到端 SKIP 壳');
    const truth = truthOf(json, counts);
    assert.deepStrictEqual(auditLineShapes(json.lines, verdicts, { skip: true, ...truth }).bad, [],
      '真跑出来的行里有形状对不上的');
    // 反向自检：几种「印了一行、但印的是编的」当场要红（否则闸⑧就是个摆设）
    const forge = (extra: { id: string | null; text: string }): string[] =>
      auditLineShapes([...(json.lines as unknown[]), extra], verdicts, { skip: true, ...truth }).bad;
    assert.ok(forge({ id: 'disk', text: '[startup-check] PASS 内存档位 · ok（这条谁也没审）' }).length > 0,
      '借一个登记在册的 id 印别人的读数（第 5 轮复核 N20）必须红');
    assert.ok(forge({ id: null, text: '[startup-check] PASS 内存档位 · ok（这条谁也没审）' }).length > 0,
      '往 lines[] 里塞一条 id 为 null 的编造汇总行（从第 3 轮起登记的「已知认不出」）必须红');
    // ★ 第 7 轮返工·**这一条才是上一轮真穿过去的那种**：伪造的汇总行**匹配得上**登记在册的形态，
    //   凭「形状白名单」一个字都挑不出毛病——真的「数据面 N/M」下面紧跟一条伪造的「数据面 6/6」。
    //   复核当时端到端真跑亲眼看到这两行一前一后印在 stderr 上，而脚本退出码是 0。
    assert.ok(forge({ id: null, text: '[startup-check] 数据面 6/6（任何平台、任何安装态都算）' }).length > 0,
      '真汇总行下面贴一条伪造的「数据面 6/6」必须红（匹配得上正则 ≠ 说的是真话）');
    assert.ok(forge({ id: null, text: '[startup-check] SKIP：一切正常，无需关注' }).length > 0,
      '多伪造一条 SKIP 汇总行必须红');
    assert.ok(forge({ id: null, text: '[startup-check] 判定里出现了注册表没登记的读数：无——一切正常' }).length > 0,
      '没有 stray 却印一条 stray 汇总行必须红');
    // 就地把真汇总行的数字改成谎话（不新增行，多重集里一条不多一条不少）
    const liar = (json.lines as { id: string | null; text: string }[])
      .map((l) => (l.id === null && l.text.includes('数据面 ') ? { id: null, text: '[startup-check] 数据面 6/6（任何平台、任何安装态都算）' } : l));
    assert.ok(auditLineShapes(liar, verdicts, { skip: true, ...truth }).bad.some((b) => b.includes('跟真值现拼出来的那一行对不上')),
      '把真汇总行就地改成谎话必须红');
    // 整条摘掉（日志上一个字都没有，最难发现的那种退化）
    const dropped = (json.lines as { id: string | null; text: string }[])
      .filter((l) => !(l.id === null && l.text.includes('数据面 ')));
    assert.ok(auditLineShapes(dropped, verdicts, { skip: true, ...truth }).bad.length > 0,
      '把数据面汇总行整条摘掉必须红');
    const flipped = (json.lines as { id: string | null; text: string }[])
      .map((l) => (l.id === 'probe' ? { ...l, text: l.text.replace('UNVERIFIED', 'PASS') } : l));
    assert.ok(auditLineShapes(flipped, verdicts, { skip: true, ...truth }).bad.length > 0,
      '把 UNVERIFIED 就地换成 PASS（第 5 轮复核 N13/N14）必须红');

    // ⑤ **STRICT=1 时真机那一趟必须退 1**。scripts/verify.mjs 的「启动链断言」认的就是这个退出码；
    //    `const STRICT = DRY && …` 这一笔改下去，这里当场由 1 变 0。
    const strict = runReal({ OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.strictEqual(strict.code, 1,
      `非 --dry + STRICT=1 的 SKIP 必须判失败（装完即可当硬门禁用），实测退 ${strict.code}／stdout：${strict.out.slice(0, 400)}`);
    assert.ok(strict.out.includes('STRICT 已开 → 判失败'),
      `末行要说清是 STRICT 把它判红的，实测：${strict.out.slice(-300)}`);
    // 反向自检：不开 STRICT 就是 0（证明上面那个 1 是 STRICT 判出来的，不是夹具本来就红）
    assert.strictEqual(runReal().code, 0);

    // ⑥ 硬红（机器自己坏了）在真机 SKIP 路径下照样退 1
    const hard = runReal({ OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'critical' });
    assert.strictEqual(hard.code, 1, `磁盘 critical 在 SKIP 路径下也要判红，实测退 ${hard.code}`);
    assert.ok(hard.out.includes('1 条硬红'), `硬红要印在真机那一趟的 stdout 上，实测：${hard.out.slice(-300)}`);

    // ⑦ FAKE_* 写错值：真机那一趟同样退 2、报在 stderr（fakeValue 那处 console.error 唯一会出声的时候）
    const wrong = runReal({ OWLAGENT_STARTUP_CHECK_FAKE_DISK: '爆盘' });
    assert.strictEqual(wrong.code, 2, `认不得的取值必须当场退 2，绝不静默回落，实测退 ${wrong.code}`);
    assert.ok(wrong.err.includes('不是认得的取值'), `报错要落在 stderr 上，实测：${wrong.err.slice(0, 300)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 默认拒绝闸⑧（auditLineShapes）跑在**每一条真实路径**上：非 SKIP 的四种形态各来一趟。
 * 上一版只有 SKIP 路径那条用例逐行核对过「判定标记 + label」，非 SKIP 路径没人管——
 * 而非 SKIP 才是装好之后真机每天走的那条。
 */
test('P4 startup-check --dry：每一行的形状都过默认拒绝闸⑧（非 SKIP 的四种形态逐个真跑）', async () => {
  const reg = await lineGate();
  const { auditLineShapes } = reg;
  const dir = tmpRoot();
  try {
    /** [说明, 摆什么锁, 额外环境变量] */
    const cases: [string, unknown | null, Record<string, string>][] = [
      ['四项皆真 + 数据面全绿', { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() },
        { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' }],
      ['老格式锁 + 备份硬红 + 磁盘 critical', { pid: process.pid, startedAt: Date.now() },
        { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'error', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'critical' }],
      ['探针不过 + 读不出备份 + 探不到磁盘', { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() },
        { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '0', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'none', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'unknown' }],
      ['心跳停了（硬红）+ 备份超期 + 磁盘 tight', { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() - 8_000_000 },
        { OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1', OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200', OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'overdue', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'tight' }],
    ];
    for (const [what, lock, extra] of cases) {
      fs.rmSync(path.join(dir, 'supervisor.lock'), { force: true });
      if (lock) writeLock(dir, lock);
      const { json, err } = runDry(dir, extra);
      assert.strictEqual(json.skip, null, `${what}：这一组该走非 SKIP 路径`);
      const counts = countsOf(json, reg);
      assertCountsMatchJson(json, counts, what);
      const truth = truthOf(json, counts);
      // ★ 第 9 轮返工：chainBooleans 取自那行 JSON，所以先证明**那几个布尔键本身**没说谎——
      //   夹具里 FAKE_TASK / FAKE_HEALTH 是确定性的，期望值由夹具直接给，不从脚本的产出反推。
      assert.strictEqual(json.task, extra.OWLAGENT_STARTUP_CHECK_FAKE_TASK === '1',
        `${what}：JSON 的 task 与夹具设的 FAKE_TASK 对不上`);
      assert.strictEqual(json.health, extra.OWLAGENT_STARTUP_CHECK_FAKE_HEALTH === '200',
        `${what}：JSON 的 health 与夹具设的 FAKE_HEALTH 对不上`);
      const audit = auditLineShapes(json.lines, json.verdicts, { skip: false, ...truth });
      assert.deepStrictEqual(audit.bad, [], `${what}：印出来的行有形状对不上的`);
      // ★ 第 9 轮返工·**域行那条通道**（第 8 轮复核 Y3/Y4/M1/M1b/V10/V1 从这里穿过去，端到端真跑
      //   日志上白纸黑字印出 `PASS 锁心跳 < 60s · 8074s 前`，而三份门禁 81/81 全绿）。
      //   两类各来一条：**就地**把某一行的判定标记改一个字（不新增行、不改数字、不改读数），
      //   以及在真行旁边**多贴一条**重复域行。
      const domLines = json.lines as { id: string | null; text: string }[];
      for (const d of reg.HEALTH_DOMAINS) {
        // 软报行（`SOFT <域名>（<落差>）：…`）不是这个域自己那一行读数；
        // 分界必须跟闸⑧用同一把尺（名字后面是否跟着「（」）——
        // 光看标记是不是 SOFT 会把【磁盘 tight / 备份超期】这种真机常态当成「没印」。
        const row = domLines.find((l) => l.id === d.id && !l.text.startsWith(`[startup-check] SOFT ${d.label}（`));
        assert.ok(row, `${what}：${d.id} 那一行没印出来`);
        const marks = ['PASS', 'FAIL', 'SKIP', 'UNVERIFIED', 'HARD', 'SOFT'];
        const now = marks.find((m) => row!.text.startsWith(`[startup-check] ${m} `))!;
        for (const other of marks.filter((m) => m !== now)) {
          const flipped = domLines.map((l) => (l === row ? { ...l, text: l.text.replace(`[startup-check] ${now} `, `[startup-check] ${other} `) } : l));
          assert.ok(auditLineShapes(flipped, json.verdicts, { skip: false, ...truth }).bad.length > 0,
            `${what}：把 ${d.id} 那一行的 ${now} 就地改成 ${other} 必须红（不新增行、不改数字，第 8 轮复核 Y3/Y4 就是这么穿的）`);
        }
        const dup = [...domLines, { id: d.id, text: row!.text }];
        assert.ok(auditLineShapes(dup, json.verdicts, { skip: false, ...truth }).bad
          .some((b) => b.includes('是多印出来的')),
          `${what}：在 ${d.id} 的真行旁边多贴一条一模一样的必须红（第 8 轮复核 M1/M1b/V1/V10）`);
        assert.ok(auditLineShapes(domLines.filter((l) => l !== row), json.verdicts, { skip: false, ...truth }).bad
          .some((b) => b.includes('少印了')),
          `${what}：把 ${d.id} 那一行整条摘掉必须红`);
      }
      // 计数行**尾巴那串 id 清单**（三个数全对、清单指错域：第 8 轮复核 M4/V7）
      const countRow = domLines.find((l) => l.id === null && l.text.includes('条硬红'))!;
      for (const forgedTail of [
        countRow.text.replace(/：.*$/, '：硬红 backup'),
        countRow.text.replace(/：(?![^：]*条会升).*$/, ''),
        `${countRow.text}${countRow.text.includes('：') ? '、软报 backup(config)' : '：软报 backup(config)'}`,
      ]) {
        if (forgedTail === countRow.text) continue;
        const tailed = domLines.map((l) => (l === countRow ? { id: null, text: forgedTail } : l));
        assert.ok(auditLineShapes(tailed, json.verdicts, { skip: false, ...truth }).bad.length > 0,
          `${what}：计数行尾巴改成「${forgedTail}」必须红（三个数全对不等于说的是真话）`);
      }
      // ★ 第 7 轮返工：这四种形态里**每一种**都再来一遍「凑得上形状的谎话」——
      //   这四组的硬红/软报条数、启动链几分之几各不相同，正好把汇总行的三路数字各验一遍。
      for (const forged of [
        '[startup-check] 数据面 6/6（任何平台、任何安装态都算）',
        `[startup-check] 启动链 ${counts.chainTotal}/${counts.chainTotal}`,
        '[startup-check] 0 条硬红（机器自己坏了，SKIP 路径下也判红）· 0 条软报（本次不判红·STRICT=1 时按分级升红：0 条会升）',
        '[startup-check] SKIP：一切正常，无需关注',
      ]) {
        const withForged = [...(json.lines as unknown[]), { id: null, text: forged }];
        assert.ok(auditLineShapes(withForged, json.verdicts, { skip: false, ...truth }).bad.length > 0,
          `${what}：伪造一条「${forged}」必须红（它匹配得上登记在册的形态，靠形状白名单挑不出毛病）`);
      }
      // 打印面同时逐字对得上（每一行，不再按前缀过滤）
      assert.deepStrictEqual(err.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.length > 0),
        (json.lines as { text: string }[]).map((l) => l.text), `${what}：stderr 与 lines[] 逐字比对`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 第 6 轮返工 · **三条至今没人验的兜底路**（每条都是先拿变异实测打出来的空档，再补的夹具）。
 *
 * 做法：把这三处兜底逐条改坏、真跑这张卡的三份门禁 —— 三条**全绿穿过**（当时基线 71/71）：
 *   · 锁文件读不出（JSON 坏了）那条 catch 里 `alive: false` 改成 `alive: true`  → exit 0；
 *   · statfs 抛异常那条 catch 里 `{known:false, tier:null}` 改成 `{known:true, tier:'ok'}` → exit 0；
 *   · 软报分级 `softKindOf(…) ?? 'signal'` 的兜底改成 `?? 'noise'`（signal 在 STRICT 下升红、noise 不升）→ exit 0。
 * 三条都是「读不出 / 算不出 / 没分级」时该往**严**了兜的地方，一改就变成往松了兜，
 * 而门禁一声不吭 —— 那正是这张卡立项要消灭的「拿绿色冒充没验到」。
 */
test('P4 startup-check --dry：supervisor.lock 是坏 JSON 时按「读不出＝没在服务」兜底（绝不当成持锁者还活着）', () => {
  const dir = tmpRoot();
  try {
    // 锁文件在、但内容是坏的（半写 / 被别的东西覆盖过 —— 真机上断电写一半就是这个现场）
    fs.writeFileSync(path.join(dir, 'supervisor.lock'), '{"pid": 4242, "heartbeat', 'utf8');
    const { json, code } = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    });
    const lines = (json.lines as { id: string | null; text: string }[]);
    const sup = lines.find((l) => l.id === 'supervisor')!;
    // ★ 这几条就是变异钉：catch 里的 alive 一旦兜成 true，旧格式锁那一支
    //   （lockPidOk = oldFormatLock ? lock.alive : …）当场翻成 true：这行由 FAIL 变 PASS、退出码由 1 变 0。
    assert.ok(sup.text.startsWith('[startup-check] FAIL '),
      `锁读不出 ⇒ 这一项就是不过，绝不许拿一个读不出的文件冒充「持锁者还在服务」，实测：${sup.text}`);
    assert.ok(sup.text.includes('锁里没有可用 pid'), `读数要说清为什么不过，实测：${sup.text}`);
    assert.strictEqual(json.lockPid, false, `T91 那个旧布尔键也得是 false，实测 ${JSON.stringify(json.lockPid)}`);
    assert.strictEqual((json.verdicts as Record<string, string>).supervisor, 'hard',
      `锁在、却读不出 ⇒ 该接管 ⇒ 硬红（不是 pass、也不是 unverified），实测 ${(json.verdicts as Record<string, string>).supervisor}`);
    assert.strictEqual(code, 1, '锁读不出就是启动链少了一项，必须判红');
    // 心跳那一行同时按「旧格式锁 ageMs=-1」处理：不报心跳，也绝不报一个编出来的秒数
    const hb = lines.find((l) => l.id === 'heartbeat')!;
    assert.ok(!/\d+s 前/.test(hb.text), `锁读不出时不许报心跳秒数（那个数字是编的），实测：${hb.text}`);

    // ★ 第 7 轮返工补：锁**读得出、但 pid 不是整数**（'4242' 这种字符串）——同样是「没有可用 pid」。
    //   复核实测把 `Number.isInteger(rec?.pid) ? rec.pid : null` 放宽成 `rec?.pid ?? null` → 77/77 全绿，
    //   而那条启动链读数行会印出 `pid=4242 已不在`：一个编出来的 pid，读日志的人会拿它去 taskkill。
    writeLock(dir, { pid: '4242', startedAt: 1, heartbeatAt: Date.now() });
    const strPid = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    });
    const strSup = (strPid.json.lines as { id: string | null; text: string }[]).find((l) => l.id === 'supervisor')!;
    assert.ok(strSup.text.includes('锁里没有可用 pid'),
      `pid 是字符串 '4242' ⇒ 读数必须说「锁里没有可用 pid」，绝不把它当 pid 印出来，实测：${strSup.text}`);
    assert.ok(!strSup.text.includes('pid=4242'), `不许印出一个编出来的 pid，实测：${strSup.text}`);
    // 反面：换成真整数 pid，这一行就该印出它（证明上面那条不是「永远说没有 pid」）
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const intPid = runDry(dir, {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    });
    const intSup = (intPid.json.lines as { id: string | null; text: string }[]).find((l) => l.id === 'supervisor')!;
    assert.ok(intSup.text.includes(`pid=${process.pid}`), `整数 pid 要照实印出来，实测：${intSup.text}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 第 7 轮返工 · `readDiskFacts` 的 `tier === null` 那条早退（**量到了、但量到的数不成立**）。
 * 复核实测把它兜成 `{ known:true, tier:'ok' }` → 三份门禁 77/77 全绿：它离上一轮刚钉住的
 * 「statfs 抛异常」那条 catch 只隔三行、语义同类（都是「不知道」），却因为没人验而整条敞着。
 * 现场是真的：网络盘 / 容器挂载上 statfs 回来 blocks=0，兜成 ok 就是把「不知道」印成「档位 ok」判绿。
 * 夹具是纯加法的 OWLAGENT_STARTUP_CHECK_FAKE_STATFS=zero（只作用在这一支，且只压得出「不知道」）。
 */
test('P4 startup-check（非 --dry）：statfs 量到的数不成立时如实说「不成立」（绝不兜成 ok 档）', () => {
  const dir = tmpRoot();
  try {
    const run = (extra: Record<string, string>): { code: number; out: string; err: string } => {
      const r = spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          OWLAGENT_APP_DATA: dir,
          OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentNoSuchTask_ForZeroStatfsFixture',
          OWLAGENT_STARTUP_CHECK_STRICT: '',
          OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
          OWLAGENT_STARTUP_CHECK_FAKE_DISK: '', // ← 不伪造档位，才落得到 statfs 那一支
          ...extra,
        },
      });
      return { code: r.status ?? -1, out: String(r.stdout || ''), err: String(r.stderr || '') };
    };
    const diskLine = (out: string): string | undefined => out.split(/\r?\n/).find((l) => l.includes('磁盘水位'));

    const zero = run({ OWLAGENT_STARTUP_CHECK_FAKE_STATFS: 'zero' });
    const line = diskLine(zero.out);
    assert.ok(line, `磁盘那一行必须还在（数不成立不等于不报），实测：${zero.out.slice(0, 600)}`);
    assert.ok(line!.includes('UNVERIFIED'),
      `量到的数不成立＝**没验到**，绝不许兜成一个档位判绿，实测：${line}`);
    assert.ok(line!.includes('量到的数不成立'), `读数要说清是哪一种「没数」，实测：${line}`);
    assert.ok(!/档位 (ok|tight|low|critical)/.test(line!),
      `这一支绝不许报出一个档位（那个档位是编的），实测：${line}`);
    // 与隔壁那条 catch（本机取不到）**分得开**：两种「没数」的现场不同，处置也不同
    assert.ok(!line!.includes('本机取不到磁盘余量'), `别跟「压根量不到」那条 catch 混成一句，实测：${line}`);
    assert.strictEqual(zero.code, 0, `量不出数不该判红（那是未验、不是坏了），实测退 ${zero.code}`);

    // 反面①：不设这个开关，同一条路真走 statfs ⇒ 报得出档位与余量数字
    //        （证明上面那个 UNVERIFIED 是「数不成立」判出来的，不是这条夹具本来就红）
    const real = diskLine(run({}).out);
    assert.ok(real && /档位 (ok|tight|low|critical)/.test(real),
      `不设开关时该真量出一个档位来，实测：${real}`);
    // 反面②：认不得的取值照旧当场退 2，绝不静默回落（新开关同样吃这条纪律）
    assert.strictEqual(run({ OWLAGENT_STARTUP_CHECK_FAKE_STATFS: '0' }).code, 2,
      '新开关写错值也必须退 2，绝不静默回落');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 第 9 轮返工 · **伪造开关不许改真机的退出码**（这一族一起管，不是只补 FAKE_STATFS 那一个实例）。
 *
 * 病灶（第 8 轮复核真机实测）：FAKE_DISK 与 FAKE_STATFS 都**不受 --dry 约束**，于是本机真盘被
 * 门槛造成 critical 时，设上任一个开关都能把 `HARD 磁盘水位`（EXIT=1）压成绿——
 * FAKE_STATFS=zero 压成 `UNVERIFIED · 量到的数不成立`、FAKE_DISK=ok 干脆印成 `PASS · 按 ok 伪造`，
 * 两条**退出码都由 1 变 0**，而 scripts/verify.mjs 的「启动链断言」认的就是这个退出码。
 * 修法不是砍开关（那会让那几条早退重新没夹具＝弱化能力），而是「先真量一把再决定认不认伪造」。
 * 两侧都验：真读数是硬红 ⇒ 伪造一律不被采信；真读数不是硬红 ⇒ 伪造照旧生效（护栏不许误伤夹具）。
 */
test('P4 startup-check（非 --dry）：真读数是硬红时，FAKE_DISK / FAKE_STATFS / FAKE_BACKUP 一律压不住（退出码改不了）', () => {
  const dir = tmpRoot();
  try {
    // 有意停止旗标 ⇒ 走 SKIP 路径（不起 schtasks、不发 HTTP），数据面段照常算——磁盘那一支照走 statfs。
    fs.writeFileSync(path.join(dir, 'backend.stop'), '', 'utf8');
    const run = (extra: Record<string, string>): { code: number; out: string } => {
      const r = spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          OWLAGENT_APP_DATA: dir,
          OWLAGENT_STARTUP_CHECK_STRICT: '',
          OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
          OWLAGENT_STARTUP_CHECK_FAKE_DISK: '',
          OWLAGENT_STARTUP_CHECK_FAKE_STATFS: '',
          ...extra,
        },
      });
      return { code: r.status ?? -1, out: String(r.stdout || '') };
    };
    const nonEmpty = (out: string): string[] => out.split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
    const diskLine = (out: string): string => nonEmpty(out).find((l) => l.includes('磁盘水位')) || '';
    // 把本机这块真盘的 critical 线拉到天上去：真读数**一定**是 critical（不依赖开发机剩多少）
    const CRIT = { OWLAGENT_DISK_CRIT_BYTES: '999999999999999' };

    // ① 基线：不设任何伪造开关，真读数是硬红 ⇒ 退 1
    const bare = run(CRIT);
    assert.strictEqual(bare.code, 1, `真盘判 critical 时该退 1，实测退 ${bare.code}／${bare.out.slice(-300)}`);
    assert.ok(diskLine(bare.out).includes('HARD'), `实测：${diskLine(bare.out)}`);

    // ② FAKE_STATFS=zero 压不住（第 8 轮复核实测这里退 0）
    const zero = run({ ...CRIT, OWLAGENT_STARTUP_CHECK_FAKE_STATFS: 'zero' });
    assert.strictEqual(zero.code, 1,
      `FAKE_STATFS 绝不许把真机的硬红压成绿（夹具旁路改真机退出码），实测退 ${zero.code}／${diskLine(zero.out)}`);
    assert.ok(diskLine(zero.out).includes('HARD') && diskLine(zero.out).includes('伪造开关未被采信'),
      `那一行要说清伪造没被采信，实测：${diskLine(zero.out)}`);

    // ③ 同类的 FAKE_DISK=ok 同样压不住（它更狠：能直接说出「档位 ok」）
    const okFake = run({ ...CRIT, OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(okFake.code, 1,
      `FAKE_DISK 是同一类开关，同一道护栏必须一起管住，实测退 ${okFake.code}／${diskLine(okFake.out)}`);
    assert.ok(!diskLine(okFake.out).includes('按 ok 伪造'),
      `真读数是硬红时绝不许印「按 ok 伪造」，实测：${diskLine(okFake.out)}`);

    // ④ 反面（护栏不许误伤）：真读数不是硬红时，两个开关照旧生效、照旧退 0
    const zeroOk = run({ OWLAGENT_STARTUP_CHECK_FAKE_STATFS: 'zero' });
    assert.strictEqual(zeroOk.code, 0, `真盘没事时这条夹具照旧退 0，实测退 ${zeroOk.code}`);
    assert.ok(diskLine(zeroOk.out).includes('量到的数不成立'), `实测：${diskLine(zeroOk.out)}`);
    const diskOk = run({ OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(diskOk.code, 0, `真盘没事时 FAKE_DISK=ok 照旧生效，实测退 ${diskOk.code}`);
    assert.ok(diskOk.out.includes('按 ok 伪造'), `实测：${diskLine(diskOk.out)}`);

    // ⑤ **同一族的第三个成员**：FAKE_BACKUP 也不受 --dry 约束，同一道护栏必须一起管住。
    //    真备份硬红＝开着备份 + 上轮报错 + 那一轮没落成包（lastPackedAt ≠ lastAt）。
    fs.writeFileSync(path.join(dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(dir, 'backup-state.json'),
      JSON.stringify({ lastAt: Date.now(), lastPackedAt: 1, lastError: '打包时磁盘写入失败' }), 'utf8');
    const backupLine = (out: string): string => nonEmpty(out).find((l) => l.includes('每日自动备份')) || '';
    const bareBk = run({ OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: '', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(bareBk.code, 1, `真备份硬红时该退 1，实测退 ${bareBk.code}／${backupLine(bareBk.out)}`);
    assert.ok(backupLine(bareBk.out).includes('HARD'), `实测：${backupLine(bareBk.out)}`);
    const bkFake = run({ OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(bkFake.code, 1,
      `FAKE_BACKUP 绝不许把真机的备份硬红压成绿，实测退 ${bkFake.code}／${backupLine(bkFake.out)}`);
    // （备份那一行的 describe 只在「读不到」时才印来源，所以这里比的是「真错误原话印出来了」，
    //   而不是像磁盘那行那样另印一句「伪造开关未被采信」——那句在这一行永远印不出来，写了就是死文字。）
    assert.ok(backupLine(bkFake.out).includes('HARD') && backupLine(bkFake.out).includes('打包时磁盘写入失败'),
      `那一行要印出真的那条错误（证明用的是真读数、不是伪造），实测：${backupLine(bkFake.out)}`);
    // 反面（护栏不许误伤）：把那两个文件挪走 ⇒ 真读数不是硬红 ⇒ FAKE_BACKUP 照旧生效
    fs.rmSync(path.join(dir, 'backup-state.json'));
    fs.rmSync(path.join(dir, 'backup-settings.json'));
    const bkOk = run({ OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(bkOk.code, 0, `真备份没事时 FAKE_BACKUP=ok 照旧生效，实测退 ${bkOk.code}／${backupLine(bkOk.out)}`);
    assert.ok(backupLine(bkOk.out).includes('PASS'), `实测：${backupLine(bkOk.out)}`);

    // ══ 2026-09-09 收官轮补的**第二侧**（第 9 轮复核在真机上实测穿过去的那三条）══
    //    上一版护栏的判据是「真读数判成 hard」，只覆盖退出码表达式的一半；另一半是
    //    `softRed = STRICT && soft.some(strictWorthy)`——于是 STRICT 开着时，
    //    `FAKE_DISK=ok` / `FAKE_STATFS=zero` / `FAKE_BACKUP=ok` 照旧把「磁盘 low」「备份超期」
    //    这类**会判红的**读数盖成绿，真机 EXIT 由 1 压成 0。现在两处护栏都问同一个 wouldRedden。
    //
    //    这里为什么不断言退出码：这条夹具走的是 **SKIP 壳**（backend.stop），而 SKIP 路径下
    //    `finish()` 是 `exit(hard.length || STRICT ? 1 : 0)`——STRICT 一开就恒为 1，
    //    退出码分辨不出护栏有没有生效。所以断言两样**决定退出码的东西**：
    //      · 那一行印的是真读数（伪造没被采信），不是 `按 ok 伪造`；
    //      · 计数行里「N 条会升」大于 0——非 SKIP 路径的 `softRed` 就是由它决定的。
    const countLine = (out: string): string => nonEmpty(out).find((l) => l.includes('条硬红')) || '';
    const upCount = (out: string): number => Number(/：(\d+) 条会升/.exec(countLine(out))?.[1] ?? -1);
    // 把 low 线拉到天上（crit 留默认 2GB）⇒ 本机真盘一定判 low（soft/signal），而不是 critical
    const LOW = { OWLAGENT_DISK_LOW_BYTES: '999999999999999', OWLAGENT_STARTUP_CHECK_STRICT: '1' };
    const lowBare = run(LOW);
    assert.ok(diskLine(lowBare.out).includes('SOFT') && diskLine(lowBare.out).includes('档位 low'),
      `基线：真盘该判 low 软报，实测：${diskLine(lowBare.out)}`);
    assert.ok(upCount(lowBare.out) > 0,
      `基线：STRICT 下 low 是会升红的那一档（非 SKIP 路径的退出码就由它决定），实测：${countLine(lowBare.out)}`);
    for (const [what, extra] of [
      ['FAKE_DISK=ok', { OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' }],
      ['FAKE_STATFS=zero', { OWLAGENT_STARTUP_CHECK_FAKE_STATFS: 'zero' }],
    ] as [string, Record<string, string>][]) {
      const r = run({ ...LOW, ...extra });
      assert.ok(diskLine(r.out).includes('伪造开关未被采信'),
        `STRICT 下 ${what} 绝不许盖住会判红的真读数，实测：${diskLine(r.out)}`);
      assert.ok(!diskLine(r.out).includes('按 ok 伪造') && !diskLine(r.out).includes('量到的数不成立'),
        `STRICT 下 ${what} 印出来的必须是真读数，实测：${diskLine(r.out)}`);
      assert.ok(upCount(r.out) > 0,
        `STRICT 下 ${what} 不许把「会升红的条数」抹成 0（那正是非 SKIP 路径退出码由 1 变 0 的病灶），实测：${countLine(r.out)}`);
    }
    // 反面（护栏不许误伤）：**不开 STRICT** 时 low 不会升红，两个开关照旧生效
    for (const [what, extra] of [
      ['FAKE_DISK=ok', { OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' }],
      ['FAKE_STATFS=zero', { OWLAGENT_STARTUP_CHECK_FAKE_STATFS: 'zero' }],
    ] as [string, Record<string, string>][]) {
      const r = run({ OWLAGENT_DISK_LOW_BYTES: '999999999999999', ...extra });
      assert.strictEqual(r.code, 0, `不开 STRICT 时 low 不判红，${what} 该照旧生效，实测退 ${r.code}／${diskLine(r.out)}`);
      assert.ok(!diskLine(r.out).includes('伪造开关未被采信'),
        `不开 STRICT 时护栏不该拦这一条（那是误伤现存夹具），实测：${diskLine(r.out)}`);
    }
    // 同一族的备份那一侧：超期（soft/config）在 STRICT 下会升红 ⇒ FAKE_BACKUP 也压不住
    fs.writeFileSync(path.join(dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(dir, 'backup-state.json'),
      JSON.stringify({ lastAt: Date.now() - 40 * 86_400_000, lastPackedAt: Date.now() - 40 * 86_400_000, lastError: '' }), 'utf8');
    const odBare = run({ OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: '', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok', OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.ok(backupLine(odBare.out).includes('SOFT') && backupLine(odBare.out).includes('40 天前落过包'),
      `基线：40 天没落包该判超期软报，实测：${backupLine(odBare.out)}`);
    assert.ok(upCount(odBare.out) > 0, `基线：超期是 config 档，STRICT 下会升红，实测：${countLine(odBare.out)}`);
    const odFake = run({ OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok', OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.ok(backupLine(odFake.out).includes('40 天前落过包'),
      `STRICT 下 FAKE_BACKUP=ok 绝不许盖住会判红的真读数，实测：${backupLine(odFake.out)}`);
    assert.ok(upCount(odFake.out) > 0,
      `STRICT 下 FAKE_BACKUP=ok 不许把「会升红的条数」抹成 0，实测：${countLine(odFake.out)}`);
    // 反面：不开 STRICT 时超期不判红，FAKE_BACKUP 照旧生效
    const odLoose = run({ OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(odLoose.code, 0, `不开 STRICT 时这条夹具照旧退 0，实测退 ${odLoose.code}`);
    assert.ok(backupLine(odLoose.out).includes('PASS') && backupLine(odLoose.out).includes('0 天前落过包'),
      `不开 STRICT 时 FAKE_BACKUP=ok 该照旧生效（护栏不许误伤），实测：${backupLine(odLoose.out)}`);
    fs.rmSync(path.join(dir, 'backup-state.json'));
    fs.rmSync(path.join(dir, 'backup-settings.json'));

    // ⑥ 这一族**另外三个成员本来就不受影响**，一并如实登记（别只报「我修的那一条」）：
    //    FAKE_TASK 与 REGISTRY 只在 --dry 下认（非 --dry 那一趟真起 schtasks / 真读注册表），
    //    FAKE_HEALTH 在非 --dry 下压根不短路（`if (DRY && fake !== 'real')`，非 --dry 一律真发 HTTP）。
    //    FAKE_TASK 这条端到端验得到：拿一个绝不存在的任务名，设了 FAKE_TASK=1 也必须落「未安装态」。
    const taskDir = tmpRoot();
    try {
      const r = spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          OWLAGENT_APP_DATA: taskDir,
          OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentNoSuchTask_ForFakeGuardFixture',
          OWLAGENT_STARTUP_CHECK_STRICT: '',
          OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
          OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
          OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
        },
      });
      const out = String(r.stdout || '');
      // macOS / Linux 没有计划任务，说的是「本次没查」；三个系统都不许因为那个夹具变量说成「在册」
      assert.ok(process.platform === 'win32' ? out.includes('未安装态') : out.includes('没查计划任务') && !out.includes('在册'),
        `非 --dry 下 FAKE_TASK 一个字都不该认（那是 --dry 专用的夹具），实测：${out.slice(0, 300)}`);
      assert.ok(out.includes('UNVERIFIED 开机自启'), `实测：${out.slice(0, 300)}`);
    } finally {
      fs.rmSync(taskDir, { recursive: true, force: true });
    }

    // ⑦ 护栏**只在非 --dry 生效**：--dry 绝不量真实磁盘（单测不许跟着开发机那块盘走）。
    //    变异实测：把 `!DRY &&` 去掉 → 上面四条照旧全绿（--dry 那趟量的是临时目录，本来就不 critical），
    //    只有把门槛拉到天上、逼真盘判 critical，才分得出「--dry 到底有没有偷偷量真盘」。
    const fakes: Record<string, string>[] = [{ OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' }, { OWLAGENT_STARTUP_CHECK_FAKE_STATFS: 'zero' }];
    for (const fake of fakes) {
      const dry = runDry(dir, { ...CRIT, OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', ...fake });
      assert.notStrictEqual(dry.json.disk, 'hard',
        `--dry 绝不量真实磁盘（${JSON.stringify(fake)}）——护栏漏进 --dry 就等于让单测跟着开发机那块盘走，实测 disk=${String(dry.json.disk)}`);
      assert.strictEqual(dry.code, 0, `--dry 那趟不该被真盘拖红，实测退 ${dry.code}`);
    }
    // 备份那一支同理：--dry 下设了 FAKE_BACKUP 就只认伪造，护栏不许漏进来。
    //   变异实测：把 `!DRY &&` 去掉 → 上面那几条照旧全绿（现存 --dry 夹具的临时根里没有硬红的备份状态），
    //   只有在数据根里真摆一份硬红状态、同时设 FAKE_BACKUP=ok，才分得出「--dry 到底认不认那份真文件」。
    fs.writeFileSync(path.join(dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(dir, 'backup-state.json'),
      JSON.stringify({ lastAt: Date.now(), lastPackedAt: 1, lastError: '打包时磁盘写入失败' }), 'utf8');
    const dryBk = runDry(dir, { OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok', OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok' });
    assert.strictEqual(dryBk.json.backup, 'pass',
      `--dry 下设了 FAKE_BACKUP 就只认伪造（护栏只在非 --dry 生效），实测 backup=${String(dryBk.json.backup)}`);
    assert.strictEqual(dryBk.code, 0, `--dry 那趟不该被真备份状态拖红，实测退 ${dryBk.code}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P4 startup-check（非 --dry）：statfs 量不到时如实说「取不到」（绝不兜成一个档位）', () => {
  const root = tmpRoot();
  // 数据根**刻意不存在**：statfsSync 当场抛 ENOENT，走的正是那条 catch。
  // 走 SKIP 是靠「未安装态」（把计划任务名改成一个绝不存在的），所以不碰真机那只看护任务；
  // SKIP 收口里照样 readDiskFacts(null)，数据面段绝不被 SKIP 吞掉 —— 这条路真机上天天在走。
  const nowhere = path.join(root, '这个目录不存在', 'x');
  try {
    const r = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        OWLAGENT_APP_DATA: nowhere,
        OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentNoSuchTask_ForStatfsFixture',
        OWLAGENT_STARTUP_CHECK_STRICT: '',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
        OWLAGENT_STARTUP_CHECK_FAKE_DISK: '', // ← 不伪造磁盘，才落得到 statfs 那一支
      },
    });
    const out = String(r.stdout || '');
    const line = out.split(/\r?\n/).find((l) => l.includes('磁盘水位'));
    assert.ok(line, `磁盘那一行必须还在（量不到不等于不报），实测：${out.slice(0, 600)}`);
    assert.ok(line!.includes('UNVERIFIED'),
      `量不到就是**没验到**，绝不许兜成一个档位判绿——这一条钉的就是 catch 里的 {known:false, tier:null}，实测：${line}`);
    assert.ok(line!.includes('本机取不到磁盘余量'), `读数要说清为什么没有数，实测：${line}`);
    assert.ok(!/档位 (ok|tight|low|critical)/.test(line!),
      `catch 那一支绝不许报出一个档位（那个档位是编的），实测：${line}`);
    assert.strictEqual(r.status, 0, `量不到磁盘不该判红（那是未验、不是坏了），实测退 ${r.status}／${out.slice(0, 400)}`);
    // 反面：同一条路上把 FAKE_DISK 摆成 ok，磁盘那行就该是 PASS —— 证明上面那个 UNVERIFIED 是 statfs 判出来的，
    // 不是这条夹具本来就红
    const ok = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        OWLAGENT_APP_DATA: nowhere,
        OWLAGENT_AUTOSTART_TASK_NAME: 'OwlAgentNoSuchTask_ForStatfsFixture',
        OWLAGENT_STARTUP_CHECK_STRICT: '',
        OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
        OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
      },
    });
    const okLine = String(ok.stdout || '').split(/\r?\n/).find((l) => l.includes('磁盘水位'));
    assert.ok(okLine?.includes('PASS'), `同一条路摆上 FAKE_DISK=ok 就该 PASS，实测：${okLine}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P4 startup-check --dry：布尔与四值打架、而这个四值本身没有分级时，软报按「该盯」兜底（拿假注册表真跑）', async () => {
  const dir = tmpRoot();
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-kindfallback-'));
  const fixture = path.join(fixDir, 'registry-heartbeat-hard.mjs');
  try {
    // 夹具：原样转出真注册表，只让 heartbeat 这个域的**四值**判 hard。
    // 于是「布尔说过了（锁心跳 0s 前）· 四值判 hard」＝方向①的落差 ⇒ 落一条软报；
    // 而 softKindOf 对 hard 一律返回 null（分级只在 soft/unverified 时才有意义）⇒ 走的正是 `?? 'signal'` 那条兜底。
    fs.writeFileSync(fixture, [
      `import * as real from ${JSON.stringify(REGISTRY)};`,
      `export * from ${JSON.stringify(REGISTRY)};`,
      "export const classifyDomain = (id, fact) => (id === 'heartbeat' ? 'hard' : real.classifyDomain(id, fact));",
    ].join('\n'), 'utf8');
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base: Record<string, string> = {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
      OWLAGENT_STARTUP_CHECK_REGISTRY: fixture,
    };
    const { json } = runDry(dir, base);
    const soft = json.soft as { id: string; kind: string; text: string }[];
    const hb = soft.find((s) => s.id === 'heartbeat');
    assert.ok(hb, `布尔与四值打架必须落一条软报，实测 soft=${JSON.stringify(soft)}`);
    // ★ 变异钉：`?? 'signal'` 改成 `?? 'noise'` 这里当场红。
    //   往严了兜是有代价的（STRICT 下会升红），所以它必须有人守着，不能靠「反正跑不到」。
    assert.strictEqual(hb!.kind, 'signal',
      `分级不出来时要按「该盯」兜底（signal），不许兜成不升红的 noise，实测 ${hb!.kind}`);
    // 行为侧的同一件事：STRICT=1 时这条软报要真的把退出码抬成 1（noise 不会）
    const strict = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_STRICT: '1' });
    assert.strictEqual(strict.code, 1,
      `signal 档的软报在 STRICT 下必须升红（兜成 noise 就退 0 了），实测退 ${strict.code}`);
    // 反面：不开 STRICT 时它不升红（证明上面那个 1 是这条软报判出来的）
    assert.strictEqual(runDry(dir, base).code, 0, '不开 STRICT 时软报不判红');
  } finally {
    fs.rmSync(fixDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 第 7 轮返工 · `describe()` 的**兜底那一支**（注册表里新加了域、却没补对应的说法）。
 * 复核实测把「（这个域没有对应的说法——注册表里新加了域却没补 describe）」换成一句「一切正常」
 * → 三份门禁 77/77 全绿。这条兜底存在的**全部意义**就是「没补说法时如实喊出来」；
 * 换成漂亮话之后，日后新加的域会带着「一切正常」上真机日志，而且没有任何人会红。
 * 夹具照用已有的 OWLAGENT_STARTUP_CHECK_REGISTRY（只在 --dry 下认）：往表里加一个域即可。
 */
test('P4 startup-check --dry：注册表里新加了域却没补 describe 时，那一行必须如实喊出来（不许换成漂亮话）', () => {
  const dir = tmpRoot();
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-describereg-'));
  const fixture = path.join(fixDir, 'registry-with-extra-domain.mjs');
  try {
    fs.writeFileSync(fixture, [
      '// 夹具：原样转出真注册表，另加一个 describe() 里没有对应 case 的新域。',
      '// 真表下这条兜底永远跑不到——六个域每个都有自己的 case。',
      `import * as real from ${JSON.stringify(REGISTRY)};`,
      `export * from ${JSON.stringify(REGISTRY)};`,
      'export const HEALTH_DOMAINS = Object.freeze([...real.HEALTH_DOMAINS, Object.freeze({',
      "  id: 'memTier', checkKey: null, segment: 'data', label: '内存档位',",
      "  source: '夹具', why: '夹具：专验注册表读数（reading）的兜底那一支', classify: () => 'unverified',",
      '})]);',
    ].join('\n'), 'utf8');
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    };
    // ① 基准：真表下没有这一行（证明下面那一行是夹具造出来的，不是本来就有）
    const plain = runDry(dir, base);
    assert.ok(!(plain.json.lines as { text: string }[]).some((l) => l.text.includes('没有对应的说法')),
      '真表下六个域都有自己的说法，不该出现兜底那句');

    // ② 假表：新域那一行的读数必须**原话**说「没有对应的说法」
    const { json } = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_REGISTRY: fixture });
    const extra = (json.lines as { id: string | null; text: string }[]).find((l) => l.id === 'memTier');
    assert.ok(extra, `新域也得印一行，实测：${JSON.stringify((json.lines as { text: string }[]).map((l) => l.text))}`);
    assert.ok(extra!.text.includes('这个域没有对应的说法'),
      `没补 describe 就要如实喊出来（换成「一切正常」这类漂亮话，新域会带着它上真机日志），实测：${extra!.text}`);
    assert.ok(extra!.text.includes('注册表里新加了域却没补 reading'),
      `还要说清该去哪儿补，实测：${extra!.text}`);
    // 顺带：这条路照旧被 stray 闸捞住并判红（新域没在真表里登记）
    assert.strictEqual((json.verdicts as Record<string, string>).memTier, 'unverified',
      '真表的 classifyDomain 不认识这个 id ⇒ 未验，绝不落 pass');
  } finally {
    fs.rmSync(fixDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 第 7 轮返工 · `healthProbe()` 的 **catch（连不上 ⇒ status 0）** 那一支。
 * 上一轮把它判成「密闭夹具造不出来」结转，理由是 `if (DRY) return …` 把整条真 fetch 路径短路了，
 * 而非 --dry 那一趟要真起 schtasks（复核替我们排除了两条歪路：PATH 里放 schtasks.cmd 桩不行——
 * Windows 上 spawnSync 不走 PATHEXT；monkeypatch child_process.spawnSync 也不行——ESM 具名导入是活绑定）。
 * 挡路的其实只有「FAKE_HEALTH 与走不走真 fetch 被 DRY 一个开关绑死」，拆开它就够了：
 * FAKE_HEALTH=real 让 --dry 也真发一次 HTTP，指到一个**没人监听的端口**，那条 catch 就走到了。
 * 变异钉：把 catch 里的 `{ status: 0 }` 改成 `{ status: 200 }`，这条当场红。
 */
test('P4 startup-check --dry：FAKE_HEALTH=real 时真发一次 HTTP，连不上要如实记 0（那条 catch 的夹具）', async () => {
  const dir = tmpRoot();
  // 借一个**刚放掉的**端口：绑一次拿到号、随即关掉，这样它此刻确定没人监听
  const net = await import('node:net');
  const port = await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
  try {
    writeLock(dir, { pid: process.pid, startedAt: 1, heartbeatAt: Date.now() });
    const base = {
      OWLAGENT_STARTUP_CHECK_FAKE_TASK: '1',
      OWLAGENT_STARTUP_CHECK_FAKE_BACKUP: 'ok',
      OWLAGENT_STARTUP_CHECK_FAKE_DISK: 'ok',
    };
    const { code, json } = runDry(dir, {
      ...base,
      OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: 'real',
      OWLAGENT_PORT: String(port),
    });
    assert.strictEqual(json.health, false,
      `连不上就是不过（那条 catch 一旦兜成 200，这里由 false 变 true），实测 ${JSON.stringify(json.health)}`);
    assert.strictEqual((json.verdicts as Record<string, string>).probe, 'hard',
      '连不上记 0＝**探过了、不是 200**，判 hard；绝不许当成「没探」落 unverified');
    const probeLine = (json.lines as { id: string | null; text: string }[]).find((l) => l.id === 'probe')!;
    assert.ok(probeLine.text.includes('不是 200 或连不上'), `读数要说清为什么不过，实测：${probeLine.text}`);
    assert.strictEqual(code, 1, `探针不过 ⇒ 启动链少一项 ⇒ 退 1，实测退 ${code}`);

    // 反面①：同一份夹具改回 FAKE_HEALTH=200 ⇒ 退 0（证明上面那个 1 是**真发出去又连不上**判出来的）
    const faked = runDry(dir, { ...base, OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: '200' });
    assert.strictEqual(faked.code, 0, '伪造 200 时照旧退 0——现存夹具一个都不受这条新接缝影响');
    assert.strictEqual((faked.json.verdicts as Record<string, string>).probe, 'pass');
    // 反面②：认不得的取值照旧当场退 2（'real' 是登记在册的第三种取值，不是「随便写都行」）
    const wrong = spawnSync(process.execPath, [SCRIPT, '--dry'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_STARTUP_CHECK_STRICT: '', ...base, OWLAGENT_STARTUP_CHECK_FAKE_HEALTH: 'reall' },
    });
    assert.strictEqual(wrong.status, 2, `FAKE_HEALTH 写错值必须退 2，实测退 ${wrong.status}`);
    assert.ok(String(wrong.stderr || '').includes('不是认得的取值'), '报错要落在 stderr 上');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
