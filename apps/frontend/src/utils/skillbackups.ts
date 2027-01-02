import { ui as uiText } from '../i18n/ui.js';
/**
 * 技能版本备份区控制器（2026-08-24 从 SkillsPanel.vue 等价拆出·状态下沉）：
 * 覆盖备份区（FR9 §11.4 覆盖可回滚）+ 版本时间线按技能过滤（FR5 §8.7·当前版＝活技能本体单一事实来源）+
 * 恢复/回滚/删除 + 版本改名（§8.7 label）+ 预览·逐字段对比（§8.8）+ 多选清理/收藏保护/一键清理（§8.9）+
 * 自动清理策略（§8.9 默认关）。原 SkillsPanel 1480-1829 行整族平移，函数体逐字未改；
 * 组件注入五个依赖（skills/error/busy/ioMsg/fmtBytes），拿回模板接线件。
 */
import { ref, computed, nextTick, type Ref } from 'vue';
import { formatFullTimeMin } from './datetime';
import {
  listSkillBackups,
  restoreSkillBackup,
  rollbackSkillBackup,
  removeSkillBackup,
  setSkillBackupStarred,
  removeSkillBackups,
  renameSkillBackup,
  previewSkillBackupCleanup,
  cleanupSkillBackups,
  getSkillRetentionPolicy,
  setSkillRetentionPolicy,
  compareSkillVersions,
  type Skill,
  type SkillBackup,
  type SkillBackupCleanupPreview,
  type SkillRetentionPolicy,
  type SkillVersionCompare,
  type SkillVersionField,
} from '../api/skills';

/** 控制器依赖（组件注入）：skills＝活技能清单（恢复/回滚后整体换）、error/busy/ioMsg＝面板共享状态条、fmtBytes＝面板字节格式化。 */
export interface SkillBackupsDeps {
  skills: Ref<Skill[]>;
  error: Ref<string>;
  busy: Ref<boolean>;
  ioMsg: Ref<string>;
  fmtBytes: (n: number) => string;
}

/** API 函数面（可注入替身做离线测试·缺省用真实现）。 */
export type SkillBackupsApi = {
  listSkillBackups: typeof listSkillBackups;
  restoreSkillBackup: typeof restoreSkillBackup;
  rollbackSkillBackup: typeof rollbackSkillBackup;
  removeSkillBackup: typeof removeSkillBackup;
  setSkillBackupStarred: typeof setSkillBackupStarred;
  removeSkillBackups: typeof removeSkillBackups;
  renameSkillBackup: typeof renameSkillBackup;
  previewSkillBackupCleanup: typeof previewSkillBackupCleanup;
  cleanupSkillBackups: typeof cleanupSkillBackups;
  getSkillRetentionPolicy: typeof getSkillRetentionPolicy;
  setSkillRetentionPolicy: typeof setSkillRetentionPolicy;
  compareSkillVersions: typeof compareSkillVersions;
};

