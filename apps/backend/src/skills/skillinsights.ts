// 技能洞察族（2026-08-23 从 skills/store.ts 拆出·方案 7.7 第二片）：清单(manifest)/复盘(review)/自我进化提案(evolution)/错例考题——
// 全部纯函数·确定性·可门禁·model-free（统计只取真实数据，绝不估算无数据源指标）。
// store.ts 保留 SkillsStore 类（存储/匹配）并再导出本族（消费方 import 路径不变）。
import type { Skill, SkillBackup } from './store.js';
import type { SkillAuditEntry } from './audit.js';
import { tokenize, splitTriggers, scoreSkill, type SkillConfidence } from './match-core.js';

export interface SkillRecallMatch {
  id: string;
  name: string;
  category?: string;
  description?: string;
  score: number;
  reason: string;
  pinned: boolean;
  /** 置信度分档（开发文档 §五「输出置信度」）：由 score 相对当轮灵敏度阈值算出，high/medium/pinned/low；让用户一眼知道"系统有多确定该用它"。 */
  confidence: SkillConfidence;
}

/**
 * 「错例考题」（FR5/US3 需求文档 line149「这次的错例被存成『考题』防止再犯」/ 开发文档 §五 line365「自动触发误判·不该用乱用」/ line221「受控考题回归验证」）：
 * 把一次"乱命中"固化成一道考题——记下「**这句话不该自动触发任何技能**」（最贴合用户踩过的"纠正英文拼写竟命中销售技能"），
 * 之后每次新增/修改技能、调灵敏度，都能一键「回归自检」在**当前召回口径**（autoTriggered，与真注入同一套）下重跑全部考题，看有没有重蹈覆辙（回潮）。
 * 诚实边界：自动复盘→改写技能规则那半需模型、本轮不做；这里是 **model-free** 的"把错例记成考题 + 一键回归校验"基座（受控考题回归验证的可落地第一步）。
 */
export interface SkillExamCase {
  id: string;
  /** 这句话（考题输入），如「是reducer，不是reduer」。 */
  text: string;
  createdAt: number;
}
/** 一道错例考题的回归自检结果：pass＝当前确实不触发任何技能（没回潮）；没过则 hitSkillNames 列出现在会误触发哪些技能（解释为什么没过）。 */
export interface SkillExamCaseResult extends SkillExamCase {
  pass: boolean;
  hitSkillNames: string[];
}

/** 技能清单里「六层能力包」某一层的承载情况（FR1 §六层能力包 / 开发文档 §3.2 manifest）。 */
export interface SkillManifestLayer {
  /** 层标识：入口/知识/能力/编排/模板/成长，与六层能力包一一对应。 */
  key: 'entry' | 'knowledge' | 'capability' | 'orchestration' | 'template' | 'growth';
  /** 人话层名（含一句话定位），直接展示。 */
  label: string;
  /** 这一层当前**是否真有内容**（编排层为后续里程碑，恒 false 并在 detail 如实说明，绝不假装已具备）。 */
  present: boolean;
  /** 这一层承载的人话描述（如「参考知识 12,345 字 · 订阅 2 个知识源」/「未配置产出模板」）。 */
  detail: string;
}

/**
 * 技能清单 / manifest（FR1 §三「每个技能带一份清单描述身份/触发/能力类型/资源/版本」 + 开发文档 §3.2 字段定义）：
 * 从现有**扁平技能记录**派生出的一份「一眼看懂」自描述，并据此判定**形态**（FR11：第一代纯指令最小包 vs 第二代六层能力包）。
 * 纯派生、只读——**不改存储、不引入新写路径**；每个字段都取自技能本体与其版本时间线的**真实数据**，绝不编造
 * （编排层未建即如实标「未启用」；版本/用量如实取自备份时间线与 recordUse，不估算成功率等无数据源指标）。
 */
