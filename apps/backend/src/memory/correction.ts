import { tokenize, coverage } from './text-match.js';

/**
 * 记忆·「改口」认定（2026-09-15 优化盘点·从 store.ts 拆出的纯函数族·离线可测）。
 *
 * 近义写入闸（#436）只问「像不像」：用户说「报价从 88 改成 98 元」，新旧两句像得很（本地嵌入余弦 0.96），
 * 于是新值被当成重复**吞掉**、回执却说「我记住了」，之后照旧按 88 答——改电话、改日期、改交付格式同病。
 * 这里多问一句「关键事实变没变」：变了就是新信息，照记；骨架还对得上（同一件事）才把旧值标「已更正」（留档不删、不再注入）。
 */

function toHalfDigits(s: string): string {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/**
 * 关键事实词元，分两档：
 *   strong＝值本身：阿拉伯数字串（含小数/千分位/时刻）、星期几、中文数字+日期金额单位；
 *   weak  ＝英文词（Word/PPT/邮箱网址片段）——常常只是同一个东西的另一种叫法（LOGO＝标志、PPT＝幻灯片）。
 */
export function factTokens(s: string): { strong: Set<string>; weak: Set<string> } {
  const t = toHalfDigits(s || '').toLowerCase();
  const strong = new Set<string>();
  const weak = new Set<string>();
  for (const m of t.match(/\d+(?:[.,:：]\d+)*/g) || []) strong.add(m.replace(/,/g, '').replace(/：/g, ':'));
  for (const m of t.match(/(?:周|星期|礼拜)[一二三四五六日天]/g) || []) strong.add('周' + m.slice(-1).replace('天', '日'));
  for (const m of t.match(/[零〇一二两三四五六七八九十百千万]+(?=[月号日年元块岁])/g) || []) strong.add(m);
  for (const m of t.match(/[a-z][a-z0-9+#._@-]*/g) || []) if (m.length >= 2) weak.add(m);
  return { strong, weak };
}

/** 「改口」的常见说法：挖掉它们再比骨架（「报价是 88 元」与「报价改成 98 元」说的是同一件事）。 */
const CORRECTION_WORDS = /(?:已经|已)?(?:改成|改为|改到|改回|改用|换成|换为|换到|换回|换用|更新为|更正为|调整为|调整到|变成|变为|现在是|不再是|其实是|应该是|应为)/g;
/** 挖骨架时顺手去掉的虚字（只影响比骨架，不碰任何存储文本）。 */
const FILLER_CHARS = /[是的了为在要请把将和与及又再还]/g;
/** 骨架双向覆盖都≥此值才算「同一件事」——宁严勿松：对不上只照记新值、绝不误标旧值（「我的手机号」≠「我老婆的手机号」）。 */
const CORRECTION_SKELETON = 0.6;

function skeletonTokens(s: string): Set<string> {
  const t = toHalfDigits(s || '')
    .replace(/\d+(?:[.,:：]\d+)*/g, ' ')
    .replace(/(?:周|星期|礼拜)[一二三四五六日天]/g, ' ')
    .replace(/[零〇一二两三四五六七八九十百千万]+(?=[月号日年元块岁])/g, ' ')
    .replace(/[A-Za-z][A-Za-z0-9+#._@-]*/g, ' ')
    .replace(CORRECTION_WORDS, ' ')
    .replace(FILLER_CHARS, '');
  return new Set(tokenize(t));
}

const minus = (a: Set<string>, b: Set<string>): string[] => [...a].filter((x) => !b.has(x));

/**
 * 候选（AI 要自动记的新句）与一条**意思相近**的既有记忆比：
 *   'duplicate'  ＝新句没带出任何新的关键事实（同一件事换个说法）→ 不自动记（#436 原口径）；
 *   'correction' ＝关键事实有增有删、且骨架对得上（同一件事、值变了）→ 照记新值，旧值标「已更正」；
 *   'addition'   ＝带出了新事实，但不是「同一件事改值」（只多不少的补充 / 骨架对不上）→ 照记新值，旧值原样有效。
 * 英文词只在「两句都用英文词指这件事」时才算值的变化（Word→PPT）；一边有一边没有（LOGO / 标志）只是换了叫法。
 */
export function correctionVerdict(oldText: string, newText: string): 'duplicate' | 'correction' | 'addition' {
  const o = factTokens(oldText);
  const n = factTokens(newText);
  const added = [...minus(n.strong, o.strong), ...(o.weak.size ? minus(n.weak, o.weak) : [])];
  if (!added.length) return 'duplicate';
  const removed = [...minus(o.strong, n.strong), ...(n.weak.size ? minus(o.weak, n.weak) : [])];
  if (!removed.length) return 'addition';
  const a = skeletonTokens(oldText);
  const b = skeletonTokens(newText);
  return a.size > 0 && b.size > 0 && coverage(a, b) >= CORRECTION_SKELETON && coverage(b, a) >= CORRECTION_SKELETON ? 'correction' : 'addition';
}

/** 注入 / 近义比对视图：剔掉「已被更正」的条目；一条都没有时原样返回同一份数组（逐字节零回归）。 */
export function liveItems<T extends { supersededAt?: number }>(list: T[]): T[] {
  return list.some((it) => it.supersededAt) ? list.filter((it) => !it.supersededAt) : list;
}

/** 在一类记忆里把指定旧值标上「已更正」（按 at+正文 精确定位·同毫秒批量写入会撞 at·#434 同款消歧）。返回标了几条。 */
export function markSuperseded<T extends { at: number; text: string; supersededAt?: number }>(
  list: T[],
  olds: Array<{ at: number; text: string }>,
  now: number,
): number {
  let n = 0;
  for (const o of olds) {
    const it = list.find((x) => x.at === o.at && x.text === o.text && !x.supersededAt);
    if (it) {
      it.supersededAt = now;
      n += 1;
    }
  }
  return n;
}
