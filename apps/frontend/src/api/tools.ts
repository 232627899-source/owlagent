import { apiGet, apiPut, apiPost } from './client';

/**
 * 工具/插件纳管（用户 2026-07-04·#437）：把引擎全部内置工具在插件页展示、按角色开关、恢复出厂。
 * 只存 / 改「减法名单」（关掉了哪些能力单元）——出厂＝一个都不关。按当前角色（工作区）隔离。
 */
export type ToolRisk = 'safe' | 'medium' | 'high';

export interface ToolUnit {
  /** 稳定单元 id（前端存「关掉了哪些」用这个）。 */
  id: string;
  /** 中文能力名（如「制作文档」「操作电脑」）。 */
  label: string;
  /** 一句话中文说明。 */
  desc: string;
  /** 分组（插件页按此归类展示）。 */
  category: string;
  /** 风险档：safe 安全常用 / medium 涉隐私或计费 / high 高危（改删文件·操作电脑·运行命令·操作浏览器）。 */
  risk: ToolRisk;
  /** 该单元映射到的引擎工具真名（前端只展示不用）。 */
  tools: string[];
  /** 能力声明：该单元会碰到的资源段（fs=文件 / net=网络 / proc=子进程）——「说明」弹窗据此如实展示。 */
  caps?: string[];
}

/** 权威能力目录（全部内置工具·静态·与用户无关）。 */
export function getToolCatalog(signal?: AbortSignal) {
  return apiGet<{ catalog: ToolUnit[] }>('/api/tools/catalog', { signal });
}
/** 当前角色关掉了哪些能力单元。 */
export function getToolSettings() {
  return apiGet<{ disabled: string[] }>('/api/tools/settings');
}
/** 覆盖设置当前角色关掉的能力单元（后端会净化：未知 id 忽略、去重）。 */
export function putToolSettings(disabled: string[]) {
  return apiPut<{ ok: boolean; disabled: string[] }>('/api/tools/settings', { disabled });
}
/** 恢复出厂：清空当前角色的减法名单（回到「一个都不关」）。 */
export function restoreToolFactory() {
  return apiPost<{ ok: boolean; disabled: string[] }>('/api/tools/restore-factory');
}

// ============ 编辑工具·出厂参数覆盖（仅管理员·#438 Part C） ============
/**
 * 用户 2026-07-05·#438 Part C：管理员点开每个工具能看到它完整的运作过程（说明书），
 * 并对「怎么填都不会把版面 / 生成搞坏」的安全项调出厂参数、逐工具恢复出厂。普通用户看不到这块（只能开关·Part B）。
 */
export type ToolKnobKind = 'color' | 'font' | 'text' | 'int';
export interface ToolKnob {
  /** 稳定键（存储 / 绑定用）。 */
  key: string;
  /** 中文名。 */
  label: string;
  /** 一句话说明。 */
  desc: string;
  /** 类型：颜色 / 字体 / 文本 / 整数。 */
  kind: ToolKnobKind;
  /** 落进引擎的路径（前端不用，仅后端组装时用）。 */
  path?: string;
  /** 出厂默认（展示 + 「恢复出厂」预览）。 */
  factory: string | number;
  /** 整数下限。 */
  min?: number;
  /** 整数上限 / 文本·字体字数上限。 */
  max?: number;
}
export interface ToolSpec {
  /** 运作过程（产品语言·诚实·若干句）。 */
  steps: string[];
  /** 有可调项时＝这些 knob 落到哪个引擎工具真名（改 / 恢复出厂时作路径参数）。 */
  engineTool?: string;
  /** 可调安全参数（空＝此工具无可调项）。 */
  knobs: ToolKnob[];
  /** 无可调项时的诚实说明（为什么不开放改）。 */
  locked?: string;
}

/** 全部工具的说明书 + 当前全局出厂参数覆盖（仅管理员）。overrides 按引擎工具真名分组的扁平值。 */
export function getToolOverrides() {
  return apiGet<{
    specs: Record<string, ToolSpec>;
    overrides: Record<string, Record<string, string | number>>;
  }>('/api/tools/overrides');
}
/** 覆盖某工具的出厂参数（engineTool＝make_document / make_image；后端会逐项净化，脏值回出厂）。 */
export function putToolOverride(engineTool: string, overrides: Record<string, string | number>) {
  return apiPut<{ ok: boolean; tool: string; overrides: Record<string, string | number> }>(
    `/api/tools/overrides/${encodeURIComponent(engineTool)}`,
    { overrides },
  );
}
/** 某工具恢复出厂：删掉它的覆盖（回到引擎出厂默认）。 */
export function restoreToolOverride(engineTool: string) {
  return apiPost<{ ok: boolean; tool: string; overrides: Record<string, string | number> }>(
    `/api/tools/overrides/${encodeURIComponent(engineTool)}/restore`,
  );
}