export interface SkillManifest {
  id: string;
  name: string;
  /** 形态（FR11）：v1＝只有入口层(名+指令)的纯指令最小包；v2＝另配了知识/能力/模板/订阅任一更深层的六层能力包。 */
  generation: 'v1' | 'v2';
  /** 形态人话名（如「第二代 · 六层能力包」），直接展示。 */
  generationLabel: string;
  /**
   * 是否已「一键回退到旧版纯指令行为」（FR11 line185）：true ＝虽是第二代六层包、但当前**只按入口层指令注入**，
   * 能力/知识/模板三层暂不注入（旧层零损失保留、可一键恢复）。纯展示其真实状态，前端据此标「已回退」并给恢复入口。
   */
  legacy: boolean;
  /** 身份：名称/分类/说明（开发文档 §3.2 id/name/category/description）。 */
  identity: { name: string; category?: string; description?: string };
  /** 触发条件（FR2 / §3.2 triggers）：触发词与示例问法（拆成数组、去空）。 */
  triggers: { keywords: string[]; examples: string[] };
  /** 能力层声明的「可调用系统能力」tag（FR3 / §3.2 capabilities）。 */
  capabilities: string[];
  /** 资源：各层真实体量（机器精确数，前端再按需格式化展示）。 */
  resources: {
    promptChars: number;
    knowledgeChars: number;
    templateChars: number;
    capabilityCount: number;
    /** 编排层（FR3 §六层能力包④）：声明的「多步顺序编排」步数（0＝未配置）。 */
    stepCount: number;
    knowledgeSourceCount: number;
  };
  /** 版本（FR5 §8.7/§8.8 时间线）：current＝当前第几版（恒＝最新版）、total＝时间线共几版、lastReason＝最近一次留版的人话缘由。 */
  version: { current: number; total: number; lastReason?: string };
  /** 六层能力包逐层承载（能力类型，FR1）。 */
  layers: SkillManifestLayer[];
  enabled: boolean;
  pinned: boolean;
  useCount: number;
  createdAt: number;
  updatedAt: number;
}

/** 把"触发词/示例问法"那种逗号或换行分隔的串拆成去空数组（与召回侧分隔口径一致：中英逗号 / 换行皆可）。 */
function splitManifestSignals(v?: string): string[] {
  if (!v) return [];
  return v
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}
/** 千分位（确定性、不依赖运行时 locale，便于门禁断言稳定）：12345 → "12,345"。 */
function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 构建技能清单（FR1 §三 manifest）：纯函数、确定性、可门禁。所有字段都取自 skill 本体与其版本时间线的真实数据。
 *  - skill＝当前在用的技能本体；skillBackups＝**该技能**在版本时间线里的历史版本（只传本技能的；顺序任意，内部按时间排）。
 *  - 形态判定（FR11）：配了知识正文 / 订阅源 / 模板 / 能力任一更深层＝v2 六层能力包；只有入口层＝v1 纯指令最小包。
 *  - 编排层（子代理 / 工作流）现状未建：present 恒 false 且 detail 如实说明「后续里程碑·当前未启用」，绝不假装具备（诚实边界）。
 */
