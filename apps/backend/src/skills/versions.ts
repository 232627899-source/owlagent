/**
 * 技能版本族（2026-08-24 从 skills/store.ts 等价拆出）：版本快照类型（SkillBackup/SkillBackupOrigin/留存策略）
 * ＋ 版本对比类型（SkillVersionField/Side/Compare·VERSION_DIFF_PREVIEW）＋ 变更摘要/逐字段对比/备份入区/自动清理
 * （summarizeChange·diffSkillVersions·pushBackup·applyRetention 等）。store.ts 原样再导出公共面（消费方路径不变·零回归）。
 */
import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { createLogger } from '../core/logger.js';
import { splitTriggers } from './match-core.js';
import type { Skill, UserSkills } from './store.js'; // 类型仅编译期引用（擦除后无运行期环）

/** 与 store 同口径的 id 生成（内联·避免运行期环依赖）。 */

const log = createLogger('skills-versions');
/**
 * 一条备份（＝旧版快照）的「来源」（FR5 §8.7 可读身份 origin）：让非技术用户一眼认出这版怎么来的。
 *  - manual-edit＝你手动编辑前的版本；import-overwrite＝导入覆盖前的版本；role-copy＝复制到本角色·覆盖前的版本；
 *  - admin-dispatch＝管理员下发/克隆覆盖前的版本（FR10 §12.3 跨用户下发，被下发用户侧旧版自动备份、可回滚）；
 *  - rollback＝回滚前的版本（FR5 §8.8「回到这个版本」：把旧版设回当前生效前，先把"当时的当前版"存这里，故当前版不丢、回滚可逆）；
 *  - knowledge-sync＝知识库同步刷新前的版本（FR7 §十：订阅的知识条目更新→自动/手动把最新正文刷进知识层前，先把旧知识层存这里，故同步可回滚、绝不悄悄覆盖丢失）。
 *  - chat-update＝经对话更新前的版本（2026-09-26：AI 经对话再存同名技能时更新已有那一份、不再多存一份，旧版进时间线可退回）。
 * 同一套「版本快照」机制复用于这几处，统一进同一条时间线（§8.8）。
 */
