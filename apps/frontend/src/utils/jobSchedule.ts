/**
 * 定时任务「计划构造器」的一处真源小工具（供 JobsPanel 的预览与保存共用·同一逻辑只留一处）。
 *
 * 背景（诚实修一处会误导的预览）：新建/编辑任务时，用户只点「频率 + 几点几分」，底层由 buildCron 生成 cron；
 *   编辑已有任务时用 parseCron 把 cron 回填进选择器。但选择器只表达得了「每天/每周某天/每月某号/每小时/每隔几分钟」，
 *   而智能助手用自然语言建的任务可能是「每个工作日(0 9 * * 1-5)/周末/多个星期几/每 N 小时/每 N 天」——这些 parseCron
 *   认不出、只能回退成默认「每天 08:00」。此时若直接把 buildCron() 的结果当预览，就会把一条「每个工作日 09:00」的任务
 *   错显成「每天 08:00」；而保存逻辑其实是「没动选择器就保留原计划」，于是预览与真正会保存/已保存的计划自相矛盾，
 *   还可能诱导用户以为计划错了而去动选择器、把工作日约束悄悄改没。
 *
 * 修法：让「预览」与「保存」都用同一处 effectiveJobCron 计算「即将保存的计划」——
 *   编辑中且没动过选择器且有原计划 → 就是原计划（预览据此显示的就是真实计划）；否则用选择器生成的 cron。
 *   这样预览永远等于真正会保存的那条计划，绝不再把没表达出来的 AI 计划错显成默认值。
 */

/** 计算「点保存时真正会写下的 cron」：编辑中且未动选择器且有原计划则保留原计划，否则用选择器生成的 builtCron。 */
export function effectiveJobCron(opts: {
  /** 是否处于编辑已有任务（而非新建）。 */
  editing: boolean;
  /** 用户是否动过频率/时间选择器。 */
  schedTouched: boolean;
  /** 编辑时记下的原计划 cron（新建为空）。 */
  origSchedule: string;
  /** 选择器当前生成的 cron。 */
  builtCron: string;
}): string {
  const orig = (opts.origSchedule || '').trim();
  if (opts.editing && !opts.schedTouched && orig) return orig;
  return opts.builtCron;
}

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEK_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/**
 * 把 5 段 cron 翻成人话（供 JobsPanel 的「计划预览」与任务列表共用·同一逻辑只留一处）。
 * 覆盖常见情形，含智能助手用自然语言生成、可视化选择器表达不了的：每 N 小时 / 每 N 天 / 每年某月某号 /
 * 工作日 / 周末 / 多个星期几；实在解析不了才原样把 cron 显示出来（宁可露原文也绝不错译成别的计划）。
 */
export function humanSchedule(cron: string, locale = 'zh-CN'): string {
  const en = locale === 'en';
  const tw = locale === 'zh-TW';
  const week = en ? WEEK_EN : tw ? WEEK.map(label => label.replace('周', '週')) : WEEK;
  const hour = tw ? '小時' : '小时';
  const dateSuffix = tw ? '日' : '号';
  const interval = (n: string, unit: string) => Number(n) === 1 ? 'Every ' + unit : 'Every ' + n + ' ' + unit + 's';
  const s = (cron || '').trim();
  if (!s) return en ? 'Manual only' : tw ? '僅手動執行' : '仅手动运行';
  const p = s.split(/\s+/);
  if (p.length !== 5) return s;
  const [mi, hr, dom, mon, dow] = p;
  const hm = (h: string, m: string) =>
    `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const numMi = /^\d+$/.test(mi);
  // 每 N 分钟
  const everyMin = /^\*\/(\d+)$/.exec(mi);
  if (everyMin && hr === '*' && dom === '*' && mon === '*' && dow === '*')
    return en ? interval(everyMin[1], 'minute') : `每 ${everyMin[1]} ${tw ? '分鐘' : '分钟'}`;
  // 每小时（整点 / 第 N 分）
  if (numMi && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    if (en) return mi === '0' ? 'Every hour on the hour' : `Every hour at minute ${Number(mi)}`;
    return mi === '0' ? (tw ? '每小時整點' : '每小时整点') : `每${hour}第 ${Number(mi)} 分`;
  }
  // 每 N 小时（小时位写成 */N）
  const everyHr = /^\*\/(\d+)$/.exec(hr);
  if (numMi && everyHr && dom === '*' && mon === '*' && dow === '*') {
    if (en) return interval(everyHr[1], 'hour') + (Number(mi) === 0 ? '' : ` at minute ${Number(mi)}`);
    return Number(mi) === 0 ? `每 ${everyHr[1]} ${hour}` : `每 ${everyHr[1]} ${hour}（第 ${Number(mi)} 分）`;
  }
  // 定点时刻的各种重复
  if (numMi && /^\d+$/.test(hr)) {
    const t = hm(hr, mi);
    const everyDom = /^\*\/(\d+)$/.exec(dom);
    if (everyDom && mon === '*' && dow === '*')
      return en ? `${interval(everyDom[1], 'day')} at ${t}` : `每 ${everyDom[1]} 天 ${t}`;
    // 每年某月某号：月份位是具体数字（如智能助手把「每年 6 月 15 号」建成 `0 9 15 6 *`）＝一年只这一天，
    //   后端 cronMatches 会按 month 过滤 → 必须说「每年 M 月 D 号」，绝不能吞掉月份约束错显成「每月」（那是"月月都跑"，天差地别）。
    if (/^\d+$/.test(dom) && /^\d+$/.test(mon) && dow === '*') {
      if (en) {
        const month = MONTH_EN[Number(mon) - 1];
        return month ? `Every ${month} ${Number(dom)} at ${t}` : s;
      }
      return `每年 ${Number(mon)} 月 ${Number(dom)} ${dateSuffix} ${t}`;
    }
    // 真正的「每月某号」＝月份位为 *；月份位若是清单/范围等表达不周全的，落到末尾原样露 cron，也绝不谎称「每月」。
    if (/^\d+$/.test(dom) && mon === '*' && dow === '*')
      return en ? `Day ${Number(dom)} of every month at ${t}` : `每月 ${Number(dom)} ${dateSuffix} ${t}`;
    if (dom === '*' && mon === '*') {
      if (dow === '*') return en ? `Daily at ${t}` : `每天 ${t}`;
      if (/^\d$/.test(dow)) {
        const day = week[Number(dow) % 7];
        return en ? `Every ${day} at ${t}` : `每${day} ${t}`;
      }
      if (dow === '1-5') return en ? `Weekdays at ${t}` : `每${tw ? '個' : '个'}工作日 ${t}`;
      const dowRange = /^([0-6])-([0-6])$/.exec(dow);
      if (dowRange && Number(dowRange[1]) < Number(dowRange[2])) {
        const start = week[Number(dowRange[1])], end = week[Number(dowRange[2])];
        return en ? `${start}–${end} at ${t}` : `每${start}至${end} ${t}`;
      }
      if (/^[0-7](,[0-7])*$/.test(dow)) {
        const set = new Set(dow.split(',').map((d) => Number(d) % 7));
        if (set.size === 2 && set.has(0) && set.has(6)) return en ? `Weekends at ${t}` : `每${tw ? '週' : '周'}末 ${t}`;
        const names = [...set].sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b)).map((d) => week[d]);
        return en ? `${names.join(', ')} at ${t}` : `每${names.join('、')} ${t}`;
      }
    }
  }
  return s;
}
