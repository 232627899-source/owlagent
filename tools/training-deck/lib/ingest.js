// 整理资料：用户把 LOGO、文字介绍（Word、PPT、PDF、txt）、公司照片、产品图一股脑放进“资料”文件夹，
// 这里负责：1. 提取所有文字；2. 把 PPT、PDF、Word 里嵌的图片也抠出来；3. 去掉小图标、整页底纹和重复的图；
// 4. 判断每张图是 LOGO、产品图、公司照片还是其他（先按规则判断；设置了能看图的 AI，再请 AI 看一遍）；
// 5. 整理好的图片存进“图片”文件夹，并写一份“图片清单.txt”，方便人核对。
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { docxToMarkdown } = require("./docx2md.js");
function loadJSZip() { return require(require.resolve("jszip", { paths: [require.resolve("pptxgenjs")] })); }
const IMG_EXT = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i;
const MAX_CHARS = 120000;
const TYPE_NAMES = { logo: "LOGO", product: "产品图", photo: "公司照片", other: "其他图片" };

// ---------- 收集图片 ----------
class ImagePool {
  constructor() { this.items = []; this.warnings = []; }
  async add(input, source, hints = {}) {
    let img;
    try {
      img = input.raw ? sharp(Buffer.from(input.raw.data.buffer || input.raw.data), { raw: { width: input.raw.width, height: input.raw.height, channels: input.raw.channels } })
                      : sharp(input.buf || input.file, { failOn: "none" });
      const meta = input.raw ? { width: input.raw.width, height: input.raw.height } : await img.metadata();
      const logoish = hints.nameLogo || hints.inHeader || hints.inMaster || meta.width / meta.height >= 2.5;
      if (!meta.width || Math.max(meta.width, meta.height) < (logoish ? 60 : 120) || (!logoish && !hints.userImage && meta.width * meta.height < 25000)) return;   // 小图标不要
      const png = await img.rotate().png().toBuffer();
      const { data } = await sharp(png).resize(16, 16, { fit: "fill" }).grayscale().raw().toBuffer({ resolveWithObject: true });
      const avg = data.reduce((a, v) => a + v, 0) / data.length; const hash = Array.from(data).map(v => (v > avg ? 1 : 0)).join("");
      const ratio = meta.width / meta.height;
      const dup = this.items.find(it => Math.abs(it.ratio - ratio) < 0.05 && hamming(it.hash, hash) <= 12);
      if (dup) { dup.count++; if (source) dup.sources.add(source.split("：")[0]); const keep = dup.hints.fixedType; Object.assign(dup.hints, hints); if (keep) dup.hints.fixedType = keep; if (meta.width > dup.w) Object.assign(dup, { buf: png, w: meta.width, h: meta.height }); return; }
      this.items.push({ buf: png, w: meta.width, h: meta.height, ratio, hash, count: 1, source, sources: new Set(source ? [source.split("：")[0]] : []), hints: { ...hints } });
    } catch (e) { /* 读不了的图片跳过 */ }
  }
}
const hamming = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++; return d; };

// ---------- 各种文件 ----------
// 基础包使用自带 PDFium。按页发送文字和单张 PNG，管道会等待图片池处理，无需落地源图。
const PDFIUM = String.raw`
import io, struct, sys
from contextlib import closing
import pypdfium2 as pdf
out = sys.stdout.buffer
def send(w, h, data):
    out.write(struct.pack(">III", w, h, len(data)))
    out.write(data)

def picture(obj):
    w, h = obj.get_px_size()
    if not w or not h or max(w, h) < 60:
        return
    if w*h > 24000000:
        send(1, 0, b"size")
        return
    with closing(obj.get_bitmap()) as bitmap, bitmap.to_pil() as im, io.BytesIO() as png:
        im.save(png, format="PNG", compress_level=1)
        send(w, h, png.getbuffer())

with pdf.PdfDocument(sys.argv[1]) as doc:
    for i in range(len(doc)):
        with closing(doc[i]) as page:
            with closing(page.get_textpage()) as text:
                send(0, 0, text.get_text_bounded().encode("utf8") or b" ")
            for obj in page.get_objects(filter=[pdf.raw.FPDF_PAGEOBJ_IMAGE]):
                try:
                    picture(obj)
                except (pdf.PdfiumError, ValueError, OSError, OverflowError):
                    send(1, 0, b"image")
`;

