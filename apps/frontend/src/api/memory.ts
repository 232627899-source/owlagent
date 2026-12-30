import { apiGet, postImport, apiPut, apiDelete, apiPost, authHeaders } from './client';

/** 长期记忆（范式六 透明可干预）：事实 / 偏好两类离散条目 + 用户画像(滚动摘要)，按用户隔离。 */
export type MemoryKind = 'fact' | 'preference';
export interface MemoryItem {
  text: string;
  at: number;
  /** 重要度：用户明示"记住"/稳定偏好 → true，注入与淘汰时优先保留。 */
  imp?: boolean;
  /**
   * 自动记住（范式六·透明）：true＝这条是 AI 在对话里自动记下的（会话后台自动提取，或模型在网页/微信/企微/钉钉/飞书里主动 remember），
   * 而非用户在记忆面板里手动录入。面板据此把「AI 悄悄记的」标蓝加「自动记住」备注、与手动条目区分；
   * 用户一旦手动编辑或再次手动录入同一条 → 后端清掉本标（视为「用户接管」）。缺省＝手动/出厂/导入。
   */
  auto?: boolean;
  /**
   * 已被更正（2026-09-15）：AI 后来记下了这件事的新说法（价格、日期、格式等变了），这条旧值留档不删、不再告诉模型。
   * 面板据此标「已更正」、字色放淡；用户编辑它即重新生效。缺省＝有效。
   */
  supersededAt?: number;
  /**
   * 时效（2026-09-21·用户「不能张冠李戴」）：durable 长期（缺省·跨所有对话）/ situational 一事一议（只在记下它的那次对话，或你再提到 topic 那件事时才用）/
   * temporal 有时限（到 validUntil 为止，过期就不再告诉模型、面板标「已过期」可恢复）。
   */
  validity?: 'durable' | 'situational' | 'temporal';
  /** 一事一议：那件事的短名。 */
  topic?: string;
  /** 有时限：到期时刻（ms）。 */
  validUntil?: number;
  /** 在哪次对话 / 哪条通道里学到的（备注）。 */
  scopeId?: string;
}
export type MemoryValidity = NonNullable<MemoryItem['validity']>;
export interface MemoryList {
  facts: MemoryItem[];
  preferences: MemoryItem[];
  /** 用户画像：一段滚动更新的概览摘要（自我进化产物）。 */
  profile: string;
}

export function getMemory() {
  return apiGet<MemoryList>('/api/memory');
}
export function addMemory(kind: MemoryKind, text: string, span?: { validity?: MemoryValidity; topic?: string; validUntil?: string }) {
  return apiPost<{ ok: boolean; list: MemoryList }>('/api/memory', { kind, text, ...(span || {}) });
}
/**
 * 改一条记忆的时效（2026-09-21）：长期 / 一事一议（带 topic）/ 有时限（validUntil 写日期 2026-09-26 或「本周内」这类原话）。
 * 后端认不出到期、一事一议没话题 → 404 不改。text 同「重要」：同毫秒撞 at 时消歧。
 */
export function setMemoryValidity(kind: MemoryKind, at: number, span: { validity: MemoryValidity; topic?: string; validUntil?: string }, text?: string) {
  return apiPost<{ ok: boolean; list: MemoryList }>(`/api/memory/${kind}/${at}/validity`, { ...span, text });
}
/** 旧记忆按时效整理一遍（确定性·只标不删）：返回改了哪几条。 */
export function reclassifyMemory() {
  return apiPost<{ ok: boolean; changed: Array<{ kind: MemoryKind; at: number; text: string; label: string }>; list: MemoryList }>('/api/memory/reclassify', {});
}
/**
 * 编辑一条记忆。prevText＝这条**改动前**的原正文：同毫秒批量写入会撞同一个 at，带上原正文才能改中你真正点的那条、
 * 绝不改错旁边那条同 at 的（缺省则后端退回按 at 定位首个，向后兼容）。
 */
export function updateMemory(kind: MemoryKind, at: number, text: string, prevText?: string) {
  return apiPut<{ ok: boolean; list: MemoryList }>(`/api/memory/${kind}/${at}`, { text, prevText });
}
/**
 * 删除一条记忆。text＝该条正文（DELETE 无请求体，走 query 传）：同毫秒批量写入会撞同一个 at，带上正文才能删中你
 * 真正点的那条、绝不误删旁边那条同 at 的（缺省则后端退回按 at 定位首个，向后兼容）。
 */
