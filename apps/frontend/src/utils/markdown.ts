import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it'; // v15：默认导出是构造值，实例类型走具名 type 导出

/** 统一的 MarkdownIt 配置（08 篇性能：渲染器全局单例，绝不每条消息新建实例）。 */
function createMd(): MarkdownItInstance {
  return new MarkdownIt({
    html: false, // 不允许原始 HTML，防注入
    linkify: true,
    breaks: true,
  });
}

// —— 展示用渲染器：给代码块加“语言标签 + 复制按钮”的头部，方便用户一键复制整段代码/命令。——
const mdDisplay = createMd();
// —— 复制 / 纯文本用渲染器：保持干净的 <pre><code>，绝不把界面装饰（复制按钮、语言标签）算进用户复制的内容。——
const mdPlain = createMd();

// 宽表只在自己的容器里横向滚动，保留原生表格的自动列宽和表头对齐。
mdDisplay.renderer.rules.table_open = () => '<div class="table-scroll"><table>\n';
mdDisplay.renderer.rules.table_close = () => '</table></div>\n';

// 代码块的复制按钮由前端事件委托处理，读取同一块内的 <pre> 纯文本。
const defaultFence = mdDisplay.renderer.rules.fence!.bind(mdDisplay.renderer.rules);
mdDisplay.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const inner = defaultFence(tokens, idx, options, env, self); // 复用默认实现生成 <pre><code>…</code></pre>
  const info = tokens[idx].info ? mdDisplay.utils.unescapeAll(tokens[idx].info).trim() : '';
  const lang = info.split(/\s+/g)[0] || '';
  const label = mdDisplay.utils.escapeHtml(lang || 'code');
  return (
    `<div class="code-block"><div class="code-head">` +
    `<span class="code-lang">${label}</span>` +
    `<button class="code-copy" type="button" aria-label="复制代码">复制</button>` +
    `</div>${inner}</div>`
  );
};

// 消息里的链接一律“新标签页打开”：AI 回复/聊天里点一个外链时，绝不能把当前对话页整页冲掉、
// 丢了用户正在进行的对话——这在桌面式 App 里尤其要命。同时加 rel="noopener noreferrer"
// 防“反向标签劫持”(新页通过 window.opener 篡改原页)并避免泄露来源。站内锚点(#xxx)保持原地跳转、不强开新窗。
mdDisplay.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const token = tokens[idx];
  const href = String(token.attrGet('href') ?? ''); // v15 的 attrGet 可能回数字型属性值，统一按字符串判
  if (!href.startsWith('#')) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return self.renderToken(tokens, idx, options);
};

// GFM 任务清单：把列表项开头的 [ ] / [x] 渲染成真实复选框——AI 给「步骤/清单/待办」时很常见，
// 默认会显示成扎眼的字面量「[ ] xxx」。只用于展示渲染器；复制/纯文本仍保留 [ ]/[x] 原样（便于回拷与 Markdown 往返）。
mdDisplay.core.ruler.after('inline', 'task-lists', (state) => {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i];
    if (inline.type !== 'inline' || !inline.children) continue;
    if (tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
    const first = inline.children[0];
    if (!first || first.type !== 'text') continue;
    const m = /^\[([ xX])\]\s+/.exec(first.content);
    if (!m) continue;
    first.content = first.content.slice(m[0].length); // 去掉 [ ]/[x] 标记文字
    const box = new state.Token('html_inline', '', 0);
    box.content = `<input class="task-cb" type="checkbox" disabled${m[1].toLowerCase() === 'x' ? ' checked' : ''}> `;
    inline.children.unshift(box);
    tokens[i - 2].attrJoin('class', 'task-item'); // 给 <li> 加类，去掉默认圆点、对齐复选框
  }
});