function pdfImage(pool, name, page, input, width, height) {
  const ratio = width / height;
  return pool.add(input, `${name}：第 ${page} 页`, { pageFill: ratio > 0.65 && ratio < 0.77 });
}

async function pdfiumPages(python, file, pool, name) {
  const child = require("child_process").spawn(python, ["-I", "-B", "-X", "utf8", "-c", PDFIUM, path.resolve(file)], {
    windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
  });
  let error = "";
  child.stderr.on("data", chunk => { error = (error + chunk.toString("utf8")).slice(-1024); });
  child.on("error", e => { error = e.message; });
  const closed = new Promise(resolve => child.once("close", resolve));
  const pages = [];
  let buf = Buffer.alloc(12), pos = 0, header = true, w, h;
  try {
    for await (const chunk of child.stdout) {
      let off = 0;
      while (off < chunk.length) {
        const n = chunk.copy(buf, pos, off, off + buf.length - pos);
        pos += n; off += n;
        if (pos !== buf.length) continue;
        if (header) {
          w = buf.readUInt32BE(0); h = buf.readUInt32BE(4);
          const length = buf.readUInt32BE(8);
          if (!length || length > 128 * 1024 * 1024) throw new Error("PDF 单条数据过大或不完整");
          buf = Buffer.allocUnsafe(length);
        } else {
          if (h) await pdfImage(pool, name, pages.length, { buf }, w, h);
          else if (w) pool.warnings.push(`${name}：第 ${pages.length} 页有图片${buf.toString() === "size" ? "超过 2400 万像素" : "无法读取"}，已跳过`);
          else pages.push(buf.toString("utf8").replace(/\r\n?/g, "\n").trim());
          buf = Buffer.alloc(12);
        }
        pos = 0; header = !header;
      }
    }
    if ((await closed) !== 0 || !header || pos) throw new Error(error.trim().split("\n").pop() || "PDF 读取不完整");
    return pages;
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    await closed;
  }
}

