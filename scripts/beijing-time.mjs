/**
 * P12 · 北京时间工具链唯一真源（2026-09-06）
 *
 * 为什么要有这份东西：开发机的系统时区不是北京（实测 `tzutil /g` ＝ `Pacific Standard Time_dstoff`，
 * 固定 −8），于是 git 提交里钉死的作者偏移是 −0800；同一批提交，太平洋日期与北京日期有大半会差一天。
 * 报表工具链（编号状态表 / 一页纸 / 纸面日期闸）若各自按机器本地时区渲染，同一份仓库在用户那台
 * 北京时区的机器上跑出来就是另一张表。**这份文件把「北京」这把尺收成一处真源**，谁要日期就来这儿取。
 *
 * **作用域：只管开发/报表工具链；产品运行时一个字都没动。**——这是本卡的作用域声明，
 * 不是「产品与机器时区无关」那种总断言（那种话没验过就不许写，理由见下面 gitEnv() 的注释）。
 * 产品里确有依赖机器本地时区的地方，逐条列在这儿，省得后人读到这段就去「顺手统一」：
 *   · 与机器时区无关的（本文件与它们同一把尺）：`apps/backend/src/jobs/cron.ts` 的 `CST_OFFSET_MS`
 *     固定 +8 偏移 + 全程 `getUTC*`；同款尺还在 `browser/dycrawl.ts`、`usage/store.ts`、
 *     前端 `utils/datetime.ts` 等处。
 *   · 已知**依赖机器本地时区**的两处（都别顺手改成北京）：
 *     ① `apps/backend/src/core/logger.ts` 的 `dayKey()`（`getFullYear/getMonth/getDate`）——按天日志名
 *        `app-YYYY-MM-DD.log` 用的是机器本地日期。**这是有意的**：一来与用户所见时间一致，二来
 *        `scripts/verify.mjs` 的 T152「生产日志零新增」闸也按机器本地日期拼同一个文件名，两边必须同源；
 *        单把 logger 改成北京，那道闸就会去读一个不存在的文件名＝永远读到 0 行的假绿。
 *     ② `engine/owlagent_engine/rpa/weekly.py` 的 `_week_window()` 自己就写着「本地时区」——在这台
 *        固定 −8 的开发机上，它算的「上周」比北京口径偏 16 小时。跨时区用户的周报该按谁的周，
 *        要用户定（本轮由主控汇总进 `docs/decisions.md`；台账里目前还没有这一条），本卡不擅自动。
 *
 * 四组实测（2026-09-06 本机 Windows 11 / Node v24.15.0 / Git for Windows，逐条跑过才敢写）：
 *   ① `TZ=Asia/Shanghai git log --date=format-local:…` → 仍是 04:50（＝机器本地 −8）    **对 git 无效**
 *   ② `TZ=CST-8        git log --date=format-local:…` → 20:50（＝北京）                 **对 git 有效**
 *   ③ `TZ=Asia/Shanghai node -e "new Date().getTimezoneOffset()"` → 480（还是 −8）      **对 Node 无效**
 *   ④ `TZ=CST-8        node -e "new Date().getTimezoneOffset()"` → 0（被当成 UTC）      **对 Node 有害**
 * 结论就是本文件的两条腿：**git 侧只用 POSIX 串 `CST-8` 且只用于渲染；Node 侧永不吃 TZ，一律偏移法。**
 * （POSIX 的符号与直觉相反：`CST-8` ＝ UTC+8。IANA 名 `Asia/Shanghai` 在这条链路上会被静默忽略，
 *   写了像是做了、其实什么都没变——这是最容易骗过自己的一种「假修复」。）
 *
 * 全文件只用 `getUTC*`，一处 `Intl` / 时区名都没有：不依赖 ICU 数据、不赌打包版 Node 是不是 small-icu，
 * 任何机器上喂同一个毫秒数就得同一个答案。
 */

/** 北京＝UTC+8、无夏令时，故取墙钟分量用固定偏移即正确。与 apps/backend/src/jobs/cron.ts 的 CST_OFFSET_MS 同一把尺。 */
export const BJ_OFFSET_MS = 8 * 3600 * 1000;

/** git 侧的时区串。只能是 POSIX 形式（见文件头实测①②），且**只用于渲染，绝不用于改写历史**。 */
export const GIT_TZ = 'CST-8';

