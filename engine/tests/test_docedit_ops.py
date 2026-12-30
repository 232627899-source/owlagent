# -*- coding: utf-8 -*-
"""docedit_ops：6 格式 surgical 就地编辑（replace_text/insert/delete/move/增删行页），保样式、不丢其余内容。
离线、确定：造小样本→编辑→用 docextract 复读校验「改动生效 且 其余内容未丢」。铁律：单条 op 失败只逐条报、不整单失败。"""
import io
import os
import re
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import docedit_ops as O
from owlagent_engine import docextract as DX


class TestTextOps(unittest.TestCase):
    def test_replace_insert_delete(self):
        src = "# 标题\n\n旧内容一段。\n\n中间。\n\n结尾。"
        r = O.edit_text(src, [
            {"op": "replace_text", "find": "旧内容一段。", "text": "新内容一段。"},
            {"op": "insert", "after": "新内容一段。", "text": "插入的新行。"},
            {"op": "delete", "find": "中间。"},
        ])
        self.assertTrue(r["ok"], r["failed"])
        self.assertIn("新内容一段。", r["out"]); self.assertIn("插入的新行。", r["out"])
        self.assertIn("结尾。", r["out"]); self.assertNotIn("旧内容", r["out"]); self.assertNotIn("中间。", r["out"])

    def test_nonunique_find_rejected(self):
        r = O.edit_text("甲\n甲\n乙", [{"op": "replace_text", "find": "甲", "text": "丙"}])
        self.assertFalse(r["ok"])
        self.assertTrue(any("唯一" in f for f in r["failed"]), r["failed"])

    def test_missing_text_key_never_deletes(self):
        """replace_text 缺 text 键（模型/调用方笔误传成 replace 等）→ 必须逐条如实失败、绝不把 find 内容当删除抹掉。
        2026-08-17 工具入口 e2e 真揪出：传 replace 键时 find 内容被删、回执还报「已精修并保存」。"""
        r = O.edit_text("正文要保留。\n\n另一段。", [{"op": "replace_text", "find": "正文要保留。", "replace": "换掉"}])
        self.assertFalse(r["ok"])
        self.assertTrue(any("缺 text" in f for f in r["failed"]), r["failed"])
        self.assertIn("正文要保留。", r["out"], "缺 text 时原内容一字不能少")
        # docx 同守卫（二进制路）
        from docx import Document
        buf = io.BytesIO()
        d = Document(); d.add_paragraph("甲段保留。"); d.add_paragraph("乙段。"); d.save(buf)
        r2 = O.edit_docx(buf.getvalue(), [{"op": "replace_text", "find": "甲段保留。", "replace": "换掉"}])
        self.assertTrue(any("缺 text" in f for f in r2["failed"]), r2["failed"])
        self.assertEqual(r2["applied"], [], "缺 text 绝不能算作已改（上层凭 applied 空→不写盘·如实报错）")

    def test_partial_failure_isolated(self):
        # 一条成功一条失败：成功的照打、失败的逐条报（不整单失败）
        r = O.edit_text("唯一行。", [
            {"op": "replace_text", "find": "唯一行。", "text": "改好了。"},
            {"op": "delete", "find": "不存在的文本"},
        ])
        self.assertIn("改好了。", r["out"])           # 成功的生效
        self.assertTrue(r["failed"])                    # 失败的有记录
        self.assertFalse(r["ok"])                       # 有失败→整体 ok=False（但成功项已落）