export function removeMemory(kind: MemoryKind, at: number, text?: string) {
  const q = typeof text === 'string' && text.trim() ? `?text=${encodeURIComponent(text)}` : '';
  return apiDelete<{ ok: boolean; list: MemoryList }>(`/api/memory/${kind}/${at}${q}`);
}
export function clearMemory(kind?: MemoryKind) {
  return apiDelete<{ ok: boolean; cleared: number; list: MemoryList }>(
    '/api/memory' + (kind ? `?kind=${kind}` : ''),
  );
}
/** 编辑用户画像（滚动摘要）。 */
export function setMemoryProfile(text: string) {
  return apiPut<{ ok: boolean; profile: string; list: MemoryList }>('/api/memory/profile', { text });
}
/**
 * 手动标记/取消一条记忆为"重要"（优先保留与注入）。text＝该条正文：同毫秒批量写入会撞同一个 at，带上正文才能标中你
 * 真正点的那条、绝不标错旁边那条同 at 的（缺省则后端退回按 at 定位首个，向后兼容）。
 */
export function setMemoryImportant(kind: MemoryKind, at: number, important: boolean, text?: string) {
  return apiPost<{ ok: boolean; list: MemoryList }>(`/api/memory/${kind}/${at}/important`, { important, text });
}

/** 记忆三·会话后台自动提取：读当前工作区是否开启（默认关·零回归）。 */
export function getAutoExtract() {
  return apiGet<{ enabled: boolean }>('/api/memory/auto-extract');
}
/** 记忆三·会话后台自动提取：一键开/关。开启后，每轮对话结束会后台回顾、把你没让"记住"却值得长期记的稳定事实/偏好补记进来。 */
export function setAutoExtract(enabled: boolean) {
  return apiPut<{ ok: boolean; enabled: boolean }>('/api/memory/auto-extract', { enabled });
}

/**
 * 记忆二·召回方式（角色级）：关键词 / 语义 / 融合，准确度由低到高、速度由快到慢；默认 keyword（最快·离线·零回归）。
 *  - keyword：按字面命中挑本轮该注入的记忆（最快，离线，但同一件事换个说法时可能漏；默认）。
 *  - semantic：用向量模型按语义相近度挑（更懂近义说法）；在模型设置里给本角色配了云端向量模型时，这份计算自动摊给云端（上百人并发不挤本地一台）。
 *  - hybrid：字面分与语义分融合择优（兼顾准确与找得全）；同样支持切云端向量模型。
 * semantic/hybrid 的向量算不出/超时时后端自动回落关键词，绝不卡住对话（与所选对话模型解耦）。
 */
export type RecallMode = 'keyword' | 'semantic' | 'hybrid';
/** 读当前角色的记忆召回方式（缺省/脏值 → keyword）。 */
export function getRecallMode() {
  return apiGet<{ mode: RecallMode }>('/api/memory/recall-mode');
}
/** 设当前角色的记忆召回方式（关键词/语义/融合）；回执含归一后的最终值。 */
export function setRecallMode(mode: RecallMode) {
  return apiPut<{ ok: boolean; mode: RecallMode }>('/api/memory/recall-mode', { mode });
}

// ════════════════════════════════════════════════════════════════════════════
// 记忆·近义重复体检与清理（#432·帮用户挑出记忆页里已有的近义重复、逐条确认后再删）。
//   #431 只拦住「新的」重复自动记；已积累的旧重复由此另开一条**独立于确定性去重层**的检测路径挑出，逐条确认后删。
// ════════════════════════════════════════════════════════════════════════════

/** 近义重复体检里的一条：kind+at 定位，正文与标记供展示与「建议保留」判断。 */
export interface NearDupItem {
  kind: MemoryKind;
  at: number;
  text: string;
  imp?: boolean;
  auto?: boolean;
  /** 建议保留（组内最重要且最新的一条）：默认帮你选出该留哪条，可改；绝不据此自动删。 */
  keepSuggested?: boolean;
}
/** 近义重复体检的一组：≥2 条意思相同、只是换了说法的记忆（同一 kind 内）。 */
export interface NearDupGroup {
  kind: MemoryKind;
  items: NearDupItem[];
}
/**
 * 体检：挑出记忆页里已有的近义重复，成组返回（**只读、绝不删**）。
 * method＝vector（用向量判断意思、换个说法也认得出）/ token（用文字比对、整句换成完全不同说法可能没认出）。
 */
