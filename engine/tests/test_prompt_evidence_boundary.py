import unittest

from owlagent_engine import prompt


class TestPromptEvidenceBoundary(unittest.TestCase):
    """统计题只能报告已知证据，未知的交集和分母必须继续保持未知。"""

    def test_rule_is_in_full_prompt(self):
        system = prompt.build_system_prompt(exposed_tools=[])
        self.assertIn(prompt.EVIDENCE_BOUNDARY_RULE, system)
        self.assertIn("不得把不同口径的总数、去重数、截图数自行相加", system)
        self.assertIn("必须原样保留「未知 / 无法确定」", system)

    def test_rule_is_in_fast_lane_prompt(self):
        stable, volatile = prompt.build_system_prompt_parts(fast_lane=True)
        self.assertIn(prompt.EVIDENCE_BOUNDARY_RULE, stable)
        self.assertNotIn("947到1041", stable + volatile)


if __name__ == "__main__":
    unittest.main()