export type SkillBackupOrigin = 'manual-edit' | 'import-overwrite' | 'role-copy' | 'admin-dispatch' | 'rollback' | 'knowledge-sync' | 'evolve' | 'chat-update';
/** 各来源对应的「人话」缘由（§8.7 originDetail）：存进 reason，前端可直接展示；旧数据无 origin 时按 reason 兜底。 */
export const REASON_BY_ORIGIN: Record<SkillBackupOrigin, string> = {
  'manual-edit': '手动编辑前的版本',
  'import-overwrite': '导入覆盖前的版本',
  'role-copy': '复制到本角色·覆盖前的版本',
  'admin-dispatch': '管理员下发覆盖前的版本',
  rollback: '回滚前的版本',
  'knowledge-sync': '知识库同步刷新前的版本',
  // FR5 自我进化·确认闸（Q1「改进须你点确认才生效」）：你点确认应用「自我进化」改进（去掉过宽/脏触发词）之前的版本，随时可回滚。
  evolve: '自我进化优化前的版本',
  'chat-update': '经对话更新前的版本',
};
export interface SkillBackup {
  id: string;
  /** 被覆盖的原技能 id（恢复时可参考，但恢复一律新建一份、不强行占用旧 id）。 */
  skillId: string;
  name: string;
  category?: string;
  description?: string;
  /** 触发词快照（FR2）：旧版的触发词随版本一起留存，回滚/恢复时一并带回，绝不悄悄丢。 */
  triggers?: string;
  /** 示例问法快照（FR2「描述即触发」）：旧版的示例问法随版本一起留存，回滚/恢复时一并带回，绝不悄悄丢。 */
  examples?: string;
  /** 知识层快照（FR1 §六层能力包②）：旧版的厚知识正文随版本一起留存（十万字级也整本留），回滚/恢复时一并带回，绝不悄悄丢。 */
  knowledge?: string;
  /** 模板资源层快照（FR1 §六层能力包⑤）：旧版的「产出套版/范例」正文随版本一起留存，回滚/恢复时一并带回，绝不悄悄丢。 */
  templates?: string;
  /** 能力层快照（FR3 §六层能力包③）：旧版声明的「可调用系统能力」tag 列表随版本一起留存，回滚/恢复时一并带回，绝不悄悄丢。 */
  capabilities?: string[];
  /** 编排层快照（FR3 §六层能力包④）：旧版声明的「多步顺序编排」步骤随版本一起留存，回滚/恢复时一并带回，绝不悄悄丢。 */
  steps?: string[];
  prompt: string;
  enabled: boolean;
  pinned?: boolean;
  backedUpAt: number;
  /** 该版怎么来的（FR5 §8.7 可读身份）：手动编辑前 / 导入覆盖前 / 复制覆盖前。旧数据可能缺省。 */
  origin?: SkillBackupOrigin;
  /** 备份缘由「人话」（§8.7 originDetail，如「手动编辑前的版本」）；旧数据为机器串 'overwrite-import'。 */
  reason: string;
  /**
   * 一句话改动（FR5 §8.7 changeSummary）：自动生成的「这版被替换/编辑时改了什么」人话摘要（如「指令 1200→1500 字、改了说明」），
   * 让非技术用户在版本时间线上一眼看懂这版与下一版的差别；旧数据可能缺省（前端不显示该行即可）。
   */
  changeSummary?: string;
  /**
   * 版本「好认的名字」（FR5 §8.7 label「用户可改名」）：用户给这版起的别名（如「稳定版」「改对表格那版」）；
   * 为空时前端按技能名 / 来源兜底显示。系统不擅自写入，留给用户掌控。
   */
  label?: string;
  /** 收藏（标为基准/稳定版，FR5 §8.9）：收藏的备份默认不参与「一键清理」、也不会被软上限自动淘汰；用户仍可手动单删。 */
  starred?: boolean;
  /**
   * 版本「之后效果」指标快照（FR5 §8.7 metrics）：归档这一版（被手动编辑 / 导入覆盖 / 复制 / 下发 / 回滚替换）当时的真实累计用量——
   * useCount＝这一版被替换前累计被用过多少次、lastUsedAt＝最近一次使用时间。只快照「真实记录到的」用量（来自 recordUse）；
   * 成功率、被纠正、被投诉次数等需独立反馈闭环、当前无可信数据源，故绝不在此估算编造（诚实边界）。旧数据可能缺省。
   */
  metrics?: { useCount: number; lastUsedAt?: number };
}
export const MAX_BACKUPS = 200; // 备份区软上限：只留最近 N 条被覆盖的旧版，防长期使用无限堆积（收藏的不被自动淘汰）。

/**
 * 备份区自动清理策略（FR5 §8.9「可选自动清理，默认关」）：开启后超过 keepN 版就自动删最老的**非收藏**旧版，
 * 即便开启也**只删非当前、非收藏**（当前在用本体在 list、不在备份区，故天然受保护；收藏恒保留）。须用户显式开启。
 */
export interface SkillRetentionPolicy {
  enabled: boolean;
  /** 自动保留最近 N 版（非收藏）；0 表示只留收藏。 */
  keepN: number;
}
export const DEFAULT_RETENTION: SkillRetentionPolicy = { enabled: false, keepN: 20 };

function trimBackups(backups: SkillBackup[]): void {
  for (let i = backups.length - 1; i >= 0 && backups.length > MAX_BACKUPS; i--) {
    if (!backups[i]!.starred) backups.splice(i, 1);
  }
}
/** 「内容字段」快照（生成一句话改动用）：只看名称/分类/说明/触发词/示例问法/知识层/模板资源层/能力层/指令这几个内容字段；启停/置顶不算内容变化。 */
export type SkillContent = { name: string; category?: string; description?: string; triggers?: string; examples?: string; knowledge?: string; templates?: string; capabilities?: string[]; steps?: string[]; prompt: string };
/** 把一串触发短语括成人话清单（每条裹「」）：最多列 max 条，更多则「…等 N 个」——一句话改动里点名删/加了哪几个词又不至于刷屏（有界回执）。 */
function quoteList(items: string[], max = 4): string {
  const shown = items.slice(0, max).map((t) => `「${t}」`).join('');
  return items.length > max ? `${shown}等 ${items.length} 个` : shown;
}
/**
 * 多值字段（触发词 / 示例问法）前后两版的「逐条增删」——「一句话改动」(summarizeTriggerChange / summarizeExampleChange) 与「版本对比」(diffSkillVersions) 共用的**唯一**算法，绝不各算各的（同一逻辑只留一处）。
 * 触发词与示例问法本质都是「一串短语/句子」（分隔符同口径：换行/逗号/顿号/分号/竖线），故抽成字段无关的 signalDelta：
 * 用 splitTriggers 把两版拆成条目（与召回打分 / 自我进化删词完全同口径），按集合差算新增/删除：去重、保留首次出现序（prevList/nextList 为原序原大小写的完整两版清单）。
 */
