/**
 * 极简 cron 匹配（5 段：分 时 日 月 周）——只为定时任务调度用，按**用户时区**判断"此刻是否到点"。
 *
 * 时区：本系统当前面向国内用户、统一北京时间（Asia/Shanghai，UTC+8、**无夏令时**），
 * 故用固定 +8 小时偏移取墙钟分量即正确（08 篇第 44 条"定时按用户时区"）。
 * 多时区/各角色独立时区是后续优化——届时把 OFFSET 换成按用户读时区即可，匹配逻辑不变。
 *
 * 支持字段语法：`*`、`N`、`A-B`、`A,B,C`、`*\/N`、`A-B/N`。覆盖常用预设（每天某点/每周某日/每 N 分钟/每小时）。
 */
const CST_OFFSET_MS = 8 * 3600 * 1000;

interface Parts {
  minute: number;
  hour: number;
  dom: number;
  month: number; // 1-12
  dow: number; // 0=周日 .. 6=周六
}

/** 取某 UTC 时刻对应的"北京时间"墙钟分量。 */
function cstParts(d: Date): Parts {
  const t = new Date(d.getTime() + CST_OFFSET_MS);
  return {
    minute: t.getUTCMinutes(),
    hour: t.getUTCHours(),
    dom: t.getUTCDate(),
    month: t.getUTCMonth() + 1,
    dow: t.getUTCDay(),
  };
}

function fieldMatch(field: string, value: number, min: number, max: number): boolean {
  if (field === '*') return true;
  for (const part of field.split(',')) {
    const step = /^(\*|\d+(?:-\d+)?)\/(\d+)$/.exec(part);
    if (step) {
      const n = parseInt(step[2], 10);
      if (!n) continue;
      let lo = min;
      let hi = max;
      if (step[1] !== '*') {
        const rng = step[1].split('-');
        lo = parseInt(rng[0], 10);
        hi = rng[1] !== undefined ? parseInt(rng[1], 10) : max;
      }
      if (value >= lo && value <= hi && (value - lo) % n === 0) return true;
      continue;
    }
    const rng = /^(\d+)-(\d+)$/.exec(part);
    if (rng) {
      if (value >= parseInt(rng[1], 10) && value <= parseInt(rng[2], 10)) return true;
      continue;
    }
    if (/^\d+$/.test(part) && parseInt(part, 10) === value) return true;
  }
  return false;
}

/** cron 是否匹配该时刻（按北京时间，精确到分钟）。 */
export function cronMatches(cron: string, d: Date): boolean {
  const p = (cron || '').trim().split(/\s+/);
  if (p.length !== 5) return false;
  const [mi, hr, dom, mon, dow] = p;
  const c = cstParts(d);
  if (!fieldMatch(mi, c.minute, 0, 59)) return false;
  if (!fieldMatch(hr, c.hour, 0, 23)) return false;
  if (!fieldMatch(mon, c.month, 1, 12)) return false;
  // 日(dom) 与 周(dow)：标准 cron 语义——两者都受限(非 *)时取"或"，否则都须满足。
  const domRestricted = dom !== '*';
  const dowRestricted = dow !== '*';
  const domOk = fieldMatch(dom, c.dom, 1, 31);
  // 周(dow)：标准 cron 里 7 与 0 都表示周日，而 getUTCDay() 只会给 0..6；
  // 故"周日"这天(c.dow===0)要同时用 0 和 7 去比对字段，才能命中写成 7 的周日
  // （如智能助手把「每周日」按标准 cron 生成 `* * * * 7`，或范围/清单里含 7 如 `5-7`）。
  // 否则这类任务界面显示「每周日」却永远不触发——静默漏跑。
  const dowOk = fieldMatch(dow, c.dow, 0, 6) || (c.dow === 0 && fieldMatch(dow, 7, 0, 7));
  if (domRestricted && dowRestricted) {
    if (!domOk && !dowOk) return false;
  } else if (!domOk || !dowOk) {
    return false;
  }
  return true;
}

/** 算出从 from 之后的下一次触发时刻（毫秒时间戳）；无效/一年内不触发则 undefined。 */
export function nextRun(cron: string, from: Date = new Date()): number | undefined {
  if (!(cron || '').trim()) return undefined;
  // 从下一整分开始逐分钟试，最多看一年（足够覆盖年内任何 cron；越界视为不触发）。
  const start = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  const LIMIT = 366 * 24 * 60;
  for (let i = 0; i < LIMIT; i++) {
    const t = new Date(start + i * 60000);
    if (cronMatches(cron, t)) return t.getTime();
  }
  return undefined;
}

/** 触发去重键：同一任务在同一分钟只触发一次（防 tick 抖动重复跑）。 */
export function fireKey(d: Date): string {
  const t = new Date(d.getTime() + CST_OFFSET_MS);
  return t.toISOString().slice(0, 16); // YYYY-MM-DDTHH:mm（北京时间）
}
