/**
 * 运行日志「按天看」的日期逻辑（2026-09-20 用户：「可以选择任何日期，点选年月日，就像电脑系统的日期选择一样」）。
 *
 * 面板里那一排日期按钮换成了系统原生的日期选择器，于是「哪天有日志、前后一天是哪天、挑到没日志的那天怎么办」
 * 这些算法得有个**能被测试真跑**的去处——就是这里（面板只负责渲染，日期怎么算只在这一处，绝不各写一份）。
 *
 * 一律按**本机时区**的年月日算：日志文件名 app-YYYY-MM-DD.log 是后端按本机日期落的；
 * 这里若图省事用 toISOString（UTC）取「今天」，东八区从半夜到早上 8 点会整整差一天，
 * 打开面板看到的「今天」其实是昨天的日志。
 */

/** 文件名 app-YYYY-MM-DD.log → 'YYYY-MM-DD'；认不出返回空串（绝不猜）。 */
export function logDateOf(name: string): string {
  const m = /app-(\d{4}-\d{2}-\d{2})\.log$/.exec(name || '');
  return m ? m[1] : '';
}

/** 某一天的 'YYYY-MM-DD'（本机时区）——日期选择器与日志文件名用的就是这个写法。 */
export function dayKey(d: Date): string {
  const p = (x: number): string => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 一堆日志文件名 → 有日志的日期（升序、去重、认不出的丢掉）。 */
export function logDates(names: string[]): string[] {
  const set = new Set<string>();
  for (const n of names || []) {
    const d = logDateOf(n);
    if (d) set.add(d);
  }
  return [...set].sort();
}

/**
 * 前/后一天**确实有日志的**那天（中间没日志的空档自动跳过，绝不停在一个空白页上）。
 * 当前这天本身没有日志（刚在日历里挑了个空档）时，就往那个方向找最近的一天。到头了返回空串。
 */
export function stepDate(dates: string[], cur: string, dir: -1 | 1): string {
  const i = dates.indexOf(cur);
  if (i < 0) {
    const cand = dir < 0 ? [...dates].reverse().find((d) => d < cur) : dates.find((d) => d > cur);
    return cand || '';
  }
  const j = i + dir;
  return j >= 0 && j < dates.length ? dates[j] : '';
}

/** 离想看的那天最近、且确实有日志的一天（一样近取更早的那天）；一天都没有返回空串。 */
export function nearestDate(dates: string[], want: string): string {
  let best = '';
  let bestGap = Number.POSITIVE_INFINITY;
  for (const d of dates) {
    const gap = Math.abs(Date.parse(`${d}T00:00:00Z`) - Date.parse(`${want}T00:00:00Z`));
    if (gap < bestGap) {
      bestGap = gap;
      best = d;
    }
  }
  return best;
}

/** 挑到没有日志的那天时，如实说一句（绝不悄悄跳到别的日子冒充成你要的那天）。 */
export function noLogNote(want: string): string {
  return `${want} 这天没有运行日志——那天系统没开，或者日志已经按保留期清掉了。`;
}