async function fromPdf(file, pool, name) {
  const app = path.resolve(__dirname, "../../..");
  const vendor = path.join(app, "vendor/pdf-reader/node_modules/pdfjs-dist/legacy/build/pdf.mjs");
  const python = path.join(app, "../runtime/python", process.platform === "win32" ? "python.exe" : "bin/python3");
  let reader = vendor;
  if (!fs.existsSync(reader)) {
    const local = path.resolve(__dirname, "../node_modules/pdfjs-dist/legacy/build/pdf.mjs");
    reader = fs.existsSync(local) ? local : null;
    if (!reader && !fs.existsSync(python)) reader = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
  }
  const pages = reader
    ? await pdfjsPages(reader, file, pool, name)
    : await pdfiumPages(python, file, pool, name);
  if (pages.join("").replace(/\s/g, "").length < 40 * pages.length) pool.warnings.push(`${name}：几乎读不出文字，可能是扫描件。请先用 WPS、微信的“图片转文字”这类 OCR 工具转成 Word 或 txt，再放进资料`);
  // 去掉目录里的点线和单独的页码，省得 AI 白读一堆“.........3”
  const tidy = (t) => t.split("\n").filter(l => !/[.…·]{6,}\s*\d+\s*$/.test(l) && !/^\s*\d{1,3}\s*$/.test(l)).join("\n");
  return pages.map((t, i) => `（第 ${i + 1} 页）\n${tidy(t)}`).join("\n\n");
}
async function pdfjsPages(reader, file, pool, name) {
  const pdfjs = await import(require("url").pathToFileURL(reader).href);
  const cmap = path.resolve(path.dirname(reader), "../../cmaps");
  const cmapOptions = fs.existsSync(cmap) ? { cMapUrl: cmap + "/", cMapPacked: true } : {};
  const task = pdfjs.getDocument({ ...cmapOptions, data: new Uint8Array(fs.readFileSync(file)), isOffscreenCanvasSupported: false, disableFontFace: true, isEvalSupported: false, verbosity: 0 });
  const pages = [];
  try {
    const doc = await task.promise;
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      pages.push(tc.items.map(i => i.str + (i.hasEOL ? "\n" : "")).join("").replace(/[ \t]+\n/g, "\n").trim());
      const ops = await page.getOperatorList();
      for (let i = 0; i < ops.fnArray.length; i++) {
        const fn = ops.fnArray[i];
        if (fn !== pdfjs.OPS.paintImageXObject && fn !== pdfjs.OPS.paintInlineImageXObject) continue;
        const a = ops.argsArray[i][0];
        const im = typeof a === "string" ? await new Promise(res => { const st = a.startsWith("g_") ? page.commonObjs : page.objs; try { st.get(a, res); } catch (e) { res(null); } }) : a;
        if (!im || !im.data || (im.kind !== 2 && im.kind !== 3)) continue;
        await pdfImage(pool, name, p, { raw: { data: im.data, width: im.width, height: im.height, channels: im.kind === 3 ? 4 : 3 } }, im.width, im.height);
      }
      page.cleanup();
    }
    return pages;
  } finally { await task.destroy(); }
}
async function fromPptx(file, pool, name) {
  const zip = await loadJSZip().loadAsync(fs.readFileSync(file));
  const slides = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)));
  const texts = [], refs = {}, first = {}, master = new Set();
  for (const s of slides) {
    const x = await zip.file(s).async("string");
    texts.push(x.split(/<\/a:p>/).map(p => (p.match(/<a:t>([^<]*)<\/a:t>/g) || []).map(t => t.replace(/<[^>]+>/g, "")).join("")).filter(Boolean).join("\n"));
    const rel = zip.file(s.replace("slides/", "slides/_rels/") + ".rels");
    const no = texts.length;
    if (rel) for (const m of (await rel.async("string")).matchAll(/Target="\.\.\/media\/([^"]+)"/g)) { refs[m[1]] = (refs[m[1]] || 0) + 1; first[m[1]] = first[m[1]] || no; }
  }
  for (const n of Object.keys(zip.files).filter(n => /^ppt\/(slideLayouts|slideMasters)\/_rels\/.*\.rels$/.test(n)))
    for (const m of (await zip.file(n).async("string")).matchAll(/Target="\.\.\/media\/([^"]+)"/g)) master.add(m[1]);
  const bgs = new Set();
  for (const n of Object.keys(zip.files).filter(n => /^ppt\/(slides|slideLayouts|slideMasters)\/[^/]+\.xml$/.test(n))) {
    const x = await zip.file(n).async("string"); const bg = (x.match(/<p:bg>[\s\S]*?<\/p:bg>/) || [""])[0];
    const ids = [...bg.matchAll(/r:embed="([^"]+)"/g)].map(m => m[1]); if (!ids.length) continue;
    const relf = zip.file(n.replace(/([^/]+)$/, "_rels/$1.rels")); if (!relf) continue; const rels = await relf.async("string");
    for (const id of ids) { const m = rels.match(new RegExp('Id="' + id + '"[^>]*Target="\\.\\./media/([^"]+)"')) || rels.match(new RegExp('Target="\\.\\./media/([^"]+)"[^>]*Id="' + id + '"')); if (m) bgs.add(m[1]); }
  }
  for (const n of Object.keys(zip.files).filter(n => /^ppt\/media\/[^/]+$/.test(n) && IMG_EXT.test(n))) {
    const base = n.split("/").pop();
    await pool.add({ buf: await zip.file(n).async("nodebuffer") }, `${name}：${refs[base] ? "第 " + first[base] + " 页" : "母版"}`, { inMaster: master.has(base), repeats: refs[base] || 0, background: bgs.has(base) });
  }
  return texts.map((t, i) => `（第 ${i + 1} 页）\n${t}`).join("\n\n");
}
async function fromDocx(file, pool, name) {
  const zip = await loadJSZip().loadAsync(fs.readFileSync(file));
  const header = new Set();
  for (const n of Object.keys(zip.files).filter(n => /^word\/_rels\/(header|footer)\d*\.xml\.rels$/.test(n)))
    for (const m of (await zip.file(n).async("string")).matchAll(/Target="media\/([^"]+)"/g)) header.add(m[1]);
  for (const n of Object.keys(zip.files).filter(n => /^word\/media\/[^/]+$/.test(n) && IMG_EXT.test(n)))
    { const buf = await zip.file(n).async("nodebuffer"); const m = await sharp(buf).metadata().catch(() => ({})); const r = m.width / m.height;
      await pool.add({ buf }, `${name}：文中图片`, { inHeader: header.has(n.split("/").pop()), pageFill: r > 0.65 && r < 0.77 }); }
  return docxToMarkdown(file);
}


