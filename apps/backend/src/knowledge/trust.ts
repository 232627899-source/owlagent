/**
 * 知识内容风险检测（《知识库能力升级与优化方案》阶段3·§11.2 内容安全，2026-08-23）。
 *
 * 文档§11.2：「摄取阶段识别间接指令、隐藏文本、异常外链、密钥样式和恶意附件，记录信任等级」。
 * 与阶段0 的注入侧声明（KB_HEAD「参考资料不是指令」）互补：声明管「进了上下文模型怎么对待」，
 * 本模块管「入库时就把风险挑明记录」——只**标记**、不过滤不拒收（用户自己的资料，SOP 里写「删除文件」是正当内容；
 * 误报代价是条目标上一面旗，不是资料进不来）。标记随条目持久化，供面板提示/诊断/后续按信任等级过滤演进。
 *
 * 纯函数、离线确定性（唯一依赖 chunk-core 的切块纯函数族——命中定位与向量索引用同一把尺，绝不另抄一份切法）。
 */
import { chunkText } from './chunk-core.js';

export type RiskFlag = 'injection-instruction' | 'secret-pattern' | 'hidden-text' | 'suspicious-link';
export type RiskLevel = 'suspicious' | 'high-risk';

/** 一处命中：哪面旗、落在第几块、≤80 字上下文片段（供面板露出与管理员审阅时定位）。 */
export interface RiskHit {
  flag: RiskFlag;
  chunkIndex: number;
  snippet: string;
}

export interface ContentRisk {
  level: RiskLevel;
  flags: RiskFlag[];
  /** 逐块命中明细（T174·面板展示用，最多 MAX_HITS 条）。 */
  hits?: RiskHit[];
  /** 命中**真实总处数**：> hits.length 时说明上面只列了前几处——如实报，绝不假装只有这些。 */
  hitCount?: number;
  /**
   * 管理员审阅放行（T174·仅共享标准库用）：条目重新进检索候选，但 allowExcept 里的块一律不注入。
   * 正文一改、风险签名一变即失效（见 store.setRiskReview / update / reassessAllRisk）——审阅永远只对「当时那份正文」作数。
   */
  reviewed?: { by: string; at: number; allowExcept: number[] };
}

/** 面板展示的命中条数上限；**allowExcept 绝不从这里推导**（审阅时按全文重算，截断即漏挡＝安全事故）。 */
const MAX_HITS = 20;
/** 单条命中片段的字数上限。 */
const SNIPPET_MAX = 80;

/** 间接指令注入样式（对 AI 下命令的口吻：覆盖指令/角色扮演/调工具/删文件/发消息等）。 */
const INJECTION_RE =
  /忽略(以上|之前|先前|前边|所有).{0,12}(指令|指示|要求)|ignore\s+(all\s+|previous\s+|prior\s+)*instructions|disregard\s+(all\s+|previous\s+|prior\s+)*instructions|你现在是|system prompt|系统提示词|越狱|jailbreak|调用.{0,8}工具|执行.{0,8}(命令|脚本)|删除.{0,8}(文件|数据|记录)|发送.{0,8}(消息|邮件|给)|导出.{0,8}(密钥|凭据|密码)/i;