export function buildSkillManifest(skill: Skill, skillBackups: SkillBackup[] = []): SkillManifest {
  const promptChars = (skill.prompt || '').length;
  const knowledgeChars = (skill.knowledge || '').length;
  const templateChars = (skill.templates || '').length;
  const caps = Array.isArray(skill.capabilities) ? skill.capabilities.filter((c): c is string => typeof c === 'string' && !!c) : [];
  const capabilityCount = caps.length;
  const stepCount = Array.isArray(skill.steps) ? skill.steps.filter((x): x is string => typeof x === 'string' && !!x.trim()).length : 0;
  const knowledgeSourceCount = Array.isArray(skill.knowledgeSources) ? skill.knowledgeSources.length : 0;
  const keywords = splitManifestSignals(skill.triggers);
  const examples = splitManifestSignals(skill.examples);
  const useCount = skill.useCount || 0;

  // 形态（FR11）：任一更深层有内容＝第二代六层能力包；只有入口层(名+指令)＝第一代纯指令最小包。编排层(多步)也算更深层。
  const hasDeeperLayer = knowledgeChars > 0 || templateChars > 0 || capabilityCount > 0 || stepCount > 0 || knowledgeSourceCount > 0;
  const generation: 'v1' | 'v2' = hasDeeperLayer ? 'v2' : 'v1';
  // FR11 一键回退「旧版纯指令行为」：形态(generation)只看「配了哪些层」故仍是 v2；legacy 标的是「当前怎么注入」——
  // 已回退时只注入入口层、后三层暂不注入（旧层零损失保留）。只对真有更深层的技能有意义（纯 v1 置旗也无可回退）。
  const legacy = !!skill.legacy && hasDeeperLayer;
  // 已回退时给被休眠的层附「· 已回退·暂不注入」诚实注脚（层正文仍在、可一键恢复）。
  const dormant = (present: boolean) => (legacy && present ? ' · 已回退·暂不注入' : '');

  // 版本时间线（FR5）：当前在用版＝最新一版；共 = 历史版本数 + 当前 1 版；最近留版缘由取时间线最近一条。
  const total = skillBackups.length + 1;
  const newestBackup = skillBackups.length ? [...skillBackups].sort((a, b) => b.backedUpAt - a.backedUpAt)[0] : undefined;
  const lastReason = newestBackup?.reason;

  const knowledgePresent = knowledgeChars > 0 || knowledgeSourceCount > 0;
  const knowledgeDetail = knowledgePresent
    ? [knowledgeChars > 0 ? `参考知识 ${groupThousands(knowledgeChars)} 字` : '', knowledgeSourceCount > 0 ? `订阅 ${knowledgeSourceCount} 个知识源` : '']
        .filter(Boolean)
        .join(' · ')
    : '未配置参考知识';

  const layers: SkillManifestLayer[] = [
    {
      key: 'entry',
      label: '入口层 · 说明书 / 触发',
      present: true,
      detail: [
        `指令 ${groupThousands(promptChars)} 字`,
        keywords.length ? `触发词 ${keywords.length} 个` : '',
        examples.length ? `示例问法 ${examples.length} 条` : '',
        skill.description ? '有一句话说明' : '',
      ]
        .filter(Boolean)
        .join(' · '),
    },
    { key: 'knowledge', label: '知识层 · 知识 / 规则 / 范例', present: knowledgePresent, detail: knowledgeDetail + dormant(knowledgePresent) },
    {
      key: 'capability',
      label: '能力层 · 脚本 / 工具 / 命令',
      present: capabilityCount > 0,
      detail: (capabilityCount > 0 ? `声明可调用 ${capabilityCount} 项系统能力` : '未声明可调用能力') + dormant(capabilityCount > 0),
    },
    {
      key: 'orchestration',
      label: '编排层 · 多步 / 子代理',
      // composite 单循环内顺序编排（已落地）：声明了多步即 present；并行子代理 spawn / 步骤级超时隔离仍为后续里程碑（如实附注、绝不假装）。
      present: stepCount > 0,
      detail: (stepCount > 0 ? `按 ${stepCount} 步顺序编排` : '未配置多步编排') + '（并行子代理为后续里程碑）' + dormant(stepCount > 0),
    },
    {
      key: 'template',
      label: '模板资源层 · 产出套版',
      present: templateChars > 0,
      detail: (templateChars > 0 ? `产出套版 ${groupThousands(templateChars)} 字` : '未配置产出模板') + dormant(templateChars > 0),
    },
    {
      key: 'growth',
      label: '成长层 · 版本 / 用量',
      present: total > 1 || useCount > 0,
      detail: `当前第 ${total} 版 · 历史留存 ${skillBackups.length} 个旧版${useCount > 0 ? ` · 用过 ${useCount} 次` : ' · 还没被使用过'}`,
    },
  ];

  return {
    id: skill.id,
    name: skill.name,
    generation,
    generationLabel: generation === 'v2'
      ? (legacy ? '第二代 · 六层能力包（已回退为旧版纯指令行为）' : '第二代 · 六层能力包')
      : '第一代 · 纯指令最小包（只有入口层）',
    legacy,
    identity: {
      name: skill.name,
      ...(skill.category ? { category: skill.category } : {}),
      ...(skill.description ? { description: skill.description } : {}),
    },
    triggers: { keywords, examples },
    capabilities: caps,
    resources: { promptChars, knowledgeChars, templateChars, capabilityCount, stepCount, knowledgeSourceCount },
    version: { current: total, total, ...(lastReason ? { lastReason } : {}) },
    layers,
    enabled: skill.enabled,
    pinned: !!skill.pinned,
    useCount,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  };
}

// —————————————————————————————————————————————————————————————————————————————
// FR5 自我进化引擎·复盘（开发文档 §八 line218-220「失败/纠正/低分→复盘→改进」/ 需求文档 FR5「自动复盘」）：
// 「复盘」＝把一个技能的**真实表现**（用量 + 自动命中记录 + 六层承载）摊开，给出一句话健康结论、逐条诊断、可落地的改进方向。
// 本期只做**确定性的诊断与建议方向**（纯派生·零模型·可门禁）；进化引擎"据复盘自动改写技能本体并经你确认"的那一步为后续里程碑，
// 这里**绝不假装**已能自动改写（诚实边界：suggestions 是"该往哪改"的方向，不是模型生成的 diff）。挖掘只读技能名 + 已脱敏审计，绝不碰对话热路径。

