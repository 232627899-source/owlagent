// P9（2026-09-07 首建 · 2026-09-08 返工）· 「合并读家族没漏读」闸的行为测试。
//
// 每条都是**真跑**：造一份临时夹具仓库 → 往里注入一个样本 → spawn 真闸 → 看退出码与 violations。
// 一条源码文本断言都没有（断的全是子进程的退出码与它吐出的 JSON），所以它不用去文本闸棘轮的 allow 里挂号。
//
// ── 这份文件的第一段是**反例语料**（2026-09-08 返工新增）──────────────────────────
// 上一轮的病：先写实现、再补一份「已知漏洞清单」，于是那份清单恰好等于实现的盲区，而不等于真实存在的写法。
// 这一轮反过来：先把「这条判据必须认得出的等价写法」列成语料、在**改实现之前**跑一遍确认它们是绿的
// （＝漏洞真实存在），再改实现，再跑到条条红。语料的三个来源都用上了：
//   a. 复核给出的绕过样本（S1 / S4-1..4 / S7-1 / S2）；
//   b. 本仓现存的真实写法——`grep -n "^export {"` 捞出 TS 两句式再导出至少 5 处
//      （chat/routes.ts:35-41 与 :98、channels/wechat-gateway.ts:20、skills/store.ts:25 与 :250），
//      `from .wordcount import (  # noqa: F401` 这种多行 + 行首 noqa 在 tools.py:1868；
//   c. 邻居形态（S4-5/6/7 的 type / default / as 三种两句式，S7-2/3 的注释空壳，S2b 的 TODO）。
// 改判据**之前**的实测（同一套夹具、真 spawn）：那一趟 23 条，18 条「该红」里有 **15 条是绿的**，
// 1 条控制组（C6）反而**假红**，只有 S9 / S7-0 / S3 三条本来就红。改完之后 25/25 全部符合预期。
// 如实标注两处**没跑过改判据前那一版**的：C7 / C8 是改判据中途才补的（新写的「非注释非空白行」判据
// 自己把块注释状态关漏了、21 份正常文件被判成空壳，才想到要有这两条）；S1b 当时按「该绿」记，
// 复盘后才认出它就是「同族两成员 import 拆出件」的同一形态，改判成「该红」。
//
// 第二问也做了（「换个更弱但貌似合理的实现，这份语料还红吗」）：7 组实验各改一处实现、跑这份文件、再还原，
// 每组都有样本掉红——(b) 退回「入边恰好 1 条」掉 S1/S1b/S1py；py noqa 退回「F401 必须在第一位」掉 S4-1/S4-3；
// py 退回按行读掉 S4-2；TS 不认两句式掉 S4-4..7；判据 ① 退回 size>0 掉 S7-1/2/3；why 只判非空掉 S2/S2b；
// 入边图退回 600 字窗口正则掉 C6。第一轮实验就打出 S4-4..7 原本**没有**分辨力（它们是被 (b) 顺手接住的），
// 所以这几条各加了一条**族外入边**把 (b) 关掉，只留 (a) 在判。
//
// 样本是**成对**挑的，为的是能分辨「按事实判」与「按名字判」两种实现——
// 只造一个 `agentnew.py` 那种样本两种实现都会红，证不了任何事：
//   · `turnbudget.py`：**不带族名前缀**，却被族长以 `# noqa: F401` 再导出 ⇒ 必须红；
//   · `agentz_unrelated.py`（C2）：**带族名前缀**，但谁都不 import 它 ⇒ 必须绿。
// 控制组（C1..C10）同样是判据的一部分：它们防的是「把闸改宽之后开始乱报」——
// C3（族外也在用它＝真共享件）、C4（本地定义的名字被 export{}）、C6（注释/字符串里的假 import）、
// C7/C8（块注释开头的正常文件）四条，每一条在返工过程中都真的抓到过一次实现错误。
//
// ── 2026-09-08 第三轮返工又加了 15 条语料（54 tests / 54 pass）──────────────────────
// 来源全是复核逐字给出的绕过样本，**原样抄进来验**（不换成更容易被抓的写法）：
//   · N-A（`export { inner2 as innerPub }` 导出侧改名，是 S4-7 的镜像）、N-B（`export default dd;`）
//     —— 判据 (a) 的两种邻居形态；
//   · N-C（拆到新子目录 `chat/first/inner.ts`）—— 判据 (b) 的目录限制；
//   · S1c（入边只来自「判据 (a) 自动并入的成员」）—— S1/S1b/S1py 三条同形，分辨不出这一处；
//   · N-D（.vue 只剩 HTML 注释）、N-E / N-E2（.py 只剩三引号 docstring）—— 判据 ①「有实质内容」；
//     配套控制组 C9 / C10 防「新加的注释语法开了关不上」（C7/C8 那条教训的复刻）；
//   · W1..W4（extra / drop 的 why 喂占位串与 8 个有效字）—— 原来那条 extra 用例喂的是空白串，
//     首版「只判 trim 非空」的实现照样红，**分辨不出来**；
//   · W5..W8（autoMerged 台账的四条支路：没这一族、虚记、空 why、没写喂绿检查日期）。
// 另加一条不在语料里的顺序断言（「合并读顺序：自动发现的新成员一律追加在末尾」）——
// 把 `out.push(...found.sort())` 改成 `unshift` 时集合一字不差、门禁照绿，首版没有任何一条断言分辨得出来。
//
// ── 2026-09-08 第四轮返工（80 tests / 80 pass）───────────────────────────────────────
// 来源两处：复核逐字点名的绕过样本 + 本轮变异跑手打出的「关掉照样全绿」。
//   · N-B0 —— 必修书**逐字**给的那条（命名 import + 同行分号后的 `export default dd;`）。上一轮入库时被换成了
//     默认 import，报告却写「原样建成夹具样本」；这次原样本原样加一条，上一轮那条不动（只许加不许换）。
//   · N-F / N-G / N-H —— 判据 (a) 仍在漏的三种：`export const pub = <import 进来的名字>`（本轮夹具自己在 N-A 的
//     misc-routes 里就写着 `export const r2 = inner2;`）、`export default (inner);`、`export default inner as any;`。
//   · N-I..N-T —— 变异跑手打出来的十条零覆盖分支，各配一条真写得出来的 TS 形态：多行括号、省分号（ASI）、
//     省分号且在文件末尾、`export default` 换行后才是名字、类型注解、箭头类型、泛型类型、非空断言、
//     `export let` / `export var`、字符串字面量类型里带 `;`/`(`、多行内联对象类型。
//   · C11..C13 —— 配套控制组（防「为了让上面那些红就把判据放宽成乱认」）：`wrap(wi)` 两个名字都 import 进来、
//     `-ng` / `!ng`、`export const { a } = mod`，三条都必须放行。
//   · 三条判据面的行为断言 —— 「--write 不许抹掉老条目的 why」「不再命中的老条目报成 __stale 且不判红」
//     「hasSubstance 读不到文件时算没内容」，各钉一条上一轮零覆盖的分支。
// 另有两处夹具**改了写法**（不是换样本）：S1 / N-C / C3 / 还原那条里原来写 `export const a = imported;`——
// 从这一轮起它就是判据 (a) 认得出的再导出了，再放着这些用例就改考 (a) 了；改成 `export function useA() { return imported(); }`，
// 让它们继续只考判据 (b)。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GATE = path.join(repoRoot, 'scripts', 'source-families-gate.mjs');
const ENG = 'engine/owlagent_engine';
const CHAT = 'apps/backend/src/chat';
const VUE = 'apps/frontend/src/components';

type GateResult = { violations: string[]; skipped: string[]; families: number; autoMerged: Record<string, string[]>; soleInEdge: Record<string, string[]> };
type Fam = { id: string; root: string; base: string[]; extra: Array<{ file: string; why: string }>; drop: Array<{ file: string; why: string }> };
type Ctx = { baseline?: unknown; mutate?: (f: Fam[]) => void };

/**
 * 夹具台账里给 autoMerged 用的合格 why（2026-09-08 返工：autoMerged 也要写 why，且 why 里必须带
 * 「跑过喂绿检查的日期」——首版这本账是整本原样重写、不要 why，`--write` 一跑就绿）。
 */
const OK_AUTO_WHY = '夹具用的理由：族长以 noqa 再导出的成员，喂绿检查 2026-09-08 跑过两趟都绿。';
const auto = (files: string[]): Array<{ file: string; why: string }> => files.map((file) => ({ file, why: OK_AUTO_WHY }));

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
function append(root: string, rel: string, text: string): void { fs.appendFileSync(path.join(root, rel), text); }

/**
 * 夹具仓库：一个 Python 族（agent：族长 + 两个已声明成员 + 一个靠再导出自动并入的 prompt.py）
 * 与一个 TS 族（chatFamily：族长 + 一个成员），外加一份族外文件（判「真共享件」用）。
 */
function mkFixture(ctx: Ctx = {}): { root: string; famFile: string; families: Fam[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-families-'));
  write(root, `${ENG}/agent.py`, [
    '# 夹具：族长',
    'from .agentdraft import (  # noqa: F401  原样再导出',
    '    draft_fallback,',
    ')',
    'def run():',
    '    return draft_fallback()',
    '',
  ].join('\n'));
  write(root, `${ENG}/agentdraft.py`, 'def draft_fallback():\n    return 1\n');
  write(root, `${ENG}/agentround.py`, 'def round_cap():\n    return 3\n');
  write(root, `${ENG}/prompt.py`, 'SYS = "x"\n');
  append(root, `${ENG}/agent.py`, 'from .prompt import SYS  # noqa: F401\n');
  write(root, `${CHAT}/routes.ts`, "import { misc } from './misc-routes.js';\nexport function boot() { return misc(); }\n");
  write(root, `${CHAT}/misc-routes.ts`, 'export function misc() { return 1; }\n');
  write(root, 'apps/backend/src/models/outsider.ts', 'export function outside() { return 0; }\n');
  // 第三族是 .vue（2026-09-08 返工新增）：判据 ①「有实质内容」原来只认 `//` 与 `/* */`，
  // 而前端四族的 base 里躺着 20 多份 .vue，HTML 注释就是 Vue 模板的整行注释写法（语料 N-D）。
  write(root, `${VUE}/Panel.vue`, '<template>\n  <div>面板</div>\n</template>\n');
  write(root, `${VUE}/PanelBits.vue`, '<template>\n  <span>零件</span>\n</template>\n');

  const families: Fam[] = [
    { id: 'agent', root: `${ENG}/agent.py`, base: [`${ENG}/agent.py`, `${ENG}/agentdraft.py`, `${ENG}/agentround.py`], extra: [], drop: [] },
    { id: 'chatFamily', root: `${CHAT}/routes.ts`, base: [`${CHAT}/routes.ts`, `${CHAT}/misc-routes.ts`], extra: [], drop: [] },
    { id: 'panel', root: `${VUE}/Panel.vue`, base: [`${VUE}/Panel.vue`, `${VUE}/PanelBits.vue`], extra: [], drop: [] },
  ];
  if (ctx.mutate) ctx.mutate(families);
  const famFile = path.join(root, 'fixture-families.json');
  fs.writeFileSync(famFile, JSON.stringify(families));
  write(root, 'scripts/source-families-baseline.json', JSON.stringify(ctx.baseline
    || { autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] }, soleInEdge: { agent: [], chatFamily: [] } }));
  return { root, famFile, families };
}

function runGate(root: string, famFile: string, env: Record<string, string> = {}): { code: number; r: GateResult } {
  // 显式清掉验收开关再往下传：这几条断的是**夹具里注入的那个样本**，不该被外面继承进来的环境改结论。
  // （实测踩过：拿 OWLAGENT_FAMILY_BASE_ONLY=1 跑「喂绿检查」那一趟全量时，这里的几条全被判据 ⑤ 顺带判红，
  //   红的不是被测的东西——样本被环境污染了。要验开关本身的那条自己把它设回来。）
  const p = spawnSync(process.execPath, [GATE, '--root', root, '--families', famFile, '--json'],
    { encoding: 'utf8', env: { ...process.env, OWLAGENT_FAMILY_BASE_ONLY: '', ...env } });
  const out = (p.stdout || '').trim();
  assert.ok(out.startsWith('{'), `闸没吐出 JSON（stdout=${out.slice(0, 200)} stderr=${(p.stderr || '').slice(0, 300)}）`);
  return { code: p.status ?? -1, r: JSON.parse(out) as GateResult };
}
const hits = (r: GateResult, needle: string): string[] => r.violations.filter((v) => v.includes(needle));

// ── 反例语料 ────────────────────────────────────────────────────────────────────
type Sample = {
  id: string;
  /** 'RED'＝这条写法必须被认出来（退出码 1 且报文点到 needle）；'GREEN'＝必须放行（防改宽之后乱报）。 */
  want: 'RED' | 'GREEN';
  /** RED 的样本必须给出报文里该出现的字串——只看退出码分辨不出「红在别处」。 */
  needle?: string;
  /** 往夹具里注入这条写法（只写夹具目录，绝不碰真仓库）。 */
  build?: (root: string) => void;
  /** 这条样本要换一份台账时给出（默认干净台账）。 */
  baseline?: unknown;
  /** 这条样本要改登记册时给出（比如往 drop 里塞一条）。 */
  mutate?: (f: Fam[]) => void;
};