class TestDocxOps(unittest.TestCase):
    def _mk(self):
        import docx
        d = docx.Document(); d.add_heading("章节一", 1)
        d.add_paragraph("原始正文甲。"); d.add_paragraph("原始正文乙。"); d.add_paragraph("原始正文丙。")
        b = io.BytesIO(); d.save(b); return b.getvalue()

    def _md(self, raw):
        p = tempfile.mktemp(suffix=".docx"); Path(p).write_bytes(raw); return DX.docx_to_markdown(p)

    def test_replace_insert_delete_move(self):
        r = O.edit_docx(self._mk(), [
            {"op": "replace_text", "find": "原始正文甲。", "text": "改后正文甲。"},
            {"op": "insert", "after": "改后正文甲。", "text": "新增一段。"},
            {"op": "delete", "find": "原始正文乙。"},
            {"op": "move", "find": "原始正文丙。", "before": "改后正文甲。"},
        ])
        self.assertTrue(r["ok"], r["failed"])
        md = self._md(r["out"])
        self.assertIn("改后正文甲。", md); self.assertIn("新增一段。", md)
        self.assertIn("章节一", md); self.assertNotIn("原始正文乙", md)
        self.assertIn("原始正文丙。", md)  # move 后仍在（没丢）
        # 丙 现在在 甲 之前
        self.assertLess(md.index("原始正文丙。"), md.index("改后正文甲。"), "move before 应把丙移到甲前")

    def test_insert_with_heading_style(self):
        r = O.edit_docx(self._mk(), [
            {"op": "insert", "after": "原始正文甲。", "text": "新小节", "style": "Heading 2"},
        ])
        self.assertTrue(r["ok"], r["failed"])
        md = self._md(r["out"])
        self.assertIn("## 新小节", md, "带 Heading 2 样式插入的段应抽成 ## 标题")


class TestXlsxOps(unittest.TestCase):
    def _mk(self):
        import openpyxl
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
        ws.append(["城市", "人口"]); ws.append(["北京", 2000])
        b = io.BytesIO(); wb.save(b); return b.getvalue()

    def _md(self, raw):
        p = tempfile.mktemp(suffix=".xlsx"); Path(p).write_bytes(raw); return DX.xlsx_to_markdown(p)

    def test_set_cell_and_insert_row(self):
        r = O.edit_xlsx(self._mk(), [
            {"op": "set_cell", "sheet": "S1", "cell": "B2", "value": 2100},
            {"op": "insert_row", "sheet": "S1", "at": 3, "values": ["上海", 2400]},
        ])
        self.assertTrue(r["ok"], r["failed"])
        md = self._md(r["out"])
        self.assertIn("2100", md); self.assertIn("上海", md); self.assertIn("2400", md)
        self.assertIn("北京", md)  # 原有未丢

    def test_delete_row(self):
        r = O.edit_xlsx(self._mk(), [{"op": "delete_row", "sheet": "S1", "at": 2}])
        self.assertTrue(r["ok"], r["failed"])
        md = self._md(r["out"])
        self.assertNotIn("北京", md, "删第2行后北京应消失")
        self.assertIn("城市", md, "表头仍在")

    # —— 数值格保型：改完还能求和 ——
    def _mk_typed(self, value, number_format=None):
        """造一份「B2 是指定类型的值」的最小工作簿。每条用例独立一本——replace_text 有「唯一命中」铁律，
        把数值格与文本格塞进同一本会命中 2 格、整条被拒。"""
        import openpyxl
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
        ws.append(["项目", "值"]); ws.append(["A", value])
        if number_format:
            ws["B2"].number_format = number_format
        b = io.BytesIO(); wb.save(b); return b.getvalue()

    def _b2(self, raw):
        import openpyxl
        return openpyxl.load_workbook(io.BytesIO(raw))["S1"]["B2"]

    def test_replace_text_keeps_numeric_type(self):
        r = O.edit_xlsx(self._mk_typed(12345, "#,##0"),
                        [{"op": "replace_text", "sheet": "S1", "find": "12345", "text": "12346"}])
        self.assertTrue(r["ok"], r["failed"])
        c = self._b2(r["out"])
        self.assertIsInstance(c.value, int)           # 数值格替换后仍是数值——求和照样算得动
        self.assertEqual(c.value, 12346)
        self.assertEqual(c.number_format, "#,##0")    # 原数字格式一并保住
        self.assertTrue(any("保持数值类型" in str(a) for a in r["applied"]), "回执要如实说保住了数值类型")

    def test_replace_text_keeps_text_and_non_numeric_result(self):
        # ① 文本格「a12345」替换后仍是 str（原本是文本的绝不被转成数字）
        r1 = O.edit_xlsx(self._mk_typed("a12345"),
                         [{"op": "replace_text", "sheet": "S1", "find": "12345", "text": "12346"}])
        self.assertTrue(r1["ok"], r1["failed"])
        self.assertIsInstance(self._b2(r1["out"]).value, str)
        # ② 数值格换成非数字内容 → 老实留文本（解析不出数字绝不硬转）
        r2 = O.edit_xlsx(self._mk_typed(12345),
                         [{"op": "replace_text", "sheet": "S1", "find": "12345", "text": "待定"}])
        self.assertTrue(r2["ok"], r2["failed"])
        self.assertEqual(self._b2(r2["out"]).value, "待定")
        # ③ 浮点格保型
        r3 = O.edit_xlsx(self._mk_typed(12.5),
                         [{"op": "replace_text", "sheet": "S1", "find": "12.5", "text": "13.5"}])
        self.assertTrue(r3["ok"], r3["failed"])
        v3 = self._b2(r3["out"]).value
        self.assertIsInstance(v3, float); self.assertAlmostEqual(v3, 13.5)

    def test_set_cell_number_string_and_text_escape_hatches(self):
        raw = self._mk_typed(1)
        # ① 纯数字字符串默认写数值（求和能用、不挂绿三角）
        r1 = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": "12346"}])
        self.assertIsInstance(self._b2(r1["out"]).value, int)
        # ② as_text 强制文本（铁律 0：写「数字形态的文本」这条路必须留着）
        r2 = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": "12346", "as_text": True}])
        self.assertIsInstance(self._b2(r2["out"]).value, str)
        # ③ 撇号前缀＝Excel 老规矩，写文本且吃掉撇号
        r3 = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": "'12346"}])
        self.assertEqual(self._b2(r3["out"]).value, "12346")
        # ④ 手机号/前导零默认就留文本，不用加任何开关
        r4 = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": "13812345678"}])
        self.assertEqual(self._b2(r4["out"]).value, "13812345678")
        r5 = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": "007"}])
        self.assertEqual(self._b2(r5["out"]).value, "007")
        # ⑤ 传 JSON 数字＝模型说了算，原样写数值（另一条路也在，两个方向都不缺）
        r6 = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": 13812345678}])
        self.assertIsInstance(self._b2(r6["out"]).value, int)


