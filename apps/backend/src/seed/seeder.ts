import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { fixSkillStepRefs, loadStepFixes, refreshChiefWording } from './v8-fixes.js'; // v8 迁移（2026-09-24 自检 P06/P12）
import { fixChiefKbTitles, loadKbTitleFixes } from './v9-fixes.js'; // v9 迁移（2026-09-30 自检 F-13·首席资料库重名标题）
import { createLogger } from '../core/logger.js';
import { PersonaStore, DEFAULT_ROLE_NAME } from '../personas/store.js';
import { MemoryStore, type MemoryKind } from '../memory/store.js';
import { KnowledgeStore } from '../knowledge/store.js';
import { SkillsStore, type Skill } from '../skills/store.js';

/**
 * 模块 A · 出厂播种器（开发文档 §三 / §3.3–3.4）。
 *
 * 把 `apps/backend/seed/` 下的静态种子资产（八大角色「记忆 / 知识库 / 技能」三件套 + 角色定义）按各 store 的口径
 * **幂等**落库。八大角色 = 首席（=默认角色，工作区＝用户名，承载既有数据、零迁移）+ 七位专家（各自独立工作区 r:<id>）。
 *
 * 幂等三铁律（开发文档 §3.3）：
 *   ① 已装不重复——每条种子带稳定 seedId，记进 seed-state.json；已记录的绝不再播。
 *   ② 改过不覆盖——只新增从未播过的 seedId，绝不触碰用户已有条目；连「默认角色」也只在仍是出厂原样时才写（用户改过就让路）。
 *   ③ 删过不复活——seedId 一旦记进 seed-state，即使用户随后删除该条目，也绝不补回（记录在 seed-state，不看条目是否还在）。
 * seedVersion 让后续可持续增量补发新角色/新技能而不毁数据。
 *
 * 部署策略（开发文档 §3.4）：本地桌面版首启 heavyInit 给默认管理员播；云端管理员启动时播、每个普通用户首登时播——
 *   两条路共用本文件 `seedForAccount` 这**一个**函数（单点收口，绝不各写一份）。
 *
 * 设计铁律：异步、不阻塞启动、任何异常都吞掉（绝不连累主服务）；**复用 bootstrap 已建的 store 实例**
 *   （KnowledgeStore 是「单例唯一写者 + 内存缓存」，绝不可另建第二个写者，否则缓存与盘不一致）。
 */

const log = createLogger('seed');
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** 种子资产目录：镜像 models/ 的随包只读方式。src/seed/ 与 dist/seed/ 都在 apps/backend 下两级，故 `../../seed` 两端一致。 */
export function seedDir(): string {
  return process.env.OWLAGENT_SEED_DIR
    ? path.resolve(process.env.OWLAGENT_SEED_DIR)
    : path.resolve(moduleDir, '..', '..', 'seed');
}

// —— 种子资产的形状（与 build_seed.py 产出对齐）——
interface SeedManifest {
  seedVersion: number;
  roleCount?: number;
  counts?: { memory?: number; knowledge?: number; skills?: number };
}
interface SeedPersona {
  seedId: string;
  id: string;
  name: string;
  prompt: string;
  isChief?: boolean;
  isDefault?: boolean;
  workspaceKind?: 'default' | 'role';
}
interface SeedMemoryItem {
  seedId: string;
  kind: MemoryKind;
  text: string;
  important?: boolean;
}
interface SeedKnowledgeItem {
  seedId: string;
  title: string;
  content: string;
  source?: string;
  enabled?: boolean;
}
interface SeedSkillItem {
  seedId: string;
  name: string;
  prompt: string;
  category?: string;
  description?: string;
  triggers?: string;   // v7 入口层·触发关键词（喂关键词命中面 + 向量签名）
  examples?: string;   // v7 入口层·示例问法（「描述即触发」）
  knowledge?: string;
  capabilities?: string[];
  steps?: string[];
  templates?: string;
  enabled?: boolean;
}
interface RoleAssets {
  memory: SeedMemoryItem[];
  knowledge: SeedKnowledgeItem[];
  skills: SeedSkillItem[];
}
interface SeedBundle {
  manifest: SeedManifest;
  personas: SeedPersona[];
  roleAssets: Map<string, RoleAssets>;
}

/** bootstrap 注入的真 store 实例（绝不在本文件另建——尤其 KnowledgeStore 唯一写者）。 */
export interface SeedStores {
  personas: PersonaStore;
  memory: MemoryStore;
  knowledge: KnowledgeStore;
  skills: SkillsStore;
}

// —— seed-state.json：幂等账本（落应用数据根）——
interface RoleState {
  personaId?: string;
  workspaceKey?: string;
  seededIds: string[];
}
interface AccountState {
  seedVersion: number;
  roles: Record<string, RoleState>;
  /**
   * #6e 角色白名单：管理员在「用户管理·新建用户」时勾选了哪些内置角色，就只给这个账号播哪些（含首席）。
   * 一旦写入账本即固化选择，后续每次登录复播也只认这些。缺省（出厂管理员 / 老账户 / 未走表单创建）= 不设限 = 全部 8 个，
   * 严格向后兼容、零行为变化。
   */
  allowedRoleIds?: string[];
}
interface SeedState {
  schema: number;
  accounts: Record<string, AccountState>;
}

export interface SeedSummary {
  account: string;
  seeded: boolean; // 本次是否真写入了任何内容
  personasCreated: number;
  memoryAdded: number;
  knowledgeAdded: number;
  skillsAdded: number;
}

const _bundleCache = new Map<string, SeedBundle | null>(); // 按种子目录缓存（目录变了即另读，便于测试多套 fixture）

/** 读取并缓存全部种子资产；缺失/损坏返回 null（播种安静跳过，绝不抛）。按目录缓存。 */
function loadBundle(): SeedBundle | null {
  const dir = seedDir();
  if (_bundleCache.has(dir)) return _bundleCache.get(dir) ?? null;
  try {
    const manifest = readJsonSafe<SeedManifest | null>(path.join(dir, 'seed-manifest.json'), null);
    const personasFile = readJsonSafe<{ roles?: SeedPersona[] } | null>(path.join(dir, 'personas.json'), null);
    if (!manifest || !Number.isFinite(manifest.seedVersion) || !personasFile?.roles?.length) {
      log.info('未找到出厂种子资产（seed-manifest/personas 缺失），跳过出厂播种');
      _bundleCache.set(dir, null);
      return null;
    }
    const roleAssets = new Map<string, RoleAssets>();
    for (const r of personasFile.roles) {
      const rd = path.join(dir, 'roles', r.id);
      const mem = readJsonSafe<{ items?: SeedMemoryItem[] }>(path.join(rd, 'memory.json'), { items: [] });
      const kb = readJsonSafe<{ items?: SeedKnowledgeItem[] }>(path.join(rd, 'knowledge.json'), { items: [] });
      const sk = readJsonSafe<{ items?: SeedSkillItem[] }>(path.join(rd, 'skills.json'), { items: [] });
      roleAssets.set(r.id, {
        memory: Array.isArray(mem.items) ? mem.items : [],
        knowledge: Array.isArray(kb.items) ? kb.items : [],
        skills: Array.isArray(sk.items) ? sk.items : [],
      });
    }
    const bundle: SeedBundle = { manifest, personas: personasFile.roles, roleAssets };
    _bundleCache.set(dir, bundle);
    return bundle;
  } catch (e) {
    log.warn('读取出厂种子资产失败，跳过出厂播种：' + (e as Error).message);
    _bundleCache.set(dir, null);
    return null;
  }
}

