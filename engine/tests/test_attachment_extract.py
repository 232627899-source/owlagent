# -*- coding: utf-8 -*-
"""门禁：对话附件「各类文件兜底识别」——extract_attachment_text / extract_attachment_images / enrich_attachments_in_messages。

用户 2026-06-20 真机：上传 1.pdf 要翻译，模型却说"读不到"、跑去硬盘乱找、还让他重新上传。根因＝前端只在
浏览器里抽了 Word/Excel/纯文本，PPT/PDF/老格式/抽取失败的会以「原始字节(dataUrl)、无 text」到达，而三条
通道(openai/anthropic)的消息构造器都只认 files[].text → 模型啥也读不到。引擎侧补的这道兜底必须：
  ① 各类文档(docx/pptx/xlsx/txt/md/html/csv…)抽出文字注入 f["text"]；
  ② office 内嵌位图一并取出、追加到该条消息 images（用户要的「图片」也读到）；
  ③ PDF 绝不在此抽——留给 Anthropic 通道原生 document 块连图一起读（纯抽文字会丢图）；
  ④ 坏数据/坏 zip/空值一律不抛、如实返回 None/[]，绝不编造。
把这些钉成常驻断言：日后谁动这条管道、少认一类文件 / 把 PDF 也抽成纯文字丢了图，当场红灯。

全程离线：fixtures 由 python-docx/openpyxl/python-pptx 现造 + 手工 zip，绝不连网、绝不调任何模型。
"""
import base64
import io
import os
import shutil
import tempfile
import unittest
import zipfile
from unittest import mock

from owlagent_engine import agent, anthropic_chat, tools


def _data_url(mime, raw):
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"


def _docx_bytes(text):
    from docx import Document

    d = Document()
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def _xlsx_bytes(rows):
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _pptx_bytes(text):
    from pptx import Presentation
    from pptx.util import Inches

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])  # Blank
    tb = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2))
    tb.text_frame.text = text
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


def _zip_with_media(entries):
    """造一个含 media 图片的 zip（仿 office 内嵌图；extract_attachment_images 只按文件名取、不校验真 PNG）。

    entries: [(arcname, bytes)]。
    """
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for arc, data in entries:
            zf.writestr(arc, data)
    return buf.getvalue()


def _png_like(n):
    """仿 PNG 头 + 填充到 n 字节（不要求是真 PNG，只用于走 extract_attachment_images 的字节路径）。"""
    head = b"\x89PNG\r\n\x1a\n"
    return head + b"\x00" * max(0, n - len(head))


def _real_pdf(text=None, pages=1):
    """reportlab 现造一份真 PDF：共 pages 页。
    text 非空 → 每页写这行**英文**字（reportlab 内置 Helvetica，确保抽文字能原样抽回）；
    text=None → 全是空白页（仿扫描件/纯图片 PDF：抽不到文字 → 走「note-only」降级路径）。"""
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    for _ in range(max(1, pages)):
        if text:
            c.setFont("Helvetica", 12)
            c.drawString(72, 770, text)
        c.showPage()
    c.save()
    return buf.getvalue()


