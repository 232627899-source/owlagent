// 从 LOGO 里取品牌色，配出整套 PPT 的颜色
const sharp = require("sharp");

const hex = (r, g, b) => [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("").toUpperCase();
const rgb = (h) => { const n = parseInt(h, 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
function hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function fromHsl(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360; const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  return hex(f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255);
}
const lum = (h) => { const c = rgb(h).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
// 用作文字和细线的颜色要在白底上看得清：对比度不够就一点点调深
function textSafe(h, min = 3.2) { let [H, S, L] = hsl(...rgb(h)); let c = h; for (let i = 0; i < 40 && contrast(c, "FFFFFF") < min; i++) { L -= 0.02; c = fromHsl(H, S, L); } return c; }

async function logoPalette(file) {
  const { data } = await sharp(file).resize(96, 96, { fit: "inside" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const bins = Array.from({ length: 24 }, () => ({ n: 0, r: 0, g: 0, b: 0 })); let dark = { n: 0, r: 0, g: 0, b: 0 }, opaque = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]]; if (a < 200) continue; opaque++;
    if (Math.min(r, g, b) > 232) continue;                          // 白
    const [H, S, L] = hsl(r, g, b);
    if (S < 0.25 || L < 0.12 || L > 0.9) { if (L < 0.45) { dark.n++; dark.r += r; dark.g += g; dark.b += b; } continue; }   // 黑、灰
    const k = Math.floor(H / 15) % 24; bins[k].n++; bins[k].r += r; bins[k].g += g; bins[k].b += b;
  }
  const ranked = bins.map((x, k) => ({ ...x, k })).filter(x => x.n > 0).sort((a, b) => b.n - a.n);
  const colorOf = (x) => hex(x.r / x.n, x.g / x.n, x.b / x.n);
  if (!ranked.length || ranked[0].n < Math.max(20, opaque * 0.03)) {   // 黑白灰的 LOGO：用深色做主色，配一个稳重的蓝
    const base = dark.n ? hex(dark.r / dark.n, dark.g / dark.n, dark.b / dark.n) : "2B3A55";
    const [H, S] = hsl(...rgb(base));
    return { primary: textSafe(S < 0.15 ? "2B3A55" : base), secondary: "1677D2", source: "LOGO 是黑白灰，用深色配蓝色", mono: true };
  }
  // 相邻的色块合并（比如同一种红分在两个格子里）
  const top = ranked[0]; const merged = ranked.filter(x => Math.min(Math.abs(x.k - top.k), 24 - Math.abs(x.k - top.k)) <= 1);
  const sum = merged.reduce((a, x) => ({ n: a.n + x.n, r: a.r + x.r, g: a.g + x.g, b: a.b + x.b }), { n: 0, r: 0, g: 0, b: 0 });
  const primary = colorOf(sum);
  const second = ranked.find(x => Math.min(Math.abs(x.k - top.k), 24 - Math.abs(x.k - top.k)) >= 3 && x.n >= top.n * 0.08);
  const secondary = second ? colorOf(second) : primary;
  return { primary: textSafe(primary), secondary: textSafe(secondary), source: second ? "LOGO 里的两种颜色" : "LOGO 的主色", mono: false, twoFromLogo: !!second };
}


// ---------- 深色高级风用到的 ----------
const DARK_BG = "0C121F";
// 放在深色底上要够亮：亮度不够就一点点调亮
function onDark(h, min = 4.5) { let [H, S, L] = hsl(...rgb(h)); let c = h; for (let i = 0; i < 50 && contrast(c, DARK_BG) < min; i++) { L = Math.min(0.92, L + 0.02); S = Math.min(1, S + 0.01); c = fromHsl(H, S, L); } return c; }
// 两种颜色按比例混合（ratio 是 a 的占比）
function mix(a, b, ratio) { const x = rgb(a), y = rgb(b); return hex(...x.map((v, i) => v * ratio + y[i] * (1 - ratio))); }
// 深色底用的 LOGO：黑色、深灰的字变成白色；整个 LOGO 在深色底上看不清的，干脆整个变白；不透明的白底先去掉
async function logoForDark(file, out) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info, N = w * h;
  const opaqueShare = (() => { let n = 0; for (let i = 3; i < data.length; i += 4) if (data[i] > 200) n++; return n / N; })();
  if (opaqueShare > 0.92) {   // 没有透明背景：从四边去掉浅色底
    const seen = new Uint8Array(N), q = new Int32Array(N); let qh = 0, qt = 0;
    const light = (i) => { const k = i * 4; return data[k] > 225 && data[k + 1] > 225 && data[k + 2] > 225; };
    for (let x = 0; x < w; x++) for (const y of [0, h - 1]) { const i = y * w + x; if (!seen[i] && light(i)) { seen[i] = 1; q[qt++] = i; } }
    for (let y = 0; y < h; y++) for (const x of [0, w - 1]) { const i = y * w + x; if (!seen[i] && light(i)) { seen[i] = 1; q[qt++] = i; } }
    while (qh < qt) { const i = q[qh++], x = i % w, y = (i / w) | 0; for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && !seen[j] && light(j)) { seen[j] = 1; q[qt++] = j; } }
    for (let i = 0; i < N; i++) if (seen[i]) data[i * 4 + 3] = 0;
  }
  let lowContrast = 0, colored = 0;
  for (let i = 0; i < N; i++) {
    const k = i * 4; if (data[k + 3] < 40) continue;
    const [H, S, L] = hsl(data[k], data[k + 1], data[k + 2]);
    if (S < 0.2 && L < 0.65) { data[k] = data[k + 1] = data[k + 2] = 255; continue; }   // 黑字、灰字变白
    colored++; if (contrast(hex(data[k], data[k + 1], data[k + 2]), DARK_BG) < 2.4) lowContrast++;
  }
  if (colored && lowContrast / colored > 0.5) for (let i = 0; i < N; i++) { const k = i * 4; if (data[k + 3] >= 40) data[k] = data[k + 1] = data[k + 2] = 255; }   // 深色 LOGO：整个变白
  await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toFile(out);
  return out;
}

// 浅色底用的 LOGO：
//   1. 有不透明白底的（JPG 的 LOGO 常见）：从四边把白底去掉，变透明；
//   2. 去完以后还有一大片白色的（给深色底做的白字 LOGO）：把白色、浅灰的部分换成深色，放在浅色底上看得清。
//   本来就没问题的 LOGO 原样返回
async function logoForLight(file, out) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, N = w * h; let changed = false;
  const isWhite = (k) => data[k + 3] > 200 && Math.min(data[k], data[k + 1], data[k + 2]) > 225;
  let edge = 0, edgeWhite = 0;
  for (let x = 0; x < w; x++) for (const y of [0, h - 1]) { const k = (y * w + x) * 4; edge++; if (isWhite(k)) edgeWhite++; }
  for (let y = 0; y < h; y++) for (const x of [0, w - 1]) { const k = (y * w + x) * 4; edge++; if (isWhite(k)) edgeWhite++; }
  if (edgeWhite / edge > 0.6) {   // 白底：从四边往里去掉
    const seen = new Uint8Array(N), q2 = new Int32Array(N); let qh = 0, qt = 0;
    const push = (i) => { if (!seen[i] && isWhite(i * 4)) { seen[i] = 1; q2[qt++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); } for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (qh < qt) { const i = q2[qh++], x = i % w, y = (i / w) | 0; if (x > 0) push(i - 1); if (x < w - 1) push(i + 1); if (y > 0) push(i - w); if (y < h - 1) push(i + w); }
    for (let i = 0; i < N; i++) if (seen[i]) data[i * 4 + 3] = 0;
    changed = true;
  }
  let opaque = 0, white = 0;
  for (let k = 0; k < data.length; k += 4) { if (data[k + 3] < 200) continue; opaque++; if (Math.min(data[k], data[k + 1], data[k + 2]) > 215) white++; }
  if (opaque && white / opaque >= 0.85) {   // 几乎整张是白字才换成深色；多色 LOGO 的白色负形必须原样保留
    for (let k = 0; k < data.length; k += 4) {
      if (data[k + 3] < 30) continue;
      const mn = Math.min(data[k], data[k + 1], data[k + 2]), mx = Math.max(data[k], data[k + 1], data[k + 2]);
      if (mn > 170 && mx - mn < 40) { const f = (255 - mn) / 85; data[k] = Math.round(31 + 40 * f); data[k + 1] = Math.round(41 + 40 * f); data[k + 2] = Math.round(55 + 40 * f); }
    }
    changed = true;
  }
  if (!changed) return file;
  await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toFile(out);
  return out;
}

module.exports = { logoForLight, logoPalette, textSafe, hsl, rgb, hex, fromHsl, onDark, mix, logoForDark, DARK_BG };
