/**
 * 技能匹配纯函数内核（2026-08-22 从 store.ts 等价拆出·方案 7.7/4.10）：分词/触发词拆分/关键词打分/置信度分档/
 * 匹配方式归一/语义签名/向量折分/LLM 档位映射与判定解析——全部是**确定性纯函数**（零 this·零 store 状态），
 * 整块平移逐字节未动；store.ts 以 import + 原样 re-export 保持既有引用路径（门禁/调用方零改动）。
 */
import { createHash } from 'node:crypto';
import type { Skill, SkillMatchMethod } from './store.js';

// SkillConfidence 类型也随族迁来（打分档位的类型与本族函数同源）；store.ts 原样 re-export。
/**
 * 检索停用词（召回打分专用·FR2「防误触发」/ 开发文档 §五 line187-188「低置信不自动跑」）：
 * 纯虚词/口语功能词（是、不是、的、了、什么、怎么…）本身不携带「该用哪个技能」的信息，却在几乎每个技能的
 * 说明/正文里都出现，会把**无关技能**靠虚词逐项凑分凑穿——连「严格」档都误触发。
 * （用户 2026-06-28 实测：纠正英文拼写「是reducer，不是reduer」竟命中销售技能「栏目第一通电话邀约智能体」，
 *  理由是「命中关键词：是、不是」——正是这两个虚词在销售话术正文里命中 desc+body 凑到 8 分穿过严格阈值 6。）
 * 故在分词阶段统一滤掉，让相关度只由**有信息量的词**驱动。只滤功能词，**绝不滤内容词**（产品/报价/退货/邀约/话术…照常参与）；
 * 用户**显式定义的触发词**走「整条短语包含」判定（qLower.includes），不经 token，完全不受本过滤影响。
 */
export const STOPWORDS = new Set<string>([
  // —— 单字功能词（仅当其在原文里「孤立成字」时才会进 token，故只收纯虚词，绝不收可作内容的单字如 钱/税/号）——
  '的', '了', '着', '过', '地', '得', '是', '在', '有', '和', '与', '跟', '及', '或', '而', '把', '被', '让', '给',
  '对', '向', '从', '到', '于', '为', '以', '之', '其', '则', '即', '都', '也', '还', '又', '再', '就', '才',
  '很', '太', '更', '最', '不', '没', '别', '我', '你', '您', '他', '她', '它', '们', '这', '那', '哪', '个', '些',
  '啊', '吧', '吗', '呢', '呀', '哦', '嗯', '哈', '嘛', '啦', '哟', '喂', '呐', '嘞', '吖',
  // —— 功能词双字（口语高频、零信息量）——
  '是不', '不是', '就是', '还是', '但是', '可是', '只是', '而是', '也是', '总是', '真是', '是的', '是否',
  '不会', '不能', '不要', '不用', '不过', '不然', '不再', '没有', '这个', '那个', '哪个', '这样', '那样',
  '怎样', '这种', '那种', '这些', '那些', '哪些', '这里', '那里', '哪里', '什么', '怎么', '为何', '可以',
  '应该', '一下', '一样', '一直', '一定', '一般', '一个', '我们', '你们', '他们', '她们', '它们', '咱们',
  '自己', '大家', '然后', '因为', '所以', '如果', '虽然', '而且', '并且', '或者', '还有', '的话', '这是', '那是',
  // —— 英文功能词（≥2 字母；冠词/代词/介词/连词/助动词/疑问词）——
  'the', 'is', 'are', 'am', 'was', 'were', 'be', 'been', 'being', 'of', 'to', 'in', 'on', 'at', 'by', 'for',
  'and', 'or', 'but', 'not', 'no', 'yes', 'you', 'your', 'yours', 'our', 'ours', 'we', 'us', 'my', 'me',
  'he', 'she', 'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these', 'those', 'what', 'how', 'why',
  'who', 'whom', 'which', 'when', 'where', 'can', 'will', 'would', 'should', 'could', 'may', 'might', 'must',
  'do', 'does', 'did', 'done', 'have', 'has', 'had', 'with', 'from', 'as', 'so', 'if', 'then', 'than', 'too',
  'very', 'just', 'about', 'into', 'out', 'up', 'over', 'under', 'please',
]);


