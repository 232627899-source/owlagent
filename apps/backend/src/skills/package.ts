/**
 * 技能导出/导入/复制族（2026-08-25 从 skills/store.ts 等价拆出·第三族）：
 * 技能包序列化（toPackageSkills/exportAllSkills/exportManySkills/previewImportItems·dry-run 分类）、
 * §11.4 统一导入管道（importWithResolutionInto·新增/覆盖(旧版自动备份)/跳过/都留/相同略过）、
 * 复制与下发的共享件（buildSkillCopyItem/serializeSkillsFrom/buildDispatchItems），
 * 及能力层白名单与规整件（SKILL_CAPABILITIES/sanitizeCapabilities/sanitizeSteps）与小件（skillSig/empty/MAX_*）。
 * store.ts 保留公开方法薄包装（消费方面不变）并原样再导出公开常量（SKILL_CAPABILITIES/MAX_STEPS/MAX_STEP_LEN）；
 * 类型按 versions.ts 先例编译期引用（无运行期环）。
 */
import { createHash } from 'node:crypto';
import { clampStr, newId } from '../core/strbits.js';
import { pushBackup, applyRetention } from './versions.js';
import { sanitizeFlowLinks } from './assets.js'; // 技能带东西（2026-09-21）：关联流程随包
// 调用期读 store 的公开常量（函数体内才引用·模块级无求值·环形安全——与引擎族「运行期读写」同一条）。
import { SKILLS_PKG_KIND, SKILLS_PKG_VERSION, MAX_TRIGGERS, MAX_EXAMPLES, MAX_KNOWLEDGE, MAX_TEMPLATES } from './store.js';
import type {
  Skill,
  SkillInput,
  UserSkills,
  SkillBackupOrigin,
  SkillConflictResolution,
  SkillImportResolution,
  SkillImportDetail,
  SkillImportPreview,
  SkillImportPreviewItem,
  SkillsPackage,
  SkillPackItem,
} from './store.js'; // 类型仅编译期引用（擦除后无运行期环）

export const MAX_NAME = 40;
export const MAX_CATEGORY = 24;
export const MAX_DESC = 200;

export const MAX_PROMPT = 12000;

export const MAX_STEPS = 20;
// 每一步指令文本上限：一步是一句「先做什么」的祈使指令、不是长正文；300 字足够，过长截断防溢出。前端输入上限 MAX_STEP_LEN 须 == 此值（5e 串接对齐），由源码门禁钉死。
export const MAX_STEP_LEN = 300;

/**
 * 能力层白名单（FR3 §六层能力包③「能力层：脚本/工具/命令·真能干活」/ 需求文档 FR3「工具类✓直接映射复用」+ 开发文档 §1.1「引擎已有大量确定性工具」）。
 * 每个 tag 对应**引擎已经具备**的一个确定性能力（见 engine/owlagent_engine/tools.py）——技能声明它＝注入一行"该直接调用此能力"的指引，
 * 引导 AI 真去产出可直接用的成品（US1/US2「真干活」），而**不**新增任何权限、**不**改执行链。
 * 刻意只收"产出类/检索类"安全能力：run_command（跑命令）/ operate_computer（操作电脑）/ 文件删改 / 浏览器自动化等危险能力**绝不**进此白名单——
 * 那些动作各自走安全确认，绝不因一条技能声明就放行（安全先行 / 5g 从根源不引入）。非白名单 tag 一律丢弃，绝不注入空壳能力（不偷懒不假装）。
 * label 同时供前端复选框展示——前端不再各写一份，统一从 GET /api/skills/capabilities 取（同一逻辑只留一处）。
 */
