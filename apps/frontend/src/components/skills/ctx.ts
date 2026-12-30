// T53 SkillsPanel 拆分（2026-09-03）·子组件上下文钥匙集。章法与 ChatHome 拆分（T52）一致：
// 模板与样式从 SkillsPanel.vue 逐字节搬进子组件，脚本逻辑留父级、经 inject 拿同名响应式状态/函数——模板绑定零改动。
import type { InjectionKey, Ref, ComputedRef } from 'vue';
import type { SkillCapability, SkillKnowledgeSource, Skill, SkillConflictResolution, SkillManifest, SkillReview, SkillEvolutionProposal, AdminUser, AdminTargetResult, SkillImportPreview, RoleCopyTarget, SkillMatchMethod } from '../../api/skills';
import type { useSkillSelfCheck } from '../../utils/skillselfcheck';
import type { useSkillBackups } from '../../utils/skillbackups';
import type { useSkillImpExp } from '../../utils/skillimpexp';

/** 技能编辑器弹窗（SkillEditForm.vue）：新建/编辑技能 + 岗位推荐编辑（recMode）共用一页。状态全在父级（含 kb 文档导入族）。 */
export interface SkillEditFormCtx {
  showForm: Ref<boolean>;
  recMode: Ref<boolean>;
  recEditId: Ref<string | null>;
  recHideOnSave: Ref<string>;
  editId: Ref<string | null>;
  cancelForm: () => void;
  fName: Ref<string>;
  fCategory: Ref<string>;
  existingCategories: ComputedRef<string[]>;
  fDesc: Ref<string>;
  fPrompt: Ref<string>;
  MAX_PROMPT_LEN: number;
  capCatalog: Ref<SkillCapability[]>;
  fCapabilities: Ref<string[]>;
  toggleCapability: (tag: string) => void;
  ksCatalog: Ref<SkillKnowledgeSource[]>;
  fKnowledgeSources: Ref<string[]>;
  toggleKnowledgeSource: (id: string) => void;
  /** 带东西（2026-09-21）：关联流程勾选 + 附带文件（编辑已保存的技能时才能挂）。 */
  flowCatalog: Ref<Array<{ id: string; name: string }>>;
  fFlows: Ref<Array<{ id: string; name: string }>>;
  toggleFlow: (f: { id: string; name: string }) => void;
  editAssets: Ref<Array<{ name: string; url: string; path: string; size?: number }>>;
  assetBusy: Ref<boolean>;
  assetMsg: Ref<string>;
  onAttachAsset: (e: Event) => void;
  onDetachAsset: (name: string) => void;
  fSteps: Ref<string>;
  MAX_STEPS: number;
  MAX_STEP_LEN: number;
  stepLines: ComputedRef<string[]>;
  fTriggers: Ref<string>;
  MAX_TRIGGERS_LEN: number;
  triggersInput: Ref<HTMLInputElement | null>;
  fExamples: Ref<string>;
  MAX_EXAMPLES_LEN: number;
  DOC_IMPORT_ACCEPT: string;
  kbImporting: Ref<boolean>;
  kbImportLabel: ComputedRef<string>;
  kbFileInput: Ref<HTMLInputElement | null>;
  onImportKnowledgeFiles: (e: Event) => void;
  fKnowledge: Ref<string>;
  MAX_KNOWLEDGE_LEN: number;
  kbImportMsg: Ref<string>;
  fTemplates: Ref<string>;
  MAX_TEMPLATES_LEN: number;
  error: Ref<string>;
  autofillMsg: Ref<string>;
  busy: Ref<boolean>;
  autofilling: Ref<boolean>;
  save: () => void;
  doAutofill: () => void;
}
export const SKILL_EDIT_FORM_CTX: InjectionKey<SkillEditFormCtx> = Symbol('skill-edit-form-ctx');