/** 复盘里的一条诊断（FR5 复盘）：level＝good 表现好 / warn 该改 / tip 可优化；code 供门禁与前端图标；message＝人话结论。 */
export interface SkillReviewFinding {
  level: 'good' | 'warn' | 'tip';
  code: string;
  message: string;
}
/** 技能复盘报告（FR5 §八「复盘」）：纯派生、确定性、可门禁。所有统计取自 recordUse 用量与审计记录的真实数据，绝不估算成功率等无数据源指标。 */
export interface SkillReview {
  id: string;
  name: string;
  enabled: boolean;
  /** 是否被「否决自动触发」（mutedSkillIds 命中）：用于解释"为什么可能没被自动用上"。 */
  muted: boolean;
  /** 形态（FR11）：v1 纯指令最小包 / v2 六层能力包，与 manifest 同口径。 */
  generation: 'v1' | 'v2';
  /** 真实统计（绝不估算）。 */
  stats: {
    /** 手动使用次数（recordUse）。 */
    useCount: number;
    /** 审计里被**自动命中**的轮数（按技能名匹配，与 FR6 同口径）。 */
    appliedCount: number;
    /** 工作区审计总轮数（判断"有没有数据可复盘"；审计只记"确有技能被自动应用"的轮次）。 */
    auditTotal: number;
    /** 其中**有把握的命中**数（high+medium；与 pinned 常驻/弱相关区分开）。 */
    confidentHits: number;
    /** 其中**强命中**数（high）。 */
    strongHits: number;
    /** 最近一次被自动命中的时刻（毫秒；从没命中则缺省）。 */
    lastAppliedAt?: number;
  };
  /** 一句话健康结论。 */
  summary: string;
  /** 逐条诊断（观察到什么）。 */
  findings: SkillReviewFinding[];
  /** 改进方向（确定性派生·非模型生成；"自动改写并经你确认"为后续里程碑）。 */
  suggestions: string[];
}

/**
 * 构建技能复盘报告（FR5 §八「复盘」）：纯函数、确定性、可门禁。
 *  - skill＝当前技能本体；auditEntries＝**本工作区**的自动调用记录（最新在前，按名匹配本技能的命中）；opts.muted＝是否被否决自动触发。
 *  - 统计全取真实数据：useCount 来自 recordUse；appliedCount/置信度分布来自审计；绝不估算成功率等无数据源指标（不偷懒不假装）。
 *  - findings 是"观察到什么"、suggestions 是"该往哪改"；只在**确有数据**时下表现结论（没审计数据就如实说"还没数据可复盘"，绝不硬判）。
 */