export const SKILL_CAPABILITIES: ReadonlyArray<{ tag: string; label: string }> = [
  { tag: 'make_document', label: '制作文档（Word / Excel / PPT）' },
  { tag: 'make_image', label: '生成图片 / 配图' },
  { tag: 'make_video', label: '生成视频' },
  { tag: 'make_speech', label: '生成语音 / 配音' },
  { tag: 'make_music', label: '生成音乐' },
  { tag: 'translate_pdf', label: '翻译 PDF（保留版式）' },
  { tag: 'transform_document', label: '转换 / 改写文档' },
  { tag: 'make_knowledge_base', label: '汇编知识库长文（十万字级）' },
  { tag: 'web_search', label: '联网搜索' },
  { tag: 'web_fetch', label: '抓取网页内容' },
  { tag: 'find_leads', label: '查线索 / 抓客户联系方式' },
  { tag: 'organize_materials', label: '整理微信资料' },
];
// tag → 展示名（注入指引行与门禁共用）。
// 必须留在本模块（与 SKILL_CAPABILITIES 同处）：store.ts 模块级若握这份 Map，当入口先加载本模块时
// 循环引用会让 store 在求值期碰到未初始化的 SKILL_CAPABILITIES（TDZ 崩）——放这里后 store 只在方法运行期用，两条加载序都安全。
export const CAP_LABEL = new Map(SKILL_CAPABILITIES.map((c) => (c.label ? [c.tag, c.label] : [c.tag, c.tag])));
// tag → 规范顺序下标：sanitize 后按目录顺序输出，使版本比较、展示、导入导出口径稳定（同一组能力恒等同一序列）。
const CAP_ORDER = new Map(SKILL_CAPABILITIES.map((c, i) => [c.tag, i]));
/**
 * 规整能力声明：入参可为数组或逗号/换行分隔串；只保留白名单内 tag、去重、按目录规范顺序输出。
 * 非白名单 / 空 / 非串项一律丢弃（绝不注入编造能力）；规整后无有效项 → 返回 undefined（与"没声明"同义，不落空数组）。
 */

export function sanitizeCapabilities(v: unknown): string[] | undefined {
  let raw: unknown[] = [];
  if (Array.isArray(v)) raw = v;
  else if (typeof v === 'string') raw = v.split(/[\n,，、;；|]+/);
  const picked = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (tag && CAP_ORDER.has(tag)) picked.add(tag);
  }
  if (!picked.size) return undefined;
  return [...picked].sort((a, b) => (CAP_ORDER.get(a) ?? 0) - (CAP_ORDER.get(b) ?? 0));
}

/**
 * 规整「多步编排」声明（FR3 §六层能力包④ / composite 顺序编排）：入参可为数组或**换行**分隔串；逐条 trim、丢空行、
 * 每条截到 MAX_STEP_LEN，最多保留 MAX_STEPS 步（超出截尾——顺序在前者优先）。规整后无有效步 → 返回 undefined（与"没声明"同义，不落空数组）。
 * 只按**换行**分步（一步内可含逗号/顿号等正常标点，绝不像触发词那样按逗号误拆成两步）。纯函数、确定性、可门禁。
 */
export function sanitizeSteps(v: unknown): string[] | undefined {
  let raw: unknown[] = [];
  if (Array.isArray(v)) raw = v;
  else if (typeof v === 'string') raw = v.split(/\r?\n/);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!t) continue;
    out.push(t.length > MAX_STEP_LEN ? t.slice(0, MAX_STEP_LEN) : t);
    if (out.length >= MAX_STEPS) break;
  }
  return out.length ? out : undefined;
}



export function empty(): UserSkills {
  return { list: [] };
}

/**
 * 导入去重签名＝**名称（不分大小写）＋ 指令内容指纹**。
 * 关键：判重看「内容」而非只看名字——名字相同但指令不同＝两个不同的技能，都要装进来（用户 2026-06-25「一个不少」，
 * 修复「同名就被当重复挡掉、少导入一个」的真 bug）；只有「连指令都一字不差」才算真重复、才跳过（这样同一个包重复导入不翻倍）。
 * 指令哈希化：内容再长签名也定长，去重 Set 内存有界。
 */
export function skillSig(name: string, prompt: string): string {
  return name.trim().toLowerCase() + '\x00' + createHash('sha1').update(prompt).digest('hex');
}



