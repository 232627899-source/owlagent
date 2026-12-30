# -*- coding: utf-8 -*-
"""读回 PDF 时表格按行列还原（2026-09-26 本机自检 F-08：读回的 PDF 表格逐格换行、按列吐出，
「指标 / 首字 / 成功率 / 数值 / 1.3 秒 / 97%」；11 列结算表里公司、日期、金额散成独立行，分不清哪笔金额属于哪家）。
只用随包已有的 pdfminer.six，不加组件。钉死：
① 带框线的表格还原成「| … |」行列表，放在它在页面里的位置；表外文字照常；西文词之间的空格不丢；
② 只加了一个框的一段话不算表（至少两行两列）；
③ 整份没有表格时，读出来与原先逐字相同；还原中途出意外，退回原先的抽法；
④ 本产品自己出的 PDF（整页图 + 隐形文字层）：表格框线垫在页图底下——读回是表格，页面看上去逐像素不变；
⑤ 「转成别的格式」那条路（PDF→带层级正文）同样按行列写表格。
"""
import base64
import io
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools  # 先载 tools（attachops 与它互引）
from owlagent_engine import attachops, docextract, pdfgen, pdftables

from pdfminer.high_level import extract_text


def _ruled_pdf(path, framed_note=True):
    """用 reportlab 画一张 3 行 3 列、带框线的表（西文，免装中文字体），表外一段话；可选再画一个只框一段话的方框。"""
    from reportlab.pdfgen import canvas

    c = canvas.Canvas(path, pagesize=(595, 842))
    c.setFont("Helvetica", 11)
    c.drawString(60, 790, "Quarterly report")
    xs, ys = [60, 220, 380, 540], [760, 730, 700, 670]
    for y in ys:
        c.line(xs[0], y, xs[-1], y)
    for x in xs:
        c.line(x, ys[0], x, ys[-1])
    cells = [["Region", "Revenue 2024", "Growth"], ["North", "1,200", "12%"], ["South", "980", "7%"]]
    for r, row in enumerate(cells):
        for k, txt in enumerate(row):
            if " " in txt:  # 词与词分开画、中间只留空隙不画空格（不少导出工具就是这样写 PDF 的）：读回时要把空格补上
                x = xs[k] + 6
                for w in txt.split(" "):
                    c.drawString(x, ys[r] - 20, w)
                    x += c.stringWidth(w + " ", "Helvetica", 11)
            else:
                c.drawString(xs[k] + 6, ys[r] - 20, txt)
    c.drawString(60, 640, "Notes below the table stay as they are.")
    if framed_note:
        c.rect(60, 560, 480, 40)
        c.drawString(70, 575, "A framed note is not a table.")
    c.showPage()
    c.save()