/** 某角色的全部 seedId（人设 + 记忆 + 知识 + 技能）：用于「让路时只记账不覆盖」一次性记全，永不再访。 */
function roleSeedIds(bundle: SeedBundle, role: SeedPersona): string[] {
  const a = bundle.roleAssets.get(role.id);
  return [
    role.seedId,
    ...(a?.memory || []).map((m) => m.seedId),
    ...(a?.knowledge || []).map((k) => k.seedId),
    ...(a?.skills || []).map((s) => s.seedId),
  ];
}

function stateFile(appDataRoot: string): string {
  return path.join(appDataRoot, 'seed-state.json');
}
function loadState(appDataRoot: string): SeedState {
  const s = readJsonSafe<SeedState>(stateFile(appDataRoot), { schema: 1, accounts: {} });
  if (!s.accounts) s.accounts = {};
  return s;
}
function saveState(appDataRoot: string, s: SeedState): void {
  writeJsonAtomic(stateFile(appDataRoot), s);
}

/** 进程内「正在播种」锁：防同一账号并发首登重复建角色（同账号同进程内串行）。 */
const seeding = new Set<string>();

/**
 * v8 迁移（2026-09-24 自检 P06/P12·实现见 ./v8-fixes.ts）：①本账号全部工作区里，出厂技能流程的「技能N」序号引用换成技能真名；
 * ②首席人设与三条记忆「调度七位专家」改实。两处都只动「和 v7 出厂原文一字不差」的内容（用户改过的一条不碰），动手前把原文留底到
 * seed-backups/<账号>/v8-<时刻>/；幂等（改过一次就对不上了）；任何一步失败不连累播种。
 */
