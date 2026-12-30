import { ui as uiText } from '../i18n/ui.js';
/**
 * 技能包导出/选择导出/导入（含 §11.4 同名冲突裁决）组合式（2026-08-25 从 SkillsPanel.vue 状态下沉·第四族；
 * 前三族＝skillform/skillselfcheck/skillbackups）。整族状态机（导出中/选择模式/勾选集/待裁决包/逐条处置）原样下沉，
 * 组件只剩模板接线；函数体逐字未改。依赖（活技能清单/错误条/结果提示条/搜索过滤 matchQ/备份区刷新）注入，
 * API 面可整面替换以便离线测试（与 skillbackups 同款全类型 api 形参·绝不静默回落真网络）。
 */
import { ref, reactive, computed, type Ref } from 'vue';
import { downloadJsonFile } from './textfile';
import { toSkillPackItem, skillPackageOf } from './skillform';
import { exitSelectMode, toggleSelect } from './formbits';
import {
  exportSkills,
  exportSelectedSkills,
  importSkills,
  previewImportSkills,
  type Skill,
  type SkillsPackage,
  type SkillImportResult,
  type SkillImportPreview,
  type SkillImportResolution,
  type SkillConflictResolution,
} from '../api/skills';

/** 组件注入的共享 refs（与面板其余族共用同一状态条）。 */
export interface SkillImpExpRefs {
  skills: Ref<Skill[]>;
  error: Ref<string>;
  ioMsg: Ref<string>; // 导出/导入的结果提示（成功类绿色提示，区别于 error 红字）
}

/** 技能包导入导出 API 面（生产＝api/skills 真函数；测试整面替换）。 */
export interface SkillImpExpApi {
  exportAll(): Promise<SkillsPackage>;
  exportSelected(ids: string[]): Promise<SkillsPackage>;
  previewImport(pkg: unknown): Promise<SkillImportPreview>;
  runImport(pkg: unknown, resolution?: SkillImportResolution): Promise<SkillImportResult>;
  /** 覆盖发生时刷新备份区（skillbackups 控制器注入）。 */
  loadBackups(): Promise<void> | void;
}

const realApi: SkillImpExpApi = {
  exportAll: exportSkills,
  exportSelected: exportSelectedSkills,
  previewImport: previewImportSkills,
  runImport: importSkills,
  loadBackups: () => undefined, // 生产接线时组件必注真 loadBackups（本缺省只兜类型）
};