function signalDelta(prevRaw?: string, nextRaw?: string): { prevList: string[]; nextList: string[]; added: string[]; removed: string[] } {
  const prevList = splitTriggers(prevRaw);
  const nextList = splitTriggers(nextRaw);
  const setA = new Set(prevList);
  const setB = new Set(nextList);
  return {
    prevList,
    nextList,
    added: [...new Set(nextList.filter((x) => !setA.has(x)))],
    removed: [...new Set(prevList.filter((x) => !setB.has(x)))],
  };
}
/**
 * 触发词改动的人话摘要（FR5 §8.7「一句话改了什么」）：点名**删/加了哪几条触发短语**，而非笼统一句「改了触发词」。共用 signalDelta 算增删：
 *   - 既删又加 →「触发词 ＋「新」 －「旧」」（与版本对比 UI 的 ＋／－ 同视觉口径，时间线"一句话"与对比"逐项"对得上）；
 *   - 只删 →「删除触发词「…」」（自我进化删过宽/脏触发词的主场景）；只加 →「新增触发词「…」」；
 *   - 短语集合没变（仅调了顺序/分隔符/去了重复项，有效触发短语一条没增减）→「调整了触发词」诚实兜底，绝不谎报删/加了哪条。
 */
function summarizeTriggerChange(prevTriggers?: string, nextTriggers?: string): string {
  const { added, removed } = signalDelta(prevTriggers, nextTriggers);
  if (added.length && removed.length) return `触发词 ＋${quoteList(added)} －${quoteList(removed)}`;
  if (removed.length) return `删除触发词${quoteList(removed)}`;
  if (added.length) return `新增触发词${quoteList(added)}`;
  return '调整了触发词';
}
/**
 * 示例问法改动的人话摘要（FR5 §8.7「一句话改了什么」）：与触发词同口径用 signalDelta 逐条算增删，但**示例是整句问法（往往很长）**，
 * 直接把整句裹进「一句话」会刷屏，故只报**条数增减**（点名几条、对得上版本对比里逐句的 ＋/－），把"具体哪几句"留给版本对比逐条看（有界回执）：
 *   - 既删又加 →「示例问法 ＋N 条 －M 条」（与版本对比 UI 的 ＋／－ 同视觉口径）；
 *   - 只删 →「删除 N 条示例问法」；只加 →「新增 N 条示例问法」；
 *   - 条目集合没变（仅调了顺序/分隔符/去重，有效示例一条没增减）→「调整了示例问法」诚实兜底，绝不谎报删/加了几条。
 */
function summarizeExampleChange(prevExamples?: string, nextExamples?: string): string {
  const { added, removed } = signalDelta(prevExamples, nextExamples);
  if (added.length && removed.length) return `示例问法 ＋${added.length} 条 －${removed.length} 条`;
  if (removed.length) return `删除 ${removed.length} 条示例问法`;
  if (added.length) return `新增 ${added.length} 条示例问法`;
  return '调整了示例问法';
}
/**
 * 自动生成「一句话改动」（FR5 §8.7 changeSummary）：对比旧版 prev 与替换它的新版 next，用人话讲清这版被替换/编辑时
 * 改了哪些内容字段，让非技术用户在版本时间线上一眼看懂。纯函数、确定性、可门禁。
 *  - 指令变化带字数增减（「指令 1200→1500 字」）；名称改动点名旧→新名；分类/说明改动点名；
 *  - 四个内容字段都没变（正常不该走到备份）→「内容未变（仅调整启用/置顶）」兜底，绝不留空白行误导。
 */