const DAY_MS = 86400000;

/**
 * 给 `execFileSync('git', …)` 用的环境。
 *
 * 为什么要展开 `base`（默认 `process.env`）而不是只传 `{ TZ }`：
 *   本机实测「只传 TZ」时 git 照样拉得起来（Windows 上 Node 先按父进程 PATH 解析可执行文件再 spawn），
 *   所以**不要**把「不展开就找不到 git」当理由写在这儿——那是没验过的话。
 *   真实理由是别的三条：① 保住 `GIT_*`（GIT_DIR / GIT_CONFIG_* / 凭据助手等）不被抹掉；
 *   ② 保住 HOME/USERPROFILE，否则读不到用户级 git 配置；③ 不去赌别的机器、别的 Node 版本、
 *   别的 shell 是不是同一套解析顺序。展开一次的代价是零，赌输一次的代价是一条静默错掉的报表。
 */
export const gitEnv = (base = process.env) => ({ ...base, TZ: GIT_TZ });

/** 毫秒 → 北京日期 `YYYY-MM-DD`。 */
export function bjDate(ms = Date.now()) {
  return new Date(ms + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

/** 毫秒 → 北京日期时间 `YYYY-MM-DD HH:MM`。 */
export function bjDateTime(ms = Date.now()) {
  return new Date(ms + BJ_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

/** 内部：把毫秒对齐到「北京当天 00:00」对应的 UTC 毫秒，之后一律按 UTC 读数就是北京墙钟。 */
function bjMidnightUtc(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** 内部：ISO 星期几，周一＝0 … 周日＝6（绝不用本地 getDay()）。 */
function bjIsoDow(ms) {
  return (new Date(ms + BJ_OFFSET_MS).getUTCDay() + 6) % 7;
}

const ymd = (utcMs) => new Date(utcMs).toISOString().slice(0, 10);

/**
 * 北京周（**周一起点、周日收尾**）的起止日期串。
 * 用偏移后的 `getUTCDay()` 判周几——用本地 `getDay()` 的话，太平洋机器上周一凌晨的提交会掉到上一周去。
 */
export function bjWeekRange(ms = Date.now()) {
  const monday = bjMidnightUtc(ms) - bjIsoDow(ms) * DAY_MS;
  return { mondayDate: ymd(monday), sundayDate: ymd(monday + 6 * DAY_MS) };
}

/**
 * 北京周编号 `YYYY-Www`（ISO 8601）。
 * ISO 的年份由**当周周四**决定（跨年那一周归谁，全看周四落在哪一年），所以先归到周四再算。
 */
export function bjWeekId(ms = Date.now()) {
  const thu = bjMidnightUtc(ms) + (3 - bjIsoDow(ms)) * DAY_MS;
  const year = new Date(thu).getUTCFullYear();
  const week = Math.floor((thu - Date.UTC(year, 0, 1)) / DAY_MS / 7) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * `YYYY-Www` → 该周的北京起止日期串（`bjWeekRange` 的逆运算，两者对同一周必须给同一个答案）。
 * ISO 口径：第 1 周＝含 1 月 4 日的那一周。取不出编号时返回 null（调用方自己决定怎么如实报）。
 */
export function weekIdRange(weekId) {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(weekId ?? '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (week < 1 || week > 53) return null;
  const jan4 = Date.UTC(year, 0, 4);
  const mondayW1 = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
  const monday = mondayW1 + (week - 1) * 7 * DAY_MS;
  // 反算完再正算一次核对：ISO 年只有 52 或 53 周，`week ≤ 53` 挡不住**那一年不存在的第 53 周**——
  // 实测 weekIdRange('2027-W53') 会落到 2028-01-03，而那一周的真身是 2028-W01。不核对就会出一张
  // 标题写着甲周、取数取的是乙周的纸，看的人一点察觉不到。宁可返回 null 让调用方报错。
  // （`monday` 是「北京当天 00:00 渲染成 UTC」的毫秒，减回 8 小时才是那一刻的真实时间戳。）
  if (bjWeekId(monday - BJ_OFFSET_MS) !== `${year}-W${String(week).padStart(2, '0')}`) return null;
  return { mondayDate: ymd(monday), sundayDate: ymd(monday + 6 * DAY_MS) };
}
