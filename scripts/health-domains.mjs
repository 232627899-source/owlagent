// P4 · 本机健康域注册表（2026-09-07；2026-09-08 第 3/4 轮返工）——纯数据 + 纯函数，零 IO、零副作用。
//
// 为什么要有这张表：启动链的断言原先是**枚举**出来的四条（计划任务 / 锁 pid / 锁心跳 / 探针）。
// 枚举的毛病是：明天多一个健康读数（备份、磁盘、内存档位、事件循环心跳……），没有任何机制逼它
// 进断言集，漏掉是**静默**的——没人会红，也没人会发现。
// 所以判据改成「默认拒绝」：每一个健康读数要么在这张表里登记，要么在 CHECK_META_KEYS /
// HEALTH_RESPONSE_KEYS 里写明「它为什么不是健康域」；两边都不在的，门禁红。
//
// ── 这道闸**这一轮真跑过、确实盯得住的**（每条都在下面两份测试里注入→红→还原→绿）──
//   ① scripts/startup-check.mjs --dry 那行 JSON 的**顶层键**（auditCheckKeys）；
//   ② 那行 JSON 里 verdicts 的键、soft[].id、hard[].id（auditJudgement）；
//   ③ 那行 JSON 的 lines[] 与脚本 --dry 时 **stderr** 实际打印的 `[startup-check] …` 行逐字相同；
//   ④ --dry 那一趟的 **stdout 必须只有一行**（就是那行 JSON）——2026-09-08 第 3 轮补的：
//      上一版只比 stderr，于是 `say('[startup-check] …')`（say＝console.log，--dry 下走 stdout）
//      与裸 `console.log('[startup-check] …')` **两条通道整条出闸，实测 44/44 全绿**；
//   ⑤ 源码级打印通道白名单（AST，见 startup-check.test.ts 的「打印通道」用例）：
//      console.* 只准出现在 say / emit / fakeValue 三处，say() 的实参只准是 JSON.stringify(…)，
//      emit() 的实参不准是字面量/模板串，process.stdout.write / process.stderr.write 一律不准。
//      **默认拒绝**：分类不出来的打印调用判违例；文件解析不出来也判违例；
//   ⑥ GET /api/chat/system/health 回体里的域 id（auditPanelIds）与**顶层键**（auditResponseKeys）——
//      ⑥ 的后半是第 3 轮补的：上一版只审 domains[].id，往回体顶层塞 `memTier:'ok'` 实测 44/44 全绿。
//   ⑦ **嵌套条目的键集**（auditEntryKeys，2026-09-08 第 4 轮补）：domains[] 每一项、registry 子对象、
//      soft[]/hard[]/lines[] 每一条，都按 DOMAIN_ENTRY_KEYS / REGISTRY_* / SOFT_ENTRY_KEYS /
//      HARD_ENTRY_KEYS / LINE_ENTRY_KEYS 做**双向**键集比对。
//      第 3 轮只审「顶层那一层」，复核实测三处邻居注入全绿：`memTier:'ok'` 加进 domains.map 的每一项、
//      加进 registry:{ok,count} 子对象、加进 startup-check judge() 里 pushSoft 推的每一条 —— 59/59 全绿。
//   ⑧ **打印出来的每一行**（auditLineShapes）——2026-09-09 收官轮把判据整个换了形状：
//      不再「逐维认」（那样没列到的维度就是静默放行，复核照着「名字」这一维一次挖出 9 条），
//      改成 `expectedReport(truth)` 拿真值把**这一趟本该打印的整份报告现拼一遍**，再跟实际的
//      lines[] **逐条逐字**比对。伪造一行 / 摘掉一行 / 换顺序 / 改一个标记 / 改一个字，
//      全部落到同一条违例上。详见文件尾闸⑧那段头注的两张事实清单。
//
// **已知认不出（每一条都真注入试过，确实认不出，不许当成「盯住了」）**：
//   · /api/health 的键不在这道闸里——那份组装体在 apps/backend/src/server/bootstrap.ts，不在本卡范围；
//   · 打印行**被 `if (!DRY)` 包起来**（只在非 --dry 下印）：运行时那几道闸比的是 --dry 那一趟的产出，
//     够不着非 --dry 分支。⑤ 那道源码闸挡的是**源码里能不能写出打印**，挡不住
//     「先把人话塞进 report() 返回的 lines[]、再让它在非 --dry 分支里印出来」这类**数据面**绕法；
//   · 非 --dry 的真实 stdout **没有端到端夹具**：那一趟要起 schtasks、发 HTTP，本卡没做隔离壳，
//     只靠 ⑤ 那道源码闸挡；
//   · ⑤ 只解析 scripts/startup-check.mjs 这一个文件。它的 import 白名单会把「新引一个模块」判违例，
//     但**已登记的那几个模块自己**没人审：在 scripts/health-domains.mjs 或 scripts/supervisor-policy.mjs
//     里写一句 console.log，⑤ 看不见（这两个文件都被 startup-check.mjs import）；
//   · ⑤ 审的是「**谁**在打印」，不审「打印的**内容**是不是编出来的」。所以**数据面绕法**够不着 ⑤：
//     往 report() 生成的 lines[] 里 push 一条 `{ id: null, text: '[startup-check] PASS 内存档位 · ok' }`
//     ——2026-09-08 真注入试过，⑤ 的 findings=0。这一维在运行时由下面的闸⑧管：
//     它拿真值现拼整份报告再逐字比对，多出来的这一条会落在「多印出来的」那条违例上
//     （2026-09-09 收官轮实测；在此之前只有「带 id 的那半」有人管，汇总行那半第 5~7 轮才补上）。
//     （其余 33 条注入——含 `console?.log`、`process['stdout'].write`、`globalThis.process.stdout.write`、
//      `fs.writeSync(1,…)`、`eval`、`new Function`、AsyncFunction 构造器、`spawnSync({stdio:'inherit'})`、
//      新 import、新动态 import——全部当场红，逐条见 startup-check.test.ts 的 injections 反向自检表。）
//
// 四值收口（照抄本仓已有的两处诚实范式）：
//   · scripts/startup-check.mjs 的「未安装态如实标未验、不算绿」；
//   · apps/backend/src/core/disk-monitor.ts 的 unknownDiskSample「探不到就说不知道，绝不拿 0 冒充盘满」。
// 每个域的 classify 都是**全函数**：下面 health-domains.test.ts 的 JUNK 表（32 个入参 × 6 域 = 192 组）
// 逐组断言「落四值之一、且**一个都不许落 pass**」；返回值不在四值里时由 settle() 收成 unverified。
//
// 这张表当前登记 6 个域（autostart / supervisor / heartbeat / probe / backup / disk）。
// 「当前 6 个」是事实，不是「全集」——新增的读数只要落到上面①~⑥那几处，门禁就会逼它在这里表态。

// 锁判据（lockVerdict）原样转出：启动链脚本与后端的健康读数接口都从这一个模块拿判据，
// 免得后端为了少 import 一个文件而自己再算一遍「pid 活着算不算还在服务」（那正是本卡要消掉的第三份真源）。
export { lockVerdict } from './supervisor-policy.mjs';

/** 四值判定的全集。凡是不在这里面的返回值，一律经 settle() 收成 unverified。 */
export const VERDICTS = Object.freeze(['pass', 'soft', 'hard', 'unverified']);

/**
 * 软报分级（只影响 OWLAGENT_STARTUP_CHECK_STRICT=1 时**升不升红**，不影响报不报——
 * 四档一条不落全都打印、全都进 JSON 的 soft[]）：
 *   config    人配出来的（备份开关关着、超期线到了）——STRICT 下该盯，升红；
 *   signal    机器给的信号，还没到「坏了」（磁盘 low、上轮落成包但有附带提示）——STRICT 下升红；
 *   noise     信号本身就带噪（磁盘 tight＝比率低但绝对量宽裕，开发机常年如此）——STRICT 下不升红；
 *   unverified 压根没验到——「不知道」不是「坏了」，STRICT 下也不升红
 *             （与 apps/backend/src/core/disk-monitor.ts 的既有口径一致：探不到按 ok 处理、绝不吓人）。
 */
export const SOFT_KINDS = Object.freeze(['config', 'signal', 'noise', 'unverified']);

/** STRICT 下会被升成红的软报分级。 */
export const STRICT_SOFT_KINDS = Object.freeze(['config', 'signal']);

/** 四值收口：classify 万一返回了别的东西（改坏了 / 忘了 return），落 unverified，绝不落 pass。 */
const settle = (v) => (VERDICTS.includes(v) ? v : 'unverified');

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

const GB = 1e9;

// —— 磁盘门槛：变量名与 apps/backend/src/core/disk-monitor.ts 的 diskThresholds 逐字相同 ——
//    （那份是后端运行态的真源；这份只在**后端探不通**时给启动链兜底。两份口径由
//     apps/backend/test/unit/health-domains.test.ts 的对表用例逐点钉住：四个变量**各设一遍**、
//     每个都挑能让档位真翻面的取样点，名字漂了当场红。）
const DEFAULT_CRIT_BYTES = 2 * GB;
const DEFAULT_LOW_BYTES = 10 * GB;
const DEFAULT_LOW_RATIO = 0.05;
const DEFAULT_RATIO_CAP_BYTES = 20 * GB;