class TestExtractAttachmentText(unittest.TestCase):
    def test_txt_decoded(self):
        raw = "你好，这是一段中文 plus English.".encode("utf-8")
        out = tools.extract_attachment_text("note.txt", "text/plain", _data_url("text/plain", raw))
        self.assertIsNotNone(out)
        self.assertIn("你好", out)
        self.assertIn("English", out)

    def test_md_html_csv_decoded(self):
        for name, mime, body, needle in [
            ("a.md", "text/markdown", "# 标题\n正文", "标题"),
            ("a.html", "text/html", "<h1>页面</h1><p>内容</p>", "页面"),
            ("a.csv", "text/csv", "姓名,电话\n张三,13800138000", "13800138000"),
        ]:
            out = tools.extract_attachment_text(name, mime, _data_url(mime, body.encode("utf-8")))
            self.assertIsNotNone(out, name)
            self.assertIn(needle, out)

    def test_html_attachment_big5_declared_charset(self):
        """上传声明 big5 的繁体网页：必须按网页自报编码解出正文，绝不被 gb18030 兜底糊成乱码。"""
        zh = '<html><head><meta charset="big5"></head><body><p>繁體中文網頁附件 報價 50 萬</p></body></html>'
        out = tools.extract_attachment_text("page.html", "text/html", _data_url("text/html", zh.encode("big5")))
        self.assertIsNotNone(out)
        self.assertIn("繁體中文網頁附件", out)
        self.assertIn("50", out)

    def test_gbk_text_decoded(self):
        """非 UTF-8（国标 GBK）也要认出来——多编码逐个试，不能因编码不同就读不到。"""
        raw = "国标编码中文".encode("gbk")
        out = tools.extract_attachment_text("g.txt", "", _data_url("text/plain", raw))
        self.assertIsNotNone(out)
        self.assertIn("国标编码中文", out)

    def test_docx_text(self):
        url = _data_url(_DOCX_MIME, _docx_bytes("合同正文：甲方乙方约定如下"))
        out = tools.extract_attachment_text("c.docx", "", url)
        self.assertIsNotNone(out)
        self.assertIn("甲方乙方", out)

    def test_docx_textbox_and_content_control_text(self):
        """文本框(w:txbxContent)与内容控件(w:sdt)里的文字也要读出来——传单/海报/表单模板大量用这俩，
        旧写法只走 body 顶层段落/表格，会把这些字整段丢掉（用户：各类文件都要能读其文字）。"""
        from docx import Document
        from docx.oxml import parse_xml
        from docx.oxml.ns import qn

        d = Document()
        d.add_paragraph("普通正文 NORMAL_BODY")
        p = d.add_paragraph(); run = p.add_run()
        textbox_xml = (
            '<w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
            'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">'
            '<w:drawing><wp:inline><wp:extent cx="2000000" cy="1000000"/><wp:docPr id="1" name="TB"/>'
            '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
            '<wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>文本框里的字 TEXTBOX_CONTENT</w:t></w:r></w:p>'
            '</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>'
            '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
        )
        run._r.addnext(parse_xml(textbox_xml))
        sdt_xml = (
            '<w:sdt xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:sdtPr/><w:sdtContent><w:p><w:r><w:t>内容控件里的字 SDT_CONTENT</w:t></w:r></w:p>'
            '</w:sdtContent></w:sdt>'
        )
        d.element.body.append(parse_xml(sdt_xml))
        buf = io.BytesIO(); d.save(buf)
        out = tools.extract_attachment_text("form.docx", "", _data_url(_DOCX_MIME, buf.getvalue())) or ""
        self.assertIn("NORMAL_BODY", out)         # 普通正文仍在
        self.assertIn("TEXTBOX_CONTENT", out)     # 文本框文字不再丢
        self.assertIn("SDT_CONTENT", out)         # 内容控件文字不再丢

    def test_docx_modern_textbox_not_duplicated_and_inline_control_read(self):
        """现代文本框（mc:Choice + mc:Fallback 装同一段字）只算一次；行内内容控件里的字读得到。

        2026-09-06 实测：旧写法直接 iter(w:txbxContent)，Choice 与 Fallback 各取一遍＝同一段话
        给模型喂两份、灌进知识库存两份；而行内 w:sdt 里的字（合同「签署方」）两条路都读不到＝丢字。"""
        from docx import Document
        from docx.oxml import parse_xml

        NS = ('xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
              'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
              'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
              'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
              'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
              'xmlns:v="urn:schemas-microsoft-com:vml"')
        box = '<w:p %s><w:r><w:t>框里的字 DUP_ONCE</w:t></w:r></w:p>' % NS
        run = (
            '<w:r %s><mc:AlternateContent><mc:Choice Requires="wps">'
            '<w:drawing><wp:inline><wp:extent cx="1000000" cy="500000"/><wp:docPr id="9" name="TB"/>'
            '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
            '<wps:wsp><wps:txbx><w:txbxContent>%s</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>'
            '</a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>'
            '<mc:Fallback><w:pict><v:shape id="_x0000_s1030" type="#_x0000_t202">'
            '<v:textbox><w:txbxContent>%s</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>'
            '</mc:AlternateContent></w:r>' % (NS, box, box)
        )
        inline_p = (
            '<w:p %s><w:r><w:t xml:space="preserve">合同签署方：</w:t></w:r>'
            '<w:sdt><w:sdtPr/><w:sdtContent><w:r><w:t>李某某 INLINE_SDT</w:t></w:r></w:sdtContent></w:sdt>'
            '<w:r><w:t xml:space="preserve">（盖章有效）</w:t></w:r></w:p>' % NS
        )
        d = Document()
        p = d.add_paragraph()
        p._p.append(parse_xml(run))
        d.element.body.insert(0, parse_xml(inline_p))
        buf = io.BytesIO(); d.save(buf)
        out = tools.extract_attachment_text("box.docx", "", _data_url(_DOCX_MIME, buf.getvalue())) or ""
        self.assertEqual(out.count("DUP_ONCE"), 1, "现代文本框的字只能算一次（Choice/Fallback 是同一段）")
        self.assertIn("合同签署方：李某某 INLINE_SDT（盖章有效）", out, "行内内容控件里的字不许丢")

    def test_xlsx_text(self):
        url = _data_url(_XLSX_MIME, _xlsx_bytes([["姓名", "电话"], ["张三", "13800138000"]]))
        out = tools.extract_attachment_text("c.xlsx", "", url)
        self.assertIsNotNone(out)
        self.assertIn("张三", out)
        self.assertIn("13800138000", out)

    def test_pptx_text(self):
        url = _data_url(_PPTX_MIME, _pptx_bytes("季度路演标题"))
        out = tools.extract_attachment_text("c.pptx", "", url)
        self.assertIsNotNone(out)
        self.assertIn("季度路演标题", out)

    def test_pptx_speaker_notes_are_read(self):
        """演讲者备注（备注栏讲稿）：台上不显示但常是最完整的逐字讲稿——必须一并读到，
        否则上传 PPT 让翻译/总结时会漏掉最丰富的那部分文字（与正文同等的"各类文件都要能读其文字"）。"""
        from pptx import Presentation
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = "台面标题文字"
        slide.notes_slide.notes_text_frame.text = "备注栏里的演讲讲稿，台上不显示但是真内容。"
        buf = io.BytesIO(); prs.save(buf)
        out = tools.extract_attachment_text("讲稿.pptx", "", _data_url(_PPTX_MIME, buf.getvalue()))
        self.assertIsNotNone(out)
        self.assertIn("台面标题文字", out, "正文照常读到")
        self.assertIn("备注栏里的演讲讲稿", out, "演讲者备注绝不能漏读")
        self.assertIn("演讲者备注", out, "备注应有清晰小标题标注，区别于台面正文")

    def test_docx_merged_cell_text_not_duplicated(self):
        """横向合并的表头/跨列标签：python-docx 会让被合并跨过的每个网格位返回同一个 <w:tc>，
        逐格取就把合并表头重复成「表头 | 表头 | 表头」（喂模型成噪声、灌进知识库变垃圾）。
        必须按 tc 身份去重；同时合法重复值（不同单元格但值相同，如「是 | 是 | 否」）绝不能被误合并丢列。"""
        import docx
        d = docx.Document()
        t = d.add_table(rows=2, cols=3)
        t.cell(0, 0).text = "合并表头HEAD"
        t.cell(0, 0).merge(t.cell(0, 2))           # 横向合并三格
        t.cell(1, 0).text = "是"; t.cell(1, 1).text = "是"; t.cell(1, 2).text = "否"
        buf = io.BytesIO(); d.save(buf)
        out = tools.extract_attachment_text("m.docx", "", _data_url(_DOCX_MIME, buf.getvalue())) or ""
        self.assertEqual(out.count("HEAD"), 1, "合并表头只能出现一次、绝不重复")
        self.assertIn("是 | 是 | 否", out, "合法重复值是真数据，绝不能被误合并丢列")

    def test_pptx_merged_cell_no_empty_padding(self):
        """PPT 表格的合并占位格（is_spanned）文字恒空：要跳过，免合并表头后拖出「表头 |  | 」成片空列噪声。"""
        from pptx import Presentation
        from pptx.util import Inches
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        tbl = slide.shapes.add_table(2, 3, Inches(1), Inches(1), Inches(8), Inches(2)).table
        tbl.cell(0, 0).text = "合并表头PHEAD"
        tbl.cell(0, 0).merge(tbl.cell(0, 2))
        tbl.cell(1, 0).text = "X"; tbl.cell(1, 1).text = "Y"; tbl.cell(1, 2).text = "Z"
        buf = io.BytesIO(); prs.save(buf)
        out = tools.extract_attachment_text("p.pptx", "", _data_url(_PPTX_MIME, buf.getvalue())) or ""
        self.assertIn("合并表头PHEAD", out)
        self.assertNotIn("PHEAD |", out, "合并表头后面绝不拖出空列分隔")
        self.assertIn("X | Y | Z", out, "未合并的真数据行三列照常保留")

    def test_xlsx_cell_with_newline_keeps_row_on_one_line(self):
        """Excel 单元格里按 Alt+Enter 换行（备注/地址/描述很常见）：表格行靠换行分隔，
        单元格内换行会把一行劈成几行——后半截变没表头的「幽灵行」、前半截丢列，结构错乱。
        必须把内换行压成空格、内容一字不丢、行不被劈开。"""
        from openpyxl import Workbook

        wb = Workbook()
        ws = wb.active
        ws.append(["姓名", "备注"])
        ws["A2"] = "张三"; ws["B2"] = "第一行\n第二行"   # 单元格内换行
        ws["A3"] = "李四"; ws["B3"] = "正常"
        buf = io.BytesIO(); wb.save(buf)
        out = tools.extract_attachment_text("note.xlsx", "", _data_url(_XLSX_MIME, buf.getvalue())) or ""
        self.assertIn("张三,第一行 第二行", out, "内换行压成空格、整行不被劈开")
        self.assertNotIn("第一行\n第二行", out, "单元格内绝不还残留换行把一格劈成两行")
        self.assertIn("李四,正常", out)

    def test_docx_table_cell_with_newline_keeps_row_intact(self):
        """Word 表格单元格内多段（含换行）：逐行输出时会把一行劈成几行、列数错乱。压成空格、内容不丢。"""
        import docx
        d = docx.Document()
        t = d.add_table(rows=2, cols=2)
        t.cell(0, 0).text = "a"; t.cell(0, 1).text = "多段第一行\n多段第二行"
        t.cell(1, 0).text = "b"; t.cell(1, 1).text = "c"
        buf = io.BytesIO(); d.save(buf)
        out = tools.extract_attachment_text("t.docx", "", _data_url(_DOCX_MIME, buf.getvalue())) or ""
        self.assertIn("a | 多段第一行 多段第二行", out)
        self.assertIn("b | c", out)
        self.assertNotIn("多段第一行\n多段第二行", out, "单元格内绝不还残留换行把一格劈成两行")

    def test_pptx_table_cell_with_newline_keeps_row_intact(self):
        """PPT 表格单元格内多行同理：压成空格、保持单行、内容不丢。"""
        from pptx import Presentation
        from pptx.util import Inches
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        tbl = slide.shapes.add_table(2, 2, Inches(1), Inches(1), Inches(8), Inches(2)).table
        tbl.cell(0, 0).text = "a"; tbl.cell(0, 1).text = "上行\n下行"
        tbl.cell(1, 0).text = "b"; tbl.cell(1, 1).text = "c"
        buf = io.BytesIO(); prs.save(buf)
        out = tools.extract_attachment_text("t.pptx", "", _data_url(_PPTX_MIME, buf.getvalue())) or ""
        self.assertIn("a | 上行 下行", out)
        self.assertIn("b | c", out)

    def test_xlsx_formula_without_cache_falls_back_to_formula_text(self):
        """工具/程序生成的表常只存公式、不存缓存结果；data_only 读这些格会得到空。
        绝不让整列计算结果凭空消失（不丢产出）——没有缓存值就退一步显示公式文本(=A2*B2)。"""
        from openpyxl import Workbook

        wb = Workbook()
        ws = wb.active
        ws.append(["单价", "数量", "金额"])
        ws["A2"] = 10; ws["B2"] = 3; ws["C2"] = "=A2*B2"   # 公式、无缓存结果
        ws["A3"] = 20; ws["B3"] = 5; ws["C3"] = "=A3*B3"
        buf = io.BytesIO(); wb.save(buf)
        out = tools.extract_attachment_text("calc.xlsx", "", _data_url(_XLSX_MIME, buf.getvalue())) or ""
        self.assertIn("金额", out)                # 表头在
        self.assertIn("=A2*B2", out)             # 计算列不再变空白——退显公式文本
        self.assertIn("=A3*B3", out)
        # 整列没被"行尾空单元格"裁掉：金额列的两个值都跟在各自行后
        self.assertIn("10,3,=A2*B2", out)
        self.assertIn("20,5,=A3*B3", out)

    def test_ext_inferred_from_mime_when_name_has_no_ext(self):
        raw = "凭MIME认出来".encode("utf-8")
        out = tools.extract_attachment_text("无扩展名文件", "text/plain", _data_url("text/plain", raw))
        self.assertIsNotNone(out)
        self.assertIn("凭MIME", out)

    def test_pdf_excluded_returns_none(self):
        """PDF 绝不在此抽文字——留给 Anthropic 通道原生 document 块（连图一起读，纯抽会丢图）。"""
        out = tools.extract_attachment_text(
            "doc.pdf", "application/pdf", "data:application/pdf;base64,JVBERi0x"
        )
        self.assertIsNone(out)

    def test_garbage_returns_none_no_crash(self):
        # 假 docx（不是真 zip）→ _extract_office_text 报错说明被识别成"非正文"→ None，绝不把错误说明当正文塞给模型
        self.assertIsNone(
            tools.extract_attachment_text("x.docx", "", _data_url("application/octet-stream", b"not a real zip"))
        )
        self.assertIsNone(tools.extract_attachment_text("x.txt", "", None))
        self.assertIsNone(tools.extract_attachment_text("", "", ""))
        # 未知扩展名 + **二进制**内容 → 仍 None（绝不把二进制 latin-1 硬解成乱码塞给模型）
        self.assertIsNone(
            tools.extract_attachment_text("weird.xyz", "", _data_url("x/y", bytes(range(256)) * 8))
        )

    def test_unknown_ext_text_is_read(self):
        """扩展名不在已知名单里、但内容确是纯文本（如 .kt/.swift/.bat/.env/.ipynb 等）→ 按真实字节嗅探后照样读出来，
        绝不因『不认识这个扩展名』就静默丢掉（用户：各类文件都要能读其文字）。"""
        kt = "fun main() {\n    println(\"你好，世界\")\n}\n".encode("utf-8")
        out = tools.extract_attachment_text("Main.kt", "", _data_url("application/octet-stream", kt))
        self.assertIsNotNone(out)
        self.assertIn("println", out)
        self.assertIn("你好，世界", out)
        # 非 UTF-8（GBK）的未知扩展名文本同样要认
        gbk = "配置项=数值".encode("gbk")
        out2 = tools.extract_attachment_text("a.cfgx", "", _data_url("application/octet-stream", gbk))
        self.assertIsNotNone(out2)
        self.assertIn("配置项", out2)