// 白底产品照片去掉白底（设置.txt 里写“去白底: 开”才做）：从四边往里找和边缘一样的浅色，变成透明，再把边缘羽化一点
async function removeWhite(buf) {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info, N = w * h, seen = new Uint8Array(N), q = new Int32Array(N); let qh = 0, qt = 0;
  const light = (i) => { const k = i * 4; return data[k] > 232 && data[k + 1] > 232 && data[k + 2] > 232; };
  for (let x = 0; x < w; x++) for (const y of [0, h - 1]) { const i = y * w + x; if (!seen[i] && light(i)) { seen[i] = 1; q[qt++] = i; } }
  for (let y = 0; y < h; y++) for (const x of [0, w - 1]) { const i = y * w + x; if (!seen[i] && light(i)) { seen[i] = 1; q[qt++] = i; } }
  while (qh < qt) { const i = q[qh++], x = i % w, y = (i / w) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && !seen[j] && light(j)) { seen[j] = 1; q[qt++] = j; } }
  if (qt < N * 0.15 || qt > N * 0.95) return null;   // 背景太少或几乎全是背景：不像白底产品照，不动
  const mask = Buffer.alloc(N); for (let i = 0; i < N; i++) mask[i] = seen[i] ? 0 : 255;
  const soft = await sharp(mask, { raw: { width: w, height: h, channels: 1 } }).blur(1.2).raw().toBuffer();
  for (let i = 0; i < N; i++) data[i * 4 + 3] = Math.min(data[i * 4 + 3], soft[i]);
  return sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

