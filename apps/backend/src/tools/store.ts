import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { sanitizeUnitIds, unitsToEngineTools } from './catalog.js';
import {
  editableEngineTools,
  isEditableEngineTool,
  overridesToEnginePayload,
  sanitizeOverrideFlat,
} from './spec.js';

/**
 * 工具/插件纳管·存储（用户 2026-07-04·#437 / 2026-07-05·#438 Part C）。承载两件事、各存一个文件：
 *
 *   ① 按角色的「减法名单」（tool-settings.json）——每个角色关掉了哪些能力单元（disabled unit ids）。
 *      出厂＝一个都不关（空），逐字节零回归。⑧ 按「当前角色的工作区」隔离（workspaceKey，默认角色＝用户名）：
 *      一个角色 / 用户改不动另一个角色 / 用户的工具开关。安全先行·只减不增：后端把「关掉的单元」摊平成引擎工具真名
 *      （disabled_tools）随每次 spawn 下发（网页对话 / 外部通道 / 定时任务三处同口径），引擎据此把这些工具从暴露给
 *      模型的清单里剔除；它绝不放开任何被授权门 / 媒体配置关着的工具——恢复出厂＝清空减法名单。
 *
 *   ② 全局的「管理员出厂参数覆盖」（tool-overrides.json·#438 Part C）——管理员为**所有人**重调某工具的出厂表现
 *      （只开放「怎么填都不会把版面 / 生成搞坏」的安全项：制作文档的默认字体 + Word 标题配色、生成图片的统一风格追加语
 *      + 简易模型描述字数上限；见 spec.ts）。全局一份（非按角色），随每次 spawn 下发（tool_overrides）。缺省 / 没调
 *      → 引擎逐字节回出厂（零回归）。存进来的值后端 + 引擎两侧各校验一遍，脏值一律丢回出厂。
 */

interface RoleToolSettings {
  /** 关掉的能力单元 id（catalog.ts 的 unit id）。空＝一个都不关。 */
  disabled: string[];
}
interface ToolSettingsFile {
  users: Record<string, RoleToolSettings>;
}

/** 全局出厂参数覆盖文件：{ tools: { make_document:{...扁平}, make_image:{...扁平} } }。 */
interface ToolOverridesFile {
  tools: Record<string, Record<string, string | number>>;
}

export class ToolSettingsStore {
  private readonly file: string;
  private readonly overridesFile: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'tool-settings.json');
    this.overridesFile = path.join(appDataRoot, 'tool-overrides.json');
  }
  private load(): ToolSettingsFile {
    return readJsonSafe<ToolSettingsFile>(this.file, { users: {} });
  }
  private save(d: ToolSettingsFile): void {
    writeJsonAtomic(this.file, d);
  }
  private loadOverrides(): ToolOverridesFile {
    return readJsonSafe<ToolOverridesFile>(this.overridesFile, { tools: {} });
  }
  private saveOverrides(d: ToolOverridesFile): void {
    writeJsonAtomic(this.overridesFile, d);
  }

  /** 该角色关掉的能力单元 id（已净化：只留合法、去重）。缺省→空数组。 */
  getDisabledUnits(workspaceKey: string): string[] {
    if (!workspaceKey) return [];
    const u = this.load().users[workspaceKey];
    return sanitizeUnitIds(u?.disabled);
  }

  /** 覆盖设置该角色关掉的能力单元 id（净化后落盘）。返回落盘后的净化结果。 */
  setDisabledUnits(workspaceKey: string, ids: unknown): string[] {
    const clean = sanitizeUnitIds(ids);
    if (!workspaceKey) return clean;
    const d = this.load();
    (d.users[workspaceKey] ||= { disabled: [] }).disabled = clean;
    this.save(d);
    return clean;
  }

  /** 恢复出厂：清空该角色的减法名单（回到「一个都不关」的默认态）。 */
  restoreFactory(workspaceKey: string): void {
    if (!workspaceKey) return;
    const d = this.load();
    if (d.users[workspaceKey]) {
      delete d.users[workspaceKey];
      this.save(d);
    }
  }

  /**
   * 该角色本轮要**关掉**的引擎工具真名（disabled_tools）。把关掉的能力单元摊平成引擎工具真名，随 spawn 下发。
   * 出厂 / 没关任何单元 → 空数组（引擎收到空 disabled_tools＝不关任何工具·零回归）。
   */
  disabledEngineTools(workspaceKey: string): string[] {
    return unitsToEngineTools(this.getDisabledUnits(workspaceKey));
  }

  // ============ 全局出厂参数覆盖（#438 Part C·管理员为所有人重调工具出厂表现） ============

  /**
   * 当前全局覆盖（按工具的**扁平**净化视图，供插件页「编辑」回显）。读盘时再净化一遍：
   * 只留可编辑工具、只留合法 knob 值（脏数据即便曾落盘也不会带出来）。没调过 → 每个工具空对象。
   */
  getToolOverridesFlat(): Record<string, Record<string, string | number>> {
    const raw = this.loadOverrides().tools || {};
    const out: Record<string, Record<string, string | number>> = {};
    for (const engineTool of editableEngineTools()) {
      out[engineTool] = sanitizeOverrideFlat(engineTool, raw[engineTool]);
    }
    return out;
  }

  /**
   * 覆盖设置某工具的出厂参数（净化后**整节替换**该工具节点；非可编辑工具→原样不动并返回空）。
   * 返回该工具落盘后的净化结果（扁平）。
   */
  setToolOverride(engineTool: string, flatPatch: unknown): Record<string, string | number> {
    if (!isEditableEngineTool(engineTool)) return {};
    const clean = sanitizeOverrideFlat(engineTool, flatPatch);
    const d = this.loadOverrides();
    d.tools ||= {};
    if (Object.keys(clean).length) d.tools[engineTool] = clean;
    else delete d.tools[engineTool]; // 全脏 / 清空＝该工具回出厂（不留空壳）
    this.saveOverrides(d);
    return clean;
  }

  /** 恢复某工具出厂：删掉它的覆盖节点（回到引擎出厂默认）。非可编辑工具→无操作。 */
  restoreToolOverride(engineTool: string): void {
    if (!isEditableEngineTool(engineTool)) return;
    const d = this.loadOverrides();
    if (d.tools && d.tools[engineTool]) {
      delete d.tools[engineTool];
      this.saveOverrides(d);
    }
  }

  /**
   * 本轮随 spawn 下发的 **tool_overrides**（引擎负载形状：make_document 的 word_* 收进 word:{h1,h2,h3}）。
   * 没调过任何工具 → {}（引擎收到＝全出厂·逐字节零回归）。全局一份，网页对话 / 外部通道 / 定时任务同口径。
   */
  effectiveOverrides(): Record<string, unknown> {
    return overridesToEnginePayload(this.getToolOverridesFlat());
  }
}