/** 磁盘门槛读的四个环境变量名（对表用例按这张表逐个验，少验一个当场红）。 */
export const DISK_ENV_KEYS = Object.freeze([
  'OWLAGENT_DISK_CRIT_BYTES',
  'OWLAGENT_DISK_LOW_BYTES',
  'OWLAGENT_DISK_LOW_RATIO',
  'OWLAGENT_DISK_LOW_RATIO_CAP',
]);

/** 纯函数：读一个正数环境变量；非数字/负数/NaN/空 一律回落默认值（与 disk-monitor.ts envNum 同口径）。 */
function envNum(env, key, dflt) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return dflt;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return dflt;
  return n;
}

/** 纯函数：磁盘门槛（环境变量名取自 disk-monitor.ts，别另造一套）。 */
export function diskThresholdsFromEnv(env = process.env) {
  const critBytes = envNum(env, 'OWLAGENT_DISK_CRIT_BYTES', DEFAULT_CRIT_BYTES);
  const lowBytes = envNum(env, 'OWLAGENT_DISK_LOW_BYTES', DEFAULT_LOW_BYTES);
  const rawRatio = envNum(env, 'OWLAGENT_DISK_LOW_RATIO', DEFAULT_LOW_RATIO);
  const lowRatio = Math.min(0.5, Math.max(0, rawRatio));
  const ratioCapBytes = envNum(env, 'OWLAGENT_DISK_LOW_RATIO_CAP', DEFAULT_RATIO_CAP_BYTES);
  return { critBytes, lowBytes, lowRatio, ratioCapBytes };
}

/**
 * 纯函数：由「可用/总」折出四档，口径与 disk-monitor.ts 的 diskTier 一致（边界含等号）。
 * 采不到（总量 ≤0 / 非有限数 / 可用为负）→ 返回 null＝**不知道**，绝不折成 'ok' 冒充安稳。
 */
export function diskTierOf(freeBytes, totalBytes, th = diskThresholdsFromEnv()) {
  const free = Number(freeBytes);
  const total = Number(totalBytes);
  if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0 || free < 0) return null;
  if (free <= th.critBytes) return 'critical';
  if (free <= th.lowBytes) return 'low';
  const ratioLow = free / total < th.lowRatio;
  if (ratioLow && free < th.ratioCapBytes) return 'low';
  if (ratioLow) return 'tight';
  return 'ok';
}

/**
 * 健康域注册表。每项：
 *   id        域名（/system/health 的行、以及各处引用都用它）
 *   checkKey  它在 scripts/startup-check.mjs 那行 JSON 里对应的键（null＝该域不进启动链断言）
 *   segment   'chain'＝启动链段（Windows 计划任务形态，SKIP 语义照旧）｜'data'＝数据面段（任何平台都算）
 *   label     人话名字
 *   source    这条读数**实际是从哪来的**（面板上要显示，「只记机器验证过的结论」在界面上的对应物）
 *   why       这么判的理由（写事实与前提，不写「因此不会漏」这类没验过的总断言）
 *   classify  全函数 fact → 'pass'|'soft'|'hard'|'unverified'
 *   softKind  判成 soft 时的分级（见 SOFT_KINDS）；不写＝按 'signal' 算
 *
 * ★ source / why 这些**静态文案里刻意不写绝对路径形态**（不以 / 开头的两段式、不写盘符）：
 *   GET /api/chat/system/health 的隐私闸是按整份回体判的，静态文案同样在回体里，
 *   写了就会把那道闸变成「除了这几句以外」。要指路径就写相对路径或 <数据根> 这种占位。
 */