// 带文字标注的示意图：缩小后数一数“小黑块”（文字笔画、标注线）有多少，再看白底占多少
async function textBlobs(buf) {
  const { data, info } = await sharp(buf).flatten({ background: "#ffffff" }).resize(300, 300, { fit: "inside" }).grayscale().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info, N = w * h, dark = new Uint8Array(N); let white = 0;
  for (let i = 0; i < N; i++) { dark[i] = data[i] < 110 ? 1 : 0; if (data[i] > 235) white++; }
  const seen = new Uint8Array(N), q = new Int32Array(N); let small = 0;
  for (let s0 = 0; s0 < N; s0++) { if (!dark[s0] || seen[s0]) continue; let qh = 0, qt = 0, n = 0; q[qt++] = s0; seen[s0] = 1;
    while (qh < qt) { const i = q[qh++]; n++; const x = i % w, y = (i / w) | 0; for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) if (j >= 0 && dark[j] && !seen[j]) { seen[j] = 1; q[qt++] = j; } }
    if (n >= 3 && n <= 120) small++; }
  return { small, white: white / N };
}
// ---------- 判断图片类别（规则） ----------
async function features(it) {
  const { data, info } = await sharp(it.buf).resize(64, 64, { fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let transparent = 0; const colors = new Set(); const border = []; let lum = 0, n = 0, sat = 0;
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    const i = (y * 64 + x) * 4, a = data[i + 3];
    if (a < 25) { transparent++; if (x === 0 || y === 0 || x === 63 || y === 63) border.push(null); continue; }
    colors.add(((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4));
    lum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]; n++;
    const mx = Math.max(data[i], data[i + 1], data[i + 2]), mn = Math.min(data[i], data[i + 1], data[i + 2]); sat += mx ? (mx - mn) / mx : 0;
    if (x === 0 || y === 0 || x === 63 || y === 63) border.push([data[i], data[i + 1], data[i + 2]]);
  }
  const bs = border.filter(Boolean); const transBorder = border.length - bs.length;
  const mean = [0, 1, 2].map(k => bs.reduce((a, c) => a + c[k], 0) / Math.max(bs.length, 1));
  const sd = Math.sqrt(bs.reduce((a, c) => a + [0, 1, 2].reduce((s, k) => s + (c[k] - mean[k]) ** 2, 0) / 3, 0) / Math.max(bs.length, 1));
  const tb = await textBlobs(it.buf).catch(() => ({ small: 0, white: 0 }));
  return { alpha: transparent / 4096, colors: colors.size, borderUniform: transBorder > border.length * 0.6 || sd < 14, borderLight: mean.every(v => v > 225), lum: n ? lum / n : 255, sat: n ? sat / n : 0, textBlobs: tb.small, whiteShare: tb.white };
}
function ruleType(it, f) {
  const big = Math.max(it.w, it.h), aspect = it.w / it.h, name = it.source.toLowerCase();
  if (it.hints.nameLogo || /logo|标志|商标|标识/.test(name)) return "logo";
  if (it.hints.background) return "decor";                               // PPT 里当背景用的图
  if (!it.hints.nameLogo && !it.hints.userImage && f.colors <= 8 && big <= 400) return "decor";   // 单色小图标
  if (f.alpha > 0.8 && !it.hints.nameLogo) return "other";              // 几乎全透明的线条图、装饰图
  if (!it.hints.userImage && it.count >= 3 && aspect > 1.3 && aspect < 1.8 && big >= 1200 && f.lum > 200) return "decor";   // 每页都有的整页浅色大图：底纹
  if (it.hints.pageFill && f.lum > 215) return "decor";
  if ((it.count >= 3 || it.hints.inMaster || it.hints.inHeader) && (big <= 1000 || aspect >= 3) && f.colors <= 160) return "logo";
  if (f.colors <= 40 && (f.alpha > 0.2 || f.borderUniform) && (aspect >= 3 || big <= 700)) return "logo";
  if (f.textBlobs >= 40 && f.whiteShare >= 0.3) { it.desc = it.desc || "示意图（带文字标注）"; return "other"; }   // 结构图、带标注的示意图：不当产品图和照片
  if (f.alpha > 0.12) return "product";                                 // 透明背景的物体：产品图
  if (f.borderUniform && f.borderLight && f.colors > 60) return "product";
  if (!f.borderUniform && f.colors > 100 && big >= 480) return "photo";
  return "other";
}

// ---------- 可选：请能看图的 AI 再看一遍 ----------
async function aiClassify(items, cfg, log) {
  const picks = items.slice(0, 24);
  const thumbs = await Promise.all(picks.map(it => sharp(it.buf).resize(512, 512, { fit: "inside" }).flatten({ background: "#ffffff" }).jpeg({ quality: 70 }).toBuffer()));
  const ask = "下面是从一家公司的资料里找到的图片，按顺序编号。请判断每张是：LOGO（公司标志）、产品（产品图，包括产品照片、渲染图）、公司照片（厂房、办公室、车间、团队、项目现场等照片）、其他（图表、截图、示意图、装饰）。" +
    "再用 20 个字以内说明图里是什么。只输出 JSON 数组，例如：[{\"编号\":1,\"类别\":\"产品\",\"说明\":\"黑色搬车机器人\"}]。";
  const model = cfg.visionModel || cfg.model;
  let text;
  if (cfg.type === "anthropic") {
    const content = []; thumbs.forEach((b, i) => { content.push({ type: "text", text: `图 ${i + 1}` }); content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b.toString("base64") } }); });
    content.push({ type: "text", text: ask });
    const res = await fetch(cfg.base + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": cfg.key, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "user", content }] }) });
    const json = await res.json().catch(() => ({})); if (!res.ok) throw new Error((json.error && json.error.message) || `HTTP ${res.status}`);
    text = (json.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  } else {
    const content = [{ type: "text", text: ask }]; thumbs.forEach((b, i) => { content.push({ type: "text", text: `图 ${i + 1}` }); content.push({ type: "image_url", image_url: { url: "data:image/jpeg;base64," + b.toString("base64") } }); });
    const headers = { "content-type": "application/json" }; if (cfg.key) headers.authorization = "Bearer " + cfg.key;
    const res = await fetch(cfg.base + "/chat/completions", { method: "POST", headers, body: JSON.stringify({ model, messages: [{ role: "user", content }] }) });
    const json = await res.json().catch(() => ({})); if (!res.ok) throw new Error((json.error && (json.error.message || json.error)) || `HTTP ${res.status}`);
    const c = ((json.choices || [])[0] || {}).message || {}; text = Array.isArray(c.content) ? c.content.map(x => x.text || "").join("") : (c.content || "");
  }
  const arr = JSON.parse((text.replace(/<think>[\s\S]*?<\/think>/g, "").match(/\[[\s\S]*\]/) || ["[]"])[0]);
  const map = { "logo": "logo", "LOGO": "logo", "标志": "logo", "产品": "product", "产品图": "product", "公司照片": "photo", "照片": "photo", "其他": "other" };
  let n = 0;
  for (const r of arr) { const it = picks[(r["编号"] || r.id || 0) - 1]; const t = map[r["类别"] || r.type]; if (it && t) { if (!it.hints.fixedType) { it.type = t; it.byAI = true; } it.desc = r["说明"] || r.desc || ""; n++; } }
  log(`看图 AI 判断了 ${n} 张图片。`);
}

