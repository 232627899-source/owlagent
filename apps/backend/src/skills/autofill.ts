import { SKILL_CAPABILITIES } from './package.js';

/**
 * 把模型可能回成「数组 或 字符串」的多值字段统一成一段文本（一键补齐解析用）：
 * 数组 → 逐条 trim、丢空、按 joiner 连接；字符串 → 原样 trim；其它（数字/对象/null）→ 空串（不瞎转、不编造）。
 */
export function coerceText(v: unknown, joiner: string): string {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean).join(joiner);
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * 「一键补齐」每个可补字段的中文名 + 给模型的产出要求（只读常量；prompt 构建与门禁共用一处，绝不各写一份）。
 * 键＝技能字段英文名（与返回 JSON 的键一致），值＝{ label 给用户看的人话名, ask 让模型怎么产 }。
 */
const AUTOFILL_FIELD_SPEC: Readonly<Record<string, { label: string; ask: string }>> = {
  triggers: { label: '触发词', ask: '6~12 个「用户这么说就该想到这个技能」的短关键词，用半角逗号分隔成一个字符串。' },
  examples: { label: '示例问法', ask: '3~6 条「用户大概会怎么开口问」的整句口语，每行一句、用换行连成一个字符串。' },
  capabilities: { label: '可调用系统能力', ask: '从下面给的白名单里挑这个技能确实用得上的能力（一个都用不上就给空数组 []），返回 tag 字符串数组。' },
  steps: { label: '多步编排', ask: '把这个技能该按顺序做的事拆成 3~6 步，每步一句祈使短句（如「先联网搜集资料」），返回字符串数组。' },
  knowledge: { label: '技能专属知识库', ask: '这个技能该参考的要点／规则／行业常识／注意事项，写成几百到约两千字的干货（要具体、能直接用，别写客套话），返回一个字符串。' },
  templates: { label: '产出模板', ask: '这个技能产出该长什么样——给一份「填空成型」的套版／骨架（列出固定栏目与结构），返回一个字符串。' },
};

/**
 * 拼「一键补齐」喂给对话大模型的提示词（纯函数、可门禁）：把已填内容当上下文（保持风格一致、不矛盾），
 * 只让模型补 wantedKeys 里「还空着」的字段，并严格要求输出只含这些键的 JSON 对象。
 * 长字段（知识库／模板）已填时只给开头预览喂回去（防把十万字塞进提示词撑爆上下文）。
 */
export function buildAutofillPrompt(args: {
  name: string;
  category: string;
  description: string;
  prompt: string;
  cur: { triggers: string; examples: string; knowledge: string; templates: string; capabilities: string[]; steps: string[] };
  wantedKeys: string[];
}): string {
  const { name, category, description, prompt, cur, wantedKeys } = args;
  const lines: string[] = [];
  lines.push('你在帮我补全一个「技能」的设置。这个技能用在一个 AI 办公助手平台上：当它被想到或被点选时，它各层的内容会拼进给 AI 的上下文，引导 AI 把这一类活干得更专业。');
  lines.push('');
  lines.push('【这个技能已经填好的内容】');
  lines.push(`技能名称：${name}`);
  if (category) lines.push(`分类：${category}`);
  if (description) lines.push(`一句话说明：${description}`);
  lines.push(`指令内容：${prompt}`);
  if (cur.triggers) lines.push(`（已填·供你保持一致）触发词：${cur.triggers}`);
  if (cur.examples) lines.push(`（已填·供你保持一致）示例问法：${cur.examples}`);
  if (cur.capabilities.length) lines.push(`（已填·供你保持一致）可调用系统能力：${cur.capabilities.join(', ')}`);
  if (cur.steps.length) lines.push(`（已填·供你保持一致）多步编排：${cur.steps.join(' / ')}`);
  if (cur.knowledge) lines.push(`（已填·开头预览）技能专属知识库：${cur.knowledge.slice(0, 500)}`);
  if (cur.templates) lines.push(`（已填·开头预览）产出模板：${cur.templates.slice(0, 500)}`);
  lines.push('');
  lines.push('【请你补全下面这些"还空着"的项】（只补这些；已经填好的别动、别重复输出）：');
  for (const k of wantedKeys) {
    const spec = AUTOFILL_FIELD_SPEC[k];
    if (spec) lines.push(`- ${k}（${spec.label}）：${spec.ask}`);
  }
  if (wantedKeys.includes('capabilities')) {
    lines.push('');
    lines.push('可调用系统能力·白名单（capabilities 只能从这些 tag 里挑，别的一律不要、不要编造新 tag）：');
    for (const c of SKILL_CAPABILITIES) lines.push(`  ${c.tag} = ${c.label}`);
  }
  lines.push('');
  lines.push(`【输出格式·务必严格遵守】只输出一个 JSON 对象，键用上面括号前的英文名（${wantedKeys.join(' / ')}），只包含"还空着"的这些键、不多不少；不要输出任何解释文字，不要用 \`\`\` 代码围栏。`);
  lines.push('所有内容都要贴合这个技能的主题、具体可用、符合中文办公场景；绝不编造不存在的事实、数字或法规条文。');
  return lines.join('\n');
}