export function summarizeChange(prev: SkillContent, next: SkillContent): string {
  const parts: string[] = [];
  if (prev.name !== next.name) parts.push(`改名「${prev.name}」→「${next.name}」`);
  if ((prev.category || '') !== (next.category || '')) parts.push('改了分类');
  if ((prev.description || '') !== (next.description || '')) parts.push('改了说明');
  if ((prev.triggers || '') !== (next.triggers || '')) parts.push(summarizeTriggerChange(prev.triggers, next.triggers));
  if ((prev.examples || '') !== (next.examples || '')) parts.push(summarizeExampleChange(prev.examples, next.examples));
  if ((prev.knowledge || '') !== (next.knowledge || '')) parts.push(`知识 ${(prev.knowledge || '').length}→${(next.knowledge || '').length} 字`);
  if ((prev.templates || '') !== (next.templates || '')) parts.push(`模板 ${(prev.templates || '').length}→${(next.templates || '').length} 字`);
  if ((prev.capabilities || []).join('|') !== (next.capabilities || []).join('|')) parts.push(`系统能力 ${(prev.capabilities || []).length}→${(next.capabilities || []).length} 项`);
  // 编排层（FR3 §六层能力包④）：步骤可含 | 等任意标点，故用换行连接比较（与召回侧 sanitizeSteps 的换行分步同口径），绝不与步骤内容字符冲突。
  if ((prev.steps || []).join('\n') !== (next.steps || []).join('\n')) parts.push(`编排 ${(prev.steps || []).length}→${(next.steps || []).length} 步`);
  if (prev.prompt !== next.prompt) parts.push(`指令 ${prev.prompt.length}→${next.prompt.length} 字`);
  return parts.length ? parts.join('、') : '内容未变（仅调整启用/置顶）';
}

// —— FR5 §8.8 版本对比（「与当前版并排看 changeSummary」/ Q5「用户怎么区分哪个版本是哪个」）——
// 时间线上的「一句话改动」(summarizeChange) 告诉你"这版大致改了什么"；版本对比则把两版**逐字段并排摊开**，让你一眼看清每一项的差别。
// 二者**共用同一套内容字段与人话标签**（名称/分类/说明/触发词/示例问法/指令/知识层/模板资源层/能力层/编排层）——"一句话"与"逐项"对得上、绝不各说各话（同一逻辑只留一处）。
/** 对比里一个字段的差异呈现方式：text＝短文本整段对照（旧→新）；long＝长正文只给字数 + 开头有界预览（十万字不全量回传）；list＝有序清单逐项对照（A→B 新增/移除）。 */
export type SkillVersionFieldKind = 'text' | 'long' | 'list';
/** 版本对比里「一个内容字段」在两版的取值与是否变化（FR5 §8.8）。 */
export interface SkillVersionField {
  key: string;
  /** 人话标签（与 summarizeChange 同口径）：技能名/分类/说明/触发词/示例问法/指令/知识层/模板资源层/能力层/编排层。 */
  label: string;
  kind: SkillVersionFieldKind;
  changed: boolean;
  /** text：整段值；long：开头有界预览（≤ VERSION_DIFF_PREVIEW 字）。list 不用此字段。 */
  a?: string;
  b?: string;
  /** long＝字数；list＝条数。 */
  aLen?: number;
  bLen?: number;
  /** long：是否因超预览长度而只截了开头（完整内容请用「回滚 / 恢复」取回——诚实/有界，绝不假装把十万字都给了）。 */
  aTruncated?: boolean;
  bTruncated?: boolean;
  /** list：从 A 版到 B 版「新增 / 移除」的条目（有序、去重）。 */
  added?: string[];
  removed?: string[];
  /** list：两版完整清单（有界——能力是短 tag、编排步骤 ≤ MAX_STEPS×MAX_STEP_LEN，安全回传）。 */
  aList?: string[];
  bList?: string[];
}
/** 版本对比里「一侧版本」的可读身份（FR5 §8.7）：当前在用版 或 某条历史版本。 */
export interface SkillVersionSide {
  /** 这一侧的引用：'current:<skillId>'（当前在用版）或 一条备份 id（历史版本）。 */
  ref: string;
  /** 这一侧是「当前在用版」(current) 还是「某条历史版本」(backup)——前端据此标「当前使用中」，无需另存 isCurrent（单一事实来源）。 */
  kind: 'current' | 'backup';
  skillId: string;
  /** 展示名（备份优先用用户自定义名 label、否则技能名；当前版用技能名）。 */
  name: string;
  /** 当前版＝updatedAt；备份＝backedUpAt。 */
  when?: number;
  label?: string;
  origin?: SkillBackupOrigin;
  reason?: string;
  changeSummary?: string;
  starred?: boolean;
}
/** 版本对比结果（FR5 §8.8）：两侧可读身份 + 逐字段差异 + 变化项数。 */
export interface SkillVersionCompare {
  a: SkillVersionSide;
  b: SkillVersionSide;
  fields: SkillVersionField[];
  changedCount: number;
}
// 长正文（指令/知识/模板）对比时的开头预览上限字数：只给字数 + 开头预览，绝不把十万字知识全量回传（有界回执 / 诚实边界 / 与召回式注入「不全量」同口径）。
export const VERSION_DIFF_PREVIEW = 240;