/** 技能 → 包内条目投影（剥离 id/时间/用量，只留可复用本体）——导出/复制/下发三处共用同一处（评审复用项归一）。 */
export function toPackItem(s: Skill): SkillPackItem {
  return {
    name: s.name,
    ...(s.category ? { category: s.category } : {}),
    ...(s.description ? { description: s.description } : {}),
    ...(s.triggers ? { triggers: s.triggers } : {}),
    ...(s.examples ? { examples: s.examples } : {}),
    ...(s.knowledge ? { knowledge: s.knowledge } : {}),
    ...(s.templates ? { templates: s.templates } : {}),
    ...(s.capabilities?.length ? { capabilities: s.capabilities } : {}),
    ...(s.steps?.length ? { steps: s.steps } : {}),
    ...(s.flows?.length ? { flows: s.flows } : {}), // 带东西（2026-09-21）：关联流程随包（id + 名字快照）；附带文件只带元数据（文件本体不进包·导入端解析不到就不认）
    ...(s.assets?.length ? { assets: s.assets } : {}),
    prompt: s.prompt,
    enabled: s.enabled,
    ...(s.pinned ? { pinned: true } : {}),
  };
}

export function toPackageSkills(src: Skill[]): SkillsPackage {
    const items: SkillPackItem[] = src.map(toPackItem);
    return { kind: SKILLS_PKG_KIND, version: SKILLS_PKG_VERSION, exportedAt: Date.now(), count: items.length, items };
  }

  /** 一键批量导出：把该用户全部技能导成固定格式技能包（剥离 id/时间/用量，只留可复用本体）。 */
export function exportAllSkills(u: { list: Skill[] }): SkillsPackage {
  return toPackageSkills(u.list);
}

  /**
   * 选择性导出（FR9 §11.3）：只导出 ids 列表里的技能 → 一个技能包。
   *  - **保持用户列表里的原顺序**（不按传入 ids 的先后），稳定可预期、与全量导出口径一致；
   *  - ids 自动去重、非字符串项忽略、不存在的 id 静默跳过；空 ids → 空包（count 0，前端在"未勾选"时本就该拦截、不至误导出）；
   *  - exportAll 等价于本方法 ids=全部。
   */
export function exportManySkills(u: { list: Skill[] }, ids: string[]): SkillsPackage {
  const want = new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string'));
  return toPackageSkills(u.list.filter((s) => want.has(s.id)));
}

  /**
   * 导入预扫描（dry-run，FR9 §11.4）：**只读、绝不改库**，把待导入条目逐条分类，产出冲突清单供前端裁决。
   *  - new：当前工作区没有同名技能 → 直接新增；
   *  - identical：同名且指令一字不差 → 自动略过（无需处理）；
   *  - conflict：同名但指令不同 → 需用户选「覆盖/跳过/都留」；
   *  - invalid：名称或指令为空 → 非法、跳过。
   * 匹配口径＝技能名（同一工作区内，不分大小写）；内容 sha1 仅用于判 identical/conflict。
   */
