<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { onEscape } from '../utils/panelStack';
import { ref, reactive, computed, onMounted, nextTick, provide, defineAsyncComponent } from 'vue';
import { SUGGESTIONS, loadSkillCatalog } from '../data/skill-catalog';
import {
  listSkills,
  listCapabilities,
  autofillSkill,
  listKnowledgeSources,
  refreshSkillKnowledge,
  getSkillManifest,
  getSkillReview,
  getSkillEvolution,
  applySkillEvolution,
  createSkill,
  updateSkill,
  setSkillEnabled,
  setSkillPinned,
  setSkillAutoMuted,
  setSkillLegacy,
  recordSkillUse,
  removeSkill,
  exportSkills,
  exportSelectedSkills,
  importSkills,
  previewImportSkills,
  getAutoTriggerPolicy,
  setAutoTriggerPolicy,
  listCopyTargets,
  copySkillToRole,
  adminListUsers,
  adminDispatchSkills,
  adminCloneProfile,
  adminPeekSkills,
  listRecommendCatalog,
  createRecommendEntry,
  updateRecommendEntry,
  deleteRecommendEntry,
  setRecommendHidden,
  type Skill,
  uploadSkillAsset,
  removeSkillAsset,
  listRpaFlowsForSkills,
  type SkillInput,
  type SkillConflictResolution,
  type SkillCapability,
  type SkillKnowledgeSource,
  type SkillManifest,
  type SkillReview,
  type SkillEvolutionProposal,
  type RoleCopyTarget,
  type AdminUser,
  type AdminTarget,
  type AdminTargetResult,
  type SkillMatchMethod,
} from '../api/skills';
import { useAuthStore } from '../stores/auth';
// 「从文档提取纯文本」与知识库面板共用同一套（同一逻辑只留一处）：上传文档作为「技能专属知识库」。
import { fmtBytes, createDelWithConfirm } from '../utils/formbits'; // 面板小件原语（两面板同款归一·2026-08-25）
import { extractFileText, DOC_IMPORT_ACCEPT } from '../utils/docextract';
import { triggerChips, stepLinesOf, mergeKnowledgeDocs, type KnowledgeDocResult } from '../utils/skillform';
import { useSkillSelfCheck } from '../utils/skillselfcheck'; // 技能自检族控制器（试触发/错例考题/工作流/调用记录·2026-08-24 状态下沉第二片）
import { useSkillBackups } from '../utils/skillbackups'; // 版本备份区控制器（2026-08-24 状态下沉·状态机整族在 utils/skillbackups）
import { useSkillImpExp } from '../utils/skillimpexp'; // 技能包导入导出族控制器（2026-08-25 状态下沉·第四族）
import { useSkillRecommend, type CatalogItem } from '../utils/skillrecommend'; // 岗位推荐目录数据族控制器（2026-08-25 状态下沉·第五族）
import { SKILL_EDIT_FORM_CTX, SKILL_ADMIN_OVERLAY_CTX, SKILL_MANIFEST_OVERLAY_CTX, SKILL_REVIEW_OVERLAY_CTX, SKILL_CONFLICT_OVERLAY_CTX, SKILL_COPY_OVERLAY_CTX, SKILL_SETTINGS_PANE_CTX, SKILL_PACKAGES_PANE_CTX, type SkillTab } from './skills/ctx';
import { ICONS } from '../utils/icons';
// 子页按需加载（2026-09-22）：八个子页只有点开才下载——技能面板主脚本块曾 551 KB、贴到 560 KB 预警线（硬顶 600）；
//   模板 / 样式 / 注入的状态一字不动（仍是 T53 那套 provide/inject），只是加载时机从「随面板」改成「随点开」。
const SkillEditForm = defineAsyncComponent(() => import('./skills/SkillEditForm.vue'));
const SkillSettingsPane = defineAsyncComponent(() => import('./skills/SkillSettingsPane.vue'));
const SkillPackagesPane = defineAsyncComponent(() => import('./skills/SkillPackagesPane.vue'));
const SkillConflictOverlay = defineAsyncComponent(() => import('./skills/SkillConflictOverlay.vue'));
const SkillCopyOverlay = defineAsyncComponent(() => import('./skills/SkillCopyOverlay.vue'));
const SkillAdminOverlay = defineAsyncComponent(() => import('./skills/SkillAdminOverlay.vue'));
const SkillManifestOverlay = defineAsyncComponent(() => import('./skills/SkillManifestOverlay.vue'));
const SkillReviewOverlay = defineAsyncComponent(() => import('./skills/SkillReviewOverlay.vue'));

const emit = defineEmits<{ (e: 'close'): void; (e: 'use', skill: Skill): void }>();

/** 当前是否管理员：仅管理员能看到「下发 / 克隆给同事」入口（FR10 §12.3 跨用户专属）。后端 adminOnly 仍是权威闸门，这里只控显隐。 */
const auth = useAuthStore();
const isAdmin = computed(() => auth.user?.role === 'admin');

const skills = ref<Skill[]>([]);
/** 本角色「一键否决」自动推荐的技能 id（FR2）：被否决的只挡自动、仍可手动点选；面板据此标「不自动推荐·恢复」。 */
const mutedIds = ref<string[]>([]);
function isMuted(id: string): boolean {
  return mutedIds.value.includes(id);
}
const loading = ref(true);
const error = ref('');
const busy = ref(false);
/** 「一键补齐」进行中（禁用补齐按钮、显示"补齐中…"）：用大模型按已填内容补未填项，慢但不锁死编辑。 */
const autofilling = ref(false);
/** 「一键补齐」结果提示（补了哪几项 / 已全部齐全 / 失败原因）：就地显示在按钮区，关闭编辑器时清掉。 */
const autofillMsg = ref('');

const showForm = ref(false);
const editId = ref<string | null>(null);
/** 复用「在用技能」这同一个编辑器来编辑「岗位推荐技能」（仅管理员）：true 时这个编辑器写的是「岗位推荐目录」而非本人在用技能、并隐藏「订阅知识源」一节
 *  （订阅的是本工作区专属知识条目 id，装到别的同事工作区里解析不到，所以推荐目录不带它）。用户 2026-06-30「岗位推荐技能的新增/编辑页面要和在用技能一样」。 */
const recMode = ref(false);
/** 编辑器「触发词」输入框的引用：复盘里点「去补触发词」跳进编辑器时聚焦它，省得用户自己找。 */
const triggersInput = ref<HTMLInputElement | null>(null);
const fName = ref('');
const fCategory = ref('');
const fDesc = ref('');
const fTriggers = ref('');
const fExamples = ref('');
const fKnowledge = ref('');
const fTemplates = ref('');
/** 能力层（FR3 §六层能力包③）：编辑中勾选的「可调用系统能力」tag 集合；保存时转成数组提交。 */
const fCapabilities = ref<string[]>([]);
/** 编排层（FR3 §六层能力包④）：编辑中的「多步顺序编排」文本，一行一步；保存时按换行拆成数组提交。 */
const fSteps = ref('');
const fPrompt = ref('');
const confirmDel = ref<string | null>(null);

/** 「可调用系统能力」白名单目录（FR3）：onMounted 从后端拉取（tag→人话名唯一真相），编辑器据此渲染复选框、卡片标签据此把 tag 显示成人话名。 */
const capCatalog = ref<SkillCapability[]>([]);
/** tag → 人话名（卡片小标签 / 折叠展示用）；目录拉到前用 tag 兜底，绝不显示空白。 */
const capLabelOf = (tag: string): string => capCatalog.value.find((c) => c.tag === tag)?.label || tag;
/** 勾选 / 取消一个能力 tag（编辑器复选框用）。 */
function toggleCapability(tag: string): void {
  const i = fCapabilities.value.indexOf(tag);
  if (i >= 0) fCapabilities.value.splice(i, 1);
  else fCapabilities.value.push(tag);
}

// —— 知识订阅（FR7 §十「知识库驱动升级」）——
/** 编辑中订阅的知识条目 id 集合；保存时随技能提交（knowledgeSources）。 */
const fKnowledgeSources = ref<string[]>([]);
/** 本工作区可订阅知识源清单（onMounted 拉取）：编辑器据此渲染「订阅知识源」勾选；卡片标签据此把 id 显示成标题。 */
const ksCatalog = ref<SkillKnowledgeSource[]>([]);
/** id → 标题（卡片小标签 / 折叠展示用）；目录拉到前用「条目」兜底，绝不显示空白。 */
const ksTitleOf = (id: string): string => ksCatalog.value.find((k) => k.id === id)?.title || uiText('（已失效条目）');
/** 勾选 / 取消订阅一条知识源（编辑器复选框用）。 */
function toggleKnowledgeSource(id: string): void {
  const i = fKnowledgeSources.value.indexOf(id);
  if (i >= 0) fKnowledgeSources.value.splice(i, 1);
  else fKnowledgeSources.value.push(id);
}

// —— 带东西（优化清单第 7 条·2026-09-21）：关联流程（勾本工作区的 RPA 流程，随技能保存）+ 附带文件（保存后的技能才能挂；文件经媒体目录落盘）——
const fFlows = ref<Array<{ id: string; name: string }>>([]);
const flowCatalog = ref<Array<{ id: string; name: string }>>([]); // 本工作区 RPA 流程清单（没权限 / 没接 RPA → 空，编辑器隐藏这一节）
const editAssets = ref<Array<{ name: string; url: string; path: string; size?: number }>>([]); // 正在编辑的技能已挂的文件
const assetBusy = ref(false);
const assetMsg = ref('');
async function loadFlowCatalog(): Promise<void> {
  try {
    flowCatalog.value = ((await listRpaFlowsForSkills()).flows || []).map((f) => ({ id: f.id, name: f.name }));
  } catch {
    flowCatalog.value = []; /* 静默：没 RPA 权限或没接 */
  }
}
function toggleFlow(f: { id: string; name: string }): void {
  const i = fFlows.value.findIndex((x) => x.id === f.id);
  if (i >= 0) fFlows.value.splice(i, 1);
  else fFlows.value.push({ id: f.id, name: f.name });
}
/** 挂一份文件到正在编辑的技能（新建还没保存时按钮不出现）：读成 dataUrl 上传，成功后即时更新卡片与列表。 */
async function onAttachAsset(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !editId.value || assetBusy.value) return;
  if (file.size > 20 * 1024 * 1024) {
    assetMsg.value = uiText('文件超过 20MB，没有上传');
    return;
  }
  assetBusy.value = true;
  assetMsg.value = uiText('正在上传 {0}…', [file.name]);
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = () => reject(new Error(uiText('读不了这个文件')));
      r.readAsDataURL(file);
    });
    const res = await uploadSkillAsset(editId.value, { name: file.name, dataUrl, mime: file.type || undefined });
    editAssets.value = [...(res.skill.assets || [])];
    skills.value = skills.value.map((s) => (s.id === res.skill.id ? res.skill : s));
    assetMsg.value = uiText('已挂上「{0}」——被想到这个技能时，AI 会知道去读它', [file.name]);
  } catch (err) {
    assetMsg.value = (err as Error).message || uiText('上传失败');
  } finally {
    assetBusy.value = false;
  }
}
async function onDetachAsset(name: string): Promise<void> {
  if (!editId.value || assetBusy.value) return;
  assetBusy.value = true;
  try {
    const res = await removeSkillAsset(editId.value, name);
    editAssets.value = [...(res.skill.assets || [])];
    skills.value = skills.value.map((s) => (s.id === res.skill.id ? res.skill : s));
    assetMsg.value = res.note || uiText('已解除挂接');
  } catch (err) {
    assetMsg.value = (err as Error).message || uiText('解除失败');
  } finally {
    assetBusy.value = false;
  }
}
/** 拉本工作区可订阅知识源清单（权限关/未登录等静默置空，不打断主流程）。 */
async function loadKnowledgeSources(): Promise<void> {
  try {
    ksCatalog.value = (await listKnowledgeSources()).sources || [];
  } catch {
    ksCatalog.value = [];
  }
}
/** 技能卡「同步知识」：把订阅到的知识条目最新正文刷进知识层（带可追溯标注、有变化则旧版自动备份可回滚）。 */
const ksSyncing = ref<string | null>(null);
const ksSyncMsg = reactive<Record<string, string>>({});
async function syncSkillKnowledge(s: Skill): Promise<void> {
  if (ksSyncing.value) return;
  ksSyncing.value = s.id;
  delete ksSyncMsg[s.id];
  try {
    const r = await refreshSkillKnowledge(s.id);
    if (Array.isArray(r.skills)) {
      skills.value = r.skills;
      if (Array.isArray(r.mutedIds)) mutedIds.value = r.mutedIds;
    }
    // 如实回报：合进几条、是否有失效、是否真有变化（不夸大）。
    const parts: string[] = [];
    parts.push(r.changed ? uiText('已同步 {0} 条知识源', [r.synced]) : uiText('已是最新（{0} 条知识源）', [r.synced]));
    if (r.unavailable > 0) parts.push(uiText('{0} 条已失效', [r.unavailable]));
    ksSyncMsg[s.id] = parts.join('，');
  } catch (e) {
    ksSyncMsg[s.id] = (e as Error).message || uiText('同步失败');
  }
  ksSyncing.value = null;
}