/** 管理员·跨用户批量下发/克隆弹窗（SkillAdminOverlay.vue）：状态全在父级（含核对预览族 adminPeek*）。 */
export interface SkillAdminOverlayCtx {
  showAdmin: Ref<boolean>;
  adminMode: Ref<'dispatch' | 'clone'>;
  adminUsers: Ref<AdminUser[]>;
  adminLoading: Ref<boolean>;
  adminBusy: Ref<boolean>;
  adminSelSkills: Ref<Set<string>>;
  adminSelTargets: Ref<Set<string>>;
  adminResolution: Ref<SkillConflictResolution>;
  adminResults: Ref<AdminTargetResult[]>;
  adminMsg: Ref<string>;
  adminPeeking: Ref<boolean>;
  adminPeekErr: Ref<string>;
  skills: Ref<Skill[]>;
  closeAdmin: () => void;
  toggleAdminSkill: (id: string) => void;
  isAdminTargetOn: (user: string, workspaceKey: string) => boolean;
  toggleAdminTarget: (user: string, workspaceKey: string) => void;
  isAdminPeekOpen: (user: string, workspaceKey: string) => boolean;
  adminPeekOf: (user: string, workspaceKey: string) => { names: string[]; count: number } | undefined;
  toggleAdminPeek: (user: string, workspaceKey: string) => Promise<void>;
  adminResultText: (r: AdminTargetResult) => string;
  submitAdmin: () => Promise<void>;
}
export const SKILL_ADMIN_OVERLAY_CTX: InjectionKey<SkillAdminOverlayCtx> = Symbol('skill-admin-overlay-ctx');

/** 技能清单弹窗（SkillManifestOverlay.vue）：只读派生数据展示，状态全在父级。 */
export interface SkillManifestOverlayCtx {
  manifestFor: Ref<string | null>;
  manifestData: Ref<SkillManifest | null>;
  manifestLoading: Ref<boolean>;
  manifestError: Ref<string>;
  closeManifest: () => void;
}
export const SKILL_MANIFEST_OVERLAY_CTX: InjectionKey<SkillManifestOverlayCtx> = Symbol('skill-manifest-overlay-ctx');

/** 技能复盘弹窗（SkillReviewOverlay.vue）：健康结论/统计/诊断/建议 + 自我进化确认闸，状态全在父级。 */
export interface SkillReviewOverlayCtx {
  reviewFor: Ref<string | null>;
  closeReview: () => void;
  reviewData: Ref<SkillReview | null>;
  reviewLoading: Ref<boolean>;
  reviewError: Ref<string>;
  reviewTone: ComputedRef<'warn' | 'good' | 'tip'>;
  reviewIcon: (level: 'good' | 'warn' | 'tip') => string;
  evoData: Ref<SkillEvolutionProposal | null>;
  evoLoading: Ref<boolean>;
  evoError: Ref<string>;
  evoApplying: Ref<boolean>;
  evoAppliedMsg: Ref<string>;
  openEvolution: () => Promise<void>;
  evoRemovalIcon: (code: 'false-trigger' | 'duplicate' | 'stopword-only') => string;
  applyEvolutionNow: () => Promise<void>;
  goAddTriggers: () => void;
}
export const SKILL_REVIEW_OVERLAY_CTX: InjectionKey<SkillReviewOverlayCtx> = Symbol('skill-review-overlay-ctx');

/** 导入冲突裁决弹窗（SkillConflictOverlay.vue）：同名不同内容时逐条/整批选 覆盖/跳过/都留。状态来自 useSkillImpExp（父级）。 */
export interface SkillConflictOverlayCtx {
  pendingImport: Ref<{ pkg: unknown; preview: SkillImportPreview } | null>;
  conflictDetails: ComputedRef<{ name: string; existingLen?: number; incomingLen?: number }[]>;
  resolveDefault: Ref<SkillConflictResolution>;
  perName: Record<string, SkillConflictResolution>;
  importingPkg: Ref<boolean>;
  cancelImport: () => void;
  setAllResolution: (how: SkillConflictResolution) => void;
  confirmImport: () => Promise<void>;
}
export const SKILL_CONFLICT_OVERLAY_CTX: InjectionKey<SkillConflictOverlayCtx> = Symbol('skill-conflict-overlay-ctx');

/** 复制技能到其他角色弹窗（SkillCopyOverlay.vue）：选目标角色 + 同名处置，生成独立副本。状态全在父级。 */
export interface SkillCopyOverlayCtx {
  copyFor: Ref<Skill | null>;
  copyTargets: Ref<RoleCopyTarget[]>;
  copyTarget: Ref<string>;
  copyResolution: Ref<SkillConflictResolution>;
  copyLoading: Ref<boolean>;
  copying: Ref<boolean>;
  cancelCopy: () => void;
  confirmCopy: () => Promise<void>;
}
export const SKILL_COPY_OVERLAY_CTX: InjectionKey<SkillCopyOverlayCtx> = Symbol('skill-copy-overlay-ctx');

