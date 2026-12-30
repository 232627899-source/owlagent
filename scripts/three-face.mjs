#!/usr/bin/env node
// P3（2026-09-07 立闸 / 2026-09-08 返工）· 「三面清单」门禁 —— 判据在这里，台账在 docs/three-face-manifest.json。
//
// 要挡的病：同一件事（记账 / 交付口径 / 引擎事件消费）在网页对话面做了，在外部通道面、
// 定时任务面、对外接口面做没做，此前全靠人肉记。代价就摆在仓库里——**立闸当天实测**：对话面消费
// 十一类引擎事件（memory / schedule / skill / knowledge / todo / mcp_status / kbtask_start /
// bigdata_call / coding_plan / memory_profile / memory_forget），定时任务面一类都不消费，
// 而没有任何一行代码或测试记下过「这是刻意的还是漏的」。
// （这段数字是立闸当天的实测，会随代码变——要当下的账就跑 `node scripts/three-face.mjs --explain`。）
//
// 判据形状是**默认拒绝**，不是「列出会错的写法」。
// 「默认拒绝」在这里是可判定的一句话，判法是：**找到每条判据里「没识别出来」那一支，看它干什么**。
// 本闸有五处这样的兜底，逐条点名（改判据时先看这一节，别把哪一支改回 `return false`）：
//   · 面的归属：`faceOf()` 找不到面 → 不是放行，是走 unclaimedFaces 那条路，没登记就 [b]/[g] 红；
//   · 每一面的表态：`missing = faceNames.filter(没写过的)` → 「什么都没说」当场 [c] 红（沉默不是缺席）；
//   · 发现闸：面内每一处真代码命中，`capByEvent` 查不到 → [g] 红（不是「不认识就跳过」）；
//   · **传播**（scripts/three-face.mjs 的 taintOf 末尾，见「污点断链」那段）：一个没见过的表达式写法，
//     只要它的值是从某个 `.type` 读算出来的，就**继续带着污点**走，而不是 `return false`；
//   · **用法**（classifyTaintedUse 末尾）：一处带污点的值，用法认不出时 `return '用法认不出（…）'`，
//     由规则 m 报成一条违例——不是静静放行。
// 误报由**显式白名单**去消：BREAK_TAINT（已知会断链的形状）、classifyTaintedUse 里那份结构清单
// （已知不按事件名分支的用法），以及七张带理由、进棘轮的登记表。
// 唯一**不在**默认拒绝射程里的是这道闸的前提本身：判别式字段名不是 `.type` 时（`ev.kind === 'x'`）
// 整个看不见——这一条写在末尾「已知认不出」的第一行，别把它读成「兜底能救」。
// 具体到清单这一侧的四条：
//   · 面按**目录前缀**声明，不是手列文件数组——本仓已经发生过两次「拆族让锚搬家」
//     （记账搬去 chat/job-usage.ts、常驻工位搬去 chat/worker-pool.ts）。前缀之下新加一份文件
//     自动进面；`apps/backend/src/**` 里带事件形状、又不落在任一前缀下的文件必须在
//     unclaimedFaces 里带理由登记，否则当场红。
//   · 缺席不是「这串字在那面没出现」，是**反向覆盖**：锚在整个 apps/backend/src 找一遍，
//     命中文件按面前缀归属，落进 absentIn 面的当场红（含新拆出来的族文件、本地包一层的 helper），
//     除非在 helperFiles 里逐条带理由登记——而 helperFiles **不许指进这条能力自己声明缺席的面**
//     （唯一例外：那份文件本身就声明了锚指的符号，即它是这条能力的真源，见规则 j）。
//   · 每一面都必须表态：presentIn ∪ absentIn 必须正好等于面的全集且互不相交。
//   · 发现闸：面内每一个落在**真代码**上的 (文件, 事件名) 命中都必须落在三处之一——某条 capability
//     的 event、notEngineEvent（带理由）、eventsIgnored（带理由）。未登记一律红。
//     注释 / 整段字符串字面量里的那句不算一次消费（既不要求登记，也不算「这一面有这条能力」）。
//     这几张登记表是**准许清单**（列出允许的），它们不危险的前提是两条：外层默认拒绝，
//     以及每张表的条数都进基线棘轮（只许降）——加一条就得同时改基线，是 diff 上看得见的两次编辑。
//     七张表：notEngineEvent / eventsIgnored / unclaimedFaces / helperFiles / sourceOfTruth /
//     nameCollisions / typeUseWaivers。
//
// ——— 2026-09-08 返工：事件消费的判据从「一条行级正则」换成 **TS AST** ———
// 上一版的发现形状是 `[A-Za-z_$][A-Za-z_0-9$]*\.type\s*(?:===|!==)\s*'([a-z_0-9]+)'`，只认一种写法。
// 第一轮复核用 24 条反例语料实测：**22 条绕得过去**（`docs/three-face-manifest.json` 的
// eventDetectionCanaries 就是那份语料，逐条留在台账里）。其中六条不是假想，是本仓当时正在用的写法：
//   · `v?.type === 'credential'`（apps/backend/src/rpa/routes.ts:288）
//   · `(JSON.parse(l) as { type?: string }).type === 'end'`（chat/job-restore.ts:76、chat/routes.ts:518、chat/jobs.ts:1490）
//   · `frame.type === 'SYSTEM'`（channels/dingtalk-stream.ts:103/108，事件名带大写，旧形状的 [a-z_0-9]+ 认不出）
//   · `const t = String(ev.type || ''); if (t === 'tool')`（chat/jobs.ts:1613-1619 journalAppend）
//   · `const t = (JSON.parse(line) as { type?: string }).type; if (t === 'job_done')`（chat/jobs.ts:736/740）
//   · `type = String((JSON.parse(s) as { type?: string }).type || ''); return type === 'delta' || …`（chat/first-response.ts:35）
// 换成 AST 之后同一份语料 24/24 全认出。第二轮复核又自造 20 条邻居形态实测，其中 9 条绕得过去：
// 参数解构 / 嵌套解构 / 数组解构 / `String(ev.type).toLowerCase()` / `(ev.type || '').trim()` /
// `ev.type?.trim()` / `['x'].indexOf(String(ev.type))` / `` `${ev.type}` `` / `Object.is(ev.type,'x')`——
// 那 9 条第二轮全部补进判据，语料 24 → 33 条。
//
// ——— 2026-09-08 第三轮返工：发现判据的兜底从「放行」翻成「从严 / 要个交代」———
// 前两轮的形状始终是**白名单**——先是白名单正则，后是白名单 AST 节点种类：抽象层级升了一级，
// 但「遇到没写进 if 链的形状就静静放行」没变。第三轮把两处兜底都翻过来（改动只在这两处，
// 汇点那份清单一条没删——所以旧语料 33 条本轮逐条复跑，33/33 照常认出）：
//   ① **传播**的兜底（taintOf 末尾）：从 `return false` 改成「看子表达式——只要它的值是从某个
//      `.type` 读算出来的，就继续带着污点」。允许污点消失的形状收进 BREAK_TAINT 那份**显式清单**
//      （对象/数组字面量、new、函数体、把值交给另一个函数）。
//   ② **用法**的兜底（classifyTaintedUse 末尾）：从「认不出就当没看见」改成 `return '用法认不出（…）'`，
//      由规则 m 报成一条违例。合规靠那份结构清单一条条列出来（抄进另一个对象、拼进一条日志、
//      只判真假、赋给一个还会被继续跟的名字……），剩下的按 typeUseWaivers 逐条登记（进棘轮）。
// 效果是可复现的：语料 24 → 33 → **47 条**（新增的 14 条 e* 全是「改之前实测抠出空、改之后抠得出」的
// 形态：`.replace` / `.slice` 改形、`'e:'+ev.type` 拼接、`` `evt:${ev.type}` `` 带文本模板串、
// 逗号表达式、对象字段 / 类字段 / 数组元素存取），另有八类**仍抠不出事件名、但现在会当场红**：
// `/^m$/.test(String(ev.type))`、`if (String(ev.type).startsWith('mem'))`、`HANDLERS[String(ev.type)]?.()`、
// `MAP.get(String(ev.type))`、`hit(String(ev.type))`（跨函数）、`export function f(ev){return ev.type;}`（跨文件）、
// `['x'].some(v => v === ev.type)`、`ev.type === NAMES.memory`（事件名不是字面量）。
// **这几份数字都是本轮真跑的**（探针脚本 + 下面的用例）：**47 条语料本轮判据 47/47 认出**、
// 第 3 轮开工时那版判据认不出其中 9 条、第 2 轮交付的判据认不出其中 20 条、旧行级正则认不出其中 45 条；
// **12 条 antiCanary 三版判据都是一条都没认出**。
// 语料从 11 条 antiCanary 里挪走了 1 条（`` `evt:${ev.type}` === 'evt:memory' ``）：它断言的是**旧**行为
// （「不该被认出来」），而本轮之后它是一次真消费，留着就成了逼判据放宽的反向棘轮。挪成 e1 语料，
// 期望值写的是 `evt:memory`（拼好的整串，不是 `memory`）——它会走规则 g「清单里没有这个名字」逼人表态。
//
// ——— 2026-09-08 第五轮返工：把「抄进容器当字段」那条白名单的**前提**补实 ———
// 第四轮立起「容器污点」轴（containerOf / noteContainer / containerKeys），让
// classifyTaintedUse 第一条 `return null`（`{ t: ev.type }` 抄进另一个容器）的理由从
// 「但愿取得回来」变成「取出来那一下由 isContainer 认得回来」。本轮复核发现那个前提**只兑现了一半**：
// 记容器的入口只有两处——变量声明与 `=` 赋值，**且两处都要求左边是一个标识符**。于是容器一旦落在
// 名字以外的地方，取出来那一下就认不回来，而抄进去那一下又早被白名单放行了＝整道闸零违例。
// 本轮自造 8 条邻居形态实测，4 条穿过去：
//   · `class C { o = { t: ev.type } }` + `c.o.t`（容器长在类字段初始化上）
//   · `holder.bag = { t: ev.type }` + `holder.bag.t`（容器赋给一条成员路径）
//   · 类内 `this.bag = { t: ev.type }` + 类外 `c.bag.t`
//   · `const mk = () => ({ t: ev.type })` + `mk().t`（容器当返回值流出本文件里的一个函数）
// 再往外推又抠出三条：`new C().bag.t`（连局部名都不落）、`const bag = { inner }`（简写字段装着容器）、
// `arr.push({ t: ev.type })` + `arr[0].t`（把容器存进一个局部名身上）。
// 修法是**补账不是加白名单**：容器污点从 2 个记账入口扩到 5 个——局部名 / 成员路径原文 /
// 类字段（含 `new C().字段`）/ 本文件里定义的函数的返回值 / 「存进去」的动词（STORE_METHODS）。
// 七条形态修完逐条实测转红（语料 f1–f7），本仓 `node scripts/three-face.mjs` 仍 exit 0（零新违例），
// 七张准许清单一条没涨。
// 对照组说明这确实是**容器这一侧独有**的漏：同一条逃逸路径上值污点一直是诚实的——
// `() => ev.type`、`function f(){return ev.type}`、`class C { get t(){ return ev.type; } }`
// 三条本轮实测都报 [m]「当返回值流出这个函数」。
//
// ——— 2026-09-08 第六轮返工：把「容器落到账外」从静默翻成 [m]（根因在 collectUnaccounted 的第四道闸）———
// 第五轮补的是**记账入口**，补一条堵一条；复核用 13 条同一份文件之内的新形状证明这条路走不完，
// 并挖出了根因：collectUnaccounted 的闸里有一条 `isTainted(n)`，而容器污点走 containerKeys 那条
// **独立的账**，永远不满足 isTainted——整条容器轴对规则 m 结构性不可见。本轮两手都做：
//   ① 记账入口再补九条（类 getter / 对象字面量里的箭头 / 类字段箭头 / 静态字段 / extends 链 /
//      函数别名 / 形参默认值 / `Object.assign` / 路径的静态下标归一），语料 g1–g9 钉着；
//   ② **另跑一趟**（collectUnaccountedContainers）：容器走到这一趟还没有收据的，按 classifyContainerUse
//      分类报 [m]，认不出的形状落到兜底「容器用法认不出（节点种类）」。
// 【第六轮这里写过一句总断言「从此新形状默认是红的，不是默认静默」——那句是假的，复核用 20 条
//  同一份文件之内的形状证伪（`&&` 产出的容器、复合赋值、函数存进数组/Map/类字段再取回来调用……）。
//  第 9 轮把它删掉，改成**两张实测清单**（能接住的 / 接不住的），写在下面「第 9 轮」那一节。
//  别再往这里写「一律」「默认红」这种没有清单兜底的话——连着两轮栽在同一句上。】
//
// ——— 2026-09-09 第 9 轮返工：**同族清单**（修一处不算修完：那一类的每个入口都要过同一把尺子）———
// 前几轮的病是「修实例、没修类」：找到一个绕过就补一条判据接住那个写法，却没回头把**那个写法
// 所属的那一类入口**过一遍。于是下一轮换个 token 就又穿过去——连着三轮。
// 本轮的做法：先把「那一类」的边界写清楚，把成员**逐个列出来**，逐个真造样本跑一遍，
// 红的记账、绿的要么修掉要么写进下面的「接不住」清单并把代价量出来。三族与逐条结果如下。
//
// 【族① 把函数存进某处再取回来调用】边界＝「funcContainers 是一本按名字记的账，而函数可以先被
//   存到别处、再取回来调」。成员逐个跑（开工那版 = 提交 a554b9e1）：
//     const 声明✔已红 / 函数声明✔已红 / 对象字段✔已红（g11）/ 对象简写字段✔已红 / 类字段箭头✔已红 /
//     对象展开✔已红 / Object.assign✔已红 / 对象解构✔已红 ——以上 8 个入口本来就红；
//     **赋值式别名 / 数组元素 / Map / 类字段里的数组 / 数组解构 / 逗号 / 三元 / 成员路径 / this 字段 /
//     push / getter 返回函数 / 对象字面量 getter / 对象字面量方法 / 函数返回函数 /
//     call / apply / bind —— 17 个入口逐条实测 GREEN（整道闸零违例）**。
//   本轮不再一个存法补一条判据，换了个记法收口：把「返回容器的函数」本身**当成一个装着 FN_KEY 的
//   容器**（见 FN_KEY），于是这 17 条走的是容器那一套现成的搬运与记账机制，一次性全接住；
//   取回那一下由 containerOf 的「调一个装着 FN_KEY 的东西 → 结果按 ANY 容器算」收口。
//   语料 h1–h14 + call/apply/bind 钉着。族①今天**只剩一条不抠名字**：形参默认值挂函数
//   （`(g = mk) => g().t` 那一式的结果当返回值流出，报 [m]「当返回值流出这个函数」——红，不是静默）。
//
// 【族② 容器搬运路径】边界＝「哪些二元运算算出来还是原来那个容器」。从前 containerOf 手写着
//   `|| ?? ,` 三种，而 classifyContainerUse 见到**任何**二元式都放行给「结果那一层」——`&&` 与
//   `= ||= ??= &&=` 掉在两者的缝里：放行了，而结果那一层根本不装着。本轮把这件事收成**两张显式清单**
//   （CONTAINER_CARRY_OPS 搬运 / CONTAINER_DROP_OPS 结果是新造的原始值），三处消费方（containerOf /
//   containerLanded / classifyContainerUse）共用同一份真源，两张表之外的运算符落到兜底红。
//   成员逐个跑：`|| ?? , ?: await 展开 as/括号` 本来就红；**`&&`、`&&` 链、`(x = 容器)`、`(x ||= 容器)`、
//   `(x ??= 容器)`、`(x &&= 容器)` 六条实测 GREEN**，本轮全转红（语料 h15–h19）。
//   `+=` **故意不在搬运表里**：`bag += 容器` 算出来是字符串 "[object Object]"，事件名没被带出去。
//
// 【族③ 容器落进某个名字 / 路径 / 类字段】边界＝「写进去那一下记的键，与读回来那一下算的键对不对得上」。
//   成员逐个跑：名字声明 / 名字赋值 / 路径点号 / 路径静态下标 / this 点号 / 数组静态数字下标 /
//   类字段初始化 / 类静态字段 / 形参默认值 / Object.assign / push 到裸名字 / 嵌套路径 —— 12 个本来就红；
//   **`this['x'] =`（值与容器两侧）、`arr[arr.length] =`（值与容器两侧）、`arr[i] =`、`holder[k] =`、
//   写点号读下标 —— 7 条实测 GREEN**，本轮全转红（语料 h20–h26）：静态下标按点号归一进类账，
//   折不出静态键的下标把**基座整个记成 ANY 键容器**（与 `const a = [ev.type]` 同一套算法）。
//   另修掉**两处发空头收据**（记进一本谁也读不回来的账，比不记还糟——不记会落到 [m]）：
//     · returnedContainerKeys 的「不下钻进嵌套函数」清单漏了 MethodDeclaration / GetAccessor /
//       SetAccessor / Constructor（既漏报「对象字面量方法返回容器」，又把里层的 return 扣到外层函数
//       头上**凭空造一次误红**）——现在与 enclosingFunctionOf 共用 isFunctionLike 一份真源；
//     · 对象字面量里的 getter 走了类 getter 那条记账支：收据发了，而 noteClassContainer 拿到的类名是
//       null、notePathContainer 记的是一条谁也读不到的 `this.o`——现在按「长在类里还是对象字面量里」
//       分两路，两路都真有账可落。
//   还补上 setter：`class C { set o(v) { this.bag = v } }` + `c.o = 容器` 从前只按 `c.o` 记，读回来
//   写 `c.bag` 接不上（又一张空头收据）。**修法是多跟一跳、不是砍**：`c.o` 那条照记，另把 setter 的
//   形参也认作收下了这份东西，下一轮不动点里 `this.bag` 就记上了。本轮先写成「有 setter 就别记账、
//   落到规则 m」，当场实测丢能力——getter/setter 成对时 `c.o = ev.type; c.o === 'memory'` 从红掉回
//   零违例（用「拒绝」替代了本来能完成的活），已撤，用例钉着。本仓 setter 用量 0 处，代价实测为零。
//
// 【本轮的代价（全仓 apps/backend/src 250 份，HEAD a554b9e1 vs 现版，按 文件:行|分类|表达式 对照）】
//   lostUses=0 gainedUses=0 lostM=0 **gainedM=1**——唯一新增的那处是
//   `models/store.ts:794 容器传给 map()（strip）`，落在 unclaimedFaces 那 17 份整份登记过的文件里，
//   规则 m 本来就不判它，所以**新豁免 0 条、七张准许清单一条没涨、基线一个字没动、门禁仍 exit 0**。
//
// 【已知**能接住**的入口清单】（逐条真造样本跑出来的，不是保证；样本全在 eventDetectionCanaries 里）
//   · 值污点落在名字 / 成员路径原文 / 类字段（点号与静态下标两种写法）/ 数组下标上，再取回来比；
//   · 容器落在名字 / 成员路径 / this 字段（点号与静态下标）/ 类字段初始化 / 静态字段 / 继承来的字段 /
//     形参默认值 / Object.assign / push·add·set 到裸名字 / 折不出静态键的下标（记基座为 ANY）；
//   · 容器经 `|| ?? , && ?: await 展开 括号/as` 与 `= ||= ??= &&=` 整式搬运；
//   · 函数返回容器：函数声明 / 赋给名字的箭头与函数表达式 / 类字段箭头 / 对象字面量里的箭头 /
//     对象字面量的 getter 与方法 / 类 getter；
//   · 把这样的函数存进 **const/赋值式/对象字段/对象简写/数组/Map/类字段/类字段里的数组/形参默认值/
//     对象解构/数组解构/push/Object.assign/展开** 再取回来调，含 `(0,mk)()`、`(a?b:c)()`、
//     `mk.call/apply/bind`、`pick()()`、`api.m()`、`arr[0]?.()`；
//   · 复合赋值（`||= ??= &&= +=`）在值污点与容器两侧的存入（第 8 轮并入 ASSIGN_KINDS 一份真源）。
//
// 【已知**接不住**的入口清单】（同上，逐条实测；这就是这道闸今天的射程边界）
//   · **判别式不是 `.type` 字段**（`ev.kind === 'memory'`）——污点源只有「读 .type 成员」这一个入口，
//     换个字段名整个不在射程里。这是前提，不是兜底能救的（协议换字段要连 isTypeRead 一起改）。
//   · **跨文件**：`export const api = { get o(){ return {t: ev.type}; } }` / `export function mk(ev){…}`
//     ——在本文件里它落在账上、没有违例可报，取出来那一下在**另一份文件**，本闸不跟跨文件数据流
//     （与值污点同一条边界）。代价：要跟就得建全仓符号表 + 跨文件不动点，那是另一件工程。
//   · 容器交出去、而那次**调用的结果又被接住**：`const p = (ev) => send({ t: ev.type }); p(ev).t`
//     ——本闸把「交出去再拿回来」建模成「返回值装着同一份容器」（`structuredClone(bag).t` 靠的就是它），
//     于是这一式被当成「p 返回一个容器」而不是逃逸。写成语句式（结果没人接）当场红，两式都有用例钉着。
//   · 类**方法**返回容器、成员路径当接收者的 push（`holder.arr.push(…)`）：**抠不出事件名，但会报 [m]**
//     （不是静默）。为什么不记：按方法名 / 按路径记账实测让 models/store.ts 一份文件分别冒 81 / 70 处
//     新 [m]（全仓 34→101 / 34→90），那不是收严是把闸淹掉。
//   · 形参默认值挂函数、赋值式数组解构取函数：同上，**报 [m] 不抠名字**。
//   · `Object.defineProperty(bag,'o',{value: 容器})`、生成器 `yield 容器`：同上，**报 [m] 不抠名字**。
//
// AST 判据按「污点源 → 传播 → 汇点 → 没进汇点的怎么办」四段（下面这份是判据的**全部**内容）：
//   污点源 = **读一个对象的 `type` 成员**（`x.type` / `x?.type` / `x['type']`，外面套几层
//   括号 / `as T` / `!` 都算）。排掉「调一个名叫 type 的方法」（`res.type('html')`）。
//   传播 = `String(…)`、在污点值身上调**任何**方法（`.trim()` / `.toLowerCase()` / 也包括
//   `.replace()` / `.slice()` 这些改形的）、`|| ''`、`?? ''`、`+` 拼接、逗号表达式、三元、
//   任意模板串插值、赋给局部变量、存进对象 / 类 / 数组的字段再按同一条路径取出来
//   （`const o = { t: ev.type }; o.t`、`this.t = …; this.t`、`const a = [ev.type]; a[0]`），
//   以及对象 / 数组解构（含函数参数上的解构与任意层嵌套）；**以及一切没列进 BREAK_TAINT 的表达式**
//   ——兜底那一支是「带着污点继续走」，不是「放行」。
//   汇点 = 污点值与**字符串字面量**做 `===` / `!==` / `==` / `!=` 比较（左右皆可），
//   或 `switch(污点值)` 的 `case '字面量'`，或 `[ '…','…' ].includes / .indexOf(污点值)`
//   / `Set.has(污点值)`，或 `Object.is(污点值, '字面量')`。
//   命中一次就算一次「事件消费」，事件名 = 那个字面量。
//   没进汇点的 = 规则 m：每一处「极大污点表达式」都要有交代，交代不了就红（见规则 m 那一段）。
// **旧正则没有删**：它与 AST 取并集（规则 a/b/g 用并集），并另立规则 k 做单向自检——
//   「旧正则在代码行上看得见、AST 却没看见」当场红，AST 判据回退时这条会先叫。
//
// 判据自检（照 scripts/single-source-gate.mjs 的 canary / antiCanary 成法）：
//   · 旧正则形状自带必须命中的样例与必须不命中的反例（eventShapeCanaries / eventShapeAntiCanaries）；
//   · AST 判据自带整份反例语料（eventDetectionCanaries：一段真 TS 源码 + 必须抠出来的事件名集合）
//     与反例（eventDetectionAntiCanaries：必须一个都抠不出来的源码）；
//   · 每条 capability 自带 antiAnchor（明确不该命中的样例串）；
//   · 每条 capability 的锚在每个 presentIn 面必须真命中 ≥1，且**至少一处落在非注释、
//     非整段字符串字面量的位置**（规则 a）——只剩一行注释提到锚时不算在场。
//     这一条**事件类与非事件类同样适用**（2026-09-08 第二轮返工才补上）：在此之前它只管
//     8 条非事件类能力，37 条事件类的在场判定无条件吃旧正则的命中，而旧正则不分注释——
//     复核端到端实测：把 channels/engine-chat.ts 唯一那处 `else if (ev.type === 'status' && ev.text)`
//     原地改写成注释、台账一个字不改，`node scripts/three-face.mjs` 与 `source-gates.mjs` 双双 exit 0。
//
// **本闸自己踩过的坑，写在这里当判例**（这正是它要防的病）：
//   侦察阶段用 `grep -rln acquireEngineSlot apps/backend/src` 得出「网页对话面根本没进公平名额池、
//   注释与代码对不上」，还准备把它当成一条分歧记进清单。实测是错的：网页对话面在池子里，
//   只是用的另一个入口名——apps/backend/src/chat/jobs.ts:6 `import { sharedEngineGate }`、
//   :257 `private engineGate = sharedEngineGate();`。**按名字判**（一个函数名一把 grep）
//   当场判出一条不存在的分歧；按事实判（同一个池的两个入口都当锚）才对得上。
//   所以 fair-gate 这条的锚是 `(?:acquireEngineSlot|sharedEngineGate)\(`，两个名字都认。
//
// **已知认不出**（2026-09-08 第三轮返工当天逐条真跑 analyzeEventUses() 记下来的事实，不是保证）。
//  第三轮之后这份清单的性质变了：从前它是「这些写法整道闸看不见」，现在**只剩一条是真看不见**，
//  其余全都变成了「抠不出事件名、但会当场报 [m] 红」——从「静静放行」变成「必须有人说一句」。
//   · 真看不见（这道闸的**射程边界**）：事件的判别式不是 `.type` 这个字段名。
//     `ev.kind === 'memory'` / `frame.event === 'memory'` 一律看不见——本闸的污点源只有
//     「读 `.type` 成员」这一个入口，换个字段名就整个不在射程里。这不是兜底能救的，
//     是这张清单的**前提**（台账管的就是 `.type` 这套引擎事件协议）。哪天协议换字段，
//     这里要连同 isTypeRead 一起改，别指望兜底替你发现。
//   · 抠不出事件名、但会红（实测逐条确认过，报文分类写在括号里）：
//     - `ev.type === NAMES.memory` / `=== n`（局部常量）/ `=== \`${p}zz\``（带别的插值的模板串）
//       → [m]「与一个『算出来的名字』比」；
//     - `['memory'].some(v => v === ev.type)`、`.find` / `.filter` 同理 → 同上（回调形参不在污点集里，
//       比较的另一侧是个变量而不是字面量）；
//     - `hit(String(ev.type))`（污点当实参交给另一个函数）→ [m]「传给 hit()」；
//     - `export function f(ev) { return ev.type; }`（污点当返回值流出，跨文件再比）→ [m]「当返回值流出这个函数」；
//     - `/^memory$/.test(String(ev.type))`、`MAP.get(String(ev.type))` → [m]「传给 test() / get()」；
//     - `if (String(ev.type).startsWith('memory'))` → [m]「拿一个方法算出来的真假值分支」；
//     - `HANDLERS[String(ev.type)]?.()`（查表分派）→ [m]「用法认不出（CallExpression）」。
//     本仓今天落到 [m] 的那几处全都在 typeUseWaivers 里逐条登记着（**24 条**，进棘轮只许降）——
//     那张表就是「这道闸的盲区在本仓的实例清单」，不是「合规写法清单」。
//     （数字随代码变，要当下的账跑 `node scripts/source-gates.mjs` 看 ⑧ 那行的 typeUseWaivers=。）
//   · **装着事件名的容器落到账外**（第五轮写进这份清单、第六轮**改掉**的一条）：
//     第五轮这里写的是「这几条既抠不出事件名、也不报 [m]，是真放行」，理由是「翻成 [m] 要 30 条豁免＝净亏」。
//     复核把这条的**根因**挖出来了：collectUnaccounted 的闸里有一条 `isTainted(n)`，而容器污点走
//     containerKeys 那条独立的账，**永远不满足 isTainted**——所以不是「这一族形状漏了几个」，
//     是整条容器轴对规则 m **结构性不可见**；复核据此自造 13 条**同一份文件之内**的形状全部穿过去，
//     而这里当时还写着「本文件之内的取回路径本轮已全部补账」（那句话是假的，已删）。
//     第六轮的做法是**两手都做**：
//       ① 记账入口再补九条（类 getter / 对象字面量里的箭头 / 类字段箭头 / 静态字段 / extends 链 /
//          函数别名 / 形参默认值 / `Object.assign` / 静态下标归一化），那 13 条里的 9 条现在抠得出事件名
//          （语料 g1–g9 钉着）；
//       ② 容器侧另立一趟扫描（collectUnaccountedContainers）：走到这一趟还没有收据的容器按
//          classifyContainerUse 分类报 [m]，认不出的落到兜底「容器用法认不出（节点种类）」。
//       【这里第六轮跟着写了一句「从此新形状默认是红的，不是默认静默」——**那句是假的，已删**。
//        复核当场用 20 条同一份文件之内的形状证伪。第 9 轮不再写这类总断言，改成下面「第 9 轮」
//        那两张逐条实测的清单。】
//     代价是本轮真跑出来的：全仓 apps/backend/src 新增 34 处 [m]（12 份文件），其中落在四面账内的
//     15 处 / 9 份文件逐条登记进 typeUseWaivers（12 → 24 条，基线同步），另 19 处落在 unclaimedFaces
//     那 17 份整份登记过的文件里，规则 m 本来就不判它们。
//     **今天仍然认不出的**（写清楚，别当成万能）：
//       - 容器 `export` 出去再跨文件取——跨文件数据流本闸不跟（与值污点同一条边界）；
//       - 容器交给另一个函数、而那次**调用的结果又被接住**时不报：本闸把「交出去再拿回来」建模成
//         「返回值装着同一份容器」（`structuredClone({t: ev.type}).t` 那条语料靠的就是这个），
//         于是 `const p = (ev) => send({ t: ev.type })` 这一式被当成「p 返回一个容器」而不是逃逸。
//         写成语句式 `send({ t: ev.type });`（结果没人接）当场红——两式实测过，用例钉着。
//       - 类**方法**返回容器（`class C { mk() { return {t: ev.type}; } }`）抠不出事件名，但会报 [m]。
//         为什么不按方法名记进 funcContainers：本轮实测过，记了之后 models/store.ts 一份文件冒 81 处
//         新 [m]（`getConfig()` 装着 `providers` 键，取出来那一下按模型算成「把事件名取出来了」，
//         `p.id` / `p.models` 一路跟着变污点，全仓 34 → 101），那不是收严是把闸淹掉。
//       - 成员路径当接收者的「存进去」（`holder.arr.push({t: ev.type})` / `this.arr.push(…)`）同上：
//         抠不出名字、报 [m]；按路径记的代价实测是全仓 34 → 90（models/store.ts 一份 70 处）。
//  另有三处是**偏严**（会误红、不会误绿）：
//   · 局部变量的污点按「这份文件里这个名字」记、不按作用域，所以同一份文件里另一个同名变量与
//     字面量的比较也会被算成一次命中——代价是多出来的那几处要逐条登记
//     （chat/jobs.ts 那条 `clearInterval(t)` 的登记就是这么来的：那个 t 是定时器句柄，
//      与 journalAppend 里 `const t = String(ev.type||'')` 只是重名）。
//     **容器那一侧同一套代价**：本轮 15 条登记里有 4 条就是这么来的（当时某个已删文件里的 `t`、
//     engine-run.ts:841/890 与 studio/routes.ts:1085 的 `out`——都是同一份文件里另一处同名局部把
//     容器账带过来的），逐条写在 typeUseWaivers 的 reason 里；
//   · 成员路径的污点按**路径原文**记（`this.t` / `o.t`）；下标能折成静态串时按点号归一
//     （`o['t']` 与 `o.t` 是同一条路径，第六轮补的——在此之前这一条是**误绿**不是偏严，语料 g9 钉着），
//     折不出静态串的下标（`a[0]` / `a[i]`）仍按原文，同名字段一样偏严；
//   · 解构不看被解构的对象是谁：`const { type } = anything` / `({ type }) => …` 一律算污点源。
//
// 用法：node scripts/three-face.mjs [--root <目录>] [--explain] [--json]
//   --explain 只多打印分歧表（打印给人看的；今天没有任何脚本读它）。
//   **退出码与不带参数时逐位一致**——「跑 --explain 就绿」会长成下一个逃生口，这条有用例钉着。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { listSourceFiles, readTextFile } from './repo-files.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const MANIFEST_REL = 'docs/three-face-manifest.json';
export const BASELINE_REL = 'docs/three-face-baseline.json';
/** 门禁看的源码根：四个启动面与共用底座都在这棵树下。 */
export const SCAN_ROOT = 'apps/backend/src/';

