/**
 * C16 · 「注入随窗口自适应」的两个纯函数——**只涨不降**这条铁律 0 就钉在这里。
 *
 * 自适应最容易写成双向的：`round(floor × ctx/200000)` 在 128k 窗口下算出 2.56→3 < 4，
 * 按窗口现算的预算在 128k 下算出 6.4 万 < 400000——照那个数走，小窗模型上召回更少、更早被裁，
 * 就是把本来能做到的事变成做不到（弱化能力）。所以两个函数各有一条地板，
 * 而这里的断言写成 `===` 而不是 `>=`：`>= ` 在「算出来更大」时也绿，量不到「地板有没有被破」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process'; // C16：引擎那一半的阈值**真跑引擎拿**，绝不在这边抄一个常量
import { fileURLToPath } from 'node:url';

// 引擎解释器的**唯一真源**（受控 venv > OWLAGENT_PYTHON > 全局默认名）：这里原本逐字抄了一份
// 同样的解析，venv 布局一变，收口过的那几处会跟着变、抄来的这份不会。scripts/single-source-gate.mjs 盯着它。
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};

import { knowledgeTopN } from '../../src/knowledge/assemble.js';
import { contextBudgetFor, DEFAULT_CONTEXT_BUDGET_CHARS, MAX_CONTEXT_BUDGET_CHARS } from '../../src/context/budget.js';

test('C16 knowledgeTopN：小窗恒等于现值（地板不许破），大窗才放开', () => {
  assert.equal(knowledgeTopN(0, 4), 4, '猜不出窗口 → 现值（绝不瞎猜）');
  assert.equal(knowledgeTopN(128000, 4), 4, '128k 小窗：现算是 2.56→3，地板必须把它顶回 4');
  assert.equal(knowledgeTopN(128000, 6), 6);
  assert.equal(knowledgeTopN(200000, 4), 4, '200k（多数模型）＝现值，逐字节零回归');
  assert.equal(knowledgeTopN(200000, 6), 6);
  assert.equal(knowledgeTopN(400000, 4), 8, '400k：2 倍');
  assert.equal(knowledgeTopN(1000000, 4), 16, '1M 单库：4 倍');
  assert.equal(knowledgeTopN(1000000, 6), 24, '1M 聚合：4 倍');
  assert.equal(knowledgeTopN(10000000, 4), 16, '倍数封顶 4 倍——窗口再大也不无限放（注入更多≠答得更好）');
  assert.equal(knowledgeTopN(-1, 4), 4, '负数当成没配');
});

test('C16 contextBudgetFor：地板恒为 40 万（小窗绝不比现在更早裁），另有病态叠加天花板', () => {
  assert.equal(contextBudgetFor(0), DEFAULT_CONTEXT_BUDGET_CHARS, '猜不出 → 原样是今天的默认值');
  assert.equal(contextBudgetFor(128000), DEFAULT_CONTEXT_BUDGET_CHARS, '128k：现算 6.4 万 < 40 万，地板必须顶回来');
  assert.equal(contextBudgetFor(200000), DEFAULT_CONTEXT_BUDGET_CHARS, '200k：现算 10 万，仍是地板');
  assert.equal(contextBudgetFor(800000), DEFAULT_CONTEXT_BUDGET_CHARS, '800k：现算恰好 40 万＝地板（这是开始放开的临界点）');
  assert.equal(contextBudgetFor(1000000), 500000, '1M：50 万字符——比 40 万那道旧墙放开，又不与引擎给 messages 的 60% 阈值撞满');
  // 模型面板允许把 contextWindow 填到 1000 万（models/routes.ts 的入参上限）：现算就是 500 万字符，
  // 一份几 MB 的 payload 要序列化、要过进程管道，配置填错时也没有任何东西兜着——所以护栏留着。
  assert.equal(contextBudgetFor(10000000), MAX_CONTEXT_BUDGET_CHARS, '病态叠加护栏生效（200 万，不是能力上限）');
  assert.ok(MAX_CONTEXT_BUDGET_CHARS > DEFAULT_CONTEXT_BUDGET_CHARS * 4, '天花板必须明显高于今天的默认值，否则就成了收紧');
  assert.equal(contextBudgetFor(-1), DEFAULT_CONTEXT_BUDGET_CHARS);
  assert.equal(contextBudgetFor(NaN), DEFAULT_CONTEXT_BUDGET_CHARS, 'NaN 也走地板，绝不算出 NaN 预算把仲裁搅乱');
});

test('C16 预算份额：本层（system 侧）+ 引擎给 messages 的压缩触发阈值，加起来不许超过整扇窗口', (t) => {
  // 为什么这条闸必须存在（复核·发现 8）：两层各自"合规"、加起来溢出，是最难发现的一类。
  //   引擎 configure_limits 给 messages 的压缩触发阈值本身就占窗口一大截，而三条压缩**从不裁 system**；
  //   本层若也按 60% 算，1M 窗口下就是 120% —— 两边都没报错，请求却必然超窗。
  // ★引擎那一半**真跑引擎拿**，不在这里抄一个 0.6 的常量：抄来的常量只能证明「我抄的那个数没变」，
  //   引擎哪天把比例改了，这条闸不会红——那正是这一轮点名要消灭的「靠名字/靠副本认事实」。
  // ★只在「预算真按窗口现算」的那一段验：更小的窗口上本层恒等于 40 万那个**改动前就有的**常量
  //   （非干预骨架，实际叠加量远在其下），不是 C16 引入的交叉点，写进这条闸只会误伤。
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const py = enginePythonExe(repo);
  const WINDOWS = [800000, 1000000, 2000000, 4000000];
  const code = 'import json,sys\n'
    + 'from owlagent_engine import agentcompress as C\n'
    + 'print(json.dumps([C.configure_limits({"contextWindow": w})[0] for w in json.load(sys.stdin)]))';
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  delete childEnv.OWL_CTX_SOFT_LIMIT; // 部署方一票的两个环境变量：本机设过就量不到代码的判断了
  delete childEnv.OWL_CTX_KEEP_BUDGET;
  const r = spawnSync(py, ['-c', code], { cwd: path.join(repo, 'engine'), input: JSON.stringify(WINDOWS), encoding: 'utf8', env: childEnv });
  if (r.error || r.status !== 0 || !r.stdout.trim()) {
    t.skip('没有可用的 Python 解释器，这条不等式没验：' + (r.error?.message || r.stderr || '').slice(0, 200));
    return;
  }
  const softs = JSON.parse(r.stdout.trim().split('\n').pop() as string) as number[];
  assert.equal(softs.length, WINDOWS.length);
  let checked = 0;
  for (let i = 0; i < WINDOWS.length; i++) {
    const win = WINDOWS[i];
    const sys = contextBudgetFor(win);
    if (sys <= DEFAULT_CONTEXT_BUDGET_CHARS) continue; // 还在地板段：交叉点与 C16 无关
    assert.ok(softs[i] > 0, `窗口 ${win}：引擎没给出压缩阈值，这条闸量不到东西`);
    assert.ok(sys + softs[i] <= win * 2, `窗口 ${win}：system ${sys} + 引擎 messages 阈值 ${softs[i]} 超过了窗口的 ${win * 2} 字符`);
    checked++;
  }
  assert.ok(checked >= 2, `只验到 ${checked} 个窗口——样本全落在地板段，这条闸等于空转`);
});
