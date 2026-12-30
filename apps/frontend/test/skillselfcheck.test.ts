// skillselfcheck 技能自检组合式（试触发/错例考题/工作流/调用记录）行为测试：
// 假 API 面 + 真 refs 真跑：就地否决/恢复/启用后必立即重跑试触发（一步闭环）、空话不打接口、
// 请求失败诚实亮错绝不误显「✓ 不命中」（用户痛批的「试触发形同虚设」防线）、考题存删作废上次自检结果。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import { useSkillSelfCheck } from '../src/utils/skillselfcheck';
import type { Skill, SkillAuditEntry, SkillRecallMatch, SkillExamCase } from '../src/api/skills';

interface FakeState {
  muted: boolean;
  enabled: boolean;
}

function mk(opts: { failRecall?: boolean } = {}) {
  // 标成 Skill[] 并补齐必填字段：夹具的形状要与生产类型对得上，对不上说明它替不了真东西。
  const skills = ref<Skill[]>([{ id: 's1', name: '话术技能', prompt: '指令', enabled: true, createdAt: 1, updatedAt: 1 }]);
  const mutedIds = ref<string[]>([]);
  const st: FakeState = { muted: false, enabled: true };
  let recallCalls = 0;
  const mkCase = (text: string): SkillExamCase => ({ id: 'x1', text, createdAt: 1 });
  const api = {
    // 按现行合同造（SkillAuditEntry = { at, query, skills }）：原来的 { id: 'a1' } 不是这个形状，
    // 没有任何用例断言它，纯属替不了真东西的空壳桩——测试目录进类型检查后被揪出来。
    listSkillAudit: async (): Promise<{ entries: SkillAuditEntry[] }> => ({
      entries: [{ at: 1, query: '写个话术', skills: [] }],
    }),
    recallSkills: async (t: string) => {
      recallCalls++;
      if (opts.failRecall) throw new Error('网络断开');
      // 命中项按现行合同造齐（SkillRecallMatch 必带 reason/pinned）：桩缺字段＝它替不了真返回值。
      const hit = (score: number): SkillRecallMatch => ({ id: 's1', name: '话术技能', score, reason: '匹配技能名「话术技能」', pinned: false });
      return { matches: st.muted || !st.enabled ? [] : [hit(8)], nearMisses: [], mutedHits: st.muted ? [hit(8)] : [], disabledHits: st.enabled ? [] : [hit(8)], threshold: 6 };
    },
    // 这两个口的现行返回是 { ok, skill } & SkillList（不是只回清单）——按合同补齐，别让桩比真接口少一截。
    setSkillAutoMuted: async (id: string, muted: boolean) => { st.muted = muted; return { ok: true, skill: skills.value[0], skills: skills.value, mutedIds: muted ? ['s1'] : [] }; },
    setSkillEnabled: async (id: string, enabled: boolean) => { st.enabled = enabled; return { ok: true, skill: skills.value[0], skills: skills.value, mutedIds: [] }; },
    // 错例考题/工作流提议的桩同样按现行合同补齐（SkillExamCase 带 createdAt、回执带 ok；WorkflowSuggestion 带 names/count/lastAt）。
    addExamCase: async (t: string) => ({ ok: true, case: mkCase(t), cases: [mkCase(t)] }),
    listExamCases: async () => ({ cases: [mkCase('不该触发的话')] }),
    runExamCases: async () => ({ ok: true, results: [], passN: 1, failN: 0 }),
    delExamCase: async () => ({ ok: true, cases: [] }),
    getWorkflowSuggestions: async () => ({ suggestions: [{ key: 'k1', names: ['话术技能', '复盘技能'], count: 3, lastAt: 1 }] }),
    adoptWorkflow: async () => ({ ok: true, skill: skills.value[0], suggestions: [] }),
    dismissWorkflow: async () => ({ ok: true, suggestions: [] }),
  };
  const apiModule = {
    listSkillAudit: api.listSkillAudit,
    recallSkills: api.recallSkills,
    setSkillAutoMuted: api.setSkillAutoMuted,
    setSkillEnabled: api.setSkillEnabled,
    addExamCase: api.addExamCase,
    listExamCases: api.listExamCases,
    runExamCases: api.runExamCases,
    delExamCase: api.delExamCase,
    getWorkflowSuggestions: api.getWorkflowSuggestions,
    adoptWorkflow: api.adoptWorkflow,
    dismissWorkflow: api.dismissWorkflow,
  };
  const ctl = useSkillSelfCheck(
    { skills, error: ref(''), mutedIds, load: async () => {} },
    apiModule,
  );
  return { ctl, st, recallCount: () => recallCalls };
}

