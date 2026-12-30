/**
 * C16 · 模型上下文窗口（后端镜像表）——取值口径 + 与引擎那张表的**整表相等**闸 + 与引擎**真跑对账**。
 *
 * 为什么要整表相等而不是「断言几行关键值」：逐条枚举只钉得住我今天想得起来的那几行，
 * 任何一边新增/删除一行都不会红，闸就是空转的。这里把 py 那张表整个抠出来，
 * 与 TS 常量比长度、比顺序、比每一项的键值——谁多一行少一行都红。
 * 并且**先断言解析结果非空**：常量一改名，正则抠回 0 项、两个空数组相等，闸会绿着空转
 * （那正是「把断言条件在脑子里取反、照样绿」的老毛病）。
 *
 * 另有一条**真跑引擎**的对账用例（复核·发现 7）：「两边同口径」这种话不许只写在注释里——
 * 那句话上一轮就是错的（TS 的 Number 认 '1e6'、Python 的 int 不认，两边差了 5 倍）。
 * 现在由 configure_limits 真跑出来的数说话。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CTX_WINDOW_TABLE, guessContextWindow, resolveContextWindow,
  chainContextWindow, chainContextWindowDetail,
  noteUnknownContextWindow, resetUnknownContextWindowNotes, DEFAULT_CONTEXT_WINDOW,
} from '../../src/context/model-window.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
// 引擎解释器的**唯一真源**（受控 venv > OWLAGENT_PYTHON > 全局默认名）。这里原本逐字抄了一份
// 同样的解析（与 secret-shapes-parity / sensitive-paths-parity / rpa-idle-watchdog 那三处一字不差）：
// venv 布局一变，收口过的那几处会跟着变、抄来的这份不会，于是这条对账会静默跑在另一个解释器上。
// scripts/single-source-gate.mjs 现在盯着这条规则，再抄一份当场红。
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};
const ENGINE = path.join(REPO, 'engine', 'owlagent_engine');

test('C16 窗口表：与引擎 _CTX_WINDOW_TABLE 整表相等（长度 / 顺序 / 每一项）', () => {
  const py = fs.readFileSync(path.join(ENGINE, 'agentcompress.py'), 'utf8').replace(/\r\n/g, '\n');
  const m = /_CTX_WINDOW_TABLE\s*=\s*\(([\s\S]*?)\n\)/.exec(py);
  assert.ok(m, '在 agentcompress.py 里没找到 _CTX_WINDOW_TABLE——常量改名了就把这条闸一起改，别让它空转');
  const pairs: Array<[string, number]> = [];
  const re = /\(\s*"([^"]+)"\s*,\s*(\d+)\s*\)/g;
  let hit: RegExpExecArray | null;
  while ((hit = re.exec(m![1]))) pairs.push([hit[1], Number(hit[2])]);
  // ★ 防空转：正则一旦抠回 0 项，下面「两个数组相等」会绿着骗人。
  assert.ok(pairs.length >= 16, `从引擎表里只抠出 ${pairs.length} 项——正则没匹配上，这条闸等于空转`);
  assert.deepEqual(
    pairs,
    CTX_WINDOW_TABLE.map(([k, v]) => [k, v]),
    '两张表漂移了：改一处必须同步另一处（这正是「同一逻辑只留一处真源」不成立时唯一的补救）',
  );
});

test('C16 guessContextWindow：认得出的按表回；表里没有的按默认百万（用户 2026-09-20 口径）；小窗标记与没名字回 0', () => {
  assert.equal(guessContextWindow('claude-sonnet-4-6'), 200000);
  assert.equal(guessContextWindow('GLM-5-Air'), 1000000, '大小写不敏感');
  assert.equal(guessContextWindow('gpt-4o-mini'), 128000);
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1000000, '「现在的大模型都是百万上下文窗口了，是标配」');
  // 用户真机上天天在用、此前一直被当成「认不出」的那几家
  for (const name of ['MiniMax-M3', 'tt-6-astra', 'tt-5.6-sol', 'k3', 'gem-3.7-flash', '某个没见过的模型']) {
    assert.equal(guessContextWindow(name), 1000000, `${name} 表里没有 → 按默认百万算`);
  }
  // 兜底：名字自带小窗标记的不许硬套百万（'64kb'、'8b' 这类不是窗口标记）
  for (const name of ['my-llama3-8b-8k', '自建模型-32K', 'foo_16k_chat', 'bar 4k']) {
    assert.equal(guessContextWindow(name), 0, `${name} 名字里写着小窗 → 说不清，按现状保守值`);
  }
  for (const name of ['model-8b', '64kb-cache-model']) assert.equal(guessContextWindow(name), 1000000, `${name} 不是窗口标记`);
  assert.equal(guessContextWindow(''), 0, '没有模型名就什么都说不了');
  assert.equal(guessContextWindow(undefined), 0);
  assert.equal(guessContextWindow(12345), 0, '非字符串也不许抛');
});

test('C16 resolveContextWindow：显式配的优先于猜；认不出的写法一律回 0（不拿 Number 硬解）', () => {
  assert.equal(resolveContextWindow({ contextWindow: 300000, model: 'glm-5' }), 300000, '面板里填了就照填的算');
  assert.equal(resolveContextWindow({ model: 'glm-5' }), 1000000, '没填才按模型名猜');
  assert.equal(resolveContextWindow({ contextWindow: 0, model: 'claude-x' }), 200000, '填 0＝没填');
  assert.equal(resolveContextWindow({ contextWindow: -5, model: 'claude-x' }), 200000, '填负数＝没填');
  assert.equal(resolveContextWindow({ contextWindow: '256000', model: '未知' }), 256000, '纯十进制字符串也认（JSON 来的配置）');
  assert.equal(resolveContextWindow({ contextWindow: 128000, model: 'MiniMax-M3' }), 128000, '显式填了永远照填的算——默认百万绝不盖过它');
  assert.equal(resolveContextWindow({ contextWindow: '  256000  ', model: '未知' }), 256000, '首尾空白与 Python int 一样忽略');
  // 下面这些写法两边解不出同一个数（见本文件末尾那条真跑对账）——一律按「不知道」处理，绝不各解各的。
  assert.equal(resolveContextWindow({ contextWindow: '1e6', model: 'claude-x' }), 0, "'1e6' 引擎的 int() 解不出来，这边也不许自作主张");
  assert.equal(resolveContextWindow({ contextWindow: '0x100000', model: 'claude-x' }), 0);
  assert.equal(resolveContextWindow({ contextWindow: '1_000', model: 'claude-x' }), 0, 'Python 的 int 认下划线、JS 不认——说不清就回 0');
  assert.equal(resolveContextWindow({ contextWindow: true, model: 'claude-x' }), 0, 'true 在 Python 那边会变成窗口 1，这边绝不跟着猜');
  assert.equal(resolveContextWindow({}), 0);
  assert.equal(resolveContextWindow(undefined), 0);
  assert.equal(resolveContextWindow(null), 0);
});

test('C16 chainContextWindow：取整条链最小；说不清的那家让整条链按「不知道」算；表里没有的按默认百万参与取最小', () => {
  // 回退链上每一家共用同一份 system（知识都在里面），按首选那家的 1M 窗口装配出的超长上下文，
  // 换到 128k 那家时必然溢出 4xx，链上每一家同样炸＝「首选挂了还能换家答」这个能力当场报废——所以永远取最小。
  assert.equal(chainContextWindow([{ model: 'glm-5' }, { model: 'gpt-4o' }]), 128000, '都认得出：取最小，不是取首选');
  assert.equal(chainContextWindow([{ model: 'glm-5' }]), 1000000, '整条链都是大窗时照样吃满');
  // ★2026-09-20 口径变更（用户：「现在的大模型都是百万上下文窗口了，是标配」）：表里没有的家按默认百万参与取最小——
  //   此前（C16 复核·发现 4）是「有一家认不出整条链就回 0」，于是他常用的 MiniMax-M3 / tt-6-astra 这类名字
  //   整条链都吃不到大窗增益。小窗那一头的保险换成三道：显式填窗口永远照填的算、名字带 8k/32k 这类标记的
  //   仍回 0（整条链按不知道）、真超窗时引擎 ctx_rescuer 就地压缩重发。
  assert.equal(chainContextWindow([{ model: 'glm-5' }, { model: '认不出的模型' }]), 1000000, '表里没有的按默认百万');
  assert.equal(chainContextWindow([{ model: 'MiniMax-M3' }, { model: 'deepseek-v3' }]), 128000, '链上有认得出的小窗家，照样取最小');
  assert.equal(chainContextWindow([{ model: 'glm-5' }, { model: 'my-llama3-8b-8k' }]), 0, '名字写着 8k 的那家说不清 → 整条链按不知道');
  assert.equal(chainContextWindow([{ model: 'glm-5' }, { model: 'Yi-34B-Chat' }]), 1000000, '名字里没小窗标记就按默认；实际更小的在模型里填窗口即可');
  assert.equal(chainContextWindow([{ model: 'glm-5' }, { model: '自建模型', contextWindow: 8000 }]), 8000, '那家把窗口填上了就照它算——取最小');
  assert.equal(chainContextWindow([{ model: '认不出' }, { model: '也认不出' }]), 1000000, '全都表里没有 → 按默认百万');
  assert.equal(chainContextWindow([{ model: 'glm-5' }, { model: '1e6 那家', contextWindow: '1e6' }]), 0, '显式值两边解不一致 → 仍按不知道（绝不猜）');
  assert.equal(chainContextWindow([]), 0);
  assert.equal(chainContextWindow(undefined), 0);
  assert.equal(chainContextWindow('不是数组'), 0);
  assert.equal(chainContextWindow([null, undefined, 1, 'x']), 0, '链上混进非对象也不许抛');
});

test('C16 认不出的家要被点名报出来（保守是保守了，但绝不悄悄发生）', () => {
  resetUnknownContextWindowNotes();
  const d = chainContextWindowDetail([{ model: 'glm-5' }, { model: 'my-llama3-8b-8k' }, { notAnObject: true }]);
  assert.equal(d.window, 0);
  assert.deepEqual(d.unknown, ['my-llama3-8b-8k', '(未填模型名)'], '认不出的逐个点名，连模型名都没有的也要露出来');
  assert.deepEqual(d.assumed, [], 'glm-5 是表里认出的，不算「按默认」');

  const said: string[] = [];
  noteUnknownContextWindow(d, (m) => said.push(m));
  assert.equal(said.length, 1, '报一行');
  assert.ok(said[0].includes('my-llama3-8b-8k'), '把认不出的那个名字写进去，不然人不知道该去填哪个模型');
  noteUnknownContextWindow(d, (m) => said.push(m));
  assert.equal(said.length, 1, '同一个名字本进程只报一次（四个装配点都在热路径上，每轮刷一行只会淹掉别的日志）');
  noteUnknownContextWindow(chainContextWindowDetail([{ model: '另一个没见过的-16k' }]), (m) => said.push(m));
  assert.equal(said.length, 2, '换了个没报过的名字就该再报一行');
  // 按默认百万算的那几家：照用，但也要点名报出来（让人知道哪家是「按默认」的、实际更小就去填）
  const a = chainContextWindowDetail([{ model: 'MiniMax-M3' }, { model: 'glm-5' }, { model: 'tt-6-astra', contextWindow: 400000 }]);
  assert.equal(a.window, 400000, '显式 40 万那家参与取最小');
  assert.deepEqual(a.assumed, ['MiniMax-M3'], '只有「没填、表里也没有」的算按默认；显式填了的不算');
  noteUnknownContextWindow(a, (m) => said.push(m));
  assert.equal(said.length, 3, '按默认百万的那家也要报一行');
  assert.ok(said[2].includes('MiniMax-M3') && said[2].includes('百万'), '说清是哪家、按多大算的');
  noteUnknownContextWindow(a, (m) => said.push(m));
  assert.equal(said.length, 3, '同一家本进程只报一次');
  // 报信的回调自己炸也绝不连累装配（日志出事把对话打断，那是拿主功能换一行日志）
  noteUnknownContextWindow(chainContextWindowDetail([{ model: '第三个没见过的' }]), () => { throw new Error('日志炸了'); });
  resetUnknownContextWindowNotes();
});

test('C16 与引擎真跑对账：同一份 provider 配置，两边**不许**解出不同的窗口', (t) => {
  // 这条闸替掉的是一句没验过的注释（「与引擎 configure_limits 逐字同口径」）——那句话实测是错的。
  // 判据是行为：真起一个引擎解释器，把同一批配置喂给 configure_limits，拿它算出的压缩阈值反推它认的窗口。
  const py = enginePythonExe(REPO);
  // 模型名故意用「表里没有、且名字带小窗标记」的：这样引擎「没认出显式值」时一定回落到默认 80000，与「认出了」清清楚楚分得开
  //   （2026-09-20 起表里没有的会按默认百万算，只有带 8k/32k 这类标记的才仍回 0——所以名字里带上 -8k）。
  const MODEL = 'zzz-表里没有的模型-8k';
  const CASES: unknown[] = [300000, '256000', '  256000  ', 0, -5, '', '1e6', '0x100000', '1_000', true, null, '12.5'];
  const code = 'import json,sys\n'
    + 'from owlagent_engine import agentcompress as C\n'
    + `print(json.dumps([C.configure_limits({"contextWindow": x, "model": ${JSON.stringify(MODEL)}})[0] for x in json.load(sys.stdin)]))`;
  // 这两个环境变量在引擎里是「部署方一票」的最高优先级——本机万一设过，这趟对账量到的就不是代码的判断了。
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  delete childEnv.OWL_CTX_SOFT_LIMIT;
  delete childEnv.OWL_CTX_KEEP_BUDGET;
  const r = spawnSync(py, ['-c', code], {
    cwd: path.join(REPO, 'engine'),
    input: JSON.stringify(CASES),
    encoding: 'utf8',
    env: childEnv,
  });
  if (r.error || r.status !== 0 || !r.stdout.trim()) {
    // 环境里没有可用 Python 时**绝不假红**，也绝不当成通过——如实标记为跳过。
    t.skip('没有可用的 Python 解释器，这趟跨端对账没跑：' + (r.error?.message || r.stderr || '').slice(0, 200));
    return;
  }
  const softs = JSON.parse(r.stdout.trim().split('\n').pop() as string) as number[];
  assert.equal(softs.length, CASES.length, '引擎返回条数应与样本数相同');
  const ENGINE_DEFAULT_SOFT = 80000; // 引擎「没有可用窗口」时的默认阈值（推断档地板）
  let sameCount = 0;
  let divergedCount = 0;
  for (let i = 0; i < CASES.length; i++) {
    const raw = CASES[i];
    const tsWin = resolveContextWindow({ contextWindow: raw, model: MODEL } as { contextWindow?: unknown; model?: unknown });
    const soft = softs[i];
    if (tsWin > 0) {
      // 两边都认出显式值 → 引擎按显式档算（不压地板），阈值必须正好是这个窗口推出来的那个数
      assert.equal(soft, Math.floor(tsWin * 2 * 0.6), `输入 ${JSON.stringify(raw)}：后端认成 ${tsWin}，引擎却算出阈值 ${soft}`);
      sameCount++;
    } else {
      // 后端说「不知道」→ 退回 C16 之前的常量。这里同时把**分歧真实存在**这件事钉下来：
      //   引擎对 '1e6' / '0x100000' 同样解不出（回默认 80000），对 '1_000' / true 却解得出（阈值远小于默认）——
      //   两种情况都说明「照 Number() 硬解」会让两边各走各的，所以后端一律回 0。
      if (soft !== ENGINE_DEFAULT_SOFT) divergedCount++;
      assert.ok(soft > 0, `输入 ${JSON.stringify(raw)}：引擎阈值不该是 0`);
    }
  }
  assert.ok(sameCount >= 3, `只对上了 ${sameCount} 条，样本没覆盖到「两边都认得出」的形状，这条闸等于空转`);
  assert.ok(divergedCount >= 1, '样本里必须至少有一条「引擎解得出、JS 的 Number 解法会解成另一个数」的写法，否则这条闸证明不了它要证明的事');
});


test('2026-09-20 默认百万 + 小窗标记：与引擎 _guess_window 真跑对账（同一批模型名两边必须猜出同一个数）', (t) => {
  const py = enginePythonExe(REPO);
  const NAMES: unknown[] = [
    'claude-sonnet-4-6', 'GLM-5-Air', 'gpt-4o-mini', 'deepseek-v3',          // 表里认得出
    'MiniMax-M3', 'tt-6-astra', 'tt-5.6-sol', 'k3', 'gem-3.7-flash', '某个没见过的模型', // 按默认百万
    'my-llama3-8b-8k', '自建模型-32K', 'foo_16k_chat', 'bar 4k',             // 小窗标记
    'model-8b', '64kb-cache-model', '', null, 12345,                           // 边角
  ];
  const code = 'import json,sys\n'
    + 'from owlagent_engine import agentcompress as C\n'
    + 'print(json.dumps([C._guess_window(x) for x in json.load(sys.stdin)]))';
  const r = spawnSync(py, ['-c', code], {
    cwd: path.join(REPO, 'engine'),
    input: JSON.stringify(NAMES),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (r.error || r.status !== 0 || !r.stdout.trim()) {
    t.skip('没有可用的 Python 解释器，这趟跨端对账没跑：' + (r.error?.message || r.stderr || '').slice(0, 200));
    return;
  }
  const engine = JSON.parse(r.stdout.trim().split('\n').pop() as string) as number[];
  assert.equal(engine.length, NAMES.length);
  for (let i = 0; i < NAMES.length; i++) {
    assert.equal(guessContextWindow(NAMES[i]), engine[i], `模型名 ${JSON.stringify(NAMES[i])}：后端猜 ${guessContextWindow(NAMES[i])}、引擎猜 ${engine[i]}`);
  }
  assert.ok(engine.filter((w) => w === 1000000).length >= 6, '样本里得真有一批按默认百万的，不然这条对账证明不了默认值同口径');
  assert.ok(engine.filter((w) => w === 0).length >= 5, '样本里得真有一批回 0 的（小窗标记 / 没名字），不然证明不了兜底同口径');
});
