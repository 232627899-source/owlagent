"""2026-09-24 自检 P13：「新增技能」的格式要求交给系统——保存时自动去掉 * # 这类记号、合并空行（模型不用再背格式）；
「自评不到 95 分重做」没法核实，改成回执列出按标准还没写到的几段（只提醒、不挡保存）。"""
import unittest

from owlagent_engine import tools
from owlagent_engine.sidetools import clean_skill_text, missing_skill_sections


class TestSkillTextClean(unittest.TestCase):
    def test_marks_removed_blank_lines_merged(self):
        src = "## 定位\n\n**你是**品牌文案官，不是**通用助手**。\n\n* 第一步：问清对象\n*   第二步：写开头\n\n### 约束\n不说「保证」。"
        self.assertEqual(clean_skill_text(src), "定位\n你是品牌文案官，不是通用助手。\n第一步：问清对象\n第二步：写开头\n约束\n不说「保证」。")

    def test_math_and_code_untouched(self):
        self.assertEqual(clean_skill_text("容量按 2**10 算，面积 = 3*4"), "容量按 2**10 算，面积 = 3*4", "算式里的星号不当记号")
        self.assertEqual(clean_skill_text("a**b**c"), "a**b**c", "紧挨着字母的不当粗体")
        self.assertEqual(clean_skill_text("#话题标签 不是标题"), "#话题标签 不是标题", "井号后面没空格的不是标题记号")

    def test_receipt_lists_missing_sections_without_blocking(self):
        out = tools.tool_create_skill({"name": "周报", "prompt": "## 流程\n每周五汇总本周进展，按 **三段** 写。"})  # 登记表里要授权才暴露：直调实现
        text, side = out["text"], out["side"]
        self.assertIn("已把「周报」存成技能", text, "照样保存（只提醒、不挡）")
        self.assertIn("还没写到", text)
        self.assertIn("定位", text)
        self.assertEqual(side["skill"]["prompt"], "流程\n每周五汇总本周进展，按 三段 写。", "存下的是清洗后的正文")

    def test_complete_skill_no_nag(self):
        full = "定位 使命 能力 不做 输入 识别 流程 判断 输出 适配 纠偏 约束 使用方式"
        self.assertEqual(missing_skill_sections(full), [])
        text = tools.tool_create_skill({"name": "全", "prompt": full})["text"]
        self.assertNotIn("还没写到", text, "写全了就不多嘴")


if __name__ == "__main__":
    unittest.main()