// ---------- 主流程 ----------
async function ingest(courseDir, opts = {}) {
  const log = opts.log || console.log, warnings = [];
  const srcDirs = [path.join(courseDir, "图片"), path.join(courseDir, "资料")].filter(d => fs.existsSync(d));
  if (!srcDirs.length) srcDirs.push(courseDir);
  const pool = new ImagePool(); const texts = [];
  const manifestFile = path.join(courseDir, "图片", ".整理记录.json");
  const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, "utf8")) : {};   // 上次程序自己起的名字，用来区分“用户改过的”
  const walk = (d) => fs.readdirSync(d).flatMap(f => { const p = path.join(d, f); return fs.statSync(p).isDirectory() ? (f === "输出" ? [] : walk(p)) : [p]; });
  const files = srcDirs.flatMap(walk).filter(p => !/^(~\$|\.)/.test(path.basename(p)) && !/^(课件|设置|AI设置|发给AI的提示词|图片清单)/.test(path.basename(p)));
  for (const p of files) {
    const f = path.basename(p);
    try {
      if (/\.pdf$/i.test(f)) texts.push(`【${f}】\n` + await fromPdf(p, pool, f));
      else if (/\.pptx$/i.test(f)) texts.push(`【${f}】\n` + await fromPptx(p, pool, f));
      else if (/\.docx$/i.test(f)) texts.push(`【${f}】\n` + await fromDocx(p, pool, f));
      else if (/\.(txt|md)$/i.test(f)) texts.push(`【${f}】\n` + fs.readFileSync(p, "utf8"));
      else if (IMG_EXT.test(f)) { let fixed = /^logo/i.test(f) ? "logo" : /^产品/.test(f) ? "product" : /^照片/.test(f) ? "photo" : /^其他/.test(f) ? "other" : /^不用/.test(f) ? "skip" : null;
        const inPics = path.dirname(p) === path.join(courseDir, "图片");
        const rec = inPics ? manifest[f] : null;
        if (fixed && rec && rec.type === fixed && rec.size === fs.statSync(p).size && !rec.pinned) fixed = null;   // 程序自己上次起的名字，不算用户改的；用户改过的（pinned）一直按用户的来
        const ours = inPics && !!manifest[f];   // 程序上次整理出来的图：来源记成原来的资料，不记这个文件名
        await pool.add({ file: p }, ours ? "" : f, { nameLogo: !ours && /logo|标志|商标|标识/i.test(f), userImage: !ours, fixedType: fixed }); }
      else if (/\.(doc|ppt|xls|xlsx)$/i.test(f)) warnings.push(`${f}：这种格式读不了，请另存为 .docx 或 .pptx（表格请复制到 Word 或 txt 里）`);
      else if (/\.(heic|heif|bmp|cr2|nef|arw|dng)$/i.test(f)) warnings.push(`${f}：这种图片格式读不了（苹果手机的 HEIC 照片、BMP、相机原片），请先另存为 JPG 再放进来`);
    } catch (e) { warnings.push(`${f}：读取出错（${e.message.slice(0, 80)}）`); }
  }
  for (const it of pool.items) { it.f = await features(it); it.type = it.hints.fixedType || ruleType(it, it.f); }
  let items = pool.items.filter(it => it.type !== "decor" && it.type !== "skip");
  // LOGO 只留一个：名字带 logo 的、出现次数多的、透明背景的、横版的优先
  const logos = items.filter(it => it.type === "logo").sort((a, b) => score(b) - score(a));
  logos.slice(1).forEach(it => { it.type = "other"; });
  if (opts.ai && !opts.noVision) {
    try { await aiClassify(items.filter(it => it.type !== "other" || it.hints.userImage).concat(items.filter(it => it.type === "other" && !it.hints.userImage)), opts.ai, log); }
    catch (e) { warnings.push(`看图 AI 没用上（${String(e.message).slice(0, 80)}），图片按规则分类；可以在 AI设置.txt 里写“看图模型”，或者写“看图: 关”`); }
    const l2 = items.filter(it => it.type === "logo").sort((a, b) => score(b) - score(a)); l2.slice(1).forEach(it => { it.type = "other"; });
  }
  // 存图片：logo.png、产品01.png、照片01.jpg、其他01.png
  const outDir = path.join(courseDir, "图片"); fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) if (/^(logo|产品|照片|其他)/i.test(f) && IMG_EXT.test(f)) fs.unlinkSync(path.join(outDir, f));   // 旧的整理结果先清掉（内容已经读进来了）
  const counters = { product: 0, photo: 0, other: 0 }; const list = []; const newManifest = {};
  const order = { logo: 0, product: 1, photo: 2, other: 3 };
  items.sort((a, b) => order[a.type] - order[b.type] || (b.w * b.h) - (a.w * a.h));
  for (const it of items) {
    if (it.type === "other" && counters.other >= 6) continue;
    let name;
    if (it.type === "logo") name = "logo.png";
    else { counters[it.type]++; const no = String(counters[it.type]).padStart(2, "0"); name = (it.type === "product" ? "产品" : it.type === "photo" ? "照片" : "其他") + no + (it.type === "photo" ? ".jpg" : ".png"); }
    const out = path.join(outDir, name);
    if (it.type === "photo") await sharp(it.buf).flatten({ background: "#ffffff" }).jpeg({ quality: 88 }).toFile(out);
    else if (it.type === "product" && opts.removeWhite && it.f && it.f.alpha < 0.05 && it.f.borderLight) { const cut = await removeWhite(it.buf).catch(() => null); fs.writeFileSync(out, cut || it.buf); if (cut) it.desc = (it.desc ? it.desc + "；" : "") + "已去白底"; }
    else fs.writeFileSync(out, it.buf);
    list.push({ file: "图片/" + name, type: it.type, desc: it.desc || "", source: [...it.sources].join("、") || "图片文件夹", w: it.w, h: it.h, byAI: !!it.byAI });
    newManifest[name] = { type: it.type, size: fs.statSync(out).size, pinned: !!it.hints.fixedType };
  }
  fs.writeFileSync(manifestFile, JSON.stringify(newManifest, null, 1), "utf8");
  warnings.push(...pool.warnings);
  let text = texts.join("\n\n"); const total = text.length, cut = total > MAX_CHARS; if (cut) { text = condense(text, MAX_CHARS); log(`资料一共 ${total} 字，太长了：每一章都保留了标题和开头部分，压到 ${text.length} 字，AI 能看到所有章节。`); }
  const lines = ["\uFEFF图片清单（程序自动整理）", "类别分错了：把“图片”文件夹里那张图的文件名开头改成 logo、产品、照片 或 其他，再重新整理一次大纲（删掉“课件.md”再生成，或者加 --ai），程序会一直按你改的来。", "不想用的图片：把文件名开头改成“不用”，以后就不会再用它（资料里再出现同一张图也会跳过）。", "", "文件\t类别\t尺寸\t来源\t说明"];
  for (const x of list) lines.push(`${x.file}\t${TYPE_NAMES[x.type]}${x.byAI ? "（AI 判断）" : ""}\t${x.w}×${x.h}\t${x.source}\t${x.desc}`);
  fs.writeFileSync(path.join(courseDir, "图片清单.txt"), lines.join("\r\n"), "utf8");
  log(`资料整理好了：${texts.length} 份文字资料，${list.length} 张图片（LOGO ${list.filter(x => x.type === "logo").length}，产品图 ${counters.product}，公司照片 ${counters.photo}，其他 ${list.filter(x => x.type === "other").length}）。`);
  return { text, cut, images: list, warnings, docs: texts.length };
}
function score(it) { const f = it.f || {}; return (it.hints.nameLogo ? 10 : 0) + Math.min(it.count, 6) + Math.min(it.hints.repeats || 0, 4) + (f.alpha > 0.1 ? 2 : 0) + (it.w / it.h > 2.5 ? 2 : 0) + (it.hints.inHeader || it.hints.inMaster ? 3 : 0) + (f.sat > 0.35 ? 2 : 0) + (it.h <= 500 ? 1 : 0); }

