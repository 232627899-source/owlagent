// 解析课件大纲（Markdown 风格的纯文本）
//   ---            开头的设置区（标题、副标题、LOGO、颜色……），每行“名称: 内容”
//   ## 部分名      一个部分（自动生成章节页和目录）
//   ### 页面标题   一页内容；标题后面可以加 {版式}，不加就自动选
//   - 要点         列表；“小标题：说明”会排成卡片
//   | 表 | 格 |     表格
//   ![说明](图片)  图片
//   > 提醒         页面底部的提醒条
//   讲稿：……       这一页的讲稿（PowerPoint 备注）
//   标签：……       页面标题上方的英文小标题
const fs = require("fs");
const path = require("path");

const LAYOUT_ALIASES = {
  "卡片": "cards", "要点": "rows", "列表": "rows", "表格": "table", "数字": "stats", "数据": "stats", "对比": "compare",
  "流程": "flow", "步骤": "flow", "图文": "image", "图片": "image", "金句": "quote", "大字": "quote", "问答": "quiz",
  "小测": "quiz", "测验": "quiz", "文字": "text", "结尾": "closing", "多图": "gallery", "图集": "gallery", "相册": "gallery",
  "宫格": "grid", "九宫格": "grid", "两栏": "twocol", "双栏": "twocol", "时间线": "timeline", "历程": "timeline", "大事记": "timeline", "常见问题": "faq", "faq": "faq", "FAQ": "faq",
  "清单": "checklist", "检查清单": "checklist", "竖排步骤": "vsteps", "竖排": "vsteps", "重点": "highlight", "重点加要点": "highlight", "大图": "bigimage", "图在左": "imageL", "左图": "imageL", "图在右": "image", "大数字": "bignumber", "关键数字": "bignumber", "图片卡片": "imagecards", "产品系列": "imagecards", "人员介绍": "imagecards", "案例": "case", "等级": "levels", "台阶": "levels", "层级": "levels", "话术": "dialog", "对话": "dialog", "柱状图": "chart_bar", "图表": "chart_bar", "条形图": "chart_barh", "折线图": "chart_line", "趋势图": "chart_line", "饼图": "chart_pie",
};

