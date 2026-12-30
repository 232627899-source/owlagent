import { ui as uiText } from '../i18n/ui.js';
/**
 * 技能自检族控制器（2026-08-24 从 SkillsPanel.vue 等价拆出·状态下沉第二片）：
 * 自动调用记录回看（FR2 line192·可解释可审计）+ 试触发·就地自检（FR2·看到乱命中→就地否决/恢复/启用→眼见它消失/回来 一步闭环）
 * + 错例考题·一键回归自检（FR5/US3·错例存成考题防再犯·回归判定复用后端 autoTriggered 同一口径）
 * + 工作流自沉淀（FR6 US4·常一起用的组合提议合并/忽略）。原 SkillsPanel 454-695 行整族平移，函数体逐字未改；
 * 组件注入四个依赖（skills/error/mutedIds/load），拿回模板接线件。
 */
import { ref, type Ref } from 'vue';
import {
  listSkillAudit,
  recallSkills,
  setSkillAutoMuted,
  setSkillEnabled,
  addExamCase,
  listExamCases,
  runExamCases,
  delExamCase,
  getWorkflowSuggestions,
  adoptWorkflow,
  dismissWorkflow,
  getSkillEffect,
  getDiscoverSuggestions,
  runDiscover,
  dismissDiscover,
  adoptDiscover,
  type Skill,
  type SkillAuditEntry,
  type SkillRecallMatch,
  type SkillExamCaseResult,
  type WorkflowSuggestion,
  type SkillEffectReport,
  type DiscoverSuggestion,
} from '../api/skills';

/** 控制器依赖（组件注入）：skills＝活技能清单（否决/启用/恢复后整体换）、mutedIds＝不自动推荐名单、error＝共享红字条、load＝技能列表重拉（采纳合并后刷新）。 */
export interface SkillSelfCheckDeps {
  skills: Ref<Skill[]>;
  error: Ref<string>;
  mutedIds: Ref<string[]>;
  load: () => Promise<void>;
}

/** API 函数面（可注入替身做离线测试·缺省用真实现）。 */
export type SkillSelfCheckApi = {
  listSkillAudit: typeof listSkillAudit;
  recallSkills: typeof recallSkills;
  setSkillAutoMuted: typeof setSkillAutoMuted;
  setSkillEnabled: typeof setSkillEnabled;
  addExamCase: typeof addExamCase;
  listExamCases: typeof listExamCases;
  runExamCases: typeof runExamCases;
  delExamCase: typeof delExamCase;
  getWorkflowSuggestions: typeof getWorkflowSuggestions;
  adoptWorkflow: typeof adoptWorkflow;
  dismissWorkflow: typeof dismissWorkflow;
};