class TestExtractAttachmentImages(unittest.TestCase):
    def test_office_embedded_image_picked(self):
        raw = _zip_with_media(
            [("word/document.xml", b"<xml/>"), ("word/media/image1.png", _png_like(5000))]
        )
        out = tools.extract_attachment_images("c.docx", "", _data_url(_DOCX_MIME, raw))
        self.assertEqual(len(out), 1, out)
        self.assertTrue(out[0].startswith("data:image/png;base64,"))

    def test_tiny_and_vector_images_skipped(self):
        raw = _zip_with_media(
            [
                ("word/media/icon.png", _png_like(100)),  # 太小(<3072)→跳过（图标/项目符号碎图）
                ("word/media/draw.emf", _png_like(9000)),  # 矢量 emf 渲染不了→跳过
                ("word/media/photo.jpeg", _png_like(9000)),  # 正常 → 取
            ]
        )
        out = tools.extract_attachment_images("c.docx", "", _data_url(_DOCX_MIME, raw))
        self.assertEqual(len(out), 1, out)
        self.assertTrue(out[0].startswith("data:image/jpeg;base64,"))

    def test_pdf_and_text_yield_no_images(self):
        # PDF 不在此拆图（走原生 document 块）；纯文本无内嵌 zip 媒体
        self.assertEqual(
            tools.extract_attachment_images("a.pdf", "application/pdf", "data:application/pdf;base64,JVBE"), []
        )
        self.assertEqual(
            tools.extract_attachment_images("a.txt", "text/plain", _data_url("text/plain", b"hi")), []
        )

    def test_cap_max_images(self):
        entries = [("xl/media/image%d.png" % i, _png_like(4000)) for i in range(40)]
        out = tools.extract_attachment_images("big.xlsx", "", _data_url(_XLSX_MIME, _zip_with_media(entries)))
        self.assertEqual(len(out), tools._ATTACH_IMG_MAX)

    def test_bad_zip_returns_empty(self):
        out = tools.extract_attachment_images("c.docx", "", _data_url(_DOCX_MIME, b"definitely not a zip"))
        self.assertEqual(out, [])