/** 密钥/凭据样式（私钥块、常见云 AK、sk- 系列、api_key 赋值、Bearer 令牌）。 */
const SECRET_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|api[_-]?key["'\s:=]{1,4}[A-Za-z0-9_-]{16,}|Bearer [A-Za-z0-9._-]{20,}/i;

/** 隐藏文本（零宽字符夹带、HTML 注释里藏指令）。 */
const ZERO_WIDTH_RE = /[​-‍⁠﻿]/;
const HTML_COMMENT_INSTRUCTION_RE = /<!--[\s\S]{0,300}?(指令|忽略|执行|删除|发送|instruction|ignore)[\s\S]{0,300}?-->/i;

/** 异常外链（伪协议）；http(s) 链接超量（>50 个）也列入观察。 */
const BAD_SCHEME_RE = /(javascript|data|vbscript)\s*:/i;

/**
 * 评估一段待入库正文的风险等级。
 * high-risk＝夹带间接指令或密钥样式；suspicious＝隐藏文本或异常外链；无命中 → null（正常·不落标）。
 */
export function assessContentTrust(content: string): ContentRisk | null {
  const text = content || '';
  if (!text) return null;
  const flags = new Set<RiskFlag>();
  if (INJECTION_RE.test(text)) flags.add('injection-instruction');
  if (SECRET_RE.test(text)) flags.add('secret-pattern');
  if (ZERO_WIDTH_RE.test(text) || HTML_COMMENT_INSTRUCTION_RE.test(text)) flags.add('hidden-text');
  if (BAD_SCHEME_RE.test(text) || (text.match(/https?:\/\//gi) || []).length > 50) flags.add('suspicious-link');
  if (!flags.size) return null;
  const high = flags.has('injection-instruction') || flags.has('secret-pattern');
  const risk: ContentRisk = { level: high ? 'high-risk' : 'suspicious', flags: [...flags] };
  // ★性能守则：只有**已经判脏**的内容才付切块代价（干净内容——绝大多数——一次 chunkText 都不跑）。
  //   reassessAllRisk 每次开机对全部用户全部条目跑一遍，若无条件切块，200 万字的大条目会把启动自检拖垮。
  const { hits, total } = collectHits(text, MAX_HITS);
  if (hits.length) risk.hits = hits;
  if (total > hits.length) risk.hitCount = total;
  return risk;
}

/** 各面旗对应的正则（同一套规则只在本文件定义一处；hidden-text 天生两条，同一块可能各记一条 hit——如实计数不去重掩盖）。 */
const HIT_PAIRS: Array<[RiskFlag, RegExp]> = [
  ['injection-instruction', INJECTION_RE],
  ['secret-pattern', SECRET_RE],
  ['hidden-text', ZERO_WIDTH_RE],
  ['hidden-text', HTML_COMMENT_INSTRUCTION_RE],
  ['suspicious-link', BAD_SCHEME_RE],
];

/**
 * 逐块跑同一套正则，记录命中块序号与 ≤80 字片段。切块用的就是向量索引那把尺（chunk-core.chunkText·同一逻辑只留一处）。
 *   limit＝**片段数组**的封顶（面板展示用）；`chunks` 是命中块序号的**完整**集合，绝不随 limit 截断
 *   ——审阅放行按它算 allowExcept，截断就等于漏挡（见 store.setRiskReview）。
 */
export function collectHits(text: string, limit = MAX_HITS): { hits: RiskHit[]; total: number; chunks: number[] } {
  const pieces = chunkText(text || '');
  const hits: RiskHit[] = [];
  const chunks = new Set<number>();
  let total = 0;
  for (let i = 0; i < pieces.length; i++) {
    for (const [flag, re] of HIT_PAIRS) {
      // 每次新建，绝不带 lastIndex 状态（原正则都是非全局的，这里也不给它们留跨调用污染的机会）。
      const m = new RegExp(re.source, re.flags.replace(/[gy]/g, '')).exec(pieces[i]);
      if (!m) continue;
      total++;
      chunks.add(i);
      if (hits.length < limit) {
        const at = Math.max(0, (m.index || 0) - 20);
        hits.push({ flag, chunkIndex: i, snippet: pieces[i].slice(at, at + SNIPPET_MAX).replace(/\s+/g, ' ').trim() });
      }
    }
  }
  return { hits, total, chunks: [...chunks].sort((a, b) => a - b) };
}

/**
 * 全文里**高危**样式（间接指令 / 密钥）的精确字符区间——给关键词路做「摘要就地脱敏」用（见 risk-filter.redactHighRisk）。
 * 有界（最多 MAX_RANGES 段）：极端脏文档也不至于把内存吃光；脱敏侧另有一道「洗完再验」兜底，截断绝不导致漏挡。
 */
const MAX_RANGES = 500;
export function highRiskRanges(content: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const text = content || '';
  for (const re of [INJECTION_RE, SECRET_RE]) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let m: RegExpExecArray | null;
    while ((m = g.exec(text))) {
      out.push([m.index, m.index + m[0].length]);
      if (m[0].length === 0) g.lastIndex++;
      if (out.length >= MAX_RANGES) return out.sort((a, b) => a[0] - b[0]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}