const STATUSES = new Set(['decided', 'todo']);
const CLAIMS = new Set(['present', 'absent']);

/**
 * 反例语料的**必备 id**，写死在判据这一侧。
 *
 * 为什么写死：语料本身可以被整份掉包——复核实测过，把 32 条语料全换成 32 条同款最弱写法
 * （`ev.type === '__dupN__'`）→ exit 0，因为当时的自检只卡「条数 ≥ 20」与「每条 names 抠得出」。
 * 条数也一样是空话：24 条砍到 20 条照样 exit 0，而头注写着「24 条…不许缩水」。
 * 现在缺任何一个 id 都当场红，写在判据里而不是台账里——台账被改时这份清单不跟着动。
 *   a* = 第一轮复核给的绕过样本；b* = 本仓 grep 出的现存写法；
 *   c* = 邻居形态；d* = 第二轮复核自造并实测绕得过去的最近邻；
 *   e* = 第三轮补的 14 条，分两批：
 *        e1–e8 是把传播的兜底改成「默认从严」之后新认出来的形态（改形方法 / 拼接 / 带文本模板串 /
 *          逗号表达式 / 对象字段 / 类字段 / 数组元素）——这 8 条在改之前逐条实测抠出「空」；
 *        e9–e14 是**变异表**逼出来的（把判据的某个分支单独关掉，整套用例照绿＝那条分支零覆盖）：
 *          下标写法的方法调用 / 数组解构带空位 / 解构改名 / 具名 Set 的 has / 要迭代两轮才传到位 /
 *          带括号的比较。它们在第 3 轮开工那版判据上本来就认得出，补进来是为了别再没人看着。
 *   f* = 第五轮补的 7 条：**容器落在名字以外的地方**（类字段初始化 / 成员路径 / this / 本文件里
 *        某个函数的返回值 / `new C().bag` / 简写字段装着容器 / push 进一个局部数组）。这 7 条在
 *        第 5 轮开工那版判据上逐条实测＝**整道闸零违例**（既抠不出事件名、也不报 [m]），
 *        修完 7/7 抠出事件名——它们钉的是「抄进容器当字段」那条白名单的前提
 *        （取出来那一下认得回来），见 containerPaths 那段。
 *   g* = 第六轮补的 9 条：容器落在**账外**的九条邻居（类 getter / 对象字面量里的箭头 / 类字段箭头 /
 *        静态字段 / extends 链 / 函数别名 / 形参默认值 / `Object.assign` / 写下标读点号）。
 *        它们是第五轮那句「本文件之内的取回路径本轮已全部补账」被复核证伪的那一批——在第 6 轮开工
 *        那版判据上逐条实测**整道闸零违例**（`node p.mjs g` 跑 pristine 副本 9/9 GREEN），
 *        补完记账入口后 9/9 抠出事件名。另有 3 条同族形状今天抠不出名字、但会当场报 [m]
 *        （类方法返回容器 / 成员路径接收者的 push 两式），钉在 three-face-gate.test.ts 里。
 */
const REQUIRED_CANARY_IDS = [
  'a1-optional-chain', 'a2-double-quote', 'a2b-backtick', 'a3-switch-case', 'a4-camel-name',
  'a5-yoda', 'a6-bracket', 'a7-cast-any', 'a8-loose-eq', 'a9-loose-ne',
  'b1-parse-cast', 'b2-upper-name', 'b3-opt-chain-real', 'b4-two-step-local',
  'b5-two-step-direct', 'b6-two-step-or',
  'c1-destructure', 'c2-nested-member', 'c3-multiline-split', 'c4-switch-double-quote',
  'c5-array-includes', 'c6-index-call-chain', 'c7-this-member', 'c8-nonnull-assert',
  'd1-param-destructure', 'd2-nested-destructure', 'd3-string-lowercase', 'd4-or-empty-trim',
  'd5-array-indexof', 'd6-template-wrap', 'd7-optional-trim', 'd8-object-is', 'd9-array-destructure',
  'e1-concat-template', 'e2-replace-reshape', 'e3-slice-reshape', 'e4-string-concat',
  'e5-comma-expr', 'e6-object-field', 'e7-this-field', 'e8-array-element',
  'e9-bracket-method', 'e10-array-hole', 'e11-rename-destructure', 'e12-set-has',
  'e13-two-pass', 'e14-paren-eq',
  'f1-class-field-container', 'f2-member-path-container', 'f3-this-container',
  'f4-func-returns-container', 'f5-new-field-container',
  'f6-shorthand-container', 'f7-store-method',
  'g1-class-getter-container', 'g2-object-fn-container', 'g3-class-field-arrow-container',
  'g4-static-field-container', 'g5-extends-field-container', 'g6-func-alias-container',
  'g7-param-default-container', 'g8-object-assign-container', 'g9-bracket-path-container',
  'g10-tagged-template-container', 'g11-func-alias-on-field',
  // h* = 第 9 轮的**同族清单**：不再「找到一个绕过补一条判据」，而是把那处修法所属的**那一类入口**
  //      逐个列出来、逐个真造样本跑一遍。三族各自的成员表与「已知接不住」写在头注「第 9 轮」那一节。
  //   族① 把函数存进某处再取回来调用（h1–h14）：赋值式别名 / 数组元素 / Map / 类字段里的数组 /
  //        解构 / 逗号 / 三元 / 成员路径 / this 字段 / push / getter 返回函数 /
  //        对象字面量的 getter 与方法 / 函数返回函数。**这 14 条在第 9 轮开工那版判据上逐条实测 GREEN**
  //        （整道闸零违例，既抠不出名字也不报 [m]）。
  //   族② 容器搬运路径（h15–h19）：`&&` 与 `= ||= ??= &&=` 整式的值。同上，开工那版逐条 GREEN。
  //   族③ 容器落进名字 / 路径 / 类字段（h20–h26）：`this['x']=` 下标写法（值与容器两侧）、
  //        折不出静态键的下标（`arr[arr.length]=` / `arr[i]=` / `holder[k]=`，值与容器两侧）、
  //        写点号读下标。同上，开工那版逐条 GREEN。
  'h1-func-alias-by-assign', 'h2-func-in-array', 'h3-func-in-map', 'h4-func-in-class-field-array',
  'h5-func-by-destructure', 'h6-func-comma-callee', 'h7-func-ternary-callee', 'h8-func-on-member-path',
  'h9-func-on-this-field', 'h10-func-pushed-into-array', 'h11-getter-returns-func',
  'h12-object-literal-getter', 'h13-object-literal-method', 'h14-func-returns-func',
  'h15-and-carries-container', 'h16-assign-expr-carries', 'h17-orassign-expr-carries',
  'h18-nullishassign-expr-carries', 'h19-andassign-expr-carries',
  'h20-this-bracket-container', 'h21-array-length-index-container', 'h22-array-var-index-container',
  'h23-dynamic-path-index-container', 'h24-this-bracket-value', 'h25-class-field-read-by-bracket',
  'h26-array-length-index-value',
  'h27-func-via-call', 'h28-func-via-apply', 'h29-func-via-bind',
  'h30-setter-one-hop', 'h31-setter-keeps-old-path',
];

/**
 * decided（已署名的刻意缺席）的 evidence 必须长得像**亲自读过的出处**：至少一处 `路径:行号`。
 * 复核实测：把 71 条 evidence 一律改成 "x" → exit 0，而规则 d 的报文写着「必须给出亲自读过的
 * 文件:行 做依据」。这条把那句话变成判据。
 * 已知的松处：它只认形状不认真假——写一个不存在的行号照样过。它挡的是「整批清空成占位符」，
 * 不是「编一个出处」；后者靠 legacyAssertions 与规则 a/b 的反向覆盖去撞。
 */
const EVIDENCE_CITE = /(?:[A-Za-z0-9_.\-]+\/)*[A-Za-z0-9_.\-]+\.(?:ts|tsx|mts|cts|mjs|cjs|js|json|vue|py|ps1)\s*[:：]\s*\d+/;

// ——————————————————————————————————————————————————————————————
// AST 判据：读 type 成员 → 与字符串字面量比 = 一次事件消费
// ——————————————————————————————————————————————————————————————

const EQ_KINDS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

// 「把右边这个值存进左边」的赋值运算符——**含复合赋值**。
// 为什么必须含：`t ||= ev.type` 与 `t = ev.type` 存进去的是同一个东西，只是多了个「原来为空才存」的条件；
//   只认 `=` 的话，记账那一趟看不见这次存入，极大污点表达式就变成 `t ||= ev.type` 自己、
//   父节点是 ExpressionStatement，被「算出来就扔」那条合规分支静静放行——
//   实测：`let t=''; t ||= ev.type ?? ''; t === 'memory'` 整道闸 exit 0 且报文里连事件名都没有，
//   而 `t = ev.type` 写法当场红。本仓 `||= ??= &&=` 在用 78 处（2026-09-08 实测）。
// 这份清单是三处消费方（记账那一趟 / classifyTaintedUse / classifyContainerUse）的唯一真源，
//   别再各写各的——它们判的是同一件事。
const ASSIGN_KINDS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,        // ||=
  ts.SyntaxKind.QuestionQuestionEqualsToken, // ??=
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, // &&=
  ts.SyntaxKind.PlusEqualsToken,          // += （字符串拼接把事件名带过去）
]);
const isAssignTo = (op) => ASSIGN_KINDS.has(op.kind);

/** 会**先把两边转成原始值再比**的相等运算（`==` / `!=`）——容器走这一支时事件名真的被比出来了。 */
const LOOSE_EQ_KINDS = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

// 「这个节点自己就是一个函数」——**七种全列**（普通函数三种 + 类/对象字面量里的方法、
// getter、setter、构造器）。两处消费方共用这一份真源：enclosingFunctionOf（往上找「这个 return
// 属于谁」）与 returnedContainerKeys 的「不下钻进嵌套函数」。
// 为什么必须是同一份：第 9 轮之前两处各写各的，往上找的那份七种全列、往下不下钻的那份只列了三种
// ——一份认得出「这是另一个函数」、另一份认不出，同一棵树上两把尺子，于是里层方法的 return
// 被扣到外层函数头上（复核 d5 漏报 / d6 误红）。
// 不用 `ts.isFunctionLike`：它把 FunctionType / MethodSignature / IndexSignature 这些**类型节点**
// 也算进去，那几种里没有可执行的 return，混进来只会让判据的边界变模糊。
const isFunctionLike = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)
  || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)
  || ts.isConstructorDeclaration(n);

// 「这个二元运算把左右两边的**容器**原样带到结果上」——容器搬运路径的唯一真源。
// 三处消费方共用：containerOf（结果那一层装不装着）/ containerLanded（顺着搬运链找收据）/
// classifyContainerUse（父节点是二元式时该不该放行给「结果那一层」去交代）。
// 为什么必须是同一份：第 9 轮之前 containerOf 只认 `|| ?? ,`，而 classifyContainerUse 见到**任何**
// 二元式都 `return null` 并注释「结果那一层自己也装着，由它交代」——`&&` 落在两者的缝里：
// 放行了，而结果那一层根本不装着，没有「它」来交代。实测 `const c = cond && { t: ev.type }; c.t === 'memory'`
// 整道闸零违例，只把 `&&` 换成 `||` 当场点名。
// **`+=` 不在这份清单里**（虽然它在 ASSIGN_KINDS 里）：`bag += { t: ev.type }` 算出来的是
// 字符串 "[object Object]"，事件名并没有被带到结果上——那一支由值污点的 `+` 拼接管。
const CONTAINER_CARRY_OPS = new Set([
  ts.SyntaxKind.BarBarToken,                    // a || 容器
  ts.SyntaxKind.QuestionQuestionToken,          // a ?? 容器
  ts.SyntaxKind.CommaToken,                     // (0, 容器)
  ts.SyntaxKind.AmpersandAmpersandToken,        // a && 容器（第 9 轮补）
  ts.SyntaxKind.EqualsToken,                    // (x = 容器) 整式的值就是那个容器
  ts.SyntaxKind.BarBarEqualsToken,              // (x ||= 容器) 同上（第 9 轮补）
  ts.SyntaxKind.QuestionQuestionEqualsToken,    // (x ??= 容器) 同上（第 9 轮补）
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,  // (x &&= 容器) 同上（第 9 轮补）
]);

// 「这个二元运算算出来的是一个**全新的原始值**（布尔 / 数字 / 字符串），容器没被带到结果上」——
// 与 CONTAINER_CARRY_OPS 配成**一对显式清单**，两张表之外的运算符一律当「没见过」判红。
// 为什么要把它写全、而不是「不在 carry 里就 return null」：那正是第 9 轮被证伪的那句话的写法
// ——一句「其余都由结果那一层交代」把 `&&` 放行了，而结果那一层根本不装着。两张表都列出来，
// 日后 JS 加一个新运算符（管道 `|>` 之类）时它两边都不在，落到兜底红，而不是静静放行。
// 判据：JS 里能「算出来还是原来那个对象」的二元运算只有 `|| && ?? ,` 与赋值族（上面那张表），
// 其余每一种的结果都是新造的原始值——所以这张表是**穷举**，不是抽样。
const CONTAINER_DROP_OPS = new Set([
  // 比较：结果是布尔。`bag === other` 比的是引用，事件名没出来。
  // **`< > <= >=` 不在这里**（第 10 轮拿出来）：关系比较会先把两边 toString，
  // `const a = [ev.type]; a >= 'memory' && a <= 'memory'` 就是一次按事件名分支——
  // 「结果是新造的原始值」这句话对，但它挡不住「比较本身按名字分了支」。落到兜底报 [m]。
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword,   // `'k' in bag`：结果是布尔
  // 算术 / 拼接：`bag + ''` 是 "[object Object]"，里面的事件名并没有被拼出来
  ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken,
  // 位运算：结果是数字
  ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  // 「先算成原始值再存回去」的复合赋值：存进左边的已经不是这份容器了
  ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
]);

/**
 * 「把容器交给它、拿回来还是同一份东西」的**保形调用**——显式清单，清单之外一律**不算落账**。
 *
 * 极性要看清楚：**清单之内走宽松那一支**（「交出去再拿回来」算这份容器还在账上，不必交代），
 * **清单之外走从严那一支**（算真交出去了，由容器侧的规则 m 报「容器传给 X()」）。
 * 所以往这份清单里加一条是在**放宽**，得写得出理由；不加不会静默，只会多一处要签字的交代。
 *
 * 第 10 轮之前**没有这份清单**：containerLanded 见到任何一次「当实参交出去」都顺着调用往上走找收据，
 * 等于替所有函数断言「进去什么键、出来还是什么键」。这个断言对 `structuredClone` 成立，对**把它嵌进去**
 * 的那一族是假的——复核 finding 3 两条样本：
 *   · `class Box { constructor(public bag: {t?: string}) {} }` + `const c = new Box({t: ev.type}); c.bag.t`
 *   · `function wrap(b) { return { bag: b }; }` + `const c = wrap({t: ev.type}); c.bag.t`
 * 进去的键是 `t`、要读的键是 `bag`，键位整个错位；而 `const c = …` 那一下按「结果那一层也装着」
 * 盖了一张收据＝**空头收据**，于是既抠不出事件名、也不报 [m]，整条静默（两条在第 10 轮开工那版实测 GREEN）。
 */
function isShapeKeepingCall(call) {
  if (!call) return false;
  if (ts.isTaggedTemplateExpression(call)) return false; // 标签函数怎么处置那几段插值，判据不猜
  const c = unwrap(ts.isNewExpression(call) || ts.isCallExpression(call) ? call.expression : null);
  if (!c) return false;
  if (ts.isNewExpression(call)) {
    // `new Map([[k, v]])` / `new Set([...])`：装进一个标准容器，取出来那一下按 ANY 下标接得回去。
    return ts.isIdentifier(c) && (c.text === 'Map' || c.text === 'Set'
      || c.text === 'WeakMap' || c.text === 'WeakSet' || c.text === 'Array' || c.text === 'Object');
  }
  if (ts.isIdentifier(c)) return c.text === 'structuredClone';
  if (!ts.isPropertyAccessExpression(c) || !ts.isIdentifier(c.name)) return false;
  const host = unwrap(c.expression);
  if (!host || !ts.isIdentifier(host)) return false;
  const q = `${host.text}.${c.name.text}`;
  return q === 'Object.assign' || q === 'Object.freeze' || q === 'Object.seal'
    || q === 'Object.create' || q === 'Object.entries' || q === 'Object.values'
    || q === 'Object.fromEntries' || q === 'JSON.parse' || q === 'JSON.stringify'
    || q === 'Array.from' || q === 'Array.of' || q === 'Promise.resolve';
}

/** 剥掉不改变「这是同一个值」的包装：括号、as、非空断言、satisfies、旧式类型断言。 */
function unwrap(n) {
  let x = n;
  for (;;) {
    if (!x) return x;
    if (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x)
      || (ts.isTypeAssertionExpression && ts.isTypeAssertionExpression(x))
      || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(x))) { x = x.expression; continue; }
    return x;
  }
}

/** 取字符串字面量的值（单引号 / 双引号 / 无插值反引号都算），不是字面量返回 null。 */
function strLit(n) {
  const x = unwrap(n);
  if (!x) return null;
  if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return x.text;
  return null;
}

/**
 * 污点**断链**（BREAK_TAINT）：显式列出「到这里它已经不再是那个事件名了」的形状。
 *
 * 这份清单是判据里唯一一处「允许污点消失」的地方——传播那一支的兜底是**继续带着污点**
 * （见 isTainted 末尾），不是 `return false`。所以：一个没人见过的表达式写法走到那里，
 * 只要它的值是从 `.type` 算出来的，就仍然算污点，仍然要在汇点或规则 m 那里有个交代。
 *
 *   · 对象 / 数组字面量、new：污点被抄进一个新容器当字段，取出来时会被重新认（`o.t === 'x'` 那条路）；
 *   · 箭头函数 / 函数表达式 / 类表达式：进了另一个函数体，跨函数数据流本闸不跟（已知盲区，头注列着）；
 *   · 其余的函数调用：把值交给了另一个函数，同上——但**这不是静静放行**：
 *     那个实参会成为一处「极大污点表达式」，落到规则 m 手里要求逐条交代。
 *
 * 变异表记号（2026-09-08 第三轮逐条关掉跑过）：这份清单里的对象 / 数组字面量两项与
 * 兜底循环里的 `ts.isExpression(c)` 过滤、以及本行末尾的 `!ts.isExpression(x)`，
 * **三道互为备份**——单独关掉任意一道或任意两道，整套 112 条场景照绿（容器的子节点是
 * PropertyAssignment，不是表达式，另外两道会接住）；三道一起关才量得出来（变异 P4 当场红）。
 * 留着是因为它们各自说的是不同的事，别因为「单关不红」就删。
 */
/**
 * 「把东西**存进**接收者」的方法名——显式清单，不是「任何方法调用」。
 * `arr.push(x)` / `m.set(k, x)` / `s.add(x)` 之后，那个局部名身上就装着 x；
 * 而 `logger.info(x)` 是把 x 交出去（那一支由规则 m 的「传给 f()」接着），两者不能混为一谈。
 */
const STORE_METHODS = new Set(['push', 'unshift', 'add', 'set']);

const BREAK_TAINT = (x) => ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x)
  || ts.isNewExpression(x) || ts.isArrowFunction(x) || ts.isFunctionExpression(x)
  || ts.isClassExpression(x) || ts.isCallExpression(x) || !ts.isExpression(x);

/**
 * 污点源：读某个对象的 type 成员（点号、可选链、下标皆算）。
 *
 * 排掉「调一个名叫 type 的方法」：`res.status(200).type('html')`（server/bootstrap.ts:1320/1330）、
 * `page.keyboard.type(key)`（browser/manager.ts:967）——那是方法名撞了字段名，不是读事件判别式。
 *
 * 下标那一支的键**要先常量折叠**（keyOf，默认只认字面量；analyzeEventUses 传进来的那版会折
 * `'ty' + 'pe'` 与 `const K = 'type'; ev[K]`）。第四轮返工前这里只认字面量键，复核实测
 * `ev['ty'+'pe']` / `ev[K]` 读的就是名叫 type 的字段却连污点源都没进——整道闸从入口就瞎。
 * 折不出静态字符串的键（`ev[k]`，k 是运行期值）仍然返回 false：**这是本闸射程边界的一部分**。
 * 理由就写在这里（第五轮这里写的是「理由写在头注『已知认不出』」，而头注**根本没有那一条**，
 * 也没有任何计数——复核 grep 出来的假交叉引用，第六轮改掉）：把每一处折不出静态串的下标都当成
 * 读 .type，本仓 apps/backend/src 下每一个 `arr[i]` / `map[key]` 都会变成污点源，
 * **第六轮实测 1064 处 / 147 份文件**（数法：ElementAccessExpression、排掉被调位置、
 * 排掉键是字符串字面量的那些；最大三份 skills/store.ts 59、memory/store.ts 58、models/store.ts 44）。
 * 那不是收严是把闸打废。
 */
function isTypeRead(n, keyOf = strLit) {
  const x = unwrap(n);
  if (!x) return false;
  // `Reflect.get(ev, 'type')`：换了个写法读同一个字段（第 10 轮补·污点源完备性）。
  // 键同样要先常量折叠，与下标那一支同一份 keyOf。
  if (ts.isCallExpression(x) && x.arguments.length >= 2) {
    const cal = unwrap(x.expression);
    if (cal && ts.isPropertyAccessExpression(cal) && ts.isIdentifier(cal.name) && cal.name.text === 'get') {
      const host = unwrap(cal.expression);
      if (host && ts.isIdentifier(host) && host.text === 'Reflect' && keyOf(x.arguments[1]) === 'type') return true;
    }
  }
  if (x.parent && ts.isCallExpression(x.parent) && x.parent.expression === x) return false;
  // 标签模板形态的同一件事：`res.type`html``。它的根在 **`.tag`** 上、**没有 `.expression`**——
  // 照抄上面那句会漏判（第六轮自查补上，同族问题见 classifyTaintedUse 的标签模板那一条）。
  if (x.parent && ts.isTaggedTemplateExpression(x.parent) && x.parent.tag === x) return false;
  if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.name) && x.name.text === 'type';
  if (ts.isElementAccessExpression(x)) return keyOf(x.argumentExpression) === 'type';
  return false;
}