export type SkillTab = 'inuse' | 'recommend' | 'settings' | 'packages';
type SelfCheckApi = ReturnType<typeof useSkillSelfCheck>;
type BackupsApi = ReturnType<typeof useSkillBackups>;
type ImpExpApi = ReturnType<typeof useSkillImpExp>;

/** 技能自动触发设置分页（SkillSettingsPane.vue）：开关/匹配方式/灵敏度 + 试触发/调用记录/错例考题。状态机在三台控制器（父级），经 inject 取用。 */
export interface SkillSettingsPaneCtx extends Pick<SelfCheckApi,
  'auditOpen' | 'auditBusy' | 'auditEntries' | 'toggleAudit' | 'loadAudit' | 'auditConfLabel' | 'effect' | 'auditOutcome'
  | 'tryOpen' | 'tryText' | 'tryBusy' | 'tryDone' | 'tryMatches' | 'tryNearMisses' | 'tryMutedHits' | 'tryDisabledHits'
  | 'tryThreshold' | 'tryNote' | 'tryError' | 'toggleTry' | 'runTry' | 'muteFromTry' | 'unmuteFromTry'
  | 'enableFromTry' | 'saveTryAsExam'
  | 'examOpen' | 'examBusy' | 'examRan' | 'examCases' | 'examPassN' | 'examFailN' | 'toggleExam' | 'runExam' | 'delExam'
>, Pick<BackupsApi, 'fmtTime'> {
  tab: Ref<SkillTab>;
  atEnabled: Ref<boolean>;
  atMinScore: Ref<number>;
  atMethod: Ref<SkillMatchMethod>;
  atBusy: Ref<boolean>;
  AT_PRESETS: { v: number; label: string; tip: string }[];
  AT_METHODS: { v: SkillMatchMethod; label: string; tip: string }[];
  onToggleAuto: (ev: Event) => void;
  setSens: (v: number) => void;
  setMethod: (mth: SkillMatchMethod) => void;
}
export const SKILL_SETTINGS_PANE_CTX: InjectionKey<SkillSettingsPaneCtx> = Symbol('skill-settings-pane-ctx');

/** 导入导出与备份分页（SkillPackagesPane.vue）：技能包导入导出 + 覆盖备份/版本时间线/对比/一键清理。状态机在三台控制器（父级），经 inject 取用。 */
export interface SkillPackagesPaneCtx extends Pick<BackupsApi,
  'backups' | 'showBackups' | 'confirmRmBackup' | 'retention' | 'retentionBusy' | 'bkFilter' | 'backupsEl'
  | 'toggleBackups' | 'visibleBackups' | 'currentAnchor' | 'filteredSkillName' | 'filteredVersionCount'
  | 'clearBkFilter' | 'doRestore' | 'doRollback' | 'doRemoveBackup' | 'fmtTime' | 'originLabel' | 'versionName'
  | 'renamingBackup' | 'renameDraft' | 'startRename' | 'cancelRename' | 'saveRename'
  | 'previewId' | 'compareTarget' | 'compareResult' | 'compareLoading' | 'compareError' | 'showSameFields'
  | 'currentSkillFor' | 'otherVersionsFor' | 'targetLabel' | 'togglePreview' | 'onChangeCompareTarget' | 'shownFields'
  | 'selectedBackups' | 'confirmRmSelected' | 'cleanupKeepN' | 'cleanupPreview' | 'cleaning'
  | 'toggleSelectBackup' | 'allBackupsSelected' | 'toggleSelectAllBackups' | 'doStarBackup' | 'doRemoveSelected'
  | 'openCleanup' | 'cancelCleanup' | 'confirmCleanup' | 'toggleRetention' | 'applyRetentionKeepN'
>, Pick<ImpExpApi,
  'exporting' | 'importingPkg' | 'doExport' | 'selectMode' | 'visibleSkills' | 'selectedCount' | 'selectedSize'
  | 'enterSelect' | 'exitSelect' | 'selectAllVisible' | 'invertVisible' | 'doExportSelected' | 'onImportPkg'
> {
  tab: Ref<SkillTab>;
  busy: Ref<boolean>;
  skills: Ref<Skill[]>;
  isAdmin: ComputedRef<boolean>;
  ioMsg: Ref<string>;
  pkgInput: Ref<HTMLInputElement | null>;
  openAdmin: () => Promise<void>;
  fmtBytes: (n: number) => string;
}
export const SKILL_PACKAGES_PANE_CTX: InjectionKey<SkillPackagesPaneCtx> = Symbol('skill-packages-pane-ctx');