/** 逐字段对比两版「内容字段」差异（FR5 §8.8）。纯函数、确定性、可门禁；字段与标签口径与 summarizeChange 完全一致。 */
export function diffSkillVersions(a: SkillContent, b: SkillContent): { fields: SkillVersionField[]; changedCount: number } {
  const head = (s: string) => (s.length > VERSION_DIFF_PREVIEW ? s.slice(0, VERSION_DIFF_PREVIEW) : s);
  const fields: SkillVersionField[] = [];
  // 短文本字段：整段对照（旧→新）。
  const text = (key: string, label: string, va?: string, vb?: string) => {
    const sa = va || '';
    const sb = vb || '';
    fields.push({ key, label, kind: 'text', changed: sa !== sb, a: sa, b: sb });
  };
  // 长正文字段（指令/知识/模板）：只回字数 + 开头有界预览，绝不全量回传。
  const long = (key: string, label: string, va?: string, vb?: string) => {
    const sa = va || '';
    const sb = vb || '';
    fields.push({
      key,
      label,
      kind: 'long',
      changed: sa !== sb,
      a: head(sa),
      b: head(sb),
      aLen: sa.length,
      bLen: sb.length,
      ...(sa.length > VERSION_DIFF_PREVIEW ? { aTruncated: true } : {}),
      ...(sb.length > VERSION_DIFF_PREVIEW ? { bTruncated: true } : {}),
    });
  };
  // 清单字段（能力层/编排层）：逐项对照 + A→B 新增/移除（顺序敏感判变化，与 summarizeChange 同口径）。
  const list = (key: string, label: string, va?: string[], vb?: string[]) => {
    const la = va || [];
    const lb = vb || [];
    const setA = new Set(la);
    const setB = new Set(lb);
    fields.push({
      key,
      label,
      kind: 'list',
      changed: JSON.stringify(la) !== JSON.stringify(lb),
      aLen: la.length,
      bLen: lb.length,
      aList: la,
      bList: lb,
      added: lb.filter((x) => !setA.has(x)),
      removed: la.filter((x) => !setB.has(x)),
    });
  };
  // 多值短语字段（触发词 / 示例问法，FR5 §8.8）：拆成条目逐条对照 + ＋/－（共用 signalDelta——与"一句话改动"同一处算增删，逐项与一句话对得上）。
  // 但「是否改了」按**原串**判定（va !== vb），与 summarizeChange 同口径：分隔符/顺序/去重这类即便条目集合没变也算动过、标「已改」（此时无 ＋/－ 项、两侧清单一致，对应一句话的「调整了触发词/示例问法」），绝不一边说变了一边说没变。
  const signalField = (key: string, label: string, va?: string, vb?: string) => {
    const d = signalDelta(va, vb);
    fields.push({
      key,
      label,
      kind: 'list',
      changed: (va || '') !== (vb || ''),
      aLen: d.prevList.length,
      bLen: d.nextList.length,
      aList: d.prevList,
      bList: d.nextList,
      added: d.added,
      removed: d.removed,
    });
  };
  text('name', '技能名', a.name, b.name);
  text('category', '分类', a.category, b.category);
  text('description', '说明', a.description, b.description);
  signalField('triggers', '触发词', a.triggers, b.triggers);
  signalField('examples', '示例问法', a.examples, b.examples);
  long('prompt', '指令', a.prompt, b.prompt);
  long('knowledge', '知识层', a.knowledge, b.knowledge);
  long('templates', '模板资源层', a.templates, b.templates);
  list('capabilities', '能力层', a.capabilities, b.capabilities);
  list('steps', '编排层', a.steps, b.steps);
  return { fields, changedCount: fields.filter((f) => f.changed).length };
}
/**
 * 把某技能的「旧版」快照压进该用户的备份区（FR5 §8.7「版本快照＋可读身份」的统一入口）。
 * 三处来源（手动编辑前 / 导入覆盖前 / 复制覆盖前）都走这一处，确保口径一致、只留一份逻辑（改一处先摸全链）。
 * 入区即 unshift（最新在前），并按软上限裁剪非收藏旧版。prev 必须是「将被替换/编辑掉的那一版」当前值；
 * next 是「替换它的新版内容」，用于自动算出 changeSummary（一句话改动），让时间线看得懂（§8.7）。
 */