export function previewImportItems(u: { list: Skill[] }, items: unknown): SkillImportPreview {
    const arr = Array.isArray(items) ? items : [];
    const byName = new Map<string, Skill>();
    for (const s of u.list) byName.set(s.name.trim().toLowerCase(), s); // 同名取列表里第一个（list 先进的优先）
    const out: SkillImportPreviewItem[] = [];
    const counts = { new: 0, identical: 0, conflict: 0, invalid: 0 };
    const conflictNames = new Set<string>();
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') {
        out.push({ name: '', status: 'invalid' });
        counts.invalid++;
        continue;
      }
      const it = raw as SkillInput;
      const name = clampStr(it.name, MAX_NAME);
      const prompt = clampStr(it.prompt, MAX_PROMPT);
      const category = clampStr(it.category, MAX_CATEGORY) || undefined;
      const description = clampStr(it.description, MAX_DESC) || undefined;
      if (!name || !prompt) {
        out.push({ name, ...(category ? { category } : {}), ...(description ? { description } : {}), status: 'invalid' });
        counts.invalid++;
        continue;
      }
      const exist = byName.get(name.trim().toLowerCase());
      if (!exist) {
        out.push({ name, ...(category ? { category } : {}), ...(description ? { description } : {}), status: 'new', incomingLen: prompt.length });
        counts.new++;
      } else if (skillSig(exist.name, exist.prompt) === skillSig(name, prompt)) {
        out.push({ name, ...(category ? { category } : {}), ...(description ? { description } : {}), status: 'identical', existingLen: exist.prompt.length, incomingLen: prompt.length });
        counts.identical++;
      } else {
        out.push({ name, ...(category ? { category } : {}), ...(description ? { description } : {}), status: 'conflict', existingLen: exist.prompt.length, incomingLen: prompt.length });
        counts.conflict++;
        conflictNames.add(name);
      }
    }
    return { items: out, counts, conflictNames: [...conflictNames] };
  }

  /**
   * 带冲突裁决的批量导入（FR9 §11.4 落地核心）。无数量上限、一次落盘。
   *  - 非法（名称/指令为空）→ invalid；
   *  - 与既有/本批已导入**名称相同且指令一字不差** → identicalSkipped（自动略过、不翻倍）；
   *  - 同名但指令不同 → 按裁决处置：
   *      · overwrite：**先把被覆盖的旧版整本存入备份区**（reason='overwrite-import'，可回滚），再就地替换其本体（保留 id/createdAt、更新 updatedAt）→ overwritten；
   *      · skip：跳过不导 → skipped；
   *      · keep：新建一份副本、旧的原样保留（两者都留）→ kept；
   *  - 无同名 → 新建 → added。
   * 裁决来源：resolution.perName[技能名] 优先；否则 resolution.default（缺省 'keep' ＝旧行为「都留」）。
   * 全部重新生成 id 与时间戳（导入＝本机新建；overwrite 复用既有 id 故不在此列）。
   */
