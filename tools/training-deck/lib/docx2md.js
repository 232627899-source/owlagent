// 把 Word 写的大纲转成程序能读的格式：
//   “标题 1”样式 → 一个部分（##），“标题 2” → 一页（###），“标题 3” → 对比页里的一栏（####）
//   项目符号、编号列表 → 要点（- ）；表格 → 表格；最前面“名称: 内容”这样的段落 → 设置区
//   图片照常写成 ![说明](图片/文件名.png) 这样的文字
const fs = require("fs");
function loadJSZip() { return require(require.resolve("jszip", { paths: [require.resolve("pptxgenjs")] })); }
const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const paraText = (p) => unesc((p.match(/<w:t(?: [^>]*)?>[^<]*<\/w:t>|<w:tab\/>|<w:br\/>/g) || []).map(t => t.startsWith("<w:t") ? t.replace(/<[^>]+>/g, "") : t === "<w:tab/>" ? " " : "\n").join(""));
async function docxToMarkdown(file) {
  const JSZip = loadJSZip(); const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const doc = await zip.file("word/document.xml").async("string");
  const stylesXml = zip.file("word/styles.xml") ? await zip.file("word/styles.xml").async("string") : "";
  const names = {}; for (const m of stylesXml.matchAll(/<w:style [^>]*w:styleId="([^"]+)"[^>]*>[\s\S]*?<w:name w:val="([^"]+)"/g)) names[m[1]] = m[2].toLowerCase();
  const level = (p) => {
    const id = (p.match(/<w:pStyle w:val="([^"]+)"/) || [])[1]; if (!id) return 0;
    const n = (names[id] || id).toLowerCase().replace(/\s+/g, "");
    if (/^(title|标题)$/.test(n)) return 1;
    const m = n.match(/^(heading|标题)(\d)$/) || id.match(/^(Heading)?(\d)$/); return m ? Number(m[2]) + 1 : 0;
  };
  const body = doc.slice(doc.indexOf("<w:body>") + 8, doc.lastIndexOf("</w:body>"));
  const out = []; const meta = []; let started = false;
  for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[ >][\s\S]*?<\/w:p>|<w:p\/>/g)) {
    const blk = m[0];
    if (blk.startsWith("<w:tbl>")) {
      const rows = [...blk.matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)].map(r => [...r[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map(c => [...c[0].matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map(p => paraText(p[0]).trim()).filter(Boolean).join(" ").replace(/\|/g, "／")));
      rows.forEach((r, i) => { out.push("| " + r.join(" | ") + " |"); if (i === 0) out.push("|" + r.map(() => "---").join("|") + "|"); }); out.push(""); started = true; continue;
    }
    const t = paraText(blk).trim(); if (!t) { out.push(""); continue; }
    const lv = level(blk);
    if (lv) { started = true; out.push(""); out.push("#".repeat(lv) + " " + t); continue; }
    if (!started && /^[^:：\s]{1,10}\s*[:：]/.test(t)) { meta.push(t.replace(/：/, ":")); continue; }
    started = true;
    const sid = (blk.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || "";
    const isList = /<w:numPr>/.test(blk) || /list|列表|列出段落|项目符号|编号/.test((names[sid] || sid).toLowerCase());
    out.push(isList && !/^([-*•]|\d+[.、)])\s/.test(t) ? "- " + t : t);
  }
  return (meta.length ? "---\n" + meta.join("\n") + "\n---\n" : "") + out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}
module.exports = { docxToMarkdown };
