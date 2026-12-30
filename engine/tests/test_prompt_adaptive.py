# -*- coding: utf-8 -*-
"""自适应提示档位只减少重复规矩，不改变工具调用和安全底线。"""

import os
import unittest

from owlagent_engine import agent
from owlagent_engine import prompt


class TestAdaptivePrompt(unittest.TestCase):
    def test_profile_can_be_selected_by_model_or_override(self):
        self.assertEqual(agent._prompt_profile({"model": "gpt-5"}), "adaptive")
        self.assertEqual(agent._prompt_profile({"model": "qwen2.5"}), "adaptive")
        self.assertEqual(agent._prompt_profile({"model": "legacy-model"}), "legacy")
        old = os.environ.get("OWLAGENT_PROMPT_PROFILE")
        try:
            os.environ["OWLAGENT_PROMPT_PROFILE"] = "adaptive"
            self.assertEqual(agent._prompt_profile({"model": "legacy-model"}), "adaptive")
            os.environ["OWLAGENT_PROMPT_PROFILE"] = "legacy"
            self.assertEqual(agent._prompt_profile({"model": "gpt-5"}), "legacy")
        finally:
            if old is None:
                os.environ.pop("OWLAGENT_PROMPT_PROFILE", None)
            else:
                os.environ["OWLAGENT_PROMPT_PROFILE"] = old

    def test_adaptive_prompt_is_smaller_and_keeps_boundaries(self):
        legacy = prompt.build_system_prompt(
            model="gpt-5", exposed_tools={"web_search", "web_fetch", "coding_plan"}, rule_packs=[]
        )
        adaptive = prompt.build_system_prompt(
            model="gpt-5", exposed_tools={"web_search", "web_fetch", "coding_plan"}, rule_packs=[], prompt_profile="adaptive"
        )
        self.assertLess(len(adaptive), len(legacy) * 0.65)
        self.assertIn("用户本轮明确目标", adaptive)
        self.assertIn("拿不到正文就必须明说", adaptive)
        self.assertIn("数字与集合的证据边界", adaptive)
        self.assertNotIn("统一应答协议·每次实质性回答都要走", adaptive)


if __name__ == "__main__":
    unittest.main()
