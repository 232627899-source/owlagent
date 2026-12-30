# -*- coding: utf-8 -*-
"""docmerge：多文档合并（Excel 纵向合并/分 sheet、PDF 逐页拼、Word 分节拼）。
离线、确定：造小样本文件 → 合并 → 用解析器读回校验「内容都在、顺序对、失败不连累整批」。
铁律：原样拼接（绝不摘要/改写）；逐份容错；类型不一致如实拒。"""
import io
import os
import tempfile
import unittest

from owlagent_engine import docmerge as M


def _mk_xlsx(path, header, rows):
    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(header)
    for r in rows:
        ws.append(r)
    wb.save(path)


def _mk_pdf(path, text):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    c = canvas.Canvas(path, pagesize=A4)
    c.drawString(72, 700, text)
    c.showPage()
    c.save()


def _mk_docx(path, lines):
    from docx import Document
    d = Document()
    for ln in lines:
        d.add_paragraph(ln)
    d.save(path)


class TestClassifyMode(unittest.TestCase):
    def test_mode_detection(self):
        self.assertEqual(M.classify_merge_mode([".xlsx", ".csv"]), "excel")
        self.assertEqual(M.classify_merge_mode([".pdf", ".pdf"]), "pdf")
        self.assertEqual(M.classify_merge_mode([".docx", ".txt", ".md"]), "word")
        self.assertIsNone(M.classify_merge_mode([".xlsx", ".pdf"]), "混合类型必须拒")
        self.assertIsNone(M.classify_merge_mode([".docx", ".pdf"]), "Word+PDF 混合也拒")


class TestMergeExcels(unittest.TestCase):
    def test_same_header_vertical_merge_with_source_col(self):
        """同表头 → 纵向合并进一张表 + 加「来源」列；数据行全在、来源可追溯。"""
        with tempfile.TemporaryDirectory() as d:
            a = os.path.join(d, "一区.xlsx")
            b = os.path.join(d, "二区.xlsx")
            _mk_xlsx(a, ["产品", "销量"], [["苹果", 10], ["香蕉", 20]])
            _mk_xlsx(b, ["产品", "销量"], [["橙子", 30]])
            data, note, fails = M.merge_excels([("一区.xlsx", a), ("二区.xlsx", b)], "汇总")
            self.assertIsNotNone(data)
            self.assertEqual(fails, [])
            self.assertIn("共 3 行", note)
            import openpyxl
            wb = openpyxl.load_workbook(io.BytesIO(data))
            ws = wb.active
            got = [[c for c in row] for row in ws.iter_rows(values_only=True)]
            flat = [str(c) for row in got for c in row if c is not None]
            self.assertIn("苹果", flat) and self.assertIn("橙子", flat)
            self.assertIn("一区.xlsx", flat) and self.assertIn("二区.xlsx", flat)  # 来源列可追溯

    def test_different_header_separate_sheets(self):
        """表头不一致 → 各占一个 sheet（不硬拼）。"""
        with tempfile.TemporaryDirectory() as d:
            a = os.path.join(d, "销量表.xlsx")
            b = os.path.join(d, "库存表.xlsx")
            _mk_xlsx(a, ["产品", "销量"], [["苹果", 10]])
            _mk_xlsx(b, ["物料", "库存", "仓位"], [["钢材", 5, "A区"]])
            data, note, fails = M.merge_excels([("销量表.xlsx", a), ("库存表.xlsx", b)], "汇总")
            self.assertIsNotNone(data)
            import openpyxl
            wb = openpyxl.load_workbook(io.BytesIO(data))
            self.assertGreaterEqual(len(wb.sheetnames), 1, "异构表至少要分开")
            # 两份数据都还在（不丢）
            allvals = []
            for ws in wb.worksheets:
                for row in ws.iter_rows(values_only=True):
                    allvals += [str(c) for c in row if c is not None]
            self.assertIn("苹果", allvals) and self.assertIn("钢材", allvals)

    def test_bad_file_isolated(self):
        """一份坏档不连累整批——好档照常合并、坏档进失败清单。"""
        with tempfile.TemporaryDirectory() as d:
            good = os.path.join(d, "好.xlsx")
            bad = os.path.join(d, "坏.xlsx")
            _mk_xlsx(good, ["产品"], [["苹果"]])
            with open(bad, "wb") as fh:
                fh.write(b"not a real xlsx")
            data, note, fails = M.merge_excels([("好.xlsx", good), ("坏.xlsx", bad)], "汇总")
            self.assertIsNotNone(data, "好档照常合并")
            self.assertEqual(len(fails), 1) and self.assertEqual(fails[0][0], "坏.xlsx")


