// P9（2026-09-07 首建 · 2026-09-08 返工）· 「合并读家族」的唯一真源：这一族由哪些文件组成、**是按什么事实算出来的**。
//
// 病根（有疤为证）：regression-helpers.ts 里 17 个 read*Src() 各自手抄一份文件清单。拆分时必须有人
// 记得回来扩，忘了就两种坏法：
//   · 正向闸 assert.ok(src.includes(X)) —— X 随拆分搬到新文件里了，闸当场**假红**
//     （regression-media.test.ts 里那条 `(../)+utils/timeline` 的失败说明就是这么被放宽出来的）；
//   · 负向闸 assert.doesNotMatch(src, /X/) —— 谁把 X 写进那个没被读到的新文件，闸照绿＝**假绿**。
//     实测：agentusage.py（T146 从 agent.py 拆出）今天不在 readAgentSrc 的清单里，而 regression-misc
//     有两条负向闸盯着 agent 不许出现 `_SPILL_PATH` / `json.dumps(payload).encode("utf-8")`。
//
// 所以这份登记册记的不是「这一族有哪几个文件」，而是「这一族怎么发现」。两条判据，都**只看代码图上的事实**，
// 一个字都不看文件名：
//
//   (a) **再导出闭包**（自动并入合并读）
//       事实含义：族长的对外访问面**经这个文件流出**（`agent.build_system_prompt` 实体在 prompt.py 里），
//       所以钉族长的闸必然看不见它。**求传递闭包**：mediaassets.py 是被 mediatools.py 再导出、
//       tools.py 再导出 mediatools 的**二级**成员，只看一层就会把它丢掉（它今天被 95 处
//       readEngineToolsSrc() 的门禁盯着）。
//   (b) **同族入边**（只报不并·台账见 scripts/source-families-baseline.json）
//       事实含义：这个模块住在某个已声明成员**所在目录或它的子目录**里，且**全树上 import 它的每一条边
//       都来自本族成员**——通常就是从族长身上拆下来的那一片。
//       为什么只报不并：并进来会让正向闸 `assert.ok(src.includes(X))` 的判定面变大，
//       本来该红的可能变绿——那是**放松门禁**（铁律 0）。所以这一层交人过目。
//
// **这两条判据都不看文件名前缀**。曾经想过的写法是 `/^agent.*\.py$/` 这种 glob——今天恰好对得上，
// 可下一次拆分只要不沿用前缀（比如把回合预算拆成 turnbudget.py）就当场漏，而「拆分时漏读」正是这份
// 登记册要治的病。用名字去治名字病等于原地打转。文件名只配出现在报错文案的提示里。
//
// ── 2026-09-08 返工改了三处判据形状（每一处都有反例语料实测，见 unit/source-families.test.ts）──
//   1. **不再用正则读源码，改词法扫描**（本文件下半段的 tsTokens / pyStatements）。
//      正则版实测被两类普通写法穿过去：
//        · 注释与字符串里的假 import——`(?:^|[\n;])\s*(?:import|export)\s[\s\S]{0,600}?from` 那条跨行窗口
//          会从一句真 `export function boot(){…}` 一路吃到下面注释行里的 `from './ghost.js'`，
//          于是给 ghost.ts 记了一条**根本不存在的入边**（夹具 C6 实测：改判据前退出码 1＝假红；
//          而反过来，一条假入边落在非成员身上就会让判据 (b) 当场闭嘴＝假绿）；
//        · TS 的**两句式再导出**（`import { X } from './m.js'` 一行、`export { X };` 另一行）。
//      词法扫描先把注释/字符串/模板/正则字面量切成词，再按语句读 import / export，两类都不再发生。
//      为什么不 `import ts from 'typescript'`：本文件被 regression-helpers.ts 在**加载时**引，
//      后端每个测试进程都要付一次代价——本机实测 `import('typescript')` 单次 245ms，乘以进程数不划算。
//      词法这一层够用，也是返工书允许的（「能过 AST/词法的不要过正则」）。
//   2. **判据 (b) 按自述来**：原实现写的是 `ins.size !== 1 → continue`（入边**恰好一条**），
//      自述却是「只有本族成员 import 它」。同族两个成员同时 import 一份拆出件时实现全盲——
//      夹具 S1/S1b/S1py 实测改前退出码 0。现在改成「入边非空且**每一条都是本族成员**」。
//      覆盖面只增不减（`size===1 且是成员` 是新判据的子集）：真仓库候选 41 → 55。
//   3. **Python 的 noqa 按语句读、按码表判**：`# noqa: E501,F401`（F401 不在第一位）、
//      `)  # noqa: F401`（落在收尾括号行）、`# noqa`（裸写，flake8 语义＝禁用全部码）三种
//      改前都不认（夹具 S4-1/2/3 实测退出码 0）。
//
// ── 2026-09-08 第三轮返工又改了两处（每处都先有反例语料、后改实现）────────────────────
//   4. **export 语句解析补两种邻居形态**（语料 N-A / N-B，改前逐条实测 exit 0）：
//      · `export { a as b }` 取的是**冒号左边**的 a（本地绑定名）。首版写 `lastId = pendingAs ? null : x.v`，
//        于是「导出侧改名」整条被丢成 null——它正是语料 S4-7（`import { inner as outer }; export { outer }`）
//        的镜像，同一件事换个方向写就穿过去了；
//      · `export default <本地名>;` 并进 localExports（首版整条不进 `*`/`{` 那个分支）。
//   5. **判据 (b) 的候选范围从「成员所在目录」放宽到「及其子目录」**（递归 walk）。
//      「顺手新建个子目录再把一片拆进去」是最常见的拆法之一，首版对它全盲（语料 N-C 实测 exit 0）。
//      放宽后真仓库多出 1 份候选（engine/owlagent_engine/rpa/store.py），已按老规矩挂账写明理由，
//      **没有**自动并入。
//
// ── 2026-09-08 第四轮返工又补了判据 (a) 的三种形态 + 修了一处假阴 ─────────────────────
//   6. **`export const/let/var pub = <import 进来的名字>;` 算再导出**（语料 N-F/N-Q/N-R）。复核在真建的
//      临时仓库上逐形态跑 directReexports，这一种 MISS——而本轮夹具自己在 N-A 的 misc-routes 里就写着
//      `export const r2 = inner2;`。与 `export { X }` 同口径：只把右边那个名字记进 localExports，
//      是否真来自某条 import 由 imports ∩ localExports 求交决定。
//   7. **`export default` 后面先剥括号、`!`、`as <类型>`**（语料 N-G/N-H/N-P）。上一轮只认「default 后面
//      紧跟一个标识符、再后面就是句末」，`export default (inner);` 与 `export default inner as any;`
//      离它只差一个括号 / 一个 `as`，两种当场穿过去。
//   8. 收句改成**按括号深度 + ASI 判**（stmtEnd），于是多行括号、省分号、类型注解里的 `;` 都吃得下
//      （语料 N-I/N-J/N-K/N-L/N-M/N-N/N-S/N-T）。
//      顺带修掉一处**假阴**：首版 firstAssign 有条「赋值号前面是运算符就跳过」（防 `!=` `<=`），
//      实测把 `export const pub: Record<string, number> = co;` 里那个真赋值号当成 `>=` 跳掉了
//      （词法把 `> =` 与 `>=` 切成同样两个词），整条声明认不出来。那条守卫在这个形态里本来就多余，已删（语料 N-O）。
//
// ── 2026-09-08 **第五轮返工·对抗式复核第 5 棒**：判据 (a) 的两处双盲 + 解析面四处只修了一半 ──────
//   9. **`export * from 'M'` / `export * as ns from 'M'` 判据 (a) 认不出**（语料 N-W/N-X 改前实测 exit 0、
//      两本账双空）——而这正是 TS 拆模块保住访问面**最标准**的写法，且本文件的 directReexports 头注
//      白纸黑字写着「含 `export *` / `export * as ns`」：**注释是假的**，两边本轮一起改。
//      根因是 `*` 支比 `{` 支多走一个 `j++`（详见那一处）。本仓 apps/backend/src/models/store.ts:20
//      今天就有一处 `export * from './types.js'`。
//  10. **Python 的再导出侧只修了一半**：上一轮把「多级相对 / 点后是包目录 / 绝对包内导入」三种补进了
//      `importsOf`（入边侧），`directReexports`（真把文件并进合并读的那一侧）原地不动、还是那条写死
//      一个点的老正则。本轮把解析归一到 `pyImportTargets`（(a) 与 (b) 共用的唯一真源），
//      语料 N-Y（`from ..deep.deepmod import dp  # noqa`）/ N-Y2（绝对写法）改前 exit 0、改后当场红；
//      控制组 C14（`from .. import X  # noqa` ＝模块对象再导出）钉着**必须继续放行**，防有人为了让
//      N-Y 红就把 (a) 放宽成「见 noqa 就算」。
//  11. **解析面四处「补了后缀没补解析」**（每条都实测 exit 0 → 改后红）：
//      `pyRelTarget` 够不着 `__init__.py`（N-Z）、目录 import 只认 `index.ts` 认不出 `index.tsx`
//      （N-AA；对照 N-AAb 只差一个 x 就是红的）、`TS_RESOLVE_EXTS` 没有 `.d.ts`（N-AB）、
//      `.cjs/.mjs` 进了后缀清单却一个字不解析 `require`（N-AC）。
//   这四类的共同点：**走树收得到 ≠ 解析得到**，入边解析不到就恒空、被 `ins.size === 0` 静默跳过。
//
// ── 2026-09-08 **第六轮返工·家族扫描**：判据 (a) 的 py 侧只认了一族里的一种写法 ────────────
//  12. 上一轮（连着两轮）的病是「修实例、没修类」：找到一个绕过就补一条判据接住那个写法，
//      却没回头把**那个写法所属的那一类入口**过一遍。这一轮改成先划清「那一类」的边界、
//      再把成员逐个真造样本跑一遍。py 这一侧的那一类是——
//      **「Python 包怎么把一个子模块的名字摊到族长的对外访问面上」**，共量了 17 种写法，
//      改前**只认 noqa 一种**，七种放行。补上的四类标记见 directReexports 的判据注释：
//      `__all__`（语料 V1/V2/V3 + 控制组 C15/C16）、PEP 484 冗余别名 `import X as X`（V4）、
//      `from .m import *`（V5）。最要紧的是 `__all__`：名字一旦列进去，ruff/flake8 **就不报 F401**，
//      所以这种再导出**天然不会有 noqa**——它不是边角写法，本仓 engine/owlagent_engine/gateway/__init__.py
//      今天就是它（`from .core import (…)` + `from .adapters import …` + `__all__ = […]`，一个 noqa 都没有）。
//      今天它不是任何一族的族长、也不在任何一族的再导出闭包里（第六轮拿 HEAD 版与现版在真仓库上
//      逐条对照过：autoMerged 11→11、soleInEdge 69→69、17 族 reexportClosure 逐族 +0−0），
//      所以补上这一族对真仓库**一条也没多也没少**；补它是为了「哪天 agent.py 拆成 agent/ 包用这种写法」
//      的时候判据不瞎。
//
// 已知**追不到**的（这是实测过的事实清单，不是「除此之外都覆盖了」的保证；每条都注明怎么测出来的）：
//   · `export const A = <不是单个标识符的东西>`：`f(inner)` / `ns.inner` / `cond ? a : b` / `1, b = inner` /
//     `export const { a } = mod` 一律不算再导出（语料 C11/C12/C13 钉着「必须放行」）。
//     代价：真有人写 `export const pub = wrap(inner);` 当再导出面，判据 (a) 看不见。
//   · 跨行成员访问：`export const pub = co\n  .field;` —— 收句按 ASI 停在换行处，只看到 `co`，
//     会被**误算**成把 co 再导出（往假红/多并的方向错）。今天本仓与夹具里都没有这种写法。
//   · Python 的 `from <任意几个点> import X  # noqa: F401`（`from . import X` / `from .. import X` /
//     `from ... import X` 一律；再导出的是**模块对象**、名字没被摊平到族长的访问面）。
//     **2026-09-08 第五轮返工更正**：上一版这里只写了一个点那一种，于是「本包内多级相对」听起来像有人管，
//     实测同样不认（样本 A3）。判据现在按「点后面有没有模块段」判，与点的**级数无关**——
//     `from ..pkg.mod import X  # noqa`（有模块段）认得出，`from .. import X  # noqa`（没有）不认。
//     今天若把它也算进闭包，engineTools 会多出 fsafety.py / brandstyle.py 两个共享件；
//     它们被全仓多处 import，并进来只会让正向闸的判定面凭空变大。判据因此写成「摊平名字的那种再导出」。
//     代价写明：有人用这种形态拆走一族，(a) 看不见；若它同时住在成员隔壁且入边全是本族成员，(b) 会报出来。
//   · **判据 (a) 的 py 侧今天接得住 / 接不住的两张表**（2026-09-08 第六轮返工首列、2026-09-09 收官轮补齐；
//     逐个真造样本跑过。这里不写「除此之外都覆盖了」这类总断言，只列量过的两张表——
//     被一条新反例补充是正常的，这张表就是拿来加行的）：
//     ▎**已知能接住**（每条都跑过、当场认出来）：`# noqa: F401`、裸 `# noqa`、`# noqa: E501,F401`、
//       多行 import 收尾括号行上的 noqa、多级相对 `from ..a.b import X # noqa`、
//       绝对包内 `from owlagent_engine.a import X # noqa`、`import owlagent_engine.a # noqa`、
//       `__all__ = [...]` / `__all__ = (...)` / `__all__: list[str] = [...]` / 多行 `__all__` 列表 /
//       **`__all__ += [...]`（V6）/ `__all__.extend([...])`（V7）/ `__all__.append("X")`（V8）/
//       `__all__.insert(0, "X")`（V9）** 这四种原地改写法（后两种是 2026-09-09 收官轮补的：
//       上一版判据里明写着 `.extend(`、偏偏漏了它的孪生方法 `.append(`，实测 MISS）、
//       **`import os; __all__ = [...]`（V10·同一行分号接两条语句）/ `(__all__) = [...]`（V11·括号包住名字）/
//       `__all__[0:0] = [...]`（V12·切片赋值往里插）**这三种（2026-09-09 收官接力轮补，改前逐条实测 MISS）、
//       `import X as Y` + `__all__ = ["Y"]`、PEP 484 冗余别名 `import X as X`、`from .m import *`。
//     ▎**已知接不住**（跑过、确实没认出来，或按取舍刻意不认）：没有模块段的 `from . import X # noqa`
//       （模块对象再导出，取舍，控制组 C14 钉着必须放行）；`__all__` 里的名字**不是字面量**的写法
//       （`__all__ = [*core.__all__]` / `list(NAMES)` / 推导式 / `__all__ = NAMES`）；
//       `globals()["__all__"] = …` / `setattr(mod, "__all__", …)` 这类不以 `__all__` 顶格起头的反射写法；
//       `del` 掉再导出的名字、`globals().update(...)` 这类运行期改访问面的写法。
//       （逐条见 pyDunderAll 自己的两张表；本仓今天一处都没用上这些写法。）
//   · 动态 import / 字符串拼出来的模块路径（`import(base + '/x.js')`）；
//   · 跨仓库、跨包（node_modules）的再导出；
//   · 前端四族（ChatHome / StudioEditor / SkillsPanel / ModelManager）的族长是 .vue，**没有再导出面**，
//     所以 (a) 对它们今天一个文件都发现不出来——它们的成员全靠 base 与 extra 撑着，(b) 是它们唯一的活判据。
//     这不是「已经覆盖了」，是如实说明这四族的自动化程度最低。
//   · **判据 (b) 的目录限制本身**：候选只在「成员所在目录及其子目录」里找。住在成员**上层目录**或
//     隔壁平级目录里、却「入边非空且全是本族成员」的文件，(b) 一份都报不出来。
//     2026-09-08 实测了这条限制的射程：把目录这一条整个去掉、其余判据一字不改，
//     真仓库还会多出 **31 份**——chatHome 27 份（成员住在 components/chat/ 与 utils/ 下，
//     而 BigDataPanel.vue / ConversationPanel.vue 这批只被 ChatHome.vue 引用的面板住在上层的
//     components/ 里）、chatFamily 1（media/edge-tts.ts）、chatJobs 1（runtime/tool-authorization-store.ts）、
//     engineRun 1 与 wechatGateway 1（都是 models/coding-profile.ts）。
//     为什么不干脆去掉：目录这一条是「拆出件」与「跨目录共享件」之间唯一还在用的分界；
//     去掉它，上面这 31 份会全部涌进「要么并进族、要么写理由挂账」的台账，而它们里没有一份是
//     从族长身上拆下来的。这一条是**取舍**，不是覆盖。
//   · **一个模块被住在同一目录的两个族分别 import 时，(b) 报不出来**（入边里混进了他族成员，
//     「每条入边都是本族成员」当场不成立）。真仓库现有两个实例，都是从族长身上拆下来的：
//       - `apps/backend/src/chat/first-response.ts`（入边 chat/routes.ts + chat/jobs.ts，
//         分属 chatFamily 与 chatJobs 两族）；
//       - `apps/backend/src/chat/plan-closure.ts`（入边 chat/jobs.ts + chat/job-restore.ts，
//         后者不是任何一族的成员）。
//     这两份今天靠下面的 `extra` **手工并入**（每条写了 why），不是靠判据量到的。
//
// 顺序与连接符是**有意钉死**的：全仓有 401 处 `[\s\S]{0,N}` 跨行窗口正则，它们的命中窗口会跨过合并读的
// 拼接点。所以 base 一律按 regression-helpers.ts 原来的顺序原样排、连接符仍是单个 '\n'、**不做任何换行归一**
// （CRLF 照原样留着，要归一由调用点自己 .replace(/\r\n/g,'\n')，保持现状）；自动发现出来的新成员一律
// **追加在末尾**并按路径稳定排序，绝不插进已有前缀里。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（本文件在 apps/backend/test/ 下，往上三层）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const E = (f) => 'engine/owlagent_engine/' + f;
const B = (f) => 'apps/backend/src/' + f;
const F = (f) => 'apps/frontend/src/' + f;

