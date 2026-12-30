# -*- coding: utf-8 -*-
"""门禁（用户 2026-07-10·多模型会诊要同时输出「共识」与「分歧」）：

用户原话：「多模型会诊输出结果，除了把各大模型的共识，也就是**交集**输出，也要把各大模型的**分歧**，
  也就是**并集去掉交集**的部分也输出出来。」

即：
  · 共识 ＝ 各方观点的**交集**（大家都认可的，可放心采纳）；
  · 分歧 ＝ 各方观点的**并集减交集**——不只是「直接互相矛盾」的点，也包括「只有部分模型提到、并非全体共有」的
    独有角度 / 少数派观点 / 风险。绝不因为多数趋同就把这部分悄悄抹掉。

此前的病根（本门禁盯死、防回潮）：
  ① 汇总提示（MOA_SYNTH_SYS）里【分歧】只写成「说法不一致之处」，窄于用户的「并集减交集」——独有/少数派角度容易被漏；
  ② 更要命的是**专家模式**那条：把会诊结论并进最终作答 system 的后缀（_EXPERT_SYS_SUFFIX）原来写着
     「直接组织出清晰、自然的最终答复即可，**不必保留上面的分节标题**」——最终作答模型据此把「共识/分歧/综合建议」
     揉成一段顺滑的话，往往只留共识与最终建议、把**分歧**磨没了，用户就「只看到共识、看不到分歧」。
  现在两处都钉死：汇总层明确「分歧＝并集减交集（含独有/少数派）」，作答层明确「共识与分歧都要让用户看见、绝不为了顺滑略去分歧」。
"""
import re
import unittest

from owlagent_engine import tools
from owlagent_engine import agent


# 复用「无隐瞒话」正则（5g 铁律）：新后缀绝不能引入「不…暴露/透露/隐瞒…思考/会诊/深度」这类话。
_CONCEAL = re.compile(r"[不别勿].{0,6}(暴露|透露|隐瞒).{0,12}(分步|思考|会诊|深度)")


class TestSynthPromptDemandsDivergence(unittest.TestCase):
    """① 汇总提示 MOA_SYNTH_SYS：把「共识＝交集、分歧＝并集减交集（含只有部分模型提到的独有/少数派角度）」写死。"""

    def test_consensus_is_intersection(self):
        s = tools.MOA_SYNTH_SYS
        self.assertIn("共识", s)
        self.assertIn("交集", s)  # 共识＝交集，用用户的原话锚定

    def test_divergence_is_union_minus_intersection(self):
        s = tools.MOA_SYNTH_SYS
        self.assertIn("分歧", s)
        self.assertIn("并集", s)  # 分歧＝并集（减交集）
        # 关键：分歧不只是「互相矛盾」，还要覆盖「只有部分模型提到、并非全体共有」的独有/少数派角度
        self.assertTrue(
            ("部分模型" in s) or ("独有" in s) or ("少数派" in s),
            "【分歧】必须覆盖『只有部分模型提到而非全体共有』的独有/少数派角度（并集减交集），不能只写『说法不一致』",
        )


class TestExpertSuffixSurfacesBoth(unittest.TestCase):
    """② 专家模式把会诊结论并进最终作答 system 的后缀：要求最终答复**同时呈现共识与分歧**，绝不为顺滑把分歧磨没。
    直接盯住后缀常量 agent._EXPERT_SYS_SUFFIX（而非注入结论后的整段，免得样例结论里自带的字样把测试蒙混过关）。"""

    def test_suffix_requires_both_consensus_and_divergence(self):
        sfx = agent._EXPERT_SYS_SUFFIX
        self.assertIn("共识", sfx, "最终作答后缀必须要求呈现『共识』")
        self.assertIn("分歧", sfx, "最终作答后缀必须要求呈现『分歧』——这正是用户要补上的一半")

    def test_suffix_forbids_dropping_divergence(self):
        sfx = agent._EXPERT_SYS_SUFFIX
        # 必须有「都要让用户看见 / 绝不略去分歧」这类硬要求（防最终作答模型为了顺滑只留共识）
        self.assertTrue(
            ("都要" in sfx) or ("绝不" in sfx and "分歧" in sfx),
            "后缀要硬性要求『共识与分歧都要让用户看见、绝不为顺滑略去分歧』",
        )

    def test_suffix_no_longer_tells_model_to_flatten_sections(self):
        # 根因防回潮：后缀绝不能再出现「不必保留…分节标题」这类叫最终作答模型把「共识/分歧」揉平的话
        sfx = agent._EXPERT_SYS_SUFFIX
        self.assertNotIn("不必保留", sfx, "别再叫作答模型把分节揉平（那正是分歧被磨没的病根）")

    def test_merged_keeps_basis_framing_and_no_conceal(self):
        merged = agent._expert_merge_system(
            "你是助手。",
            "【共识】各方都主张先小步验证。【分歧】只有一家提到合规风险。【综合建议】先验证再放量。",
        )
        self.assertIn("主要依据", merged, "保留『把结论作为主要依据』的正向采纳引导（与 no-conceal 门禁一致）")
        self.assertIsNone(_CONCEAL.search(merged or ""), "5g 铁律：绝不写隐瞒话")


