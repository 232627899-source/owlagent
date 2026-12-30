import path from 'node:path';
import fs from 'node:fs';
import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { resolveWorkspaceKey, newRoleWorkspaceKey, type RoleRef } from '../roles/workspace.js';

/**
 * 角色 / 人设（05 篇模块 4 / 权限 profiles）：让用户定制几个"专门的 AI 助手"——
 * 每个角色＝名称 + 一段人设/职责描述（系统提示）。选中某角色后，对话时把它作为**调用方系统消息**
 * 注入引擎（build_system_prompt 的 caller_system 层，叠在 OwlAgent 稳定身份之上、不改底层身份）。
 *
 * 按用户隔离、落盘到应用数据根（与 memory/jobs 同思路）。身份红线由引擎稳定层保证，
 * 人设只增不override（始终保持"我是 OwlAgent"的自主研发身份、不被改写）。
 */
export interface Persona {
  id: string;
  name: string;
  /** 人设/职责描述：作为 caller_system 注入（如"你是科宏的测温产品专家，回答专业、给型号建议"）。 */
  prompt: string;
  /**
   * 该角色的独立工作区键（⑧ 角色=独立工作区）：所有按角色隔离的数据（记忆/技能/模型/知识库/通道/
   * 网关/插件/MCP/日志/对话）都用它分区。**默认角色＝用户名**（承载既有数据，零迁移、永不丢）；
   * 其余角色＝独立键 r:<id>。旧数据缺该字段时由 load() 一次性迁移补齐。
   */
  workspaceKey: string;
  createdAt: number;
  updatedAt: number;
}
/**
 * ⑧ 默认助手（未选任何角色时）的可编辑名称 + 人设。工作区＝用户名（既有数据），不另开空间。
 * 首席品牌官＝默认角色，与七专家一样**只读自己工作区**：绝不跨角色聚合其他角色的知识库/技能/记忆
 * （用户 2026-06-30「不要跨角色调用其他角色的技能、知识库和记忆了，还是只调用自己的」）。
 * 早期「首席聚合七专家」的 extraKnowledgeKeys/extraSkillKeys 指针已撤掉；旧账户残留的指针由 load() 迁移剥除。
 */
export interface DefaultRole {
  name: string;
  prompt: string;
}
/** 默认助手内置名（用户可改）。 */
export const DEFAULT_ROLE_NAME = '默认 OwlAgent 助手';

interface UserPersonas {
  list: Persona[];
  activeId?: string;
  /** ⑧ 默认助手的自定义名称/人设（缺省＝内置名、空人设）。 */
  defaultRole?: DefaultRole;
}
interface PersonasFile {
  users: Record<string, UserPersonas>;
}

const MAX_PERSONAS = 50;
const MAX_NAME = 40;
const MAX_PROMPT = 2000;

function empty(): UserPersonas {
  return { list: [], activeId: undefined };
}

export interface PersonaInput {
  name?: unknown;
  prompt?: unknown;
}