export const HEALTH_DOMAINS = Object.freeze([
  {
    id: 'autostart',
    checkKey: 'task',
    segment: 'chain',
    label: '开机自启',
    // 非 SKIP 路径上这一行印的是 T91 那句**断言原话**（不是 label），文字自 T91 起一字未改。
    // 2026-09-09 收官轮把它从「截断的前缀字符串」改成**由事实现拼整句的函数**：
    // 前缀式判据只能查「开头对不对」，后面爱写什么写什么（复核实测：FAIL 行的名字写成
    // 「一切正常，无需关注」三份门禁全绿）。现在名字这一段由这里现拼、闸⑧逐字比。
    assertLabel: (f) => `看护计划任务 ${f?.taskName} 在册`,
    assertDetail: (f) => (f?.registered ? '在册' : '查不到'),
    reading(f) {
      if (f?.registered === null || f?.registered === undefined) return `本次没查计划任务 ${f?.taskName}（SKIP 路径先退，不为它等一次子进程）`;
      return f.registered ? `计划任务 ${f.taskName} 在册` : `查不到计划任务 ${f.taskName}`;
    },
    // ★ 这里刻意不写 `schtasks /Query …`：单段绝对路径闸（system-routes.ts 的 SINGLE_RE）
    //   会把 `/Query` 这种命令行开关也当成路径替换掉（宁可多替换、绝不漏路径，见那边的头注）。
    source: 'schtasks 查询看护计划任务（按任务名）；隔离验收态（OWLAGENT_AUTOSTART_DRYRUN=1）读数据根的 autostart-task.json',
    why: '计划任务在册＝过；查不到＝未安装态，如实标未验（不算绿也不判红）；'
      + '没查成（非 Windows 上这套形态不适用、或查询超时被掐断）同样是未验——「没查」与「查了没有」都不是绿。',
    classify(f) {
      if (!isObj(f)) return 'unverified';
      if (f.supported === false) return 'unverified'; // 这套形态不适用：说不知道
      if (f.registered === true) return 'pass';
      if (f.registered === false) return 'unverified'; // 未安装态：绝不用绿色冒充，也绝不冤枉
      return 'unverified'; // registered 是 null／别的东西＝压根没查成
    },
  },
  {
    id: 'supervisor',
    checkKey: 'lockPid',
    segment: 'chain',
    label: '监督器单例锁',
    assertLabel: () => 'supervisor.lock 的持锁监督器仍在服务（pid 存活 + 心跳新鲜·与 supervisor-policy 同一把尺）',
    assertDetail: (f) => (f?.pid === null || f?.pid === undefined
      ? '锁里没有可用 pid'
      : `pid=${f.pid}${f.alive ? ' 存活' : ' 已不在'} · ${f.why}`),
    reading: (f) => (f?.present
      ? `pid=${f.pid ?? '?'}${f.alive ? ' 存活' : ' 已不在'} · ${f.why}`
      : '数据根里没有 supervisor.lock（没部署监督器）'),
    source: '<数据根>/supervisor.lock；判据 scripts/supervisor-policy.mjs 的 lockVerdict（唯一真源）',
    why: 'PID 活着不等于持锁者还在服务（2026-09-07 真机事故：pid 被系统回收给了别的进程）。'
      + '是否算过由 lockVerdict 给（120 秒接管尺），锁不在＝没部署监督器，按未验处理、不当失联。'
      + '「持锁者在不在」这件事只在这一行报，心跳新不新鲜是隔壁那一行的事。',
    classify(f) {
      if (!isObj(f)) return 'unverified';
      if (f.present !== true) return 'unverified'; // 没锁＝没部署监督器（与 process-guard.supervisorMissing 同口径，不误报）
      if (f.takeover === true) return 'hard';
      if (f.takeover === false && f.alive === true) return 'pass';
      return 'unverified';
    },
  },
  {
    id: 'heartbeat',
    checkKey: 'heartbeat',
    segment: 'chain',
    label: '监督器锁心跳',
    assertLabel: () => '锁心跳 < 60s',
    assertDetail: (f) => (f?.ageMs < 0 ? '旧格式锁·不报心跳（按未过期处理）' : `${Math.round(f.ageMs / 1000)}s 前`),
    reading(f) {
      if (!f?.present) return '数据根里没有 supervisor.lock';
      return f.ageMs < 0 ? '旧格式锁·不报心跳（按未过期处理，这一项实际未验）' : `${Math.round(f.ageMs / 1000)}s 前`;
    },
    source: '<数据根>/supervisor.lock 的 heartbeatAt',
    why: '这一行**只按 heartbeatAt 的年龄判**：60 秒＝后端失联横幅与本脚本共用的「新鲜」线'
      + '（apps/backend/src/runtime/process-guard.ts 的 stale 同值）。'
      + '锁里没有 heartbeatAt（T91 之前的老格式）＝这项实际没验到，落 unverified。'
      + '刻意**不看 takeover**：接管的主因是「锁里没 pid / pid 不在」，跟心跳无关；'
      + '掺进来就会出现「hard · 0s 前」这种判定与读数打架的行（2026-09-08 实测过，是这次返工的病灶之一）。',
    classify(f) {
      if (!isObj(f)) return 'unverified';
      if (f.present !== true) return 'unverified';
      // 读数必须是真数字：字符串 '10'、undefined 这类一律算「没采到」，
      // 绝不靠隐式转换把它们凑成 pass（那就是拿绿色冒充未验）。
      if (typeof f.ageMs !== 'number' || !Number.isFinite(f.ageMs)) return 'unverified';
      if (f.ageMs < 0) return 'unverified'; // 老格式锁不报心跳：未验，绝不用绿色冒充
      if (f.ageMs >= 60_000) return 'hard';
      return 'pass';
    },
    // ★ 铁律 0（2026-09-08 第 3 轮返工）：老格式锁**不能**跟「探不到磁盘」共用 unverified 档。
    //   第 2 轮把 unverified 整档移出 STRICT_SOFT_KINDS 之后，隔离夹具实测
    //   「活 pid + startedAt 新 + 无 heartbeatAt + STRICT=1」由退 1 变成退 0——覆盖面实打实变小了。
    //   老格式锁是**版本/配置**造出来的（换个新监督器就没了），属于 config 档、STRICT 下照旧升红；
    //   「压根没有锁」「心跳读数不是数字」才是真·不知道，留在 unverified 档、不升红。
    softKind(f) {
      if (isObj(f) && f.present === true && typeof f.ageMs === 'number' && Number.isFinite(f.ageMs) && f.ageMs < 0) return 'config';
      return 'unverified';
    },
  },
  {
    id: 'probe',
    checkKey: 'health',
    segment: 'chain',
    label: '后端探针',
    assertLabel: (f) => `GET /api/health（端口 ${f?.port}）返回 200`,
    assertDetail: (f) => (f?.status === 200 ? '200' : '不是 200 或连不上'),
    reading: (f) => (f?.status === null || f?.status === undefined
      ? '本次没探（SKIP 路径）'
      : f.status === 200 ? '200' : '不是 200 或连不上'),
    source: '本机回环健康端点（GET http://127.0.0.1:<端口> 的 api/health）',
    why: '判据是 HTTP 状态码 200（与 T91 立的那条逐字相同，本卡一字未改）。'
      + '没探＝未验：包括 --dry 未指定、以及**由后端自己应答自己**这种同进程自证'
      + '（那不是独立探活，回体里如实标 unverified，绝不摆一行永远绿的「后端探针」）。',
    classify(f) {
      if (!isObj(f)) return 'unverified';
      if (f.status === null || f.status === undefined) return 'unverified'; // 压根没探
      if (typeof f.status !== 'number' || !Number.isFinite(f.status)) return 'unverified'; // 没按约定采到
      return f.status === 200 ? 'pass' : 'hard'; // 连不上记 0，也算探过了：不是 200 就是不过
    },
  },
  {
    id: 'backup',
    checkKey: 'backup',
    segment: 'data',
    label: '每日自动备份',
    source: '<数据根> 里的 backup-settings.json 与 backup-state.json'
      + '（面板要看目录与权威值走 api/admin/backup/status）',
    why: '硬红只给「机器自己坏了」：开着备份、上一轮报了错、而且那一轮**没落成包**（packFailed）。'
      + '包落成了但附带的仓库快照没做完（backup-scheduler 会把提示写进同一个 lastError 字段，'
      + '但同时把 lastPackedAt 更到本轮）＝数据包正常，只落软报——判据看的是「有没有落成包」这个事实，'
      + '不是错误文案长什么样。超期、开关关着、关着时留下的旧错同样落软报。'
      + '设置或状态**读不出来**（文件在却是 0 字节的半写事故、或坏 JSON）＝未验；'
      + '两个文件都还没有＝按 backup-scheduler 的缺省口径算（2026-09-19 起默认关着、从没真落过包），那是「没配过」不是「读不出」。',
    reading(f) {
      if (!f?.readable) return `读不到备份状态（${f?.from || '原因不明'}）`;
      return `${f.enabled ? '已开启' : '开关关着'}·${f.daysAgo === null ? '从没真落过包' : `${f.daysAgo} 天前落过包`}`
        + `·超期线 ${f.overdueDays} 天`
        + (f.lastError ? `·上轮${f.packFailed ? '没落成包' : '落成了包但有附带提示'}：${String(f.lastError).slice(0, 80)}` : '');
    },
    classify(f) {
      if (!isObj(f)) return 'unverified';
      if (f.readable !== true) return 'unverified';
      // 「开关到底开着没有」必须是真布尔：读不出来就是没验到，不许当成「关着」去落软报（那是拿判定冒充读数）
      if (f.enabled !== true && f.enabled !== false) return 'unverified';
      const err = typeof f.lastError === 'string' ? f.lastError.trim() : '';
      if (err && f.enabled === true && f.packFailed === true) return 'hard'; // 开着、报错、且这一轮没落成包＝真故障
      if (err) return 'soft'; // 包落成了的附带提示 / 关着时留下的旧错：留证，不判红
      if (f.enabled === false) return 'soft'; // 开关关着：配置口味
      if (f.overdue === true) return 'soft';
      if (f.overdue === false) return 'pass';
      return 'unverified';
    },
    softKind(f, verdict) {
      // 读不出 / 算不出（verdict 已经是 unverified）＝**不知道**，绝不升红：与 disk 的「探不到」同口径。
      if (verdict === 'unverified') return 'unverified';
      const err = isObj(f) && typeof f.lastError === 'string' ? f.lastError.trim() : '';
      if (err) return 'signal'; // 机器给的信号（上轮落成了包但有附带提示）
      return 'config'; // 开关关着 / 超期线到了：都是人配出来的
    },
  },
  {
    id: 'disk',
    checkKey: 'disk',
    segment: 'data',
    label: '磁盘水位',
    source: '后端健康端点给的 disk 读数（同一把尺）；探不通时退回 statfs 自量，门槛读 OWLAGENT_DISK_* 同名环境变量',
    why: 'critical＝再写就可能丢东西，判红；low / tight 是水位提示，落软报。'
      + 'tight＝比率低但绝对量还宽裕（开发机常年如此），分级记 noise、STRICT 下也不升红；'
      + 'low 记 signal、STRICT 下升红。探不到（网络盘 / 容器挂载 / 老内核）一律未验——'
      + '绝不拿 0 冒充盘满，也绝不把「不知道」当成「坏了」去红。没见过的档位名同样落未验。',
    // ★ 这一句是**唯一一个把外来自由文本原样转出去的读数**：detail / from 由
    //   scripts/startup-check.mjs 的 readDiskFacts / statfsFacts 现造，注册表只负责包一层
    //   「…（来源：…）」。所以「改 statfsFacts 里那几句原话」这道闸对不出来——如实登记在文件尾
    //   闸⑧的【接不住的清单】里，由 startup-check.test.ts 的 disk 文案用例逐字钉。
    reading: (f) => `${f?.detail || '未知'}（来源：${f?.from || '未知'}）`,
    classify(f) {
      if (!isObj(f)) return 'unverified';
      if (f.known !== true) return 'unverified';
      switch (f.tier) {
        case 'critical':
          return 'hard';
        case 'low':
          return 'soft';
        case 'tight':
          return 'soft';
        case 'ok':
          return 'pass';
        default:
          return 'unverified'; // 没见过的档位名：未验，绝不落 pass
      }
    },
    softKind(f, verdict) {
      if (verdict === 'unverified') return 'unverified'; // 探不到＝不知道，STRICT 也不升红（disk-monitor 的既有口径）
      return isObj(f) && f.tier === 'tight' ? 'noise' : 'signal';
    },
  },
]);

/** id → 域。 */
export const domainById = (id) => HEALTH_DOMAINS.find((d) => d.id === id) || null;

/** 判一个域：经 settle 收口，任何入参都返回四值之一。域名不认识 → unverified（不认识不等于健康）。 */
export function classifyDomain(id, fact) {
  const d = domainById(id);
  if (!d) return 'unverified';
  try {
    return settle(d.classify(fact));
  } catch {
    // classify 抛了＝这条判据自己坏了，那就是「没验到」，绝不因为异常落成绿。
    return 'unverified';
  }
}

/**
 * 软报分级：只在判定是 soft / unverified 时才有意义（pass / hard 一律返回 null——
 * 免得有人拿分级当第二套判定用）。
 *
 * 2026-09-08 第 3 轮返工：unverified **不再无条件记 'unverified'**。
 * 上一版那条硬编码把「老格式锁」和「探不到磁盘」摁进了同一档，于是老格式锁在 STRICT 下不再升红
 * （覆盖面变小，违铁律 0）。现在交给域自己的 softKind(fact, verdict) 表态，
 * 域没写 / 写坏了 / 返回了不认识的档 → 按 verdict 兜底：unverified 兜成 'unverified'，soft 兜成 'signal'
 * （**往严了算**：soft 是「确实有事」，不知道该盯不该盯时按该盯算）。
 */