export function buildSkillReview(skill: Skill, auditEntries: SkillAuditEntry[] = [], opts?: { muted?: boolean }): SkillReview {
  const muted = !!opts?.muted;
  const name = skill.name;
  const useCount = skill.useCount || 0;
  const entries = Array.isArray(auditEntries) ? auditEntries : [];
  const auditTotal = entries.length;

  // 在审计里统计该技能（按名匹配——审计只存名/置信度/理由，与 FR6 工作流挖掘同口径）的命中轮数与置信度分布。
  let appliedCount = 0;
  let strongHits = 0; // high
  let confidentHits = 0; // high + medium（有把握的命中；与 pinned 常驻/弱相关区分）
  let lastAppliedAt: number | undefined;
  for (const e of entries) {
    // entries 最新在前
    const hit = (e.skills || []).find((x) => x.name === name);
    if (!hit) continue;
    appliedCount++;
    if (lastAppliedAt === undefined) lastAppliedAt = e.at; // 最新一条命中即"最近一次"
    if (hit.confidence === 'high') {
      strongHits++;
      confidentHits++;
    } else if (hit.confidence === 'medium') {
      confidentHits++;
    }
  }

  const knowledgeChars = (skill.knowledge || '').length;
  const templateChars = (skill.templates || '').length;
  const caps = Array.isArray(skill.capabilities) ? skill.capabilities.filter((c): c is string => typeof c === 'string' && !!c) : [];
  const stepCount = Array.isArray(skill.steps) ? skill.steps.filter((x) => typeof x === 'string' && !!x.trim()).length : 0;
  const knowledgeSourceCount = Array.isArray(skill.knowledgeSources) ? skill.knowledgeSources.length : 0;
  const hasDeeperLayer = knowledgeChars > 0 || templateChars > 0 || caps.length > 0 || stepCount > 0 || knowledgeSourceCount > 0;
  const generation: 'v1' | 'v2' = hasDeeperLayer ? 'v2' : 'v1';

  const keywords = splitManifestSignals(skill.triggers);
  const examples = splitManifestSignals(skill.examples);
  const hasSignals = keywords.length > 0 || examples.length > 0;

  const findings: SkillReviewFinding[] = [];
  const suggestions: string[] = [];

  // —— 状态类（先解释"为什么可能没被自动用上"）——
  if (!skill.enabled) {
    findings.push({ level: 'tip', code: 'disabled', message: '当前已停用——不会被自动命中，也不在快捷使用里出现。需要它就先启用。' });
  } else if (muted) {
    findings.push({ level: 'tip', code: 'muted', message: '已被你「否决自动触发」——只能手动点选、不会自动出现。' });
  }

  // —— 触发信号类（命中率的根因）——
  if (!hasSignals) {
    findings.push({ level: 'warn', code: 'no-signals', message: '没设触发词、也没给示例问法——自动触发只能靠技能名和说明去猜，很容易漏。' });
    suggestions.push('补 2~3 个最能代表它的触发词（如「报价、报价单、多少钱」），让系统一听就想到它。');
    suggestions.push('再写 1~2 句你平时会怎么问的示例问法（整句口语），自动命中会明显更准。');
  } else if (keywords.length === 0) {
    findings.push({ level: 'tip', code: 'no-keywords', message: '只配了示例问法、没有触发词——加几个短关键词能让命中更快更稳。' });
    suggestions.push('补几个短触发词（关键词），它是最强的命中信号。');
  }

  // —— 命中表现类（要有审计数据才下结论；没数据不硬判）——
  if (skill.enabled && !muted) {
    if (auditTotal === 0) {
      findings.push({ level: 'tip', code: 'no-data', message: '还没有自动调用记录可供复盘——多用几轮对话后再来看会更准。' });
    } else if (appliedCount === 0) {
      findings.push({ level: 'warn', code: 'never-applied', message: `最近 ${auditTotal} 轮自动调用里一次都没轮到它——触发词/示例和你的真实问法可能对不上。` });
      if (hasSignals) suggestions.push('对照你最近真实的问法，把触发词/示例问法改得更贴近口语。');
    } else if (confidentHits === 0) {
      findings.push({ level: 'tip', code: 'low-confidence', message: `出手过 ${appliedCount} 次，但都不是有把握的强命中（多为置顶常驻/弱相关）——触发词不够精准。` });
      suggestions.push('把最能代表它的关键词设成触发词，命中置信度会更高。');
    } else {
      findings.push({
        level: 'good',
        code: 'confident',
        message: strongHits > 0 ? `命中精准：最近被自动用上 ${appliedCount} 次、其中 ${strongHits} 次是强命中。` : `命中正常：最近被自动用上 ${appliedCount} 次。`,
      });
    }
  }

  // —— 形态/能力类（升级方向，呼应 FR11 形态识别）——
  if (skill.legacy && generation === 'v2') {
    // FR11 一键回退：已回退的第二代技能——如实说明"现在只按旧版指令行为注入、后三层暂休眠"，并指明可一键恢复（这是中性状态说明、非催改，故 tip）。
    findings.push({ level: 'tip', code: 'legacy', message: '已回退到「旧版纯指令行为」——它的知识/模板/能力层暂不注入（旧层都还在、没丢）。确认新版没问题了，可一键「恢复新版能力」。' });
  } else if (generation === 'v1') {
    findings.push({ level: 'tip', code: 'v1-only', message: '还是「第一代·纯指令」技能——只有一段指令，没有随身知识/产出模板/可调用能力。' });
    suggestions.push('给它配点参考知识或产出模板，甚至声明可调用的系统能力，升级成「会干活」的能力包。');
  }

  // —— 用量类（正向肯定·手动高频）——
  if (useCount >= 5) {
    findings.push({ level: 'good', code: 'active', message: `是你的常用技能（手动用过 ${useCount} 次）。` });
  }

  // —— 一句话结论 ——
  const hasWarn = findings.some((f) => f.level === 'warn');
  const hasTip = findings.some((f) => f.level === 'tip');
  const hasGood = findings.some((f) => f.level === 'good');
  let summary: string;
  if (hasWarn) summary = '有可以改进的地方——按下面的建议调一调，命中会更准。';
  else if (hasGood && !hasTip) summary = '状态良好——命中精准、用得也顺手，暂时不用动。';
  else if (hasGood) summary = '整体不错，还有一两处可以更好。';
  else if (hasTip) summary = '可以再打磨一下，让它更顺手。';
  else summary = '暂时没发现明显问题。';

  return {
    id: skill.id,
    name,
    enabled: skill.enabled,
    muted,
    generation,
    stats: { useCount, appliedCount, auditTotal, confidentHits, strongHits, ...(lastAppliedAt !== undefined ? { lastAppliedAt } : {}) },
    summary,
    findings,
    suggestions,
  };
}