export function findNearDuplicates() {
  return apiGet<{ groups: NearDupGroup[]; method: 'vector' | 'token' }>('/api/memory/near-duplicates');
}
/**
 * 按用户**逐条勾选**的 kind+at+正文 批量删除近义重复（删掉进「已遗忘」、可事后查看）。**绝不自动删**——targets 完全由用户勾选决定。
 * 带上正文 text：同毫秒批量写入会撞同一个 at（近义重复尤其容易同 at），带正文才能删中你真正勾的那条、绝不误删旁边那条近义的。
 */
export function removeNearDuplicates(targets: Array<{ kind: MemoryKind; at: number; text: string }>) {
  return apiPost<{ ok: boolean; removed: string[]; list: MemoryList }>('/api/memory/near-duplicates/remove', { targets });
}

// ═════════════════════════════════════════════════════════════════
// 记忆·归档与整并（2026-09-21·「记忆满了整并不淘汰」）：存储满 200 条不再删最旧的——溢出的进归档（可看、可恢复、可彻底删）；
//   「整并」用你自己的模型把意思相同的几条合成一条，原句归档（可恢复）。
// ═════════════════════════════════════════════════════════════════
export type ArchiveReason = 'overflow' | 'consolidated' | 'manual';
/** 一条归档记忆：在册时的字段全在，外加归档时刻 / 原因 / 合进了哪条（consolidated 时）。 */
export interface ArchivedMemoryItem extends MemoryItem {
  kind: MemoryKind;
  archivedAt: number;
  reason: ArchiveReason;
  mergedInto?: number;
}
export function listArchivedMemory() {
  return apiGet<{ items: ArchivedMemoryItem[] }>('/api/memory/archived');
}
/** 恢复一条归档回在册（时间刷成现在＝重新确认这句）；带正文可在同毫秒撞 at 时定位到你点的那条。 */
export function restoreArchivedMemory(at: number, text?: string) {
  return apiPost<{ ok: boolean; item: MemoryItem; list: MemoryList }>('/api/memory/archived/restore', { at, text });
}
/** 彻底删除一条归档（只有你明确点了才调，删了就没了）。 */
export function purgeArchivedMemory(at: number, text?: string) {
  return apiDelete<{ ok: boolean }>(`/api/memory/archived/${at}${text ? `?text=${encodeURIComponent(text)}` : ''}`);
}
export interface ConsolidateReport {
  groups: number;
  merged: number;
  archived: number;
  skipped: Array<{ group: number; reason: string }>;
  model: boolean;
  note: string;
}
/** 整并：用你自己的模型把意思相同的几条合成一条（原句归档、可恢复）；没接模型链 → 503。 */
export function consolidateMemory() {
  return apiPost<ConsolidateReport>('/api/memory/consolidate', {});
}

// ════════════════════════════════════════════════════════════════════════════
// 模块D §6.3·记忆导入导出（从零四步，与技能/知识对齐）：导出 / 选择性导出 / 导入预扫描 / 按裁决导入。
//   离散条目（事实/偏好）追加式·永不冲突；用户画像为单值·冲突时按 覆盖/保留 二选一。
// ════════════════════════════════════════════════════════════════════════════