export function softKindOf(id, fact, verdict) {
  if (verdict !== 'soft' && verdict !== 'unverified') return null;
  const fallback = verdict === 'unverified' ? 'unverified' : 'signal';
  const d = domainById(id);
  // ★ 这一行是**快路径**，行为上与下面那处 catch 完全等价（域不认识 / 没写 softKind 时，
  //   直接调用会抛 TypeError，catch 同样落 fallback）。2026-09-08 变异实测：把它改成 `if (false)`，
  //   三份门禁 59/59 全绿——**任何黑盒用例都区分不了这两条路**，不是漏测，是冗余分支。
  //   留着是为了别拿异常当正常控制流（也省一次抛栈）。这条已如实登记在本轮报告的 notDone 里。
  if (!d || typeof d.softKind !== 'function') return fallback;
  try {
    const k = d.softKind(fact, verdict);
    return SOFT_KINDS.includes(k) ? k : fallback;
  } catch {
    return fallback;
  }
}

/** STRICT 下这条软报该不该升红。 */
export const strictWorthy = (kind) => STRICT_SOFT_KINDS.includes(kind);

/**
 * 这条真读数在**本次配置下**会不会让 scripts/startup-check.mjs 的退出码判红
 * （硬红，或 STRICT=1 下按分级会升红的软报）。
 *
 * 2026-09-09 收官轮新增，起因是复核实测的一个真机洞：伪造护栏原先在两处**各写各的判据**
 * （磁盘那处写 `real.tier === 'critical'`、备份那处写 `classifyDomain('backup', real) === 'hard'`），
 * 两处都只覆盖 `hard` 这一侧；而退出码里还有 `STRICT && soft.some(strictWorthy)` 那一支——
 * 于是非 --dry 的真机上 `FAKE_DISK=ok` / `FAKE_STATFS=zero` / `FAKE_BACKUP=ok` 照旧把
 * 「磁盘 low」「备份超期 40 天」这类**会判红的**读数压成绿，EXIT 由 1 变 0（复核 rv3p4 的 B/C/E 三跑）。
 * 所以判据收成这一处：**退出码怎么算，护栏就怎么问**（同一逻辑只留一处真源）。
 * 返回 false 只有一种含义——「这条读数在本次配置下确实不判红」，不是「我看不懂它」。
 */
export function wouldRedden(id, fact, strict) {
  const v = classifyDomain(id, fact);
  if (v === 'hard') return true;
  if (strict !== true) return false;
  return strictWorthy(softKindOf(id, fact, v));
}

/**
 * 纯函数取一句注册表文案：域不认识 / 没写这一支 / 写坏了（抛异常 / 返回的不是字符串）——
 * 一律回落成一句**显眼且指路**的兜底话（既不静默印空串，也绝不换成「一切正常」这类漂亮话：
 * 新域要是带着一句好话上了真机日志，那就是拿绿色冒充未补）。
 */
function textOf(id, fn, fact, what) {
  const dead = `（这个域没有对应的${what}——注册表里新加了域却没补 ${fn}）`;
  const d = domainById(id);
  if (!d || typeof d[fn] !== 'function') return dead;
  try {
    const s = d[fn](fact);
    return typeof s === 'string' ? s : dead;
  } catch {
    return dead;
  }
}

/** 一个域此刻的人话读数（面板、SKIP 路径的域行、数据面段的域行、软报/硬红正文共用这一句）。 */
export const domainReading = (id, fact) => textOf(id, 'reading', fact, '说法');
/** 非 SKIP 启动链段那一行的**名字**（T91 断言原话，逐字未改）。 */
export const chainAssertLabel = (id, fact) => textOf(id, 'assertLabel', fact, '断言原话');
/** 非 SKIP 启动链段那一行的**读数**（T91 那一份，与 domainReading 是两句不同的话，别混）。 */
export const chainAssertDetail = (id, fact) => textOf(id, 'assertDetail', fact, '断言读数');

/**
 * 启动链段「旧布尔键」与「四值判定」对不对得上（纯函数，两个方向都查）。
 * 一个域有两份判据：T91 起就有的布尔（决定退出码，语义一字未改）和本卡新加的四值（面板要显示的那半）。
 * 两份打架时读日志的人会各信各的一半，所以两个方向都要落一条软报：
 *   ① 布尔说过了、四值不是 pass ＝ 拿绿色冒充未验/未测；
 *   ② 布尔说不过、四值却判 pass ＝ 反过来的同一件事。
 * 返回 null＝对得上；否则返回一句写进软报的说明。
 * 布尔是 null（SKIP 路径没判）时一律返回 null——「没判」不是「打架」。
 *
 * ★ 方向②在**今天这套接线下端到端跑不出来**（2026-09-08 逐条试过）：
 *   四个启动链域的布尔与四值读的是同一批事实，boolean===false 蕴含 verdict≠pass——
 *   supervisor 那条尤其明显，lockVerdict 的 take===false 必然要求 alive===true（supervisor-policy.mjs:84）。
 *   所以它今天是一道**给日后接线改动准备的**闸，判据在这里、门禁在 health-domains.test.ts 上按纯函数验，
 *   而不是靠一条跑不出来的端到端夹具假装验过。
 */
export function chainMismatch(boolValue, verdict) {
  // ★ 这一行是**可读性守卫**，行为上与不写它完全等价（下面两条 === 比较对非布尔一律不成立，照样落到末尾 return null）。
  //   2026-09-08 第 6 轮变异实测：改成 `if (false) return null;` → 三份门禁 71/71 全绿；
  //   另跑 77 组入参（true/false/null/undefined/0/1/'true'/''/NaN/{}/[] × 四值 + undefined/null/'zzz'）
  //   逐组对比，**行为不同 0 组**——是等价变异，不是漏测。留着是为了把「没判 ≠ 打架」写在明面上。
  //   （同 softKindOf 里那条快路径的判例；已如实登记在本轮报告的 notDone 里。）
  if (boolValue !== true && boolValue !== false) return null;
  if (boolValue === true && verdict !== 'pass') return String(verdict);
  if (boolValue === false && verdict === 'pass') return `布尔判不过、四值判 ${verdict}——两份判据打架`;
  return null;
}

/** 一次判全部：facts 是 { 域名: fact }，返回 { 域名: 四值 }。缺 fact 的域落 unverified。 */
export function classifyAll(facts) {
  const out = {};
  for (const d of HEALTH_DOMAINS) out[d.id] = classifyDomain(d.id, isObj(facts) ? facts[d.id] : undefined);
  return out;
}

/**
 * startup-check 那行 JSON 里**不是健康域**的键：每一条都要写清为什么不是。
 * 门禁按这张名单 + 注册表做默认拒绝：两边都不在的键，当场红。
 */
export const CHECK_META_KEYS = Object.freeze([
  { key: 'pass', why: '汇总计数（启动链段过了几条），不是健康域' },
  { key: 'total', why: '汇总计数（启动链段共几条），不是健康域' },
  { key: 'chainPass', why: '汇总计数：启动链段过了几条' },
  { key: 'chainTotal', why: '汇总计数：启动链段共几条' },
  { key: 'dataPass', why: '汇总计数：数据面段过了几条' },
  { key: 'dataTotal', why: '汇总计数：数据面段共几条' },
  { key: 'verdicts', why: '六域四值判定的明细表（键本身过 auditJudgement，值按注册表逐域核对）' },
  { key: 'soft', why: '软报清单（打印 + 落 JSON；每条带 id 与分级 kind，id 过 auditJudgement）' },
  { key: 'hard', why: '硬红清单（机器自己坏了，SKIP 路径下也判红；id 过 auditJudgement）' },
  { key: 'skip', why: 'SKIP 原因（非 Windows / 未安装态 / 有意停止旗标），不是健康读数' },
  { key: 'lines', why: '本次打印出来的每一行 {id, text}（由注册表驱动生成；门禁拿 text 跟真实打印逐字比对、拿 id 过注册表）' },
  // ↓ 2026-09-09 收官轮新增的两个**对账真值**键（纯加法，只在 --dry 那一行 JSON 里）。
  //   闸⑧从「逐行认形状」改成「由真值现拼整份报告再逐字比对」之后，它需要这两样才算得出期望值：
  //   没有 facts 就算不出每一行的读数正文，没有 strict 就分不清 SKIP 汇总行该说哪一句。
  { key: 'facts', why: '本次采到的六域原始事实（闸⑧拿它现拼期望的每一行；判定也由它算，编了它 verdicts 当场对不上）' },
  { key: 'strict', why: 'OWLAGENT_STARTUP_CHECK_STRICT 本次开没开（SKIP 汇总行那句括注按它二选一），不是健康读数' },
]);

const metaKeySet = new Set(CHECK_META_KEYS.map((m) => m.key));
const checkKeySet = new Set(HEALTH_DOMAINS.filter((d) => d.checkKey).map((d) => d.checkKey));

/**
 * 默认拒绝闸①：startup-check 那行 JSON 的**每一个键**，要么是某个域的 checkKey，要么在 CHECK_META_KEYS。
 * 两边都不在＝unknown（新加了读数却没表态）。注册表里有 checkKey 却没出现在 JSON 里＝missing（断言被摘掉了）。
 * 入参是**运行时真实解析出来的键**，不是源码文本。
 */
export function auditCheckKeys(keys) {
  const seen = new Set(Array.isArray(keys) ? keys : []);
  const unknown = [...seen].filter((k) => !checkKeySet.has(k) && !metaKeySet.has(k));
  const missing = [...checkKeySet].filter((k) => !seen.has(k));
  return { unknown, missing };
}

