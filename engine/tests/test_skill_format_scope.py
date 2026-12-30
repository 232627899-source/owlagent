# -*- coding: utf-8 -*-
"""技能里的输出格式要求只管聊天文字、不管文件排版（2026-09-25·自检 F-08 冲突 C）。

报告：某技能要求「输出不带 * # 和空行」（那是给人复制进指令框的纯文字），而做 Word / PDF 要靠 content 里的 # 分级出标题——
两条规矩真打架时模型只能猜，猜错了文件的分级标题就全丢了。钉的是：先后表里写明这条的管辖范围，且写在每轮都在的统一应答协议里。
"""
import unittest

from owlagent_engine import tools  # noqa: F401  先 tools：引擎模块互相引用，反过来先导子模块会循环导入
from owlagent_engine import prompt as P


class SkillFormatScopeTest(unittest.TestCase):
    def test_技能的格式要求只管聊天文字_不管文件排版(self):
        rp = P.RESPONSE_PROTOCOL
        self.assertIn("技能里对输出格式的要求（如不用 * # 空行）只管你在聊天里直接给的文字", rp)
        self.assertIn("做文件时 content 里的 Markdown 标记是给文件排版用的", rp)
        self.assertLess(rp.index("【规矩打架时听谁的】"), rp.index("技能里对输出格式的要求"), "写在先后表那一段里")


if __name__ == "__main__":
    unittest.main()