function parseSource(text, rel = 'x.ts') {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/**
 * 一份源码里的事件消费。返回 { uses: [{ line, name, via }], typeofChecks: [{ line, name }] }。
 * via 只用于报文与排错，不参与判定。
 * typeofChecks 是 `typeof x.type === 'string'` 这类**取值类型**的判断——它读了 .type，但比的是
 * JS 值类型不是事件名（本仓 media/routes.ts:76 就是一处）。旧行级正则会把它当成一条名叫
 * 「string」的事件，AST 不会；规则 k 拿它当已知差异，不然那条自检会天天误报。
 */
export function analyzeEventUses(text, rel = 'x.ts') {
  return analyzeSource(text, parseSource(text, rel));
}

function analyzeSource(text, sf) {
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  // 局部变量的污点：按「文件里这个名字」记（不按作用域——偏严不漏，代价写在头注里）
  const tainted = new Set();
  /**
   * 成员路径的污点：`o.t` / `this.t` / `a[0]` 这种「先存进一个字段、过一会儿再取出来比」。
   * 容器（对象 / 数组字面量）会把污点断链（见 BREAK_TAINT）——断得掉的前提是取出来那一下认得回来，
   * 这张表就是那一下。按**路径原文**记（同名字段偏严，与局部变量同一套代价）。
   */
  const taintedPaths = new Set();
  /**
   * 「**装着**污点的容器」——第四轮返工新加的一条轴，专治「抄进容器、换个手再取出来」。
   *
   * 为什么要分成两种污点：`{ t: ev.type }` 这种「抄进另一个对象当字段」是判据的一条白名单
   * （classifyTaintedUse 第一条 `return null`），它成立的**前提**是「取出来那一下认得回来」。
   * 第四轮之前那个前提是假的：回接只认「直接对象字面量初始化 + 一层路径原文」，于是
   * `structuredClone({t:ev.type}).t`、`{inner:{t:ev.type}}.inner.t`、`[['k',ev.type]][0][1]`、
   * `[ev.type].join('')`、`new Map([['k',s]]).get('k')` 全部整道闸零违例（复核实测 32 条里占一大半）。
   * 现在分开记：
   *   · **值污点**（tainted / taintOf）＝这个值本身可能就是事件名 → 每一次用都要有交代（规则 m）；
   *   · **容器污点**（containerNames / isContainer）＝这个值里面装着事件名 → 它本身**不要求交代**
   *     （把容器整个转手不是按事件名分支，这一条由 test「抄字段 / 判真假…一律不许红」钉着），
   *     但**从它身上取出来的任何成员是值污点**——取出来那一下才是「可能要按名字分支」的时刻。
   * 这两条合起来，白名单第一条的理由就从「但愿取得回来」变成了可复核的事实。
   *
   * **按键记**（不是整份对象一刀切）：`{ t: ev.type }` 记的是「键 t 装着」，`bag.t` 才算取出来，
   * `bag.url` 不算。一刀切的代价实测过：studio/routes.ts 里 `payload` 装着一个 `.type`，
   * 整份对象一刀切之后 `out.data`（引擎回执，与事件名毫无关系）也成了污点，一份文件冒 11 条假红。
   * 键位不确定的地方（数组元素、下标是算出来的、把容器交给函数再拿回来）记成 `*`＝任何键都算，
   * 那一侧仍然偏严不漏。
   */
  const ANY_KEY = '*';
  /**
   * 合成键：「这里挂着一个**返回容器的函数**」。第 9 轮返工的整族修法就靠它。
   *
   * 病根（复核连着两轮拿同一族形状穿过去）：funcContainers 是一本**按名字**记的账，
   * 于是「把这个函数存到别处再取回来调用」每换一个存法就要补一条判据——
   * `const alias = mk`（补过）、`const api = { m: mk }`（补过）……而**同一类**的
   * 赋值式 / 数组元素 / Map / 类字段里放数组 / 形参默认值 / 解构 / 逗号 / 三元 / 对象展开
   * 一个都没补，逐条实测全是静默放行。补一条堵一条，这条路走不完。
   *
   * 换个记法：把「返回容器的函数」本身**当成一个装着东西的容器**（装的就是 FN_KEY 这个合成键）。
   * 这样「存进某处再取回来」这件事，走的是容器那一套**已经写好**的搬运与记账机制——
   * 声明 / 赋值 / 对象字段 / 数组元素 / push/set / Object.assign / 类字段 / 形参默认值 / 解构 /
   * 展开 / 逗号 / 三元 全部**一次性**接住，不用一个存法补一条判据。
   * 取回那一下由 containerOf 的「调一个装着 FN_KEY 的东西 → 结果按 ANY 容器算」那一支收口。
   * 代价：这个函数名从此也是「装着事件名的东西」，把它当实参交出去（`list.map(mk)`）会要一句交代
   * ——本仓实测代价为 0（见头注「第 9 轮」那一节的数字）。
   */
  const FN_KEY = '\u0000fn()';
  const containerNames = new Map(); // 名字 -> Set(键名)，含 ANY_KEY 时表示「任何键」
  /**
   * 「拿字面量算过一轮」的名字：`const ok = ev.type.startsWith('memory')` 里的 ok。
   * 事件名藏在算式里（`'memory'`），值本身成了布尔——之后 `if (ok)` 看着像「只判真假」，
   * 其实是**按事件名分支**。这张表把「算式里出现过名字」这件事跟着名字带下去，
   * 供 bearsName 判「这处真假值/数字比较里到底有没有藏着一个事件名」。
   */
  const nameBearing = new Set();
  /** `const K = 'type'` 这类文件内字符串常量（值不唯一时记 null＝不敢折叠），供下标键常量折叠。 */
  const constStrings = new Map();
  /** 类字段的污点：类名 -> Set(字段名)；变量名 -> 类名。`this.t = ev.type` 之后 `c.t` 也要认得出。 */
  const classTaintedFields = new Map();
  const varClass = new Map();
  /**
   * 容器污点落在**名字以外**的三个地方——第五轮返工补的三本账。
   *
   * 第四轮把容器轴立起来时，记容器的入口只有两处：变量声明与 `=` 赋值，
   * 且两处都要求**左边是一个标识符**。于是「抄进容器当字段」那条白名单
   * （classifyTaintedUse 第一条 `return null`）的前提——「取出来那一下由 isContainer 认得回来」——
   * 在下面这四条路上是**假的**，本轮复核自造并实测：整道闸零违例（既不抠出事件名，也不报 [m]）：
   *   · `class C { o = { t: ev.type }; }` + `c.o.t`（容器长在类字段的初始化上）
   *   · `holder.bag = { t: ev.type };` + `holder.bag.t`（容器赋给一条成员路径）
   *   · 类内 `this.bag = { t: ev.type };` + 类外 `c.bag.t`
   *   · `const mk = () => ({ t: ev.type });` + `mk().t`（容器当返回值流出本文件里的一个函数）
   * 对照组说明这确实是**容器这一侧独有**的漏：同一条逃逸路径上，**值**污点一直是诚实的
   * （`const mk = () => ev.type; mk() === 'memory'` 报 [m]「当返回值流出这个函数」，
   *  `class C { get t() { return ev.type; } }` 同样报 [m]）——只有容器会静静放行。
   * 补上这三本账，那条白名单的前提才真的兑现，而不是又一张空头支票。
   * 代价与 taintedPaths / classTaintedFields 同一套：按**路径原文**、按「类名 + 字段名」记，
   * 同名偏严（会多要几处交代，不会漏）。
   */
  const containerPaths = new Map();       // 路径原文（`holder.bag` / `this.bag`）-> Set(键名)
  const classContainerFields = new Map(); // 类名 -> Map(字段名 -> Set(键名))
  const classExtends = new Map();         // 类名 -> 基类名（`class D extends B {}`：字段长在基类上也要接得回来）
  const classSetters = new Map();         // 类名 -> Map(setter 名 -> 那个 set 访问器节点)：`c.o = x` 其实是在调 setter，要跟一跳
  const funcContainers = new Map();       // 本文件里定义的函数名 -> Set(键名)（它的返回值装着污点）
  /**
   * 「这个容器**真被某本账记下来了**」——第六轮返工新加的一张收据（规则 m 容器侧的「有交代」）。
   *
   * 病根（第五轮复核实测）：collectUnaccounted 的闸里有一条 `isTainted(n)`，而**容器污点走的是
   * containerKeys 那条独立的账，永远不满足 isTainted**——于是「容器进去、容器出来」的整条链
   * 对规则 m **结构性不可见**：抠不出事件名不说，连一句 [m] 都没有，是真放行。
   * 复核用 13 条**同一份文件之内**的新形状实测穿过去（类方法/getter 返回容器、对象字面量里的箭头、
   * 类字段箭头、静态字段、成员路径上的 push、Object.assign、继承来的字段、形参默认值、函数别名……），
   * 而头注当时白纸黑字写着「本文件之内的取回路径本轮已全部补账」。
   *
   * 修法不是再加一本账（下一个形状还会漏），是把**责任翻过来**：记账入口每记下一处容器就在这里
   * 打一张收据；扫完之后凡是「装着事件名、却没有收据」的容器，由 collectUnaccountedContainers
   * 报成 [m]。
   * **这张收据能挡住多少，看头注「第 9 轮」那两张清单，别在这里写「一律」**——第六轮这里写过
   * 「这样新形状默认是红的，不是默认静默」，复核当场用 20 条形状证伪：收据机制真正的失效方式不是
   * 「没发收据」，是**发了空头收据**（记进一本谁也读不回来的账：写下标读点号、里层方法的 return 被
   * 扣到外层、对象字面量 getter 记进 `this.o`、`c.o` 其实是个 setter……）。第 9 轮逐条修的正是这些。
   */
  const containerAccounted = new Set();
  /**
   * 已经进了 funcContainers 那本账的函数节点——`return { t: ev.type }` 要靠它判「这个函数记没记」。
   *
   * **变异表记号（第六轮实测）**：把这一本账关掉（永远不记），本仓门禁、三批语料、整套用例全绿
   * ＝这一条今天**零覆盖**。原因是记账与打收据是同一处（returnedContainerKeys 里的 take）：
   * 记得下的那些 return 早被 markContainerAccounted 盖住了，走不到这道判；记不下的那些
   * （类方法 / 匿名回调）本来就不在这本账上。留着不是因为量得出，是因为它说的是另一件事
   * （「这个函数进没进账」而不是「这处容器有没有收据」）：日后 take 那一处若改成不打收据，
   * 这一道就是唯一的接盘手。别因为「单关不红」就删——与 BREAK_TAINT 那三道互为备份同一类记号。
   */
  const bookedFuncNodes = new Set();
  /** 打收据：整条包装链都要打（`({ t: ev.type })` 的括号那层也算，与汇点那边的 mark 同一套写法）。 */
  const markContainerAccounted = (x) => {
    let cur = x;
    while (cur) {
      containerAccounted.add(cur);
      if (!(ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)
        || (ts.isTypeAssertionExpression && ts.isTypeAssertionExpression(cur))
        || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur)))) break;
      cur = cur.expression;
    }
  };
  /**
   * 成员路径的**原文**（两本路径账的键）。第六轮返工补了一处归一化：下标能折成静态串时按点号写，
   * 于是 `holder['t'] = ev.type` 与 `holder.t` 记的是同一条路径（复核 S13：写用下标、读用点号，
   * 路径原文对不上就整道闸瞎，而头注把「路径按原文记」归进「偏严·只会误红」那三条——那条实测是误绿）。
   * 折不出静态串的下标（`a[0]` / `a[i]`）照旧按原文，与 `const a = [ev.type]` 那本账写的 `a[0]` 对齐。
   */
  const pathText = (x) => {
    if (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.name)) return `${pathText(x.expression)}.${x.name.text}`;
    if (ts.isElementAccessExpression(x)) {
      const s = staticStringOf(x.argumentExpression);
      if (s !== null) return `${pathText(x.expression)}.${s}`;
    }
    return x.getText(sf).replace(/\s+/g, '');
  };
  // 纯缓存，不改判定：变异表里把它整个去掉、或漏清一次，112 条场景全绿（等价冗余，留着是为了速度）。
  let memo = new Map(); // 不动点每跑一轮清一次；跑完之后 tainted 不再变，可以放心复用
  let cmemo = new Map(); // 同上，容器污点那一侧的缓存
  const isTainted = (n) => {
    const x = unwrap(n);
    if (!x) return false;
    const hit = memo.get(x);
    if (hit !== undefined) return hit;
    memo.set(x, false); // 环保护：递归回到自己时先当「无污点」，由外层那次决定
    const v = taintOf(x);
    memo.set(x, v);
    return v;
  };
  /** 这个表达式是不是「装着污点的容器」；是就返回它装着的键集（含 ANY_KEY＝任何键），否则 null。 */
  const containerKeys = (n) => {
    const x = unwrap(n);
    if (!x) return null;
    const hit = cmemo.get(x);
    if (hit !== undefined) return hit;
    cmemo.set(x, null); // 环保护同上（两张表互相递归，各自先按「否」兜住自己）
    const v = containerOf(x);
    cmemo.set(x, v);
    return v;
  };
  const isContainer = (n) => containerKeys(n) !== null;
  /** 「这个值里有事件名」——值污点或容器污点，二者其一。 */
  const holds = (n) => isTainted(n) || isContainer(n);
  const anyKeys = () => new Set([ANY_KEY]);
  const mergeKeys = (a, b) => (a === null ? b : (b === null ? a : new Set([...a, ...b])));
  /** 取一次成员用的键：`o.k` 是 k；下标能折成静态串就用那个串，折不出（含数字下标）算 ANY。 */
  const memberKey = (x) => {
    if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.name) ? x.name.text : ANY_KEY;
    const s = staticStringOf(x.argumentExpression);
    return s === null ? ANY_KEY : s;
  };
  const keyHits = (keys, k) => !!keys && (keys.has(ANY_KEY) || k === ANY_KEY || keys.has(k));
  /**
   * 「这个表达式的值**是一个返回容器的函数**」——就地写的箭头 / 函数表达式那一式
   * （`const api = { m: () => ({ t: ev.type }) }` / `const arr = [() => ({ t: ev.type })]`）。
   * 有名字的那一式（`const mk = …` / `function mk(){}`）走 containerNames 的 FN_KEY，不必在这里认。
   * 只算不记（mark=false）：这是 containerOf 的算式，收据由 walk 那一趟打。
   */
  const isFnValue = (e) => {
    const y = unwrap(e);
    if (!y || !(ts.isArrowFunction(y) || ts.isFunctionExpression(y))) return false;
    return !!returnedContainerKeys(y, false);
  };
  /**
   * 容器污点的判法。**不是白名单式的枚举**：默认「装不着」，只在这几条明确的搬运路径上说「装着」——
   * 字面量容器装了污点、把污点（或装着污点的容器）交给任何函数 / new 出来的东西再拿回来、
   * 从一个容器身上取成员 / 调方法、`?? / || / , / 三元` 挑出来的分支。
   * 这一侧偏严不漏的方向与值污点一致：宁可多认一个容器（代价只是「从它身上取那个键」要交代），
   * 也不要把「换个手搬一次」当成污点消失。
   */
  const containerOf = (x) => {
    if (ts.isIdentifier(x)) return containerNames.get(x.text) || null;
    if (ts.isObjectLiteralExpression(x)) {
      let keys = null;
      for (const pr of x.properties) {
        if (ts.isPropertyAssignment(pr)) {
          if (!holds(pr.initializer) && !isFnValue(pr.initializer)) continue;
          const k = ts.isIdentifier(pr.name) ? pr.name.text
            : (ts.isComputedPropertyName(pr.name) ? (staticStringOf(pr.name.expression) ?? ANY_KEY) : (strLit(pr.name) ?? ANY_KEY));
          keys = mergeKeys(keys, new Set([k]));
          continue;
        }
        // 简写字段：`{ t }`（t 是值污点）与 `{ inner }`（inner 自己是个容器）都要记上这个键——
        // 只判值污点是漏的：`const inner = { t: ev.type }; const bag = { inner };` 之后 `bag.inner.t`
        // 就接不回去了（第五轮实测：改之前整道闸零违例）。
        if (ts.isShorthandPropertyAssignment(pr) && holds(pr.name)) { keys = mergeKeys(keys, new Set([pr.name.text])); continue; }
        // 展开进来：把里面那份的键原样并过来；只知道「装着」不知道键位时算 ANY
        if (ts.isSpreadAssignment(pr) && holds(pr.expression)) keys = mergeKeys(keys, containerKeys(pr.expression) || anyKeys());
        // 对象字面量里的 **getter / 方法**返回一个容器：`{ get o() { return { t: ev.type }; } }` /
        // `{ m() { return { t: ev.type }; } }`——这个字段名上就挂着事件名，取回那一下写 `api.o` / `api.m()`。
        // 第 9 轮补：从前这里只有一行注释「方法 / getter：函数体里的事跨函数不跟」，而**类**里的
        // getter 第六轮已经记账了（语料 g1）——同一件事换个壳（对象字面量）就静默，正是「修实例没修类」。
        // 只算不记（mark=false）：containerOf 是被 cmemo 反复喂的纯算式，收据由 walk 那一趟去打。
        if ((ts.isGetAccessorDeclaration(pr) || ts.isMethodDeclaration(pr)) && ts.isIdentifier(pr.name)
          && returnedContainerKeys(pr, false)) keys = mergeKeys(keys, new Set([pr.name.text]));
      }
      return keys;
    }
    if (ts.isArrayLiteralExpression(x)) {
      // 数组按下标存取，键位不定 → ANY。元素可以是容器，也可以**是一个返回容器的函数**
      // （`const arr = [mk]` / `[() => ({t: ev.type})]`，取回那一下写 `arr[0]()`）。
      return x.elements.some((el) => {
        const e = ts.isSpreadElement(el) ? el.expression : el;
        return holds(e) || isFnValue(e);
      }) ? anyKeys() : null;
    }
    if (ts.isCallExpression(x) || ts.isNewExpression(x) || ts.isTaggedTemplateExpression(x)) {
      // 把「装着污点的容器」交出去再拿回来：structuredClone / Object.assign / JSON.parse(JSON.stringify(…)) /
      // new Map([[k,v]]) / Object.freeze / Object.entries…——键位按交出去那份算（entries 之类会换键位，
      // 但那一族取出来用的是数字下标，memberKey 记 ANY，接得回去）。这一支是**偏严**的：宁可多认一个容器。
      // 【第 10 轮·这里照旧，收口挪到 containerLanded】「结果那一层也装着」与「交出去这一下算落了账」
      //   是**两件事**，第 10 轮之前搅在一起：`new Box({t: ev.type})`（构造器把它嵌到 `bag` 之下）
      //   也被算成「进去什么键、出来还是什么键」，于是 `const c = new Box(…)` 那一下给它盖了收据
      //   ＝空头收据，整条静默（复核 finding 3；语料 F3a/F3b 在第 10 轮开工那版实测 GREEN）。
      //   收口在 containerLanded：**只有保形调用**（SHAPE_KEEPING_CALL）才准把「交出去」当成落账，
      //   其余调用照旧当成一次真交出去，由容器侧的规则 m 报「容器传给 Box()」。
      //   这里**不**跟着收窄：收窄会丢掉本仓 8 处已经在报的 [m]（`{ job: out }` 那条还在 typeUseWaivers
      //   里登记着）——铁律 0，能力只增不减，所以是「多认一个容器 + 交出去要交代」，不是「少认一个容器」。
      // **只跟容器不跟值**：`f(ev.type)`（值污点当实参交出去）本身已经由规则 m 当场要交代（传给 f()），
      // 不在这里再猜它的返回值——那是判据自认的跨函数盲区，写在头注里。
      // 标签模板（`` mk`x` ``）是同一件事的另一种写法：**根在 `.tag` 上、没有 `.expression`**，
      // 实参就是模板串里那几段插值（第六轮自查补上——照 `.expression` 取根会当场断链，
      // 实测 `` const mk = () => ({t: ev.type}); mk`x`.t === 'memory' `` 整道闸零违例）。
      let keys = null;
      const isTag = ts.isTaggedTemplateExpression(x);
      const args = isTag
        ? (ts.isTemplateExpression(x.template) ? x.template.templateSpans.map((sp) => sp.expression) : [])
        : (x.arguments || []);
      for (const a of args) if (isContainer(a)) keys = mergeKeys(keys, containerKeys(a));
      const c = unwrap(isTag ? x.tag : x.expression);
      // 容器当返回值流出**本文件里定义**的一个函数：`const mk = () => ({t: ev.type}); mk().t`。
      // 只跟得到定义的那一层（同文件的函数声明 / 赋给名字的箭头与函数表达式），跨文件仍是盲区。
      if (c && ts.isIdentifier(c) && funcContainers.has(c.text)) keys = mergeKeys(keys, funcContainers.get(c.text));
      // 被调的是一条成员路径：`c1.mk()` / `new C().mk()` / `this.toPublic(p)` / `api.mk()`——
      // 按**方法名**认（第六轮返工补：从前这里只认裸标识符，于是「类方法 / getter / 对象字面量里的
      // 箭头返回容器」四条同一份文件之内的路整个接不回来，复核 S01/S02/S03/S09 实测穿过去）。
      // 代价与局部名、路径原文、类字段同一套：按名字记、不按作用域，同名偏严（多要几处交代，不会漏）。
      if (c && ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.name) && funcContainers.has(c.name.text)) {
        keys = mergeKeys(keys, funcContainers.get(c.name.text));
      }
      // 在容器身上调方法：`[ev.type].join('')`、`m.get('k')`、`arr.at(0)`——回来的东西按 ANY 算
      if ((ts.isPropertyAccessExpression(c) || ts.isElementAccessExpression(c))
        && keyHits(containerKeys(c.expression), memberKey(c))) keys = mergeKeys(keys, anyKeys());
      // **被调的那个东西自己就装着一个「返回容器的函数」**（FN_KEY）——「存进某处再取回来调用」
      // 这一整族的收口（第 9 轮补）。上面两支只认「裸名字进了 funcContainers」与「成员路径的方法名
      // 进了 funcContainers」，于是 `arr[0]()`（放数组）/ `reg.get('m')()`（放 Map）/ `(0, mk)()`（逗号）/
      // `(on ? mk : mk2)()`（三元）/ `g()`（形参默认值）/ `pick()()`（函数返回函数）全部接不回来，
      // 逐条实测静默放行。这里按**值**判而不按名字判：不管它是怎么被搬过来的，只要这个可调用的东西
      // 装着 FN_KEY（或整块是 ANY），调出来的结果就按 ANY 容器算。
      if (c && keyHits(containerKeys(c), FN_KEY)) keys = mergeKeys(keys, anyKeys());
      // `mk.call(…)` / `mk.apply(…)` / `mk.bind(…)`：**换个方式调同一个函数**，族①的又一个成员
      // （第 9 轮扫这一族时自造样本逼出来的，扫之前实测 E01/E02/E03 全是静默放行）。
      // call / apply 拿到的是返回值（按 ANY 容器算）；bind 拿到的还是一个函数（仍装着 FN_KEY）。
      if (c && ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.name)
        && (c.name.text === 'call' || c.name.text === 'apply' || c.name.text === 'bind')
        && keyHits(containerKeys(c.expression), FN_KEY)) {
        keys = mergeKeys(keys, c.name.text === 'bind' ? new Set([FN_KEY]) : anyKeys());
      }
      return keys;
    }
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
      // 先看「名字以外」的两本账：成员路径原文（`holder.bag` / `this.bag`）与类字段（`c.bag`）——
      // 容器不是只会落在一个局部名上（见 containerPaths 那段的四条实测漏网形状）。
      let keys = mergeKeys(containerPaths.get(pathText(x)) || null, classContainerOf(x));
      // 从容器里取出来的那一份，可能自己还是个容器（`bag.inner.t`）——键位不定，记 ANY
      if (keyHits(containerKeys(x.expression), memberKey(x))) keys = mergeKeys(keys, anyKeys());
      return keys;
    }
    if (ts.isAwaitExpression(x) || ts.isSpreadElement(x)) return containerKeys(x.expression);
    if (ts.isConditionalExpression(x)) return mergeKeys(containerKeys(x.whenTrue), containerKeys(x.whenFalse));
    // 搬运路径按 CONTAINER_CARRY_OPS 这份**唯一真源**判（`|| ?? , &&` 与 `= ||= ??= &&=` 整式的值）。
    // 第 9 轮之前这里手写着 `|| ?? ,` 三种，与 classifyContainerUse 那句「结果那一层自己也装着，
    // 由它交代」对不上——`&&` 与复合赋值被放行给了一个根本不装着的「结果那一层」。
    if (ts.isBinaryExpression(x)) {
      return CONTAINER_CARRY_OPS.has(x.operatorToken.kind)
        ? mergeKeys(containerKeys(x.left), containerKeys(x.right)) : null;
    }
    return null;
  };
  /** 常量折叠：字面量 / 文件内字符串常量 / `'a' + 'b'` / 无插值模板串。折不出来返回 null。 */
  const staticStringOf = (n) => {
    const x = unwrap(n);
    if (!x) return null;
    const lit = strLit(x);
    if (lit !== null) return lit;
    if (ts.isIdentifier(x)) { const v = constStrings.get(x.text); return v === undefined ? null : v; }
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const a = staticStringOf(x.left); const b = staticStringOf(x.right);
      return a === null || b === null ? null : a + b;
    }
    if (ts.isTemplateExpression(x)) {
      let s = x.head.text;
      for (const sp of x.templateSpans) {
        const v = staticStringOf(sp.expression);
        if (v === null) return null;
        s += v + sp.literal.text;
      }
      return s;
    }
    return null;
  };
  /**
   * 类字段上的**容器**那条路：`class C { o = { t: ev.type } }` / 类里 `this.bag = { t: ev.type }`，
   * 之后在类外用 `c.o` / `c.bag` / `new C().bag` 取出来——这一下要认得回来，
   * 不然「抄进容器当字段」那条白名单就在类这一侧落空（见 containerPaths 那段的实测）。
   * 实例名走 varClass（`const c = new C()`），也认直接写在表达式里的 `new C().bag`。
   */
  /**
   * 「这一下取的是哪个**静态字段名**」——点号取 `.name`，下标能折成静态串就折（`c['bag']` → `bag`）；
   * 折不出（`c[i]`）返回 null。两本「类字段」账的读回口共用这一份，与写入侧的 thisFieldName 配对。
   */
  const staticFieldName = (x) => {
    if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.name) ? x.name.text : null;
    if (ts.isElementAccessExpression(x)) return staticStringOf(x.argumentExpression);
    return null;
  };
  const classContainerOf = (x) => {
    // 取字段那一下写点号（`c.bag`）还是写静态下标（`c['bag']`）是同一件事——与写入侧的
    // thisFieldName / pathText 归一化配对（第 9 轮补：从前读这一侧只认点号）。
    const fld = staticFieldName(x);
    if (fld === null) return null;
    const base = unwrap(x.expression);
    if (!base) return null;
    let cls = null;
    // 基座是实例名（varClass）、`new C()`，**或类名本身**（`C.o`＝静态字段；第六轮返工补：
    // 从前只认实例，复核 S04 `class C { static o = { t: ev.type } }` + `C.o.t` 据此穿过去）。
    if (ts.isIdentifier(base)) cls = varClass.get(base.text) || (classContainerFields.has(base.text) ? base.text : null);
    else if (ts.isNewExpression(base)) {
      const c = unwrap(base.expression);
      if (c && ts.isIdentifier(c)) cls = c.text;
    }
    if (!cls) return null;
    // 沿 extends 链往上找：字段长在基类上、实例是派生类（复核 S10）。8 层封顶兼防环。
    for (let c = cls, i = 0; c && i < 8; c = classExtends.get(c), i++) {
      const fields = classContainerFields.get(c);
      const hit = fields && fields.get(fld);
      if (hit) return hit;
    }
    return null;
  };
  /** 类字段那条路：`const c = new C(ev)` + 类里 `this.t = ev.type` → `c.t` / `c['t']` 也是值污点。 */
  const classFieldTainted = (x) => {
    const fld = staticFieldName(x);
    if (fld === null) return false;
    const base = unwrap(x.expression);
    if (!base || !ts.isIdentifier(base)) return false;
    const cls = varClass.get(base.text);
    return !!cls && classTaintedFields.has(cls) && classTaintedFields.get(cls).has(fld);
  };
  const taintOf = (x) => {
    if (isTypeRead(x, staticStringOf)) return true;
    // `typeof ev.type` 算出来的是 JS 取值类型（'string' / 'undefined'），不是事件名——到这里断链。
    // 不断的话，`typeof ev.type === 'string'` 里带污点的极大表达式是那个 typeof，
    // 它进不了任何汇点，会被规则 m 当成「与一个算出来的名字比」误红（实测过）。
    if (ts.isTypeOfExpression(x)) return false;
    if (ts.isIdentifier(x)) return tainted.has(x.text);
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
      if (taintedPaths.has(pathText(x))) return true;
      // 从一个「装着污点的容器」身上取**它装着的那个键**＝把事件名取出来了，这一下是值污点。
      // （`bag.t` / `bag5.inner.t` / `pairs[0][1]` / `[ev.type].join` 的那个 .join 都走这条；
      //  取别的键——`out.data` 那种——不算，见 containerNames 那段的「按键记」）
      // ★「存进去」的动词（push/unshift/add/set）返回的是 void/this，**不是把里面的事件名交出来**。
      //   不排掉它，`seen.add(ev.type)` 整式会被判成污点 → 实参不再是极大表达式 → 落到「算出来就扔」
      //   被静静放行，规则 m 那条「传给 add()」当场消失（2026-09-08 复核实测：真仓 studio/parse.ts 丢了 3 条）。
      if (!STORE_METHODS.has(memberKey(x)) && keyHits(containerKeys(x.expression), memberKey(x))) return true;
      if (classFieldTainted(x)) return true;
    }
    if (ts.isCallExpression(x)) {
      const c = unwrap(x.expression);
      // String(ev.type) —— 本仓 chat/jobs.ts、chat/first-response.ts 都是这么取的
      if (ts.isIdentifier(c) && c.text === 'String' && x.arguments.some(holds)) return true;
      // 在污点值身上调任何方法都继续算污点：`String(ev.type).toLowerCase()`、`(ev.type||'').trim()`、
      // `ev.type?.trim()` 是被支持写法的最近邻，而 `.replace()` / `.slice()` 这些**改形**的方法
      // 从前被挡在 STR_PRESERVING 之外＝静静放行。现在一律带出去（偏严那一侧）：
      // 改形之后再和字面量比，照样是一次「按事件名分支」，比不上就该由规则 m 要个交代。
      if (ts.isPropertyAccessExpression(c) || ts.isElementAccessExpression(c)) {
        if (isTainted(c.expression)) return true;
        // 接收者是个「装着污点的容器」且取的正是它装着的那个键：`[ev.type].join('')`、`m.get('k')`、
        // `arr.at(0)`、`arr.pop()`——调一下就把里面的事件名交出来了，回来的值按污点算。
        if (!STORE_METHODS.has(memberKey(c)) && keyHits(containerKeys(c.expression), memberKey(c))) return true;   // 同上：存进去的动词不算取出来
      }
      return false; // 其余调用＝把值交给另一个函数，见 BREAK_TAINT
    }
    // 模板串：只要有一段插值**带着事件名**就带出去。从前只认「单段、前后无字面文本」的 `${ev.type}`，
    // 于是 `` `e:${ev.type}` === 'e:memory' `` 这种拼接静静放行。
    // ★ 第 10 轮把 isTainted 换成 holds（值污点 ∪ 容器污点）：**数组容器的 toString 会把元素拼出来**
    //   ——`const a = [ev.type]; \`${a}\` === 'memory'` 是真的，复核 finding 4 拿真仓探针实测 exit 0。
    //   对象容器拼出来是 `[object Object]`，认成污点只是偏严（多要几处交代，不会漏）。
    if (ts.isTemplateExpression(x)) return x.templateSpans.some((sp) => holds(sp.expression));
    if (ts.isBinaryExpression(x)) {
      const k = x.operatorToken.kind;
      // `+` 同理（`'' + [ev.type] === 'memory'`）：两边只要有一边**带着事件名**，拼出来的串就带着它。
      if (k === ts.SyntaxKind.PlusToken) return holds(x.left) || holds(x.right);
      if (k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken
        || k === ts.SyntaxKind.CommaToken) {
        return isTainted(x.left) || isTainted(x.right);
      }
      // `s += 容器`：整式的值是拼好的串，与 `s + 容器` 同一件事（存进 s 那一下由记账那一趟接着）。
      if (k === ts.SyntaxKind.PlusEqualsToken) return holds(x.left) || holds(x.right);
      if (EQ_KINDS.has(k)) return false; // 比较的结果是布尔，不再是事件名
      return isTainted(x.left) || isTainted(x.right);
    }
    if (ts.isConditionalExpression(x)) return isTainted(x.whenTrue) || isTainted(x.whenFalse);
    // ——— 兜底：**默认从严** ———
    // 这一支就是「我从没见过的写法走到这里」的那一支：不 return false，而是看它的值是不是
    // 由某个带污点的子表达式算出来的——是就继续带着污点走。允许污点消失的形状只有
    // BREAK_TAINT 那份显式清单（已知合规的断链）。
    if (BREAK_TAINT(x)) return false;
    let kid = false;
    ts.forEachChild(x, (c) => { if (!kid && ts.isExpression(c) && isTainted(c)) kid = true; });
    return kid;
  };

  /**
   * 对象解构里取到 type 的名字都算污点，**任意深度**：
   *   `const { type } = ev` / `const { type: t } = ev` / `const { data: { type } } = msg`
   *   / `({ type }: { type?: string }) => …`（函数参数上的解构，与 const 解构是同一件事）
   *   / `const [{ type }] = list`（数组解构里再套对象解构）
   * 嵌套时不管外层字段叫什么——`{ a: { type } }` 一样算，宁可偏严。
   */
  const taintBindingPattern = (pat) => {
    for (const el of pat.elements) {
      if (!ts.isBindingElement(el)) continue; // 数组解构里的空位（OmittedExpression）
      // 键名要**先常量折叠**（第 10 轮补）：`const { ['ty'+'pe']: w } = ev` / `const { [K]: w } = ev`
      // 读的就是名叫 type 的字段。从前这里走 strLit，计算键（ComputedPropertyName）一律折不出来
      // ＝连污点源都不算——与 isTypeRead 的下标那一支是同一件事，那边第四轮就折了、这边没跟上。
      const from = el.propertyName
        ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text
          : staticStringOf(ts.isComputedPropertyName(el.propertyName) ? el.propertyName.expression : el.propertyName))
        : (ts.isIdentifier(el.name) ? el.name.text : null);
      // 键就是 type，而解出来的又是一个**模式**（`const { type: { a } } = ev`）：
      // 那底下解出来的每一个名字都是从 .type 上算出来的，一律算污点（偏严那一侧）。
      // 从前这一支被上面那句「是模式就先递归找 type」抢走了，整族看不见。
      if (ts.isObjectBindingPattern(el.name) || ts.isArrayBindingPattern(el.name)) {
        if (from === 'type') taintAllBound(el.name, false);
        taintBindingPattern(el.name);
        continue;
      }
      if (from === 'type' && ts.isIdentifier(el.name)) tainted.add(el.name.text);
    }
  };
  /** 解构解出来的名字**全部**算污点：被解构的那个值本身带着污点 / 装着污点时用。 */
  const taintAllBound = (pat, bears) => {
    for (const el of pat.elements) {
      if (!ts.isBindingElement(el)) continue;
      if (ts.isObjectBindingPattern(el.name) || ts.isArrayBindingPattern(el.name)) { taintAllBound(el.name, bears); continue; }
      if (!ts.isIdentifier(el.name)) continue;
      tainted.add(el.name.text);
      if (bears) nameBearing.add(el.name.text);
    }
  };
  /**
   * 解构解出来的名字**自己也是个容器**：被解构的那个值是容器时用（`const [g] = arr` / `const { m } = api`）。
   * taintAllBound 只把解出来的名字记成**值**污点，于是「解出来的是一个容器 / 一个返回容器的函数」
   * 这条路整个断掉——`const [g] = arr; g().t === 'memory'` 第 9 轮开工那版实测只报 [m]、抠不出名字。
   * 键位：对象解构按字段名对（对不上就不记），数组解构按 ANY（与 memberKey 对数字下标的算法一致）；
   * 记进去的键一律 ANY——解出来那一份里面还装着什么，本闸不跟，宁可偏严。
   */
  const containerAllBound = (pat, srcKeys) => {
    for (const el of pat.elements) {
      if (!ts.isBindingElement(el)) continue;
      const key = ts.isObjectBindingPattern(pat)
        ? (el.propertyName
          ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text : (strLit(el.propertyName) ?? ANY_KEY))
          : (ts.isIdentifier(el.name) ? el.name.text : ANY_KEY))
        : ANY_KEY;
      if (!keyHits(srcKeys, key)) continue;
      if (ts.isObjectBindingPattern(el.name) || ts.isArrayBindingPattern(el.name)) { containerAllBound(el.name, anyKeys()); continue; }
      if (ts.isIdentifier(el.name)) noteContainer(el.name.text, anyKeys());
    }
  };
  /**
   * **赋值式**解构：`({ type: w } = ev)` / `([w] = [ev.type])`——与 `const { type: w } = ev` 是同一件事，
   * 只是没有 VariableDeclaration，taintBindingPattern 那条路整个走不到（复核实测 S5 当场绕过）。
   * 这里按同一套规则处理赋值目标那棵字面量「模式」：键叫 type 的算污点源；
   * 被解构的值本身带污点 / 装着污点时，解出来的名字一律算污点。
   */
  const taintAssignmentPattern = (lit, all, bears) => {
    const takeTarget = (t) => {
      const y = unwrap(t);
      if (!y) return;
      if (ts.isIdentifier(y)) { tainted.add(y.text); if (bears) nameBearing.add(y.text); return; }
      if (ts.isObjectLiteralExpression(y) || ts.isArrayLiteralExpression(y)) taintAssignmentPattern(y, true, bears);
    };
    if (ts.isObjectLiteralExpression(lit)) {
      for (const pr of lit.properties) {
        if (ts.isShorthandPropertyAssignment(pr)) {
          if (all || pr.name.text === 'type') { tainted.add(pr.name.text); if (bears) nameBearing.add(pr.name.text); }
          continue;
        }
        if (ts.isSpreadAssignment(pr)) { if (all) takeTarget(pr.expression); continue; }
        if (!ts.isPropertyAssignment(pr)) continue;
        const key = ts.isIdentifier(pr.name) ? pr.name.text : staticStringOf(pr.name.expression || pr.name);
        if (all || key === 'type') takeTarget(pr.initializer);
      }
      return;
    }
    if (ts.isArrayLiteralExpression(lit)) {
      for (const el of lit.elements) {
        if (ts.isOmittedExpression(el)) continue;
        if (all) takeTarget(ts.isSpreadElement(el) ? el.expression : el);
      }
    }
  };
  /**
   * 这处算式里有没有**藏着一个事件名**——两条来源，判据都抠不出那个名字：
   *   ① 算式里写着一个字面量（非空字符串 / 带文本的模板串 / 正则），或一个已被带上名字的局部名；
   *   ② 算式里**拿事件名当键查了一张表**（`H[String(ev.type)]`、`ev.type in H`）——
   *      名字不在算式里，在**那张表**里，判据看不见表里有哪些键（第 11 轮补）。
   * 第 11 轮之前只有 ①，于是「查表分派」这一族里**结果没被交出去**的那几条整条静默：
   *   `if (ev.type in H)`、`if (H[String(ev.type)])`、`const h = H[String(ev.type)]; if (h)`
   *   ——三条在第 11 轮开工那版实测整道闸零违例（语料 G01/G02/G03/G04）。
   *   同一族里 `H[String(ev.type)]?.()`（结果被调用）与 `return H[…]`（结果流出）一直是红的，
   *   差别只在「结果有没有人接」——这正是第 10 轮在 ExpressionStatement 那条踩过的同一个坑。
   * 放在 bearsName 里而不是另开一支：`nameBearing` 会把这件事**跟着名字带下去**
   * （`const h = H[t]` 之后 `if (h)` 照样红），另开一支就得把那八处传播点各抄一遍。
   */
  const bearsName = (n) => {
    let found = false;
    const w = (x) => {
      if (found || !x) return;
      if ((ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) && x.text !== '') { found = true; return; }
      if (ts.isRegularExpressionLiteral(x)) { found = true; return; }
      if (ts.isTemplateExpression(x) && (x.head.text !== '' || x.templateSpans.some((sp) => sp.literal.text !== ''))) { found = true; return; }
      if (ts.isIdentifier(x) && nameBearing.has(x.text)) { found = true; return; }
      // ② 拿事件名当键查表：`H[污点]`（下标是污点）与 `污点 in H`（左边是污点）。
      if (ts.isElementAccessExpression(x) && isTainted(x.argumentExpression)) { found = true; return; }
      if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.InKeyword
        && isTainted(x.left)) { found = true; return; }
      ts.forEachChild(x, w);
    };
    w(unwrap(n) || n);
    return found;
  };
  /** 记一个「装着污点的容器」名字（键集只并不减）。 */
  const noteContainer = (name, keys) => {
    if (!keys) return;
    const cur = containerNames.get(name);
    containerNames.set(name, cur ? new Set([...cur, ...keys]) : new Set(keys));
  };
  /** 同上，记在一条**成员路径原文**上（`holder.bag` / `this.bag`）。 */
  const notePathContainer = (p, keys) => {
    if (!keys) return;
    const cur = containerPaths.get(p);
    containerPaths.set(p, cur ? new Set([...cur, ...keys]) : new Set(keys));
  };
  /** 同上，记成「这个类的这个字段装着一个容器」——实例名从类外取同一个字段时接得回去。 */
  const noteClassContainer = (cls, field, keys) => {
    if (!cls || !keys) return;
    if (!classContainerFields.has(cls)) classContainerFields.set(cls, new Map());
    const mp = classContainerFields.get(cls);
    const cur = mp.get(field);
    mp.set(field, cur ? new Set([...cur, ...keys]) : new Set(keys));
  };
  /**
   * 记「本文件里定义的这个函数，返回值装着污点」。箭头的表达式体与 return 语句都算；
   * **不下钻进嵌套函数**（里层那个 return 是里层函数的事，跟错了会把污点乱扣一通）。
   *
   * `mark=false` ＝**只算不记**：不打收据、不进 bookedFuncNodes。containerOf 那一侧要在
   * 「这个对象字面量装着什么键」的算式里用到它，而 containerOf 是被 cmemo 反复喂的纯算式，
   * 在里面打收据会把收据发到还没定论的节点上（收据一发就再也报不出 [m] ＝ 可能凭空抹掉一条红）。
   *
   * **不下钻的那份清单第 9 轮补了四种**（复核 d5 漏报 / d6 误红的真凶）：从前只列了
   * FunctionDeclaration / FunctionExpression / ArrowFunction / ClassDeclaration / ClassExpression，
   * 漏了 MethodDeclaration / GetAccessor / SetAccessor / Constructor——于是
   * `function outer(ev) { const api = { m() { return { t: ev.type }; } }; return api.m().t === 'memory'; }`
   * 里层**对象字面量方法**的 return 被算成 outer 自己的 return，当场打了一张 outer 的收据，
   * 而取回那一下走 `api.m()`、funcContainers 记的是 outer ——收据发了、账对不上＝静默放行（d5）；
   * 反过来 `outer` 明明返回 boolean 也被记成「返回一个装着 t 的容器」，`(outer(ev) as any).t` 被抠出
   * 事件名＝凭空造一次事件消费（d6 误红）。这处头注自己写着「跟错了会把污点乱扣一通」——它警告的病
   * 就发生在它自己身上。判「哪些节点是另一个函数」这件事与 enclosingFunctionOf 是同一个问题，
   * 用同一份清单（isFunctionLike）当真源，别再各写各的漏各的。
   */
  const returnedContainerKeys = (fn, mark = true) => {
    let keys = null;
    // 记下来的同时打收据：这个 return 的容器有账了（它的取回那一下由 funcContainers 认得回来）
    const take = (e) => {
      if (!isContainer(e)) return;
      keys = mergeKeys(keys, containerKeys(e));
      if (mark) markContainerAccounted(e);
    };
    if (ts.isArrowFunction(fn) && fn.body && !ts.isBlock(fn.body)) take(fn.body);
    else if (fn.body) {
      const w = (k) => {
        if (isFunctionLike(k) || ts.isClassDeclaration(k) || ts.isClassExpression(k)) return;
        if (ts.isReturnStatement(k) && k.expression) take(k.expression);
        ts.forEachChild(k, w);
      };
      ts.forEachChild(fn.body, w);
    }
    if (keys && mark) bookedFuncNodes.add(fn); // 这个函数进账了：它体内那些 return 的容器不必再被要交代
    return keys;
  };
  /**
   * 函数**别名**：`const alias = mk;` / `const api = { m: mk };`——funcContainers 按名字记，
   * 别名不跟就整条链断掉（复核 S12 据此穿过去；对象字段那一式是第六轮自查 bothSides 时
   * 自造「满足判据但仍是违例」的样本 `const api = { m: mk }; api.m().t === 'memory'` 逼出来的，
   * 造出来当时实测 GREEN）。
   */
  const noteFuncAlias = (name, from) => {
    if (!funcContainers.has(from)) return;
    const cur = funcContainers.get(name);
    const add = funcContainers.get(from);
    funcContainers.set(name, cur ? new Set([...cur, ...add]) : new Set(add));
  };
  /**
   * `asValue` ＝ 这个 name 是一次**真的名字绑定**（`const mk = () => …` / `function mk(){}`），
   * 不是对象字段名 / 类字段名。真绑定才把 FN_KEY 记进 containerNames——从此 `mk` 这个名字
   * 自己就是「装着事件名的东西」，被存进数组 / Map / 类字段 / 形参默认值 / 解构出去时
   * 走容器那一套现成的搬运机制，不用一个存法补一条判据（见 FN_KEY 那段）。
   * 字段名不记：`const api = { m: mk }` 里的 `m` 不是本文件的一个变量，记进去只会让另一处
   * 同名局部变量白白变成容器（这一族本来就按名字记、同名偏严，不必再多一层）。
   */
  const noteFuncContainer = (name, fn, asValue = false) => {
    const keys = returnedContainerKeys(fn);
    if (!keys) return;
    const cur = funcContainers.get(name);
    funcContainers.set(name, cur ? new Set([...cur, ...keys]) : new Set(keys));
    if (asValue) noteContainer(name, new Set([FN_KEY]));
  };
  /**
   * 「这个左值是 `this` 上的一个**静态字段名**」——是就返回字段名，否则 null。
   * 点号（`this.bag`）与能折成静态串的下标（`this['bag']` / `this[K]`）**是同一件事**：
   * 第 9 轮之前只认点号，于是 `this['bag'] = { t: ev.type }` 进不了类账（类外 `c.bag.t` 接不回来，
   * 复核 X12 实测静默放行）；值污点那一侧的 `this['t'] = ev.type` 同样漏——两侧一起补。
   * pathText 早就把静态下标折成点号写法了（第六轮），这里是那条归一化在**类账**这一侧的同款。
   */
  const thisFieldName = (lhs) => {
    if (!lhs || lhs.expression === undefined) return null;
    if (unwrap(lhs.expression)?.kind !== ts.SyntaxKind.ThisKeyword) return null;
    // 私有字段（`this.#b`）也算一层静态字段：它**语法上**只能在类里读，`this.#b` 这条路径原文
    // 两侧对得上就已经完备，不必再要一次交代（第 10 轮：不加这一条会给 C07 造一处误红）。
    if (ts.isPropertyAccessExpression(lhs)) {
      if (ts.isIdentifier(lhs.name)) return lhs.name.text;
      return ts.isPrivateIdentifier(lhs.name) ? lhs.name.text : null;
    }
    if (ts.isElementAccessExpression(lhs)) return staticStringOf(lhs.argumentExpression);
    return null;
  };
  /**
   * 「这个左值是**折不出静态键**的下标写法」（`arr[arr.length]` / `arr[i]` / `holder[k]` / `arr[0]`）——
   * 是就返回它的基座节点，否则 null。
   * 为什么要单独认：两本路径账的键是**路径原文**，`arr[arr.length] = { t: ev.type }` 记下的键是
   * `arr[arr.length]`，读回来写 `arr[0]` 对不上＝收据发了、账取不回来（复核 Z08 实测静默放行）。
   * 键位既然不定，就按 memberKey 对数字下标的同一套算法办：**把基座整个记成 ANY 键的容器**
   * ——从此这个基座上取任何一个键都算「把里面的事件名取出来了」，与 `const a = [ev.type]` 一致。
   * 数字字面量下标（`arr[0]`）也走这条：路径原文那一份照记不动（它更精确），这一份只是补上
   * 「写 `arr[0]`、读 `arr[1]`」那半截。
   */
  const dynIndexBase = (lhs) => {
    if (!lhs || !ts.isElementAccessExpression(lhs)) return null;
    if (staticStringOf(lhs.argumentExpression) !== null) return null; // 静态串下标：pathText 已归一，按路径记就够
    return unwrap(lhs.expression) || lhs.expression;
  };
  /**
   * 「这条成员路径**每一段都折得出静态名字**吗」——折得出返回归一化后的路径原文，折不出返回 null。
   * 与 pathText 的分工：pathText 折不出时**退回原文**（`grid[i]` 就记成 `grid[i]`），
   * 那是记账要用的键；这一份是**判「这本账读不读得回来」**用的，折不出就老实说折不出。
   */
  const staticPathText = (x) => {
    const y = unwrap(x);
    if (!y) return null;
    if (ts.isIdentifier(y)) return y.text;
    if (y.kind === ts.SyntaxKind.ThisKeyword) return 'this';
    if (ts.isPropertyAccessExpression(y) && ts.isIdentifier(y.name)) {
      const b = staticPathText(y.expression);
      return b === null ? null : `${b}.${y.name.text}`;
    }
    if (ts.isElementAccessExpression(y)) {
      const k = staticStringOf(y.argumentExpression);
      if (k === null) return null;
      const b = staticPathText(y.expression);
      return b === null ? null : `${b}.${k}`;
    }
    return null;
  };
  /**
   * 解构赋值式（`({ b: 目标 } = …)` / `([目标] = …)`）的**每一个目标**都落得进账吗。
   * taintAssignmentPattern 的 takeTarget 只认**裸名字**（与嵌套的模式），
   * 目标写成 `holder.bag` / `this.bag` / `arr[0]` 时它一声不吭地丢掉——这一份就是把「丢掉了」说出来。
   */
  const patternTargetsAllLand = (lit) => {
    const one = (t) => {
      const y = unwrap(t);
      if (!y) return false;
      if (ts.isIdentifier(y)) return true;
      if (ts.isObjectLiteralExpression(y) || ts.isArrayLiteralExpression(y)) return patternTargetsAllLand(y);
      if (ts.isBinaryExpression(y) && y.operatorToken.kind === ts.SyntaxKind.EqualsToken) return one(y.left); // `({a = 1} = …)` 的默认值
      return false; // 成员路径 / 下标 / 别的：takeTarget 丢掉了它
    };
    if (ts.isObjectLiteralExpression(lit)) {
      for (const pr of lit.properties) {
        if (ts.isShorthandPropertyAssignment(pr)) continue;              // 裸名字，记得下
        if (ts.isSpreadAssignment(pr)) { if (!one(pr.expression)) return false; continue; }
        if (!ts.isPropertyAssignment(pr)) return false;                  // 没见过的成员形状：说记不下
        if (!one(pr.initializer)) return false;
      }
      return true;
    }
    for (const el of lit.elements) {
      if (ts.isOmittedExpression(el)) continue;
      if (!one(ts.isSpreadElement(el) ? el.expression : el)) return false;
    }
    return true;
  };
  /**
   * ★ 收官轮的那一道：「这次落点记进的账，**读得回来**吗」——记账那一趟与规则 m 共用的**同一个**判断。
   *
   * 返回 true ＝ 记下的键，一次对同一个落点的读**按判据自己的读回算法**能命中；
   * 返回 false ＝ 记不下，或者记进一本谁也读不回来的账（本文件反复吃亏的那件事：**空头收据**）。
   *
   * false 的那一支**一个字都不改记账**——该记的照记（能力只增不减，铁律 0），
   * 只是**不发收据**：于是这份东西会落到规则 m 手上，报「赋给一个判据接不回来的左值」，要一句交代。
   * 这就是这一轮要的形状：判据认得出 → 落进一本账；判据认不出 → 报违例。没有第三条路。
   *
   * 逐条为什么（每一条都能说出「读回来那一下走的是哪本账」）：
   *   · 裸名字：containerNames / tainted 按名字查，任何一处读同一个名字都命中 → 读得回来；
   *   · **每一段都折得出静态名字**的路径（`holder.bag` / `this.bag` / `o['t']`）：两侧同一份 pathText
   *     归一化，读得回来；`this.<静态字段>` 还另有类账那一份，类外 `c.bag` 也读得回来；
   *   · 折不出静态键的下标（`arr[i]` / `holder[k]` / `arr[0]`）：账落在**基座**上（ANY 键）。
   *     基座是裸名字 → containerNames 读得回来；基座是全静态路径 → containerPaths 读得回来；
   *     基座是 `this`（`this[k] = …`）→ **没有任何一本账以 this 整体为键**，记了也读不回来；
   *     基座又是一层动态下标（`grid[i][j] = …`）→ 账记在 `grid[i]` 这个读不回来的键上。
   *     这两种正是复核 finding 1 / finding 6 点名的静默，现在落到报 [m]。
   *   · 解构赋值式：每个目标都得是裸名字（takeTarget 只认这个），否则记不下（复核 finding 5）。
   */
  const rootIsThis = (x) => {
    let y = unwrap(x);
    for (let i = 0; y && i < 16; i++) {
      if (y.kind === ts.SyntaxKind.ThisKeyword) return true;
      if (!ts.isPropertyAccessExpression(y) && !ts.isElementAccessExpression(y)) return false;
      y = unwrap(y.expression);
    }
    return false;
  };
  const landingIsReadable = (lhs) => {
    const y = unwrap(lhs);
    if (!y) return false;
    if (ts.isIdentifier(y)) return true;
    if (ts.isObjectLiteralExpression(y) || ts.isArrayLiteralExpression(y)) return patternTargetsAllLand(y);
    if (!ts.isPropertyAccessExpression(y) && !ts.isElementAccessExpression(y)) return false;
    // 根是 `this` 的落点：类**外**用实例名读的是**类账**（classContainerOf / classFieldTainted），
    // 而类账只记得住「this.<一个静态字段>」这一层。`this.a.b = 容器` / `this.arr[i] = 容器`
    // 只进了 containerPaths（按路径原文），类外 `c.a.b` / `c.arr[0]` 读不回来——第 10 轮中途
    // 自造语料 A17 / A18 实测正是这么静默的。所以根是 this 时，**只有恰好一层静态字段**才算读得回来。
    // `o.__proto__ = 容器` / `o['__proto__'] = …`：这一下改的是**整个基座的读回面**——
    // 之后读的是 `o.t`，而账记在 `o.__proto__` 上，两边永远对不上（语料 C05 实测 GREEN）。
    // 原型这条路本闸不建模，所以老实说记不下，落到规则 m 要一句交代。
    const lastKey = ts.isPropertyAccessExpression(y)
      ? (ts.isIdentifier(y.name) ? y.name.text : null) : staticStringOf(y.argumentExpression);
    if (lastKey === '__proto__') return false;
    if (rootIsThis(y)) return thisFieldName(y) !== null;
    if (staticPathText(y) !== null) return true;
    const db = dynIndexBase(y);
    if (!db) return false;
    if (ts.isIdentifier(db)) return true;
    return (ts.isPropertyAccessExpression(db) || ts.isElementAccessExpression(db)) && staticPathText(db) !== null;
  };
  /**
   * 值污点那一侧的收据（与容器侧的 containerAccounted 同一套道理，第 10 轮补）。
   * 记的是**那次赋值表达式本身**：`holder.bag = ev.type` 的极大污点表达式就是这条赋值式
   * （右边被父节点的污点盖住了），所以收据也发在这条赋值式上。
   */
  const valueAccounted = new Set();
  /** 这处赋值落在哪个类里（`this.t = …` 要记成「这个类的这个字段」）。找不到返回 null。 */
  const enclosingClassName = (n) => {
    for (let p = n.parent; p; p = p.parent) {
      if (ts.isClassDeclaration(p) || ts.isClassExpression(p)) return p.name ? p.name.text : null;
    }
    return null;
  };

  // 文件内字符串常量：下标键的常量折叠要用（`const K = 'type'; ev[K]`）。
  // 同名的另一个绑定值不一样、或后来被赋成别的 → 记 null（不敢折叠），不是随手挑一个。
  const noteConst = (name, value) => {
    if (constStrings.has(name) && constStrings.get(name) !== value) { constStrings.set(name, null); return; }
    constStrings.set(name, value);
  };
  // `class D extends B {}`：记下继承关系，类字段那两本账要沿着它往上找（复核 S10）。
  // 顺带记下每个类声明了哪些 **setter**（连节点一起记）：`c.o = 容器` 看着像「落在一个字段上」，
  // 有 setter 时那份东西**同时**被塞进了 setter 体里的别处（`set o(v) { this.bag = v }`），
  // 只按字段名记，读回来写 `c.bag` 就接不上（第 9 轮扫族③时自造样本 E06 逼出来的，那之前静默放行）。
  // 见 setterOnLhs——修法是**多跟一跳**，不是不记：原来那条 `c.o` 的路照记不动（有 getter 的类
  // 读回来就是走它，砍掉会当场丢一条本来能红的形状——本轮实测过，`c.o = ev.type; c.o === 'memory'`
  // 一砍就从 RED-hit 掉回 GREEN），另把 setter 的**形参**也认作收下了这份东西。
  const collectExtends = (n) => {
    if ((ts.isClassDeclaration(n) || ts.isClassExpression(n)) && n.name) {
      for (const h of (n.heritageClauses || [])) {
        if (h.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        const b = h.types && h.types[0] ? unwrap(h.types[0].expression) : null;
        if (b && ts.isIdentifier(b)) classExtends.set(n.name.text, b.text);
      }
      for (const mem of (n.members || [])) {
        if (!ts.isSetAccessorDeclaration(mem) || !ts.isIdentifier(mem.name)) continue;
        if (!classSetters.has(n.name.text)) classSetters.set(n.name.text, new Map());
        classSetters.get(n.name.text).set(mem.name.text, mem);
      }
    }
    ts.forEachChild(n, collectExtends);
  };
  collectExtends(sf);
  /** 这个左值的基座是哪个类的实例（`this` / `const c = new C()` / `new C().x` / 类名本身＝静态字段）。 */
  const lhsClassName = (lhs) => {
    const base = unwrap(lhs.expression);
    if (!base) return null;
    if (base.kind === ts.SyntaxKind.ThisKeyword) return enclosingClassName(lhs);
    if (ts.isIdentifier(base)) return varClass.get(base.text) || (classSetters.has(base.text) ? base.text : null);
    if (ts.isNewExpression(base)) { const c = unwrap(base.expression); return c && ts.isIdentifier(c) ? c.text : null; }
    return null;
  };
  /**
   * 「这次赋值其实是在调一个 **setter**」——是就把那个 set 访问器节点返回来，好**多跟一跳**：
   * 存进去的那份东西同时也交给了 setter 的形参，`set o(v) { this.bag = v }` 之后读的是 `c.bag`。
   * 第 9 轮扫族③时自造样本 E06 逼出来的，扫之前实测整道闸静默放行。
   * 【为什么不是「有 setter 就别记账、让它落到规则 m」——本轮试过、当场撤了】那样写会**丢能力**：
   * 有 getter/setter 成对的类，`c.o = ev.type; c.o === 'memory'` 读回来走的正是 `c.o` 这条路，
   * 砍掉它这条形状从 RED-hit 掉回 GREEN（实测），是铁律 0 说的那种「用拒绝替代本来能完成的活」。
   * 两条路一起记才对：原来那条照记，另加形参这一跳。
   * 本仓今天 setter 用量 **0 处**（`grep -rnE "^\s*(public |private |protected |static )*set [A-Za-z_]"
   * apps/backend/src --include=*.ts` → 0），所以这一跳的代价实测为零。
   */
  const setterOnLhs = (lhs) => {
    if (!lhs || (!ts.isPropertyAccessExpression(lhs) && !ts.isElementAccessExpression(lhs))) return null;
    const fld = staticFieldName(lhs);
    if (fld === null) return null;
    const cls = lhsClassName(lhs);
    if (!cls) return null;
    for (let c = cls, i = 0; c && i < 8; c = classExtends.get(c), i++) {
      const s = classSetters.get(c);
      const hit = s && s.get(fld);
      if (hit) return hit;
    }
    return null;
  };
  /** setter 的第一个形参名（`set o(v)` 的 v）。取不到返回 null。 */
  const setterParamName = (st) => {
    const p0 = st && st.parameters && st.parameters[0];
    return p0 && ts.isIdentifier(p0.name) ? p0.name.text : null;
  };

  /** 只绑定过一次、而初始化式不是**裸字面量**的名字：第二趟再拿 staticStringOf 折一次（`const K = 'ty' + 'pe'`）。 */
  const constPending = new Map();
  const notePending = (name, node) => {
    constPending.set(name, constPending.has(name) ? null : node); // 绑定第二次就不敢折了
  };
  const collectConsts = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      noteConst(n.name.text, n.initializer ? strLit(n.initializer) : null);
      if (n.initializer && strLit(n.initializer) === null) notePending(n.name.text, n.initializer);
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
      noteConst(n.left.text, strLit(n.right));
      if (strLit(n.right) === null) notePending(n.left.text, n.right);
    }
    ts.forEachChild(n, collectConsts);
  };
  collectConsts(sf);
  // 常量**链**再折两轮：`const A = 'ty', B = 'pe'; const K = A + B; ev[K]` 读的就是 .type，
  // 而 staticStringOf 要用上一轮折出来的结果，一趟折不完（第 10 轮补·污点源完备性）。
  // 只对「只绑定过一次」的名字折——绑定两次的照旧记 null（不敢折），与 noteConst 同一条纪律。
  for (let round = 0; round < 2; round++) {
    let changed = false;
    for (const [name, node] of constPending) {
      if (node === null || constStrings.get(name) !== null) continue;
      const v = staticStringOf(node);
      if (v !== null) { constStrings.set(name, v); changed = true; }
    }
    if (!changed) break;
  }

  /**
   * 不动点的「量尺」：所有几本账加起来有多大。**连键集一起数**（不只数条数）——
   * 容器那几本账是「名字 -> 键集」，只数名字的话「同一个名字后来又多装了一个键」这一轮量不出来，
   * 循环会提前收，第二次取那个新键就接不回去。数键是收严那一侧（最多多跑一轮，8 轮上限照旧）。
   *
   * **变异表记号（第五轮实测）**：把这把量尺改回「只数条数」的旧写法，整套语料照绿＝这一条今天
   * **零覆盖**。原因是这个循环「先跑完这一轮再比大小」，所以最后一轮的增长总能落地；要量出差别，
   * 得构造「这一轮的键增长只为下一轮铺路、而下一轮还得再有一轮」的链——本轮没构造出来。
   * 留着不是因为量得出，是因为它说的事更准（键增长也是状态增长），代价只有最多一轮。
   * 别因为「单关不红」就删——与 BREAK_TAINT 那三道互为备份是同一类记号。
   */
  const keySum = (mp) => [...mp.values()].reduce((a, s) => a + (s instanceof Map
    ? [...s.values()].reduce((b, k) => b + k.size, 0) : s.size), 0);
  const sizeNow = () => tainted.size + taintedPaths.size + nameBearing.size + varClass.size
    + containerNames.size + containerPaths.size + funcContainers.size + classContainerFields.size
    + keySum(classTaintedFields) + keySum(containerNames) + keySum(containerPaths)
    + keySum(funcContainers) + keySum(classContainerFields);
  // 迭代到不动点：t2 = t1 = ev.type 这种链式传播要跟得上
  for (let pass = 0; pass < 8; pass++) {
    const before = sizeNow();
    memo = new Map(); // tainted 变大了，上一轮记住的「无污点」可能已经过期
    cmemo = new Map();
    const walk = (n) => {
      if (ts.isVariableDeclaration(n)) {
        if (n.initializer && ts.isIdentifier(n.name) && isTainted(n.initializer)) {
          tainted.add(n.name.text);
          if (bearsName(n.initializer)) nameBearing.add(n.name.text);
        }
        // 初始化式里装着污点 → 这个名字是个「装着污点的容器」（从它身上取成员时会被重新认出来）
        if (n.initializer && ts.isIdentifier(n.name) && isContainer(n.initializer)) {
          noteContainer(n.name.text, containerKeys(n.initializer));
          markContainerAccounted(n.initializer);
        }
        // `const mk = () => ({ t: ev.type })` / `const mk = function () { return { t: ev.type }; }`：
        // 容器从这个函数流出去，调用它取回来那一下要认得回来（见 containerPaths 那段第四条）
        const fnInit = n.initializer ? unwrap(n.initializer) : null;
        if (fnInit && ts.isIdentifier(n.name) && (ts.isArrowFunction(fnInit) || ts.isFunctionExpression(fnInit))) {
          noteFuncContainer(n.name.text, fnInit, true);
        }
        // `const alias = mk;`：函数**别名**跟着记一份（第六轮返工补：funcContainers 按函数名记，
        // 别名不跟就整条链断掉——复核 S12 `const alias12 = mk12; alias12().t` 据此穿过去）。
        if (fnInit && ts.isIdentifier(n.name) && ts.isIdentifier(fnInit)) noteFuncAlias(n.name.text, fnInit.text);
        // `const c = new C(ev)`：记住这个名字是哪个类的实例（类字段那条路要用）
        const newInit = n.initializer ? unwrap(n.initializer) : null;
        if (newInit && ts.isIdentifier(n.name) && ts.isNewExpression(newInit)) {
          const cls = unwrap(newInit.expression);
          if (cls && ts.isIdentifier(cls)) varClass.set(n.name.text, cls.text);
        }
        if (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name)) {
          taintBindingPattern(n.name);
          // 被解构的值自己带着污点 / 装着污点 → 解出来的名字一律算污点
          // （`const [w] = [ev.type]`、`const { z } = bagWithType` 这一族）
          if (n.initializer && holds(n.initializer)) {
            taintAllBound(n.name, bearsName(n.initializer));
            // 解出来的那一份自己也可能是个容器 / 一个返回容器的函数——按容器再记一份
            containerAllBound(n.name, containerKeys(n.initializer));
            markContainerAccounted(n.initializer); // 解构把里面的东西取出来了＝这个容器有交代
          }
        }
        // `const o = { t: ev.type }` / `const a = [ev.type]`：容器断了链，这里把路径记下来接回去
        const init = n.initializer ? unwrap(n.initializer) : null;
        if (init && ts.isIdentifier(n.name) && ts.isObjectLiteralExpression(init)) {
          for (const pr of init.properties) {
            if (!ts.isPropertyAssignment(pr) || !isTainted(pr.initializer)) continue;
            const key = ts.isIdentifier(pr.name) ? pr.name.text : strLit(pr.name);
            if (key) taintedPaths.add(`${n.name.text}.${key}`);
          }
        }
        if (init && ts.isIdentifier(n.name) && ts.isArrayLiteralExpression(init)) {
          init.elements.forEach((el, i) => { if (isTainted(el)) taintedPaths.add(`${n.name.text}[${i}]`); });
        }
      }
      // `function mk() { return { t: ev.type }; }`：同上，函数声明这一侧
      if (ts.isFunctionDeclaration(n) && n.name) noteFuncContainer(n.name.text, n, true);
      // 类方法 / getter / 对象字面量里的函数字段 / 类字段箭头——第六轮返工把 noteFuncContainer 的
      // **调用面**从「变量声明 + 函数声明」两处扩到这里。从前这四条路一条都不记账，于是
      // `class C { mk() { return { t: ev.type }; } }` + `c.mk().t` 整道闸零违例（复核 S01/S02/S03/S09）。
      // 【实测记号·别顺手加回来】类**方法**（MethodDeclaration）这一条本轮试过、又撤了：
      // 按方法名记账之后，本仓 models/store.ts 一份文件就冒 81 处新 [m]——`getConfig()` 返回的东西
      // 装着 `providers` 键，取出来那一下按判据的模型算「把事件名取出来了」，于是 `p.id` / `p.models` /
      // `p.apiKeyEncrypted` 一路跟着变污点（全仓 gainedM 34 → 101）。那不是收严，是把闸淹掉。
      // 类方法返回容器这条路改由容器侧的规则 m 报「容器当返回值流出这个函数」——见 collectUnaccountedContainers。
      // getter 取回来那一下写的是 `c.o`（取成员），**不是**调用——所以它记的不是 funcContainers，
      // 而是「这个类的这个字段装着容器」那本账（与 `class C { o = { t: ev.type } }` 同一处取回口）。
      // 记错本账＝S09 那条形状从 [m] 掉回静默（本轮实测踩过一次，写在这里当判例）。
      // 【第 9 轮修·发空头收据】这一支从前不问 getter 长在哪儿：长在**对象字面量**里
      // （`const api = { get o() { return { t: ev.type }; } }`）时 enclosingClassName 是 null，
      // noteClassContainer 当场空转、notePathContainer 记的是一条谁也读不到的 `this.o`——
      // 可 returnedContainerKeys 已经**把收据发出去了**，于是里层那个容器既不进账也不报 [m]，
      // 比不发收据还糟（不发它会落到「容器当返回值流出这个函数」那条红）。实测 X16 / d1 / d2 / d4 全绿。
      // 现在按「长在哪儿」分两路记，两路都真有账可落：
      //   · 类里 → 类字段那本账（取回写 `c.o`）；
      //   · 对象字面量里 → 由 containerOf 记成「这个字面量装着 o 这个键」（取回写 `api.o`），
      //     这里只补发收据（里层 return 的容器确实有交代了）。方法（`{ m() {…} }`）同理，
      //     取回那一下是 `api.m()`——第 9 轮补，从前只有类 getter 记账、对象字面量整族静默。
      if ((ts.isGetAccessorDeclaration(n) || ts.isMethodDeclaration(n)) && ts.isIdentifier(n.name)) {
        const inClass = n.parent && (ts.isClassDeclaration(n.parent) || ts.isClassExpression(n.parent));
        const inObjLit = n.parent && ts.isObjectLiteralExpression(n.parent);
        // **变异表记号（第 9 轮实测）**：把这里的 `cls &&` 守卫去掉（回到「对象字面量里的 getter
        // 也走类那一支」），本仓门禁 + 全部语料 + 整套用例照绿＝这一处**零覆盖**。它防的是
        // 往 containerPaths 记一条谁也读不到的 `this.o`（只有当同一份文件里另有一个类真用 `this.o`
        // 时才看得出来，本仓今天没有这种巧合）。留着是因为「记进一本读不回来的账」正是本轮的病名。
        const cls = inClass ? enclosingClassName(n) : null;
        if (cls && ts.isGetAccessorDeclaration(n)) {
          // 有名有姓的类才记（匿名 class 表达式落不到账上，那就别发收据——发了就是空头）
          const ks = returnedContainerKeys(n);
          if (ks) {
            notePathContainer(`this.${n.name.text}`, ks);
            noteClassContainer(cls, n.name.text, ks);
          }
        } else if (inObjLit) {
          returnedContainerKeys(n); // 账落在这个对象字面量的键上（containerOf 那一支），这里补收据
        }
      }
      if ((ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) && ts.isIdentifier(n.name) && n.initializer) {
        const f = unwrap(n.initializer);
        if (f && (ts.isArrowFunction(f) || ts.isFunctionExpression(f))) noteFuncContainer(n.name.text, f);
        // `const api = { m: mk };`：字段上挂的是另一个函数的名字——按别名记（同 `const alias = mk`）
        if (f && ts.isIdentifier(f)) noteFuncAlias(n.name.text, f.text);
      }
      // `arr.push({ t: ev.type })` / `m.set('k', ev.type)` / `s.add(ev.type)`：把污点（或装着污点的容器）
      // **存进**一个局部名身上——那个名字从此装着事件名，`arr[0].t` / `m.get('k')` 取出来要认得回来。
      // 只认下面这几个「存进去」的动词（显式清单，不是「任何方法调用」）：`logger.info({…})` 那种是
      // 把值交出去、不是存进来，交出去那一支由规则 m 的「传给 f()」接着。
      if (ts.isCallExpression(n)) {
        const cal = unwrap(n.expression);
        // `Object.assign(bag, { t: ev.type })`：最常见的「把一份东西灌进另一个名字」，
        // 与 push/add/set 同一件事、只是写法在 Object 上（第六轮返工补，复核 S08）。
        if (cal && ts.isPropertyAccessExpression(cal) && ts.isIdentifier(cal.name) && cal.name.text === 'assign'
          && ts.isIdentifier(unwrap(cal.expression) || cal.expression)
          && (unwrap(cal.expression) || cal.expression).text === 'Object') {
          const dst = n.arguments && n.arguments[0] ? unwrap(n.arguments[0]) : null;
          const rest = (n.arguments || []).slice(1);
          if (dst && ts.isIdentifier(dst) && rest.some(holds)) {
            for (const a of rest) if (isContainer(a)) { noteContainer(dst.text, containerKeys(a)); markContainerAccounted(a); }
            for (const a of rest) if (isTainted(a)) noteContainer(dst.text, anyKeys());
            markContainerAccounted(n);
          }
        }
        if (cal && ts.isPropertyAccessExpression(cal) && ts.isIdentifier(cal.name) && STORE_METHODS.has(cal.name.text)) {
          const recv = unwrap(cal.expression);
          // 【实测记号·别顺手加回来】接收者是**成员路径**（`holder.arr.push(…)` / `this.arr.push(…)`）
          // 这一支本轮试过、又撤了：按路径记账之后本仓 models/store.ts 一份文件冒 70 处新 [m]
          // （`c.providers.push(p)` 让 `c.providers` 整条变成 ANY 键容器，取出来那一下按模型算
          // 「把事件名取出来了」，`p.id` / `p.models` 一路跟着变污点，全仓 gainedM 34 → 90）。
          // 这条路改由容器侧的规则 m 报「容器存进一个判据接不回来的接收者」——不是静默，是要个交代。
          if (recv && ts.isIdentifier(recv) && (n.arguments || []).some(holds)) {
            noteContainer(recv.text, anyKeys());
            // 存进去的那几个容器有账了；这次调用本身也打上收据（不然「arr.push({…})」整句
            // 会被容器侧的规则 m 当成一处「交出去没人接」误红——f7 语料实测过）
            markContainerAccounted(n);
            for (const a of (n.arguments || [])) if (isContainer(a)) markContainerAccounted(a);
          }
        }
      }
      if (ts.isParameter(n) && (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name))) taintBindingPattern(n.name);
      // `function f(bag: any = { t: ev.type })`：形参默认值是个容器——那个形参名从此装着事件名，
      // 函数体里 `bag.t` 取出来要认得回来（第六轮返工补：从前 noteContainer 只在变量声明与 `=` 赋值
      // 两处记，形参上不记，复核 S11 据此穿过去）。
      if (ts.isParameter(n) && ts.isIdentifier(n.name) && n.initializer && isContainer(n.initializer)) {
        noteContainer(n.name.text, containerKeys(n.initializer));
        markContainerAccounted(n.initializer);
      }
      // `for (const w of [ev.type])` / `for (const [k, v] of Object.entries({ t: ev.type }))`：
      // 被遍历的东西带着污点 / 装着污点 → 循环变量算污点。（for-in 遍出来的是键名不是值，不在此列）
      if (ts.isForOfStatement(n) && n.expression && holds(n.expression)) {
        const bears = bearsName(n.expression);
        markContainerAccounted(n.expression); // 遍历把里面的东西取出来了＝这个容器有交代
        const d = n.initializer;
        if (ts.isVariableDeclarationList(d)) {
          for (const decl of d.declarations) {
            if (ts.isIdentifier(decl.name)) { tainted.add(decl.name.text); if (bears) nameBearing.add(decl.name.text); }
            else taintAllBound(decl.name, bears);
          }
        } else if (ts.isIdentifier(unwrap(d) || d)) tainted.add((unwrap(d) || d).text);
      }
      if (ts.isBinaryExpression(n) && isAssignTo(n.operatorToken)) {
        const lhs = unwrap(n.left);
        // ★ 收官轮：这次落点记进的账**读不读得回来**——收据发不发就看它（见 landingIsReadable）。
        //   记账照旧全记（下面一条不删），读不回来的只是**不发收据**：那份东西于是落到规则 m 手上。
        const landed = landingIsReadable(lhs);
        // `s += 容器`：拼出来的是**串**不是容器（数组容器的 toString 会把事件名拼出来，见 taintOf 的 `+`）。
        // 所以这一下存进左边的是**值污点**，不是容器——第 10 轮之前只按容器记，`s === '事件名'` 那一下
        // 认不回来（复核 finding 4 的 D06：`let s=''; s += a; s === 'memory'` 真仓实测 exit 0）。
        const plusEqStr = n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && isContainer(n.right);
        // 拼进去那一下就是这份容器的交代（事件名进了左边那个名字的值污点账），别再要第二次。
        if (plusEqStr && landed) markContainerAccounted(n.right);
        if (isTainted(n.right) || plusEqStr) {
          const bears = bearsName(n.right);
          if (landed) valueAccounted.add(n); // 记得下＝这条赋值式有交代；记不下就让规则 m 要一句
          if (ts.isIdentifier(n.left)) { tainted.add(n.left.text); if (bears) nameBearing.add(n.left.text); }
          // `this.t = String(ev.type)` / `o.t = ev.type` / `a[0] = ev.type`：按路径原文记
          else if (ts.isPropertyAccessExpression(n.left) || ts.isElementAccessExpression(n.left)) {
            taintedPaths.add(pathText(n.left));
            // `this.t = …` / `this['t'] = …`：再按「这个类的这个字段」记一份——实例名从外面取同一个
            // 字段时接得回去（复核实测 N17：把读的那半挪到类外面写成 `c17.t`，路径原文对不上就整道闸瞎）
            const tf = thisFieldName(lhs);
            if (tf) {
              const cls = enclosingClassName(n);
              if (cls) {
                if (!classTaintedFields.has(cls)) classTaintedFields.set(cls, new Set());
                classTaintedFields.get(cls).add(tf);
              }
            }
            // `arr[arr.length] = ev.type` / `arr[i] = …`：键位折不出来，把基座整个记成 ANY 容器
            // （读回来写 `arr[0]` 才接得上，见 dynIndexBase）
            const db = dynIndexBase(lhs);
            if (db && ts.isIdentifier(db)) noteContainer(db.text, anyKeys());
            else if (db && (ts.isPropertyAccessExpression(db) || ts.isElementAccessExpression(db))) {
              notePathContainer(pathText(db), anyKeys());
            }
          }
        }
        if (isContainer(n.right) && !plusEqStr) {
          const ks = containerKeys(n.right);
          if (ts.isIdentifier(n.left)) { noteContainer(n.left.text, ks); markContainerAccounted(n.right); }
          // `holder.bag = { t: ev.type }` / `this.bag = { t: ev.type }`：容器落在一条成员路径上。
          // 从前这一支整个没有，取出来那一下就认不回来了（见 containerPaths 那段第二、三条）。
          else if (lhs && (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs))) {
            notePathContainer(pathText(lhs), ks);
            // ★ 收据只在**读得回来**时发：`this[k] = 容器`（基座是 this，没有账以它为键）、
            //   `grid[i][j] = 容器`（账落在 `grid[i]` 这个读不回来的键上）从前照发收据＝静默放行
            //   （复核 finding 1 / finding 6）。现在不发，由 classifyContainerUse 报
            //   「容器赋给一个判据接不回来的左值」。**记账那几行一个都没删**——能力只增不减。
            if (landed) markContainerAccounted(n.right);
            // `this.bag = 容器` / `this['bag'] = 容器`：类账那一份（点号与静态下标同一件事，见 thisFieldName）
            const tf = thisFieldName(lhs);
            if (tf) noteClassContainer(enclosingClassName(n), tf, ks);
            // `arr[arr.length] = 容器` / `holder[k] = 容器`：键位折不出来 → 基座整个记成 ANY 容器
            const db = dynIndexBase(lhs);
            if (db && ts.isIdentifier(db)) noteContainer(db.text, anyKeys());
            else if (db && (ts.isPropertyAccessExpression(db) || ts.isElementAccessExpression(db))) {
              notePathContainer(pathText(db), anyKeys());
            }
          }
        }
        // 这次赋值其实是在调一个 **setter**：那份东西同时也交到了 setter 的形参手上，
        // 跟一跳（`set o(v) { this.bag = v }` → 下一轮不动点里 `this.bag` 那本账就记上了，
        // 类外读 `c.bag` 接得回来）。上面按 `c.o` 记的那条**照旧有效**，两条一起记。
        const st = setterOnLhs(lhs);
        const spn = st ? setterParamName(st) : null;
        if (spn) {
          if (isTainted(n.right)) { tainted.add(spn); if (bearsName(n.right)) nameBearing.add(spn); }
          if (isContainer(n.right)) { noteContainer(spn, containerKeys(n.right)); markContainerAccounted(n.right); }
        }
        // 赋值式解构（没有 const 的那种）
        if (lhs && (ts.isObjectLiteralExpression(lhs) || ts.isArrayLiteralExpression(lhs))) {
          // ★ 「解构取出来了＝有交代」只有在**每个目标都记得下**时才成立。目标写成 `holder.bag` /
          //   `this.bag` / `arr[0]` 时 takeTarget 一声不吭地丢掉，而收据照发＝整族静默
          //   （复核 finding 5：`({ b: holder.bag } = { b: { t: ev.type } })` 真仓 exit 0）。
          if (landed && holds(n.right)) markContainerAccounted(n.right);
          taintAssignmentPattern(lhs, holds(n.right), bearsName(n.right));
        }
      }
      // 类里直接写在字段上的初始化：`class C { t = ev.type }` —— 与 `this.t = ev.type` 同一件事
      if (ts.isPropertyDeclaration(n) && n.initializer && ts.isIdentifier(n.name) && isTainted(n.initializer)) {
        taintedPaths.add(`this.${n.name.text}`);
        const cls = enclosingClassName(n);
        if (cls) {
          if (!classTaintedFields.has(cls)) classTaintedFields.set(cls, new Set());
          classTaintedFields.get(cls).add(n.name.text);
        }
      }
      // `class C { o = { t: ev.type } }`：字段上直接挂了一个**容器**——与上面那条是同一件事的容器版
      if (ts.isPropertyDeclaration(n) && n.initializer && ts.isIdentifier(n.name) && isContainer(n.initializer)) {
        const ks = containerKeys(n.initializer);
        notePathContainer(`this.${n.name.text}`, ks);
        const cls0 = enclosingClassName(n);
        noteClassContainer(cls0, n.name.text, ks);
        // 收据只在**类账真落上了**时才发：匿名类表达式（`const K = class { o = { t: ev.type } }`）
        // 的 enclosingClassName 是 null，noteClassContainer 当场空转，只剩一条谁也读不到的 `this.o`
        // ——类外 `new K().o.t` 接不回来。第 10 轮之前照发收据＝静默（语料 C04 实测 GREEN）。
        if (cls0) markContainerAccounted(n.initializer);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
    const after = sizeNow();
    if (after === before) break;
  }
  memo = new Map(); // 不动点跑完（或撞上 8 轮上限）——按最终的 tainted 重算一遍，别用半路的缓存
  cmemo = new Map();

  /** 同文件里的字符串数组常量（`['a','b']` 与 `new Set([...])`），供 includes / has 用。 */
  const arrayLitsOf = (init) => {
    let x = unwrap(init);
    if (!x) return null;
    if (ts.isNewExpression(x)) {
      const c = unwrap(x.expression);
      if (!(ts.isIdentifier(c) && c.text === 'Set')) return null;
      x = x.arguments && x.arguments[0] ? unwrap(x.arguments[0]) : null;
      if (!x) return null;
    }
    if (!ts.isArrayLiteralExpression(x)) return null;
    const out = [];
    for (const e of x.elements) { if (strLit(e) === null) return null; out.push(e); }
    return out;
  };
  const namedArrays = new Map();
  const collect = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const lits = arrayLitsOf(n.initializer);
      if (lits) namedArrays.set(n.name.text, lits);
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  const hits = [];
  const typeofChecks = [];
  /** 已交代的污点表达式（进了一个认得出的汇点）——规则 m 的「有交代」就是这张表。 */
  const accounted = new Set();
  /**
   * 记一处「已交代」：**整条包装链都要记**。
   * 只记 unwrap 之后那一层是不够的——`(ev.type) === 'x'` 里带污点的极大表达式是那对括号，
   * 括号没记上就会被规则 m 当成「没交代」，同一处既算了一次事件消费、又被要一次交代（实测过）。
   */
  const mark = (x) => {
    let cur = x;
    while (cur) {
      accounted.add(cur);
      if (!(ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)
        || (ts.isTypeAssertionExpression && ts.isTypeAssertionExpression(cur))
        || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur)))) break;
      cur = cur.expression; // 一层一层剥，中间每一层都要记上
    }
  };
  const push = (litNode, name, via) => hits.push({ line: lineOf(litNode), name, via });
  const isTypeofTainted = (n) => {
    const x = unwrap(n);
    return !!x && ts.isTypeOfExpression(x) && isTainted(x.expression);
  };

  const visit = (n) => {
    if (ts.isBinaryExpression(n) && EQ_KINDS.has(n.operatorToken.kind)) {
      const l = strLit(n.left); const r = strLit(n.right);
      // `typeof ev.type === 'string'`：读了 .type，比的却是取值类型——不是事件消费，单独记账
      if (r !== null && isTypeofTainted(n.left)) { mark(unwrap(n.left).expression); typeofChecks.push({ line: lineOf(n.right), name: r }); }
      else if (l !== null && isTypeofTainted(n.right)) { mark(unwrap(n.right).expression); typeofChecks.push({ line: lineOf(n.left), name: l }); }
      else if (r !== null && isTainted(n.left)) { mark(n.left); push(n.right, r, 'eq'); }
      else if (l !== null && isTainted(n.right)) { mark(n.right); push(n.left, l, 'eq-yoda'); }
      // **松散相等**（`==` / `!=`）的另一侧是个容器：JS 会先 toString 再比——
      // `const a = [ev.type]; a == 'memory'` 是真的（复核 finding 4 那一族的近邻）。
      // `===` / `!==` 不在此列：对象与字符串**严格**比永远是 false，那不是一次按事件名分支。
      else if (LOOSE_EQ_KINDS.has(n.operatorToken.kind)) {
        if (r !== null && isContainer(n.left)) { markContainerAccounted(n.left); push(n.right, r, 'eq-coerce'); }
        else if (l !== null && isContainer(n.right)) { markContainerAccounted(n.right); push(n.left, l, 'eq-coerce'); }
      }
    }
    if (ts.isSwitchStatement(n) && isTainted(n.expression)) {
      mark(n.expression);
      for (const cl of n.caseBlock.clauses) {
        if (!ts.isCaseClause(cl)) continue;
        const s = strLit(cl.expression);
        if (s !== null) push(cl.expression, s, 'switch');
      }
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      // Object.is(ev.type, 'x')
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'is') {
        const obj = unwrap(callee.expression);
        if (ts.isIdentifier(obj) && obj.text === 'Object' && n.arguments.length === 2) {
          const la = strLit(n.arguments[0]); const lb = strLit(n.arguments[1]);
          if (lb !== null && isTainted(n.arguments[0])) { mark(n.arguments[0]); push(n.arguments[1], lb, 'object-is'); }
          else if (la !== null && isTainted(n.arguments[1])) { mark(n.arguments[1]); push(n.arguments[0], la, 'object-is'); }
        }
      }
      if (ts.isPropertyAccessExpression(callee)
        && (callee.name.text === 'includes' || callee.name.text === 'has' || callee.name.text === 'indexOf')
        && n.arguments.length === 1 && isTainted(n.arguments[0])) {
        let lits = arrayLitsOf(callee.expression);
        if (!lits) {
          const o = unwrap(callee.expression);
          if (ts.isIdentifier(o) && namedArrays.has(o.text)) lits = namedArrays.get(o.text);
        }
        if (lits) { mark(n.arguments[0]); for (const e of lits) push(e, strLit(e), 'membership'); }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // 规则 m 的**唯一**一趟扫描（第 10 轮把值那趟与容器那趟并成一趟，闸口＝holds）：
  // 每一处「带着事件名、外层没接走、又没有任何一本读得回来的账」的表达式都要有交代。
  const unaccounted = collectUnaccounted(sf, lineOf, {
    isTainted, isContainer, accounted, bearsName, valueAccounted, containerAccounted, bookedFuncNodes,
  });

  const seen = new Set();
  const out = [];
  for (const h of hits) {
    const k = `${h.line} ${h.name}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(h);
  }
  out.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : 1));
  return { uses: out, typeofChecks, unaccounted };
}

/**
 * 「这个标识符是在**声明**它，不是在读它」——`const type = …` 的 `type`、`{ type: x }` 的键、
 * `a.type` 的 `.type` 那半、import/export 里的名字、类型位置的名字。
 * 这些位置上的标识符即使名字在污点集里，也不是一次「用」，不该要求交代。
 */
function isDeclarationName(x) {
  const p = x.parent;
  if (!p) return false;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)
    || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isFunctionDeclaration(p)
    || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isEnumMember(p)) && p.name === x) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === x) return true;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === x) return true;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isNamespaceImport(p) || ts.isImportClause(p)) return true;
  if (ts.isQualifiedName(p) || ts.isTypeReferenceNode(p) || ts.isLabeledStatement(p)) return true;
  return false;
}

/**
 * 「用了一个污点值，但用法我认得出、且它不是在按事件名分支」——**显式的合规清单**（规则 m 的白名单）。
 * 返回 null ＝ 这处用法有交代；返回一个字符串 ＝ 没交代（那个字符串是报文里的分类）。
 *
 * 这是本判据默认拒绝的那一半的另一面：兜底那一支（函数末尾「用法认不出」）**判违例**，
 * 合规靠这份清单一条条列出来，而不是靠「没匹上就算了」。
 *
 * ——— 2026-09-08 第四轮返工：这份清单里的每一条 `return null` 都要**说得出理由** ———
 * 上一轮把兜底翻成了默认拒绝，可复核自造的 32 条新写法照样零违例——因为**兜底前面站着这一排提前放行**，
 * 值根本走不到兜底。本轮逐条过了一遍（逐条的理由、放行的形状、处置写在 scripts/three-face.mjs 的
 * 这几行注释里，一条不许留白）：
 *   · 「抄进容器当字段」（下面头两条）：留下——但它成立的**前提**（取出来那一下认得回来）这一轮才
 *     真正做到（isContainer 那条轴），从前是空头支票；
 *   · 「与数字 / 真假值比」「拿来判真假」：**收窄**——算式里藏着字面量（`indexOf('memory') === 0`、
 *     `!ev.type.startsWith('memory')`、`ok = …startsWith('memory'); if (ok)`）时不再放行，走 bearsName；
 *   · 「switch 的 case」：**收窄**——只有「switch 的那个值本身带污点」（汇点已记账）才放行；
 *     污点长在 case 这一侧（`switch ('memory') { case ev.type: }`）是拿事件名去撞另一个值，要交代；
 *   · `yield`：**改走兜底**——它把值交出了生成器，与 return 同一件事，从前被「算出来就扔」接走了；
 *   · 「父节点是任意二元式」那条包罗万象的放行：**删掉**（变异表实测零覆盖，且逐个操作符核过不可达）。
 * ctx 里的 isTainted / bearsName 是必传的：漏传会当场 TypeError 把整道闸打红，而不是静静放行。
 */
function classifyTaintedUse(x, ctx) {
  const { isTainted, bearsName, valueAccounted, isContainer } = ctx;
  const p = x.parent;
  // 顶层裸表达式：今天不可能（表达式必有父节点）。**认不出就报**，不给「不可能」留一条静默的出口。
  if (!p) return '用法认不出（没有父节点）';
  // ★ 收官轮：x 自己就是一次**赋值**（`holder[k] = ev.type` / `({ b: holder.w } = 带污点的东西)`）。
  //   这一处的交代不看「父节点是什么」，看**这次落点记没记进一本读得回来的账**——收据由记账那一趟
  //   按 landingIsReadable 发。没收据说明账记不下（或记进了一本谁也读不回来的账），
  //   取回来那一下判据认不出，所以要一句交代，而不是顺着「算出来就扔」走掉。
  //   第 10 轮之前这里没有这道判：`this[k] = ev.type` + 类外 `c.t === 'memory'` 真仓实测 exit 0。
  if (ts.isBinaryExpression(x) && isAssignTo(x.operatorToken) && isTainted(x.right)
    && !(valueAccounted && valueAccounted.has(x))) {
    return '污点赋给一个判据接不回来的左值（这次落点记不进账，取回来那一下认不出）';
  }
  // `yield ev.type`：值交出了这个生成器，跨函数数据流本闸不跟——与 return 同一件事。
  // 从前它的父节点是 ExpressionStatement，被「算出来就扔」那条接走了（复核实测 N36 整份零违例）。
  if (ts.isYieldExpression(unwrap(x) || x)) return '当 yield 交出这个生成器';
  // 标签模板：`` qn`evt:${String(ev.type)}` `` ——污点交给了那个标签函数，与 `qn(x)` 是同一件事，
  // 只是**根在 `.tag` 上、没有 `.expression`**，实参藏在模板串的插值里。按调用那条路去认它一定认不出，
  // 于是整条走到「算出来就扔」被静静放行（第六轮自查实测：`` sink`evt:${String(ev.type)}`; `` 零违例，
  // 而同义的 `sink('evt:' + String(ev.type));` 报 [m]「传给 sink()」）。这是跨卡通病，补在这里。
  const xTag = unwrap(x) || x;
  if (ts.isTaggedTemplateExpression(xTag)) {
    const t = unwrap(xTag.tag);
    const nm = t && ts.isIdentifier(t) ? t.text
      : (t && ts.isPropertyAccessExpression(t) && ts.isIdentifier(t.name) ? t.name.text : '?');
    return `传给 ${nm}()（标签模板）`;
  }
  // `{ type: ev.type }` / `{ type }`：抄进另一个容器当字段。放行的**前提**是「取出来那一下认得回来」，
  // 那个前提由容器轴的记账入口兑现（局部名 / 成员路径原文·静态下标归一 / 类字段含静态字段与 extends 链 /
  // getter / 本文件里定义的函数含别名与对象字段上的箭头 / 形参默认值 /
  // STORE_METHODS 与 `Object.assign` 这些「存进去」的写法），语料 f1–f7 与 g1–g9 逐条钉着。
  // 前提**兑现不到**的那一截**不再是静静放行**（第六轮返工）：容器落不到任何一本账上时，
  // 由 collectUnaccountedContainers 报一条 [m]（「容器传给 f()」/「容器当返回值流出这个函数」/
  // 「容器用法认不出（…）」），要么改写法、要么去 typeUseWaivers 逐条登记。
  // 仍然认不出的那几条（跨文件 export、调用结果被再交出去、类方法返回容器…）连同各自的实测代价
  // 写在头注「已知认不出」里——那里有数字，别再当成「没人注意到」。
  // 「抄进另一个容器当字段」放行的**前提**是外层那个字面量真被判成容器（于是容器侧那一趟会扫到它，
  // 落不到账上就报 [m]）。第 10 轮把这个前提**当场验一遍**，不再当作理所当然：
  // containerOf 日后若收窄（比如不再认某种键形），这里就会当场叫，而不是从这条口静静走掉。
  if (ts.isPropertyAssignment(p) && p.initializer === x) {
    return isContainer(p.parent) ? null : '抄进一个判据认不回来的容器（外层那个字面量没被记成容器）';
  }
  if (ts.isShorthandPropertyAssignment(p)) {
    return isContainer(p.parent) ? null : '抄进一个判据认不回来的容器（外层那个字面量没被记成容器）';
  }
  if (ts.isBinaryExpression(p) && EQ_KINDS.has(p.operatorToken.kind)) {
    // 与字符串字面量比的那一支早在汇点那里就记过账了（accounted），走不到这里。
    // 走到这里说明比的是别的东西：数字 / null / undefined / true / false 本身不是事件名；
    // 但**只有当这个污点值自己没跟字面量算过一轮**时才放行——`ev.type.indexOf('memory') === 0`、
    // `…match('memory') != null`、`…startsWith('memory') === true` 里的事件名藏在算式里，
    // 比的那个 0 / null / true 只是算法的出口（复核实测 N8/N11/N12/N13/N19 就是从这条缝里过去的）。
    const other = unwrap(p.left === x ? p.right : p.left);
    if (other && (other.kind === ts.SyntaxKind.NumericLiteral || other.kind === ts.SyntaxKind.NullKeyword
      || other.kind === ts.SyntaxKind.TrueKeyword || other.kind === ts.SyntaxKind.FalseKeyword
      || (ts.isIdentifier(other) && other.text === 'undefined'))) {
      if (!bearsName(x)) return null;
      return '与数字 / 真假值比，可算式里藏着事件名（字面量 / 拿事件名当键查的表，判据抠不出那个名字）';
    }
    return '与一个「算出来的名字」比（不是字符串字面量，判据抠不出事件名）';
  }
  // typeof x.type：与汇点那边 `mark(unwrap(n.left).expression)` **互为备份**——
  // 单独关掉任一半，112 条场景照绿；两半一起关，`typeof ev.type === 'string'` 当场被误红（变异 P1）。
  if (ts.isTypeOfExpression(p)) return null;
  if (ts.isVariableDeclaration(p) && p.initializer === x) return null;              // 传播给一个局部名：那个名字进 tainted（带字面量时还进 nameBearing），它的每一次用还要再交代
  // 赋给变量 / 字段（含 `||= ??= &&= +=`）：左边那个名字 / 路径 / 类字段跟着进污点集，由它的每一次用去交代。
  // **今天不可达**（赋值式自己也带污点，x 因此不是极大表达式，责任在那条赋值式上——见函数开头那道判）。
  // 留着并且**查同一张收据**：日后极大性判定改动时，这一支不会变成一条没人守的暗门。
  if (ts.isBinaryExpression(p) && isAssignTo(p.operatorToken) && p.right === x) {
    return (valueAccounted && valueAccounted.has(p)) ? null
      : '污点赋给一个判据接不回来的左值（这次落点记不进账，取回来那一下认不出）';
  }
  if (ts.isExpressionStatement(p)) {
    // 「算出来就扔」——这句话有两半：「没有分支」验得了（父节点是语句），
    // **「也没交给谁」只有非调用形状才验得了**。第 10 轮之前这里不分，于是整族 forEach 回调形参
    // 从这道口静静走掉（复核 finding 2，真仓实测 exit 0）：
    //   `[ev.type].forEach((n) => { if (n === '…') hit = true; });`
    // 整式带污点（在容器身上调方法＝把里面的名字取出来了），结果没人接、父节点正是 ExpressionStatement
    // ——而那句按事件名分支的 `if` 就写在同一行的回调里。`.map/.find/.some/.filter/.reduce/.then`
    // 只因返回值被接住才落到别的分支，`forEach` 返回 void，整条从这里溜走。
    // 现在：调用 / new / 标签模板一律要一句交代（这个值确实交给了那次调用，判据不跟进去），
    // 其余形状（真·算出来就扔）照旧放行。
    // 穿过括号 / 逗号 / void / await 去看**真正被扔掉的那一式**：`(f(x), 0);` 里扔掉的是那个 0，
    // 可 f(x) 那一下照样把值交出去了。只穿这几层「不改变谁被调用」的包装，不下钻整棵子树——
    // 下钻会把 `t = String(ev.type);` 这种「已经落进 t 了」的也误报。
    const handed = discardedHandOff(x, isTainted);
    if (handed) return `算出来就扔，可它是一次调用（值交给了 ${calleeNameOf(handed)}()，判据不跟进去）`;
    return null;
  }
  if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)
    || ts.isPrefixUnaryExpression(p) || ts.isConditionalExpression(p)) {
    // 直接拿这个值判真假（`if (ev.type)`）＝没按名字分支，放行；
    // 但 `if (String(ev.type).startsWith('mem'))` / `if (/^m/.test(...))` 是**按名字分支**，
    // 只是算法在方法里、判据抠不出那个名字——要个交代。
    if (ts.isCallExpression(unwrap(x))) return '拿一个方法算出来的真假值分支（.startsWith / .test 这类）';
    // 包一层就换了节点种类（`!…startsWith('memory')`、`(…).indexOf('m') >= 0`、
    // `const ok = …includes('memory') ?? false; if (ok)`）——只要这条算式里带着字面量，
    // 它就是在按名字分支，判据抠不出名字，要个交代。
    if (bearsName(x)) return '拿一个真假值分支，算式里藏着事件名（字面量 / 拿事件名当键查的表，判据抠不出那个名字）';
    return null;
  }
  if (ts.isCaseClause(p) && p.expression === x) {
    // `switch (ev.type) { case 'memory': }`：汇点那边已经记过账（switch 的那个值带污点）——放行。
    // 走到这里而 switch 的值**不**带污点，说明污点长在 case 这一侧（`switch (s) { case ev.type: }`）：
    // 那是拿事件名去撞另一个值，判据抠不出名字，要个交代。
    const sw = p.parent && p.parent.parent;
    if (sw && ts.isSwitchStatement(sw) && isTainted(sw.expression)) return null;
    return 'switch 的 case 这一侧是污点（拿事件名去撞另一个值，判据抠不出名字）';
  }
  if (ts.isCallExpression(p) && p.arguments.includes(x)) {
    // 交给另一个函数：跨函数数据流本闸不跟——这是**已知盲区**，不是合规，所以要逐条登记。
    const cal = p.expression;
    const nm = ts.isIdentifier(cal) ? cal.text
      : (ts.isPropertyAccessExpression(cal) && ts.isIdentifier(cal.name) ? cal.name.text : '?');
    return `传给 ${nm}()`;
  }
  if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return '当返回值流出这个函数';
  // 下面这两支**今天不可达**，留着是为了「BREAK_TAINT 日后收窄」时不至于静静放行：
  // 下标 / 基座这两个父节点自己也是表达式，在 taintOf 的兜底那一支会被子表达式的污点带上，
  // 于是 x 就不是「极大污点表达式」，走不到这里——真要看这两条路，报出来的是父节点那一层
  // （`T[ev.type]` 报「当返回值流出这个函数」/「用法认不出」，实测如此）。变异表里这两条记的是「仍绿·不可达」。
  if (ts.isElementAccessExpression(p) && p.argumentExpression === x) return '当下标去查表';
  if (ts.isPropertyAccessExpression(p) && p.expression === x) return '当基座再取成员';
  // 拼进一个更长的串：外层那个串自己带污点（taintOf 的 `+` / 模板串两条），外层若与字面量比，
  // 外层那处才是汇点；模板串这一侧确实可达（TemplateSpan 不是表达式，x 因此算「极大」），
  // `+` 那一侧不可达（父节点带污点，x 就不是极大表达式了）——留着是同一句话的两个说法。
  if (ts.isTemplateSpan(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
    return null;
  }
  // 括号 / as / 非空断言：这三层自己也是表达式，带污点，x 因此不是极大表达式——今天不可达。
  // 留着是为了「日后 unwrap 或极大性判定改动」时不至于静静放行（同 :当下标 / 当基座 那两条）。
  if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) return null;
  // 抄进数组容器当元素 / 展开进另一个容器：与上面「抄进对象当字段」是同一件事、同一套前提
  // （记账入口兑现在场的取回；落不到账上的那一截由容器侧的规则 m 报 [m]，见 collectUnaccountedContainers）。
  // （第四轮删掉了这一行原本还并着的 `ts.isBinaryExpression(p)`——那是一条包罗万象的放行：
  //  「父节点是任意二元式就免交代」。变异表实测它零覆盖，逐个操作符核过也不可达：
  //  `|| ?? , +` 与 `&& >= in instanceof` 这些父节点自己都带污点（x 不是极大表达式），
  //  EQ 那四个在上面单独判——留着只会在日后 taintOf 改动时变成一条没人守的暗门。）
  if (ts.isArrayLiteralExpression(p)) {
    return isContainer(p) ? null : '抄进一个判据认不回来的容器（外层那个数组没被记成容器）';
  }
  // 展开：`[...x]` / `{...x}` 的外层是容器才放行；`f(...x)` 是**交出去**，与 `f(x)` 同一件事。
  // （今天 SpreadElement 自己带污点、x 因此不是极大表达式，这一支不可达——留着是日后 taintOf
  //  或极大性判定改动时的看守，同下面那两条不可达分支的成法。）
  if (ts.isSpreadElement(p)) {
    const gp = p.parent;
    if (gp && (ts.isArrayLiteralExpression(gp) || ts.isObjectLiteralExpression(gp)) && isContainer(gp)) return null;
    return `展开着交出去（${gp ? ts.SyntaxKind[gp.kind] : '?'}）`;
  }
  // ——— 兜底：**判违例** ———
  // 一个我从没见过的用法走到这里，得到的是一条 [m] 违例，不是静静放行。
  return `用法认不出（${ts.SyntaxKind[p.kind]}）`;
}

/**
 * 一份源码里**没交代的污点用法**：每一处「极大污点表达式」（自己带污点、外层不再带污点），
 * 若没进任何一个认得出的汇点、用法也不在 classifyTaintedUse 的合规清单里，就报出来给规则 m。
 *
 * 这里的**五**道 `if` 条件各自都是一处「提前放行」，逐条署名（第四轮返工写的是「四道」，
 * 漏署名的正是第四道 `isTainted(n)`——复核指出那就是「容器侧的漏必然静默」的根因，第六轮补上）：
 *   · `ts.isExpression(n)`：非表达式（语句 / 声明名 / 类型节点）不是一次「用」；
 *   · `isDeclarationName(n)`：`const type = …` 的那个 type、`{ type: x }` 的键、`a.type` 的 `.type` 那半
 *     ——它们是**在声明 / 命名**，不是在读一个值；
 *   · `accounted.has(n)`：这处已经进了一个认得出的汇点（与字面量比 / switch / includes / Object.is），
 *     账记在规则 g 那边（清单里没这个事件名就红）；
 *   · **`isTainted(n)`**（第四轮漏署名的那一道）：这一趟只管**值**污点。容器污点走 containerKeys
 *     那条独立的账，**永远不满足 isTainted**——所以「容器进去、容器出来」的链条对这一趟结构性不可见，
 *     不是漏几个形状，是整条轴看不见（复核 13 条同文件内的形状据此穿过去）。
 *     第六轮的补法不是把容器塞进这一趟（两种污点的「有交代」判法根本不同：值的每一次用都要交代，
 *     容器要的是「落在某本账上」），而是**另跑一趟** collectUnaccountedContainers；
 *   · **极大性**（`!(父节点也是带污点的表达式)`）：不是放行，是把交代责任**上移一层**——
 *     外层那个表达式自己也带污点、也会被这趟扫到，由它去交代。第三轮这里是漏的那一环：
 *     交代责任上移之后，外层被 classifyTaintedUse 的白名单接走了（复核实测 N9/N25/N33 那一族）；
 *     本轮把外层那份白名单按「算式里有没有藏着名字」收窄，责任上移才真的落得下去。
 */
function collectUnaccounted(sf, lineOf, ctx) {
  const { isTainted, isContainer, accounted } = ctx;
  const value = [];
  const container = [];
  const note = (bucket, n, why) => {
    if (why) bucket.push({ line: lineOf(n), why, expr: n.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 60) });
  };
  // 值污点那一侧的「极大」：外层也带**值**污点就上移（由外层交代）。
  const valueMasked = (n) => !!(n.parent && ts.isExpression(n.parent) && isTainted(n.parent));
  // 容器那一侧的「极大」有两处**故意不同**，各自的理由写在下面。
  const containerMasked = (n) => {
    if (handOffTargetOf(n)) return false; // 交出去那一支不算被外层接走
    const p = n.parent;
    if (!p || !ts.isExpression(p)) return false;
    // **赋值的右边也不算被外层接走**（第 9 轮补）：`= ||= ??= &&=` 进了 CONTAINER_CARRY_OPS 之后，
    // 整条赋值式自己也是个容器，照「父节点也装着就上移」会让责任上移到那条赋值式——而它多半挂在
    // ExpressionStatement 下、被「算出来就扔」放行，于是「左边那本账根本没记下」这件事再也没人说。
    // 实测：`class C { set o(v) {…} }` + `c.o = { t: ev.type }` 会整条静默（E06）。
    // **变异表记号（第 9 轮实测）**：把这一行关掉，本仓门禁 + 全部语料 + 整套用例照绿＝**零覆盖**
    // ——因为 JS 里合法的赋值左值只有名字 / 成员路径 / 解构模式三种，记账那一趟全都记得下、
    // 也都打了收据，走不到这道判。第 10 轮起它**不再是零覆盖**：收据改成「读得回来才发」之后，
    // `this[k] = 容器` / `grid[i][j] = 容器` / `({b: holder.bag} = …)` 正是走这一行落到
    // 「容器赋给一个判据接不回来的左值」（语料 F1a / F5a / F4a）。
    if (ts.isBinaryExpression(p) && isAssignTo(p.operatorToken) && p.right === n) return false;
    return isTainted(p) || isContainer(p);
  };
  const scan = (n) => {
    // ★ 收官轮：这道闸是 **holds ＝ 值污点 ∪ 容器污点**（不再是只认值污点的 `isTainted(n)`）。
    //   两种「有交代」的判法本就不同（值的每一次用都要交代，容器要的是「落在一本读得回来的账上」），
    //   所以进来之后按种类**分派**给两份清单——但入口只有这一道，容器不会因为「不满足 isTainted」
    //   而对规则 m 结构性不可见。第 6 轮的补法是**另跑一趟**扫描，第 10 轮并成同一趟同一道闸：
    //   一棵树只走一遍，也不会再出现「两趟各自漏一半」。
    if (ts.isExpression(n) && !(ts.isIdentifier(n) && isDeclarationName(n))) {
      if (isTainted(n)) {
        if (!accounted.has(n) && !valueMasked(n)) note(value, n, classifyTaintedUse(n, ctx));
      } else if (isContainer(n)) {
        if (!containerMasked(n)) note(container, n, classifyContainerUse(n, ctx));
      }
    }
    ts.forEachChild(n, scan);
  };
  scan(sf);
  // 值那一批在前、容器那一批在后：与第 6～9 轮的 `unaccounted.concat(unaccountedContainers)` 逐条同序，
  // 好让台账里已登记的条目、复核留下的对照数字都还对得上。
  return value.concat(container);
}

/** 这处 return / 这个箭头体属于哪个函数（方法 / getter / 构造器也算）。找不到返回 null。 */
function enclosingFunctionOf(n) {
  for (let p = n.parent; p; p = p.parent) {
    if (isFunctionLike(p)) return p;
  }
  return null;
}

/**
 * 「这条被扔掉的表达式里，有没有一次**把带着事件名的值交出去**的调用」——有就返回那次调用。
 * 只穿括号 / `as` / `!` / `await` / `void` / 逗号这几层「不改变谁被调用」的包装，**不下钻整棵子树**：
 * 下钻会把 `t = String(ev.type);`（已经落进 t 了）也算成交出去，那是误报。
 */
function discardedHandOff(x, isTainted) {
  const y = unwrap(x) || x;
  if (!y) return null;
  if (ts.isCallExpression(y) || ts.isNewExpression(y) || ts.isTaggedTemplateExpression(y)) {
    return isTainted(y) ? y : null;
  }
  if (ts.isAwaitExpression(y) || ts.isVoidExpression(y)) return discardedHandOff(y.expression, isTainted);
  if (ts.isBinaryExpression(y) && y.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return discardedHandOff(y.left, isTainted) || discardedHandOff(y.right, isTainted);
  }
  return null;
}

/** 被调的那个名字（报文用）：`f()` → f、`o.m()` → m、`` f`x` `` → f、其余 `?`。 */
function calleeNameOf(call) {
  // 标签模板的根在 `.tag` 上（**没有 `.expression`**）——照 `.expression` 取根会拿到 undefined。
  const cal = unwrap(ts.isTaggedTemplateExpression(call) ? call.tag : call.expression);
  if (!cal) return '?';
  if (ts.isIdentifier(cal)) return cal.text;
  if (ts.isPropertyAccessExpression(cal) && ts.isIdentifier(cal.name)) return cal.name.text;
  return '?';
}

/**
 * 「n 被当成实参交给了谁」——交出去了就返回那次调用的节点，没有就返回 null。
 * 调用 / new / **标签模板**三种写法算同一件事，但**树形不一样**：
 *   · `f(x)`：x 的父节点就是那次调用，x 在 `arguments` 里；
 *   · `` f`a${x}` ``：x 的父节点是 **TemplateSpan**，再往上是 TemplateExpression，
 *     **再往上**才是那次调用；而且那次调用的根在 `.tag` 上、没有 `.expression`、没有 `.arguments`。
 * 只按「父节点是调用且 x 在 arguments 里」判，整条标签模板路是断的（跨卡通病，第六轮自查补上：
 * 实测 `` tagSink`x${{ t: ev.type }}` `` 改之前整道闸零违例）。
 */
function handOffTargetOf(n) {
  const p = n.parent;
  if (!p) return null;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && (p.arguments || []).includes(n)) return p;
  if (ts.isTemplateSpan(p) && p.expression === n && p.parent && ts.isTemplateExpression(p.parent)
    && p.parent.parent && ts.isTaggedTemplateExpression(p.parent.parent)
    && p.parent.parent.template === p.parent) return p.parent.parent;
  return null;
}

/**
 * 「这份容器最终有没有落进某一本账」——顺着**搬运链**往上走，落到收据上就算落地。
 * 搬运链只认这几步：包一层（括号 / as / ! / await）、嵌进另一个容器、交给一次调用、`?? || , ?:` 挑一支。
 * 走到头还没有收据＝没落地（它装着的事件名，本文件之内再也认不回来）。
 */
function containerLanded(n, ctx, depth = 0) {
  if (ctx.containerAccounted.has(n)) return true;
  if (depth > 6) return false; // 搬运链太长：按「没落地」算（偏严那一侧，要个交代而不是静静放行）
  const p = n.parent;
  if (!p) return false;
  if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
    || ts.isAwaitExpression(p) || ts.isSpreadElement(p)) return containerLanded(p, ctx, depth + 1);
  if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) {
    return p.parent ? containerLanded(p.parent, ctx, depth + 1) : false;
  }
  if (ts.isArrayLiteralExpression(p) || ts.isConditionalExpression(p)) return containerLanded(p, ctx, depth + 1);
  // 搬运链的二元那一段，与 containerOf / classifyContainerUse 共用 CONTAINER_CARRY_OPS 这一份真源
  // （第 9 轮之前这里也是手抄的 `|| ?? ,` 三种——同一件事抄三份，`&&` 就是从抄漏的那一份里溜走的）。
  // **变异表记号（第 9 轮实测）**：把这一行改回手抄那三种，本仓门禁 + 全部语料 + 整套用例照绿
  // ＝这一处今天**零覆盖**（走到这里的容器多半在更早一步就拿到收据了）。改用共同真源不是因为
  // 今天量得出，是为了「三份抄件各漏一截」这件事以后不再发生——这一轮的病根就是它。
  if (ts.isBinaryExpression(p)) {
    return CONTAINER_CARRY_OPS.has(p.operatorToken.kind) ? containerLanded(p, ctx, depth + 1) : false;
  }
  const handed = handOffTargetOf(n);
  if (handed) {
    // 「交出去再拿回来」**只对保形调用成立**（isShapeKeepingCall 那份显式清单）：那一族进去什么键、
    // 出来还是什么键，所以这次调用的结果被接住＝这份容器还在账上。
    // 其余调用（构造器 / 工厂 / 任意函数）会把它嵌到别处，结果那一层的键与这份容器的键对不上——
    // 顺着它往上找收据只会找到一张**空头收据**（复核 finding 3：`new Box({t: ev.type}).bag.t` /
    // `wrap({t: ev.type}).bag.t` 据此静默）。清单之外一律算**没落地**，由 classifyContainerUse
    // 报「容器传给 X()」——认不出这次调用会怎么处置它，就要一句交代。
    if (!isShapeKeepingCall(handed)) return false;
    return containerLanded(handed, ctx, depth + 1);
  }
  return false;
}

/**
 * 「用了一个**装着事件名的容器**，但这处用法不会把里面的名字交出去」——容器侧规则 m 的合规清单。
 * 返回 null ＝ 有交代；返回字符串 ＝ 没交代（字符串是报文分类，与值污点那一侧同一套形状）。
 *
 * 与 classifyTaintedUse 的分工：值污点是「这个值本身可能就是事件名」，每一次用都要交代；
 * 容器是「里面装着事件名」，转手本身不要紧——**要紧的是它落到一个本闸再也认不回来的地方**。
 * 所以这份清单判的不是「用法认不认得出」，是「这份容器还在不在账上」。
 */
function classifyContainerUse(x, ctx) {
  // 记账入口之一真记下了**而且那本账读得回来**（收据由 landingIsReadable 把关，见那段头注）。
  if (ctx.containerAccounted.has(x)) return null;
  const p = x.parent;
  // 顶层裸表达式：今天不可能。**认不出就报**，不给「不可能」留静默出口（同 classifyTaintedUse）。
  if (!p) return '容器用法认不出（没有父节点）';
  // 嵌进另一个容器 / 外面包一层：由外层那个节点去交代（它自己也装着事件名，这一趟一样会扫到）
  // 【第 10 轮收窄】原来这里 `ts.isPropertyAssignment(p)` 不问 x 是不是那个**值**——
  // `{ [bag]: 1 }` 这种把容器当计算键的写法也从这里放行了（它其实是被 toString 成 [object Object]，
  // 不漏事件名，但「放行的理由」和这条写的不是一回事）。现在按位置判：是值才由外层交代。
  if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isShorthandPropertyAssignment(p)
    || (ts.isSpreadAssignment(p) && p.expression === x)
    || ts.isArrayLiteralExpression(p)
    || (ts.isSpreadElement(p) && p.expression === x)
    || ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)
    || ts.isAwaitExpression(p)) return null;
  // 落进一本账的几处入口：走到这里说明**没**记下来（左边既不是名字也不是成员路径），
  // 那么取回那一下就认不回来了——要个交代。
  // 下面这两条**今天不可达**（第六轮把六条报文分支各改成 throw 跑过门禁 / 三批语料 / 整套用例，
  // 一次都没抛；随后逐条自造样本复核：声明与赋值这两条无论写成解构、下标还是别的形状都会先被
  // 记账入口接住）。留着是为了「日后记账入口改动」时不至于静静放行——同 classifyTaintedUse 里
  // 「当下标去查表 / 当基座再取成员」那两条不可达分支的成法。
  if (ts.isVariableDeclaration(p) && p.initializer === x) return '容器落在一个判据接不回来的声明上';
  if (ts.isBinaryExpression(p) && isAssignTo(p.operatorToken) && p.right === x) {
    return '容器赋给一个判据接不回来的左值';
  }
  if (ts.isPropertyDeclaration(p) && p.initializer === x) return '容器落在一个判据接不回来的类字段上';
  if (ts.isParameter(p) && p.initializer === x) return '容器当形参默认值（判据不跟形参）';
  if (ts.isYieldExpression(p)) return '容器当 yield 交出这个生成器';
  if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
    // 容器当返回值流出去。这个函数进了 funcContainers 那本账（有名字的函数声明 / 赋给名字的箭头与
    // 函数表达式）→ 调它取回来那一下认得回来，放行；否则（类方法 / getter / 对象字面量里的函数 /
    // 类字段箭头 / 回调里的匿名箭头）本闸接不回来——那正是复核 13 条穿过去的形状，要个交代。
    const fn = ts.isArrowFunction(p) ? p : enclosingFunctionOf(p);
    if (fn && ctx.bookedFuncNodes.has(fn)) return null;
    return '容器当返回值流出这个函数（这个函数没进容器账）';
  }
  const handed = handOffTargetOf(x);
  if (handed) {
    // 容器当实参交给另一个函数（含标签模板那种写法）。STORE_METHODS + 裸标识符接收者那一支
    // 在 walk 里已经打过收据，走不到这里。其余看两件事：
    //   ① 这次调用**保不保形**（isShapeKeepingCall）——不保形就别顺着它往上找收据，
    //      结果那一层的键与这份容器的键对不上，找到的只会是一张空头收据（复核 finding 3）；
    //   ② 保形的话再看这次调用的结果落没落地：落地了由那一侧交代，没落地＝容器真交出去了。
    if (isShapeKeepingCall(handed) && containerLanded(handed, ctx)) return null;
    const nm = calleeNameOf(handed);
    // 「存进去」的动词却走到这里 ＝ 接收者不是裸名字（`holder.arr.push(…)` / `this.arr.push(…)`），
    // 那本账记不下这条路径（为什么不按路径记：见 STORE_METHODS 那块的实测记号），要个交代。
    if (STORE_METHODS.has(nm)) return `容器存进一个判据接不回来的接收者（${nm}()）`;
    return ts.isTaggedTemplateExpression(handed) ? `容器传给 ${nm}()（标签模板）` : `容器传给 ${nm}()`;
  }
  // 下面这些用法不会把里面的事件名交出去（与值污点那一侧同一套道理）：
  if (ts.isExpressionStatement(p)) return null;                                     // 算出来就扔
  // 拿容器**判真假**：`if (bag)` / `while (bag)` / `!bag` / `bag ? a : b`——
  // 判的是「有没有这个对象」，与它里面装着什么名字无关，这是看得清的，不是没看出来。
  // **按位置判**（第 11 轮收窄，成法抄第 10 轮的 PropertyAssignment 那条）：只有 x 站在
  // **条件**那一格才算判真假。三元的两条**分支**上 x 是被搬运的那一份，今天由 containerOf
  // 的 ConditionalExpression 那一支认下（结果那一层真装着 → x 不是极大容器，压根走不到这里）；
  // 日后 containerOf 若收窄，这一格会落到兜底当场红，而不是像第 9 轮的 `&&` 那样从缝里溜走。
  if ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === x) return null;
  if (ts.isPrefixUnaryExpression(p)) return null;
  if (ts.isConditionalExpression(p) && p.condition === x) return null;
  // 父节点是二元式：**只有真搬运的那几种**才由「结果那一层」去交代（CONTAINER_CARRY_OPS 是唯一真源）。
  // 第 9 轮之前这里对**任何**二元式一律 return null，注释写着「结果那一层自己也装着，由它交代」，
  // 而 containerOf 当时只把 `|| ?? ,` 当搬运——`&&` 与复合赋值恰好落在两者的缝里：这边放行了，
  // 那边根本不装着，没有「它」来交代（复核 X01 实测：`cond && { t: ev.type }` 整道闸零违例，
  // 换成 `||` 当场点名）。现在搬运那几种已由 containerOf 认下（结果那一层真装着，上移落得下去），
  // 剩下的（比较 / 算术 / instanceof / in / 位运算）结果不装着容器，按本文件的纪律要一句交代。
  // **变异表记号（第 9 轮实测）**：把这三行整个退回「一律 return null」，本仓门禁 + 全部语料 + 整套用例
  // 照绿＝这条兜底今天**零覆盖**。原因是两张表合起来已经把 JS 的二元运算符**穷举**了，落不到第三支。
  // 留着不是因为量得出，是因为它是这一族的看守：日后 JS 添一个新运算符（管道之类），它两张表都不在，
  // 会落到这里当场红，而不是像 `&&` 那样悄悄从缝里溜走整整三轮。
  // 别因为「单关不红」就删——与 classifyTaintedUse 里那两条不可达分支同一类记号。
  if (ts.isBinaryExpression(p)) {
    if (CONTAINER_CARRY_OPS.has(p.operatorToken.kind)) return null;   // 结果那一层真装着，由它交代
    if (CONTAINER_DROP_OPS.has(p.operatorToken.kind)) return null;    // 结果是新造的原始值，事件名没被带出去
    return `容器用法认不出（二元运算 ${ts.tokenToString(p.operatorToken.kind) || ts.SyntaxKind[p.operatorToken.kind]}）`;
  }
  // 从容器身上取成员：取到它装着的那个键时是值污点，由规则 m 值那一侧接着。
  // **按位置判**（第 10 轮收窄）：x 得是**基座**。下标那一侧是另一件事，见下一条。
  if ((ts.isPropertyAccessExpression(p) && p.expression === x)
    || (ts.isElementAccessExpression(p) && p.expression === x)) return null;
  // 容器**当下标**（`o[bag]` / `o[bag] = v` / `o?.[bag]`）。
  // 【第 11 轮翻过来】这里到第 10 轮为止写的理由是「拼成 [object Object]，事件名没出来」——
  // **那句话只对对象容器成立**，和第 10 轮刚在 TemplateSpan 那条改掉的是同一句假话：
  // 数组容器的 toString 会把元素拼出来，`const a = [ev.type]; o[a]` 在运行期就是 `o['memory']`
  // ——一次**按事件名查表分派**，与值污点那一侧当场报 [m] 的 `HANDLERS[String(ev.type)]?.()` 是同一件事。
  // 而容器一旦落在名字上（`const a = …; o[a]`），判据**分不清**它是数组还是对象，
  // 所以这里不做「是数组才报」的分档，一律要一句交代（值污点那一侧的对应分支写的正是「当下标去查表」）。
  // 自造样本实测（第 11 轮开工那版全绿）：`o[[ev.type] as unknown as string]`、
  // `const a = [ev.type]; o[a as …]`、`o[a] = 1`、`o?.[a]`、`as const` 版 —— 五条一条不红。
  // 本仓代价实测：全仓 apps/backend/src 新增 [m] 0 处（本仓没有把容器当下标的写法）。
  if (ts.isElementAccessExpression(p) && p.argumentExpression === x) {
    return '容器当下标去查表（数组容器 toString 出来就是事件名，判据分不清它是哪种容器）';
  }
  // 拿整个容器去 switch / 当 case 那一侧：`switch` 与 `case` 用的是**严格相等**，
  // 对象（含数组）与字符串恒不等，这一下不可能按事件名分成任何一支——这是「看得清」不是「没看出来」。
  // 对照：松散相等 `==` 会先 toString，那一支不在这里，由汇点那一趟当场抠出事件名（语料 C13 实测 RED-hit）。
  if (ts.isCaseClause(p) || ts.isSwitchStatement(p)) return null;
  // 拼进模板串：**外层那个模板串自己就带值污点**（taintOf 的模板串那一支第 10 轮已改成 holds——
  // 数组容器的 toString 会把元素拼出来，复核 finding 4 的 `` `${[ev.type]}` `` 实测），
  // 由外层那一层去交代。第 10 轮之前这里写的理由是「拼进串里的是 [object Object]」——**那句是假的**，
  // 对数组容器不成立，而当时 taintOf 也没跟，于是整条静默。
  if (ts.isTemplateSpan(p)) return null;
  // ——— 兜底：**判违例** ———（与值污点那一侧同一条纪律：没见过的形状默认要个交代）
  return `容器用法认不出（${ts.SyntaxKind[p.kind]}）`;
}

/** 只要事件消费那一半（反例语料自检与外部调用用这个）。 */
export function findEventUses(text, rel = 'x.ts') {
  return analyzeEventUses(text, rel).uses;
}

/**
 * 这份源码在顶层**定义**（不是 import 进来、也不是起个别名转手）的符号——规则 j 用它认
 * 「这份文件就是这条能力的真源」。
 *
 * 只认 FunctionDeclaration / ClassDeclaration。返工前这里连 `export const X = ...` 也算，
 * 于是一行别名就能伪造真源：新建 `jobs/probe-helper.ts` 写
 *   `import { persistDeliveryCalibers as real } from '../chat/delivery.js';`
 *   `export const persistDeliveryCalibers = real;`
 * 再补一条 helperFiles + 把基线 13 抬到 14 —— 复核端到端实测 exit 0，而台账仍写着「job 面刻意缺席」。
 * 现在这份文件里必须真有 `function persistDeliveryCalibers(` / `class …`，别名赋值不算。
 *
 * 已知认不出：真源写成 `export const f = () => {}`（箭头函数常量）时也判不成真源——
 * 这是**偏严**的一侧（会误红、不会误绿），修法是把真源改成函数声明，或按规则 j 的报文改清单。
 */
function topLevelDefinedSymbols(sf) {
  const names = new Set();
  for (const st of sf.statements) {
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) names.add(st.name.text);
  }
  return names;
}

/**
 * 注释与字符串字面量的字符区间——规则 a 用它排掉「只剩一行注释提到锚」的假在场。
 *
 * 走 AST 的整棵 token 树，不走裸 ts.createScanner：裸扫描器没有解析上下文，遇到带 ${} 插值的
 * 模板串会把两个反引号之间整段（含中间的真代码）当成一个 NoSubstitutionTemplateLiteral——
 * 实测 apps/backend/src/chat/delivery.ts 被吞掉 6481 个字符，:467 的真调用被判成「在字符串里」，
 * 规则 a 于是对全部 8 条非事件能力误报。
 */
function trivialRanges(text, sf) {
  const comments = [];
  const strings = [];
  const seen = new Set();
  const addComments = (pos) => {
    for (const fn of [ts.getLeadingCommentRanges, ts.getTrailingCommentRanges]) {
      for (const r of fn(text, pos) || []) {
        const k = `${r.pos}-${r.end}`;
        if (seen.has(k)) continue;
        seen.add(k);
        comments.push([r.pos, r.end]);
      }
    }
  };
  const STR = new Set([
    ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail,
    ts.SyntaxKind.RegularExpressionLiteral,
  ]);
  const walk = (n) => {
    const kids = n.getChildren(sf);
    if (!kids.length) { // 叶子＝真 token
      addComments(n.getFullStart());
      addComments(n.getEnd());
      if (STR.has(n.kind)) strings.push([n.getStart(sf), n.getEnd()]);
      return;
    }
    for (const k of kids) walk(k);
  };
  walk(sf);
  return { comments, strings };
}

const inside = (ranges, s, e) => ranges.some(([a, b]) => s >= a && e <= b);

// ——————————————————————————————————————————————————————————————

/** 读清单。读不到 / 不是合法 JSON / 形状不对一律抛——清单坏了绝不当「没有违例」。 */
export function loadThreeFaceManifest(root = SELF_ROOT) {
  const raw = readTextFile(root, MANIFEST_REL);
  if (raw === null) throw new Error(`清单不在：${MANIFEST_REL}——这道闸没有「清单不存在就跳过」的后门，缺了就是红。`);
  let m;
  try {
    m = JSON.parse(raw);
  } catch (e) {
    throw new Error(`清单不是合法 JSON：${MANIFEST_REL}（${e.message}）——中文 JSON 必须 UTF-8 无 BOM，JSON.parse 遇 BOM 直接抛。`);
  }
  if (!m || typeof m !== 'object') throw new Error(`清单顶层不是对象：${MANIFEST_REL}`);
  if (!m.faces || typeof m.faces !== 'object') throw new Error('清单缺 faces（面 → 目录前缀）');
  if (!Array.isArray(m.capabilities)) throw new Error('清单缺 capabilities 数组');
  if (typeof m.eventShape !== 'string' || !m.eventShape) throw new Error('清单缺 eventShape（旧行级正则，与 AST 取并集）');
  return m;
}

/** 基线（棘轮）。不在盘上返回 null，由调用处如实处理。 */
export function loadThreeFaceBaseline(root = SELF_ROOT) {
  const raw = readTextFile(root, BASELINE_REL);
  if (raw === null) return null;
  return JSON.parse(raw);
}

const asArray = (v) => (Array.isArray(v) ? v : []);
const key2 = (a, b) => `${a} ${b}`;

/** 逐文件的派生数据按「文件内容」缓存：夹具是源码树的整份拷贝，多次跑同一批内容时不重复解析。 */
const derivedCache = new Map();
function derive(text) {
  let d = derivedCache.get(text);
  if (d) return d;
  // 三项分析只读同一棵语法树。缓存里只放派生结果，处理完这份文本即可释放语法树。
  const sf = parseSource(text);
  const a = analyzeSource(text, sf);
  d = {
    astHits: a.uses,
    typeofChecks: a.typeofChecks,
    unaccounted: a.unaccounted,
    declared: topLevelDefinedSymbols(sf),
    trivia: trivialRanges(text, sf),
    lines: text.split(/\r?\n/),
    anchorLines: new Map(),
  };
  // 行首偏移必须按**原文**数：本仓 .ts 里 LF 与 CRLF 混着用（apps/backend/src/media/routes.ts 是 CRLF），
  // 按 split 后的行长累加会逐行漂一个字节，注释 / 字符串区间的判断随之整体错位。
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r') { if (text[i + 1] === '\n') i += 1; starts.push(i + 1); }
    else if (ch === '\n') starts.push(i + 1);
  }
  d.lineStarts = starts;
  if (derivedCache.size > 4000) derivedCache.clear();
  derivedCache.set(text, d);
  return d;
}

// 只复用同一份文本和同一条正则的逐行命中。路径归属、豁免及各面规则每轮按本次清单重判。
// 缓存跟随 derive(text) 一起释放。清单频繁换锚时，也限制每份文本暂存的正则数量。
const MAX_ANCHORS_PER_TEXT = 128;
function matchAnchor(src) {
  const re = new RegExp(src, 'g');
  const key = re.flags + ':' + re.source;
  return (d) => {
    const cached = d.anchorLines.get(key);
    if (cached) return cached;
    const hits = [];
    for (let i = 0; i < d.lines.length; i++) {
      re.lastIndex = 0;
      let mm; let anyCode = false; let any = false;
      while ((mm = re.exec(d.lines[i])) !== null) {
        any = true;
        const s = d.lineStarts[i] + mm.index;
        const e = s + mm[0].length;
        if (!inside(d.trivia.comments, s, e) && !inside(d.trivia.strings, s, e)) anyCode = true;
        if (mm.index === re.lastIndex) re.lastIndex += 1;
      }
      if (any) hits.push([i + 1, anyCode]);
    }
    if (d.anchorLines.size >= MAX_ANCHORS_PER_TEXT) d.anchorLines.clear();
    d.anchorLines.set(key, hits);
    return hits;
  };
}

/**
 * 跑一遍。返回 { violations, skipped, stats, explain, from }。
 *
 * violations 里每条都带规则字母（[a] [b] …），报文点名 文件:行——照 single-source-gate 的成法：
 * 「这条闸红了」得能直接看出是哪条规则、在哪份文件的哪一行、该怎么改。
 */
export function checkThreeFaces(root = SELF_ROOT) {
  const violations = [];
  const skipped = [];
  const V = (rule, msg) => violations.push(`[${rule}] ${msg}`);

  let m;
  try {
    m = loadThreeFaceManifest(root);
  } catch (e) {
    V('清单', e.message);
    return { violations, skipped, stats: { caps: 0, todos: 0, decided: 0, events: 0, hits: 0, faces: 0, files: 0 }, explain: { todos: [], decided: [] }, from: 'none' };
  }

  const faceNames = Object.keys(m.faces);
  const prefixOf = (f) => (typeof m.faces[f] === 'string' ? m.faces[f] : m.faces[f] && m.faces[f].prefix);

  // ——— 文件宇宙：git 认识的源码里 apps/backend/src 那一截（清单唯一真源是 repo-files.mjs）———
  const { files: allFiles, from } = listSourceFiles(root);
  const srcFiles = allFiles.filter((rel) => rel.startsWith(SCAN_ROOT)).sort();
  const texts = new Map();
  const info = new Map();
  for (const rel of srcFiles) {
    const t = readTextFile(root, rel);
    if (t === null) continue;
    texts.set(rel, t);
    info.set(rel, derive(t));
  }
  const linesOf = (rel) => (info.get(rel) ? info.get(rel).lines : []);

  // ——— e：面必须落在真实存在的目录上，且互不吞并 ———
  if (!texts.size) {
    V('e', `扫描根 ${SCAN_ROOT} 一份文本文件都没解析出来（清单来自 ${from === 'git' ? 'git' : '盘上递归'}）——范围漂了，这时报「没有违例」是假绿。`);
  }
  const faceFiles = {};
  for (const f of faceNames) {
    const p = prefixOf(f);
    if (typeof p !== 'string' || !p.startsWith(SCAN_ROOT) || !p.endsWith('/')) {
      V('e', `面「${f}」的前缀不合法：${JSON.stringify(p)}——必须是 ${SCAN_ROOT} 下、以 / 结尾的目录前缀。`);
      faceFiles[f] = [];
      continue;
    }
    faceFiles[f] = [...texts.keys()].filter((rel) => rel.startsWith(p));
    if (!faceFiles[f].length) {
      V('e', `面「${f}」的前缀 ${p} 解析到 0 份文件——目录搬走了或前缀写错了，门禁会在这一面空转。`);
    }
  }
  for (const a of faceNames) {
    for (const b of faceNames) {
      if (a === b) continue;
      const pa = prefixOf(a); const pb = prefixOf(b);
      if (typeof pa === 'string' && typeof pb === 'string' && pa.startsWith(pb)) {
        V('e', `面「${a}」的前缀 ${pa} 落在面「${b}」的前缀 ${pb} 之内——一份文件归属两面，归属判定就不作数了。`);
      }
    }
  }
  const faceOf = (rel) => faceNames.find((f) => { const p = prefixOf(f); return typeof p === 'string' && rel.startsWith(p); }) || null;

  // ——— g0：两套发现判据各自的自检（判据被改坏时当场红，不靠「恰好还命中着」间接证明）———
  let shapeSrc = m.eventShape;
  let shapeOk = true;
  try {
    new RegExp(shapeSrc, 'g'); // eslint-disable-line no-new
  } catch (e) {
    V('g', `旧行级正则不是合法正则：${e.message}`);
    shapeOk = false;
  }
  const nameOfMatch = (mm) => (mm && mm[1] !== undefined ? mm[1] : null);
  if (shapeOk) {
    for (const c of asArray(m.eventShapeCanaries)) {
      const re = new RegExp(shapeSrc, 'g');
      const hit = re.exec(String(c && c.line));
      if (!hit || nameOfMatch(hit) !== (c && c.name)) {
        V('g', `旧行级正则连自己的样例都对不上：${JSON.stringify(c && c.line)} 期望抠出「${c && c.name}」——判据被改坏了，这时报「没有违例」是假绿。`);
      }
    }
    for (const s of asArray(m.eventShapeAntiCanaries)) {
      const re = new RegExp(shapeSrc, 'g');
      if (re.test(String(s))) {
        V('g', `旧行级正则把不该算的也算进来了：${JSON.stringify(s)}——判据过宽会逼出一堆没有意义的假表态。`);
      }
    }
    if (!asArray(m.eventShapeCanaries).length || !asArray(m.eventShapeAntiCanaries).length) {
      V('g', '旧行级正则缺 canary / antiCanary 自检样例——没有自检的形状被改坏时不会红。');
    }
  }

  // AST 判据的自检：整份反例语料逐条跑（语料就落在台账里，改判据必须同时对得上它）
  const canaries = asArray(m.eventDetectionCanaries);
  const canaryIds = new Set(canaries.map((c) => c && c.id).filter((x) => typeof x === 'string'));
  const missingCanaries = REQUIRED_CANARY_IDS.filter((id) => !canaryIds.has(id));
  if (missingCanaries.length) {
    V('g', `AST 判据的反例语料缺了这几条必备样本：${missingCanaries.join('、')}。`
      + ' 语料是这条判据唯一的分辨力来源，每一条都是实测能绕过旧行级正则的真写法；'
      + '必备 id 写死在 scripts/three-face.mjs 的 REQUIRED_CANARY_IDS 里，删一条、改名一条、'
      + '或把整份语料换成同款最弱写法，都会在这里当场红（这三条路复核都实测走通过）。');
  }
  for (const c of canaries) {
    const want = asArray(c && c.names).slice().sort();
    if (!c || typeof c.code !== 'string' || !c.code || !want.length || typeof c.id !== 'string' || !c.id) {
      V('g', `eventDetectionCanaries 里有一条不完整（要 id / code / names）：${JSON.stringify(c && c.id)}`);
      continue;
    }
    let got;
    try { got = [...new Set(findEventUses(c.code, 'canary.ts').map((h) => h.name))].sort(); }
    catch (e) { V('g', `反例语料「${c.id}」把 AST 判据跑崩了：${e.message}`); continue; }
    const missing = want.filter((n) => !got.includes(n));
    if (missing.length) {
      V('g', `AST 判据认不出反例语料「${c.id}」里的事件名 ${missing.join('、')}（实际抠出 ${got.join('、') || '空'}）。`
        + ' 这条语料是实测过能绕过旧正则的真写法——判据退回去了。');
    }
  }
  for (const s of asArray(m.eventDetectionAntiCanaries)) {
    let got = [];
    try { got = findEventUses(String(s && s.code !== undefined ? s.code : s), 'anti.ts'); }
    catch (e) { V('g', `AST 反例把判据跑崩了：${e.message}`); continue; }
    if (got.length) {
      V('g', `AST 判据把不该算的也算进来了：${JSON.stringify(String(s && s.code !== undefined ? s.code : s)).slice(0, 120)}`
        + ` → 抠出 ${got.map((h) => h.name).join('、')}。判据过宽会逼出一堆没有意义的假表态。`);
    }
  }
  if (!asArray(m.eventDetectionAntiCanaries).length) {
    V('g', 'AST 判据缺 antiCanary——没有反例，判据被放宽成「任何字符串比较都算」时不会红。');
  }

  // ——— 发现扫描：AST 与旧正则取并集，逐行取出 (文件, 行, 事件名, 是否真代码) ———
  //
  // `code` 这一列是返工补的：旧行级正则的命中**不分注释 / 字符串**，而事件类能力（占 45 条里的 37 条、
  // 112 个「(能力,面) 在场对」里的 81 个）的在场判定当时无条件吃这份命中——于是把
  // channels/engine-chat.ts 里唯一那处 `else if (ev.type === 'status' && ev.text)` 原地改写成注释、
  // 台账一个字不改，整道闸照样 exit 0（复核端到端实测）。AST 命中恒 code=true（AST 根本看不见注释）；
  // 正则命中要求整段匹配既不落在注释里、也不落在整段字符串字面量里。
  const hits = []; // { rel, line, name, face, via, code }
  const astKeys = new Map(); // rel -> Set('line name')
  const reKeysCode = new Map(); // rel -> Set('line name')（旧正则里落在真代码上的那部分）
  for (const rel of texts.keys()) {
    const d = info.get(rel);
    const seen = new Set();
    const aset = new Set();
    for (const h of d.astHits) {
      const k = `${h.line} ${h.name}`;
      aset.add(k);
      if (seen.has(k)) continue;
      seen.add(k);
      hits.push({ rel, line: h.line, name: h.name, face: faceOf(rel), via: h.via, code: true });
    }
    astKeys.set(rel, aset);
    const typeofKeys = new Set(d.typeofChecks.map((t) => `${t.line} ${t.name}`));
    const rset = new Set();
    if (shapeOk) {
      // 正则**编译一次**、每行只重置 lastIndex：从前是每份文件每行都 new 一个，
      // 45 条能力 × 250 份文件 × 几百行＝百万次编译，夹具化的单测一趟因此从秒级涨到分钟级。
      const re = new RegExp(shapeSrc, 'g');
      for (let i = 0; i < d.lines.length; i++) {
        re.lastIndex = 0;
        let mm;
        // 同一行同一个名字可能匹到多处（一处在注释里、一处在代码里）——按 (行, 名字) 归并，
        // code 取或：只要有一处落在真代码上，这条命中就算真代码。
        const perKey = new Map();
        while ((mm = re.exec(d.lines[i])) !== null) {
          const name = nameOfMatch(mm);
          const s = d.lineStarts[i] + mm.index;
          const e = s + mm[0].length;
          if (mm.index === re.lastIndex) re.lastIndex += 1; // 零宽匹配防死循环
          if (name === null) continue;
          const isCode = !inside(d.trivia.comments, s, e) && !inside(d.trivia.strings, s, e);
          perKey.set(name, (perKey.get(name) || false) || isCode);
        }
        for (const [name, isCode] of perKey) {
          const k = `${i + 1} ${name}`;
          // `typeof ev.type === 'string'`：旧行级正则会把它当成一条名叫「string」的事件（它只看字面），
          // AST 认得出那是取值类型判断、不是事件消费。这里按 AST 的账减掉——不然面内文件写一句
          // typeof 守卫就会被规则 g 逼着登记一条根本不存在的事件（规则 k 早就把它当已知差异减掉了，
          // 发现闸这边漏减是同一处口径的两个说法）。
          if (typeofKeys.has(k)) continue;
          if (isCode) rset.add(k);
          if (seen.has(k)) continue;
          seen.add(k);
          hits.push({ rel, line: i + 1, name, face: faceOf(rel), via: 'regex', code: isCode });
        }
      }
    }
    reKeysCode.set(rel, rset);
  }

  // ——— k：旧正则在真代码上看得见的，AST 必须也看得见（AST 判据的回退自检）———
  // 已知且唯一的合法差异是 typeof 取值类型判断（见 analyzeEventUses 的说明），逐条减掉再比。
  for (const rel of texts.keys()) {
    const a = astKeys.get(rel) || new Set();
    const r = reKeysCode.get(rel) || new Set();
    for (const t of info.get(rel).typeofChecks) a.add(`${t.line} ${t.name}`);
    const onlyRegex = [...r].filter((k) => !a.has(k));
    if (onlyRegex.length) {
      V('k', `${rel}：旧行级正则在真代码上看到 ${onlyRegex.map((k) => `${k.split(' ')[0]} 行的「${k.split(' ').slice(1).join(' ')}」`).slice(0, 5).join('、')}，`
        + 'AST 判据却没看到。AST 是主判据，它看漏了就是整张清单的射程缩了——先修 findEventUses()。');
    }
  }

  // ——— 登记表（默认拒绝的六张准许清单；一条只登记一个 (文件, 名字) 对）———
  const regPairs = (list, label, seen) => {
    const set = new Set();
    asArray(list).forEach((e, i) => {
      const where = `${label}[${i}]`;
      if (!e || typeof e.file !== 'string' || !e.file) { V('d', `${where} 缺 file 字段。`); return; }
      if (typeof e.name !== 'string' || !e.name) { V('d', `${where}（${e.file}）缺 name 字段——一条只许登记一个 (文件, 名字) 对，不许通配。`); return; }
      if (/[*?]/.test(e.file) || /[*?]/.test(e.name)) { V('d', `${where}（${e.file} / ${e.name}）带通配符——一条只许登记一个 (文件, 名字) 对。`); return; }
      if (typeof e.reason !== 'string' || !e.reason.trim()) { V('d', `${where}（${e.file} / ${e.name}）缺非空 reason——登记必须写清为什么，不写＝不登记。`); return; }
      const k = key2(e.file, e.name);
      if (seen.has(k)) { V('d', `${where}（${e.file} / ${e.name}）重复登记——同一个 (文件, 名字) 对只许出现一次。`); return; }
      seen.add(k);
      set.add(k);
    });
    return set;
  };
  const seenPairs = new Set();
  const notEngineEvent = regPairs(m.notEngineEvent, 'notEngineEvent', seenPairs);
  const eventsIgnored = regPairs(m.eventsIgnored, 'eventsIgnored', seenPairs);

  const unclaimed = new Set();
  asArray(m.unclaimedFaces).forEach((e, i) => {
    const where = `unclaimedFaces[${i}]`;
    if (!e || typeof e.file !== 'string' || !e.file) { V('d', `${where} 缺 file 字段。`); return; }
    if (/[*?]/.test(e.file)) { V('d', `${where}（${e.file}）带通配符——一条只许登记一份文件。`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) { V('d', `${where}（${e.file}）缺非空 reason。`); return; }
    if (unclaimed.has(e.file)) { V('d', `${where}（${e.file}）重复登记。`); return; }
    if (faceOf(e.file)) {
      V('d', `${where}（${e.file}）落在面「${faceOf(e.file)}」的目录前缀下——unclaimedFaces 是给「不属于任何一面的文件」用的，`
        + '拿它去豁免面内文件，等于把那一面整份摘出清单。');
      return;
    }
    unclaimed.add(e.file);
  });

  const helper = new Map(); // id -> Set(file)
  asArray(m.helperFiles).forEach((e, i) => {
    const where = `helperFiles[${i}]`;
    if (!e || typeof e.id !== 'string' || !e.id) { V('d', `${where} 缺 id 字段。`); return; }
    if (typeof e.file !== 'string' || !e.file) { V('d', `${where}（${e.id}）缺 file 字段。`); return; }
    if (/[*?]/.test(e.file)) { V('d', `${where}（${e.id} / ${e.file}）带通配符——一条只许登记一个 (能力, 文件) 对。`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) { V('d', `${where}（${e.id} / ${e.file}）缺非空 reason。`); return; }
    if (!helper.has(e.id)) helper.set(e.id, new Set());
    if (helper.get(e.id).has(e.file)) { V('d', `${where}（${e.id} / ${e.file}）重复登记。`); return; }
    helper.get(e.id).add(e.file);
  });
  const helperHas = (id, file) => helper.has(id) && helper.get(id).has(file);

  // sourceOfTruth：规则 j 的例外要**显式登记**，与 helperFiles 分开、单独进棘轮。
  // 从前那个例外是隐式的（「文件里顶层声明过一个能被锚匹上的名字」就放行），一行别名就能伪造。
  const sot = new Map(); // id -> Set(file)
  asArray(m.sourceOfTruth).forEach((e, i) => {
    const where = `sourceOfTruth[${i}]`;
    if (!e || typeof e.id !== 'string' || !e.id) { V('d', `${where} 缺 id 字段。`); return; }
    if (typeof e.file !== 'string' || !e.file) { V('d', `${where}（${e.id}）缺 file 字段。`); return; }
    if (/[*?]/.test(e.file)) { V('d', `${where}（${e.id} / ${e.file}）带通配符——一条只许登记一个 (能力, 文件) 对。`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) { V('d', `${where}（${e.id} / ${e.file}）缺非空 reason。`); return; }
    if (!sot.has(e.id)) sot.set(e.id, new Set());
    if (sot.get(e.id).has(e.file)) { V('d', `${where}（${e.id} / ${e.file}）重复登记——同一个 (能力, 文件) 对只许出现一次，`
      + '否则把同一条例外抄 N 遍就能把 registries.sourceOfTruth 的棘轮上限灌大 N 条，下次真加例外时不必再改基线。'); return; }
    sot.get(e.id).add(e.file);
  });
  const sotHas = (id, file) => sot.has(id) && sot.get(id).has(file);

  // typeUseWaivers：规则 m 的例外表。一条 = 一处「读了 .type、但判据认不出这处用法」的登记。
  // 它记的全是**判据的已知盲区在本仓的实例**（今天 7 条全是「污点被当实参交给另一个函数」），
  // 不是「合规写法」——合规写法是写死在 classifyTaintedUse 里那份结构清单，不占这张表。
  //
  // ——— 2026-09-08 第六轮返工：一条登记只准**一处**，多出来的当场红 ———
  // 这张表的键是 (文件, via, expr)，**没有行号**（行号会随无关改动漂，钉行号会天天误报）。
  // 代价是同一份文件里两处写法逐字相同的用法会被同一条登记一起盖住——本轮实测撞上了三对
  // （chat/image-routes.ts:54 与 :171 的两条、studio/routes.ts:1085 与 :1101），
  // 于是「再抄一遍就能白拿一次放行」：往 image-routes.ts 里再贴一份一模一样的
  // `JSON.stringify({ type: img.type, … })`，旧版闸照绿（本轮实测走通过）。
  // 修法是给登记加一个 **count**（默认 1）：这处写法在这份文件里出现几次就写几次，多出来的一处红。
  // count 只许写成正整数，且**必须与实际处数正好相等**（多写也红）——不然「写个 99」就成了整份文件豁免。
  const waivers = new Map(); // file -> Map(JSON 序的 [via, expr] -> 准许处数)
  const waiverKey = (via, expr) => JSON.stringify([via, expr]); // 两段都可能带空格，别拿分隔符拼
  asArray(m.typeUseWaivers).forEach((e, i) => {
    const where = `typeUseWaivers[${i}]`;
    if (!e || typeof e.file !== 'string' || !e.file) { V('d', `${where} 缺 file 字段。`); return; }
    if (typeof e.via !== 'string' || !e.via) { V('d', `${where}（${e.file}）缺 via 字段（判据给这处用法的分类，报文里逐字给了）。`); return; }
    if (typeof e.expr !== 'string' || !e.expr) { V('d', `${where}（${e.file}）缺 expr 字段（那处表达式的原文）——一条只许登记一处用法，不许整份文件豁免。`); return; }
    if (/[*?]/.test(e.file)) { V('d', `${where}（${e.file}）带通配符——一条只许登记一份文件里的一处用法。`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) { V('d', `${where}（${e.file} / ${e.expr}）缺非空 reason——登记必须写清这处为什么不是一次事件消费。`); return; }
    if (e.count !== undefined && !(Number.isInteger(e.count) && e.count >= 1)) {
      V('d', `${where}（${e.file} / ${e.expr}）的 count 不是 ≥1 的整数——count 是「这份文件里逐字相同的这处写法有几处」，不写等于 1。`); return;
    }
    if (!waivers.has(e.file)) waivers.set(e.file, new Map());
    const k = waiverKey(e.via, e.expr);
    if (waivers.get(e.file).has(k)) { V('d', `${where}（${e.file} / ${e.expr}）重复登记——同一处用法只许出现一次，否则抄 N 遍就能把棘轮上限灌大 N 条。`); return; }
    waivers.get(e.file).set(k, e.count === undefined ? 1 : e.count);
  });

  // nameCollisions：notEngineEvent 里那个名字**同时**是某条 capability 认领的事件名时的显式例外。
  // 默认拒绝：撞名一律违例（规则 l）；要放行必须在这里逐条写明撞的是哪条能力、为什么两者只是同名。
  const collisions = new Set(); // 'file name id'
  asArray(m.nameCollisions).forEach((e, i) => {
    const where = `nameCollisions[${i}]`;
    if (!e || typeof e.file !== 'string' || !e.file) { V('d', `${where} 缺 file 字段。`); return; }
    if (typeof e.name !== 'string' || !e.name) { V('d', `${where}（${e.file}）缺 name 字段。`); return; }
    if (typeof e.id !== 'string' || !e.id) { V('d', `${where}（${e.file} / ${e.name}）缺 id 字段——必须点名撞的是哪条能力。`); return; }
    if (/[*?]/.test(e.file) || /[*?]/.test(e.name)) { V('d', `${where}（${e.file} / ${e.name}）带通配符。`); return; }
    if (typeof e.reason !== 'string' || !e.reason.trim()) { V('d', `${where}（${e.file} / ${e.name}）缺非空 reason。`); return; }
    const k = `${e.file} ${e.name} ${e.id}`;
    if (collisions.has(k)) { V('d', `${where}（${e.file} / ${e.name}）重复登记。`); return; }
    collisions.add(k);
  });

  // ——— capability 逐条校验 ———
  const caps = asArray(m.capabilities);
  const ids = new Set();
  const capById = new Map();
  const capByEvent = new Map();
  const todos = [];
  const decided = [];
  const anchorHitsById = new Map(); // id -> Map(rel -> line[])（并集：AST + 锚正则）

  for (const cap of caps) {
    const id = cap && cap.id;
    if (typeof id !== 'string' || !id) { V('d', '有一条 capability 缺 id。'); continue; }
    if (ids.has(id)) { V('d', `capability id 重复：${id}`); continue; }
    ids.add(id);
    capById.set(id, cap);
    if (typeof cap.why !== 'string' || !cap.why.trim()) V('d', `${id} 缺非空 why（这条能力为什么要三面一致，一句人话）。`);
    if (typeof cap.event === 'string' && cap.event) {
      if (capByEvent.has(cap.event)) V('d', `事件「${cap.event}」被两条 capability 认领（${capByEvent.get(cap.event)} / ${id}）。`);
      else capByEvent.set(cap.event, id);
    }

    // c：每一面都必须表态（并集＝全集、交集为空）
    const present = asArray(cap.presentIn);
    const absentGroups = asArray(cap.absentIn);
    const absentFaces = [];
    for (const g of absentGroups) {
      for (const f of asArray(g && g.faces)) absentFaces.push(f);
    }
    for (const f of [...present, ...absentFaces]) {
      if (!faceNames.includes(f)) V('c', `${id} 提到了不存在的面「${f}」。`);
    }
    const dup = present.filter((f) => absentFaces.includes(f));
    if (dup.length) V('c', `${id} 的面既在 presentIn 又在 absentIn：${dup.join('、')}——同一面不许两头下注。`);
    const stated = new Set([...present, ...absentFaces]);
    const missing = faceNames.filter((f) => !stated.has(f));
    if (missing.length) {
      V('c', `${id} 对这几面什么都没说：${missing.join('、')}——presentIn ∪ absentIn 必须正好等于面的全集。`
        + '「不写」比「写缺席」更隐蔽：闸会照绿，而那一面的行为没人看着。');
    }
    const seenAbsent = new Set();
    for (const f of absentFaces) {
      if (seenAbsent.has(f)) V('c', `${id} 的 absentIn 里「${f}」出现了两次。`);
      seenAbsent.add(f);
    }
    if (!present.length) V('c', `${id} 的 presentIn 是空的——一条谁都不在的能力不该在清单里。`);
    if (present.length === 1 && (typeof cap.soloReason !== 'string' || !cap.soloReason.trim())) {
      V('c', `${id} 只在「${present[0]}」一面在场，却没写 soloReason——单面能力必须写清「单面是设计不是漏」，`
        + '否则杂物会悄悄堆进清单。');
    }

    // d：缺席必须是有署名的决定
    absentGroups.forEach((g, gi) => {
      const where = `${id}.absentIn[${gi}]`;
      if (!g || !asArray(g.faces).length) { V('d', `${where} 没写 faces。`); return; }
      if (typeof g.reason !== 'string' || !g.reason.trim()) V('d', `${where}（${asArray(g.faces).join('、')}）缺非空 reason——缺席必须是有署名的决定，不是沉默。`);
      if (!STATUSES.has(g.status)) V('d', `${where} 的 status 是 ${JSON.stringify(g.status)}——只允许 decided / todo。`);
      if (g.status === 'todo' && (typeof g.task !== 'string' || !g.task.trim())) V('d', `${where} 是 todo 却没写 task（下一步谁去做、去哪儿定）。`);
      if (g.status === 'decided' && (typeof g.evidence !== 'string' || !g.evidence.trim())) {
        V('d', `${where}（${asArray(g.faces).join('、')}）是 decided 却没写 evidence——`
          + '「已定缺席」必须给出亲自读过的 文件:行 做依据（首建时把五条「正则看不见」写成了已定，被 chat/jobs.ts 当场证伪）。'
          + ' 拿不出依据就记 todo。');
      } else if (g.status === 'decided' && !EVIDENCE_CITE.test(g.evidence)) {
        V('d', `${where}（${asArray(g.faces).join('、')}）的 evidence 里一处 \`路径:行号\` 都没有：`
          + `${JSON.stringify(String(g.evidence).slice(0, 60))}。`
          + ' 「非空字符串」不算依据——把 71 条 evidence 一律改成 "x" 曾照样 exit 0。'
          + ' 至少写出一处亲自读过的 文件:行；拿不出就记 todo。');
      }
      if (g.status === 'todo') todos.push({ id, faces: asArray(g.faces), reason: g.reason, task: g.task });
      if (g.status === 'decided') decided.push({ id, faces: asArray(g.faces), reason: g.reason, evidence: g.evidence });
    });

    // f：锚的效果校验（antiAnchor 必须不命中；命中面之外还命中了谁由 b 收口）
    //
    // 锚统一拆成若干「锚单元」：{ owner, src, re }。
    //   · anchor（一条通用锚）→ 一个 owner=null 的单元，允许出现在任一 presentIn 面；
    //   · faceAnchor（每面一条）→ 每面一个 owner=<面名> 的单元，**只允许出现在自己那一面**。
    // 后者比「合并成一条」严：`source: 'chat'` 跑到 channels/ 里去照样红。
    const units = [];
    const isEvent = typeof cap.event === 'string' && cap.event ? cap.event : null;
    if (cap.faceAnchor && typeof cap.faceAnchor === 'object') {
      for (const f of Object.keys(cap.faceAnchor)) {
        const src = cap.faceAnchor[f];
        if (!faceNames.includes(f)) { V('f', `${id}.faceAnchor 提到了不存在的面「${f}」。`); continue; }
        if (typeof src !== 'string' || !src) { V('f', `${id}.faceAnchor.${f} 不是非空字符串。`); continue; }
        try { units.push({ owner: f, src, re: new RegExp(src) }); } catch (e) { V('f', `${id}.faceAnchor.${f} 不是合法正则：${e.message}`); }
      }
      for (const f of present) {
        if (!units.some((u) => u.owner === f)) V('f', `${id} 声明「${f}」在场，却没给这一面的 faceAnchor——没有锚就没法验它真在场。`);
      }
    } else if (typeof cap.anchor === 'string' && cap.anchor) {
      try { units.push({ owner: null, src: cap.anchor, re: new RegExp(cap.anchor) }); } catch (e) { V('f', `${id}.anchor 不是合法正则：${e.message}`); }
    } else if (!isEvent) {
      V('f', `${id} 既没有 anchor 也没有 faceAnchor——没有锚的条目是空转的。`);
    }
    if (typeof cap.antiAnchor !== 'string' || !cap.antiAnchor.trim()) {
      V('f', `${id} 缺 antiAnchor（一句「明确不该被这条锚命中」的样例）——`
        + '没有反例，锚被放宽成通配时这条不会红。');
    } else {
      for (const u of units) {
        if (u.re.test(cap.antiAnchor)) {
          V('f', `${id} 的锚 /${u.src}/ 匹上了自己的 antiAnchor（${cap.antiAnchor}）——锚被放宽了，`
            + '放宽后的锚会把不该算的也算成「在场」，这条能力的三面账从此不作数。');
        }
      }
      if (isEvent) {
        // 事件类能力的「锚」是 AST 判据本身：antiAnchor 当成一段源码跑一遍，抠出这条事件名就是放宽了
        let got = [];
        try { got = findEventUses(cap.antiAnchor, 'anti.ts').map((h) => h.name); } catch { got = []; }
        if (got.includes(isEvent)) {
          V('f', `${id} 的 antiAnchor（${cap.antiAnchor}）被 AST 判据当成了这条事件的消费——`
            + 'antiAnchor 要挑一句「长得像但确实不是」的样例，否则它证明不了判据没放宽。');
        }
      }
    }

    // 命中集：事件类＝AST 发现（按事件名）∪ 锚正则；非事件类＝锚正则。
    // 事件类不再自带一条「与发现闸同款」的正则——首建时 34 条事件能力的锚就是发现闸那条正则本身，
    // 两边同时瞎，g2 交叉自检恒绿、规则 b 的反向覆盖对这 81% 一并失效。
    const perFile = new Map();       // 供陈旧登记核对
    const addHit = (map, rel, line) => {
      const cur = map.get(rel) || [];
      if (!cur.includes(line)) cur.push(line);
      map.set(rel, cur.sort((a, b) => a - b));
    };
    for (const u of units) {
      u.hits = new Map();
      u.hitsCode = new Map();
      const matches = matchAnchor(u.src);
      for (const rel of texts.keys()) {
        if (isEvent && (notEngineEvent.has(key2(rel, isEvent)) || eventsIgnored.has(key2(rel, isEvent)))) continue;
        for (const [line, anyCode] of matches(info.get(rel))) {
          addHit(u.hits, rel, line);
          addHit(perFile, rel, line);
          if (anyCode) addHit(u.hitsCode, rel, line);
        }
      }
    }
    if (isEvent) {
      const evUnit = { owner: null, src: `AST：读 .type 与字面量 '${isEvent}' 比较`, ast: true, hits: new Map(), hitsCode: new Map() };
      for (const h of hits) {
        if (h.name !== isEvent) continue;
        if (notEngineEvent.has(key2(h.rel, isEvent)) || eventsIgnored.has(key2(h.rel, isEvent))) continue;
        addHit(evUnit.hits, h.rel, h.line);
        addHit(perFile, h.rel, h.line);
        // 只有真代码上的命中才算「这一面真有这条能力」——注释里的那句不算（规则 a 的分辨力全在这一行）
        if (h.code) addHit(evUnit.hitsCode, h.rel, h.line);
      }
      units.push(evUnit);
    }
    anchorHitsById.set(id, perFile);

    // a：每个 presentIn 面必须真命中 ≥1，且至少一处落在**真代码**上
    for (const f of present) {
      const p = prefixOf(f);
      const own = units.filter((u) => u.owner === null || u.owner === f);
      const anyHit = typeof p === 'string' && own.some((u) => [...u.hits.keys()].some((rel) => rel.startsWith(p)));
      const codeHit = typeof p === 'string' && own.some((u) => [...u.hitsCode.keys()].some((rel) => rel.startsWith(p)));
      if (!anyHit) {
        V('a', `${id}：清单说「${f}」这一面有这条能力，${p} 下一处都没找到。`
          + `锚是 /${own.map((u) => u.src).join('/ 或 /') || '（没有锚）'}/。`
          + '要么这一面真把能力弄丢了（那是本闸要拦的），要么写法变了——写法变了就改这里的锚，只放宽写法、绝不放宽口径。');
      } else if (!codeHit) {
        V('a', `${id}：「${f}」这一面只在注释 / 整段字符串字面量里出现过这条锚（${p}），没有一处真代码。`
          + ' 一行「历史说明：这一面以前调过 XXX(」的注释就能装在场——所以在场必须由真代码证明。');
      }
    }

    // b：反向覆盖——命中文件按面前缀归属，落进不该有的面当场红
    for (const u of units) {
      for (const [rel, lns] of u.hits) {
        const f = faceOf(rel);
        if (u.owner === null ? (f && present.includes(f)) : f === u.owner) continue;
        if (helperHas(id, rel)) continue;
        if (f) {
          const why = u.owner === null
            ? `清单说「${f}」这一面刻意没有这条能力`
            : `这条锚是「${u.owner}」那一面的专用锚`;
          V('b', `${id}：${why}，${rel}:${lns.join('/')} 却出现了（${u.ast ? u.src : `/${u.src}/`}）。`
            + '（反向覆盖是按目录前缀认的：在这一面本地包一层、或从这一面新拆出来的族文件里调，一样会红。）'
            + ' 要么改代码，要么先改清单把理由写清楚——别两头都不动。');
          continue;
        }
        if (!unclaimed.has(rel)) {
          V('b', `${id}：${rel}:${lns.join('/')} 用到了这条能力（${u.ast ? u.src : `/${u.src}/`}），可这份文件不属于任何一面。`
            + ' 把它登记进 helperFiles（这条能力的辅助件，带理由）或 unclaimedFaces（整份文件不进四面账，带理由）——'
            + '不登记就是留了一条「搬去面外再调回来」的无声通道。');
        }
      }
    }
  }

  // ——— j：helperFiles 不许指进这条能力自己声明缺席的面 ———
  // 「新建 jobs/probe-helper.ts 调 persistDeliveryCalibers → [b] 红 → 补一条 helperFiles → 绿」
  // 是一行就能洗白的路。唯一放行的例外：那份文件**自己声明**了锚指的符号（它就是这条能力的真源，
  // 例如 core/fair-gate.ts 里 `export function acquireEngineSlot(`）——那不是「在缺席面调用」，
  // 是「缺席面里住着这条能力的定义」。
  for (const e of asArray(m.helperFiles)) {
    if (!e || typeof e.file !== 'string' || typeof e.id !== 'string') continue;
    const cap = capById.get(e.id);
    if (!cap) { V('j', `helperFiles 指着清单里没有的能力「${e.id}」。`); continue; }
    const f = faceOf(e.file);
    if (!f) continue;
    const absentFaces = asArray(cap.absentIn).flatMap((g) => asArray(g && g.faces));
    if (!absentFaces.includes(f)) continue;
    const d = info.get(e.file);
    const anchorSrcs = [];
    if (typeof cap.anchor === 'string' && cap.anchor) anchorSrcs.push(cap.anchor);
    if (cap.faceAnchor && typeof cap.faceAnchor === 'object') for (const k of Object.keys(cap.faceAnchor)) anchorSrcs.push(cap.faceAnchor[k]);
    // 例外要两条同时成立，缺一不可：
    //   ① 清单在 sourceOfTruth 里显式登记了「这条能力的真源就住在这份文件」（单独进棘轮的一次编辑）；
    //   ② 这份文件里真有一个 function / class 声明能被锚匹上（别名赋值 `export const X = real` 不算）。
    const registered = sotHas(e.id, e.file);
    let defines = false;
    if (d) {
      for (const n of d.declared) {
        for (const src of anchorSrcs) {
          try { if (new RegExp(src).test(`${n}(`)) defines = true; } catch { /* 非法正则由规则 f 报 */ }
        }
      }
    }
    if (!registered || !defines) {
      V('j', `helperFiles 把「${e.id}」豁免到了 ${e.file}，而这份文件落在该能力声明缺席的面「${f}」里。`
        + ' 缺席面里包一层 helper、再补一条登记，就把「这一面刻意没有」洗成了绿——这种登记不放行。'
        + (registered
          ? ' 这份文件在 sourceOfTruth 里登记着，但它没有一个 function / class 声明能被这条锚匹上——'
            + '一行 `export const X = real` 的别名不是真源（复核实测过这条伪造路径）。'
          : ' 唯一的例外是「这份文件就是这条能力的真源」，而那要在清单的 sourceOfTruth 里显式登记（它单独进棘轮）。')
        + ' 要么改代码把调用挪出这一面，要么把清单里这一面的缺席改成在场并写清理由。');
    }
  }

  // ——— j2：sourceOfTruth 不许留陈旧 / 空转条目（它是例外表，越长这道闸越松）———
  for (const e of asArray(m.sourceOfTruth)) {
    if (!e || typeof e.file !== 'string' || typeof e.id !== 'string') continue;
    if (!capById.has(e.id)) { V('j', `sourceOfTruth 指着清单里没有的能力「${e.id}」。`); continue; }
    if (!helperHas(e.id, e.file)) {
      V('j', `sourceOfTruth 登记了「${e.id}」的真源在 ${e.file}，可 helperFiles 里没有对应的一条——`
        + '这条例外今天谁也没用上，请删掉（例外表越长，规则 j 的射程越短）。');
    }
  }

  // ——— g：发现闸（面内每一个命中都必须有归属；面外文件必须整份登记）———
  const usedNotEngine = new Set();
  const usedIgnored = new Set();
  const usedUnclaimed = new Set();
  for (const h of hits) {
    // 注释 / 整段字符串里的那句不是一次消费——不要求登记，也不算「这条登记今天还用得上」。
    // （反过来说：面内文件的注释里随手写一句 `ev.type === '未登记的名字'` 曾直接把 [g] 逼红，
    //   逼出来的只会是一条本不该存在的准许登记，而准许清单越长这道闸越松。）
    if (!h.code) continue;
    const k = key2(h.rel, h.name);
    if (h.face) {
      if (notEngineEvent.has(k)) { usedNotEngine.add(k); continue; }
      if (eventsIgnored.has(k)) { usedIgnored.add(k); continue; }
      const id = capByEvent.get(h.name);
      if (!id) {
        V('g', `${h.rel}:${h.line} 消费了事件「${h.name}」，清单里没有它。`
          + ' 四面各接不接这条事件，必须先在 docs/three-face-manifest.json 里表态：'
          + `要么加一条 capability（event: "${h.name}"，写清哪几面在场、哪几面缺席各是什么理由），`
          + `要么登记进 notEngineEvent（它压根不是引擎事件）或 eventsIgnored（是引擎事件但刻意不进三面账）——两者都要写理由。`);
      }
      continue;
    }
    if (!unclaimed.has(h.rel)) {
      V('g', `${h.rel}:${h.line} 消费了事件「${h.name}」，可这份文件不落在任何一面的目录前缀下。`
        + ' 新开一个执行器不登记就等于绕过整张清单：把它登记进 unclaimedFaces 并写清为什么不进四面账，'
        + '或者把它所在的目录立成一个面。');
      continue;
    }
    usedUnclaimed.add(h.rel);
  }

  // ——— m：读了 .type、判据却认不出这处用法 → 当场红（发现判据这一侧的「默认拒绝」）———
  //
  // 前三轮判据的形状一直是「白名单：认得出的写法算一次消费，其余静静放行」——先是白名单正则，
  // 后是白名单 AST 节点种类，抽象层级升了一级，但「没写进 if 链的形状就放行」没变。
  // 这条规则把那一支翻过来：污点（从某个 `.type` 读算出来的值）**每一次被用**都得有交代，
  // 三条路二选一都算交代——
  //   ① 它进了一个认得出的汇点（与字面量比 / switch / 成员判定 / Object.is）→ 一次事件消费，
  //      由规则 g 要求在清单里表态；
  //   ② 它的用法落在 classifyTaintedUse 那份**结构白名单**里（抄进另一个对象、拼进一条日志、
  //      只判真假、赋给一个还会被继续跟的名字……）；
  //   ③ 清单在 typeUseWaivers 里逐条登记（带理由，单独进棘轮）。
  // 三条都不是 → [m] 红。所以 `HANDLERS[String(ev.type)]?.()`（查表分派）、
  // `hit(String(ev.type))`（跨函数）这些判据看不懂的写法不再是「零违例」，而是「当场要个说法」。
  //
  // 射程边界（说清楚，别当成万能）：这条规则的入口仍然只有「读 `.type` 成员」这一个污点源。
  // 用别的字段名做判别式（`ev.kind === 'memory'`）不在它的射程里——那超出了这张清单的前提。
  const fileOnDisk = (rel) => texts.has(rel) || readTextFile(root, rel) !== null;
  const usedWaivers = new Map(); // `${rel} ${k}` -> 这一条登记今天实际盖住了几处
  for (const rel of texts.keys()) {
    if (unclaimed.has(rel)) continue; // 整份文件已声明不进四面账（那条登记自己带理由、也进棘轮）
    for (const u of info.get(rel).unaccounted) {
      const k = waiverKey(u.why, u.expr);
      if (waivers.has(rel) && waivers.get(rel).has(k)) {
        const uk = `${rel} ${k}`;
        usedWaivers.set(uk, (usedWaivers.get(uk) || 0) + 1);
        continue; // 处数够不够由下面那趟逐条对账（多出来的一处当场红）
      }
      V('m', `${rel}:${u.line} 读了 .type 算出一个值，然后「${u.why}」——判据认不出这处用法。`
        + ` 那处表达式：${JSON.stringify(u.expr)}。`
        + ' 这不是「没看见就算没有」：读了事件判别式却看不出它有没有在按事件名分支，就得有人说一句。'
        + ' 要么把写法改回判据认得出的形状（与字面量比 / switch / includes / Object.is），'
        + ' 要么在 docs/three-face-manifest.json 的 typeUseWaivers 里登记这一处并写清为什么'
        + `（file / via / expr 三个字段逐字照抄本条报文：via="${u.why}"、expr=${JSON.stringify(u.expr)}），那张表只许降。`);
    }
  }
  for (const e of asArray(m.typeUseWaivers)) {
    if (!e || typeof e.file !== 'string' || typeof e.via !== 'string' || typeof e.expr !== 'string') continue;
    if (!fileOnDisk(e.file)) { skipped.push(`typeUseWaivers（${e.file} / ${e.expr}）：文件不在盘上，这条本趟不判——如实跳过`); continue; }
    const hitN = usedWaivers.get(`${e.file} ${waiverKey(e.via, e.expr)}`) || 0;
    const allow = e.count === undefined ? 1 : e.count;
    if (!hitN) {
      V('d', `typeUseWaivers 登记了 ${e.file} 的「${e.expr}」（${e.via}），今天那里已经没有这处用法了——`
        + '陈旧的例外会在日后无声放行一处真消费，请删掉这条登记。');
    } else if (hitN !== allow) {
      // 多了：又抄了一份逐字相同的写法，白拿一次放行——当场红（这张表的键没有行号，只能按处数对账）。
      // 少了：登记写大了＝把「整份文件里这种写法随便加」提前批了，同样红（写个 99 就成了整份文件豁免）。
      V('m', `${e.file} 里「${e.expr}」（${e.via}）今天有 ${hitN} 处，typeUseWaivers 只准了 ${allow} 处——`
        + (hitN > allow
          ? '多出来的那几处没人说过话。逐字抄一份已登记的写法不该白拿一次放行：要么把新写法改回判据认得出的形状，要么把这条登记的 count 改成实际处数（连同基线一起，是 diff 上看得见的两次编辑）。'
          : '登记写大了：count 必须等于实际处数，写大等于提前批准了「以后随便加」。请把 count 改成实际处数。'));
    }
  }

  // ——— l0：notEngineEvent 里不许出现「某条 capability 认领的事件名」———
  // 返工前规则 l 只看 eventsIgnored，而 notEngineEvent 是同一扇门的另一把手：复核端到端实测——
  // 往 jobs/executor.ts 加一处 `ev.type === 'memory'` → [b] 红；改登记进 notEngineEvent、基线 22→23
  // → exit 0、violations 空，而台账仍写着「job 面刻意缺席 event-memory」。
  // 这条按「默认拒绝」收口：notEngineEvent 的语义是「这压根不是引擎事件」，与某条 capability 撞名
  // 即自相矛盾，一律违例；真有同名两义（协议内容块 type 与引擎事件同名）时，必须在 nameCollisions
  // 里逐条点名撞的是哪条能力——那张表单独进棘轮，只许降。
  for (const e of asArray(m.notEngineEvent)) {
    if (!e || typeof e.file !== 'string' || typeof e.name !== 'string') continue;
    const id = capByEvent.get(e.name);
    if (!id) continue;
    if (collisions.has(`${e.file} ${e.name} ${id}`)) continue;
    const cap = capById.get(id);
    const faces = asArray(cap && cap.absentIn).flatMap((g) => asArray(g && g.faces));
    const f = faceOf(e.file);
    V('l', `notEngineEvent 说 ${e.file} 的「${e.name}」压根不是引擎事件，可 ${id} 正把「${e.name}」认领成一条引擎事件`
      + `${f ? `（这份文件在「${f}」面${faces.includes(f) ? '，而清单正声明这一面缺席这条事件' : ''}）` : ''}。`
      + ' 一边认领、一边在另一处说「这不是引擎事件」，台账就说不清哪句是真的——'
      + '要么把这行代码挪走 / 改清单的面账，要么在 nameCollisions 里逐条登记「同名两义」并写清理由（那张表只许降）。');
  }
  for (const e of asArray(m.nameCollisions)) {
    if (!e || typeof e.file !== 'string' || typeof e.name !== 'string' || typeof e.id !== 'string') continue;
    if (capByEvent.get(e.name) !== e.id) {
      V('l', `nameCollisions 说 ${e.file} 的「${e.name}」与能力「${e.id}」撞名，可今天认领「${e.name}」的不是它`
        + `（${capByEvent.get(e.name) || '没有能力认领这个名字'}）——陈旧的例外会在日后无声放行一条真事件，请删掉。`);
    }
    if (!asArray(m.notEngineEvent).some((x) => x && x.file === e.file && x.name === e.name)) {
      V('l', `nameCollisions 登记了 ${e.file} 的「${e.name}」，可 notEngineEvent 里没有对应的一条——这条例外今天空转，请删掉。`);
    }
  }

  // ——— l：eventsIgnored 不许落在「该事件已声明缺席」的面里 ———
  // 「往 jobs/executor.ts 真加 ev.type === 'memory' → [b] 红 → 补一条 eventsIgnored → 绿，
  //  而清单仍写着『job 面刻意缺席』」——台账从此主动说假话。这条把那扇门关上。
  for (const e of asArray(m.eventsIgnored)) {
    if (!e || typeof e.file !== 'string' || typeof e.name !== 'string') continue;
    const f = faceOf(e.file);
    if (!f) continue;
    const id = capByEvent.get(e.name);
    if (!id) continue;
    const cap = capById.get(id);
    const absentFaces = asArray(cap && cap.absentIn).flatMap((g) => asArray(g && g.faces));
    if (absentFaces.includes(f)) {
      V('l', `eventsIgnored 把 ${e.file} 的「${e.name}」标成「刻意不计」，而 ${id} 的清单正声明「${f}」这一面缺席这条事件。`
        + ' 一边说这一面没有，一边在这一面登记一条「有但不计」——台账在主动说假话。'
        + ' 要么把这一面改成在场，要么把这行代码挪走。');
    }
    if (asArray(cap && cap.presentIn).includes(f)) {
      V('l', `eventsIgnored 把 ${e.file} 的「${e.name}」标成「刻意不计」，可 ${id} 说「${f}」这一面在场。`
        + ' 在场面里的命中被逐条摘掉，规则 a 就可能靠别处的命中蒙混——这一面要么整个在场（别摘），要么改成缺席。');
    }
  }

  // ——— 陈旧登记：登记着、今天却已经不成立的条目（文件还在盘上才判，否则如实跳过）———
  const anyAnchorHit = (rel) => [...anchorHitsById.values()].some((mp) => mp.has(rel));
  for (const e of asArray(m.notEngineEvent)) {
    if (!e || typeof e.file !== 'string') continue;
    if (!fileOnDisk(e.file)) { skipped.push(`notEngineEvent（${e.file} / ${e.name}）：文件不在盘上（干净夹具/裁剪副本），这条本趟不判——如实跳过，不假装通过`); continue; }
    if (!usedNotEngine.has(key2(e.file, e.name))) {
      V('d', `notEngineEvent 登记了 ${e.file} 的「${e.name}」，今天那里已经没有这条命中了——`
        + '陈旧的准许条目会在日后把一条真事件无声放行，请删掉这条登记。');
    }
  }
  for (const e of asArray(m.eventsIgnored)) {
    if (!e || typeof e.file !== 'string') continue;
    if (!fileOnDisk(e.file)) { skipped.push(`eventsIgnored（${e.file} / ${e.name}）：文件不在盘上，这条本趟不判——如实跳过`); continue; }
    if (!usedIgnored.has(key2(e.file, e.name))) {
      V('d', `eventsIgnored 登记了 ${e.file} 的「${e.name}」，今天那里已经没有这条命中了——请删掉这条登记。`);
    }
  }
  for (const e of asArray(m.unclaimedFaces)) {
    if (!e || typeof e.file !== 'string') continue;
    if (!fileOnDisk(e.file)) { skipped.push(`unclaimedFaces（${e.file}）：文件不在盘上，这条本趟不判——如实跳过`); continue; }
    // 「还在用」有三种：消费过事件 / 被某条能力的锚命中 / 读了 .type 却是判据认不出的用法（规则 m 正靠这条登记
    // 免去逐处交代——这时登记不是陈旧，撤了它规则 m 就会对同一份文件要几十次说法）。
    const stillReadsType = !!(info.get(e.file) && info.get(e.file).unaccounted.length);
    if (!usedUnclaimed.has(e.file) && !anyAnchorHit(e.file) && !stillReadsType) {
      V('d', `unclaimedFaces 登记了 ${e.file}，今天它既没有事件消费、没有任何一条能力的锚，也不再读 .type——请删掉这条登记。`);
    }
  }
  for (const e of asArray(m.helperFiles)) {
    if (!e || typeof e.file !== 'string') continue;
    if (!fileOnDisk(e.file)) { skipped.push(`helperFiles（${e.id} / ${e.file}）：文件不在盘上，这条本趟不判——如实跳过`); continue; }
    const mp = anchorHitsById.get(e.id);
    if (!mp || !mp.has(e.file)) {
      V('d', `helperFiles 登记了「${e.id}」在 ${e.file} 的辅助命中，今天那里已经没有这条锚了——请删掉这条登记。`);
    }
  }

  // ——— i：既有散闸对账（一条既有断言都不删，两处口径漂了当场红）———
  for (const la of asArray(m.legacyAssertions)) {
    const file = la && la.file;
    if (typeof file !== 'string' || !file) { V('i', 'legacyAssertions 里有一条缺 file。'); continue; }
    const text = readTextFile(root, file);
    if (text === null) { skipped.push(`legacyAssertions（${file}）：文件不在盘上，这条本趟不判——如实跳过`); continue; }
    const cap = caps.find((c) => c && c.id === la.capability);
    if (!cap) { V('i', `legacyAssertions（${file}）指着清单里没有的能力「${la.capability}」。`); continue; }
    for (const claim of asArray(la.faceClaims)) {
      const where = `legacyAssertions（${file} · ${la.capability} · ${claim && claim.face}）`;
      if (!CLAIMS.has(claim && claim.claim)) { V('i', `${where} 的 claim 只允许 present / absent。`); continue; }
      let re;
      try { re = new RegExp(claim.pattern); } catch (e) { V('i', `${where} 的 pattern 不是合法正则：${e.message}`); continue; }
      if (!re.test(text)) {
        V('i', `${where} 找不到那条既有断言了（锚 /${claim.pattern}/）。`
          + ' 本卡把这条散闸并进清单时一个字都没删；它要是被删了/改了，清单这一侧就成了孤证——'
          + '真要改，两处一起改。');
      }
      const inPresent = asArray(cap.presentIn).includes(claim.face);
      const want = claim.claim === 'present';
      if (inPresent !== want) {
        V('i', `${where}：那条既有断言说「${want ? '在场' : '缺席'}」，清单说「${inPresent ? '在场' : '缺席'}」——两处口径漂了。`);
      }
    }
  }

  // ——— h：棘轮（基线落在另一份文件里，改清单与改基线是两次编辑）———
  let baseline = null;
  try { baseline = loadThreeFaceBaseline(root); } catch (e) { V('h', `基线不是合法 JSON：${BASELINE_REL}（${e.message}）`); }
  const registryCounts = {
    notEngineEvent: asArray(m.notEngineEvent).length,
    eventsIgnored: asArray(m.eventsIgnored).length,
    unclaimedFaces: asArray(m.unclaimedFaces).length,
    helperFiles: asArray(m.helperFiles).length,
    sourceOfTruth: asArray(m.sourceOfTruth).length,
    nameCollisions: asArray(m.nameCollisions).length,
    typeUseWaivers: asArray(m.typeUseWaivers).length,
  };
  const presentByCap = {};
  for (const cap of caps) if (cap && typeof cap.id === 'string') presentByCap[cap.id] = asArray(cap.presentIn).slice().sort();
  if (!baseline) {
    skipped.push(`棘轮基线 ${BASELINE_REL} 不在盘上，本趟不判棘轮——如实跳过，不假装通过`);
  } else {
    for (const id of asArray(baseline.capabilityIds)) {
      if (!ids.has(id)) {
        V('h', `基线里记过的能力「${id}」今天不在清单里了——清单只许加不许减。`
          + '（事件类能力被删掉还会被发现闸当场逮住；记账/交付/上下文这些没有发现机制的，靠的就是这条 id 棘轮。）');
      }
    }
    // 逐条能力的「在场面集合」只许增不许减：只记 id 与 todo 条数时，
    // 「把 ctx-budget 的 job 面挪进 absentIn（decided + 一句 reason）」是量不到的——实测当时全绿。
    const basePresent = (baseline.presentIn && typeof baseline.presentIn === 'object') ? baseline.presentIn : null;
    if (!basePresent) {
      V('h', `基线缺 presentIn（逐条能力的在场面集合）——只记 id 与待办条数量不到「某一面被挪进 absentIn」，`
        + '那正是这条棘轮要拦的。');
    } else {
      for (const id of Object.keys(basePresent)) {
        if (!ids.has(id)) continue; // 能力整条没了由上面那条 id 棘轮报
        const now = new Set(presentByCap[id] || []);
        const lost = asArray(basePresent[id]).filter((f) => !now.has(f));
        if (lost.length) {
          V('h', `「${id}」在基线里记着这几面在场：${lost.join('、')}，今天不在了。`
            + ' 在场面只许增不许减——真要把一面改成缺席，先说清为什么，再把基线一起调下来（两次看得见的编辑）。');
        }
      }
    }
    if (typeof baseline.todos === 'number' && todos.length > baseline.todos) {
      V('h', `缺席待办 ${todos.length} 条 > 基线 ${baseline.todos} 条——待办只许降不许升。`
        + '真要新增一条待办，说明有一面的能力刚被拿掉，请先说清为什么。');
    }
    if (typeof baseline.decided === 'number' && decided.length > baseline.decided) {
      V('h', `已署名缺席 ${decided.length} 条 > 基线 ${baseline.decided} 条——「已定缺席」也只许降不许升。`
        + '（不然把 17 条 todo 一律改写成 decided、代码一行不动，待办棘轮 17→0 反而更绿——实测如此。）');
    }
    const baseReg = (baseline.registries && typeof baseline.registries === 'object') ? baseline.registries : null;
    if (!baseReg) {
      V('h', '基线缺 registries（七张登记表的条数）——登记表是准许清单，条数不进棘轮就等于随手可加。');
    } else {
      for (const k of Object.keys(registryCounts)) {
        const b = baseReg[k];
        if (typeof b !== 'number') { V('h', `基线的 registries 缺「${k}」的条数。`); continue; }
        if (registryCounts[k] > b) {
          V('h', `${k} 今天 ${registryCounts[k]} 条 > 基线 ${b} 条——七张准许清单只许降不许升。`
            + ' 加一条豁免必须同时改基线：一次代码改动配两次看得见的编辑，这才叫「一次决定」。');
        }
      }
    }
  }

  const stats = {
    faces: faceNames.length,
    files: texts.size,
    caps: caps.length,
    events: capByEvent.size,
    hits: hits.length,
    todos: todos.length,
    decided: decided.length,
    todoBaseline: baseline && typeof baseline.todos === 'number' ? baseline.todos : null,
    unclaimed: unclaimed.size,
    registries: registryCounts,
    presentIn: presentByCap,
    from,
  };
  return { violations, skipped, stats, explain: { todos, decided }, from };
}