/**
 * 默认拒绝闸②：健康面板 / GET /system/health 返回的每一个域 id，都要在注册表里；
 * 注册表里的每一项，也都要在面板上出现（双向覆盖——只数行数、只对名字都糊弄得过去）。
 */
export function auditPanelIds(ids) {
  const seen = new Set(Array.isArray(ids) ? ids : []);
  const known = new Set(HEALTH_DOMAINS.map((d) => d.id));
  const unknown = [...seen].filter((id) => !known.has(id));
  const missing = [...known].filter((id) => !seen.has(id));
  return { unknown, missing };
}

/**
 * GET /api/chat/system/health 回体的**顶层键**白名单（2026-09-08 第 3 轮返工新增）。
 * 上一版只审 domains[].id，往回体顶层塞一个 `memTier:'ok'` 实测三份门禁 44/44 全绿——
 * 而 startup-check 那行 JSON 的顶层键是有 auditCheckKeys 管的，两边不对称。
 * 每条都写清「它是什么」；不在这张表里的顶层键一律 unknown。
 */
export const HEALTH_RESPONSE_KEYS = Object.freeze([
  { key: 'ok', why: '这一整块读数验没验到（注册表读不到 / 一个域都没有 ⇒ false），不是某个域的判定' },
  { key: 'at', why: '采样时刻（毫秒），不是健康读数' },
  { key: 'registry', why: '注册表加载结果 {ok,count} 或 {ok:false,error}，说的是判据本身读没读到' },
  { key: 'domains', why: '六域读数明细（每项的 id 另过 auditPanelIds）' },
]);

const responseKeySet = new Set(HEALTH_RESPONSE_KEYS.map((m) => m.key));

/**
 * 默认拒绝闸④：健康读数接口回体的每一个顶层键，都要在 HEALTH_RESPONSE_KEYS 里登记；
 * 登记了却没出现的算 missing（回体被摘字段也红）。
 */
export function auditResponseKeys(keys) {
  const seen = new Set(Array.isArray(keys) ? keys : []);
  return {
    unknown: [...seen].filter((k) => !responseKeySet.has(k)),
    missing: [...responseKeySet].filter((k) => !seen.has(k)),
  };
}

/**
 * 默认拒绝闸③：判定结果里出现的**每一个 id** 都要在注册表里——
 * verdicts 的键、soft[] 的 id、hard[] 的 id，一处都不许绕过。
 * （上一版只审顶层键名；soft[] 本身就在那行 JSON 里，属于射程之内却漏掉：
 *   往 soft[] 里塞一条 {id:'memTier'} 实测 29/29 全绿，2026-09-08 返工补上。）
 * 没写 id、或 id 不是字符串的条目，一律折成一个认不出的名字 → 落进 unknown，绝不当成「没这条」放过。
 */
export function auditJudgement(j) {
  const ids = [];
  if (isObj(j) && isObj(j.verdicts)) ids.push(...Object.keys(j.verdicts));
  for (const bucket of ['soft', 'hard']) {
    const arr = isObj(j) && Array.isArray(j[bucket]) ? j[bucket] : [];
    for (const e of arr) {
      ids.push(isObj(e) && typeof e.id === 'string' && e.id ? e.id : `<${bucket}[] 里有一条没写 id>`);
    }
  }
  return auditPanelIds(ids);
}

// ══════ 默认拒绝闸⑤：**嵌套条目的键集**（2026-09-08 第 4 轮返工新增）══════
//
// 上面①~④审的都是「某一层的键名」。第 3 轮复核把同一条绕过样本往**下一层**挪，三处全穿：
//   · `memTier:'ok'` 加进 GET /system/health 的 `domains.map(d => ({...}))` 每一项 → 59/59 全绿；
//   · 加进回体的 `registry: { ok:true, count }` 子对象 → 59/59 全绿；
//   · 加进 scripts/startup-check.mjs 的 judge() 里 pushSoft 推的那个对象（soft[] 每一条）→ 59/59 全绿。
// 所以每一类**同构条目**都要有自己的键白名单，两侧用例拿它做 deep-equal 键集比对——
// 不是只看顶层，也不是只看 id。

/** GET /system/health 的 domains[] 每一项的键（面板一行读数）。 */
export const DOMAIN_ENTRY_KEYS = Object.freeze(['id', 'label', 'verdict', 'reading', 'source', 'why', 'at']);
/** 回体 registry 子对象**必有**的键。 */
export const REGISTRY_KEYS = Object.freeze(['ok']);
/** 回体 registry 子对象**可有**的键（成功给 count、失败给 error，二选一）。 */
export const REGISTRY_OPTIONAL_KEYS = Object.freeze(['count', 'error']);
/** startup-check 那行 JSON 里 soft[] 每一条的键。 */
export const SOFT_ENTRY_KEYS = Object.freeze(['id', 'kind', 'text']);
/** hard[] 每一条的键（硬红没有分级——它本来就红，不存在「升不升」）。 */
export const HARD_ENTRY_KEYS = Object.freeze(['id', 'text']);
/** lines[] 每一条的键（打印出来的一行：说的哪个域 + 原话）。 */
export const LINE_ENTRY_KEYS = Object.freeze(['id', 'text']);

/**
 * 默认拒绝闸⑤：一批**同构条目**的键集逐条双向比对。
 *   unknown  出现了白名单之外的键（新加读数没表态）——条目不是对象时折成一个认不出的名字，绝不放过；
 *   missing  白名单里 required 的键没出现（字段被摘掉了）。
 * 入参不是数组 ⇒ 一条都没审到 ⇒ 整份 required 都算 missing（绝不返回「干干净净」）。
 */
export function auditEntryKeys(entries, required, optional = []) {
  const req = Array.isArray(required) ? required : [];
  const allowed = new Set([...req, ...(Array.isArray(optional) ? optional : [])]);
  const unknown = new Set();
  const missing = new Set();
  if (!Array.isArray(entries)) {
    for (const r of req) missing.add(r);
    return { unknown: [], missing: [...missing] };
  }
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!isObj(e)) {
      unknown.add(`<第 ${i + 1} 条不是对象>`);
      for (const r of req) missing.add(r);
      continue;
    }
    const keys = Object.keys(e);
    for (const k of keys) if (!allowed.has(k)) unknown.add(k);
    for (const r of req) if (!keys.includes(r)) missing.add(r);
  }
  return { unknown: [...unknown], missing: [...missing] };
}

