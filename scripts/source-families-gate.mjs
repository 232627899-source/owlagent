#!/usr/bin/env node
// P9（2026-09-07 首建 · 2026-09-08 返工）· 「合并读家族没漏读」闸。判据在这里，登记册在 apps/backend/test/_source-families.mjs。
//
// 方向是**单向的**：这道闸 import 那份登记册，登记册绝不反过来引这里。原因是量具的作用域：
// scripts/textgate-count.mjs 的传播宇宙就是它的 SCAN_SPECS（apps/backend/test、apps/frontend/test、
// 后端根 _*_test.*），scripts/ 在范围外。真正做 fs.readFileSync 的那份文件一旦落在 scripts/ 下，
// 494 处 read*Src() 的调用点就会集体从「文本断言」掉进「行为断言」——文本账大降、行为账大涨、
// 棘轮打印✓，把一次量具失灵记成本轮最大功绩。所以读在 test/ 下，闸在 scripts/ 下。
//
// 五条判据。**不写「默认拒绝」这类总断言**——这五条本来就是「列出必须成立的事实」，
// 每一条今天被哪条语料守着、哪一支今天零覆盖，见 apps/backend/test/unit/source-families.test.ts
// 的反例语料与 docs/upgrade-plan.md 的 P9 段那张变异表（2026-09-08 第三轮：35 条变异 34 条当场红，
// 剩下的 1 条 DEFAULT_NOT_REEXPORT 已在登记册里注明「今天零覆盖」）。
//   ① **自洽**：每族声明的文件（base / extra / drop）必须在盘上、可读、**有实质内容**（非注释非空白行 ≥ 1）；
//      族长不在盘上时如实跳过。死路径就是这么冒出来的：拆分改了个名，清单里那条留在原地，
//      从此那份文件的内容一个字都没被读到。extra / drop 的 why 同时过「够不够格」那一关（见 whyProblem）。
//   ② **自动并入的成员必须在台账里逐条登记**（scripts/source-families-baseline.json 的 autoMerged）：
//      实测集合与台账**必须相等**，且**每条都要写够格的 why、why 里必须带上跑喂绿检查的日期**
//      （2026-09-08 返工补：首版这本账是「整本原样重写、不要 why、不要任何确认」，端到端实测
//       「红 → 跑 --write → 绿」在这一半照样通行——而 autoMerged 才是真把文件塞进合并读的那一半）。
//      多一份＝有人新拆了一族（合并读已经自动跟上、闸不会瞎，但要人来确认并跑一趟喂绿检查）；
//      少一份＝有人把发现判据改窄了、或者往 drop 里塞了一份其实该并的。
//      **这一条就是量具的自检**：判据被改窄（比如 noqa 按行读、闭包只求一层、两句式再导出不算数）
//      会让 merged 少一份，这里当场报「台账里登记过、今天却发现不到了」。
//      （2026-09-07 首版另有一条「再导出无孤儿」，写的是 closure ⊆ familyFiles ∪ drop——而 familyFiles
//        本来就是「closure 减 drop 再并进来」，所以它在任何输入下都产不出 violation，是条恒真分支；
//        它自称的那份自检职责，实际由本条的「少一份就红」承担。恒真那条已删。）
//   ③ **同族入边台账只减不增**（soleInEdge）：住在成员**所在目录或其子目录**、且全树上每一条入边
//      都来自本族成员的模块，要么并进族（走喂绿检查），要么写明理由记进台账。台账里出现新的一条＝红。
//      注意这本账「只减不增」的另一面：判据 (b) 被**改窄**时，消失的条目只记成 stale、不判红——
//      门禁本身放行，守在那里的只有 unit/source-families.test.ts 的语料（S1/S1b/S1py/S1c/N-C）。
//   ④ **drop 自动萎缩**：drop 里那条判据已经发现不了了，报「已冗余，删掉」——名单不许只涨不消。
//   ⑤ **验收开关不许留在环境里**：OWLAGENT_FAMILY_BASE_ONLY=1 会让合并读退回今天的手抄清单，
//      设在 CI 里就等于把这张卡整件事悄悄关掉。探到就红。
//
// 已知**判不到**的（事实清单，不是「除此之外都覆盖了」；每条都是实测过的）：
//   · 登记册那两条发现判据本身追不到的东西（`from <任意几个点> import X # noqa: F401` 的**模块对象**
//     再导出——2026-09-08 第五轮返工·第 5 棒更正：上一版这里只写了一个点那一种，于是「本包内多级相对」
//     听起来像有人管，实测同样不认；判据按「点后面有没有模块段」判、与点的级数无关，语料 C14 钉着它必须放行——
//     动态 import 的字符串拼路径、跨包再导出、.vue 族长没有再导出面、
//     以及「同一目录住着两个族时，被两族分别 import 的拆出件」），这里同样追不到——
//     判据只有一套，写在登记册的文件头，那边逐条注明了怎么测出来的；
//   · 族长文件本身被改名/搬走：判据 ① 会把这一族整条跳过（如实说「跳过」，不冒充通过），
//     不会替你找到新族长。
//
// ── **提前放行台账**（2026-09-08 第五轮返工·必填）───────────────────────────────────
//    这一半（合并读家族）此前只署名了「判不到的形状」，判据里那一排**提前返回放行 / 不判 / 跳过**
//    一条都没登记。下面逐条署名：放行什么形状、为什么这一条放行是安全的、留下还是改走兜底。
//    说不出理由的三条本轮已经改掉（①⑫⑬），不是补一句注释了事。
//
//    ▎闸这一侧（本文件）
//    ① `readBaseline` 的 catch —— **本轮改走兜底**。原来「台账文件不在」与「台账在、JSON 坏了」
//       共用一条静默路径，坏台账被报成「台账里却没有这一族」（指错地方，照报文改还是红）。
//       现在：台账**在盘上却解析不出来**单独判红点名；文件不在仍走「没有台账」那条——那是首次引导，
//       且真仓库里 merged/cands 非空必然当场红并说清该怎么做。语料 Y1 钉着。
//       **2026-09-08 第五轮返工·第 5 棒补完后半截**：上一轮只修了「解析不出来」，
//       「JSON 合法、**结构不对**」仍走 `base.autoMerged || {}` 的静默退化——喂两本账写成字符串时
//       报文是拿字符串下标枚举出来的「没登记过的族「0」「1」「2」」（正是本条自己定的病「指错地方」），
//       而喂「某一族的值不是数组、那一族今天恰好没有自动并入的成员」时**整趟绿、退出码 0**。
//       现在多一道形状闸（顶层对象 → 两本账各是对象 → 每一族是数组），不合形状单独判红逐条点名。
//       语料 Y2/Y3/Y4 钉着（Y3 就是改前全绿的那一条）。
//    ② 判据 ① 「族长不在盘上 ⇒ skipped + continue」 —— 放行的是「干净夹具 / 裁剪副本」。
//       安全的理由：它**如实说了「本趟不判」**、不冒充通过，而真仓库那一趟由单测
//       「17 族全判过、一族都没被跳过」钉死一族都不许跳。
//    ③ `hasSubstance` 的 catch ⇒ false —— 读不到就算没实质内容，往**红**的方向错。
//    ④ `hasSubstance` 里三档注释语法的 continue/break —— 那是「这一行只剩注释」的判定，判成
//       「没内容」同样往红错。已知认不出的三种（只剩字符串常量 / 只剩 `export {}` / `#if 0` 死代码）
//       写在函数头，不假装覆盖。
//    ⑤ `whyProblem` / `autoWhyProblem` 的 `return null`（这条 why 够格）—— **三关全过才放行**
//       （非空、非占位串、有效字 ≥ 12；autoMerged 再加一条「跑过喂绿检查的日期」）。这是显式白名单。
//       代价如实记：一条 12 个有效字的**认真编的**废话过得去，门槛只挡得住「同上」「共享件」这种。
//       **2026-09-08 第五轮返工·第 5 棒补一条更要紧的代价**：这一关判的是**文案形状**，判不了文案说的是不是
//       真的。实测样本 B2-3——autoMerged 的 why 写成「…喂绿检查 2026-09-08 跑过两趟都绿」而**一趟都没跑**，
//       闸全绿、退出码 0（对照 B2-3b 把日期去掉当场红，证明这一关本身在干活）。也就是说这条判据
//       **在干活、但挡不住一句谎话**。为什么今天不补：要验「那趟真跑过」得由闸自己跑一遍全量套件
//       （两趟、二十分钟起），那不是一道文件级门禁该干的事。所以如实写在这里：autoMerged 的日期是
//       **人的签字**、不是量具的证据；谁签谁认领。
//    ⑥ 判据 ③ 的 `stale` 只记不判红 —— 台账里有、今天量不到的条目不判红。**留下不改**：条目消失有
//       两种因，「那份文件真删了」是正常动作（判红等于罚正常动作），「判据被改窄了」由本卡语料守
//       （M-A..M-G 七次变异实测条条掉绿）。这一条是取舍，写明。
//    ⑦ 台账遍历里两处 `if (!fam) { violations.push(…); continue; }` —— 先判红再跳，不是放行。
//    ⑧ `buildBaseline` 里 `if (id.endsWith('__stale')) continue;` —— 今天**不可达**（第四轮变异实测），
//       源码那行自己记着，不假装它被测着。
//
//    ▎判据这一侧（apps/backend/test/_source-families.mjs）
//    ⑨ `readOr` 的 catch ⇒ null ⇒ directReexports/importsOf 返回 [] —— 读不到就当它没有再导出面 /
//       没有出边。安全的理由：族长读不到 ⇒ 闭包只剩它自己 ⇒ autoMerged 少一份 ⇒ 判据 ② 的 `gone`
//       当场判红；普通成员读不到 ⇒ 判据 ① 的 fileExists / hasSubstance 先判红。两条都往红错。
//    ⑩ `fileExists` 的 catch ⇒ false —— 同上，登记的文件被判成「不在盘上」＝往红错。
//    ⑪ `walk` 的 readdir catch ⇒ 原样返回 —— 目录读不到就少收一片，**这一条往绿错、是真放行**。
//       今天没有更好的兜底（把整棵树判红等于一次权限抖动就全仓红）。代价如实记：三棵树读不到时
//       判据 (b) 会静默少报。
//    ⑫ `WALK_SKIP` —— **本轮改走兜底**：删掉了 `tests` / `test` 两条（产品源码树下拆一片进 test/
//       正是该抓的漏读，跳过它＝整片放行；语料 X1）。留下的四条逐条署名见那里。
//    ⑬ `WALK_EXTS` / `TS_RESOLVE_EXTS` / resolveModule 那条后缀正则 —— 第五轮补齐 `.mjs`/`.cjs`/`.jsx`
//       （语料 X2/X2b/X2c）；**第 5 棒又补了 `.d.ts` 与「目录 index 逐后缀试」**。
//       上一版这条写的是「`.d.ts` 走 `.ts` 那条本来就收得到」——**那句话只对了走树那一半**：
//       `endsWith('.ts')` 确实把 `.d.ts` 收成了候选，可 `TS_RESOLVE_EXTS` 里没有它 ⇒ `import … from './dpart'`
//       解析不到 ⇒ 入边恒空 ⇒ 被 `ins.size === 0` 静默跳过（语料 N-AB 改前 exit 0）。同一段上一行
//       自己写着「走树收得到、解析却解析不到，等于入边照样丢」，自相矛盾，已改成如实说法。
//       目录 import 同理：上一版写死 `base + '/index.ts'`，`index.tsx` 一律解析不到（语料 N-AA 改前 exit 0，
//       对照 N-AAb 换成 `index.ts` 当场红——**只差一个 x**）。
//       **2026-09-08 第六轮返工补两笔**：① `.js` spec 那一支里的 `.d.ts` 候选上一轮**零覆盖**
//       （删掉它三条测试照样全绿），已补语料 N-AB2（spec 写 `./dpartjs.js`、盘上只有 `dpartjs.d.ts`）
//       并跑过变异回测；② 这份清单的**顺序射程**上一轮在报告里被说小了（写成「只有同名 `.d.ts` 与
//       `.mts` 并存时才可能变」），实测 `.d.ts` 排在 `.mts/.cts/.vue/.js/.mjs/.cjs/.jsx` 全部之前、
//       与其中任一后缀同名并存时解析目标都会变；今天三棵树里只有 env.d.ts 一份且无同名兄弟，
//       真仓库 +0−0。更正写在登记册 TS_RESOLVE_EXTS 那一处。
//       仍不收的写明：`.json`/`.css` 不是能 import 出族成员的源码；`.pyi` 是类型存根、没有实体代码。
//    ⑭ `resolveModule` 的 `else return null`（既不是 `.` 开头、也不是 `@/`）—— 裸包名指向 node_modules，
//       不是本仓文件。代价：tsconfig 里再加别的路径别名时那些入边整条看不见；今天**跑过 grep**，
//       全仓只有 `@/` 一个别名。
//    ⑮ `resolveModule` 末尾的 `return null`（候选后缀逐个试完仍找不到）—— 解析不到就如实报不出来、不猜。
//       往绿错，与 ⑪ 同类；它的射程完全由 ⑬ 那三份清单决定。
//    ⑯ `pyUpDir` 走过头 / `pyAbsTarget` 的两处 `return null` —— 那不是本包的边（跨包、第三方包）。
//    ⑰ `directReexports` py 分支那条「没有任何再导出标记就 continue」—— 没标记的 `from .X import Y`
//       **不算再导出**：那是判据 (a) 的定义（族长的对外访问面经它流出），不是放行。
//       **2026-09-08 第六轮返工·家族扫描**：上一版这一关写死成「必须有覆盖 F401 的 noqa」一种标记，
//       而「Python 怎么把子模块的名字摊到访问面上」这一族逐个跑完 17 种写法，**七种从这里穿过去**——
//       最要紧的是 `__all__`：名字列进 `__all__` 之后 ruff/flake8 **就不报 F401**，所以这种再导出
//       天然不会有 noqa 注释，本仓 engine/owlagent_engine/gateway/__init__.py 今天就是它。
//       现在这一关认四种标记（noqa / `__all__` / PEP 484 冗余别名 / `from .m import *`），
//       语料 V1..V12 各钉一种写法（V6..V9＝`__all__` 的四种原地改写法；**V10..V12 是 2026-09-09
//       收官接力轮补的**：同一物理行分号接两条语句 / 名字被括号包住 / 切片赋值往里插，改前逐条实测 MISS）、
//       控制组 C15（名字没列进 `__all__`）、C16（`__all__` 只出现在文档字符串里）、C17（别的列表上的
//       `.append`）、C18（`if __all__ == […]` 是比较不是赋值）钉着不许假红。
//       接得住 / 接不住的两张表在登记册的文件头（不写「除此之外都覆盖了」这类总断言）。
//    ⑱ 同函数 TS 分支的 `if (![...im.names].some(n => localExports.has(n))) continue;` ——
//       这条 import 进来的名字一个都没被再导出 ⇒ 它不在再导出面上。控制组 C4 钉着必须放行。
//    ⑲ `soleReexportName` 的 `return null` —— 右边不是**恰好一个标识符**就不算再导出。显式白名单，
//       代价（`f(inner)` / `ns.inner` / 三元 / 逗号 / 解构）写在登记册头注，C11/C12/C13 钉着必须放行。
//    ⑳ `tsStatements` 的 `if (!atStart) continue;` —— 只认语句起头的 import/export，
//       免得 `obj.export` / `x.import(…)` 这种成员名被当成语句。
//    ㉑ `soleInEdgeCandidates` 的三条 continue：
//       · `members.has(f)` —— 已经并进合并读的，不该再出现在「没并」的台账里；
//       · `ins.size === 0` —— 全树一处都没 import 它，它进不了任何调用链，报出来等于把每份死文件
//         都点一遍。**这条放行的安全性完全取决于 importsOf 的完备度**——本轮补的三种 Python 入边
//         盲区（多级相对 / 点后是包目录 / 绝对包内导入）正是从这条缝里漏掉 15 份的（候选 55 → 69）。
//         正向对照 X7 守着「零入边必须放行」，反例 X3/X4/X5 守着「入边别再漏」，两头一起看才成立；
//       · `!all.every(member)` —— 有族外在用它 ⇒ 是共享件不是拆出件（判据自述）。C3/X6 钉着。
//    ㉒ `familyFilesOf` 的 `if (!baseOnly)` —— 验收开关那一支，判据 ⑤ 探到它被设置当场判红。
//    ㉓ 判据 (b) 的**目录限制本身**（候选只在成员所在目录及其子目录里找）—— 登记册头注已署名，
//       并实测过它的射程（去掉这一条真仓库还会多出 31 份，全不是从族长身上拆下来的）。这是取舍。
//       **2026-09-08 第五轮返工·第 5 棒复量**：本轮把入边解析补宽了四处（`__init__.py` / 逐后缀 index /
//       `.d.ts` / `require`）之后**这个数一份没动，仍是 31**（chatHome 27 · chatFamily 1 · chatJobs 1 ·
//       engineRun 1 · wechatGateway 1，与上一轮逐族对得上）。同时钉一条实测的**代价样本 B2-2**：
//       拆出件住在**平级隔壁目录**、入边恰好全是本族成员时——判据自述那句话完全成立、闸却整片看不见
//       （闸 exit 0）。这是这条取舍的真实射程，不是「除此之外都覆盖了」。
//    ── 下面五条是 2026-09-08 第五轮返工·**第 5 棒**新署名的（都在 py 解析那条链路上；
//       上一轮 23 条台账里，判据 (a) 的 py 入口那句 `if (!m) continue;` 一个字都没有，
//       而它正是 `from .. import X # noqa` 从两条判据中间穿过去的那道缝）── ──
//    ㉔ `pyRelTarget` 末尾的 `return null`（`<dotted>.py` 与 `<dotted>/__init__.py` 两条候选都不在盘上）
//       —— 如实报不出来、不猜。往绿错，与 ⑮ 同类；射程由那两条候选决定（`__init__.py` 是本轮补的，语料 N-Z）。
//    ㉕ `directReexports` py 分支的 `if (!g.hasModuleSeg) continue;` —— **没有模块段**的
//       `from <点…> import X  # noqa: F401` 再导出的是**模块对象**、名字没摊平到族长访问面，
//       按登记册头注写明的取舍不算再导出（算进来会把全仓共享件塞进合并读、放大正向闸判定面＝放松门禁）。
//       正向对照 C14 钉着它必须放行。**这一条替掉的就是上一版那句写死一个点的老正则**。
//    ㉖ `pyImportTargets` 里 `pyUpDir` 返回 null（点比目录层数还多）—— 那不是本包的边。
//    ㉗ 同函数里「既没点也没模块段」那条 —— `from  import X` 不是合法 Python，两本目标都空。
//    ㉘ 同函数末尾那条 —— 这条语句根本不是 import（绝大多数语句都走这里），结构性空操作。
//    ── 再五条：**词法层自己的「判定失败点」**。上一轮把「改用词法扫描」当本轮护城河，可词法层
//       判不出来时往哪边倒、代价是什么，一条都没进台账（复核点名）。逐条补齐（每条都注明往哪边错）── ──
//    ㉙ `tsTokens` 里那条「**遇到换行就 break**」（单/双引号字符串没闭合就到了行尾）——
//       就此收手、不把后面整份文件吞进字符串。往**红**错：后面的真 import/export 照常被切成词、
//       照常记账；坏处只是那半截字符串会被当成代码词。反过来（不收手）才是灾难：一份文件里
//       只要有一个没闭合的引号，后面所有 import 全丢＝整片放行。
//    ㉚ `tsTokens` 的**正则字面量 vs 除号**启发式（往后找收尾斜杠时**遇到换行就 break** ⇒ 判定失败当除号）——
//       跨行的正则字面量在 JS 里本来就不合法，所以这条只会在「代码本身有问题」时触发。
//       往**红**错：当成除号 ⇒ 后面照常切词。已知认不出：`a / b /` 这种连着两个除号且中间没换行的
//       表达式会被当成正则整段跳过（今天三棵产品树里没有这种写法）。
//    ㉛ `jsTextOf`：`.vue` **只取 `<script>` 段**（`if (!rel.endsWith('.vue')) return txt;` 那一支）——
//       `<template>` 里的 HTML 不是 JS，硬切会串味。代价如实记：Vue 模板里用 `<component :is>` 之类
//       动态引一个组件时，那条边看不见。往绿错，与 ⑮ 同类；前端四族本来就靠 (b) 撑着（见登记册头注）。
//    ㉜ `pyScanLines` 的两处三引号早退（`if (k < 0) { out.push({ code: '', comment: null }); continue; }`
//       与 `if (k < 0) { tq = q; …; break; }`）—— 三引号串**跨行没闭合**时，这一行整行当空代码。
//       这正是它该干的事（docstring 里的 `from x import y` 不是 import）；往绿错的代价是：
//       三引号状态一旦被带偏（比如同一行里三引号与单引号混着写到词法认不出），后面的语句会被整段抹空。
//       今天的护栏是判据 ② 的「少一份就红」——engineTools 那 24 个成员里任何一条再导出被抹掉，闸当场红。
//    ㉝ `noqaCoversF401` 的 `if (!m) continue;`（这条注释里根本没有 `noqa` 字样）—— 那不是放行，
//       是「这条注释与 F401 无关」的判定；⑰ 的一部分。三种写法（码表里不在第一位 / 收尾括号行 / 裸 noqa）
//       由语料 S4-1/S4-2/S4-3 钉着。
//    ㉞ 形状闸里的 `if (v === undefined) continue;`（整本台账没有 autoMerged 或 soleInEdge 这一半）——
//       那是**首次引导**，不是结构坏了；下面 `was === null` 那条路会说清该怎么做（真仓库里
//       merged/cands 非空必然当场红）。与 ① 同一件事的两半，分开判是为了报文指对地方。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FAMILIES, familyFilesOf, reexportClosure, soleInEdgeCandidates, fileExists, clearFamilyCache, BASE_ONLY_ENV, pyScanLines,
  readAnomalies,
} from '../apps/backend/test/_source-families.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_REL = 'scripts/source-families-baseline.json';
/** --write 给新条目留的空 why：它**判红**，逼人手填。绝不写占位串（占位串非空＝一条零思考的免死通路）。 */
export const EMPTY_WHY = '';

