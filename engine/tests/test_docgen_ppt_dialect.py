# -*- coding: utf-8 -*-
"""docs-ppt-20（2026-09-12 审查发现）：PPT 专用方言（版式：/小结：/```chart/数值｜说明）转成 Word 时
不能原样漏成正文——版式行丢弃、小结渲成引用块、chart 块转数据表、数值行加粗数值；转不动的一个字不丢。"""
import io
import json
import os
import sys
import unittest
import zipfile
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import docgen as G  # noqa: E402


def _all_xml_parts_well_formed(data: bytes):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for n in z.namelist():
            if n.endswith(".xml") or n.endswith(".rels"):
                try:
                    ET.fromstring(z.read(n))
                except ET.ParseError as e:
                    return False, f"{n}: {e}"
    return True, None


def _part_text(data: bytes, needle: str) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for n in z.namelist():
            if needle in n:
                return z.read(n).decode("utf-8")
    return ""


class TestPptDialectToDocx(unittest.TestCase):
    MD = (
        "# 演示标题\n\n"
        "## 第一节\n\n"
        "版式：中心辐射\n"
        "- 82.6% ｜ 转化率提升\n"
        "\n"
        "小结：从人治到系统治\n\n"
        "```chart\n"
        "标题: 季度对比\n"
        "类别: 一季度,二季度\n"
        "收入: 100,150\n"
        "```\n"
    )

    def test_dialect_all_converted_nothing_leaks(self):
        data = G.markdown_to_docx("演示标题", self.MD)
        ok, bad = _all_xml_parts_well_formed(data)
        self.assertTrue(ok, f"成品必须良构：{bad}")
        text = _part_text(data, "word/document.xml")
        self.assertNotIn("版式：", text, "「版式：」指令行必须丢弃（不渲成正文）")
        self.assertIn("小结：从人治到系统治", text, "小结行内容必须进引用块（不丢）")
        self.assertIn("82.6%", text)
        self.assertIn("转化率提升", text)
        self.assertIn("<w:b/>", text, "数值部分必须加粗")
        self.assertIn("季度对比", text, "chart 的标题要如实现成一段")
        self.assertIn("一季度", text, "chart 类别进表格")
        self.assertIn("150", text, "chart 数值进表格")
        self.assertNotIn("```", text, "围栏记号绝不渲成字面")

    def test_invalid_chart_falls_back_to_code_nothing_lost(self):
        # 解析不出有效系列的 chart 块：退回代码渲染，一个字不丢（兜底防丢内容）
        md = "```chart\n这段不是有效图表语法\n```\n"
        data = G.markdown_to_docx("x", md)
        text = _part_text(data, "word/document.xml")
        self.assertIn("这段不是有效图表语法", text, "无效 chart 块退回代码渲染、原文一字不丢")

    def test_pdf_blocks_same_dialect(self):
        """PDF 侧（块级断言，PDF 渲成图没法抠文字）：版式行丢弃、小结进引用块、chart 进表格块、数值行加粗。"""
        from owlagent_engine import pdfgen
        blocks = pdfgen._parse_blocks(self.MD)
        kinds = [b["t"] for b in blocks]
        joined = "\n".join(str(b.get("text", "")) + json.dumps(b.get("rows", []), ensure_ascii=False) for b in blocks)
        self.assertNotIn("版式", joined, "PDF 里「版式：」指令行必须丢弃")
        self.assertIn("quote", kinds, "小结必须进引用块")
        self.assertIn("小结：从人治到系统治", joined)
        self.assertIn("table", kinds, "chart 必须转成表格块")
        self.assertIn("季度对比", joined)
        self.assertIn("**82.6%**", joined, "数值行必须加粗（PDF 行内 **粗** 由既有行内记号渲染）")
        self.assertNotIn("```", joined, "围栏记号绝不进块")


if __name__ == "__main__":
    unittest.main()
