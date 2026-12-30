// 旧 PPT 换新样式：把一份现成的 PPT 一页页读出来，转成本程序的大纲格式，再按新样式重新排版（不需要 AI）
//   第一页 → 课件标题、副标题；像“章节页”的（只有一个大标题，或者用的是节标题版式）→ “## 部分”
//   其他页 → “### 页面标题”，文字一段段变成要点（下一级的接到上一条后面），表格照搬，页面上的图片抠出来放进“图片”文件夹
//   每页都有的图（LOGO、背景）和很小的图标跳过；备注里的文字变成讲稿
const fs = require("fs");
const path = require("path");
function loadJSZip() { return require(require.resolve("jszip", { paths: [require.resolve("pptxgenjs")] })); }
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function paragraphs(xml) {
  const out = [];
  for (const p of xml.match(/<a:p>[\s\S]*?<\/a:p>|<a:p [\s\S]*?<\/a:p>/g) || []) {
    const text = unesc((p.match(/<a:t>([^<]*)<\/a:t>/g) || []).map(t => t.slice(5, -6)).join("")).trim();
    if (!text) continue;
    const lvl = Number((p.match(/<a:pPr[^>]*\slvl="(\d)"/) || [])[1] || 0);
    out.push({ text, lvl });
  }
  return out;
}
function tableOf(xml) {
  return (xml.match(/<a:tr[\s\S]*?<\/a:tr>/g) || []).map(tr => (tr.match(/<a:tc[\s\S]*?<\/a:tc>/g) || []).map(tc => unesc((tc.match(/<a:t>([^<]*)<\/a:t>/g) || []).map(t => t.slice(5, -6)).join(" ")).trim().replace(/\|/g, "／")));
}