/**
 * 剥离模型的「内部思考过程」——被 <think>…</think> / <thinking>…</thinking> 包裹的内容绝不展示给用户。
 * 在**渲染边界**做（而非累积时），既不破坏原始 content（重试/持久化照旧），又能稳妥处理流式增量。
 *
 * 流式（delta 边到边渲染）下，一个开标签会被拆成多段 delta 陆续到达：`<` → `<t` → `<th` → … →
 * `<think` → `<think>` → `<think>正在思考…`。若只认「已带 `>` 的完整开标签」，那么在 `>` 落地之前，
 * 半个标签 `<th` / `<think`（甚至带半截属性 `<think data-…`）会**以原始文本闪现**给用户——正是要消除的体验问题。
 * 故按「从最完整到最残缺」依次兜净：
 *   ① 成对闭合的思考块整段去掉（可多段、跨行、大小写不敏感）；
 *   ② 开标签已带 `>`、闭标签还没到 → 从开标签到结尾整段先隐藏；
 *   ③ 开标签正在到达（`<think` 或 `<think 属性…`，`>` 还没到）→ 同样从这里到结尾先隐藏；
 *   ④ 更早的「半个开标签前缀」（`<t` / `<th` / `<thi` / `<thin` / `<think` / `<thinki…`，结尾处、其后再无字符）→ 隐藏，
 *      绝不闪现；正则锚定到结尾且只认「think 前缀」，故不会误伤正文里的 `<table`、孤立的 `<` 等普通文本；
 *   ⑤ 清掉极少见的孤立闭标签；⑥ 收掉剥离后残留的多余空行与开头空白。
 */
export function stripThink(text: string): string {
  if (!text) return text;
  return text
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '') // ① 成对闭合块
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/i, '') // ② 开标签(已含 >)到结尾，未闭合
    .replace(/<think(?:ing)?\b[^>]*$/i, '') // ③ 流式：开标签正在到达（<think / <think 属性…，> 还没到）
    .replace(/<t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?$/i, '') // ④ 流式：结尾处半个开标签前缀（<t…<thinking）
    .replace(/<\/think(?:ing)?>/gi, '') // ⑤ 孤立闭标签
    .replace(/\n{3,}/g, '\n\n') // ⑥ 收掉剥离留下的多余空行
    .replace(/^\s+/, '');
}

/** 展示用：渲染给界面看（代码块带“语言标签 + 复制”头部）。先剥离 <think> 思考过程再渲染。 */
export function renderMarkdown(text: string): string {
  return mdDisplay.render(dedupeRepeatedBlocks(stripHarnessTags(stripThink(text))));
}

/**
 * 相邻重复段去重（用户 2026-08-17 真机：上下文将满时平台信令让模型「复制上一条回复作为最终回复」，
 * 模型照做后同一大段文字在回复里原样出现两遍）。规则刻意保守，绝不误伤正常内容：
 *   · 只处理「 fenced code 之外」的段落（代码块里重复行是合法代码，一字不动）；
 *   · 只收**整段逐字相同**且够长（≥30 字）的相邻重复（短句如「好的」「收到」重复是正常口语，不动）；
 *   · 只收**紧邻**重复（隔了别的段落的重复可能是刻意呼应，不动）。
 */
export function dedupeRepeatedBlocks(text: string): string {
  if (!text) return text;
  // 按代码栅栏切分：偶数段是普通文本（处理），奇数段是代码块（原样保留）
  const parts = text.split(/(```[\s\S]*?(?:```|$))/);
  for (let i = 0; i < parts.length; i += 2) {
    const paras = parts[i].split(/\n{2,}/);
    const out: string[] = [];
    for (const para of paras) {
      const norm = para.trim();
      const prev = out.length ? out[out.length - 1].trim() : '';
      if (norm.length >= 30 && norm === prev) continue; // 整段逐字重复的紧邻段：收掉
      out.push(para);
    }
    parts[i] = out.join('\n\n');
  }
  return parts.join('');
}