/**
 * 从文本提取检索 token：中文按相邻**双字(bigram)** + 孤立单字，英文/数字按词；去重小写；**再滤掉停用词**（防虚词凑分误触发）。
 * 与 memory/knowledge 同款口径（开发文档 §五：vectorEnabled 关时知识库也是这套关键词兜底），保证全链一致、可门禁。
 */
export function tokenize(s: string): string[] {
  const out = new Set<string>();
  for (const run of (s || '').match(/[一-鿿]+/g) || []) {
    if (run.length === 1) out.add(run);
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  }
  for (const w of (s || '').toLowerCase().match(/[a-z0-9]{2,}/g) || []) out.add(w);
  return [...out].filter((t) => !STOPWORDS.has(t)); // 停用词不参与召回打分（虚词在每个技能正文里都有，会把无关技能凑分凑穿·防误触发）
}

/** 把触发词串拆成一条条触发短语（逗号/换行/顿号/分号/竖线分隔，去空白去空项；保留原大小写供展示）。 */
export function splitTriggers(triggers?: string): string[] {
  return (triggers || '').split(/[\n,，、;；|]+/).map((t) => t.trim()).filter(Boolean);
}

/**
 * 技能对「当轮用户问题」的相关度打分（召回式注入 / 自动触发 v1·关键词法，对应需求文档 FR2 / 开发文档 §五）。
 *  - **触发词短语命中**（用户当轮话里直接含某条用户定义的触发词）×10＝**最强信号**（FR2「该用哪个」靠它最准）；
 *  - 命中权重：技能名 ×6 ＞ 触发词分词 ×5 ＞ **示例问法分词 ×4** ＞ 分类/说明 ×3 ＞ 指令正文 ×1（截前 2000 字防长文把分数稀释）；
 *  - **示例问法**（FR2「描述即触发」需求文档 line112 / 开发文档 §五 triggers.examples）：把用户配的「大概会这么问」整句示例分词，
 *    与当轮问题做**分词重合**——重合越多越像「就是冲这个技能来的」（强信号，仅次于显式触发词）；这是「描述即触发」的落地。
 *  - 返回分数 + 一句话**可解释理由**（"为什么触发了它"，FR2 要求）；纯函数、确定性、可门禁。
 * qLower＝当轮用户话的小写原文（用于触发词「整条短语包含」判定）；qTokens＝其分词（用于逐 token 命中）。
 * 注：真·向量召回排后续轮次（开发文档 §五标★新建）；本轮先上关键词法，"先关键词预筛"是开发文档"提前规避的坑"里的既定策略。
 */
export function scoreSkill(s: Skill, qTokens: string[], qLower: string): { score: number; reason: string } {
  if (!qTokens.length) return { score: 0, reason: '' };
  const name = (s.name || '').toLowerCase();
  const cat = (s.category || '').toLowerCase();
  const desc = (s.description || '').toLowerCase();
  const trig = (s.triggers || '').toLowerCase();
  // 示例问法整句拼一串（小写），用「当轮问题的分词是否出现在示例里」做模糊重合——口语整句少有整条被包含，分词重合才是「描述即触发」的真信号。
  const ex = (s.examples || '').toLowerCase();
  const body = (s.prompt || '').toLowerCase().slice(0, 2000);
  // 注意：技能的「知识层(s.knowledge)」与「模板资源层(s.templates)」**刻意都不参与召回打分**（FR1 渐进式披露 / 开发文档 §五「索引只索引 name＋description＋triggers.examples」）：
  // 二者可达十万字级，若进打分会拖慢索引、且让"正文里偶然有词"误触发；它们只在该技能被召回后、由 renderBlock 按需注入（知识按相关度分块节选、模板整段套用）。
  let score = 0;
  const hitName = new Set<string>();
  const hitTrig = new Set<string>();
  const hitEx = new Set<string>();
  const hitOther = new Set<string>();
  // 最强信号：用户当轮话里**整条**包含某条触发短语（≥2 字防单字误触）→ 直接判定该技能高度相关。
  let trigPhrase = '';
  for (const praw of splitTriggers(s.triggers)) {
    const p = praw.toLowerCase();
    if (p.length >= 2 && qLower.includes(p)) { score += 10; if (!trigPhrase) trigPhrase = praw; }
  }
  for (const tok of qTokens) {
    if (trig.includes(tok)) { score += 5; hitTrig.add(tok); }
    if (ex.includes(tok)) { score += 4; hitEx.add(tok); } // 示例问法分词重合（描述即触发）：强信号，仅次于显式触发词
    if (name.includes(tok)) { score += 6; hitName.add(tok); }
    if (cat.includes(tok)) { score += 3; hitOther.add(tok); }
    if (desc.includes(tok)) { score += 3; hitOther.add(tok); }
    if (body.includes(tok)) { score += 1; hitOther.add(tok); }
  }
  let reason = '';
  if (trigPhrase) reason = `匹配触发词「${trigPhrase}」`;
  else if (hitName.size) reason = `匹配技能名「${s.name}」`;
  else if (hitTrig.size) reason = `命中触发词：${[...hitTrig].slice(0, 4).join('、')}`;
  else if (hitEx.size) reason = `贴合示例问法：${[...hitEx].slice(0, 4).join('、')}`;
  else if (hitOther.size) reason = `命中关键词：${[...hitOther].slice(0, 4).join('、')}`;
  return { score, reason };
}