/** 记忆包里一条的类别：事实 / 偏好 / 画像 / 品牌风格（与后端 MemoryPackKind 对齐，§6.3 含品牌风格配置）。 */
export type MemoryPackKind = 'fact' | 'preference' | 'profile' | 'brand-style';
/** 单值记忆项（画像）在「冲突清单/逐项裁决」里的显示名；必须与后端 PROFILE_CONFLICT_NAME 一致（perName 键）。 */
export const PROFILE_CONFLICT_NAME = '用户画像';
/** 单值记忆项（品牌风格）在「冲突清单/逐项裁决/选择性导出」里的显示名；必须与后端 BRAND_STYLE_CONFLICT_NAME 一致。 */
export const BRAND_STYLE_CONFLICT_NAME = '品牌风格';
/** 品牌风格在选择性导出里的 ref（与后端 BRAND_STYLE_REF 一致；单值，无时间戳）。 */
export const BRAND_STYLE_REF = 'brand-style';
/** 记忆包里的一条本体（剥离时间戳）：kind＝类别、text＝正文、imp＝重要度（仅事实/偏好）。 */
export interface MemoryPackItem {
  kind: MemoryPackKind;
  text: string;
  imp?: boolean;
}
/** 固定格式的记忆包：可下载备份/迁移，在别处一键导入并入。 */
export interface MemoryPackage {
  kind: string;
  version: number;
  exportedAt: number;
  count: number;
  items: MemoryPackItem[];
}
/** 单个冲突的处置：覆盖既有 / 跳过不导 / 两者都留（记忆单值项 keep 等同保留现有）。 */
export type MemoryConflictResolution = 'overwrite' | 'skip' | 'keep';
/** 预扫描里单条的分类：全新 / 与既有完全相同(自动略过) / 单值项冲突(需裁决·仅画像) / 非法。 */
export type MemoryImportItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';
/** 预扫描里的一条：只读分类。name＝单值项显示名（画像）；离散条目 name 为空。 */
export interface MemoryImportPreviewItem {
  kind: MemoryPackKind;
  name?: string;
  status: MemoryImportItemStatus;
  existingLen?: number;
  incomingLen?: number;
}
/** 预扫描结果：逐条分类 + 四类计数 + 去重后的冲突项名清单（与技能/知识 conflictNames 同名同义，前端面板复用）。 */
export interface MemoryImportPreview {
  items: MemoryImportPreviewItem[];
  counts: { new: number; identical: number; conflict: number; invalid: number };
  conflictNames: string[];
}
/** 用户对冲突的裁决：default＝整批默认；perName＝按显示名逐条覆盖默认（画像键为 PROFILE_CONFLICT_NAME）。 */
export interface MemoryImportResolution {
  default?: MemoryConflictResolution;
  perName?: Record<string, MemoryConflictResolution>;
}
/** 带冲突裁决的批量导入明细回执（与技能/知识 ImportDetail 同形）：新增/覆盖/跳过/都留/相同略过/非法 各几条。 */
export interface MemoryImportDetail {
  added: number;
  overwritten: number;
  skipped: number;
  kept: number;
  identicalSkipped: number;
  invalid: number;
}
/** 导入回执：明细 result + 导入后的最新记忆列表。 */
export interface MemoryImportResult {
  ok: boolean;
  result: MemoryImportDetail;
  list: MemoryList;
}

/** 一键全量导出：把当前工作区的全部记忆（事实/偏好/画像）导成记忆包（前端据此触发下载）。 */
export function exportMemory() {
  return apiGet<MemoryPackage>('/api/memory/export');
}
/** 选择性导出（§6.3）：传记忆项 ref 列表（fact:<at> / preference:<at> / profile）→ 只导出所选项。 */
export function exportSelectedMemory(ids: string[]) {
  return apiPost<MemoryPackage>('/api/memory/export-selected', { ids });
}
/** 导入预扫描（§6.3 dry-run）：把记忆包发给后端只读分类，回冲突清单供用户裁决。绝不改库。 */
export function previewImportMemory(pkg: unknown) {
  return apiPost<MemoryImportPreview>('/api/memory/import/preview', pkg);
}
/**
 * 一键批量导入：把记忆包发给后端批量并入。
 *  - 离散条目追加去重；单值画像按 resolution 裁决（覆盖/保留）。
 *  - 不传 resolution＝保守默认（画像保留现有不覆盖、离散照常追加）。
 */
export function importMemory(pkg: unknown, resolution?: MemoryImportResolution) {
  return postImport<MemoryImportResult>('/api/memory/import', pkg, resolution);
}

// ════════════════════════════════════════════════════════════════════════════
// 模块E §7·品牌风格（LOGO + 配色/字体/设计守则 + 来源水印，按工作区键隔离·本人本角色）。
//   复用同一套 GET/PUT /api/memory/brand-style 读写（§7.5：水印不另开接口），上传 LOGO 走 POST /brand-style/logo。
// ════════════════════════════════════════════════════════════════════════════

