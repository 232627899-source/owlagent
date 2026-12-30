// 用 AI 把资料整理成课件大纲。不限哪一家：
//   1. 有接口（API）的：Claude、OpenAI、DeepSeek、通义千问、Kimi、智谱、豆包、文心，以及任何“兼容 OpenAI 接口”的服务，
//      还有装在自己电脑上的 Ollama（不用联网、不花钱、资料不出电脑）。在“AI设置.txt”里写平台、模型、密钥就行。
//   2. 没有接口的：程序把资料和要求拼成一份“发给AI的提示词.txt”，复制给任何一个 AI 的网页或 App（豆包、Kimi、DeepSeek、
//      通义、文心一言、ChatGPT、Claude……），把它的回复存成“课件.md”放回文件夹，再生成一次。
const fs = require("fs");
const path = require("path");
const { docxToMarkdown } = require("./docx2md.js");
const MAX_CHARS = 120000;

// 常用平台：接口类型、接口地址、默认模型、读密钥的环境变量。模型名以各平台控制台为准，可以在 AI设置.txt 里改
const PRESETS = {
  "claude":   { type: "anthropic", base: "https://api.anthropic.com", model: "claude-sonnet-5-5", env: "ANTHROPIC_API_KEY" },
  "openai":   { type: "openai", base: "https://api.openai.com/v1", model: "gpt-4o", env: "OPENAI_API_KEY" },
  "deepseek": { type: "openai", base: "https://api.deepseek.com/v1", model: "deepseek-chat", env: "DEEPSEEK_API_KEY" },
  "通义千问": { type: "openai", base: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", env: "DASHSCOPE_API_KEY" },
  "kimi":     { type: "openai", base: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k", env: "MOONSHOT_API_KEY" },
  "智谱":     { type: "openai", base: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4", env: "ZHIPUAI_API_KEY" },
  "豆包":     { type: "openai", base: "https://ark.cn-beijing.volces.com/api/v3", model: "", env: "ARK_API_KEY" },
  "文心":     { type: "openai", base: "https://qianfan.baidubce.com/v2", model: "ernie-4.0-8k", env: "QIANFAN_API_KEY" },
  "ollama":   { type: "openai", base: "http://localhost:11434/v1", model: "qwen2.5", env: "", noKey: true },
  "自定义":   { type: "openai", base: "", model: "", env: "AI_API_KEY" },
};
const ALIASES = { "anthropic": "claude", "chatgpt": "openai", "gpt": "openai", "深度求索": "deepseek", "千问": "通义千问", "qwen": "通义千问", "通义": "通义千问",
  "moonshot": "kimi", "月之暗面": "kimi", "glm": "智谱", "智谱清言": "智谱", "火山方舟": "豆包", "doubao": "豆包", "文心一言": "文心", "千帆": "文心",
  "本地": "ollama", "本机": "ollama", "openai兼容": "自定义", "兼容openai": "自定义" };

function readKV(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([^:：]+?)\s*[:：]\s*(.+)$/); if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

// AI 设置：程序文件夹里的 AI设置.txt → 课件文件夹里的 AI设置.txt → 环境变量（后面的盖过前面的）
function aiConfig(courseDir, programDir) {
  const kv = Object.assign({}, readKV(path.join(programDir, "AI设置.txt")), readKV(path.join(courseDir, "AI设置.txt")));
  const env = process.env;
  let name = (env.AI_PLATFORM || kv["AI平台"] || kv["平台"] || "").trim();
  if (!name) for (const [n, p] of Object.entries(PRESETS)) if (p.env && env[p.env]) { name = n; break; }   // 只设了某一家的密钥环境变量
  if (!name) return null;
  const key0 = name.toLowerCase().replace(/\s+/g, "");
  const presetName = PRESETS[key0] ? key0 : PRESETS[name] ? name : ALIASES[key0] || ALIASES[name] || "自定义";
  const p = PRESETS[presetName];
  const cfg = {
    platform: presetName === "自定义" ? name : presetName,
    type: (kv["接口类型"] || p.type).toLowerCase().includes("anthropic") ? "anthropic" : "openai",
    base: (env.AI_BASE_URL || kv["接口地址"] || p.base || "").replace(/\/$/, ""),
    model: env.AI_MODEL || kv["模型"] || p.model,
    key: env.AI_API_KEY || kv["密钥"] || (p.env ? env[p.env] : "") || "",
    maxTokens: Number(kv["最大长度"] || env.AI_MAX_TOKENS || 8192),
    noKey: !!p.noKey,
    visionModel: env.AI_VISION_MODEL || kv["看图模型"] || "",
    noVision: /^(关|否|不|no|off)/i.test(kv["看图"] || ""),
  };
  const problems = [];
  if (!cfg.base) problems.push("接口地址");
  if (!cfg.model) problems.push("模型");
  if (!cfg.key && !cfg.noKey) problems.push("密钥");
  cfg.problems = problems;
  return cfg;
}

async function readMaterials_unused(dir) {
  const parts = [];
  for (const f of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory() || f.startsWith("~$") || f.startsWith(".")) continue;
    if (/^(课件|设置|AI设置|发给AI的提示词)/.test(f)) continue;
    if (/\.(txt|md)$/i.test(f)) parts.push(`【${f}】\n` + fs.readFileSync(p, "utf8"));
    else if (/\.docx$/i.test(f)) parts.push(`【${f}】\n` + (await docxToMarkdown(p)));
  }
  let text = parts.join("\n\n");
  const cut = text.length > MAX_CHARS;
  if (cut) text = text.slice(0, MAX_CHARS);
  return { text, files: parts.length, cut };
}

async function buildPrompt(courseDir, promptFile, cfg, log = console.log) {
  const { ingest, imageListForPrompt } = require("./ingest.js");
  const st = readKV(path.join(courseDir, "设置.txt"));
  const ing = await ingest(courseDir, { ai: cfg && !cfg.problems.length ? cfg : null, noVision: cfg ? cfg.noVision : true, removeWhite: /^(开|是|on|yes)/i.test(st["去白底"] || ""), log });
  if (!ing.text.trim()) throw new Error(`没找到文字资料：把 Word、PPT、PDF 或 txt 资料放进“${path.join(courseDir, "资料")}”`);
  let prompt = fs.readFileSync(promptFile, "utf8").replace(/^\uFEFF/, "");
  prompt = prompt.replace("（在这里列出图片文件名，例如：logo.png 公司 LOGO；产品.png 主打产品图）", imageListForPrompt(ing.images));
  prompt = prompt.replace("（把资料粘贴在这里）", ing.text);
  const lang = (readKV(path.join(courseDir, "设置.txt"))["语言"] || "").trim();
  if (/^(英文|英语|english|en)$/i.test(lang)) prompt = prompt.replace("【格式规则】", "【语言】大纲里的标题、要点、讲稿、小测全部用英文写；设置区左边的名称（标题、副标题、公司……）和 {卡片} {流程} 这些版式标记保持中文不变；设置区加一行“语言: 英文”。\n\n【格式规则】");
  return { prompt, mats: { files: ing.docs, cut: ing.cut }, images: ing.images, warnings: ing.warnings };
}

function cleanReply(text) {
  let md = String(text || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fence = md.match(/```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```/);
  if (fence && fence[1].length > md.length * 0.5) md = fence[1];
  md = md.replace(/^```(?:markdown|md|text)?\s*\n/, "").replace(/\n```\s*$/, "").trim();
  const start = md.search(/^(---|#{1,3} )/m);   // 有的 AI 会在前面加一句客套话，从大纲开头截取
  if (start > 0) md = md.slice(start);
  return md.replace(/\r\n/g, "\n");
}

function mergeSettings(md, settings) {
  if (!Object.keys(settings).length) return md;
  let body = md, meta = {};
  const m = md.match(/^---\n([\s\S]*?)\n---\n?/);
  if (m) { body = md.slice(m[0].length); for (const line of m[1].split("\n")) { const k = line.match(/^\s*([^:：]+?)\s*[:：]\s*(.*)$/); if (k) meta[k[1].trim()] = k[2].trim(); } }
  Object.assign(meta, settings);
  return "---\n" + Object.entries(meta).map(([k, v]) => `${k}: ${v}`).join("\n") + "\n---\n" + body;
}

async function callAI(cfg, prompt) {
  if (cfg.type === "anthropic") {
    const res = await fetch(cfg.base + "/v1/messages", { method: "POST",
      headers: { "content-type": "application/json", "x-api-key": cfg.key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: cfg.model, max_tokens: Math.max(cfg.maxTokens, 8192), messages: [{ role: "user", content: prompt }] }) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((json.error && json.error.message) || `HTTP ${res.status}`);
    return { text: (json.content || []).filter(b => b.type === "text").map(b => b.text).join("\n"), truncated: json.stop_reason === "max_tokens" };
  }
  // 兼容 OpenAI 的接口：/chat/completions
  const send = async (lenParam) => {
    const body = { model: cfg.model, messages: [{ role: "system", content: "你是做企业培训课件的专家，严格按用户给的格式输出大纲。" }, { role: "user", content: prompt }] };
    if (lenParam) body[lenParam] = cfg.maxTokens;
    const headers = { "content-type": "application/json" }; if (cfg.key) headers.authorization = "Bearer " + cfg.key;
    const res = await fetch(cfg.base + "/chat/completions", { method: "POST", headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    return { res, json };
  };
  let { res, json } = await send("max_tokens");
  const msg = () => (json.error && (json.error.message || json.error)) || json.message || `HTTP ${res.status}`;
  if (!res.ok && /max_tokens|max_completion_tokens/i.test(String(msg()))) ({ res, json } = await send("max_completion_tokens"));   // 有的模型不认 max_tokens
  if (!res.ok && /max_completion_tokens|max_tokens|range|exceed/i.test(String(msg()))) ({ res, json } = await send(null));             // 再不行就不限长度
  if (!res.ok) throw new Error(String(msg()));
  const choice = (json.choices || [])[0] || {};
  let content = choice.message ? choice.message.content : choice.text;
  if (Array.isArray(content)) content = content.map(c => c.text || "").join("");
  return { text: content || "", truncated: choice.finish_reason === "length" };
}

// 有 AI 接口就整理大纲；返回 null 表示没有配置接口（调用方就改为生成“发给AI的提示词.txt”）
async function draftOutline(courseDir, programDir, promptFile, log = console.log) {
  const cfg = aiConfig(courseDir, programDir);
  if (!cfg) return null;
  if (cfg.problems.length) throw new Error(`AI设置里还缺：${cfg.problems.join("、")}（平台：${cfg.platform}）。见 README 的“让 AI 自动整理大纲”。`);
  const { prompt, mats, images, warnings } = await buildPrompt(courseDir, promptFile, cfg, log);
  warnings.forEach(w => log("提醒：" + w));
  if (mats.cut) log("资料很长：每一章都只留了标题和开头部分，AI 能看到所有章节；细节在讲稿里注明“待确认”的，回头对一下原资料。");
  log(`正在请 AI（${cfg.platform}，模型 ${cfg.model}）整理 ${mats.files} 份资料，通常要一两分钟……`);
  let r;
  try { r = await callAI(cfg, prompt); }
  catch (e) { throw new Error(`AI 没有整理成功：${e.message}。可以检查 AI设置.txt，或者改用“发给AI的提示词.txt”在网页上整理（加 --prompt）。`); }
  const md = cleanReply(r.text);
  if (!/^(---|#)/.test(md)) throw new Error("AI 返回的内容不像大纲。可以换一个模型再试，或者用 --prompt 生成提示词，在网页上整理。");
  if (r.truncated) log("提醒：AI 的回复被截断了，大纲后面可能没写完。可以在 AI设置.txt 里把“最大长度”调大，或者少放一些资料。");
  return finalizeOutline(md, courseDir, images);
}

// 收尾：补上图片设置（AI 没写、用户的设置.txt 也没写的才补）：LOGO、封面用第一张产品图、结尾用第一张公司照片；再合并用户的设置.txt
function finalizeOutline(md, courseDir, images) {
  if (!images) {   // 没传就从“图片清单.txt”里读
    const f = path.join(courseDir, "图片清单.txt"); const T = { "LOGO": "logo", "产品图": "product", "公司照片": "photo", "其他图片": "other" };
    images = fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(/\r?\n/).filter(l => l.startsWith("图片/")).map(l => { const c = l.split("\t"); return { file: c[0], type: T[(c[1] || "").replace(/（AI 判断）/, "")] || "other", desc: c[4] || "" }; }) : [];
  }
  const auto = {};
  const logo = images.find(x => x.type === "logo"), prod = images.find(x => x.type === "product"), photo = images.find(x => x.type === "photo");
  if (logo) auto["LOGO"] = logo.file; if (prod) { auto["封面图"] = prod.file; if (prod.desc) auto["封面图说明"] = prod.desc; }
  const photos = images.filter(x => x.type === "photo");
  if (!prod && photos.length) auto["封面照片"] = photos[0].file;   // 没有产品图：封面用公司照片做背景
  if (photos.length) auto["结尾图"] = (!prod && photos.length > 1 ? photos[1] : photos[0]).file;
  const head = (md.match(/^---\n([\s\S]*?)\n---/) || ["", ""])[1];
  const withAuto = mergeSettings(md, Object.fromEntries(Object.entries(auto).filter(([k]) => !new RegExp("^" + k + "\\s*[:：]", "m").test(head))));
  return mergeSettings(withAuto, readKV(path.join(courseDir, "设置.txt"))) + "\n";
}

// 没有接口时：把要发给 AI 的完整提示词写成一个文件
async function writePromptFile(courseDir, promptFile, log = console.log) {
  const { prompt, mats, warnings } = await buildPrompt(courseDir, promptFile, null, log);
  warnings.forEach(w => log("提醒：" + w));
  const out = path.join(courseDir, "发给AI的提示词.txt");
  fs.writeFileSync(out, "\uFEFF" + prompt, "utf8");
  return { out, chars: prompt.length, cut: mats.cut };
}

module.exports = { draftOutline, writePromptFile, aiConfig, cleanReply, mergeSettings, finalizeOutline, readKV, PRESETS };
