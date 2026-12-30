/**
 * 插件预设（2026-10-18·「一切皆是插件」阶段③的第一刀：**只组合工具开关**，不碰模型与人设）。
 *
 * 一个预设＝一个名字 ＋ 一组「关掉的能力单元」（与 tools/store 的减法名单同一套 id）。
 *  · 内置两条：`builtin:all`（全开，出厂默认）与 `builtin:lean`（精简：关掉全部高危单元）；
 *  · 用户可另存自己的组合（按工作区隔离，最多 20 条）；
 *  · 应用预设＝把这份减法名单写进当前角色的工具设置——**随时可再切回全开**，铁律 0 的「只减不增、可恢复」不变。
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { TOOL_CATALOG } from '../tools/catalog.js';

export interface PluginPreset {
  id: string;
  name: string;
  /** 关掉的能力单元 id（与 TOOL_CATALOG 同源）。 */
  disabledUnits: string[];
  /** 内置预设不可删改（应用照常）。 */
  builtin?: boolean;
  /** 这一套里指定的对话模型（可选·2026-10-18 预设重版）：应用时一并切成它；provider/model 任一为空＝只管工具。 */
  model?: { providerId: string; model: string };
  createdAt?: number;
}

const MAX_PRESETS = 20;
const MAX_NAME = 24;
const KNOWN = new Set(TOOL_CATALOG.map((u) => u.id));

/** 内置两条：全开＝出厂；精简＝关掉全部高危单元（操作电脑/浏览器/命令/改删文件这些）。 */
export const BUILTIN_PRESETS: PluginPreset[] = [
  { id: 'builtin:all', name: '全开（默认）', disabledUnits: [], builtin: true },
  {
    id: 'builtin:lean',
    name: '精简',
    disabledUnits: TOOL_CATALOG.filter((u) => u.risk === 'high').map((u) => u.id),
    builtin: true,
  },
];

interface PresetFile {
  users: Record<string, PluginPreset[]>;
}

export class PresetStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'plugin-presets.json');
  }

  private load(): PresetFile {
    const d = readJsonSafe<PresetFile>(this.file, { users: {} });
    return d && typeof d === 'object' && d.users && typeof d.users === 'object' ? d : { users: {} };
  }

  /** 内置在前、用户自建在后；同一工作区只回自己的。 */
  list(workspaceKey: string): PluginPreset[] {
    const mine = this.load().users[workspaceKey] || [];
    return [...BUILTIN_PRESETS, ...mine];
  }

  /** 新建一条用户预设；名字空/过长/重名/超额 → 返回 error（调用方如实回给用户）。 */
  create(workspaceKey: string, input: { name?: unknown; disabledUnits?: unknown; model?: unknown }): { preset?: PluginPreset; error?: string } {
    const name = String(input.name ?? '').trim().slice(0, MAX_NAME);
    if (!name) return { error: '给预设起个名字' };
    const d = this.load();
    const mine = d.users[workspaceKey] || [];
    if (mine.length >= MAX_PRESETS) return { error: `最多存 ${MAX_PRESETS} 条预设，先删一条再存` };
    if ([...BUILTIN_PRESETS, ...mine].some((p) => p.name === name)) return { error: '已经有同名预设了，换个名字' };
    const units = Array.isArray(input.disabledUnits) ? input.disabledUnits : [];
    const disabledUnits = [...new Set(units.map((x) => String(x)).filter((x) => KNOWN.has(x)))];
    // 模型可选：只认「providerId 与 model 都是非空字符串」的两段；缺一段＝这条预设只管工具（不猜、不兜底）。
    const rawModel = (input.model ?? {}) as { providerId?: unknown; model?: unknown };
    const model = typeof rawModel.providerId === 'string' && rawModel.providerId.trim() && typeof rawModel.model === 'string' && rawModel.model.trim()
      ? { providerId: String(rawModel.providerId).slice(0, 80), model: String(rawModel.model).slice(0, 120) }
      : undefined;
    const preset: PluginPreset = { id: 'p-' + randomUUID(), name, disabledUnits, ...(model ? { model } : {}), createdAt: Date.now() };
    d.users[workspaceKey] = [...mine, preset];
    writeJsonAtomic(this.file, d, { secret: true });
    return { preset };
  }

  /** 删除一条用户预设（内置不可删）。 */
  remove(workspaceKey: string, id: string): { removed: boolean; error?: string } {
    if (BUILTIN_PRESETS.some((p) => p.id === id)) return { removed: false, error: '内置预设不能删' };
    const d = this.load();
    const mine = d.users[workspaceKey] || [];
    const next = mine.filter((p) => p.id !== id);
    if (next.length === mine.length) return { removed: false, error: '预设不存在' };
    d.users[workspaceKey] = next;
    writeJsonAtomic(this.file, d, { secret: true });
    return { removed: true };
  }

  /** 取一条（内置或自己的）。 */
  get(workspaceKey: string, id: string): PluginPreset | null {
    return this.list(workspaceKey).find((p) => p.id === id) || null;
  }
}