export function importWithResolutionInto(
  u: UserSkills,
  username: string,
  items: unknown,
  resolution?: SkillImportResolution,
  /** 覆盖既有时旧版备份的来源标签（§8.7）：导入＝'import-overwrite'（默认）；角色间复制走 copySkill 时传 'role-copy'。 */
  originForOverwrite: SkillBackupOrigin = 'import-overwrite',
): { res: SkillImportDetail; changed: boolean } {
    const res: SkillImportDetail = { added: 0, overwritten: 0, skipped: 0, kept: 0, identicalSkipped: 0, invalid: 0 };
    const arr = Array.isArray(items) ? items : [];
    if (!username || !arr.length) return { res, changed: false };
    const def: SkillConflictResolution = resolution?.default || 'keep';
    const perName = resolution?.perName || {};

    const sigs = new Set(u.list.map((s) => skillSig(s.name, s.prompt)));
    const now = Date.now();
    const created: Skill[] = [];
    let changed = false;
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') {
        res.invalid++;
        continue;
      }
      const it = raw as SkillInput;
      const name = clampStr(it.name, MAX_NAME);
      const prompt = clampStr(it.prompt, MAX_PROMPT);
      if (!name || !prompt) {
        res.invalid++;
        continue;
      }
      const cat = clampStr(it.category, MAX_CATEGORY) || undefined;
      const desc = clampStr(it.description, MAX_DESC) || undefined;
      const trig = clampStr(it.triggers, MAX_TRIGGERS) || undefined;
      const exs = clampStr(it.examples, MAX_EXAMPLES) || undefined;
      const know = clampStr(it.knowledge, MAX_KNOWLEDGE) || undefined;
      const tmpl = clampStr(it.templates, MAX_TEMPLATES) || undefined;
      const caps = sanitizeCapabilities(it.capabilities); // 能力层（FR3）：过白名单、去重、规范序；非法 tag 丢弃 → undefined
      const steps = sanitizeSteps(it.steps); // 编排层（FR3 §六层能力包④）：截尾/限长/去空；无有效步 → undefined
      const flows = sanitizeFlowLinks(it.flows); // 带东西（2026-09-21）：关联流程随包导入（名字快照·目标机没这条流程时模型按名跑不到会如实报）；附带文件本体不进包，不导入
      const enabled = it.enabled === undefined ? true : !!it.enabled;
      const pinnedIn = !!it.pinned;
      const sig = skillSig(name, prompt);
      if (sigs.has(sig)) {
        // 与既有或本批已导入「名称＋指令」完全一致 → 自动略过（无需处理）。
        res.identicalSkipped++;
        continue;
      }
      const existingIdx = u.list.findIndex((s) => s.name.trim().toLowerCase() === name.trim().toLowerCase());
      if (existingIdx < 0) {
        // 无同名 → 新增。
        const s: Skill = {
          id: newId(),
          name,
          ...(cat ? { category: cat } : {}),
          ...(desc ? { description: desc } : {}),
          ...(trig ? { triggers: trig } : {}),
          ...(exs ? { examples: exs } : {}),
          ...(know ? { knowledge: know } : {}),
          ...(tmpl ? { templates: tmpl } : {}),
          ...(caps ? { capabilities: caps } : {}),
          ...(steps ? { steps } : {}),
          ...(flows ? { flows } : {}),
          prompt,
          enabled,
          ...(pinnedIn ? { pinned: true } : {}),
          createdAt: now,
          updatedAt: now,
        };
        created.push(s);
        sigs.add(sig);
        res.added++;
        continue;
      }
      // 同名但内容不同 → 冲突，按裁决处置。
      const how: SkillConflictResolution = perName[name] || def;
      if (how === 'skip') {
        res.skipped++;
        continue;
      }
      if (how === 'overwrite') {
        const cur = u.list[existingIdx];
        const oldSig = skillSig(cur.name, cur.prompt);
        // 先备份旧版（可回滚，§8.7 统一入口），再就地替换本体（保留 id/createdAt）；next＝即将写入的新内容，用于算「一句话改动」。
        pushBackup(u, cur, originForOverwrite, now, { name, ...(cat ? { category: cat } : {}), ...(desc ? { description: desc } : {}), ...(trig ? { triggers: trig } : {}), ...(exs ? { examples: exs } : {}), ...(know ? { knowledge: know } : {}), ...(tmpl ? { templates: tmpl } : {}), ...(caps ? { capabilities: caps } : {}), ...(steps ? { steps } : {}), prompt });
        cur.name = name;
        if (cat) cur.category = cat; else delete cur.category;
        if (desc) cur.description = desc; else delete cur.description;
        if (trig) cur.triggers = trig; else delete cur.triggers;
        if (exs) cur.examples = exs; else delete cur.examples;
        if (know) cur.knowledge = know; else delete cur.knowledge;
        if (tmpl) cur.templates = tmpl; else delete cur.templates;
        if (caps) cur.capabilities = caps; else delete cur.capabilities;
        if (steps) cur.steps = steps; else delete cur.steps;
        cur.prompt = prompt;
        cur.enabled = enabled;
        if (pinnedIn) cur.pinned = true; else delete cur.pinned;
        cur.updatedAt = now;
        sigs.delete(oldSig);
        sigs.add(sig);
        res.overwritten++;
        changed = true;
        continue;
      }
      // how === 'keep'：两者都留——新建一份副本，旧的原样保留。
      const s: Skill = {
        id: newId(),
        name,
        ...(cat ? { category: cat } : {}),
        ...(desc ? { description: desc } : {}),
        ...(trig ? { triggers: trig } : {}),
        ...(exs ? { examples: exs } : {}),
        ...(know ? { knowledge: know } : {}),
        ...(tmpl ? { templates: tmpl } : {}),
        ...(caps ? { capabilities: caps } : {}),
        ...(steps ? { steps } : {}),
        prompt,
        enabled,
        ...(pinnedIn ? { pinned: true } : {}),
        createdAt: now,
        updatedAt: now,
      };
      created.push(s);
      sigs.add(sig);
      res.kept++;
    }
    if (created.length) {
      u.list.unshift(...created); // 导入的新技能浮到最前，保持包内顺序
      changed = true;
    }
    // 新增备份后（覆盖式导入/复制给其他角色都走这里），按用户自动清理策略淘汰多余旧版（默认关＝不动；只删非收藏）。
    if (applyRetention(u, username).removed > 0) changed = true;
    return { res, changed };
  }

  /**
   * 一键批量导入（向后兼容封装）：维持旧回执口径（导入/重复跳过/非法），内部委托给 importWithResolution（默认「都留」）。
   *  - 旧语义＝同名但内容不同照常装入（都留）、连指令一字不差才跳过、绝不覆盖既有 —— 与 default:'keep' 完全等价；
   *  - imported = 新增(added) + 都留(kept)；skippedDup = 相同略过(identicalSkipped)；skippedInvalid = invalid。
   * 既有调用方 / 门禁不受 §11.4 升级影响。
   */