if (process.argv[1] && process.argv[1].endsWith('three-face.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  const r = checkThreeFaces(root);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.violations.length ? 1 : 0);
  }
  console.log(`[three-face] ${r.stats.faces} 个面 · 扫 ${r.stats.files} 份源码 · 能力 ${r.stats.caps} 条`
    + `（事件类 ${r.stats.events} 条）· 事件命中 ${r.stats.hits} 处 · 面外整份登记 ${r.stats.unclaimed} 份`
    + ` · 缺席待办 ${r.stats.todos} 条（基线 ${r.stats.todoBaseline === null ? '未立' : r.stats.todoBaseline}）`
    + ` · 文件清单来自 ${r.from === 'git' ? 'git' : '盘上递归'}`);
  for (const s of r.skipped) console.log(`[three-face] 跳过：${s}`);
  if (process.argv.includes('--explain')) {
    // --explain 只多打印，**不改退出码**：「跑 --explain 就绿」会长成下一个逃生口。
    console.log('\n[three-face] 缺席待办（只许降）：');
    for (const t of r.explain.todos) console.log(`  · ${t.id} @ ${t.faces.join('、')}：${t.reason}\n      下一步：${t.task}`);
    console.log(`\n[three-face] 已署名的刻意缺席 ${r.explain.decided.length} 条：`);
    for (const d of r.explain.decided) console.log(`  · ${d.id} @ ${d.faces.join('、')}：${d.reason}\n      依据：${d.evidence || '（缺）'}`);
  }
  if (r.violations.length) {
    console.error('\n[three-face] ✖ 三面清单与代码对不上：\n  · ' + r.violations.join('\n  · '));
    process.exit(1);
  }
  console.log('[three-face] ✓ 每条能力的每一面都有表态，且与代码对得上');
}
