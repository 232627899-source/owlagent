import { ui as uiText } from '../i18n/ui.js';
/**
 * 岗位推荐技能目录数据族组合式（2026-08-25 从 SkillsPanel.vue 状态下沉·第五族；
 * 前四族＝skillform/skillselfcheck/skillbackups/skillimpexp）。
 * 目录装配（内置静态目录 − 管理员隐藏 + 管理员自定义·去重自定义优先）、目录拉取、隐藏/恢复/自定义删除、
 * FR8 按岗位一键装齐（复用 importMany 管道·同名去重·富层六层齐全）。
 * 编辑器接线（openRecNew/openRecEdit/save 的 recMode 分支）刻意留在组件——那部分与「在用技能编辑器」共用
 * 一整套表单 refs（fName/fPrompt/…），硬拆只会搬出一串 17 参的调用点（不为了拆而拆·诚实边界）；
 * 本族只收**数据与安装**，组件照返回件读 recommendCustom/recommendHidden 渲染与编辑。
 * API 面可整面替换以便离线测试（家规：绝不静默回落真网络）。
 */
import { ref, computed, type Ref } from 'vue';
import { toSkillPackItem, skillPackageOf } from './skillform';
import { SUGGESTIONS, type SkillSuggestion } from '../data/skill-catalog';
import {
  listRecommendCatalog,
  setRecommendHidden,
  deleteRecommendEntry,
  importSkills,
  type Skill,
  type SkillImportResult,
} from '../api/skills';

/** 目录条目：在 SkillSuggestion 基础上多带 __id（自定义条目的后端 id）/__custom（是否管理员自定义条目），供管理员就地编辑/删除/隐藏。 */
export type CatalogItem = SkillSuggestion & { __id?: string; __custom?: boolean };

/** 组件注入的共享 refs（与面板其余族共用同一状态条）。 */
export interface SkillRecommendRefs {
  skills: Ref<Skill[]>;
  error: Ref<string>;
  ioMsg: Ref<string>;
}

/** 岗位推荐目录 API 面（生产＝api/skills 真函数；测试整面替换）。 */
export interface SkillRecommendApi {
  listCatalog(): Promise<{ skills?: Skill[]; hidden?: string[] }>;
  setHidden(names: string[]): Promise<{ skills: Skill[]; hidden: string[] }>;
  deleteEntry(id: string): Promise<{ skills: Skill[]; hidden: string[] }>;
  runImport(pkg: unknown): Promise<SkillImportResult>;
}

const realApi: SkillRecommendApi = {
  listCatalog: listRecommendCatalog,
  setHidden: setRecommendHidden,
  deleteEntry: deleteRecommendEntry,
  runImport: importSkills,
};