class TestPptxOps(unittest.TestCase):
    def _mk(self):
        from pptx import Presentation
        from pptx.util import Inches
        prs = Presentation()
        sl = prs.slides.add_slide(prs.slide_layouts[6])
        sl.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2)).text_frame.text = "原标题文字"
        b = io.BytesIO(); prs.save(b); return b.getvalue()

    def _md(self, raw):
        p = tempfile.mktemp(suffix=".pptx"); Path(p).write_bytes(raw); return DX.pptx_to_markdown(p)

    def test_replace_text_and_insert_slide(self):
        r = O.edit_pptx(self._mk(), [
            {"op": "replace_text", "find": "原标题文字", "text": "新标题文字"},
            {"op": "insert_slide", "after": 1},
        ])
        self.assertTrue(r["ok"], r["failed"])
        md = self._md(r["out"])
        self.assertIn("新标题文字", md); self.assertNotIn("原标题文字", md)
        self.assertIn("第2页", md, "插入后应有第2页")

    def test_delete_slide(self):
        # 造 2 页，删第 1 页
        from pptx import Presentation
        from pptx.util import Inches
        prs = Presentation()
        for t in ("第一页文字", "第二页文字"):
            sl = prs.slides.add_slide(prs.slide_layouts[6])
            sl.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2)).text_frame.text = t
        b = io.BytesIO(); prs.save(b)
        r = O.edit_pptx(b.getvalue(), [{"op": "delete_slide", "page": 1}])
        self.assertTrue(r["ok"], r["failed"])
        md = self._md(r["out"])
        self.assertNotIn("第一页文字", md); self.assertIn("第二页文字", md)