class TestRuledTables(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_pdftbl_")
        self.pdf = os.path.join(self.tmp, "ruled.pdf")
        _ruled_pdf(self.pdf)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_table_comes_back_as_rows(self):
        text = attachops._extract_pdf_text(self.pdf)
        self.assertIn("| Region | Revenue 2024 | Growth |\n| --- | --- | --- |\n| North | 1,200 | 12% |\n| South | 980 | 7% |", text)
        self.assertLess(text.index("Quarterly report"), text.index("| Region"), "表前的字在表前")
        self.assertLess(text.index("| South"), text.index("Notes below the table"), "表后的字在表后")

    def test_framed_paragraph_is_not_a_table(self):
        text = attachops._extract_pdf_text(self.pdf)
        self.assertIn("A framed note is not a table.", text)
        self.assertNotIn("| A framed note", text)
        self.assertEqual(pdftables.extract_text_with_tables(self.pdf)[1], 1, "只认出那一张真表")

    def test_markdown_conversion_keeps_the_table_in_place(self):
        md = docextract.pdf_to_markdown(self.pdf)
        self.assertIn("| North | 1,200 | 12% |", md)
        self.assertLess(md.index("Quarterly report"), md.index("| Region"))
        self.assertLess(md.index("| South"), md.index("Notes below the table"))
        self.assertNotIn("\nNorth\n", md, "表格里的字不再一格一行散在外面")

    def test_table_right_after_a_line_in_the_same_box_gets_a_blank_line(self):
        from pdfminer.high_level import extract_pages
        from pdfminer.layout import LAParams, LTTextBox, LTTextLine
        from reportlab.pdfgen import canvas

        p = os.path.join(self.tmp, "twoline.pdf")
        c = canvas.Canvas(p, pagesize=(595, 842))
        c.setFont("Helvetica", 11)
        c.drawString(60, 700, "First line of a paragraph.")
        c.drawString(60, 687, "Second line sits right below.")
        c.showPage()
        c.save()
        page = next(extract_pages(p, laparams=LAParams()))
        box = next(b for b in page if isinstance(b, LTTextBox) and sum(isinstance(ln, LTTextLine) for ln in b) >= 2)
        second = [ln for ln in box if isinstance(ln, LTTextLine)][1]
        text = pdftables._page_text(page, [(second.x0, second.y0, second.x1, second.y1, "| a | b |\n| --- | --- |")])
        self.assertIn("First line of a paragraph.\n\n| a | b |", text, "表格前恰好空一行（同一框里紧挨着的上一行后面也补上）")

    def test_falls_back_when_table_recovery_breaks(self):
        with mock.patch.object(pdftables, "extract_text_with_tables", side_effect=RuntimeError("boom")):
            self.assertEqual(attachops._extract_pdf_text(self.pdf), extract_text(self.pdf), "出意外：退回原先的抽法")


class TestNoTables(unittest.TestCase):
    def test_same_as_before_without_tables(self):
        from reportlab.pdfgen import canvas

        tmp = tempfile.mkdtemp(prefix="oa_pdfnotbl_")
        try:
            p = os.path.join(tmp, "plain.pdf")
            c = canvas.Canvas(p, pagesize=(595, 842))
            c.setFont("Helvetica", 11)
            for i in range(30):
                c.drawString(60, 800 - i * 20, "Line %d of a plain page, left column." % i)
                c.drawString(320, 800 - i * 20, "Right column %d." % i)
            c.line(60, 180, 540, 180)  # 一条分隔线：不成表
            c.showPage()
            c.drawString(60, 800, "Second page.")
            c.save()
            self.assertEqual(attachops._extract_pdf_text(p), extract_text(p), "没有表格：逐字与原先相同（两栏排版也不被当成表）")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class TestOwnPdf(unittest.TestCase):
    MD = ("# 自检临时测试\n\n下面是一张表：\n\n| 指标 | 数值 |\n|---|---|\n| 首字 | 1.3 秒 |\n| 成功率 | 97% |\n\n"
          "表后还有一段话，用来确认表外文字照常。\n")

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_pdfown_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()

    def tearDown(self):
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make(self):
        out = tools.run_tool("make_document", {"title": "自检临时-测试PDF", "format": "pdf", "content": self.MD})
        data = base64.b64decode(out[1]["file"]["b64"])
        p = os.path.join(self.tmp, "own-%d.pdf" % len(os.listdir(self.tmp)))
        with open(p, "wb") as f:
            f.write(data)
        return p

    def test_reads_back_as_a_table(self):
        text = attachops._extract_pdf_text(self._make())
        self.assertIn("| 指标 | 数值 |\n| --- | --- |\n| 首字 | 1.3 秒 |\n| 成功率 | 97% |", text)
        self.assertLess(text.index("| 成功率"), text.index("表后还有一段话"), "表后那段话回到表后（原先插在两列中间）")
        self.assertIn("下面是一张表：\n\n| 指标 | 数值 |", text, "表格前恰好空一行")
        self.assertIn("| 成功率 | 97% |\n\n表后还有一段话", text, "表格后恰好空一行，不多出一串空行")

    def test_page_looks_exactly_the_same(self):
        import pypdfium2 as pdfium

        def render(path):
            doc = pdfium.PdfDocument(path)
            try:
                return doc[0].render(scale=1).to_pil().tobytes()
            finally:
                doc.close()

        with_rules = render(self._make())
        real = pdfgen._build_pdf_text_layer
        with mock.patch.object(pdfgen, "_build_pdf_text_layer", lambda pages, page_pt, texts, title="", rules=None: real(pages, page_pt, texts, title, None)):
            without = render(self._make())
        self.assertEqual(with_rules, without, "框线垫在页图底下：页面逐像素不变")


class TestRealWorldSample(unittest.TestCase):
    """报告里那份 11 列结算表的同类写法：细矩形当框线（Excel / WPS 导出常见）。"""

    def test_thin_rect_rules(self):
        from reportlab.pdfgen import canvas

        tmp = tempfile.mkdtemp(prefix="oa_pdfthin_")
        try:
            p = os.path.join(tmp, "thin.pdf")
            c = canvas.Canvas(p, pagesize=(842, 595))
            c.setFont("Helvetica", 9)
            xs, ys = [40, 200, 300, 380], [520, 500, 480]
            for y in ys:
                c.rect(xs[0], y - 0.25, xs[-1] - xs[0], 0.5, stroke=0, fill=1)  # 细矩形当横线
            for x in xs:
                c.rect(x - 0.25, ys[-1], 0.5, ys[0] - ys[-1], stroke=0, fill=1)  # 细矩形当竖线
            for k, t in enumerate(["Company", "Date", "Amount"]):
                c.drawString(xs[k] + 4, 506, t)
            for k, t in enumerate(["Acme Ltd", "2022/11/28", "38000"]):
                c.drawString(xs[k] + 4, 486, t)
            c.showPage()
            c.save()
            self.assertIn("| Company | Date | Amount |\n| --- | --- | --- |\n| Acme Ltd | 2022/11/28 | 38000 |", attachops._extract_pdf_text(p))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
