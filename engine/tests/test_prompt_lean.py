"""自适应提示的通道隔离、按需规则和调用前缀回归。"""
import unittest
from unittest.mock import patch

from owlagent_engine import prompt as P, tools


class TestLeanPrompt(unittest.TestCase):
    def parts(self, names, **kwargs):
        return P.build_system_prompt_parts(prompt_profile="adaptive", model="gpt-5", exposed_tools=names, **kwargs)

    def test_quick_path_escapes_without_legacy_workflow(self):
        stable, extra = self.parts(set(tools.TOOLS), fast_lane=True, caller_system="精算师",
                                   conversation_files=[{"name": "预算.xlsx"}], media_block="视频工具清单", rule_packs=["ppt"])
        for text in (P.FAST_LANE_ESCALATION_MARK, P.EVIDENCE_BOUNDARY_RULE, P.EXTERNAL_DATA_RULE, "精算师"):
            self.assertIn(text, stable)
        for text in (P.RESPONSE_PROTOCOL, "coding_plan", "find_kp_contacts", "make_document", "read_file", "视频工具清单"):
            self.assertNotIn(text, stable + extra)
        self.assertIn("预算.xlsx", extra)
        self.assertLess(len(stable), 1100)

    def test_plain_stays_strict(self):
        stable, extra = self.parts(set(tools.TOOLS), fast_lane="plain", caller_system="只输出 JSON",
                                   skills_block="不应混入", memory_block="不应混入")
        self.assertEqual(stable, P.PLAIN_TEXT_NOTE + "\n\n只输出 JSON")
        self.assertNotIn("不应混入", extra)
        self.assertIn("gpt-5", extra)

    def test_no_schema_echo_or_forced_plan(self):
        stable, _ = self.parts({"coding_plan", "load_tools", "web_fetch", "custom_mcp"}, caller_system="研究员")
        self.assertIn("load_tools", stable)
        self.assertNotIn("coding_plan", stable)
        self.assertNotIn("两步以上", stable)
        self.assertNotIn("custom_mcp", stable)
        self.assertIn("授权", stable)
        self.assertIn("成功回执", stable)
        self.assertIn(P.EXTERNAL_DATA_RULE, stable)
        self.assertNotIn("find_kp_contacts", stable)
        other, _ = self.parts({"load_tools", "coding_plan", "other_mcp"}, caller_system="研究员")
        self.assertEqual(stable, other)

    def test_files_and_preferences_use_available_tools(self):
        context = dict(memory_block="【交付偏好】默认成 docx·存桌面·首次",
                       conversation_files=[{"name": "摘要.md"}, {"name": "摘要.md"}, {"name": "细节.pdf"}])
        stable, extra = self.parts(set(), **context)
        self.assertEqual(extra.count("摘要.md"), 1)
        self.assertIn("细节.pdf", extra)
        for text in ("read_file", "make_document", "transform_document", "coding_plan", "load_tools", "forget"):
            self.assertNotIn(text, stable + extra)
        _, extra = self.parts(iter(["transform_document", "make_document", "forget"]), **context)
        self.assertNotIn("read_file", extra)
        for text in ("transform_document", "source_path", 'format="docx"', 'save_to="桌面"', "自动出文件", "forget"):
            self.assertIn(text, extra)

    def test_long_manual_inline_only_when_lookup_unavailable(self):
        for key, tool, detail in (("ppt", "make_document", "target_pages"), ("coding", "edit_file", "密钥"),
                                  ("scrape", "browser", "隐私")):
            with self.subTest(key=key):
                body = P._RULE_PACKS[key]["text"].strip()
                names = {tool, "load_rules"}
                stable, extra = self.parts(names, rule_packs=[key], media_block="媒体能力")
                self.assertEqual(stable, self.parts(names, rule_packs=[])[0])
                self.assertNotIn(body, extra)
                self.assertIn(detail, extra)
                self.assertIn('load_rules(name="' + key + '")', extra)
                self.assertIn(body, P.load_rule_text(key))
                self.assertEqual("媒体能力" in extra, key == "coding")
                _, fallback = self.parts({tool}, rule_packs=[key])
                self.assertIn(body, fallback)

    def test_skill_and_memory_retrieval_remain_available(self):
        with patch.dict(P._ON_DEMAND_MEMORY, {"联系人": {"text": "通讯录内容", "note": "个人信息"}}, clear=True), \
             patch.dict(P._ON_DEMAND_SKILLS, {"算账": "核对账目过程"}, clear=True):
            stable, extra = self.parts(iter(["load_rules"]), skills_block="算账", expert_block="专家结论")
            self.assertIn("算账", extra)
            self.assertIn("专家结论", extra)
            self.assertIn("记忆：联系人", extra)
            _, backup = self.parts(set())
            for key, expected in (("记忆：联系人", "通讯录内容"), ("技能：算账", "核对账目过程")):
                self.assertNotIn(expected, stable + extra)
                self.assertIn(expected, P.load_rule_text(key))
            # 缺少按需读取工具时，技能仍可直接使用，私密资料不能因工具缺失被自动发送。
            self.assertIn("核对账目过程", backup)
            self.assertNotIn("通讯录内容", backup)
            self.assertNotIn("记忆：联系人", backup)