/**
 * 剥离服务商 harness 标签（用户 2026-08-17 真机：GLM Coding Plan 通道在上下文将满时会往模型上下文里
 * 注入 `<system_warning>本轮对话已达到上下文上限…</system_warning>` 这类给「编程代理客户端」看的控制标记，
 * 模型照它说的「复制上一条回复」时把标签原文也抄进了回答——界面正文里赫然露出整段英文/中文标记）。
 * 这类标签是平台与 agent 客户端之间的带内信令、绝不是给用户看的内容：显示/导出/复制前一律剥掉。
 * 与 stripThink 同款的流式容错：成对闭合块 / 开标签到结尾未闭合 / 结尾处正在到达的半个标签前缀，都吃掉。
 */
export function stripHarnessTags(text: string): string {
  if (!text) return text;
  return text
    .replace(/<system_warning\b[^>]*>[\s\S]*?<\/system_warning\s*>/gi, '') // 成对闭合块
    .replace(/<system_warning\b[^>]*>[\s\S]*$/i, '') // 开标签到结尾（未闭合·流式中间态）
    .replace(/<system_warning\b[^>]*$/i, '') // 流式开标签可能停在任意属性中间
    .replace(/<s(?:y(?:s(?:t(?:e(?:m(?:_(?:w(?:a(?:r(?:n(?:i(?:n(?:g)?)?)?)?)?)?)?)?)?)?)?)?)?$/i, '') // 结尾处半个开标签前缀
    .replace(/<\/system_warning\s*>/gi, '') // 孤立闭标签
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[ \t]+/, '');
}

/**
 * 展示渲染的「有界 LRU 缓存」版（08 篇性能·消息列表用）。
 *
 * 为什么需要：消息列表模板里 `v-html="renderMarkdown(m.content)"` 是**方法调用、无缓存**——只要列表里
 * 任一条变了（典型＝正在流式的那条每来一个 token 就变），Vue 重渲染整张列表，就会**把每一条消息的
 * Markdown 都重新解析渲染一遍**（含一堆内容根本没变的旧消息）。长对话 + 长输出（十万字知识库/长报告）
 * 下这是 O(n²) 的明显浪费、会卡。改用本函数后：内容没变的旧消息**命中缓存、瞬时跳过重算**，只有真正
 * 变了的那条才重新渲染。纯缓存、对同一输入与 renderMarkdown 输出完全一致，零行为改变。
 *
 * 有界 LRU：流式中间态会塞进很多临时 key，故设上限（超限淘汰最久未用的），绝不无限涨内存；
 * 命中即「最近使用」(delete→重新 set 到末尾)，于是稳定的旧消息每次渲染都被刷新到末尾、永不被误淘汰，
 * 而流式那些一次性中间态自然沉到最旧、最先被挤走。
 */
const renderCache = new Map<string, string>();
const RENDER_CACHE_MAX = 300;
/**
 * 总字符上限（源文本＋渲染结果合计，2026-10-18 审查 P2-7）：只按**条数**限流会让长文流式把近 300 份全文副本留在内存里
 * （十万字的报告 300 帧 ≈ 300 份接近定稿的文本＋HTML，单标签页几十 MB）。加一条字节预算：超了从最久未用开始挤；
 * 单条本身就超预算的（超大文档）干脆不进缓存——渲染照常，只是不占缓存位。
 */
const RENDER_CACHE_CHARS = 8 * 1024 * 1024;
let cacheChars = 0;
/** 只给测试看：缓存当前条数与占用字符。 */
export function __renderCacheStats(): { size: number; chars: number } {
  return { size: renderCache.size, chars: cacheChars };
}
export function renderMarkdownCached(text: string): string {
  if (!text) return '';
  const hit = renderCache.get(text);
  if (hit !== undefined) {
    renderCache.delete(text);
    renderCache.set(text, hit); // 移到末尾＝标记最近使用
    return hit;
  }
  const html = renderMarkdown(text);
  const cost = text.length + html.length;
  if (cost > RENDER_CACHE_CHARS) return html; // 单条就超预算：渲完即走，不占缓存（绝不为了缓存把内存吃光）
  renderCache.set(text, html);
  cacheChars += cost;
  while (renderCache.size > RENDER_CACHE_MAX || cacheChars > RENDER_CACHE_CHARS) {
    const oldest = renderCache.keys().next().value; // Map 迭代序＝插入序，首个即最久未用
    if (oldest === undefined) break;
    const oldHtml = renderCache.get(oldest) || '';
    renderCache.delete(oldest);
    cacheChars -= oldest.length + oldHtml.length;
    if (cacheChars < 0) cacheChars = 0;
  }
  return html;
}