function applySeedV8ForAccount(appDataRoot: string, username: string, bundle: SeedBundle, stores: SeedStores): { steps: number; persona: number; memory: number } {
  const wsKeys = new Set<string>([username]);
  try {
    for (const p of stores.personas.list(username).personas || []) if (p.workspaceKey) wsKeys.add(p.workspaceKey);
  } catch { /* 列角色失败只少迁几个工作区 */ }
  const dir = path.join(appDataRoot, 'seed-backups', username, `v8-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const keep = (name: string, data: unknown): void => {
    try { writeJsonAtomic(path.join(dir, name), { account: username, backedUpAt: Date.now(), ...(data as object) }, { secret: true }); } catch { /* 留底失败不挡迁移 */ }
  };
  const steps = fixSkillStepRefs(appDataRoot, wsKeys, loadStepFixes(seedDir()), (changed) => keep('before-skill-steps.json', { changed }));
  const chief = bundle.personas.find((r) => r.isDefault);
  const newMems = new Map((bundle.roleAssets.get(chief?.id || 'chief')?.memory || []).map((m) => [m.seedId, m.text] as [string, string]));
  const cw = refreshChiefWording(username, chief ? { name: chief.name, prompt: chief.prompt } : undefined, newMems, stores, (before) => keep('before-chief-wording.json', before));
  return { steps, persona: cw.persona, memory: cw.memory };
}

/**
 * v9 迁移（2026-09-30 自检 F-13·实现见 ./v9-fixes.ts）：首席资料库并入条目的重名标题加专家短名。
 * 只动「source + 旧标题 + 正文 sha 一字不差」的条目（用户改过的一条不碰），动手前把旧标题留底到
 * seed-backups/<账号>/v9-<时刻>/；幂等（改过一次就对不上了）；失败不连累播种。
 */
function applySeedV9ForAccount(appDataRoot: string, username: string, stores: SeedStores): number {
  const dir = path.join(appDataRoot, 'seed-backups', username, `v9-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const keep = (name: string, data: unknown): void => {
    try { writeJsonAtomic(path.join(dir, name), { account: username, backedUpAt: Date.now(), ...(data as object) }, { secret: true }); } catch { /* 留底失败不挡迁移 */ }
  };
  return fixChiefKbTitles(username, loadKbTitleFixes(seedDir()), stores, (oldTitles) => keep('before-kb-titles.json', { oldTitles }));
}

/**
 * v7 名匹配·增量回填技能「触发信号」（triggers 触发关键词 + examples 示例问法）。
 * 背景：v7 之前出厂技能没有这两个字段，老账户「一键装齐 / 历史装入」进来的技能（**没有 seedId**，按账本认不到）
 *   因此 triggers/examples 全空——在「向量大模型 + 严格」灵敏度下，真实口语问法相似度卡在阈值下，自己的技能也不触发
 *   （用户 2026-06-30 实测）。本函数按**技能名**把出厂种子里的触发信号补给同名、且 triggers&examples **都为空**的技能。
 * 铁律（与 §3.3「改过不覆盖」一脉）：
 *   · **只填两者皆空**的技能——用户但凡改过/填过其一，即视为用户意图，**绝不覆盖**；
 *   · 覆盖本账号**全部工作区**：首席（=username）＋每个角色 persona 的 workspaceKey（自定义角色也是 persona，一并补）；
 *   · **名匹配双登记**：种子原名 + 「原名 · 专家名」消歧形（与前端「岗位推荐技能」目录对跨专家同名技能的消歧口径一致，
 *     如「开场问诊 · 品牌策略官」），保证一键装齐时被改了名的同名技能也能认到；
 *   · 幂等：补过即非空、下次自然跳过；update() 改了签名→向量缓存按签名 hash 失效自动重嵌，召回立刻用上新签名；
 *   · 不碰 seed-state 账本（这批技能本就不在账本里）、不造 seedId；单条/单工作区失败不连累其余与主流程。
 * 返回回填条数（日志/门禁用）。
 */
export function enrichSkillSignaturesForAccount(username: string, bundle: SeedBundle, stores: SeedStores): number {
  if (!username) return 0;
  // ① 出厂种子「技能名 → {triggers, examples}」表（合并全部角色；同名取首个有信号者，稳定可预期）。
  const sig = new Map<string, { triggers?: string; examples?: string }>();
  const register = (key: string, t?: string, e?: string): void => {
    const k = (key || '').trim();
    if (!k || sig.has(k)) return;
    sig.set(k, { triggers: t || undefined, examples: e || undefined });
  };
  for (const assets of bundle.roleAssets.values()) {
    for (const s of assets.skills) {
      const nm = (s.name || '').trim();
      const t = (s.triggers || '').trim();
      const e = (s.examples || '').trim();
      if (!nm || (!t && !e)) continue;
      register(nm, t, e); // 原名
      const cat = (s.category || '').trim();
      if (cat) register(`${nm} · ${cat}`, t, e); // 消歧形（与前端目录跨专家同名消歧一致）
    }
  }
  if (!sig.size) return 0;
  // ② 枚举本账号全部工作区：首席=username + 每个 persona 的 workspaceKey。
  const wsKeys = new Set<string>([username]);
  try {
    for (const p of stores.personas.list(username).personas || []) {
      if (p.workspaceKey) wsKeys.add(p.workspaceKey);
    }
  } catch { /* 列角色失败不连累主流程 */ }
  // ③ 逐工作区：给「同名 + triggers&examples 皆空」的技能补签名（绝不覆盖用户已填的任一字段）。
  let filled = 0;
  for (const ws of wsKeys) {
    let skills: Skill[];
    try { skills = stores.skills.list(ws).skills || []; } catch { continue; }
    for (const sk of skills) {
      const cur = sig.get((sk.name || '').trim());
      if (!cur) continue;
      const hasT = !!(sk.triggers && sk.triggers.trim());
      const hasE = !!(sk.examples && sk.examples.trim());
      if (hasT || hasE) continue; // 用户填过任一 → 视为用户意图，整条不动
      const patch: { triggers?: string; examples?: string } = {};
      if (cur.triggers) patch.triggers = cur.triggers;
      if (cur.examples) patch.examples = cur.examples;
      if (!patch.triggers && !patch.examples) continue;
      try { if (stores.skills.update(ws, sk.id, patch)) filled += 1; } catch { /* 单条失败不连累其余 */ }
    }
  }
  return filled;
}

/** 老出厂 8 角色人设的统一前缀「你是 OwlAgent 的「X」」的品牌指纹——只有出厂原文才会有这句。 */
const LEGACY_BRAND_SIG = 'OwlAgent 的「';

/**
 * 一次性「去品牌化」补丁：把**存量用户**早先按老出厂种子装下的、带 OwlAgent 品牌字样的角色人设，
 * 就地刷新成当前通用版（用户 2026-07-01：出厂 8 个角色「AI 首席品牌官」改名「首席品牌官」、
 * 人设去掉「你是 OwlAgent 的「X」」，变通用，后续用户自己加品牌信息）。
 *
 * 背景：去品牌化提交（f3fe1ac）只改了种子文件、seedVersion 未动——新用户自动拿干净种子，但**老用户**的
 *   人设仍是旧的（幂等播种「已装不重复」绝不回改已建人设，恢复出厂也刻意不动人设）。故单开这条补丁补齐。
 *
 * 安全红线（绝不误伤用户自定义，与 §3.3「改过不覆盖」一脉）：
 *   · 只认「明确是老出厂原文」的指纹——人设含 "OwlAgent 的「"（老出厂 8 角色人设的统一前缀，用户自填品牌绝不会写这句）；
 *   · 首席（默认角色）：其人设含指纹才刷成当前 bundle 通用首席（名字随之由「AI 首席品牌官」→「首席品牌官」）；
 *   · 七专家：人设含指纹的，**按名字**对回当前 bundle 通用版（7 专家名字未变、仅去了品牌前缀）；名字对不上任何出厂专家 → 宁可不动；
 *   · 用户改过的人设（不含此指纹）一律原样不动。
 * 幂等：刷过一次就不再含指纹，后续调用自然 no-op。返回本次刷新的角色数（日志/门禁用）。
 *
 * 只清人设（用户本次点名的就是「角色/人设」页显示的名字与人设）；老用户首席记忆/知识库里可能还留的旧品牌口号
 *   不在此处动（那是另一类数据、风险更高，单独评估）。
 */
export function debrandLegacyPersonasForAccount(username: string, bundle: SeedBundle, stores: SeedStores): number {
  if (!username) return 0;
  let fixed = 0;
  let cur: { personas: { id: string; name: string; prompt: string }[]; defaultRole: { name: string; prompt: string } };
  try {
    cur = stores.personas.list(username);
  } catch {
    return 0; // 列角色失败不连累主流程
  }
  // 首席（=默认角色）：老出厂名「AI 首席品牌官」、人设以品牌前缀开头 → 刷成当前通用首席。
  const chiefR = bundle.personas.find((r) => r.isDefault);
  if (chiefR && cur.defaultRole?.prompt?.includes(LEGACY_BRAND_SIG)) {
    try {
      stores.personas.setDefaultRole(username, { name: chiefR.name, prompt: chiefR.prompt });
      fixed += 1;
    } catch { /* 单条失败不连累其余 */ }
  }
  // 七专家：按名字对回当前 bundle 通用版（名字未变，仅去了「你是 OwlAgent 的「X」」前缀）。
  const byName = new Map(bundle.personas.filter((r) => !r.isDefault).map((r) => [r.name, r]));
  for (const p of cur.personas || []) {
    if (!p.prompt?.includes(LEGACY_BRAND_SIG)) continue;
    const role = byName.get(p.name);
    if (!role) continue; // 名字对不上当前任何出厂专家 → 不确定是不是出厂角色，宁可不动
    try {
      if (stores.personas.update(username, p.id, { name: role.name, prompt: role.prompt })) fixed += 1;
    } catch { /* 单条失败不连累其余 */ }
  }
  return fixed;
}

/**
 * f3fe1ac 从出厂种子里删掉/软化的「OwlAgent 品牌宣传物」原文指纹。**存量用户**（那次之前建的账号）库里可能还留着，
 * 尤其首席那 4 条 important 口号记忆每轮必注入 → 空手做海报会被模型照搬成「把品牌交给内行 / 你的 AI 首席品牌官」。
 */
const LEGACY_BRAND_MEM_TEXTS: readonly string[] = [
  '【长期记住】品类定位：一位专做品牌管理的内行 AI，企业的「AI 首席品牌官」，不做什么都沾一点的通用助手。',
  '【长期记住】身份定位：国货之光——中国人自己研发、最懂中国市场打法的 AI 品牌专家，每行代码自研，品牌资产留在用户自己手里。',
  '【长期记住】三句口号：把品牌交给内行 / 你的 AI 首席品牌官 / 别人给建议，它交成品。',
  '【长期记住】五大关键词：智、专、亲、科、信（智慧、专业、亲和、科技、可信）。',
];
/** 同批被软化的一条「怎么想」：老原文（含《品牌核心定义》引用）→ 通用新文，与新用户口径一致。 */
const LEGACY_SOFTEN_OLD = '【怎么想】别人给建议，它交成品——卖的是专家级的判断和能用的成品，不是功能（《品牌核心定义·价值定位》）。';
const LEGACY_SOFTEN_NEW = '【怎么想】永远交付能直接用的成品和专家级判断，不做空泛建议、不停留在功能罗列。';
/** 被删的两条宣传知识条目标题（连同 source「出厂种子·」双锁，绝不误伤用户自建的同名条目）。 */
const LEGACY_BRAND_KB_TITLES: ReadonlySet<string> = new Set(['品牌核心定义（总指挥必须守住的根）', 'AI 业务系统的固定表达']);

export interface BrandContentCleanResult {
  memRemoved: number;
  memSoftened: number;
  kbRemoved: number;
}

/**
 * 一次性「去品牌化·记忆/知识」补丁（用户 2026-07-01「一次性清理」；配合 debrandLegacyPersonasForAccount 一起补齐存量账号）：
 * 把首席及各专家工作区里残留的老出厂 OwlAgent 宣传物精准删净——记忆按「归一文本精确相等」认，
 * 知识按「source 出厂种子· + 标题命中」双锁认；把那条被软化的「怎么想」换成通用新文（与新用户口径一致）。
 *
 * 安全（与 §3.3「改过不覆盖」、#6d「先备份再动、只删出厂原文、保留用户自建」一脉）：
 *   · 只删「和出厂原文一字不差」的条目（记忆精确相等·绝不子串误伤；知识 source+标题双锁），用户自己写的任何记忆/知识绝不碰；
 *   · 记忆用 removeByExactText 一次删净同文条目（不靠 at 唯一性，杜绝同毫秒撞 at 误删旁条）；知识按唯一 id 删；
 *   · 覆盖前先把受影响账号的记忆/知识整包备份到 seed-backups（失败也继续：这些都是 git 可复得的出厂内容）；
 *   · 幂等：清过一次就没有可清的了 → 直接 no-op、不备份不写盘（新用户/已清账号零成本）。
 * 遍历该账号所有工作区（首席=用户名 + 每个 persona 的 workspaceKey），逐区清。返回本次清理计数（日志/门禁用）。
 */
export function debrandLegacyBrandContentForAccount(appDataRoot: string, username: string, stores: SeedStores): BrandContentCleanResult {
  const res: BrandContentCleanResult = { memRemoved: 0, memSoftened: 0, kbRemoved: 0 };
  if (!username) return res;
  // 枚举本账号全部工作区：首席=username + 每个 persona 的 workspaceKey（与 enrichSkillSignaturesForAccount 同口径）。
  const wsKeys = new Set<string>([username]);
  try {
    for (const p of stores.personas.list(username).personas || []) {
      if (p.workspaceKey) wsKeys.add(p.workspaceKey);
    }
  } catch {
    return res; // 列角色失败不连累主流程
  }
  const memTargets = new Set(LEGACY_BRAND_MEM_TEXTS.map((t) => normMemText(t)));
  const softenOldNorm = normMemText(LEGACY_SOFTEN_OLD);
  const kbHit = (e: { title: string; source?: string }): boolean =>
    (e.source || '').startsWith('出厂种子·') && LEGACY_BRAND_KB_TITLES.has(e.title);

  // —— 先探明有无可清（决定是否备份 + 是否写盘）——
  const hasTargets = [...wsKeys].some((ws) => {
    try {
      const mem = stores.memory.list(ws);
      if (mem.facts.some((f) => memTargets.has(normMemText(f.text)) || normMemText(f.text) === softenOldNorm)) return true;
      if (mem.preferences.some((p) => memTargets.has(normMemText(p.text)))) return true;
      return stores.knowledge.list(ws).entries.some(kbHit);
    } catch {
      return false;
    }
  });
  if (!hasTargets) return res; // 干净（新用户/已清过）→ 幂等 no-op

  // —— 覆盖前备份受影响账号的记忆/知识整包（失败不阻断：出厂内容 git 可复得，但仍尽量留底）——
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const dump: Record<string, unknown> = {};
    for (const ws of wsKeys) {
      try {
        dump[ws] = { knowledge: stores.knowledge.exportAll(ws), memory: stores.memory.exportAll(ws) };
      } catch { /* 单区导出失败跳过，不阻断清理 */ }
    }
    writeJsonAtomic(
      path.join(appDataRoot, 'seed-backups', username, `debrand-${ts}`, 'before-debrand.json'),
      { account: username, backedUpAt: Date.now(), workspaces: dump },
      { secret: true }, // 含记忆等数据，按机密权限落盘
    );
  } catch (e) {
    log.warn(`去品牌化·备份「${username}」失败（继续清理，出厂内容 git 可复得）：` + (e as Error).message);
  }

  // —— 逐工作区精准清理 ——
  for (const ws of wsKeys) {
    try {
      // 记忆：删 4 条品牌口号（按内容精确删、一次删净同文，绝不依赖 at）；把软化那条「怎么想」换成通用新文。
      for (const t of LEGACY_BRAND_MEM_TEXTS) {
        res.memRemoved += stores.memory.removeByExactText(ws, 'fact', t);
        res.memRemoved += stores.memory.removeByExactText(ws, 'preference', t);
      }
      const softened = stores.memory.removeByExactText(ws, 'fact', LEGACY_SOFTEN_OLD);
      if (softened > 0) {
        stores.memory.add(ws, 'fact', LEGACY_SOFTEN_NEW, true);
        res.memSoftened += softened;
      }
      // 知识：删 2 类宣传条目（source 出厂种子· + 标题命中，双锁；按唯一 id 删除安全）。
      //   list().entries 返回的是内部实时数组，remove 会就地 splice → 必须先快照再遍历，否则边删边遍历会跳过相邻命中项。
      for (const e of [...stores.knowledge.list(ws).entries]) {
        if (kbHit(e) && stores.knowledge.remove(ws, e.id)) res.kbRemoved += 1;
      }
    } catch { /* 单区失败不连累其余 */ }
  }
  return res;
}