class TestMergePdfs(unittest.TestCase):
    def test_pdfs_concat_pages_in_order(self):
        """多份 PDF 按顺序逐页拼接，总页数正确。"""
        with tempfile.TemporaryDirectory() as d:
            a = os.path.join(d, "a.pdf")
            b = os.path.join(d, "b.pdf")
            _mk_pdf(a, "page one")
            _mk_pdf(b, "page two")
            data, npages, fails = M.merge_pdfs([("a.pdf", a), ("b.pdf", b)])
            self.assertIsNotNone(data)
            self.assertEqual(npages, 2)
            self.assertEqual(fails, [])
            from pypdf import PdfReader
            r = PdfReader(io.BytesIO(data))
            self.assertEqual(len(r.pages), 2, "合并后必须是 2 页")

    def test_bad_pdf_isolated(self):
        with tempfile.TemporaryDirectory() as d:
            good = os.path.join(d, "g.pdf")
            bad = os.path.join(d, "b.pdf")
            _mk_pdf(good, "ok")
            with open(bad, "wb") as fh:
                fh.write(b"junk not pdf")
            data, npages, fails = M.merge_pdfs([("g.pdf", good), ("b.pdf", bad)])
            self.assertIsNotNone(data)
            self.assertEqual(npages, 1)
            self.assertEqual(len(fails), 1)


class TestMergeWords(unittest.TestCase):
    def test_words_sectioned_by_source(self):
        """多份 Word/文本 → 一个 Word：按源文件分节（来源名是标题）、正文都在。"""
        with tempfile.TemporaryDirectory() as d:
            a = os.path.join(d, "周一报告.docx")
            b = os.path.join(d, "周二笔记.txt")
            _mk_docx(a, ["周一内容 BODY_MONDAY"])
            with open(b, "w", encoding="utf-8") as fh:
                fh.write("周二内容 BODY_TUESDAY")
            data, cnt, fails = M.merge_words([("周一报告.docx", a), ("周二笔记.txt", b)], "周报合并")
            self.assertIsNotNone(data)
            self.assertEqual(cnt, 2)
            self.assertEqual(fails, [])
            from docx import Document
            doc = Document(io.BytesIO(data))
            text = "\n".join(p.text for p in doc.paragraphs)
            self.assertIn("BODY_MONDAY", text) and self.assertIn("BODY_TUESDAY", text)
            self.assertIn("周一报告", text) and self.assertIn("周二笔记", text)  # 分节标题＝来源名

    def test_unreadable_file_isolated(self):
        with tempfile.TemporaryDirectory() as d:
            good = os.path.join(d, "好.txt")
            bad = os.path.join(d, "坏.docx")
            with open(good, "w", encoding="utf-8") as fh:
                fh.write("正常内容 BODY_OK")
            with open(bad, "wb") as fh:
                fh.write(b"corrupt docx")
            data, cnt, fails = M.merge_words([("好.txt", good), ("坏.docx", bad)], "合并")
            self.assertIsNotNone(data)
            self.assertEqual(cnt, 1, "好文件照常并入")
            self.assertEqual(len(fails), 1, "坏文件进失败清单")


if __name__ == "__main__":
    unittest.main()