/**
 * 自动触发「置信度」分档（开发文档 §五 line185「判定…输出**置信度**与一句话理由」）：把驱动注入的同一个相关度 score，
 * **相对当轮灵敏度阈值 min** 折算成一眼能懂的档位，让用户既知道"为什么触发了它"（reason），也知道"系统有多确定该用它"。
 *  - 'high'   强命中：score ≥ 2×阈值（多为整条触发词命中 ×10 / 技能名命中 ×6 这类强信号）；
 *  - 'medium' 命中：  阈值 ≤ score < 2×阈值；
 *  - 'pinned' 常驻：  本轮没真命中（score < 阈值）、仅因置顶而恒在——诚实区分"被自动召回"与"只是钉在这"；
 *  - 'low'    弱相关：score < 阈值且未置顶（只可能出现在"不限定阈值"的全量召回里；onlyMatched 下已被阈值挡掉、不会出现）。
 * 口径与注入完全一致（同一个 score、同一个 min）：绝不"显示高置信、其实没注入"。纯函数、确定性、可门禁。
 */
export type SkillConfidence = 'high' | 'medium' | 'pinned' | 'low';
export function confidenceOf(score: number, min: number, pinned: boolean): SkillConfidence {
  const m = Math.max(1, min);
  if (score >= m * 2) return 'high';
  if (score >= m) return 'medium';
  if (pinned) return 'pinned';
  return 'low';
}

/** 校验/归一一个匹配方式：只认三档，其余（脏数据/旧版没存过/异常值）一律回落 'keyword'（零回归）。 */
export function normalizeMatchMethod(v: unknown): SkillMatchMethod {
  return v === 'vector' || v === 'llm' ? v : 'keyword';
}

// minScore 归一上限：单条技能对一句话的可达分有限（触发词短语 10＋触发词 5＋技能名 6…），50 已覆盖「最严」，防脏数据/异常大值。
export const MAX_AUTOTRIGGER_SCORE = 50;

// —— 「技能匹配方式」三档的可测内核（用户 2026-06-29）——
// 关键词法＝scoreSkill（上文）。向量法/对话模型法各把"相关度"折算成**与关键词同一量纲**的分数，于是三档共用
// autoTriggered→renderBlock/recall 的同一下游（同一套 minScore 阈值、同一套置信度档 confidenceOf、同一套口径），
// 绝不为某一档另写一套闸门（同一逻辑只留一处）。
// 向量法：归一向量余弦∈[-1,1]，技能签名与问题语义越近越大。score = round((sim-BASE)*GAIN) 再夹到 [0, 上限]。
// BASE=0.5 起折（0.5 以下视作不相关给 0），GAIN=60：sim 0.55→3（默认 min=3 即触发）、0.60→6（严格档触发）、
// 0.517→1（灵敏档触发）、0.70→12（high 置信）。可经「错例考题/回归自检」按真实样本校准。
export const VEC_SIM_BASE = 0.5;
export const VEC_SIM_GAIN = 60;

/**
 * 技能「语义签名」：把最能代表它"管什么"的字段拼成一段文本，喂向量嵌入做语义匹配——与关键词召回入索引的字段同源
 * （name/category/description/triggers/examples），刻意**不含**厚重的 knowledge/templates（那俩可十万字级、会拖慢嵌入又稀释语义，且本就不参与召回打分）。
 */