/**
 * 计算「同族入边」时扫的产品源码树。写死成三棵是明摆着的决定：
 * 入边要在**全树**上数（只数同目录的入边会把「隔壁目录也在用它」漏掉，进而把共享件误报成拆出件）。
 */
export const SCAN_TREES = ['apps/frontend/src', 'apps/backend/src', 'engine/owlagent_engine'];

/**
 * 家族登记册。一族一条：
 *   id      —— 族名（read*Src 与门禁报文都用它）
 *   root    —— 族长文件（仓库相对路径）。判据 (a)(b) 都从它出发；它不在盘上时这一族如实跳过，不假装通过。
 *   base    —— 今天 regression-helpers.ts 里那份清单，**原样原序**（保住跨行窗口正则的命中范围）。
 *              允许重复项：readCliSrc 原本就是「engineCli 九份 + 再拼一次 cli_studio.py」，
 *              去重会改变返回的字节，那就不是等价改写了。
 *   extra   —— 两条判据都发现不了、但确实必须合并读的（每项必须写 why）。
 *   drop    —— 判据发现了、但**明确不并**的（每项必须写 why）。判据不再发现它时，门禁会报「这条已冗余，删掉」
 *              ——名单只会自动萎缩，不会自动膨胀。
 */
export const FAMILIES = [
  {
    id: 'agent',
    root: E('agent.py'),
    base: ['agent.py', 'agentdraft.py', 'agentretry.py', 'agentcoding.py', 'agentthink.py', 'agentcompress.py', 'agentturn.py', 'agenttrunc.py', 'agentround.py', 'agentshape.py', 'agentreceipts.py', 'routing_zh.py', 'tool_menu.py'].map(E), // agentshape：2026-09-22 第九族（消息成形与错误归类）从 agent.py 等价拆出、agent.py 原样再导出；正向闸钉的文案本就在这一撮里，故进 base 而非 autoMerged。agentreceipts：2026-10-24 工具回执、截图回灌与推理协商族等价拆出，同样进 base 保持合并读覆盖
    extra: [
      {
        file: E('agentusage.py'),
        why: 'T146 从 agent.py 拆出的「模型调用维度台账·采集族」（三协议 token 抽取 + 计时 + 事件成形）。'
          + 'agent.py 用的是 `from . import agentusage`（模块对象，名字没摊平），所以判据 (a) 看不见它；'
          + '它同时被 chat.py / digest.py / anthropic_chat.py 引用，所以判据 (b) 也看不见它。'
          + '但 regression-misc 有两条负向闸盯着 agent 不许出现 _SPILL_PATH 与 json.dumps(payload).encode("utf-8")，'
          + '谁把这两样写进 agentusage.py，那两条闸今天照绿——这就是必须合并读的理由。',
      },
    ],
    drop: [],
  },
  {
    id: 'engineCli',
    root: E('cli.py'),
    base: ['cli.py', 'cli_parser.py', 'cli_studio.py', 'cli_ppt.py', 'cli_kb.py', 'cli_voice.py', 'cli_image.py', 'cli_doc.py', 'cli_chat.py'].map(E),
    extra: [],
    drop: [],
  },
  {
    id: 'cli',
    root: E('cli.py'),
    // readCliSrc() 原本写的是 `readEngineCliSrc() + '\n' + cli_studio.py`——cli_studio.py 因此出现两次。
    // 这里**照原样保留这处重复**：去掉它返回的字节就变了，跨行窗口正则的命中范围跟着变，
    // 那就不是等价改写而是悄悄改动了闸的松紧。
    base: ['cli.py', 'cli_parser.py', 'cli_studio.py', 'cli_ppt.py', 'cli_kb.py', 'cli_voice.py', 'cli_image.py', 'cli_doc.py', 'cli_chat.py', 'cli_studio.py'].map(E),
    extra: [],
    drop: [],
  },
  {
    id: 'engineTools',
    root: E('tools.py'),
    // sidetools / cutouttools：2026-09-22 从 tools.py 等价拆出（只出 side 事件的四只工具 / 抠图两只），tools.py 原样再导出；
    //   regression-chat 钉 `def tool_deploy_local_model` 等定义就在这两片里，故进 base（永远在合并读里）而非 autoMerged。
    // checkuptool：2026-09-27 系统体检工具新写的一族（挂 _t 缝、定义 tool_system_checkup，tools.py 原样再导出）；
    //   「引擎族模块必进合并读名单」闸与工具登记闸都要读到它，故同样进 base 而非 autoMerged。
    // deckgen / fontcheck：2026-10-22 内置《通用培训课件生成程序》桥 + 字体回退（只被 doctools 用，判据 ② 看不见），进 base 走合并读。
    // localurl：2026-12-23 本地网页地址规整从 tools.py 拆出（tools.py 原样再导出，regression-chat 钉着它的定义）。
    base: ['tools.py', 'localurl.py', 'attachops.py', 'delegate.py', 'delegate_drafts.py', 'progressops.py', 'mediatools.py', 'media_specs.py', 'mediatoolregistry.py', 'rpatools.py', 'moa.py', 'coding_workbench.py', 'webtools.py', 'doctools.py', 'doubao.py', 'pdfops.py', 'fileread.py', 'filewrite.py', 'operate.py', 'browser.py', 'cmdtools.py', 'leads.py', 'kbtools.py', 'expertthink.py', 'memevents.py', 'convmirror.py', 'mediaassets.py', 'kpleads.py', 'kbsearch.py', 'sidetools.py', 'cutouttools.py', 'checkuptool.py', 'deckgen.py', 'fontcheck.py', 'officeinspect_spec.py', 'motionqa.py', 'video_layout.py', 'video_framing.py', 'vehicle_film.py', 'video_titles.py'].map(E),
    extra: [],
    drop: [],
  },
  {
    id: 'screencut',
    root: E('screencut.py'),
    base: ['screencut.py', 'screencut_spans.py', 'screencutfilters.py', 'screenops.py', 'plugins/showcase_promo/engine/subfx.py'].map(E),
    extra: [],
    drop: [],
  },
  {
    id: 'studioCore',
    root: E('studio.py'),
    base: ['studio.py', 'studiosub.py', 'studioprompt.py', 'studiooneclick.py'].map(E),
    extra: [],
    drop: [],
  },
  {
    id: 'chatFamily',
    root: B('chat/routes.ts'),
    base: ['chat/routes.ts', 'chat/mediaresolve.ts', 'chat/voice-routes.ts', 'chat/ppt-routes.ts', 'chat/conv-routes.ts', 'chat/translate-routes.ts', 'chat/image-routes.ts', 'chat/system-routes.ts', 'chat/misc-routes.ts'].map(B),
    extra: [
      {
        file: B('chat/first-response.ts'),
        why: 'T117（2026-09-05）从 chat/routes.ts 拆出的「首响观测族」（首事件唯一口径 + 分段计时 + 技能晚到结论收集器），'
          + '文件头自己写着「从 chat/routes.ts 拆出」。两条判据都够不着它：routes.ts 是 `import {…} from` 的普通依赖、'
          + '没有再导出面（(a) 看不见）；入边两条 chat/routes.ts 与 chat/jobs.ts 分属 chatFamily 与 chatJobs 两族，'
          + '「每条入边都是本族成员」不成立（(b) 看不见）。所以在这里手工并入。',
      },
      {
        file: B('chat/doc-format.ts'),
        why: '2026-10-17 文档格式：把「记忆面板·文档格式」页签的配置组装成下发引擎的负载（含整页背景图 / 封面图案 / 页眉 LOGO 的字节，'
          + '以及只在写文档时生效的写作风格），从 chat/routes.ts 的 payload 组装处整段搬出来。'
          + 'routes.ts 对它是普通 `import { resolveDocFormat } from` 的依赖、没有再导出面（(a) 看不见）；'
          + '入边一条 chat/routes.ts（本族）、一条 chat/jobs.ts（chatJobs 族），「每条入边都是本族成员」不成立（(b) 看不见）。所以手工并入。',
      },
      {
        file: B('chat/line-diff.ts'),
        why: '2026-11-22 从 chat/misc-routes.ts 拆出的线性空间行级差分与编码自适应解码实现，供 /file-diff 处理 4MB 大文件与 GB18030 文件；并入 chatFamily 保持合并读覆盖。',
      },
      {
        file: B('chat/workspace-files.ts'),
        why: '2026-11-22 新增的会话工作区工程文件检索模块，仅由 chat/misc-routes.ts 的 GET /workspace-files 路由调用，供前端输入框 @ 引用文件补全；并入 chatFamily 保持合并读覆盖。',
      },
    ],
    drop: [],
  },
  {
    id: 'chatJobs',
    root: B('chat/jobs.ts'),
    base: ['chat/jobs.ts', 'chat/media-prep.ts', 'chat/worker-pool.ts', 'chat/interrupted-tools.ts', 'chat/auto-continue.ts', 'chat/job-tool-events.ts', 'chat/job-grants.ts'].map(B), // job-tool-events：2026-10-24 从 jobs.ts 拆出的技能/知识/待办/确认事件消费族，保留基础合并读覆盖
    extra: [
      {
        file: B('chat/job-lessons.ts'),
        why: '2026-10-19（Harness² 借鉴）经验账本与作业的接线：注入（改 payload.memory + 返回来源条目）与收尾记账两件，从 chat/jobs.ts 里拆出来。'
          + '从族长身上搬走的正文，并入族内而不是挂账——否则钉 chatJobs 的负向闸会因为这个文件而瞎。',
      },
      {
        file: B('chat/plan-closure.ts'),
        why: '「运行收尾·计划终态收口」（黑盒报告 OA-20260819-01），作业收尾三态共用的那一闸口，从 chat/jobs.ts 的收尾路径上拆出来的。'
          + 'jobs.ts 对它是 `import { closePlanSnapshot } from` 的普通依赖、没有再导出面（(a) 看不见）；'
          + '入边两条 chat/jobs.ts 与 chat/job-restore.ts，后者不是本族成员，「每条入边都是本族成员」不成立（(b) 看不见）。'
          + '所以在这里手工并入。',
      },
    ],
    drop: [],
  },
  {
    id: 'engineRun',
    root: B('core/engine-run.ts'),
    base: ['core/engine-run.ts', 'core/engine-voice.ts'].map(B),
    extra: [],
    drop: [],
  },
  {
    id: 'rpaRoutes',
    root: B('rpa/routes.ts'),
    // browse.ts＝「浏览…」列目录（2026-12-23 从 routes.ts 拆出）；stop-child.ts＝停止子进程（停流程、停录制两处共用）
    base: ['rpa/routes.ts', 'rpa/routes-templates.ts', 'rpa/routes-recording.ts', 'rpa/routes-notify.ts', 'rpa/browse.ts', 'rpa/stop-child.ts'].map(B),
    extra: [],
    drop: [],
  },
  {
    id: 'studioRoutes',
    root: B('studio/routes.ts'),
    base: ['studio/routes.ts', 'studio/parse.ts', 'studio/media-routes.ts', 'studio/upload.ts'].map(B),
    extra: [
      {
        file: B('studio/bytelimit.ts'),
        why: '接收上传的视频字节上限流。文件头写着它是 2026-08-25「八处归一」的产物——'
          + '「studio/media-routes.ts 七处 + studio/routes.ts 一处曾各写一份逐字节相同的 MAX_BYTES/Transform 计数」，'
          + '即这 29 行正是从本族两个成员身上搬出去的。判据 (a) 够不着（普通 import、没有再导出面），'
          + '判据 (b) 报得出（入边 studio/routes.ts + studio/upload.ts 都是本族成员），但这一份是搬走的正文不是调用对象，'
          + '钉 studio 族的负向闸会因为它而瞎——所以并入而不是挂账。',
      },
    ],
    drop: [],
  },
  {
    id: 'skillsStore',
    root: B('skills/store.ts'),
    base: ['skills/store.ts', 'skills/split.ts', 'skills/match-core.ts', 'skills/skillinsights.ts', 'skills/versions.ts', 'skills/package.ts', 'skills/autofill.ts'].map(B),
    extra: [],
    drop: [],
  },
  {
    id: 'wechatGateway',
    root: B('channels/wechat-gateway.ts'),
    base: ['channels/wechat-gateway.ts', 'channels/engine-chat.ts', 'channels/gateway-reply.ts', 'channels/engine-merge.ts'].map(B),
    extra: [],
    drop: [],
  },
  {
    id: 'chatHome',
    root: F('views/ChatHome.vue'),
    base: [
      'views/ChatHome.vue', 'utils/conversation.ts', 'utils/attachments.ts', 'utils/panelStack.ts', 'utils/imageview.ts',
      'utils/chatfmt.ts', 'utils/changeLedger.ts', 'utils/timedStatus.ts', 'utils/speakrun.ts', 'utils/micinput.ts', 'utils/draftManage.ts',
      'utils/conversationCrud.ts', 'panels/registry.ts', 'utils/chatConvs.ts', 'utils/chatSend.ts', 'utils/chatSched.ts',
      'utils/chatDeliveries.ts', 'components/chat/ctx.ts', 'components/chat/SideDock.vue', 'components/chat/WorkbenchDock.vue',
      'components/chat/ChatComposer.vue', 'components/chat/ChatThread.vue', 'components/chat/ChatWelcome.vue', 'components/chat/TaskOutcome.vue', 'components/chat/ChatPreviewLayer.vue',
      'utils/panelPrefetch.ts', 'panels/prefetch.ts', 'utils/resumeAfterInterrupt.ts',
      // 2026-12-16 界面改版从对话主视图拆出的五个子组件（只有本族成员在用）。追加在末尾，不动已有前缀的顺序。
      // 并进来之前跑过喂绿检查：不带它们时，读本族的九个门禁文件在正常模式下全绿（只剩两条与本族无关的配色门禁）。
      'components/chat/AccountPanel.vue', 'components/chat/OwlOrbit.vue',
      'components/chat/RobotOwl.vue', 'components/chat/WorkspaceMenu.vue',
      'components/chat/useModelPicker.ts', 'components/chat/useProviderWidth.ts', 'components/chat/ModelCatalog.vue', 'components/chat/ModelResultPage.vue', 'components/chat/modelCatalog.ts',
    ].map(F),
    extra: [
      {
        file: F('utils/conversationSync.ts'),
        why: '2026-10-24 会话 revision 差分、消息稳定 ID、删除墓碑与远端重放共用真源，由 chatConvs 与 conversationServerWrites 共用。'
          + '它是本轮会话 CAS 的行为本体，必须随 ChatHome 族合并读，不能因 .vue 无再导出面而漏掉。',
      },
      {
        file: F('utils/conversationServerWrites.ts'),
        why: '2026-10-24 从 chatConvs 拆出的按会话串行写入与 revision 冲突重放；它是实际 CAS 写路径本体，不是新的外部共享件。'
          + '.vue 族长没有再导出面，且入边涉及独立测试，自动判据无法把它并入，所以显式加入本族，避免读写一致性门禁漏读。',
      },
      {
        file: F('utils/chatStreamRecovery.ts'),
        why: '2026-10-24 从 chatSend 拆出的流式错误恢复与后续真实输出对账，管错误文本不被成功续写重复保留。'
          + '.vue 族长没有再导出面，自动判据无法把它并入；钉 ChatHome 的恢复行为时必须合并读取，不能只查 chatSend 的调用壳。',
      },
      {
        file: F('utils/sources.ts'),
        why: '「依据来源」（模块H·开发文档 §10.5/§10.6）的两段纯逻辑，文件第 1 行自己写着「从对话主视图（ChatHome.vue）抽出」'
          + '——mergeSourceItems 把陆续到达的来源项并进同一条消息、groupSources 分成记忆/知识库/技能/联网四组。'
          + '判据 (a) 够不着（.vue 族长没有再导出面）；判据 (b) 报得出（入边 ChatHome.vue + ChatThread.vue 都是本族成员），'
          + '但这一份是「从族长身上搬走的正文」而不是族长的调用对象，钉 ChatHome 的负向闸会因为它而瞎——所以并入而不是挂账。',
      },
      {
        file: F('utils/msgEdit.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的编辑消息规则（Esc 取消/Enter 提交/Shift+Enter 换行/输入法组合回车不算；空内容不许提交）。',
      },
      {
        file: F('utils/planProgress.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的计划倒计时纯函数（真走秒/老数据超时/进度条夹取）——从族长身上搬走的正文，并入而非挂账。',
      },
      {
        file: F('utils/feedback.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的回复反馈状态迁移（再点撤销 / 原因只跟踩走）——从族长身上搬走的正文。',
      },
      {
        file: F('utils/planWizard.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的方案卡向导四条纯规则（翻步夹取/下一个未答/已答回执/超时补齐）。',
      },
      {
        file: F('utils/docFileName.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的导出文件名生成（标题→对话标题→整理结果 + 净化 + 时间戳）。',
      },
      {
        file: F('utils/planSettle.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的计划终态前端兜底收口（doing/pending → unchecked + endedAt）。',
      },
      {
        file: F('utils/workbenchReview.ts'),
        why: '2026-10-19 审查 P2-4 从 ChatHome 抽出的改动总览/交付说明/验证失败三条纯规则。',
      },

      {
        file: F('components/chat/ComposerModelBar.vue'),
        why: '2026-10-17 模型 / 推理强度两个芯片：从 ChatComposer.vue 里拆出的选择器（右对齐浮层、搜索、当前分组置顶、窄屏改静态锚定）。'
          + '.vue 族长没有再导出面（(a) 看不见）；入边 ChatComposer.vue 与 views/ChatHome.vue 都是本族成员，判据 (b) 会报出来——'
          + '但这一份是「从成员身上搬走的正文」而不是调用对象，钉 ChatHome 的负向闸会因为它而瞎，所以并入而不是挂账。',
      },
      {
        file: F('utils/composerAssist.ts'),
        why: '2026-11-22 从 ChatComposer.vue 拆出的输入框辅助纯逻辑（/ 技能与快捷指令匹配、@ 工作区文件引用插入、↑↓ 提问历史回溯），随 ChatHome 族合并读取。',
      },
    ],
    drop: [],
  },
  {
    id: 'skillsPanel',
    root: F('components/SkillsPanel.vue'),
    base: [
      'components/SkillsPanel.vue', 'components/skills/SkillEditForm.vue', 'components/skills/SkillAdminOverlay.vue',
      'components/skills/SkillManifestOverlay.vue', 'components/skills/SkillReviewOverlay.vue',
      'components/skills/SkillConflictOverlay.vue', 'components/skills/SkillCopyOverlay.vue',
      'components/skills/SkillSettingsPane.vue', 'components/skills/SkillPackagesPane.vue', 'components/skills/ctx.ts',
      'utils/skillform.ts', 'utils/skillbackups.ts', 'utils/skillselfcheck.ts', 'utils/skillimpexp.ts', 'utils/skillrecommend.ts',
    ].map(F),
    extra: [],
    drop: [],
  },
  {
    id: 'studioEditor',
    root: F('components/StudioEditor.vue'),
    base: [
      'components/StudioEditor.vue', 'components/studio/StudioPropsPanel.vue', 'components/studio/StudioOpenPanel.vue',
      'components/studio/StudioAicutDrawer.vue', 'components/studio/StudioOpsDrawer.vue', 'components/studio/StudioMaterialsDrawer.vue',
      'components/studio/StudioTimeline.vue', 'components/studio/StudioClipMenus.vue', 'components/studio/StudioPreview.vue',
      'components/studio/ctx.ts', 'utils/dragmath.ts', 'utils/studiometa.ts', 'utils/studioformat.ts', 'utils/previewPointer.ts',
    ].map(F),
    extra: [],
    drop: [],
  },
  {
    // RpaPanel.vue 及其等价拆出的 utils 子模块（2026-09-10 C21：4940→4549 行，纯逻辑下沉六块）。
    //   立这一族的直接原因：拆完当天后端全量红了两条——`regression-misc` 里盯「运行状态中文标签」
    //   与「停止意图记账」的源码闸，读的是 RpaPanel.vue 单文件，而那些字面量随模块搬走了。
    //   这正是仓库里记过的老教训：**前端一拆，盯字面的闸就会红**；修法是让闸跟着读整族，
    //   而不是把断言改松——改松了那道闸就白立了。
    id: 'rpaPanel',
    root: F('components/RpaPanel.vue'),
    base: [
      'components/RpaPanel.vue',
      // C21 第二刀（2026-09-22）：模板与样式按区域搬进 rpa/*.vue（T53 套路·脚本留父级经 provide/inject 共享），
      //   类型搬到 rpa/types.ts、钥匙在 rpa/ctx.ts——盯字面的闸必须连这几份一起读，否则「AI 认元素」「:max="f.max"」这类字面量一搬就红。
      'components/rpa/RpaTopBar.vue', 'components/rpa/RpaPalette.vue', 'components/rpa/RpaBuilder.vue',
      'components/rpa/RpaCalendarOverview.vue', 'components/rpa/RpaFlowList.vue', 'components/rpa/RpaOverlays.vue',
      'components/rpa/RpaRunPane.vue', 'components/rpa/ctx.ts', 'components/rpa/types.ts',
      'utils/rpaformat.ts', 'utils/rpaHealth.ts', 'utils/rpaRecCompare.ts',
      'utils/rpaOptions.ts', 'utils/rpaRunFmt.ts', 'utils/rpaRecView.ts',
      'utils/rpaTplVars.ts', 'utils/rpaOverview.ts', 'utils/rpaBuilderBits.ts', 'utils/rpaDesktop.ts',
    ].map(F),
    extra: [],
    drop: [],
  },
  {
    id: 'modelManager',
    root: F('components/ModelManager.vue'),
    base: [
      'components/ModelManager.vue', 'utils/modelFilter.ts', 'utils/mediacfg.ts', 'utils/vecstatus.ts',
      'components/models/ModelLibrary.vue', 'components/models/ProviderList.vue', 'components/models/AppendModels.vue',
    ].map(F),
    extra: [],
    drop: [],
  },
];

const byId = new Map(FAMILIES.map((f) => [f.id, f]));
export const familyById = (id) => byId.get(id) || null;

// 这两条 catch 是提前放行台账的 ⑨⑩（署名见 scripts/source-families-gate.mjs 头注）：读不到就当
// 「没有再导出面 / 不在盘上」。两条都往**红**的方向错——族长读不到 ⇒ 闭包只剩它自己 ⇒ 判据 ② 的
// `gone` 当场判红；成员读不到 ⇒ 判据 ① 先判红。
//   只认字符串：`readFileSync(…, 'utf8')` 按文档只会返回字符串或抛错，可 2026-09-08 那 70 条崩溃的正文是
//   `undefined.split`，说明这条假设在某种情形下不成立（那次至今没能复现，见 docs/known-gaps.md 第 2 条）。
//   与其让一个来路不明的值往下走，不如在这里就归到「读不出来」——两条都往**红**的方向错，安全。
//
// #2 断案器（2026-09-13）：非字符串这条「不可能路径」再被踩到一次时，把三样决定性证据留在 readAnomalies 里——
//   读的是哪份文件、实际收到的是什么、以及那一刻 fs.readFileSync 还是不是原生实现（不是原生＝同进程有测试
//   打了补丁没还原——「undefined.split」最像的来路）。下次复现不用猜，闸的失败输出会直接点名。
export const readAnomalies = [];
const READ_ANOMALIES_MAX = 20; // 只留最近 20 条，绝不涨成内存账
const readOr = (root, rel) => {
  try {
    const v = fs.readFileSync(path.join(root, rel), 'utf8');
    if (typeof v === 'string') return v;
    try {
      readAnomalies.push({
        rel,
        got: Object.prototype.toString.call(v),
        fsPatched: !/\[native code\]/.test(fs.readFileSync.toString()),
        at: new Date().toISOString(),
      });
      if (readAnomalies.length > READ_ANOMALIES_MAX) readAnomalies.splice(0, readAnomalies.length - READ_ANOMALIES_MAX);
    } catch { /* 取证自己绝不许再出事 */ }
    return null;
  } catch { return null; }
};
export const fileExists = (root, rel) => { try { return fs.statSync(path.join(root, rel)).isFile(); } catch { return false; } };

// ── 词法层：把源码切成词 ─────────────────────────────────────────────────────────
// 只做一件事：**认得出注释、字符串、模板串、正则字面量的边界**，然后按词读 import / export。
// 正则版栽在这里两次（注释里的假 import 记成真入边；两句式再导出看不见），所以这一层不省。

/**
 * TS/JS 词法切分。返回 [{ t, v, line, nl }]：
 *   t ∈ 'id'（标识符/关键字）| 'str'（字符串字面量，v 是**内容**）| 'p'（标点/运算符，v 是那个字符）
 *   nl —— 这个词与上一个词之间有没有换行（判「语句起头」用）
 * 注释直接丢掉；模板串按 'str' 记（v 只含字面量那几段），**每段 `${…}` 的源码再单独切一遍接在后面**
 * ——2026-09-08 第五轮返工·第 5 棒改：上一版这行注释写的是「`${}` 里的表达式会被当普通词继续切」，
 * 实测是**假的**（那一段被 depth 整个跳过、一个词都不吐），于是模板串里的 `import('./x.js')` /
 * `require('./x.cjs')` 整条入边看不见；
 * 正则字面量整段跳过（否则 /['"]/ 这种会把后面的代码全当成字符串）。
 */
export function tsTokens(text) {
  const out = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let nl = true; // 文件开头算「语句起头」
  const prevMeaning = () => (out.length ? out[out.length - 1] : null);
  while (i < n) {
    const c = text[i];
    if (c === '\n') { line++; nl = true; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { if (text[i] === '\n') { line++; nl = true; } i++; }
      i += 2; continue;
    }
    if (c === '"' || c === "'") {
      const q = c; let v = ''; i++;
      while (i < n && text[i] !== q) {
        if (text[i] === '\\') { v += text[i + 1] || ''; i += 2; continue; }
        if (text[i] === '\n') break; // 未闭合：就此收手，不把后面整份文件吞进字符串
        v += text[i]; i++;
      }
      i++; out.push({ t: 'str', v, line, nl }); nl = false; continue;
    }
    if (c === '`') {
      let v = ''; i++; let depth = 0; let subStart = -1; const subs = [];
      while (i < n) {
        if (text[i] === '\\') { v += text[i + 1] || ''; i += 2; continue; }
        if (text[i] === '$' && text[i + 1] === '{') { if (depth === 0) subStart = i + 2; depth++; i += 2; continue; }
        if (depth > 0 && text[i] === '}') {
          depth--;
          if (depth === 0 && subStart >= 0) { subs.push(text.slice(subStart, i)); subStart = -1; }
          i++; continue;
        }
        if (depth === 0 && text[i] === '`') break;
        if (text[i] === '\n') line++;
        if (depth === 0) v += text[i];
        i++;
      }
      i++; out.push({ t: 'str', v, line, nl }); nl = false;
      // **`${}` 里的表达式继续切词**（2026-09-08 第五轮返工·第 5 棒补）。
      // 上一版这一段的注释写着「`${}` 里的表达式会被当普通词继续切，不影响 import/export 解析」——
      // **那句话是假的**：代码只用 depth 跳过了那一段，一个词都没吐出来（实测
      // `` const p = `${import('./ghost.js')}`; `` 切出来只有 `const` `p` `=` `str:` 四个词），
      // 于是模板串里的 `import('./x.js')` / `require('./x.cjs')` 整条入边看不见（往绿错、真放行）。
      // 现在把每段 `${…}` 的源码单独切一遍接在后面；一律标 `nl: false`，免得子词流的头一个词
      // 被 `atStart` 当成「语句起头的 import/export」（模板串里本来也不可能有语句）。
      for (const s of subs) for (const st of tsTokens(s)) out.push({ t: st.t, v: st.v, line, nl: false });
      continue;
    }
    if (c === '/') {
      // 正则字面量 vs 除号：看前一个有意义的词。除号只可能跟在「值」后面（标识符/字面量/) /] ）。
      const p = prevMeaning();
      const afterValue = p && ((p.t === 'id' && !RE_KEYWORD_BEFORE_REGEX.has(p.v)) || p.t === 'str' || (p.t === 'p' && (p.v === ')' || p.v === ']')));
      if (!afterValue) {
        let j = i + 1; let cls = false; let ok = false;
        while (j < n) {
          const d = text[j];
          if (d === '\\') { j += 2; continue; }
          if (d === '\n') break;               // 正则不跨行：判定失败就当除号
          if (d === '[') cls = true;
          else if (d === ']') cls = false;
          else if (d === '/' && !cls) { ok = true; break; }
          j++;
        }
        if (ok) { i = j + 1; while (i < n && /[a-z]/.test(text[i])) i++; out.push({ t: 'p', v: '/re/', line, nl }); nl = false; continue; }
      }
      out.push({ t: 'p', v: '/', line, nl }); nl = false; i++; continue;
    }
    if (/[A-Za-z_$@]/.test(c)) {
      let j = i; while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++;
      out.push({ t: 'id', v: text.slice(i, j), line, nl }); nl = false; i = j; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i; while (j < n && /[0-9a-zA-Z._]/.test(text[j])) j++;
      out.push({ t: 'num', v: text.slice(i, j), line, nl }); nl = false; i = j; continue;
    }
    out.push({ t: 'p', v: c, line, nl }); nl = false; i++;
  }
  return out;
}
// 这些关键字后面的 `/` 一定是正则开头（不是除号）：`return /x/`、`typeof /x/` …
const RE_KEYWORD_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'yield', 'await', 'delete', 'void', 'instanceof', 'new']);
// `export default X` 里，X 是这些词时那不是「把一个 import 进来的名字再导出」，是就地定义/就地求值。
// **变异测试实测（2026-09-08）：把这个 Set 清空，58 条语料照样全绿**——因为它挡的全是 JS 关键字，
// 而关键字不可能同时是某条 import 的本地绑定名，`localExports` 里多几个关键字影响不到求交的结果。
// 也就是说它今天是**纯防御性守卫、零覆盖**，如实记在这里，不假装它被测着。
const DEFAULT_NOT_REEXPORT = new Set(['function', 'class', 'async', 'new', 'await', 'typeof', 'void', 'delete', 'abstract', 'interface', 'enum']);

/**
 * 这句语句在哪结束：括号全闭合之后遇到的第一个 `;`，或第一个换行开头的词（ASI），或词流末尾。
 * 只给下面两个 export 形态用——它们要先划出「一句话」的范围，再判这句话里是不是只有一个名字。
 *
 * 这个函数里的 16 个决策点，2026-09-08 第四轮**逐个关掉真跑**过一遍（变异表见 docs/upgrade-plan.md），
 * 今天**条条都有语料逼得红**——开/闭括号的三支、`depth > 0`、分号收句、ASI 收句、走到词流末尾那条兜底，
 * 各由 N-I/N-J/N-K/N-S/N-T/N-U 里的某一条钉着。
 */
function stmtEnd(tk, from) {
  let depth = 0;
  for (let j = from; j < tk.length; j++) {
    const x = tk[j];
    if (x.t === 'p' && (x.v === '(' || x.v === '[' || x.v === '{')) { depth++; continue; }
    if (x.t === 'p' && (x.v === ')' || x.v === ']' || x.v === '}')) { depth--; continue; }
    if (depth > 0) continue;
    if (x.t === 'p' && x.v === ';') return j;   // 分号收句：语句到此为止
    if (j > from && x.nl) return j;
  }
  return tk.length;
}
/**
 * 声明里第一个真·赋值号的位置。词法层把 `==` `=>` 切成了两个 `=`/`>`，所以要看后一个词把它们跳开。
 * 找不到返回 -1。
 * **不看前一个词**：首版还有一条「前面是运算符就跳过」（防 `!=` `<=` `>=`），2026-09-08 第四轮实测
 * 它反而把 `export const pub: Record<string, number> = co;` 里那个**真赋值号**当成 `>=` 跳掉了
 * （词法把 `> =` 与 `>=` 切成同样两个词，分不开），于是整条声明认不出来。
 * 而在 `export const NAME[: 类型] = 值` 这个形态里，`!=` `<=` 这些只可能出现在**值**里、也就是真赋值号
 * 之后，所以那条守卫本来就多余。删掉它既少一条永远逼不红的分支，又修掉一处假阴（语料 N-O）。
 *
 * **今天单独关掉逼不红的两支**（第四轮变异实测，如实记，不写成「每条都有覆盖」）：
 *   · `nx.t === 'p' &&` —— 靠的是词法层「标点与标识符不同类」，造不出一个 t 为 'id'、v 恰好是 `=` 或 `>` 的词；
 *   · 「找不到时返回 -1」改成 `undefined` —— 上面判的是 `eq < 0`，`undefined < 0` 也是假，两条路合一。
 */
function firstAssign(tk, from, stop) {
  for (let j = from; j < stop; j++) {
    const x = tk[j];
    if (x.t !== 'p' || x.v !== '=') continue;
    const nx = tk[j + 1];
    if (nx && nx.t === 'p' && (nx.v === '=' || nx.v === '>')) continue;
    return j;
  }
  return -1;
}
/**
 * [from, stop) 这段词剥掉括号、`!`、以及 `as <类型>` / `satisfies <类型>` 的尾巴之后，
 * 是不是**恰好一个标识符**？是就返回那个名字，否则 null（默认不认，宁可漏报也不乱记再导出）。
 *
 * **今天单独关掉逼不红的三支**（第四轮变异实测，如实记）：
 *   · 剥 `!` 那条里的 `x.v === '!'` —— 去掉它就变成「名字后面的任何标点都跳过」，而能跟在名字后面的
 *     标点（`.` `+` `(` …）后面必然还有第二个名字或非标识符，结果照样判 null；
 *   · 「出现非标识符就早退 null」这条 if 关掉、以及把它的 `return null` 去掉 —— 两种改法效果相同：
 *     非标识符会被推进 names，长度 ≥ 2，末尾那个三元还是判 null。
 * （`as` / `satisfies` 那条 break 与两处 `x.t === …` 判型，第四轮补了语料 N-V/N-P 之后已经条条逼得红。）
 */
function soleReexportName(tk, from, stop) {
  const names = [];
  for (let j = from; j < stop; j++) {
    const x = tk[j];
    if (x.t === 'p' && (x.v === '(' || x.v === ')')) continue;
    // `!` 只在**名字后面**才是非空断言（`co!`）；写在名字前面那是取反（`!co`），那不是再导出。
    // 只写「跳过 !」的话 `export const flag = !co;` 会被当成把 co 再导出一遍（语料 C12 实测）。
    if (x.t === 'p' && x.v === '!' && names.length === 1) continue;
    if (x.t === 'id' && (x.v === 'as' || x.v === 'satisfies')) break; // 后面全是类型，不看了
    if (x.t !== 'id') return null;
    names.push(x.v);
  }
  return names.length === 1 ? names[0] : null;
}

/** .vue 只取 <script> 段（模板里的 HTML 不是 JS，硬切会串味）。其它后缀原样返回。 */
function jsTextOf(rel, txt) {
  if (!rel.endsWith('.vue')) return txt;
  const parts = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(txt))) parts.push(m[1]);
  return parts.join('\n;\n');
}

/**
 * 从词流里读出这份 TS/JS 文件的 import / export 语句。返回：
 *   { imports:[{spec, names:Set<本地名>}], reexportSpecs:Set<spec>, localExports:Set<名字>, dynamic:Set<spec> }
 * 两句式再导出（`import { X } from 'M'` + 另一句 `export { X }`）就靠 imports 的本地名与 localExports 求交。
 */
function tsStatements(text) {
  const tk = tsTokens(text);
  const imports = [];
  const reexportSpecs = new Set();
  const localExports = new Set();
  const dynamic = new Set();
  const isId = (x, v) => x && x.t === 'id' && x.v === v;
  const isP = (x, v) => x && x.t === 'p' && x.v === v;
  for (let i = 0; i < tk.length; i++) {
    const t = tk[i];
    if (t.t !== 'id') continue;
    // 动态 import('…')：不要求语句起头
    if (t.v === 'import' && isP(tk[i + 1], '(') && tk[i + 2] && tk[i + 2].t === 'str') { dynamic.add(tk[i + 2].v); continue; }
    // `require('<字面量>')`（2026-09-08 第五轮返工补）：与 `import(…)` 并列、同样不要求语句起头。
    // 上一版把 `.cjs`/`.mjs`/`.jsx` 补进了三份后缀清单，却一个字都不解析 require——而 `.cjs` 里
    // 唯一自然的引用写法就是它，于是「把一片拆成隔壁的 reqpart.cjs」入边照样丢（样本 N-AB 改前
    // 实测：闸只报得出 legacy.cjs，被 require 引的 reqpart.cjs 一个字都没提）。
    // **只进 dynamic（入边面），不进 reexportSpecs（再导出面）**：`require` 是取值不是再导出，
    // 把它算进判据 (a) 会凭空把文件塞进合并读、放大正向闸的判定面（铁律 0 往反方向错）。
    if (t.v === 'require' && isP(tk[i + 1], '(') && tk[i + 2] && tk[i + 2].t === 'str' && isP(tk[i + 3], ')')) {
      dynamic.add(tk[i + 2].v); i += 3; continue;
    }
    // 只认「语句起头」的 import/export：换行开头，或紧跟 ; } {
    const prev = tk[i - 1];
    const atStart = t.nl || !prev || (prev.t === 'p' && (prev.v === ';' || prev.v === '}' || prev.v === '{'));
    if (!atStart) continue;
    if (t.v === 'import') {
      // import 'M'（副作用）
      if (tk[i + 1] && tk[i + 1].t === 'str') { imports.push({ spec: tk[i + 1].v, names: new Set() }); i++; continue; }
      const names = new Set();
      let j = i + 1;
      if (isId(tk[j], 'type')) j++;
      let brace = 0;
      let pendingAs = false;
      let lastId = null;
      for (; j < tk.length; j++) {
        const x = tk[j];
        if (x.t === 'p' && x.v === '{') { brace++; lastId = null; continue; }
        if (x.t === 'p' && x.v === '}') { brace--; if (lastId) names.add(lastId); lastId = null; continue; }
        if (x.t === 'p' && x.v === ',') { if (lastId) names.add(lastId); lastId = null; pendingAs = false; continue; }
        if (x.t === 'id' && x.v === 'as') { pendingAs = true; continue; }
        if (x.t === 'id' && x.v === 'from' && brace === 0) break;
        if (x.t === 'id' && x.v === 'type') continue;
        if (x.t === 'id') {
          if (pendingAs) { lastId = x.v; pendingAs = false; } // `a as b` / `* as ns` 绑的是 b / ns
          else lastId = x.v;
          continue;
        }
        if (x.t === 'p' && x.v === '*') continue;
        if (x.t === 'p' && x.v === ';') { j = tk.length; break; }
      }
      if (lastId && brace <= 0) names.add(lastId);
      if (isId(tk[j], 'from') && tk[j + 1] && tk[j + 1].t === 'str') {
        imports.push({ spec: tk[j + 1].v, names });
        i = j + 1;
      }
      continue;
    }
    if (t.v === 'export') {
      let j = i + 1;
      if (isId(tk[j], 'type')) j++;
      // `export default <本地名>;`（2026-09-08 返工补·必修 4-N-B）：
      // `import { dd } from './defout.js'; export default dd;` 是标准的两句式再导出，
      // 首版整条不进下面那个 `*`/`{` 分支，实测 exit 0（判据 (a) 全盲）。
      // **2026-09-08 第四轮返工**：首版只认「default 后面紧跟一个标识符、再后面就是句末」，
      // 于是 `export default (inner);`（多一对括号）与 `export default inner as any;`（多一个 as）
      // 两种当场穿过去（复核在真建的临时仓库上实测 MISS，本机复验一致）。现在整句先按「句末在哪」
      // 切出来，再看它剥掉括号 / `!` / `as <类型>` 之后是不是**恰好一个标识符**。
      // `export default function/class/new/{…}/5` 都不是再导出（那是就地定义/就地求值），逐个排除。
      if (isId(tk[j], 'default')) {
        const stop = stmtEnd(tk, j + 1);
        const nm = soleReexportName(tk, j + 1, stop);
        if (nm && !DEFAULT_NOT_REEXPORT.has(nm)) {
          localExports.add(nm);
          i = stop - 1;
          continue;
        }
      }
      // `export const pub = <import 进来的名字>;`（2026-09-08 第四轮返工补·必修 4）：
      // 「把 import 进来的名字换个常量名再导出」——本轮夹具自己在 N-A 的 misc-routes 里就写着
      // `export const r2 = inner2;`，而判据当时看不见它。与 `export { X }` 同口径：只把右边那个
      // 名字记进 localExports，它是否真的来自某条 import 由下面 imports ∩ localExports 求交决定。
      // 只认**单个标识符**（允许括号 / `!` / `as <类型>`）；`export const a = f()` / `= x.y` /
      // `= 1, b = inner` 这些一律不认（写进文件头的事实清单）。
      // 今天单独关掉逼不红的两支（第四轮变异实测，如实记）：`tk[j + 1] &&` 是防词流末尾的空守卫
      // （要触发它，文件得正好以 `export const` 结尾＝语法坏掉的文件，夹具造不出）；
      // 上面 `export default` 那条的 `!DEFAULT_NOT_REEXPORT.has(nm)` 也一样——收句改成按括号深度算之后，
      // `export default function foo() {…}` 这类整句里必然带标点，soleReexportName 早就判 null 了，
      // 那张关键字表今天是**纯防御性守卫**（文件头 DEFAULT_NOT_REEXPORT 那行也这么记着）。
      if ((isId(tk[j], 'const') || isId(tk[j], 'let') || isId(tk[j], 'var')) && tk[j + 1] && tk[j + 1].t === 'id') {
        const stop = stmtEnd(tk, j + 1);
        const eq = firstAssign(tk, j + 2, stop);
        const nm = eq < 0 ? null : soleReexportName(tk, eq + 1, stop);
        if (nm) { localExports.add(nm); i = stop - 1; continue; }
      }
      // export * [as ns] from 'M' / export { … } from 'M' / export { … }
      if (isP(tk[j], '*') || isP(tk[j], '{')) {
        const named = [];
        if (isP(tk[j], '{')) {
          let k = j + 1; let pendingAs = false; let lastId = null;
          for (; k < tk.length && !isP(tk[k], '}'); k++) {
            const x = tk[k];
            if (x.t === 'id' && x.v === 'as') { pendingAs = true; continue; }
            if (x.t === 'id' && x.v === 'type') continue;
            if (x.t === 'p' && x.v === ',') { if (lastId) named.push(lastId); lastId = null; pendingAs = false; continue; }
            // `export { a as b }` 取的是**冒号左边**那个 a——它才是本地绑定名，跟 import 侧的名字对得上。
            // 首版写的是 `lastId = pendingAs ? null : x.v`，于是导出侧改名（`export { inner2 as innerPub }`）
            // 整条被丢成 null，判据 (a) 当场瞎（2026-09-08 返工·必修 4-N-A：实测 exit 0）。
            // 它正是语料里 S4-7（`import { inner as outer }; export { outer }`）的镜像——同一件事换个方向写。
            if (x.t === 'id') { if (!pendingAs) lastId = x.v; pendingAs = false; continue; }
          }
          if (lastId) named.push(lastId);
          j = k;
        } else {
          // `*` 这一支：**不许再往前推 j**。下面统一判的是 `tk[j + 1] === 'from'`（`{` 那一支收尾时
          // j 停在 `}`，也就是子句的**最后一个词**），所以这里也得让 j 停在子句最后一个词上：
          //   · `export * from 'M'`      —— j 停在 `*`，tk[j+1] 就是 `from` ✓
          //   · `export * as ns from 'M'` —— tk[j+1] 是 `as` ⇒ j += 2 停在 `ns`，tk[j+1] 是 `from` ✓
          // 上一版写的是 `j++; if (isId(tk[j], 'as')) j += 2;`：`*` 支比 `{` 支**多走一个 j++**，
          // j 落到 `from` 上，`tk[j+1]` 变成那个模块字符串、判定必假——于是 `export * from './x.js'`
          // 与 `export * as ns from './x.js'`（TS 拆模块保住访问面**最标准**的两种再导出写法）
          // 判据 (a) 双盲，拆出件既不并进合并读、又因入边同源（reexportSpecs）被判据 (b) 的
          // `ins.size === 0` 静默跳过（2026-09-08 第五轮返工·样本 N-W/N-X 改前实测 exit 0、两本账双空）。
          if (isId(tk[j + 1], 'as')) j += 2;
        }
        if (isId(tk[j + 1], 'from') && tk[j + 2] && tk[j + 2].t === 'str') { reexportSpecs.add(tk[j + 2].v); i = j + 2; continue; }
        for (const nm of named) localExports.add(nm); // 没有 from：可能是两句式再导出的后半句
        i = j; continue;
      }
    }
  }
  return { imports, reexportSpecs, localExports, dynamic };
}

// ── Python 词法层：按**逻辑语句**读，不按行 ─────────────────────────────────────
/**
 * 把 Python 源码切成逻辑语句：括号未闭合 / 行尾反斜杠时把下一行接上来。
 * 返回 [{ code, comments:[string] }]——code 是剥掉注释与字符串后的代码，comments 是这条语句上的全部注释。
 * `)  # noqa: F401`（noqa 落在收尾括号行）就是靠这一层才认得出的。
 */
export function pyStatements(text) {
  const out = [];
  let cur = null;
  let depth = 0;
  for (const { code, comment } of pyScanLines(text)) {
    if (!cur) cur = { code: '', comments: [] };
    cur.code += (cur.code ? ' ' : '') + code.trim();
    if (comment !== null) cur.comments.push(comment);
    for (const ch of code) { if (ch === '(' || ch === '[' || ch === '{') depth++; else if (ch === ')' || ch === ']' || ch === '}') depth--; }
    if (depth < 0) depth = 0; // 括号在字符串里已被抹平，真出现负数就是代码本身怪，别让它把后面全带偏
    const cont = /\\$/.test(code.trimEnd());
    if (depth === 0 && !cont) { if (cur.code.trim() || cur.comments.length) out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out;
}
/**
 * 逐行扫 Python：把**字符串内容抹成空格**、把注释单独摘出来，三引号串的未闭合状态跨行带着走。
 * 抹字符串不是洁癖：`x = "("` 里那个括号会把「逻辑语句怎么分行」整条带偏——
 * 实测 tools.py（4214 行）在不抹字符串的版本里只切出 947 条语句，
 * `from .wordcount import (  # noqa: F401` 那条因此被并进别的语句里、再导出当场丢一份（engineTools 少一个成员）。
 */
export function pyScanLines(text) {
  // 上游一旦把「读不出来」当成有效文本传下来，这里原先抛的是 `undefined.split`——
  //   那句话读起来像分词器自己有 bug，会把人引去查分词器（2026-09-08 的 70 条红正是这样）。
  //   改成把**实际收到的是什么**说出来：谁传的、传了什么，一眼看得见。
  if (typeof text !== 'string') {
    // #2 断案器：把 readOr 那条「不可能路径」攒下的现场一并倒出来（读的是谁/收到什么/fs 是否被补丁换过）。
    const ev = readAnomalies.length
      ? ' readOr 现场：' + readAnomalies.map((a) => `${a.rel} 收到 ${a.got}${a.fsPatched ? '（fs.readFileSync 已被补丁换掉）' : ''}`).join('；')
      : '';
    throw new TypeError(
      `pyScanLines 收到的不是字符串（实际是 ${Object.prototype.toString.call(text)}）——`
      + '不是分词器的毛病，是上游把「这份文件读不出来」当成了有效文本传下来。'
      + '调用方必须先用 readOr 那条 `== null` 判据挡住再往下走。'
      + ev,
    );
  }
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const out = [];
  let tq = null; // 还没闭合的三引号
  for (const raw of lines) {
    let code = '';
    let comment = null;
    let i = 0;
    if (tq) {
      const k = raw.indexOf(tq);
      if (k < 0) { out.push({ code: '', comment: null }); continue; }
      i = k + 3; code += ' '.repeat(i); tq = null;
    }
    while (i < raw.length) {
      const c = raw[i];
      if (c === '#') { comment = raw.slice(i); break; }
      if (c === '"' || c === "'") {
        if (raw.startsWith(c.repeat(3), i)) {
          const q = c.repeat(3);
          const k = raw.indexOf(q, i + 3);
          if (k < 0) { tq = q; code += ' '.repeat(raw.length - i); i = raw.length; break; }
          code += ' '.repeat(k + 3 - i); i = k + 3; continue;
        }
        let j = i + 1;
        while (j < raw.length) { if (raw[j] === '\\') { j += 2; continue; } if (raw[j] === c) break; j++; }
        code += ' '.repeat(Math.min(j, raw.length) + 1 - i);
        i = j + 1; continue;
      }
      code += c; i++;
    }
    out.push({ code, comment });
  }
  return out;
}
/**
 * 这条语句上的 noqa 覆不覆盖 F401。flake8 语义：
 *   `# noqa`（无码表）＝**禁用全部码**，含 F401；`# noqa: A,B` ＝只禁列出的码，看列表里有没有 F401。
 * 三种改判据前认不出来的写法：`# noqa: E501,F401`（不在第一位）、`)  # noqa: F401`（收尾括号行）、`# noqa`（裸写）。
 */
export function noqaCoversF401(comments) {
  for (const c of comments) {
    const m = /#\s*noqa\b\s*(:\s*([A-Za-z]+[0-9]+(?:\s*,\s*[A-Za-z]+[0-9]+)*))?/i.exec(c);
    if (!m) continue;
    if (!m[2]) return true; // 裸 noqa
    if (m[2].split(',').some((x) => x.trim().toUpperCase() === 'F401')) return true;
  }
  return false;
}
/**
 * 这份 Python 文件的 `__all__` 里列了哪些名字（2026-09-08 第六轮返工·家族扫描补）。
 *
 * 为什么非有它不可：名字一旦列进 `__all__`，ruff / flake8 **就不报 F401** ——所以
 * 「`from .core import X` + `__all__ = ["X"]`」这种再导出**天然不会有 noqa 注释**，
 * 而它是 Python 里与 noqa 并列的另一种标准写法。本仓今天就有一处活的：
 * engine/owlagent_engine/gateway/__init__.py:6-25（`from .core import (…)` + `from .adapters import …`
 * + `__all__ = […]`，一个 noqa 都没有）。上一版判据 (a) 对这一整族全瞎（样本 B06..B10 实测 exit 0）。
 *
 * 怎么认：**先用 pyScanLines 把字符串抹平**、判「这一行是不是一条 `__all__` 赋值语句的开头」
 * （`__all__ = […]` / `__all__: list[str] = […]` / `__all__ += […]` / `__all__.extend([…])`），
 * 再回到**原始行**上把引号里的名字取出来。抹平那一步是关键：控制组 B17
 * （`DOC = "__all__ = [\"FA\"]"`——`__all__` 只出现在一个字符串里）那一行抹完之后不以 `__all__` 起头，
 * 不会被误当成真的 `__all__`。
 *
 * ── 两张**事实清单**（逐条真造样本跑过；这不是「除此之外都覆盖了」，是「跑过的就这些」）──
 *
 * **已知能接住**（每条后面是守着它的样本编号）：
 *   · `__all__ = ["X"]` 单行（V1）／多行列表（V2）；
 *   · `__all__: list[str] = ["X"]`（带 PEP 526 注解，正则里 `(?::[^=]*)?` 那一段）；
 *   · `__all__ = "X",`（裸元组，不带方括号）；
 *   · `__all__ += ["X"]`（V6）／`__all__.extend(["X"])`（V7）／`__all__.append("X")`（V8）／
 *     `__all__.insert(0, "X")`（V9，`insert` 的第一个实参是数字、取名字那条正则只认引号里的标识符，天然跳过）；
 *   · **2026-09-09 收官接力轮补的三种**（改前逐条实测 MISS，跑手 `<scratchpad>/p9end/pyprobe.mjs`）：
 *     `import os; __all__ = ["X"]`（同一物理行上分号接两条语句，V10）／`(__all__) = ["X"]`（名字被括号包住，V11）／
 *     `__all__[0:0] = ["X"]`、`__all__[len(__all__):] = ["X"]`（下标/切片赋值往里插，V12）；
 *   · `__all__ = __all__ + ["X"]`、`__all__ .append("X")`（点号前有空格）、`__all__ = list(("X",))`、
 *     `__all__ = ["X"] if COND else []`——名字是字面量、行首又是 `__all__`，跑过都认得出；
 *   · 反斜杠续行、括号跨行；
 *   · `__all__` 三个字只出现在字符串/文档字符串里时**不**当成真的 `__all__`（控制组 C16——
 *     判定走的是 pyScanLines 抹平之后的行，取名字才回到原始行）。
 *
 * **已知接不住**（2026-09-09 收官轮逐条实测；下一个人别再把它读成「只剩这几条」，
 * 它是「今天试过、确实接不住的那些」，试出新的就往这张表上加）：
 *   · 名字不是字面量的一切写法：`__all__ = [*core.__all__]`、`__all__ = list(NAMES)`、
 *     `__all__ = [f"{p}_x" for p in …]`、`__all__ = NAMES`；
 *   · 在**函数体里**改 `__all__`（判定要求这一行以 `__all__` 顶格起头，缩进过的照样命中，
 *     但 `globals()["__all__"] = …` 这种压根不以 `__all__` 起头的认不出）；
 *   · `setattr(mod, "__all__", […])` / `globals().update(__all__=…)` 这类反射写法；
 *   · 把名字**从** `__all__` 里去掉的写法（`.remove` / `.pop` / `del __all__[0]`）——判定只往里加名字，
 *     多算一个名字是往**红**的方向错（判据 (a) 会多认一条再导出），不往绿错。
 *     （**注意 `__all__[0:0] = […]` 这种往里插的切片赋值今天认得出**，见上表；上一版这行把「切片赋值」
 *     整个归进接不住，那句只对去名字的那一半成立，已更正。）
 *   · **会认错的一处（往多算名字、即往红那侧错）**：`__all__ == ["X"]` 这种写在行首的**比较**式，
 *     判定正则里 `\+?=` 会命中 `==` 的第一个等号，于是被当成一条赋值语句、把 "X" 也收进来。
 *     实测过、刻意不改：往红的方向错，且 `if __all__ == […]`（带 `if` 前缀）不受影响（控制组 C18 钉着）。
 *   本仓今天一条都没用上这些写法（跑过 grep：engine 树下只有 gateway/__init__.py 一处 `__all__`，
 *   是写死的字符串列表）。
 */
/**
 * 「这一段是不是一条往 `__all__` 里加名字的语句」——判定正则单独拎出来，跟读的地方只有一处。
 * 认四种形状：`__all__ = / += […]`（可带 PEP 526 注解）、`__all__[<下标或切片>] = […]`、
 * `__all__.extend/append/insert(…)`，以及**名字被括号包住**的 `(__all__) = […]`。
 * 后两种（下标/切片赋值、括号）是 2026-09-09 收官接力轮补的，改前逐条实测 MISS。
 */
const PY_DUNDER_ALL_STMT = /^\s*\(?\s*__all__\s*\)?\s*(?::[^=]*)?(?:\[[^\]]*\]\s*=|\+?=|\.\s*(?:extend|append|insert)\s*\()/;
export function pyDunderAll(text) {
  const names = new Set();
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const scanned = pyScanLines(text);
  let depth = 0;
  let inside = false;
  for (let i = 0; i < scanned.length; i++) {
    const code = scanned[i].code;
    // 判定按**分号分段**逐段试（2026-09-09 收官接力轮补）：`import os; __all__ = ["X"]` 这种把两条语句
    // 写在同一物理行上的写法，整行拿去试的话不以 `__all__` 起头 ⇒ 认不出（改前实测 MISS）。
    // 在**抹平后**的行上分段是安全的：字符串内容已经被 pyScanLines 抹成空格，分号不可能来自字符串里。
    if (!inside && code.split(';').some((seg) => PY_DUNDER_ALL_STMT.test(seg))) inside = true;
    if (!inside) continue;
    // 取名字要回到**原始行**上：pyScanLines 把字符串内容抹成了空格，抹完就没有名字可取了。
    for (const m of (lines[i] || '').matchAll(/['"]([A-Za-z_]\w*)['"]/g)) names.add(m[1]);
    for (const ch of code) { if (ch === '(' || ch === '[' || ch === '{') depth++; else if (ch === ')' || ch === ']' || ch === '}') depth--; }
    if (depth < 0) depth = 0;
    if (depth === 0 && !/\\$/.test(code.trimEnd())) inside = false;
  }
  return names;
}

// 与 WALK_EXTS 对齐（2026-09-08 第五轮）：走树收得到、解析却解析不到，等于入边照样丢。
// **`.d.ts` 是第五轮返工补的**：走树时 `endsWith('.ts')` 本来就收得到它当候选，可这份清单里没有它
// ⇒ `import type { X } from './dpart'` 解析不到 ⇒ 入边恒空 ⇒ 被 `ins.size === 0` 静默跳过
// （样本 N-Z 改前实测 exit 0）。上一版台账 ⑬ 写着「`.d.ts` 走 `.ts` 那条本来就收得到」——
// 那句只对了走树那一半，解析这一半是假的，已一并更正。放在 `.ts/.tsx` 之后＝同名时源码优先于声明文件。
// **这份清单的顺序射程有多大**（2026-09-08 第六轮返工按复核的实测更正——上一轮报告里写的是
// 「只有同名 `x.d.ts` 与 `x.mts` 并存时才可能变」，那句是假的）：`.d.ts` 排在第 3 位，
// 也就是排在 `.mts/.cts/.vue/.js/.mjs/.cjs/.jsx` **全部之前**，所以同名 `.d.ts` 与**其后任一后缀**并存时
// 解析目标都是 foo.d.ts（实测 `foo.d.ts` + `foo.js` 并存、spec `'./foo'` → 得到 foo.d.ts；`bar.d.ts` + `bar.vue` 同理）。
// **2026-09-09 收官轮更正一处署名**：上一版这里写着「HEAD 版得到 foo.js」——不成立。`.d.ts` 是**第五轮**
// 就落进这份清单的，今天的 HEAD 与现版逐字相同、实测七种并存情形结果一样。上一版把 rev5 复核里
// 「补 `.d.ts` 之前」那组对照原样搬进了注释、却写成「HEAD 版」。结论（真仓库 +0−0）不受影响。
// 解析目标一改，原文件的入边就归零、会被 `ins.size === 0` 静默跳过。
// 今天三棵树里只有 apps/frontend/src/env.d.ts 一份 `.d.ts` 且没有同名兄弟，所以真仓库 +0−0
// （第五轮与第六轮各独立复算过一次）。
const TS_RESOLVE_EXTS = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.vue', '.js', '.mjs', '.cjs', '.jsx'];
/** 把一条相对/别名引用解析成仓库相对路径（解析不到返回 null——如实报不出来，不猜）。 */
export function resolveModule(root, fromRel, spec) {
  let base;
  if (spec.startsWith('@/')) base = 'apps/frontend/src/' + spec.slice(2);
  else if (spec.startsWith('.')) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  // 提前放行台账 ⑭：裸包名指向 node_modules，不是本仓文件。代价——tsconfig 里再加别的路径别名时
  // 那些入边整条看不见；2026-09-08 跑过 grep，全仓今天只有 `@/` 一个别名
  // （apps/frontend/tsconfig.json:17 的 `"paths": { "@/*": ["src/*"] }` + vite.config.ts:11 的
  //  `alias: { '@': …/src }`，两处一致；第五轮返工·第 5 棒当天复跑过这条 grep，仍是这一个别名）。
  // **这条早退是判据 (a) 与 (b) 共用的下游**：本轮把 `export * from` 认出来之后，样本 B2-1
  // （`export * from '@shared/aliased'`）实测仍 exit 0——**判据认出来了、这里落不到文件上**，
  // 拆出件照样没并进合并读。所以这条代价不是「理论上」，今天就有一条能走通的路，如实记着。
  else return null;
  const cands = [];
  if (/\.(vue|ts|tsx|mts|cts|js|mjs|cjs|jsx)$/.test(base)) cands.push(base);
  if (base.endsWith('.js')) cands.push(base.slice(0, -3) + '.ts', base.slice(0, -3) + '.tsx', base.slice(0, -3) + '.d.ts');
  for (const ext of TS_RESOLVE_EXTS) cands.push(base + ext);
  // 目录 import：**逐个后缀试 index**（2026-09-08 第五轮返工改）。上一版只写死 `base + '/index.ts'`，
  // 于是 `index.tsx` / `index.vue` / `index.mjs` 这些完全正常的写法一律解析不到——前端三族的拆出件
  // 全住在 components/ 与 utils/ 下，`.tsx`/`.vue` 的 index 是常规写法。样本 N-AA（拆进
  // `chat/inner/index.tsx`、两个成员 `import { ix } from './inner'`）改前 exit 0，
  // 而只把它换成 `index.ts` 的对照 N-AAb 当场红——**只差一个 x**。
  for (const ext of TS_RESOLVE_EXTS) cands.push(base + '/index' + ext);
  for (const c of cands) if (fileExists(root, c)) return c;
  // 提前放行台账 ⑮：候选后缀逐个试完仍找不到 ⇒ 如实报不出来、不猜。往绿错（少记一条入边），
  // 射程完全由上面那三份后缀清单决定（WALK_EXTS / TS_RESOLVE_EXTS / 那条正则，语料 X2/X2b/X2c 钉着）。
  return null;
}

const isPy = (rel) => rel.endsWith('.py');

/**
 * `from .a.b import …` → 同包路径 `a/b.py`，**再试 `a/b/__init__.py`**（2026-09-08 第五轮返工补）。
 * 上一版只拼 `<dotted>.py`，于是「把一片拆成一个子包」这种 Python 里最常见的拆法之一**永远够不着**：
 * 包目录既拿不到入边、也当不了再导出目标（样本 N-Y：拆进 `newpkg/__init__.py`、两个成员
 * `from .newpkg import pkgthing`，改前闸 exit 0——入边恒空，被 soleInEdgeCandidates 的
 * `ins.size === 0` 那条静默跳过）。本仓 engine/owlagent_engine/ 下今天就有 gateway/rpa/runtime/tooling
 * 四个包目录住在成员目录的子目录里，它们的 `__init__.py` 早就在候选走树范围内、只差入边这一口。
 * 顺序是「先模块后包」＝ Python 自己的解析顺序（同名时模块优先）。
 */
function pyRelTarget(root, dir, dotted) {
  const stem = dir + '/' + dotted.split('.').join('/');
  for (const t of [stem + '.py', stem + '/__init__.py']) if (fileExists(root, t)) return t;
  // 提前放行台账 ㉔：两条候选都不在盘上 ⇒ 如实报不出来、不猜（跨包、第三方包、还没建的模块）。
  return null;
}
/**
 * 一条 Python import 里的**点前缀**代表往上走几层包：`.x` ＝本包、`..x` ＝上一层包、`...x` ＝再上一层。
 * 返回那一层的目录（走过头返回 null）。
 * 2026-09-08 第五轮返工补：上一版的两条正则一个写死 `^from\s+\.([\w.]+)`（一个点）、一个写死
 * `^from\s+\.\s+import`（正好一个点），于是 `from .. import tools` 与 `from ..pkg import X` 两种
 * **一条入边都不记**——本仓 engine/owlagent_engine/rpa|runtime|tooling 下今天就有 14 处这种写法
 * （`from .. import tools as _tools` 等）。入边丢了不是小事：判据 (b) 要的是「全树上每条入边都来自
 * 本族成员」，丢掉族外那条会把共享件误当拆出件（往红错、噪音），而丢光最后一条会让 `ins` 变空、
 * 被 soleInEdgeCandidates 的 `ins.size === 0` 那条**静默跳过**（往绿错、真放行）。
 */
function pyUpDir(dir, dots) {
  let d = dir;
  for (let i = 1; i < dots; i++) { const k = d.lastIndexOf('/'); if (k < 0) return null; d = d.slice(0, k); }
  return d;
}
/**
 * Python 的**绝对包内导入**（`from owlagent_engine.x import Y` / `import owlagent_engine.x`）落到哪份文件。
 * 只认「本文件所在的那个顶层包」这一种：从 SCAN_TREES 里挑出 rel 所属的那棵树，树的最后一段就是包名。
 * 2026-09-08 第五轮返工补：本仓今天有 1 处真的这么写（studio.py:23 `from owlagent_engine import brandstyle`），
 * 上一版一条入边都不记。认不出的（跨包、第三方包）照旧返回 null——那不是本包的边。
 */
function pyAbsTarget(root, rel, dotted) {
  for (const tree of SCAN_TREES) {
    if (!rel.startsWith(tree + '/')) continue;
    const pkg = tree.slice(tree.lastIndexOf('/') + 1);
    const parts = dotted.split('.');
    if (parts[0] !== pkg) return null;
    return pyRelTarget(root, tree, parts.slice(1).join('.'));
  }
  return null;
}

/**
 * **一条 Python import 语句落到哪几份文件——判据 (a) 与判据 (b) 共用的唯一真源**
 * （2026-09-08 第五轮返工新建）。
 *
 * 为什么非归一不可：上一轮只把「几个点 / 点后是包目录 / 绝对包内导入」三种形状补进了 `importsOf`
 * （入边那一侧），`directReexports`（再导出那一侧、也就是**真把文件并进合并读**的那一半）原地不动，
 * 还是那条写死一个点的老正则 `/^from\s+\.([\w.]+)\s+import\s/`。后果实测：子包族长写
 * `from .. import upmod  # noqa: F401` 时——判据 (a) 匹配出 `m[1]='.'`、拼出 `dir//.py` 必不存在，
 * 判据 (b) 又因目标不在成员目录里够不着——**从两条判据中间穿过去**（样本 N-AC 改前 exit 0）。
 * 「同一逻辑只留一处真源」，所以这里抽成一处，两边同调。
 *
 * 返回 `{ hasModuleSeg, modTargets, nameTargets }`：
 *   · `hasModuleSeg` —— 点后面有没有那截模块路径（`from . import X` 是没有的）；
 *   · `modTargets`   —— 模块路径本身指向的文件（`from .a.b import X` → `a/b.py`，退而求其次 `a/b/__init__.py`）；
 *   · `nameTargets`  —— import 后面那串名字**当子模块**时指向的文件（`from .rpa import store` → `rpa/store.py`）。
 * 两本分开返回不是洁癖：判据 (a) 只认「摊平名字的那种再导出」，`from . import X`（再导出的是**模块对象**）
 * 按文件头写明的取舍**刻意不算**——把它也算进去，engineTools 会凭空多出 fsafety.py / brandstyle.py 两个
 * 被全仓多处 import 的共享件，正向闸 `assert.ok(src.includes(X))` 的判定面跟着变大（那是放松门禁，铁律 0）。
 * 所以 (a) 只取 `modTargets`（且要求 `hasModuleSeg`），(b) 两本全收（少收一本就是少记一条入边）。
 */
// 不导出：它是本文件内部的解析真源，两条判据都在本文件里调它；导出就得同步维护
// _source-families.d.mts 那份声明（那不是本卡的文件），且外面没有一处需要它。
function pyImportTargets(root, rel, code) {
  const dir = path.posix.dirname(rel);
  const modTargets = [];
  const nameTargets = [];
  const m = /^from\s+(\.*)([\w.]*)\s+import\s+(.+)$/.exec(code);
  if (m) {
    const dots = m[1].length;
    const mod = m[2];
    const names = m[3].replace(/[()*]/g, ' ').split(',')
      .map((p) => p.trim().split(/\s+as\s+/)[0].trim()).filter((n) => /^\w+$/.test(n));
    // 本地绑定名与两个再导出标记（2026-09-08 第六轮返工·家族扫描补）：
    //   · localNames —— 有 `as` 就是 `as` 后面那个（`__all__` 里列的是它）；
    //   · star       —— `from .m import *`：整包摊平到本文件的访问面上；
    //   · sameAsAlias —— PEP 484 的冗余别名 `from .m import X as X`＝显式再导出（类型检查器的约定，
    //     写成这样 ruff/flake8 同样不报 F401，所以这种写法天然也没有 noqa）。
    const localNames = [];
    let star = false;
    let sameAsAlias = false;
    for (const raw of m[3].replace(/[()]/g, ' ').split(',')) {
      const piece = raw.trim();
      if (!piece) continue;
      if (piece === '*') { star = true; continue; }
      const parts = piece.split(/\s+as\s+/).map((x) => x.trim());
      if (!/^\w+$/.test(parts[0])) continue;
      const local = parts[1] && /^\w+$/.test(parts[1]) ? parts[1] : parts[0];
      if (!localNames.includes(local)) localNames.push(local);
      if (parts[1] && parts[1] === parts[0]) sameAsAlias = true;
    }
    const push = (arr, t) => { if (t && !arr.includes(t)) arr.push(t); };
    if (dots > 0) {
      // 提前放行台账 ㉖：`pyUpDir` 走过头（点比目录层数还多）⇒ 那不是本包的边，如实报不出来。
      const base = pyUpDir(dir, dots);
      if (base !== null) {
        if (mod) {
          push(modTargets, pyRelTarget(root, base, mod));
          for (const n of names) push(nameTargets, pyRelTarget(root, base, mod + '.' + n));
        } else {
          for (const n of names) push(nameTargets, pyRelTarget(root, base, n));
        }
      }
    } else if (mod) {
      push(modTargets, pyAbsTarget(root, rel, mod));
      for (const n of names) push(nameTargets, pyAbsTarget(root, rel, mod + '.' + n));
    }
    // 提前放行台账 ㉗：`from  import X`（既没点也没模块段）不是合法 Python，两本都空。
    return { hasModuleSeg: !!mod, modTargets, nameTargets, localNames, star, sameAsAlias };
  }
  // `import .x` 不是合法 Python（相对导入只有 from 形态），但 `import owlagent_engine.x` 是。
  const mi = /^import\s+([\w.]+)/.exec(code);
  if (mi) {
    const t = pyAbsTarget(root, rel, mi[1]);
    if (t) modTargets.push(t);
    // `import owlagent_engine.x` 绑进来的是**模块对象**、不是摊平的名字，所以三个再导出标记都空
    // （它今天靠 noqa 那一支被认成再导出，样本 B13）。
    return { hasModuleSeg: true, modTargets, nameTargets, localNames: [], star: false, sameAsAlias: false };
  }
  // 提前放行台账 ㉘：这条语句根本不是 import（绝大多数语句都走这里）。
  return { hasModuleSeg: false, modTargets, nameTargets, localNames: [], star: false, sameAsAlias: false };
}

/**
 * 一个文件**直接**再导出了哪些文件（仓库相对路径，去重、按出现顺序）。
 * Python：带 noqa（覆盖 F401）、**且点后面有模块段**的 `from <点…><模块> import …`——按**逻辑语句**判，
 *     不按行；点的级数不限（`.a` / `..a.b` / 绝对写法 `from owlagent_engine.a import X` 一并认，
 *     解析归一到 pyImportTargets）。没有模块段的 `from <点…> import X`（模块对象再导出）刻意不认，
 *     理由见文件头的事实清单。
 * TS：`export … from 'M'`（含 `export *` / `export * as ns` / `export type`——**`export *` 那两种是
 *     2026-09-08 第五轮返工才真正认出来的**：上一版这行注释就这么写着，实测 directReexports 对它们
 *     返回 `[]`，注释是假的，根因是 `*` 支比 `{` 支多走一个 j++，见那一处的说明），
 *     **以及两句式**——`import { X } from 'M'` 之后另有一句 `export { X }`（本仓现存 ≥5 处：
 *     chat/routes.ts 的 pickKnowledgeForChat / buildKnowledgeBlock、skills/store.ts 的 match-core 与 package
 *     再导出、channels/wechat-gateway.ts 的 buildProviders）。
 *     本地定义的名字被 `export { … }` 导出（没有 import 绑定）不算再导出——夹具 C4 就是这个形态，
 *     **本仓的真实例是 `apps/backend/src/chatlog/store.ts`**：`:81` 本地定义 `const PLATFORM_LABELS = {…}`、
 *     `:146` 一句 `export { PLATFORM_LABELS };`，而该文件的 import 区（`:1-3`）只有 strbits 与 task-store，
 *     没有同名 import。（另一处同形：`apps/backend/src/bigdata/store.ts:60` 定义 `LEAD_FIELD_KEYS` + `:484` 导出。）
 *     2026-09-08 第四轮返工实测的射程写清楚：扫的是 apps/backend/src + apps/frontend/src + apps/backend/test
 *     三棵树下的 620 份 .ts/.tsx/.mts/.cts/.vue，取每一处不带 `from` 的 `export { … }` 里的名字，
 *     看它在同文件里是 import 进来的还是本地定义的——**这个射程里数出 2 处**，就是上面两处。
 *     （上一轮这里写的是「本仓今天一个实例都没有」，那是没跑就写的总断言，复核当场推翻。）
 *     再往前一版的注释举的 `chat/routes.ts:98 的 resolveBrandStyle` 则是**说反了**：那一处恰恰是标准
 *     两句式再导出（:62 `import { resolveBrandStyle } from './brand-style.js';` + :98 `export { resolveBrandStyle };`），
 *     brand-style.ts 今天正是靠这一对被自动并进 chatFamily 的。
 *
 * **2026-09-08 第四轮返工补的三种形态**（复核在真建的临时仓库上逐条实测 MISS，本机复验一致）：
 *     `export const pub = <import 进来的名字>;`（换个常量名再导出——本轮夹具自己在 N-A 的 misc-routes 里
 *     就写着 `export const r2 = inner2;`）、`export default (inner);`（括号）、`export default inner as any;`（as）。
 *     顺带一起认的还有 `export let/var`、`export default inner!`。
 * **仍然不认的（实测过的事实，不是「除此之外都覆盖了」）**：右边不是单个标识符的一切写法——
 *     `export const a = f(inner);`、`export const a = ns.inner;`、`export const a = 1, b = inner;`、
 *     `export const { a } = mod;`、`export const a = cond ? inner : other;`。
 */
export function directReexports(root, rel) {
  const txt = readOr(root, rel);
  if (txt == null) return [];   // 用 == 不用 ===：undefined 也得挡（那 70 条崩溃就是从这儿漏下去的）
  const out = [];
  if (isPy(rel)) {
    // 本文件 `__all__` 里列了哪些名字——「摊到对外访问面上」这一族的第二种标记，只算一次。
    const dunderAll = pyDunderAll(txt);
    for (const st of pyStatements(txt)) {
      const g = pyImportTargets(root, rel, st.code.trim());
      // 提前放行台账 ⑰：这条 import **没有任何再导出标记** ⇒ 不算再导出（那是判据 (a) 的定义，不是放行）。
      // 「怎么把子模块的名字摊到族长的对外访问面上」这一族，2026-09-08 第六轮返工逐个真造样本跑过一遍，
      // 今天认下面四种（上一版只认第一种，后三种整族全瞎，样本 B06..B12 实测 exit 0）：
      if (!(
        noqaCoversF401(st.comments)                              // ① 覆盖 F401 的 noqa（含裸 noqa、码表里不在第一位、落在收尾括号行）
        || g.localNames.some((n) => dunderAll.has(n))            // ② 名字列进了本文件的 __all__（列进去就不报 F401 ⇒ 这种写法天然没有 noqa）
        || g.sameAsAlias                                         // ③ PEP 484 的冗余别名 `from .m import X as X`（同样不报 F401）
        || g.star                                                // ④ `from .m import *`（整包摊平到本文件的访问面上）
      )) continue;
      // 提前放行台账 ㉕（2026-09-08 第五轮返工补·上一轮这一处一个字都没进台账）：
      // 没有模块段的 `from . import X  # noqa: F401` 再导出的是**模块对象**、名字没摊平到族长的
      // 访问面上，按文件头写明的取舍不算再导出（算进来会把全仓共享件塞进合并读、放大正向闸判定面）。
      // 上一版这处写的是 `const m = /^from\s+\.([\w.]+)\s+import\s/.exec(...); if (!m) continue;`
      // ——一个点写死，`from ..` 与绝对写法一并丢，而这条 continue 在 23 条台账里一条都没有。
      if (!g.hasModuleSeg) continue;
      // 只取 modTargets：名字当子模块那一支（`from .pkgdir import pkgpart`）同样是模块对象再导出，
      // 与上面一条同口径排除；它由判据 (b) 的入边那一侧兜着（样本 R4 实测红在 (b) 上）。
      for (const t of g.modTargets) out.push(t);
    }
  } else {
    const { imports, reexportSpecs, localExports } = tsStatements(jsTextOf(rel, txt));
    for (const spec of reexportSpecs) { const t = resolveModule(root, rel, spec); if (t) out.push(t); }
    for (const im of imports) {
      // 提前放行台账 ⑱：这条 import 进来的名字**一个都没被再导出** ⇒ 它不在族长的对外访问面上，
      // 是普通依赖不是再导出。控制组 C4（本地定义的名字被 `export {}`）钉着必须放行。
      if (![...im.names].some((n) => localExports.has(n))) continue;
      const t = resolveModule(root, rel, im.spec);
      if (t) out.push(t);
    }
  }
  return [...new Set(out)];
}

/** 再导出的**传递闭包**（含族长自己）。二级再导出（tools → mediatools → mediaassets）就靠这一层。 */
export function reexportClosure(root, rootRel) {
  const seen = new Set([rootRel]);
  const stack = [rootRel];
  while (stack.length) {
    for (const t of directReexports(root, stack.pop())) {
      if (!seen.has(t)) { seen.add(t); stack.push(t); }
    }
  }
  return [...seen];
}

// ── 判据 (b)：同族入边 ────────────────────────────────────────────────────────
/**
 * 走树时跳过的目录名——**逐条署名**（2026-09-08 第五轮返工；跳过＝这一片里的文件既不当候选、也不当入边来源，
 * 那就是一条提前放行，说不出理由的不许留）：
 *   · `node_modules` / `dist` —— 第三方包与构建产物，**不是产品源码**，一个族成员都不可能住在里面；
 *   · `__pycache__` —— 只装 `.pyc`，下面 WALK_EXTS 本来就一个都不收，跳它纯为省一次 readdir；
 *   · `.git` —— 版本库内部对象，同上。
 * **删掉了原来的 `tests` / `test` 两条**：SCAN_TREES 是三棵**产品源码树**（两个 apps 的 src、engine/owlagent_engine），
 * 「把一片拆进 src 下一个叫 test/ 的目录」恰恰是这道闸该抓的漏读，跳过它等于给这种拆法开一条整片放行。
 * 删前先跑了总断言（不是拍脑袋）：`find apps/frontend/src apps/backend/src engine/owlagent_engine -type d
 * -name test -o -name tests` **今天一个都没有**，所以删掉零漂移（实测：候选仍是 55 份、台账不动）；
 * 语料 X1（把拆出件放进 `chat/test/` 让两个成员 import 它）改前 exit 0、改后当场红。
 */
const WALK_SKIP = new Set(['node_modules', 'dist', '__pycache__', '.git']);
/**
 * 走树时收哪些后缀。`.mjs` / `.cjs` / `.jsx` 是 2026-09-08 第五轮补的——上一版收不到它们，
 * 于是「把一片拆成隔壁的 `inner.mjs`」既不当候选（判据 (b) 看不见）、也不当入边来源
 * （它 import 谁都不算数），整片放行（语料 X2 改前 exit 0）。
 * 同样先跑了总断言：三棵产品树下今天 `.mjs/.cjs/.jsx/.js` **一份都没有**，所以补上零漂移。
 * 收得多只会让候选变多＝往红的方向错，不会放松门禁（铁律 0）。
 */
const WALK_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.vue', '.js', '.mjs', '.cjs', '.jsx', '.py'];
function walk(root, relDir, out) {
  let entries;
  // 提前放行台账 ⑪：目录读不到就少收一片——**这一条往绿错、是真放行**，今天没有更好的兜底
  // （把整棵树判红＝一次权限抖动就全仓红）。代价如实记：三棵树读不到时判据 (b) 会静默少报。
  try { entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const rel = relDir + '/' + e.name;
    if (e.isDirectory()) { if (!WALK_SKIP.has(e.name)) walk(root, rel, out); }
    else if (WALK_EXTS.some((x) => e.name.endsWith(x))) out.push(rel);
  }
  return out;
}

/**
 * 一个文件 import 了哪些同树文件（含 Python 的 `from .x import` / `from . import x`、TS 的动态 import）。
 * 走词法：注释里、字符串里的 import 一律不算——正则版实测会把注释行里的 `from './ghost.js'`
 * 记成真入边（夹具 C6），而一条假入边落在非成员身上就会让判据 (b) 当场闭嘴。
 */
function importsOf(root, rel) {
  const txt = readOr(root, rel);
  if (txt == null) return [];   // 用 == 不用 ===：undefined 也得挡（同 directReexports）
  const out = new Set();
  if (isPy(rel)) {
    // 入边这一侧**两本目标全收**（少收一本就是少记一条入边，而入边丢光会让 `ins.size === 0`
    // 那条静默跳过整片放行）：点后面那截模块路径、以及 import 后面的名字当子模块的那一支
    // （`from .rpa import store` → rpa/store.py，rpa 是包目录、rpa.py 不存在）。
    // 解析归一到 pyImportTargets（判据 (a) 与 (b) 共用的那一处真源）。
    for (const st of pyStatements(txt)) {
      const g = pyImportTargets(root, rel, st.code.trim());
      for (const t of [...g.modTargets, ...g.nameTargets]) out.add(t);
    }
    return [...out];
  }
  const { imports, reexportSpecs, dynamic } = tsStatements(jsTextOf(rel, txt));
  for (const s of [...imports.map((x) => x.spec), ...reexportSpecs, ...dynamic]) {
    const t = resolveModule(root, rel, s);
    if (t) out.add(t);
  }
  return [...out];
}

const graphCache = new Map();
/** 全树入边表：文件 → 引用它的文件集合。三棵产品源码树一起算（只算同目录会把「隔壁也在用」漏掉）。 */
export function inEdgeMap(root) {
  if (graphCache.has(root)) return graphCache.get(root);
  const files = [];
  for (const tree of SCAN_TREES) walk(root, tree, files);
  const map = new Map();
  for (const f of files) {
    for (const d of importsOf(root, f)) {
      if (!map.has(d)) map.set(d, new Set());
      map.get(d).add(f);
    }
  }
  graphCache.set(root, map);
  return map;
}

/**
 * 判据 (b) 的候选：住在**任一已声明成员所在目录、或它的子目录**里、且全树入边非空、
 * **每一条入边都来自本族成员**的模块。
 * 为什么候选范围不是「族长同目录」：前端三族的拆出件全在子目录（components/chat/、utils/）里，
 * 只看族长同目录对它们一个都发现不出来——而那正是拆得最狠的三族。
 * 为什么不是「入边恰好一条」：那是 2026-09-07 首版写法，与判据自述不符，同族两个成员同时 import
 * 一份拆出件时全盲（夹具 S1/S1b/S1py 实测改前退出码 0）。
 * 为什么 2026-09-08 又从「成员所在目录」放宽到「及其子目录」（递归 walk）：
 *   「顺手新建个子目录再把一片拆进去」是最常见的拆法之一，而首版对它**全盲**——
 *   实测把一份拆出件放到 apps/backend/src/chat/first/inner.ts、让 routes.ts 与 misc-routes.ts
 *   两个成员都 import 它，闸 exit 0（既没并、也没进台账）；同一份放回 chat/ 下就当场红
 *   （语料 N-C）。放宽后真仓库新冒出来的候选一律按老规矩挂账（写明理由），不自动并入。
 */
export function soleInEdgeCandidates(root, fam) {
  // 成员＝合并读清单的**全集**（含判据 (a) 自动并入的）：已经并进来的文件不该再出现在「没并」的台账里。
  const members = new Set(familyFilesOf(fam, { root, baseOnly: false }));
  const dirs = new Set([...members].map((m) => path.posix.dirname(m)));
  const inEdges = inEdgeMap(root);
  const out = [];
  const files = [];
  for (const d of dirs) walk(root, d, files); // 递归：连子目录一起收（WALK_SKIP 里的 node_modules/dist/… 照旧跳过）
  for (const f of [...new Set(files)].sort()) {
    // ── 提前放行台账 ㉑（三条 continue，逐条署名）──────────────────────────────────
    // 已经并进合并读的，不该再出现在「没并」的台账里。
    if (members.has(f)) continue;
    const ins = inEdges.get(f);
    // 全树一处都没 import 它 ⇒ 它进不了任何调用链，报出来等于把每份死文件都点一遍（正向对照 X7）。
    // **这条放行的安全性完全取决于 importsOf 的完备度**：2026-09-08 第五轮返工补上三种 Python 入边
    // （多级相对 / 点后是包目录 / 绝对包内导入）之前，真仓库有 15 份拆出件的入边被丢光、正是从这条缝里
    // 静默漏掉的（候选 55 → 69）。反例 X3/X4/X5 守着「入边别再漏」，两头一起看这条才成立。
    if (!ins || ins.size === 0) continue;
    const all = [...ins];
    // 有族外在用它 ⇒ 是跨目录共享件、不是拆出件（判据自述）。控制组 C3/X6 钉着必须放行。
    if (!all.every((x) => members.has(x))) continue;
    out.push({ file: f, importer: all.sort()[0] });
  }
  return out;
}

// ── 组装 ─────────────────────────────────────────────────────────────────────
/**
 * 验收专用开关：置 1 时 familyFiles **只返回 base**（extra 与自动发现的新成员都不并）——
 * 也就是原封不动地退回今天 regression-helpers.ts 的行为。
 * 用途只有一个——「喂绿检查」：全量套件跑两趟（一趟带新成员、一趟不带），两趟都绿。
 * 这一趟证明的是「新并进来的文件对**现存**正向闸不承重」；它**不**证明「并进来没放松门禁」——
 * 后者要另查（抽各套件里的 assert.match/includes，看有没有哪一条是靠新成员才命中的），
 * 2026-09-08 返工时按后一个方向查过一遍，见 docs/upgrade-plan.md 的 P9 段。
 * 它绝不该留在任何环境里：scripts/source-families-gate.mjs 探到它被设置会当场判红。
 */
export const BASE_ONLY_ENV = 'OWLAGENT_FAMILY_BASE_ONLY';

const listCache = new Map();
/**
 * 一族的有序文件清单（仓库相对路径）。
 *   base（原序，允许重复）→ extra（登记顺序）→ 自动发现的新成员（路径稳定排序、一律追加在末尾）。
 * 追加在末尾是硬要求：跨行窗口正则的命中范围只跟前缀有关，插进中间就等于无声改动了闸的松紧。
 */
export function familyFiles(id, opts = {}) {
  const fam = byId.get(id);
  if (!fam) throw new Error(`source-families：没有登记过的族「${id}」`);
  return familyFilesOf(fam, opts);
}

/**
 * 同上，但直接吃一个 family 对象——门禁跑夹具时用（夹具会带一份自己的登记册，见
 * scripts/source-families-gate.mjs 的 --families）。只有**登记册里那一份**走缓存：
 * 夹具的族每趟现算，免得两份同名的族互相串味。
 */
export function familyFilesOf(fam, opts = {}) {
  const root = opts.root || REPO_ROOT;
  const baseOnly = opts.baseOnly !== undefined ? !!opts.baseOnly : process.env[BASE_ONLY_ENV] === '1';
  const cacheable = byId.get(fam.id) === fam;
  const key = [root, fam.id, baseOnly ? 1 : 0].join('|');
  if (cacheable && listCache.has(key)) return listCache.get(key).slice();
  const out = [...fam.base];
  if (!baseOnly) {
    out.push(...(fam.extra || []).map((e) => e.file));
    const declared = new Set(out);
    const dropped = new Set((fam.drop || []).map((d) => d.file));
    const found = reexportClosure(root, fam.root).filter((f) => !declared.has(f) && !dropped.has(f));
    out.push(...found.sort());
  }
  if (cacheable) listCache.set(key, out.slice());
  return out;
}

/**
 * 一族的合并源码。逐字节等价于原来的 `[...].map(readFileSync).join(String.fromCharCode(10))`：
 * 连接符仍是单个 '\n'，**不做任何换行归一**（要归一由调用点自己做，保持现状）。
 */
export function familySrc(id, opts = {}) {
  const root = (opts && opts.root) || REPO_ROOT;
  return familyFiles(id, opts).map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join(String.fromCharCode(10));
}

/** 缓存清理（夹具里改了盘上文件后要重算时用）。 */
export function clearFamilyCache() { listCache.clear(); graphCache.clear(); }