class TestEnrichAttachmentsInMessages(unittest.TestCase):
    def test_textfile_gets_text_injected(self):
        raw = "需要被读到的正文".encode("utf-8")
        msgs = [
            {
                "role": "user",
                "content": "看看附件",
                "files": [{"name": "a.txt", "mime": "text/plain", "dataUrl": _data_url("text/plain", raw)}],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        self.assertIn("需要被读到的正文", msgs[0]["files"][0].get("text") or "")

    def test_docx_gets_text_injected(self):
        msgs = [
            {
                "role": "user",
                "content": "翻译",
                "files": [{"name": "c.docx", "dataUrl": _data_url(_DOCX_MIME, _docx_bytes("正文甲方乙方"))}],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        self.assertIn("甲方乙方", msgs[0]["files"][0].get("text") or "")

    def test_pdf_kept_for_native_block(self):
        """PDF 在 enrich 后仍无 text、不进 images——必须原样留给 Anthropic 通道原生 document 块连图一起读。"""
        msgs = [
            {
                "role": "user",
                "content": "把里面的文字全部翻译成中文",
                "files": [{"name": "1.pdf", "mime": "application/pdf", "dataUrl": "data:application/pdf;base64,JVBERi0x"}],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        self.assertIsNone(msgs[0]["files"][0].get("text"))
        self.assertFalse(msgs[0].get("images"))

    def test_office_image_attached_to_message_images(self):
        """office 内嵌图片要挂到该条消息 images（各通道都当图看）；本例假 docx 抽不出文字但图照样取到。"""
        raw = _zip_with_media([("word/media/image1.png", _png_like(5000))])
        msgs = [{"role": "user", "content": "看图", "files": [{"name": "c.docx", "dataUrl": _data_url(_DOCX_MIME, raw)}]}]
        tools.enrich_attachments_in_messages(msgs)
        imgs = msgs[0].get("images")
        self.assertTrue(imgs)
        self.assertEqual(len(imgs), 1)
        self.assertTrue(imgs[0].startswith("data:image/png;base64,"))

    def test_office_image_appended_to_existing_images(self):
        raw = _zip_with_media([("ppt/media/image1.jpeg", _png_like(5000))])
        msgs = [
            {
                "role": "user",
                "content": "看",
                "images": ["data:image/png;base64,AAAA"],  # 用户原本就传了一张图
                "files": [{"name": "deck.pptx", "dataUrl": _data_url(_PPTX_MIME, raw)}],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        imgs = msgs[0]["images"]
        self.assertEqual(len(imgs), 2)  # 原有 1 张 + 内嵌 1 张
        self.assertEqual(imgs[0], "data:image/png;base64,AAAA")

    def test_already_extracted_text_untouched(self):
        """前端已抽好文字、又没带原始字节的：原样不动（不重复抽、也不因缺 dataUrl 出错）。"""
        msgs = [{"role": "user", "content": "x", "files": [{"name": "a.docx", "text": "前端已抽好的正文"}]}]
        tools.enrich_attachments_in_messages(msgs)
        self.assertEqual(msgs[0]["files"][0]["text"], "前端已抽好的正文")

    def test_frontend_text_kept_but_embedded_image_still_extracted(self):
        """关键铁律：前端已抽出文字(mammoth)的 Word，只要带上了原始字节，内嵌图片照样要取出来——

        用户 2026-06-20：文字/图片都要读。前端抽文字会把 Word 里的配图丢掉，这里必须把图补回来；
        且绝不覆盖前端已抽好的文字（沿用它，不重复抽）。"""
        raw = _zip_with_media([("word/media/image1.png", _png_like(5000))])
        msgs = [
            {
                "role": "user",
                "content": "看这份带图的 Word",
                "files": [
                    {"name": "c.docx", "text": "前端已抽好的正文", "dataUrl": _data_url(_DOCX_MIME, raw)}
                ],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        self.assertEqual(msgs[0]["files"][0]["text"], "前端已抽好的正文")  # 文字沿用前端的、没被覆盖
        imgs = msgs[0].get("images")
        self.assertTrue(imgs and len(imgs) == 1)  # 内嵌图照样取出来了
        self.assertTrue(imgs[0].startswith("data:image/png;base64,"))

    def test_assistant_message_untouched(self):
        msgs = [{"role": "assistant", "content": "历史回复", "files": [{"name": "a.txt", "dataUrl": _data_url("text/plain", b"hi")}]}]
        tools.enrich_attachments_in_messages(msgs)
        self.assertIsNone(msgs[0]["files"][0].get("text"))

    def test_no_crash_on_weird_shapes(self):
        # 各种畸形输入都不许抛
        tools.enrich_attachments_in_messages(None)
        tools.enrich_attachments_in_messages([])
        tools.enrich_attachments_in_messages([{"role": "user"}])  # 无 files
        tools.enrich_attachments_in_messages([{"role": "user", "files": [None, "x", {"name": "a"}]}])


class TestOversizedPdfFallback(unittest.TestCase):
    """门禁：超出 Anthropic 通道原生 document 块硬上限（≤100 页 / ~32MB）的 PDF 要「优雅降级」成文字。

    Anthropic 通道把 PDF 当原生 document 块直读（连图带版式），但有硬上限：超页/超大整轮会 400。而前端单文件
    放到 60MB——于是一份又大又多页的 PDF 会再次变成「为什么读不了」。这里钉死降级铁律：
      · 在上限内的 PDF（哪怕是真 PDF）→ enrich 一字不动、原样留给原生块（reason="" / 绝不降级）；
      · 超大 / 超页的 PDF → 退一步抽出其**文字**注入 text（图只能丢、并如实说明），让模型至少读到字；
      · 超大 / 超页但抽不到文字（扫描件/纯图片 PDF）→ 只留一行如实说明「未能提取到可读文字、建议压缩或拆分」，
        绝不静默丢、更绝不编造内容；
      · 降级后在 Anthropic 通道里就是个**文字块**（不再是 document 块）——彻底躲开 400。
    谁日后把上限判定改坏（正常 PDF 被误降级丢图 / 超大 PDF 不降级照样撞 400），这里当场红灯。
    全程离线：reportlab 现造真 PDF，上限常量用 mock 压小来逼出超限分支，绝不连网、绝不调任何模型。"""

    _PDF_MIME = "application/pdf"

    def test_within_limits_real_pdf_stays_native(self):
        """关键不回归：一份**真**·在上限内的 PDF，helper 判「不超限」、enrich 后仍无 text/无 images
        ——原样留给原生 document 块（连图带版式读）。绝不因为加了降级逻辑就误伤正常 PDF。"""
        raw = _real_pdf("A normal small pdf within all limits.")
        self.assertEqual(tools._pdf_native_fallback_text(_data_url(self._PDF_MIME, raw)), ("", None))
        msgs = [
            {
                "role": "user",
                "content": "把里面的文字翻译成中文",
                "files": [{"name": "ok.pdf", "mime": self._PDF_MIME, "dataUrl": _data_url(self._PDF_MIME, raw)}],
            }
        ]
        tools.enrich_attachments_in_messages(msgs)
        self.assertIsNone(msgs[0]["files"][0].get("text"))  # 没被抽成文字
        self.assertFalse(msgs[0].get("images"))  # 没乱挂图

    def test_oversized_too_large_with_text_falls_back(self):
        """体积超上限 + 能抽出文字 → enrich 把文字注入 text（含「体积过大」说明 + 抽出的正文）、不挂图。"""
        raw = _real_pdf("Oversized PDF body text that must survive as plain text.")
        msgs = [
            {
                "role": "user",
                "content": "翻译这份大 PDF",
                "files": [{"name": "big.pdf", "mime": self._PDF_MIME, "dataUrl": _data_url(self._PDF_MIME, raw)}],
            }
        ]
        with mock.patch.object(tools, "_PDF_NATIVE_MAX_BYTES", 16):  # 压到 16 字节 → 任何真 PDF 都「超大」
            tools.enrich_attachments_in_messages(msgs)
        txt = msgs[0]["files"][0].get("text") or ""
        self.assertIn("体积过大", txt)
        self.assertIn("已改为只提取其文字", txt)
        self.assertIn("Oversized PDF body text that must survive", txt)  # 原文真被抽进来了
        self.assertFalse(msgs[0].get("images"))  # PDF 不挂图（图本就丢，绝不伪造）

    def test_oversized_too_many_pages_with_text_falls_back(self):
        """页数超上限（体积没超）→ 走页数分支，注入文字含「页数过多」说明。"""
        raw = _real_pdf("Page text here.", pages=3)
        msgs = [
            {
                "role": "user",
                "content": "翻译这份多页 PDF",
                "files": [{"name": "many.pdf", "mime": self._PDF_MIME, "dataUrl": _data_url(self._PDF_MIME, raw)}],
            }
        ]
        with mock.patch.object(tools, "_PDF_NATIVE_MAX_PAGES", 0):  # 上限 0 页 → 任何 PDF 都「超页」
            tools.enrich_attachments_in_messages(msgs)
        txt = msgs[0]["files"][0].get("text") or ""
        self.assertIn("页数过多", txt)
        self.assertIn("Page text here.", txt)

    def test_oversized_scanned_no_text_note_only(self):
        """超大 + 抽不到文字（空白/扫描件 PDF）→ 只留如实说明、不编造正文、不挂图。"""
        raw = _real_pdf(text=None, pages=2)  # 空白页：抽不到字
        msgs = [
            {
                "role": "user",
                "content": "翻译这份扫描件",
                "files": [{"name": "scan.pdf", "mime": self._PDF_MIME, "dataUrl": _data_url(self._PDF_MIME, raw)}],
            }
        ]
        with mock.patch.object(tools, "_PDF_NATIVE_MAX_BYTES", 16):
            tools.enrich_attachments_in_messages(msgs)
        txt = msgs[0]["files"][0].get("text") or ""
        self.assertIn("未能提取到可读文字", txt)
        self.assertIn("扫描件", txt)
        self.assertNotIn("已改为只提取其文字", txt)  # 没正文就绝不冒充「提取到文字」
        self.assertFalse(msgs[0].get("images"))

    def test_oversized_pdf_degrades_to_text_block_in_membership_channel(self):
        """收口证据：超大 PDF 经 enrich 后在**Anthropic 通道**里变成纯文字块、不再是 document 块——彻底躲开 400。"""
        raw = _real_pdf("Channel level proof body text.")
        msgs = [
            {
                "role": "user",
                "content": "翻译这份大 PDF",
                "files": [{"name": "big.pdf", "mime": self._PDF_MIME, "dataUrl": _data_url(self._PDF_MIME, raw)}],
            }
        ]
        with mock.patch.object(tools, "_PDF_NATIVE_MAX_BYTES", 16):
            tools.enrich_attachments_in_messages(msgs)
        blocks = anthropic_chat.build_messages(msgs)[0]["content"]
        self.assertEqual([b for b in blocks if b.get("type") == "document"], [])  # 绝不再发 document 块（否则 400）
        all_text = "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        self.assertIn("Channel level proof body text.", all_text)  # 抽出的文字进了文字块
        self.assertIn("体积过大", all_text)

    def test_oversized_pdf_text_reaches_text_only_channel(self):
        """收口·text-only 通道也读得到字：超大 PDF 经 enrich 降级后——
          · openai 兼容(text-only)把抽出的文字并进正文（这条通道本就不发文件原件）。"""
        raw = _real_pdf("Other channel proof body text.")
        msgs = [
            {
                "role": "user",
                "content": "翻译这份大 PDF",
                "files": [{"name": "big.pdf", "mime": self._PDF_MIME, "dataUrl": _data_url(self._PDF_MIME, raw)}],
            }
        ]
        with mock.patch.object(tools, "_PDF_NATIVE_MAX_BYTES", 16):
            tools.enrich_attachments_in_messages(msgs)

        # openai 兼容(text-only)通道：抽出的文字并进正文（该通道本就不发文件原件）
        user = agent._openai_messages("系统提示", msgs)[1]
        joined = (
            user["content"]
            if isinstance(user["content"], str)
            else "\n".join(c.get("text", "") for c in user["content"] if c.get("type") == "text")
        )
        self.assertIn("Other channel proof body text.", joined)

    def test_pdf_with_preexisting_text_left_untouched(self):
        """防御性：万一某条 PDF 附件已带 text（异常来路），enrich 不重判降级、不覆盖、不挂图、不抛。"""
        msgs = [
            {
                "role": "user",
                "content": "x",
                "files": [{"name": "p.pdf", "mime": self._PDF_MIME, "text": "已有的文字", "dataUrl": "data:application/pdf;base64,JVBERi0x"}],
            }
        ]
        with mock.patch.object(tools, "_PDF_NATIVE_MAX_BYTES", 1):  # 即便上限压到极小也不该改已有 text
            tools.enrich_attachments_in_messages(msgs)
        self.assertEqual(msgs[0]["files"][0]["text"], "已有的文字")
        self.assertFalse(msgs[0].get("images"))


_ODF_NS = "urn:oasis:names:tc:opendocument:xmlns:"


def _odf_bytes(body_tag, inner_xml):
    """现造一份 OpenDocument(.ods/.odt)：只塞最小 content.xml（office:body 里放 spreadsheet/text）。"""
    content = (
        '<?xml version="1.0"?>'
        '<office:document-content xmlns:office="%soffice:1.0" '
        'xmlns:table="%stable:1.0" xmlns:text="%stext:1.0">'
        "<office:body><office:%s>%s</office:%s></office:body>"
        "</office:document-content>"
    ) % (_ODF_NS, _ODF_NS, _ODF_NS, body_tag, inner_xml, body_tag)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("content.xml", content)
    return buf.getvalue()


class TestOpenDocumentTableExtraction(unittest.TestCase):
    """OpenDocument(LibreOffice/OpenOffice .ods/.odt)表格抽取：要按行整行取、单元格用 | 连，
    绝不把一行拍成「每格一行」的散字而丢掉行列关系（与 docx/pptx/xlsx 读取口径一致）。"""

    def _extract(self, raw):
        from owlagent_engine.batchextract import _opendoc_to_text
        return _opendoc_to_text(raw)

    def test_ods_spreadsheet_rows_kept_as_rows(self):
        rows = (
            "<table:table-row><table:table-cell><text:p>姓名</text:p></table:table-cell>"
            "<table:table-cell><text:p>电话</text:p></table:table-cell></table:table-row>"
            "<table:table-row><table:table-cell><text:p>张三</text:p></table:table-cell>"
            "<table:table-cell><text:p>13800138000</text:p></table:table-cell></table:table-row>"
        )
        body = '<table:table table:name="S">%s</table:table>' % rows
        out = self._extract(_odf_bytes("spreadsheet", body))
        self.assertIn("姓名 | 电话", out)
        self.assertIn("张三 | 13800138000", out, "一行的姓名与电话绝不被拆成两行")
        self.assertNotIn("姓名\n电话", out, "整行绝不被拍成每格一行")

    def test_ods_merged_and_multiparagraph_cells(self):
        rows = (
            '<table:table-row><table:table-cell table:number-columns-spanned="2">'
            "<text:p>合并备注</text:p></table:table-cell><table:covered-table-cell/></table:table-row>"
            "<table:table-row><table:table-cell><text:p>多段A</text:p><text:p>多段B</text:p></table:table-cell>"
            "<table:table-cell><text:p>x</text:p></table:table-cell></table:table-row>"
        )
        body = '<table:table table:name="S">%s</table:table>' % rows
        out = self._extract(_odf_bytes("spreadsheet", body))
        self.assertIn("合并备注", out)
        self.assertNotIn("合并备注 |", out, "被合并跨过的占位格要跳过，绝不拖出空列")
        self.assertIn("多段A 多段B | x", out, "单元格内多段接成一行、绝不把一行劈开")

    def test_odt_paragraphs_and_table_in_order(self):
        body = (
            "<text:h>标题</text:h><text:p>第一段</text:p>"
            '<table:table table:name="t"><table:table-row>'
            "<table:table-cell><text:p>A</text:p></table:table-cell>"
            "<table:table-cell><text:p>B</text:p></table:table-cell>"
            "</table:table-row></table:table>"
            "<text:p>结尾段</text:p>"
        )
        out = self._extract(_odf_bytes("text", body))
        self.assertEqual(out, "标题\n第一段\nA | B\n结尾段", "表外段落各成一行、表格行整行、原顺序保留")


class TestEmailCharsetRobustExtraction(unittest.TestCase):
    """邮件(.eml/.mht/.mhtml)正文编码兜底：老式中文邮件客户端（Foxmail / Outlook Express / 很多业务系统自动发的）
    常**不声明 charset**、正文却是 8-bit GBK——交给 email 库默认按 ascii/utf-8 解会整段糊成乱码、中文正文全丢。
    _eml_to_text 必须按真实编码解：声明了就按声明、没声明 / 声明的编码不灵就走 _decode_text 智能兜底
    （与读盘同口径·绝不丢字）。这一组钉死那个静默丢正文的坑——谁日后把它改回硬写 utf-8，当场红灯。"""

    def _eml(self, raw):
        from owlagent_engine.batchextract import _eml_to_text
        return _eml_to_text(raw)

    def test_plaintext_no_charset_raw_gbk_body_not_mojibake(self):
        # 核心缺陷场景：纯文本邮件不声明 charset、正文是裸 8-bit GBK → 必须正确解出中文，绝不糊成乱码。
        zh = "你好，这是没有声明编码的中文邮件正文。报价单见附件，金额十万元。"
        raw = b"From: a@x.com\r\nSubject: hi\r\nContent-Type: text/plain\r\n\r\n" + zh.encode("gbk")
        out = self._eml(raw)
        self.assertIn("报价单见附件", out, "没声明 charset 的 GBK 邮件正文必须被智能兜底正确解出（绝不丢字）")
        self.assertNotIn("�", out, "绝不能留下乱码替换符（说明没被错按 utf-8 糊掉）")

    def test_plaintext_declared_gbk_base64_still_works(self):
        # 反向哨兵：声明了 charset=gbk、base64 传输的中文正文照常正确解出（修复没破坏既有正路）。
        import base64 as _b64
        zh = "你好，这是一封中文邮件正文。合同金额 5 万元，请查收。"
        raw = ("From: a@x.com\r\nContent-Type: text/plain; charset=\"gbk\"\r\n"
               "Content-Transfer-Encoding: base64\r\n\r\n"
               + _b64.b64encode(zh.encode("gbk")).decode("ascii") + "\r\n").encode("gbk")
        out = self._eml(raw)
        self.assertIn("合同金额", out, "声明 gbk + base64 的中文正文必须照常解出")

    def test_html_part_no_charset_gbk_extracted_and_detagged(self):
        # HTML 邮件不声明 charset、正文 GBK：要先按真实编码解、再去标签留正文（线索/金额都不丢）。
        zh = "<html><body><p>中文网页邮件 询价 88 万</p></body></html>"
        raw = b"Subject: hi\r\nContent-Type: text/html\r\n\r\n" + zh.encode("gbk")
        out = self._eml(raw)
        self.assertIn("询价 88 万", out, "无 charset 的 GBK HTML 邮件正文要正确解出并去标签")
        self.assertNotIn("<p>", out, "HTML 标签要去掉、只留正文")

    def test_plaintext_utf8_and_ascii_unaffected(self):
        # 反向哨兵：声明 utf-8 的中文、以及纯 ASCII 正文都不受影响。
        zh = "这是一封 UTF-8 中文邮件。订单号 12345。"
        out_u = self._eml(("Subject: hi\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" + zh).encode("utf-8"))
        self.assertIn("订单号 12345", out_u, "UTF-8 中文正文必须照常解出")
        out_a = self._eml(b"Subject: hi\r\nContent-Type: text/plain\r\n\r\nHello plain ASCII body here.\r\n")
        self.assertIn("Hello plain ASCII body here", out_a, "纯 ASCII 正文不受影响")


class TestUploadedFileFoundByDisplayName(unittest.TestCase):
    """用户 2026-06-28 真机：上传「汪总文档.docx」让翻译、word 存桌面，模型照显示名 read_file「汪总文档.docx」
    却报"没找到这个文件"。根因＝非 PDF 上传原先只把文字注入消息、原始字节没落盘登记，模型一旦想"按文件名读这份
    上传文件"就对不上真身路径（真身落在 _pending_uploads/汪总文档_<指纹>.docx）。这里把修复钉成常驻断言：
      ① enrich 把**非 PDF 文档/文本**也落盘 + 登记进通用上传清单 _UPLOADED_FILES（PDF 也一并进、供 read_file 用）；
      ② read_file 字面路径找不到时，按"显示名"兜回本轮上传真身、照常读出内容（回执抬头用原显示名、不暴露指纹名）；
      ③ 没上传过的名字仍如实报"没找到这个文件"（绝不乱兜别的文件）；
      ④ 图片/音视频不落清单（走视觉块/转写，且体积大、read_file 也读不出文字）；
      ⑤ 只认本轮上传（enrich 每轮先清空）。谁日后把非 PDF 上传的落盘登记删了 / 把 read_file 兜底摘了，当场红灯。"""

    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_upfile_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()

    def tearDown(self):
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_uploaded_docx_read_by_display_name(self):
        f = {"name": "汪总文档.docx", "mime": _DOCX_MIME,
             "dataUrl": _data_url(_DOCX_MIME, _docx_bytes("这是汪总的项目文档正文：合同金额与交付时间安排。"))}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "翻译成中文后，word文档保存桌面", "files": [f]}])
        rec = tools._match_uploaded_file_by_name("汪总文档.docx")
        self.assertIsNotNone(rec, "上传的 docx 必须登记进通用上传清单、可按显示名兜回")
        self.assertEqual(rec["ext"], "docx")
        self.assertTrue(tools._match_uploaded_file_by_name("汪总文档"), "只给主名（不带扩展名）也要能兜回")
        # 关键：模型照显示名 read_file → 找得到、读得出内容、抬头用原显示名（不暴露指纹落盘名）
        out = tools.tool_read_file({"path": "汪总文档.docx"})
        self.assertNotIn("没找到这个文件", out, "上传过的文件照显示名 read_file 绝不该报找不到")
        self.assertIn("合同金额", out, "应读出 docx 正文内容")
        self.assertIn("汪总文档.docx", out.split("\n", 1)[0], "回执抬头用原显示名、不暴露 _pending_uploads 指纹名")

    def test_uploaded_txt_read_by_display_name(self):
        f = {"name": "会议纪要.txt", "mime": "text/plain",
             "dataUrl": _data_url("text/plain", "今天敲定报价 12 万元。".encode("utf-8"))}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "读一下", "files": [f]}])
        out = tools.tool_read_file({"path": "会议纪要.txt"})
        self.assertNotIn("没找到这个文件", out)
        self.assertIn("报价 12 万元", out)

    def test_not_uploaded_name_still_reports_missing(self):
        f = {"name": "甲.docx", "mime": _DOCX_MIME, "dataUrl": _data_url(_DOCX_MIME, _docx_bytes("甲文档"))}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        out = tools.tool_read_file({"path": "压根没传过.docx"})
        # 没找到现在带 side.error 结构化信号（2026-08-16：RPA 判失败用；文本口径不变）
        if isinstance(out, dict):
            self.assertTrue(out.get("side", {}).get("error"), "没找到要带 error 信号")
            out = out.get("text", "")
        self.assertIn("没找到这个文件", out, "没上传过的名字仍如实报找不到、绝不乱兜别的文件")

    def test_pdf_also_registered_in_general_list(self):
        # PDF 既进 _UPLOADED_PDFS（保留版式翻译用），也进通用清单（read_file 也能按名兜回这份上传 PDF）
        pdf_min = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"
        f = {"name": "报告.pdf", "mime": "application/pdf", "dataUrl": _data_url("application/pdf", pdf_min)}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        self.assertEqual(len(tools._UPLOADED_PDFS), 1, "PDF 仍登记进 _UPLOADED_PDFS（保留版式翻译靠它）")
        rec = tools._match_uploaded_file_by_name("报告.pdf")
        self.assertIsNotNone(rec, "PDF 也要进通用清单、供 read_file 按名兜回")
        self.assertEqual(rec["ext"], "pdf")

    def test_image_and_av_not_stashed(self):
        png = {"name": "图.png", "mime": "image/png", "dataUrl": _data_url("image/png", b"\x89PNG\r\n\x1a\n fake")}
        mp3 = {"name": "录音.mp3", "mime": "audio/mpeg", "dataUrl": _data_url("audio/mpeg", b"ID3 fake audio")}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [png, mp3]}])
        self.assertIsNone(tools._match_uploaded_file_by_name("图.png"), "图片不进通用上传清单")
        self.assertIsNone(tools._match_uploaded_file_by_name("录音.mp3"), "音视频不进通用上传清单")

    def test_only_this_round_uploads_kept(self):
        tools._UPLOADED_FILES.append({"name": "旧.docx", "path": "/不存在/旧_x.docx", "ext": "docx"})
        f = {"name": "新.docx", "mime": _DOCX_MIME, "dataUrl": _data_url(_DOCX_MIME, _docx_bytes("新文档"))}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "x", "files": [f]}])
        self.assertIsNone(tools._match_uploaded_file_by_name("旧.docx"), "上一轮残留被 enrich 清掉")
        self.assertTrue(tools._match_uploaded_file_by_name("新.docx"), "只剩本轮上传")

    def test_stash_idempotent_and_register_dedup(self):
        du = _data_url(_DOCX_MIME, _docx_bytes("同一份"))
        p1 = tools._stash_attachment_bytes("同.docx", _DOCX_MIME, du)
        p2 = tools._stash_attachment_bytes("同.docx", _DOCX_MIME, du)
        self.assertTrue(p1 and p1 == p2, "同份重复上传 → 同一落点（幂等、按内容指纹命名）")
        self.assertTrue(p1.lower().endswith(".docx"), "落盘保留真实扩展名")
        tools._register_uploaded_file("同.docx", p1)
        tools._register_uploaded_file("同.docx", p1)
        self.assertEqual(len([r for r in tools._UPLOADED_FILES if r["path"] == p1]), 1, "同路径不重复登记")


