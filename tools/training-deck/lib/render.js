// 把解析好的大纲排成 PPT
const pptxgen = require("pptxgenjs");
const path = require("path");
const fs = require("fs");
const { applyTheme } = require("./apply_theme.js");
const { postprocess } = require("./postprocess.js");
const { fit } = require("./fit.js");
const { iconFor } = require("./icons.js");
const { makeBackgrounds } = require("./bg.js");

const W = 13.333, MX = 0.75, CW = W - 2 * MX, TOP = 1.75, BOTTOM = 6.62;
const tint = (hex, f) => { const n = parseInt(hex, 16); const c = [n >> 16, (n >> 8) & 255, n & 255].map(v => Math.round(v + (255 - v) * f)); return c.map(v => v.toString(16).padStart(2, "0")).join("").toUpperCase(); };
const PRESETS = { "商务红蓝": ["E3262E", "1677D2"], "科技蓝": ["1677D2", "0EA5E9"], "清新绿": ["0F766E", "D97706"], "稳重藏青": ["1E3A8A", "C2410C"], "活力橙": ["EA580C", "0F766E"], "典雅紫": ["7C3AED", "0891B2"] };
const LAYOUT_NAMES = { rows: "要点", cards: "卡片", stats: "数字", table: "表格", compare: "对比", flow: "流程", image: "图文（图在右）", imageL: "图文（图在左）", quote: "金句", text: "文字", quiz: "问答", gallery: "多图",
  grid: "宫格", twocol: "两栏要点", timeline: "时间线", faq: "常见问题", checklist: "清单", vsteps: "竖排步骤", highlight: "重点加要点", bigimage: "大图", bignumber: "一个大数字", imagecards: "图片卡片", case: "案例", levels: "等级卡片", chart_bar: "柱状图", chart_barh: "条形图", chart_line: "折线图", chart_pie: "饼图", dialog: "话术对话" };