/** 水印位置：四角 + 居中（与后端 WatermarkPosition / seed 取值一致）。 */
export type WatermarkPosition = 'tl' | 'tr' | 'bl' | 'br' | 'center';
/** 来源水印（§7.5）：产出物上的浅色署名/来源标记。默认关闭、零回归。 */
export interface SourceWatermark {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  /** 透明度 0~1（很淡，默认 0.12）。 */
  opacity: number;
}
/** 一条 LOGO 引用（§7.1）：文件存媒体目录、此处只存同源下载地址 + 适用场景 + 上传时的温和提醒。 */
export interface BrandLogo {
  /** 同源相对 URL（/api/media/...）。 */
  url: string;
  name?: string;
  scene?: string;
  /** 非 PNG/无透明的温和提醒（不拦截上传，仅展示）。 */
  warning?: string;
}
/** 品牌风格（§7.1）：enabled 开关 + LOGO + 配色/字体/设计守则 + 调性/口吻 + 来源水印（与后端 BrandStyle 对齐）。 */
export interface BrandStyle {
  /** 开关（§7.2）：关闭则任何任务都不自动注入；只影响本人本角色。 */
  enabled: boolean;
  logos: BrandLogo[];
  /** 配色：键＝语义名（deep/brand/gold…），值＝色值（#RRGGBB）。 */
  colors: Record<string, string>;
  /** 字体：键＝场景名（zh/en…），值＝字体名。 */
  fonts: Record<string, string>;
  /** 禁用项（§7.1）：出图/出稿时「务必避免」的清单。 */
  forbidden: string[];
  /** 设计形状语言（§7.1，可选）：圆角/留白/图标风格一句话。 */
  shape?: string;
  /** 视觉调性词（可选）。 */
  tone?: string;
  /** 口吻语气（可选）。 */
  voice?: string;
  /** 来源水印（§7.5）。 */
  sourceWatermark: SourceWatermark;
}
/** GET 回包：当前生效的品牌风格 + 是否已定制过（customized＝决定记忆选择性导出里是否列出「品牌风格」）。 */
export interface BrandStyleResult {
  style: BrandStyle;
  customized: boolean;
}
/** LOGO 上传回包：更新后的品牌风格 + 可选温和提醒（非 PNG/无透明）。 */
export interface BrandLogoUploadResult {
  ok: boolean;
  style: BrandStyle;
  warning?: string;
}

/**
 * 文档格式（2026-10-17）：记忆面板「文档格式」页签的配置（与后端 DocFormat 对齐）。
 * 主要管**版式**（字号/行距/段距/首行缩进/目录/页边距/禁斜体）；配色与页眉 LOGO 归品牌风格，封面 LOGO 可独立设置，移除后跟随页眉。
 */
export interface DocFormat {
  enabled: boolean;
  fontZh: string;
  fontEn: string;
  sizeBody: number;
  sizeH1: number;
  sizeH2: number;
  sizeH3: number;
  lineSpacing: number;
  spaceAfter: number;
  firstLineIndent: number;
  noItalic: boolean;
  toc: { enabled: boolean; levels: 1 | 2 | 3; title: string; autoPages: boolean };
  page: { top: number; bottom: number; left: number; right: number };
  header: { text: string; align: 'left' | 'center' | 'right' };
  footer: { text: string; pageNumber: boolean };
  background: { enabled: boolean; color: string; image?: { url: string; name?: string } | null };
  cover: { enabled: boolean; subtitle: string; date: boolean; company?: string; image?: { url: string; name?: string } | null };
  writing: { style: string };
  headings: { h1: string; h2: string; h3: string };
}
export interface DocFormatResult {
  format: DocFormat;
  customized: boolean;
}
/** 读取当前生效的文档格式（没改过 → 出厂默认＝现有出稿版式）+ 是否改过。 */
export function getDocFormat() {
  return apiGet<DocFormatResult>('/api/memory/doc-format');
}
/** 保存文档格式（部分更新）。 */
export function setDocFormat(patch: Partial<DocFormat>) {
  return apiPut<{ ok: boolean; format: DocFormat }>('/api/memory/doc-format', { format: patch });
}
/** 上传文档格式的整页背景图（PNG/JPG，≤16MB）：落媒体目录、存同源引用，并顺手打开背景开关。 */
export function uploadDocFormatBackground(dataUrl: string, name?: string) {
  return apiPost<{ ok: boolean; format: DocFormat }>('/api/memory/doc-format/background', { dataUrl, name });
}
/** 上传文档格式的封面 LOGO（PNG/JPG，≤16MB）；移除独立封面图后跟随页眉 LOGO。 */
export function uploadDocFormatCoverLogo(dataUrl: string, name?: string) {
  return apiPost<{ ok: boolean; format: DocFormat }>('/api/memory/doc-format/cover-logo', { dataUrl, name });
}
/** 一键套用「标准版式」（预设值只在后端一处维护）。 */
export function applyDocFormatPreset() {
  return apiPut<{ ok: boolean; format: DocFormat }>('/api/memory/doc-format', { preset: 'standard' });
}
/** 重置文档格式：回到出厂默认。 */
export function resetDocFormat() {
  return apiPut<{ ok: boolean; format: DocFormat }>('/api/memory/doc-format', { reset: true });
}