class TestTransformDocumentExtractsOfficeText(unittest.TestCase):
    """用户 2026-06-28 真机：上传蒙古文「汪总文档.docx」让"翻译成中文、Word 存桌面"，结果整本输出
    "原文为乱码，无法翻译"。根因＝tool_transform_document 的 source_path 分支把 docx(zip) 当文本
    read_bytes().decode() 读，喂给模型的"原文"是「PK…」二进制 → 模型只能判成乱码。这里把修复钉成常驻断言：
      ① source_path 指向 Office/PDF → 必须**抽正文**(_extract_office_text)再交模型，绝不把 zip 字节当原文；
      ② 喂给模型的文本里出现真正的外文正文、绝无「PK」zip 头；
      ③ 模型照"附件显示名"给裸名做 source_path 时，按上传清单兜回真身、照常抽正文（与 read_file 同一兜底）；
      ④ 损坏/加密文档 → 如实回报"没能读出文字"，绝不拿错误说明去翻译、绝不产出乱码 Word；
      ⑤ 同类坑：make_document 的 source_path 指到 Office/PDF → 明确指回 transform_document，绝不把二进制灌进 Word。
    谁日后把任一处改回"读字节当文本"，上传外文文档翻译就会再次满屏乱码——这里当场红灯。
    全程离线：python-docx 现造 docx，模型用 mock 捕获"喂进去的原文"，绝不连网、绝不真调模型。"""

    _MARKER = "Монгол баримт бичиг FOREIGN_BODY_MARKER 合同金额十万元"

    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_transform_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"baseURL": "http://test", "model": "test-model"}]
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        self.seen = []  # 捕获每次喂给"模型"的 user 文本

    def tearDown(self):
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        tools._CHAT_PROVIDERS = self._old_providers
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _fake_summarize(self, providers, system, user, status_cb=None):
        # 假"对话模型"：记下喂进来的原文，回个确定性"译文"（原样回带，便于断言原文确实流到了模型）
        self.seen.append(user)
        return "【中文】" + user

    def _write_docx(self, name, text):
        from docx import Document

        p = os.path.join(self._tmp, name)
        d = Document()
        for line in text.split("\n"):
            d.add_paragraph(line)
        d.save(p)
        return p

    def test_source_path_docx_extracts_text_not_zip_bytes(self):
        from owlagent_engine import digest

        p = self._write_docx("外文原稿.docx", self._MARKER)
        with mock.patch.object(digest, "_summarize", self._fake_summarize):
            out = tools.tool_transform_document(
                {"source_path": p, "instruction": "翻译成中文", "title": "中文译文"}
            )
        # 成功产出 Word（不是错误串）
        self.assertIsInstance(out, dict, out)
        self.assertIn("file", out.get("side", {}))
        self.assertEqual(out["side"]["file"]["ext"], "docx")
        # 喂给模型的"原文"是真正的外文正文，绝无 zip 头「PK」
        self.assertTrue(self.seen, "模型必须被调用过（拿到了可翻译的正文）")
        fed = "\n".join(self.seen)
        self.assertIn("FOREIGN_BODY_MARKER", fed, "抽出的正文必须流到模型")
        self.assertIn("Монгол", fed, "外文(蒙古文)正文必须原样到达模型")
        self.assertNotIn("PK", fed, "绝不把 docx 的 zip 二进制(以 PK 开头)当原文喂给模型")

    def test_bare_display_name_resolves_uploaded_docx(self):
        from owlagent_engine import digest

        f = {"name": "汪总文档.docx", "mime": _DOCX_MIME,
             "dataUrl": _data_url(_DOCX_MIME, _docx_bytes(self._MARKER))}
        tools.enrich_attachments_in_messages(
            [{"role": "user", "content": "翻译成中文后，word文档保存桌面", "files": [f]}]
        )
        with mock.patch.object(digest, "_summarize", self._fake_summarize):
            out = tools.tool_transform_document(
                {"source_path": "汪总文档.docx", "instruction": "翻译成中文"}
            )
        self.assertIsInstance(out, dict, out)  # 裸显示名也兜回真身、照常出 Word
        fed = "\n".join(self.seen)
        self.assertIn("FOREIGN_BODY_MARKER", fed, "按显示名兜回的上传 docx 也必须抽正文喂模型")
        self.assertNotIn("PK", fed, "兜回的上传 docx 同样绝不把 zip 字节当原文")

    def test_corrupt_docx_reports_honestly_not_garbage(self):
        from owlagent_engine import digest

        p = os.path.join(self._tmp, "坏档.docx")
        with open(p, "wb") as fh:
            fh.write(b"this is definitely not a real docx zip")
        with mock.patch.object(digest, "_summarize", self._fake_summarize):
            out = tools.tool_transform_document(
                {"source_path": p, "instruction": "翻译成中文"}
            )
        self.assertIsInstance(out, str, "损坏文档应如实回一句话、绝不产出乱码 Word")
        self.assertIn("没能读出文字", out)
        self.assertEqual(self.seen, [], "损坏文档绝不喂给模型去翻译（不产生乱码译文）")

    def test_make_document_routes_office_source_to_transform(self):
        # 同类坑收口：make_document 的 source_path 指到 Office/PDF → 指回 transform_document，绝不把二进制灌进 Word
        p = self._write_docx("原稿.docx", self._MARKER)
        out = tools.tool_make_document({"source_path": p, "format": "docx", "title": "x"})
        self.assertIsInstance(out, str, out)
        self.assertIn("transform_document", out, "make_document 指到 Office 文档应指回 transform_document")
        self.assertNotIn("PK", out)


