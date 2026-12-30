import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * 插件（05 篇模块 7 / 权限 plugins）：比技能更重的扩展包，可为系统**新增命令、新增外部通道适配、
 * 新增记忆/能力提供方**（文档 122）。
 *
 * 本 store 是**管理层**：按用户隔离地登记"装了哪些插件、各自的版本/能力/来源、启停状态"，对应文档
 * 功能要求"列出 / 安装更新卸载 / 启用禁用单个"。插件代码的真实加载与子命令/适配器/记忆提供方注册
 * 由引擎插件系统完成（06 篇），属引擎大件；本层先承载"插件清单与生命周期管理"这一可立即落地、且
 * 引擎接入后即可直接消费的地基。
 */

/** 插件能力声明：command 新增命令 / channel 外部通道适配 / memory 记忆提供方 / tool 工具。 */
export const PLUGIN_CAPABILITIES = ['command', 'channel', 'memory', 'tool'] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

/** 来源：builtin 内置 / local 本地路径 / registry 插件源（包名或 URL）。 */
export type PluginSource = 'builtin' | 'local' | 'registry';

export interface Plugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  capabilities: PluginCapability[];
  source: PluginSource;
  /** 来源引用：本地路径 / 包名 / URL（builtin 可空）。 */
  sourceRef?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

interface UserPlugins {
  list: Plugin[];
}
interface PluginsFile {
  users: Record<string, UserPlugins>;
}

const MAX_PLUGINS = 100;
const MAX_NAME = 60;
const MAX_VERSION = 24;
const MAX_DESC = 300;
const MAX_AUTHOR = 60;
const MAX_REF = 400;
const SOURCES: PluginSource[] = ['builtin', 'local', 'registry'];

function empty(): UserPlugins {
  return { list: [] };
}
function normCaps(v: unknown): PluginCapability[] {
  if (!Array.isArray(v)) return [];
  const out: PluginCapability[] = [];
  for (const x of v) {
    if (PLUGIN_CAPABILITIES.includes(x as PluginCapability) && !out.includes(x as PluginCapability)) {
      out.push(x as PluginCapability);
    }
  }
  return out;
}

export interface PluginInput {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  author?: unknown;
  capabilities?: unknown;
  source?: unknown;
  sourceRef?: unknown;
  enabled?: unknown;
}

export class PluginsStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'plugins.json');
  }
  private load(): PluginsFile {
    return readJsonSafe<PluginsFile>(this.file, { users: {} });
  }
  private save(d: PluginsFile): void {
    writeJsonAtomic(this.file, d);
  }

  /** 可选能力目录，供前端渲染"安装插件"表单。 */
  capabilities(): readonly PluginCapability[] {
    return PLUGIN_CAPABILITIES;
  }

  list(username: string): { plugins: Plugin[] } {
    const u = this.load().users[username] || empty();
    return { plugins: u.list };
  }

  get(username: string, id: string): Plugin | undefined {
    return this.load().users[username]?.list.find((p) => p.id === id);
  }

  /** 安装插件＝登记一份清单（manifest）。 */
  install(username: string, input: PluginInput): Plugin | null {
    if (!username) return null;
    const name = clampStr(input.name, MAX_NAME);
    if (!name) return null;
    const d = this.load();
    const u = (d.users[username] ||= empty());
    if (u.list.length >= MAX_PLUGINS) return null;
    const srcRaw = clampStr(input.source, 24) as PluginSource;
    const source: PluginSource = SOURCES.includes(srcRaw) ? srcRaw : 'local';
    const now = Date.now();
    const p: Plugin = {
      id: randomUUID(),
      name,
      version: clampStr(input.version, MAX_VERSION) || '1.0.0',
      description: clampStr(input.description, MAX_DESC) || undefined,
      author: clampStr(input.author, MAX_AUTHOR) || undefined,
      capabilities: normCaps(input.capabilities),
      source,
      sourceRef: clampStr(input.sourceRef, MAX_REF) || undefined,
      enabled: input.enabled === undefined ? true : !!input.enabled,
      createdAt: now,
      updatedAt: now,
    };
    u.list.unshift(p);
    this.save(d);
    return p;
  }

  /** 更新插件清单（改版本/说明/能力/来源等）。 */
  update(username: string, id: string, patch: PluginInput): Plugin | null {
    const d = this.load();
    const p = d.users[username]?.list.find((x) => x.id === id);
    if (!p) return null;
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) p.name = n;
    }
    if (patch.version !== undefined) {
      const v = clampStr(patch.version, MAX_VERSION);
      if (v) p.version = v;
    }
    if (patch.description !== undefined) p.description = clampStr(patch.description, MAX_DESC) || undefined;
    if (patch.author !== undefined) p.author = clampStr(patch.author, MAX_AUTHOR) || undefined;
    if (patch.capabilities !== undefined) p.capabilities = normCaps(patch.capabilities);
    if (patch.source !== undefined) {
      const s = clampStr(patch.source, 24) as PluginSource;
      if (SOURCES.includes(s)) p.source = s;
    }
    if (patch.sourceRef !== undefined) p.sourceRef = clampStr(patch.sourceRef, MAX_REF) || undefined;
    if (patch.enabled !== undefined) p.enabled = !!patch.enabled;
    p.updatedAt = Date.now();
    this.save(d);
    return p;
  }

  setEnabled(username: string, id: string, enabled: boolean): Plugin | null {
    return this.update(username, id, { enabled });
  }

  /** 卸载插件。 */
  remove(username: string, id: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const i = u.list.findIndex((p) => p.id === id);
    if (i < 0) return false;
    u.list.splice(i, 1);
    this.save(d);
    return true;
  }
}
