/**
 * 对话侧栏的"友好时间"格式化：让用户一眼分清新旧、又不被冗长日期淹没。
 *  - 今天 → 「今天 HH:MM」
 *  - 昨天 → 「昨天 HH:MM」（跨月/跨年边界也对，靠 Date 自身归一）
 *  - 今年其它日 → 「M/D HH:MM」
 *  - 往年 → 「YYYY/M/D HH:MM」（补年份，避免攒久了"6/15"分不清是哪年）
 * now 可注入，便于离线测试（默认取当前时刻）。
 */
export function formatConvTime(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const pad = (x: number) => String(x).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === n.toDateString()) return `今天 ${hm}`;
  const y = new Date(n);
  y.setDate(y.getDate() - 1); // 昨天（Date 自动处理跨月/跨年）
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  if (d.getFullYear() === n.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  // 往年：补年份、省去时分——旧记录看日期足矣，也不挤爆侧栏那 66px 的时间槽（避免被截断）。
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** 全量时间戳到分钟（YYYY-MM-DD HH:MM）——版本时间线/数据面板等需要完整日期的场景共用（原 skillbackups 与 BigDataPanel 双头·2026-08-25 归一）。 */
export function formatFullTimeMin(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 北京时间「M/D HH:mm」短戳（不做今天/昨天亲和，只要紧凑准确的时刻——交付物/录屏/用量面板共用）。
 *  服务器时间戳是 UTC 毫秒：+8h 后按 UTC 读，任何机器时区都得北京时间（与服务器口径一致，绝不随浏览器时区飘）。
 *  原 DeliverablesPanel.fmtWhen / StudioPanel.fmtSavedAt / UsagePanel.fmtWhen 三份逐字节相同（2026-08-25 归一）；
 *  empty＝无时间戳时的占位（UsagePanel 用 '—'，其余默认 ''）。 */
export function formatBeijingMDMin(at: number, empty = ''): string {
  if (!at) return empty;
  const d = new Date(at + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
