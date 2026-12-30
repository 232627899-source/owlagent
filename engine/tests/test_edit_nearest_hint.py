# -*- coding: utf-8 -*-
"""改文档时 find 一处都没对上：回执附上最像的那一两处（2026-09-27 云端自检 F-14：只回「命中 0 段」，模型只能反复试）。钉死：
① Word：差一个字的 find → 回执点出第几段 + 原文片段 + 相似度；其余改动照常生效、互不连累；
② 纯文本按行、PPT 按文本框同样给；
③ 全文都对不上 → 如实不给线索（不瞎指）；命中多处（不唯一）时不给「最像的」（那是另一种错）；
④ 长段落里零散的常用字凑不出虚高的分：只有真有一截重合的地方才算。"""
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import docedit_ops as O  # noqa: E402


def _docx(paras):
    from docx import Document

    d = Document()
    for t in paras:
        d.add_paragraph(t)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


PARAS = ["世昌农牧集团成立于 1998 年，总部在江苏如皋。", "主营水产饲料、动保与养殖服务。", "样本内容到此结束。"]


class TestNearestHint(unittest.TestCase):
    def test_docx_one_char_off_points_at_the_right_paragraph(self):
        r = O.edit_docx(_docx(PARAS), [
            {"op": "replace_text", "find": "样本内容到此结束。", "text": "样本内容到此为止。"},
            {"op": "replace_text", "find": "主营水产饲料、动保与养值服务。", "text": "主营水产饲料。"},
        ])
        self.assertEqual(r["applied"], ["replace_text（第 3 段）"], "对上的那条照常生效，回执写明改在第几段（本机自检 F-13）")
        self.assertEqual(len(r["failed"]), 1)
        msg = r["failed"][0]
        self.assertIn("没找到", msg, "一处都没找到就说没找到（与删除、插入同一句·2026-09-27 本机自检 F-06）")
        self.assertIn("最像的是：第 2 段「主营水产饲料、动保与养殖服务。", msg)
        self.assertRegex(msg, r"相似 \d+%")

    def test_nothing_alike_gives_no_hint(self):
        r = O.edit_docx(_docx(PARAS), [{"op": "replace_text", "find": "这一句在文档里根本不存在，用来试失败提示。", "text": "x"}])
        self.assertNotIn("最像的是", r["failed"][0], "全文都对不上就不瞎指")
        self.assertIn("先 read_file 读原文", r["failed"][0], "但要指一条路：先读原文照抄（2026-09-27 本机自检 F-06）")

    def test_ambiguous_match_is_not_a_nearest_case(self):
        r = O.edit_docx(_docx(["同一句话。", "同一句话。"]), [{"op": "replace_text", "find": "同一句话。", "text": "x"}])
        self.assertIn("对上了 2 段", r["failed"][0])
        self.assertNotIn("最像的是", r["failed"][0])

    def test_sentence_buried_in_a_long_paragraph_is_still_found(self):
        long_para = "公司简介：" + "本段介绍公司的发展历程与组织架构，内容较长。" * 12 + "主营水产饲料、动保与养殖服务。" + "其余内容从略。" * 10
        r = O.edit_docx(_docx([long_para, "结尾。"]), [{"op": "replace_text", "find": "主营水产饲料、动保与养值服务。", "text": "x"}])
        self.assertIn("最像的是：第 1 段「", r["failed"][0], "藏在长段落中间的那句也认得出（只拿附近一小段算相似度）")
        self.assertIn("主营水产饲料、动保与养殖服务", r["failed"][0])

    def test_scattered_common_characters_do_not_count(self):
        long_para = "的是了在有和就也都不这为我他们你们它们" * 20
        r = O.edit_docx(_docx([long_para, "季度复盘"]), [{"op": "replace_text", "find": "是我们的年度目标", "text": "x"}])
        self.assertNotIn("第 1 段", r["failed"][0], "零散常用字凑不出虚高的分")

    def test_plain_text_by_line_and_pptx_by_text_frame(self):
        r = O.edit_text("第一行\n客户名单：甲、乙、丙\n第三行", [{"op": "replace_text", "find": "客户名单：甲、乙、丁", "text": "x"}])
        self.assertIn("最像的是：第 2 行「客户名单：甲、乙、丙」", r["failed"][0])
        from pptx import Presentation
        from pptx.util import Inches

        prs = Presentation()
        s = prs.slides.add_slide(prs.slide_layouts[5])
        tb = s.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
        tb.text_frame.text = "年度目标：营收增长 20%"
        buf = io.BytesIO()
        prs.save(buf)
        r2 = O.edit_pptx(buf.getvalue(), [{"op": "replace_text", "find": "年度目标：营收增长 25%", "text": "x"}])
        self.assertIn("最像的是：", r2["failed"][0])
        self.assertIn("年度目标：营收增长 20%", r2["failed"][0])


if __name__ == "__main__":
    unittest.main()