test('runTry：空话不打接口·有词命中摆出（就地自检）', async () => {
  const { ctl, recallCount } = mk();
  await ctl.runTry();
  assert.equal(recallCount(), 0, '空话不打接口');
  ctl.tryText.value = '帮我写个销售话术';
  await ctl.runTry();
  assert.equal(recallCount(), 1);
  assert.equal(ctl.tryMatches.value.length, 1, '命中的技能摆出来');
  assert.equal(ctl.tryDone.value, true, '试过标记（区分「还没试」与「试了没命中」）');
});

test('就地否决一步闭环：muteFromTry 后立即重跑·被否决技能从命中里消失、落进「被否决」盲区', async () => {
  const { ctl, st } = mk();
  ctl.tryText.value = '话术';
  await ctl.runTry();
  assert.equal(ctl.tryMatches.value.length, 1, '否决前命中');
  await ctl.muteFromTry({ id: 's1', name: '话术技能' } as never);
  assert.equal(st.muted, true, '否决真调了 setSkillAutoMuted(true)');
  assert.equal(ctl.tryMatches.value.length, 0, '被否决技能当场从命中里消失（眼见为实）');
  assert.equal(ctl.tryMutedHits.value.length, 1, '落进「本会命中却被你否决」盲区（不再凭空消失）');
  assert.ok(ctl.tryNote.value.includes('已否决'), '回执如实说已否决');
});

test('就地恢复一步闭环：unmuteFromTry 后它回到「会自动触发」', async () => {
  const { ctl, st } = mk();
  ctl.tryText.value = '话术';
  await ctl.muteFromTry({ id: 's1', name: '话术技能' } as never);
  assert.equal(st.muted, true);
  await ctl.unmuteFromTry({ id: 's1', name: '话术技能' } as never);
  assert.equal(st.muted, false, '恢复真调了 setSkillAutoMuted(false)');
  assert.equal(ctl.tryMatches.value.length, 1, '恢复后当场回到命中里');
});

test('请求失败诚实亮错·绝不误显「✓ 不命中」（形同虚设防线）', async () => {
  const { ctl } = mk({ failRecall: true });
  ctl.tryText.value = '话术';
  await ctl.runTry();
  assert.ok(ctl.tryError.value.length > 0, '失败必须有诚实提示');
  assert.equal(ctl.tryMatches.value.length, 0, '失败时命中清空（不是「真不命中」）');
  assert.ok(!ctl.tryNote.value.includes('不命中'), '绝不假装「技能确实不命中」');
});

test('考题：存为考题后上次自检结果作废（库变了·提示重新自检）', async () => {
  const { ctl } = mk();
  ctl.examRan.value = true;
  ctl.tryText.value = '不该触发任何技能的话';
  await ctl.saveTryAsExam();
  assert.equal(ctl.examRan.value, false, '库变了上次自检结果作废');
  assert.equal(ctl.examCases.value.length, 1, '考题进清单');
});

test('resetTryState：切召回方式作废旧试触发结果（残留会误导）', () => {
  const { ctl } = mk();
  ctl.tryMatches.value = [{ id: 's1' } as never];
  ctl.tryDone.value = true;
  ctl.tryNote.value = 'x';
  ctl.tryError.value = 'y';
  ctl.resetTryState();
  assert.equal(ctl.tryMatches.value.length, 0);
  assert.equal(ctl.tryDone.value, false);
  assert.equal(ctl.tryNote.value, '');
  assert.equal(ctl.tryError.value, '');
});