// ══════ 默认拒绝闸⑧：**打印出来的每一行**（2026-09-08 第 5 轮新增；2026-09-09 收官轮换判据形状）══════
//
// ── 这一轮为什么把判据整个换掉（不是再补几条规则）──
// 第 5~9 轮的打法是「复核找出 N 种绕过 → 补 N 条判据接住」。判据当时的形状是**逐维认**：
// 标记这一维有人管、条数这一维有人管、汇总行的数字这一维有人管……没列到的维度就是**静默放行**。
// 第 9 轮拿到了决定性证据：复核按「名字」这一维逐个入口造样本，15 条真注入 **9 条穿过去**，
// 最狠的一条真机日志上白纸黑字印出
//   `[startup-check] FAIL GET /api/health（端口 8787）一切正常，无需关注 · 不是 200 或连不上`
// ——判定跟它自己的名字当场打架，三份门禁 84/84 全绿。因为名字那一维当时只有一条
// `rest.startsWith(assertLabel)`，而 assertLabel 本身是个**截断的前缀**（`'GET /api/health（端口 '`），
// 前缀之后整段自由发挥。补完名字，还会有下一维。这是组合爆炸，不是「还差几个写法」。
//
// 所以这一轮把判据换成**没有第三条路**的形状：
//
//     读了受管值（＝打印给人看的每一行）的表达式
//         ├── ① 与「由真值现拼出来的那一行」逐字相等  → 合规
//         ├── ② 不相等（差一个字符也算）              → 报违例，人去看为什么
//         └── ✗ 「判据认不出所以放过」                ← 这一支在下面的实现里**不存在**
//
// 具体做法：`expectedReport(truth)` 拿真值把**这一趟本该打印的整份报告**现拼一遍
// （哪几行、什么顺序、每一行的标记 / 名字 / 读数 / 括注 / 尾巴，逐字），
// `auditLineShapes` 再拿它跟实际的 lines[] 做**逐条逐字**比对。
// 于是「伪造一行」「摘掉一行」「换个顺序」「就地改一个标记」「就地改一个字」
// **全部**落到同一条违例上——不是因为枚举到了这几种，是因为除了「一模一样」之外没有别的出口。
//
// ── 真值从哪来（这决定了这道闸到底在核对什么）──
// 不可再推导的输入只有五样：`facts`（本次采到的六域原始事实）、`chainBooleans`（T91 那四个布尔）、
// `skip` / `skipReason`、`strict`。其余（verdicts / soft / hard / counts / strayIds）都由这五样**现算**，
// 并与调用方给的那一份**互相对账**：两份对不上就判红，绝不挑一个信。
// 每一行的文字则来自注册表上那三个纯函数（`reading` / `assertLabel` / `assertDetail`）——
// scripts/startup-check.mjs 里已经**一句人话字面量都没有了**，改不动它。
//
// ══ 两张事实清单（一句总断言都不写）══
// 前三轮这里各写过一句「从此……」式的总断言，三轮**全部被复核当场证伪**
// （第 7 轮 13 条、第 8 轮 20 条、第 9 轮 4 条）。三次都是同一个动作：把「我没想到反例」
// 写成「不存在反例」。所以这里只写两张清单，一句总话都不写；
// 清单被一个反例补充是正常的，别再从这段话推断任何没列出来的结论。
//
// 【已知能接住的清单】（每一条都在 2026-09-09 收官轮真注入 scripts/startup-check.mjs 跑过三份门禁）：
//   L1 任意一行的**判定标记**被就地改一个字（PASS↔FAIL↔SKIP↔UNVERIFIED↔自造的 OK）
//   L2 任意一行的**名字**被改（含「前缀对、后面接一句好话」这种——第 9 轮 9 条穿过去的那一族）
//   L3 任意一行的**读数正文**被改（含 chainResults 的 detail 那一份平行文案——第 9 轮 T5）
//   L4 任意一行被**多贴**一条（域行 / 软报行 / `?` 行 / 各路汇总行，一视同仁）
//   L5 任意一行被**摘掉**一条
//   L6 行**顺序**被调换
//   L7 汇总行里的**数字**跟真值对不上；固定括注被改；SKIP 原话被改；
//      计数行尾巴那串「硬红 <域>、软报 <域>(<分级>)」被改或被摘
//   L8 `?` 行的键名跟它自己的 id 不符 / 尾巴被加字 / 被多贴一条
//   L9 SOFT 行的**正文**被改（那一段是 `<label>（<落差>）：<读数>`，三段逐字现拼）
//   L10 SKIP 汇总行那句括注在 STRICT 开着时印成「本次跳过·不算绿」（两副面孔按 strict 真值二选一）
//   L11 调用方给的 verdicts / soft / hard / counts / strayIds 与按 facts 现算的对不上
//   L12 真值本身缺一样 / 坏一样（一律判红，绝不「没法对账就跳过」）
//   L13 hard[] / soft[] 里某一条的 **text 不是字符串**（换成数 / 对象 / 键干脆不给 / 条目不是对象）
//      —— 2026-09-09 收官接力轮补的：上一版这一格的比对写成 `typeof g.text === 'string' && …`，
//      于是非字符串时**整条跳过**（真注入实测：judge() 推硬红时 `text: 0`，三份门禁 86/86 全绿）
//   L14 stray 清单逐条比（拼串同形 / 顺序调换 / 多一条少一条）——同一轮从「两边各拼成一根串再比」改来的
//
// 【已知接不住的清单】（真造过样本、确认穿得过去；写在这里就是「别拿它当盯住了」）：
//   ⓐ **注册表自己那几句文案**（每个域的 `label` / `reading` / `assertLabel` / `assertDetail`）：
//      这道闸和 report() 用的是同一份，改了两边一起变，对不出来。
//      这一维由 apps/backend/test/unit/health-domains.test.ts 的「注册表文案清单」用例
//      **逐支逐字**钉住（清单里列了哪几支就是哪几支）。
//   ⓑ **disk 域读数里的 detail / from 两段**：它们不是注册表写的，是
//      scripts/startup-check.mjs 的 readDiskFacts / statfsFacts 现造的自由文本，
//      注册表只负责包一层「…（来源：…）」。改那几句原话这道闸对不出来
//      （facts 变了、期望值跟着变）。由 startup-check.test.ts 的 disk 文案用例逐字钉。
//   ⓒ **facts 本身被改**：这道闸的期望值就是从 facts 现拼的，改了 facts 期望值跟着走。
//      但改 facts **不是「说谎」而是「真的换了读数」**——判定（verdicts）、软报硬红、退出码
//      会一起变，这道闸另有 L11 那条把三份现算结果互相对账。
//   ⓓ 这道闸**只审喂进来的 lines[]**。`emit()` 之外另开一条打印通道（裸 console.log）它看不见——
//      那一维由运行时「--dry 的 stdout 只准一行 JSON + stderr 与 lines[] 逐字相同」和源码级 AST 白名单管。
//   ⓔ 这道闸是**审计侧的独立重算**，与 scripts/startup-check.mjs 的 report() 是两份实现。
//      两边同时被改成同一句谎话，它对不出来（那要同时改两个文件的两处）。
//      两边**不小心**写岔了则是假红，由 startup-check.test.ts 那批端到端用例（每条真实路径各跑一趟）挡住。

/** 一行读数的前缀（人话行与那行机读 JSON 的分界就靠它）。 */
export const LINE_PREFIX = '[startup-check] ';

/**
 * 允许出现在行首的判定标记（`?`＝这个断言键没有对应的健康域）。
 * 收官轮起它不再是「判实际行合不合规」的判据（那件事由逐字比对做），而是**审计侧的自检**：
 * 现拼出来的期望行如果冒出一个表外的标记，说明注册表/渲染逻辑自己漂了 —— 当场判红。
 */
export const LINE_MARKS = Object.freeze(['PASS', 'FAIL', 'SKIP', 'SOFT', 'HARD', 'UNVERIFIED', '?']);

/**
 * 汇总行（id 为 null）的登记表。
 * 收官轮起它同样从「判实际行」挪到**审计侧自检**：现拼出来的每一条汇总行都必须落进
 * 登记在册的某一种、且每一种的条数等于 `want`。
 * 这么留着不是摆设——它是「渲染逻辑自己新增/摘掉一路汇总行」时唯一会当场红的地方
 * （只改 report() 由逐字比对捞，只改审计侧由这张表捞）。
 */
export const SUMMARY_LINE_FORMS = Object.freeze([
  {
    kind: 'skip',
    re: /^\[startup-check\] SKIP：\S/,
    want: (skip) => (skip ? 1 : 0),
    why: 'SKIP 行：非 Windows / 未安装态 / 有意停止旗标',
  },
  {
    kind: 'chain',
    re: /^\[startup-check\] 启动链 (?:\d+\/\d+|未验（(?:STRICT 已开 → 判失败|本次跳过·不算绿)）)$/,
    want: () => 1,
    why: '启动链段汇总（几条过了，或整段未验）',
  },
  {
    kind: 'data',
    re: /^\[startup-check\] 数据面 \d+\/\d+（任何平台、任何安装态都算）$/,
    want: () => 1,
    why: '数据面段汇总（任何平台、任何安装态都算）',
  },
  {
    kind: 'count',
    re: /^\[startup-check\] \d+ 条硬红（机器自己坏了，SKIP 路径下也判红）· \d+ 条软报（本次不判红·STRICT=1 时按分级升红：\d+ 条会升）/,
    want: () => 1,
    why: '硬红/软报计数行（三个数：硬红条数 · 软报条数 · STRICT 下会升红的条数）',
  },
  {
    kind: 'stray',
    re: /^\[startup-check\] 判定里出现了注册表没登记的读数：\S/,
    want: (skip, c) => (c.strayCount > 0 ? 1 : 0),
    why: '运行时默认拒绝闸③捞到 stray 时多印的那一行',
  },
]);

/**
 * 汇总行对账要的那八个数（**都是 scripts/startup-check.mjs 的 finish() 本来就有的量**）。
 * 收官轮起它们不再是「唯一真值」，而是**第二份账**：闸自己按 facts / chainBooleans 现算一份，
 * 两份逐个相等才算数。少一个 / 不是非负整数 ⇒ 当场判红。
 */
export const SUMMARY_COUNT_KEYS = Object.freeze([
  'chainPass', 'chainTotal', 'dataPass', 'dataTotal', 'hardCount', 'softCount', 'strictCount', 'strayCount',
]);

/**
 * 汇总行那八个数之外的对账真值。
 *   facts          本次采到的六域原始事实——**每一行的读数正文都由它现拼**（不可再推导的输入之一）；
 *   chainBooleans  {断言键: true|false|null}——非 SKIP 启动链段那几行的标记由它现拼（不可再推导）；
 *   strict         STRICT 开没开——SKIP 汇总行那句括注按它二选一（不可再推导）；
 *   skipReason     SKIP 那一行的原话（走 SKIP 才有；非 SKIP 必须是 null，不可再推导）；
 *   hard / soft    调用方那一份硬红/软报清单——与闸自己现算的那份**逐条对账**；
 *   strayIds       调用方那一份 stray 清单——同样逐条对账。
 * 缺一样 / 坏一样 ⇒ 当场判红，绝不悄悄跳过那几条检查。
 */
export const LINE_TRUTH_KEYS = Object.freeze([
  'facts', 'chainBooleans', 'strict', 'skipReason', 'hard', 'soft', 'strayIds',
]);