const CORPUS: Sample[] = [
  // ── 同族多个成员 import 同一份拆出件：首版写的是「入边恰好 1 条」，与判据自述不符，这三条改前退出码 0 ──
  {
    id: 'S1 同族两成员 import 拆出件（ts）',
    want: 'RED',
    needle: 'shared-part.ts',
    build: (root) => {
      write(root, `${CHAT}/shared-part.ts`, 'export function sharedThing() { return 7; }\n');
      // 刻意写成「用」而不是「换个名字再导出」：`export const a = sharedThing;` 从 2026-09-08 第四轮起
      // 会被判据 (a) 认成再导出（必修 4），那样这条就改考 (a) 了——它要考的是 (b)。
      append(root, `${CHAT}/routes.ts`, "import { sharedThing } from './shared-part.js';\nexport function useA() { return sharedThing(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { sharedThing } from './shared-part.js';\nexport function useB() { return sharedThing(); }\n");
    },
  },
  {
    id: 'S1b 同族两成员 import 普通依赖（无再导出面）',
    want: 'RED',
    needle: 'plainuse.ts',
    build: (root) => {
      write(root, `${CHAT}/plainuse.ts`, 'export function plain() { return 1; }\n');
      append(root, `${CHAT}/routes.ts`, "import { plain } from './plainuse.js';\nexport const p = plain();\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { plain } from './plainuse.js';\nexport const q = plain();\n");
    },
  },
  {
    id: 'S1py 同族两成员 import 拆出件（py）',
    want: 'RED',
    needle: 'turnbudget.py',
    build: (root) => {
      write(root, `${ENG}/turnbudget.py`, 'def turn_budget():\n    return 8\n');
      append(root, `${ENG}/agent.py`, 'from .turnbudget import turn_budget\n');
      append(root, `${ENG}/agentdraft.py`, 'from .turnbudget import turn_budget\n');
    },
  },
  // ── 再导出形态（只考判据 (a)）：每条都额外让**一个族外文件**也 import 它。
  //    为什么非加这一笔不可：判据 (b) 改宽成「每条入边都是本族成员」之后，光靠「两个成员 import」
  //    这些样本会被 (b) 顺手接住——实测「把 (a) 的两句式识别整段删掉」时 S4-4..7 照样红，
  //    这组样本对 (a) **一点分辨力都没有**。加一条族外入边把 (b) 关掉，(a) 一弱这四条立刻掉绿。 ──
  {
    id: 'S4-1 noqa 码表里 F401 不在第一位（# noqa: E501,F401）',
    want: 'RED',
    needle: 'orderswap.py',
    build: (root) => {
      write(root, `${ENG}/orderswap.py`, 'A = 1\n');
      append(root, `${ENG}/agent.py`, 'from .orderswap import A  # noqa: E501,F401\n');
      append(root, `${ENG}/agentdraft.py`, 'from .orderswap import A\n');
      write(root, `${ENG}/outsider.py`, 'from .orderswap import A\n'); // 族外也 import 它 ⇒ 判据 (b) 闭嘴，只剩 (a) 在判
    },
  },
  {
    id: 'S4-2 noqa 落在多行 import 的收尾括号行',
    want: 'RED',
    needle: 'tailnoqa.py',
    build: (root) => {
      write(root, `${ENG}/tailnoqa.py`, 'B = 2\n');
      append(root, `${ENG}/agent.py`, 'from .tailnoqa import (\n    B,\n)  # noqa: F401\n');
      append(root, `${ENG}/agentdraft.py`, 'from .tailnoqa import B\n');
      write(root, `${ENG}/outsider.py`, 'from .tailnoqa import B\n');
    },
  },
  {
    id: 'S4-3 裸 noqa（flake8 语义＝禁用全部码，含 F401）',
    want: 'RED',
    needle: 'barenoqa.py',
    build: (root) => {
      write(root, `${ENG}/barenoqa.py`, 'C = 3\n');
      append(root, `${ENG}/agent.py`, 'from .barenoqa import C  # noqa\n');
      append(root, `${ENG}/agentdraft.py`, 'from .barenoqa import C\n');
      write(root, `${ENG}/outsider.py`, 'from .barenoqa import C\n');
    },
  },
  {
    id: 'S4-4 TS 两句式再导出（import 一句、export{} 另一句）',
    want: 'RED',
    needle: 'twostep.ts',
    build: (root) => {
      write(root, `${CHAT}/twostep.ts`, 'export function twoStep() { return 9; }\n');
      append(root, `${CHAT}/routes.ts`, "import { twoStep } from './twostep.js';\nexport { twoStep };\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { twoStep } from './twostep.js';\nexport const t2 = twoStep;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { twoStep } from '../chat/twostep.js';\nexport const t3 = twoStep;\n");
    },
  },
  {
    id: 'S4-5 TS 两句式·type 形态',
    want: 'RED',
    needle: 'typestep.ts',
    build: (root) => {
      write(root, `${CHAT}/typestep.ts`, 'export type Tk = { a: number };\n');
      append(root, `${CHAT}/routes.ts`, "import type { Tk } from './typestep.js';\nexport type { Tk };\n");
      append(root, `${CHAT}/misc-routes.ts`, "import type { Tk } from './typestep.js';\nexport const mk = (x: Tk) => x;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import type { Tk } from '../chat/typestep.js';\nexport const mk3 = (x: Tk) => x;\n");
    },
  },
  {
    id: 'S4-6 TS 两句式·default import 再导出',
    want: 'RED',
    needle: 'defstep.ts',
    build: (root) => {
      write(root, `${CHAT}/defstep.ts`, 'export default function d() { return 1; }\n');
      append(root, `${CHAT}/routes.ts`, "import defStep from './defstep.js';\nexport { defStep };\n");
      append(root, `${CHAT}/misc-routes.ts`, "import defStep from './defstep.js';\nexport const d2 = defStep;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import defStep from '../chat/defstep.js';\nexport const d3 = defStep;\n");
    },
  },
  {
    id: 'S4-7 TS 两句式·as 改名再导出',
    want: 'RED',
    needle: 'asstep.ts',
    build: (root) => {
      write(root, `${CHAT}/asstep.ts`, 'export function inner() { return 1; }\n');
      append(root, `${CHAT}/routes.ts`, "import { inner as outer } from './asstep.js';\nexport { outer };\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { inner } from './asstep.js';\nexport const i2 = inner;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { inner } from '../chat/asstep.js';\nexport const i3 = inner;\n");
    },
  },
  {
    id: 'S9 回归：F401 写在码表第一位（首版正则接得住的那种）',
    want: 'RED',
    needle: 'stacked.py',
    build: (root) => {
      write(root, `${ENG}/stacked.py`, 'S = 1\n');
      append(root, `${ENG}/agent.py`, 'from .stacked import S  # noqa:F401,E501\n');
      append(root, `${ENG}/agentround.py`, 'from .stacked import S\n');
      write(root, `${ENG}/outsider.py`, 'from .stacked import S\n');
    },
  },
  // ── 判据 ①「有实质内容」：首版是 size>0，一个换行就能过 ──
  { id: 'S7-0 登记文件 0 字节', want: 'RED', needle: '是空文件', build: (root) => { fs.writeFileSync(path.join(root, ENG, 'agentround.py'), ''); } },
  { id: 'S7-1 登记文件只剩一个换行（1 字节）', want: 'RED', needle: '是空文件', build: (root) => { fs.writeFileSync(path.join(root, ENG, 'agentround.py'), '\n'); } },
  { id: 'S7-2 登记文件只剩一行注释', want: 'RED', needle: 'agentround.py', build: (root) => { fs.writeFileSync(path.join(root, ENG, 'agentround.py'), '# 拆干净了，内容全搬走了\n\n'); } },
  { id: 'S7-3 登记文件只剩块注释（ts）', want: 'RED', needle: 'misc-routes.ts', build: (root) => { fs.writeFileSync(path.join(root, CHAT, 'misc-routes.ts'), '/*\n * 内容已全部搬到别处\n */\n'); } },
  // S7-4 是变异测试补的：S7-2 用的是 .py 的 `#`、S7-3 用的是块注释，`//` 那一支原来没人守
  // （关掉它整套语料照样全红）。
  { id: 'S7-4 登记文件只剩几行 // 行注释（ts）', want: 'RED', needle: 'misc-routes.ts', build: (root) => { fs.writeFileSync(path.join(root, CHAT, 'misc-routes.ts'), '// 内容全搬走了\n// 见 routes.ts\n'); } },
  // ── 判据台账的 why：占位串不算理由（首版 --write 填的就是占位串，「红→--write→绿」是条零思考通路）──
  {
    id: 'S2 台账 why 是 --write 式占位串',
    want: 'RED',
    needle: '待填',
    baseline: {
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] },
      soleInEdge: { agent: [{ file: `${ENG}/helperonly.py`, why: '（待填：为什么这一份不并进族）' }], chatFamily: [] },
    },
    build: (root) => {
      write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
      append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    },
  },
  {
    id: 'S2b 台账 why 写 TODO',
    want: 'RED',
    needle: 'helperonly.py',
    baseline: {
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] },
      soleInEdge: { agent: [{ file: `${ENG}/helperonly.py`, why: 'TODO' }], chatFamily: [] },
    },
    build: (root) => {
      write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
      append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    },
  },
  // ── 判据 ② 的「少一份就红」这一支：它是量具自检的唯一承重点（首版那条「再导出无孤儿」是恒真分支，已删）──
  {
    // needle 刻意钉在**这一条**的报文上：只写 'prompt.py' 分辨不出来——把它塞进 drop 之后，
    // 它同时会变成判据 ③ 的新候选，那条也点名 prompt.py（变异测试实测：关掉「少一份就红」这条，
    // 只看 'prompt.py' 的话样本照红）。
    id: 'S3 把自动并入的成员塞进 drop（模拟发现判据被改窄）',
    want: 'RED',
    needle: '台账里登记过、今天却发现不到了',
    mutate: (fams) => { fams[0].drop = [{ file: `${ENG}/prompt.py`, why: '故意塞进 drop 看量具认不认' }]; },
  },
  // ── 2026-09-08 第三轮返工新增的语料（每条都先在改实现前跑过一趟，确认它当时是绿的）──
  {
    // 它是 S4-7（`import { inner as outer }; export { outer }`）的**镜像**：同一件事换个方向写。
    // 病因在 export{} 那段的 `lastId = pendingAs ? null : x.v`——`export { a as b }` 里本地绑定名
    // 恰恰是 a，被丢成 null。改前实测 exit 0。
    id: 'N-A 导出侧改名（export { inner2 as innerPub }）',
    want: 'RED',
    needle: 'exprename.ts',
    build: (root) => {
      write(root, `${CHAT}/exprename.ts`, 'export function inner2() { return 4; }\n');
      append(root, `${CHAT}/routes.ts`, "import { inner2 } from './exprename.js';\nexport { inner2 as innerPub };\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { inner2 } from './exprename.js';\nexport const r2 = inner2;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { inner2 } from '../chat/exprename.js';\nexport const r3 = inner2;\n"); // 族外入边 ⇒ 判据 (b) 闭嘴，只考 (a)
    },
  },
  {
    // `export default <本地名>` 整条不进 `isP(tk[j],'*')||isP(tk[j],'{')` 那个分支。改前实测 exit 0。
    id: 'N-B export default <import 进来的名字>',
    want: 'RED',
    needle: 'defout.ts',
    build: (root) => {
      write(root, `${CHAT}/defout.ts`, 'export default function dd() { return 5; }\n');
      append(root, `${CHAT}/routes.ts`, "import dd from './defout.js';\nexport default dd;\n");
      append(root, `${CHAT}/misc-routes.ts`, "import dd from './defout.js';\nexport const d5 = dd;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import dd from '../chat/defout.js';\nexport const d6 = dd;\n");
    },
  },
  {
    // 必修书逐字给的那条 N-B 是**命名 import**：`import { dd } from './defout.js'; export default dd;`
    // 上一轮入库时被换成了默认 import（`import dd from …`），报告却写「原样建成夹具样本 N-B」。
    // 两种形态碰巧都被接住，所以没藏起失败，但说法不实。**原样本原样加一条**（上面那条不动）。
    id: 'N-B0 原样样本：命名 import + export default dd（同一行分号隔开）',
    want: 'RED',
    needle: 'defout.ts',
    build: (root) => {
      write(root, `${CHAT}/defout.ts`, 'export function dd() { return 5; }\n');
      append(root, `${CHAT}/routes.ts`, "import { dd } from './defout.js'; export default dd;\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { dd } from './defout.js';\nexport const d7 = dd;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { dd } from '../chat/defout.js';\nexport const d8 = dd;\n"); // 族外入边 ⇒ (b) 闭嘴，只考 (a)
    },
  },
  // ── N-F/N-G/N-H：2026-09-08 第四轮返工。复核在真建的临时仓库上逐形态跑 directReexports，
  //    这三种 MISS；后两条离上一轮刚补上的 N-B 只差一个括号 / 一个 `as`。本机改判据前逐条复验过。 ──
  {
    id: 'N-F export const pub = <import 进来的名字>（换个常量名再导出）',
    want: 'RED',
    needle: 'constout.ts',
    build: (root) => {
      write(root, `${CHAT}/constout.ts`, 'export function co() { return 6; }\n');
      append(root, `${CHAT}/routes.ts`, "import { co } from './constout.js';\nexport const coPub = co;\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { co } from './constout.js';\nexport const c7 = co;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { co } from '../chat/constout.js';\nexport const c8 = co;\n");
    },
  },
  {
    id: 'N-G export default (inner)（多一对括号）',
    want: 'RED',
    needle: 'parenout.ts',
    build: (root) => {
      write(root, `${CHAT}/parenout.ts`, 'export function po() { return 7; }\n');
      append(root, `${CHAT}/routes.ts`, "import { po } from './parenout.js';\nexport default (po);\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { po } from './parenout.js';\nexport const p7 = po;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { po } from '../chat/parenout.js';\nexport const p8 = po;\n");
    },
  },
  {
    id: 'N-H export default inner as any（多一个 as）',
    want: 'RED',
    needle: 'asout.ts',
    build: (root) => {
      write(root, `${CHAT}/asout.ts`, 'export function ao() { return 8; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ao } from './asout.js';\nexport default ao as any;\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { ao } from './asout.js';\nexport const a7 = ao;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { ao } from '../chat/asout.js';\nexport const a8 = ao;\n");
    },
  },
  // ── N-I..N-R：2026-09-08 第四轮变异跑手打出「关掉照样全绿」的那一批，各补一条能单独逼红它的样本。
  //    形态全是真写得出来的 TS：多行括号、省分号、类型注解、非空断言、export let/var。 ──
  {
    id: 'N-I 多行括号再导出（换行落在括号里·收句要按括号深度算）',
    want: 'RED',
    needle: 'mlparen.ts',
    build: (root) => {
      write(root, `${CHAT}/mlparen.ts`, 'export function ml() { return 10; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ml } from './mlparen.js';\nexport const mlPub = (\n  ml\n);\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { ml } from '../chat/mlparen.js';\nexport function useMl() { return ml(); }\n");
    },
  },
  {
    id: 'N-J 省分号（ASI）：export default 后面还有别的语句',
    want: 'RED',
    needle: 'nosemi.ts',
    build: (root) => {
      write(root, `${CHAT}/nosemi.ts`, 'export function ns1() { return 11; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ns1 } from './nosemi.js'\nexport default ns1\nexport function tailJ() { return 1 }\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { ns1 } from '../chat/nosemi.js';\nexport function useNs() { return ns1(); }\n");
    },
  },
  {
    id: 'N-K 省分号且是文件最后一句（收句要能走到词流末尾）',
    want: 'RED',
    needle: 'eofin.ts',
    build: (root) => {
      write(root, `${CHAT}/eofin.ts`, 'export function eo() { return 12; }\n');
      append(root, `${CHAT}/routes.ts`, "import { eo } from './eofin.js'\nexport default eo\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { eo } from '../chat/eofin.js';\nexport function useEo() { return eo(); }\n");
    },
  },
  {
    id: 'N-L export default 换行之后才是名字',
    want: 'RED',
    needle: 'nlname.ts',
    build: (root) => {
      write(root, `${CHAT}/nlname.ts`, 'export function nl1() { return 13; }\n');
      append(root, `${CHAT}/routes.ts`, "import { nl1 } from './nlname.js';\nexport default\n  nl1;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { nl1 } from '../chat/nlname.js';\nexport function useNl() { return nl1(); }\n");
    },
  },
  {
    id: 'N-M export const 带类型注解（pub: TyKind = …）',
    want: 'RED',
    needle: 'typed.ts',
    build: (root) => {
      write(root, `${CHAT}/typed.ts`, 'export function ty() { return 14; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ty } from './typed.js';\nexport const tyPub: TyKind = ty;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { ty } from '../chat/typed.js';\nexport function useTy() { return ty(); }\n");
    },
  },
  {
    id: 'N-N export const 带箭头类型（=> 里那个 = 不是赋值号）',
    want: 'RED',
    needle: 'arrowty.ts',
    build: (root) => {
      write(root, `${CHAT}/arrowty.ts`, 'export function fn() { return 15; }\n');
      append(root, `${CHAT}/routes.ts`, "import { fn } from './arrowty.js';\nexport const fnPub: (a: number) => number = fn;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { fn } from '../chat/arrowty.js';\nexport function useFn() { return fn(); }\n");
    },
  },
  {
    id: 'N-O export const 带泛型类型（Record<string, number> 的 > 紧挨着赋值号）',
    want: 'RED',
    needle: 'generic.ts',
    build: (root) => {
      write(root, `${CHAT}/generic.ts`, 'export const rec = { a: 1 };\n');
      append(root, `${CHAT}/routes.ts`, "import { rec } from './generic.js';\nexport const recPub: Record<string, number> = rec;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { rec } from '../chat/generic.js';\nexport const recUse = rec.a;\n");
    },
  },
  {
    id: 'N-P export const pub = name!（非空断言在名字后面）',
    want: 'RED',
    needle: 'bang.ts',
    build: (root) => {
      write(root, `${CHAT}/bang.ts`, 'export function bang() { return 16; }\n');
      append(root, `${CHAT}/routes.ts`, "import { bang } from './bang.js';\nexport const bangPub = bang!;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { bang } from '../chat/bang.js';\nexport function useBang() { return bang(); }\n");
    },
  },
  {
    id: 'N-Q export let 再导出',
    want: 'RED',
    needle: 'letout.ts',
    build: (root) => {
      write(root, `${CHAT}/letout.ts`, 'export function lz() { return 17; }\n');
      append(root, `${CHAT}/routes.ts`, "import { lz } from './letout.js';\nexport let lzPub = lz;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { lz } from '../chat/letout.js';\nexport function useLz() { return lz(); }\n");
    },
  },
  {
    id: 'N-R export var 再导出',
    want: 'RED',
    needle: 'varout.ts',
    build: (root) => {
      write(root, `${CHAT}/varout.ts`, 'export function vr() { return 18; }\n');
      append(root, `${CHAT}/routes.ts`, "import { vr } from './varout.js';\nexport var vrPub = vr;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { vr } from '../chat/varout.js';\nexport function useVr() { return vr(); }\n");
    },
  },
  {
    // 词法层把「标点」与「字符串字面量」分成两种词，收句时只认标点那一种。
    // 少了这层区分，一个内容恰好是 `;` 或 `(` 的**字符串字面量类型**就能把收句位置带偏。
    id: "N-S 字符串字面量类型里带 ; 和 (（收句只认标点，不认字符串内容）",
    want: 'RED',
    needle: 'strlit.ts',
    build: (root) => {
      write(root, `${CHAT}/strlit.ts`, 'export const sl = 20;\n');
      append(root, `${CHAT}/routes.ts`, "import { sl } from './strlit.js';\nexport const sep: ';' | '(' = sl;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { sl } from '../chat/strlit.js';\nexport const slUse = sl + 1;\n");
    },
  },
  {
    // 多行内联对象类型：`{` `}` 也要参与括号深度，且类型体里那个 `;` 不能被当成句末。
    id: 'N-T 多行内联对象类型（{ } 也算括号·类型体里的 ; 不算句末）',
    want: 'RED',
    needle: 'objty.ts',
    build: (root) => {
      write(root, `${CHAT}/objty.ts`, 'export const ot = { a: 1 };\n');
      append(root, `${CHAT}/routes.ts`, "import { ot } from './objty.js';\nexport const otPub: {\n  a: number;\n} = ot;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { ot } from '../chat/objty.js';\nexport const otUse = ot.a;\n");
    },
  },
  {
    // N-U/N-V：2026-09-08 第四轮**按 git diff 机械清点决策点**时补的，各钉一支「关掉照样全绿」的零覆盖分支。
    // 多行元组类型：`[` `]` 也得参与括号深度，不然换行处就 ASI 收句、整条声明只看到 `tpPub :`。
    id: 'N-U 多行元组类型（[ ] 也算括号·换行落在方括号里）',
    want: 'RED',
    needle: 'tuple.ts',
    build: (root) => {
      write(root, `${CHAT}/tuple.ts`, 'export const tp = [1];\n');
      append(root, `${CHAT}/routes.ts`, "import { tp } from './tuple.js';\nexport const tpPub: [\n  number,\n] = tp;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { tp } from '../chat/tuple.js';\nexport const tpUse = tp[0];\n");
    },
  },
  {
    // `satisfies` 后面也全是类型，跟 `as` 同待遇；少认它，整条声明就被数成三个名字、当场认不出来。
    id: 'N-V export const pub = name satisfies T（satisfies 与 as 同待遇）',
    want: 'RED',
    needle: 'satout.ts',
    build: (root) => {
      write(root, `${CHAT}/satout.ts`, 'export function sv() { return 21; }\n');
      append(root, `${CHAT}/routes.ts`, "import { sv } from './satout.js';\nexport const svPub = sv satisfies unknown;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { sv } from '../chat/satout.js';\nexport function useSv() { return sv(); }\n");
    },
  },
  {
    // 控制组：右边不是**单个标识符本身**的，一律不许当再导出——
    // `-ng` 是取负、`!ng` 是取反，都不是「把 ng 换个名字导出去」。
    // 没有这条，把「恰好一个标识符」放宽成「取第一个标识符」、或者无条件跳过 `!`，都照样全绿。
    id: 'C12 export const a = -name / = !name（不是再导出·必须放行）',
    want: 'GREEN',
    build: (root) => {
      write(root, `${CHAT}/negated.ts`, 'export function ng() { return 19; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ng } from './negated.js';\nexport const ngPub = -ng;\nexport const ngFlag = !ng;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { ng } from '../chat/negated.js';\nexport function useNg() { return ng(); }\n");
    },
  },
  {
    // 控制组：`export const { a } = mod;` 导出的是 a，不是 mod——不是再导出。
    id: 'C13 export const { a } = mod（解构声明·必须放行）',
    want: 'GREEN',
    build: (root) => {
      write(root, `${CHAT}/destr.ts`, 'export const modBits = { a: 1 };\n');
      append(root, `${CHAT}/routes.ts`, "import { modBits } from './destr.js';\nexport const { a } = modBits;\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { modBits } from '../chat/destr.js';\nexport const mbUse = modBits.a;\n");
    },
  },
  {
    // 控制组：`export const a = f(inner)` / `= ns.inner` 这类**不是**「单个标识符再导出」，必须放行——
    // 没有它，把 soleReexportName 的「恰好一个标识符」放宽成「取第一个标识符」也照样全绿。
    // **两个名字都是 import 进来的**：这样「取第一个标识符」与「必须恰好一个」才分得开
    //   ——只 import 一个的话，放宽成「取第一个」也只会拿到一个没登记过的名字，照样不并（分辨不出来）。
    id: 'C11 export const a = wrap(inner)（右边不是单个名字·必须放行）',
    want: 'GREEN',
    build: (root) => {
      write(root, `${CHAT}/wrapped.ts`, 'export function wi() { return 9; }\n');
      write(root, `${CHAT}/wrapper.ts`, 'export function wrap(x) { return x; }\n');
      append(root, `${CHAT}/routes.ts`, "import { wi } from './wrapped.js';\nimport { wrap } from './wrapper.js';\nexport const wrapPub = wrap(wi);\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { wi } from '../chat/wrapped.js';\nimport { wrap } from '../chat/wrapper.js';\nexport const w8 = wi;\nexport const w9 = wrap;\n");
    },
  },
  {
    // 判据 (b) 的候选范围原来写死成「住在某个已声明成员**所在目录**」——「顺手新建个子目录再拆」全盲。
    // 改前实测：同一份放在 chat/ 下当场红、放进 chat/first/ 就 exit 0。
    id: 'N-C 拆到新子目录（chat/first/inner.ts）',
    want: 'RED',
    needle: 'first/inner.ts',
    build: (root) => {
      write(root, `${CHAT}/first/inner.ts`, 'export function innerThing() { return 3; }\n');
      // 同 S1：写成「用」，免得判据 (a) 把它当再导出接走（这条要考的是 (b) 的子目录射程）。
      append(root, `${CHAT}/routes.ts`, "import { innerThing } from './first/inner.js';\nexport function useIa() { return innerThing(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { innerThing } from './first/inner.js';\nexport function useIb() { return innerThing(); }\n");
    },
  },
  {
    // 判据 (b) 的成员集合必须是**合并读清单的全集**（含判据 (a) 自动并入的 prompt.py）。
    // 只取 base+extra 的实现会认为 prompt.py 不是成员 ⇒ 这条入边不算本族 ⇒ 假绿。
    // S1/S1b/S1py 三条都是「两个 base 成员 import 它」的同一形态，分辨不出这一处。
    id: 'S1c 入边只来自「判据 (a) 自动并入的成员」',
    want: 'RED',
    needle: 'promptbits.py',
    build: (root) => {
      write(root, `${ENG}/promptbits.py`, 'P = 1\n');
      append(root, `${ENG}/prompt.py`, 'from .promptbits import P\n');
    },
  },
  {
    id: 'N-D .vue 只剩两行 HTML 注释（Vue 模板的整行注释写法）',
    want: 'RED',
    needle: 'PanelBits.vue',
    build: (root) => { fs.writeFileSync(path.join(root, VUE, 'PanelBits.vue'), '<!-- 内容已全部搬到别处 -->\n<!-- 这份只剩壳 -->\n'); },
  },
  {
    id: 'N-E .py 只剩一行模块 docstring',
    want: 'RED',
    needle: 'agentround.py',
    build: (root) => { fs.writeFileSync(path.join(root, ENG, 'agentround.py'), '"""内容全搬走了。"""\n'); },
  },
  {
    id: 'N-E2 .py 只剩跨行三引号 docstring（三引号状态要跨行带着走）',
    want: 'RED',
    needle: 'agentround.py',
    build: (root) => { fs.writeFileSync(path.join(root, ENG, 'agentround.py'), '"""\n内容全搬走了。\n见 agentturn.py。\n"""\n'); },
  },
  // ── extra / drop 的 why 也要过「够不够格」那一关：原来那条 extra 用例喂的是空白串，
  //    首版「只判 trim 非空」的实现照样红，**分辨不出来**。而 extra 是真把文件并进合并读的那本账。──
  {
    id: 'W1 extra 的 why 是 --write 式占位串',
    want: 'RED',
    needle: '还是占位串',
    build: (root) => { write(root, `${ENG}/sidecar.py`, 'X = 1\n'); },
    mutate: (fams) => { fams[0].extra = [{ file: `${ENG}/sidecar.py`, why: '（待填：为什么这一份不并进族）' }]; },
  },
  {
    id: 'W2 extra 的 why 只有 8 个有效字',
    want: 'RED',
    needle: '只有 8 个有效字',
    build: (root) => { write(root, `${ENG}/sidecar.py`, 'X = 1\n'); },
    mutate: (fams) => { fams[0].extra = [{ file: `${ENG}/sidecar.py`, why: '这是共享件不并入' }]; },
  },
  {
    id: 'W3 drop 的 why 是占位串',
    want: 'RED',
    needle: '还是占位串',
    baseline: { autoMerged: { agent: [], chatFamily: [] }, soleInEdge: { agent: [], chatFamily: [] } },
    mutate: (fams) => { fams[0].drop = [{ file: `${ENG}/prompt.py`, why: 'TODO 回头再写' }]; },
  },
  {
    id: 'W4 drop 的 why 只有 8 个有效字',
    want: 'RED',
    needle: '只有 8 个有效字',
    baseline: { autoMerged: { agent: [], chatFamily: [] }, soleInEdge: { agent: [], chatFamily: [] } },
    mutate: (fams) => { fams[0].drop = [{ file: `${ENG}/prompt.py`, why: '这份是共享件不并' }]; },
  },
  // ── autoMerged 台账的两条支路（首版都没有用例，关掉它们 36/36 照绿）──
  {
    id: 'W5 台账里根本没有这一族、却自动并入了 N 份',
    want: 'RED',
    needle: '台账里却没有这一族的登记',
    baseline: { autoMerged: { chatFamily: [] }, soleInEdge: { agent: [], chatFamily: [] } },
  },
  {
    id: 'W6 autoMerged 里有个没登记过的族（虚记）',
    want: 'RED',
    needle: '台账 autoMerged 里有个没登记过的族',
    baseline: {
      autoMerged: { agent: [{ file: `${ENG}/prompt.py`, why: OK_AUTO_WHY }], chatFamily: [], ghostFamily: [] },
      soleInEdge: { agent: [], chatFamily: [] },
    },
  },
  {
    id: 'W7 autoMerged 条目的 why 空着（--write 之后那条零思考通路的另一半）',
    want: 'RED',
    needle: '空着',
    baseline: {
      autoMerged: { agent: [{ file: `${ENG}/prompt.py`, why: '' }], chatFamily: [] },
      soleInEdge: { agent: [], chatFamily: [] },
    },
  },
  {
    id: 'W8 autoMerged 条目的 why 没写「跑过喂绿检查的日期」',
    want: 'RED',
    needle: '喂绿检查的日期',
    baseline: {
      autoMerged: { agent: [{ file: `${ENG}/prompt.py`, why: '族长以 noqa 原样再导出的成员，判据 (a) 自动并入，理由充分不重复' }], chatFamily: [] },
      soleInEdge: { agent: [], chatFamily: [] },
    },
  },
  // ── W9..W11 是变异测试补的：这三支分支关掉之后整套语料照样全红（＝零覆盖）──
  {
    id: 'W9 autoMerged 台账里登记了盘上没有的文件',
    want: 'RED',
    needle: 'autoMerged.agent 里的',
    baseline: {
      autoMerged: { agent: [{ file: `${ENG}/nosuch.py`, why: OK_AUTO_WHY }, { file: `${ENG}/prompt.py`, why: OK_AUTO_WHY }], chatFamily: [] },
      soleInEdge: { agent: [], chatFamily: [] },
    },
  },
  {
    id: 'W10 soleInEdge 台账里没这一族、却量到了候选',
    want: 'RED',
    needle: '台账里没这一族',
    baseline: { autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] }, soleInEdge: { chatFamily: [] } },
    build: (root) => {
      write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
      append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    },
  },
  {
    id: 'W11 soleInEdge 里有个没登记过的族（虚记）',
    want: 'RED',
    needle: '台账 soleInEdge 里有个没登记过的族',
    baseline: {
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] },
      soleInEdge: { agent: [], chatFamily: [], ghostFamily: [] },
    },
  },
  // ── 控制组：必须放行（防「改宽之后开始乱报」＝假红）──
  { id: 'C1 干净夹具', want: 'GREEN' },
  {
    id: 'C2 名字像本族、代码图上谁都不 import',
    want: 'GREEN',
    build: (root) => { write(root, `${ENG}/agentz_unrelated.py`, 'def nobody():\n    return 0\n'); },
  },
  {
    id: 'C3 真·共享件：族外也在用它',
    want: 'GREEN',
    build: (root) => {
      write(root, `${CHAT}/shared-out.ts`, 'export function sharedOut() { return 1; }\n');
      // 同 S1：写成「用」。族长若把它再导出，判据 (a) 本来就该并（那是对的），这条考的是
      // 「族外也在用它 ⇒ 判据 (b) 不许报」，所以别让 (a) 掺进来。
      append(root, `${CHAT}/routes.ts`, "import { sharedOut } from './shared-out.js';\nexport function useS1() { return sharedOut(); }\n");
      write(root, 'apps/backend/src/models/user.ts', "import { sharedOut } from '../chat/shared-out.js';\nexport function useS2() { return sharedOut(); }\n");
    },
  },
  {
    // 标题两次都写错过，这次按实测写：
    //   · 第一版写「chat/routes.ts:98 就是这形态」——**指错了**，那一处是标准两句式再导出（:62 import + :98 export{}）；
    //   · 第二版改成「本仓今天没有真实例」——**没跑就写的总断言**，复核当场推翻。
    // 2026-09-08 第四轮实测（扫 apps/backend/src + apps/frontend/src + apps/backend/test 三棵树 620 份
    // .ts/.tsx/.mts/.cts/.vue，取不带 from 的 export{} 里的名字判它在同文件是 import 来的还是本地定义的）：
    // 这个射程里有 **2 处**——`apps/backend/src/chatlog/store.ts:81 + :146`（PLATFORM_LABELS，import 区
    // 只有 strbits/task-store，没有同名 import）与 `apps/backend/src/bigdata/store.ts:60 + :484`（LEAD_FIELD_KEYS）。
    // 下面夹具写的就是 chatlog/store.ts 那一对的形态（本地 const + 另一句 export{}）。
    id: 'C4 本地定义的名字被 export{}（不是再导出·真实例 chatlog/store.ts:81+146）',
    want: 'GREEN',
    build: (root) => { append(root, `${CHAT}/routes.ts`, 'const PLATFORM_LABELS = { wechat: 1 };\nexport { PLATFORM_LABELS };\n'); },
  },
  {
    id: 'C6 注释与字符串里的假 import/再导出（词法必须剥掉）',
    want: 'GREEN',
    build: (root) => {
      write(root, `${CHAT}/ghost.ts`, 'export const g = 1;\n');
      append(root, `${CHAT}/routes.ts`, ["// import { g } from './ghost.js';", '// export { g };', 'const s = "export { g } from \'./ghost.js\'";', 'export const useS = s;', ''].join('\n'));
    },
  },
  {
    id: 'C7 块注释开头的正常文件（返工中真栽过：块注释关不上，21 份正常文件被判成空壳）',
    want: 'GREEN',
    build: (root) => { fs.writeFileSync(path.join(root, CHAT, 'misc-routes.ts'), ['/**', ' * 这是文件头说明。', ' */', 'export function misc() { return 1; }', ''].join('\n')); },
  },
  {
    id: 'C8 多段块注释之后才是代码',
    want: 'GREEN',
    build: (root) => { fs.writeFileSync(path.join(root, CHAT, 'misc-routes.ts'), ['/* a */', '/* b', '   c */', 'export function misc() { return 1; }', ''].join('\n')); },
  },
  // C9/C10 是 C7/C8 那条教训的复刻：新加的注释语法一旦「开了关不上」，正常文件会被整片判成空壳。
  {
    id: 'C9 .vue 跨行 HTML 注释之后才是模板（注释状态必须关得上）',
    want: 'GREEN',
    build: (root) => {
      fs.writeFileSync(path.join(root, VUE, 'PanelBits.vue'),
        ['<!--', '  这份零件的说明写在这里，', '  写了好几行。', '-->', '<template>', '  <span>零件</span>', '</template>', ''].join('\n'));
    },
  },
  {
    id: 'C10 .py 模块 docstring 之后才是代码',
    want: 'GREEN',
    build: (root) => {
      fs.writeFileSync(path.join(root, ENG, 'agentround.py'),
        ['"""', '这是模块说明。', '写了好几行。', '"""', 'def round_cap():', '    return 3', ''].join('\n'));
    },
  },
  // ── X1..X7：2026-09-08 第五轮返工「提前放行逐条署名」时自己再想的邻居形态。
  //    这一轮的正题是把判据里每一处「提前返回放行 / 不判 / 跳过」逐条署名或改走兜底，而合并读家族这一半
  //    **上一轮一条都没署名**。逐条查下来，四处放行说不出理由，前五条语料就是它们各自的原形：
  //      · 走树跳过叫 `test` / `tests` 的目录（X1）——SCAN_TREES 是三棵产品源码树，
  //        「拆一片进 src 下的 test/」正是这道闸该抓的漏读，跳过它＝整片放行；
  //      · 走树只收 7 种后缀，`.mjs` / `.cjs` / `.jsx` 一份都不收（X2）；
  //      · Python 入边三种形状认不出来、被静默丢成「没有入边」，再被 soleInEdgeCandidates 的
  //        `ins.size === 0` 那句放行（X3 多级相对 / X4 点后是包目录 / X5 绝对包内导入）。
  //        这三种**本仓今天真有**：`from .. import tools` 等 14 处、`from .rpa import store` 一批、
  //        `from owlagent_engine import brandstyle` 一处；补上之后真仓库的同族入边候选 55 → 69。
  //    X1..X5 改判据**之前**逐条真跑过，条条 exit 0（漏洞真实存在）；改完条条红。
  //    X6/X7 是配套控制组（防「补入边补成乱报」「删跳过删成乱报」）。
  {
    id: 'X1 拆出件藏在成员目录下的 test/ 子目录里（走树跳过 test ⇒ 整片放行）',
    want: 'RED',
    needle: 'inner.ts',
    build: (root) => {
      write(root, `${CHAT}/test/inner.ts`, 'export function innerThing() { return 5; }\n');
      append(root, `${CHAT}/routes.ts`, "import { innerThing } from './test/inner.js';\nexport function useX1a() { return innerThing(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { innerThing } from './test/inner.js';\nexport function useX1b() { return innerThing(); }\n");
    },
  },
  {
    id: 'X2 拆出件写成隔壁的 .mjs（走树的后缀清单不收 ⇒ 既不当候选也不当入边来源）',
    want: 'RED',
    needle: 'innerx.mjs',
    build: (root) => {
      write(root, `${CHAT}/innerx.mjs`, 'export function innerX() { return 6; }\n');
      append(root, `${CHAT}/routes.ts`, "import { innerX } from './innerx.mjs';\nexport function useX2a() { return innerX(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { innerX } from './innerx.mjs';\nexport function useX2b() { return innerX(); }\n");
    },
  },
  {
    // X2 走的是 resolveModule 里「spec 自己带后缀」那条分支（那条正则），**碰不到 TS_RESOLVE_EXTS**。
    // 变异实测 M-F（把 TS_RESOLVE_EXTS 退回不带 mjs/cjs/jsx）时 90 条一条都没掉绿＝那一处零覆盖，
    // 所以补这一条：spec 不带后缀，解析只能靠 TS_RESOLVE_EXTS 逐个试。
    id: 'X2b 拆出件是 .mjs、import 时不写后缀（解析后缀清单不收 ⇒ 入边整条丢）',
    want: 'RED',
    needle: 'innery.mjs',
    build: (root) => {
      write(root, `${CHAT}/innery.mjs`, 'export function innerY() { return 16; }\n');
      append(root, `${CHAT}/routes.ts`, "import { innerY } from './innery';\nexport function useX2c() { return innerY(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { innerY } from './innery';\nexport function useX2d() { return innerY(); }\n");
    },
  },
  {
    // 同理：`.cjs` / `.jsx` 在那条后缀正则里也是这一轮新补的，变异 M-G 关掉时同样零覆盖。
    id: 'X2c 拆出件是 .cjs（后缀正则不认 ⇒ 带后缀的 spec 也解析不到）',
    want: 'RED',
    needle: 'innerz.cjs',
    build: (root) => {
      write(root, `${CHAT}/innerz.cjs`, 'exports.innerZ = () => 17;\n');
      append(root, `${CHAT}/routes.ts`, "import { innerZ } from './innerz.cjs';\nexport function useX2e() { return innerZ(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { innerZ } from './innerz.cjs';\nexport function useX2f() { return innerZ(); }\n");
    },
  },
  {
    id: 'X3 py 多级相对入边 from .. import X（本仓 rpa/runtime/tooling 下今天真有 14 处）',
    want: 'RED',
    needle: 'parentsplit.py',
    mutate: (f) => { f[0].base.push(`${ENG}/sub/deep.py`); },
    build: (root) => {
      write(root, `${ENG}/parentsplit.py`, 'def parent_split():\n    return 11\n');
      write(root, `${ENG}/sub/deep.py`, 'from .. import parentsplit\n\ndef deep():\n    return parentsplit.parent_split()\n');
    },
  },
  {
    id: 'X4 py 点后面是包目录、名字才是子模块（from .sub import only ⇒ 上一版试 sub.py 不存在就整条丢）',
    want: 'RED',
    needle: 'only.py',
    build: (root) => {
      write(root, `${ENG}/sub/only.py`, 'def only_thing():\n    return 12\n');
      append(root, `${ENG}/agent.py`, 'from .sub import only\n');
    },
  },
  {
    id: 'X5 py 绝对包内导入 from owlagent_engine import X（本仓 studio.py:23 真有一处）',
    want: 'RED',
    needle: 'absonly.py',
    build: (root) => {
      write(root, `${ENG}/absonly.py`, 'def abs_only():\n    return 13\n');
      append(root, `${ENG}/agent.py`, 'from owlagent_engine import absonly\n');
    },
  },
  {
    // 控制组·有分辨力的那种：**族外**那条入边是靠新补的绝对写法才看得见的。
    // 改判据前 ins 只数得到 agent.py 一条（全是本族成员）⇒ 这条**假阳判红**；补上之后才回绿。
    // 真仓库里的同一形态：engineTools / rpa/store.py——补全入边后多出 cli_parser.py 这条族外入边，
    // 从候选里退了出去（55→69 那一趟里唯一「消失」的一条）。
    id: 'X6 族外用绝对写法 import 它 ⇒ 判据 (b) 必须闭嘴（修的是一处假阳）',
    want: 'GREEN',
    build: (root) => {
      write(root, `${ENG}/sharedabs.py`, 'S = 14\n');
      append(root, `${ENG}/agent.py`, 'from .sharedabs import S\n');
      write(root, `${ENG}/outsider.py`, 'from owlagent_engine import sharedabs\n\ndef use():\n    return sharedabs.S\n');
    },
  },
  {
    // `soleInEdgeCandidates` 里 `if (!ins || ins.size === 0) continue;` 那条放行的正向对照：
    // 全树一处都没 import 它 ⇒ 它进不了任何调用链，报出来只会把每一份死文件都点一遍。
    // 这条放行的安全性**完全取决于 importsOf 的完备度**——X3/X4/X5 那三种盲区正是从这条缝里漏掉 15 份的。
    id: 'X7 隔壁文件一条入边都没有 ⇒ 必须放行（`ins.size === 0` 那条放行的正向对照）',
    want: 'GREEN',
    build: (root) => { write(root, `${CHAT}/orphan.ts`, 'export function orphan() { return 15; }\n'); },
  },
  // ── N-W..N-AC：2026-09-08 **第五轮返工·对抗式复核第 5 棒**逐条实测穿过去的形状。
  //    改判据前**每一条都真 spawn 过闸**（跑手 probes.mjs），下面括号里记的就是那一趟的退出码。
  //    前两条最要紧：`export * from './x.js'` 是 TS 拆模块保住访问面**最标准**的再导出写法，
  //    而登记册头注白纸黑字写着「含 export * / export * as ns」——注释是假的，两边本轮一起改了。 ──
  {
    id: 'N-W `export * from` 再导出拆出件（判据 (a) 最标准的写法·改前 exit 0）',
    want: 'RED',
    needle: 'starred.ts',
    build: (root) => {
      write(root, `${CHAT}/starred.ts`, 'export function starThing() { return 7; }\n');
      append(root, `${CHAT}/routes.ts`, "export * from './starred.js';\n");
      // 族外也 import 它 ⇒ 判据 (b) 闭嘴，只剩 (a) 在判（与 S4-4..7 同一手法）
      append(root, 'apps/backend/src/models/outsider.ts', "import { starThing } from '../chat/starred.js';\nexport const so = starThing;\n");
    },
  },
  {
    id: 'N-X `export * as ns from` 再导出拆出件（改前 exit 0）',
    want: 'RED',
    needle: 'nsplit.ts',
    build: (root) => {
      write(root, `${CHAT}/nsplit.ts`, 'export function nsThing() { return 7; }\n');
      append(root, `${CHAT}/routes.ts`, "export * as nsp from './nsplit.js';\n");
      append(root, 'apps/backend/src/models/outsider.ts', "import { nsThing } from '../chat/nsplit.js';\nexport const so2 = nsThing;\n");
    },
  },
  {
    // 判据 (a) 的 py 侧上一轮只补了**入边**（importsOf），再导出那一侧还是写死一个点的老正则，
    // 于是「多级相对 + 模块段」从两条判据中间穿过去。本轮把解析归一到 pyImportTargets，两边同调。
    id: 'N-Y py 多级相对再导出 `from ..deep.deepmod import dp  # noqa`（改前 exit 0）',
    want: 'RED',
    needle: 'deepmod.py',
    mutate: (f) => { f.push({ id: 'sub', root: `${ENG}/sub/leader.py`, base: [`${ENG}/sub/leader.py`], extra: [], drop: [] }); },
    baseline: { autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [], panel: [], sub: [] }, soleInEdge: { agent: [], chatFamily: [], panel: [], sub: [] } },
    build: (root) => {
      write(root, `${ENG}/deep/deepmod.py`, 'def dp():\n    return 1\n');
      write(root, `${ENG}/sub/leader.py`, 'from ..deep.deepmod import dp  # noqa: F401  原样再导出\n');
      write(root, `${ENG}/outsider4.py`, 'from .deep.deepmod import dp\n\ndef u4():\n    return dp()\n'); // 族外入边 ⇒ (b) 闭嘴
    },
  },
  {
    id: 'N-Y2 py 绝对包内再导出 `from owlagent_engine.absre import ab  # noqa`（改前 exit 0）',
    want: 'RED',
    needle: 'absre.py',
    build: (root) => {
      write(root, `${ENG}/absre.py`, 'def ab():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from owlagent_engine.absre import ab  # noqa: F401  原样再导出\n');
      write(root, `${ENG}/outsider5.py`, 'from .absre import ab\n\ndef u5():\n    return ab()\n');
    },
  },
  {
    // 控制组·**刻意不认**的那一种：没有模块段的 `from <点…> import X  # noqa` 再导出的是**模块对象**，
    // 判据 (a) 按文件头写明的取舍不算它（算进来会把全仓共享件塞进合并读、放大正向闸判定面＝放松门禁）。
    // 有这一条钉着，下一个人就不会为了让 N-Y 红而把 (a) 放宽成「见 noqa 就算再导出」。
    id: 'C14 py `from .. import X  # noqa` ⇒ 模块对象再导出，判据 (a) 必须放行（取舍，不是漏）',
    want: 'GREEN',
    mutate: (f) => { f.push({ id: 'sub', root: `${ENG}/sub/leader.py`, base: [`${ENG}/sub/leader.py`], extra: [], drop: [] }); },
    baseline: { autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [], panel: [], sub: [] }, soleInEdge: { agent: [], chatFamily: [], panel: [], sub: [] } },
    build: (root) => {
      write(root, `${ENG}/upmod.py`, 'def up():\n    return 1\n');
      write(root, `${ENG}/sub/leader.py`, 'from .. import upmod  # noqa: F401\n');
      write(root, `${ENG}/outsider6.py`, 'from .upmod import up\n\ndef u6():\n    return up()\n');
    },
  },
  // ── V 组：2026-09-08 第六轮返工 · **家族扫描**。这一族是「Python 包怎么把一个子模块的名字摊到
  //    族长的对外访问面上」——判据 (a) 的 py 那一侧。逐个真造样本跑完 17 种写法，改前**只认 noqa 一种**、
  //    七种放行（V1..V7 就是其中五种 + 两种控制组）。最要紧的是 `__all__`：名字一旦列进 `__all__`，
  //    ruff / flake8 **就不报 F401**，所以这种再导出**天然不会有 noqa 注释**——它不是边角写法，
  //    本仓 engine/owlagent_engine/gateway/__init__.py 今天就是它（`from .core import (…)` +
  //    `from .adapters import …` + `__all__ = […]`，一个 noqa 都没有）。
  //    每条照样额外挂一条**族外入边**把判据 (b) 关掉，红绿只由 (a) 决定。 ──
  {
    id: 'V1 py `__all__ = ["X"]` 再导出（天然没有 noqa·改前 exit 0）',
    want: 'RED',
    needle: 'allmod.py',
    build: (root) => {
      write(root, `${ENG}/allmod.py`, 'def al():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .allmod import al\n__all__ = ["al"]\n');
      write(root, `${ENG}/outsiderv1.py`, 'from .allmod import al\n\ndef uv1():\n    return al()\n');
    },
  },
  {
    id: 'V2 py 多行 `__all__` 列表 + 多行 import（真仓 gateway/__init__.py 就是这个形状）',
    want: 'RED',
    needle: 'multmod.py',
    build: (root) => {
      write(root, `${ENG}/multmod.py`, 'def mu():\n    return 1\n\ndef mv():\n    return 2\n');
      append(root, `${ENG}/agent.py`, 'from .multmod import (\n    mu,\n    mv,\n)\n__all__ = [\n    "mu",\n    "mv",\n]\n');
      write(root, `${ENG}/outsiderv2.py`, 'from .multmod import mu\n\ndef uv2():\n    return mu()\n');
    },
  },
  {
    id: 'V3 py `from .m import X as Y` + `__all__ = ["Y"]`（改名再导出·__all__ 里列的是本地名）',
    want: 'RED',
    needle: 'aliasmod.py',
    build: (root) => {
      write(root, `${ENG}/aliasmod.py`, 'def as0():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .aliasmod import as0 as as1\n__all__ = ["as1"]\n');
      write(root, `${ENG}/outsiderv3.py`, 'from .aliasmod import as0\n\ndef uv3():\n    return as0()\n');
    },
  },
  {
    id: 'V4 py PEP 484 冗余别名 `from .m import X as X`（显式再导出·同样不报 F401）',
    want: 'RED',
    needle: 'pepmod.py',
    build: (root) => {
      write(root, `${ENG}/pepmod.py`, 'def pe():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .pepmod import pe as pe\n');
      write(root, `${ENG}/outsiderv4.py`, 'from .pepmod import pe\n\ndef uv4():\n    return pe()\n');
    },
  },
  {
    id: 'V5 py 星号再导出 `from .m import *`（整包摊平到本文件的访问面上）',
    want: 'RED',
    needle: 'starmod.py',
    build: (root) => {
      write(root, `${ENG}/starmod.py`, 'def st():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .starmod import *  # noqa: F403\n');
      write(root, `${ENG}/outsiderv5.py`, 'from .starmod import st\n\ndef uv5():\n    return st()\n');
    },
  },
  // ── V6..V9（2026-09-09 收官轮补）：`__all__` 的**四种改写法**。上一轮判据里明写着 `\.extend\s*\(`
  //    ——说明「用方法改 `__all__`」这一支是想到过的，却只写了两个孪生方法里的一个：`__all__ = []` 之后
  //    逐个 `.append("X")` 是 Python 里很常见的写法，名字就是字面量、也不在函数体里，实测 MISS。
  //    同一轮机械清点还打出两条**零覆盖**分支（把 `\.extend\s*\(` 删掉、把 `\+?` 删掉，三条测试照样全绿）——
  //    V6/V7 就是补给它们的样本。四条都额外挂一条族外入边把判据 (b) 关掉，红绿只由 (a) 决定。 ──
  {
    id: 'V6 py `__all__ = []` + `__all__ += ["X"]`（原地扩列表·钉 `\\+?` 那一支，删掉它三条测试照样全绿＝零覆盖）',
    want: 'RED',
    needle: 'plusmod.py',
    build: (root) => {
      write(root, `${ENG}/plusmod.py`, 'def pl():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .plusmod import pl\n__all__ = []\n__all__ += ["pl"]\n');
      write(root, `${ENG}/outsiderv6.py`, 'from .plusmod import pl\n\ndef uv6():\n    return pl()\n');
    },
  },
  {
    id: 'V7 py `__all__.extend(["X"])`（钉 `\\.extend\\s*\\(` 那一支，同样是零覆盖分支）',
    want: 'RED',
    needle: 'extmod.py',
    build: (root) => {
      write(root, `${ENG}/extmod.py`, 'def ex():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .extmod import ex\n__all__ = []\n__all__.extend(["ex"])\n');
      write(root, `${ENG}/outsiderv7.py`, 'from .extmod import ex\n\ndef uv7():\n    return ex()\n');
    },
  },
  {
    id: 'V8 py `__all__.append("X")`（`.extend` 的孪生方法·上一轮实测 MISS）',
    want: 'RED',
    needle: 'appmod.py',
    build: (root) => {
      write(root, `${ENG}/appmod.py`, 'def ap():\n    return 1\n\ndef aq():\n    return 2\n');
      append(root, `${ENG}/agent.py`, 'from .appmod import ap, aq\n__all__ = []\n__all__.append("ap")\n__all__.append("aq")\n');
      write(root, `${ENG}/outsiderv8.py`, 'from .appmod import ap\n\ndef uv8():\n    return ap()\n');
    },
  },
  {
    id: 'V9 py `__all__.insert(0, "X")`（第一个实参是数字·取名字那条正则天然跳过它）',
    want: 'RED',
    needle: 'insmod.py',
    build: (root) => {
      write(root, `${ENG}/insmod.py`, 'def ins():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .insmod import ins\n__all__ = []\n__all__.insert(0, "ins")\n');
      write(root, `${ENG}/outsiderv9.py`, 'from .insmod import ins\n\ndef uv9():\n    return ins()\n');
    },
  },
  // ── V10..V12（2026-09-09 **收官接力轮**补）：`__all__` 判定的三种写法，改前逐条实测 MISS
  //    （跑手 `<scratchpad>/p9end/pyprobe.mjs` 直调 pyDunderAll / directReexports）。
  //    三条都额外挂一条族外入边把判据 (b) 关掉，红绿只由 (a) 决定。 ──
  {
    id: 'V10 py `import os; __all__ = ["X"]`（同一物理行分号接两条语句·判定改成按分号分段试）',
    want: 'RED',
    needle: 'semimod.py',
    build: (root) => {
      write(root, `${ENG}/semimod.py`, 'def se():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .semimod import se\nimport os; __all__ = ["se"]\n');
      write(root, `${ENG}/outsiderv10.py`, 'from .semimod import se\n\ndef uv10():\n    return se()\n');
    },
  },
  {
    id: 'V11 py `(__all__) = ["X"]`（名字被括号包住·判定正则里那对 `\\(?…\\)?`）',
    want: 'RED',
    needle: 'parenmod.py',
    build: (root) => {
      write(root, `${ENG}/parenmod.py`, 'def pa():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .parenmod import pa\n(__all__) = ["pa"]\n');
      write(root, `${ENG}/outsiderv11.py`, 'from .parenmod import pa\n\ndef uv11():\n    return pa()\n');
    },
  },
  {
    id: 'V12 py `__all__[0:0] = ["X"]`（切片赋值往里插·判定正则里 `\\[[^\\]]*\\]\\s*=` 那一支）',
    want: 'RED',
    needle: 'slicemod.py',
    build: (root) => {
      write(root, `${ENG}/slicemod.py`, 'def sl():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .slicemod import sl\n__all__ = []\n__all__[0:0] = ["sl"]\n');
      write(root, `${ENG}/outsiderv12.py`, 'from .slicemod import sl\n\ndef uv12():\n    return sl()\n');
    },
  },
  {
    // 控制组③：`.append` / `.insert` 认的是 **`__all__` 自己**的方法调用，别的列表上的同名方法一概不算。
    // 判定正则要是把 `__all__` 那个锚点写松（比如允许行内任意位置），这条当场假红。
    id: 'C17 py 别的列表上的 `.append("X")` ⇒ 不是 __all__，判据 (a) 必须放行',
    want: 'GREEN',
    build: (root) => {
      write(root, `${ENG}/othermod.py`, 'def om():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .othermod import om\nOTHER = []\nOTHER.append("om")\n\ndef useom():\n    return om()\n');
      write(root, `${ENG}/outsiderc17.py`, 'from .othermod import om\n\ndef uc17():\n    return om()\n');
    },
  },
  {
    // 控制组④：`__all__` 出现在**行首以外**的位置（`if __all__ == [...]`）⇒ 不是一条 `__all__` 赋值语句。
    // 判定正则里 `^\\s*` 那个锚点要是去掉，这条当场假红（变异实测：去掉锚点这条立刻红）。
    id: 'C18 py `if __all__ == [...]` ⇒ 不是 __all__ 赋值语句，判据 (a) 必须放行',
    want: 'GREEN',
    build: (root) => {
      write(root, `${ENG}/cmpmod.py`, 'def cm():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .cmpmod import cm\nif __all__ == ["cm"]:\n    pass\n\ndef usecm():\n    return cm()\n');
      write(root, `${ENG}/outsiderc18.py`, 'from .cmpmod import cm\n\ndef uc18():\n    return cm()\n');
    },
  },
  {
    // 控制组①：`__all__` 里**没有**这个名字 ⇒ 它只是自用的普通依赖，判据 (a) 必须放行。
    // 没有这一条，下一个人会把 ② 那支放宽成「本文件有 __all__ 就算全都再导出」。
    id: 'C15 py 有 `__all__` 但这个名字没列进去 ⇒ 判据 (a) 必须放行',
    want: 'GREEN',
    build: (root) => {
      write(root, `${ENG}/notinall.py`, 'def ni():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .notinall import ni\n__all__ = ["run"]\n\ndef useni():\n    return ni()\n');
      write(root, `${ENG}/outsiderc15.py`, 'from .notinall import ni\n\ndef uc15():\n    return ni()\n');
    },
  },
  {
    // 控制组②：`__all__` 三个字只出现在一段**文档字符串**里（不是真的 `__all__` 赋值语句）⇒ 必须放行。
    // 钉的是 pyDunderAll「先用 pyScanLines 把字符串抹平、再判这一行是不是 __all__ 语句」那一步：
    // 写成三引号里**顶格**的一行 `__all__ = [...]`，直接拿原始行跑正则的话这条当场假红
    // （变异实测：把 `scanned[i].code` 换成原始行，这条立刻红——单行字符串那种写法逼不出来，
    //  因为原始行以 `DOC = ` 起头、正则本来就不命中）。
    id: 'C16 py `__all__` 只出现在文档字符串里 ⇒ 不是真的 __all__，判据 (a) 必须放行',
    want: 'GREEN',
    build: (root) => {
      write(root, `${ENG}/fakeall.py`, 'def fa():\n    return 1\n');
      append(root, `${ENG}/agent.py`, 'from .fakeall import fa\nDOC = """\n__all__ = ["fa"]\n"""\n\ndef usefa():\n    return fa()\n');
      write(root, `${ENG}/outsiderc16.py`, 'from .fakeall import fa\n\ndef uc16():\n    return fa()\n');
    },
  },
  {
    // 判据 (b) 的入边侧：`pyRelTarget` 上一版只拼 `<dotted>.py`，包目录的 `__init__.py` 永远够不着
    // ⇒ 入边恒空 ⇒ 被 `ins.size === 0` 那条**静默跳过**。本仓 engine 下今天就有四个包目录住在成员子目录里。
    id: 'N-Z 把一片拆进 `newpkg/__init__.py`（两成员 import 它·改前 exit 0）',
    want: 'RED',
    needle: '__init__.py',
    build: (root) => {
      write(root, `${ENG}/newpkg/__init__.py`, 'def pkgthing():\n    return 1\n');
      append(root, `${ENG}/agentdraft.py`, 'from .newpkg import pkgthing\n');
      append(root, `${ENG}/agentround.py`, 'from .newpkg import pkgthing\n');
    },
  },
  {
    id: 'N-AA 目录 import 落在 `chat/inner/index.tsx`（改前 exit 0——上一版只认 index.ts）',
    want: 'RED',
    needle: 'index.tsx',
    build: (root) => {
      write(root, `${CHAT}/inner/index.tsx`, 'export function ix() { return 3; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ix } from './inner';\nexport function useIx() { return ix(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { ix } from './inner';\nexport function useIx2() { return ix(); }\n");
    },
  },
  {
    // 与 N-AA **只差一个 x** 的对照：它改判据前就是红的。两条并排放着，谁把 index 那条改回写死
    // `index.ts` 时，红的只会是 N-AA——这就是「这条判据到底认不认后缀」的分辨力。
    id: 'N-AAb 对照：同一形状换成 `chat/inner2/index.ts`（改前就红）',
    want: 'RED',
    needle: 'index.ts',
    build: (root) => {
      write(root, `${CHAT}/inner2/index.ts`, 'export function ix2() { return 3; }\n');
      append(root, `${CHAT}/routes.ts`, "import { ix2 } from './inner2';\nexport function useJ() { return ix2(); }\n");
      append(root, `${CHAT}/misc-routes.ts`, "import { ix2 } from './inner2';\nexport function useJ2() { return ix2(); }\n");
    },
  },
  {
    // 台账 ⑬ 上一版写着「`.d.ts` 走 `.ts` 那条本来就收得到」——只对了**走树**那一半：
    // TS_RESOLVE_EXTS 里没有 `.d.ts`，入边解析不到 ⇒ 照样丢。那句话本轮已改成如实说法。
    id: 'N-AB 拆出件是 `chat/dpart.d.ts`、spec 写 `./dpart`（改前 exit 0）',
    want: 'RED',
    needle: 'dpart.d.ts',
    build: (root) => {
      write(root, `${CHAT}/dpart.d.ts`, 'export declare function dp(): number;\n');
      append(root, `${CHAT}/routes.ts`, "import type { dp } from './dpart';\nexport type DP = typeof dp;\n");
      append(root, `${CHAT}/misc-routes.ts`, "import type { dp } from './dpart';\nexport type DP2 = typeof dp;\n");
    },
  },
  {
    // N-AB 的**另一条候选路**：spec 带 `.js` 后缀（NodeNext 下 TS 源码里就是这么写的），盘上只有 `.d.ts`。
    // resolveModule 的「`.js` ⇒ 试 `.ts`/`.tsx`/`.d.ts`」那一支里，`.d.ts` 那个候选上一轮**零覆盖**
    // （变异实测：把 `base.slice(0, -3) + '.d.ts'` 删掉，三条测试 exit 0 fail 0 全绿）——
    // 行为是对的、可一条语料都没钉着它，下一个人「简化」时没有一道闸会响。这条就是那道闸。
    id: "N-AB2 拆出件是 `chat/dpartjs.d.ts`、spec 写 `./dpartjs.js`（钉 `.js` ⇒ `.d.ts` 那个候选）",
    want: 'RED',
    needle: 'dpartjs.d.ts',
    build: (root) => {
      write(root, `${CHAT}/dpartjs.d.ts`, 'export declare function dpj(): number;\n');
      append(root, `${CHAT}/routes.ts`, "import type { dpj } from './dpartjs.js';\nexport type DPJ = typeof dpj;\n");
      append(root, `${CHAT}/misc-routes.ts`, "import type { dpj } from './dpartjs.js';\nexport type DPJ2 = typeof dpj;\n");
    },
  },
  {
    // WALK_EXTS 上一轮补了 `.cjs`/`.mjs`/`.jsx`，可 `tsStatements` 一个字都不解析 `require`——
    // 而 `.cjs` 里唯一自然的引用写法就是它，入边照样丢（补了后缀没补解析＝只修了一半）。
    // 词法层自查打出来的：tsTokens 的头注写着「`${}` 里的表达式会被当普通词继续切」——实测是假的，
    // 那一段被 depth 整个跳过、一个词都不吐（`const p = \`${import('./x.js')}\`` 只切出四个词）。
    // 于是模板串里的动态 import 整条入边看不见（往绿错、真放行）。改前 exit 0。
    id: 'N-AD 入边藏在模板串的 `${import(…)}` 里（改前 exit 0——`${}` 那一段一个词都不吐）',
    want: 'RED',
    needle: 'tmplpart.ts',
    build: (root) => {
      write(root, `${CHAT}/tmplpart.ts`, 'export function tp() { return 11; }\n');
      append(root, `${CHAT}/routes.ts`, 'export const tpa = async () => `${(await import(\'./tmplpart.js\')).tp()}`;\n');
      append(root, `${CHAT}/misc-routes.ts`, 'export const tpb = async () => `${(await import(\'./tmplpart.js\')).tp()}`;\n');
    },
  },
  {
    id: 'N-AC 成员 `legacy.cjs` 用 `require(\'./reqpart.cjs\')` 引拆出件（改前：闸只报得出 legacy.cjs）',
    want: 'RED',
    needle: 'reqpart.cjs',
    mutate: (f) => { (f.find((x) => x.id === 'chatFamily') as Fam).base.push(`${CHAT}/legacy.cjs`); },
    build: (root) => {
      write(root, `${CHAT}/reqpart.cjs`, 'module.exports.rq = function () { return 4; };\n');
      write(root, `${CHAT}/legacy.cjs`, "const { rq } = require('./reqpart.cjs');\nmodule.exports.lg = rq;\n");
      append(root, `${CHAT}/routes.ts`, "import { lg } from './legacy.cjs';\nexport function useL() { return lg(); }\n");
    },
  },
];