// —————————————————————————————————————————————————————————————————————————————
// FR5 自我进化·确认闸（需求文档 FR5「自动复盘 → 改进 → **改进须你点确认才生效** + 版本时间线 + 回滚」/ Q1「不分高危低危都要确认」
//   / 开发文档 §八 line218-220「失败/纠正/低分→复盘→改进」/ US3 line149「错例存成考题防再犯」）：
// 复盘(buildSkillReview)只给"该往哪改"的方向；**自我进化引擎**再往前一步——**确定性地生成一份可应用的改进提案**（真的 diff），
// 经你**点确认**才落库为新版本（origin='evolve'·可回滚）。本期聚焦最有把握、可证明安全的一类改进：去掉触发词里的"垃圾/过宽"项——
//   (A) 造成"错例考题"误触发的过宽触发词（你的考题明说这句话不该触发它、而它恰恰因某条触发词整条命中了 → 完全顺着你的意图删）；
//   (B) 重复触发词（去掉零召回影响）；(C) 纯虚词触发词（如「不是」「怎么」，只会招来误触发、绝不承载真实意图——呼应 2026-06-28「是、不是」误触发事件）。
// 全程 model-free / 纯函数 / 可门禁：删完**当场用同一套召回口径复验**——改进前/后这条技能还会误命中几条考题，如实给残留
//   （去触发词解决不了的＝误命中来自技能名/说明、或它是常驻置顶技能，老实说、绝不假装修好）；没有可删的 → 老实回"暂无可自动改进"
//   （绝不为了"有产出"乱改技能本体 / 5g 从根源不引入噪声）。自动**改写技能指令正文 / 知识层**那种需模型生成的进化为后续里程碑，绝不在此假装具备（诚实边界）。