/**
 * 读台账。读不出来返回 null——**但「文件不在」与「文件在、JSON 坏了」是两件事**：
 * 前者是首次引导（真仓库里 merged/cands 非空，下面必然当场红并说清该怎么做），
 * 后者是台账坏了，上一版把它静默当成「没有台账」，于是报文说的是「台账里没有这一族」——
 * 指错了地方（2026-09-08 第五轮返工·提前放行台账第 ① 条）。现在坏台账在 checkSourceFamilies 里单独判红点名。
 */
export function readBaseline(root = SELF_ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(root, BASELINE_REL), 'utf8')); } catch { return null; }
}

/**
 * 「这份文件还剩实质内容吗」。判据 ① 原来用 `statSync().size > 0`——一个换行（1 字节）就能过，
 * 而合并读到一份只剩换行 / 只剩许可证头的空壳，与读到 0 字节在「这段判据还判不判」的意义上完全一样
 * （夹具 S7-1/S7-2/S7-3 实测：改前退出码 0）。所以改成数**非注释非空白行**。
 *
 * 注释语法按后缀分成三档（2026-09-08 返工·必修 6 把后两档补上）：
 *   · `.py`  —— 走登记册那份 `pyScanLines`：它已经把**字符串内容抹成空格**、把 `#` 注释单独摘出来，
 *     所以「只剩一段三引号模块 docstring」的空壳这里数出来是 0 行代码。首版只认行首 `#`，
 *     实测把 agentround.py 写成只剩一行 `"""内容全搬走了。"""` → exit 0（语料 N-E）。
 *   · `.vue` / `.html` —— 除 `//`、`/* … *​/` 外**还要认 HTML 注释 `<!-- … -->`**（跨行状态像块注释
 *     那样带着走）。首版的注释写着「.vue 的 <template> 里没有整行注释的写法要顾」——那句是错的，
 *     HTML 注释就是 Vue 模板的整行注释写法；实测把一份登记在 base 里的 .vue 写成只剩两行
 *     `<!-- 内容已全部搬到别处 -->` → exit 0（语料 N-D）。前端四族的 base 里躺着 20 多份 .vue，
 *     正是「拆得最狠、全靠手写 base 撑着」的那四族。
 *   · 其余 —— `//` 与 `/* … *​/`。
 * **已知认不出**（实测过的事实，不是「除此之外都覆盖了」）：只剩一段 JSX/TS 字符串常量、
 * 只剩 `export {}` 一行、只剩一段被 `#if 0` 之类包住的死代码，这三种都会被算成「有实质内容」；
 * 它们不是「空壳」的常见形态，今天不判。
 */