/**
 * 给某账号幂等播种八大角色三件套（开发文档 §3.3–3.4 的单点收口函数）。
 * 同步执行（各 store 写入都是同步内存 + 落盘）；异常吞掉、绝不抛给调用方（登录/启动主流程绝不受连累）。
 */
export function seedForAccount(
  appDataRoot: string,
  username: string,
  stores: SeedStores,
  opts: { isFactoryAdmin?: boolean; allowedRoleIds?: string[] } = {},
): SeedSummary {
  const summary: SeedSummary = { account: username, seeded: false, personasCreated: 0, memoryAdded: 0, knowledgeAdded: 0, skillsAdded: 0 };
  if (!username) return summary;
  const bundle = loadBundle();
  if (!bundle) return summary;
  if (seeding.has(username)) return summary; // 同账号并发：让先到的那次播完
  seeding.add(username);
  try {
    const state = loadState(appDataRoot);
    const acct: AccountState = (state.accounts[username] ||= { seedVersion: 0, roles: {} });
    // #6e 角色白名单：建用户那一刻管理员勾选的内置角色集合（含首席）。规则：
    //   · 传入 allowedRoleIds（建用户时）→ 落账本固化选择；
    //   · 未传但账本已有 → 沿用既有选择（后续登录复播也只认这些）；
    //   · 都没有（出厂管理员 / 老账户 / 未走表单创建）→ allow=null＝不设限＝全部 8 个（严格向后兼容）。
    if (opts.allowedRoleIds) acct.allowedRoleIds = [...new Set(opts.allowedRoleIds)];
    const allow: Set<string> | null = acct.allowedRoleIds ? new Set(acct.allowedRoleIds) : null;
    const roleAllowed = (id: string): boolean => allow === null || allow.has(id);
    // 存量用户「去品牌化」补丁（放在下方快速跳过之前，故已装满的老账户也能跑到）：把早先按老出厂种子装的、
    //   带「你是 OwlAgent 的「X」」品牌前缀的角色人设，就地刷成当前通用版；只动明确是出厂原文的、绝不碰用户改过的；
    //   幂等（刷过就不再含指纹→自然 no-op）。刷了首席默认角色的话，下方 chiefNeedsInstall 会因 name 已对上而正确判「无需补装」。
    const debranded = debrandLegacyPersonasForAccount(username, bundle, stores);
    if (debranded > 0) summary.seeded = true;
    // 同一时机再补「去品牌化·记忆/知识」一次性清理（用户 2026-07-01「一次性清理」）：把首席/各专家工作区里
    //   残留的老出厂 OwlAgent 宣传口号记忆（每轮注入→海报泄漏根因）与两条宣传知识精准删净、软化那条「怎么想」；
    //   只删和出厂原文一字不差的、先备份再动、用户自建的绝不碰；幂等（清过即 no-op、不备份不写盘）。
    const brandClean = debrandLegacyBrandContentForAccount(appDataRoot, username, stores);
    if (brandClean.memRemoved || brandClean.memSoftened || brandClean.kbRemoved) summary.seeded = true;
    // 首席（=默认角色）是否还需要补装（开发文档 §1.3「默认管理员账户自带首席品牌官」与 §3.3「改过不覆盖」的交汇处）：
    //   · 已是首席 → 不需要；
    //   · 出厂原样（内置名 + 空人设）→ 需要（全新账号的正常首装）；
    //   · 只改了名字、没写过真人设（空 prompt，如把默认助手改名「小鑫很忙」）：仅**出厂内置管理员账户**(isFactoryAdmin) 需要——
    //     这正是 §1.3 点名的「默认管理员账户」，它本就该自带首席；早先被「改过不覆盖」让过路的也在此一次性补装。
    //   · 用户写过真人设（prompt 非空）→ 永不覆盖（无论是否管理员），严守 §3.3 ②。
    //   普通云端用户（登录钩子播种，非 isFactoryAdmin）只认「出厂原样」一种，绝不动用户改过的名字（不打扰、不惊吓）。
    const chiefR = bundle.personas.find((r) => r.isDefault);
    const chiefNeedsInstall = ((): boolean => {
      if (!chiefR || !roleAllowed(chiefR.id)) return false; // #6e 首席未被勾选 → 不补装（默认助手留通用空身份）
      const dr = stores.personas.list(username).defaultRole;
      if (dr.name === chiefR.name) return false;
      const pristine = dr.name === DEFAULT_ROLE_NAME && !dr.prompt;
      const bareRename = !dr.prompt && dr.name !== DEFAULT_ROLE_NAME; // 只改名、未写人设
      return pristine || (!!opts.isFactoryAdmin && bareRename);
    })();
    // 快速跳过：该账号已播到当前（或更高）版本、**白名单内**每个角色人设都已落地，**且首席无需补装** → 无活可干，直接返回（不写盘）。
    const allPersonasDone = bundle.personas
      .filter((r) => roleAllowed(r.id))
      .every((r) => (acct.roles[r.id]?.seededIds || []).includes(r.seedId));
    if (acct.seedVersion >= bundle.manifest.seedVersion && allPersonasDone && !chiefNeedsInstall) return summary;

    // 出厂默认应停在「首席（=默认角色）」工作区，而非某个被新建专家顺手选中的工作区。
    // persona.create() 有副作用：首个建出的角色会被自动选中（u.activeId）。这里先记下用户「本来的选择」——
    //   · 若本来就没选（全新账号）→ 播完把 activeId 复位为 null（回到默认首席，开箱即用）；
    //   · 若用户先前已选过某角色（老账号增量补发）→ 绝不动他的选择（②改过不覆盖之精神）。
    const priorActiveId = stores.personas.list(username).activeId;

    for (const role of bundle.personas) {
      if (!roleAllowed(role.id)) continue; // #6e 未勾选的内置角色：不播、不记账（白名单每轮都拦，永不自动补装）
      const rstate: RoleState = (acct.roles[role.id] ||= { seededIds: [] });
      const seeded = new Set(rstate.seededIds);
      let wsKey: string | undefined;

      // ① 人设 / 工作区落地
      if (role.isDefault) {
        wsKey = username; // 首席＝默认角色，工作区＝用户名（既有数据零迁移）
        const dr = stores.personas.list(username).defaultRole;
        const isChiefNow = dr.name === role.name; // 默认角色当前就是首席
        if (!isChiefNow) {
          // 是否可补装首席（与上方 chiefNeedsInstall 同口径，逐角色再判一次以确保只对首席生效）：
          //   出厂原样 → 可；只改名未写人设 + 出厂内置管理员 → 可；用户写过真人设 → 让路。
          const pristine = dr.name === DEFAULT_ROLE_NAME && !dr.prompt;
          const bareRename = !dr.prompt && dr.name !== DEFAULT_ROLE_NAME;
          const eligible = pristine || (!!opts.isFactoryAdmin && bareRename);
          if (!eligible) {
            // ②改过不覆盖：用户写过真人设（prompt 非空）→ 整套让路：人设与人格记忆都不写，
            //   一次性把首席全部 seedId 记账（绝不再访），保证不污染用户已定制的默认工作区（既有数据零侵扰）。
            for (const id of roleSeedIds(bundle, role)) seeded.add(id);
            rstate.seededIds = [...seeded];
            continue; // 跳过首席三件套
          }
          // 可补装：若早先曾「让路」记过账（seedId 已记、其实没装）→ 先清掉首席相关 seedId，让本次真正写入人设 + 人格记忆。
          for (const id of roleSeedIds(bundle, role)) seeded.delete(id);
          stores.personas.setDefaultRole(username, { name: role.name, prompt: role.prompt });
          rstate.workspaceKey = username; // 标记首席已真正落地（与让路态「无 workspaceKey」区分）
          summary.personasCreated += 1;
          seeded.add(role.seedId);
          summary.seeded = true;
        }
        // isChiefNow＝true：人设已在，其人格记忆由下方循环幂等补齐（memory.add 近似去重，重复播不堆叠）。
      } else {
        if (!seeded.has(role.seedId)) {
          const p = stores.personas.create(username, { name: role.name, prompt: role.prompt });
          if (!p) {
            // 建角色失败（如达上限）：本轮跳过该角色，下次再试（不记 seedId，保留重试机会）。
            rstate.seededIds = [...seeded];
            continue;
          }
          rstate.personaId = p.id;
          rstate.workspaceKey = p.workspaceKey;
          wsKey = p.workspaceKey;
          seeded.add(role.seedId);
          summary.personasCreated += 1;
          summary.seeded = true;
        } else {
          wsKey = rstate.workspaceKey;
        }
        if (!wsKey) {
          // 人设已记账但工作区键丢失（异常态）：跳过其三件套，避免落错分区。
          rstate.seededIds = [...seeded];
          continue;
        }
      }

      const assets = bundle.roleAssets.get(role.id);
      if (assets) {
        // 单个角色只写一次记忆、知识和技能库，避免冷启动同步刷盘数百次。
        const unseen = <T extends { seedId: string }>(items: T[]) => items.filter((item) => {
          if (seeded.has(item.seedId)) return false;
          seeded.add(item.seedId);
          return true;
        });
        const memory = unseen(assets.memory);
        stores.memory.addSeedBatch(wsKey, memory.map((m) => ({
          kind: m.kind === 'preference' ? 'preference' : 'fact', text: m.text, important: !!m.important,
        })));
        const knowledge = unseen(assets.knowledge);
        stores.knowledge.createBatch(wsKey, knowledge.map((k) => ({
          title: k.title, content: k.content, source: k.source, enabled: k.enabled !== false,
        })));
        const skills = unseen(assets.skills);
        stores.skills.createBatch(wsKey, skills.map((s) => ({
          name: s.name, prompt: s.prompt, category: s.category, description: s.description, triggers: s.triggers,
          examples: s.examples, knowledge: s.knowledge, capabilities: s.capabilities, steps: s.steps,
          templates: s.templates, enabled: s.enabled !== false,
        })));
        summary.memoryAdded += memory.length;
        summary.knowledgeAdded += knowledge.length;
        summary.skillsAdded += skills.length;
        if (memory.length + knowledge.length + skills.length) summary.seeded = true;
      }
      rstate.seededIds = [...seeded];
    }

    // 首席＝默认角色只读自己工作区（用户 2026-06-30「只调用自己的」）：不写任何「聚合七专家」指针——
    //   七位专家各自维护自己的知识库/技能/记忆，首席对话时绝不跨角色调用（各看各的、互不串味）。

    // 复位选中角色：用户本来没选、却被新建专家的副作用顺手选中 → 拨回默认首席（开箱即用停在首席工作区）。
    if (!priorActiveId && stores.personas.list(username).activeId) {
      stores.personas.setActive(username, null);
    }

    // v7 增量回填：给老账户「一键装齐 / 历史装入」进来、triggers&examples 皆空的同名技能补「触发信号」，
    //   让「向量大模型 + 严格」灵敏度下自己的技能也能被真实口语问法召回（用户 2026-06-30 实测修复）。
    //   只在本次真有活干（未走上面快速跳过）时跑一遍；幂等、绝不覆盖用户已填、单条失败不连累主流程。
    let enrichedCount = 0;
    try { enrichedCount = enrichSkillSignaturesForAccount(username, bundle, stores); } catch { /* 回填失败不连累播种 */ }
    let v8 = { steps: 0, persona: 0, memory: 0 };
    try { v8 = applySeedV8ForAccount(appDataRoot, username, bundle, stores); } catch { /* v8 迁移失败不连累播种 */ }
    let v9kb = 0;
    try { v9kb = applySeedV9ForAccount(appDataRoot, username, stores); } catch { /* v9 迁移失败不连累播种 */ }

    acct.seedVersion = Math.max(acct.seedVersion, bundle.manifest.seedVersion);
    saveState(appDataRoot, state);
    if (summary.seeded || enrichedCount || v8.steps || v8.persona || v8.memory || v9kb) {
      log.info(
        `出厂播种「${username}」：角色 +${summary.personasCreated}、记忆 +${summary.memoryAdded}、知识 +${summary.knowledgeAdded}、技能 +${summary.skillsAdded}、技能触发信号回填 ${enrichedCount}` +
          `、技能流程序号引用改真名 ${v8.steps}、首席人设 / 记忆改实 ${v8.persona}/${v8.memory}、首席资料库重名标题加短名 ${v9kb}（seedVersion=${bundle.manifest.seedVersion}）`,
      );
    }
  } catch (e) {
    log.warn(`出厂播种「${username}」失败（不影响主服务）：` + (e as Error).message);
  } finally {
    seeding.delete(username);
  }
  return summary;
}