/** 建一台技能包导入导出控制器（模板照返回件接线）。 */
export function useSkillImpExp(refs: SkillImpExpRefs, matchQ: (s: Partial<Skill>) => boolean, api: SkillImpExpApi = realApi) {
  const { skills, error, ioMsg } = refs;

  const exporting = ref(false);
  const importingPkg = ref(false);

  /** 把一个技能包在浏览器里生成 JSON 文件并触发下载（全部导出 / 导出所选共用；下载本体已归一 utils/textfile）。 */
  function downloadPkg(pkg: SkillsPackage): void {
    downloadJsonFile(pkg, `技能包-${pkg.count}个-${new Date().toISOString().slice(0, 10)}.json`);
  }

  async function doExport() {
    if (!skills.value.length) return;
    exporting.value = true;
    error.value = '';
    ioMsg.value = '';
    try {
      const pkg = await api.exportAll();
      downloadPkg(pkg);
      ioMsg.value = uiText('已导出全部 {0} 个技能为技能包文件', [pkg.count]);
    } catch (e) {
      error.value = (e as Error).message || uiText('导出失败');
    }
    exporting.value = false;
  }

  // —— 选择性导出（FR9 §11.3：勾选某几个导出）——
  //   进入"选择导出"模式 → 列表每条出现勾选框（＋全选/反选）→ 导出前显示「将导出几个 · 约多大」→「导出所选」只打包勾中的。
  const selectMode = ref(false);
  const selected = reactive(new Set<string>()); // 勾选的技能 id（Vue 3 响应式 Set：has/add/delete/size 均可触发更新）
  /** 当前在列表里"看得见"的技能（受搜索过滤约束）——全选/反选只针对看得见的，所见即所选，不误选被搜索藏起来的。 */
  const visibleSkills = computed(() => skills.value.filter((s) => matchQ(s)));
  const selectedSkills = computed(() => skills.value.filter((s) => selected.has(s.id)));
  const selectedCount = computed(() => selectedSkills.value.length);
  /** 体量预估（FR9 §11.3"导出前显示体量"）：按导出包的真实形态本地拼一份 JSON，量其字节数——与后端导出的包同形，数值贴近真实文件大小。 */
  const selectedSize = computed(() => {
    const items = selectedSkills.value.map((s) => toSkillPackItem(s));
    return new Blob([JSON.stringify(skillPackageOf(items), null, 2)]).size;
  });
  function enterSelect(): void {
    selected.clear();
    selectMode.value = true;
    ioMsg.value = '';
    error.value = '';
  }
  function exitSelect(): void {
    exitSelectMode(selectMode, selected); // 退出选择模式收口 formbits（两面板同款归一）
  }
  function toggleSel(id: string): void {
    toggleSelect(selected, id); // 勾选切换收口 formbits
  }
  function selectAllVisible(): void {
    for (const s of visibleSkills.value) selected.add(s.id);
  }
  function invertVisible(): void {
    for (const s of visibleSkills.value) {
      if (selected.has(s.id)) selected.delete(s.id);
      else selected.add(s.id);
    }
  }
  async function doExportSelected(): Promise<void> {
    if (!selectedCount.value) return;
    exporting.value = true;
    error.value = '';
    ioMsg.value = '';
    try {
      const pkg = await api.exportSelected(selectedSkills.value.map((s) => s.id));
      downloadPkg(pkg);
      ioMsg.value = uiText('已导出所选 {0} 个技能为技能包文件', [pkg.count]);
      exitSelect();
    } catch (e) {
      error.value = (e as Error).message || uiText('导出失败');
    }
    exporting.value = false;
  }

  // —— 导入同名冲突策略（FR9 §11.4）——
  //   导入先做**预扫描 dry-run**：无同名冲突 → 直接导入；有同名但内容不同的冲突 → 弹「冲突处理」让用户逐条/整批选
  //   覆盖(旧版先备份可回滚) / 跳过 / 两者都留；内容完全相同的自动略过。覆盖的旧版进"覆盖备份区"，随时可恢复。
  const pendingImport = ref<{ pkg: unknown; preview: SkillImportPreview } | null>(null);
  const resolveDefault = ref<SkillConflictResolution>('skip'); // 整批默认：最稳＝先全跳过，用户再决定覆盖
  const perName = reactive<Record<string, SkillConflictResolution>>({}); // 每个冲突技能名 → 处置

  /** 冲突明细（去重按名）：给对话框显示「现有 N 字 → 新版 N 字」，让用户对比着裁决。 */
  const conflictDetails = computed(() => {
    const p = pendingImport.value?.preview;
    if (!p) return [] as { name: string; existingLen?: number; incomingLen?: number }[];
    const seen = new Set<string>();
    const out: { name: string; existingLen?: number; incomingLen?: number }[] = [];
    for (const it of p.items) {
      if (it.status !== 'conflict' || seen.has(it.name)) continue;
      seen.add(it.name);
      out.push({ name: it.name, existingLen: it.existingLen, incomingLen: it.incomingLen });
    }
    return out;
  });

  /** 把导入回执（含 §11.4 明细 result）翻译成一句中文提示；有覆盖发生则刷新备份区。 */
  function applyImportReceipt(r: SkillImportResult): void {
    skills.value = r.skills;
    const d = r.result;
    const parts: string[] = [];
    if (d) {
      if (d.added) parts.push(uiText('新增 {0} 个', [d.added]));
      if (d.overwritten) parts.push(uiText('覆盖 {0} 个（旧版已备份，可回滚）', [d.overwritten]));
      if (d.kept) parts.push(uiText('两者都留 {0} 个', [d.kept]));
      if (d.skipped) parts.push(uiText('跳过 {0} 个', [d.skipped]));
      if (d.identicalSkipped) parts.push(uiText('{0} 个完全相同、自动略过', [d.identicalSkipped]));
      if (d.invalid) parts.push(uiText('{0} 个格式不符已跳过', [d.invalid]));
      if (d.overwritten) void api.loadBackups();
    } else {
      if (r.imported) parts.push(uiText('成功导入并安装 {0} 个技能', [r.imported]));
      if (r.skippedDup) parts.push(uiText('{0} 个完全相同的已存在、跳过', [r.skippedDup]));
      if (r.skippedInvalid) parts.push(uiText('{0} 个格式不符已跳过', [r.skippedInvalid]));
    }
    ioMsg.value = parts.length ? parts.join('，') : uiText('这个技能包里没有可导入的技能');
  }

  async function onImportPkg(e: Event) {
    const input = e.target as HTMLInputElement;
    const file = (input.files || [])[0];
    input.value = ''; // 重置，便于再次选同一文件
    if (!file) return;
    importingPkg.value = true;
    error.value = '';
    ioMsg.value = '';
    try {
      const text = await file.text();
      let pkg: unknown;
      try {
        pkg = JSON.parse(text);
      } catch {
        throw new Error(uiText('这个文件不是有效的技能包（JSON 解析失败）'));
      }
      // 预扫描（dry-run）：只读分类，不改库；据此判断要不要让用户裁决同名冲突。
      const preview = await api.previewImport(pkg);
      if (!preview.conflictNames.length) {
        // 无同名冲突：直接导入（全新装入、完全相同自动略过、非法跳过）。
        const r = await api.runImport(pkg);
        applyImportReceipt(r);
      } else {
        // 有同名但内容不同的冲突：默认逐条"跳过不覆盖"（最稳），弹对话框让用户裁决。
        for (const n of preview.conflictNames) perName[n] = 'skip';
        resolveDefault.value = 'skip';
        pendingImport.value = { pkg, preview };
      }
    } catch (err) {
      error.value = (err as Error).message || uiText('导入失败');
    }
    importingPkg.value = false;
  }

  /** 整批一键：把所有冲突都设为同一处置（全部覆盖 / 全部跳过 / 全部都留）。 */
  function setAllResolution(how: SkillConflictResolution): void {
    resolveDefault.value = how;
    if (pendingImport.value) for (const n of pendingImport.value.preview.conflictNames) perName[n] = how;
  }
  function cancelImport(): void {
    pendingImport.value = null;
    for (const k of Object.keys(perName)) delete perName[k];
  }
  async function confirmImport(): Promise<void> {
    if (!pendingImport.value) return;
    importingPkg.value = true;
    error.value = '';
    try {
      const r = await api.runImport(pendingImport.value.pkg, { default: resolveDefault.value, perName: { ...perName } });
      applyImportReceipt(r);
      cancelImport();
    } catch (err) {
      error.value = (err as Error).message || uiText('导入失败');
    }
    importingPkg.value = false;
  }

  return {
    exporting, importingPkg, downloadPkg, doExport,
    selectMode, selected, visibleSkills, selectedSkills, selectedCount, selectedSize,
    enterSelect, exitSelect, toggleSel, selectAllVisible, invertVisible, doExportSelected,
    pendingImport, resolveDefault, perName, conflictDetails,
    applyImportReceipt, onImportPkg, setAllResolution, cancelImport, confirmImport,
  };
}
