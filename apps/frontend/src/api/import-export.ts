/**
 * 通用导入导出（模块D §6.4「抽一个通用的导入导出面板，技能/知识/记忆三处复用，同一逻辑只留一处」）：
 * 这里收口三处共用的「冲突裁决 / 归一化预扫描 / 回执 / 可选项」形状，供通用面板组件 ImportExportPanel.vue 使用。
 * 各实体（知识库/记忆/技能）自家的 API 类型与这些结构上同形，适配时按需把字段映射成统一的 name 即可。
 */

/** 单个冲突的处置：覆盖既有 / 跳过不导 / 两者都留（单值项 keep 等同保留现有）。与后端 core/import-resolution.ts 同集。 */
export type ConflictResolution = 'overwrite' | 'skip' | 'keep';

/** 用户对冲突的裁决：default＝整批默认；perName＝按显示名逐条覆盖默认。 */
export interface ImportResolution {
  default?: ConflictResolution;
  perName?: Record<string, ConflictResolution>;
}

/** 预扫描里单条的分类：全新 / 与既有完全相同(自动略过) / 同名但内容不同(需裁决) / 非法。 */
export type ImportItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';

/** 归一化后的预扫描项（各实体把自家字段——知识库 title、记忆 kind/name——映射成统一的 name）。 */
export interface NormalizedPreviewItem {
  name: string;
  status: ImportItemStatus;
  /** 冲突项对比用：既有 / 待导入正文字数。 */
  existingLen?: number;
  incomingLen?: number;
}

/** 归一化后的预扫描结果：逐条分类 + 四类计数 + 去重后的冲突名清单（供「全部覆盖/全部跳过」一键整批 + 逐条裁决）。 */
export interface NormalizedPreview {
  items: NormalizedPreviewItem[];
  counts: { new: number; identical: number; conflict: number; invalid: number };
  conflictNames: string[];
}

/** 覆盖式导入明细回执：新增/覆盖/跳过/都留/相同略过/非法 各几条。 */
export interface ImportDetail {
  added: number;
  overwritten: number;
  skipped: number;
  kept: number;
  identicalSkipped: number;
  invalid: number;
}

/** 导入回执（通用面板只读这几项渲染中文提示；各实体真实回执结构上满足即可，其余字段透传由父面板用）。 */
export interface ImportReceiptLike {
  result?: ImportDetail;
  imported?: number;
  skippedDup?: number;
  skippedInvalid?: number;
}

/** 选择性导出的可选项：id＝后端定位键（记忆为 ref 如 fact:&lt;at&gt;）、name＝显示名、size＝正文字节估算（可选，用于「约多大」体量预估）。 */
export interface SelectableItem {
  id: string;
  name: string;
  size?: number;
}

/** 导出包至少有 count（用于下载文件名与回执）；其余字段在序列化为 JSON 文件时一并透传。 */
export interface ExportablePackage {
  count: number;
}

/** 冲突裁决的一个可选项（实体自定义：知识库三选「覆盖/跳过/都留」；记忆画像单值二选「覆盖/保留现有」）。 */
export interface ResolutionOption {
  value: ConflictResolution;
  label: string;
}
