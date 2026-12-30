# -*- coding: utf-8 -*-
"""docextract：4 个结构化抽取器（docx/xlsx/pptx/pdf → 带层级 markdown）+ md/txt 直读。
离线、确定、零副作用：造小样本文件（docgen/openpyxl/python-pptx/reportlab 现成库），只调纯抽取函数。
铁律：抽取绝不丢内容（标题/表格/正文都在），且层级信息保留（供重排往返重生成）。"""
import io
import os
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import docextract as DX


class TestDocxExtract(unittest.TestCase):
    def _mk(self, d):
        import docx
        doc = docx.Document()
        doc.add_heading("一级大标题", level=1)
        doc.add_paragraph("这是正文第一段。")
        doc.add_heading("二级小节", level=2)
        doc.add_paragraph("列表项甲", style=None)
        t = doc.add_table(rows=2, cols=2)
        t.cell(0, 0).text = "姓名"; t.cell(0, 1).text = "电话"
        t.cell(1, 0).text = "张三"; t.cell(1, 1).text = "13800000000"
        p = os.path.join(d, "a.docx")
        doc.save(p)
        return p

    def test_docx_keeps_headings_body_table(self):
        with tempfile.TemporaryDirectory() as d:
            out = DX.docx_to_markdown(self._mk(d))
            self.assertIn("# 一级大标题", out, "一级标题必须→#")
            self.assertIn("## 二级小节", out, "二级标题必须→##")
            self.assertIn("这是正文第一段。", out, "正文不丢")
            self.assertIn("张三", out, "表格内容不丢")
            self.assertIn("| 姓名 | 电话 |", out, "表格结构保留为 markdown 表")
            self.assertIn("| --- |", out, "表头分隔行在")

    def test_docx_via_dispatch(self):
        with tempfile.TemporaryDirectory() as d:
            out = DX.to_markdown(self._mk(d))  # 按后缀分发
            self.assertIn("一级大标题", out)



# —— 文本框与内容控件：绝不丢字、也绝不重复（2026-09-06 C1-B）——
#   python-docx 的 .text 读不到这三类字，实测「重排」一走，框里/控件里的内容整段消失＝丢字红线。
#   下面每条都先在修前跑过：文本框 3 条全丢、块级控件全丢、行内控件全丢、现代文本框在读附件侧重复 2 次。
_W_NS = ('xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
         'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
         'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
         'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
         'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
         'xmlns:v="urn:schemas-microsoft-com:vml"')


def _txbx_body(texts):
    return "".join('<w:p %s><w:r><w:t xml:space="preserve">%s</w:t></w:r></w:p>' % (_W_NS, t) for t in texts)


def _modern_textbox_run(texts):
    """真实 Word 存出来的形状：mc:Choice 里 wps:txbx 一份、mc:Fallback 里 v:textbox 同样的字**再一份**。"""
    body = _txbx_body(texts)
    return (
        '<w:r %s>' % _W_NS +
        '<mc:AlternateContent><mc:Choice Requires="wps">'
        '<w:drawing><wp:inline><wp:extent cx="2000000" cy="800000"/><wp:docPr id="7" name="文本框 7"/>'
        '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
        '<wps:wsp><wps:txbx><w:txbxContent>' + body + '</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>'
        '</a:graphicData></a:graphic></wp:inline></w:drawing>'
        '</mc:Choice><mc:Fallback>'
        '<w:pict><v:shape id="_x0000_s1026" type="#_x0000_t202">'
        '<v:textbox><w:txbxContent>' + body + '</w:txbxContent></v:textbox></v:shape></w:pict>'
        '</mc:Fallback></mc:AlternateContent></w:r>'
    )


def _legacy_textbox_run(texts):
    """老式文本框：w:pict/v:shape/v:textbox（老版本 Word 与不少导出工具还在产）。"""
    return (
        '<w:r %s>' % _W_NS +
        '<w:pict><v:shape id="_x0000_s1027" type="#_x0000_t202">'
        '<v:textbox><w:txbxContent>' + _txbx_body(texts) + '</w:txbxContent></v:textbox></v:shape></w:pict></w:r>'
    )


def _inline_sdt_paragraph_xml():
    """行内内容控件：合同/表单模板里「签署方」这类字就存在 w:sdt 里，p.text 一个字都读不到。"""
    return (
        '<w:p %s>' % _W_NS +
        '<w:r><w:t xml:space="preserve">合同签署方：</w:t></w:r>'
        '<w:sdt><w:sdtPr><w:alias w:val="签署方"/></w:sdtPr><w:sdtContent>'
        '<w:r><w:t>行内控件里的字 INLINE_SDT</w:t></w:r></w:sdtContent></w:sdt>'
        '<w:r><w:t xml:space="preserve">（盖章有效）</w:t></w:r></w:p>'
    )


