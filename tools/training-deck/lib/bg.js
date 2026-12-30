// 按品牌颜色画背景图（浅色科技风）：细网格、柔光、扫描圆环、四角定位标、点阵；章节页和结尾页可以把照片放在右边、往左渐隐
const fs = require("fs");
const path = require("path");
const W = 1920, H = 1080;
const hex = (c) => "#" + c;
function b64(file) {
  const ext = path.extname(file).toLowerCase().replace(".", "").replace("jpg", "jpeg");
  return `data:image/${ext};base64,` + fs.readFileSync(file).toString("base64");
}
let INK = "#0E1A2B";   // 网格和定位标的颜色：浅色风用深色细线，深色风用白色细线
function grid(alpha = 0.035, step = 48) {
  let s = "";
  for (let x = 0; x <= W; x += step) s += `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="${INK}" stroke-opacity="${alpha}" stroke-width="1"/>`;
  for (let y = 0; y <= H; y += step) s += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="${INK}" stroke-opacity="${alpha}" stroke-width="1"/>`;
  return s;
}
function glow(id, cx, cy, r, color, op) {
  return { def: `<radialGradient id="${id}" cx="${cx}" cy="${cy}" r="${r}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${hex(color)}" stop-opacity="${op}"/><stop offset="1" stop-color="${hex(color)}" stop-opacity="0"/></radialGradient>`,
           body: `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#${id})"/>` };
}
function arcs(cx, cy, radii, color, op, seed = 3) {
  let s = ""; let x = seed;
  const rnd = () => ((x = (x * 9301 + 49297) % 233280) / 233280);
  for (const r of radii) {
    s += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${hex(color)}" stroke-opacity="${op}" stroke-width="2"/>`;
    for (let k = 0; k < 5; k++) { const t = rnd() * Math.PI * 2; s += `<circle cx="${(cx + r * Math.cos(t)).toFixed(1)}" cy="${(cy + r * Math.sin(t)).toFixed(1)}" r="4" fill="${hex(color)}" fill-opacity="${Math.min(1, op * 3)}"/>`; }
  }
  return s;
}
function details(color) {
  const PX = W / 13.333; let s = "";
  for (const [xi, yi] of [[0.42, 0.24], [13.333 - 0.42, 0.24], [0.42, 7.5 - 0.24], [13.333 - 0.42, 7.5 - 0.24]]) {
    const x = Math.round(xi * PX), y = Math.round(yi * PX);
    s += `<line x1="${x - 9}" y1="${y}" x2="${x + 9}" y2="${y}" stroke="${INK}" stroke-opacity="0.27"/><line x1="${x}" y1="${y - 9}" x2="${x}" y2="${y + 9}" stroke="${INK}" stroke-opacity="0.27"/>`;
  }
  for (let gx = 0; gx < 14; gx++) for (let gy = 0; gy < 6; gy++) {
    const x = Math.round((13.333 - 0.42) * PX) - gx * 18, y = Math.round((7.5 - 0.62) * PX) - gy * 18;
    s += `<circle cx="${x}" cy="${y}" r="1.6" fill="${hex(color)}" fill-opacity="${((40 - gx * 2) / 255).toFixed(3)}"/>`;
  }
  return s;
}
function photoPanel(file, startFrac) {
  const x0 = Math.round(W * startFrac) - 200;
  return { def: `<linearGradient id="fade" x1="${x0}" y1="0" x2="${x0 + 520}" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity="1"/></linearGradient><mask id="pm"><rect x="0" y="0" width="${W}" height="${H}" fill="url(#fade)"/></mask>`,
           body: `<image href="${b64(file)}" x="${x0}" y="0" width="${W - x0}" height="${H}" preserveAspectRatio="xMidYMid slice" mask="url(#pm)"/>` };
}
let BASE = "#F7F9FC";
function svg(defs, body) { return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs>${defs}</defs><rect width="${W}" height="${H}" fill="${BASE}"/>${body}</svg>`; }
// 背景图都不透明，存成 JPG 比 PNG 小很多（照片背景从 1.8MB 降到两三百 KB），画质看不出差别
async function render(svgText, out) { const sharp = require("sharp"); out = out.replace(/\.png$/i, ".jpg"); await sharp(Buffer.from(svgText)).flatten({ background: BASE }).jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: "4:4:4" }).toFile(out); return out; }
async function makeBackgrounds(dir, colors, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const P = colors.primary, S = colors.secondary, out = {}, D = !!opts.dark;
  BASE = D ? "#0C121F" : "#F7F9FC"; INK = D ? "#FFFFFF" : "#0E1A2B";
  const k = D ? 1.5 : 1;   // 深色底上的柔光、圆环要亮一些才看得出
  const mark = opts.logo ? `<image href="${b64(opts.logo)}" x="1180" y="420" width="560" height="240" preserveAspectRatio="xMidYMid meet" opacity="${D ? 0.08 : 0.06}"/>` : "";
  let g1 = glow("g1", 1780, 80, 420 * (D ? 1.25 : 1), S, 0.16 * k), g0 = glow("g0", 120, 1040, 360, P, D ? 0.10 : 0);
  out.content = await render(svg(g1.def + g0.def, grid(D ? 0.03 : 0.035) + g1.body + (D ? g0.body : "") + arcs(1920, 0, [180, 300, 420, 540], S, 0.1 * k) + details(S)), path.join(dir, "bg_content.png"));
  g1 = glow("g1", 1380, 620, 600, S, 0.2 * k); let g2 = glow("g2", 150, 1000, 380, P, 0.12 * k);
  out.cover = await render(svg(g1.def + g2.def, grid(0.04) + g1.body + g2.body + arcs(1380, 600, [200, 320, 440, 560, 680], S, 0.13 * k, 5)), path.join(dir, "bg_cover.png"));
  g1 = glow("g1", 1480, 540, 520, S, D ? 0.22 : 0.18);
  out.sectionA = await render(svg(g1.def, grid(0.04) + g1.body + arcs(1480, 540, [160, 280, 400, 520, 640], S, 0.12 * k, 7) + mark), path.join(dir, "bg_section_a.png"));
  g1 = glow("g1", 1480, 560, 520, D ? S : P, D ? 0.14 : 0.15);   // 深色风的章节页都用冷色柔光，红色只做点缀，不会一大片发红
  out.sectionB = await render(svg(g1.def, grid(0.04) + g1.body + arcs(1480, 560, [160, 280, 400, 520, 640], D ? S : P, D ? 0.14 : 0.12, 9) + mark), path.join(dir, "bg_section_b.png"));
  out.photo = async (file, name, startFrac = 0.5) => {
    BASE = D ? "#0C121F" : "#F7F9FC"; INK = D ? "#FFFFFF" : "#0E1A2B";
    const p = photoPanel(file, startFrac);
    const shade = D ? `<rect x="0" y="0" width="${W}" height="${H}" fill="#0C121F" fill-opacity="0.28"/>` : "";   // 深色风：照片压暗一点，和底色融在一起
    return render(svg(p.def, p.body + shade + grid(0.028)), path.join(dir, name));
  };
  return out;
}
module.exports = { makeBackgrounds };