for (const s of CORPUS) {
  test(`反例语料 · ${s.id}`, () => {
    const fx = mkFixture({ baseline: s.baseline, mutate: s.mutate });
    try {
      if (s.build) s.build(fx.root);
      const { code, r } = runGate(fx.root, fx.famFile);
      if (s.want === 'GREEN') {
        assert.deepEqual(r.violations, [], `这条写法必须放行，实得：${JSON.stringify(r.violations)}`);
        assert.strictEqual(code, 0);
      } else {
        assert.ok(hits(r, s.needle as string).length >= 1, `报文里应点到「${s.needle}」，实得：${JSON.stringify(r.violations)}`);
        assert.strictEqual(code, 1, '有违例必须非 0 退出');
      }
    } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
  });
}

test('反例语料 · 还原后回绿（证明红是注入引起的，不是夹具自带毛病）', () => {
  const { root, famFile } = mkFixture();
  try {
    // 夹具的原始内容写死在这里、不读回来再比：读盘会被文本闸量具计成「源码文本断言」，
    // 而这条测的是行为链（注入 → 红 → 还原 → 绿）。
    const ROUTES0 = "import { misc } from './misc-routes.js';\nexport function boot() { return misc(); }\n";
    write(root, `${CHAT}/shared-part.ts`, 'export function sharedThing() { return 7; }\n');
    append(root, `${CHAT}/routes.ts`, "import { sharedThing } from './shared-part.js';\nexport function useA() { return sharedThing(); }\n");
    append(root, `${CHAT}/misc-routes.ts`, "import { sharedThing } from './shared-part.js';\nexport function useB() { return sharedThing(); }\n");
    assert.strictEqual(runGate(root, famFile).code, 1, '注入后必须红');
    fs.writeFileSync(path.join(root, CHAT, 'routes.ts'), ROUTES0);
    fs.writeFileSync(path.join(root, CHAT, 'misc-routes.ts'), 'export function misc() { return 1; }\n');
    fs.rmSync(path.join(root, CHAT, 'shared-part.ts'));
    const back = runGate(root, famFile);
    assert.deepEqual(back.r.violations, [], '还原后必须回绿');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ── 语料以外的判据（台账形态、开关、参数约束）──────────────────────────────────
test('死路径：清单里登记的文件被删（改名后忘了改清单）当场红', () => {
  const { root, famFile } = mkFixture();
  try {
    fs.rmSync(path.join(root, ENG, 'agentround.py'));
    const { code, r } = runGate(root, famFile);
    // 断的是「不在盘上」这句本身，不是「报文里出现过 agentround.py」——后者分辨不出来：
    // 判据 ①「有实质内容」那条读不到文件时也返回 false，会改报「是空文件」，同样点名 agentround.py
    // （变异测试实测：关掉「必须在盘上」那一支，只看文件名的话这条照红）。
    assert.ok(hits(r, '不在盘上').length >= 1, `死路径必须报「不在盘上」，实得：${JSON.stringify(r.violations)}`);
    assert.ok(hits(r, 'agentround.py').length >= 1, '死路径必须点名');
    assert.strictEqual(code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Y1（2026-09-08 第五轮返工·提前放行台账第 ① 条）：台账**在盘上、JSON 却坏了**必须单独判红点名。
// 上一版这条走的是 readBaseline 的 catch ⇒ null ⇒ 与「台账文件不在」共用一条路，报文说的是
// 「台账里却没有这一族」——把「台账坏了」指成「台账少一条」，下一个人照着报文去加条目，加完还是红。
test('台账坏了（在盘上但 JSON 解析不出来）当场红，且报文点到「解析不出来」而不是「没有这一族」', () => {
  const fx = mkFixture();
  try {
    // 干净夹具本来是绿的；把台账写成坏 JSON（不是删掉），只改这一处。
    assert.strictEqual(runGate(fx.root, fx.famFile).code, 0, '干净夹具本来该绿');
    fs.writeFileSync(path.join(fx.root, 'scripts', 'source-families-baseline.json'), '{ "autoMerged": { 坏了');
    const { code, r } = runGate(fx.root, fx.famFile);
    assert.strictEqual(code, 1, '台账坏了必须非 0 退出');
    assert.ok(hits(r, '解析不出来').length >= 1, `报文里应点到「解析不出来」，实得：${JSON.stringify(r.violations)}`);
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// Y2/Y3/Y4（2026-09-08 第五轮返工·第 5 棒）：**JSON 合法、结构不对**的台账。
// 上一轮只修了「解析不出来」那一半，「合法但结构不对」仍走 `base.autoMerged || {}` 的静默退化——
// 而且不只是报文难看：Y3 那种（某一族的值不是数组、那一族今天恰好没有自动并入的成员）
// 改判据前**整趟绿、退出码 0**（实测），台账等于给自己发了张免死金牌。
test('台账结构不对（JSON 合法但形状坏了）当场红，且逐条点名坏在哪', () => {
  const bad: Array<[string, unknown, string]> = [
    ['两本账写成字符串', { autoMerged: 'oops', soleInEdge: 'oops' }, '结构不对'],
    ['顶层是数组', [1, 2, 3], '顶层不是一个对象'],
    // 这一条是**改前全绿**的那种：chatFamily 今天没有自动并入的成员 ⇒ `Array.isArray` 判假 ⇒
    // `was === null` ⇒ 上一版一个字都不报。
    ['某一族的值不是数组', {
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: 42, panel: [] },
      soleInEdge: { agent: [], chatFamily: [], panel: [] },
    }, '不是数组'],
  ];
  for (const [id, content, needle] of bad) {
    const fx = mkFixture();
    try {
      assert.strictEqual(runGate(fx.root, fx.famFile).code, 0, `前提：${id} 之前的干净夹具本来该绿`);
      write(fx.root, 'scripts/source-families-baseline.json', JSON.stringify(content));
      const { code, r } = runGate(fx.root, fx.famFile);
      assert.ok(hits(r, needle).length >= 1, `${id}：报文里应点到「${needle}」，实得：${JSON.stringify(r.violations)}`);
      assert.strictEqual(code, 1, `${id}：结构坏掉的台账必须非 0 退出`);
    } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
  }
});

test('台账虚记：登记了盘上没有的文件 / 理由不够格，都当场红（免死金牌不许发）', () => {
  const { root, famFile } = mkFixture();
  try {
    write(root, 'scripts/source-families-baseline.json', JSON.stringify({
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] },
      soleInEdge: { agent: [{ file: `${ENG}/nosuchfile.py`, why: '这条理由长度够但文件根本不在盘上' }, { file: `${ENG}/agentround.py`, why: '' }], chatFamily: [] },
    }));
    const { code, r } = runGate(root, famFile);
    assert.ok(hits(r, 'nosuchfile.py').length >= 1, '虚记的文件必须点名');
    assert.ok(hits(r, '空着').length >= 1, '不写理由的挂账必须红');
    assert.strictEqual(code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('台账 why 太短也不认（「编的」「同上」这种糊弄不过去）', () => {
  const { root, famFile } = mkFixture();
  try {
    write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
    append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    write(root, 'scripts/source-families-baseline.json', JSON.stringify({
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [] },
      soleInEdge: { agent: [{ file: `${ENG}/helperonly.py`, why: '共享件' }], chatFamily: [] },
    }));
    const { code, r } = runGate(root, famFile);
    assert.ok(hits(r, '有效字').length >= 1, `太短的理由必须红，实得：${JSON.stringify(r.violations)}`);
    assert.strictEqual(code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('drop 自动萎缩：判据已经发现不了的例外，报「已冗余，删掉」', () => {
  const { root } = mkFixture();
  try {
    const families: Fam[] = [{
      id: 'agent',
      root: `${ENG}/agent.py`,
      base: [`${ENG}/agent.py`, `${ENG}/agentdraft.py`, `${ENG}/agentround.py`],
      extra: [],
      drop: [{ file: `${ENG}/agentround.py`, why: '当年再导出闭包发现过它，如今判据已经不报了' }],
    }];
    const famFile = path.join(root, 'fixture-families-drop.json');
    fs.writeFileSync(famFile, JSON.stringify(families));
    const { code, r } = runGate(root, famFile);
    assert.ok(hits(r, '已冗余').length >= 1, `过时的例外必须被要求删掉，实得：${JSON.stringify(r.violations)}`);
    assert.strictEqual(code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('extra 必须写够格的理由：why 空着当场红（增补项不写理由＝下一个人不知道能不能删）', () => {
  const { root } = mkFixture();
  try {
    write(root, `${ENG}/sidecar.py`, 'X = 1\n');
    const families: Fam[] = [{
      id: 'agent',
      root: `${ENG}/agent.py`,
      base: [`${ENG}/agent.py`, `${ENG}/agentdraft.py`, `${ENG}/agentround.py`],
      extra: [{ file: `${ENG}/sidecar.py`, why: '   ' }],
      drop: [],
    }];
    const famFile = path.join(root, 'fixture-families-extra.json');
    fs.writeFileSync(famFile, JSON.stringify(families));
    const { code, r } = runGate(root, famFile);
    assert.ok(hits(r, '空着').length >= 1, `不写理由的 extra 必须红，实得：${JSON.stringify(r.violations)}`);
    assert.strictEqual(code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('验收开关不许留在环境里：OWLAGENT_FAMILY_BASE_ONLY=1 当场红', () => {
  const { root, famFile } = mkFixture();
  try {
    const { code, r } = runGate(root, famFile, { OWLAGENT_FAMILY_BASE_ONLY: '1' });
    assert.ok(hits(r, 'OWLAGENT_FAMILY_BASE_ONLY').length >= 1, '喂绿检查的开关留在环境里＝把自动发现整件事悄悄关掉');
    assert.strictEqual(code, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('替身登记册只能配 --root 用：单给 --families 直接拒绝（防拿空登记册把闸变空转）', () => {
  const { root, famFile } = mkFixture();
  try {
    const p = spawnSync(process.execPath, [GATE, '--families', famFile, '--json'], { encoding: 'utf8' });
    assert.strictEqual(p.status, 2, '缺 --root 必须拒绝而不是照跑');
    assert.ok((p.stderr || '').includes('--families'), '要说清为什么拒绝');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('--write 给新条目留空 why（不替人编理由）：写完立刻再判，必须红在那条空 why 上', () => {
  const { root, famFile } = mkFixture();
  try {
    write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
    append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    // 再造一份**新自动并入**的成员（族长以 noqa 再导出）：台账的另一半（autoMerged）也要被 --write
    // 挂上、且留空 why。只有 soleInEdge 那一份的话，autoMerged 里的老条目 why 会被原样带过来，
    // 这条断言就分辨不出「autoMerged 到底要不要写理由」（变异测试实测：那样关掉这一支照样绿）。
    write(root, `${ENG}/newlymerged.py`, 'NM = 1\n');
    append(root, `${ENG}/agent.py`, 'from .newlymerged import NM  # noqa: F401\n');
    const w = spawnSync(process.execPath, [GATE, '--root', root, '--families', famFile, '--write'],
      { encoding: 'utf8', env: { ...process.env, OWLAGENT_FAMILY_BASE_ONLY: '' } });
    assert.strictEqual(w.status, 0, `--write 本身应成功，实得 stderr=${(w.stderr || '').slice(0, 200)}`);
    // 不读回那份 JSON 比字段（读盘会被文本闸量具计成「源码文本断言」）——直接再跑一趟闸。
    // 它红、且同时红在「helperonly.py」与「空着」上，就一并证明了两件事：--write 确实把这条挂进了台账，
    // 且它给的 why 是空的（若填的是占位串，红的会是「还是占位串」那句而不是「空着」）。比读字段更端到端。
    const { code, r } = runGate(root, famFile);
    assert.strictEqual(code, 1, '「红 → 跑 --write → 绿」这条零思考通路必须堵死');
    assert.ok(hits(r, 'helperonly.py').length >= 1, `--write 应把新候选挂进台账，实得：${JSON.stringify(r.violations)}`);
    assert.ok(hits(r, '空着').length >= 1, `应红在空 why 上，实得：${JSON.stringify(r.violations)}`);
    // autoMerged 那一半也要红（2026-09-08 返工·必修 2）：首版这本账是整本原样重写、不要 why，
    // `--write` 一跑就绿——而它才是真把文件塞进合并读的那一半。
    assert.ok(hits(r, 'autoMerged').length >= 1, `--write 也不许替 autoMerged 编理由，实得：${JSON.stringify(r.violations)}`);
    // `--write` 还得**当场把这几条报出来**（不是写完不吭声）：那句提示由 buildBaseline 里
    // `if (whyProblem(why)) needWhy.push(…)` 攒出来，2026-09-08 第四轮变异实测把那条 if 关掉照样全绿
    // （闸照红，但人得跑第二趟才知道红在哪）。这条断言就是它今天唯一的守卫。
    // 两本账各点各的名：只断言「有这句提示」的话，把 soleInEdge 那一支关掉、光剩 autoMerged 那一支，
    // 提示照样打得出来（第四轮变异实测就是这样绿的）。所以两边都要在提示里点到名。
    for (const half of ['why 还空着', 'soleInEdge /', 'autoMerged /']) {
      assert.ok((w.stdout || '').includes(half),
        `--write 要当场逐条点名哪几条的 why 空着（缺「${half}」），实得 stdout=${(w.stdout || '').slice(0, 300)}`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('buildBaseline 不给旧台账（prev=null）也得跑得出来，且新条目一律带 why 键', async () => {
  const { root, families } = mkFixture();
  try {
    // 先造一份「只有本族在用的隔壁模块」，不然这本新台账是空的、断言无从谈起。
    write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
    append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    const g = await import('../../../../scripts/source-families-gate.mjs');
    // prev=null 是「台账还没立」的那一趟（首次 --write）。两处 `(prev && prev.X) || {}` 的 `|| {}`
    // 就是给它兜的——去掉任一处，这一行当场抛 TypeError（2026-09-08 第四轮变异实测：不写这条它俩零覆盖）。
    const b = g.buildBaseline(root, null, families) as { soleInEdge: Record<string, Array<{ file: string; why?: string }>> };
    const entries = Object.values(b.soleInEdge).flat();
    assert.ok(entries.length >= 1, `夹具里本来就该量出至少一条同族入边候选，实得 ${JSON.stringify(b.soleInEdge)}`);
    // 新条目的 why 必须是**存在的空串**，不是「没这个键」：少了这个键，台账的形状就跟人手写的那本对不上
    // （`old.get(f) || EMPTY_WHY` 那个兜底一旦去掉，写出来的就是 why:undefined ⇒ JSON 里整个键都没了）。
    for (const e of entries) {
      assert.ok(Object.prototype.hasOwnProperty.call(e, 'why'), `新条目必须带 why 键：${JSON.stringify(e)}`);
      assert.strictEqual(e.why, '', `新条目的 why 必须留空让人来填：${JSON.stringify(e)}`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ── 2026-09-08 第四轮返工补的四条：都是变异测试打出来「关掉照样全绿」的零覆盖分支 ──────────
test('--write 不许抹掉老条目的 why（台账里人写的理由，一趟 --write 不能清空）', () => {
  const { root, famFile } = mkFixture();
  try {
    // 造一本「理由都写好了」的台账：autoMerged 一条（真把文件塞进合并读的那本）、soleInEdge 两条
    // ——一条是今天还量得到的候选、一条是**已经量不到的老条目**（stale）。
    write(root, `${ENG}/helperonly.py`, 'def only():\n    return 5\n');
    append(root, `${ENG}/agent.py`, 'from .helperonly import only\n');
    const SOLE_WHY = '夹具用的理由：这份今天只有本族在用，2026-09-08 过目后决定只挂账不并（并进来会放大正向闸判定面）。';
    const STALE_WHY = '夹具用的理由：这条是当年量到过、判据收紧后已经量不到的老条目，留着不害人。';
    write(root, 'scripts/source-families-baseline.json', JSON.stringify({
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [], panel: [] },
      soleInEdge: {
        agent: [{ file: `${ENG}/helperonly.py`, why: SOLE_WHY }, { file: `${ENG}/agentround.py`, why: STALE_WHY }],
        chatFamily: [], panel: [],
      },
    }));
    assert.strictEqual(runGate(root, famFile).code, 0, '前提：理由写全的台账本来就该绿');
    const w = spawnSync(process.execPath, [GATE, '--root', root, '--families', famFile, '--write'],
      { encoding: 'utf8', env: { ...process.env, OWLAGENT_FAMILY_BASE_ONLY: '' } });
    assert.strictEqual(w.status, 0, `--write 本身应成功，实得 stderr=${(w.stderr || '').slice(0, 200)}`);
    // 写完立刻再判：必须还是绿。两种坏法各自会在这里当场红——
    //   · 老条目的 why 被抹空（buildBaseline 的 carry 挂了）⇒ 红在「空着」上；
    //   · `__stale` 那个派生键被原样写进台账 ⇒ 红在「有个没登记过的族「agent__stale」」上。
    const after = runGate(root, famFile);
    assert.deepEqual(after.r.violations, [],
      '--write 之后老条目的理由必须原样还在、派生的 __stale 键不许落进台账');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('台账只减不增：不再命中的老条目报成 __stale（只提示可删，不判红）', () => {
  const { root, famFile } = mkFixture();
  try {
    write(root, 'scripts/source-families-baseline.json', JSON.stringify({
      autoMerged: { agent: auto([`${ENG}/prompt.py`]), chatFamily: [], panel: [] },
      // agentround.py 是 base 成员，永远不会是「同族入边候选」⇒ 这条一定是 stale
      soleInEdge: { agent: [{ file: `${ENG}/agentround.py`, why: '夹具用的理由：当年量到过，判据改动后已经量不到了，留着提示可删。' }], chatFamily: [], panel: [] },
    }));
    const { code, r } = runGate(root, famFile);
    assert.strictEqual(code, 0, '台账只减不增：老条目不再命中**不判红**');
    assert.deepEqual((r.soleInEdge as Record<string, string[]>)['agent__stale'], [`${ENG}/agentround.py`],
      '不再命中的老条目要被报成 __stale，好让人知道这条可以删了');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hasSubstance：读不到的文件算「没实质内容」（防 TOCTOU 的那条 catch）', async () => {
  const { root } = mkFixture();
  try {
    const g = await import('../../../../scripts/source-families-gate.mjs');
    assert.strictEqual(g.hasSubstance(root, `${ENG}/agent.py`), true, '正常文件必须算有内容');
    assert.strictEqual(g.hasSubstance(root, `${ENG}/nosuchfile.py`), false, '读不到就得算没内容——catch 里返回 true 等于把空壳放行');
    assert.strictEqual(g.hasSubstance(root, ENG), false, '目录也读不成文本，同样算没内容');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('闸·真仓库：当前仓库通过（17 族全判过，一族都没被跳过）', () => {
  const p = spawnSync(process.execPath, [GATE, '--json'],
    { encoding: 'utf8', cwd: repoRoot, env: { ...process.env, OWLAGENT_FAMILY_BASE_ONLY: '' } });
  const r = JSON.parse((p.stdout || '{}').trim()) as GateResult;
  assert.deepEqual(r.violations, [], '本仓的合并读家族出问题了');
  assert.strictEqual(p.status, 0);
  assert.deepEqual(r.skipped, [], '真仓库里每一族的族长都该在盘上；有跳过就说明有族长被改名/搬走了');
  assert.ok(r.families >= 17, `登记册至少 17 族（今天 ${r.families}）`);
});

test('合并读顺序：自动发现的新成员一律追加在末尾，绝不插进已有前缀', async () => {
  // 为什么这条比「断集合」强：全仓 400+ 处 `[\s\S]{0,N}` 跨行窗口正则的命中范围只跟合并读的**前缀**有关，
  // 把 found 从 push 改成 unshift（＝违反 _source-families.mjs 自己声明的硬要求）时集合一字不差，
  // 门禁也照绿——首版没有任何一条断言分辨得出来。这里断的是**逐项顺序**。
  const m = await import('../_source-families.mjs');
  for (const id of ['agent', 'engineTools', 'chatFamily', 'wechatGateway', 'skillsStore']) {
    const fam = m.familyById(id);
    assert.ok(fam, `登记册里应有族「${id}」`);
    const files = m.familyFiles(id, { baseOnly: false });
    assert.ok(files.length > fam.base.length,
      `${id} 今天应至少有一份 extra 或自动并入的成员，否则这条顺序断言测不到东西（实得 ${files.length} vs base ${fam.base.length}）`);
    for (let i = 0; i < fam.base.length; i++) {
      assert.strictEqual(files[i], fam.base[i],
        `${id} 合并读的第 ${i} 项变了：base 必须原样原序打头（自动发现的成员只许追加在末尾）`);
    }
  }
});

test('闸·真仓库：两份从族长身上拆出来的文件确实被量到了（first-response / plan-closure）', async () => {
  // 返工书点名的两个真实例：文件头自己写着「从 chat/routes.ts 拆出」，首版的闸里既没并进合并读、
  // 也不在台账那 41 条里（实测 JSON.stringify(闸输出).includes('first-response') === false）。
  // 判据 (b) 改成「每条入边都是本族成员」之后它们仍够不着（入边跨了 chatFamily / chatJobs 两族），
  // 所以走的是**并入**这条路：登记在 extra 里、各带一条 why。这里断的就是「真的在合并读清单里」。
  const m = await import('../_source-families.mjs'); // 类型由 _source-families.d.mts 给，不用 as unknown as 强转
  const chat = m.familyFiles('chatFamily', { baseOnly: false });
  const jobs = m.familyFiles('chatJobs', { baseOnly: false });
  assert.ok(chat.includes('apps/backend/src/chat/first-response.ts'), 'first-response.ts 必须在 chatFamily 的合并读清单里');
  assert.ok(jobs.includes('apps/backend/src/chat/plan-closure.ts'), 'plan-closure.ts 必须在 chatJobs 的合并读清单里');
  for (const [id, f] of [['chatFamily', 'first-response.ts'], ['chatJobs', 'plan-closure.ts']] as const) {
    const e = (m.familyById(id)?.extra || []).find((x) => x.file.endsWith(f));
    assert.ok(e && e.why.length > 40, `${id} 里 ${f} 的 why 必须写清「为什么两条判据都够不着」`);
  }
});

test('读不出来就不许往下传：pyScanLines 收到非字符串时报得像话，别抛 undefined.split', async () => {
  // 2026-09-08 那 70 条红的正文是 `TypeError: Cannot read properties of undefined (reading 'split')`
  //   ——读起来像分词器自己有 bug，会把下一个人引去查分词器。真话是「上游把读不出来当成了有效文本」。
  //   根因至今没能复现（见 docs/known-gaps.md 第 2 条：OOM 猜想与「变异残留」猜想都已实测证伪），
  //   所以这条钉的不是根因，是**它再犯时说的话**：报文必须自己指对方向。
  const m = await import('../_source-families.mjs');
  // 造「类型上是 string、运行期根本不是」的值——这正是上游漏下来的那种东西。
  //   走 JSON.parse（返回 any，赋给 string[] 不留抑制点）＋ 下标越界取 undefined，
  //   全程不用 `as unknown as`、不用 `as any`：那两样是只许降的棘轮，不该为了写测试去开口子。
  const bads: string[] = JSON.parse('[null, 123, {}, ["x = 1"]]');
  bads.push(bads[99]); // 越界＝undefined，而 2026-09-08 崩的正是 undefined
  for (const bad of bads) {
    assert.throws(() => m.pyScanLines(bad), (e: unknown) => {
      assert.ok(e instanceof TypeError, `收到 ${String(bad)} 时应抛 TypeError，实得 ${Object.prototype.toString.call(e)}`);
      const msg = (e as Error).message;
      assert.match(msg, /pyScanLines/, '报文必须点名是谁收到的');
      assert.match(msg, /不是字符串/, '报文必须说清「收到的不是字符串」这件事本身');
      assert.match(msg, /上游/, '报文必须把矛头指向调用方，而不是让人去查分词器');
      return true;
    }, `pyScanLines(${String(bad)}) 必须抛，且抛得说人话`);
  }
  // 反面：正常字符串照走不误（守卫别把活路也堵了）
  assert.strictEqual((m.pyScanLines('x = 1  # hi') as Array<unknown>).length, 1, '正常字符串必须照常分词');
});

test('读不出来就不许往下传：readFileSync 真返回 undefined 时也到不了分词器', async () => {
  // 守卫原先写的是 `txt === null`，而 readOr 名义上只返回 string|null——2026-09-08 那 70 条崩溃
  //   （`undefined.split`）说明这个假设在某种情形下不成立，只是至今没能复现是哪种情形。
  //   所以这里**不去猜情形，直接把那个情形造出来**：让 readFileSync 真的返回一次 undefined，
  //   看 directReexports 是崩、还是老老实实当「读不出来」。
  //   （造不出来就只能断源码里有没有 `== null` 那两个字符——而「源码里有那串字」证明不了那串字为真。）
  const m = await import('../_source-families.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-fam-guard-'));
  const rel = 'engine/owlagent_engine/ghost.py';
  fs.mkdirSync(path.join(dir, 'engine', 'owlagent_engine'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine', 'owlagent_engine', 'ghost.py'), 'from .x import y  # noqa: F401\n');

  const real = fs.readFileSync;
  let hit = 0;
  // 用 Object.defineProperty 换掉那一个方法：它的签名本来就收任意值，不用对 fs 做强转
  //   （强转会在「测试目录类型抑制点只许降」那道棘轮上留个口子，不值当）。
  //   窗口开得极小、finally 必还原：这一支之外的任何读都走原函数。
  const swap = (fn: unknown): void => {
    Object.defineProperty(fs, 'readFileSync', { value: fn, configurable: true, writable: true });
  };
  swap((p: unknown, ...rest: unknown[]) => {
    if (typeof p === 'string' && p.endsWith('ghost.py')) { hit += 1; return undefined; }
    return Reflect.apply(real, fs, [p, ...rest]);
  });
  try {
    assert.deepEqual(m.directReexports(dir, rel), [],
      'readFileSync 返回 undefined 时必须当「没有再导出面」——而不是把 undefined 传给分词器崩成 undefined.split');
  } finally {
    swap(real);
  }
  assert.strictEqual(hit, 1, '这条得真的走到那次被改写的读，否则它什么都没验到');

  // 反面两条：文件不在 / 路径是目录，同样当「读不出来」，绝不把异常漏成崩溃
  assert.deepEqual(m.directReexports(dir, 'engine/owlagent_engine/nothing_here.py'), []);
  fs.mkdirSync(path.join(dir, 'engine', 'owlagent_engine', 'a_directory.py'));
  assert.deepEqual(m.directReexports(dir, 'engine/owlagent_engine/a_directory.py'), []);
});

test('家族闸 #2 断案器：readOr 的不可能路径再被踩时，现场三件证据进 readAnomalies 且报错点名', async () => {
  const m = await import('../_source-families.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-fam-anomaly-'));
  const rel = 'engine/owlagent_engine/ghost2.py';
  fs.mkdirSync(path.join(dir, 'engine', 'owlagent_engine'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine', 'owlagent_engine', 'ghost2.py'), 'from .x import y  # noqa: F401\n');

  const before = m.readAnomalies.length;
  const real = fs.readFileSync;
  const swap = (fn: unknown): void => {
    Object.defineProperty(fs, 'readFileSync', { value: fn, configurable: true, writable: true });
  };
  swap((p: unknown, ...rest: unknown[]) => {
    if (typeof p === 'string' && p.endsWith('ghost2.py')) return undefined;
    return Reflect.apply(real, fs, [p, ...rest]);
  });
  try {
    assert.deepEqual(m.directReexports(dir, rel), [], '非常值照旧归到「读不出来」（往红错）');
  } finally {
    swap(real);
  }

  // ① 现场必须记上：读的是谁、收到的是什么、那一刻 fs 是不是被补丁换着（补丁窗口内当然是被换着）
  const fresh = m.readAnomalies.slice(before);
  assert.equal(fresh.length, 1, '那次「不可能路径」必须留下一条现场');
  assert.equal(fresh[0].rel, rel, '现场点名读的是哪份文件');
  assert.equal(fresh[0].got, '[object Undefined]', '现场说清实际收到的是什么');
  assert.equal(fresh[0].fsPatched, true, '那一刻 fs.readFileSync 是被补丁换过的——这条证据正是「undefined.split」最像的来路');

  // ② pyScanLines 再收到非字符串时，报错里要把 readOr 现场倒出来（不再让下一个人猜）
  let msg = '';
  try { m.pyScanLines(undefined as never); } catch (e) { msg = (e as Error).message; }
  assert.ok(msg.includes('不是字符串'), '报错先点名收到的不是字符串');
  assert.ok(msg.includes('ghost2.py'), '报错要带上 readOr 现场里的文件名：' + msg.slice(0, 200));
  fs.rmSync(dir, { recursive: true, force: true });
});