/** 归一记忆文本用于「出厂记忆」识别：与 MemoryStore 内部 normText 同口径（小写 + 去所有空白）。 */
function normMemText(s: string): string {
  return (s || '').toLowerCase().replace(/\s+/g, '');
}

/** #6d 单角色「恢复出厂配置」回执：删了几条出厂旧件、按种子重建了几条（知识/技能/记忆各计）。 */
export interface RoleRestoreResult {
  id: string;
  name: string;
  knowledgeRemoved: number;
  knowledgeRestored: number;
  skillsRemoved: number;
  skillsRestored: number;
  memoryRemoved: number;
  memoryRestored: number;
}
/** #6d 整账号「恢复出厂配置」回执：动了哪些角色、备份落在哪。 */
export interface RestoreSummary {
  account: string;
  restored: boolean;
  backupDir?: string;
  roles: RoleRestoreResult[];
}

/**
 * #6d 恢复出厂配置：把某账号下「已安装且白名单允许」的角色的**知识库 / 记忆 / 技能**刷回出厂种子。
 * 用户 2026-06-30「其他七个专家的知识库、记忆、技能也恢复到默认出厂配置」。
 *
 * 语义 = refresh-seeded + preserve-user + backup-first（安全、可回滚、绝不误删用户自建）：
 *   · **先备份**：动手前把每个目标工作区的三件套(exportAll)整包落 `<appDataRoot>/seed-backups/<账号>/<时间戳>/<角色>.json`（机密权限）。
 *     某角色备份失败 → 跳过该角色、绝不动它（5g「不该做的直接别做」+「覆盖前备份兜底」：绝不无备份就删）。
 *   · **只刷出厂条目、保留用户自建**：
 *       - 知识库：删掉 source 以「出厂种子·」开头的条目（出厂的，含被用户改过正文的），再按种子重建；用户自建条目（无此来源）原样保留。
 *       - 技能：删掉「指令(prompt) 命中种子」或「名称命中种子」的条目（占着出厂槽位的），再按种子重建；用户自建技能原样保留。
 *       - 记忆：删掉归一文本命中种子记忆的条目，再按种子重加；用户自己的记忆原样保留。
 *   · **不动人设**：本功能只恢复「知识库/记忆/技能」三件套（严格对齐用户原话），绝不重置角色人设 / 默认角色身份（那是用户定制的身份）。
 *   · **尊重白名单 + 仅已安装**：只对该账号 allowedRoleIds 允许、且**已安装**（账本有 workspaceKey；首席＝默认角色名仍是出厂首席名）的角色生效；
 *     roleIds 省略＝该账号已安装的全部角色都恢复；给了就只恢复其中这几个。账本不存在（从没播过种）→ 无「出厂配置」可恢复，直接返回。
 *
 * 异常吞掉、绝不抛（与 seedForAccount 同纪律，绝不连累调用方）；与播种共用同一把 `seeding` 锁，和首登播种互斥防打架。
 */