export function pushBackup(u: UserSkills, prev: Skill, origin: SkillBackupOrigin, now: number, next: SkillContent): void {
  const backups = (u.backups ||= []);
  backups.unshift({
    id: newId(),
    skillId: prev.id,
    name: prev.name,
    ...(prev.category ? { category: prev.category } : {}),
    ...(prev.description ? { description: prev.description } : {}),
    ...(prev.triggers ? { triggers: prev.triggers } : {}),
    ...(prev.examples ? { examples: prev.examples } : {}),
    ...(prev.knowledge ? { knowledge: prev.knowledge } : {}),
    ...(prev.templates ? { templates: prev.templates } : {}),
    ...(prev.capabilities?.length ? { capabilities: prev.capabilities } : {}),
    ...(prev.steps?.length ? { steps: prev.steps } : {}),
    prompt: prev.prompt,
    enabled: prev.enabled,
    ...(prev.pinned ? { pinned: true } : {}),
    backedUpAt: now,
    origin,
    reason: REASON_BY_ORIGIN[origin],
    changeSummary: summarizeChange(prev, next),
    // 之后效果·用量快照（§8.7 metrics）：把"被归档这一版"的真实累计用量留下来，供时间线展示"这版被用过多少次"。只取真实记录到的值，绝不编造。
    metrics: { useCount: prev.useCount || 0, ...(prev.lastUsedAt ? { lastUsedAt: prev.lastUsedAt } : {}) },
  });
  trimBackups(backups);
}
/** 一条备份的近似占用字节（FR5 §8.9「释放多少空间」）：JSON 序列化长度，作"约 X"展示用，不强求精确。 */
export function backupBytes(b: SkillBackup): number {
  try {
    return Buffer.byteLength(JSON.stringify(b), 'utf8');
  } catch {
    return (b.prompt?.length || 0) + (b.name?.length || 0);
  }
}
/**
 * 按用户的自动清理策略（FR5 §8.9）就地淘汰多余旧版：策略关闭或无备份则不动；开启时**只删非收藏**、保留最近 keepN 个非收藏，
 * 收藏的恒保留且不占名额（当前在用本体不在备份区、天然受保护）。原地改 u.backups（newest-first），删了就真删、释放空间，并留痕审计。
 * 返回真删条数与约释放字节（供回执/审计）。
 */
export function applyRetention(u: UserSkills, username: string): { removed: number; freed: number } {
  const pol = u.retentionPolicy;
  if (!pol?.enabled || !u.backups?.length) return { removed: 0, freed: 0 };
  const keep = Math.max(0, Math.floor(pol.keepN || 0));
  const survivors: SkillBackup[] = [];
  let kept = 0;
  let removed = 0;
  let freed = 0;
  for (const b of u.backups) {
    // newest-first：收藏恒留、不占名额；其余按时间新→旧保留 keepN 个，超出的最老非收藏自动淘汰（绝不碰收藏）。
    if (b.starred) {
      survivors.push(b);
      continue;
    }
    if (kept < keep) {
      kept++;
      survivors.push(b);
      continue;
    }
    removed++;
    freed += backupBytes(b);
  }
  if (removed > 0) {
    u.backups = survivors;
    log.info('备份自动清理(retentionPolicy)', { user: username, removed, freed, keepN: keep });
  }
  return { removed, freed };
}