// —— 技能清单 / manifest（FR1 §三「每个技能带一份清单」+ FR11 形态识别）——
/** 正在看清单的技能名（弹窗标题用）；为空＝不显示清单弹窗。 */
const manifestFor = ref<string | null>(null);
/** 后端派生的清单数据（身份/触发/六层能力类型/资源/版本/形态）；前端只渲染、不另算。 */
const manifestData = ref<SkillManifest | null>(null);
const manifestLoading = ref(false);
const manifestError = ref('');
/** 打开某技能的「清单」弹窗：拉后端派生的 manifest 并展示。 */
async function openManifest(s: Skill): Promise<void> {
  manifestFor.value = s.name;
  manifestData.value = null;
  manifestError.value = '';
  manifestLoading.value = true;
  try {
    manifestData.value = (await getSkillManifest(s.id)).manifest;
  } catch (e) {
    manifestError.value = (e as Error).message || uiText('清单读取失败');
  }
  manifestLoading.value = false;
}
function closeManifest(): void {
  manifestFor.value = null;
  manifestData.value = null;
  manifestError.value = '';
}

// —— 技能复盘（FR5 §八「失败/纠正/低分→复盘→改进」）——
/** 正在复盘的技能名（弹窗标题用）；为空＝不显示复盘弹窗。 */
const reviewFor = ref<string | null>(null);
/** 后端派生的复盘数据（健康结论/统计/逐条诊断/改进方向）；前端只渲染、不另算。 */
const reviewData = ref<SkillReview | null>(null);
const reviewLoading = ref(false);
const reviewError = ref('');
/** 打开某技能的「复盘」弹窗：拉后端派生的健康体检并展示。 */
async function openReview(s: Skill): Promise<void> {
  reviewFor.value = s.name;
  reviewData.value = null;
  reviewError.value = '';
  reviewLoading.value = true;
  try {
    reviewData.value = (await getSkillReview(s.id)).review;
  } catch (e) {
    reviewError.value = (e as Error).message || uiText('复盘读取失败');
  }
  reviewLoading.value = false;
}
function closeReview(): void {
  reviewFor.value = null;
  reviewData.value = null;
  reviewError.value = '';
  // 关弹窗时一并清掉自我进化的临时态，下次打开是干净的。
  evoData.value = null;
  evoError.value = '';
  evoAppliedMsg.value = '';
}
/**
 * 复盘里「自我进化」无可优化时（最常见：这技能还没设触发词，没东西可删）——别让用户卡在「只能收起」。
 * 直接关复盘、打开这条技能的「编辑」、并聚焦「触发词」输入框，用户一进去就能补，省得自己关弹窗再满屏找卡片。
 */