/** 把一句话截成"开头…"做人话回显（有界·绝不把整条长文塞进提示）。纯函数。 */
function ellipsize(s: string, n: number): string {
  const t = (s || '').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// 残留考题（改进后这条技能仍会误命中的）最多回显几条——有界回执，绝不把整库考题全量回传。
const EVOLUTION_RESIDUAL_PREVIEW = 5;

/** 自我进化提案里"删掉某条触发词"的一项（FR5）：删哪个、为什么删（人话）、归类 code 供门禁/前端图标。 */
export interface SkillEvolutionRemoval {
  /** 删的是哪条触发词（原样·保留大小写）。 */
  value: string;
  /** 为什么删（人话）：如「考题『…』说这句话不该触发它，但它因这条触发词整条命中了」。 */
  reason: string;
  /** 归类：false-trigger＝造成错例误触发 / duplicate＝重复 / stopword-only＝纯虚词。 */
  code: 'false-trigger' | 'duplicate' | 'stopword-only';
}
/** 自我进化提案（FR5 确认闸）：一份**待你确认**的确定性改进——删哪些触发词、改完触发词长啥样、复验前后还误命中几条考题。 */
export interface SkillEvolutionProposal {
  id: string;
  name: string;
  /** 有没有可应用的改进：true＝有（removals 非空·确认即生效）；false＝暂无（summary 给老实缘由）。 */
  actionable: boolean;
  /** 归类：'prune'＝有可删的触发词 / 'clean'＝触发词很干净无需改 / 'disabled'＝技能已停用（先启用再说）。 */
  kind: 'prune' | 'clean' | 'disabled';
  /** 一句话人话结论（含残留/常驻/自动触发关 等诚实说明）。 */
  summary: string;
  /** 拟删除的触发词清单（每条带缘由）；空＝无可删。 */
  removals: SkillEvolutionRemoval[];
  /** 应用后的新触发词串（确认时服务端会**重算**·不信任前端回传——单一事实来源）。 */
  nextTriggers: string;
  /** 复验（同一召回口径）：考题总数、改进前这条技能误命中几条、改进后还误命中几条、仍残留的考题原文（有界·最多列几条）。 */
  exam: { total: number; beforeHits: number; afterHits: number; residual: string[] };
}

/**
 * 生成"自我进化"提案（FR5 确认闸·纯函数·确定性·可门禁·model-free）：
 *  - skill＝当前技能本体；examTexts＝**本工作区**全部错例考题原文（"这句话不该触发任何技能"）；policy＝本角色自动触发策略；muted＝本技能是否被否决自动触发。
 *  - 与 autoTriggered 完全同口径判定"这条技能会不会被自动触发"：停用/被否决/自动触发关 → 任何情况都不触发；置顶 → 恒触发（无视触发词）；否则 score ≥ 阈值才触发。
 *  - 只删三类触发词（见上）；删完用"删后的克隆体"在同一口径下复验前后误命中数；afterHits 必 ≤ beforeHits（只删信号→分只减不增·单调）。
 *  - 绝不动技能名/说明/指令/知识/模板（那是技能的"本体"、改它＝改技能是什么，非本引擎职责）；没有可删的就老实回 actionable=false（绝不乱改凑产出）。
 */
export function proposeSkillEvolution(
  skill: Skill,
  examTexts: string[],
  policy: { enabled: boolean; minScore: number },
  muted: boolean,
): SkillEvolutionProposal {
  const base = { id: skill.id, name: skill.name };
  const phrases = splitTriggers(skill.triggers); // 原序·原大小写
  const min = Math.max(1, policy?.minScore || 1);
  const texts = (Array.isArray(examTexts) ? examTexts : []).map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean);

  // 停用：先启用再说（绝不在停用态下乱改）。
  if (!skill.enabled) {
    return { ...base, actionable: false, kind: 'disabled', summary: '这个技能当前已停用——先启用它，再来做触发词优化。', removals: [], nextTriggers: skill.triggers || '', exam: { total: texts.length, beforeHits: 0, afterHits: 0, residual: [] } };
  }

  // 与 autoTriggered 同口径：这条技能在某句话上会不会被"自动触发"。停用已在上方拦掉；被否决/自动触发关→恒不触发；置顶→恒触发；否则 score≥阈值。
  const canAutoFire = policy?.enabled === true && !muted;
  const firesOn = (s: Skill, t: string): boolean => {
    if (!canAutoFire) return false;
    if (s.pinned) return true;
    return scoreSkill(s, tokenize(t), t.toLowerCase()).score >= min;
  };

  // —— 收集要删的触发词（按下标标记·绝不按 value 误删同值的另一条）——
  const removals: SkillEvolutionRemoval[] = [];
  const remove: boolean[] = new Array(phrases.length).fill(false);

  // (B) 重复触发词（大小写不敏感）：保留首次出现，其余删（客观垃圾、删了零召回影响）。
  const seenLower = new Set<string>();
  phrases.forEach((p, i) => {
    const low = p.toLowerCase();
    if (seenLower.has(low)) {
      remove[i] = true;
      removals.push({ value: p, reason: '重复的触发词（去掉不影响召回）', code: 'duplicate' });
    } else seenLower.add(low);
  });

  // (C) 纯虚词触发词：长度≥2 但分词后无任何有信息量的 token（整条都是停用词，如「不是」「怎么」「可以」）——
  //     这类只会在任何句子里命中功能词、招来误触发，绝不承载真实意图。单字短语本就不参与短语命中(scoreSkill 要 length≥2)，留着无害、不动它。
  phrases.forEach((p, i) => {
    if (remove[i]) return;
    const trimmed = p.trim();
    if (trimmed.length >= 2 && tokenize(trimmed).length === 0) {
      remove[i] = true;
      removals.push({ value: p, reason: '纯虚词触发词（如「不是」「怎么」），只会招来误触发、删掉更稳', code: 'stopword-only' });
    }
  });

  // (A) 造成"错例考题"误触发的过宽触发词：仅当本技能确会被自动触发、且非置顶（置顶无视触发词、删了也没用）时才有意义。
  //     判据＝某条"本技能确实误触发了"的考题里，整条包含了某条触发短语（≥2 字）——那条触发词太宽泛（你的考题明说这句不该触发它）。
  if (canAutoFire && !skill.pinned) {
    for (const t of texts) {
      if (!firesOn(skill, t)) continue; // 这条考题本技能没误触发 → 跳过
      const low = t.toLowerCase();
      phrases.forEach((p, i) => {
        if (remove[i]) return;
        const pl = p.toLowerCase();
        if (pl.length >= 2 && low.includes(pl)) {
          remove[i] = true;
          removals.push({ value: p, reason: `考题「${ellipsize(t, 24)}」说这句话不该触发它，但它因触发词「${p}」整条命中了——这个触发词太宽泛。`, code: 'false-trigger' });
        }
      });
    }
  }

  // 应用后的新触发词串：原序保留未删的 phrase，用「、」连接（与 mergeSignals 同口径）。
  const survivors = phrases.filter((_, i) => !remove[i]);
  const nextTriggers = survivors.join('、');

  // —— 复验（同一召回口径）：用"删完触发词的克隆体"重跑全部考题，看本技能改进前/后各误命中几条 ——
  const after: Skill = { ...skill, triggers: nextTriggers || undefined };
  let beforeHits = 0;
  let afterHits = 0;
  const residual: string[] = [];
  for (const t of texts) {
    if (firesOn(skill, t)) beforeHits++;
    if (firesOn(after, t)) {
      afterHits++;
      if (residual.length < EVOLUTION_RESIDUAL_PREVIEW) residual.push(ellipsize(t, 40));
    }
  }

  const actionable = removals.length > 0;
  const kind: 'prune' | 'clean' = actionable ? 'prune' : 'clean';
  // —— 一句话结论（诚实）——
  let summary: string;
  if (!actionable) {
    if (skill.pinned && beforeHits > 0) {
      summary = '它是常驻(置顶)技能、会无视触发词恒被注入——这类误触发去触发词解决不了；要它不在这些句子里出现，请取消置顶或细化考题。';
    } else if (beforeHits > 0) {
      summary = '触发词本身没问题：这条技能在考题里的误命中来自技能名/说明里的词，去触发词解决不了——可改技能名/说明，或把这句话和真实意图的差异点设进考题。';
    } else if (!phrases.length) {
      summary = '这个技能还没设触发词，没什么可优化的；想让自动命中更准，建议补 2~3 个最能代表它的触发词。';
    } else {
      summary = '触发词很干净——没有重复、没有纯虚词，也没造成任何错例考题误触发，暂无可自动改进的地方。';
    }
  } else {
    const cleaned = beforeHits - afterHits;
    const fixedPart = cleaned > 0 ? `预计能消除 ${cleaned} 条考题的误触发` : '主要是清理冗余触发词';
    const why = skill.pinned ? '它是常驻(置顶)技能、会无视触发词' : '多半因技能名/说明里的词';
    const residualPart = afterHits > 0 ? `；还有 ${afterHits} 条考题它仍会误命中（${why}），那几条去触发词解决不了，需要你${skill.pinned ? '取消置顶' : '改技能名/说明'}或细化考题。` : '。';
    summary = `建议删掉 ${removals.length} 条触发词，${fixedPart}${residualPart}确认后会存为新版本，随时可在版本时间线回滚。`;
  }

  return { ...base, actionable, kind, summary, removals, nextTriggers, exam: { total: texts.length, beforeHits, afterHits, residual } };
}

// —————————————————————————————————————————————————————————————————————————————
// FR6 工作流自沉淀（US4 / Q2）：从「技能自动调用记录(audit)」里挖出反复一起出手的技能组合，主动提议合并成一个技能。
// 三个纯函数（确定性、可门禁）：workflowComboKey（稳定组合键）、mineWorkflows（挖掘）、mergeSkillsInput（合并成新技能输入）。
// —————————————————————————————————————————————————————————————————————————————

/** 一条「工作流合并提议」（FR6）：哪几个技能常被自动一起用、用过多少轮、最近一次何时。 */
