# -*- coding: utf-8 -*-
"""2026-09-28 两份云端自检（中转站模型 + 另一家模型）——引擎这一侧：
① 只写了文件名、工作区里却不止一份同名文件（根目录一份、子文件夹里一份）：读 / 写 / 改文件与改文档的回执第一行写明这次用的是哪一份、
   另外还有哪几份（AI 以为改的是「自检临时」里那份，其实动的是根目录那份）；只有一份、路径带目录、系统夹里的同名文件都不说；
② 技能检查认出「工具 / 插件」后面紧跟的陌生英文名（「调用第三方工具ChatGPT与Claude」），格式名、语言名不算；
③ 检查系统本身的一轮：手上有 search_knowledge 时说明知识库资料没预先带进来（后端同一条件下不预取）；
④ 步骤计划跳步：回执写明各步现在的状态、下一步怎么调。"""
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import prompt, roundreset, sidetools
from tests.test_000_suite_guard import fresh_plan_state


def _text(out):
    return out.get("text") if isinstance(out, dict) else (out[0] if isinstance(out, tuple) else str(out))


class TestSameNameNote(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_g1_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        tools._FILE_STATE.clear()
        tools._READ_SERVED.clear()
        for rel in ("测试表格.md", os.path.join("自检临时", "测试表格.md"), os.path.join("_系统记录", "测试表格.md")):
            full = os.path.join(self.tmp, rel)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "w", encoding="utf-8") as fh:
                fh.write("甲方负责供货。\n")

    def tearDown(self):
        roundreset.reset_round_state()
        tools._FILE_STATE.clear()
        tools._READ_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_read_names_which_copy(self):
        out = _text(tools.tool_read_file({"path": "测试表格.md"}))
        first = out.splitlines()[0]
        self.assertIn("工作区里不止一份「测试表格.md」——这次读的是工作区根目录这份", first, "第一行就写明")
        self.assertIn("「自检临时/测试表格.md」", first)
        self.assertNotIn("_系统记录", first, "系统夹里的不算")
        self.assertIn("甲方负责供货", out, "内容照读")

    def test_path_with_folder_or_single_copy_says_nothing(self):
        self.assertNotIn("不止一份", _text(tools.tool_read_file({"path": "自检临时/测试表格.md"})), "路径写全了就不说")
        os.remove(os.path.join(self.tmp, "自检临时", "测试表格.md"))
        tools._READ_SERVED.clear()
        self.assertNotIn("不止一份", _text(tools.tool_read_file({"path": "测试表格.md"})), "只有一份就不说")

    def test_write_edit_and_edit_document(self):
        e = _text(tools.tool_edit_file({"path": "测试表格.md", "old": "甲方负责供货。", "new": "乙方负责供货。"}))
        self.assertTrue(e.startswith("（注意：工作区里不止一份「测试表格.md」——这次改的是工作区根目录这份"), e[:80])
        d = _text(tools.tool_edit_document({"path": "测试表格.md", "operations": [{"op": "replace_text", "find": "乙方", "text": "丙方"}]}))
        self.assertTrue(d.startswith("（注意：工作区里不止一份「测试表格.md」——这次改的是"), d[:80])
        tools._FILE_STATE.clear()
        w = _text(tools.tool_write_file({"path": "测试表格.md", "content": "重写的内容。"}))
        self.assertTrue(w.startswith("（注意：工作区里不止一份「测试表格.md」——这次写的是"), w[:80])
        with open(os.path.join(self.tmp, "自检临时", "测试表格.md"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "甲方负责供货。\n", "子文件夹那份一个字没动")

    def test_failed_edit_still_says(self):
        e = _text(tools.tool_edit_file({"path": "测试表格.md", "old": "根本不存在的一句", "new": "x"}))
        self.assertIn("不止一份「测试表格.md」", e, "改错了份往往正是失败的原因：失败也说")


class TestSkillToolAfter(unittest.TestCase):
    def test_names_after_tool_word(self):
        refs = "".join(sidetools.skill_foreign_refs("写文案时调用第三方工具ChatGPT与Claude 各写一版。"))
        self.assertIn("这里没有的工具 ChatGPT、Claude", refs)

    def test_own_tools_and_format_words_not_flagged(self):
        self.assertEqual(sidetools.skill_foreign_refs("先用工具 make_image 出图，再用插件 Excel 导出表格，最后用工具 Python 算一下。"), [])


class TestMetaTurnKbNote(unittest.TestCase):
    def tearDown(self):
        prompt.set_meta_turn([])

    def _volatile(self, text, tools_on):
        prompt.set_meta_turn([{"role": "user", "content": text}])
        return prompt.build_system_prompt_parts(exposed_tools=tools_on)[1]

    def test_only_when_meta_turn_and_search_tool_in_hand(self):
        self.assertIn(prompt.META_TURN_KB_NOTE, self._volatile("帮我自检一下系统，逐项测一遍", {"search_knowledge", "read_file"}))
        self.assertNotIn(prompt.META_TURN_KB_NOTE, self._volatile("帮我自检一下系统", {"read_file"}), "手上没有查知识库的工具：不说")
        self.assertNotIn(prompt.META_TURN_KB_NOTE, self._volatile("客户嫌贵怎么回应", {"search_knowledge"}), "平常的业务问题：不说")


class TestPlanOrderNote(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_g1_plan_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        fresh_plan_state(self)

    def tearDown(self):
        tools._CODING_PLAN.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_skip_step_gets_snapshot_and_next_call(self):
        tools.tool_coding_plan({"action": "set", "steps": ["读原文", "改第一节", "改第二节", "读回核对", "交付"]})
        out = tools.tool_coding_plan({"action": "doing", "index": 2})
        self.assertIn("第 1 步还在 doing", out)
        self.assertIn("coding_plan(action=done, index=1)", out)
        self.assertIn("现在各步：1 进行中、2 进行中、3 待办、4 待办、5 待办", out)
        self.assertNotIn("现在各步", tools.tool_coding_plan({"action": "done", "index": 2}), "正常打卡的回执不变")


if __name__ == "__main__":
    unittest.main()