/**
 * 由真值**现拼出这一趟本该打印的整份报告**（闸⑧的期望值真源）。
 * 与 scripts/startup-check.mjs 的 judge() / report() / finish() 是**两份独立实现**——
 * 那是审计的本意（拿同一处计算去核对它自己等于没核对）；两边共用的只有注册表上那几个
 * 纯函数与文案，所以「一句人话在仓库里只写一遍」这条纪律没有破。
 *
 * @param truth { facts, chainBooleans, skip, skipReason, strict }
 * @returns { lines, verdicts, soft, hard, counts, strayIds }
 */
export function expectedReport(truth) {
  const t = isObj(truth) ? truth : {};
  const facts = isObj(t.facts) ? t.facts : {};
  const CB = isObj(t.chainBooleans) ? t.chainBooleans : {};
  const skip = t.skip === true;
  const strict = t.strict === true;
  const reason = typeof t.skipReason === 'string' ? t.skipReason : '';

  // ① 判定（与 classifyAll 同一处真源）
  const verdicts = {};
  for (const d of HEALTH_DOMAINS) verdicts[d.id] = classifyDomain(d.id, facts[d.id]);

  // ② 软报 / 硬红（正文三段现拼：label（落差）：读数）
  const soft = [];
  const hard = [];
  const pushSoft = (d, v, note) => soft.push({
    id: d.id,
    kind: softKindOf(d.id, facts[d.id], v) ?? 'signal',
    text: `${d.label}（${note}）：${domainReading(d.id, facts[d.id])}`,
  });
  for (const d of HEALTH_DOMAINS) {
    const v = verdicts[d.id];
    if (d.segment === 'data') {
      if (v === 'hard') hard.push({ id: d.id, text: `${d.label}：${domainReading(d.id, facts[d.id])}` });
      else if (v === 'soft' || v === 'unverified') pushSoft(d, v, v === 'soft' ? '软报' : '未验');
      continue;
    }
    const note = chainMismatch(CB[d.checkKey], v);
    if (note !== null) pushSoft(d, v, note);
  }

  // ③ 计数
  const chainKeys = Object.keys(CB);
  const dataDomains = HEALTH_DOMAINS.filter((d) => d.segment === 'data');
  const counts = {
    chainPass: chainKeys.filter((k) => CB[k] === true).length,
    chainTotal: chainKeys.length,
    dataPass: dataDomains.filter((d) => verdicts[d.id] === 'pass').length,
    dataTotal: dataDomains.length,
    hardCount: hard.length,
    softCount: soft.length,
    strictCount: soft.filter((s) => strictWorthy(s.kind)).length,
    strayCount: 0, // 下面算完 stray 再回填
  };

  // ④ 每一行
  const lines = [];
  const push = (id, text) => lines.push({ id, text });
  if (skip) {
    push(null, `${LINE_PREFIX}SKIP：${reason}`);
    for (const d of HEALTH_DOMAINS) {
      if (d.segment !== 'chain') continue;
      push(d.id, `${LINE_PREFIX}${String(verdicts[d.id]).toUpperCase()} ${d.label} · ${domainReading(d.id, facts[d.id])}`);
    }
    push(null, `${LINE_PREFIX}启动链 未验（${strict ? 'STRICT 已开 → 判失败' : '本次跳过·不算绿'}）`);
  } else {
    for (const d of HEALTH_DOMAINS) {
      if (d.segment !== 'chain') continue;
      const has = d.checkKey && Object.prototype.hasOwnProperty.call(CB, d.checkKey);
      const okv = has ? CB[d.checkKey] : undefined;
      const mark = okv === undefined || okv === null ? 'SKIP' : okv ? 'PASS' : 'FAIL';
      const name = has ? chainAssertLabel(d.id, facts[d.id]) : d.label;
      const detail = has ? chainAssertDetail(d.id, facts[d.id]) : domainReading(d.id, facts[d.id]);
      push(d.id, `${LINE_PREFIX}${mark} ${name} · ${detail}`);
    }
    push(null, `${LINE_PREFIX}启动链 ${counts.chainPass}/${counts.chainTotal}`);
  }
  // 登记在册、却没有对应健康域的断言键（新加了 chain 键却没在注册表表态）
  for (const k of chainKeys) {
    if (!HEALTH_DOMAINS.some((d) => d.checkKey === k)) {
      push(k, `${LINE_PREFIX}? ${k} · 这个断言键没有对应的健康域（注册表里没登记）`);
    }
  }
  for (const d of dataDomains) {
    push(d.id, `${LINE_PREFIX}${String(verdicts[d.id]).toUpperCase()} ${d.label} · ${domainReading(d.id, facts[d.id])}`);
  }
  push(null, `${LINE_PREFIX}数据面 ${counts.dataPass}/${counts.dataTotal}（任何平台、任何安装态都算）`);
  const dataIds = new Set(dataDomains.map((d) => d.id));
  for (const s of soft) if (!dataIds.has(s.id)) push(s.id, `${LINE_PREFIX}SOFT ${s.text}`);
  push(null, `${LINE_PREFIX}${hard.length} 条硬红（机器自己坏了，SKIP 路径下也判红）· ${soft.length} 条软报`
    + `（本次不判红·STRICT=1 时按分级升红：${counts.strictCount} 条会升）`
    + `${hard.length || soft.length ? '：' + [...hard.map((h) => `硬红 ${h.id}`), ...soft.map((s) => `软报 ${s.id}(${s.kind})`)].join('、') : ''}`);

  // ⑤ stray（运行时默认拒绝闸③：判定里出现了注册表没登记的读数）
  const strayIds = auditJudgement({
    verdicts,
    soft: [...soft, ...lines.filter((l) => l.id).map((l) => ({ id: l.id }))],
    hard,
  }).unknown;
  counts.strayCount = strayIds.length;
  if (strayIds.length) {
    push(null, `${LINE_PREFIX}判定里出现了注册表没登记的读数：${strayIds.join('、')}`
      + '——新加健康读数必须先在 scripts/health-domains.mjs 表态');
  }

  return { lines, verdicts, soft, hard, counts, strayIds };
}

/** 一行拆成 {mark, name, rest}；拆不出来就返回 null（只用来给违例说明加一句「差在哪」，不参与判定）。 */
function partsOf(text) {
  if (typeof text !== 'string' || !text.startsWith(LINE_PREFIX)) return null;
  const m = /^\[startup-check\] (\S+) (.*)$/.exec(text);
  if (!m) return null;
  const rest = m[2];
  const cut = rest.indexOf(' · ');
  return { mark: m[1], name: cut < 0 ? rest : rest.slice(0, cut), reading: cut < 0 ? '' : rest.slice(cut + 3) };
}

/** 两行差在哪（纯粹是给人读的一句话；判定早在逐字比对时下完了）。 */
function diffHint(got, want) {
  const a = partsOf(got);
  const b = partsOf(want);
  if (!a || !b) return '整行对不上';
  const parts = [];
  if (a.mark !== b.mark) parts.push(`判定标记（印的 ${a.mark}、真值 ${b.mark}）`);
  if (a.name !== b.name) parts.push(`名字（印的「${a.name}」、真值「${b.name}」）`);
  if (a.reading !== b.reading) parts.push(`读数（印的「${a.reading}」、真值「${b.reading}」）`);
  return parts.length ? parts.join('；') : '整行对不上';
}

/** 两份清单（[{id,kind?,text}]）逐条比对，返回一句说明或 null。 */
function listDiff(what, got, want, withKind) {
  if (!Array.isArray(got)) return `opts.${what} 不是数组——那份清单就没人核对，绝不当成「审过了」`;
  const fmt = (e) => (isObj(e) ? `${e.id}${withKind ? `(${e.kind})` : ''}：${e.text}` : JSON.stringify(e));
  if (got.length !== want.length) {
    return `opts.${what} 有 ${got.length} 条、按 facts 现算却是 ${want.length} 条——两份账打架，没法对账`
      + `（现算的是：${want.map(fmt).join(' ｜ ') || '（一条都没有）'}）`;
  }
  for (let i = 0; i < want.length; i += 1) {
    const g = got[i];
    const w = want[i];
    // ★ 2026-09-09 收官接力轮修的一条「第三条路」：上一版这里写的是
    //   `(typeof g.text === 'string' && g.text !== w.text)`——text **不是字符串**时
    //   （换成一个数 / 一个对象 / 键干脆不给），正文那一格的比对被**整条跳过**。
    //   真注入实测（scratchpad/p4end/out-e.json 的 D3）：把 judge() 推硬红的正文换成 `0`，
    //   三份门禁 86/86 全绿。那就是「认不出来所以放过」。
    //   现在分两步：先要求形状对（text 必须是字符串），再无条件逐字比。
    if (!isObj(g) || typeof g.text !== 'string') {
      return `opts.${what} 第 ${i + 1} 条不是 {id${withKind ? ', kind' : ''}, text:字符串} 形状：${JSON.stringify(g)}`
        + `——按 facts 现算这一条该是「${fmt(w)}」；正文不是字符串就没法逐字比，绝不当成「审过了」`;
    }
    if (g.id !== w.id || (withKind && g.kind !== w.kind) || g.text !== w.text) {
      return `opts.${what} 第 ${i + 1} 条是「${fmt(g)}」、按 facts 现算却是「${fmt(w)}」——两份账打架，没法对账`;
    }
  }
  return null;
}

