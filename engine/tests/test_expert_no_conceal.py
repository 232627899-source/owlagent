# -*- coding: utf-8 -*-
"""门禁：专家模式把「答前思考结论」并进最终作答 system 时，绝不能写"隐瞒话"（5g 铁律）。

来龙去脉（用户 5g 教训 + 2026-07-04 自主排查）：
  专家模式（多模型会诊 / 循环深度思考）先跑一轮更审慎的思考，把「答前思考结论」注入**最终作答模型**的
  system（_expert_merge_system）。可关键在于：最终作答模型的思考对用户**可见**。若在它的 system 里写
  「不要暴露这是分步思考的产物」这类叮嘱，推理模型会把这句照搬进可见思考里，反而像在刻意隐瞒——
  这正是用户反复强调的 5g 教训（写"防备话"被推理模型照搬进可见思考、反像隐瞒；正解＝一开始就不写、
  只做正向陈述）。何况专家模式本就公开展示 🩺 会诊 / 🧠 深度思考卡片，用户早看得见思考过了，
  根本没什么可隐瞒——写这句既违 5g 又自相矛盾。
  本门禁盯死 _expert_merge_system 注入的 system：
    ① 绝不出现「(不/别/勿)…暴露/透露/隐瞒…(分步/思考/会诊/深度)」这类隐瞒指令；
    ② 仍保留「主要依据」这类正向采纳引导，并把结论本身原样带上；
    ③ 空结论 → caller_system 原样返回（不画蛇添足）。
  谁把隐瞒话加回来，这里当场红灯。
"""
import re
import unittest

from owlagent_engine import agent


# 隐瞒话：negation（不/别/勿）+ reveal/expose/hide（暴露/透露/隐瞒）+ 邻近的思考类名词（分步/思考/会诊/深度）
_CONCEAL = re.compile(r"[不别勿].{0,6}(暴露|透露|隐瞒).{0,12}(分步|思考|会诊|深度)")


class TestExpertNoConceal(unittest.TestCase):
    def test_injected_system_has_no_conceal_instruction(self):
        merged = agent._expert_merge_system("你是助手。", "结论要点：先做A、再做B。")
        hit = _CONCEAL.search(merged or "")
        self.assertIsNone(
            hit,
            "专家模式注入的 system 里绝不能写隐瞒话（5g 铁律：最终作答模型思考对用户可见、"
            "会把这类叮嘱照搬进可见思考反而像隐瞒；且 🩺/🧠 卡片本就公开、无可隐瞒）："
            "命中『{}』\n完整片段：{!r}".format(hit.group(0) if hit else "", merged),
        )

    def test_injected_system_keeps_basis_framing_and_conclusion(self):
        concl = "结论要点：先做A、再做B。"
        merged = agent._expert_merge_system("你是助手。", concl)
        self.assertIn("主要依据", merged, "应保留『把结论作为主要依据』的正向采纳引导")
        self.assertIn(concl, merged, "结论本身应原样注入，供最终作答忠实采纳")
        self.assertTrue(merged.startswith("你是助手。"),
                        "应在原 caller_system 之后追加，不覆盖原 system")

    def test_empty_conclusion_returns_caller_unchanged(self):
        # 空/纯空白结论：不并任何前后缀，caller_system 原样返回（含 None）。
        self.assertEqual(agent._expert_merge_system("原样。", ""), "原样。")
        self.assertEqual(agent._expert_merge_system("原样。", "   "), "原样。")
        self.assertIsNone(agent._expert_merge_system(None, "   "))


if __name__ == "__main__":
    unittest.main()
