# -*- coding: utf-8 -*-
"""字数/页数目标族（T125·2026-09-05）：

「不少于 N 字」「14 页 PPT」这类明确的量化目标怎么认、成品怎么按**去记号计字**如实对账、
差额账怎么记怎么清、补页怎么做到「只重排行不改一个正文字」。全离线纯函数，零网络零生图。
"""
import unittest

from owlagent_engine import cli_chat, wordcount


class TestWordTargetMovedIntact(unittest.TestCase):
    """T22 的「认字数」那把尺搬进本族——同一个函数对象，旧断言逐条重跑（搬家零漂移）。"""

    def test_same_object_as_cli_chat(self):
        self.assertIs(wordcount.word_count_target, cli_chat._word_count_target)
        self.assertIs(wordcount.WORD_REQ_RE, cli_chat._WORD_REQ_RE)

    def test_explicit_numbers(self):
        f = wordcount.word_count_target
        self.assertEqual(f(["写一份不少于10000字的方案"]), 10000)
        self.assertEqual(f(["至少 8000 字，要成品"]), 8000)
        self.assertEqual(f(["3000字以上"]), 3000)
        self.assertEqual(f(["不少于1万字"]), 10000)
        self.assertEqual(f(["起码 2.5 万字"]), 25000)

    def test_chinese_numerals(self):
        """chat-core-14（2026-09-12）：中文数字与阿拉伯数字同权触发成品纪律。"""
        f = wordcount.word_count_target
        self.assertEqual(f(["至少一万字"]), 10000)
        self.assertEqual(f(["不少于三千五百字"]), 3500)
        self.assertEqual(f(["两万字以上"]), 20000)
        self.assertEqual(f(["起码十万字"]), 100000)
        self.assertEqual(f(["不少于五千字"]), 5000)
        # 混排与不相关不误报
        self.assertEqual(f(["写详细点"]), 0, "没给数字不触发")
        self.assertEqual(f(["第一页"]), 0, "序号不是字数目标")

    def test_vague_or_none(self):
        f = wordcount.word_count_target
        self.assertEqual(f(["写详细点，别草草了事"]), 0, "模糊要求不算")
        self.assertEqual(f(["你好"]), 0)
        self.assertEqual(f([]), 0)
        self.assertEqual(f([None, 123]), 0, "非字符串一律跳过、绝不炸")

    def test_multiple_take_max(self):
        self.assertEqual(wordcount.word_count_target(["先来个3000字以上的大纲", "正文不少于8000字"]), 8000)


class TestPageCountTarget(unittest.TestCase):
    """页数目标只在同一段话里有 Word / 演示文稿意图时才认——页序号和无关数字不误触。"""

    def test_only_with_document_intent(self):
        f = wordcount.page_count_target
        self.assertEqual(f(["做个14页的PPT"]), 14)
        self.assertEqual(f(["帮我做份 20 页的演示"]), 20)
        self.assertEqual(f(["做个14页的Word"]), 14, "Word 页数目标用于真实页数核对与排版调整")
        self.assertEqual(f(["写一本12页的手册"]), 12)
        self.assertEqual(f(["这个要求有14页"]), 0, "没有文档意图就不认")
        self.assertEqual(f(["ppt 翻到第3页看看"]), 0, "「第 N 页」是序号不是目标")
        self.assertEqual(f(["做个1000页的ppt"]), 0, "1~200 之外一律不认")
        self.assertEqual(f([]), 0)

    def test_multiple_take_max(self):
        self.assertEqual(wordcount.page_count_target(["PPT做20页", "再改成24页幻灯"]), 24)


class TestPlainLen(unittest.TestCase):
    """去记号计字：只去记号、**绝不去正文**（铁律 0）。"""

    def test_strips_marks_only(self):
        md = "# 标题\n\n- **要点**一\n- 要点二\n\n| A | B |\n| --- | --- |\n| 甲 | 乙 |\n"
        # 真正会变成正文的字＝标题(2)+要点一(3)+要点二(3)+表头 AB(2)+单元格 甲乙(2)＝12
        self.assertEqual(wordcount.plain_len(md), len("标题要点一要点二AB甲乙"))
        self.assertEqual(wordcount.plain_len(md), 12)

    def test_keeps_code_body(self):
        # 围栏行删掉，围栏内的代码正文**照计**（那些字真的会进 Word）
        self.assertEqual(wordcount.plain_len("```python\nprint(\"你好\")\n```"), len('print("你好")'))

    def test_link_and_image(self):
        self.assertEqual(wordcount.plain_len("见[官网](http://x)"), 3, "链接只留显示文字")
        self.assertEqual(wordcount.plain_len("![图](a.png)"), 0, "图片整体不计（图不是字）")

    def test_inline_marks_and_quotes(self):
        self.assertEqual(wordcount.plain_len("> 引用一句"), 4)
        self.assertEqual(wordcount.plain_len("1. 第一条"), 3)
        self.assertEqual(wordcount.plain_len("---"), 0)
        self.assertEqual(wordcount.plain_len("~~删~~和`码`"), 3)

    def test_same_ruler_as_manual_plain_text(self):
        # 一段混排 markdown：去记号后应与「手工写出的纯文本去空白」逐字一致（同一把尺自证）
        md = "## 小节\n\n这里是**正文**，还有[链接](http://a)与`代码`。\n\n- 条一\n- 条二\n"
        manual = "小节这里是正文，还有链接与代码。条一条二"
        self.assertEqual(wordcount.plain_len(md), len(manual))

    def test_non_str_is_zero(self):
        self.assertEqual(wordcount.plain_len(None), 0)
        self.assertEqual(wordcount.plain_len(""), 0)