/** 建一台版本备份区控制器（SkillsPanel 挂一台；模板照返回件接线；测试可注入假 API 面）。 */
export function useSkillBackups(deps: SkillBackupsDeps, api?: SkillBackupsApi) {
  const { skills, error, busy, ioMsg, fmtBytes } = deps;
  const A: SkillBackupsApi = {
    listSkillBackups, restoreSkillBackup, rollbackSkillBackup, removeSkillBackup, setSkillBackupStarred,
    removeSkillBackups, renameSkillBackup, previewSkillBackupCleanup, cleanupSkillBackups,
    getSkillRetentionPolicy, setSkillRetentionPolicy, compareSkillVersions,
    ...(api || {}),
  };
  // —— 覆盖备份区（FR9 §11.4「覆盖可回滚」）：被覆盖式导入替换掉的旧版技能存这里，可恢复成新技能 / 删除。
  const backups = ref<SkillBackup[]>([]);
  const showBackups = ref(false);
  const confirmRmBackup = ref<string | null>(null);
  const retention = ref<SkillRetentionPolicy>({ enabled: false, keepN: 20 }); // 自动清理策略（FR5 §8.9，默认关）
  const retentionBusy = ref(false);
  /**
   * 版本时间线·按技能过滤（FR5 §8.7 isCurrent）：从某个技能点「版本」进来时，只看这个技能的版本时间线，
   * 并把它「当前在用的那一版」钉在最上、标「当前使用中」。null＝跨技能总览（顶部「覆盖备份」那条 housekeeping 入口）。
   * 关键诚实点：isCurrent 不另存字段——「当前在用版」就是活技能本体（skills.value 里那条），备份区(backups)里的全是历史版、
   * 天然 isCurrent=false。单一事实来源，绝不出现两处「谁是当前」彼此打架（同一逻辑只留一处）。
   */
  const bkFilter = ref<string | null>(null);
  const backupsEl = ref<HTMLElement | null>(null); // 时间线容器，「点版本」后滚进视野
  async function loadBackups(): Promise<void> {
    try {
      const [b, p] = await Promise.all([A.listSkillBackups(), A.getSkillRetentionPolicy()]);
      backups.value = b.backups;
      retention.value = p.policy;
    } catch {
      /* 备份区拉取失败不打断主流程 */
    }
  }
  async function toggleBackups(): Promise<void> {
    showBackups.value = !showBackups.value;
    if (showBackups.value) {
      bkFilter.value = null; // 从顶部「覆盖备份」进＝跨技能总览（housekeeping）
      await loadBackups();
    }
  }
  /**
   * 当前过滤下要展示的「历史版本」：选了某技能就只看它的；没选＝全部（跨技能总览）。
   * 「当前使用中」那一版是活技能本体、不在 backups 里，所以这里永远只含历史版（绝不含当前版）——
   * 删除/全选/清理都只作用于这里，当前版天然删不到（§8.9 当前版保护）。
   */
  const visibleBackups = computed(() =>
    bkFilter.value ? backups.value.filter((b) => b.skillId === bkFilter.value) : backups.value,
  );
  /** 过滤到某技能时，它「当前在用」的那一版（活技能本体）；技能已删→null（只剩历史版，可救回成新技能）。 */
  const currentAnchor = computed<Skill | null>(() =>
    bkFilter.value ? skills.value.find((s) => s.id === bkFilter.value) || null : null,
  );
  /** 过滤横幅用的技能名（技能已删时回落用最近一条历史版的名字）。 */
  const filteredSkillName = computed<string>(
    () => (bkFilter.value ? currentAnchor.value?.name || visibleBackups.value[0]?.name || uiText('该技能') : ''),
  );
  /** 这个技能一共有几个版本（含「当前使用中」那一版）：当前版还在＝历史版数+1；技能已删＝只剩历史版。 */
  const filteredVersionCount = computed<number>(() => visibleBackups.value.length + (currentAnchor.value ? 1 : 0));
  /** 从某个技能点「版本」：只看它的版本时间线（含「当前使用中」），并滚进视野。 */
  async function openVersions(s: Skill): Promise<void> {
    bkFilter.value = s.id;
    showBackups.value = true;
    await loadBackups();
    await nextTick();
    backupsEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  /** 退出按技能过滤，回到跨技能总览。 */
  function clearBkFilter(): void {
    bkFilter.value = null;
  }
  async function doRestore(b: SkillBackup): Promise<void> {
    busy.value = true;
    error.value = '';
    try {
      skills.value = (await A.restoreSkillBackup(b.id)).skills;
      ioMsg.value = uiText('已把「{0}」的旧版恢复成一个新技能', [b.name]);
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  /**
   * 回到这个版本（FR5 §8.8「一键回滚·可逆·不丢」）：把这个旧版就地设回当前生效。后端回滚前会先把"当前版"存进时间线，
   * 故当前版不丢、可再回滚；这里同步刷新技能列表与备份时间线（会多出一条"回滚前的版本"）。
   * 目标技能已删时后端退化为"恢复成新技能"（recoveredAsNew=true），话术如实区分。
   */
  async function doRollback(b: SkillBackup): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    try {
      const r = await A.rollbackSkillBackup(b.id);
      skills.value = r.skills;
      backups.value = r.backups;
      ioMsg.value = r.recoveredAsNew
        ? uiText('原技能已不在，已把「{0}」这个版本恢复成一个新技能', [b.name])
        : uiText('已回到「{0}」这个版本（原当前版已存入时间线，可再回滚）', [b.label || b.name]);
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  async function doRemoveBackup(id: string): Promise<void> {
    busy.value = true;
    try {
      backups.value = (await A.removeSkillBackup(id)).backups;
      confirmRmBackup.value = null;
      selectedBackups.value.delete(id);
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  /** 备份时间显示（本地时区，到分钟）。 */
  function fmtTime(ts: number): string {
    return formatFullTimeMin(ts); // 全量时间戳到分钟（统一走 utils/datetime·与数据面板同一逻辑只留一处）
  }
  /** 备份的「可读身份」（FR5 §8.7）：优先按 origin 展示人话，旧数据无 origin 时按 reason 兜底。
   *  入参用结构化类型（只需 origin/reason），故备份(SkillBackup)与对比结果版本(SkillVersionSide)都能复用同一处口径。 */
  function originLabel(b: { origin?: SkillBackup['origin']; reason?: string }): string {
    switch (b.origin) {
      case 'manual-edit':
        return uiText('手动编辑前的版本');
      case 'import-overwrite':
        return uiText('导入覆盖前的版本');
      case 'role-copy':
        return uiText('复制覆盖前的版本');
      case 'admin-dispatch':
        return uiText('管理员下发覆盖前的版本');
      case 'rollback':
        return uiText('回滚前的版本');
      case 'knowledge-sync':
        return uiText('知识库同步刷新前的版本');
      case 'evolve':
        // FR5 自我进化·确认闸：你点「确认应用」自我进化（删过宽/脏触发词）之前的版本，随时可回滚。
        return uiText('自我进化优化前的版本');
      case 'chat-update':
        // AI 经对话再存同名技能时更新了这一份（不再多存一份）——这是更新之前的样子，随时可回滚。
        return uiText('经对话更新前的版本');
      default:
        // 旧数据：reason 可能是机器串 'overwrite-import'，或已是人话；都给出可读兜底。
        return b.reason === 'overwrite-import' || !b.reason ? uiText('导入覆盖前的版本') : b.reason;
    }
  }

  /** 「一句话改动」是否有信息量：排除「内容未变（仅调整启用/置顶）」这个占位串（仅切启用/置顶、内容没动时的占位）。 */
  function meaningfulSummary(s?: string): boolean {
    return !!s && s !== '内容未变（仅调整启用/置顶）';
  }
  /**
   * 版本的「一眼能认名」（FR5 §8.7「系统按来源自动生成」）：同一技能的多个历史版若只显技能名会长得一模一样、分不清谁是谁；
   * 故按「① 用户自己改的名 > ② 来源 + 这一版改了什么(一句话改动) > ③ 技能名」自动生成可区分的名字。
   * 兼容备份(SkillBackup)与对比结果版本(SkillVersionSide)——两者都带 origin/reason/changeSummary。纯函数、可门禁。
   */
  function versionName(v: { label?: string; name: string; origin?: SkillBackup['origin']; reason?: string; changeSummary?: string }): string {
    const custom = (v.label || '').trim();
    if (custom) return custom; // 用户起过名 → 用户的名最权威
    if (v.origin || v.reason) return originLabel(v) + (meaningfulSummary(v.changeSummary) ? ' · ' + v.changeSummary : '');
    return v.name; // 极旧数据无来源信息 → 退回技能名
  }

  // —— 版本改名（FR5 §8.7 label「用户可改名」）：给某版起个好认的名字（如「稳定版」「改对表格那版」）；空串＝清除、回落显示技能名/来源。——
  const renamingBackup = ref<string | null>(null); // 正在改名的备份 id（null=没有在改名）
  const renameDraft = ref('');
  function startRename(b: SkillBackup): void {
    renamingBackup.value = b.id;
    renameDraft.value = b.label || '';
  }
  function cancelRename(): void {
    renamingBackup.value = null;
    renameDraft.value = '';
  }
  async function saveRename(b: SkillBackup): Promise<void> {
    if (busy.value) return;
    busy.value = true;
    try {
      backups.value = (await A.renameSkillBackup(b.id, renameDraft.value.trim())).backups;
      renamingBackup.value = null;
      renameDraft.value = '';
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }

  // —— 预览 · 对比（FR5 §8.8）：选中任一旧版可看其完整内容、并与「当前版」逐字段对比，再决定要不要回滚；
  //    纯前端读取已加载数据，不切当前版、不发请求、不留痕（只有「恢复」才动数据）。——
  const previewId = ref<string | null>(null); // 正在展开预览/对比的备份 id（null=都收起）
  // —— 版本对比（FR5 §8.8）：服务端逐字段对比（名称/分类/说明/触发词/示例问法/指令/知识层/模板资源层/能力层/编排层 共 10 项，含 R36 编排步骤）。
  // 字段口径与时间线「一句话改动」(后端 summarizeChange) 同源同一处——绝不在前端再硬编码一份字段表（那正是 R36「加了编排层、前端对比漏掉」回归的根因）。
  const compareTarget = ref<string>(''); // 当前预览要对比的「对比对象」ref：'current:<skillId>'（当前版）或 另一条历史版备份 id
  const compareResult = ref<SkillVersionCompare | null>(null); // 服务端对比结果（仅当前展开的那条）
  const compareLoading = ref(false);
  const compareError = ref('');
  const showSameFields = ref(false); // 默认只摊开「有变化」的字段；打开后连「未变」的也展开看
  /** 找这条备份对应的「当前在用」技能（同 skillId）；可能已被删除→undefined。 */
  function currentSkillFor(b: SkillBackup): Skill | undefined {
    return skills.value.find((s) => s.id === b.skillId);
  }
  /** 同一技能的其它历史版（排除自己，最近在前）——作为「换一个对比对象」的可选项（FR5 §8.8 任意两版对照 / Q5 区分哪个版本是哪个）。 */
  function otherVersionsFor(b: SkillBackup): SkillBackup[] {
    return backups.value.filter((x) => x.skillId === b.skillId && x.id !== b.id);
  }
  /** 一条「对比对象」的人话名（当前版 / 某历史版的可读身份）。 */
  function targetLabel(b: SkillBackup, ref0: string): string {
    if (ref0.startsWith('current:')) return uiText('当前使用中的版本');
    const o = otherVersionsFor(b).find((x) => x.id === ref0);
    if (!o) return uiText('（已删除）');
    return `${versionName(o)}（${fmtTime(o.backedUpAt)}）`;
  }
  /** 拉取服务端对比（A＝这个版本 b、B＝compareTarget）。B 解析不到（技能已删且无其它版）时给出友好说明、不发请求。 */
  async function loadCompare(b: SkillBackup): Promise<void> {
    compareError.value = '';
    compareResult.value = null;
    if (!compareTarget.value) {
      compareError.value = uiText('这个技能当前已删除，且没有其它历史版本可对比。可点「恢复成新技能」把它救回。');
      return;
    }
    compareLoading.value = true;
    try {
      compareResult.value = await A.compareSkillVersions(b.id, compareTarget.value);
    } catch (e) {
      compareError.value = (e as Error).message;
    }
    compareLoading.value = false;
  }
  /** 展开 / 收起一条备份的「预览·对比」。展开时默认对比对象＝当前版（技能已删则退化为最近的另一历史版）。 */
  function togglePreview(b: SkillBackup): void {
    if (previewId.value === b.id) {
      previewId.value = null;
      compareResult.value = null;
      compareError.value = '';
      compareTarget.value = '';
      return;
    }
    previewId.value = b.id;
    showSameFields.value = false;
    compareTarget.value = currentSkillFor(b) ? `current:${b.skillId}` : (otherVersionsFor(b)[0]?.id || '');
    void loadCompare(b);
  }
  /** 用户在「对比对象」下拉里换了一版 → 重新拉对比。 */
  function onChangeCompareTarget(b: SkillBackup): void {
    void loadCompare(b);
  }
  /** 按「是否展开未变字段」过滤要显示的对比行（默认只看有变化的）。 */
  function shownFields(): SkillVersionField[] {
    const fs = compareResult.value?.fields || [];
    return showSameFields.value ? fs : fs.filter((f) => f.changed);
  }

  // —— 备份区·版本清理与收藏（FR5 §8.9）：多选/全选删除、收藏保护、一键清理（只保留最近 N ＋ 收藏）——
  const selectedBackups = ref<Set<string>>(new Set()); // 勾选待删的备份 id 集合
  const confirmRmSelected = ref(false); // 二次确认「删除所选」（真删不可恢复）
  const cleanupKeepN = ref(10); // 一键清理：保留最近 N 版（非收藏）
  const cleanupPreview = ref<SkillBackupCleanupPreview | null>(null); // 清理预览（dry-run 回执），非空＝确认对话打开
  const cleaning = ref(false); // 清理执行中

  /** 勾选/取消勾选一条备份（多选）。Set 原地改后要换引用才能触发 Vue 响应。 */
  function toggleSelectBackup(id: string): void {
    const s = new Set(selectedBackups.value);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    selectedBackups.value = s;
  }
  const allBackupsSelected = computed(
    () => visibleBackups.value.length > 0 && visibleBackups.value.every((b) => selectedBackups.value.has(b.id)),
  );
  /**
   * 全选 / 反选（全选状态再点＝清空）：只作用于「当前可见的历史版」（按技能过滤时即该技能的历史版）。
   * 「当前使用中」那一版是活技能本体、不在 visibleBackups 里，故全选天然排除它（§8.9「自动排除当前在用版」）。
   */
  function toggleSelectAllBackups(): void {
    selectedBackups.value = allBackupsSelected.value ? new Set() : new Set(visibleBackups.value.map((b) => b.id));
  }
  /** 收藏 / 取消收藏一条备份（标为基准版，默认不参与一键清理）。 */
  async function doStarBackup(b: SkillBackup): Promise<void> {
    busy.value = true;
    try {
      backups.value = (await A.setSkillBackupStarred(b.id, !b.starred)).backups;
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  /** 删除所选（多选/全选）：真删不进回收站，需二次确认。 */
  async function doRemoveSelected(): Promise<void> {
    const ids = [...selectedBackups.value];
    if (!ids.length) return;
    busy.value = true;
    error.value = '';
    try {
      const r = await A.removeSkillBackups(ids);
      backups.value = r.backups;
      selectedBackups.value = new Set();
      confirmRmSelected.value = false;
      ioMsg.value = uiText('已删除 {0} 条旧版备份（已释放空间，不可恢复）', [r.removed]);
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  }
  /** 打开一键清理：先 dry-run 预览将删清单，让用户过目再确认。 */
  async function openCleanup(): Promise<void> {
    error.value = '';
    ioMsg.value = '';
    cleaning.value = true;
    try {
      cleanupPreview.value = await A.previewSkillBackupCleanup(Math.max(0, Math.floor(cleanupKeepN.value || 0)));
    } catch (e) {
      error.value = (e as Error).message || uiText('预览失败');
    }
    cleaning.value = false;
  }
  function cancelCleanup(): void {
    cleanupPreview.value = null;
  }
  /** 确认一键清理：保留"最近 N 版非收藏 ＋ 全部收藏"，其余真删、释放空间。 */
  async function confirmCleanup(): Promise<void> {
    cleaning.value = true;
    error.value = '';
    try {
      const r = await A.cleanupSkillBackups(Math.max(0, Math.floor(cleanupKeepN.value || 0)));
      backups.value = r.backups;
      selectedBackups.value = new Set();
      cleanupPreview.value = null;
      ioMsg.value = r.removed
        ? uiText('一键清理完成：删除 {0} 条旧版、释放约 {1}', [r.removed, fmtBytes(r.freedApprox)])
        : uiText('没有可清理的旧版（都在保留范围内或已收藏）');
    } catch (e) {
      error.value = (e as Error).message || uiText('清理失败');
    }
    cleaning.value = false;
  }

  // —— 自动清理策略（FR5 §8.9「可选自动清理，默认关」）：开启后超过 N 版自动删最老的非收藏旧版 ——
  /** 提交策略变更（开关/改 keepN）：开启或收紧时后端会立即对现存备份执行一次，回执报本次自动删了几条。 */
  async function applyRetention(patch: { enabled?: boolean; keepN?: number }): Promise<void> {
    retentionBusy.value = true;
    error.value = '';
    try {
      const r = await A.setSkillRetentionPolicy(patch);
      retention.value = r.policy;
      backups.value = r.backups;
      if (r.removed > 0) ioMsg.value = uiText('自动清理已生效：删除 {0} 条最老旧版、释放约 {1}（收藏的已保留）', [r.removed, fmtBytes(r.freed)]);
      else if (patch.enabled === true) ioMsg.value = uiText('已开启自动清理：超过 {0} 版自动删最老的（收藏不动）', [r.policy.keepN]);
      else if (patch.enabled === false) ioMsg.value = uiText('已关闭自动清理');
    } catch (e) {
      error.value = (e as Error).message || uiText('设置失败');
      // 失败回滚开关显示，避免界面与后端不一致
      try { retention.value = (await A.getSkillRetentionPolicy()).policy; } catch { /* 忽略 */ }
    }
    retentionBusy.value = false;
  }
  /** 开关切换：直接把目标状态发给后端（连同当前 keepN）。 */
  function toggleRetention(e: Event): void {
    const enabled = (e.target as HTMLInputElement).checked;
    void applyRetention({ enabled, keepN: retention.value.keepN });
  }
  /** 改 keepN 后点「应用」才提交（避免每敲一下就打一次后端）。 */
  function applyRetentionKeepN(): void {
    void applyRetention({ enabled: retention.value.enabled, keepN: Math.max(0, Math.floor(retention.value.keepN || 0)) });
  }

  return {
    backups,
    showBackups,
    confirmRmBackup,
    retention,
    retentionBusy,
    bkFilter,
    backupsEl,
    loadBackups,
    toggleBackups,
    visibleBackups,
    currentAnchor,
    filteredSkillName,
    filteredVersionCount,
    openVersions,
    clearBkFilter,
    doRestore,
    doRollback,
    doRemoveBackup,
    fmtTime,
    originLabel,
    versionName,
    renamingBackup,
    renameDraft,
    startRename,
    cancelRename,
    saveRename,
    previewId,
    compareTarget,
    compareResult,
    compareLoading,
    compareError,
    showSameFields,
    currentSkillFor,
    otherVersionsFor,
    targetLabel,
    togglePreview,
    onChangeCompareTarget,
    shownFields,
    selectedBackups,
    confirmRmSelected,
    cleanupKeepN,
    cleanupPreview,
    cleaning,
    toggleSelectBackup,
    allBackupsSelected,
    toggleSelectAllBackups,
    doStarBackup,
    doRemoveSelected,
    openCleanup,
    cancelCleanup,
    confirmCleanup,
    toggleRetention,
    applyRetentionKeepN,
  };
}