/** 建一台技能自检控制器（SkillsPanel 挂一台；模板照返回件接线；测试可注入假 API 面）。 */
export function useSkillSelfCheck(deps: SkillSelfCheckDeps, api?: SkillSelfCheckApi) {
  const { skills, error, mutedIds, load } = deps;
  const A: SkillSelfCheckApi = {
    listSkillAudit, recallSkills, setSkillAutoMuted, setSkillEnabled,
    addExamCase, listExamCases, runExamCases, delExamCase,
    getWorkflowSuggestions, adoptWorkflow, dismissWorkflow,
    ...(api || {}),
  };
  const auditOpen = ref(false);
  const auditBusy = ref(false);
  const auditLoaded = ref(false);
  const auditEntries = ref<SkillAuditEntry[]>([]);

  // —— 工作流自沉淀（FR6 US4「连续三次做同一串就提议存成技能」）：常被自动一起用的技能组合，主动提议合并成一个。——
  const workflowSuggestions = ref<WorkflowSuggestion[]>([]);
  const workflowBusy = ref(''); // 正在采纳/忽略的组合 key（防重复点）；空＝空闲
  /** 展开/收起「自动调用记录」；首次展开时拉取（之后点刷新再拉，避免每次开关都打接口）。 */
  function toggleAudit(): void {
    auditOpen.value = !auditOpen.value;
    if (auditOpen.value && !auditLoaded.value) void loadAudit();
  }
  /** 拉本工作区的自动调用记录（最新在前，最多 50 条）。权限关/未登录等静默置空、不打断主流程。 */
  async function loadAudit(): Promise<void> {
    auditBusy.value = true;
    try {
      auditEntries.value = (await A.listSkillAudit(50)).entries || [];
    } catch {
      auditEntries.value = []; /* 静默：无记录或无权限 */
    }
    void loadEffect(); // 成效账随记录一起刷（2026-09-21）：拿不到留空、不挡记录本身
    auditLoaded.value = true;
    auditBusy.value = false;
  }
  /** 置信度档位 → 中文标签（与对话内小标识、⚡ 快捷菜单同一套话术，口径一致）。 */
  function auditConfLabel(c?: string): string {
    return c === 'high' ? uiText('高度相关') : c === 'medium' ? uiText('相关') : c === 'pinned' ? uiText('常驻') : c === 'low' ? uiText('弱相关') : '';
  }

  // —— 试触发·就地自检（FR2 验收「不相关时不乱触发」/ 开发文档 §五「为什么调用了它·可解释」/ §五「输出置信度」）——
  //   在管理面板里就地输入一句话，看它在「当前角色 ＋ 当前选的灵敏度」下会自动触发哪些技能、各有多确定、为什么命中，
  //   而不必跑去对话里真发一条来试。复用召回口径（recall onlyMatched，与真注入 renderBlock、与 ⚡ 推荐完全同一批），
  //   所以「试出来命中谁」＝「对话里真会被自动应用谁」；改灵敏度后再试一次即可直观看效果（自助验证防误触发/调灵敏度）。
  const tryOpen = ref(false);
  const tryText = ref('');
  const tryBusy = ref(false);
  const tryDone = ref(false); // 是否已试过一次（区分「还没试」与「试了·一个都没命中」——后者正是"不会乱触发"的好结果）
  const tryMatches = ref<SkillRecallMatch[]>([]);
  const tryNearMisses = ref<SkillRecallMatch[]>([]); // 「差一点就触发」(只读诊断)：有相关度却没过阈值、这轮没触发的技能
  const tryMutedHits = ref<SkillRecallMatch[]>([]); // 「本会命中、却被你设为『不自动推荐』、所以这轮没用上」：补上被否决技能在试触发里凭空消失的盲区
  const tryDisabledHits = ref<SkillRecallMatch[]>([]); // 「与这句话相关、却被你『停用』、所以这轮没触发」：补上停用技能在试触发里凭空消失的另一半盲区
  const tryThreshold = ref(6); // 当轮灵敏度阈值（minScore）默认严格(6)，用来把"差多少就能触发"讲清楚；真试触发时以后端回传的 threshold 为准
  const tryNote = ref(''); // 就地否决后的一句话回执（如「已否决「X」——它已从结果里消失」），下次重试即清空
  const tryError = ref(''); // 试触发请求本身失败（网络/权限/服务端）时的诚实提示——绝不再误显「✓ 不命中」假装成功（那正是用户痛批的「形同虚设」）
  function toggleTry(): void {
    tryOpen.value = !tryOpen.value;
  }
  /** 就地试一句话：调召回（自动带上当前角色的灵敏度阈值），把会自动触发的技能 ＋ 置信度 ＋ 为什么命中摆出来。空话→清空、不打接口。 */
  async function runTry(): Promise<void> {
    tryNote.value = ''; // 新的一次试触发：清掉上次的否决回执
    tryError.value = ''; // 同时清掉上次的失败提示
    const t = tryText.value.trim();
    if (!t) {
      tryMatches.value = [];
      tryNearMisses.value = [];
      tryMutedHits.value = [];
      tryDisabledHits.value = [];
      tryDone.value = false;
      return;
    }
    tryBusy.value = true;
    try {
      const r = await A.recallSkills(t);
      tryMatches.value = r.matches || [];
      tryNearMisses.value = r.nearMisses || [];
      tryMutedHits.value = r.mutedHits || [];
      tryDisabledHits.value = r.disabledHits || [];
      if (typeof r.threshold === 'number') tryThreshold.value = r.threshold;
    } catch (e) {
      // 不再静默吞错：请求失败时记下诚实提示，模板据此显示「没测成、请重试」而非误显「✓ 不命中」——
      // 后者是在请求根本没成功时假装「技能确实不命中」，正是用户痛批的「试触发形同虚设」。
      tryMatches.value = [];
      tryNearMisses.value = [];
      tryMutedHits.value = [];
      tryDisabledHits.value = [];
      tryError.value = (e as Error)?.message || uiText('请求失败');
    }
    tryDone.value = true;
    tryBusy.value = false;
  }
  /**
   * 在「试触发」结果里就地否决某个乱命中的技能（FR2 line187「一键否决」）：复用 setSkillAutoMuted（与技能卡「不自动推荐」同一个口径，绝不另起一套），
   * 否决后**立即重跑试触发**——被否决的技能当场从命中列表里消失，让用户「看到乱命中 → 就地否决 → 眼见它不再自动触发」一步闭环（仍可手动点选；到技能卡可「撤销」恢复）。
   */
  async function muteFromTry(m: SkillRecallMatch): Promise<void> {
    tryBusy.value = true;
    try {
      const r = await A.setSkillAutoMuted(m.id, true);
      skills.value = r.skills;
      if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
    } catch (e) {
      error.value = (e as Error).message;
      tryBusy.value = false;
      return;
    }
    await runTry(); // 重跑：被否决的技能不再出现在命中里（眼见为实）——runTry 会先清空 tryNote，故回执在其后再设
    tryNote.value = uiText('已否决「{0}」——它已从下面结果里消失、以后不会自动触发（仍可在快捷菜单手动点选；到技能卡可「撤销」恢复）', [m.name]);
  }
  /**
   * 在「试触发」结果里就地把一条「被否决(不自动推荐)」的技能恢复成自动触发（muteFromTry 的反向操作，同一个 setSkillAutoMuted 口径）。
   * 专治用户的「试触发形同虚设」：一条本该命中的技能因被设为「不自动推荐」而凭空消失——这里一键恢复后**立即重跑**，
   * 它当场回到「会自动触发」列表里，让用户「看到它被挡下 → 一键恢复 → 眼见它重新命中」一步闭环。
   */
  async function unmuteFromTry(m: SkillRecallMatch): Promise<void> {
    tryBusy.value = true;
    try {
      const r = await A.setSkillAutoMuted(m.id, false);
      skills.value = r.skills;
      if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
    } catch (e) {
      error.value = (e as Error).message;
      tryBusy.value = false;
      return;
    }
    await runTry(); // 重跑：恢复后它应当回到「会自动触发」(或「差一点」)里——runTry 会先清空 tryNote，故回执在其后再设
    tryNote.value = uiText('已恢复「{0}」的自动推荐——它已回到下面结果里、以后会按相关度自动触发（仍可随时在技能卡再设为「不自动推荐」）', [m.name]);
  }
  /**
   * 在「试触发」结果里就地把一条「被停用」但与这句话相关的技能重新启用（复用 setSkillEnabled，与技能卡「启用/停用」同一口径，绝不另起一套）。
   * 专治「试触发形同虚设」的另一半：一条本该命中的技能因被「停用」而凭空消失——这里一键启用后**立即重跑**，
   * 它当场回到「会自动触发」(或「差一点")列表里，让用户「看到它因停用没触发 → 一键启用 → 眼见它重新命中」一步闭环。
   */
  async function enableFromTry(m: SkillRecallMatch): Promise<void> {
    tryBusy.value = true;
    try {
      const r = await A.setSkillEnabled(m.id, true);
      skills.value = r.skills;
      if (r.mutedIds !== undefined) mutedIds.value = r.mutedIds;
    } catch (e) {
      error.value = (e as Error).message;
      tryBusy.value = false;
      return;
    }
    await runTry(); // 重跑：启用后它应当回到「会自动触发」(或「差一点」)里——runTry 会先清空 tryNote，故回执在其后再设
    tryNote.value = uiText('已启用「{0}」——它已回到下面结果里、以后会按相关度自动触发（仍可随时在技能卡再「停用」）', [m.name]);
  }
  /**
   * 把「试触发」里这句话存为一道「错例考题」（断言它不该触发任何技能）：FR5/US3「错例存成考题防再犯」。
   * 之后在「错例考题」里一键回归自检，就能在每次改技能/调灵敏度后确认它没回潮。幂等：同一句话只记一条。
   */
  async function saveTryAsExam(): Promise<void> {
    const t = tryText.value.trim();
    if (!t) return;
    tryBusy.value = true;
    try {
      const r = await A.addExamCase(t);
      examCases.value = (r.cases || []).map((c) => ({ ...c, pass: true, hitSkillNames: [] }));
      examRan.value = false; // 库变了：上次的回归结果作废，提示重新自检
      tryNote.value = uiText('已把这句话存为「错例考题」——以后在下方「错例考题」里点「回归自检」，就能一键确认它没有回潮乱触发（共 {0} 道考题）', [r.cases.length]);
    } catch (e) {
      error.value = (e as Error).message;
    }
    tryBusy.value = false;
  }

  // —— 错例考题·一键回归自检（FR5/US3 line149「错例存成考题防再犯」/ 开发文档 §五 line365「不该用乱用」/ line221「受控考题回归验证」）——
  //   把踩过的"乱命中的话"记成考题，每次改了技能/加了新技能/调了灵敏度，一键在**当前召回口径**下逐句重跑、看有没有回潮（重蹈覆辙）。
  //   回归判定复用后端 autoTriggered 同一口径（考题"过没过"＝"对话里会不会真乱触发"），前端绝不另写一套。
  const examOpen = ref(false);
  const examBusy = ref(false);
  const examLoaded = ref(false);
  const examRan = ref(false); // 是否已点过「回归自检」（区分"还没自检"与"自检完·全过"）
  const examCases = ref<SkillExamCaseResult[]>([]); // 复用结果类型承载清单：未自检时 pass/hitSkillNames 仅占位、不展示
  const examPassN = ref(0);
  const examFailN = ref(0);
  /** 展开/收起「错例考题」；首次展开时拉清单。 */
  function toggleExam(): void {
    examOpen.value = !examOpen.value;
    if (examOpen.value && !examLoaded.value) void loadExam();
  }
  /** 拉本角色的错例考题清单。权限关/未登录等静默置空、不打断主流程。 */
  async function loadExam(): Promise<void> {
    examBusy.value = true;
    try {
      examCases.value = ((await A.listExamCases()).cases || []).map((c) => ({ ...c, pass: true, hitSkillNames: [] }));
    } catch {
      examCases.value = []; /* 静默 */
    }
    examLoaded.value = true;
    examBusy.value = false;
  }
  /** 一键回归自检：在当前召回口径下逐句重跑全部考题，刷新每句过没过 + 现在会误触发哪些技能。 */
  async function runExam(): Promise<void> {
    examBusy.value = true;
    try {
      const r = await A.runExamCases();
      examCases.value = r.results;
      examPassN.value = r.passN;
      examFailN.value = r.failN;
      examRan.value = true;
    } catch (e) {
      error.value = (e as Error).message;
    }
    examBusy.value = false;
  }
  /** 删除一道考题，回剩余清单（删后上次自检结果作废，提示重新自检）。 */
  async function delExam(id: string): Promise<void> {
    examBusy.value = true;
    try {
      const r = await A.delExamCase(id);
      examCases.value = (r.cases || []).map((c) => ({ ...c, pass: true, hitSkillNames: [] }));
      examRan.value = false;
    } catch (e) {
      error.value = (e as Error).message;
    }
    examBusy.value = false;
  }

  /** 拉「工作流合并提议」（FR6）：常被自动一起用的技能组合。拿不到就留空（绝不报错挡住整个面板）。 */
  async function loadWorkflowSuggestions(): Promise<void> {
    try {
      workflowSuggestions.value = (await A.getWorkflowSuggestions()).suggestions || [];
    } catch {
      workflowSuggestions.value = []; /* 静默：无记录或无权限 */
    }
  }
  /** 一键采纳：把这组常一起用的技能合并成一个新技能并落库；成功后刷新列表 + 提议、并把新技能滚进视野。 */
  async function adoptWorkflowSuggestion(s: WorkflowSuggestion): Promise<void> {
    if (workflowBusy.value) return;
    workflowBusy.value = s.key;
    try {
      const r = await A.adoptWorkflow(s.key);
      workflowSuggestions.value = r.suggestions || [];
      await load(); // 新合并技能进列表（出现在「组合技能」分类下）
    } catch (e) {
      error.value = (e as Error).message || uiText('合并失败');
    } finally {
      workflowBusy.value = '';
    }
  }
  /** 一键忽略：之后绝不再就同一组合重复提议（不打扰）。 */
  async function dismissWorkflowSuggestion(s: WorkflowSuggestion): Promise<void> {
    if (workflowBusy.value) return;
    workflowBusy.value = s.key;
    try {
      workflowSuggestions.value = (await A.dismissWorkflow(s.key)).suggestions || [];
    } catch {
      /* 静默：忽略失败不打断主流程，下次进面板会重新提议 */
    } finally {
      workflowBusy.value = '';
    }
  }

  // —— 技能成效账 + 自动发现该存成技能的事（优化清单第 6 条·2026-09-21）——
  const effect = ref<SkillEffectReport | null>(null); // 成效账（随「自动调用记录」一起拉；拉不到留空、绝不挡面板）
  const discoverList = ref<DiscoverSuggestion[]>([]);
  const discoverBusy = ref(false); // 跑发现 / 采纳 / 忽略在途
  const discoverNote = ref('');
  const discoverRanAt = ref<number | null>(null);
  const discoverEdits = ref<Record<string, { name: string; triggers: string; prompt: string }>>({}); // 采纳前可改的草稿（按 key）
  /** 拉成效账：自动调用记录 × 那条回复的 👍/👎（每个技能用了几次 / 赞 / 踩）。拿不到就留空。 */
  async function loadEffect(): Promise<void> {
    try {
      effect.value = await getSkillEffect();
    } catch {
      effect.value = null; /* 静默：旧版程序没这接口 / 无权限 */
    }
  }
  /** 某一轮自动调用的结果（与 auditEntries 同序）：'up' / 'down' / undefined。 */
  function auditOutcome(i: number): 'up' | 'down' | undefined {
    return effect.value?.entries[i]?.outcome;
  }
  /** 拉上次的「该存成技能的事」提议（不跑发现、只读上次结果）。 */
  async function loadDiscover(): Promise<void> {
    try {
      const r = await getDiscoverSuggestions();
      discoverList.value = r.suggestions || [];
      discoverRanAt.value = r.lastRunAt;
    } catch {
      discoverList.value = []; /* 静默 */
    }
  }
  function discoverEdit(s: DiscoverSuggestion): { name: string; triggers: string; prompt: string } {
    return (discoverEdits.value[s.key] ||= { name: s.draft.name, triggers: s.draft.triggers.join(', '), prompt: s.draft.prompt });
  }
  /** 现在找找：读会话 → 聚簇 → 候选 → 模型起草；回执一句人话（没模型 / 没答上来都如实）。 */
  async function runDiscoverNow(): Promise<void> {
    if (discoverBusy.value) return;
    discoverBusy.value = true;
    discoverNote.value = uiText('正在看你最近反复做过哪些事、有没有技能在管…（模型起草时可能要一两分钟）');
    try {
      const r = await runDiscover();
      discoverList.value = r.suggestions || [];
      discoverRanAt.value = r.lastRunAt;
      discoverNote.value = r.note;
      discoverEdits.value = {};
    } catch (e) {
      const err = e as { status?: number; message?: string };
      discoverNote.value = err.status === 503 ? uiText('这套环境没接上自动发现：请更新并重启一次程序后再试。') : err.message || uiText('发现没能完成，请稍后再试。');
    } finally {
      discoverBusy.value = false;
    }
  }
  /** 采纳：按草稿（可能改过）建成技能；成功后刷新技能列表并收掉这条。 */
  async function adoptDiscoverSuggestion(s: DiscoverSuggestion): Promise<void> {
    if (discoverBusy.value) return;
    const ed = discoverEdit(s);
    if (!ed.name.trim() || !ed.prompt.trim()) {
      error.value = uiText('请先把技能名和做法说明填上，再采纳。');
      return;
    }
    discoverBusy.value = true;
    try {
      const r = await adoptDiscover(s.key, { name: ed.name.trim(), prompt: ed.prompt.trim(), triggers: ed.triggers.split(/[,，\n]/).map((t) => t.trim()).filter(Boolean) });
      discoverList.value = r.suggestions || [];
      discoverNote.value = uiText('已建成技能「{0}」', [r.skill.name]);
      await load();
    } catch (e) {
      error.value = (e as Error).message || uiText('采纳失败');
    } finally {
      discoverBusy.value = false;
    }
  }
  async function dismissDiscoverSuggestion(s: DiscoverSuggestion): Promise<void> {
    if (discoverBusy.value) return;
    discoverBusy.value = true;
    try {
      discoverList.value = (await dismissDiscover(s.key)).suggestions || [];
    } catch {
      /* 静默 */
    } finally {
      discoverBusy.value = false;
    }
  }

  /** 切换召回方式后作废旧试触发结果（不同方式命中可能不同，残留会误导）——组件 setMethod 调它（跨族清零收口一处）。 */
  function resetTryState(): void {
    tryMatches.value = [];
    tryDone.value = false;
    tryNote.value = '';
    tryError.value = '';
  }
  return {
    auditOpen,
    auditBusy,
    auditEntries,
    workflowSuggestions,
    workflowBusy,
    effect,
    loadEffect,
    auditOutcome,
    discoverList,
    discoverBusy,
    discoverNote,
    discoverRanAt,
    discoverEdit,
    loadDiscover,
    runDiscoverNow,
    adoptDiscoverSuggestion,
    dismissDiscoverSuggestion,
    toggleAudit,
    loadAudit,
    auditConfLabel,
    tryOpen,
    tryText,
    tryBusy,
    tryDone,
    tryMatches,
    tryNearMisses,
    tryMutedHits,
    tryDisabledHits,
    tryThreshold,
    tryNote,
    tryError,
    toggleTry,
    runTry,
    muteFromTry,
    unmuteFromTry,
    enableFromTry,
    saveTryAsExam,
    resetTryState,
    examOpen,
    examBusy,
    examRan,
    examCases,
    examPassN,
    examFailN,
    toggleExam,
    runExam,
    delExam,
    loadWorkflowSuggestions,
    adoptWorkflowSuggestion,
    dismissWorkflowSuggestion,
  };
}