/** 复制 / 取纯文本用：干净输出，不含任何界面装饰——避免“复制整条”时把按钮文字也复制进去（同样剥离思考过程与 harness 信令标签、收掉相邻重复段）。 */
export function renderMarkdownPlain(text: string): string {
  return mdPlain.render(dedupeRepeatedBlocks(stripHarnessTags(stripThink(text))));
}

/**
 * 从（可能仍在流式增量的）原始文本里把模型「内部思考」**抽出来单独展示**——与 stripThink 互补：
 * stripThink 拿到的是「给用户看的正文」，本函数拿到的是「思考过程」本身。
 * 产品改版（用户 2026-06-27）：思考过程不再一味隐藏，而是折叠进「深度思考」卡片、思考时实时滚动给用户看，
 * 别让人对着空气泡干等以为卡死。
 *
 * 返回 { think, open }：
 *   · think —— 思考内容（多段 <think> 按出现顺序拼接、段间空行分段，与引擎对同段推理多小节的分法一致；已去首尾空白）；
 *   · open  —— 思考是否「仍在进行」：开标签已到、闭标签未到（含流式里半个开标签 `<thi…` 正在到达）→ true，
 *     界面据此显示「正在深度思考…」而非「深度思考过程」。
 *
 * 与 stripThink 同档识别（成对闭合 → 未闭合开标签 → 流式半个开标签前缀），大小写 / 换行不敏感。
 */
export function extractThink(text: string): { think: string; open: boolean } {
  if (!text) return { think: '', open: false };
  let think = '';
  // ① 成对闭合的思考块（可多段、跨行）
  const closed = /<think(?:ing)?\b[^>]*>([\s\S]*?)<\/think(?:ing)?>/gi;
  let m: RegExpExecArray | null;
  let lastEnd = 0;
  while ((m = closed.exec(text)) !== null) {
    // 多段独立思考块（交错思考：想—答—又想）之间用**空行**分段，而非单个换行——
    // 引擎在「同一段」推理的多个小节之间也是用空行（\n\n）分的（见引擎各条协议通道），
    // 这里块与块之间若只用单换行，反而比块内小节挨得更紧、读起来糊在一起；用空行让各思考阶段视觉分明。
    think += (think ? '\n\n' : '') + m[1];
    lastEnd = closed.lastIndex;
  }
  // ② 闭合块之后若还有「未闭合的开标签（含 >）到结尾」→ 仍在思考，那段都算思考内容
  let open = false;
  const rest = text.slice(lastEnd);
  const opening = /<think(?:ing)?\b[^>]*>([\s\S]*)$/i.exec(rest);
  if (opening) {
    think += (think ? '\n\n' : '') + opening[1]; // 同上：与前面已闭合的思考段之间也空行分段
    open = true;
  } else if (/<t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?$/i.test(rest)) {
    // ③ 流式：结尾处半个开标签前缀（`<t…<thinking`，`>` 还没到）→ 思考即将开始（内容暂为空）
    open = true;
  }
  return { think: think.replace(/^\s+|\s+$/g, ''), open };
}

/**
 * extractThink 的「有界 LRU 缓存」版（消息列表用）：旧消息内容稳定 → 命中缓存 O(1)，
 * 只有正在流式的那条每帧重算一次。理由同 renderMarkdownCached，避免整列每帧重跑正则。
 */
