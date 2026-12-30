/**
 * 成品文本清洗——单一真源（同一逻辑只留一处）。
 *
 * 剥离模型的「内部思考过程」：被 <think>…</think> / <thinking>…</thinking> 包裹的内容绝不发给真人。
 * 与前端 utils/markdown.ts 的 stripThink 同一套口径——前端管网页渲染边界、这里管后端一切「把 AI 文字
 * 呈现给真人」的成品出口（外部通道 微信/钉钉/飞书/QQ/官方网关、接口服务答复、群聊回复、摘要、知识库正文、
 * 定时任务输出）。推理模型（DeepSeek-R1 / QwQ / GLM 等）常把思考内联写进正文文本，这些是普通文本 token，
 * 通道会原样发出去——故凡是把 AI 文字交付给真人处，都得在成品全文上统一剥。
 *
 *   ① 成对闭合的思考块整段去掉（可多段、跨行、大小写不敏感）；
 *   ② 极少见的「开标签到结尾未闭合」整段去掉；
 *   ③ 清掉孤立闭标签；
 *   ④ 收掉剥离后残留的多余空行与开头空白。
 *
 * 在「累积完成的成品全文」上调用（不要逐 delta 调）——跨多个 delta 的思考块这样才能完整匹配。
 */
export function stripThink(text: string): string {
  if (!text) return text;
  return text
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '') // ① 成对闭合块
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/i, '') // ② 未闭合：开标签到结尾
    .replace(/<\/think(?:ing)?>/gi, '') // ③ 孤立闭标签
    .replace(/\n{3,}/g, '\n\n') // ④ 收掉多余空行
    .replace(/^\s+/, '');
}

/** ★过程可见（2026-08-27）：把正文里全部 <think>/<thinking> 块的**内容**取出来（闭合块逐个取；未闭合的取到结尾）。
 * 与 stripThink 同源两段口径（成对优先/未闭合兜底）——剥掉的恰恰在这里留档，外部通道「深度思考」面板由此而来。
 * 在 stripThink **之前**对原始全文调用。永远返回 string（没有思考块＝空串）。
 */
export function extractThink(text: string): string {
  if (!text) return '';
  const out: string[] = [];
  const re = /<think(?:ing)?\b[^>]*>([\s\S]*?)<\/think(?:ing)?>/gi; // 成对块：逐个全收（多块不丢）
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  if (out.length === 0) {
    const open = /<think(?:ing)?\b[^>]*>([\s\S]*)$/i.exec(text); // 未闭合兜底（流被掐断时）
    if (open) out.push(open[1]);
  }
  return out.join('\n\n').trim();
}