export function hasSubstance(root, rel) {
  let txt;
  // 读不到就算没实质内容（文件被删 / 没权限 / statSync 之后又没了）。判据 ① 会先过 fileExists，
  // 所以这条 catch 是防 TOCTOU 的那一层——单测里直接喂一个不存在的路径把它跑到（2026-09-08 第四轮补）。
  try { txt = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return false; }
  // （原来这里还有一句 `if (!txt.trim()) return false;`：2026-09-08 第四轮变异测试实测它是**等价冗余**
  //   ——空白串在下面三条路里都走不到 `return true`（.py 走 pyScanLines 数出 0 行代码；其余走逐行扫，
  //   每行 trim 完都是空）。删前删后本卡单测逐条一致，故删，不留一条永远逼不红的分支。
  //   删闸的差集检查（铁律 0）做了两道：① 把那句原样加回去再跑本卡单测，83/83 逐条一致（变异表 X06）；
  //   ② 直接喂 11 份空/纯空白文件（.py/.ts/.vue/.html/.htm/.mjs，含不换行空格与全角空格），
  //   删掉之后**没有一份**被判成「有实质内容」，而两份真有内容的照样判 true。）
  if (rel.endsWith('.py')) {
    for (const { code } of pyScanLines(txt)) if (code.trim()) return true;
    return false;
  }
  const html = rel.endsWith('.vue') || rel.endsWith('.html') || rel.endsWith('.htm');
  let inBlock = false; // /* … */
  let inHtml = false;  // <!-- … -->
  for (const raw of txt.split('\n')) {
    let line = raw.trim();
    for (;;) {
      if (!line) break;
      if (inBlock) {
        const k = line.indexOf('*/');
        if (k < 0) { line = ''; break; }
        inBlock = false; // ← 忘了这一句，块注释一开就再也关不上，整份文件都被当成注释（首版实测：21 份正常文件被误判成空壳）
        line = line.slice(k + 2).trim();
        continue;
      }
      if (inHtml) {
        const k = line.indexOf('-->');
        if (k < 0) { line = ''; break; }
        inHtml = false;
        line = line.slice(k + 3).trim();
        continue;
      }
      if (line.startsWith('/*')) {
        const k = line.indexOf('*/', 2);
        if (k < 0) { inBlock = true; line = ''; break; }
        line = line.slice(k + 2).trim();
        continue;
      }
      if (html && line.startsWith('<!--')) {
        const k = line.indexOf('-->', 4);
        if (k < 0) { inHtml = true; line = ''; break; }
        line = line.slice(k + 3).trim();
        continue;
      }
      if (line.startsWith('//')) { line = ''; break; }
      break;
    }
    if (line) return true;
  }
  return false;
}