export function skillMatchSignature(s: Skill): string {
  return [s.name, s.category, s.description, s.triggers, s.examples]
    .map((x) => (x || '').trim())
    .filter(Boolean)
    .join('\n');
}

/** 短哈希（向量缓存失效判定用）：技能签名变了 hash 就变、向量即失效重算。 */
export function sha(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/** 两个**归一化**向量的余弦相似度＝点积（embedder 出来即归一，见 embedder.ts）。长度不一时按较短长度算（防越界）。 */
export function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** 向量余弦相似度 → 与关键词同量纲的相关度分（纯函数、可门禁、可校准）：round((sim-BASE)*GAIN) 夹到 [0, 上限]。非有限值→0。 */
export function vectorScoreFromSim(sim: number): number {
  if (!Number.isFinite(sim)) return 0;
  const v = Math.round((sim - VEC_SIM_BASE) * VEC_SIM_GAIN);
  return Math.max(0, Math.min(MAX_AUTOTRIGGER_SCORE, v));
}

/** 对话模型判定档位（高/中/低）→ 与关键词同量纲的相关度分（纯函数、可门禁）。无档位（模型只回了序号）→ 视作明确选中给 10。 */
export function llmRelevanceScore(tier: string): number {
  const t = (tier || '').trim();
  if (t === '高' || /high/i.test(t)) return 12;
  if (t === '中' || /med/i.test(t)) return 5;
  if (t === '低' || /low/i.test(t)) return 2;
  return 10; // 模型明确选中但没给档位：当作一次确定命中
}

/**
 * 解析对话模型对"该用哪些技能"的回答（纯函数、可门禁）。健壮容错：去 ```json``` 围栏 → 找出第一个 JSON 数组
 * （整段就是数组 / 包在对象某属性里 / 夹在解释文字中均可）→ 每项可是序号（数字）或 {"i":序号,"r":"高/中/低"}，规整成 [{i,tier}]、丢弃非法项。
 * 返回 null＝**没解析出数组**（模型答非所问/纯废话）→ 调用方回落关键词法；返回 []＝**解析成功但模型判定一个都不相关**（合法空，照空处理）。
 */
export function parseLlmPicks(text: string): Array<{ i: number; tier: string }> | null {
  const raw = (text || '').replace(/```(?:json)?/gi, '').trim();
  if (!raw) return null;
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  let arr: unknown = null;
  const whole = tryParse(raw);
  if (Array.isArray(whole)) arr = whole;
  else if (whole && typeof whole === 'object') {
    const v = Object.values(whole as Record<string, unknown>).find((x) => Array.isArray(x));
    if (Array.isArray(v)) arr = v;
  }
  if (!Array.isArray(arr)) {
    const m = raw.match(/\[[\s\S]*\]/); // 夹在解释文字里：抓第一个 [ 到最后一个 ]
    if (m) {
      const g = tryParse(m[0]);
      if (Array.isArray(g)) arr = g;
    }
  }
  if (!Array.isArray(arr)) return null;
  const out: Array<{ i: number; tier: string }> = [];
  for (const item of arr) {
    if (typeof item === 'number' && Number.isFinite(item)) out.push({ i: Math.floor(item), tier: '' });
    else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const idx = Math.floor(Number(o.i ?? o.index ?? o.idx));
      if (Number.isFinite(idx)) out.push({ i: idx, tier: String(o.r ?? o.tier ?? o.level ?? '') });
    }
  }
  return out;
}

/**
 * 解析对话模型对「一键补齐」的回答（纯函数、可门禁）：与 parseLlmPicks 同族容错，但目标是**一个对象**而非数组——
 * 去 ```json``` 围栏 → 先整段当对象解析（最常见）→ 不行再抓第一个 `{` 到最后一个 `}`（夹在解释文字里时）。
 * 解析不出对象 → 返回 null（调用方据此如实回错、绝不编造补齐内容）。
 */
export function parseLlmObject(text: string): Record<string, unknown> | null {
  const raw = (text || '').replace(/```(?:json)?/gi, '').trim();
  if (!raw) return null;
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(raw);
  if (whole && typeof whole === 'object' && !Array.isArray(whole)) return whole as Record<string, unknown>;
  const m = raw.match(/\{[\s\S]*\}/); // 夹在解释文字里：抓第一个 { 到最后一个 }
  if (m) {
    const g = tryParse(m[0]);
    if (g && typeof g === 'object' && !Array.isArray(g)) return g as Record<string, unknown>;
  }
  return null;
}

// ════════════════════════ MEM-01（2026-09-23·自检方案）：命中太多时排后面的弱命中技能先只列名字 ════════════════════════
//   病例：「把所有功能都测一遍」这类大而泛的话能让十几个技能都过门槛，每条连同专属知识库全量注入，挤占上下文、互相打架。
//   改法：置顶常驻、强命中（high·泛滥时除外，见 SKILL_HIGH_FLOOD）和排在最前的 SKILL_FULL_TOP_N 条中档命中照旧全量（命中少的日常对话一个字不变）；
//   其余中档命中只列「名字 + 一句话 + 怎么取全文」，全文用**同一个渲染器**渲染（含专属知识库 100% 全量）随返回值带走，
//   调用方随负载 skills_on_demand 交给引擎，模型真要照它做时调 load_rules 取回——「用到它才触发它、触发就全量」不变。
//   纯函数：渲染器与装配器由 store 以引用传入（store 里渲染 / 装配各只一处写法，门禁钉着）。
export const SKILL_FULL_TOP_N = 3;
// 强命中泛滥（2026-09-25·自检 F-09）：一句大而泛的话能让几十条技能都判成「强命中」（真机账本：一句「设计一张海报」43 条强命中、
//   一句「按这份文档做个品牌定位」34 条），「强命中一律全量」就成了一轮塞满预算、互相打架，这时的「强」已经分不出主次。
//   强命中不超过 SKILL_HIGH_FLOOD 条照旧全量（命中少的日常对话一个字不变）；超过了只按名次放前 SKILL_FULL_TOP_N 条全量（置顶照旧全量），
//   其余只列名字、要用时 load_rules 取全文——全文随返回值带走、一个字不少。
export const SKILL_HIGH_FLOOD = 5;

// 模型判定没赶上（超时 / 出错 / 超首响预算）、只能按向量回落，而向量又没有一条过「强命中」线时（2026-09-27 本机自检 F-11：
//   一轮系统自检注入了 5 条毫不相干的业务技能全文——那 5 条全是这种弱命中）：这批只列名字、要用时 load_rules 取全文，
//   全文照旧随返回值带走、一个字不少；模型结论晚到时它确认的那几条照旧整段补注。置顶的照旧全量。
export const WEAK_FALLBACK_MARK = '模型判定没赶上，暂按语义相似';

/** 给向量回落的弱命中打上记号（原因后面缀一句，看得见也认得出）；null 原样返回（交给上层关键词）。 */
export function markWeakFallback<V extends { score: number; reason: string }>(m: Map<string, V> | null): Map<string, V> | null {
  if (!m) return m;
  const out = new Map<string, V>();
  for (const [k, v] of m) out.set(k, { ...v, reason: `${v.reason}（${WEAK_FALLBACK_MARK}）` });
  return out;
}

/** 把自动召回的技能分成「全量注入」与「只列名字、按需取全文」两拨（保序）。 */
/**
 * 这一句是不是在检查 / 测试系统本身（2026-09-27 第三份本机自检 F-04：一整份自检清单里顺嘴提到「用户 / 复盘 / 画面」，
 * 就把三个业务技能的全文各几千字塞了进来）。与引擎 prompt._META_TURN_RE 同一把尺——两边各一份，因为技能在引擎起跑前就装配好了；
 * 两边的口径由同一份语料钉着（engine/tests/fixtures/meta_turn_corpus.json）。
 */
export const SYSTEM_CHECK_RE =
  /自测|自检|自查|自我测试|自我检查|(测试|检查|审查|排查|诊断|体检|评估|盘点|核查|检测)(一下|一遍|下)?(你自己|你的|整个|全部|所有|各个|这套)?(系统|工具|能力|配置|模型|插件|owlagent)|(系统|工具|插件)(审查|自检|体检|测试|检查|诊断|能不能用|好不好用|是否正常|有没有问题)|(所有|全部|各个|每个)工具.{0,6}(试运行|跑一遍|测一遍|试一遍)/i;

export function splitOnDemand<T extends { s: Skill; score: number; reason?: string }>(ranked: T[], min: number, allNameOnly = false): { full: T[]; onDemand: T[] } {
  const full: T[] = [];
  const onDemand: T[] = [];
  if (allNameOnly) { // 检查 / 测试系统本身的一轮：置顶的照给全文，其余一律只列名字（要用照样 load_rules 取全文）
    for (const e of ranked) (e.s.pinned ? full : onDemand).push(e);
    return { full, onDemand };
  }
  let loose = 0;
  const weak = (e: T): boolean => String(e.reason || '').includes(WEAK_FALLBACK_MARK);
  const flood = ranked.filter((e) => !e.s.pinned && confidenceOf(e.score, min, false) === 'high').length > SKILL_HIGH_FLOOD;
  for (const e of ranked) {
    if (e.s.pinned || (!flood && !weak(e) && confidenceOf(e.score, min, !!e.s.pinned) === 'high')) full.push(e);
    else if (loose < SKILL_FULL_TOP_N && !weak(e)) { full.push(e); loose += 1; }
    else onDemand.push(e);
  }
  return { full, onDemand };
}

/**
 * 自动注入时同名技能只放一份（2026-09-26 云端自检：同一技能被对话存了两三遍，每轮重复注入数千字、内容还开始分叉）：
 * 置顶的优先，再看相关度，同分取最近更新的那份（用户最新的意思）；留下的保持原有次序。名字去首尾空白、不分大小写。
 * 只用在自动注入（与「本轮用了哪些技能」同一口径）——技能库里一条不删，面板照样看得见；手动点选不受影响。
 * 被「一键否决」的先由调用方滤掉，再来这里挑——绝不让一份被否决的把正常那份挤掉。
 */
export function oneOfSameName<T extends { s: Skill; score: number }>(list: T[]): T[] {
  const key = (e: T): string => String(e.s.name || '').trim().toLowerCase();
  const best = new Map<string, T>();
  for (const e of list) {
    const prev = best.get(key(e));
    const better = !prev
      ? 1
      : Number(!!e.s.pinned) - Number(!!prev.s.pinned) || e.score - prev.score || (e.s.updatedAt || 0) - (prev.s.updatedAt || 0);
    if (better > 0) best.set(key(e), e);
  }
  return list.filter((e) => best.get(key(e)) === e);
}

/** 只列名字的那一行：告诉模型有这条技能、要用就调 load_rules 取全文（含专属知识库）。 */
export function renderSkillOnDemandLine(s: Skill): string {
  const desc = s.description ? `（${s.description}）` : '';
  return `- 技能「${s.name}」${desc}：本轮只列了名字——要照它做，先调 load_rules（name 填「技能：${s.name}」）取全文（含它的专属知识库）再动手`;
}

/**
 * 自动注入的后处理：没有要「只列名字」的就原样返回（逐字节零回归）；有就用同一装配器重装全量那一拨、在末尾接名字行，
 * 可见标识一条不少（只列名字的几条写明），全文用同一渲染器、不设总预算（单条技能自身完整渲染·专属知识库全量）。
 */
export function withOnDemand<T extends { s: Skill; score: number; reason?: string }, A extends { name: string; reason: string }>(
  ranked: T[],
  min: number,
  block: string,
  applied: A[],
  pack: (skills: Skill[]) => { lines: string[]; note: string },
  render: (s: Skill, total: number) => { lines: string[] },
  q?: string, // 这一轮的问题：在检查 / 测试系统本身时只列名字（F-04）
): { block: string; applied: Array<A & { nameOnly?: boolean }>; onDemand?: Array<{ name: string; text: string }> } {
  const { full, onDemand } = splitOnDemand(ranked, min, !!q && SYSTEM_CHECK_RE.test(q));
  if (!onDemand.length) return { block, applied };
  const packed = pack(full.map((e) => e.s));
  const lines = [...packed.lines, ...(packed.note ? [packed.note] : []), ...onDemand.map((e) => renderSkillOnDemandLine(e.s))];
  const names = new Set(onDemand.map((e) => e.s.name));
  return {
    block: lines.join('\n'),
    applied: applied.map((a) => (names.has(a.name) ? { ...a, reason: `${a.reason || '与当前输入相关'}（本轮只列了名字，AI 要用时自取全文）`, nameOnly: true } : a)),
    onDemand: onDemand.map((e) => ({ name: e.s.name, text: render(e.s, Number.NEGATIVE_INFINITY).lines.join('\n') })),
  };
}