const cleanHex = (s, d) => (/^#?[0-9A-Fa-f]{6}$/.test(String(s || "")) ? String(s).replace("#", "").toUpperCase() : d);


// 大标题：放得下一行就用一行（字号不小于 oneLineMin）；放不下就在逗号或中间断成两行，两行长短匀称
function titleFit(text, boxW, boxH, maxPt, minPt, oneLineMin) {
  const { lineCount } = require("./fit.js");
  for (let pt = maxPt; pt >= oneLineMin; pt -= 0.5) if (lineCount(text, pt, boxW) === 1) return { text, pt };
  if (text.includes("\n")) return { text, pt: fit(text, boxW, boxH, maxPt, minPt, 1.1).pt };
  const chars = [...text], mid = chars.length / 2, isWord = (c) => /[A-Za-z0-9]/.test(c || "");
  // 可以断开的位置：标点后面、左括号前面、空格处；不在英文单词和数字中间断
  const ok = (i) => i > 1 && i < chars.length - 1 && !(isWord(chars[i - 1]) && isWord(chars[i]));
  const prefer = (i) => "，、：；,:;）)".includes(chars[i - 1]) || "（(".includes(chars[i]) || chars[i] === " " || chars[i - 1] === " ";
  let cut = -1, best = 1e9;
  for (let i = 2; i < chars.length - 1; i++) if (prefer(i) && ok(i) && Math.abs(i - mid) < best) { best = Math.abs(i - mid); cut = i; }
  if (cut < 0 || best > chars.length / 3) { cut = -1; best = 1e9; for (let i = 2; i < chars.length - 1; i++) if (ok(i) && Math.abs(i - mid) < best) { best = Math.abs(i - mid); cut = i; } }
  if (cut < 0) cut = Math.ceil(mid);
  const two = chars.slice(0, cut).join("").trimEnd() + "\n" + chars.slice(cut).join("").trimStart();
  return { text: two, pt: fit(two, boxW, boxH, maxPt, minPt, 1.1).pt };
}

// ---------- 自动选版式：先按内容和字数列出合适的几种，再避开前面刚用过的，整份课件看起来不单调 ----------
// 按宽度截短：超出就留前面一段，加省略号
const clip = (t, maxUnits) => { let u = 0, out = ""; for (const ch of String(t)) { const w = ch.codePointAt(0) >= 0x2e80 ? 1 : 0.55; if (u + w > maxUnits - 1) return out + "…"; u += w; out += ch; } return out; };
const units = (t) => [...String(t || "")].reduce((a, ch) => a + (ch.codePointAt(0) >= 0x2e80 ? 1 : 0.55), 0);
const CAP = { image: 6, imageL: 6, dialog: 6, rows: 6, cards: 6, grid: 8, twocol: 12, timeline: 6, faq: 6, checklist: 8, vsteps: 6, flow: 6, highlight: 5, stats: 4, quiz: 6 };
// 话术对话：说话人是谁。them = 客户一方；us = 我们；bad = 不要这样说；good = 要这样说
function roleOf(t) {
  const x = String(t || "").replace(/\s/g, "");
  if (/^(错误说法|错误示范|别这样说|不要这样说|不要说|错误|wrong|don'?tsay)$/i.test(x)) return "bad";
  if (/^(正确说法|正确示范|要这样说|这样说|建议说|可以这样说|正确|right|say)$/i.test(x)) return "good";
  if (/^(客户|顾客|对方|买家|老板|采购|客户说|客户问|对方说|customer|client|buyer)$/i.test(x)) return "them";
  if (/^(我们|我|销售|业务员|我们说|你|你说|回答|应答|sales|us|we|you|agent)$/i.test(x)) return "us";
  return null;
}
function features(sl) {
  const it = sl.items, n = it.length, mean = (f) => n ? it.reduce((a, x) => a + f(x), 0) / n : 0;
  const allTitled = n > 0 && it.every(x => x.title);
  return { n, allTitled, avgDesc: mean(x => units(x.desc)), avgTitle: mean(x => units(x.title)), maxDesc: Math.max(0, ...it.map(x => units(x.desc))),
    paraLen: units(sl.paras.join("")), imgs: sl.images.length,
    numeric: allTitled && n >= 2 && n <= 4 && it.every(x => /^[±+\-–~约]?\s*\d/.test(x.title) && units(x.title) <= 9 && units(x.desc) <= 40) && !it.every(x => /^(19|20)\d{2}(\s*[年.\-/]|$)/.test(x.title)),   // 数字页的说明要短，长的放不进数字卡片
    dates: allTitled && n >= 3 && it.every(x => /^(\d{4}(\s*[.\-/年]\s*\d{1,2}(月)?)?(年)?|\d{1,2}\s*月|Q[1-4]|第[一二三四五六七八九十\d]+(年|季度|阶段|期|周|天)|(19|20)\d{2}s?)/.test(x.title)),
    questions: n >= 2 && it.filter(x => /[？?]/.test(x.title) && x.desc && !/→|->/.test(x.desc)).length >= Math.ceil(n * 0.6),
    // 只有标题明确说是步骤、流程，或者每条写着“第几步”，才算步骤；“我们怎么做项目”这种讲做法、讲原则的不算
    sequential: /步骤|流程|顺序|几步|[一二三四五六七八九十\d]\s*步|steps?\b|process|workflow/i.test(sl.title) || it.filter(x => /^第?[一二三四五六七八九十\d]+\s*步|^step\s*\d/i.test(x.title || x.desc)).length >= 2,
    checklisty: /清单|检查|要求|注意事项|规矩|规定|必须|红线|禁止|checklist|requirements?|rules?/i.test(sl.title),
    levels: allTitled && n >= 3 && n <= 5 && it.every(x => /^(V\d|L\d|P\d|[A-E]\s*级|[一二三四五]\s*级|第[一二三四五]\s*(级|层|档|阶)|初级|中级|高级|入门|进阶|专家|level\s*\d|tier\s*\d)/i.test(x.title)),
    dialog: allTitled && n >= 2 && it.every(x => roleOf(x.title)) && it.some(x => roleOf(x.title) === "them") && it.some(x => roleOf(x.title) !== "them"),
    caseLike: allTitled && n >= 3 && n <= 5 && it.filter(x => /^(背景|起因|情况|问题|经过|过程|做法|处理|应对|结果|后果|教训|启示|经验|反思|background|problem|action|result|lesson)/i.test(x.title)).length >= 3 };
}
const it0num = (sl) => sl.items.length === 1 && sl.items[0].title && /^[±+\-–~约]?\s*\d/.test(sl.items[0].title) && units(sl.items[0].title) <= 9;
function candidates(sl) {
  const f = features(sl), c = [];
  const add = (layout, score) => c.push({ layout, score });
  if (sl.tables.length) return [{ layout: "table", score: 100 }];
  if (sl.sides.length >= 2) return [{ layout: "compare", score: 100 }];
  if (f.imgs >= 2 && f.imgs <= 4 && f.n === f.imgs && f.allTitled) return [{ layout: "imagecards", score: 96 }];   // 几张图各配一段说明：产品系列、人员介绍
  if (f.imgs >= 2) return [{ layout: "gallery", score: 95 }];
  if (f.imgs === 1) {
    if (f.numeric && f.maxDesc <= 24) return [{ layout: "stats", score: 95 }];   // 数字配图：左边一栏窄，说明要很短
    if (!f.n && f.paraLen <= 60) return [{ layout: "bigimage", score: 90 }];
    add("image", 80); add("imageL", 79); if (f.sequential && f.n >= 3) add("vsteps", 78);
    return c;
  }
  if (f.numeric) add("stats", 92);
  if (f.n === 1 && it0num(sl)) add("bignumber", 93);                                   // 只有一个关键数字
  if (f.dialog) add("dialog", 94);                                                     // 话术对话：客户说什么、我们怎么接
  if (f.caseLike) add("case", 90);                                                     // 案例：背景、经过、结果、教训
  if (f.levels) add("levels", 89);                                                     // 等级、层级：V0 到 V3、初级到高级
  if (f.dates && f.n <= 8) add("timeline", 92);
  if (f.questions && f.n <= 6) add("faq", 90);
  if (f.sequential && f.n >= 3 && f.n <= 6) { const roomy = f.n <= 5 && f.avgDesc <= 28; add("flow", roomy ? 82 : 66); add("vsteps", roomy ? 76 : 84); }
  if (f.checklisty && f.n >= 3) add("checklist", 78);
  if (sl.paras.length && f.n >= 2 && f.n <= 5 && f.paraLen <= 90) add("highlight", 80);
  if (f.allTitled && f.n >= 2 && f.n <= 6 && f.avgDesc <= 70 && f.maxDesc <= 110) add("cards", f.n === 5 ? 66 : 72);
  if (f.n >= 5 && f.n <= 8 && f.avgDesc <= 30 && f.maxDesc <= 48 && f.avgTitle <= 12) add("grid", f.n >= 7 ? 80 : 70);   // 宫格只放短内容：有一条特别长的就不用
  if (f.n >= 6 && f.avgDesc <= 42) add("twocol", f.n >= 7 ? 78 : 66);   // 条数再多也行，每页最多 12 条，平均分页
  if (f.n) add("rows", f.avgDesc > 70 ? 74 : 60);
  if (!f.n && sl.paras.length) { if (f.paraLen <= 50 && sl.paras.length === 1) add("quote", 85); else add("text", 60); }
  if (!c.length) add("text", 50);
  return c;
}

// 图表的数据：表格第一行是表头（第一格是类别名，后面是各组数据的名字），下面每行第一格是类别，后面是数字
function chartData(sl) {
  const tb = sl.tables[0]; if (!tb || tb.length < 2) return null;
  const num = (v) => { const m = String(v).replace(/[,，\s]/g, "").match(/^[-+]?\d+(\.\d+)?/); return m ? Number(m[0]) : NaN; };
  const head = tb[0], body = tb.slice(1).filter(r => r.some(c => String(c).trim()));
  const series = head.slice(1).map((name, j) => ({ name: name || `数据${j + 1}`, labels: body.map(r => String(r[0] || "")), values: body.map(r => num(r[j + 1])) }));
  if (!series.length || series.some(x => x.values.some(v => Number.isNaN(v)))) return null;
  const unit = (String(body[0][1] || "").match(/[%％万千元台个次人天小时]+$/) || [""])[0];
  return { series, unit };
}
function chooseLayout(sl, history = []) {
  if (sl.layout) return sl.layout;
  const cs = candidates(sl).sort((a, b) => b.score - a.score);
  // 只在“差不多一样合适”的几种里换：比最合适的低 6 分以上的不考虑，宁可同一种版式换个样子，也不硬换不合适的版式
  const fit = cs.filter(x => x.score >= cs[0].score - 6);
  if (fit.length === 1) return fit[0].layout;
  const recent = history.slice(-6);
  let best = null;
  for (const x of fit) {
    let sc = x.score;
    if (recent[recent.length - 1] === x.layout) sc -= 5;
    if (recent.slice(-3, -1).includes(x.layout)) sc -= 2;
    sc -= recent.filter(l => l === x.layout).length;
    if (!best || sc > best.sc) best = { layout: x.layout, sc };
  }
  return best.layout;
}
function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out.length ? out : [[]]; }
// 分页时每页差不多一样多：12 条分两页是 6 + 6，不是 9 + 3
function balanced(arr, cap) { const pages = Math.max(1, Math.ceil(arr.length / cap)); return chunk(arr, Math.ceil(arr.length / pages)); }

function planDeck(doc) {
  const plan = [{ kind: "cover" }];
  // 大纲自检：空的部分不排章节页；只有标题的页面当成一句话的页面；标题重复的提醒一下
  for (const sec of doc.sections) if (!sec.closing && sec.title && !sec.slides.length) { doc.warnings.push(`部分「${sec.title}」下面没有页面，没有给它排章节页`); sec.empty = true; }
  doc.sections = doc.sections.filter(s => !s.empty);
  if (doc.autoPages) doc.warnings.push(`有 ${doc.autoPages} 处要点直接写在部分名下面（上面没有“### 页面标题”），已经自动给它们建了页，标题用的是部分名`);
  const seen = {};
  for (const sec of doc.sections) for (const sl of sec.slides) {
    if (!sl.items.length && !sl.paras.length && !sl.images.length && !sl.tables.length && !sl.sides.length && !sl.callouts.length) { doc.warnings.push(`「${sl.title}」这一页只有标题，没有内容，先把标题当成一句话排了`); sl.paras = [sl.title]; sl.layout = sl.layout || "quote"; }
    if (seen[sl.title]) doc.warnings.push(`有两页标题都是「${sl.title}」，看看是不是重复了`); seen[sl.title] = true;
  }
  const parts = doc.sections.filter(s => !s.closing && s.title);
  if (parts.length >= 2) plan.push({ kind: "agenda", parts });
  let closing = null; const history = [], used = {};
  for (const sec of doc.sections) {
    if (sec.closing) { closing = sec; continue; }
    const partIdx = parts.indexOf(sec);
    if (sec.title) plan.push({ kind: "section", sec, partIdx, parts });
    for (const sl of sec.slides) {
      // 一页只有一条提醒、别的什么都没有：把提醒当成这一页的金句，不留一张空卡片
      if (!sl.items.length && !sl.paras.length && !sl.images.length && !sl.tables.length && !sl.sides.length && sl.callouts.length) { sl.paras = sl.callouts.map(c => c.replace(/^[^：:]{1,6}[：:]\s*/, "")); sl.callouts = []; }
      let layout = chooseLayout(sl, history);
      // 大纲里指定的版式放不下这一页的全部内容时（比如标了{要点}却写了两组对比），改用能放下的版式，并在检查报告里说明
      if (sl.layout) {
        const lacks = [];
        if (sl.sides.length >= 2 && layout !== "compare") lacks.push("对比的几组");
        if (sl.tables.length && !(layout === "table" || layout.startsWith("chart"))) lacks.push("表格");
        if (sl.items.length && ["quote", "bigimage"].includes(layout)) lacks.push("要点");
        if (layout === "bignumber" && sl.items.length > 1) lacks.push("其余几条");
        if (["case", "dialog", "levels", "timeline", "faq", "stats", "imagecards"].includes(layout) && !sl.items.length) lacks.push("要点");
        if (sl.images.length && !["image", "imageL", "gallery", "imagecards", "bigimage", "stats", "vsteps", "table"].includes(layout) && !(sl.sides.length >= 2)) lacks.push("图片");
        if (lacks.length) {
          const auto = chooseLayout(Object.assign({}, sl, { layout: null }), history);
          doc.warnings.push(`「${sl.title}」标的是「${LAYOUT_NAMES[layout] || layout}」版式，放不下这一页的${lacks.join("、")}，改用了「${LAYOUT_NAMES[auto] || auto}」`);
          layout = auto;
        }
        if (layout === "text" && sl.items.length) { sl.paras = sl.paras.concat(sl.items.map(c => (c.title ? c.title + "：" : "") + c.desc)); sl.items = []; }   // 最后还是文字页的：要点当成一行行文字
      }
      if (layout.startsWith("chart") && !chartData(sl)) { doc.warnings.push(`「${sl.title}」要画图表，但表格里的数字读不出来，先按表格排了（第一列写名称，其余每列都是数字）`); layout = "table"; }
      history.push(layout);
      const variant = used[layout] = (used[layout] === undefined ? 0 : used[layout] + 1);   // 同一种版式第几次用：换着用几种样子
      const shortItems = sl.items.length && sl.items.reduce((a, x) => a + units((x.title || "") + x.desc), 0) / sl.items.length <= 22;
      const cap = layout === "rows" && sl.callouts.length ? 5 : layout === "checklist" && shortItems ? 12 : layout === "faq" && shortItems ? 8 : CAP[layout];   // 每条都很短的清单，一页放得下 12 条，不必拆页
      // 表格、对比、多图页上另外写的要点：一两句短的放标题下面；多的另起一页，按内容自己选版式
      const extraLen = sl.items.reduce((a, c) => a + units((c.title || "") + c.desc), 0);
      const stripOk = layout === "gallery" && sl.items.length <= 3 && sl.items.every(c => units((c.title || "") + c.desc) <= 24);   // 多图页底下一排最多放三条短的
      if ((layout === "table" || layout === "compare" || layout === "gallery") && sl.items.length && (extraLen > 40 || sl.items.length > 2) && !stripOk) {
        const itemsOnly = Object.assign({}, sl, { tables: [], sides: [], images: [], paras: [], layout: "" });
        const follow = chooseLayout(itemsOnly, history);
        const picsToo = layout === "compare" && sl.images.length > 0, total = picsToo ? 3 : 2;
        if (layout === "table") { const t = sl.tables[0] || [[]]; plan.push({ kind: "content", sl, sec, layout: "table", variant, table: t, items: [], cont: 0, total, only: "table" }); }
        else plan.push({ kind: "content", sl, sec, layout, variant, items: [], cont: 0, total, only: layout === "compare" ? "sides" : "images", imagesFollow: picsToo });
        if (picsToo) plan.push({ kind: "content", sl, sec, layout: sl.images.length >= 2 ? "gallery" : "bigimage", variant: 0, items: [], cont: 1, total, only: "images" });
        plan.push({ kind: "content", sl, sec, layout: follow, variant: 0, items: sl.items, cont: total - 1, total, only: "items" });
        continue;
      }
      if (layout === "compare" && sl.images.length && !(sl.tables.length)) {   // 对比页上配了图：对比一页，图片接着一页
        plan.push({ kind: "content", sl, sec, layout: "compare", variant, items: sl.items, cont: 0, total: 2, imagesFollow: true });
        plan.push({ kind: "content", sl, sec, layout: sl.images.length >= 2 ? "gallery" : "bigimage", variant: 0, items: [], cont: 1, total: 2, only: "images" });
        continue;
      }
      if (layout === "table" && sl.sides.length >= 2) {   // 一页上既有表格又有几组对比：表格一页，对比接着一页
        const t = sl.tables[0] || [[]];
        plan.push({ kind: "content", sl, sec, layout: "table", variant, table: t, cont: 0, total: 2, only: "table" });
        plan.push({ kind: "content", sl, sec, layout: "compare", variant: 0, items: [], cont: 1, total: 2, only: "sides" });
        doc.warnings.push(`「${sl.title}」这一页既有表格又有对比，分成了两页`);
        continue;
      }
      if (layout === "table") {
        const t = sl.tables[0] || [[]]; const head = t[0], body = t.slice(1);
        balanced(body, sl.callouts.length ? 7 : 9).forEach((c, k, all) => plan.push({ kind: "content", sl, sec, layout, variant, table: [head, ...c], cont: k, total: all.length }));
      } else if (cap && sl.items.length > cap) {
        let off = 0; balanced(sl.items, cap).forEach((c, k, all) => { plan.push({ kind: "content", sl, sec, layout, variant: variant + k, items: c, cont: k, total: all.length, offset: off }); off += c.length; });
      } else plan.push({ kind: "content", sl, sec, layout, variant, items: sl.items, table: sl.tables[0], cont: 0, total: 1 });
    }
  }
  plan.push({ kind: "closing", sec: closing });
  return plan;
}

// 这台电脑装没装某种字体（看系统和用户的字体文件夹里有没有它的字体文件）
function fontInstalled(pattern) {
  const dirs = process.platform === "win32" ? [path.join(process.env.WINDIR || "C:\\Windows", "Fonts"), path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Windows", "Fonts")]
    : process.platform === "darwin" ? ["/Library/Fonts", path.join(process.env.HOME || "", "Library", "Fonts"), "/System/Library/Fonts"] : ["/usr/share/fonts", "/usr/local/share/fonts", path.join(process.env.HOME || "", ".fonts"), path.join(process.env.HOME || "", ".local/share/fonts")];
  const walk = (d, depth = 0) => { try { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (pattern.test(f)) return true; if (depth < 3 && fs.statSync(p).isDirectory() && walk(p, depth + 1)) return true; } } catch (e) {} return false; };
  return dirs.some(d => d && walk(d));
}
const sourceHanInstalled = () => fontInstalled(/SourceHanSans|思源黑体/i);
// Linux 没有一定会有的中文字体：装了哪种开源中文黑体就用哪种
const LINUX_FONTS = [[/NotoSansCJK/i, "Noto Sans CJK SC"], [/NotoSansSC/i, "Noto Sans SC"], [/wqy-?microhei/i, "WenQuanYi Micro Hei"], [/wqy-?zenhei/i, "WenQuanYi Zen Hei"]];
async function build(doc, baseDir, outFile, log = console.log) {
  const M = doc.meta;
  const preset = PRESETS[M["配色"]] || PRESETS["商务红蓝"];
  if (M["配色"] && !PRESETS[M["配色"]]) doc.warnings.push(`没有“${M["配色"]}”这种配色，可以用：${Object.keys(PRESETS).join("、")}`);
  let colors = { primary: cleanHex(M["主色"], preset[0]), secondary: cleanHex(M["辅色"], preset[1]) };
  // 字体：默认思源黑体 Light。没写字体、而这台电脑又没装思源黑体时，Windows 改用微软雅黑、Mac 改用苹方、Linux 改用已装的开源中文黑体，免得打开 PPT 时被换成别的字体
  let FONT = M["字体"] || "思源黑体 Light";
  if (!M["字体"] && !sourceHanInstalled()) {
    const alt = process.platform === "win32" ? "微软雅黑" : process.platform === "darwin" ? "PingFang SC" : (LINUX_FONTS.find(([file]) => fontInstalled(file)) || [])[1];
    if (alt) { FONT = alt; doc.warnings.push(`这台电脑没装思源黑体，这次用了${alt}。想用思源黑体：免费下载安装后再生成一次`); }
    else doc.warnings.push("这台电脑没装中文字体，在这里打开或转成 PDF 时中文会变成方框。装一种开源中文字体（Debian / Ubuntu：sudo apt install fonts-noto-cjk）后再生成一次");
  }
  const company = M["公司"] || "";
  const brand = M["页脚"] || company;
  const useIcons = !/^(关|否|不|no|off)/i.test(M["图标"] || "开");
  const EN = /^(英文|英语|english|en)$/i.test(M["语言"] || "");
  const TX = EN ? { agenda: () => "What we will cover", cont: " (cont.)", presenter: "Presenter: ", opening: (t) => `Opening: today we cover "${t}".`, part: (n, t) => `Part ${n}: ${t}.`, thanks: "Thank you",
                    who: "Contact", mats: "Materials", qa: "Leave time for questions.", answers: "Answers: ", points: "Key points: ", sep: "; ", end: "." }
                : { agenda: (k) => `这一次讲${["", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"][k] || k}件事`, cont: "（续）", presenter: "主讲：", opening: (t) => `开场：今天讲「${t}」。`, part: (n, t) => `第 ${n} 部分：${t}。`, thanks: "谢谢",
                    who: "找谁", mats: "资料在哪", qa: "最后留时间提问。", answers: "答案：", points: "这一页讲：", sep: "；", end: "。" };
  // 图片清晰度：放在页面上的宽度（英寸）× 110 像素以上才不糊；顺便记下用到了哪些图片
  const checkSharp = async (f, wIn, where) => { if (!f) return; used.add(path.resolve(f)); const m = await sharp(f).metadata().catch(() => null); if (m && m.width < wIn * 110) warnAt(`图片不够清晰：${path.basename(altSource(f))} 只有 ${m.width}×${m.height}，放在「${where}」会有点糊，换一张大一点的更好`); };
  const altSource = (f) => { const b = path.basename(f); return b.startsWith("产品图_") ? b.replace(/^产品图_/, "") : b; };
  // 手机拍的大照片：太大的缩到长边 2400 像素（投影、打印都够清楚），按拍照时的方向摆正，PPT 不会一下子变成几十 MB
  //   排版前先把大纲里用到的图片都过一遍，排版时直接用处理好的那份
  const tamedMap = {}, tamedNames = {};
  const tamed = (f) => tamedMap[f] || f;
  const tameAll = async () => {
    const sharp = require("sharp");
    const paths = new Set();
    for (const k of ["LOGO", "深色LOGO", "封面图", "封面照片", "结尾图"]) if (M[k]) paths.add(M[k]);
    for (const sec of doc.sections) { if (sec.image) paths.add(typeof sec.image === "string" ? sec.image : sec.image.path); for (const sl of sec.slides) for (const im of sl.images) paths.add(im.path); }
    for (const p0 of paths) {
      if (typeof p0 !== "string" || !p0) continue;
      const f = path.isAbsolute(p0) ? p0 : path.join(baseDir, p0); if (!fs.existsSync(f) || !/\.(jpe?g|png|webp)$/i.test(f)) continue;
      const m = await sharp(f).metadata().catch(() => null); if (!m) continue;
      const big = Math.max(m.width, m.height) > 2400, turned = (m.orientation || 1) > 1, heavy = m.format === "jpeg" && fs.statSync(f).size > 1.5e6;
      if (!big && !turned && !heavy) continue;
      fs.mkdirSync(cache, { recursive: true });
      const out = path.join(cache, "缩小_" + path.basename(f).replace(/\.(jpe?g|png|webp)$/i, m.hasAlpha ? ".png" : ".jpg"));
      let img = sharp(f).rotate().resize(2400, 2400, { fit: "inside", withoutEnlargement: true });
      img = m.hasAlpha ? img.png({ compressionLevel: 9 }) : img.jpeg({ quality: 86, mozjpeg: true });
      await img.toFile(out);
      tamedMap[f] = out; tamedNames[path.basename(out)] = path.basename(f);
    }
  };
  // 找图片：写错一点也能找到（大小写、空格、产品1 和 产品01、.png 和 .jpg 的差别）
  const norm = (n) => path.basename(n).replace(/\.[^.]+$/, "").toLowerCase().replace(/[\s_\-（）()]/g, "").replace(/\d+/g, d => String(Number(d)));
  const resolve = (p) => {
    if (!p) return null; const f = path.isAbsolute(p) ? p : path.join(baseDir, p); if (fs.existsSync(f) && !/\.(heic|heif|bmp)$/i.test(f)) return tamed(f);
    const dir = path.dirname(f);
    if (fs.existsSync(dir)) { const hits = fs.readdirSync(dir).filter(x => /\.(png|jpe?g|webp)$/i.test(x) && norm(x) === norm(f)); if (hits.length === 1) { doc.warnings.push(`大纲里的图片 ${p} 没找到，按名字最接近的用了 ${hits[0]}`); return tamed(path.join(dir, hits[0])); } }
    doc.warnings.push(/\.(heic|heif|bmp)$/i.test(p) ? `图片 ${p} 的格式用不了（苹果手机的 HEIC、BMP），请先另存为 JPG` : `找不到图片：${p}`); return null;
  };
  const cache = path.join(baseDir, "输出", ".临时文件");
  const used = new Set();
  await tameAll();
  const logo = resolve(M["LOGO"] || M["logo"] || M["Logo"]);
  // 配色：自己写了主色、辅色的按写的；写了“配色”的按现成配色；都没写、又有 LOGO 的，从 LOGO 里取颜色
  const { logoPalette } = require("./palette.js");
  let fromLogo = null;
  if (logo && !M["主色"] && !M["辅色"] && (!M["配色"] || /跟随|logo/i.test(M["配色"]))) { fromLogo = await logoPalette(logo).catch(() => null); if (fromLogo) colors = { primary: fromLogo.primary, secondary: fromLogo.secondary }; }
  doc.info = [`配色：主色 #${colors.primary}、辅色 #${colors.secondary}（${M["主色"] || M["辅色"] ? "大纲里指定" : fromLogo ? "从 LOGO 取色：" + fromLogo.source : "现成配色“" + (M["配色"] || "商务红蓝") + "”"}）`];
  // 风格：默认浅色科技；设置里写“风格: 深色高级”就是深色高级风
  const DARK = /^(深色|暗色|dark)/i.test(M["风格"] || "");
  if (M["风格"] && !/^(深色|暗色|dark|浅色|light)/i.test(M["风格"])) doc.warnings.push(`没有“${M["风格"]}”这种风格，可以用：浅色科技（默认）、深色高级`);
  const { onDark, mix, logoForDark } = require("./palette.js");
  if (DARK) colors = { primary: onDark(colors.primary, 3.6), secondary: onDark(colors.secondary, 6.2) };   // 深色底上颜色要够亮，辅色（小标题、图标）再亮一些
  doc.info.push(`风格：${DARK ? "深色高级" : "浅色科技"}（${M["风格"] ? "大纲里指定" : "默认"}）${DARK ? `，深色底上颜色调亮为 #${colors.primary}、#${colors.secondary}` : ""}`);
  fs.mkdirSync(cache, { recursive: true });
  const darkLogo = DARK ? resolve(M["深色LOGO"] || M["深色logo"] || M["反白LOGO"]) : null;   // 有专门给深色底用的 LOGO（比如白字版）就用它
  const { logoForLight } = require("./palette.js");
  const logoD = DARK && logo ? (darkLogo || await logoForDark(logo, path.join(cache, "logo_深色底.png")).catch(() => logo))
    : (logo ? await logoForLight(logo, path.join(cache, "logo_浅色底.png")).then(r => { if (r !== logo) doc.warnings.push("LOGO 里的白字放在浅色底上看不清，已经自动换成深色字；有浅色底用的 LOGO 文件，换上去效果更好"); return r; }).catch(() => logo) : logo);   // 浅色底：白字 LOGO 的白字换成深色
  if (darkLogo) used.add(path.resolve(darkLogo));
  const bgs = await makeBackgrounds(cache, colors, { logo: logoD, dark: DARK });
  if (logo) used.add(path.resolve(logo));
  const sharp = require("sharp");
  const dims = async (f) => { const m = await sharp(f).metadata(); return { w: m.width, h: m.height }; };
  // 透明背景的产品图：裁掉四周的空白，在下面加一层柔和的投影，放在浅色背景上更立体
  const prepped = {};
  const product = async (f) => {
    if (f) used.add(path.resolve(f));
    if (!f || prepped[f]) return prepped[f] || f;
    const meta = await sharp(f).metadata();
    if (!meta.hasAlpha || /投影|shadow/i.test(path.basename(f))) return (prepped[f] = f);
    const trimmed = await sharp(f).trim().png().toBuffer({ resolveWithObject: true }).catch(() => null);
    const buf = trimmed ? trimmed.data : fs.readFileSync(f); const w = trimmed ? trimmed.info.width : meta.width, h = trimmed ? trimmed.info.height : meta.height;
    const pad = Math.round(Math.max(w, h) * 0.06), cw = w + 2 * pad, ch = h + 2 * pad;
    const shadow = `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}"><defs><filter id="b"><feGaussianBlur stdDeviation="${Math.round(pad * 0.45)}"/></filter></defs><ellipse cx="${cw / 2}" cy="${ch - pad * 1.15}" rx="${w * 0.42}" ry="${Math.max(6, pad * 0.45)}" fill="#${DARK ? colors.secondary : "0E1A2B"}" fill-opacity="${DARK ? 0.6 : 0.28}" filter="url(#b)"/></svg>`;
    const out = path.join(cache, "产品图_" + path.basename(f).replace(/\.[^.]+$/, "") + ".png");
    await sharp({ create: { width: cw, height: ch, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: Buffer.from(shadow) }, { input: buf, left: pad, top: pad }]).png().toFile(out);
    altMapPending[path.basename(out)] = path.basename(f);
    return (prepped[f] = out);
  };
  const altMapPending = {};
  // 照片铺满相框：按相框的比例裁剪，裁的时候尽量保住画面里最重要的部分；透明背景的产品图不裁，完整放进去
  const cropCache = {};
  const fillPhoto = async (f, wIn, hIn) => {
    const meta = await sharp(f).metadata().catch(() => null); if (!meta || meta.hasAlpha) return null;
    if (meta.format !== "jpeg" && !/^照片/.test(path.basename(f))) return null;   // 只裁照片（JPG 或者名字叫“照片…”的）；PNG 的截图、示意图不裁，免得裁掉内容
    const key = f + "|" + wIn.toFixed(2) + "x" + hIn.toFixed(2); if (cropCache[key]) return cropCache[key];
    const pxW = Math.min(meta.width, Math.round(wIn * 220)), pxH = Math.round(pxW * hIn / wIn);
    const out = path.join(cache, "裁剪_" + Object.keys(cropCache).length + "_" + path.basename(f).replace(/\.[^.]+$/, "") + ".jpg");
    await sharp(f).rotate().resize(pxW, pxH, { fit: "cover", position: sharp.strategy.attention }).jpeg({ quality: 88 }).toFile(out);
    altMapPending[path.basename(out)] = path.basename(f); used.add(path.resolve(f));
    return (cropCache[key] = out);
  };
  let LOGO_W = 1.7, LOGO_H = 0.38;
  if (logo) { const d = await dims(logo); LOGO_H = Math.min(0.55, LOGO_W * d.h / d.w); LOGO_W = LOGO_H * d.w / d.h; }
  const THEME = DARK ? { name: (company || "Training") + " Dark", headFontFace: FONT, bodyFontFace: FONT,
    colors: { dk1: "0C121F", lt1: "FFFFFF", dk2: "121B2D", lt2: "EEF2F8", accent1: colors.primary, accent2: colors.secondary, accent3: "A7B3C6", accent4: "6F7D94", accent5: "22304A", accent6: "162238", hlink: colors.secondary, folHlink: "A7B3C6" } }
  : { name: (company || "Training") + " Light", headFontFace: FONT, bodyFontFace: FONT,
    colors: { dk1: "0E1A2B", lt1: "FFFFFF", dk2: "4A5A70", lt2: "F7F9FC", accent1: colors.primary, accent2: colors.secondary, accent3: "4A5A70", accent4: "8A97AB", accent5: "DCE3EC", accent6: tint(colors.secondary, 0.92), hlink: colors.secondary, folHlink: "4A5A70" } };
  const pres = new pptxgen();
  pres.layout = "LAYOUT_WIDE"; pres.author = M["作者"] || M["主讲"] || ""; pres.company = company; pres.title = doc.title;
  pres.theme = { headFontFace: FONT, bodyFontFace: FONT };
  const C = pres.SchemeColor;
  // 两种风格的基本颜色：卡片底、线、浅一点的线、淡数字、表格隔行底、“正确”的绿色、文字
  const UI = DARK ? { card: "121B2D", line: "22304A", line2: "33415A", faint: "22304A", zebra: "0F1727", good: "34D399", tableText: "E8EDF5", shadow: false }
                  : { card: "FFFFFF", line: "DCE3EC", line2: "C9D2DE", faint: "DCE3EC", zebra: "F7F9FC", good: "1D9A5B", tableText: "0E1A2B", shadow: true };
  // 投影时要看得清：按对比度（WCAG）调颜色——小字对底色至少 4.5 倍，白字压在色块上也一样
  const L_ = (h) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(parseInt(h.slice(0, 2), 16)) + 0.7152 * f(parseInt(h.slice(2, 4), 16)) + 0.0722 * f(parseInt(h.slice(4, 6), 16)); };
  const CR = (a, b) => { const x = L_(a), y = L_(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const until = (c, bg, need, toward) => { let t = c; for (let k = 1; k <= 20 && CR(t, bg) < need; k++) t = mix(c, toward, k * 0.05); return t; };   // 往黑或者往白一点点调，直到够
  if (!DARK) UI.good = until(UI.good, "F8F9FD", 4.5, "000000");   // 浅色底上的绿字、绿底白勾
  const TXT = DARK ? "FFFFFF" : C.text1, TXT2 = DARK ? "A7B3C6" : C.text2, MUTED = DARK ? until("6F7D94", "1A2436", 4.5, "FFFFFF") : C.accent4, TILE = C.accent6;
  const P = colors.primary, S = colors.secondary, PT = DARK ? mix(P, "121B2D", 0.24) : tint(P, 0.93), ST = DARK ? mix(S, "121B2D", 0.2) : tint(S, 0.92), LINE = UI.line;
  const RED = DARK ? until(colors.primary, PT, 4.5, "FFFFFF") : C.accent1, BLUE = DARK ? until(colors.secondary, ST, 4.5, "FFFFFF") : C.accent2;   // 深色底上的红字、蓝字再亮一点
  let PF = until(P, "FFFFFF", 4.5, "000000"), SF = until(S, "FFFFFF", 4.5, "000000"), GF = until(UI.good, "FFFFFF", 4.5, "000000");   // 上面压白字的色块（编号圆点、勾叉、重点框）
  // 2026-10-22 OwlAgent：until() 在红色这类“怎么调都够不上 4.5”的颜色上会一路压到近黑（真机重点框成了 #0D0000）。
  //   压黑到 L<0.12 时退回「主色压暗 28%」——仍是品牌色、白字也读得清。
  { const _r = parseInt(PF.slice(0, 2), 16), _g = parseInt(PF.slice(2, 4), 16), _b = parseInt(PF.slice(4, 6), 16); if (Math.max(_r, _g, _b) < 40) { PF = mix(P, "000000", 0.72); } }
  const logoObj = (x, y) => (logo ? { image: { x, y, w: LOGO_W, h: LOGO_H, path: logoD } } : { text: { text: company, options: { x, y, w: 3.5, h: 0.4, fontFace: FONT, fontSize: 14, color: P } } });
  pres.defineSlideMaster({ title: "COVER", background: { path: bgs.cover }, objects: [
    { placeholder: { options: { name: "title", type: "title", x: MX, y: 2.35, w: 5.6, h: 1.6, fontSize: 48, color: TXT, align: "left", valign: "bottom", margin: 0 }, text: "" } },
    { placeholder: { options: { name: "body", type: "body", x: MX, y: 4.1, w: 5.6, h: 0.8, fontSize: 20, color: TXT2, align: "left", valign: "top", margin: 0 }, text: "" } }] });
  pres.defineSlideMaster({ title: "SECTION", background: { path: bgs.sectionA }, objects: [
    { placeholder: { options: { name: "title", type: "title", x: MX, y: 3.35, w: 6.8, h: 1.15, fontSize: 50, color: TXT, align: "left", valign: "top", margin: 0 }, text: "" } },
    { placeholder: { options: { name: "body", type: "body", x: MX, y: 4.6, w: 6.8, h: 0.9, fontSize: 20, color: TXT2, align: "left", valign: "top", margin: 0 }, text: "" } },
    logoObj(MX, 0.5)] });
  pres.defineSlideMaster({ title: "CONTENT", background: { path: bgs.content }, objects: [
    { rect: { x: MX, y: 0.47, w: 0.09, h: 0.09, fill: { color: P }, line: { color: P, width: 0 } } },
    { placeholder: { options: { name: "kicker", type: "body", x: MX + 0.2, y: 0.37, w: 7.8, h: 0.3, fontSize: 10.5, color: BLUE, align: "left", valign: "middle", margin: 0, charSpacing: 3 }, text: "" } },
    { placeholder: { options: { name: "title", type: "title", x: MX, y: 0.7, w: 9.4, h: 0.75, fontSize: 28, color: TXT, align: "left", valign: "middle", margin: 0 }, text: "" } },
    // 正文框：程序生成的页面不用它；以后在 PowerPoint 里“新建幻灯片”选这个版式，就有现成的正文框，样式和整份课件一致
    { placeholder: { options: { name: "content", type: "body", x: MX, y: TOP, w: CW, h: BOTTOM - TOP, fontSize: 18, color: TXT, align: "left", valign: "top", margin: 0.05 }, text: "" } },
    logoObj(W - MX - (logo ? LOGO_W : 3.5), 0.5)] });
  pres.defineSlideMaster({ title: "CLOSING", background: { path: bgs.cover }, objects: [
    { placeholder: { options: { name: "title", type: "title", x: MX, y: 1.75, w: 7.5, h: 1.0, fontSize: 44, color: TXT, align: "left", valign: "top", margin: 0 }, text: "" } },
    { placeholder: { options: { name: "body", type: "body", x: MX, y: 2.85, w: 7.5, h: 0.8, fontSize: 19, color: TXT2, align: "left", valign: "top", margin: 0 }, text: "" } },
    logoObj(MX, 0.5)] });

  let n = 0; const nm = (s) => `${s}-${++n}`;
  let curPage = 0;   // 正在排第几页：排版时的提醒都带上页码，方便对着 PPT 找
  const warnAt = (msg) => doc.warnings.push(curPage ? `第 ${curPage} 页：${msg}` : msg);
  const T = (slide, t, o) => slide.addText(t, Object.assign({ margin: 0, isTextBox: true, valign: "top", color: TXT, fontSize: 14.5, fontFace: FONT, objectName: nm("text") }, o));
  const RADIUS = 0.07, ROUND = false;
  const card = (slide, x, y, w, h, o = {}) => {
    const opt = { x, y, w, h, rectRadius: o.r != null ? o.r : RADIUS, fill: { color: o.fill || UI.card }, line: { color: o.line || LINE, width: 0.75 }, objectName: nm("card") };
    if (o.sh !== 0 && UI.shadow) opt.shadow = { type: "outer", color: "0E1A2B", opacity: 0.06, blur: 10, offset: 2, angle: 90 };
    slide.addShape(pres.shapes.ROUNDED_RECTANGLE, opt);
  };
  const slide_band = (slide, x, y, w, h, color) => slide.addShape(pres.shapes.RECTANGLE, { x, y, w, h, fill: { color }, line: { color, width: 0 }, objectName: nm("band") });
  const rule = (slide, x, y, w, color) => slide.addShape(pres.shapes.LINE, { x, y, w, h: 0, line: { color: color || LINE, width: 0.75 }, objectName: nm("rule") });
  const hud = (slide, x, y, w, h, col) => { const L = 0.18; const ln = (a, b, c, d) => slide.addShape(pres.shapes.LINE, { x: a, y: b, w: c, h: d, line: { color: col || S, width: 1.25 }, objectName: nm("hud") });
    ln(x, y, L, 0); ln(x, y, 0, L); ln(x + w - L, y, L, 0); ln(x + w, y, 0, L); ln(x, y + h, L, 0); ln(x, y + h - L, 0, L); ln(x + w - L, y + h, L, 0); ln(x + w, y + h - L, 0, L); };
  const badge = (slide, x, y, label, size = 0.5, warn = false) => {
    slide.addShape(ROUND ? pres.shapes.OVAL : pres.shapes.ROUNDED_RECTANGLE, { x, y, w: size, h: size, rectRadius: 0.12, fill: { color: warn ? PT : ST }, line: { color: warn ? PT : ST, width: 0 }, objectName: nm("tile") });
    T(slide, label, { x, y, w: size, h: size, fontSize: size > 0.55 ? 16 : 14, color: warn ? RED : BLUE, align: "center", valign: "middle" });
  };
  const tile = async (slide, x, y, item, label, size = 0.58) => {
    const ic = useIcons ? await iconFor(item.title || "", item.desc || "", colors, path.join(cache, "图标")) : null;
    if (!ic) { badge(slide, x, y, label, size); return false; }
    slide.addShape(ROUND ? pres.shapes.OVAL : pres.shapes.ROUNDED_RECTANGLE, { x, y, w: size, h: size, rectRadius: 0.12, fill: { color: ic.warn ? PT : ST }, line: { color: ic.warn ? PT : ST, width: 0 }, objectName: nm("tile") });
    const p = size * 0.27; slide.addImage({ path: ic.file, x: x + p, y: y + p, w: size - 2 * p, h: size - 2 * p, objectName: nm("icon") });
    return true;
  };
  const fitT = (slide, t, x, y, w, h, max, min, o = {}) => { const f = fit(t, w, h, max, min, o.lineSpacingMultiple || 1.25); if (f.overflow) warnAt(`文字太多可能放不下：「${String(t).slice(0, 24)}…」`); T(slide, t, Object.assign({ x, y, w, h, fontSize: f.pt, lineSpacingMultiple: 1.25 }, o)); };
  const plan = planDeck(doc); const TOTAL = plan.length; let page = 0; const report = [], expect = [];
  // 排页之前发现的问题（换版式、拆页、只有标题……），也补上页码
  { const firstPage = {}; plan.forEach((it, i) => { if (it.sl && !(it.sl.title in firstPage)) firstPage[it.sl.title] = i + 1; });
    doc.warnings = doc.warnings.map(w => { const m = w.match(/^(?:表格)?「([^」]+)」/); return m && firstPage[m[1]] && !/^第 \d+ 页/.test(w) ? `第 ${firstPage[m[1]]} 页：${w}` : w; }); }
  const sectionPage = {}; const pptSections = [];
  plan.forEach((it, i) => {
    const name = it.kind === "cover" || it.kind === "agenda" ? (EN ? "Opening" : "开场") : it.kind === "closing" ? (EN ? "Closing" : "结尾") : (it.sec && it.sec.title) || (EN ? "Content" : "正文");
    if (it.kind === "section") sectionPage[it.sec.title] = i + 1;
    if (!pptSections.length || pptSections[pptSections.length - 1].name !== name) pptSections.push({ name, pages: [] });
    pptSections[pptSections.length - 1].pages.push(i + 1);
  });
  const footer = (slide, src) => {
    T(slide, [{ text: brand, options: { charSpacing: 2, color: MUTED, fontSize: 9 } }, { text: `${brand ? "　|　" : ""}${doc.title}${src ? "　|　" + src : ""}`, options: { color: MUTED, fontSize: 9.5 } }], { x: MX, y: 6.98, w: CW - 1.4, h: 0.28, valign: "middle" });
    T(slide, [{ text: String(page).padStart(2, "0"), options: { color: BLUE, fontSize: 11 } }, { text: ` / ${TOTAL}`, options: { color: MUTED, fontSize: 9.5 } }], { x: W - MX - 1.2, y: 6.98, w: 1.2, h: 0.28, align: "right", valign: "middle" });
  };
  const callout = (slide, text) => {
    card(slide, MX, 5.72, CW, 0.88, { fill: PT, line: P });
    const m = text.match(/^([^：:]{1,8})[：:]\s*(.+)$/);
    const runs = m ? [{ text: m[1] + "　", options: { color: RED } }, { text: m[2], options: { color: TXT } }] : [{ text, options: { color: TXT } }];
    const f = fit(text, CW - 0.8, 0.8, 14.5, 11.5);
    T(slide, runs, { x: MX + 0.4, y: 5.72, w: CW - 0.8, h: 0.88, fontSize: f.pt, valign: "middle" });
  };
  const altMap = {}; if (logo) altMap[path.basename(logo)] = (company || "公司") + " LOGO";
  const parts = doc.sections.filter(s => !s.closing && s.title);
  let photoN = 0;

  for (const it of plan) {
    page++; curPage = page;
    if (it.kind === "cover") {
      const s = pres.addSlide({ masterName: "COVER" });
      // 封面照片：没有产品图、但有公司照片的，照片铺在封面右边，往左渐隐（和章节页一样）
      const coverPhoto = !M["封面图"] ? resolve(M["封面照片"]) : null;
      if (coverPhoto) { await checkSharp(coverPhoto, 7.5, "封面照片"); s.background = { path: await bgs.photo(coverPhoto, "bg_cover_photo.png", 0.42) }; }
      if (logo) s.addImage({ path: logoD, x: MX, y: 0.55, w: LOGO_W * 1.3, h: LOGO_H * 1.3, objectName: nm("logo") }); else T(s, company, { x: MX, y: 0.55, w: 6, h: 0.5, fontSize: 18, color: RED });
      if (M["英文标签"]) { s.addShape(pres.shapes.RECTANGLE, { x: MX, y: 2.09, w: 0.09, h: 0.09, fill: { color: P }, line: { color: P, width: 0 }, objectName: nm("mark") }); T(s, M["英文标签"], { x: MX + 0.2, y: 1.98, w: 6, h: 0.3, fontSize: 10.5, color: BLUE, charSpacing: 4, valign: "middle" }); }
      const tf = titleFit(doc.title, 5.4, 1.55, 48, 30, 38);   // 封面标题只占左边，右边留给产品图，不会压在一起
      s.addText([{ text: tf.text, options: { fontSize: tf.pt } }], { placeholder: "title" });
      if (M["副标题"]) s.addText(M["副标题"], { placeholder: "body" });
      const ci = await product(resolve(M["封面图"]));
      if (ci) { const d = await dims(ci); let w = 6.3, h = w * d.h / d.w; if (h > 4.0) { h = 4.0; w = h * d.w / d.h; } await checkSharp(ci, w, "封面");
        const ix = W - MX - w + 0.2, iy = 2.3 + (4.0 - h) / 2; s.addImage({ path: ci, x: ix, y: iy, w, h, objectName: nm("cover") }); altMap[path.basename(ci)] = M["封面图说明"] || doc.title;
        if (M["封面图说明"]) {   // 封面图旁边一行小字说明，配一条细引线
          const lx = ix + w * 0.62, ly = Math.max(1.55, iy - 0.05);
          T(s, M["封面图说明"], { x: lx - 3.2, y: ly - 0.42, w: 3.6, h: 0.32, fontSize: 10.5, color: TXT2, align: "right", charSpacing: 1, valign: "bottom" });
          s.addShape(pres.shapes.LINE, { x: lx + 0.45, y: ly - 0.26, w: 0.5, h: 0.42, line: { color: S, width: 1 }, objectName: nm("lead") });
          s.addShape(pres.shapes.OVAL, { x: lx + 0.9, y: ly + 0.12, w: 0.09, h: 0.09, fill: { color: S }, line: { color: S, width: 0 }, objectName: nm("leaddot") }); } }
      const who = [M["主讲"] ? TX.presenter + M["主讲"] : "", M["日期"] || ""].filter(Boolean).join("　|　");
      if (who) T(s, who, { x: MX, y: 6.5, w: 7, h: 0.32, fontSize: 13.5, color: TXT2 });
      T(s, [{ text: brand, options: { charSpacing: 2 } }, { text: company && company !== brand ? "　|　" + company : "" }], { x: MX, y: 6.88, w: 8, h: 0.3, fontSize: 10.5, color: MUTED });
      s.addNotes(M["开场讲稿"] || TX.opening(doc.title));
      continue;
    }
    if (it.kind === "agenda") {
      const s = pres.addSlide({ masterName: "CONTENT" }); s.addText("AGENDA", { placeholder: "kicker" }); s.addText(M["目录标题"] || TX.agenda(it.parts.length), { placeholder: "title" });
      const k = it.parts.length;
      if (k > 6) {   // 部分多（7 个以上）：目录排成两栏，每行只放编号和部分名，不挤
        const per = Math.ceil(k / 2), colW = (CW - 0.3) / 2, gap2 = 0.14, h2 = Math.min(0.9, (BOTTOM - TOP - gap2 * (per - 1)) / per);
        it.parts.forEach((sec, i) => {
          const col = i < per ? 0 : 1, r = col ? i - per : i, x = MX + col * (colW + 0.3), y = TOP + r * (h2 + gap2);
          card(s, x, y, colW, h2);
          T(s, String(i + 1).padStart(2, "0"), { x: x + 0.3, y, w: 0.75, h: h2, fontSize: 22, color: RED, valign: "middle" });
          s.addShape(pres.shapes.LINE, { x: x + 1.1, y: y + 0.16, w: 0, h: h2 - 0.32, line: { color: LINE, width: 0.75 }, objectName: nm("vrule") });
          fitT(s, sec.title, x + 1.3, y, colW - 1.5, h2, 17, 12, { valign: "middle" });
          const target = sectionPage[sec.title];
          if (target) s.addShape(pres.shapes.RECTANGLE, { x, y, w: colW, h: h2, fill: { color: "FFFFFF", transparency: 100 }, line: { type: "none" }, hyperlink: { slide: target, tooltip: EN ? "Go to this part" : "跳到这一部分" }, objectName: nm("link") });
        });
      }
      const gap = k <= 4 ? 0.25 : 0.15, h = Math.min(k <= 4 ? 1.25 : 0.95, (BOTTOM - TOP - gap * (k - 1)) / k);
      const aTop = TOP + Math.max(0, (BOTTOM - TOP - (k * h + (k - 1) * gap)) * 0.38);   // 部分少的时候整组往下放一点
      if (k <= 6) it.parts.forEach((sec, i) => {
        const y = aTop + i * (h + gap); card(s, MX, y, CW, h);
        T(s, String(i + 1).padStart(2, "0"), { x: MX + 0.35, y, w: 0.9, h, fontSize: h > 0.7 ? 28 : 22, color: RED, valign: "middle" });
        s.addShape(pres.shapes.LINE, { x: MX + 1.3, y: y + 0.18, w: 0, h: h - 0.36, line: { color: LINE, width: 0.75 }, objectName: nm("vrule") });
        if (sec.en) T(s, sec.en, { x: MX + 1.55, y: y + h / 2 - 0.3, w: 3.5, h: 0.24, fontSize: 9.5, color: BLUE, charSpacing: 2 });
        // 2026-10-22 OwlAgent：没有右侧说明时，标题框铺满整行（原来写死 3.6 英寸，长标题会在半行就折行，
        //   右边空一大片）；标题太长则自动缩字号，仍保证一行放下。
        const _titleW = sec.sub ? 3.6 : (CW - 1.9);
        if (sec.sub) T(s, sec.title, { x: MX + 1.55, y: sec.en ? y + h / 2 - 0.06 : y, w: _titleW, h: sec.en ? 0.36 : h, fontSize: 18, valign: sec.en ? "top" : "middle" });
        else fitT(s, sec.title, MX + 1.55, y, _titleW, h, 18, 13, { valign: "middle" });
        if (sec.sub) fitT(s, sec.sub, MX + 5.2, y, CW - 5.5, h, 14.5, 11.5, { color: TXT2, valign: "middle" });
        // 放映时点目录的整行，直接跳到那一部分（盖一层透明的可点区域，文字不加下划线）
        const target = sectionPage[sec.title];
        if (target) s.addShape(pres.shapes.RECTANGLE, { x: MX, y, w: CW, h, fill: { color: "FFFFFF", transparency: 100 }, line: { type: "none" }, hyperlink: { slide: target, tooltip: EN ? "Go to this part" : "跳到这一部分" }, objectName: nm("link") });
      });
      footer(s, ""); s.addNotes(`今天分 ${it.parts.length} 部分讲：${it.parts.map(p => p.title).join("、")}。`);
      continue;
    }
    if (it.kind === "section") {
      const s = pres.addSlide({ masterName: "SECTION" });
      const img = it.sec.image ? resolve(it.sec.image.path) : null;
      if (img) { await checkSharp(img, 8.5, "章节页 " + it.sec.title); s.background = { path: await bgs.photo(img, `bg_photo_${++photoN}.png`, 0.5) }; altMap[path.basename(img)] = it.sec.image.alt || it.sec.title; }
      else if (it.partIdx % 2 === 1) s.background = { path: bgs.sectionB };
      T(s, String(it.partIdx + 1).padStart(2, "0"), { x: MX, y: 1.35, w: 3, h: 1.25, fontSize: 80, color: RED, valign: "bottom" });
      T(s, (it.sec.en ? `PART ${String(it.partIdx + 1).padStart(2, "0")}  ·  ${it.sec.en}` : `PART ${String(it.partIdx + 1).padStart(2, "0")}`).toUpperCase(), { x: MX, y: 2.95, w: 6.5, h: 0.3, fontSize: 10.5, color: BLUE, charSpacing: 4 });
      const tf = titleFit(it.sec.title, 6.6, 1.15, 50, 28, 34);
      s.addText([{ text: tf.text, options: { fontSize: tf.pt } }], { placeholder: "title" });
      if (it.sec.sub) s.addText(it.sec.sub, { placeholder: "body" });
      // 2026-10-22 OwlAgent 接入：章节页底部那条章节进度条可关（DECK_NO_SECTION_BAR=1）。
      //   关掉的原因：章节一多、标题一长就被截成「卖点三：24 小时连…」，看着别扭；需要时设 0 即恢复原生样式。
      const _noBar = process.env.DECK_NO_SECTION_BAR === "1";
      const k = it.parts.length, pw = Math.min(1.95, 9.8 / k);
      it.parts.forEach((sec, i) => {
        if (_noBar) return;
        const x = MX + i * pw, on = i === it.partIdx;
        s.addShape(pres.shapes.LINE, { x, y: 6.55, w: pw - 0.2, h: 0, line: { color: on ? P : UI.line2, width: on ? 2 : 1 }, objectName: nm("prog") });
        T(s, [{ text: String(i + 1).padStart(2, "0") + "  ", options: { color: on ? RED : MUTED, fontSize: 10 } }, { text: clip(sec.title, (pw - 0.45) / (10.5 / 72 * 1.02)), options: { color: on ? TXT : MUTED, fontSize: 10.5 } }], { x, y: 6.65, w: pw - 0.05, h: 0.3 });
      });
      s.addNotes((it.sec.notes || []).join("\n") || TX.part(it.partIdx + 1, it.sec.title));
      continue;
    }
    if (it.kind === "closing") {
      const sec = it.sec || { title: "", sub: "", slides: [], image: null };
      const s = pres.addSlide({ masterName: "CLOSING" });
      const img = resolve(M["结尾图"]) || (sec.image ? resolve(sec.image.path) : null);
      if (img) { await checkSharp(img, 5, "结尾页"); s.background = { path: await bgs.photo(img, "bg_closing.png", 0.74) }; altMap[path.basename(img)] = "结尾配图"; }
      T(s, (M["结尾英文"] || "THANK YOU"), { x: MX + 0.2, y: 1.42, w: 4, h: 0.28, fontSize: 10.5, color: BLUE, charSpacing: 4, valign: "middle" });
      s.addShape(pres.shapes.RECTANGLE, { x: MX, y: 1.52, w: 0.09, h: 0.09, fill: { color: P }, line: { color: P, width: 0 }, objectName: nm("mark") });
      s.addText(M["结尾标题"] || sec.title || TX.thanks, { placeholder: "title" });
      const sub = M["结尾副标题"] || sec.sub; if (sub) s.addText(sub, { placeholder: "body" });
      const boxes = [];
      const sl0 = sec.slides && sec.slides[0];
      if (sl0) for (const x of sl0.items) boxes.push(x);
      for (const key of ["联系人", "资料"]) if (M[key]) boxes.push({ title: key === "联系人" ? TX.who : TX.mats, desc: M[key].replace(/；/g, "\n") });
      boxes.slice(0, 2).forEach((b, i) => {
        const x = MX + i * 4.2, y = 4.05, w = 4.0, h = 2.45; card(s, x, y, w, h);
        T(s, b.title || "", { x: x + 0.4, y: y + 0.35, w: w - 0.8, h: 0.45, fontSize: 18 });
        fitT(s, b.desc, x + 0.4, y + 0.95, w - 0.8, h - 1.2, 13.5, 11, { color: TXT2 });
      });
      T(s, [{ text: brand, options: { charSpacing: 2 } }], { x: MX, y: 6.88, w: 6, h: 0.3, fontSize: 10.5, color: MUTED });
      s.addNotes((sl0 && sl0.notes.join("\n")) || M["结尾讲稿"] || TX.qa);
      continue;
    }
    // ---------- content ----------
    const sl = it.sl, L = it.layout;
    const s = pres.addSlide({ masterName: "CONTENT" });
    const kick = sl.kicker || it.sec.en || ""; const kickText = (kick + (it.total > 1 ? (kick ? "  ·  " : "") + `${it.cont + 1}/${it.total}` : "")).toUpperCase();
    if (kickText) s.addText(kickText, { placeholder: "kicker" });   // 没有标签就不放空的标签框，免得在 PowerPoint 编辑时冒出“单击此处添加文本”
    const title = sl.title + (it.cont > 0 ? TX.cont : "");
    s.addText([{ text: title, options: { fontSize: fit(title, 9.0, 0.75, 28, 20, 1.1).pt } }], { placeholder: "title" });
    const hasCall = sl.callouts.length > 0 && it.cont === it.total - 1;
    const bottom = hasCall ? 5.55 : BOTTOM;
    const items = it.items || sl.items;
    // 记下这一页应该出现的文字，生成完再对一遍，有没排进去的就写进检查报告
    { const want = [];
      if (L === "quiz") items.forEach(c => want.push(((c.title ? c.title + "：" : "") + c.desc).split(/\s*(?:→|->|答案?[:：]|Answer[:：]|A[:：])\s*/i)[0]));
      else if (!((L === "table" || L === "compare") && it.cont > 0) && !(it.only && it.only !== "items")) items.forEach(c => { if (c.title) want.push(c.title); if (c.desc) want.push(c.desc); });   // 表格、对比页另外写的要点只在第一页标题下面；拆页时只在要点那一页
      if (it.cont === 0) sl.paras.forEach(x => want.push(x));
      if ((it.cont === 0 && it.only !== "table") || it.only === "sides") sl.sides.forEach(sd => { want.push(sd.title); sd.items.forEach(c => { if (c.title) want.push(c.title); if (c.desc) want.push(c.desc); }); });
      if (it.cont === it.total - 1) sl.callouts.forEach(x => want.push(x.replace(/^[^：:]{1,6}[：:]\s*/, "")));
      if (L === "table" && it.table) it.table.forEach(r => r.forEach(c => want.push(String(c))));
      expect.push({ page, title: sl.title, texts: want.filter(x => String(x).trim()) }); }
    // 这一页的版式本身不放段落文字时，把段落放在标题下面一行，内容整体往下挪一点，不丢内容
    // 对比页上写在两组外面的要点、表格页上的要点：放到标题下面那一行，和段落一样，不丢
    const extraItems = (L === "compare" || L === "table") && items.length ? items.map(c => (c.title ? c.title + "：" : "") + c.desc).join("；") : "";
    if (extraItems) sl.paras = sl.paras.concat([extraItems]);
    const showsParas = ["highlight", "quote", "text", "bigimage", "bignumber"].includes(L) || (["image", "imageL"].includes(L) && !items.length) || (L === "stats" && !sl.images.length);
    let top = TOP;
    if (sl.paras.length && !showsParas && it.cont === 0) { fitT(s, sl.paras.join(" "), MX, TOP - 0.16, CW, 0.5, 15, 11.5, { color: TXT2, valign: "middle" }); top = TOP + 0.48; }
    const V = it.variant || 0;
    const objStart = s._slideObjects.length;   // 从这里开始是这一页的正文，排完以后看看要不要整体往下挪一点
    if (L === "rows") {
      const k = items.length, gap = V % 3 === 1 ? 0.06 : 0.14, h = Math.min(1.0, (bottom - top - gap * (k - 1)) / Math.max(k, 1));
      const rTop = top + Math.max(0, (bottom - top - (k * h + (k - 1) * gap)) * 0.35);   // 条数少时整组往中间放
      for (let i = 0; i < k; i++) {
        const x = items[i], y = rTop + i * (h + gap), num = String((it.offset || 0) + i + 1).padStart(2, "0");
        let tx = MX + 0.95;
        if (V % 3 === 1) {        // 样子二：浅色条纹，左边一道色条，没有卡片
          slide_band(s, MX, y, CW, h, i % 2 ? UI.card : ST); s.addShape(pres.shapes.RECTANGLE, { x: MX, y, w: 0.07, h, fill: { color: i % 2 ? S : P }, line: { color: i % 2 ? S : P, width: 0 }, objectName: nm("bar") });
          T(s, num, { x: MX + 0.25, y, w: 0.6, h, fontSize: 16, color: i % 2 ? BLUE : RED, valign: "middle" });
        } else if (V % 3 === 2) { // 样子三：大号数字，底下一条细线
          T(s, num, { x: MX, y, w: 0.85, h, fontSize: h > 0.8 ? 30 : 24, color: RED, valign: "middle" });
          if (i < k - 1) rule(s, MX, y + h + gap / 2, CW);
        } else {                   // 样子一：白卡片 + 编号方块
          card(s, MX, y, CW, h); badge(s, MX + 0.22, y + (h - 0.46) / 2, num, 0.46);
        }
        if (x.title) { fitT(s, x.title, tx, y, 3.4, h, 17, 13, { valign: "middle", lineSpacingMultiple: 1.1 }); fitT(s, x.desc, MX + 4.5, y + 0.06, CW - 4.8, h - 0.12, 14.5, 11, { color: TXT2, valign: "middle" }); }
        else fitT(s, x.desc, tx, y + 0.06, CW - 1.25, h - 0.12, 15, 11, { valign: "middle" });
      }
    } else if (L === "cards") {
      const k = items.length, cols = k <= 3 ? k : (k === 4 ? 2 : 3), rows = Math.ceil(k / cols), gap = 0.22;
      let h = (bottom - top - gap * (rows - 1)) / rows;
      if (rows === 1) {   // 只有一排：按内容定高度，字少就矮一点，不留一大块空白
        const w1 = (CW - gap * (k - 1)) / k - 0.7, need = Math.max(...items.map(c => require("./fit.js").heightIn(c.desc, 14.5, w1) + require("./fit.js").heightIn(c.title, 18, w1, 1.1)));
        h = Math.max(2.3, Math.min(h, 3.4, need + 1.75));
      }
      const yOff = rows === 1 ? Math.max(0, (bottom - top - h) * 0.35) : 0;   // 一排卡片不高时，稍微往中间放
      for (let i = 0; i < k; i++) {
        const r = Math.floor(i / cols), inRow = r === rows - 1 ? k - r * cols : cols, w = (CW - gap * (inRow - 1)) / inRow;
        const x = MX + (i - r * cols) * (w + gap), y = top + yOff + r * (h + gap), c = items[i];
        const num = String((it.offset || 0) + i + 1).padStart(2, "0"), look = h >= 2.4 ? V % 4 : 0;   // 卡片矮的时候只用最紧凑的那种样子，不硬套
        if (look === 1) {          // 样子二：左边一道色条，右下角淡淡的大编号
          card(s, x, y, w, h); s.addShape(pres.shapes.RECTANGLE, { x, y: y + 0.18, w: 0.07, h: h - 0.36, fill: { color: i % 2 ? S : P }, line: { color: i % 2 ? S : P, width: 0 }, objectName: nm("bar") });
          fitT(s, c.title, x + 0.35, y + 0.3, w - 0.7, 0.66, 18, 13.5, { lineSpacingMultiple: 1.1 });
          const descH = require("./fit.js").heightIn(c.desc, 14.5, w - 0.7);
          const room = 1.0 + descH < h - 0.95;
          if (room) T(s, num, { x: x + w - 1.3, y: y + h - 0.95, w: 1.1, h: 0.8, fontSize: 40, color: UI.faint, align: "right", valign: "bottom" });   // 淡淡的大编号：说明文字够不着右下角才放，不压字
          fitT(s, c.desc, x + 0.35, y + 1.0, w - 0.7, room ? Math.min(h - 1.25, h - 1.0 - 0.95) : h - 1.25, 14.5, 11, { color: TXT2 });   // 有大编号时，说明的框也不伸到编号那里
          continue;
        }
        if (look === 2) {          // 样子三：浅色底，圆形编号
          card(s, x, y, w, h, { fill: i % 2 ? PT : ST, line: i % 2 ? PT : ST, sh: 0 });
          s.addShape(pres.shapes.OVAL, { x: x + 0.32, y: y + 0.3, w: 0.5, h: 0.5, fill: { color: i % 2 ? PF : SF }, line: { color: "FFFFFF", width: 0 }, objectName: nm("dot") });
          T(s, String((it.offset || 0) + i + 1), { x: x + 0.32, y: y + 0.3, w: 0.5, h: 0.5, fontSize: 15, color: "FFFFFF", align: "center", valign: "middle" });
          fitT(s, c.title, x + 0.32, y + 0.95, w - 0.64, 0.66, 18, 13.5, { lineSpacingMultiple: 1.1 });
          fitT(s, c.desc, x + 0.32, y + 1.65, w - 0.64, h - 1.9, 14.5, 11, { color: TXT2 });
          continue;
        }
        if (look === 3) {          // 样子四：大号数字在上，细线隔开
          card(s, x, y, w, h);
          T(s, num, { x: x + 0.32, y: y + 0.22, w: 1.4, h: 0.7, fontSize: 32, color: i % 2 ? BLUE : RED, valign: "middle" });
          rule(s, x + 0.32, y + 1.0, w - 0.64);
          fitT(s, c.title, x + 0.32, y + 1.12, w - 0.64, 0.62, 18, 13.5, { lineSpacingMultiple: 1.1 });
          fitT(s, c.desc, x + 0.32, y + 1.78, w - 0.64, h - 2.0, 14.5, 11, { color: TXT2 });
          continue;
        }
        card(s, x, y, w, h);
        if (h >= 2.6) {   // tall card: icon on top, title, then description
          const ts = 0.62; const hasIcon = await tile(s, x + 0.35, y + 0.32, c, num, ts);
          if (hasIcon) T(s, num, { x: x + w - 0.95, y: y + 0.36, w: 0.6, h: 0.4, fontSize: 14, color: BLUE, align: "right" });
          const ty = y + 0.32 + ts + 0.2;
          fitT(s, c.title, x + 0.35, ty, w - 0.7, 0.62, 18, 14, { lineSpacingMultiple: 1.1 });
          fitT(s, c.desc, x + 0.35, ty + 0.68, w - 0.7, y + h - (ty + 0.68) - 0.25, 14.5, 11, { color: TXT2 });
        } else {          // short card: icon left of the title, description below
          const ts = 0.52; const hasIcon = await tile(s, x + 0.3, y + 0.28, c, num, ts);
          if (hasIcon) T(s, num, { x: x + w - 0.85, y: y + 0.3, w: 0.55, h: 0.36, fontSize: 13, color: BLUE, align: "right" });
          fitT(s, c.title, x + 1.0, y + 0.26, w - 1.95, 0.6, 18, 13.5, { valign: "middle", lineSpacingMultiple: 1.05 });
          fitT(s, c.desc, x + 0.3, y + 0.98, w - 0.6, h - 1.18, 14.5, 11, { color: TXT2 });
        }
      }
    } else if (L === "stats") {
      const img = sl.images[0] ? await product(resolve(sl.images[0].path)) : null;
      const parse = (t) => { const m = t.match(/^([±+\-–~约]?\s*\d[\d.,:：]*(?:\s*[–\-~～]\s*\d[\d.,:：]*)?\s*\+?)\s*(.*)$/); return m ? [m[1].trim(), m[2].trim()] : [t, ""]; };   // 8:30–12:00 这样的时间、60–150 这样的范围算一个数
      if (img) {
        const d = await dims(img); let w = 7.4, h = w * d.h / d.w; if (h > 4.3) { h = 4.3; w = h * d.w / d.h; }
        await checkSharp(img, w, sl.title); s.addImage({ path: img, x: W - MX - w, y: top + (4.6 - h) / 2, w, h, objectName: nm("img") }); altMap[path.basename(img)] = sl.images[0].alt || sl.title;
        const gh = (bottom - top) / items.length;
        items.forEach((c, i) => { const [num, unit] = parse(c.title); const y = top + i * gh;
          T(s, [{ text: num, options: { fontSize: 34, color: RED } }, { text: unit ? " " + unit : "", options: { fontSize: 15, color: BLUE } }], { x: MX, y, w: 4.2, h: 0.62, valign: "bottom" });
          fitT(s, c.desc, MX, y + 0.66, 4.2, gh - 0.8, 13.5, 11, { color: TXT2 });
          if (i < items.length - 1) rule(s, MX, y + gh - 0.08, 4.0); });
      } else if (V % 2 === 1) {   // 数字的第二种样子：不要卡片，数字排一行，中间细竖线隔开
        const k = items.length, w = CW / k, y0 = top + Math.max(0, (bottom - top - 2.6) * 0.35);
        items.forEach((c, i) => { const [num, unit] = parse(c.title); const x = MX + i * w;
          if (i) s.addShape(pres.shapes.LINE, { x, y: y0 + 0.1, w: 0, h: 2.3, line: { color: LINE, width: 1 }, objectName: nm("vrule") });
          T(s, [{ text: num, options: { fontSize: k > 3 ? 40 : 48, color: i % 2 ? BLUE : RED } }, { text: unit ? " " + unit : "", options: { fontSize: 16, color: TXT2 } }], { x: x + 0.3, y: y0, w: w - 0.5, h: 1.1, valign: "bottom" });
          s.addShape(pres.shapes.RECTANGLE, { x: x + 0.32, y: y0 + 1.22, w: 0.5, h: 0.05, fill: { color: i % 2 ? S : P }, line: { color: i % 2 ? S : P, width: 0 }, objectName: nm("bar") });
          fitT(s, c.desc, x + 0.3, y0 + 1.42, w - 0.55, 1.1, 14.5, 11, { color: TXT2 }); });
        if (sl.paras.length && !hasCall) fitT(s, sl.paras.join("\n"), MX, y0 + 2.8, CW, bottom - y0 - 2.8, 14.5, 11, { color: TXT2 });
      } else {
        const k = items.length, gap = 0.25, w = (CW - gap * (k - 1)) / k, need = Math.max(...items.map(x => require("./fit.js").heightIn(x.desc, 14.5, w - 0.7)));
        const h = Math.max(2.2, Math.min(3.2, bottom - top, need + 1.6)), top0 = top; { const top = top0 + (sl.paras.length ? 0 : Math.max(0, (bottom - top0 - h) * 0.35));
        items.forEach((c, i) => { const [num, unit] = parse(c.title); const x = MX + i * (w + gap);
          card(s, x, top, w, h); hud(s, x, top, w, h, i === 0 ? P : S);
          T(s, [{ text: num, options: { fontSize: k > 3 ? 32 : 38, color: i === 0 ? RED : BLUE } }, { text: unit ? " " + unit : "", options: { fontSize: 15, color: TXT2 } }], { x: x + 0.35, y: top + 0.35, w: w - 0.7, h: 0.8, valign: "bottom" });
          fitT(s, c.desc, x + 0.35, top + 1.3, w - 0.7, h - 1.55, 14.5, 11, { color: TXT2 }); });
        if (sl.paras.length && !hasCall) fitT(s, sl.paras.join("\n"), MX, top + h + 0.3, CW, bottom - top - h - 0.3, 14.5, 11, { color: TXT2 }); }
      }
    } else if (L === "table") {
      const t = it.table || [[]]; const cols = Math.max(...t.map(r => r.length));
      const timg = sl.images[0] && it.cont === 0 ? resolve(sl.images[0].path) : null, TW = timg ? CW * 0.62 : CW;   // 表格旁边有图：表格在左，图在右
      if (timg) { const bw = CW - TW - 0.3, bh = bottom - top, f2 = await fillPhoto(timg, bw, bh);
        if (f2) { await checkSharp(timg, bw, sl.title); s.addImage({ path: f2, x: MX + TW + 0.3, y: top, w: bw, h: bh, objectName: nm("img") }); altMap[path.basename(f2)] = sl.images[0].alt || sl.title; }
        else { const pi = await product(timg); const d = await dims(pi); let w2 = bw, h2 = w2 * d.h / d.w; if (h2 > bh) { h2 = bh; w2 = h2 * d.w / d.h; } card(s, MX + TW + 0.3, top, bw, bh, { sh: 0 }); s.addImage({ path: pi, x: MX + TW + 0.3 + (bw - w2) / 2, y: top + (bh - h2) / 2, w: w2, h: h2, objectName: nm("img") }); altMap[path.basename(pi)] = sl.images[0].alt || sl.title; } }
      const lens = Array.from({ length: cols }, (_, c) => Math.max(4, ...t.map(r => String(r[c] || "").length)));
      const fs2 = cols > 5 ? 11.5 : t.length > 8 ? 12 : t.length <= 4 ? 16 : 13.5;   // 行数少的表格字大一点，列多的小一点
      const sum = lens.reduce((a, b) => a + b, 0); let colW = lens.map(l => Math.max(cols > 5 ? 0.9 : 1.1, TW * l / sum)); const scale = TW / colW.reduce((a, b) => a + b, 0); colW = colW.map(v => v * scale);
      // 短的那几列（型号、名称、数字）保证一行放得下，不在中间折行；多出来的宽度从长的那几列匀出来
      const need = Array.from({ length: cols }, (_, c) => { const longest = Math.max(...t.map(r => units(String(r[c] || "")))); return longest <= 8 ? longest * (fs2 + (c === 0 ? 0 : 0)) / 72 * 1.08 + 0.36 : 0; });
      const short = colW.map((w0, c) => need[c] > w0 ? need[c] : 0), extra = short.reduce((a, v, c) => a + (v ? v - colW[c] : 0), 0);
      if (extra > 0) { const flex = colW.reduce((a, w0, c) => a + (short[c] ? 0 : w0), 0); if (flex - extra > cols * 0.8) colW = colW.map((w0, c) => short[c] ? short[c] : w0 * (flex - extra) / flex); }
      const rows = t.map((r, i) => Array.from({ length: cols }, (_, c) => ({ text: String(r[c] || ""), options: i === 0 ? { color: S, fill: { color: ST }, fontSize: t.length <= 4 ? 14.5 : 13 } : { color: UI.tableText, fill: { color: i % 2 ? UI.card : UI.zebra }, fontSize: fs2 } })));
      const rowH = (r, i) => { const pad = t.length <= 4 ? 0.32 : 0.16; const lines = Math.max(1, ...r.map((c0, c) => require("./fit.js").lineCount(String(c0 || ""), i === 0 ? Math.min(fs2, 14.5) : fs2, Math.max(0.3, colW[c] - 0.3)))); return lines * fs2 * 1.3 / 72 + pad; };
      const tabH = t.reduce((a, r, i) => a + rowH(r, i), 0);
      const smallH = tabH, tableY = tabH < (bottom - top) * 0.75 ? top + Math.max(0, (bottom - top - tabH) * 0.3) : top - 0.05;   // 表格不太高时，放在略高于中间的位置
      s.addTable(rows, { x: MX, y: tableY, w: TW, colW, fontFace: FONT, valign: "middle", margin: t.length <= 4 ? [0.16, 0.2, 0.16, 0.2] : [0.07, 0.14, 0.07, 0.14], border: { type: "solid", pt: 0.75, color: LINE }, objectName: nm("table") });
      const estH = t.reduce((a, r) => a + Math.max(...r.map((c, j) => require("./fit.js").heightIn(String(c), fs2, colW[j] - 0.28, 1.0))) + 0.14, 0);
      if (top + estH > bottom + 0.05) warnAt(`表格「${sl.title}」可能太长，放不下就分成两页`);
    } else if (L === "compare") {
      const sides = sl.sides.slice(0, 4), w = (CW - 0.233 * (sides.length - 1)) / sides.length;   // 两组到四组都能比
      // 卡片按内容定高度：每条一行（说明长的两行），整组放在中间，不留大片空白
      const labelW = sides.length > 2 ? 1.1 : 1.5, rowNeed = (c) => Math.max(0.52, require("./fit.js").heightIn(c.desc, 14.5, w - (c.title ? labelW + 0.9 : 0.8), 1.15) + 0.2);
      const need = Math.max(...sides.map(sd => sd.items.reduce((a, c) => a + rowNeed(c), 0))) + 1.3;
      const h = Math.max(2.4, Math.min(bottom - top, need)), cTop = top + Math.max(0, (bottom - top - h) * 0.35);
      { const top = cTop;
      if (sl.sides.length > 4) warnAt(`「${sl.title}」有 ${sl.sides.length} 组对比，一页最多放 4 组，后面的没排进去，建议拆成两页`);
      const good = /^(正确|对的|应该|要|推荐|可以|do\b|right|correct)/i, bad = /^(错误|错的|不要|不该|禁止|不能|避免|don'?t|wrong|avoid)/i;
      const dodont = sides.length === 2 && ((good.test(sides[0].title) && bad.test(sides[1].title)) || (bad.test(sides[0].title) && good.test(sides[1].title)));   // 正确做法和错误做法
      sides.forEach((sd, i) => { const x = MX + i * (w + 0.233), isBad = dodont && bad.test(sd.title), isGood = dodont && !isBad;
        const hot = sides.length === 2 && i === 1 && !dodont;   // 只有两组对比时，右边那组用红框突出；三四组的不分主次
        card(s, x, top, w, h, hot || isBad ? { line: isGood ? UI.good : P } : (isGood ? { line: UI.good } : {}));
        if (dodont) { s.addShape(pres.shapes.OVAL, { x: x + 0.4, y: top + 0.34, w: 0.46, h: 0.46, fill: { color: isGood ? GF : PF }, line: { color: "FFFFFF", width: 0 }, objectName: nm("mark") });
          T(s, isGood ? "✓" : "✕", { x: x + 0.4, y: top + 0.34, w: 0.46, h: 0.46, fontSize: 16, color: "FFFFFF", align: "center", valign: "middle", fontFace: "Arial" }); }
        T(s, sd.title, { x: x + (dodont ? 1.0 : 0.4), y: top + 0.3, w: w - (dodont ? 1.4 : 0.8), h: 0.5, fontSize: sides.length > 2 ? 20 : 22, color: isGood ? UI.good : (hot || isBad ? RED : TXT) });
        rule(s, x + 0.4, top + 0.95, w - 0.8);
        const avail = h - 1.2, natural = sd.items.reduce((a, c) => a + rowNeed(c), 0), sc = natural > avail ? avail / natural : 1;
        let y = top + 1.1;
        sd.items.forEach((c) => { const rh = rowNeed(c) * sc;
          if (c.title) { T(s, c.title, { x: x + 0.4, y, w: labelW, h: rh - 0.08, fontSize: 13, color: MUTED }); fitT(s, c.desc, x + labelW + 0.5, y, w - labelW - 0.9, rh - 0.08, 14.5, 11); }
          else fitT(s, c.desc, x + 0.4, y, w - 0.8, rh - 0.08, 14.5, 11);
          y += rh; }); }); }
    } else if (L === "flow") {
      const k = items.length, x0 = MX + 0.35, span = CW - 0.7, step = k > 1 ? span / (k - 1) : 0;
      rule(s, x0, 2.15, span, UI.line2);
      items.forEach((c, i) => { const cx = k > 1 ? x0 + i * step : MX + CW / 2;
        s.addShape(pres.shapes.OVAL, { x: cx - 0.2, y: 1.95, w: 0.4, h: 0.4, fill: { color: i === k - 1 ? PF : SF }, line: { color: "FFFFFF", width: 1.5 }, objectName: nm("node") });
        T(s, String(i + 1), { x: cx - 0.2, y: 1.95, w: 0.4, h: 0.4, fontSize: 13.5, color: "FFFFFF", align: "center", valign: "middle" }); });
      const gap = 0.2, w = (CW - gap * (k - 1)) / k, y = 2.65, need = Math.max(...items.map(c => require("./fit.js").heightIn(c.desc || "", 13.5, w - 0.5))), h = Math.max(1.6, Math.min(bottom - y, need + 1.35));
      items.forEach((c, i) => { const x = MX + i * (w + gap); card(s, x, y, w, h, i === k - 1 ? { line: P } : {});
        fitT(s, c.title || c.desc, x + 0.25, y + 0.25, w - 0.5, c.title ? 0.75 : h - 0.5, c.title ? 16.5 : 14.5, c.title ? 12 : 10.5, { color: i === k - 1 ? RED : TXT, lineSpacingMultiple: 1.1 });   // 没有小标题的步骤：说明占整张卡片
        if (c.title) fitT(s, c.desc, x + 0.25, y + 1.05, w - 0.5, h - 1.3, 13.5, 10.5, { color: TXT2 }); });
    } else if (L === "image" || L === "imageL") {
      const img = sl.images[0] ? await product(resolve(sl.images[0].path)) : null;
      const textW = img ? 5.6 : CW, left = L === "imageL" && img;
      const tx0 = left ? W - MX - textW : MX, ix0 = left ? MX : MX + textW + 0.35;
      if (img) { const bw = CW - textW - 0.35, bh = bottom - top, src0 = resolve(sl.images[0].path), filled = await fillPhoto(src0, bw, bh);
        if (filled) { await checkSharp(src0, bw, sl.title); s.addImage({ path: filled, x: ix0, y: top, w: bw, h: bh, objectName: nm("img") }); altMap[path.basename(filled)] = sl.images[0].alt || sl.title; }
        else { const d = await dims(img); let w = bw, h = w * d.h / d.w; if (h > bh) { h = bh; w = h * d.w / d.h; }
          await checkSharp(img, w, sl.title); card(s, ix0, top, bw, bh, { sh: 0 }); s.addImage({ path: img, x: ix0 + (bw - w) / 2, y: top + (bh - h) / 2, w, h, objectName: nm("img") }); altMap[path.basename(img)] = sl.images[0].alt || sl.title; } }
      if (items.length) { const k = items.length, gap = 0.12, h = Math.min(1.05, (bottom - top - gap * (k - 1)) / k);
        items.forEach((c, i) => { const y = top + i * (h + gap); card(s, tx0, y, textW, h); badge(s, tx0 + 0.2, y + (h - 0.42) / 2, String(i + 1).padStart(2, "0"), 0.42);
          const txt = c.title ? [{ text: c.title + "　", options: { color: TXT } }, { text: c.desc, options: { color: TXT2 } }] : c.desc; const f = fit((c.title || "") + c.desc, textW - 1.1, h - 0.12, 14.5, 11);
          T(s, txt, { x: tx0 + 0.8, y, w: textW - 1.0, h, fontSize: f.pt, valign: "middle", lineSpacingMultiple: 1.2 }); }); }
      else if (sl.paras.length) { card(s, tx0, top, textW, bottom - top); fitT(s, sl.paras.join("\n\n"), tx0 + 0.4, top + 0.35, textW - 0.8, bottom - top - 0.7, 16, 11.5); }
    } else if (L.startsWith("chart")) {   // 图表：柱状图、条形图、折线图、饼图（PowerPoint 原生图表，可以在 PowerPoint 里改数据）
      const cd = chartData(sl); const LBL = DARK ? "A7B3C6" : "4A5A70", GRID = DARK ? "22304A" : "DCE3EC";
      const palette = [P, S, mix(P, S, 0.5), mix(S, DARK ? "FFFFFF" : "0E1A2B", 0.6), mix(P, DARK ? "FFFFFF" : "0E1A2B", 0.6), mix(S, "FFFFFF", 0.55)];
      const common = { x: MX, y: top, w: CW, h: bottom - top, fontFace: FONT, chartColors: palette, showLegend: cd.series.length > 1 || L === "chart_pie", legendPos: "b", legendColor: LBL, legendFontSize: 12,
        dataLabelColor: LBL, dataLabelFontSize: 11, dataLabelFormatCode: cd.unit === "%" || cd.unit === "％" ? '0"%"' : "General" };
      if (L === "chart_pie") {   // 饼图：表里本来就是百分数的，直接显示这些数；不是的，显示占比
        const pct = cd.unit === "%" || cd.unit === "％";
        s.addChart(pres.charts.DOUGHNUT, [cd.series[0]], Object.assign(common, { holeSize: 55, showPercent: !pct, showValue: pct, dataLabelFormatCode: pct ? '0"%"' : "0%", dataLabelColor: "FFFFFF", dataLabelFontSize: 12, dataBorder: { pt: 1.5, color: DARK ? "0C121F" : "FFFFFF" }, legendPos: "r", legendFontSize: 13 }));
      }
      else s.addChart(L === "chart_line" ? pres.charts.LINE : pres.charts.BAR, cd.series, Object.assign(common, {
        barDir: L === "chart_barh" ? "bar" : "col", barGapWidthPct: 60, showValue: true, lineSize: 2.5, lineDataSymbol: "circle", lineDataSymbolSize: 8,
        catAxisLabelColor: LBL, valAxisLabelColor: LBL, catAxisLabelFontSize: 12, valAxisLabelFontSize: 11, catAxisLineShow: true, catAxisLineColor: GRID,
        valAxisLineShow: false, valGridLine: { color: GRID, size: 0.75 }, catGridLine: { style: "none" } }));
    } else if (L === "dialog") {    // 话术对话：客户在左，我们在右，像聊天一样；“不要这样说”标红，“要这样说”标绿
      const k = items.length, gap = 0.16, bw = 8.2;
      const sizes = items.map(c => { const f = fit(c.desc, bw - 0.6, 1.4, 15, 11.5, 1.2); return { pt: f.pt, h: Math.max(0.62, require("./fit.js").heightIn(c.desc, f.pt, bw - 0.6, 1.2) + 0.32) }; });
      const total = sizes.reduce((a, z) => a + z.h + 0.3, 0) + gap * (k - 1), scale = Math.min(1, (bottom - top) / total);
      let y = top + Math.max(0, (bottom - top - total * scale) * 0.3);
      items.forEach((c, i) => { const role = roleOf(c.title), right = role !== "them", z = sizes[i], h = z.h * scale;
        const fill = role === "them" ? UI.card : role === "bad" ? PT : role === "good" ? (DARK ? mix(UI.good, "121B2D", 0.2) : "EAF7F0") : ST;
        const line = role === "bad" ? P : role === "good" ? UI.good : role === "them" ? LINE : ST;
        const x = right ? W - MX - bw : MX, labC = role === "them" ? MUTED : role === "bad" ? RED : role === "good" ? UI.good : BLUE;
        T(s, (role === "bad" ? "✕ " : role === "good" ? "✓ " : "") + c.title, { x, y, w: bw, h: 0.28, fontSize: 11, color: labC, align: right ? "right" : "left", valign: "bottom" });
        card(s, x, y + 0.3, bw, h, { fill, line, sh: role === "them" ? undefined : 0 });
        T(s, c.desc, { x: x + 0.3, y: y + 0.3, w: bw - 0.6, h, fontSize: z.pt * Math.max(0.85, scale), color: TXT, valign: "middle", lineSpacingMultiple: 1.2 });
        y += h + 0.3 + gap; });
    } else if (L === "levels") {    // 等级台阶：一级比一级高
      // 只有“初级、中级、高级”这类一级比一级高的，才排成台阶、最后一级突出；V0 到 V3、A 级 B 级这类说不清哪头高的，排成一样高，不乱暗示
      const progressive = items.every(x => /^(初级|中级|高级|入门|进阶|专家|第[一二三四五]\s*(级|层|阶|档)|level\s*\d|tier\s*\d)/i.test(x.title));
      const k = items.length, gap = 0.16, w = (CW - gap * (k - 1)) / k, H = progressive ? bottom - top : Math.max(2.4, Math.min(bottom - top, Math.max(...items.map(x => require("./fit.js").heightIn(x.desc, 14, w - 0.5))) + 1.35)), step = progressive ? Math.min(0.55, (H - 2.2) / Math.max(1, k - 1)) : 0;
      const lvTop = progressive ? top : top + Math.max(0, (bottom - top - H) * 0.35);   // 一样高的卡片字少时放到中间
      items.forEach((c, i) => { const x = MX + i * (w + gap), h = H - (k - 1 - i) * step, y = lvTop + (H - h), last = progressive && i === k - 1;
        card(s, x, y, w, h, last ? { fill: PT, line: P } : {});
        const capC = last ? P : (progressive ? S : (i % 2 ? S : P));
        s.addShape(pres.shapes.RECTANGLE, { x, y, w, h: 0.08, fill: { color: capC }, line: { color: capC, width: 0 }, objectName: nm("cap") });
        T(s, c.title, { x: x + 0.25, y: y + 0.25, w: w - 0.5, h: 0.55, fontSize: 22, color: last ? RED : (progressive ? BLUE : (i % 2 ? BLUE : RED)), valign: "middle" });
        fitT(s, c.desc, x + 0.25, y + 0.9, w - 0.5, h - 1.1, 14, 10.5, { color: TXT2 }); });
    } else if (L === "bignumber") { // 一个大数字：一个关键数字加解释
      const c = items[0] || { title: "", desc: "" }; const m = c.title.match(/^([±+\-–~约]?\s*[\d.,]+(?:\s*[–\-~]\s*[\d.,]+)?\s*\+?\s*%?)\s*(.*)$/) || [c.title, c.title, ""];
      const y0 = top + Math.max(0, (bottom - top - 3.2) * 0.4);
      T(s, [{ text: m[1].trim(), options: { fontSize: 96, color: RED } }, { text: m[2] ? " " + m[2] : "", options: { fontSize: 28, color: BLUE } }], { x: MX, y: y0, w: 6.2, h: 1.9, valign: "bottom" });
      s.addShape(pres.shapes.RECTANGLE, { x: MX + 0.05, y: y0 + 2.1, w: 0.9, h: 0.07, fill: { color: P }, line: { color: P, width: 0 }, objectName: nm("bar") });
      fitT(s, c.desc, MX, y0 + 2.4, 6.2, 1.0, 20, 14, { color: TXT });
      if (sl.paras.length) { card(s, MX + 6.9, y0 + 0.2, CW - 6.9, 2.9, { fill: ST, line: ST, sh: 0 }); fitT(s, sl.paras.join("\n"), MX + 7.25, y0 + 0.5, CW - 7.6, 2.3, 16, 12, { color: TXT2, valign: "middle" }); }
    } else if (L === "imagecards") { // 图片卡片：每张图配一段说明（产品系列、人员介绍）
      const k = items.length, gap = 0.25, w = (CW - gap * (k - 1)) / k, h = bottom - top, ih = Math.min(2.6, h * 0.55);
      for (let i = 0; i < k; i++) { const c = items[i], x = MX + i * (w + gap); card(s, x, top, w, h);
        const src = sl.images[i] ? resolve(sl.images[i].path) : null, filled = src ? await fillPhoto(src, w - 0.3, ih) : null;
        if (filled) { await checkSharp(src, w - 0.3, sl.title); s.addImage({ path: filled, x: x + 0.15, y: top + 0.15, w: w - 0.3, h: ih, objectName: nm("img") }); altMap[path.basename(filled)] = sl.images[i].alt || c.title; }
        else if (src) { const f = await product(src); const d = await dims(f); let iw = w - 0.4, hh = iw * d.h / d.w; if (hh > ih) { hh = ih; iw = hh * d.w / d.h; }
          await checkSharp(f, iw, sl.title); s.addImage({ path: f, x: x + (w - iw) / 2, y: top + 0.2 + (ih - hh) / 2, w: iw, h: hh, objectName: nm("img") }); altMap[path.basename(f)] = sl.images[i].alt || c.title; }
        rule(s, x + 0.3, top + ih + 0.35, w - 0.6);
        fitT(s, c.title, x + 0.3, top + ih + 0.45, w - 0.6, 0.55, 18, 13.5, { color: i % 2 ? BLUE : RED, valign: "middle" });
        fitT(s, c.desc, x + 0.3, top + ih + 1.05, w - 0.6, h - ih - 1.25, 14, 10.5, { color: TXT2 }); }
    } else if (L === "case") {      // 案例：背景、经过、结果、教训，一张接一张
      const k = items.length, gap = 0.42, w = (CW - gap * (k - 1)) / k, need = Math.max(...items.map(x => require("./fit.js").heightIn(x.desc, 14.5, w - 0.6)));
      const h = Math.max(2.2, Math.min(bottom - top, need + 1.45)), y0 = top + Math.max(0, (bottom - top - h) * 0.35);
      items.forEach((c, i) => { const x = MX + i * (w + gap), last = i === k - 1, top = y0;
        card(s, x, top, w, h, last ? { fill: PT, line: P } : {});
        T(s, c.title, { x: x + 0.3, y: top + 0.28, w: w - 0.6, h: 0.45, fontSize: 18, color: last ? RED : BLUE });
        rule(s, x + 0.3, top + 0.85, w - 0.6, last ? P : LINE);
        fitT(s, c.desc, x + 0.3, top + 1.0, w - 0.6, h - 1.25, 14.5, 11, { color: TXT2 });
        if (!last) s.addShape(pres.shapes.CHEVRON, { x: x + w + 0.1, y: top + h / 2 - 0.2, w: 0.22, h: 0.4, fill: { color: UI.line2 }, line: { color: UI.line2, width: 0 }, objectName: nm("arrow") }); });
    } else if (L === "bigimage") {   // 大图：图片铺满内容区；图片没占满高度时（比如截图、横幅图），说明放在图下面，不压在图上
      const img = sl.images[0] ? resolve(sl.images[0].path) : null;
      if (img) { const d = await dims(img); const cap = it.only === "images" ? sl.images[0].alt : (sl.paras.join(" ") || sl.images[0].alt); const bw = CW, bh = bottom - top;
        let w = bw, h = w * d.h / d.w; if (h > bh) { h = bh; w = h * d.w / d.h; }
        const fmt = (await sharp(img).metadata().catch(() => ({}))).format, isPhoto = fmt === "jpeg" || /^照片/.test(path.basename(img));
        const below = cap && (!isPhoto || bh - h >= 0.9);   // 截图、示意图的说明一律放在图下面，不压住图上的内容；照片铺满时才把说明压在照片底部
        if (below) { const capH = Math.min(1.0, Math.max(0.5, require("./fit.js").heightIn(cap, 16, CW - 0.8) + 0.3)); if (h > bh - capH - 0.2) { h = bh - capH - 0.2; w = h * d.w / d.h; } }
        const capH2 = below ? Math.min(1.0, Math.max(0.5, require("./fit.js").heightIn(cap, 16, CW - 0.8) + 0.3)) : 0;
        const y0 = top + Math.max(0, (bh - h - (below ? capH2 + 0.2 : 0)) * 0.4), x0 = MX + (bw - w) / 2;
        await checkSharp(img, w, sl.title); used.add(path.resolve(img));
        if (below) card(s, x0 - 0.08, y0 - 0.08, w + 0.16, h + 0.16, { sh: 0 });   // 截图加一圈细框，和页面分开
        s.addImage({ path: img, x: x0, y: y0, w, h, objectName: nm("img") }); altMap[path.basename(img)] = sl.images[0].alt || sl.title;
        if (below) { s.addShape(pres.shapes.RECTANGLE, { x: MX, y: y0 + h + 0.3, w: 0.07, h: capH2 - 0.1, fill: { color: P }, line: { color: P, width: 0 }, objectName: nm("capbar") });
          fitT(s, cap, MX + 0.25, y0 + h + 0.25, CW - 0.4, capH2, 16, 12, { color: TXT, valign: "middle" }); }
        else if (cap) { const cy = y0 + h - 0.8; s.addShape(pres.shapes.RECTANGLE, { x: x0, y: cy, w, h: 0.8, fill: { color: "0E1A2B", transparency: 30 }, line: { color: "0E1A2B", width: 0 }, objectName: nm("cap") });
          fitT(s, cap, x0 + 0.35, cy, w - 0.7, 0.8, 18, 12, { color: "FFFFFF", valign: "middle" }); } }
    } else if (L === "grid") {      // 宫格：很多条短内容，四个一排
      const k = items.length, cols = k <= 6 ? 3 : 4, rows = Math.ceil(k / cols), gap = 0.18, w = (CW - gap * (cols - 1)) / cols, h = (bottom - top - gap * (rows - 1)) / rows;
      for (let i = 0; i < k; i++) { const c = items[i], x = MX + (i % cols) * (w + gap), y = top + Math.floor(i / cols) * (h + gap);
        card(s, x, y, w, h); await tile(s, x + 0.25, y + 0.25, c, String(i + 1).padStart(2, "0"), 0.46);
        if (c.title) fitT(s, c.title, x + 0.85, y + 0.22, w - 1.05, 0.55, 16, 12, { valign: "middle", lineSpacingMultiple: 1.05 });
        else fitT(s, c.desc, x + 0.85, y + 0.22, w - 1.05, h - 0.4, 14.5, 10.5, { valign: "top", lineSpacingMultiple: 1.15 });   // 没有小标题：整段放在格子里，不挤在一行
        if (c.title) fitT(s, c.desc, x + 0.25, y + 0.88, w - 0.5, h - 1.05, 13.5, 10.5, { color: TXT2 }); }
    } else if (L === "twocol") {    // 两栏要点：条数多、每条不长
      const k = items.length, per = Math.ceil(k / 2), colW = (CW - 0.35) / 2, gap = 0.1, h = Math.min(0.9, (bottom - top - gap * (per - 1)) / per);
      items.forEach((c, i) => { const col = i < per ? 0 : 1, r = col ? i - per : i, x = MX + col * (colW + 0.35), y = top + r * (h + gap);
        card(s, x, y, colW, h, { sh: 0 }); badge(s, x + 0.18, y + (h - 0.4) / 2, String((it.offset || 0) + i + 1).padStart(2, "0"), 0.4);
        const txt = c.title ? [{ text: c.title + "　", options: { color: TXT } }, { text: c.desc, options: { color: TXT2 } }] : c.desc; const f = fit((c.title || "") + "　" + c.desc, colW - 0.95, h - 0.1, 14, 10.5);
        T(s, txt, { x: x + 0.72, y, w: colW - 0.9, h, fontSize: f.pt, valign: "middle", lineSpacingMultiple: 1.15 }); });
    } else if (L === "timeline") {  // 时间线：年份、日期、阶段
      const k = items.length, gapT = 0.2, wT = Math.min(2.6, (CW - gapT * (k - 1)) / k), rowW = k * wT + (k - 1) * gapT, left = MX + (CW - rowW) / 2;   // 卡片均匀排开，节点对准卡片中间，两头的卡片不会叠在一起
      const needT = Math.max(...items.map(x => require("./fit.js").heightIn(x.desc, 14.5, wT - 0.44))), bhT = Math.max(1.2, Math.min(bottom - top - 1.4, needT + 0.5));
      const ay = top + 0.95 + Math.max(0, (bottom - top - (1.4 + bhT)) * 0.4);   // 整组时间线放在页面中间
      s.addShape(pres.shapes.LINE, { x: MX, y: ay, w: CW, h: 0, line: { color: S, width: 2 }, objectName: nm("axis") });
      const w = wT;
      items.forEach((c, i) => { const cx = left + i * (wT + gapT) + wT / 2;
        s.addShape(pres.shapes.OVAL, { x: cx - 0.14, y: ay - 0.14, w: 0.28, h: 0.28, fill: { color: i === k - 1 ? P : "FFFFFF" }, line: { color: i === k - 1 ? P : S, width: 2 }, objectName: nm("node") });
        T(s, c.title, { x: cx - w / 2, y: ay - 0.95, w, h: 0.6, fontSize: 20, color: i === k - 1 ? RED : BLUE, align: "center", valign: "bottom" });
        const bx = cx - w / 2, bh = Math.min(bhT, bottom - ay - 0.45);
        card(s, bx, ay + 0.45, w, bh);
        fitT(s, c.desc, bx + 0.22, ay + 0.65, w - 0.44, bh - 0.4, 14.5, 10.5, { color: TXT2 }); });
    } else if (L === "faq") {       // 常见问题：问和答
      const k = items.length, cols = k <= 3 ? 1 : 2, per = Math.ceil(k / cols), gap = 0.18, w = (CW - 0.25 * (cols - 1)) / cols, h = (bottom - top - gap * (per - 1)) / per;
      items.forEach((c, i) => { const col = Math.floor(i / per), r = i % per, x = MX + col * (w + 0.25), y = top + r * (h + gap);
        card(s, x, y, w, h);
        badge(s, x + 0.25, y + 0.2, EN ? "Q" : "问", 0.42, true); fitT(s, c.title, x + 0.85, y + 0.16, w - 1.1, 0.52, 16, 12.5, { valign: "middle" });
        badge(s, x + 0.25, y + 0.78, EN ? "A" : "答", 0.42); fitT(s, c.desc, x + 0.85, y + 0.74, w - 1.1, h - 0.9, 14, 10.5, { color: TXT2 }); });
    } else if (L === "checklist") { // 清单：每条前面一个勾；“禁止、不要、红线、违规”这类清单换成红色的叉，不能给不许做的事打勾
      const banList = /禁止|不要|不能|严禁|不许|红线|违规|违纪|不得|never|don'?t|do not|prohibited|forbidden|must not/i.test(sl.title) || (items.length && items.every(c => /^(不要|不能|禁止|严禁|不许|不得|never|don'?t|do not)/i.test(c.title || c.desc)));
      const k = items.length, cols = k > 5 ? 2 : 1, per = Math.ceil(k / cols), gap = 0.12, w = (CW - 0.3 * (cols - 1)) / cols, h = Math.min(0.95, (bottom - top - gap * (per - 1)) / per);
      items.forEach((c, i) => { const col = Math.floor(i / per), r = i % per, x = MX + col * (w + 0.3), y = top + r * (h + gap);
        card(s, x, y, w, h, { sh: 0 });
        s.addShape(pres.shapes.OVAL, { x: x + 0.22, y: y + (h - 0.38) / 2, w: 0.38, h: 0.38, fill: { color: banList ? PF : SF }, line: { color: banList ? PF : SF, width: 0 }, objectName: nm("chk") });
        T(s, banList ? "✕" : "✓", { x: x + 0.22, y: y + (h - 0.38) / 2, w: 0.38, h: 0.38, fontSize: 14, color: "FFFFFF", align: "center", valign: "middle", fontFace: "Arial" });
        const txt = c.title ? [{ text: c.title + "　", options: { color: TXT } }, { text: c.desc, options: { color: TXT2 } }] : c.desc; const f = fit((c.title || "") + "　" + c.desc, w - 1.0, h - 0.1, 15, 11);
        T(s, txt, { x: x + 0.8, y, w: w - 0.95, h, fontSize: f.pt, valign: "middle", lineSpacingMultiple: 1.15 }); });
    } else if (L === "vsteps") {    // 竖排步骤：步骤说明比较长时
      const img = sl.images[0] ? await product(resolve(sl.images[0].path)) : null;
      const k = items.length, areaW = img ? 7.0 : CW, gap = 0.12, h = (bottom - top - gap * (k - 1)) / k, lx = MX + 0.3;
      s.addShape(pres.shapes.LINE, { x: lx, y: top + 0.3, w: 0, h: (k - 1) * (h + gap), line: { color: UI.line2, width: 1.5 }, objectName: nm("vline") });
      items.forEach((c, i) => { const y = top + i * (h + gap);
        s.addShape(pres.shapes.OVAL, { x: lx - 0.24, y: y + 0.06, w: 0.48, h: 0.48, fill: { color: i === k - 1 ? PF : SF }, line: { color: "FFFFFF", width: 2 }, objectName: nm("node") });
        T(s, String(i + 1), { x: lx - 0.24, y: y + 0.06, w: 0.48, h: 0.48, fontSize: 15, color: "FFFFFF", align: "center", valign: "middle" });
        if (c.title && h < 1.05) {   // 步骤多、每步不高：小标题和说明放在同一段里，省出高度
          const f = fit(c.title + "　" + c.desc, areaW - 1.0, h - 0.04, 15, 10.5, 1.2); if (f.overflow) warnAt(`文字太多可能放不下：「${c.desc.slice(0, 24)}…」`);
          T(s, [{ text: c.title + "　", options: { color: i === k - 1 ? RED : TXT } }, { text: c.desc, options: { color: TXT2 } }], { x: lx + 0.5, y, w: areaW - 1.0, h, fontSize: f.pt, valign: "top", lineSpacingMultiple: 1.2 });
        } else {
          fitT(s, c.title || c.desc, lx + 0.5, y, areaW - 1.0, c.title ? 0.55 : h, c.title ? 17 : 15, c.title ? 13 : 10.5, { color: i === k - 1 ? RED : TXT, valign: c.title ? "middle" : "top", lineSpacingMultiple: 1.1 });
          if (c.title) fitT(s, c.desc, lx + 0.5, y + 0.55, areaW - 1.0, h - 0.55, 14, 10.5, { color: TXT2 });
        } });
      if (img) { const d = await dims(img); const bw = CW - areaW - 0.2, bh = bottom - top; let w = bw, ih = w * d.h / d.w; if (ih > bh) { ih = bh; w = ih * d.w / d.h; }
        await checkSharp(img, w, sl.title); s.addImage({ path: img, x: W - MX - bw + (bw - w) / 2, y: top + (bh - ih) / 2, w, h: ih, objectName: nm("img") }); altMap[path.basename(img)] = sl.images[0].alt || sl.title; }
    } else if (L === "highlight") { // 重点加要点：左边一句重点，右边几条要点
      const pw = 4.3;
      if (DARK) { card(s, MX, top, pw, bottom - top, { fill: UI.card, line: P }); hud(s, MX, top, pw, bottom - top, P); }   // 深色风：深色卡片加红色描边和四角，不用整块大红
      else card(s, MX, top, pw, bottom - top, { fill: PF, line: PF });   // 白字压在红底上：红色深一点点，投影也看得清
      T(s, EN ? "KEY POINT" : "重点", { x: MX + 0.4, y: top + 0.35, w: pw - 0.8, h: 0.35, fontSize: 11, color: DARK ? RED : "FFFFFF", charSpacing: 3 });
      fitT(s, sl.paras.join("\n"), MX + 0.4, top + 0.85, pw - 0.8, bottom - top - 1.2, 24, 15, { color: "FFFFFF", lineSpacingMultiple: 1.25 });
      const x0 = MX + pw + 0.3, w = CW - pw - 0.3, k = items.length, gap = 0.14, h = Math.min(1.15, (bottom - top - gap * (k - 1)) / k);
      items.forEach((c, i) => { const y = top + i * (h + gap); card(s, x0, y, w, h); badge(s, x0 + 0.22, y + (h - 0.44) / 2, String(i + 1).padStart(2, "0"), 0.44);
        if (c.title) { fitT(s, c.title, x0 + 0.85, y + 0.08, w - 1.1, 0.42, 16, 12.5, { valign: "middle" }); fitT(s, c.desc, x0 + 0.85, y + 0.52, w - 1.1, h - 0.6, 13.5, 10.5, { color: TXT2 }); }
        else fitT(s, c.desc, x0 + 0.85, y, w - 1.1, h, 14.5, 11, { valign: "middle" }); });
    } else if (L === "gallery") {
      const imgs = []; for (const im of sl.images.slice(0, 6)) { const f = resolve(im.path); if (f) imgs.push({ f: await product(f), alt: im.alt, src: f }); }
      const strip = items.length ? 1.05 : 0; const k = Math.max(imgs.length, 1), cols = k <= 3 ? k : (k === 4 ? 2 : 3), rows = Math.ceil(k / cols), gap = 0.22;
      const areaH = bottom - top - (strip ? strip + 0.2 : 0), h = (areaH - gap * (rows - 1)) / rows;
      for (let i = 0; i < imgs.length; i++) {
        const r = Math.floor(i / cols), inRow = r === rows - 1 ? imgs.length - r * cols : cols, w = (CW - gap * (inRow - 1)) / inRow, x = MX + (i - r * cols) * (w + gap), y = top + r * (h + gap);
        card(s, x, y, w, h); const capH = imgs[i].alt ? 0.42 : 0;
        const fw = w - 0.3, fh = h - 0.3 - capH, filled = await fillPhoto(imgs[i].src, fw, fh);
        if (filled) { await checkSharp(imgs[i].src, fw, sl.title); s.addImage({ path: filled, x: x + 0.15, y: y + 0.15, w: fw, h: fh, objectName: nm("img") }); altMap[path.basename(filled)] = imgs[i].alt || sl.title; }
        else { const d = await dims(imgs[i].f); let iw = fw, ih = iw * d.h / d.w; if (ih > fh) { ih = fh; iw = ih * d.w / d.h; }
          await checkSharp(imgs[i].src, iw, sl.title); s.addImage({ path: imgs[i].f, x: x + (w - iw) / 2, y: y + 0.15 + (fh - ih) / 2, w: iw, h: ih, objectName: nm("img") }); altMap[path.basename(imgs[i].f)] = imgs[i].alt || sl.title; }
        if (capH) T(s, imgs[i].alt, { x: x + 0.2, y: y + h - capH - 0.08, w: w - 0.4, h: capH, fontSize: 12.5, color: TXT2, align: "center", valign: "middle" });
      }
      if (strip) { const k2 = items.length, w2 = (CW - 0.2 * (k2 - 1)) / k2;
        items.forEach((c, i) => { const x = MX + i * (w2 + 0.2), y = bottom - strip; card(s, x, y, w2, strip, { fill: ST, line: ST, sh: 0 });
          const txt = c.title ? [{ text: c.title + "　", options: { color: BLUE } }, { text: c.desc, options: { color: TXT } }] : c.desc; const f = fit((c.title || "") + c.desc, w2 - 0.5, strip - 0.16, 13.5, 10.5);
          T(s, txt, { x: x + 0.25, y, w: w2 - 0.5, h: strip, fontSize: f.pt, valign: "middle" }); }); }
    } else if (L === "quote") {
      card(s, MX, top + 0.4, CW, 3.4, { fill: ST, line: ST, sh: 0 });
      s.addShape(pres.shapes.RECTANGLE, { x: MX + 0.5, y: top + 0.95, w: 0.12, h: 2.3, fill: { color: P }, line: { color: P, width: 0 }, objectName: nm("bar") });
      fitT(s, sl.paras.join("\n") || items.map(c => c.desc).join("\n"), MX + 0.9, top + 0.8, CW - 1.5, 2.6, 32, 18, { color: TXT, valign: "middle", lineSpacingMultiple: 1.2 });
    } else if (L === "quiz") {
      const k = items.length, perCol = Math.ceil(k / 2), gap = 0.2, h = Math.min(1.35, (bottom - top - gap * (perCol - 1)) / perCol);
      items.forEach((c, i) => { const col = i < perCol ? 0 : 1, r = i < perCol ? i : i - perCol, w = (CW - 0.233) / 2, x = MX + col * (w + 0.233), y = top + r * (h + gap);
        const raw = (c.title ? c.title + "：" : "") + c.desc; const q = raw.split(/\s*(?:→|->|答案?[:：]|Answer[:：]|A[:：])\s*/i)[0];
        card(s, x, y, w, h); T(s, "Q" + ((it.offset || 0) + i + 1), { x: x + 0.35, y, w: 0.75, h, fontSize: 20, color: col ? RED : BLUE, valign: "middle" });
        s.addShape(pres.shapes.LINE, { x: x + 1.05, y: y + 0.28, w: 0, h: h - 0.56, line: { color: LINE, width: 0.75 }, objectName: nm("vrule") });
        fitT(s, q, x + 1.25, y, w - 1.55, h, 14.5, 11, { valign: "middle" }); });
    } else {
      card(s, MX, top, CW, bottom - top); fitT(s, sl.paras.join("\n\n") || items.map(c => (c.title ? c.title + "：" : "") + c.desc).join("\n"), MX + 0.45, top + 0.4, CW - 0.9, bottom - top - 0.8, 16, 11.5);
    }
    // 版面平衡：正文都挤在上半部、下面空一大片时，整块往下挪，放在略高于中间的位置（表格、图表、整版铺满的不动）
    { const objs = s._slideObjects.slice(objStart);
      if (objs.length && !objs.some(o => o._type === "table" || o._type === "chart") && !["image", "imageL", "highlight", "bigimage", "gallery", "quote", "text"].includes(L)) {
        const ys = objs.filter(o => o.options && typeof o.options.y === "number" && typeof o.options.h === "number");
        if (ys.length === objs.length) {
          const t0 = Math.min(...ys.map(o => o.options.y)), b0 = Math.max(...ys.map(o => o.options.y + o.options.h));
          const free = bottom - top - (b0 - t0), gapTop = t0 - top, gapBottom = bottom - b0;
          if (gapBottom >= 1.0 && gapBottom > gapTop + 0.8) { const d = Math.max(0, free * 0.38 - gapTop); ys.forEach(o => { o.options.y += d; }); }
        }
      } }
    if (hasCall) callout(s, sl.callouts.join(" "));
    footer(s, sl.source || "");
    let notes = sl.notes.join("\n");
    if (!notes) { const pts = items.map(c => c.title || c.desc).filter(Boolean); notes = pts.length ? TX.points + pts.join(TX.sep) + TX.end : (sl.paras.join(" ") || ""); }
    report.push(`第 ${page} 页　${title}　→ ${LAYOUT_NAMES[L] || L}${sl.layout ? "（指定）" : "（自动）"}`);
    if (L === "quiz") { const ans = items.map((c, i) => { const raw = (c.title ? c.title + "：" : "") + c.desc; const a = raw.split(/\s*(?:→|->|答案?[:：]|Answer[:：]|A[:：])\s*/i)[1]; return a ? `${(it.offset || 0) + i + 1}. ${a}` : null; }).filter(Boolean); if (ans.length) notes = (notes ? notes + "\n" : "") + TX.answers + ans.join(TX.sep); }
    if (it.cont > 0) notes = "（接上一页）" + notes;
    if (notes) s.addNotes(notes);
    const usesImages = ["image", "imageL", "gallery", "imagecards", "bigimage", "stats", "vsteps", "table"].includes(L);
    if (sl.images.length && !usesImages && it.cont === 0 && !it.imagesFollow && it.only !== "items") warnAt(`「${sl.title}」这一页的图片没排进去（${LAYOUT_NAMES[L] || L}版式不放图），可以把图片单独放一页，或者去掉版式标记让程序自己选`);
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  await pres.writeFile({ fileName: outFile });
  await applyTheme(outFile, THEME);
  await postprocess(outFile, FONT, altMap, pptSections, EN ? { COVER: "Cover", CONTENT: "Content", SECTION: "Section", CLOSING: "Closing", DEFAULT: "Blank" } : { COVER: "封面", CONTENT: "内容页", SECTION: "章节页", CLOSING: "结尾页", DEFAULT: "空白" });
  // 内容自检：把生成的每一页文字读回来，和大纲对一遍
  try {
    const JSZip = require(require.resolve("jszip", { paths: [require.resolve("pptxgenjs")] }));
    const zip = await JSZip.loadAsync(fs.readFileSync(outFile));
    const unesc = (x) => x.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    const squash = (x) => unesc(String(x)).replace(/[\s　：:]/g, "");   // 只比文字：空格、冒号的差别不算（提醒条会把“标签：”排成“标签　”）
    for (const e of expect) {
      const f = zip.file(`ppt/slides/slide${e.page}.xml`); if (!f) continue;
      const have = squash((await f.async("string")).match(/<a:t>[^<]*<\/a:t>/g)?.map(t => t.slice(5, -6)).join("") || "");
      const lost = e.texts.filter(x => !have.includes(squash(x)));
      if (lost.length) doc.warnings.push(`第 ${e.page} 页「${e.title}」有 ${lost.length} 处内容没排进去：${lost.slice(0, 2).map(x => "「" + String(x).slice(0, 16) + (String(x).length > 16 ? "…" : "") + "」").join("、")}${lost.length > 2 ? " 等" : ""}`);
    }
  } catch (err) { doc.warnings.push("内容自检没做成：" + err.message); }
  Object.keys(altMapPending).forEach(k => { if (!altMap[k]) altMap[k] = "产品图"; });
  Object.keys(tamedNames).forEach(k => { if (!altMap[k]) altMap[k] = altMap[tamedNames[k]] || ""; });
  const picDir = path.join(baseDir, "图片"); const unused = fs.existsSync(picDir) ? fs.readdirSync(picDir).filter(f => /\.(png|jpe?g)$/i.test(f) && !/^不用/.test(f) && !used.has(path.resolve(path.join(picDir, f)))) : [];
  return { pages: TOTAL, warnings: doc.warnings, report, unused, info: doc.info || [], pptSections };
}
module.exports = { build, planDeck, chooseLayout };
