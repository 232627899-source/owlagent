// 生成流程（命令行和网页界面共用）：有大纲就排版；没有大纲、有资料就先请 AI 整理（没设置 AI 就生成提示词）
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { parse } = require("./parse.js");
const { build } = require("./render.js");
const PROGRAM_DIR = path.join(__dirname, "..");

function findSoffice() {
  const c = [process.env.SOFFICE, "soffice", "libreoffice", "C:\\Program Files\\LibreOffice\\program\\soffice.exe", "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe", "/Applications/LibreOffice.app/Contents/MacOS/soffice"].filter(Boolean);
  for (const x of c) { const r = spawnSync(x, ["--version"], { encoding: "utf8" }); if (r.status === 0) return x; }
  return null;
}

async function run(arg, opts = {}) {
  const log = opts.log || console.log;
  if (!arg || !fs.existsSync(arg)) throw new Error(`找不到：${arg}`);
  const result = { kind: "pptx", warnings: [], unused: [], report: [] };
  // 旧 PPT 换新样式：直接给一份 .pptx，或者课件文件夹里只放了一份旧 PPT 又要求“翻新”
  const oldPpt = /\.pptx$/i.test(arg) && fs.statSync(arg).isFile() ? arg
    : (opts.renew && fs.statSync(arg).isDirectory() ? (() => { const d = fs.existsSync(path.join(arg, "资料")) ? path.join(arg, "资料") : arg; const f = fs.readdirSync(d).filter(x => /\.pptx$/i.test(x) && !x.startsWith("~$")); return f.length ? path.join(d, f[0]) : null; })() : null);
  if (oldPpt) {
    const { pptxToOutline } = require("./pptx2md.js");
    const course = fs.statSync(arg).isDirectory() ? arg : path.join(path.dirname(arg), path.basename(arg, ".pptx") + "（新样式）");
    fs.mkdirSync(course, { recursive: true });
    let md = await pptxToOutline(oldPpt, course, log);
    const st = require("./ai.js").readKV(path.join(course, "设置.txt")); if (Object.keys(st).length) md = require("./ai.js").mergeSettings(md, st);
    fs.writeFileSync(path.join(course, "课件.md"), md, "utf8"); log(`转好的大纲：${path.join(course, "课件.md")}（可以改，改完再生成一次）`);
    arg = course; opts = Object.assign({}, opts, { renew: false, ai: false, prompt: false });
  }
  let file = arg;
  if (fs.statSync(arg).isDirectory()) {
    const hasOutline = fs.readdirSync(arg).some(f => /^课件.*\.(md|txt|docx)$/i.test(f) && !f.includes("（由Word转换）") && !f.includes("AI 草稿"));
    const ai = require("./ai.js"); const promptTpl = path.join(PROGRAM_DIR, "大纲提示词.txt");
    const writePrompt = async () => {
      const r = await ai.writePromptFile(arg, promptTpl, log);
      log(`已生成：${r.out}（${r.chars} 个字）${r.cut ? "，资料很长，每一章都只留了标题和开头部分" : ""}`);
      log("把这个文件里的内容全部复制，发给任意一个 AI（豆包、Kimi、DeepSeek、通义、文心一言、ChatGPT、Claude……）；");
      log("把它的回复存成“课件.md”放进这个文件夹，再生成一次就是 PPT。资料很长时，有的网页会提示超长，可以删减一些资料。");
      return Object.assign(result, { kind: "prompt", promptFile: r.out });
    };
    if (opts.prompt) return writePrompt();
    if (opts.ai || (!hasOutline && fs.existsSync(path.join(arg, "资料")))) {
      const md = await ai.draftOutline(arg, PROGRAM_DIR, promptTpl, log);
      if (md === null) { log("没有设置 AI 接口，改为生成提示词。（想全自动，就设置好 AI 平台和密钥，见 README。）"); return writePrompt(); }
      const target = path.join(arg, hasOutline ? "课件（AI 草稿）.md" : "课件.md");
      fs.writeFileSync(target, md, "utf8");
      log(`AI 整理好的大纲：${target}`);
      file = target; result.outlineFile = target;
    }
  }
  if (file === arg && fs.statSync(arg).isDirectory()) {
    const mds = fs.readdirSync(arg).filter(f => /\.(md|txt|docx)$/i.test(f) && !/^readme/i.test(f) && !f.startsWith("~$") && !f.includes("（由Word转换）") && !/^(设置|AI设置|发给AI的提示词|图片清单)/.test(f));
    if (!mds.length) throw new Error(`文件夹里没有大纲（课件.md、.txt 或 Word 的 .docx），也没有“资料”文件夹：${arg}`);
    file = path.join(arg, mds.find(f => f.startsWith("课件") && !/\.docx$/i.test(f)) || mds.find(f => f.startsWith("课件")) || mds[0]);
  }
  if (/\.docx$/i.test(file)) {   // Word 大纲：先转成文本大纲，存一份在旁边，方便检查
    const { docxToMarkdown } = require("./docx2md.js");
    const md = await docxToMarkdown(file); const mdFile = file.replace(/\.docx$/i, "（由Word转换）.md");
    fs.writeFileSync(mdFile, md, "utf8"); log(`已把 Word 大纲转成：${mdFile}`); file = mdFile;
  }
  result.outlineFile = result.outlineFile || file;
  const base = path.dirname(path.resolve(file));
  const doc = parse(file);
  if (!doc.title) throw new Error("大纲里没有标题：在开头的设置区写“标题: ……”，或者第一行写“# 课件标题”");
  const name = (doc.meta["文件名"] || doc.title).replace(/[\\/:*?"<>|]/g, "_");
  let out = path.join(base, "输出", name + ".pptx");
  // 上一次生成的 PPT 还开着（Windows 会锁住文件）：换个名字存，不报错
  if (fs.existsSync(out)) { try { fs.closeSync(fs.openSync(out, "r+")); } catch (e) { if (/EBUSY|EPERM|EACCES/.test(e.code || e.message)) { const t = new Date(); out = path.join(base, "输出", `${name}（${String(t.getHours()).padStart(2, "0")}${String(t.getMinutes()).padStart(2, "0")}${String(t.getSeconds()).padStart(2, "0")}）.pptx`); log("上一次生成的 PPT 还开着，这次另存为：" + path.basename(out)); } } }
  const r = await build(doc, base, out);
  log(`已生成：${out}（${r.pages} 页）`);
  // 提醒按页码排好：没有页码的（整份课件的事）放前面，其余从第 1 页往后
  const pageOf = (w) => { const m = w.match(/^第 (\d+) 页/); return m ? Number(m[1]) : 0; };
  const warns = [...new Set(r.warnings)].map((w, i) => ({ w, i })).sort((a, b) => pageOf(a.w) - pageOf(b.w) || a.i - b.i).map(x => x.w);
  if (warns.length) { log("请检查这几处："); warns.forEach(w => log("  - " + w)); }
  if (r.unused.length) log(`“图片”文件夹里有 ${r.unused.length} 张图没用上，见检查报告；想用的话，在大纲里加一行 ![说明](图片/文件名)。`);
  (r.info || []).forEach(x => log(x));
  const rep = [`课件：${doc.title}`, `文件：${path.basename(out)}`, `页数：${r.pages}`, `生成时间：${new Date().toLocaleString("zh-CN")}`, ...(r.info || []), "",
    "需要检查的地方：", ...(warns.length ? warns.map(w => "  - " + w) : ["  （没有）"]), "",
    "图片文件夹里没用上的图片：", ...(r.unused.length ? r.unused.map(f => "  - 图片/" + f) : ["  （都用上了）"]), "", "每一页用的版式：", ...r.report.map(x => "  " + x)];
  const reportFile = path.join(base, "输出", "检查报告.txt");
  fs.writeFileSync(reportFile, "\uFEFF" + rep.join("\r\n"), "utf8");
  log(`检查报告：${reportFile}`);
  Object.assign(result, { out, pages: r.pages, warnings: warns, unused: r.unused, report: r.report, reportFile, title: doc.title });
  if (opts.pdf) {
    const so = findSoffice();
    if (!so) log("没找到 LibreOffice，跳过导出 PDF。可以在 PowerPoint 里“另存为 PDF”。");
    else { const r2 = spawnSync(so, ["--headless", "--convert-to", "pdf", "--outdir", path.dirname(out), out], { encoding: "utf8" }); if (r2.status === 0) { result.pdf = out.replace(/\.pptx$/, ".pdf"); log(`PDF：${result.pdf}`); } else log("导出 PDF 失败：" + (r2.stderr || "").slice(0, 200)); }
  }
  return result;
}
module.exports = { run, PROGRAM_DIR };