class TestPdfOps(unittest.TestCase):
    def _mk_text_pdf(self, word="OldWord"):
        from reportlab.pdfgen import canvas
        from reportlab.lib.pagesizes import A4
        p = tempfile.mktemp(suffix=".pdf")
        c = canvas.Canvas(p, pagesize=A4); W, H = A4
        c.setFont("Helvetica", 12); c.drawString(72, H - 100, f"{word} in the pdf body")
        c.showPage(); c.save()
        return Path(p).read_bytes()

    def test_replace_text_span_level(self):
        r = O.edit_pdf(self._mk_text_pdf(), [{"op": "replace_text", "find": "OldWord", "text": "NewWord"}])
        self.assertTrue(r["ok"], r["failed"])
        p = tempfile.mktemp(suffix=".pdf"); Path(p).write_bytes(r["out"])
        md = DX.pdf_to_markdown(p)
        self.assertIn("NewWord", md); self.assertNotIn("OldWord", md)

    def test_delete_and_insert_page(self):
        # 造 2 页 PDF
        from reportlab.pdfgen import canvas
        from reportlab.lib.pagesizes import A4
        p = tempfile.mktemp(suffix=".pdf")
        c = canvas.Canvas(p, pagesize=A4); W, H = A4
        c.setFont("Helvetica", 12); c.drawString(72, H - 100, "PageOne"); c.showPage()
        c.drawString(72, H - 100, "PageTwo"); c.showPage(); c.save()
        raw = Path(p).read_bytes()
        r = O.edit_pdf(raw, [{"op": "delete_page", "page": 1}, {"op": "insert_page", "after": 1}])
        self.assertTrue(r["ok"], r["failed"])
        from pypdf import PdfReader
        rd = PdfReader(io.BytesIO(r["out"]))
        self.assertEqual(len(rd.pages), 2, "删1页(2→1)再插1页(1→2)")


