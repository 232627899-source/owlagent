// 生成 PPT 之后的收尾处理（每个课件脚本最后都会调用）：
//   1. 把主题里的中文字体也设成思源黑体 Light（否则标题等占位文字在 PowerPoint 里会退回“等线”）；
//   2. 把图片“替代文字”里的本机文件路径换成大纲里写的图片说明，装饰图标留空；
//   3. 每一页加“淡入淡出”的翻页效果；
//   4. 内容相同的图片只存一份，PPT 文件更小；
//   5. 按部分分成 PowerPoint 的“节”。
const fs = require("fs");

function loadJSZip() {
  // jszip 随 pptxgenjs 一起安装，从 pptxgenjs 旁边加载
  return require(require.resolve("jszip", { paths: [require.resolve("pptxgenjs")] }));
}

async function postprocess(file, font = "思源黑体 Light", ALT = {}, sections = null, layoutNames = null) {
  const JSZip = loadJSZip();
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const themePath = "ppt/theme/theme1.xml";
  let theme = await zip.file(themePath).async("string");
  theme = theme
    .replace(/<a:ea typeface="[^"]*"\/>/g, `<a:ea typeface="${font}"/>`)
    .replace(/<a:font script="Hans" typeface="[^"]*"\/>/g, `<a:font script="Hans" typeface="${font}"/>`);
  zip.file(themePath, theme);
  for (const name of Object.keys(zip.files)) {
    if (!/^ppt\/(slides\/slide|slideLayouts\/|slideMasters\/)[^/]*\.xml$/.test(name)) continue;
    let x = await zip.file(name).async("string");
    x = x.replace(/descr="([^"]*)"/g, (m, v) => {
      const base = v.split(/[\\/]/).pop();
      return /\.(png|jpe?g)$/i.test(base) ? `descr="${ALT[base] || ""}"` : m;
    });
    // 空的占位框（版式里有、这一页没用上的）从页面上去掉：版式里还留着，新建幻灯片时照样有；生成的页面在编辑时不会冒出一堆空框
    if (name.startsWith("ppt/slides/slide")) x = x.replace(/<p:sp>(?:(?!<\/p:sp>)[\s\S])*?<p:ph[\s\S]*?<\/p:sp>/g, (sp) => /<a:t>[^<]+<\/a:t>/.test(sp) ? sp : "");
    if (name.startsWith("ppt/slides/slide") && !x.includes("<p:transition")) {
      x = x.replace("</p:clrMapOvr></p:sld>", '</p:clrMapOvr><p:transition spd="med"><p:fade/></p:transition></p:sld>');
    }
    zip.file(name, x);
  }
  // 版式改成中文名字：PowerPoint 里“新建幻灯片”时看到的是“封面、内容页、章节页、结尾页”
  if (layoutNames) for (const name of Object.keys(zip.files).filter(n => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(n))) {
    const x = await zip.file(name).async("string"); const y = x.replace(/<p:cSld name="([^"]+)"/, (m, v) => layoutNames[v] ? `<p:cSld name="${layoutNames[v]}"` : m);
    if (y !== x) zip.file(name, y);
  }
  // PowerPoint 的“节”：开场、每个部分、结尾各是一节，在缩略图栏里可以折叠、整节移动，长课件好找好改
  if (sections && sections.length > 1) {
    let pres = await zip.file("ppt/presentation.xml").async("string");
    const ids = [...pres.matchAll(/<p:sldId id="(\d+)"/g)].map(m => m[1]);
    const guid = (i) => "{" + ["5EC71000", "0000", "4000", "8000", String(i).padStart(12, "0")].join("-") + "}";
    const esc = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    const lst = sections.map((sec, i) => `<p14:section name="${esc(sec.name)}" id="${guid(i + 1)}"><p14:sldIdLst>${sec.pages.map(n => ids[n - 1] ? `<p14:sldId id="${ids[n - 1]}"/>` : "").join("")}</p14:sldIdLst></p14:section>`).join("");
    const ext = `<p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">${lst}</p14:sectionLst></p:ext>`;
    if (!pres.includes("p14:sectionLst")) {
      pres = pres.includes("<p:extLst>") ? pres.replace("<p:extLst>", "<p:extLst>" + ext) : pres.replace("</p:presentation>", `<p:extLst>${ext}</p:extLst></p:presentation>`);
      zip.file("ppt/presentation.xml", pres);
    }
  }
  // 同一张图在好几页用到时（产品图、图标），PPT 里只存一份：内容相同的图片合并，其余引用都指向第一份
  const crypto = require("crypto"); const keep = {}, dupOf = {};
  for (const name of Object.keys(zip.files).filter(n => /^ppt\/media\/[^/]+$/.test(n) && !zip.files[n].dir).sort()) {
    const h = crypto.createHash("md5").update(await zip.file(name).async("nodebuffer")).digest("hex") + name.slice(name.lastIndexOf("."));
    if (keep[h]) dupOf[name.split("/").pop()] = keep[h].split("/").pop(); else keep[h] = name;
  }
  if (Object.keys(dupOf).length) {
    for (const name of Object.keys(zip.files).filter(n => /\.rels$/.test(n))) {
      let x = await zip.file(name).async("string"), changed = false;
      x = x.replace(/Target="\.\.\/media\/([^"]+)"/g, (m, f) => dupOf[f] ? (changed = true, `Target="../media/${dupOf[f]}"`) : m);
      if (changed) zip.file(name, x);
    }
    for (const f of Object.keys(dupOf)) zip.remove("ppt/media/" + f);
  }
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

module.exports = { postprocess };