class TestSplitSectionsForPages(unittest.TestCase):
    """确定性补页拆节：只重排行 + 插一行续节标题，原文一行不删、一个字不改。"""

    MD = ("# 报告\n\n"
          + "\n\n".join("## 第%d节\n\n- 要点a\n- 要点b\n- 要点c\n- 要点d\n- 要点e\n- 要点f" % i for i in (1, 2)))

    def test_never_loses_a_char(self):
        out = wordcount.split_sections_for_pages(self.MD, 2)
        self.assertEqual(out.count("（续）"), 2, "补 2 页＝插 2 个续节标题")
        # 非标题行（正文/要点/空行）逐字保序：一行没删、一个字没改
        body_before = [l for l in self.MD.split("\n") if not l.lstrip().startswith("#")]
        body_after = [l for l in out.split("\n") if not l.lstrip().startswith("#")]
        self.assertEqual([l for l in body_before if l.strip()], [l for l in body_after if l.strip()])
        # 字数只涨在新插的续节标题上，正文一个字都没增删
        added = len("第1节（续）") + len("第2节（续）")
        self.assertEqual(wordcount.plain_len(out) - wordcount.plain_len(self.MD), added)

    def test_no_need_is_identity(self):
        self.assertEqual(wordcount.split_sections_for_pages(self.MD, 0), self.MD, "need<=0 逐字节原样返回")
        self.assertEqual(wordcount.split_sections_for_pages(self.MD, -3), self.MD)
        self.assertEqual(wordcount.split_sections_for_pages("", 5), "")

    def test_stops_when_nothing_splittable(self):
        # 每节只有 2 条要点（<4）→ 拆了会把内容拆碎，宁可原样收手（差额由回执如实报）
        md = "## A\n\n- a1\n- a2\n\n## B\n\n- b1\n- b2\n"
        self.assertEqual(wordcount.split_sections_for_pages(md, 5), md)


class TestGapLedger(unittest.TestCase):
    def test_roundtrip_and_copy(self):
        wordcount.clear_doc_gap()
        self.assertEqual(wordcount.doc_gap(), {})
        wordcount.set_doc_gap({"kind": "words", "target": 10000, "actual": 6000})
        g = wordcount.doc_gap()
        self.assertEqual(g["kind"], "words")
        g["target"] = 1  # 改返回值动不到内部账（返回的是副本）
        self.assertEqual(wordcount.doc_gap()["target"], 10000)
        wordcount.clear_doc_gap()
        self.assertEqual(wordcount.doc_gap(), {})

    def test_targets_setters(self):
        wordcount.set_word_target(12000)
        self.assertEqual(wordcount.word_target(), 12000)
        wordcount.set_word_target(-5)
        self.assertEqual(wordcount.word_target(), 0, "负数一律归 0")
        wordcount.set_word_target("坏值")
        self.assertEqual(wordcount.word_target(), 0, "解析不了一律归 0，绝不炸")
        wordcount.set_page_target(14)
        self.assertEqual(wordcount.page_target(), 14)
        wordcount.set_page_target(None)
        self.assertEqual(wordcount.page_target(), 0)

    def test_shortfall_ratio_is_the_only_ruler(self):
        self.assertEqual(wordcount.SHORTFALL_RATIO, 0.92, "与聊天窗自动补写层同值＝同一把尺")


class TestContinueInstruction(unittest.TestCase):
    """续写指令＝「接着往同一份里写」，绝不另起一份、绝不空话凑字。"""

    def test_words(self):
        s = wordcount.continue_instruction({"kind": "words", "target": 10000, "actual": 6000,
                                            "gap": 4000, "name": "行业分析", "path": "成稿-行业分析.md",
                                            "fmt": "docx"})
        for k in ("行业分析", "4000", "append", "成稿-行业分析.md", "不重复", "绝不另起一份"):
            self.assertIn(k, s)

    def test_pages(self):
        s = wordcount.continue_instruction({"kind": "pages", "target": 14, "actual": 11, "gap": 3,
                                            "name": "年度汇报", "path": "成稿-年度汇报.md", "fmt": "pptx"})
        for k in ("年度汇报", "## 小节", "不得与已有页重复", "绝不另起一份"):
            self.assertIn(k, s)

    def test_no_path_still_actionable(self):
        # 落盘失败（没有 path）也要给一句能干活的指令，绝不退化成一句「做不到」
        s = wordcount.continue_instruction({"kind": "words", "target": 8000, "actual": 5000, "gap": 3000})
        self.assertIn("3000", s)
        self.assertNotIn("「」", s)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