function imageListForPrompt(images) {
  if (!images.length) return "（没有图片）";
  return images.map(x => `${x.file}　${TYPE_NAMES[x.type]}${x.desc ? "：" + x.desc : ""}（来自 ${x.source}）`).join("\n");
}

// 资料太长时：不是只要前面一截（后面的章节就全没了），而是每一章都留标题和开头一段，按长短分配篇幅
function condense(text, max) {
  const heading = /^(#{1,4}\s|【[^】]{1,60}】$|第[一二三四五六七八九十百\d]+[章节部分篇讲]|[一二三四五六七八九十]+、|\d+(\.\d+){0,2}[\s　、．.]\S|（第 \d+ 页）)/;
  const lines = text.split("\n"); const secs = []; let cur = { head: "", body: [] };
  for (const l of lines) { if (heading.test(l.trim()) && l.trim().length <= 80) { if (cur.head || cur.body.length) secs.push(cur); cur = { head: l, body: [] }; } else cur.body.push(l); }
  secs.push(cur);
  const sized = secs.map(x => ({ ...x, len: x.body.join("\n").length }));
  const heads = sized.reduce((a, x) => a + x.head.length + 1, 0);
  let budget = Math.max(0, max - heads - sized.length * 12);
  // 先保证每一节至少有一点，再按长短分剩下的
  const floor = Math.min(400, Math.floor(budget / Math.max(1, sized.length)));
  const rest = Math.max(0, budget - floor * sized.length), totalLen = sized.reduce((a, x) => a + Math.max(0, x.len - floor), 0) || 1;
  const out = [];
  for (const x of sized) {
    const allow = floor + Math.floor(rest * Math.max(0, x.len - floor) / totalLen);
    const body = x.body.join("\n");
    out.push((x.head ? x.head + "\n" : "") + (body.length > allow ? body.slice(0, allow).replace(/[^。！？.!?\n]*$/, "") + "……（这一节后面还有，略）" : body));
  }
  return out.join("\n").slice(0, max);
}

module.exports = { condense, ingest, imageListForPrompt, TYPE_NAMES };