/** 建一台岗位推荐目录控制器（模板照返回件接线）。 */
export function useSkillRecommend(refs: SkillRecommendRefs, matchQ: (s: Partial<Skill>) => boolean, api: SkillRecommendApi = realApi) {
  const { skills, error, ioMsg } = refs;

  const recommendCustom = ref<Skill[]>([]); // 管理员自定义的岗位推荐条目（全局一份·全员可见可装）
  const recommendHidden = ref<string[]>([]); // 被管理员隐藏的内置推荐项名单（按 name）

  /** 拉「岗位推荐目录」（全员只读）：管理员自定义条目 + 内置隐藏名单。拿不到就留空（目录退化为纯内置静态目录，绝不报错挡住面板）。 */
  async function loadRecommendCatalog(): Promise<void> {
    try {
      const r = await api.listCatalog();
      recommendCustom.value = Array.isArray(r.skills) ? r.skills : [];
      recommendHidden.value = Array.isArray(r.hidden) ? r.hidden : [];
    } catch {
      recommendCustom.value = [];
      recommendHidden.value = [];
    }
  }

  /** 把后端 Skill 形态的自定义条目转成目录条目（带 __id/__custom 标记，富层一并带上供安装时六层齐全）。 */
  function customToCatalogItem(s: Skill): CatalogItem {
    return {
      name: s.name,
      category: s.category || '',
      description: s.description || '',
      prompt: s.prompt || '',
      ...(s.triggers ? { triggers: s.triggers } : {}),
      ...(s.examples ? { examples: s.examples } : {}),
      ...(s.knowledge ? { knowledge: s.knowledge } : {}),
      ...(s.capabilities && s.capabilities.length ? { capabilities: s.capabilities } : {}),
      ...(s.steps && s.steps.length ? { steps: s.steps } : {}),
      ...(s.templates ? { templates: s.templates } : {}),
      __id: s.id,
      __custom: true,
    };
  }

  /** 还没添加过的推荐（按名称去重，已存在的不再推荐）：管理员自定义条目优先，再并入「内置目录减去隐藏名单」。 */
  const available = computed<CatalogItem[]>(() => {
    const have = new Set(skills.value.map((s) => s.name.trim()));
    const hidden = new Set(recommendHidden.value);
    const seen = new Set<string>();
    const out: CatalogItem[] = [];
    // ① 管理员自定义条目优先（同名时覆盖内置项的展示）
    for (const s of recommendCustom.value) {
      const nm = (s.name || '').trim();
      if (!nm || have.has(nm) || seen.has(nm)) continue;
      seen.add(nm);
      out.push(customToCatalogItem(s));
    }
    // ② 内置静态目录，减去「管理员隐藏的」
    for (const s of SUGGESTIONS.value) {
      const nm = s.name.trim();
      if (hidden.has(nm) || have.has(nm) || seen.has(nm)) continue;
      seen.add(nm);
      out.push(s as CatalogItem);
    }
    return out;
  });

  /**
   * 推荐技能按部门(category)分组——保留 catalog 里的角色顺序（建技能→品牌宣传→销售→…→人事→写作），
   * 让 50+ 个推荐技能对应 16 个推荐人设角色、按部门分组浏览，而不是挤成一长条平铺列表（用户要"技能和人设角色匹配"）。
   */
  const availableGroups = computed(() => {
    const map = new Map<string, CatalogItem[]>();
    for (const s of available.value) {
      if (!matchQ(s)) continue;
      const k = s.category || uiText('其他');
      const arr = map.get(k);
      if (arr) arr.push(s);
      else map.set(k, [s]);
    }
    return [...map.entries()].map(([category, items]) => ({ category, items }));
  });

  /** 管理员·隐藏一条内置岗位推荐项（从目录移除·可在「已隐藏」处恢复）。 */
  async function hideBuiltin(t: CatalogItem): Promise<void> {
    if (recommendHidden.value.includes(t.name)) return;
    try {
      const r = await api.setHidden([...recommendHidden.value, t.name]);
      recommendCustom.value = r.skills;
      recommendHidden.value = r.hidden;
    } catch (e) {
      error.value = (e as Error).message || uiText('隐藏失败');
    }
  }

  /** 管理员·恢复一条被隐藏的内置岗位推荐项。 */
  async function restoreHidden(name: string): Promise<void> {
    try {
      const r = await api.setHidden(recommendHidden.value.filter((n) => n !== name));
      recommendCustom.value = r.skills;
      recommendHidden.value = r.hidden;
    } catch (e) {
      error.value = (e as Error).message || uiText('恢复失败');
    }
  }

  /** 管理员·删除一条自定义岗位推荐条目（不影响内置隐藏名单）。 */
  async function deleteCustom(t: CatalogItem): Promise<void> {
    if (!t.__id) return;
    if (!window.confirm(uiText('确认删除自定义推荐技能「{0}」？（不影响已安装它的用户，只是不再出现在岗位推荐目录里）', [t.name]))) return;
    try {
      const r = await api.deleteEntry(t.__id);
      recommendCustom.value = r.skills;
      recommendHidden.value = r.hidden;
    } catch (e) {
      error.value = (e as Error).message || uiText('删除失败');
    }
  }

  // —— FR8 企业技能市场·按岗位一键装齐 ——
  //   关键：装齐复用 FR9 的 importMany 同一管道（importSkills），不另起安装路径——天然带同名去重（已添加的不会重复装）。
  const installing = ref<string | null>(null); // 正在装齐的部门名（'__all__'＝全部），用于按钮 loading 与互斥

  /** 把一组推荐技能(SkillInput 形态)打成可导入技能包——与导出/导入完全同口径，喂给 importMany 管道。
   *  七专家技能自带 knowledge/capabilities/steps/templates 富层：一并带上，装齐即六层齐全（不只装个提示词空壳）。 */
  function catalogPkg(items: SkillSuggestion[]) {
    const list = items.map((t) => toSkillPackItem({ ...t, enabled: true }));
    return skillPackageOf(list);
  }

  /** 一键装齐某岗位/部门整套推荐技能（FR8）：复用 importMany 管道，已添加的自动去重不重复装。 */
  async function installDept(g: { category: string; items: SkillSuggestion[] }) {
    if (!g.items.length || installing.value) return;
    installing.value = g.category;
    error.value = '';
    ioMsg.value = '';
    try {
      const r = await api.runImport(catalogPkg(g.items));
      skills.value = r.skills;
      const n = r.imported || 0;
      ioMsg.value = n ? uiText('已为「{0}」岗位一键装齐 {1} 个技能', [g.category, n]) : uiText('「{0}」的推荐技能你已全部拥有', [g.category]);
    } catch (e) {
      error.value = (e as Error).message || uiText('装齐失败');
    }
    installing.value = null;
  }

  /** 一键装齐全部推荐技能（不限部门，FR8）：同样走 importMany 管道、同名去重。 */
  async function installAll() {
    if (!available.value.length || installing.value) return;
    installing.value = '__all__';
    error.value = '';
    ioMsg.value = '';
    try {
      const r = await api.runImport(catalogPkg(available.value));
      skills.value = r.skills;
      const n = r.imported || 0;
      ioMsg.value = n ? uiText('已一键装齐全部推荐技能，共 {0} 个', [n]) : uiText('推荐技能你已全部拥有');
    } catch (e) {
      error.value = (e as Error).message || uiText('装齐失败');
    }
    installing.value = null;
  }

  return {
    recommendCustom, recommendHidden, loadRecommendCatalog,
    customToCatalogItem, available, availableGroups,
    hideBuiltin, restoreHidden, deleteCustom,
    installing, catalogPkg, installDept, installAll,
  };
}