class TestDocxTextboxAndControls(unittest.TestCase):
    def _save(self, doc, d, name="tb.docx"):
        p = os.path.join(d, name)
        doc.save(p)
        return p

    def test_textbox_text_not_lost_and_not_duplicated(self):
        """文本框里的字必须一字不差地出现，且**只出现一次**（现代框的 Choice/Fallback 装的是同一段字）。"""
        import docx
        from docx.oxml import parse_xml
        with tempfile.TemporaryDirectory() as d:
            doc = docx.Document()
            doc.add_paragraph("正文第一段 BODY_ONE")
            p = doc.add_paragraph()
            p._p.append(parse_xml(_modern_textbox_run(["框内要点甲 TB_A", "框内要点乙 TB_B"])))
            p2 = doc.add_paragraph()
            p2._p.append(parse_xml(_legacy_textbox_run(["老式框里的字 TB_LEGACY"])))
            out = DX.docx_to_markdown(self._save(doc, d))
            self.assertIn("BODY_ONE", out, "正文不受影响")
            for token in ("TB_A", "TB_B", "TB_LEGACY"):
                self.assertEqual(out.count(token), 1, "%s 必须恰好出现 1 次（丢＝丢字·2 次＝重复喂模型）" % token)

    def test_block_content_control_not_lost(self):
        """块级内容控件（w:sdt）里整段整表的字，重排抽取必须走得进去。"""
        import docx
        from docx.oxml import parse_xml
        with tempfile.TemporaryDirectory() as d:
            doc = docx.Document()
            doc.add_paragraph("正文 BODY_TWO")
            doc.element.body.append(parse_xml(
                '<w:sdt %s><w:sdtPr><w:alias w:val="客户名称"/></w:sdtPr><w:sdtContent>'
                '<w:p><w:r><w:t>块级控件里的字 BLOCK_SDT</w:t></w:r></w:p>'
                '</w:sdtContent></w:sdt>' % _W_NS))
            out = DX.docx_to_markdown(self._save(doc, d))
            self.assertIn("BODY_TWO", out)
            self.assertEqual(out.count("BLOCK_SDT"), 1, "块级内容控件里的字不许丢，也不许重复")

    def test_inline_content_control_keeps_line_intact(self):
        """行内内容控件：整行必须连起来还原成「合同签署方：<控件里的字>（盖章有效）」，控件里的字不许被吃掉。"""
        import docx
        from docx.oxml import parse_xml
        with tempfile.TemporaryDirectory() as d:
            doc = docx.Document()
            doc.element.body.insert(0, parse_xml(_inline_sdt_paragraph_xml()))
            out = DX.docx_to_markdown(self._save(doc, d))
            self.assertIn("合同签署方：行内控件里的字 INLINE_SDT（盖章有效）", out,
                          "行内控件里的字必须按原位置接回这一行（p.text 读不到它＝人名凭空消失）")

    def test_textbox_inside_table_cell_not_lost(self):
        """表格单元格里锚定的文本框同样不许丢（报告里的批注框常这么放）。"""
        import docx
        from docx.oxml import parse_xml
        with tempfile.TemporaryDirectory() as d:
            doc = docx.Document()
            t = doc.add_table(rows=1, cols=2)
            t.cell(0, 0).text = "指标"
            cp = t.cell(0, 1).paragraphs[0]
            cp._p.append(parse_xml(_legacy_textbox_run(["格内框里的字 CELL_TB"])))
            out = DX.docx_to_markdown(self._save(doc, d))
            self.assertEqual(out.count("CELL_TB"), 1, "单元格里文本框的字不许丢，也不许重复")

    def test_plain_document_output_unchanged(self):
        """零回归钉子：不含文本框/控件的普通文档，抽出来必须与改前逐字一致（结构与顺序都不许动）。"""
        import docx
        with tempfile.TemporaryDirectory() as d:
            doc = docx.Document()
            doc.add_heading("一级大标题", level=1)
            doc.add_paragraph("这是正文第一段。")
            t = doc.add_table(rows=2, cols=2)
            t.cell(0, 0).text = "姓名"; t.cell(0, 1).text = "电话"
            t.cell(1, 0).text = "张三"; t.cell(1, 1).text = "13800000000"
            out = DX.docx_to_markdown(self._save(doc, d))
            self.assertEqual(
                out,
                "# 一级大标题\n这是正文第一段。\n\n| 姓名 | 电话 |\n| --- | --- |\n| 张三 | 13800000000 |",
                "普通文档的抽取结果一字不许变",
            )
            # keep_assets 是 C1 新加的分档开关：**默认关时必须与上面这串逐字相等**，
            # 且走 to_markdown 分发（新增参数一路传下去也不许把默认那条路带偏）。
            self.assertEqual(DX.docx_to_markdown(self._save(doc, d), keep_assets=False), out,
                             "keep_assets 默认关＝逐字零回归")
            self.assertEqual(DX.to_markdown(self._save(doc, d)), out, "分发口也必须零回归")