/** PPT 格式（2026-10-22）：两套风格（浅色/深色）+ 各自 LOGO + 默认风格。与后端 PptFormat 对齐。 */
export type PptTheme = 'light' | 'dark';
export interface PptThemeSkin {
  logo?: { url: string; name?: string } | null;
}
export interface PptFormat {
  enabled: boolean;
  theme: PptTheme;
  light: PptThemeSkin;
  dark: PptThemeSkin;
  /** 品牌主色（'RRGGBB'，空＝跟 LOGO 取色）。 */
  primary: string;
  /** 中文字体（空＝跟随品牌风格/出厂）。 */
  fontZh: string;
  /** 西文字体（空＝跟随品牌风格/出厂）。 */
  fontEn: string;
  /** 封面与落款（照参考程序的设置区，可空＝由程序兜底）。 */
  company: string;
  presenter: string;
  date: string;
  footer: string;
  closingTitle: string;
  closingSubtitle: string;
  contact: string;
}
export interface PptFormatResult {
  format: PptFormat;
  customized: boolean;
}
export function getPptFormat() {
  return apiGet<PptFormatResult>('/api/memory/ppt-format');
}
export function setPptFormat(patch: Partial<PptFormat> | Record<string, unknown>) {
  return apiPut<{ ok: boolean; format: PptFormat }>('/api/memory/ppt-format', { format: patch });
}
export function resetPptFormat() {
  return apiPut<{ ok: boolean; format: PptFormat }>('/api/memory/ppt-format', { reset: true });
}
/** 上传某一套风格的 LOGO（'light' | 'dark'）：落媒体目录、只存同源引用。 */
export function uploadPptLogo(theme: PptTheme, dataUrl: string, name?: string) {
  return apiPost<{ ok: boolean; format: PptFormat }>('/api/memory/ppt-format/logo', { theme, dataUrl, name });
}

export type VideoAspect = '16:9' | '9:16' | '1:1' | '4:5' | 'custom';
export type VideoQuality = 'draft' | 'standard' | 'high';
export type VideoLogoPosition = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right' | 'center';
export interface VideoFormat {
  enabled: boolean;
  aspect: VideoAspect;
  width: number;
  height: number;
  fps: number;
  secondsPerImage: number;
  transition: 'none' | 'fade';
  transitionDuration: number;
  container: 'mp4' | 'mov';
  quality: VideoQuality;
  logoEnabled: boolean;
  logo?: { url: string; name?: string } | null;
  logoPosition: VideoLogoPosition;
  logoOpacity: number;
  logoWidthPercent: number;
  logoMargin: number;
  subtitle: { fontSize: number; marginV: number; color: 'white' | 'yellow' | 'black'; position: 'bottom' | 'top' };
}
export interface VideoFormatResult { format: VideoFormat; customized: boolean }
export function getVideoFormat() { return apiGet<VideoFormatResult>('/api/memory/video-format'); }
export function setVideoFormat(patch: Partial<VideoFormat> | Record<string, unknown>) {
  return apiPut<{ ok: boolean; format: VideoFormat }>('/api/memory/video-format', { format: patch });
}
export function resetVideoFormat() {
  return apiPut<{ ok: boolean; format: VideoFormat }>('/api/memory/video-format', { reset: true });
}
export function uploadVideoLogo(dataUrl: string, name?: string) {
  return apiPost<{ ok: boolean; format: VideoFormat }>('/api/memory/video-format/logo', { dataUrl, name });
}