/**
 * 默认拒绝闸⑧：把实际打印出来的 lines[] 跟**由真值现拼出来的整份报告**逐条逐字比对。
 * 返回 { bad: [] }＝逐字一致。
 *
 * @param lines    [{id, text}]（startup-check 的 report() 产出、或非 --dry 那一趟真实打印的行）
 * @param verdicts { 域名: 四值 }——调用方那一份，与按 facts 现算的那份对账
 * @param opts     { skip, counts（SUMMARY_COUNT_KEYS 那八个非负整数）,
 *                   facts / chainBooleans / strict / skipReason / hard / soft / strayIds（LINE_TRUTH_KEYS） }
 *
 * ★ **这个函数里没有「认不出所以放过」那一支。** 出口只有一个：`return { bad }`。
 *   bad 为空的**唯一**成因是「实际的每一行都与现拼出来的那一行逐字相等、且条数一致、
 *   且调用方给的五份账（verdicts / soft / hard / counts / strayIds）与现算的逐条相等」。
 *   一个从没见过的写法走到这个出口，只能是因为它印出来的东西**恰好就是该印的东西**——
 *   那不叫「没被认出来」，那叫合规。
 */
export function auditLineShapes(lines, verdicts, opts = {}) {
  const bad = [];
  const O = isObj(opts) ? opts : {};
  const skip = O.skip === true;

  // ── 第一段：真值完备性。缺一样 / 坏一样一律 push bad，绝不「没法对账就跳过那几条检查」──
  if (!isObj(O.facts)) bad.push('没给本次采到的事实（opts.facts）——每一行的读数正文就没法现拼，绝不当成「审过了」');
  if (!isObj(O.chainBooleans)) {
    bad.push('没给启动链段的布尔真值（opts.chainBooleans）——非 SKIP 那条路上的判定标记就没人核对，绝不当成「审过了」');
  } else {
    const wrong = Object.keys(O.chainBooleans).filter((k) => {
      const v = O.chainBooleans[k];
      return v !== true && v !== false && v !== null;
    });
    if (wrong.length) bad.push(`opts.chainBooleans 里的 ${wrong.join('、')} 不是 true / false / null——启动链段的标记没法对账`);
  }
  if (O.strict !== true && O.strict !== false) {
    bad.push('没给 STRICT 真值（opts.strict 只认 true / false）——SKIP 汇总行那句括注有两副面孔，没它就没人核对印的是哪一副');
  }
  if (skip) {
    if (typeof O.skipReason !== 'string' || !O.skipReason) bad.push('走的是 SKIP 路径，却没给 SKIP 那一行的原话真值（opts.skipReason）——那一行说什么就没人核对');
  } else if (O.skipReason !== null && O.skipReason !== undefined) {
    bad.push(`走的不是 SKIP 路径，opts.skipReason 却给了「${String(O.skipReason)}」——真值自己就自相矛盾，绝不拿它去对账`);
  }
  const rawCounts = O.counts;
  if (!isObj(rawCounts)) {
    bad.push('没给汇总行的对账真值（opts.counts）——汇总行里的数字就没人核对，绝不当成「审过了」');
  } else {
    const wrong = SUMMARY_COUNT_KEYS.filter((k) => !Number.isInteger(rawCounts[k]) || rawCounts[k] < 0);
    if (wrong.length) bad.push(`opts.counts 里的 ${wrong.join('、')} 不是非负整数——汇总行的数字没法对账`);
  }

  // ── 第二段：由真值现拼出这一趟本该打印的整份报告 ──
  const want = expectedReport({
    facts: O.facts, chainBooleans: O.chainBooleans, skip, skipReason: skip ? O.skipReason : null, strict: O.strict,
  });

  // 审计侧自检：现拼出来的每一行都得落进登记在册的形态里（渲染逻辑自己漂了，这里当场红）。
  {
    const seen = new Map(SUMMARY_LINE_FORMS.map((f) => [f.kind, 0]));
    for (const l of want.lines) {
      const p = partsOf(l.text);
      if (l.id === null) {
        const form = SUMMARY_LINE_FORMS.find((f) => f.re.test(l.text));
        if (!form) bad.push(`【审计侧自检】现拼出来的汇总行不是登记在册的任何一种：${l.text}`);
        else seen.set(form.kind, seen.get(form.kind) + 1);
      } else if (!p || !LINE_MARKS.includes(p.mark)) {
        bad.push(`【审计侧自检】现拼出来的这一行没有登记在册的判定标记：${l.text}`);
      }
    }
    for (const f of SUMMARY_LINE_FORMS) {
      const w = f.want(skip, want.counts);
      if (seen.get(f.kind) !== w) bad.push(`【审计侧自检】现拼出来的「${f.why}」有 ${seen.get(f.kind)} 条、登记表说该有 ${w} 条`);
    }
  }

  // ── 第三段：调用方给的五份账，与现算的那份逐条对账（两份打架就判红，绝不挑一个信）──
  {
    const givenV = isObj(verdicts) ? verdicts : null;
    if (!givenV) {
      bad.push(`没给判定表（verdicts）——按 facts 现算的是 ${JSON.stringify(want.verdicts)}，没法对账`);
    } else {
      const ids = [...new Set([...Object.keys(want.verdicts), ...Object.keys(givenV)])];
      for (const id of ids) {
        if (givenV[id] !== want.verdicts[id]) {
          bad.push(`verdicts 里的「${id}」是 ${JSON.stringify(givenV[id])}、按 facts 现算却是 ${JSON.stringify(want.verdicts[id])}`
            + '——判定跟事实打架，没法对账');
        }
      }
    }
    const dh = listDiff('hard', O.hard, want.hard, false);
    if (dh) bad.push(dh);
    const ds = listDiff('soft', O.soft, want.soft, true);
    if (ds) bad.push(ds);
    if (!Array.isArray(O.strayIds) || !O.strayIds.every((s) => typeof s === 'string' && s)) {
      bad.push('没给 stray 清单（opts.strayIds）——那一行报的是哪几个键就没人核对');
    } else if (O.strayIds.length !== want.strayIds.length
      || O.strayIds.some((s, i) => s !== want.strayIds[i])) {
      // ★ 收官接力轮：上一版是「两边各拼成一根串再比」（分隔符用的 NUL，实测别名不成立）。
      //   改成逐条比：“拼串同形”这一类可能性一次性没掉，顺带把源码里那个 NUL 字节去了
      //   （它让 grep 把整份 health-domains.mjs 当成二进制文件，以后每一轮审这份文件都要被它绊一下）。
      bad.push(`opts.strayIds 是「${O.strayIds.join('、') || '（空）'}」、按 facts 现算却是「${want.strayIds.join('、') || '（空）'}」——两份账打架`);
    }
    if (isObj(rawCounts)) {
      for (const k of SUMMARY_COUNT_KEYS) {
        if (Number.isInteger(rawCounts[k]) && rawCounts[k] !== want.counts[k]) {
          bad.push(`opts.counts.${k} 是 ${rawCounts[k]}、按 facts 与布尔真值现算却是 ${want.counts[k]}——两份账打架，没法对账`);
        }
      }
    }
  }

  // ── 第四段：逐条逐字比对。这里没有分类、没有白名单、没有「认不出」——只有「等」与「不等」──
  if (!Array.isArray(lines)) {
    bad.push('lines 不是数组——一行都没审到，绝不当成「干干净净」');
    return { bad };
  }
  const n = Math.max(lines.length, want.lines.length);
  for (let i = 0; i < n; i += 1) {
    const at = `第 ${i + 1} 行`;
    const g = lines[i];
    const w = want.lines[i];
    if (w === undefined) {
      bad.push(`${at} 是多印出来的：真值现拼出来一共只有 ${want.lines.length} 行，实测第 ${i + 1} 行还有「${isObj(g) ? String(g.text) : JSON.stringify(g)}」`
        + '——多一行就是有人在真行旁边贴了一条伪造的');
      continue;
    }
    if (g === undefined) {
      bad.push(`${at} 少印了：真值说这里该有「${w.text}」（id=${JSON.stringify(w.id)}），实测一个字都没有`
        + '——少一行就是有人把它整条摘了');
      continue;
    }
    if (!isObj(g) || typeof g.text !== 'string') {
      bad.push(`${at} 不是 {id, text} 形状：${JSON.stringify(g)}（真值说这里该是「${w.text}」）`);
      continue;
    }
    const gid = g.id === undefined ? null : g.id;
    if (gid !== w.id) {
      bad.push(`${at} 说的是哪个域对不上：实测 id=${JSON.stringify(gid)}、真值 id=${JSON.stringify(w.id)}——原话：${g.text}`);
    }
    if (g.text !== w.text) {
      bad.push(`${at} 跟真值现拼出来的那一行对不上（差在：${diffHint(g.text, w.text)}）\n`
        + `    实测：${g.text}\n    真值：${w.text}`);
    }
  }
  return { bad };
}