class TestXlsxExtract(unittest.TestCase):
    def test_xlsx_each_sheet_as_table(self):
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            wb = openpyxl.Workbook()
            ws = wb.active; ws.title = "城市表"
            ws.append(["城市", "人口"]); ws.append(["北京", 2000]); ws.append(["上海", 2400])
            ws2 = wb.create_sheet("产品表")
            ws2.append(["名称", "单价"]); ws2.append(["苹果", 5])
            p = os.path.join(d, "b.xlsx"); wb.save(p)
            out = DX.xlsx_to_markdown(p)
            self.assertIn("## 城市表", out, "每个 sheet 一个 ## 节")
            self.assertIn("## 产品表", out)
            self.assertIn("北京", out); self.assertIn("2400", out); self.assertIn("苹果", out)
            self.assertIn("| 城市 | 人口 |", out, "sheet 内容成 markdown 表")


class TestPptxExtract(unittest.TestCase):
    def test_pptx_each_slide_as_section(self):
        from pptx import Presentation
        from pptx.util import Inches
        with tempfile.TemporaryDirectory() as d:
            prs = Presentation()
            blank = prs.slide_layouts[6]
            for title, bullet in [("第一页标题", "第一页要点"), ("第二页标题", "第二页要点")]:
                slide = prs.slides.add_slide(blank)
                tb = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2)).text_frame
                tb.text = title
                tb.add_paragraph().text = bullet
            p = os.path.join(d, "c.pptx"); prs.save(p)
            out = DX.pptx_to_markdown(p)
            self.assertIn("## 第1页", out); self.assertIn("## 第2页", out)
            self.assertIn("第一页标题", out); self.assertIn("第二页要点", out)
            self.assertIn("### 第一页标题", out, "页内首条文字当 ### 小标题")


class TestPdfExtract(unittest.TestCase):
    def test_pdf_text_layer_with_heading_heuristic(self):
        from reportlab.pdfgen import canvas
        from reportlab.lib.pagesizes import A4
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "e.pdf")
            c = canvas.Canvas(p, pagesize=A4); W, H = A4
            c.setFont("Helvetica", 24); c.drawString(72, H - 100, "Big Title Here")
            c.setFont("Helvetica", 11); c.drawString(72, H - 140, "Normal body paragraph line.")
            c.showPage(); c.save()
            out = DX.pdf_to_markdown(p)
            self.assertIn("Big Title Here", out, "PDF 文字不丢")
            self.assertIn("Normal body paragraph line.", out)
            self.assertIn("## Big Title Here", out, "显著大字号→标题")
            self.assertIn("<!-- 第1页 -->", out, "分页标记在")


_CHART_DRAWING_P = (
    '<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" '
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">'
    '<wp:extent cx="5000000" cy="3000000"/><wp:docPr id="9" name="图表 1"/>'
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
    '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdChart9"/>'
    '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
)


def _inject_chart_drawing(path):
    """往一份 docx 正文末尾塞一个**图表形态**的 w:drawing（有壳、没有 a:blip）——
    python-docx 造不出图表，只能按 OOXML 直接注。"""
    import shutil
    import zipfile
    tmp = str(path) + ".base"
    shutil.copyfile(path, tmp)
    with zipfile.ZipFile(tmp) as zin:
        items = [(i, zin.read(i.filename)) for i in zin.infolist()]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zout:
        for i, data in items:
            if i.filename == "word/document.xml":
                data = data.decode("utf-8").replace("</w:body>", _CHART_DRAWING_P + "</w:body>").encode("utf-8")
            zout.writestr(i, data)
    os.remove(tmp)