// 设计过的 PPT 里有很多“装饰文字”：英文小标签、页脚、编号、页码。转大纲时去掉，免得变成一条条要点
const isNoise = (t) => /^[A-Z0-9][A-Z0-9 ·&\-–—:/.,'’()]{0,40}$/.test(t) && !/[\u4e00-\u9fff]/.test(t) && !/[a-z]/.test(t)   // AGENDA、PRODUCT LINE、05 / 17
  || /^\d{1,2}(\s*\/\s*\d{1,3})?$/.test(t)                                                                                 // 01、5/17
  || /(　\|　| \| ).{0,40}$/.test(t) && t.length <= 60 && !/[。？！]$/.test(t)                                              // 页脚：××培训　|　开场
  || /^第\s*\d+\s*页$/.test(t);
// 卡片式的页面：一个短标题紧跟一段说明，合成“标题：说明”
function mergeCards(ps) {
  const out = [];
  for (let i = 0; i < ps.length; i++) {
    const a = ps[i], b = ps[i + 1];
    if (b && a.lvl === 0 && b.lvl === 0 && a.text.length <= 16 && !/[：:。，,；;？！]/.test(a.text) && b.text.length >= 10 && b.text.length > a.text.length && !/^[-•·]/.test(b.text)) { out.push({ text: a.text + "：" + b.text, lvl: 0 }); i++; }
    else out.push(a);
  }
  return out;
}

async function pptxToOutline(file, courseDir, log = console.log) {
  const sharp = require("sharp");
  const zip = await loadJSZip().loadAsync(fs.readFileSync(file));
  const slides = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)));
  const pres = await zip.file("ppt/presentation.xml").async("string"); const sz = pres.match(/<p:sldSz cx="(\d+)" cy="(\d+)"/) || [0, 12192000, 6858000]; const SW = Number(sz[1]), SH = Number(sz[2]);
  const relsOf = async (n) => { const r = zip.file(n.replace(/([^/]+)$/, "_rels/$1.rels")); return r ? await r.async("string") : ""; };
  // 先数一数每张图在几页上出现：出现在一半以上页面的，多半是 LOGO 或背景
  const useCount = {}, perSlide = [];
  for (const s of slides) {
    const rels = await relsOf(s); const media = [...rels.matchAll(/Id="(rId\d+)"[^>]*Target="\.\.\/media\/([^"]+)"|Target="\.\.\/media\/([^"]+)"[^>]*Id="(rId\d+)"/g)].map(m => ({ id: m[1] || m[4], file: m[2] || m[3] }));
    perSlide.push(media); new Set(media.map(m => m.file)).forEach(f => { useCount[f] = (useCount[f] || 0) + 1; });
  }
  const picDir = path.join(courseDir, "图片"); fs.mkdirSync(picDir, { recursive: true });
  const md = [], meta = {}; let pics = 0, parts = 0, pages = 0;
  for (let i = 0; i < slides.length; i++) {
    const x = await zip.file(slides[i]).async("string");
    const shapes = x.match(/<p:sp>[\s\S]*?<\/p:sp>/g) || [];
    let title = "", sub = "", body = []; const blocks = [];   // blocks：每个文字框一组，用来认出“左右两栏对比”的页面
    for (const sp of shapes) {
      const ph = (sp.match(/<p:ph[^>]*type="([^"]+)"/) || [])[1] || (/<p:ph/.test(sp) ? "body" : "");
      const ps = paragraphs(sp);
      if (!ps.length) continue;
      if (!title && (ph === "title" || ph === "ctrTitle")) { title = ps.map(p => p.text).join(" "); continue; }
      if (ph === "subTitle" && !sub) { sub = ps.map(p => p.text).join(" "); continue; }
      if (ph === "sldNum" || ph === "dt" || ph === "ftr") continue;
      body.push(...ps);
      const xf = sp.match(/<a:off x="(-?\d+)" y="(-?\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"/);
      blocks.push({ ps: ps.filter(q => !isNoise(q.text)), x: xf ? Number(xf[1]) : 0, y: xf ? Number(xf[2]) : 0, w: xf ? Number(xf[3]) : 0, h: xf ? Number(xf[4]) : 0 });
    }
    let source = "";
    body = body.filter(p => { if (/^(来源|出处)[:：]/.test(p.text)) { source = p.text.replace(/^(来源|出处)[:：]\s*/, ""); return false; }
      const fm = p.text.match(/^(?:.*?(?:　\|　| \| ))?来源[:：]\s*(.+)$/); if (fm) { source = fm[1]; return false; }
      if (i === 0 && /^主讲[:：]/.test(p.text)) { meta["主讲"] = p.text.replace(/^主讲[:：]\s*/, "").split(/\s*[|｜]\s*/)[0].trim(); return false; }
      return !isNoise(p.text); });
    body = mergeCards(body);
    if (!title && body.length) { title = body[0].text.slice(0, 40); body = body.slice(1); }   // 没有标题框的页：第一段当标题
    const tables = (x.match(/<a:tbl>[\s\S]*?<\/a:tbl>/g) || []).map(tableOf).filter(t => t.length);
    // 这一页上的图片
    const imgs = [];
    for (const m of perSlide[i]) {
      if (useCount[m.file] > Math.max(2, slides.length / 2)) continue;   // 页页都有的 LOGO、背景
      if (!x.includes(`r:embed="${m.id}"`)) continue;
      const bgXml = (x.match(/<p:bg>[\s\S]*?<\/p:bg>/) || [""])[0]; if (bgXml.includes(`r:embed="${m.id}"`)) continue;   // 页面背景图不要
      const buf = await zip.file("ppt/media/" + m.file).async("nodebuffer");
      const meta2 = await sharp(buf).metadata().catch(() => null); if (!meta2) continue;
      if (Math.max(meta2.width, meta2.height) < 400 && meta2.format !== "jpeg") continue;   // 小图标（PNG 的小图）不要，照片留着
      const pic = (x.match(new RegExp('<p:pic>(?:(?!</p:pic>)[\\s\\S])*?r:embed="' + m.id + '"[\\s\\S]*?</p:pic>')) || [""])[0];
      const ext0 = pic.match(/<a:ext cx="(\d+)" cy="(\d+)"/); if (ext0 && Number(ext0[1]) > SW * 0.9 && Number(ext0[2]) > SH * 0.9) continue;   // 铺满整页的背景图
      const ext = /\.(png|jpe?g)$/i.test(m.file) ? path.extname(m.file).toLowerCase() : ".png";
      const name = `第${i + 1}页_图${imgs.length + 1}${ext}`; const out = path.join(picDir, name);
      if (ext === ".png" && !/\.png$/i.test(m.file)) await sharp(buf).png().toFile(out); else fs.writeFileSync(out, buf);
      imgs.push(name); pics++;
    }
    // 备注
    let notes = "";
    const rel = await relsOf(slides[i]); const nm = rel.match(/Target="\.\.\/notesSlides\/([^"]+)"/);
    if (nm && zip.file("ppt/notesSlides/" + nm[1])) { const nx = await zip.file("ppt/notesSlides/" + nm[1]).async("string"); notes = paragraphs(nx).map(p => p.text).filter(t => !/^\d+$/.test(t)).join(" "); }
    if (i === 0) { meta["标题"] = title || path.basename(file, ".pptx");
      const cand = (sub ? [{ text: sub }] : []).concat(body).map(p => p.text).filter(t => /[\u4e00-\u9fff]/.test(t) && t.length <= 40);
      if (cand.length) meta["副标题"] = cand[0];   // 封面上标题下面第一行中文，一般就是副标题
      // 封面上的图：挑面积最大、又不像 LOGO 的那张（产品图），放到新封面上
      let best = null;
      for (const n of imgs) { const m3 = await sharp(path.join(picDir, n)).metadata().catch(() => null); if (!m3) continue; const r3 = m3.width / m3.height;
        const st = await sharp(path.join(picDir, n)).resize(48, 48, { fit: "inside" }).raw().toBuffer({ resolveWithObject: true }).catch(() => null);
        let colors = 999; if (st) { const set = new Set(); for (let q = 0; q < st.data.length; q += st.info.channels) set.add((st.data[q] >> 5) * 64 + (st.data[q + 1] >> 5) * 8 + (st.data[q + 2] >> 5)); colors = set.size; }
        if (colors < 12 || r3 > 3.5) continue;   // 颜色很少、或者特别扁的，多半是 LOGO
        if (!best || m3.width * m3.height > best.a) best = { n, a: m3.width * m3.height }; }
      if (best) meta["封面图"] = "图片/" + best.n;
      continue; }
    if (/^(目录|议程|今天讲|这一次讲|本次讲|内容提要|agenda|contents)/i.test(title) || body.some(p => /^AGENDA$/i.test(p.text))) continue;   // 目录页：新课件会自己生成目录
    if (i === slides.length - 1 && /谢谢|感谢|thank|Q\s*&\s*A|结束/i.test(title + " " + body.map(p => p.text).join(" "))) { meta["结尾标题"] = title; const sub2 = body.find(p => p.text.length <= 40 && /[\u4e00-\u9fff]/.test(p.text)); if (sub2) meta["结尾副标题"] = sub2.text; continue; }
    const layoutName = await (async () => { const lr = rel.match(/Target="\.\.\/slideLayouts\/([^"]+)"/); if (!lr || !zip.file("ppt/slideLayouts/" + lr[1])) return ""; const lx = await zip.file("ppt/slideLayouts/" + lr[1]).async("string"); return (lx.match(/<p:cSld name="([^"]+)"/) || [])[1] || ""; })();
    const looksSection = /节标题|section|章节|SECTION/i.test(layoutName) || (title && body.length <= 1 && !tables.length && imgs.length <= 1 && (sub || body.length === 1) && body.every(p => p.text.length <= 40));
    if (looksSection && i < slides.length - 1) { md.push("", `## ${title}`); if (sub || body[0]) md.push(sub || body[0].text); if (imgs[0]) md.push(`![${title}](图片/${imgs[0]})`); parts++; continue; }
    md.push("", `### ${title || "第 " + (i + 1) + " 页"}`); pages++;
    // 左右分栏的页面：按文字框的位置分成几栏，每栏“一行短标题 + 下面几条” → 对比的几组（#### 组名）
    const live = blocks.filter(b => b.ps.length && !b.ps.every(q => q.text === title));
    const wide = live.filter(b => b.w > SW * 0.7), narrow = live.filter(b => b.w <= SW * 0.7);
    const cols = [];
    for (const b of narrow.sort((a, c) => a.x - c.x)) { const cx = b.x + b.w / 2; const col = cols.find(c => Math.abs(c.cx - cx) < SW * 0.12 || (b.x < c.x1 && b.x + b.w > c.x0)); if (col) { col.items.push(b); col.x0 = Math.min(col.x0, b.x); col.x1 = Math.max(col.x1, b.x + b.w); } else cols.push({ cx, x0: b.x, x1: b.x + b.w, items: [b] }); }
      // 一栏里同一行左右并排的几个框（比如“台阶 | 不超过 5mm”）合成一条“台阶：不超过 5mm”
      const rowsOf = (c) => { const rows = []; for (const b of c.items.sort((a, d) => a.y - d.y || a.x - d.x)) { const r = rows.find(r0 => Math.abs(r0.y - b.y) < SH * 0.025); if (r) r.boxes.push(b); else rows.push({ y: b.y, boxes: [b] }); }
        return rows.flatMap(r => r.boxes.length > 1 && r.boxes.every(b => b.ps.length === 1) ? [{ text: r.boxes.sort((a, d) => a.x - d.x).map(b => b.ps[0].text).join("："), lvl: 0 }] : r.boxes.sort((a, d) => a.x - d.x).flatMap(b => b.ps)); };
    // 是“分栏”还是“两排卡片”：分栏只有第一行是短标题；后面又出现“短标题 + 一段说明”的，是卡片排成了几排，不当分栏
    const headerLike = (t) => t.length <= 16 && !/[：:。，,；;？！]/.test(t);
    const colRows = cols.map(c => rowsOf(c));
    // 卡片排成几排时，一栏里是“短标题、说明、短标题、说明……”交替出现；分栏是“一个栏名 + 一串同类的条目”
    const alternating = (g) => g.length >= 4 && g.every((q, k) => headerLike(q.text) === (k % 2 === 0));
    const asGroups = cols.length >= 2 && cols.length <= 4 && !tables.length && colRows.every(g => g.length >= 3 && headerLike(g[0].text) && !alternating(g));
    const inOne = live.length >= 2 && live.length <= 4 && !tables.length && live.every(b => b.ps.length >= 2 && b.ps[0].text.length <= 16 && !/[。；;]$/.test(b.ps[0].text) && b.ps.slice(1).every(q => q.lvl >= b.ps[0].lvl));
    if (asGroups || inOne) {
      const groups = asGroups ? colRows : live.map(b => b.ps);
      for (const g of groups) { md.push(`#### ${g[0].text.replace(/[：:]$/, "")}`); g.slice(1).forEach(q => md.push("- " + q.text)); }
      if (asGroups) wide.forEach(b => b.ps.forEach(q => md.push("> " + q.text)));   // 分栏下面通栏的一段：当成提醒条
      imgs.forEach(n => md.push(`![${title}](图片/${n})`)); if (source) md.push("来源: " + source); if (notes) md.push("讲稿: " + notes);
      continue;
    }
    const items = [];
    for (const p of body) { if (p.lvl > 0 && items.length) items[items.length - 1] += "；" + p.text; else items.push(p.text); }
    const short = items.filter(t => t.length <= 60).length;
    if (items.length === 1 && items[0].length > 60) md.push(items[0]);   // 一大段话：照段落放
    else items.forEach(t => md.push("- " + t.replace(/^[-•·*]\s*/, "")));
    for (const t of tables) { md.push("| " + t[0].join(" | ") + " |", "|" + t[0].map(() => "---").join("|") + "|"); t.slice(1).forEach(r => md.push("| " + r.join(" | ") + " |")); }
    imgs.forEach(n => md.push(`![${title}](图片/${n})`));
    if (source) md.push("来源: " + source);
    if (notes) md.push("讲稿: " + notes);
  }
  // 旧 PPT 里页页都有的小图，多半是 LOGO：挑出现次数最多、又不太大的那张，存成 logo.png
  const cands = Object.entries(useCount).filter(([f, c]) => c >= Math.max(2, slides.length / 2) && zip.file("ppt/media/" + f)).sort((a, b) => b[1] - a[1]);
  // 母版、版式里放的图（不是背景的）也算：很多 PPT 的 LOGO 放在母版上
  for (const n of Object.keys(zip.files).filter(n => /^ppt\/(slideMasters|slideLayouts)\/[^/]+\.xml$/.test(n))) {
    const lx = await zip.file(n).async("string"), lr = await relsOf(n), bgX = (lx.match(/<p:bg>[\s\S]*?<\/p:bg>/) || [""])[0];
    for (const m of lr.matchAll(/Id="(rId\d+)"[^>]*Target="\.\.\/media\/([^"]+)"/g)) if (lx.includes(`r:embed="${m[1]}"`) && !bgX.includes(`r:embed="${m[1]}"`) && !cands.some(c => c[0] === m[2])) cands.push([m[2], 0]);
  }
  for (const [f] of cands) {
    const buf = await zip.file("ppt/media/" + f).async("nodebuffer"); const m = await sharp(buf).metadata().catch(() => null);
    if (!m || m.height > 900 || m.width > 2600 || (m.width / m.height < 1.2 && !m.hasAlpha) || Math.abs(m.width / m.height - SW / SH) < 0.05) continue;   // 太高、和页面一样比例的是背景，不是 LOGO
    await sharp(buf).png().toFile(path.join(picDir, "logo.png")); meta["LOGO"] = "图片/logo.png"; log("旧 PPT 里找到了 LOGO：图片/logo.png"); break;
  }
  const head = ["---", ...Object.entries(meta).map(([k, v]) => `${k}: ${v}`), "---"];
  log(`旧 PPT 读完了：${slides.length} 页 → ${parts} 个部分、${pages} 页内容，抠出 ${pics} 张图片`);
  return head.join("\n") + "\n" + md.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}
module.exports = { pptxToOutline };
