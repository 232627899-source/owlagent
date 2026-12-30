# -*- coding: utf-8 -*-
"""docsplit：文档拆分（Excel 按列分组拆、PDF 按页拆、Word 按章节拆）。
离线、确定：造小样本文件 → 拆分 → 用解析器读回校验「每组内容对、不丢内容、拆不出如实报」。
铁律：原样切分（绝不丢/不改写）；拆不出（没这列/没有章节/页码越界）如实拒。"""
import io
import os
import tempfile
import unittest

from owlagent_engine import docsplit as S


def _mk_xlsx(path, header, rows):
    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(header)
    for r in rows:
        ws.append(r)
    wb.save(path)


def _mk_pdf(path, page_texts):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(path, pagesize=A4)
    for t in page_texts:
        c.drawString(72, 700, t)
        c.showPage()
    c.save()


class TestSplitExcel(unittest.TestCase):
    def test_split_by_column_groups(self):
        """按「地区」列拆：每个地区一份、表头原样、各行归对组。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "销量.xlsx")
            _mk_xlsx(p, ["地区", "产品", "销量"], [
                ["华东", "苹果", 10], ["华北", "苹果", 5], ["华东", "香蕉", 20],
            ])
            parts, skipped = S.split_excel_by_column(p, "地区", "销量")
            self.assertEqual(skipped, 0)
            self.assertEqual(len(parts), 2, "应拆出华东、华北两份")
            names = [n for n, _ in parts]
            self.assertIn("华东", names) and self.assertIn("华北", names)
            # 华东那份应有 2 行数据、华北 1 行
            import openpyxl
            for name, data in parts:
                wb = openpyxl.load_workbook(io.BytesIO(data))
                ws = wb.active
                rows = [[c for c in r] for r in ws.iter_rows(values_only=True) if any(c is not None for c in r)]
                flat = [str(c) for r in rows for c in r if c is not None]
                if name == "华东":
                    self.assertIn("香蕉", flat)
                    self.assertIn("销量", flat, "表头要保留（地区/产品/销量 列名都在）")
                    self.assertIn("地区", flat)

    def test_split_by_column_letter(self):
        """列号（A/B/C）也能定位列。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "t.xlsx")
            _mk_xlsx(p, ["地区", "销量"], [["华东", 10], ["华北", 5]])
            parts, _ = S.split_excel_by_column(p, "A", "t")
            self.assertEqual(len(parts), 2)

    def test_missing_column_returns_empty(self):
        """没这列 → 返回空（调用方如实拒），绝不硬拆。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "t.xlsx")
            _mk_xlsx(p, ["产品", "销量"], [["苹果", 10]])
            parts, _ = S.split_excel_by_column(p, "不存在的列", "t")
            self.assertEqual(parts, [])

    def test_empty_key_rows_skipped_counted(self):
        """分组列为空的行：跳过且如实计数（不静默丢）。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "t.xlsx")
            _mk_xlsx(p, ["地区", "销量"], [["华东", 10], ["", 99], ["华北", 5]])
            parts, skipped = S.split_excel_by_column(p, "地区", "t")
            self.assertEqual(skipped, 1, "空分组行要如实计数")
            self.assertEqual(len(parts), 2)


class TestSplitPdf(unittest.TestCase):
    def test_split_by_per_pages(self):
        """每 2 页拆一份：5 页 → 3 份（2+2+1），页数对、原版式保留。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "d.pdf")
            _mk_pdf(p, ["p1", "p2", "p3", "p4", "p5"])
            parts, total = S.split_pdf(p, per_pages=2)
            self.assertEqual(total, 5)
            self.assertEqual(len(parts), 3, "5 页每 2 页一份 → 3 份")
            from pypdf import PdfReader
            counts = [len(PdfReader(io.BytesIO(data)).pages) for _, data in parts]
            self.assertEqual(counts, [2, 2, 1], "分段页数必须是 2/2/1")

    def test_split_by_ranges(self):
        """按页码段拆：1-2,3-5 → 两份，页数 2/3。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "d.pdf")
            _mk_pdf(p, ["p1", "p2", "p3", "p4", "p5"])
            parts, total = S.split_pdf(p, ranges="1-2,3-5")
            self.assertEqual(len(parts), 2)
            from pypdf import PdfReader
            counts = [len(PdfReader(io.BytesIO(data)).pages) for _, data in parts]
            self.assertEqual(counts, [2, 3])

    def test_ranges_out_of_bounds_rejected(self):
        """页码完全越界 → 返回空（调用方如实拒）。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "d.pdf")
            _mk_pdf(p, ["p1", "p2"])
            parts, total = S.split_pdf(p, ranges="50-99")
            self.assertEqual(parts, [], "完全越界的范围绝不硬拆")


class TestSplitWord(unittest.TestCase):
    def test_split_by_heading(self):
        """按一级标题拆：每章一份、正文在对应章里、前言并进第一章。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "手册.md")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("前言 INTRO\n\n# 第一章\n第一章正文 CH1\n\n# 第二章\n第二章正文 CH2\n")
            parts, pre = S.split_word_by_heading(p, "手册")
            self.assertEqual(len(parts), 2, "两个一级标题 → 拆成 2 份")
            self.assertTrue(pre, "有前言应标记并进第一章")
            from docx import Document
            ch1 = "\n".join(par.text for par in Document(io.BytesIO(parts[0][1])).paragraphs)
            ch2 = "\n".join(par.text for par in Document(io.BytesIO(parts[1][1])).paragraphs)
            self.assertIn("CH1", ch1) and self.assertIn("INTRO", ch1)  # 前言并进第一章
            self.assertIn("CH2", ch2)
            self.assertNotIn("CH1", ch2, "章节内容绝不能串")

    def test_no_heading_returns_empty(self):
        """没有一级标题 → 返回空（调用方如实拒）。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "plain.md")
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("整篇没有标题的正文，一段接一段。")
            parts, _ = S.split_word_by_heading(p, "x")
            self.assertEqual(parts, [], "没有一级标题绝不硬拆")


if __name__ == "__main__":
    unittest.main()