function goAddTriggers(): void {
  const id = reviewData.value?.id;
  if (!id) return;
  const s = skills.value.find((x) => x.id === id);
  if (!s) return;
  closeReview();
  openEdit(s);
  void nextTick(() => {
    triggersInput.value?.focus();
    triggersInput.value?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}
/** 复盘诊断的图标（按 level）：good 表现好 / warn 该改 / tip 可优化。纯展示。 */
function reviewIcon(level: 'good' | 'warn' | 'tip'): string {
  return level === 'good' ? '✓' : level === 'warn' ? '!' : '·';
}
/** 复盘整体基调（驱动健康结论横幅配色）：有 warn→warn；否则有 good→good；否则 tip。纯展示、与后端 summary 同口径。 */
const reviewTone = computed<'warn' | 'good' | 'tip'>(() => {
  const fs = reviewData.value?.findings || [];
  if (fs.some((f) => f.level === 'warn')) return 'warn';
  if (fs.some((f) => f.level === 'good')) return 'good';
  return 'tip';
});

// —— 自我进化·确认闸（FR5 Q1「改进须你点确认才生效」）——
// 复盘弹窗里就地做：先「生成提案」(GET /evolution·只读不改)看该删哪些过宽/重复/纯虚词触发词 + 复验前后误命中数，
// 再「确认应用」(POST /evolution/apply·写)才把新触发词存为新版本(可回滚)。服务端会重算提案、不信任前端回传——单一事实来源。
/** 当前生成的进化提案；null＝还没生成或已应用/取消。 */
const evoData = ref<SkillEvolutionProposal | null>(null);
const evoLoading = ref(false);
const evoError = ref('');
const evoApplying = ref(false);
/** 应用后的一句话回执（成功存新版 / 已无可应用改进）；非空时弹窗里展示一条结果条。 */
const evoAppliedMsg = ref('');
/** 删除项的图标（按 code）：误触发=⚠ / 重复=⧉ / 纯虚词=∅。纯展示。 */
function evoRemovalIcon(code: 'false-trigger' | 'duplicate' | 'stopword-only'): string {
  return code === 'false-trigger' ? '⚠' : code === 'duplicate' ? '⧉' : '∅';
}
/** 生成"自我进化"提案（只读·不改数据）：拉后端确定性算出的「该删哪些触发词 + 复验前后误命中数」。 */
async function openEvolution(): Promise<void> {
  if (!reviewData.value) return;
  evoError.value = '';
  evoAppliedMsg.value = '';
  evoLoading.value = true;
  evoData.value = null;
  try {
    evoData.value = (await getSkillEvolution(reviewData.value.id)).proposal;
  } catch (e) {
    evoError.value = (e as Error).message || uiText('提案生成失败');
  }
  evoLoading.value = false;
}
/** 确认应用进化提案（这道闸＝Q1 的落点）：服务端重算后落库为新版本(origin='evolve'·可回滚)，刷新列表并给回执。 */
async function applyEvolutionNow(): Promise<void> {
  if (!reviewData.value || !evoData.value?.actionable) return;
  evoError.value = '';
  evoApplying.value = true;
  try {
    const r = await applySkillEvolution(reviewData.value.id);
    skills.value = r.skills;
    if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
    evoAppliedMsg.value = r.applied ? uiText('已优化触发词并存为新版本，可在「版本时间线」随时回滚。') : uiText('重算后已无可应用的改进（技能或考题可能刚变过）。');
    evoData.value = null;
    // 应用后同步刷新这条复盘，让统计/诊断跟上最新触发词。
    if (reviewData.value) {
      try {
        reviewData.value = (await getSkillReview(reviewData.value.id)).review;
      } catch {
        /* 复盘刷新失败不影响主流程（进化已落库）；用户可重开复盘。 */
      }
    }
  } catch (e) {
    evoError.value = (e as Error).message || uiText('应用失败');
  }
  evoApplying.value = false;
}

/**
 * 技能指令的最大字数（FR4 解除人为上限 · 串接上限对齐）：必须＝后端 store.ts 的 MAX_PROMPT。
 * 原来这里写死 maxlength=4000，比后端能存的 12000 小一大截——用户写到 4000 就被「悄悄截断」，
 * 一条 ~8000 字的深度专业技能会被砍掉半截还不知情。对齐到后端容量、并实时显示字数，绝不再偷偷丢内容。
 * 这条对齐由后端「源码门禁」测试钉死：前端这个数或后端 MAX_PROMPT 任一被改小、不一致就红灯。
 */
const MAX_PROMPT_LEN = 12000;
// 触发词输入上限，须 == 后端 MAX_TRIGGERS（5e 串接对齐），由源码门禁钉死。
const MAX_TRIGGERS_LEN = 200;
// 示例问法输入上限，须 == 后端 MAX_EXAMPLES（5e 串接对齐），由源码门禁钉死。
const MAX_EXAMPLES_LEN = 400;
// 知识层输入上限（FR1 §六层能力包② / FR4·FR7 解除上限「知识十万字级」），须 == 后端 MAX_KNOWLEDGE（5e 串接对齐），由源码门禁钉死。
const MAX_KNOWLEDGE_LEN = 200000;
// 模板资源层输入上限（FR1 §六层能力包⑤「产出填空成型·风格统一」），须 == 后端 MAX_TEMPLATES（5e 串接对齐），由源码门禁钉死。
const MAX_TEMPLATES_LEN = 60000;
// 编排层（FR3 §六层能力包④）：最多步数，须 == 后端 MAX_STEPS（5e 串接对齐），由源码门禁钉死。
const MAX_STEPS = 20;
// 编排层：每步指令上限，须 == 后端 MAX_STEP_LEN（5e 串接对齐），由源码门禁钉死。
const MAX_STEP_LEN = 300;
/** 编排层：把编辑器里的「一行一步」文本拆成非空步骤数组（与后端 sanitizeSteps 同口径）——拆分逻辑拆到 utils/skillform.stepLinesOf（可独立单测）。 */
const stepLines = computed(() => stepLinesOf(fSteps.value));

// —— 「技能专属知识库」上传文档（用户 2026-06-29：除了框里填，也可上传各类文档作为该技能专属知识库）——
//   与知识库面板共用 utils/docextract 的 extractFileText（同一逻辑只留一处）：txt/md/csv/docx/xlsx/pdf 纯前端抽文字，
//   抽到的文字追加进 fKnowledge（多份文档各加「# 文件名」分段标头），按 MAX_KNOWLEDGE_LEN 截断、如实回执跳过的文件。
const kbFileInput = ref<HTMLInputElement | null>(null);
const kbImporting = ref(false);
const kbImportN = ref(0);
const kbImportTotal = ref(0);
const kbImportMsg = ref(''); // 导入结果/跳过提示（成功与跳过都如实说，绝不假装全成功）
const kbImportLabel = computed(() =>
  kbImportTotal.value > 1 ? uiText('读取中…（{0}/{1}）', [kbImportN.value, kbImportTotal.value]) : uiText('读取中…'),
);

async function onImportKnowledgeFiles(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = ''; // 重置：同一批可再次选择
  if (!files.length) return;
  kbImporting.value = true;
  kbImportTotal.value = files.length;
  kbImportN.value = 0;
  kbImportMsg.value = '';
  try {
    // 先并发抽文字（提取互不依赖·N 份只等最慢那份——与知识库面板导入同一次并发化；进度随完成单调跳），
    // 再一次纯函数合并（多文档分段标头/空文跳过/超限截断——utils/skillform.mergeKnowledgeDocs 可单测·docs 数组保原选择顺序）。
    const docs: KnowledgeDocResult[] = await Promise.all(
      files.map(async (file) => {
        let text: string | null;
        let extractErr = '';
        try {
          text = await extractFileText(file);
        } catch (err) {
          text = null;
          // PDF 有密码/加密 → pdfjs 抛 PasswordException：给人话提示，别笼统说"格式不支持"（铁律·错误说人话）。
          if ((err as { name?: string })?.name === 'PasswordException')
            extractErr = uiText('这个 PDF 有密码/已加密，无法读取，请提供无密码版或直接粘贴正文');
        }
        kbImportN.value += 1;
        return { name: file.name, text, err: extractErr || undefined };
      }),
    );
    const { next, added, skipped, truncated } = mergeKnowledgeDocs(fKnowledge.value, docs, MAX_KNOWLEDGE_LEN);
    fKnowledge.value = next;
    if (!added.length) kbImportMsg.value = uiText('这些文档都没能读入：') + skipped.join('；');
    else {
      const parts = [uiText('已读入 {0} 个文档到技能专属知识库', [added.length])];
      if (skipped.length) parts.push(uiText('{0} 个跳过：{1}', [skipped.length, skipped.join('；')]));
      if (truncated) parts.push(uiText('内容超过 {0} 字上限、已截断保留前段', [MAX_KNOWLEDGE_LEN.toLocaleString()]));
      kbImportMsg.value = parts.join('；');
    }
  } catch (err) {
    kbImportMsg.value = uiText('读取失败：') + (err as Error).message;
  }
  kbImporting.value = false;
}

// triggerChips（触发词/示例小标签拆分·与后端 splitTriggers 同口径）拆到 utils/skillform（可独立单测·同一逻辑只留一处）。

// —— 自动触发·可控（FR2「默认按角色开、灵敏度可调、可按角色关闭」）——
// 三档灵敏度预设映射到后端 minScore（单一真相在后端：阈值越低越灵敏、越高越只认强命中）。
const AT_PRESETS = [
  { v: 1, get label() { return uiText('灵敏'); }, get tip() { return uiText('沾点边就推荐（命中最多，偶尔可能不太相关）'); } },
  { v: 3, get label() { return uiText('适中'); }, get tip() { return uiText('技能名/说明/触发词命中才推荐（兼顾准确与召回）'); } },
  { v: 6, get label() { return uiText('严格'); }, get tip() { return uiText('只认强命中（技能名/触发词）才推荐（最防误触发·默认）'); } },
];
// 技能匹配方式：从「关键词」到「对话大模型」准确度由低到高、速度由快到慢（单一真相在后端，前端只切换，三种都是真的在跑）。
//   向量档默认走随包本地向量模型（离线·免费）；在模型设置里给本角色配了云端向量模型，则向量匹配自动摊给云端
//   （用户 2026-07-06·上百人并发不挤本地一台）——与记忆「语义/融合」召回同一把开关（bootstrap setMatchDeps → resolveKbEmbedding）。
const AT_METHODS: { v: SkillMatchMethod; label: string; tip: string }[] = [
  { v: 'keyword', label: '关键词', tip: '按技能名/说明/触发词的字面命中打分（最快，离线，不耗额度，但同义不同字时可能漏）' },
  { v: 'vector', label: '向量大模型', tip: '用向量模型按语义相近度匹配，更懂近义说法（略慢一点，但仍是本地即时·不耗对话额度）；默认用随包的本地向量模型（离线·免费），在模型设置里给本角色配了云端向量模型时自动改由云端来算（人多时不挤本地一台）；向量算不出/超时时自动回落关键词，绝不卡住' },
  { v: 'llm', label: '对话大模型', tip: '让你当前的对话大模型逐条判定相关性（最准、最能懂意图；出厂默认）。代价：每条消息都要先多问一次大模型「该用哪些技能」，会用到模型额度、也最慢；模型不可用/超时/答非所问时自动先回落向量、再回落关键词，绝不卡住' },
];
const atEnabled = ref(true);
const atMinScore = ref(6); // 默认严格(6)（用户 2026-07-06）：与后端 DEFAULT_AUTOTRIGGER 一致；loadAutoTrigger 回来即以后端为准
const atMethod = ref<SkillMatchMethod>('llm'); // 出厂默认＝对话大模型（用户 2026-07-08）：与后端 DEFAULT_AUTOTRIGGER 一致；loadAutoTrigger 回来即以后端为准
const atBusy = ref(false);
/** 拉本角色的自动触发策略（开关 + 灵敏度阈值 + 匹配方式）。权限关/未登录等静默用默认（开·严格·对话大模型），不打断主流程。 */
async function loadAutoTrigger(): Promise<void> {
  try {
    const p = (await getAutoTriggerPolicy()).policy;
    atEnabled.value = p.enabled;
    atMinScore.value = p.minScore;
    atMethod.value = p.method || 'llm'; // 兜底：老后端可能不回 method 字段→缺省按出厂默认 对话大模型 高亮，绝不"三个都不选中"
  } catch {
    /* 静默：保持默认 开·严格·对话大模型 */
  }
}
async function saveAutoTrigger(patch: { enabled?: boolean; minScore?: number; method?: SkillMatchMethod }): Promise<void> {
  atBusy.value = true;
  try {
    const p = (await setAutoTriggerPolicy(patch)).policy;
    atEnabled.value = p.enabled;
    atMinScore.value = p.minScore;
    atMethod.value = p.method || 'llm'; // 兜底：老后端可能不回 method 字段→缺省按出厂默认 对话大模型 高亮，绝不"三个都不选中"
  } catch (e) {
    error.value = (e as Error).message || uiText('保存失败');
  }
  atBusy.value = false;
}
function onToggleAuto(ev: Event): void {
  const enabled = (ev.target as HTMLInputElement).checked;
  // 关掉自动推荐时清掉「试触发」的旧结果：否则旧命中残留在面板上、和"已关闭→任何话都不会自动触发"的真相自相矛盾（会误导）。
  if (!enabled) {
    tryMatches.value = [];
    tryDone.value = false;
    tryNote.value = '';
    tryError.value = ''; // 旧的失败提示也一并清掉，免得重新开启后残留误显
  }
  void saveAutoTrigger({ enabled });
}
function setSens(v: number): void {
  if (atMinScore.value === v) return;
  void saveAutoTrigger({ minScore: v });
}
function setMethod(m: SkillMatchMethod): void {
  if (atMethod.value === m) return;
  // 切走后旧的「试触发」结果作废（不同方式命中可能不同，残留会误导）。
  resetTryState();
  void saveAutoTrigger({ method: m });
}

// —— 自动调用记录 / 试触发 / 错例考题 / 工作流自沉淀 —— 状态机整族在 utils/skillselfcheck（2026-08-24 状态下沉第二片）：
//   这里只挂一台控制器、拿回模板接线件；依赖（活技能清单/共享红字条/不自动推荐名单/技能列表重拉）注入。
const {
  auditOpen, auditBusy, auditEntries, workflowSuggestions, workflowBusy,
  toggleAudit, loadAudit, auditConfLabel,
  tryOpen, tryText, tryBusy, tryDone, tryMatches, tryNearMisses, tryMutedHits, tryDisabledHits, tryThreshold, tryNote, tryError,
  toggleTry, runTry, muteFromTry, unmuteFromTry, enableFromTry, saveTryAsExam, resetTryState,
  examOpen, examBusy, examRan, examCases, examPassN, examFailN, toggleExam, runExam, delExam,
  loadWorkflowSuggestions, adoptWorkflowSuggestion, dismissWorkflowSuggestion,
  effect, auditOutcome, // 技能成效账（2026-09-21）：随「自动调用记录」一起拉，模板经 inject 给设置分页
  discoverList, discoverBusy, discoverNote, discoverRanAt, discoverEdit, loadDiscover, runDiscoverNow, adoptDiscoverSuggestion, dismissDiscoverSuggestion, // 自动发现该存成技能的事（2026-09-21）
} = useSkillSelfCheck({ skills, error, mutedIds, load });

/**
 * 搜索：过滤"已添加"和"推荐"两个列表——按技能的「入口层」字段任一命中：名称 / 说明 / 分类 / 触发词 / 示例问法（技能多了好找）。
 * 入口层＝这条技能的"身份与召回信号"，与后端 scoreSkill 召回、开发文档 §五「索引只索引 name＋description＋triggers＋examples」**同口径**：
 * 用户最可能拿来找技能的，正是它的名字、用途说明、分类，以及"你这么说就会想到它"的触发词 / 示例问法。
 * 刻意**不搜**技能专属知识库(knowledge)与产出模板(templates)正文——它们可达十万字级、是"调用即注入"的厚内容而非身份标识，
 * 逐字扫描既慢又易误命中（与 scoreSkill 把二者排除在召回打分外、同一道理）。
 */
const query = ref('');

/**
 * 技能页四个分页（用户 2026-06-30：整页堆在一起太长、找功能费劲）：
 *   在用技能（已添加）/ 岗位推荐技能（未添加）/ 技能自动触发 / 导入导出与备份。
 * 只切换可见区（v-show），各区的逻辑、数据、计算属性一律不动——零回归。默认落「在用技能」（最常看「我已经有哪些」）。
 */
const tab = ref<SkillTab>('inuse');
const moreSkill = ref<string | null>(null);

function matchQ(s: { name?: string; description?: string; category?: string; triggers?: string; examples?: string }): boolean {
  const q = query.value.trim().toLowerCase();
  if (!q) return true;
  return (
    (s.name || '').toLowerCase().includes(q) ||
    (s.description || '').toLowerCase().includes(q) ||
    (s.category || '').toLowerCase().includes(q) ||
    (s.triggers || '').toLowerCase().includes(q) ||
    (s.examples || '').toLowerCase().includes(q)
  );
}

/** 按分类分组（无分类归"未分类"）；各组内**置顶优先**、其次启用的在前、停用的殿后。 */
const groups = computed(() => {
  const map = new Map<string, Skill[]>();
  for (const s of skills.value) {
    if (!matchQ(s)) continue;
    const k = s.category || uiText('未分类');
    (map.get(k) || map.set(k, []).get(k)!).push(s);
  }
  for (const arr of map.values())
    arr.sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        (b.useCount || 0) - (a.useCount || 0) || // 常用优先（同组内）
        Number(b.enabled) - Number(a.enabled),
    );
  return [...map.entries()].map(([category, items]) => ({ category, items }));
});

// 推荐技能目录已抽到 ../data/skill-catalog.ts（按《超级智能体架构师 3.0》标准精做：品牌宣传三技能已就位深度版，其余角色按同标准逐个升级、持续打磨）。
// —— 岗位推荐技能·管理员可改（用户 2026-06-30「仅管理员可改，普通用户无法修改」）——
//   最终目录 = 代码内置静态目录 SUGGESTIONS 减去「管理员隐藏名单」，再并上「管理员自定义条目」（去重·自定义优先）。
//   管理员自定义条目 recommendCustom + 内置隐藏名单 recommendHidden 都来自后端 /recommend-catalog（全员只读、仅管理员可写）。
/** 已有分类（去重排序）：新建/编辑时点选复用，省得重复新建、也让用户看到之前分过哪些类（用户 2026-06-13）。
 *  编辑「岗位推荐技能」(recMode) 时改取岗位推荐目录的分类（内置 + 管理员自定义＝对应部门/岗位），而非本人在用技能的分类——这样管理员点选的是「销售/客服/品牌宣传」这类岗位。 */
const existingCategories = computed(() => {
  const set = new Set<string>();
  if (recMode.value) {
    for (const s of SUGGESTIONS.value) {
      const c = (s.category || '').trim();
      if (c) set.add(c);
    }
    for (const s of recommendCustom.value) {
      const c = (s.category || '').trim();
      if (c) set.add(c);
    }
  } else {
    for (const s of skills.value) {
      const c = (s.category || '').trim();
      if (c) set.add(c);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
});

// 目录按需拉取（P3-2）：拉不到就空目录，面板照常可用。
void loadSkillCatalog();

async function load() {
  try {
    const r = await listSkills();
    skills.value = r.skills;
    mutedIds.value = r.mutedIds || [];
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(() => {
  // 2026-10-20：面板打开时原来**并发 8 个请求**（主列表 + 推荐目录 + 备份数 + 开关 + 能力表 + 知识源 + 合并提议 + 发现提议），
  //   真机实测整块面板 575ms，而其中主列表只占接口 100~200ms——剩下是互相抢。
  //   改成：先把主列表拉回来渲染（用户先看到内容），其余七路**等主列表落地后再空闲补上**；
  //   它们都是辅助信息（条数/标签人话名/建议），晚一两百毫秒不影响任何操作，失败也各自静默。
  void load().finally(() => {
    const run = (): void => {
      void loadRecommendCatalog(); // 预拉「岗位推荐目录」（管理员自定义条目 + 内置隐藏名单），全员只读
      void loadBackups(); // 预拉覆盖备份，让"覆盖备份(N)"入口直接显示条数
      void loadAutoTrigger(); // 预拉本角色「自动推荐相关技能」的开关与灵敏度
      void loadCapabilities(); // 预拉「可调用系统能力」白名单目录，供编辑器复选框 + 卡片标签把 tag 显示成人话名
      void loadKnowledgeSources(); // 预拉「可订阅知识源」清单（FR7），供编辑器订阅勾选 + 卡片把订阅 id 显示成标题
      void loadWorkflowSuggestions(); // 预拉「工作流合并提议」（FR6）：常一起用的技能组合，主动提议合并
      void loadDiscover(); // 预拉上次「该存成技能的事」提议（只读上次结果，不跑发现·2026-09-21）
    };
    const idle = (window as unknown as { requestIdleCallback?: (fn: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (typeof idle === 'function') idle(run, { timeout: 1200 });
    else window.setTimeout(run, 50);
  });
});
/** 拉「可调用系统能力」白名单目录（FR3）：拿不到就留空（编辑器那节不显示，绝不报错挡住整个面板）。 */
async function loadCapabilities(): Promise<void> {
  try {
    capCatalog.value = (await listCapabilities()).capabilities || [];
  } catch {
    capCatalog.value = [];
  }
}

function openCreate() {
  recMode.value = false; // 在用技能编辑器：确保不带「岗位推荐」态
  error.value = '';
  editId.value = null;
  fName.value = '';
  fCategory.value = '';
  fDesc.value = '';
  fTriggers.value = '';
  fExamples.value = '';
  fKnowledge.value = '';
  fTemplates.value = '';
  fCapabilities.value = [];
  fSteps.value = '';
  fKnowledgeSources.value = [];
  fFlows.value = [];
  editAssets.value = [];
  assetMsg.value = '';
  fPrompt.value = '';
  showForm.value = true;
  void loadFlowCatalog(); // 带东西：刷新一次本工作区 RPA 流程清单（没权限就空、这一节不显示）
  void loadKnowledgeSources(); // 打开编辑器时刷新一次知识源清单（用户可能刚在知识库面板加了条目）
}
function openEdit(s: Skill) {
  recMode.value = false; // 在用技能编辑器：确保不带「岗位推荐」态
  error.value = '';
  editId.value = s.id;
  fName.value = s.name;
  fCategory.value = s.category || '';
  fDesc.value = s.description || '';
  fTriggers.value = s.triggers || '';
  fExamples.value = s.examples || '';
  fKnowledge.value = s.knowledge || '';
  fTemplates.value = s.templates || '';
  fCapabilities.value = [...(s.capabilities || [])];
  fSteps.value = (s.steps || []).join('\n');
  fKnowledgeSources.value = [...(s.knowledgeSources || [])];
  fFlows.value = [...(s.flows || [])];
  editAssets.value = [...(s.assets || [])];
  assetMsg.value = '';
  void loadFlowCatalog();
  fPrompt.value = s.prompt;
  showForm.value = true;
  void loadKnowledgeSources(); // 进编辑器时刷新一次知识源清单，保证订阅勾选项是最新的
}
function cancelForm() {
  showForm.value = false;
  editId.value = null;
  recMode.value = false; // 关闭即复位「岗位推荐」态，下次打开在用技能编辑器是干净的
  autofillMsg.value = ''; // 关闭即清掉「一键补齐」提示，下次打开是干净的（编辑器所有关闭路径都走这里）
}
async function save() {
  if (!fName.value.trim() || !fPrompt.value.trim()) {
    error.value = uiText('请填写技能名称和指令内容');
    return;
  }
  busy.value = true;
  error.value = '';
  // 「岗位推荐技能」分支（仅管理员·复用同一个编辑器）：写「岗位推荐目录」而非本人在用技能。
  //   刻意不带 knowledgeSources——订阅的是「本工作区」专属知识条目 id，装到别的同事工作区里解析不到（见编辑器顶部 recMode 注释 + 历史 recCarry 注释）。
  if (recMode.value) {
    const steps = fSteps.value.split('\n').map((x) => x.trim()).filter(Boolean);
    const input: SkillInput = {
      name: fName.value.trim(),
      category: fCategory.value.trim() || undefined,
      description: fDesc.value.trim() || undefined,
      triggers: fTriggers.value.trim() || undefined,
      examples: fExamples.value.trim() || undefined,
      knowledge: fKnowledge.value.trim() || undefined,
      templates: fTemplates.value.trim() || undefined,
      capabilities: fCapabilities.value.length ? [...fCapabilities.value] : undefined,
      steps: steps.length ? steps : undefined,
      prompt: fPrompt.value.trim(),
    };
    try {
      const res = recEditId.value
        ? await updateRecommendEntry(recEditId.value, input)
        : await createRecommendEntry(input);
      recommendCustom.value = res.skills;
      recommendHidden.value = res.hidden;
      // 复制内置改：保存成功后把原内置加入隐藏名单（目录里只留改后的自定义版，避免原版+改版并存）
      if (recHideOnSave.value && !recommendHidden.value.includes(recHideOnSave.value)) {
        const r2 = await setRecommendHidden([...recommendHidden.value, recHideOnSave.value]);
        recommendCustom.value = r2.skills;
        recommendHidden.value = r2.hidden;
      }
      cancelForm();
    } catch (e) {
      error.value = (e as Error).message || uiText('保存失败');
    }
    busy.value = false;
    return;
  }
  const payload = {
    name: fName.value.trim(),
    category: fCategory.value.trim(),
    description: fDesc.value.trim(),
    triggers: fTriggers.value.trim(),
    examples: fExamples.value.trim(),
    knowledge: fKnowledge.value.trim(),
    templates: fTemplates.value.trim(),
    capabilities: [...fCapabilities.value],
    steps: fSteps.value.split('\n').map((x) => x.trim()).filter(Boolean),
    knowledgeSources: [...fKnowledgeSources.value],
    flows: [...fFlows.value], // 带东西：关联流程随技能保存（附带文件另走上传）
    prompt: fPrompt.value.trim(),
  };
  try {
    if (editId.value) {
      skills.value = (await updateSkill(editId.value, payload)).skills;
      void loadBackups(); // 手动编辑改了内容会自留一版「手动编辑前」(§8.7)，刷新备份区计数，让入口即时反映
    } else {
      skills.value = (await createSkill(payload)).skills;
    }
    cancelForm();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
/**
 * 一键补齐（用户 2026-06-30·「保存修改 / 取消」之间那个按钮）：把当前编辑器里**已填**的内容发后端，
 * 用本账号对话大模型补齐**还没填**的可选字段（触发词 / 示例问法 / 可调用系统能力 / 多步编排 / 技能专属知识库 / 产出模板），
 * 补回来只填进**当前还空着**的框、绝不覆盖已填的（与后端 only-empty 双保险）。补完用户过目可改，仍要自己点「保存」才落库。
 * 「在用技能」与「岗位推荐技能(recMode)」两种编辑模式共用同一个补齐（同一逻辑只留一处）。
 */
async function doAutofill(): Promise<void> {
  if (autofilling.value || busy.value) return;
  if (!fName.value.trim() || !fPrompt.value.trim()) {
    autofillMsg.value = '';
    error.value = uiText('请先填写「技能名称」和「指令内容」，再用它们自动补齐其它项');
    return;
  }
  autofilling.value = true;
  autofillMsg.value = '';
  error.value = '';
  try {
    const steps = fSteps.value.split('\n').map((x) => x.trim()).filter(Boolean);
    const r = await autofillSkill({
      name: fName.value.trim(),
      category: fCategory.value.trim() || undefined,
      description: fDesc.value.trim() || undefined,
      triggers: fTriggers.value.trim() || undefined,
      examples: fExamples.value.trim() || undefined,
      knowledge: fKnowledge.value.trim() || undefined,
      templates: fTemplates.value.trim() || undefined,
      capabilities: fCapabilities.value.length ? [...fCapabilities.value] : undefined,
      steps: steps.length ? steps : undefined,
      prompt: fPrompt.value.trim(),
    });
    const f = r.filled || {};
    const done: string[] = [];
    // 只把"补回来的"填进"当前还空着的"框（绝不覆盖用户已填／补齐期间手动新填的；前端再兜一层 only-empty）。
    if (f.triggers && !fTriggers.value.trim()) {
      fTriggers.value = f.triggers;
      done.push(uiText('触发词'));
    }
    if (f.examples && !fExamples.value.trim()) {
      fExamples.value = f.examples;
      done.push(uiText('示例问法'));
    }
    if (f.capabilities && f.capabilities.length && !fCapabilities.value.length) {
      fCapabilities.value = [...f.capabilities];
      done.push(uiText('可调用系统能力'));
    }
    if (f.steps && f.steps.length && !fSteps.value.split('\n').map((x) => x.trim()).filter(Boolean).length) {
      fSteps.value = f.steps.join('\n');
      done.push(uiText('多步编排'));
    }
    if (f.knowledge && !fKnowledge.value.trim()) {
      fKnowledge.value = f.knowledge;
      done.push(uiText('技能专属知识库'));
    }
    if (f.templates && !fTemplates.value.trim()) {
      fTemplates.value = f.templates;
      done.push(uiText('产出模板'));
    }
    autofillMsg.value = done.length
      ? uiText('已补齐：{0}。请过目修改，确认无误后再点「保存」。', [done.join('、')])
      : uiText('已填项都齐全了，没有需要补齐的空白项。');
  } catch (e) {
    autofillMsg.value = '';
    error.value = (e as Error).message || uiText('自动补齐失败，请稍后再试');
  }
  autofilling.value = false;
}
async function toggle(s: Skill) {
  busy.value = true;
  try {
    skills.value = (await setSkillEnabled(s.id, !s.enabled)).skills;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function togglePin(s: Skill) {
  busy.value = true;
  try {
    skills.value = (await setSkillPinned(s.id, !s.pinned)).skills;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
/** 一键否决 / 撤销（FR2 line187/188）：翻转该技能的「自动推荐」否决状态；否决只挡自动、仍可手动点选。回执带最新 mutedIds。 */
async function toggleMuted(s: Skill) {
  busy.value = true;
  try {
    const r = await setSkillAutoMuted(s.id, !isMuted(s.id));
    skills.value = r.skills;
    if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
/** 这个技能是不是「第二代·六层能力包」（配了知识/模板/能力/订阅任一更深层）——与后端 manifest 形态判定同口径。只有第二代才有「旧版行为」可回退。 */
function isV2Skill(s: Skill): boolean {
  return !!(s.knowledge || s.templates || (s.capabilities && s.capabilities.length) || (s.steps && s.steps.length) || (s.knowledgeSources && s.knowledgeSources.length));
}
/** 一键回退到「旧版纯指令行为」/ 恢复新版能力（FR11 line185）：翻转该技能的回退态。回退后只注入入口层指令、后三层暂休眠（旧层零损失保留、可一键恢复）。回执带最新 list。 */
async function toggleLegacy(s: Skill) {
  busy.value = true;
  try {
    const r = await setSkillLegacy(s.id, !s.legacy);
    skills.value = r.skills;
    if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
const del = createDelWithConfirm(busy, error, confirmDel, async (id: string) => {
  const r = await removeSkill(id);
  skills.value = r.skills;
  if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
});
function use(s: Skill) {
  emit('use', s); // 选用该技能（父组件 selectSkill：输入框只留用户内容、发送时才连同技能指令一起发）
  // 用量统计 +1（fire-and-forget，失败不影响使用）；本地乐观自增，让热度即时可见。
  s.useCount = (s.useCount || 0) + 1;
  void recordSkillUse(s.id).catch(() => {});
}
async function addSuggestion(t: { name: string; category: string; description: string; prompt: string }) {
  busy.value = true;
  error.value = '';
  try {
    skills.value = (await createSkill(t)).skills;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

// —— 岗位推荐技能·管理员编辑（用户 2026-06-30「仅管理员可改」；普通用户看不到下列任何入口，后端 adminOnly 仍是权威闸门）——
//   用户 2026-06-30 再纠正：「岗位推荐技能的新增和编辑页面应该要和在用技能一样才对啊」。
//   所以这里不再单独搞一个轻量编辑器，而是复用上面同一个 showForm 编辑器（recMode=true）：全套字段
//   （名称/分类+已有chips/一句话说明/指令/可调用系统能力/多步编排/触发词/示例/技能专属知识库[可文档导入]/产出模板）都在、长得一模一样，
//   只在 recMode 下隐藏「订阅知识源」一节（订阅的是本工作区专属知识条目 id，装到别人工作区里解析不到）。保存逻辑在 save() 的 recMode 分支。
const recEditId = ref<string | null>(null); // 改自定义条目时其后端 id；新增 / 复制内置改 时为 null
const recHideOnSave = ref(''); // 复制内置改：保存成功后要隐藏的原内置名（避免目录里原版+改版并存）；新增/改自定义时为空
/** 管理员·新增一条岗位推荐技能（复用在用技能编辑器·recMode）。 */
function openRecNew(): void {
  recMode.value = true;
  recEditId.value = null;
  recHideOnSave.value = '';
  editId.value = null;
  error.value = '';
  fName.value = '';
  fCategory.value = '';
  fDesc.value = '';
  fPrompt.value = '';
  fTriggers.value = '';
  fExamples.value = '';
  fKnowledge.value = '';
  fTemplates.value = '';
  fCapabilities.value = [];
  fSteps.value = '';
  fKnowledgeSources.value = []; // 推荐目录不带订阅源（recMode 下这一节也不显示）
  showForm.value = true;
  void loadCapabilities(); // 确保「可调用系统能力」复选框有目录可渲染
}
/** 管理员·编辑一条岗位推荐技能：自定义条目原地改；内置项复制成自定义副本来改（富层一并带进编辑器·管理员能看见并改、保存后隐藏原内置）。 */
function openRecEdit(t: CatalogItem): void {
  recMode.value = true;
  if (t.__custom && t.__id) {
    recEditId.value = t.__id; // 自定义条目：原地更新
    recHideOnSave.value = '';
  } else {
    recEditId.value = null; // 内置项：复制成自定义副本来改
    recHideOnSave.value = t.name; // 保存后隐藏原内置
  }
  editId.value = null;
  error.value = '';
  fName.value = t.name || '';
  fCategory.value = t.category || '';
  fDesc.value = t.description || '';
  fPrompt.value = t.prompt || '';
  fTriggers.value = t.triggers || '';
  fExamples.value = t.examples || '';
  fKnowledge.value = t.knowledge || ''; // 富层直接进编辑器（不再靠隐式 recCarry 暗带——管理员现在看得见也能改）
  fTemplates.value = t.templates || '';
  fCapabilities.value = [...(t.capabilities || [])];
  fSteps.value = (t.steps || []).join('\n');
  fKnowledgeSources.value = []; // 推荐目录不带订阅源
  showForm.value = true;
  void loadCapabilities();
}


// —— 一键批量导出 / 导入（技能包）——
//   导出：取技能（全部或所选）→ 在浏览器里生成 JSON 技能包文件触发下载（可发给同事、在别处一键导入）。
//   导入：选一个技能包 JSON → 解析 → 发后端批量安装（按名去重、不覆盖既有、有多少装多少·一个不少），如实回执导入/跳过明细。
const pkgInput = ref<HTMLInputElement | null>(null);
const ioMsg = ref(''); // 导出/导入的结果提示（成功类绿色提示，区别于 error 红字·skillimpexp/skillbackups 两族共用）

/** —— 技能包导出/选择导出/导入（FR9 §11.3/§11.4）—— 状态机整族在 utils/skillimpexp（2026-08-25 状态下沉·第四族）：
 *  本组件只留 ioMsg（与备份族共用）并在下方 skillbackups 之后挂控制器（要注它的 loadBackups）。 */


/** —— 覆盖备份区/版本时间线（FR9 §11.4 + FR5 §8.7~8.9）—— 状态机整族在 utils/skillbackups（2026-08-24 状态下沉）：
 *  这里只挂一台控制器、拿回模板接线件；依赖（活技能清单/共享状态条/字节格式化）注入。 */
const {
  backups, showBackups, confirmRmBackup, retention, retentionBusy, bkFilter, backupsEl,
  loadBackups, toggleBackups, visibleBackups, currentAnchor, filteredSkillName, filteredVersionCount,
  openVersions, clearBkFilter, doRestore, doRollback, doRemoveBackup, fmtTime, originLabel, versionName,
  renamingBackup, renameDraft, startRename, cancelRename, saveRename,
  previewId, compareTarget, compareResult, compareLoading, compareError, showSameFields,
  currentSkillFor, otherVersionsFor, targetLabel, togglePreview, onChangeCompareTarget, shownFields,
  selectedBackups, confirmRmSelected, cleanupKeepN, cleanupPreview, cleaning,
  toggleSelectBackup, allBackupsSelected, toggleSelectAllBackups, doStarBackup, doRemoveSelected,
  openCleanup, cancelCleanup, confirmCleanup, toggleRetention, applyRetentionKeepN,
} = useSkillBackups({ skills, error, busy, ioMsg, fmtBytes });

// 技能包导出/选择导出/导入（含 §11.4 同名冲突裁决）——整族在 utils/skillimpexp（第四族）；
// 注 matchQ（全选/反选只针对搜索看得见的）与 loadBackups（覆盖发生刷新备份区），ioMsg 与备份族共用。
const {
  exporting, importingPkg, doExport,
  selectMode, selected, visibleSkills, selectedCount, selectedSize,
  enterSelect, exitSelect, toggleSel, selectAllVisible, invertVisible, doExportSelected,
  pendingImport, resolveDefault, perName, conflictDetails,
  onImportPkg, setAllResolution, cancelImport, confirmImport,
} = useSkillImpExp({ skills, error, ioMsg }, matchQ, {
  exportAll: exportSkills,
  exportSelected: exportSelectedSkills,
  previewImport: previewImportSkills,
  runImport: importSkills,
  loadBackups,
});

// 岗位推荐技能目录（装配/拉取/隐藏恢复/自定义删除/FR8 按岗装齐）——整族在 utils/skillrecommend（第五族）；
// 编辑器接线（openRecNew/openRecEdit/save 的 recMode 分支）与在用技能编辑器共用一整套表单 refs·刻意留在组件。
const {
  recommendCustom, recommendHidden, loadRecommendCatalog,
  available, availableGroups,
  hideBuiltin, restoreHidden, deleteCustom,
  installing, installDept, installAll,
} = useSkillRecommend({ skills, error, ioMsg }, matchQ, {
  listCatalog: listRecommendCatalog,
  setHidden: setRecommendHidden,
  deleteEntry: deleteRecommendEntry,
  runImport: importSkills,
});

// —— 一键复制技能给其他角色（FR10 §12.2）——
//   把某技能复制一份给「自己的另一个角色」：生成独立副本（之后各自独立、互不影响）。目标已有同名时按 §11.4 策略
//   覆盖(旧版在该角色的覆盖备份区可回滚) / 跳过 / 都留；完全相同自动略过。仅能复制到自己的角色，绝不写他人工作区。
const copyFor = ref<Skill | null>(null); // 正在复制的技能（非空＝对话框打开）
const copyTargets = ref<RoleCopyTarget[]>([]); // 可复制到的其他角色（后端已排除当前角色）
const copyTarget = ref(''); // 选中的目标角色 workspaceKey
const copyResolution = ref<SkillConflictResolution>('skip'); // 目标已有同名技能时的处置（默认最稳＝跳过）
const copyLoading = ref(false); // 拉取角色列表中
const copying = ref(false); // 复制提交中

async function openCopy(s: Skill): Promise<void> {
  copyFor.value = s;
  copyTarget.value = '';
  copyResolution.value = 'skip';
  copyTargets.value = [];
  copyLoading.value = true;
  error.value = '';
  ioMsg.value = '';
  try {
    copyTargets.value = (await listCopyTargets()).targets;
    if (copyTargets.value.length) copyTarget.value = copyTargets.value[0].workspaceKey; // 预选第一个，少点一下
  } catch (e) {
    error.value = (e as Error).message || uiText('加载角色失败');
  }
  copyLoading.value = false;
}
function cancelCopy(): void {
  copyFor.value = null;
}
async function confirmCopy(): Promise<void> {
  if (!copyFor.value || !copyTarget.value) return;
  const target = copyTargets.value.find((t) => t.workspaceKey === copyTarget.value);
  const name = copyFor.value.name;
  const toName = target?.name || uiText('该角色');
  copying.value = true;
  error.value = '';
  try {
    const { result: d } = await copySkillToRole(copyFor.value.id, copyTarget.value, { default: copyResolution.value });
    // 把回执翻译成一句人话（复制到的是别的角色工作区，当前列表不变、无需刷新）。
    let msg: string;
    if (d.added) msg = uiText('已把「{0}」复制到「{1}」', [name, toName]);
    else if (d.overwritten) msg = uiText('已覆盖「{0}」中的同名技能（旧版已备份，可在该角色里回滚）', [toName]);
    else if (d.kept) msg = uiText('已在「{0}」中新增一份副本（与原同名技能并存）', [toName]);
    else if (d.skipped) msg = uiText('「{0}」已有同名技能，已跳过、未改动', [toName]);
    else if (d.identicalSkipped) msg = uiText('「{0}」已有完全相同的技能，无需复制', [toName]);
    else msg = uiText('没有可复制的内容');
    ioMsg.value = msg;
    cancelCopy();
  } catch (e) {
    error.value = (e as Error).message || uiText('复制失败');
  }
  copying.value = false;
}

// —— 管理员·跨用户批量下发 / 技能档案克隆（FR10 §12.3，仅管理员）——
//   两种模式：①「下发所选技能」＝把我勾选的几条技能下发给多个同事/角色；②「克隆整套档案」＝把我当前这套技能整套克隆给多个同事/角色。
//   目标＝{同事, 角色} 二元组（默认助手 / 命名角色）。同名冲突按 §11.4 策略：覆盖(旧版在对方侧自动备份可回滚)/跳过/都留。
//   诚实边界：克隆只复制技能本体＋启用/置顶状态，**不含**账号级「技能」功能权限（权限仍由「用户管理」显式开关，下发不会偷偷改对方权限）。
//   安全：跨用户写入是后端 adminOnly 专属端点；本入口也仅 isAdmin 时显示。
/** 目标键＝把 [user, workspaceKey] 序列化成无歧义字符串做 Set 成员，避免任何分隔符与用户名/键里的字符冲突。 */
function targetKey(user: string, workspaceKey: string): string {
  return JSON.stringify([user, workspaceKey]);
}
const showAdmin = ref(false); // 下发/克隆对话框开关
const adminMode = ref<'dispatch' | 'clone'>('dispatch'); // 模式：下发所选 / 克隆整套
const adminUsers = ref<AdminUser[]>([]); // 全部用户及其角色（下发目标候选）
const adminLoading = ref(false); // 拉用户列表中
const adminBusy = ref(false); // 下发/克隆提交中
const adminSelSkills = ref<Set<string>>(new Set()); // 下发模式：所选技能 id
const adminSelTargets = ref<Set<string>>(new Set()); // 所选目标键集合
const adminResolution = ref<SkillConflictResolution>('skip'); // 对方已有同名技能时的处置（默认最稳＝跳过）
const adminResults = ref<AdminTargetResult[]>([]); // 上次下发/克隆的逐目标回执
const adminMsg = ref(''); // 一句话总览（成功几个/跳过失败几个）
// 下发前核对（FR §12 "对被下发用户可见 / 下发前后核对"）：展开某目标角色「现有技能」预览（只读·adminPeekSkills）。
// 尤其选「覆盖」时，先看清要覆盖进谁的哪些技能、心里有数再下发——否则就是蒙着眼覆盖同事的技能。
const adminPeekFor = ref<string | null>(null); // 当前展开预览的目标键（targetKey）；null＝没展开
const adminPeeking = ref(false); // 预览拉取中
const adminPeekErr = ref(''); // 预览失败原因
const adminPeekData = reactive<Record<string, { names: string[]; count: number }>>({}); // 已拉到的预览（按目标键缓存，不重复请求）

async function openAdmin(): Promise<void> {
  showAdmin.value = true;
  adminMode.value = 'dispatch';
  adminSelSkills.value = new Set();
  adminSelTargets.value = new Set();
  adminResolution.value = 'skip';
  adminResults.value = [];
  adminMsg.value = '';
  adminPeekFor.value = null;
  adminPeekErr.value = '';
  for (const k of Object.keys(adminPeekData)) delete adminPeekData[k];
  error.value = '';
  adminLoading.value = true;
  try {
    adminUsers.value = (await adminListUsers()).users;
  } catch (e) {
    error.value = (e as Error).message || uiText('加载同事名单失败');
  }
  adminLoading.value = false;
}
function closeAdmin(): void {
  showAdmin.value = false;
}
function toggleAdminSkill(id: string): void {
  const s = new Set(adminSelSkills.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  adminSelSkills.value = s;
}
function isAdminTargetOn(user: string, workspaceKey: string): boolean {
  return adminSelTargets.value.has(targetKey(user, workspaceKey));
}
function toggleAdminTarget(user: string, workspaceKey: string): void {
  const k = targetKey(user, workspaceKey);
  const s = new Set(adminSelTargets.value);
  if (s.has(k)) s.delete(k);
  else s.add(k);
  adminSelTargets.value = s;
}
/** 这个目标角色的预览是否正展开。 */
function isAdminPeekOpen(user: string, workspaceKey: string): boolean {
  return adminPeekFor.value === targetKey(user, workspaceKey);
}
/** 取某目标角色已拉到的预览（没拉过→undefined）。 */
function adminPeekOf(user: string, workspaceKey: string): { names: string[]; count: number } | undefined {
  return adminPeekData[targetKey(user, workspaceKey)];
}
/**
 * 下发前核对：展开/收起某目标角色「现有技能」预览（只读·走 adminPeekSkills）。
 * 再点同一个＝收起；首次展开才请求、之后命中缓存不重复打接口（拉过的就直接展开）。
 * 失败如实给一句话、并收起（不留半开空壳）。绝不改任何数据——纯核对。
 */
async function toggleAdminPeek(user: string, workspaceKey: string): Promise<void> {
  const key = targetKey(user, workspaceKey);
  if (adminPeekFor.value === key) {
    adminPeekFor.value = null; // 再点收起
    return;
  }
  adminPeekFor.value = key;
  adminPeekErr.value = '';
  if (adminPeekData[key]) return; // 已拉过：直接展开缓存，不重复请求
  adminPeeking.value = true;
  try {
    const r = await adminPeekSkills(user, workspaceKey);
    adminPeekData[key] = { names: (r.skills || []).map((s) => s.name), count: (r.skills || []).length };
  } catch (e) {
    adminPeekErr.value = (e as Error).message || uiText('读取失败');
    adminPeekFor.value = null; // 失败不留半开空壳
  }
  adminPeeking.value = false;
}
/** 把所选目标键解析回 {user, workspaceKey} 数组（发给后端）。 */
function collectAdminTargets(): AdminTarget[] {
  const out: AdminTarget[] = [];
  for (const k of adminSelTargets.value) {
    try {
      const [user, workspaceKey] = JSON.parse(k) as [string, string];
      out.push({ user, workspaceKey });
    } catch {
      /* 异常键忽略（理论上不会出现，targetKey 始终产出合法 JSON） */
    }
  }
  return out;
}
/** 把一条逐目标回执翻译成中文：成功列各类计数，失败/跳过列原因。 */
function adminResultText(r: AdminTargetResult): string {
  const who = `${r.user}${r.roleName ? ' · ' + r.roleName : ''}`;
  if (!r.ok) return `${who}：${r.error || uiText('失败')}`;
  const d = r.result;
  if (!d) return uiText('{0}：已处理', [who]);
  const parts: string[] = [];
  if (d.added) parts.push(uiText('新增 {0}', [d.added]));
  if (d.overwritten) parts.push(uiText('覆盖 {0}（旧版已备份）', [d.overwritten]));
  if (d.kept) parts.push(uiText('并存 {0}', [d.kept]));
  if (d.skipped) parts.push(uiText('跳过 {0}', [d.skipped]));
  if (d.identicalSkipped) parts.push(uiText('相同略过 {0}', [d.identicalSkipped]));
  if (d.invalid) parts.push(uiText('非法 {0}', [d.invalid]));
  return `${who}：${parts.length ? parts.join('，') : uiText('无改动')}`;
}
async function submitAdmin(): Promise<void> {
  const targets = collectAdminTargets();
  if (!targets.length) {
    error.value = uiText('请选择至少一个下发目标（同事 / 角色）');
    return;
  }
  if (adminMode.value === 'dispatch' && !adminSelSkills.value.size) {
    error.value = uiText('请勾选至少一条要下发的技能');
    return;
  }
  adminBusy.value = true;
  error.value = '';
  adminResults.value = [];
  adminMsg.value = '';
  try {
    const res =
      adminMode.value === 'dispatch'
        ? await adminDispatchSkills([...adminSelSkills.value], targets, { default: adminResolution.value })
        : await adminCloneProfile(targets, { default: adminResolution.value });
    adminResults.value = res.results;
    const okN = res.results.filter((r) => r.ok).length;
    const failN = res.results.length - okN;
    adminMsg.value = uiText('已处理 {0} 个目标：成功 {1}{2}', [res.results.length, okN, failN ? `，跳过/失败 ${failN}` : '']);
  } catch (e) {
    error.value = (e as Error).message || uiText('下发失败');
  }
  adminBusy.value = false;
}

// T53：技能编辑器弹出页已拆出 SkillEditForm.vue——状态/逻辑留这里，模板经 inject 取用（绑定名零改动）。
provide(SKILL_EDIT_FORM_CTX, {
  showForm, recMode, recEditId, recHideOnSave, editId, cancelForm,
  fName, fCategory, existingCategories, fDesc, fPrompt, MAX_PROMPT_LEN,
  capCatalog, fCapabilities, toggleCapability,
  ksCatalog, fKnowledgeSources, toggleKnowledgeSource,
  flowCatalog, fFlows, toggleFlow, editAssets, assetBusy, assetMsg, onAttachAsset, onDetachAsset, // 带东西（2026-09-21）
  fSteps, MAX_STEPS, MAX_STEP_LEN, stepLines,
  fTriggers, MAX_TRIGGERS_LEN, triggersInput,
  fExamples, MAX_EXAMPLES_LEN, DOC_IMPORT_ACCEPT,
  kbImporting, kbImportLabel, kbFileInput, onImportKnowledgeFiles,
  fKnowledge, MAX_KNOWLEDGE_LEN, kbImportMsg,
  fTemplates, MAX_TEMPLATES_LEN, error, autofillMsg, busy, autofilling, save, doAutofill,
});

// T53：三弹窗已拆出（SkillAdminOverlay/SkillManifestOverlay/SkillReviewOverlay）——状态/逻辑留这里，模板经 inject 取用（绑定名零改动）。
provide(SKILL_ADMIN_OVERLAY_CTX, {
  showAdmin, adminMode, adminUsers, adminLoading, adminBusy, adminSelSkills, adminSelTargets, adminResolution,
  adminResults, adminMsg, adminPeeking, adminPeekErr, skills, closeAdmin, toggleAdminSkill,
  isAdminTargetOn, toggleAdminTarget, isAdminPeekOpen, adminPeekOf, toggleAdminPeek,
  adminResultText, submitAdmin,
});
provide(SKILL_MANIFEST_OVERLAY_CTX, { manifestFor, manifestData, manifestLoading, manifestError, closeManifest });
provide(SKILL_REVIEW_OVERLAY_CTX, {
  reviewFor, closeReview, reviewData, reviewLoading, reviewError, reviewTone, reviewIcon,
  evoData, evoLoading, evoError, evoApplying, evoAppliedMsg,
  openEvolution, evoRemovalIcon, applyEvolutionNow, goAddTriggers,
});

// T53：冲突/复制两弹窗已拆出（SkillConflictOverlay/SkillCopyOverlay）——状态/逻辑留这里，模板经 inject 取用（绑定名零改动）。
provide(SKILL_CONFLICT_OVERLAY_CTX, {
  pendingImport, conflictDetails, resolveDefault, perName, importingPkg,
  cancelImport, setAllResolution, confirmImport,
});
provide(SKILL_COPY_OVERLAY_CTX, {
  copyFor, copyTargets, copyTarget, copyResolution, copyLoading, copying, cancelCopy, confirmCopy,
});

// T53：设置/备份两分页已拆出（SkillSettingsPane/SkillPackagesPane）——状态机留这里，模板经 inject 取用（绑定名零改动）。
provide(SKILL_SETTINGS_PANE_CTX, {
  tab, atEnabled, atMinScore, atMethod, atBusy, AT_PRESETS, AT_METHODS, onToggleAuto, setSens, setMethod,
  tryOpen, tryText, tryBusy, tryDone, tryMatches, tryNearMisses, tryMutedHits, tryDisabledHits,
  tryThreshold, tryNote, tryError, toggleTry, runTry, muteFromTry, unmuteFromTry, enableFromTry, saveTryAsExam,
  auditOpen, auditBusy, auditEntries, toggleAudit, loadAudit, auditConfLabel, effect, auditOutcome,
  examOpen, examBusy, examRan, examCases, examPassN, examFailN, toggleExam, runExam, delExam,
  fmtTime,
});
provide(SKILL_PACKAGES_PANE_CTX, {
  tab, busy, skills, isAdmin, ioMsg, pkgInput, openAdmin, fmtBytes,
  exporting, importingPkg, doExport, selectMode, visibleSkills, selectedCount, selectedSize,
  enterSelect, exitSelect, selectAllVisible, invertVisible, doExportSelected, onImportPkg,
  backups, showBackups, confirmRmBackup, retention, retentionBusy, bkFilter, backupsEl, toggleBackups,
  visibleBackups, currentAnchor, filteredSkillName, filteredVersionCount, clearBkFilter,
  doRestore, doRollback, doRemoveBackup, fmtTime, originLabel, versionName,
  renamingBackup, renameDraft, startRename, cancelRename, saveRename,
  previewId, compareTarget, compareResult, compareLoading, compareError, showSameFields,
  currentSkillFor, otherVersionsFor, targetLabel, togglePreview, onChangeCompareTarget, shownFields,
  selectedBackups, confirmRmSelected, cleanupKeepN, cleanupPreview, cleaning,
  toggleSelectBackup, allBackupsSelected, toggleSelectAllBackups, doStarBackup, doRemoveSelected,
  openCleanup, cancelCleanup, confirmCleanup, toggleRetention, applyRetentionKeepN,
});
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="skills" class="panel" role="dialog" aria-modal="true" aria-label="技能">
      <header class="ph">
        <strong>技能</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <p v-if="error" class="err err-sticky">{{ error }}</p>

      <!-- 四个分页（用户 2026-06-30）：整页太长、找功能费劲——拆成 在用 / 岗位推荐 / 设置 / 技能包，只切可见区、各区逻辑零改。 -->
      <nav class="skill-tabs" role="tablist" aria-label="技能分类">
        <button type="button" class="skill-tab" :class="{ active: tab === 'inuse' }" role="tab" :aria-selected="tab === 'inuse'" @click="tab = 'inuse'">
          在用技能<span class="skill-tab-n">{{ skills.length }}</span>
        </button>
        <button type="button" class="skill-tab" :class="{ active: tab === 'recommend' }" role="tab" :aria-selected="tab === 'recommend'" @click="tab = 'recommend'">
          岗位推荐技能<span v-if="available.length" class="skill-tab-n">{{ available.length }}</span>
        </button>
        <button type="button" class="skill-tab" :class="{ active: tab === 'settings' }" role="tab" :aria-selected="tab === 'settings'" @click="tab = 'settings'">
          技能自动触发
        </button>
        <button type="button" class="skill-tab" :class="{ active: tab === 'packages' }" role="tab" :aria-selected="tab === 'packages'" @click="tab = 'packages'">
          导入导出与备份
        </button>
      </nav>

      <!-- 搜索只过滤「在用 / 岗位推荐」两个技能清单，故只在这两个分页显示（设置/技能包分页里没有可搜的列表）。
           有输入才显一键清除 ✕（与侧栏搜索框同款）——搜完不用手动全选删字。 -->
      <div v-show="tab === 'inuse' || tab === 'recommend'" class="skill-tools">
        <div class="skill-search-wrap">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>
          </svg>
          <input v-model="query" class="skill-search" type="text" placeholder="搜索技能"
            aria-label="搜索技能名称、说明、分类、触发词或示例" title="搜索技能名称、说明、分类、触发词或示例" @keydown.esc="query && onEscape($event, () => query = '')" />
          <button v-if="query" type="button" class="skill-search-clear" aria-label="清空搜索" title="清空搜索" @click="query = ''">×</button>
        </div>
        <button v-if="tab === 'inuse' && !loading" type="button" class="add" @click="openCreate">＋ 新建技能</button>
      </div>
      <div v-if="(tab === 'inuse' || tab === 'recommend') && !loading && query.trim() && !(tab === 'inuse' ? groups : availableGroups).length"
        class="empty sm search-result" role="status">
        当前分类没有匹配的技能
        <button v-if="tab === 'inuse' && availableGroups.length" class="mini" @click="tab = 'recommend'">查看岗位推荐</button>
        <button v-else-if="tab === 'recommend' && groups.length" class="mini" @click="tab = 'inuse'">查看在用技能</button>
      </div>
      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <!-- ===== 分页①「技能自动触发」：自动触发开关 / 匹配方式 / 灵敏度 / 试触发 / 调用记录 / 错例考题 ===== -->
        <SkillSettingsPane />
        <!-- ===== 分页②「导入导出与备份」：一键导出/导入技能包 + 覆盖备份/版本时间线/一键清理 ===== -->
        <SkillPackagesPane />
        <!-- ===== 分页③「在用技能（已添加）」：＋新建技能 + 工作流自沉淀 + 我的技能清单 ===== -->
        <div v-show="tab === 'inuse'">
        <!-- 新建/编辑技能入口：点开后弹出单独的「编辑技能」页（见组件末尾 .sub-overlay 编辑弹窗）。
             用户 2026-06-29：改成和「下发给同事」一样的弹出页形式·单独一个页面跳出来。 -->
        <p v-if="skills.length && !query.trim()" class="usage-note">点击「使用」，下一条消息将应用该技能。</p>

        <!-- 工作流自沉淀（FR6 US4）：常被自动一起用的技能 → 主动提议合并成一个（一键采纳/忽略·不打扰） -->
        <div v-if="workflowSuggestions.length && !showForm" class="wf-suggest">
          <div v-for="s in workflowSuggestions" :key="s.key" class="wf-item">
            <div class="wf-text">
              <span class="wf-ic">💡</span>
              <span>你已一起使用 <b>{{ s.names.join(' ＋ ') }}</b> {{ s.count }} 次，可以合并为一个技能。</span>
            </div>
            <div class="wf-acts">
              <button class="mini ok" :disabled="!!workflowBusy" @click="adoptWorkflowSuggestion(s)">采纳合并</button>
              <button class="mini" :disabled="!!workflowBusy" @click="dismissWorkflowSuggestion(s)">忽略</button>
            </div>
          </div>
        </div>

        <!-- 自动发现该存成技能的事（优化清单第 6 条·2026-09-21）：你反复在做、却还没有技能的一类事 → 模型起草，采纳即建成技能、忽略即不再提 -->
        <div v-if="!showForm" class="wf-suggest discover" data-testid="skill-discover">
          <div class="wf-item discover-head">
            <div class="wf-text">
              
              <span>
                从近期重复任务中发现技能
                <template v-if="discoverRanAt">（上次检查 {{ new Date(discoverRanAt).toLocaleString() }}）</template>
              </span>
            </div>
            <div class="wf-acts">
              <button class="mini" :disabled="discoverBusy || busy" data-testid="skill-discover-run" @click="runDiscoverNow">{{ discoverBusy ? '查找中…' : '查找建议' }}</button>
            </div>
          </div>
          <p v-if="discoverNote" class="discover-note" data-testid="skill-discover-note">{{ discoverNote }}</p>
          <div v-for="s in discoverList" :key="s.key" class="wf-item discover-item" data-testid="skill-discover-item">
            <div class="wf-text">
              <span class="wf-ic">💡</span>
              <span>
                你在 <b>{{ s.convs }}</b> 个对话里做过 <b>{{ s.count }}</b> 次这类事：
                <span class="discover-samples">{{ s.samples.slice(0, 2).map((t) => '「' + t + '」').join('、') }}</span>
                <span v-if="s.note" class="discover-warn">（{{ s.note }}）</span>
              </span>
            </div>
            <div class="discover-draft">
              <input v-model="discoverEdit(s).name" class="discover-in" type="text" maxlength="40" placeholder="技能名（≤12 字）" :disabled="discoverBusy" />
              <input v-model="discoverEdit(s).triggers" class="discover-in" type="text" placeholder="触发词，逗号分隔" :disabled="discoverBusy" />
              <textarea v-model="discoverEdit(s).prompt" class="discover-ta" rows="3" placeholder="做这类事的固定做法（要什么输入、按什么步骤、产出成什么样）" :disabled="discoverBusy"></textarea>
            </div>
            <div class="wf-acts">
              <button class="mini ok" :disabled="discoverBusy" @click="adoptDiscoverSuggestion(s)">采纳·建成技能</button>
              <button class="mini" :disabled="discoverBusy" @click="dismissDiscoverSuggestion(s)">忽略</button>
            </div>
          </div>
        </div>

        <div v-if="!skills.length && !showForm && !query.trim()" class="empty rich">
          <p class="rt">还没有技能</p>
          <p class="rs">可以新建技能，或从岗位推荐中添加。</p>
        </div>

        <div v-for="g in groups" :key="g.category" class="group">
          <div class="group-h">{{ g.category }}</div>
          <ul class="list">
            <li v-for="s in g.items" :key="s.id" class="item" :class="{ off: !s.enabled, picked: selectMode && selected.has(s.id) }">
              <div class="ihead" :class="{ 'ihead-pick': selectMode }" @click="selectMode ? toggleSel(s.id) : null">
                <input v-if="selectMode" type="checkbox" class="sel-cb" :checked="selected.has(s.id)" @click.stop="toggleSel(s.id)" />
                <span v-if="s.pinned" class="pin-ic" title="已置顶">📌</span>
                <span class="iname">{{ s.name }}</span>
                <span v-if="!s.enabled" class="badge off">已停用</span>
                <span v-if="isMuted(s.id)" class="badge muted" title="已被否决：不再自动推荐、不自动注入对话（仍可在快捷菜单手动点选）">不自动推荐</span>
                <span v-if="s.legacy" class="badge legacy" title="已回退到「旧版纯指令行为」：只用这段指令本身，随身的知识/模板/能力暂不注入（都还在、没丢，可一键恢复）。出问题时的安全回退。">已回退旧版</span>
                <span v-if="s.useCount" class="use-badge" :title="`已使用 ${s.useCount} 次`">⚡{{ s.useCount }}</span>
              </div>
              <div v-if="s.description" class="idesc">{{ s.description }}</div>
              <div v-if="s.triggers" class="itrig" title="自动触发的触发词：你这么说就会优先想到这个技能">
                <span class="itrig-lbl">触发词</span>
                <span v-for="t in triggerChips(s.triggers)" :key="t" class="itrig-chip">{{ t }}</span>
              </div>
              <div v-if="s.examples" class="itrig" title="示例问法：你这么问就会优先想到这个技能（描述即触发）">
                <span class="itrig-lbl">示例问法</span>
                <span v-for="t in triggerChips(s.examples)" :key="'ex-' + t" class="itrig-chip">{{ t }}</span>
              </div>
              <div v-if="s.knowledge" class="itrig" title="技能专属知识库：这个技能专属的参考知识，平时不进对话；只有用到（自动想到或点选）这个技能时才触发它，且一旦触发就整本百分百全量喂给 AI（专属·全量·必达）。只有这个技能会用到它。">
                <span class="itrig-lbl">技能专属知识库</span>
                <span class="itrig-chip kb">{{ s.knowledge.length.toLocaleString() }} 字 · 调用即全量</span>
              </div>
              <div v-if="s.templates" class="itrig" title="产出模板：这个技能随身带的产出套版/范例，平时不进对话，被自动想到时才整段套给 AI 照着填（渐进式披露·按需套用）">
                <span class="itrig-lbl">产出模板</span>
                <span class="itrig-chip tpl">{{ s.templates.length.toLocaleString() }} 字 · 按需套用</span>
              </div>
              <div v-if="s.capabilities && s.capabilities.length" class="itrig" title="可调用系统能力：这个技能被自动想到或点选时，会提示 AI 真去调用这些系统能力、产出可直接用的成品（不新增任何权限，危险操作仍各自确认）">
                <span class="itrig-lbl">系统能力</span>
                <span v-for="t in s.capabilities" :key="'cap-' + t" class="itrig-chip cap">{{ capLabelOf(t) }}</span>
              </div>
              <div v-if="s.steps && s.steps.length" class="itrig" title="多步编排：这个技能被自动想到或点选时，会提示 AI 按这些步骤顺序逐步完成（某步暂时完不成也照常继续后续步骤、不中断整条流程）。并行子代理为后续里程碑。">
                <span class="itrig-lbl">多步编排</span>
                <span class="itrig-chip step">{{ s.steps.length }} 步 · 顺序执行</span>
              </div>
              <div v-if="s.knowledgeSources && s.knowledgeSources.length" class="itrig" title="订阅知识源：这个技能的知识库会随所订阅的知识库条目自动刷新（带来源标注、可追溯、可回滚）。条目更新时自动同步，也可点「同步知识」手动刷新。">
                <span class="itrig-lbl">订阅知识源</span>
                <span v-for="id in s.knowledgeSources" :key="'ks-' + id" class="itrig-chip ks">{{ ksTitleOf(id) }}</span>
              </div>
              <!-- 带东西（2026-09-21）：关联流程 / 附带文件小标签（被想到时 AI 会跑流程 / 读文件） -->
              <div v-if="(s.flows && s.flows.length) || (s.assets && s.assets.length)" class="itrig" title="这个技能带着的东西：关联流程（AI 需要执行时会用 rpa_run_flow 跑）/ 附带文件（AI 需要时会 read_file 读）">
                <span class="itrig-lbl">带东西</span>
                <span v-for="f in s.flows || []" :key="'fl-' + f.id" class="itrig-chip ks">⚙ {{ f.name }}</span>
                <span v-for="a in s.assets || []" :key="'as-' + a.name" class="itrig-chip ks">📎 {{ a.name }}</span>
              </div>
              <div class="iprompt">{{ s.prompt }}</div>
              <div v-if="!selectMode" class="iops">
                <button class="mini ok" :disabled="busy || !s.enabled" :title="s.enabled ? '选用这个技能（发送时连同你的内容一起发给 AI、不会塞进输入框）' : '已停用'" @click="use(s)">使用</button>
                <button class="mini" :class="{ pinned: s.pinned }" :disabled="busy" :title="s.pinned ? '取消置顶' : '置顶到最前'" @click="togglePin(s)">{{ s.pinned ? '取消置顶' : '置顶' }}</button>
                <button class="mini" @click="openEdit(s)">编辑</button>
                <button class="mini" :aria-expanded="moreSkill === s.id" @click="moreSkill = moreSkill === s.id ? null : s.id; confirmDel = null">{{ moreSkill === s.id ? '收起' : '更多' }}</button>
                <div v-if="moreSkill === s.id" class="skill-actions">
                <!-- 技能清单入口（FR1 §三 manifest + FR11 形态识别）：一眼看懂这个技能的身份/触发/六层能力类型/资源/版本，及它是第一代还是第二代。 -->
                <button class="mini" :disabled="busy" title="看这个技能的「清单」：一眼看懂它的身份、何时自动出手、会哪些本事（六层能力）、带了多少知识/模板、第几版，以及它是第一代纯指令还是第二代能力包" @click="openManifest(s)">清单</button>
                <!-- 技能复盘入口（FR5 §八「失败/纠正/低分→复盘→改进」）：给这个技能做一次「健康体检」——表现如何、有没有该改的地方、往哪改更好。 -->
                <button class="mini" :disabled="busy" title="给这个技能做一次「健康体检」：最近自动命中得准不准、触发词够不够、是不是该升级成能力包，并给出该往哪改的建议" @click="openReview(s)">复盘</button>
                <!-- 版本时间线入口（FR5 §8.7/§8.8/§8.9）：看这个技能的「当前使用中＋历史版」，可预览/对比/回滚旧版。 -->
                <button class="mini" :disabled="busy" title="查看这个技能的版本时间线（含「当前使用中」那一版；历史版可预览 / 对比 / 回滚）" @click="tab = 'packages'; openVersions(s)">版本</button>
                <!-- FR7 手动同步：用所订阅的知识库条目最新内容刷新这个技能的知识层（旧版自动留备份、可回滚） -->
                <button v-if="s.knowledgeSources && s.knowledgeSources.length" class="mini" :disabled="busy || ksSyncing === s.id" title="用所订阅的知识库条目最新内容刷新这个技能的知识层（带来源标注、旧版自动留备份、可回滚）" @click="syncSkillKnowledge(s)">{{ ksSyncing === s.id ? '同步中…' : '同步知识' }}</button>
                <button class="mini" :disabled="busy" title="把这个技能复制一份给你自己的另一个角色（独立副本）" @click="openCopy(s)">复制到角色</button>
                <!-- FR11 一键回退到「旧版纯指令行为」/ 恢复新版能力：只对第二代（配了知识/模板/能力/订阅的）技能给这个安全阀；纯第一代技能本就只有入口层、无可回退故不显示。 -->
                <button v-if="isV2Skill(s)" class="mini" :class="{ on: s.legacy }" :disabled="busy" :title="s.legacy ? '恢复新版能力：让它重新带上随身的知识/模板/能力（被召回或点选时按需注入）' : '回退到旧版纯指令行为：只用这段指令本身，随身的知识/模板/能力暂不注入（都还在、没丢，确认新版有问题时的安全回退，可随时恢复）'" @click="toggleLegacy(s)">{{ s.legacy ? '恢复新版能力' : '回退旧版行为' }}</button>
                <button class="mini" :disabled="busy" @click="toggle(s)">{{ s.enabled ? '停用' : '启用' }}</button>
                <button v-if="isMuted(s.id)" class="mini" :disabled="busy" title="恢复：让这个技能重新参与自动推荐与自动注入" @click="toggleMuted(s)">恢复自动推荐</button>
                <template v-if="confirmDel === s.id">
                  <span class="cq">删除该技能？</span>
                  <button class="mini danger" :disabled="busy" @click="del(s.id)">确认</button>
                  <button class="mini" @click="confirmDel = null">取消</button>
                </template>
                <button v-else class="mini danger" @click="confirmDel = s.id">删除</button>
                </div>
              </div>
              <div v-if="ksSyncMsg[s.id]" class="ks-sync-msg">{{ ksSyncMsg[s.id] }}</div>
            </li>
          </ul>
        </div>

        </div>
        <!-- ===== 分页④「岗位推荐技能（未添加）」：按岗位组织架构、可一键装齐 ===== -->
        <div v-show="tab === 'recommend'">
        <!-- 推荐技能·按岗位组织架构（对应 16 个推荐人设角色）：新人可「一键装齐本岗位整套」或逐个添加（FR8 企业技能市场·已添加的自动不再出现） -->
        <!-- 管理员工具条：仅管理员可见可操作（普通用户看不到这些按钮、只能查看与添加）。用户 2026-06-30「仅管理员可改岗位推荐技能，普通用户无法修改」。后端 /recommend-catalog 写接口也是 adminOnly 兜底。 -->
        <div v-if="isAdmin" class="rec-admin-bar">
          <span class="rec-admin-note">岗位推荐技能 · 你是管理员，可新增 / 编辑 / 隐藏（改动对全公司生效）。普通用户只能查看与添加。</span>
          <button class="mini ok" @click="openRecNew">＋ 新增推荐技能</button>
        </div>
        <div v-if="available.length" class="suggest">
          <div class="suggest-h">
            <span class="suggest-h-title">
              推荐技能 · 按岗位一键装齐
              <span class="suggest-count">{{ available.length }} 个 · {{ availableGroups.length }} 个部门</span>
            </span>
            <button class="mini ok" :disabled="!!installing" @click="installAll">
              {{ installing === '__all__' ? '装齐中…' : `一键装齐全部（${available.length}）` }}
            </button>
          </div>
          <div v-for="g in availableGroups" :key="g.category" class="suggest-group">
            <div class="suggest-cat-h">
              {{ g.category }}<span class="suggest-cat-n">{{ g.items.length }}</span>
              <button class="mini ok suggest-install-dept" :disabled="!!installing" @click="installDept(g)">
                {{ installing === g.category ? '装齐中…' : `一键装齐本岗位（${g.items.length}）` }}
              </button>
            </div>
            <div class="suggest-grid">
              <div v-for="t in g.items" :key="t.name" class="sug">
                <div class="sug-col">
                  <span class="sug-name">{{ t.name }}<span v-if="t.__custom" class="sug-custom-tag">自定义</span></span>
                  <span class="sug-desc">{{ t.description }}</span>
                </div>
                <div class="sug-acts">
                  <button class="mini ok" :disabled="busy" @click="addSuggestion(t)">添加</button>
                  <!-- 管理员可改：自定义条目可「编辑/删除」，内置项可「编辑（复制成自定义改、原内置自动隐藏）/隐藏」。普通用户看不到这些。 -->
                  <template v-if="isAdmin">
                    <button class="mini" :disabled="busy" @click="openRecEdit(t)" :title="t.__custom ? '编辑这条自定义推荐技能' : '在内置推荐基础上修改：保存为你的版本（原内置自动隐藏、可恢复）'">编辑</button>
                    <button v-if="t.__custom" class="mini danger" :disabled="busy" @click="deleteCustom(t)" title="删除这条自定义推荐技能（不影响已安装它的同事）">删除</button>
                    <button v-else class="mini" :disabled="busy" @click="hideBuiltin(t)" title="从岗位推荐目录里隐藏这条内置项（可在下方「已隐藏」处恢复）">隐藏</button>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </div>
        <!-- 岗位推荐都装齐时的空态（别让「岗位推荐」分页空白一片）-->
        <div v-if="!available.length" class="empty rich">
          <p class="rt">已添加全部推荐技能</p>
          <p class="rs">还可以新建技能，或导入同事分享的技能包。</p>
        </div>
        <!-- 管理员·已隐藏的内置推荐：可一键恢复（仅管理员可见；普通用户在目录里直接看不到被隐藏项）。 -->
        <div v-if="isAdmin && recommendHidden.length" class="rec-hidden">
          <div class="rec-hidden-h">已隐藏的内置推荐（{{ recommendHidden.length }}）</div>
          <div class="rec-hidden-note">这些内置推荐技能被你隐藏了，普通用户在岗位推荐里看不到它们。点「恢复」让它重新回到目录。</div>
          <div class="rec-hidden-list">
            <span v-for="name in recommendHidden" :key="name" class="rec-hidden-chip">
              {{ name }}
              <button class="rec-hidden-restore" @click="restoreHidden(name)">恢复</button>
            </span>
          </div>
        </div>
        </div>
      </template>
    </div>

    <!-- 新建/编辑技能·单独弹出页（用户 2026-06-29：改成和「下发给同事」一样的弹出页形式、单独一个页面跳出来；
         只放和技能编辑相关的内容；字段顺序＝名称/分类→一句话说明→指令内容→可调用系统能力→订阅知识源→多步编排→其他）。
         用 .sub-overlay/.sub-card wide（与下发对话框同款），居中浮现、无论列表滚到哪儿都整窗可见——
         这本身就根治了过去「内联表单在列表上方、滚到下部点编辑像没反应」的老毛病（不再需要 scrollIntoView）。
         刻意不挂 @click.self 关闭：编辑页里可能已敲进很长的指令／十万字级技能专属知识库，误点背景丢内容代价太大，只用 ✕ / 取消 关。
         按 Esc 也不关，更不能连整个技能面板一起关掉：v-focus-layer 接住这一下，什么都不做。 -->
    <SkillEditForm v-focus-layer="() => {}" role="dialog" aria-modal="true" aria-label="编辑技能" />

    <!-- 岗位推荐技能·编辑/新增已与「在用技能」共用上面那个 showForm 弹出页（recMode=true），不再单独维护一个弹层（用户 2026-06-30「要和在用技能一样」）。 -->

    <!-- 导入冲突处理（FR9 §11.4）：这个技能包里有与现有技能同名但内容不同的，让用户逐条/整批选 覆盖/跳过/都留 -->
    <SkillConflictOverlay />

    <!-- 一键复制技能给其他角色（FR10 §12.2）：选目标角色 + 同名冲突处理，生成独立副本 -->
    <SkillCopyOverlay />

    <!-- 管理员·跨用户批量下发 / 技能档案克隆（FR10 §12.3，仅管理员）-->
    <SkillAdminOverlay />

    <!-- 技能清单 / manifest（FR1 §三「每个技能带一份清单」+ FR11 形态识别）：一眼看懂身份/触发/六层能力类型/资源/版本，及第一代 vs 第二代形态。只读派生、不改数据。 -->
    <SkillManifestOverlay />

    <!-- 技能复盘 / review（FR5 §八「失败/纠正/低分→复盘→改进」）：健康结论 + 真实统计 + 逐条诊断 + 改进方向。只读派生、不改数据；自动改写为后续里程碑。 -->
    <SkillReviewOverlay />
  </div>
</template>

<style scoped>
.overlay {
  position: fixed; inset: 0; z-index: 55; display: flex; align-items: center; justify-content: center;
  padding: 20px; background: var(--overlay-bg);
}
.panel { width: min(694px, 100%); }
.skill-tab-n { padding: 0 7px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.6; }
/* 选中那块在深色下是亮灰，数字用正文色才看得清。 */
.skill-tab.active .skill-tab-n { color: var(--fg); background: none; }
.skill-tools { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
.skill-tools .add { flex: none; margin: 0; white-space: nowrap; }
.skill-search-wrap { position: relative; flex: 1; min-width: 0; }
.skill-search-wrap svg { position: absolute; top: 50%; left: 13px; transform: translateY(-50%); color: var(--fg-dim); pointer-events: none; }
/* 搜索框用胶囊。选择器写长一点，才盖得过弹窗里输入框的公共样式。 */
.panel .skill-tools .skill-search-wrap input.skill-search {
  width: 100%; padding: 6px 38px 6px 37px; border-color: transparent; border-radius: var(--button-radius); background-color: var(--chip-bg);
}
.panel .skill-tools .skill-search-wrap input.skill-search:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background-color: var(--input-bg); }
.skill-search-clear {
  position: absolute; top: 50%; right: 5px; width: 26px; height: 26px; padding: 0; transform: translateY(-50%); border: 0; border-radius: 50%;
  color: var(--fg-dim); background: none; font-size: 16px; line-height: 1; cursor: pointer;
}
.skill-search-clear:hover { color: var(--fg); background: var(--chip-bg); }
.search-result { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; }
.empty.sm { padding: 12px 0; font-size: var(--font-caption); }
.usage-note { margin: 0 0 12px; color: var(--fg-dim); font-size: var(--font-caption); }
/* 面板很长，操作失败时用户可能已经滚到下面。这条红字粘在标题栏下面，滚到哪都看得见，也不挡左上角的关闭。 */
.err-sticky {
  position: sticky; top: 68px; z-index: 4; padding: 9px 14px; border-radius: var(--control-radius);
  background: color-mix(in srgb, var(--danger) 10%, var(--dialog-surface));
}
.mini:disabled { opacity: .5; cursor: default; }

/* 合并建议、从重复任务里发现的技能。 */
.wf-suggest { margin-bottom: 14px; overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); }
.wf-item { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 12px; padding: 11px 16px; }
.wf-item + .wf-item, .discover-note + .wf-item { border-top: 1px solid var(--line-soft); }
.wf-text { display: flex; flex: 1 1 240px; align-items: flex-start; gap: 7px; min-width: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.discover-head .wf-text { flex-basis: 140px; }
.wf-text b { color: var(--fg); font-weight: 600; }
.wf-ic { flex: none; }
.wf-acts { display: flex; flex: none; gap: 8px; margin-left: auto; }
.wf-acts .mini.ok { order: 1; }
.discover-note { margin: 0; padding: 0 16px 11px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.discover-samples { color: var(--fg); }
.discover-warn { color: var(--fg-dim); }
.discover-draft { display: flex; flex: 1 1 100%; flex-direction: column; gap: 8px; }
.discover-in, .discover-ta { width: 100%; }
.discover-ta { min-height: 72px; resize: vertical; }

.group, .suggest-group { margin-bottom: 18px; }
:is(.group, .suggest-group):last-child { margin-bottom: 0; }
.group-h, .suggest-cat-h { margin: 0 0 8px; color: var(--fg-dim); font-size: var(--font-caption); font-weight: 600; }
/* 底色只能淡淡一层，再深的话里面的蓝色小标签就看不清了。 */
.item.picked { background: color-mix(in srgb, var(--primary-fill) 6%, var(--tile-bg)); }
.sel-cb { flex: none; width: 17px; height: 17px; margin: 0; cursor: pointer; }
.ihead { display: flex; align-items: center; gap: 8px; margin-bottom: 5px; }
.ihead-pick { cursor: pointer; }
.pin-ic { font-size: 12px; line-height: 1; }
.iname { min-width: 0; color: var(--fg); font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.item.off .iname { color: var(--fg-dim); }
.badge, .use-badge, .itrig-chip {
  padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.6;
}
.badge, .use-badge { flex: none; white-space: nowrap; }
.badge.legacy { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.idesc { margin-bottom: 8px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.itrig { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin-bottom: 7px; }
.itrig-lbl { margin-right: 2px; color: var(--fg-dim); font-size: 12px; }
/* 颜色只用来区分种类：蓝是知识和步骤，绿是产出模板，金是系统能力。 */
.itrig-chip:is(.kb, .ks, .step) { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 10%, transparent); }
.itrig-chip.tpl { color: var(--text-green); background: color-mix(in srgb, var(--text-green) 10%, transparent); }
.itrig-chip.cap { color: var(--text-gold); background: color-mix(in srgb, var(--text-gold) 11%, transparent); }
.iprompt {
  display: -webkit-box; margin-bottom: 11px; overflow: hidden; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.7;
  word-break: break-word; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
}
.iops { display: flex; align-items: center; gap: 7px; }
.skill-actions { display: flex; flex: 1 0 100%; flex-wrap: wrap; align-items: center; gap: 7px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
.cq { color: var(--fg); font-size: var(--font-caption); }
/* 问过之后的那一下才真的删，用实心红。 */
.cq ~ .mini.danger { order: 1; color: #fff; background: var(--danger-fill); }
.cq ~ .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }
.ks-sync-msg { margin-top: 8px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }

/* 岗位推荐：一个部门一张卡片，一行一个技能。 */
.suggest-h { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 0 0 16px; color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.suggest-h-title { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; min-width: 0; }
.suggest-count { color: var(--fg-dim); font-size: var(--font-caption); font-weight: var(--ui-weight); }
.suggest-cat-h { display: flex; align-items: center; gap: 7px; }
.suggest-cat-n, .sug-custom-tag { flex: none; padding: 1px 8px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.6; }
.sug-custom-tag { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 10%, transparent); }
.suggest-install-dept { margin-left: auto; }
.suggest-grid { overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); }
.sug { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 16px; }
.sug + .sug { border-top: 1px solid var(--line-soft); }
.sug-col { display: flex; flex: 1 1 200px; flex-direction: column; gap: 2px; min-width: 0; }
.sug-name { display: flex; align-items: center; gap: 7px; color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.sug-desc { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.sug-acts { display: flex; flex: none; align-items: center; gap: 6px; margin-left: auto; }
/* 只有管理员看得到：改岗位目录、恢复藏起来的内置推荐。 */
.rec-admin-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin: 0 0 16px; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.rec-admin-note { flex: 1 1 240px; min-width: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.rec-hidden { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--line-soft); }
.rec-hidden-h { color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.rec-hidden-note { margin: 4px 0 10px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.rec-hidden-list { display: flex; flex-wrap: wrap; gap: 8px; }
.rec-hidden-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 3px 2px 13px; border-radius: 999px; color: var(--fg); background: var(--chip-bg); font-size: var(--font-caption); }
.rec-hidden-restore { min-height: 26px; padding: 2px 11px; border: 0; border-radius: var(--button-radius); color: var(--action-ink); background: none; font-size: var(--font-caption); font-weight: 600; cursor: pointer; }
.rec-hidden-restore:hover { color: color-mix(in srgb, var(--action-ink) 80%, var(--fg)); background: var(--chip-bg); }
@media (max-width: 700px) {
  .err-sticky { top: 62px; }
}
@media (max-width: 560px) {
  .skill-tools { gap: 6px; }
  .skill-tools .add { padding-inline: 12px; }
  .cq { flex: 1 0 100%; }
}
@media (max-height: 510px) {
  .err-sticky { top: 0; }
}
@media (hover: none) {
  .skill-search-clear, .rec-hidden-restore { min-height: 40px; }
  .skill-search-clear { right: 0; width: 40px; }
}
</style>