export function restoreFactoryForAccount(
  appDataRoot: string,
  username: string,
  stores: SeedStores,
  roleIds?: string[],
): RestoreSummary {
  const summary: RestoreSummary = { account: username, restored: false, roles: [] };
  if (!username) return summary;
  const bundle = loadBundle();
  if (!bundle) return summary;
  if (seeding.has(username)) return summary; // 与播种互斥：避让正在进行的首登播种
  seeding.add(username);
  try {
    const state = loadState(appDataRoot);
    const acct = state.accounts[username];
    if (!acct) return summary; // 从没给这账号播过种 → 无「出厂配置」可恢复（绝不凭空造）
    const allow: Set<string> | null = acct.allowedRoleIds ? new Set(acct.allowedRoleIds) : null;
    const roleAllowed = (id: string): boolean => allow === null || allow.has(id);
    const want = Array.isArray(roleIds) ? new Set(roleIds.filter((x) => typeof x === 'string')) : null;

    // 定位「目标工作区键」：首席＝用户名（且当前默认角色名仍是出厂首席名，才算已安装；用户改过身份就不算、跳过）；专家＝账本里记的 workspaceKey。
    const resolveWsKey = (role: SeedPersona): string | undefined => {
      if (role.isDefault) {
        const dr = stores.personas.list(username).defaultRole;
        return dr.name === role.name ? username : undefined;
      }
      return acct.roles[role.id]?.workspaceKey;
    };

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const backupRoot = path.join(appDataRoot, 'seed-backups', username, ts);

    for (const role of bundle.personas) {
      if (!roleAllowed(role.id)) continue; // 白名单外：不碰
      if (want && !want.has(role.id)) continue; // 指定了子集且不在内：不碰
      const wsKey = resolveWsKey(role);
      if (!wsKey) continue; // 未安装 / 定位不到工作区：安全跳过（绝不猜工作区，免得误删别处）
      const assets = bundle.roleAssets.get(role.id);
      if (!assets) continue;

      // —— 先备份该工作区三件套（失败即跳过本角色，绝不无备份就动手）——
      try {
        writeJsonAtomic(
          path.join(backupRoot, `${role.id}.json`),
          {
            role: role.id,
            name: role.name,
            workspaceKey: wsKey,
            backedUpAt: Date.now(),
            knowledge: stores.knowledge.exportAll(wsKey),
            memory: stores.memory.exportAll(wsKey),
            skills: stores.skills.exportAll(wsKey),
          },
          { secret: true }, // 含记忆等数据，按机密权限落盘
        );
      } catch (e) {
        log.warn(`恢复出厂·备份「${username}/${role.id}」失败，跳过该角色（绝不无备份就动）：` + (e as Error).message);
        continue;
      }

      const res: RoleRestoreResult = {
        id: role.id,
        name: role.name,
        knowledgeRemoved: 0,
        knowledgeRestored: 0,
        skillsRemoved: 0,
        skillsRestored: 0,
        memoryRemoved: 0,
        memoryRestored: 0,
      };

      // ① 知识库：删「出厂来源」条目（含被改过正文的）→ 按种子重建；用户自建（无此来源）原样保留。
      {
        const entries = stores.knowledge.list(wsKey).entries;
        const factoryIds = entries.filter((e) => (e.source || '').startsWith('出厂种子·')).map((e) => e.id);
        for (const id of factoryIds) if (stores.knowledge.remove(wsKey, id)) res.knowledgeRemoved += 1;
        for (const k of assets.knowledge) {
          if (stores.knowledge.create(wsKey, { title: k.title, content: k.content, source: k.source, enabled: k.enabled !== false })) {
            res.knowledgeRestored += 1;
          }
        }
      }

      // ② 技能：删「指令或名称命中种子」的条目（占着出厂槽位的）→ 按种子重建；用户自建技能原样保留。
      {
        const bundlePrompts = new Set(assets.skills.map((s) => s.prompt));
        const bundleNames = new Set(assets.skills.map((s) => s.name));
        const skills = stores.skills.list(wsKey).skills;
        const killIds = skills.filter((s) => bundlePrompts.has(s.prompt) || bundleNames.has(s.name)).map((s) => s.id);
        for (const id of killIds) if (stores.skills.remove(wsKey, id)) res.skillsRemoved += 1;
        for (const s of assets.skills) {
          if (
            stores.skills.create(wsKey, {
              name: s.name,
              prompt: s.prompt,
              category: s.category,
              description: s.description,
              knowledge: s.knowledge,
              capabilities: s.capabilities,
              steps: s.steps,
              templates: s.templates,
              enabled: s.enabled !== false,
            })
          ) {
            res.skillsRestored += 1;
          }
        }
      }

      // ③ 记忆：删「归一文本命中种子记忆」的条目 → 按种子重加；用户自己的记忆原样保留。
      {
        const bundleMemNorm = new Set(assets.memory.map((m) => normMemText(m.text)));
        const mem = stores.memory.list(wsKey);
        // 带正文删（#434）：同毫秒批量写入会撞同一个 at，只按 at 删可能误删用户自己那条同 at 记忆；带 f.text 精确定位只删种子那条。
        for (const f of mem.facts) if (bundleMemNorm.has(normMemText(f.text)) && stores.memory.remove(wsKey, 'fact', f.at, f.text)) res.memoryRemoved += 1;
        for (const p of mem.preferences) if (bundleMemNorm.has(normMemText(p.text)) && stores.memory.remove(wsKey, 'preference', p.at, p.text)) res.memoryRemoved += 1;
        for (const m of assets.memory) {
          if (stores.memory.add(wsKey, m.kind === 'preference' ? 'preference' : 'fact', m.text, !!m.important)) res.memoryRestored += 1;
        }
      }

      summary.roles.push(res);
      summary.restored = true;
    }

    if (summary.restored) {
      summary.backupDir = backupRoot;
      const tot = summary.roles.reduce(
        (a, r) => ({ k: a.k + r.knowledgeRestored, s: a.s + r.skillsRestored, m: a.m + r.memoryRestored }),
        { k: 0, s: 0, m: 0 },
      );
      log.info(
        `恢复出厂「${username}」：${summary.roles.length} 个角色，知识 ${tot.k} 条、技能 ${tot.s} 个、记忆 ${tot.m} 条（已备份至 ${backupRoot}）`,
      );
    }
  } catch (e) {
    log.warn(`恢复出厂「${username}」失败（不影响主服务）：` + (e as Error).message);
  } finally {
    seeding.delete(username);
  }
  return summary;
}