export function importManySkills(u: UserSkills, username: string, items: unknown): { res: SkillImportDetail; changed: boolean } {
  return importWithResolutionInto(u, username, items, { default: 'keep' });
}

  /**
   * 一键把某技能复制给「同一用户的另一个角色工作区」（FR10 §12.2）：在目标工作区新建一个**独立副本**——
   * 重新分配 id、用量清零、内容（名称/分类/说明/指令/启停/置顶）照搬；之后副本与源各自独立、互不影响
   * （走"复制副本"而非"共享引用"，对应用户决策）。
   * 复用 §11.4 同名冲突策略与备份：目标已有同名技能时按 resolution 处置——覆盖(旧版自动备份、可回滚)/跳过/都留；
   * 「名称＋指令完全相同」自动略过。返回与导入一致的明细回执（新增/覆盖/跳过/都留/相同略过/非法）。
   * 源技能不存在 → 返回 null（路由据此回 404）。fromKey 与 toKey 是否同一工作区由调用方（路由）把关。
   */
export function buildSkillCopyItem(src: Skill): SkillInput {
    // 序列化成一条"可复用本体"（与导出包内 item 同口径），交给统一导入管道落到目标工作区。
    return toPackItem(src);
  }

  /**
   * 序列化某工作区里指定的多条技能为「可复用本体」数组（剥离 id/时间/用量，与导出包内 item 同口径）。
   * 找不到的 id 静默跳过（按目标侧不存在处理，绝不中断整批）。供管理员批量下发 / 整档克隆复用同一入口。
   */
export function serializeSkillsFrom(getSkill: (id: string) => Skill | undefined, skillIds: string[]): SkillInput[] {
    const out: SkillInput[] = [];
    for (const id of skillIds) {
      const src = getSkill(id);
      if (!src) continue;
      out.push(toPackItem(src));
    }
    return out;
  }

  /**
   * 管理员·跨用户批量下发（FR10 §12.3）：把源工作区里**指定的多条技能**一次性复制到目标工作区，各生成独立副本——
   * 重新分配 id、用量清零、内容（名称/分类/说明/指令/启停/置顶）照搬；下发后副本与源各自独立、互不影响。
   * 走 §11.4 统一导入管道（importWithResolution，origin='admin-dispatch'）：目标已有同名技能时按 resolution 处置
   * （覆盖→旧版自动进**被下发用户自己的**备份区可回滚 / 跳过 / 都留；名称＋指令完全相同自动略过）。
   * 找不到的 skillId 静默跳过；一条都没命中 → 返回空明细（全 0），绝不报错中断。
   * fromKey/toKey 的归属与"仅管理员可用"由调用方（路由）把关。返回与导入一致的明细回执。
   */
export function dispatchSkills(
  u: UserSkills,
  username: string,
  getSkill: (id: string) => Skill | undefined,
  skillIds: string[],
  resolution?: SkillImportResolution,
): { res: SkillImportDetail; changed: boolean } {
  const items = serializeSkillsFrom(getSkill, Array.isArray(skillIds) ? skillIds : []);
  return importWithResolutionInto(u, username, items, resolution, 'admin-dispatch');
}