const thinkInfoCache = new Map<string, { think: string; open: boolean }>();
const THINK_INFO_CACHE_MAX = 300;
export function extractThinkCached(text: string): { think: string; open: boolean } {
  if (!text) return { think: '', open: false };
  const hit = thinkInfoCache.get(text);
  if (hit !== undefined) {
    thinkInfoCache.delete(text);
    thinkInfoCache.set(text, hit);
    return hit;
  }
  const val = extractThink(text);
  thinkInfoCache.set(text, val);
  if (thinkInfoCache.size > THINK_INFO_CACHE_MAX) {
    const oldest = thinkInfoCache.keys().next().value;
    if (oldest !== undefined) thinkInfoCache.delete(oldest);
  }
  return val;
}

/**
 * 把思考内容渲染成 HTML 展示——用纯净渲染器（不带代码复制按钮等装饰），且**不剥离**（这本身就是思考内容）。
 * 同样走有界 LRU：正文阶段思考已固定 → 命中缓存，不再每帧重渲染。
 */
const thinkHtmlCache = new Map<string, string>();
const THINK_HTML_CACHE_MAX = 200;
export function renderThinkCached(text: string): string {
  if (!text) return '';
  const hit = thinkHtmlCache.get(text);
  if (hit !== undefined) {
    thinkHtmlCache.delete(text);
    thinkHtmlCache.set(text, hit);
    return hit;
  }
  const html = mdPlain.render(text);
  thinkHtmlCache.set(text, html);
  if (thinkHtmlCache.size > THINK_HTML_CACHE_MAX) {
    const oldest = thinkHtmlCache.keys().next().value;
    if (oldest !== undefined) thinkHtmlCache.delete(oldest);
  }
  return html;
}

/**
 * 把 Markdown 折成「干净的一行纯文本」——列表项 / 片段 / 预览用（铁律5c：预览是给人看的，
 * 绝不该露出 # * ` > | --- 这些机器记号）。轻量正则、纯字符串运算，可在 computed 里一次跑几十行不卡。
 * 去成对的强调记号（粗体 / 斜体 / 删除线，星号或下划线包裹的都算）；下划线只在词边界处理、护住
 * file_name 这类蛇形命名不被误删——夹在字母数字之间的下划线、以及单独的乘号星号一律不动。不负责截断——截断交调用方。
 */
export function stripMarkdownToText(text: string): string {
  return stripThink(text || '')
    .replace(/(```|~~~)[\s\S]*?\1/g, ' ') // 代码块整段（``` 与 ~~~ 两种围栏都算——markdown-it 把两者都渲染成代码块，预览/字数须一致；反向引用 \1 让各自同号闭合，绝不 ``` 撞上内部 ~~~ 误截）
    .replace(/`/g, '') // 行内代码记号（保留代码文本）
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // 图片
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接 → 文字
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '') // 标题记号
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '') // 引用记号
    .replace(/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, '') // 列表记号
    .replace(/^[ \t]{0,3}(?:[-*_=][ \t]*){3,}$/gm, ' ') // 分隔线／setext 标题下划线 ===== ------
    .replace(/^[ \t]{0,3}\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, ' ') // 表格分隔行 |:--|--:|
    .replace(/^([ \t]{0,3})\|(.*)\|[ \t]*$/gm, '$1$2') // 去表格行首尾竖线
    .replace(/[ \t]*\|[ \t]*/g, ' · ') // 表格单元格分隔 → ·
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1') // 粗体
    .replace(/\*([^*\n]+?)\*/g, '$1') // 斜体
    .replace(/~~([^~\n]+?)~~/g, '$1') // 删除线
    // 下划线强调（中文里很常见：__粗体__ / _斜体_）——去记号但**只在词边界**处理，
    // 护住蛇形命名不被吃掉下划线（user_id_field / a_b_c 里的 _ 夹在字母数字之间，绝不误删）。先双后单。
    .replace(/(^|[^A-Za-z0-9])__([^_\n]+?)__(?=[^A-Za-z0-9]|$)/g, '$1$2') // 双下划线粗体
    .replace(/(^|[^A-Za-z0-9])_([^_\n]+?)_(?=[^A-Za-z0-9]|$)/g, '$1$2') // 单下划线斜体
    .replace(/\s+/g, ' ') // 折成一行
    .trim();
}
