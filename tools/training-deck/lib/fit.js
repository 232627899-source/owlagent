// 估算文字占多大地方，自动选一个放得下的字号
//   宽度：中文一个字一个字号宽，英文、数字按半个多一点
//   换行：模拟真的排版——中文哪里都能断；英文单词、型号、数字（比如 SK-200、JS-M3000、1500+）不能从中间断，放不下就整个挪到下一行；
//         逗号句号这类标点不放在行首（会跟在上一行末尾）
function charW(ch) {
  const c = ch.codePointAt(0);
  return c >= 0x2e80 || /[“”‘’—…]/.test(ch) ? 1.0 : /[A-Z0-9%#@&]/.test(ch) ? 0.64 : ch === " " ? 0.3 : /[mwMW]/.test(ch) ? 0.8 : /[il.,:;'!|]/.test(ch) ? 0.3 : 0.52;
}
function widthIn(s, pt) { let w = 0; for (const ch of String(s)) w += charW(ch); return (w * pt) / 72; }
// 把一段文字切成“不能拆开”的小块：一个汉字、一个英文单词或型号、一个空格
function tokens(s) {
  return String(s).match(/[A-Za-z0-9][A-Za-z0-9\-+./%:_~·]*|\s+|[\u2e80-\uffff]|./gu) || [];
}
const NO_START = /^[，。、；：！？）》」』”’,.;:!?)\]%]/;
function linesOf(part, pt, boxW) { return layout(part, pt, boxW).lines; }
// 排一遍：返回行数，和最后一行有几个字（标点不算）
function layout(part, pt, boxW) {
  const max = boxW * 0.99 * 72 / pt;   // 一行能放多少“字宽”（和实际渲染比对过：550 段文字里 544 段行数估得一样）
  let lines = 1, cur = 0, prevCjk = null, lastChars = 0;
  for (const t of tokens(part)) {
    let w = 0; for (const ch of t) w += charW(ch);
    // 中文和英文、数字挨着时，排版软件会在中间自动加一点空隙
    const cjk = t.codePointAt(0) >= 0x2e80 || /^[“”‘’—…]$/.test(t); if (!/^\s+$/.test(t)) { if (prevCjk !== null && prevCjk !== cjk && cur > 0) w += 0.25; prevCjk = cjk; }   // 中文引号、破折号按全角算
    if (/^\s+$/.test(t)) { if (cur > 0) cur += w; continue; }
    const n = /[\u4e00-\u9fff]/.test(t) ? 1 : (/^[A-Za-z0-9]/.test(t) ? 2 : 0);   // 这一块算几个“字”（英文、数字串当两个）
    if (cur + w <= max || NO_START.test(t)) { cur += w; lastChars += n; continue; }   // 放得下，或者是不能放行首的标点：跟在这一行后面
    if (w > max) {   // 一个特别长的英文串：只能从中间断开
      let rest = w - (max - cur); lines += Math.ceil(rest / max); cur = rest % max || max; lastChars = 2; continue;
    }
    lines++; cur = w; lastChars = n;
  }
  return { lines, lastChars };
}
// 最后一行只剩一个字（“孤字”）
function orphan(s, pt, boxW) { const parts = String(s).split("\n"); const last = parts[parts.length - 1]; const r = layout(last, pt, boxW); return r.lines >= 2 && r.lastChars <= 1; }
function lineCount(s, pt, boxW) {
  return String(s).split("\n").reduce((n, part) => n + linesOf(part, pt, boxW), 0);
}
function heightIn(s, pt, boxW, ls = 1.25) { return (lineCount(s, pt, boxW) * pt * ls * 1.17) / 72; }
// 从 maxPt 往下试，直到放得下；放不下就用 minPt，并返回 overflow = true
function fit(s, boxW, boxH, maxPt, minPt, ls = 1.25) {
  for (let pt = maxPt; pt >= minPt; pt -= 0.5) if (heightIn(s, pt, boxW, ls) <= boxH) {
    // 放得下了；如果最后一行只剩一个字，试着把字号再调小一点点（最多 1.5 号），把那个字拉回上一行
    if (orphan(s, pt, boxW)) for (let q = pt - 0.5; q >= Math.max(minPt, pt - 1.5); q -= 0.5) if (!orphan(s, q, boxW) && heightIn(s, q, boxW, ls) <= boxH) return { pt: q, overflow: false };
    return { pt, overflow: false };
  }
  return { pt: minPt, overflow: heightIn(s, minPt, boxW, ls) > boxH };
}
module.exports = { widthIn, lineCount, heightIn, fit, orphan };