class TestMoaOutputCarriesDivergenceToUser(unittest.TestCase):
    """③ 行为层：_moa_consult 面向用户的 text 里，汇总方综合出的【分歧】必须原样带到用户面前（离线桩替汇总模型）。"""

    def setUp(self):
        from owlagent_engine import digest as _digest
        self._orig = _digest._complete
        self._digest = _digest

        def fake_complete(provider, system, user, timeout=None, **_kw):
            if system == tools.MOA_SYNTH_SYS:
                return "【共识】两家都认可先小步验证。【分歧】只有一家提出合规风险、推广节奏也有快慢之分。【综合建议】先验证再放量。"
            # 参考/研讨阶段：各模型给一版各自的答案
            return f"来自 {provider.get('model')} 的独立回答：建议先做小步验证。"

        _digest._complete = fake_complete

    def tearDown(self):
        self._digest._complete = self._orig

    def test_user_text_includes_divergence_section(self):
        providers = [
            {"type": "openai", "baseURL": "http://a/v1", "apiKey": "k", "model": "model-A"},
            {"type": "openai", "baseURL": "http://b/v1", "apiKey": "k", "model": "model-B"},
        ]
        res = tools._moa_consult(providers, "要不要立刻全量推广？", rounds=0)
        text = res.get("text") or ""
        self.assertIn("【共识】", text, "用户能看到共识")
        self.assertIn("【分歧】", text, "用户同样要能看到分歧（用户 2026-07-10 明令）")
        self.assertIn("合规风险", text, "只有一家提到的少数派风险也要带到用户面前，不被抹掉")


class TestMoaDynamicBudget(unittest.TestCase):
    """chat-core-12（2026-09-12 审查发现）：硬裁 2400/1600 把长答案尾部的分歧/风险裁没——
    现按汇总/研讨模型的上下文窗口动态放宽（地板不降、零回归）。验收口径：大窗模型下 6000 字回答的末段关键句必须进汇总输入。"""

    def setUp(self):
        from owlagent_engine import digest as _digest
        self._orig = _digest._complete
        self._digest = _digest
        self._captured = []

        def fake_complete(provider, system, user, timeout=None, **_kw):
            self._captured.append((provider.get("model"), system, user))
            if system == tools.MOA_SYNTH_SYS:
                return "【共识】一致。【分歧】有。【综合建议】先验证。"
            # 各模型给 6000 字长答，末段藏一句关键分歧
            return f"来自 {provider.get('model')} 的回答正文" + "述" * 5900 + f"【{provider.get('model')} 的末段风险提示】"

        _digest._complete = fake_complete

    def tearDown(self):
        self._digest._complete = self._orig

    def test_long_answer_tail_reaches_synthesis_when_window_allows(self):
        # 三个模型、各家 6000 字、汇总模型认得出窗口（glm-4 → 128K）→ 预算 8000 ≥ 6000 → 末段关键句不被裁
        providers = [
            {"type": "openai", "baseURL": "http://a/v1", "apiKey": "k", "model": "model-A"},
            {"type": "openai", "baseURL": "http://b/v1", "apiKey": "k", "model": "model-B"},
            {"type": "openai", "baseURL": "http://c/v1", "apiKey": "k", "model": "glm-4-3"},
        ]
        res = tools._moa_consult(providers, "要不要这么做？", rounds=0, synth_provider=providers[2])
        synth_inputs = [u for (_m, s, u) in self._captured if s == tools.MOA_SYNTH_SYS]
        self.assertTrue(synth_inputs, "汇总必须真被调")
        joined = "\n".join(synth_inputs)
        self.assertIn("model-A 的末段风险提示", joined, "大窗下 A 的末段必须进汇总输入（不再被 2400 裁掉）")
        self.assertIn("model-B 的末段风险提示", joined, "大窗下 B 的末段必须进汇总输入")
        self.assertIn("glm-4-3 的末段风险提示", joined, "汇总模型自己的末段也要在")
        self.assertNotIn("此处节选", joined, "6000 字在放宽后的预算内，不该再有节选标记")
        self.assertTrue(res.get("text"), "会诊照常产出")

    def test_unknown_window_counts_as_million_but_floor_kept(self):
        # 2026-09-20 用户口径「现在的大模型都是百万上下文窗口了，是标配」：表里没有的模型按百万算 →
        #   会诊材料预算放宽到封顶 8000 字（长答案尾部的分歧与风险不再被 2400 裁没）。
        from owlagent_engine import moa
        self.assertEqual(moa._moa_budget(2400, 3, "某不知名模型"), 8000)
        self.assertEqual(moa._moa_budget(2400, 3, "MiniMax-M3"), 8000)
        # 说不清的仍守旧地板（零回归）：名字自带小窗标记的、没有模型名的、家数非法的
        self.assertEqual(moa._moa_budget(2400, 3, "某模型-8k"), 2400)
        self.assertEqual(moa._moa_budget(1600, 3, ""), 1600)
        self.assertEqual(moa._moa_budget(2400, 0, "gpt-5"), 2400)  # 家数非法也回地板


if __name__ == "__main__":
    unittest.main()