class TestXlsxWithCharts(unittest.TestCase):
    """含图表的表：只改格 → 走底层 zip 手术把图表原样保住；掺了插入/删除行列或手术拿不准 → 退回整表重存。
    铁律两条：①手术拿不准时**绝不许把本来能成的 op 变成失败**（宁可丢图表也不许丢能力）；
    ②回执必须**如实**——复核产出后真丢才说丢、还在就说还在，两个方向都不许说谎。"""

    def _mk(self):
        import openpyxl
        from openpyxl.chart import BarChart, Reference
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
        ws.append(["城市", "人口"]); ws.append(["北京", 2000]); ws.append(["上海", 2400])
        ch = BarChart(); ch.title = "人口图"
        ch.add_data(Reference(ws, min_col=2, min_row=1, max_row=3), titles_from_data=True)
        ws.add_chart(ch, "D2")
        b = io.BytesIO(); wb.save(b); return b.getvalue()

    def _chart_bytes(self, raw):
        import zipfile
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            return z.read("xl/charts/chart1.xml")

    def test_set_cell_keeps_chart_bytes_identical(self):
        import openpyxl
        raw = self._mk()
        r = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": 2100}])
        self.assertTrue(r["applied"], r["failed"]); self.assertEqual(r["failed"], [])
        self.assertEqual(self._chart_bytes(r["out"]), self._chart_bytes(raw), "图表必须一个字节都没动")
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]["B2"].value, 2100)
        self.assertIn("图表", r["note"]); self.assertIn("保住", r["note"])

    def test_surgery_writes_number_as_v_not_inlinestr(self):
        """数值格保型（对齐既有口径）：手术路写 <v> 而不是 inlineStr——否则求和/排序/透视全废。"""
        import zipfile, openpyxl
        r = O.edit_xlsx(self._mk(), [{"op": "set_cell", "sheet": "S1", "cell": "B2", "value": 2100}])
        with zipfile.ZipFile(io.BytesIO(r["out"])) as z:
            sh = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
        import re
        cell = re.search(r'<c[^>]*r="B2"[^>]*>.*?</c>', sh, re.S).group(0)
        self.assertIn("<v>2100</v>", cell, cell)
        self.assertNotIn("inlineStr", cell, cell)
        self.assertIsInstance(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]["B2"].value, int)

    def test_surgery_writes_string_and_reads_back(self):
        import openpyxl
        raw = self._mk()
        r = O.edit_xlsx(raw, [{"op": "set_cell", "sheet": "S1", "cell": "A2", "value": "天津"}])
        self.assertEqual(r["failed"], []); self.assertTrue(r["applied"])
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]["A2"].value, "天津")
        self.assertEqual(self._chart_bytes(r["out"]), self._chart_bytes(raw))

    def test_shared_string_table_count_bumped(self):
        """有共享串表的表（表格软件存出来的都有）：追加 <si> 必须同步 count/uniqueCount，否则是坏包。"""
        sst = ('<?xml version="1.0"?><sst xmlns="http://x" count="2" uniqueCount="2">'
               '<si><t>甲</t></si><si><t>乙</t></si></sst>')
        out, idx = O._sst_append(sst, "丙")
        self.assertEqual(idx, 2)
        self.assertIn("丙", out)
        self.assertIn('count="3"', out); self.assertIn('uniqueCount="3"', out)

    def test_replace_text_keeps_chart_and_numeric_type(self):
        import openpyxl
        raw = self._mk()
        r = O.edit_xlsx(raw, [{"op": "replace_text", "sheet": "S1", "find": "2000", "text": "2600"}])
        self.assertEqual(r["failed"], []); self.assertTrue(r["applied"])
        self.assertTrue(any("保持数值类型" in a for a in r["applied"]), r["applied"])
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]["B2"].value, 2600)
        self.assertEqual(self._chart_bytes(r["out"]), self._chart_bytes(raw))

    def test_surgery_unsupported_shape_falls_back_never_fails(self):
        """手术拿不准（目标格在 XML 里根本不存在）→ 整拨退回整表重存，
        **op 仍然照做成功**：宁可丢图表，也绝不把本来能成的改动变成失败。"""
        import openpyxl
        r = O.edit_xlsx(self._mk(), [{"op": "set_cell", "sheet": "S1", "cell": "F9", "value": "补写"}])
        self.assertTrue(r["applied"], r["failed"]); self.assertEqual(r["failed"], [])
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]["F9"].value, "补写")
        self.assertIn("如实说明", r["note"])

    def _mk_chart_upto(self, last_data_row):
        """造一份图表只盖到第 last_data_row 行的表（用来分「引用够不着改动行」与「够得着」两种情形）。"""
        import openpyxl
        from openpyxl.chart import BarChart, Reference
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
        ws.append(["城市", "人口"]); ws.append(["北京", 2000]); ws.append(["上海", 2400])
        ch = BarChart(); ch.title = "人口图"
        ch.add_data(Reference(ws, min_col=2, min_row=1, max_row=last_data_row), titles_from_data=True)
        ws.add_chart(ch, "D2")
        b = io.BytesIO(); wb.save(b); return b.getvalue()

    def _all_parts_parse(self, raw):
        import zipfile
        import xml.etree.ElementTree as ET
        bad = []
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            for n in z.namelist():
                if n.endswith(".xml") or n.endswith(".rels"):
                    try:
                        ET.fromstring(z.read(n))
                    except Exception as e:  # noqa: BLE001
                        bad.append((n, str(e)[:80]))
        return bad

    def test_tail_insert_row_goes_through_surgery_and_keeps_chart(self):
        """★C1-D 档一：**尾部**追加一行走底层手术——图表字节一个都不动，新行真写进去了，
        产出的每个 XML 部件仍可解析。今天这条路是「整表重存 → 图表全丢」。"""
        import openpyxl
        raw = self._mk()
        r = O.edit_xlsx(raw, [{"op": "insert_row", "sheet": "S1", "at": 4, "values": ["广州", 1800]}])
        self.assertEqual(r["failed"], []); self.assertTrue(r["ok"], r)
        self.assertTrue(any("底层手术" in a for a in r["applied"]), r["applied"])
        self.assertEqual(self._chart_bytes(r["out"]), self._chart_bytes(raw), "图表必须一个字节都没动")
        ws = openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]
        self.assertEqual([ws["A4"].value, ws["B4"].value], ["广州", 1800])
        self.assertIsInstance(ws["B4"].value, int, "数值要写成数值（求和/排序/透视都还得能用）")
        self.assertEqual(ws.max_row, 4)
        self.assertEqual(self._all_parts_parse(r["out"]), [], "每个部件都必须仍良构")
        self.assertIn("行的增删也走了底层手术", r["note"])
        self.assertIn("不会自动进图表", r["note"], "新行不进图表数据范围这件事必须说清楚，别让用户以为进了")

    def test_tail_delete_row_goes_through_surgery_when_no_reference_reaches_it(self):
        """图表只盖到第 2 行、删的是第 3 行（谁都没引用它）→ 走手术，图表原样保住。"""
        import openpyxl
        raw = self._mk_chart_upto(2)
        r = O.edit_xlsx(raw, [{"op": "delete_row", "sheet": "S1", "at": 3}])
        self.assertEqual(r["failed"], []); self.assertTrue(r["ok"], r)
        self.assertTrue(any("底层手术" in a for a in r["applied"]), r["applied"])
        self.assertEqual(self._chart_bytes(r["out"]), self._chart_bytes(raw), "图表必须一个字节都没动")
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"].max_row, 2)
        self.assertEqual(self._all_parts_parse(r["out"]), [], "每个部件都必须仍良构")

    def test_tail_delete_row_falls_back_when_chart_reference_crosses_it(self):
        """★方案把「尾部增删」说成零风险，那是错的：图表的 <c:f> 通常正好盖到最后一行数据，
        尾部删除会把图表的数据段打洞。所以档一也做前置引用扫描——够得着就退回整表重存、如实说明。"""
        raw = self._mk()          # 图表盖到第 3 行，删的正是第 3 行
        r = O.edit_xlsx(raw, [{"op": "delete_row", "sheet": "S1", "at": 3}])
        self.assertEqual(r["failed"], [])
        self.assertFalse(any("底层手术" in a for a in r["applied"]),
                         ("引用够得着就绝不许下刀", r["applied"]))
        self.assertIn("如实说明", r["note"])
        self.assertIn("版本备份", r["note"], "退回时也要给出可回退/可保住的替代路径")

    def test_middle_insert_row_still_falls_back(self):
        """中间插入行要重编 <row r>/<c r>/合并区/公式引用，本轮**不做**（档二写进候选池）——
        照旧退回整表重存，op 仍然照做成功，一条能力都不少。

        样本刻意选成「引用扫描拦不住」的那种：图表只盖到第 2 行，插的是第 3 行（末行）——
        引用够不着它，唯一还拦着的就是「是不是尾部追加」那道判定。少了它就会在已有的
        <row r="3"> 旁边再写一个 <row r="3">，产出一份行号重号的坏包。"""
        import zipfile
        import openpyxl
        raw = self._mk_chart_upto(2)      # 数据 3 行，图表只引用到第 2 行
        r = O.edit_xlsx(raw, [{"op": "insert_row", "sheet": "S1", "at": 3, "values": ["天津", 1500]}])
        self.assertEqual(r["failed"], []); self.assertTrue(r["applied"])
        self.assertFalse(any("底层手术" in a for a in r["applied"]), r["applied"])
        with zipfile.ZipFile(io.BytesIO(r["out"])) as z:
            sh = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
        self.assertEqual(len(re.findall(r'<row[^>]*\sr="3"', sh)), 1, ("行号绝不许重号", sh[:600]))
        ws = openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]
        self.assertEqual([ws["A3"].value, ws["A4"].value], ["天津", "上海"], "插在中间就得把原来那行顶下去")

    def test_delete_row_falls_back_and_note_matches_reality(self):
        """结构操作照旧走整表重存、照做成功 1/1（能力不降）；回执里关于图表去留的话
        必须与产出的**真实情况**对得上（说丢就真丢了，说还在就真还在）。"""
        import zipfile, openpyxl
        r = O.edit_xlsx(self._mk(), [{"op": "delete_row", "sheet": "S1", "at": 3}])
        self.assertEqual(len(r["applied"]), 1); self.assertTrue(r["applied"][0].startswith("delete_row@3"), r["applied"]); self.assertEqual(r["failed"], [])
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"].max_row, 2)
        self.assertIn("如实说明", r["note"])
        with zipfile.ZipFile(io.BytesIO(r["out"])) as z:
            still = [n for n in z.namelist() if n.startswith("xl/charts/chart")]
        if still:
            self.assertNotIn("已随之丢失", r["note"], "图表其实还在，回执不许说它丢了")
            self.assertIn("都还在", r["note"])
        else:
            self.assertIn("已随之丢失", r["note"], "图表真丢了就必须如实说")
        self.assertIn("版本备份", r["note"], "带不走时要给出可回退/可保住的替代路径")

    def test_no_chart_xlsx_unchanged_path(self):
        """没图表的表：一个字都别多说（行为与今天完全一致）。"""
        import openpyxl
        wb = openpyxl.Workbook(); wb.active.title = "S1"; wb.active.append(["城市", 1])
        b = io.BytesIO(); wb.save(b)
        r = O.edit_xlsx(b.getvalue(), [{"op": "set_cell", "sheet": "S1", "cell": "B1", "value": 5}])
        self.assertTrue(r["ok"], r["failed"])
        self.assertIsNone(r.get("note"))

    def test_replace_text_nonunique_is_user_error_not_fallback(self):
        """命中不唯一是**用户输入问题**（整表重存路一样会失败）→ 如实记 failed，
        而不是当成「手术不支持」把整拨退回去、白白赔掉图表。"""
        import zipfile
        raw = self._mk()
        r = O.edit_xlsx(raw, [{"op": "replace_text", "sheet": "S1", "find": "0", "text": "9"}])
        self.assertEqual(r["applied"], [])
        self.assertTrue(any("唯一" in f for f in r["failed"]), r["failed"])
        self.assertEqual(self._chart_bytes(r["out"]), self._chart_bytes(raw), "一条没改就该原样带回，图表分毫不动")

    def test_formula_cell_falls_back_never_fails(self):
        """公式格改法语义复杂（<f> 去留、计算链怎么办）→ 手术退回重存，但 op 照做成功。"""
        import openpyxl
        from openpyxl.chart import BarChart, Reference
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
        ws["A1"] = 1; ws["A2"] = 2; ws["A3"] = "=SUM(A1:A2)"
        ch = BarChart(); ch.add_data(Reference(ws, min_col=1, min_row=1, max_row=2))
        ws.add_chart(ch, "D2")
        b = io.BytesIO(); wb.save(b)
        r = O.edit_xlsx(b.getvalue(), [{"op": "set_cell", "sheet": "S1", "cell": "A3", "value": 99}])
        self.assertEqual(r["failed"], []); self.assertTrue(r["applied"])
        self.assertEqual(openpyxl.load_workbook(io.BytesIO(r["out"]))["S1"]["A3"].value, 99)


class TestDispatch(unittest.TestCase):
    def test_unsupported_ext(self):
        r = O.apply_surgical(b"\x00", "bin", [{"op": "replace_text", "find": "x", "text": "y"}])
        self.assertFalse(r["ok"])
        self.assertTrue(any("不支持" in f for f in r["failed"]))

    def test_dispatch_txt(self):
        r = O.apply_surgical("hello world", "txt", [{"op": "replace_text", "find": "world", "text": "there"}])
        self.assertTrue(r["ok"], r["failed"]); self.assertEqual(r["out"], "hello there")


if __name__ == "__main__":
    unittest.main()