export class PersonaStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'personas.json');
  }
  private load(): PersonasFile {
    // 首响加速⑤（2026-08-24 阶段1「配置快照/版本缓存」）：activePrompt 每轮对话都触发一次全量读盘解析（130KB×N），
    //   与技能/模型库同款 mtime+size 缓存——文件没变零解析、写后即刻刷新、外部改动立刻感知；迁移逻辑逐字不变（见下）。
    try {
      const st = fs.statSync(this.file);
      if (this.cache && st.mtimeMs === this.cache.mtimeMs && st.size === this.cache.size) return this.cache.data;
    } catch {
      this.cache = null; // 文件不存在 → 走下方正常读取（readJsonSafe 回默认）
    }
    const d = readJsonSafe<PersonasFile>(this.file, { users: {} });
    // ⑧ 迁移（幂等）：**每个角色一律独立工作区键 r:<id>**——给缺键的补上，并把误占了"用户名/默认"键的角色
    // 改成独立键（修上线后发现的 bug：首个创建的角色和「默认助手」共享同一份数据）。"默认助手"＝未选角色＝用户名，
    // 不该被任何角色占用。既有数据始终留在用户名工作区（默认助手），不搬动、不丢失。补齐后落盘，下次无改动即跳过。
    let changed = false;
    for (const [username, u] of Object.entries(d.users)) {
      if (!u) continue;
      // 迁移（幂等·一次性）：剥除旧版「首席聚合七专家」残留在默认角色上的指针 extraKnowledgeKeys/extraSkillKeys。
      //   首席现在与七专家一样只调自己（用户 2026-06-30）——这些指针已无任何读侧代码引用，留着只是脏数据；
      //   清掉即把老账户的首席「恢复到出厂只调自己」（#6c），绝不触碰用户任何自有知识库/技能/记忆内容。
      const dr = u.defaultRole as (DefaultRole & { extraKnowledgeKeys?: unknown; extraSkillKeys?: unknown }) | undefined;
      if (dr && ('extraKnowledgeKeys' in dr || 'extraSkillKeys' in dr)) {
        delete dr.extraKnowledgeKeys;
        delete dr.extraSkillKeys;
        changed = true;
      }
      if (!u.list?.length) continue;
      for (const p of u.list) {
        if (!p.workspaceKey || p.workspaceKey === username) {
          p.workspaceKey = newRoleWorkspaceKey(p.id);
          changed = true;
        }
      }
    }
    if (changed) {
      try {
        this.save(d);
      } catch {
        /* 迁移落盘失败不致命：内存里已补齐，下次再试 */
      }
    }
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d };
    } catch {
      this.cache = null;
    }
    return d;
  }
  private cache: { mtimeMs: number; size: number; data: PersonasFile } | null = null;
  private save(d: PersonasFile): void {
    writeJsonAtomic(this.file, d);
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d }; // 写后即刻刷新缓存（下读免重解析）
    } catch {
      this.cache = null;
    }
  }

  /** 列出该用户的全部角色 + 当前选中 id + 默认助手（可编辑名称/人设）配置。 */
  list(username: string): { personas: Persona[]; activeId?: string; defaultRole: DefaultRole } {
    const u = this.load().users[username] || empty();
    return { personas: u.list, activeId: u.activeId, defaultRole: this.defaultRoleOf(u) };
  }

  private defaultRoleOf(u: UserPersonas): DefaultRole {
    // 首席＝默认角色只读自己工作区（不跨角色聚合）：只透传可编辑的 name/prompt，无任何聚合指针。
    return { name: u.defaultRole?.name || DEFAULT_ROLE_NAME, prompt: u.defaultRole?.prompt || '' };
  }

  /** ⑧ 编辑「默认助手」的名称/人设（未选任何角色时生效；工作区仍＝用户名既有数据，不另开空间）。 */
  setDefaultRole(username: string, input: PersonaInput): DefaultRole {
    const d = this.load();
    const u = (d.users[username] ||= empty());
    const cur = this.defaultRoleOf(u);
    const name = input.name !== undefined ? clampStr(input.name, MAX_NAME) || cur.name : cur.name;
    const prompt = input.prompt !== undefined ? clampStr(input.prompt, MAX_PROMPT) : cur.prompt;
    // 首席只读自己工作区：默认角色只存 name/prompt，无聚合指针可保留。
    u.defaultRole = { name: name || DEFAULT_ROLE_NAME, prompt };
    this.save(d);
    return u.defaultRole;
  }

  get(username: string, id: string): Persona | undefined {
    return (this.load().users[username]?.list || []).find((p) => p.id === id);
  }

  create(username: string, input: PersonaInput): Persona | null {
    if (!username) return null;
    const name = clampStr(input.name, MAX_NAME);
    const prompt = clampStr(input.prompt, MAX_PROMPT);
    if (!name || !prompt) return null;
    const d = this.load();
    const u = (d.users[username] ||= empty());
    if (u.list.length >= MAX_PERSONAS) return null;
    const now = Date.now();
    const id = newId();
    // ⑧（用户 2026-06-13 修正）：**每个创建的角色一律拿独立工作区键 r:<id>**，绝不占用"用户名/默认"——
    // 否则第一个角色会和「默认助手」共享同一份数据（上线后发现的 bug）。默认助手＝未选角色时才＝用户名。
    const workspaceKey = newRoleWorkspaceKey(id);
    const p: Persona = { id, name, prompt, workspaceKey, createdAt: now, updatedAt: now };
    u.list.unshift(p);
    if (!u.activeId) u.activeId = p.id; // 第一个角色默认选中
    this.save(d);
    return p;
  }

  update(username: string, id: string, patch: PersonaInput): Persona | null {
    const d = this.load();
    const p = d.users[username]?.list.find((x) => x.id === id);
    if (!p) return null;
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) p.name = n;
    }
    if (patch.prompt !== undefined) {
      const t = clampStr(patch.prompt, MAX_PROMPT);
      if (t) p.prompt = t;
    }
    p.updatedAt = Date.now();
    this.save(d);
    return p;
  }

  remove(username: string, id: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const i = u.list.findIndex((p) => p.id === id);
    if (i < 0) return false;
    u.list.splice(i, 1);
    if (u.activeId === id) u.activeId = u.list[0]?.id; // 删了选中的 → 顺延到第一个（或无）
    this.save(d);
    return true;
  }

  /** 选中某角色；传 null 取消选中（回到默认 OwlAgent 助手）。 */
  setActive(username: string, id: string | null): boolean {
    const d = this.load();
    const u = (d.users[username] ||= empty());
    if (id === null) {
      u.activeId = undefined;
      this.save(d);
      return true;
    }
    if (!u.list.some((p) => p.id === id)) return false;
    u.activeId = id;
    this.save(d);
    return true;
  }

  /** 取当前生效的人设文本（供对话注入 caller_system）：选中角色→其人设；未选→默认助手的人设（可空）。 */
  activePrompt(username: string): string {
    const u = this.load().users[username];
    if (!u) return '';
    if (u.activeId) return u.list.find((p) => p.id === u.activeId)?.prompt || '';
    return this.defaultRoleOf(u).prompt; // 未选角色 → 默认助手的人设（用户可编辑）
  }

  /**
   * ⑧ 取当前选中角色的「工作区键」：所有按角色隔离的数据（记忆/技能/模型/知识库/通道/网关/插件/MCP/
   * 日志/对话）用它分区。默认角色→用户名（承载既有数据）；其余→r:<id>；无角色/无选中→回退默认或用户名
   * （保证既有数据永不丢/永不空）。各数据 store 后续统一改用本键取代直接用 username。
   */
  activeWorkspaceKey(username: string): string {
    if (!username) return '';
    const u = this.load().users[username];
    if (!u?.list?.length) return username;
    const refs: RoleRef[] = u.list.map((p) => ({
      id: p.id,
      workspaceKey: p.workspaceKey || username,
      isDefault: (p.workspaceKey || username) === username,
    }));
    return resolveWorkspaceKey(username, refs, u.activeId);
  }

  /**
   * ⑧ 该用户「全部工作区键」：默认角色键＝用户名 + 各角色各自的 workspaceKey（去重；至少含用户名本身，无任何角色时也回退它，承载既有数据）。
   * 供管理员「批量插件授权」把工具开关一次性写到该用户的**每个角色工作区**——否则用户切到非默认角色时看不到批量设置，
   * 会出现「管理员改了却没生效」（工具开关本按工作区隔离，见 tools/store.ts）。只读、纯派生，绝不改任何数据。
   */
  allWorkspaceKeys(username: string): string[] {
    if (!username) return [];
    const keys = new Set<string>([username]);
    for (const p of this.load().users[username]?.list || []) keys.add(p.workspaceKey || username);
    return [...keys];
  }

  /**
   * ⑧ 网关/后台用：按「工作区键」反查该角色的人设文本（跨用户找其拥有的角色）。
   * 后台收发循环按通道所属角色（workspaceKey）生成回复时，应注入**该角色**的人设而非"用户当前选中角色"。
   * 默认角色键＝用户名；找不到（如该工作区无对应角色）回空串＝默认 OwlAgent 身份。
   */
  promptByWorkspaceKey(workspaceKey: string): string {
    if (!workspaceKey) return '';
    for (const u of Object.values(this.load().users)) {
      const p = u.list.find((x) => (x.workspaceKey || '') === workspaceKey);
      if (p) return p.prompt || '';
    }
    return '';
  }

  /**
   * T131 按「工作区键」反查**拥有该角色的账号名**（记账/分账要落到人头上）——
   * 与 promptByWorkspaceKey 同一把尺、同一趟遍历（本库的 users 键即账号名）。
   * 只管 r:<id> 这类角色键；默认角色键（＝用户名）由调用方 usernameForWorkspaceKey 直接原样返回。找不到回空串。
   */
  ownerOfWorkspaceKey(workspaceKey: string): string {
    if (!workspaceKey) return '';
    for (const [username, u] of Object.entries(this.load().users)) {
      if (u?.list?.some((x) => (x.workspaceKey || '') === workspaceKey)) return username;
    }
    return '';
  }
}