/**
 * #6e 列出出厂内置角色（供「用户管理·新建用户」勾选）：读种子清单，返回 {id,name,defaultSelected}。
 *   当前 8 个全是品牌角色（含首席）→ defaultSelected 全 true（建用户时默认全勾，所有用户出厂自带 8 角色）。
 *   日后若加入「非默认内置角色」，给其 defaultSelected=false 即在表单里默认不勾、按需勾选（开放式、零返工，
 *   正好对上用户「也可以勾选其他内置的角色」）。种子缺失 → 空数组（前端表单优雅留空，绝不报错）。
 */
export function listFactoryRoles(): Array<{ id: string; name: string; defaultSelected: boolean }> {
  const bundle = loadBundle();
  if (!bundle) return [];
  return bundle.personas.map((r) => ({ id: r.id, name: r.name, defaultSelected: true }));
}

/** 开机补播：开机后多久开始（OWLAGENT_SEED_CATCHUP_DELAY_MS 可改，测试用）、账号之间歇多久（毫秒）。 */
const CATCH_UP_DELAY_MS = 60_000;
const CATCH_UP_GAP_MS = 300;
function catchUpDelayMs(): number {
  const raw = process.env.OWLAGENT_SEED_CATCHUP_DELAY_MS;
  const v = raw ? Number(raw) : NaN;
  return Number.isFinite(v) && v >= 0 ? v : CATCH_UP_DELAY_MS;
}

