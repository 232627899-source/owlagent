// 通用培训课件生成程序（命令行）
// 用法：node generate.js 课件文件夹      （文件夹里放“课件.md”大纲和图片，或者一个“资料”文件夹）
//       node generate.js 某个大纲.md
//       加上 --pdf：电脑上装了 LibreOffice 的，顺便导出一份 PDF
//       加上 --ai：让 AI 先把“资料”文件夹里的资料整理成大纲（在 AI设置.txt 里设好平台和密钥，哪家 AI 都行）
//       加上 --prompt：不调用 AI，只生成“发给AI的提示词.txt”，复制给任何 AI 的网页或 App
//       拖进一个装着好几个课件文件夹的文件夹：一份一份全部生成（批量）
//       拖进一份旧的 .pptx：按原来的页面顺序换成新样式（不用 AI），在旁边生成“××（新样式）”文件夹
// 不习惯命令行的，用“打开网页界面”：node app.js
const { run } = require("./lib/pipeline.js");
(async () => {
  const args = process.argv.slice(2); const arg = args.find(a => !a.startsWith("--"));
  if (!arg) { console.log("用法：node generate.js 课件文件夹\n（文件夹里放一个“课件.md”大纲，或者一个“资料”文件夹；不想用命令行，运行 node app.js 打开网页界面）"); process.exit(1); }
  const opts = { pdf: args.includes("--pdf"), ai: args.includes("--ai"), prompt: args.includes("--prompt"), renew: args.includes("--renew") || args.includes("--翻新"), log: console.log };
  // 批量：拖进来的文件夹里没有大纲和资料，但下面有好几个课件文件夹，就一个一个生成
  const fs = require("fs"), path = require("path");
  const isCourse = (d) => fs.readdirSync(d).some(f => /^课件.*\.(md|txt|docx)$/i.test(f) || f === "资料");
  if (fs.existsSync(arg) && fs.statSync(arg).isDirectory() && !isCourse(arg)) {
    const subs = fs.readdirSync(arg).map(f => path.join(arg, f)).filter(d => fs.statSync(d).isDirectory() && isCourse(d));
    if (subs.length) {
      console.log(`批量生成：找到 ${subs.length} 份课件\n`); const done = [], failed = [];
      for (const d of subs) { console.log(`—— ${path.basename(d)} ——`); try { const r = await run(d, opts); done.push(`${path.basename(d)}：${r.kind === "prompt" ? "已生成提示词" : (r.pages + " 页")}`); } catch (e) { failed.push(`${path.basename(d)}：${e.message}`); console.log("出错了：" + e.message); } console.log(""); }
      console.log(`批量生成完成：成功 ${done.length} 份${failed.length ? "，出错 " + failed.length + " 份" : ""}`); done.forEach(x => console.log("  ✓ " + x)); failed.forEach(x => console.log("  ✕ " + x));
      return;
    }
  }
  await run(arg, opts);
})().catch(e => { console.error("出错了：" + e.message); process.exit(1); });