/** 三维动画格式（记忆面板「三维动画」页签）：内置三维动画插件做产品资料（CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明）时的默认做法。 */
export interface AnimationFormat {
  enabled: boolean;
  language: 'cn' | 'en' | 'both';
  voice: boolean;
  previewQuality: 'fast' | 'standard' | 'fine';
  stillQuality: 'draft' | 'standard' | 'fine';
  confirmBeforeRender: boolean;
  packFilm: boolean;
  packPpt: boolean;
  packPdf: boolean;
  company: string;
  author: string;
  workDir: string;
}
export interface AnimationRuntimeStatus {
  installed: boolean;
  /** 程序在、渲染内核缺（旧后端不给）。 */
  kernelMissing?: boolean;
  /** 没齐时怎么补，由后端按它所在电脑的系统写（旧后端不给）。 */
  hint?: string;
  note: string;
  listenModel: boolean;
  dataDir: string;
  customDirAllowed: boolean;
  brandLogo?: boolean;
  /** 资料上实际用的是哪一张标志（source：brand＝「品牌风格」里上传的，bundled＝自带的，none＝都没有；problem＝上传了却用不上的原因）。 */
  logo?: { source: 'brand' | 'bundled' | 'none'; name: string; problem: '' | 'big' | 'format'; rev: string };
  /** 没填公司 / 作者时资料上实际会署的名。 */
  signature?: { company: string; author: string; notice: string };
}
export interface AnimationFormatResult { format: AnimationFormat; customized: boolean; status: AnimationRuntimeStatus }
export function getAnimationFormat() { return apiGet<AnimationFormatResult>('/api/memory/animation-format'); }
export function setAnimationFormat(patch: Partial<AnimationFormat>) {
  return apiPut<{ ok: boolean; format: AnimationFormat; status: AnimationRuntimeStatus }>('/api/memory/animation-format', { format: patch });
}
export function resetAnimationFormat() {
  return apiPut<{ ok: boolean; format: AnimationFormat; status: AnimationRuntimeStatus }>('/api/memory/animation-format', { reset: true });
}
/** 效果示例用的标志图：资料上实际会用哪张就取哪张；没有（或后端还没有这个接口）返回 null。 */
export async function getAnimationLogoBlob(): Promise<Blob | null> {
  const r = await fetch('/api/memory/animation-format/logo', { headers: authHeaders(), cache: 'no-store' });
  return r.ok ? r.blob() : null;
}

/** 读取当前生效的品牌风格（未定制过 → 出厂默认）+ 是否已定制。 */
export function getBrandStyle() {
  return apiGet<BrandStyleResult>('/api/memory/brand-style');
}
/** 保存品牌风格（部分更新：只传改动的字段即可，水印子结构浅合并）。 */
export function setBrandStyle(patch: Partial<BrandStyle>) {
  return apiPut<{ ok: boolean; style: BrandStyle }>('/api/memory/brand-style', { style: patch });
}
/** 重置品牌风格（§7.1「可清」）：回到出厂默认。 */
export function resetBrandStyle() {
  return apiPut<{ ok: boolean; style: BrandStyle }>('/api/memory/brand-style', { reset: true });
}
/** 上传一条 LOGO（dataUrl 形式）：落盘媒体目录、只存同源引用进品牌风格；非 PNG/无透明回 warning（绝不拒绝）。 */
export function uploadBrandLogo(dataUrl: string, name?: string, scene?: string) {
  return apiPost<BrandLogoUploadResult>('/api/memory/brand-style/logo', { dataUrl, name, scene });
}
/** 更换当前首项 LOGO，保留品牌素材库中的其他 LOGO。 */
export function replaceBrandLogo(dataUrl: string, name?: string) {
  return apiPost<BrandLogoUploadResult>('/api/memory/brand-style/logo', { dataUrl, name, replaceFirst: true });
}

/** AI 看 LOGO 自动生成的品牌风格建议（PRD §4.3）：仅含模型识别出的字段，供前端填回、可人工再编辑。 */
export interface BrandStyleSuggestion {
  colors?: Record<string, string>;
  fonts?: Record<string, string>;
  shape?: string;
  tone?: string;
  voice?: string;
  forbidden?: string[];
}
/**
 * AI 看 LOGO 自动生成品牌风格建议（PRD §4.3「上传 LOGO 后由大模型据 LOGO 生成配色/字体/守则/禁用项，可人工再编辑」）。
 * 传已上传 LOGO 的同源引用 logoUrl，或直接传图片 dataUrl。**只回建议、不自动保存**——前端填回后由用户确认再 PUT。
 */
export function analyzeBrandLogo(arg: { logoUrl?: string; dataUrl?: string }) {
  return apiPost<{ ok: boolean; suggestion: BrandStyleSuggestion }>('/api/memory/brand-style/analyze-logo', arg);
}