/**
 * 开机补播（2026-09-27 第三份本机自检 F-07）：出厂种子升版后的增量（如 v8 把首席「调度七位专家」改实）原先只在「登录那一刻」补——
 *   一直保持登录、没重新输过密码的账号永远等不到（本机 24 个账号停在 v7，首席每轮照旧注入「再调度专家分头干」，可谁也调度不了）。
 * 这里把「播过种、版本落后、账号还在且能用」的逐个补一遍，走的就是登录时那同一个 seedForAccount（单点收口：只动出厂原文、
 *   用户改过的一条不碰、先留底、幂等）；从没播过种的账号照旧等首登（不替谁提前装角色）；一个一个来、中间歇一下，不卡对话。
 * 返回补了哪几个账号（日志 / 测试用）；任何一步出错都吞掉，绝不连累主服务。
 */
export async function catchUpSeededAccounts(appDataRoot: string, stores: SeedStores, usable: string[], gapMs = CATCH_UP_GAP_MS): Promise<string[]> {
  const bundle = loadBundle();
  if (!bundle) return [];
  const want = new Set(usable);
  const todo = Object.entries(loadState(appDataRoot).accounts)
    .filter(([u, a]) => !!u && want.has(u) && (a?.seedVersion || 0) < bundle.manifest.seedVersion)
    .map(([u]) => u);
  for (const u of todo) {
    seedForAccount(appDataRoot, u, stores); // 与登录钩子同一口径（白名单沿用账本；内部已吞异常）
    if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
  }
  if (todo.length) log.info(`开机补播：${todo.length} 个账号按新版出厂种子补齐（seedVersion=${bundle.manifest.seedVersion}）`);
  return todo;
}

/**
 * 造一个绑定到 bootstrap 真 store 实例的播种器：
 *   · runFactorySeeding()            —— heavyInit 调（本地首启 / 云端管理员启动）：给内置管理员播全部 8 角色；
 *                                       再在开机 1 分钟后，把播过种、版本落后的其余账号在后台补齐（catchUpSeededAccounts）。
 *   · seedAccount(username)          —— 登录成功钩子调（云端每个普通用户首登）：给该用户播（已固化的白名单 / 缺省全 8）。
 *   · seedRolesForAccount(u,roleIds) —— 管理员新建用户时调：按勾选的内置角色即刻播种（roleIds 缺省＝全 8、空数组＝一个不播）。
 *   · restoreRolesForAccount(u,roleIds) —— 管理员「恢复出厂配置」时调（#6d）：把该账号已安装角色的知识库/记忆/技能刷回出厂种子（先备份、留用户自建）。
 *   前三者共用同一 seedForAccount（单点收口，绝不各写一份）；恢复走 restoreFactoryForAccount（同样单点收口）。
 */
export function makeFactorySeeder(appDataRoot: string, stores: SeedStores, listUsable?: () => string[]): {
  runFactorySeeding: () => Promise<void>;
  seedAccount: (username: string) => void;
  seedRolesForAccount: (username: string, roleIds?: string[]) => void;
  restoreRolesForAccount: (username: string, roleIds?: string[]) => RestoreSummary | undefined;
} {
  const seedAccount = (username: string, opts: { isFactoryAdmin?: boolean } = {}): void => {
    try {
      seedForAccount(appDataRoot, username, stores, opts);
    } catch {
      /* seedForAccount 内部已吞异常；这里再兜一层，确保登录钩子绝不抛 */
    }
  };
  const seedRolesForAccount = (username: string, roleIds?: string[]): void => {
    try {
      // roleIds 省略 → 不带白名单 → 全 8 个（向后兼容）；空数组 → 带空白名单 → 一个都不播（管理员显式取消全部）。
      seedForAccount(appDataRoot, username, stores, roleIds ? { allowedRoleIds: roleIds } : {});
    } catch {
      /* 同 seedAccount：内部已吞异常，这里再兜一层，绝不连累「新建用户」主流程 */
    }
  };
  const restoreRolesForAccount = (username: string, roleIds?: string[]): RestoreSummary | undefined => {
    try {
      // #6d 恢复出厂配置：roleIds 省略＝该账号已安装角色全恢复；给了就只恢复其中这几个。内部已吞异常+先备份，绝不连累调用方。
      return restoreFactoryForAccount(appDataRoot, username, stores, roleIds);
    } catch {
      return undefined; // 同上：再兜一层，绝不抛
    }
  };
  const runFactorySeeding = async (): Promise<void> => {
    // 出厂内置管理员账户（开发文档 §1.3 点名的「默认管理员账户」）：标记 isFactoryAdmin，
    //   让它本就该自带的「首席品牌官」即便早先被改过名字（空人设）也能补装到位。
    seedAccount('admin', { isFactoryAdmin: true });
    if (!listUsable) return;
    const t = setTimeout(() => {
      let usable: string[] = [];
      try { usable = listUsable(); } catch { return; /* 读不到账号表：这次不补，下次开机再说 */ }
      void catchUpSeededAccounts(appDataRoot, stores, usable).catch(() => { /* 内部已吞异常；再兜一层 */ });
    }, catchUpDelayMs());
    t.unref?.();
  };
  return { runFactorySeeding, seedAccount, seedRolesForAccount, restoreRolesForAccount };
}