// AI 写的大纲常带 Markdown 记号：**加粗**、`代码`、[文字](链接)、~~删除线~~，放进 PPT 前去掉
function clean(t) {
  return String(t || "").replace(/\[([^\]]+)\]\((?:https?:)?[^)]*\)/g, "$1").replace(/\*\*|__|~~|`/g, "").replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1$2").trim();
}
// 标题前面的编号程序会自己排，AI 写的“一、”“1.”“（一）”“第二部分：”去掉
function stripNo(t) {
  return t.replace(/^(第[一二三四五六七八九十\d]+(部分|章|节|讲|课)[：:、.\s]+|[一二三四五六七八九十]+[、.．]\s*|（[一二三四五六七八九十\d]+）\s*|\(\d+\)\s*|\d+(\.\d+)*[、.．)]\s+|\d+[、．]\s*)/, "").trim() || t;
}
function splitItem(t) {
  // “小标题：说明” → { title, desc }；中英文冒号都可以
  // 中文小标题最多 30 个字，英文小标题最多 60 个字符（英文单词长）
  // 找第一个当“分隔”用的冒号：8:30、12:00 这种数字中间的冒号是时间，不算
  let k = -1;
  for (let i = 0; i < t.length && i <= 60; i++) { const ch = t[i]; if (ch === "：" || (ch === ":" && !(/\d/.test(t[i - 1] || "") && /\d/.test(t[i + 1] || "")))) { k = i; break; } }
  if (k <= 0) return { title: "", desc: t.trim() };
  const title = t.slice(0, k).trim(), desc = t.slice(k + 1).trim();
  const ok = desc && (/[\u4e00-\u9fff]/.test(title) ? title.length <= 30 : !/^https?$/i.test(title));
  return ok ? { title, desc } : { title: "", desc: t.trim() };
}

function parse(file) {
  const raw = fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  let lines = raw.split("\n");
  // AI 回复开头常有一两句客套话：设置区的 --- 出现在前 15 行、前面又没有标题时，从 --- 开始读
  const fm = lines.findIndex(l => l.trim() === "---");
  if (fm > 0 && fm < 15 && !lines.slice(0, fm).some(l => /^#{1,3}\s/.test(l.trim()))) lines = lines.slice(fm);
  const meta = {};
  let i = 0;
  if (lines[0] && lines[0].trim() === "---") {
    for (i = 1; i < lines.length && lines[i].trim() !== "---"; i++) {
      const m = lines[i].match(/^\s*([^:：#]+?)\s*[:：]\s*(.*)$/);
      if (m) meta[clean(m[1])] = clean(m[2]);
    }
    i++;
  }
  const doc = { meta, title: meta["标题"] || "", sections: [], warnings: [] };
  let section = null, slide = null, table = null, compareSide = null;
  const ensureSection = () => {
    if (!section) { section = { title: "", en: "", sub: "", image: null, slides: [] }; doc.sections.push(section); }
    return section;
  };
  const closeTable = () => { if (table && slide) slide.tables.push(table); table = null; };
  // 手写大纲的常见写法先统一：制表符当空格；全角花括号｛｝当成 {}；“###标题”“-要点”这种不带空格的补上空格；
  // 标题末尾用（）或【】括起来的、正好是版式名的（比如“（清单）”），也当成版式标记
  const tidyLine = (raw) => {
    let x = raw.replace(/\t/g, " ").replace(/｛/g, "{").replace(/｝/g, "}");
    x = x.replace(/^(\s*)(#{1,4})(?=[^#\s])/, "$1$2 ");
    x = x.replace(/^(\s*)([-*•·])(?=[^\s\-*•·])/, "$1$2 ");
    x = x.replace(/^(\s*)(\d{1,2})([、．)）])(?=\S)/, (m, a, n, p2) => `${a}${n}${p2 === "）" ? ")" : p2 === "．" ? "." : p2} `);
    const hm = x.match(/^(\s*#{2,3}\s+.+?)\s*[（(【\[]\s*([^（）()【】\[\]]{1,8})\s*[）)】\]]\s*$/);
    if (hm && !/\{[^}]*\}\s*$/.test(x) && LAYOUT_ALIASES[hm[2].trim()]) x = `${hm[1]} {${hm[2].trim()}}`;
    return x;
  };
  for (; i < lines.length; i++) {
    const line = tidyLine(lines[i]);
    const t = line.trim();
    if (/^<!--.*-->$/.test(t)) continue;
    if (!t) { closeTable(); continue; }
    let m;
    if ((m = t.match(/^#\s+(.+)$/)) && !t.startsWith("##")) { doc.title = doc.title || clean(m[1]); continue; }
    if ((m = t.match(/^##\s+(.+?)\s*(\{([^}]*)\})?$/)) && !t.startsWith("###")) {
      closeTable(); slide = null; compareSide = null;
      const opts = (m[3] || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const en = (opts.find(o => /^英文[:：]/.test(o)) || "").replace(/^英文[:：]\s*/, "");
      const isClosing = opts.some(o => LAYOUT_ALIASES[o] === "closing");
      section = { title: stripNo(clean(m[1])), en, sub: "", image: null, slides: [], closing: isClosing };
      doc.sections.push(section); continue;
    }
    if ((m = t.match(/^###\s+(.+?)\s*(\{([^}]*)\})?$/)) && !t.startsWith("####")) {
      closeTable(); compareSide = null;
      let layout = (m[3] || "").trim();
      layout = LAYOUT_ALIASES[layout] || layout || "";
      slide = { title: stripNo(clean(m[1])), layout, kicker: "", items: [], paras: [], tables: [], images: [], notes: [], callouts: [], sides: [], source: "" };
      ensureSection().slides.push(slide); continue;
    }
    if ((m = t.match(/^####\s+(.+)$/))) {
      if (!slide) continue;
      closeTable(); compareSide = { title: stripNo(clean(m[1])), items: [] }; slide.sides.push(compareSide); continue;
    }
    if ((m = clean(t).match(/^(讲稿|备注)[:：]\s*(.*)$/))) { (slide ? slide.notes : ensureSection().notes = ensureSection().notes || []).push(m[2]); continue; }
    if ((m = clean(t).match(/^(标签|英文标签)[:：]\s*(.*)$/)) && slide) { slide.kicker = m[2]; continue; }
    if ((m = clean(t).match(/^(来源|出处)[:：]\s*(.*)$/)) && slide) { slide.source = m[2]; continue; }
    if ((m = t.match(/^!\[([^\]]*)\]\(([^)]+)\)$/))) {
      const img = { alt: m[1], path: m[2].trim() };
      if (slide) slide.images.push(img); else ensureSection().image = img;
      continue;
    }
    if (t.startsWith("|")) {
      const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => clean(c));
      if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
      if (!table) table = [];
      table.push(cells); continue;
    }
    closeTable();
    if ((m = t.match(/^>\s*(.*)$/))) { if (slide) slide.callouts.push(clean(m[1])); continue; }
    if ((m = t.match(/^([-*•]|\d+[.、)])\s+(.+)$/))) {
      // 缩进的下一级要点：接到上一条的说明后面，不单独成一条
      const nested = /^(\s{2,}|\t)/.test(line);
      if (!slide) {   // 直接写在“## 部分”下面、上面没有“### 页面”的要点：自动建一页，标题用部分名，不丢
        const sec0 = ensureSection(); slide = { title: sec0.title || doc.title || "要点", layout: "", kicker: "", items: [], paras: [], tables: [], images: [], notes: [], callouts: [], sides: [], source: "", auto: true };
        sec0.slides.push(slide); doc.autoPages = (doc.autoPages || 0) + 1;
      }
      const host = compareSide ? compareSide.items : slide ? slide.items : null;
      if (nested && host && host.length) { const last = host[host.length - 1]; const extra = clean(m[2]); last.desc = last.desc ? last.desc + "；" + extra : extra; continue; }
      const item = splitItem(clean(m[2]));
      if (compareSide) compareSide.items.push(item); else if (slide) slide.items.push(item);
      else ensureSection().sub = ensureSection().sub ? ensureSection().sub + " " + m[2] : m[2];
      continue;
    }
    const ct = clean(t);
    if (slide) slide.paras.push(ct);
    else if (section) section.sub = section.sub ? section.sub + " " + ct : ct;
  }
  closeTable();
  // 去掉 AI 结尾的客套话（“希望对您有帮助”“如需调整请告诉我”）
  for (const sec of doc.sections) for (const sl of sec.slides) sl.paras = sl.paras.filter(x => !/^(希望|如需|如有|以上|需要我|欢迎|祝)/.test(x) || x.length > 40);
  return doc;
}

module.exports = { parse, splitItem };
