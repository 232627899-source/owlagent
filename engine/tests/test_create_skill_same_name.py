# -*- coding: utf-8 -*-
"""存技能时「同名的会更新那一份」要让模型知道（2026-09-26 云端自检：同一技能被对话存了两三遍）。
系统那头已改成同名同类、正在用的就更新已有那一份（旧版本进版本记录）；模型这头钉死：
① 工具说明写明同名会更新、要另起一个就换名字；② 回执不再只说「存成技能」，写明同名会更新、旧版能退回。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


class TestCreateSkillSameName(unittest.TestCase):
    def test_schema_tells_the_model_same_name_updates(self):
        desc = tools.TOOLS["create_skill"]["description"]
        self.assertIn("同名的技能已经有了就更新那一份", desc)
        self.assertIn("换个名字", desc)

    def test_receipt_says_same_name_updates_and_old_version_kept(self):
        out = tools.tool_create_skill({"name": "周报", "prompt": "先列数字再写结论"})
        text = _text(out)
        self.assertIn("同名", text)
        self.assertIn("版本记录", text)
        self.assertEqual(out["side"]["skill"]["name"], "周报", "登记的内容照旧交给系统")

    def test_missing_prompt_still_refuses(self):
        self.assertIn("没能创建技能", _text(tools.tool_create_skill({"name": "周报"})))


if __name__ == "__main__":
    unittest.main()