class TestInventoryAssets(unittest.TestCase):
    """inventory_assets：重排会丢的非文字资产**只读盘点**——回执要逐项如实报数，全靠它数得准。
    铁律两条：①空样本必须报 0（否则本来该就地重排的场景会被误判成另存）；②读不出来绝不抛（不许连累主功能）。"""

    def _png(self):
        # 1×1 PNG（不引外部素材：写死一份最小合法字节）
        import base64
        return base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")

    def test_docx_counts_images_and_hyperlinks(self):
        import docx
        from docx.shared import Inches
        from docx.oxml.ns import qn
        from docx.oxml import OxmlElement
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "带图.docx")
            doc = docx.Document()
            doc.add_paragraph("正文一段。")
            doc.add_picture(io.BytesIO(self._png()), width=Inches(1))
            doc.add_picture(io.BytesIO(self._png()), width=Inches(1))
            para = doc.add_paragraph()
            rel = doc.part.relate_to("https://example.com/",
                                     "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
                                     is_external=True)
            hl = OxmlElement("w:hyperlink"); hl.set(qn("r:id"), rel)
            r = OxmlElement("w:r"); t = OxmlElement("w:t"); t.text = "外链文字"
            r.append(t); hl.append(r); para._p.append(hl)
            doc.save(p)
            res = DX.inventory_assets(p, "docx")
            self.assertEqual(res["images"], 2, res)
            self.assertGreaterEqual(res["hyperlinks"], 1, res)
            self.assertFalse(res["unknown"])

    def test_docx_textbox_is_not_counted_as_images(self):
        """一个现代文本框自带 w:drawing（mc:Choice）+ w:pict（mc:Fallback）两个壳——
        照壳数会把它算成「2 张图」，回填 N 张真图后再做减法就会剩下**并不存在的丢失图片**
        （明明没丢却报丢＝反方向的假话）。改数真图片引用（a:blip r:embed / v:imagedata r:id）后必须报 0 张图。"""
        import docx
        from docx.oxml import parse_xml
        from docx.shared import Inches
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "框.docx")
            doc = docx.Document()
            doc.add_paragraph("正文一段。")
            doc.add_paragraph()._p.append(parse_xml(_modern_textbox_run(["框里的字"])))
            doc.save(p)
            res = DX.inventory_assets(p, "docx")
            self.assertEqual(res["images"], 0, ("文本框不是图片，一张都不许算", res))
            self.assertEqual(res["textboxes"], 1, res)

            p2 = os.path.join(d, "框加图.docx")
            doc2 = docx.Document()
            doc2.add_picture(io.BytesIO(self._png()), width=Inches(1))
            doc2.add_paragraph()._p.append(parse_xml(_modern_textbox_run(["框里的字"])))
            doc2.save(p2)
            res2 = DX.inventory_assets(p2, "docx")
            self.assertEqual(res2["images"], 1, ("真图 1 张就报 1 张，框不许混进来", res2))
            self.assertEqual(res2["textboxes"], 1, res2)

    def test_docx_drawing_without_blip_counts_as_a_shape(self):
        """★铁律 0 钉子：Word 里的**图表 / SmartArt / 艺术字 / 矢量形状 / VML 水印**都是
        「有 w:drawing 或 w:pict 的壳、没有 a:blip」——只按真图片引用数图会把它们**数成 0**，
        于是回执一个字都不提、去向判定还从「另存新文件」翻成「就地覆盖原件」（2026-09-06 实测）。
        它们必须单独记进 shapes：既进得了盘点，也进得了「有资产会丢 → 另存」的判据。
        同时钉住不许误伤：真图片只算 images、文本框只算 textboxes，两者都不许混进 shapes。"""
        import zipfile
        import docx
        from docx.oxml import parse_xml
        from docx.shared import Inches
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "图表.docx")
            doc = docx.Document()
            doc.add_paragraph("正文一段。")
            doc.save(p)
            _inject_chart_drawing(p)
            with zipfile.ZipFile(p) as z:
                self.assertEqual(z.read("word/document.xml").decode("utf-8").count("<w:drawing"), 1)
            res = DX.inventory_assets(p, "docx")
            self.assertEqual(res["shapes"], 1, ("有壳没图的图表必须数得到", res))
            self.assertEqual(res["images"], 0, ("它不是图片，一张都不许算进 images", res))

            p2 = os.path.join(d, "图和框.docx")     # 反面：真图 + 文本框，shapes 必须是 0
            doc2 = docx.Document()
            doc2.add_picture(io.BytesIO(self._png()), width=Inches(1))
            doc2.add_paragraph()._p.append(parse_xml(_modern_textbox_run(["框里的字"])))
            doc2.save(p2)
            res2 = DX.inventory_assets(p2, "docx")
            self.assertEqual(res2["shapes"], 0, ("真图与文本框都不许被算成图形", res2))
            self.assertEqual(res2["images"], 1, res2)
            self.assertEqual(res2["textboxes"], 1, res2)

    def test_xlsx_counts_chart_and_formulas(self):
        import openpyxl
        from openpyxl.chart import BarChart, Reference
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "带图表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active
            ws["A1"] = 1; ws["A2"] = 2; ws["A3"] = 3
            ws["A4"] = "=SUM(A1:A3)"; ws["B1"] = "=A1*2"; ws["B2"] = "=A2*2"
            ch = BarChart(); ch.add_data(Reference(ws, min_col=1, min_row=1, max_row=3))
            ws.add_chart(ch, "D2"); wb.save(p)
            res = DX.inventory_assets(p, "xlsx")
            self.assertEqual(res["charts"], 1, res)
            self.assertEqual(res["formulas"], 3, res)
            self.assertFalse(res["unknown"])

    def test_pptx_background_only_when_explicit(self):
        """显式设了背景才算「会丢的资产」——继承母版的默认背景不能算，
        否则空白样例假阳性，会把「无资产＝就地重排」这条路误判掉。"""
        from pptx import Presentation
        from pptx.util import Inches
        with tempfile.TemporaryDirectory() as d:
            plain = os.path.join(d, "纯文本.pptx")
            prs = Presentation(); sl = prs.slides.add_slide(prs.slide_layouts[6])
            sl.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text_frame.text = "一句话"
            prs.save(plain)
            res = DX.inventory_assets(plain, "pptx")
            self.assertEqual(res["backgrounds"], 0, res)
            self.assertEqual(res["charts"], 0, res)
            self.assertEqual(res["images"], 0, res)
            self.assertFalse(res["unknown"])

            bg = os.path.join(d, "有背景.pptx")
            prs2 = Presentation(); sl2 = prs2.slides.add_slide(prs2.slide_layouts[6])
            sl2.background.fill.solid()
            prs2.save(bg)
            self.assertGreaterEqual(DX.inventory_assets(bg, "pptx")["backgrounds"], 1)

    def test_plain_text_all_zero(self):
        with tempfile.TemporaryDirectory() as d:
            for name in ("a.md", "b.txt"):
                p = os.path.join(d, name)
                with open(p, "w", encoding="utf-8") as f:
                    f.write("# 标题\n\n正文。")
                res = DX.inventory_assets(p)
                self.assertFalse(res["unknown"], name)
                for k in ("images", "textboxes", "hyperlinks", "charts", "pivots", "formulas", "backgrounds"):
                    self.assertEqual(res[k], 0, (name, k, res))

    def test_broken_file_never_raises(self):
        """盘点读不出来**绝不能**把一次本来能成的重排变成报错：吞掉异常、全 0 + unknown。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "坏.docx")
            with open(p, "wb") as f:
                f.write(b"\x00\x01not a zip")
            res = DX.inventory_assets(p, "docx")
            self.assertTrue(res["unknown"], res)
            self.assertEqual(res["images"], 0, res)
            self.assertEqual(DX.inventory_assets(os.path.join(d, "根本不存在.xlsx"))["unknown"], True)


class TestPassthroughAndErrors(unittest.TestCase):
    def test_md_txt_passthrough(self):
        with tempfile.TemporaryDirectory() as d:
            md = "# 标题\n\n正文。\n"
            p = os.path.join(d, "f.md")
            Path(p).write_text(md, encoding="utf-8")
            self.assertEqual(DX.to_markdown(p).strip(), md.strip(), "md 直读保原样")
            p2 = os.path.join(d, "g.txt")
            Path(p2).write_text("纯文本行", encoding="utf-8")
            self.assertEqual(DX.to_markdown(p2).strip(), "纯文本行")

    def test_gbk_txt_decodes(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "h.txt")
            Path(p).write_bytes("中文内容".encode("gb18030"))
            self.assertIn("中文内容", DX.to_markdown(p), "GBK 文本也要正确解码、不乱码")

    def test_unsupported_ext_raises(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.bin")
            Path(p).write_bytes(b"\x00\x01")
            with self.assertRaises(ValueError):
                DX.to_markdown(p)


if __name__ == "__main__":
    unittest.main()