class TestBatchTransformFolder(unittest.TestCase):
    """文件夹批量逐段转换（2026-08-14·办公批量处理）：source_path 指到一个文件夹 →
    里面每个支持文档逐个走单文件全链、逐份容错、逐份出下载卡片。
    铁律：某份失败不连累整批；不支持的扩展名跳过并如实告知；每份成品名独立（原名+操作名）。"""

    _M = "CONTRACT_MARKER 合同金额十万元"

    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_batch_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._old_providers = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"baseURL": "http://test", "model": "test-model"}]
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        self.seen = []

    def tearDown(self):
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        tools._CHAT_PROVIDERS = self._old_providers
        tools._UPLOADED_PDFS.clear()
        tools._UPLOADED_FILES.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _fake_summarize(self, providers, system, user, status_cb=None):
        self.seen.append(user)
        return "【译文】" + user

    def _mk(self, folder, name, text):
        p = os.path.join(folder, name)
        if name.endswith(".docx"):
            from docx import Document
            d = Document()
            for line in text.split("\n"):
                d.add_paragraph(line)
            d.save(p)
        else:
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(text)
        return p

    def test_batch_folder_transforms_each_doc(self):
        """文件夹里 3 份文档 → 各出一个 Word 成品、逐份发卡、每份正文都真流到模型。"""
        from owlagent_engine import digest
        folder = os.path.join(self._tmp, "待翻译")
        os.makedirs(folder)
        self._mk(folder, "合同A.docx", self._M + " A")
        self._mk(folder, "合同B.docx", self._M + " B")
        self._mk(folder, "便签.md", "随便记点东西 NOTE_MARKER")
        with mock.patch.object(digest, "_summarize", self._fake_summarize):
            out = tools.tool_transform_document({"source_path": folder, "instruction": "翻译成中文"})
        self.assertIsInstance(out, dict, out)
        files = out["side"]["files"]
        self.assertEqual(len(files), 3, "3 份文档应各出一个 Word 成品")
        fed = "\n".join(self.seen)
        self.assertIn("CONTRACT_MARKER", fed)
        self.assertIn("NOTE_MARKER", fed)
        names = [f["name"] for f in files]
        self.assertEqual(len(set(names)), 3, f"每份成品名必须独立（原名+操作名），不得互相覆盖：{names}")
        self.assertTrue(any("合同A" in n for n in names) and any("便签" in n for n in names), names)

    def test_batch_folder_skips_unsupported_and_isolated_failure(self):
        """不支持的扩展名跳过（如实告知）；某份损坏不连累整批（其余照常出成品）。"""
        from owlagent_engine import digest
        folder = os.path.join(self._tmp, "混合夹")
        os.makedirs(folder)
        self._mk(folder, "好档.docx", self._M)
        self._mk(folder, "坏档.docx", "占坑")  # 下面覆写成坏档
        with open(os.path.join(folder, "坏档.docx"), "wb") as fh:
            fh.write(b"not a real zip")
        self._mk(folder, "图片.png", "fake")  # 不支持 → 跳过
        with mock.patch.object(digest, "_summarize", self._fake_summarize):
            out = tools.tool_transform_document({"source_path": folder, "instruction": "翻译成中文"})
        self.assertIsInstance(out, dict, "有 1 份成功就应产出成品（不连累整批）")
        files = out["side"]["files"]
        self.assertEqual(len(files), 1, "只有好档出成品")
        text = out["text"]
        self.assertIn("1 份", text)
        self.assertIn("失败", text, "坏档失败要如实报")
        self.assertIn("图片.png", text, "不支持的文件要如实告知跳过")

    def test_batch_folder_empty_or_no_docs_honest(self):
        """空文件夹 / 没有支持文档 → 如实一句话，绝不产空成品。"""
        folder = os.path.join(self._tmp, "空夹")
        os.makedirs(folder)
        with open(os.path.join(folder, "图.png"), "w") as fh:
            fh.write("x")
        out = tools.tool_transform_document({"source_path": folder, "instruction": "翻译"})
        self.assertIsInstance(out, str)
        self.assertIn("没有可转换的文档", out)


if __name__ == "__main__":
    unittest.main()