// 台账 / extra / drop 的 why 里出现这些，就还是占位，不是理由。
const WHY_PLACEHOLDER = /(待填|待补|待定|待写|占位|回头再|TODO|TO\s*DO|FIXME|\bXXX\b|\bTBD\b|\bN\/A\b)/i;
// 去掉标点空白后还剩多少字才算「说清了」。低于它的（「编的」「同上」「共享件」）一律不认。
const WHY_MIN_MEAT = 12;
/**
 * why 够不够格。**默认拒绝**：空、占位串、太短，三类都不认；只有三关全过才返回 null。
 * 为什么要卡占位串：`--write` 首版给新条目填的是「（待填：为什么这一份不并进族）」，它非空、
 * 而闸只判 `String(why).trim()` 非空——于是「红 → 跑 --write → 绿」成了一条零思考通路，
 * 台账退化成免死金牌（夹具 S2/S2b 实测：改前退出码 0）。
 */
export function whyProblem(why) {
  const s = String(why == null ? '' : why).trim();
  if (!s) return '空着——不写理由的挂账等于给自己发免死金牌';
  if (WHY_PLACEHOLDER.test(s)) return `还是占位串（${s.slice(0, 20)}…）——跑一趟 --write 不算「写了理由」`;
  const meat = s.replace(/[\s。，、；：！？·—…"'`~,.:;!?()（）[\]【】「」《》]/g, '');
  if (meat.length < WHY_MIN_MEAT) return `只有 ${meat.length} 个有效字（门槛 ${WHY_MIN_MEAT}）——说不清「为什么」`;
  return null;
}

/** 自动并入的成员，why 里必须带一个日期。 */
const WHY_DATE = /\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/;
/**
 * autoMerged 台账那本的 why 够不够格：过 whyProblem 三关之外，**还要写明跑过喂绿检查的日期**。
 * 为什么 autoMerged 比 soleInEdge 更该卡：soleInEdge 是「只报不并」（文件没进合并读，判定面没变），
 * autoMerged 是**真把文件塞进了合并读**——今天它已经把整族 engine-run.ts + engine-voice.ts
 * 并进了 wechatGateway。2026-09-07 首版这本账是「整本原样重写、不要 why、不要任何确认」，
 * 端到端实测：造一份新拆出件 → 闸 exit 1 报「要人来确认」→ 跑 `--write` → exit 0 →
 * 再判还是 exit 0，台账里静静躺着它、一个字的理由都没有。那就是**零思考通路的另一半**。
 */
export function autoWhyProblem(why) {
  const p = whyProblem(why);
  if (p) return p;
  if (!WHY_DATE.test(String(why))) {
    return '没写「跑过喂绿检查的日期」（形如 2026-09-08）——自动并入是真把这份文件塞进了合并读，'
      + '得有人认领那趟两趟跑（一趟带新成员、一趟设 ' + BASE_ONLY_ENV + '=1 不带）';
  }
  return null;
}

/**
 * 跑一遍。返回 { violations, skipped, families, autoMerged, soleInEdge }。
 * root 可指向夹具目录（单测就是这么跑的：造一份临时仓库、往里注入违例、看这里红不红）。
 */
export function checkSourceFamilies(root = SELF_ROOT, baseline = readBaseline(root), families = FAMILIES) {
  clearFamilyCache(); // 夹具里盘上文件刚被改过，缓存必须重算
  const violations = [];
  const skipped = [];
  const autoMerged = {};
  const soleInEdge = {};
  // ── 台账**形状闸**（2026-09-08 第五轮返工·提前放行台账第 ① 条的后半截）───────────────
  // 上一轮只修了「JSON 解析失败」，「JSON 合法、结构不对」仍走 `base.autoMerged || {}` 那条静默退化：
  // 喂 `{"autoMerged":"oops","soleInEdge":"oops"}` 时闸虽然红了，报文却是拿字符串下标枚举出来的
  // 「台账 soleInEdge 里有个没登记过的族「0」「1」「2」…」——正是台账 ① 自己定的病「指错了地方，
  // 照着报文改还是红」。更要命的是**它还能全绿**：`{"autoMerged":{"agent":42},…}` 里那一族恰好
  // 今天没有自动并入的成员时，`Array.isArray` 判假 ⇒ `was === null` ⇒ 一个字都不报（样本 Y2/Y3）。
  // 现在：顶层必须是对象、两本账各自必须是对象、每一族的值必须是数组——不合形状就单独判红点名，
  // 并把这一趟当成「没有可比基准」（与解析不出来同一条路）。
  const isPlainObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  const shapeBad = [];
  if (baseline !== null && baseline !== undefined && !isPlainObj(baseline)) {
    shapeBad.push(`台账 ${BASELINE_REL} 的顶层不是一个对象（实得 ${Array.isArray(baseline) ? '数组' : typeof baseline}）`);
  } else if (isPlainObj(baseline)) {
    for (const half of ['autoMerged', 'soleInEdge']) {
      const v = baseline[half];
      if (v === undefined) continue; // 整本没这一半＝首次引导，下面 `was === null` 那条路会说清该怎么做
      if (!isPlainObj(v)) { shapeBad.push(`台账的 ${half} 不是一个「族名 → 条目数组」的对象（实得 ${Array.isArray(v) ? '数组' : typeof v}）`); continue; }
      for (const [id, list] of Object.entries(v)) {
        if (!Array.isArray(list)) shapeBad.push(`台账 ${half}.${id} 不是数组（实得 ${typeof list}）——这一族的登记等于没有`);
      }
    }
  }
  if (shapeBad.length) {
    violations.push(`台账 ${BASELINE_REL} 在盘上、JSON 也合法，但**结构不对**：\n    · ${shapeBad.join('\n    · ')}`
      + '\n    结构不对的台账没法做「多一份 / 少一份」的比对（上一版会把它当成「台账里没有这一族」，'
      + '指错地方、照着报文改还是红）。形状是：顶层对象 → autoMerged / soleInEdge 各一个对象 → 每一族一个数组。');
  }
  const base = (shapeBad.length || !isPlainObj(baseline)) ? {} : baseline;
  const baseAuto = isPlainObj(base.autoMerged) ? base.autoMerged : {};
  const baseSole = isPlainObj(base.soleInEdge) ? base.soleInEdge : {};

  // 台账**在盘上却读不出来**（JSON 坏了 / 编码坏了 / 被截断）：单独判红点名，不当成「没有台账」
  // （2026-09-08 第五轮返工·提前放行台账第 ① 条）。不判的话下面走的是 `was === null` 那条路，
  // 报文会说「台账里却没有这一族」——把「台账坏了」指成「台账少一条」，下一个人照着报文去加条目，
  // 加完还是红。
  if (!baseline && fileExists(root, BASELINE_REL)) {
    violations.push(`台账 ${BASELINE_REL} 在盘上、却解析不出来（JSON 坏了 / 被截断 / 编码坏了）——`
      + '这一趟所有「多一份 / 少一份」的判定都没有可比的基准，先把台账修好或重新跑一趟 --write（新条目的 why 仍要人写）。');
  }

  // ⑤ 验收开关不许留在环境里（放在最前面：它一旦生效，下面所有数都不是产品态的数）。
  if (process.env[BASE_ONLY_ENV] === '1') {
    violations.push(`环境里设了 ${BASE_ONLY_ENV}=1——那是「喂绿检查」的验收专用开关，会让合并读退回手抄清单。`
      + '它不该出现在任何常态环境里（留着就等于把自动发现整件事悄悄关掉）。');
  }

  for (const fam of families) {
    // ① 族长不在盘上：如实跳过，不假装通过（干净夹具 / 裁剪副本会走到这里）。
    if (!fileExists(root, fam.root)) {
      skipped.push(`族「${fam.id}」的族长 ${fam.root} 不在盘上（干净夹具/裁剪副本），本趟不判`);
      continue;
    }
    // ① 自洽：声明过的文件必须在、可读、有实质内容。
    const declaredAll = [
      ...fam.base.map((f) => ['base', f]),
      ...(fam.extra || []).map((e) => ['extra', e.file]),
      ...(fam.drop || []).map((d) => ['drop', d.file]),
    ];
    for (const [where, f] of declaredAll) {
      if (!fileExists(root, f)) {
        violations.push(`族「${fam.id}」的 ${where} 里登记的 ${f} 不在盘上——拆分改名后清单留了条死路径，`
          + '那份文件的内容从此一个字都没被合并读到（钉它的门禁全成了空跑）。');
      } else if (!hasSubstance(root, f)) {
        violations.push(`族「${fam.id}」的 ${where} 里登记的 ${f} 是空文件（没有一行非注释非空白的内容）`
          + '——合并读到一段空壳，等于这一段判据没在判。');
      }
    }
    // extra / drop 必须写**够格的** why（判据不是提醒：不写理由的增补＝下一个人不知道能不能删）
    for (const e of (fam.extra || [])) {
      const p = whyProblem(e && e.why);
      if (p) violations.push(`族「${fam.id}」的 extra ${e && e.file} 的 why ${p}——增补项必须写清「为什么两条判据都发现不了它」。`);
    }
    for (const d of (fam.drop || [])) {
      const p = whyProblem(d && d.why);
      if (p) violations.push(`族「${fam.id}」的 drop ${d && d.file} 的 why ${p}——「发现了却不并」必须写清理由。`);
    }

    const files = familyFilesOf(fam, { root, baseOnly: false });

    // ④ drop 自动萎缩
    const closureSet = new Set(reexportClosure(root, fam.root));
    for (const d of (fam.drop || [])) {
      if (!closureSet.has(d.file)) {
        violations.push(`族「${fam.id}」的 drop 里那条 ${d.file} 现在的判据已经发现不了它了——这条登记已冗余，删掉。`
          + '（名单只许自动萎缩：留着没用的例外，下一个人会以为这里还有个坑。）');
      }
    }

    // ② 自动并入的成员必须与台账**相等**（这一条同时充当量具自检：判据被改窄 → merged 少一份 → 下面 gone 报红）
    const declaredSet = new Set([...fam.base, ...(fam.extra || []).map((e) => e.file)]);
    const merged = files.filter((f) => !declaredSet.has(f)).sort();
    autoMerged[fam.id] = merged;
    const was = Array.isArray(baseAuto[fam.id])
      ? baseAuto[fam.id].map((x) => (typeof x === 'string' ? x : x && x.file)).sort()
      : null;
    if (was === null) {
      if (merged.length) {
        violations.push(`族「${fam.id}」自动并入了 ${merged.length} 份新成员，台账里却没有这一族的登记：\n    · ${merged.join('\n    · ')}`
          + `\n    合并读已经自动跟上了（钉这一族的门禁不会瞎），但要人来确认：往 ${BASELINE_REL} 的 autoMerged 里登记，`
          + '并跑一趟喂绿检查（全量套件跑两趟：一趟带这些新成员、一趟设 ' + BASE_ONLY_ENV + '=1 不带；两趟都绿证明它们对现存正向闸不承重）。');
      }
    } else {
      const added = merged.filter((f) => !was.includes(f));
      const gone = was.filter((f) => !merged.includes(f));
      if (added.length) {
        violations.push(`族「${fam.id}」新自动并入了：\n    · ${added.join('\n    · ')}`
          + '\n    多半是刚拆出来的一片。合并读已自动跟上，但要人来确认：登记进台账 + 跑一趟喂绿检查。');
      }
      if (gone.length) {
        violations.push(`族「${fam.id}」台账里登记过、今天却发现不到了：\n    · ${gone.join('\n    · ')}`
          + '\n    两种可能：这份文件被删/改名了（顺手把台账那条也删掉），'
          + '或者发现判据被改窄了 / 有人把它塞进了 drop（那是漏读回潮，去 apps/backend/test/_source-families.mjs 查判据）。');
      }
    }

    // ③ 同族入边：只报不并，台账只减不增
    const cands = soleInEdgeCandidates(root, fam).map((c) => c.file).sort();
    soleInEdge[fam.id] = cands;
    const wasSole = Array.isArray(baseSole[fam.id]) ? baseSole[fam.id].map((x) => (typeof x === 'string' ? x : x.file)) : null;
    if (wasSole === null) {
      if (cands.length) {
        violations.push(`族「${fam.id}」有 ${cands.length} 份「住在成员隔壁、且全树上每条入边都来自本族成员」的模块，台账里没这一族：\n    · ${cands.join('\n    · ')}`
          + '\n    它们**没有**被自动并入（并进来会让正向闸 assert.ok(src.includes(X)) 的判定面变大，本该红的可能变绿）。'
          + `\n    两条路：并进族的 base（并之前跑喂绿检查），或往 ${BASELINE_REL} 的 soleInEdge 里登记并写明为什么不并。`);
      }
    } else {
      const added = cands.filter((f) => !wasSole.includes(f));
      if (added.length) {
        violations.push(`族「${fam.id}」新出现「只有本族在用的隔壁模块」：\n    · ${added.join('\n    · ')}`
          + '\n    多半是刚拆出来的一片，而它没有再导出面、判据 ② 看不见——要么并进 base（走喂绿检查），要么登记进台账写明理由。');
      }
      // 台账只减不增：不再命中的条目**不判红**，但报出来提示可以删（留着不害人，只是过时）
      const stale = wasSole.filter((f) => !cands.includes(f));
      if (stale.length) soleInEdge[`${fam.id}__stale`] = stale;
    }
  }

  // 台账里登记了不存在的族／文件：虚记同样是假账
  for (const [id, list] of Object.entries(baseSole)) {
    const fam = families.find((f) => f.id === id);
    if (!fam) { violations.push(`台账 soleInEdge 里有个没登记过的族「${id}」——虚记的台账等于给自己发免死金牌。`); continue; }
    for (const raw of list) {
      const f = typeof raw === 'string' ? raw : raw.file;
      const why = typeof raw === 'string' ? '' : (raw.why || '');
      if (!fileExists(root, f)) violations.push(`台账 soleInEdge.${id} 里的 ${f} 不在盘上——虚记，删掉。`);
      const p = whyProblem(why);
      if (p) violations.push(`台账 soleInEdge.${id} 里的 ${f} 的 why ${p}——「不并」必须写清理由，不写＝不许挂账。`);
    }
  }
  for (const [id, list] of Object.entries(baseAuto)) {
    if (!families.find((f) => f.id === id)) { violations.push(`台账 autoMerged 里有个没登记过的族「${id}」——虚记，删掉。`); continue; }
    for (const raw of (Array.isArray(list) ? list : [])) {
      const f = typeof raw === 'string' ? raw : (raw && raw.file);
      const why = typeof raw === 'string' ? '' : ((raw && raw.why) || '');
      if (!fileExists(root, f)) violations.push(`台账 autoMerged.${id} 里的 ${f} 不在盘上——虚记，删掉。`);
      const p = autoWhyProblem(why);
      if (p) violations.push(`台账 autoMerged.${id} 里的 ${f} 的 why ${p}——自动并入是真把这份文件塞进了合并读，必须逐条写清「它凭什么被并进来」。`);
    }
  }

  return { violations, skipped, families: families.length, autoMerged, soleInEdge };
}

export function buildBaseline(root = SELF_ROOT, prev = null, families = FAMILIES) {
  const r = checkSourceFamilies(root, { autoMerged: {}, soleInEdge: {} }, families);
  const prevSole = (prev && prev.soleInEdge) || {};
  const prevAuto = (prev && prev.autoMerged) || {};
  const soleInEdge = {};
  const autoMerged = {};
  const needWhy = [];
  // 这行里的 `x.why || ''` **今天单独关掉逼不红**（2026-09-08 第四轮变异实测）：老条目写成 `{file}`
  // 不带 why 时，carry 里存 undefined，下面 `old.get(f) || EMPTY_WHY` 又把它兜回空串，两条路合一。
  // 如实记，不假装它被测着。
  const carry = (list) => new Map((list || []).map((x) => (typeof x === 'string' ? [x, ''] : [x.file, x.why || ''])));
  for (const [id, list] of Object.entries(r.soleInEdge)) {
    // 这一行**今天不可达**（2026-09-08 第四轮变异实测：改成 `if (false) continue;` 语料照样全绿）——
    // 上面那句 checkSourceFamilies 是拿**空台账**跑的，而 `__stale` 只在「台账里有、今天量不到」时才产生，
    // 空台账下永远产不出来。留着是防有人把上面那行改成传真台账（那时它就是承重件）。如实记，不假装它被测着。
    if (id.endsWith('__stale')) continue;
    const old = carry(prevSole[id]);
    soleInEdge[id] = list.map((f) => {
      // 新条目一律留**空** why：它当场判红，逼人手填。
      // 旧条目的 why 原样带过来，但如果它本身不够格（占位串/太短），也不替它遮丑。
      const why = old.get(f) || EMPTY_WHY;
      if (whyProblem(why)) needWhy.push(`soleInEdge / ${id} / ${f}`);
      return { file: f, why };
    });
  }
  // autoMerged 与 soleInEdge **同构**（2026-09-08 返工·必修 2）：首版这本账是整本原样重写、
  // 不要 why、不要任何确认，于是「红 → 跑 --write → 绿」在这一半照样通行——而 autoMerged
  // 才是真把文件塞进合并读的那一半。现在它也走「新条目留空 why、空 why 判红」。
  for (const [id, list] of Object.entries(r.autoMerged)) {
    const old = carry(prevAuto[id]);
    autoMerged[id] = list.map((f) => {
      const why = old.get(f) || EMPTY_WHY;
      if (autoWhyProblem(why)) needWhy.push(`autoMerged / ${id} / ${f}`);
      return { file: f, why };
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    note: '合并读家族的两本台账（P9）。autoMerged＝按「再导出闭包」自动并入合并读的成员，'
      + '实测集合必须与这里**相等**（多一份＝有人新拆了一族，要确认并跑喂绿检查；少一份＝发现判据被改窄了）；'
      + '它是**真把文件塞进合并读**的那一半，所以每条都要写 why，且 why 里必须有「跑过喂绿检查的日期」。'
      + 'soleInEdge＝「住在成员所在目录或其子目录、全树上每条入边都来自本族成员」的模块，**只报不并**'
      + '（并进来会放大正向闸的判定面），这本账只减不增：新出现一条就红，要么并进族要么写明理由登记。'
      + '两本账的新条目 why 都由 --write 留空——空 why 判红，理由必须人来写。判据见 scripts/source-families-gate.mjs。',
    autoMerged,
    soleInEdge,
    __needWhy: needWhy.length ? needWhy : undefined,
  };
}

if (process.argv[1] && process.argv[1].endsWith('source-families-gate.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  // --families：**夹具专用**的登记册替换口。反向自检要能造出「不带族名前缀的再导出」「二级再导出」
  // 这类样本，而那些样本必须配一份自己的族声明——拿真登记册去判夹具，判的就不是样本了。
  // 硬约束：必须与 --root 一起用。真跑（verify / npm test）两个参数都不带，走的还是唯一那份登记册；
  // 光给 --families 不给 --root 直接拒绝，免得有人拿一份空登记册把这道闸变成空转。
  const fi = process.argv.indexOf('--families');
  let families = FAMILIES;
  if (fi >= 0 && process.argv[fi + 1]) {
    if (i < 0) {
      console.error('[source-families] ✖ --families 只能与 --root 一起用（夹具专用）——单独用它等于拿一份替身登记册去判真仓库。');
      process.exit(2);
    }
    families = JSON.parse(fs.readFileSync(path.resolve(process.argv[fi + 1]), 'utf8'));
  }
  if (process.argv.includes('--write')) {
    const b = buildBaseline(root, readBaseline(root), families);
    const needWhy = b.__needWhy || [];
    delete b.__needWhy;
    fs.writeFileSync(path.join(root, BASELINE_REL), JSON.stringify(b, null, 2) + '\n');
    const nAuto = Object.values(b.autoMerged).reduce((a, x) => a + x.length, 0);
    const nSole = Object.values(b.soleInEdge).reduce((a, x) => a + x.length, 0);
    console.log(`[source-families] 台账已写入 ${BASELINE_REL}：自动并入 ${nAuto} 份 · 同族入边待议 ${nSole} 份`);
    if (needWhy.length) {
      console.log(`[source-families] ⚠ 下面 ${needWhy.length} 条的 why 还空着（--write 不替你编理由，闸会一直红到有人写上）：\n  · ${needWhy.join('\n  · ')}`);
    }
  } else {
    const r = checkSourceFamilies(root, readBaseline(root), families);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.violations.length ? 1 : 0);
    }
    const nAuto = Object.values(r.autoMerged).reduce((a, x) => a + x.length, 0);
    const nSole = Object.entries(r.soleInEdge).filter(([k]) => !k.endsWith('__stale')).reduce((a, [, x]) => a + x.length, 0);
    console.log(`[source-families] 登记 ${r.families} 族 · 自动并入 ${nAuto} 份（再导出闭包）· 同族入边候选 ${nSole} 份（只报不并）`);
    for (const s of r.skipped) console.log(`[source-families] 跳过：${s}`);
    if (r.violations.length) {
      console.error('\n[source-families] ✖ 合并读家族出问题了：\n  · ' + r.violations.join('\n  · '));
      // #2 断案器（2026-09-13）：读源码那条「不可能路径」（readFileSync 返回非字符串）若踩到过，
      //   失败时把现场倒出来——读的是谁/收到什么/那一刻 fs 是不是已被补丁换掉。下次复现不用猜。
      if (readAnomalies.length) {
        console.error('[source-families] ⓘ readOr 不可能路径现场（' + readAnomalies.length + ' 条）：\n  · '
          + readAnomalies.map((a) => `${a.at} ${a.rel} 收到 ${a.got}${a.fsPatched ? '（fs.readFileSync 已被补丁换掉——同进程有测试补丁没还原）' : ''}`).join('\n  · '));
      }
      process.exit(1);
    }
    console.log('[source-families] ✓ 每族的合并读清单都跟得上代码图（无死路径·台账没漂）');
  }
}
