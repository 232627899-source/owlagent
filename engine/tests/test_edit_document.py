# -*- coding: utf-8 -*-
"""tool_edit_document 端到端：mode=auto 判定、surgical 就地精修、regenerate 重排重生成（mock 模型）、
写回+版本备份+下载卡片、外部改动闸、老二进制/不支持格式的诚实拒绝。离线、确定。
铁律：绝不丢原件（覆盖前留备份）；就地某条失败逐条报、不整单失败；安全闸不弱化。"""
import io
import os
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import tools as T
from owlagent_engine import docextract as DX


def _mk_docx(path, paras):
    import docx
    d = docx.Document()
    for kind, text in paras:
        if kind == "h":
            d.add_heading(text, 1)
        else:
            d.add_paragraph(text)
    d.save(path)


class TestModeAutoAndGuards(unittest.TestCase):
    def test_missing_path(self):
        self.assertIn("没给", T.tool_edit_document({}))

    def test_unsupported_ext(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.bin"); Path(p).write_bytes(b"\x00\x01")
            self.assertIn("不支持", T.tool_edit_document({"path": p, "operations": [{"op": "replace_text", "find": "a", "text": "b"}]}))

    def test_old_binary_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "老.doc"); Path(p).write_bytes(b"\xd0\xcf\x11\xe0old")
            self.assertIn("另存为", T.tool_edit_document({"path": p, "operations": [{"op": "replace_text", "find": "x", "text": "y"}]}))

    def test_auto_picks_surgical_with_operations(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "a.md"); Path(p).write_text("旧词在这里。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "operations": [{"op": "replace_text", "find": "旧词", "text": "新词"}]})
            self.assertIsInstance(r, dict)
            self.assertIn("就地精修", r["text"])
            self.assertIn("新词", Path(p).read_text(encoding="utf-8"))

    def test_needs_something(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "a.md"); Path(p).write_text("内容", encoding="utf-8")
            self.assertIn("请说清", T.tool_edit_document({"path": p}))


class TestSurgicalEntry(unittest.TestCase):
    def test_docx_surgical_writeback_and_backup(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "报告.docx")
            _mk_docx(p, [("h", "季度报告"), ("p", "原始结论：增长10%。"), ("p", "保留段落。")])
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_text", "find": "原始结论：增长10%。", "text": "修订结论：增长18%。"},
            ]})
            self.assertIsInstance(r, dict)
            self.assertEqual(r["side"]["file"]["ext"], "docx")  # 下载卡片
            md = DX.docx_to_markdown(p)
            self.assertIn("修订结论：增长18%。", md); self.assertIn("保留段落。", md); self.assertNotIn("原始结论", md)
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")), "覆盖前必留版本备份")

    def test_partial_failure_reported_not_whole_fail(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "a.md"); Path(p).write_text("唯一句。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_text", "find": "唯一句。", "text": "改好。"},
                {"op": "delete", "find": "不存在"},
            ]})
            self.assertIsInstance(r, dict)  # 有成功项→仍返回成功卡片
            self.assertIn("未生效", r["text"])  # 但如实报失败项
            self.assertIn("改好。", Path(p).read_text(encoding="utf-8"))

    def test_all_fail_returns_message(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "a.md"); Path(p).write_text("内容。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "operations": [{"op": "delete", "find": "不存在"}]})
            self.assertIsInstance(r, str)
            self.assertIn("没有任何改动生效", r)

    def test_xlsx_surgical_entry(self):
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
            ws.append(["城市", "人口"]); ws.append(["北京", 2000]); wb.save(p)
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "set_cell", "sheet": "S1", "cell": "B2", "value": 2100},
                {"op": "insert_row", "sheet": "S1", "at": 3, "values": ["上海", 2400]},
            ]})
            self.assertIsInstance(r, dict); self.assertEqual(r["side"]["file"]["ext"], "xlsx")
            md = DX.xlsx_to_markdown(p)
            self.assertIn("2100", md); self.assertIn("上海", md); self.assertIn("北京", md)
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")))

    def test_xlsx_surgical_receipt_reports_numeric_kept(self):
        # 数值格保型这类「看不见的对错」必须在回执上看得见——否则用户无从判断表还能不能求和
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "报表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "S1"
            ws.append(["项目", "金额"]); ws.append(["A", 12345]); ws["B2"].number_format = "#,##0"
            wb.save(p)
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_text", "sheet": "S1", "find": "12345", "text": "12346"},
            ]})
            self.assertIsInstance(r, dict)
            self.assertIn("就地精修", r["text"])
            self.assertIn("保持数值类型", r["text"], "回执要如实报出数值类型被保住")
            self.assertIsInstance(openpyxl.load_workbook(p)["S1"]["B2"].value, int)

    def test_pptx_surgical_entry(self):
        from pptx import Presentation
        from pptx.util import Inches
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "演示.pptx")
            prs = Presentation(); sl = prs.slides.add_slide(prs.slide_layouts[6])
            sl.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2)).text_frame.text = "原标题文字"
            prs.save(p)
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_text", "find": "原标题文字", "text": "新标题文字"},
                {"op": "insert_slide", "after": 1},
            ]})
            self.assertIsInstance(r, dict); self.assertEqual(r["side"]["file"]["ext"], "pptx")
            md = DX.pptx_to_markdown(p)
            self.assertIn("新标题文字", md); self.assertNotIn("原标题文字", md); self.assertIn("第2页", md)
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")))

    def test_pdf_surgical_entry(self):
        from reportlab.pdfgen import canvas
        from reportlab.lib.pagesizes import A4
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "文档.pdf")
            c = canvas.Canvas(p, pagesize=A4); W, H = A4
            c.setFont("Helvetica", 12); c.drawString(72, H - 100, "OldWord here")
            c.showPage(); c.save()
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_text", "find": "OldWord", "text": "NewWord"},
            ]})
            self.assertIsInstance(r, dict); self.assertEqual(r["side"]["file"]["ext"], "pdf")
            md = DX.pdf_to_markdown(p)
            self.assertIn("NewWord", md); self.assertNotIn("OldWord", md)
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")))


class TestRegenerate(unittest.TestCase):
    """regenerate 需要模型——mock 掉：注入假 _CHAT_PROVIDERS + 假 _summarize（返回固定重排 markdown）。"""
    def setUp(self):
        from owlagent_engine import digest
        self._orig_providers = T._CHAT_PROVIDERS
        self._orig_summarize = digest._summarize
        T._CHAT_PROVIDERS = [{"fake": True}]
        digest._summarize = lambda providers, system, user, **kw: "# 重排后的标题\n\n重排后的正文一段。\n\n## 新小节\n\n- 要点一\n- 要点二\n"

    def tearDown(self):
        from owlagent_engine import digest
        T._CHAT_PROVIDERS = self._orig_providers
        digest._summarize = self._orig_summarize

    def test_regenerate_docx(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            _mk_docx(p, [("h", "旧标题"), ("p", "旧正文。")])
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict)
            self.assertIn("重排重生成", r["text"])
            md = DX.docx_to_markdown(p)
            self.assertIn("重排后的标题", md); self.assertIn("新小节", md)
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")), "重生成也要留原件备份")

    def test_regenerate_md(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.md"); Path(p).write_text("# 旧\n\n旧文。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "instruction": "重新梳理逻辑"})  # auto→regenerate
            self.assertIsInstance(r, dict)
            self.assertIn("重排后的标题", Path(p).read_text(encoding="utf-8"))

    def test_regenerate_xlsx_pptx_pdf(self):
        """三种二进制格式都要走同一重排入口并能复读新内容。"""
        from pypdf import PdfReader
        from pptx import Presentation
        import openpyxl
        from reportlab.lib.pagesizes import A4
        from reportlab.pdfgen import canvas
        with tempfile.TemporaryDirectory() as d:
            cases = []
            xlsx = os.path.join(d, "old.xlsx")
            wb = openpyxl.Workbook(); wb.active.append(["旧表头", "旧值"]); wb.save(xlsx)
            cases.append((xlsx, lambda p: DX.xlsx_to_markdown(p), "markdown"))
            pptx = os.path.join(d, "old.pptx")
            prs = Presentation(); sl = prs.slides.add_slide(prs.slide_layouts[6])
            from pptx.util import Inches
            sl.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(2)).text_frame.text = "旧页"
            prs.save(pptx); cases.append((pptx, lambda p: DX.pptx_to_markdown(p), "markdown"))
            pdf = os.path.join(d, "old.pdf")
            c = canvas.Canvas(pdf, pagesize=A4); c.drawString(72, 700, "旧页"); c.showPage(); c.save()
            cases.append((pdf, None, "pdf"))
            for path, extract, kind in cases:
                before = Path(path).read_bytes()
                r = T.tool_edit_document({"path": path, "mode": "regenerate", "instruction": "重新排版"})
                self.assertIsInstance(r, dict, path)
                if kind == "markdown":
                    self.assertIn("重排后的标题", extract(path), path)
                else:
                    reader = PdfReader(path)
                    self.assertGreaterEqual(len(reader.pages), 1, path)
                    self.assertNotEqual(before, Path(path).read_bytes(), path)
                self.assertTrue(os.listdir(os.path.join(d, "版本备份")), path)

    def test_long_regenerate_uses_fulltext_without_dropping_segments(self):
        """长文真实走逐段转换；只 mock 每段模型返回，结果必须包含原文全部内容。"""
        from owlagent_engine import digest
        original_summarize = digest._summarize
        old_threshold = T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD
        calls = []
        try:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = 1

            def echo_segment(providers, system, user, **kwargs):
                calls.append((system, user))
                marker = "【原文档 markdown 片段】\n"
                return user.split(marker, 1)[1] if marker in user else ""

            digest._summarize = echo_segment
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "long.md")
                original = "# 原标题\n\n" + "原文段落。" * 5000
                Path(p).write_text(original, encoding="utf-8")
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑"})
                self.assertIsInstance(r, dict)
                self.assertGreater(len(calls), 1, "长文必须逐段调用模型")
                result = Path(p).read_text(encoding="utf-8")
                self.assertIn("原文段落。", result)
                self.assertGreaterEqual(len(result), len(original) * 0.95)
        finally:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = old_threshold
            digest._summarize = original_summarize

    def test_long_regenerate_partial_model_failure_keeps_failed_segment(self):
        """真实逐段集成：某一段模型返回空时，fulldoc 必须把该段原文回填。"""
        from owlagent_engine import digest
        original_summarize = digest._summarize
        old_threshold = T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD
        calls = []
        try:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = 1

            def flaky_segment(providers, system, user, **kwargs):
                calls.append(user)
                if len(calls) % 2 == 0:
                    return ""
                marker = "【原文档 markdown 片段】\n"
                return user.split(marker, 1)[1] if marker in user else ""

            digest._summarize = flaky_segment
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "partial.md")
                original = "# 原标题\n\n" + "第一个原文段落。" * 3000 + "\n\n" + "第二个原文段落。" * 3000
                Path(p).write_text(original, encoding="utf-8")
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "逐段规整"})
                self.assertIsInstance(r, dict)
                self.assertGreater(len(calls), 1)
                result = Path(p).read_text(encoding="utf-8")
                self.assertIn("第一个原文段落。", result)
                self.assertIn("第二个原文段落。", result)
                self.assertGreaterEqual(len(result), len(original) * 0.95)
        finally:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = old_threshold
            digest._summarize = original_summarize

    def test_regenerate_receipt_lists_fallback_segments(self):
        """T175：重排时哪几段模型没给出内容，回执必须**逐段列出来**（第 N 段·约 X 字），
        并且那几段原文一个字都不许少——宁可老实说没补齐，也绝不静默交一份缺斤少两的重排稿。"""
        from owlagent_engine import digest, fulldoc
        original_summarize = digest._summarize
        old_threshold = T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD
        try:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = 1

            def flaky_segment(providers, system, user, **kwargs):
                i, _tot = fulldoc.current_segment()
                if i == 2:            # 第 2 段两次都交白卷 → 确凿失败、退回原段
                    return ""
                marker = "【原文档 markdown 片段】\n"
                return user.split(marker, 1)[1] if marker in user else ""

            digest._summarize = flaky_segment
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "fb.md")
                original = "# 原标题\n\n" + "第一个原文段落。" * 3000 + "\n\n" + "第二个原文段落。" * 3000
                Path(p).write_text(original, encoding="utf-8")
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑"})
                self.assertIsInstance(r, dict)
                self.assertIn("段模型没给出内容，已原样保留原文", r["text"])
                self.assertIn("第 2 段（约 ", r["text"])
                result = Path(p).read_text(encoding="utf-8")
                self.assertIn("第一个原文段落。", result)
                self.assertIn("第二个原文段落。", result)   # 退回段的原文逐字仍在
                self.assertGreaterEqual(len(result), len(original) * 0.95)
        finally:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = old_threshold
            digest._summarize = original_summarize

    def test_regenerate_shrink_guard_off_allows_user_requested_shortening(self):
        """铁律 0 钉子：用户要「精简」时，重排路绝不能被缩水闸拦住。
        那条路的变短是用户点的名，判它缩水再退回原段＝当面拒绝执行用户的要求。"""
        from owlagent_engine import digest
        original_summarize = digest._summarize
        old_threshold = T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD
        try:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = 1

            def shrink_segment(providers, system, user, **kwargs):
                marker = "【原文档 markdown 片段】\n"
                seg = user.split(marker, 1)[1] if marker in user else ""
                return seg[: max(1, len(seg) // 10)]   # 只留一成：用户要的就是这个

            digest._summarize = shrink_segment
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "slim.md")
                original = "# 原标题\n\n" + "要精简掉的原文段落。" * 4000
                Path(p).write_text(original, encoding="utf-8")
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "精简成一页要点"})
                self.assertIsInstance(r, dict)
                result = Path(p).read_text(encoding="utf-8")
                self.assertLess(len(result), len(original) * 0.3)   # 真的照用户说的精简了
                self.assertNotIn("保留原文", r["text"])              # 一段都没被缩水闸退回
        finally:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = old_threshold
            digest._summarize = original_summarize

    # —————————— 诚实三件：资产盘点回执 / 原件不动 / 保版式替代路径 ——————————
    def _png(self):
        import base64
        return base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")

    def _mk_docx_with_images(self, p, n=2):
        import docx
        from docx.shared import Inches
        d = docx.Document(); d.add_heading("旧标题", 1); d.add_paragraph("旧正文。")
        for _ in range(n):
            d.add_picture(io.BytesIO(self._png()), width=Inches(1))
        d.save(p)

    def test_regenerate_docx_with_images_writes_new_file_and_keeps_original(self):
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            self._mk_docx_with_images(p, 2)
            before = hashlib.sha256(Path(p).read_bytes()).hexdigest()
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict)
            self.assertEqual(hashlib.sha256(Path(p).read_bytes()).hexdigest(), before, "原件一个字节都不许动")
            newp = os.path.join(d, "old（重排）.docx")
            self.assertTrue(os.path.exists(newp), os.listdir(d))
            self.assertEqual(len([x for x in os.listdir(d) if "（重排）" in x]), 1, os.listdir(d))
            self.assertIn("2 张图", r["text"])          # 逐项报数
            self.assertIn("未能保留", r["text"])         # 如实说带不走
            self.assertIn("一字未改", r["text"])         # 说清原件去向
            self.assertIn("就地精修", r["text"])         # 给出保版式的替代路径（不是一句「做不到」）

    def test_regenerate_xlsx_with_formulas_reports_count(self):
        import hashlib, openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active
            ws["A1"] = 1; ws["A2"] = 2; ws["A3"] = 3
            ws["A4"] = "=SUM(A1:A3)"; ws["B1"] = "=A1*2"; ws["B2"] = "=A2*2"
            wb.save(p)
            before = hashlib.sha256(Path(p).read_bytes()).hexdigest()
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict)
            self.assertIn("3 个公式", r["text"])
            self.assertIn("未能保留", r["text"])
            self.assertEqual(hashlib.sha256(Path(p).read_bytes()).hexdigest(), before, "原件一个字节都不许动")
            self.assertTrue(os.path.exists(os.path.join(d, "表（重排）.xlsx")), os.listdir(d))

    def test_regenerate_overwrite_true_forces_inplace(self):
        """用户说「就改这个文件本身」＝ overwrite:true → 照旧就地覆盖（能力一点不减），
        但**回执照样把带不走的资产逐项报出来**——覆盖不等于可以不说实话。"""
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            self._mk_docx_with_images(p, 2)
            before = hashlib.sha256(Path(p).read_bytes()).hexdigest()
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版", "overwrite": True})
            self.assertIsInstance(r, dict)
            self.assertNotEqual(hashlib.sha256(Path(p).read_bytes()).hexdigest(), before)
            self.assertEqual([x for x in os.listdir(d) if "（重排）" in x], [])
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")), "就地覆盖仍必留三代版本备份")
            self.assertIn("2 张图", r["text"]); self.assertIn("未能保留", r["text"])

    def test_regenerate_overwrite_false_forces_newfile_even_without_assets(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.md"); Path(p).write_text("# 旧\n\n旧文。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "instruction": "重新梳理逻辑", "overwrite": False})
            self.assertIsInstance(r, dict)
            self.assertEqual(Path(p).read_text(encoding="utf-8"), "# 旧\n\n旧文。", "显式另存时原件不许动")
            self.assertIn("重排后的标题", Path(os.path.join(d, "old（重排）.md")).read_text(encoding="utf-8"))

    def test_textbox_words_reach_the_model_and_receipt_tells_the_truth(self):
        """C1-B：含文本框的文档走重排，① 框里的字必须真进到交给模型的正文里（不进＝丢字），
        ② 回执不许再说「文本框未能保留」——字保住了还那么说，用户会以为内容没了而放弃这条路，
        跟「明明还在却说丢了」是同一类假话（D43 同一条口径）；③ 框数按真实个数报，不许把
        mc:Choice/mc:Fallback 那两份同文备份数成两个框。"""
        from owlagent_engine import digest
        from docx import Document
        from docx.oxml import parse_xml

        NS = ('xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
              'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
              'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
              'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
              'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
              'xmlns:v="urn:schemas-microsoft-com:vml"')
        inner = '<w:p %s><w:r><w:t>框里的要点 BOXWORD</w:t></w:r></w:p>' % NS
        run = (
            '<w:r %s><mc:AlternateContent><mc:Choice Requires="wps">'
            '<w:drawing><wp:inline><wp:extent cx="1200000" cy="600000"/><wp:docPr id="3" name="TB"/>'
            '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
            '<wps:wsp><wps:txbx><w:txbxContent>%s</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>'
            '</a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>'
            '<mc:Fallback><w:pict><v:shape id="_x0000_s1040" type="#_x0000_t202">'
            '<v:textbox><w:txbxContent>%s</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>'
            '</mc:AlternateContent></w:r>' % (NS, inner, inner)
        )
        seen = []
        orig = digest._summarize

        def _spy(providers, system, user, **kw):
            seen.append(user)
            return orig(providers, system, user, **kw)

        digest._summarize = _spy
        try:
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "带框.docx")
                doc = Document()
                doc.add_paragraph("正文一段。")
                doc.add_paragraph()._p.append(parse_xml(run))
                doc.save(p)

                self.assertEqual(DX.inventory_assets(p, "docx")["textboxes"], 1,
                                 "一个文本框就该报 1 个（Choice/Fallback 是同一份内容的两种存法）")

                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
                self.assertIsInstance(r, dict)
                self.assertTrue(seen, "重排必须真把正文交给模型")
                self.assertIn("BOXWORD", "\n".join(seen),
                              "框里的字必须进到交给模型的正文里——不进就是重排一趟把它丢了")
                self.assertIn("一个字没丢", r["text"], "回执要如实说文字保住了")
                self.assertNotIn("个文本框，本次未能保留", r["text"], "字都在，别再说文本框未能保留")
        finally:
            digest._summarize = orig

    def test_regenerate_newfile_name_collision_gets_suffix(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            self._mk_docx_with_images(p, 1)
            hold = os.path.join(d, "old（重排）.docx")
            Path(hold).write_bytes("占位".encode("utf-8"))
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict)
            self.assertEqual(Path(hold).read_bytes(), "占位".encode("utf-8"), "重名时绝不覆盖既有文件")
            self.assertTrue(os.path.exists(os.path.join(d, "old（重排）-2.docx")), os.listdir(d))

    def test_zero_asset_regenerate_still_inplace_no_regression(self):
        """没有会丢的资产时**维持就地重排**——「原地把这份文档重排一遍」这条本来能走通的路
        一条都不许砍掉（谁把它改成一律另存，本测试当场红灯）。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            _mk_docx(p, [("h", "旧标题"), ("p", "旧正文。")])
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict)
            self.assertIn("重排后的标题", DX.docx_to_markdown(p), "原路径必须已更新")
            self.assertEqual([x for x in os.listdir(d) if "（重排）" in x], [], os.listdir(d))
            self.assertTrue(os.listdir(os.path.join(d, "版本备份")))
            self.assertNotIn("未能保留", r["text"], "没有资产会丢就别无端吓唬用户")

    def test_broken_inventory_never_blocks_regenerate(self):
        """盘点读不出来（unknown）时按 0 处理：重排照常就地完成，绝不因为「盘点失败」把活干不成。"""
        from owlagent_engine import docextract as _dx
        orig = _dx.inventory_assets
        try:
            _dx.inventory_assets = lambda *a, **k: {
                "images": 0, "textboxes": 0, "hyperlinks": 0, "charts": 0,
                "pivots": 0, "formulas": 0, "backgrounds": 0, "unknown": True}
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "old.md"); Path(p).write_text("# 旧\n\n旧文。", encoding="utf-8")
                r = T.tool_edit_document({"path": p, "instruction": "重新梳理逻辑"})
                self.assertIsInstance(r, dict)
                self.assertIn("重排后的标题", Path(p).read_text(encoding="utf-8"))
        finally:
            _dx.inventory_assets = orig

    def test_writeback_failure_leaves_original_untouched(self):
        """写盘半路失败时**原件一个字节都不许动**：先写同目录临时文件、成了才原子顶替
        （旧写法 open(target,"wb") 开文件那一刻就截断，写失败就把用户的文档写残了）。"""
        import hashlib
        import os as _os

        def _boom(a, b):
            raise OSError("盘满了")

        orig = _os.replace
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            _mk_docx(p, [("h", "旧标题"), ("p", "旧正文。")])
            before = hashlib.sha256(Path(p).read_bytes()).hexdigest()
            try:
                _os.replace = _boom
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            finally:
                _os.replace = orig
            self.assertIsInstance(r, str)
            self.assertIn("写回失败", r)
            self.assertIn("一个字节未改", r)
            self.assertEqual(hashlib.sha256(Path(p).read_bytes()).hexdigest(), before, "失败时原件一个字节都不许动")
            self.assertEqual([x for x in os.listdir(d) if x.endswith(".owl-part")], [], "半成品绝不留在用户目录")

    def test_regenerate_without_model_honest(self):
        T._CHAT_PROVIDERS = []  # 没模型
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.md"); Path(p).write_text("# 旧\n\n旧文。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重排"})
            self.assertIsInstance(r, str)
            self.assertIn("模型", r)  # 如实告知需要模型

    def test_prompt_verify_fix_goes_surgical(self):
        """读回核对发现小错必须就地修、绝不整篇重写（用户 2026-08-17「有了工作台反而慢」——
        小错整篇重生成=两倍耗时还可能把对的改丢）。谁删掉这条提示词规则，本测试当场红灯。"""
        src = (Path(__file__).resolve().parent.parent / "owlagent_engine" / "prompt.py").read_text(encoding="utf-8")
        self.assertIn("读回核对发现问题怎么修", src)
        self.assertIn("就地修掉那几处", src)
        self.assertIn("绝不整篇重新生成", src)

    def test_three_wordings_stay_in_sync(self):
        """同一件事只留一处真源的既有教训：`edit_document` 的能力口径写在三处——
        工具 schema（tools.py）、系统提示词（prompt.py）、回执（filewrite.py）。
        C1 之后「图片/超链接/公式会被带回来」「表尾增删行也走底层手术」这两条必须**三处一起说**，
        任何一处漏改，模型就会照旧告诉用户「这次带不走」——那是把已经做到的事说成做不到。

        **不读 .py 源码文本**（那样这句话躺在注释里都算数，等于只证明「文件里出现过这串字」）：
        前两处读**真正交给模型的那两串**——工具 schema 的 description 与 build_system_prompt 的成品，
        第三处（回执）由本类的真行为用例去证（图/链接/公式那几条会当场对着产出文件核）。"""
        from owlagent_engine import prompt as P
        desc = T.TOOLS["edit_document"]["description"]          # 真发给模型的工具说明
        sys_prompt = P.build_system_prompt()                    # 真发给模型的系统提示词成品
        for name, src in (("工具 schema", desc), ("系统提示词", sys_prompt)):
            self.assertIn("原样带回新文件", src, name)
            self.assertIn("表尾", src, name)


# 冷进程用例的子进程脚本（原样写成文件再跑；用 r-string 免得反斜杠在这一层就被吃掉）
_COLD_CHILD = r"""
import sys
sys.path.insert(0, sys.argv[1])
from owlagent_engine import tools as T
from owlagent_engine import digest
# 冷进程的前提：这一刻 docgen / docgen_xlsx 都还没被拉进来（谁先进来谁生死，见 filewrite 的注释）
assert "owlagent_engine.docgen" not in sys.modules, "前提不成立：docgen 已被提前 import"
assert "owlagent_engine.docgen_xlsx" not in sys.modules, "前提不成立：docgen_xlsx 已被提前 import"


def _echo(providers, system, user, **kw):
    for tag in ("\u3010\u539f\u6587\u6863 markdown \u7247\u6bb5\u3011\n", "\u3010\u539f\u6587\u6863 markdown\u3011\n"):
        if tag in user:
            return user.split(tag, 1)[1]
    return user


T._CHAT_PROVIDERS = [{"fake": True}]
digest._summarize = _echo
r = T.tool_edit_document({"path": sys.argv[2], "mode": "regenerate", "instruction": "\u91cd\u65b0\u6392\u7248"})
print("DICT" if isinstance(r, dict) else ("STR:" + str(r)[:400]))
"""


# 「往 docx 里注一个图表形态的 w:drawing」这段样例只留 test_docextract 一处真源（那边挨着盘点用例）——
# 各写一份就会各改各的：一处改了 OOXML 形状、另一处还在验老形状，等于有一边在假绿。
from tests.test_docextract import _inject_chart_drawing  # noqa: E402


def _xl_col(letters: str) -> int:
    """A1 式列字母 → 列序号（1 基）。断言侧自己算一遍，**不复用被测代码的换算**——
    复用了就等于拿同一个可能出错的实现给自己打分。"""
    n = 0
    for ch in str(letters).upper():
        n = n * 26 + (ord(ch) - 64)
    return n


def _xl_refs(text: str) -> list:
    """产出公式原文 → [(列, 行, 列2, 行2)…]：区间给两端，单格两端相同。
    给「圈没圈住自己那一格」「越没越过表边界」两条自断言用（同样是断言侧独立实现的一把尺）。"""
    import re as _re
    s = str(text).lstrip("=")
    ms = list(_re.finditer(r"\$?([A-Za-z]{1,3})\$?(\d{1,7})", s))
    boxes, i = [], 0
    while i < len(ms):
        m = ms[i]
        if i + 1 < len(ms) and s[m.end():ms[i + 1].start()].strip() == ":":
            n = ms[i + 1]
            boxes.append((_xl_col(m.group(1)), int(m.group(2)), _xl_col(n.group(1)), int(n.group(2))))
            i += 2
            continue
        boxes.append((_xl_col(m.group(1)), int(m.group(2)), _xl_col(m.group(1)), int(m.group(2))))
        i += 1
    return boxes


def _xl_value(grid: list, text: str):
    """按 Excel 的口径把产出里的公式算出来（文字/空格在 SUM 里算 0）——
    用来证明「搬过来的公式算出的数与原件逐字一致」，光看公式长得对不对是不够的。
    只认本组用例真用到的 `SUM(区间)`、`a+b`、`a*常数` 三种；**认不出直接抛**，
    绝不静默当成 0 造出一片假绿。"""
    import re as _re

    def cell(col, row):
        r = grid[row - 1] if 0 < row <= len(grid) else []
        v = r[col - 1] if 0 < col <= len(r) else None
        return v if isinstance(v, (int, float)) else 0

    s = str(text).lstrip("=").replace("$", "")
    m = _re.fullmatch(r"SUM\(([A-Za-z]{1,3})(\d+):([A-Za-z]{1,3})(\d+)\)", s)
    if m:
        c0, c1 = sorted((_xl_col(m.group(1)), _xl_col(m.group(3))))
        r0, r1 = sorted((int(m.group(2)), int(m.group(4))))
        return sum(cell(c, r) for c in range(c0, c1 + 1) for r in range(r0, r1 + 1))
    m = _re.fullmatch(r"([A-Za-z]{1,3})(\d+)\+([A-Za-z]{1,3})(\d+)", s)
    if m:
        return cell(_xl_col(m.group(1)), int(m.group(2))) + cell(_xl_col(m.group(3)), int(m.group(4)))
    m = _re.fullmatch(r"([A-Za-z]{1,3})(\d+)\*(\d+)", s)
    if m:
        return cell(_xl_col(m.group(1)), int(m.group(2))) * int(m.group(3))
    raise AssertionError("用例没覆盖的公式形态（别静默当 0）：" + s)


def _cache_formula_values(path, values):
    """给 xlsx 里的公式格补上**缓存值**（`{"B5": 30}` → `<f>…</f><v>30</v>`）。

    为什么用例非补不可：第三方库写出来的 xlsx **公式格没有缓存值**，data_only 读回是 None，
    「退回按值落」时那一格就成了空的——那验不出本轮真正要验的东西（「退回按值落 ＝ 原件那个
    算好的数照旧显示」）。真实的 Excel 文件恒带缓存值，补上才是**真场景**。
    反过来，不补缓存值的那批老用例照旧一个字不改，正好把「没有缓存值」这个已知前提也覆盖着。"""
    import re as _re
    import zipfile as _zip
    with _zip.ZipFile(path) as z:
        items = [(i, z.read(i.filename)) for i in z.infolist()]
    out = []
    for info, data in items:
        if _re.match(r"xl/worksheets/sheet\d+\.xml$", info.filename):
            s = data.decode("utf-8")
            for ref, val in values.items():
                s = _re.sub(r'(<c r="%s"[^>]*>(?:<f[^>]*>.*?</f>))<v></v>' % ref,
                            lambda m, v=val: m.group(1) + "<v>%s</v>" % v, s)
            data = s.encode("utf-8")
        out.append((info, data))
    with _zip.ZipFile(path, "w", _zip.ZIP_DEFLATED) as z:
        for info, data in out:
            z.writestr(info, data)


def _echo_summarize(providers, system, user, **kw):
    """把「原文档 markdown」原样回显——模拟一个**老老实实按要求重排、不删记号**的模型。
    上面 TestRegenerate 用的是「返回固定串」的假模型（那模拟的是把图片记号删掉的模型，
    正是回执要如实报「未能保留」的那种情形）；C1 的资产回填必须用回显模型才验得到。"""
    for tag in ("【原文档 markdown 片段】\n", "【原文档 markdown】\n"):
        if tag in user:
            return user.split(tag, 1)[1]
    return user


class TestRegenerateKeepsAssets(unittest.TestCase):
    """C1：重排时把原件里的图片/超链接/公式**真带回新文件**，回执只说真话。"""

    def setUp(self):
        from owlagent_engine import digest, docimages
        self._orig_providers = T._CHAT_PROVIDERS
        self._orig_summarize = digest._summarize
        T._CHAT_PROVIDERS = [{"fake": True}]
        digest._summarize = _echo_summarize
        docimages.reset_source(); docimages.reset_ledger()

    def tearDown(self):
        from owlagent_engine import digest, docimages
        T._CHAT_PROVIDERS = self._orig_providers
        digest._summarize = self._orig_summarize
        docimages.reset_source(); docimages.reset_ledger()

    def _png(self, w, h, color=(9, 9, 9)):
        from PIL import Image
        b = io.BytesIO()
        Image.new("RGB", (w, h), color).save(b, format="PNG")
        return b.getvalue()

    def test_docx_images_and_links_really_come_back(self):
        """★本卡验收：含 2 图 + 1 超链接的 docx 走重排 → 产出里 word/media 真有 2 张、
        超链接是真 w:hyperlink；回执说「已随重排原样带过来」，**不再**说「2 张图未能保留」。"""
        import zipfile
        import docx
        from docx.shared import Inches
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            doc = docx.Document()
            doc.add_heading("旧标题", 1)
            doc.add_paragraph("旧正文一段。")
            doc.add_picture(io.BytesIO(self._png(40, 20)), width=Inches(1))
            doc.add_picture(io.BytesIO(self._png(60, 30, (200, 20, 20))), width=Inches(1))
            para = doc.add_paragraph(); para.add_run("详见 ")
            rel = doc.part.relate_to(
                "https://kb.example/manual",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
                is_external=True)
            hl = OxmlElement("w:hyperlink"); hl.set(qn("r:id"), rel)
            rr = OxmlElement("w:r"); tt = OxmlElement("w:t"); tt.text = "手册"
            rr.append(tt); hl.append(rr); para._p.append(hl)
            doc.save(p)

            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict, r)
            newp = os.path.join(d, "old（重排）.docx")
            self.assertTrue(os.path.exists(newp), os.listdir(d))
            with zipfile.ZipFile(newp) as z:
                media = [n for n in z.namelist() if n.startswith("word/media/")]
                doc_xml = z.read("word/document.xml").decode("utf-8")
                rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
            self.assertEqual(len(media), 2, ("原件的两张图必须真嵌进产出", media))
            self.assertEqual(doc_xml.count("<w:drawing"), 2, "两处真图")
            self.assertIn("<w:hyperlink r:id=", doc_xml, "超链接必须是真链接")
            self.assertIn('Target="https://kb.example/manual" TargetMode="External"', rels)
            self.assertIn("已随重排原样带过来", r["text"], r["text"])
            self.assertNotIn("2 张图、1 条超链接，本次未能保留", r["text"], r["text"])
            self.assertNotIn("未能保留", r["text"], ("图和链接都保住了就别再说丢了", r["text"]))
            self.assertIn("旧正文一段。", DX.docx_to_markdown(newp), "正文一个字都不许少")

    def test_image_marker_would_be_split_by_the_chunker_but_the_mask_saves_it(self):
        """★铁律 0 的钉子（机理级）：逐段管线的切句正则是 `(?<=[。！？!?\\n])` —— **半角 `!` 就是句末符**，
        于是 `![](原图1)` 被切成 "!" 和 "[](原图1)" 两个片段；贪心攒段的边界一旦落在两者之间，
        图片记号就被拦腰截断（下面这组长度是**算准了**落在那个边界上的，不是碰运气）。
        换成 @@OWLAGENT_SRCIMG_N@@ 之后一个切句符都没有，同样的切法整块留在一段里。
        **绝不去改 digest._chunk**：它是 map-reduce 共用件，改它＝弱化别人。"""
        from owlagent_engine import digest
        from owlagent_engine import filewrite as FW
        raw = "啊。" * 48 + "![](原图1)\n" + "哦。" * 5
        chunks = digest._chunk(raw, 100)
        self.assertTrue(any(c.endswith("!") for c in chunks),
                        ("这组长度必须真把 ![](原图1) 切开，否则下面那半就没在验东西", chunks))
        self.assertFalse(any("![](原图1)" in c for c in chunks), chunks)

        masked, alts = FW._mask_source_images(raw)
        self.assertIn("@@OWLAGENT_SRCIMG_1@@", masked)
        chunks2 = digest._chunk(masked, 100)
        self.assertTrue(any("@@OWLAGENT_SRCIMG_1@@" in c for c in chunks2),
                        ("换成记号后必须整块活下来", chunks2))
        # 回来时一字不差换回去（换不回去＝图照样丢，只是丢在另一处）
        self.assertEqual(FW._unmask_source_images(masked, alts), raw)

    def test_mask_round_trip_keeps_the_alt_text(self):
        """★丢字钉子：`![公司LOGO说明](原图1)` 经 mask→unmask 必须**一个字不少**地回来。
        从前记号里只带图号、不带说明文字，往返一趟 alt 就被吞成 `![](原图1)`——
        四个抽取器自己发的都是空 alt 所以碰不到，但 md/txt 源文件是把**用户原文原样**当 src_md 的，
        用户自己写的说明文字就这么没了（顶到「绝不丢字」）。
        同一份样本里空 alt 与非空 alt 都要有：空 alt 那条同时钉住「记号形状零回归」。"""
        from owlagent_engine import filewrite as FW
        nl = chr(10)
        raw = nl.join(["开头。", "![公司LOGO说明](原图1)", "中间。", "![](原图2)",
                       "结尾。![第二张图·带说明](原图1)"])
        masked, alts = FW._mask_source_images(raw)
        self.assertNotIn("公司LOGO说明", masked, ("说明文字必须先收进表里，别原样喂给模型再被改写", masked))
        self.assertIn("@@OWLAGENT_SRCIMG_2@@", masked, ("空 alt 的记号形状必须逐字不变", masked))
        self.assertNotIn("![", masked, masked)
        self.assertEqual(FW._unmask_source_images(masked, alts), raw)
        # 模型把记号改花了（造出一个没登记的槽位）也不许抛、也不许把图丢掉：退回空 alt
        self.assertEqual(FW._unmask_source_images("@@OWLAGENT_SRCIMG_7_A99@@", alts), "![](原图7)")

    def test_images_survive_the_long_document_segmented_pipeline(self):
        """含图的**长文档**（超过阈值 → 真走 fulldoc 逐段管线）重排后，图一张不少。"""
        import zipfile
        import docx
        from docx.shared import Inches
        old_threshold = T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD
        try:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = 200   # 逼它走逐段管线（分段大小仍是 fulldoc 自己的 6000）
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "长.docx")
                doc = docx.Document()
                for i in range(400):
                    doc.add_paragraph("第%d段正文，写得长一些好让它真的分成好几段来处理。" % i)
                    if i in (5, 200):
                        doc.add_picture(io.BytesIO(self._png(40, 20 + i)), width=Inches(1))
                doc.save(p)
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
                self.assertIsInstance(r, dict, r)
                newp = os.path.join(d, "长（重排）.docx")
                self.assertTrue(os.path.exists(newp), os.listdir(d))
                with zipfile.ZipFile(newp) as z:
                    media = sorted(n for n in z.namelist() if n.startswith("word/media/"))
                self.assertEqual(len(media), 2, ("分段跑完两张图都得在", media))
                self.assertIn("已随重排原样带过来", r["text"], r["text"])
        finally:
            T._EDIT_DOCUMENT_FULLTEXT_THRESHOLD = old_threshold

    def test_source_ledger_is_reset_between_two_documents(self):
        """★跨文档绝不串味：连着重排两份文档，第二份里写着 `![](原图1)` 这几个字
        （用户完全可能就这么写），也绝不许把**上一份**文档的图嵌进来。
        `_edit_document_regenerate` 开头无条件清台账就是为这个——不清就是把别人的图塞进用户的文件。"""
        import zipfile
        import docx
        from docx.shared import Inches
        with tempfile.TemporaryDirectory() as d:
            p1 = os.path.join(d, "第一份.docx")
            doc = docx.Document(); doc.add_paragraph("第一份正文。")
            doc.add_picture(io.BytesIO(self._png(40, 20)), width=Inches(1))
            doc.save(p1)
            self.assertIsInstance(
                T.tool_edit_document({"path": p1, "mode": "regenerate", "instruction": "重新排版"}), dict)

            p2 = os.path.join(d, "第二份.docx")
            doc2 = docx.Document(); doc2.add_paragraph("第二份正文，里面写了 ![](原图1) 这几个字。")
            doc2.save(p2)
            r2 = T.tool_edit_document({"path": p2, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r2, dict, r2)
            with zipfile.ZipFile(p2) as z:   # 第二份没有资产 → 照旧就地重排
                self.assertEqual([n for n in z.namelist() if n.startswith("word/media/")], [],
                                 "第二份文档里绝不许出现第一份的图")
            self.assertNotIn("已随重排原样带过来", r2["text"],
                             ("第二份一张图都没有，回执绝不许说「带过来了」——台账没清就会说这句假话", r2["text"]))

    def test_images_kept_but_destination_still_new_file(self):
        """图片回填成功后 lost 变空，但**去向不许跟着翻**：原件带过非文字资产就仍旧另存新文件、
        原件一字不动。谁把去向判定接到 lost 上，这条当场红（那是把「另存」悄悄换成「就地覆盖原件」）。"""
        import hashlib
        import docx
        from docx.shared import Inches
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.docx")
            doc = docx.Document(); doc.add_paragraph("正文。")
            doc.add_picture(io.BytesIO(self._png(30, 30)), width=Inches(1))
            doc.save(p)
            before = hashlib.sha256(Path(p).read_bytes()).hexdigest()
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict, r)
            self.assertEqual(hashlib.sha256(Path(p).read_bytes()).hexdigest(), before, "原件一个字节都不许动")
            self.assertTrue(os.path.exists(os.path.join(d, "old（重排）.docx")), os.listdir(d))

    def test_cold_process_xlsx_regenerate_does_not_crash(self):
        """★阻断级钉子：**一个刚起的进程**里第一件事就是「重排一份带公式的 Excel」，必须出文件、不许崩。

        docgen_xlsx 模块级反过来 import docgen，所以「谁先被 import」决定生死：
        公式回填从前写的是 `from .docgen_xlsx import _safe_formula`，冷进程里当场
        ImportError: cannot import name 'markdown_to_xlsx' from partially initialized module，
        直接抛穿 tool_edit_document——用户拿到的是崩溃不是文件。
        同模块里别的用例会先把 docgen 拉进来，所以**必须另起一个进程**才验得到（顺序依赖的绿等于没验）。
        子进程里先断言 docgen/docgen_xlsx 都还没进 sys.modules，前提不成立就当场红。"""
        import subprocess
        import sys as _sys
        import openpyxl
        engine_dir = str(Path(__file__).resolve().parent.parent)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "冷.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws.append(["项目", "金额"]); ws.append(["甲", 10]); ws.append(["乙", 20])
            ws["A4"] = "合计"; ws["B4"] = "=SUM(B2:B3)"
            wb.save(p)
            child = os.path.join(d, "cold_child.py")
            Path(child).write_text(_COLD_CHILD, encoding="utf-8")
            cp = subprocess.run([_sys.executable, child, engine_dir, p],
                                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180)
            self.assertEqual(cp.returncode, 0, ("冷进程必须跑通", cp.stdout, cp.stderr))
            self.assertIn("DICT", cp.stdout, (cp.stdout, cp.stderr))
            newp = os.path.join(d, "冷（重排）.xlsx")
            self.assertTrue(os.path.exists(newp), os.listdir(d))

    def test_formula_row_shift_moves_refs_but_not_text_or_numbers(self):
        """公式行号平移器：A1 引用（含 $ 绝对形）整体平移，**字符串字面量与普通数字一个都不许动**。
        `TEXT(A2,"Q1")` 里的 Q1 是用户写的文字，跟着平移就是改用户的字；
        `ROUND(…,2)` 的 2 是小数位数、`1.5E3` 是科学计数，都不是行号。
        平不安全（引号不成对、平出表外）一律返回 None——调用方据此退回按值落，绝不硬填一个错公式。"""
        from owlagent_engine import filewrite as FW
        q = chr(34)
        self.assertEqual(FW._shift_formula_rows("SUM(B2:B3)", 1), "SUM(B3:B4)")
        self.assertEqual(FW._shift_formula_rows("SUM($B$2:$B$3)", 1), "SUM($B$3:$B$4)")
        self.assertEqual(FW._shift_formula_rows("IF(A2>1,B2,C2)", 1), "IF(A3>1,B3,C3)")
        self.assertEqual(FW._shift_formula_rows("SUM(AA100:AB200)", 1), "SUM(AA101:AB201)")
        self.assertEqual(FW._shift_formula_rows("ROUND(AVERAGE(B2:B10),2)", 1), "ROUND(AVERAGE(B3:B11),2)")
        self.assertEqual(FW._shift_formula_rows("TEXT(A2," + q + "Q1" + q + ")", 1),
                         "TEXT(A3," + q + "Q1" + q + ")", "引号里的字是内容，不是引用")
        self.assertEqual(FW._shift_formula_rows("SUM(B2:B3)+1.5E3", 1), "SUM(B3:B4)+1.5E3", "科学计数不是行号")
        self.assertEqual(FW._shift_formula_rows("SUM(B2:B3)", 0), "SUM(B2:B3)", "不用平移就逐字不动")
        self.assertIsNone(FW._shift_formula_rows("CONCAT(A2," + q + "x)", 1), "引号不成对：不猜，退回按值落")
        self.assertIsNone(FW._shift_formula_rows("SUM(B2:B3)", -5), "平出表外：不填")

    def test_xlsx_formula_backfill_keeps_cells_containing_pipes(self):
        """★丢字钉子：单元格里有半角竖线时，公式回填**不许打散这一行**。

        抽取器把格里的 `|` 写成 `\\|`（内容不丢），从前回填用裸 split("|") 切行、又重拼整行，于是
        `合计|小计` 被切成两半、`备注|说明` 整格被吃掉、公式还落到了错的列（2026-09-06 实测）。
        同一份表**去掉公式**（不触发回填）时这两格原样往返——所以这是回填这条路自己引入的数据丢失。"""
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws.append(["项目", "备注", "金额"])
            ws.append(["甲", "普通", 10])
            ws.append(["乙", "普通", 20])
            ws["A4"] = "合计|小计"; ws["B4"] = "备注|说明"; ws["C4"] = "=SUM(C2:C3)"
            wb.save(p)
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict, r)
            newp = os.path.join(d, "表（重排）.xlsx")
            wb2 = openpyxl.load_workbook(newp, data_only=False)
            ws2 = wb2.active
            vals = [[c.value for c in row] for row in ws2.iter_rows()]
            wb2.close()
            flat = [v for row in vals for v in row]
            self.assertIn("合计|小计", flat, ("含竖线的格必须一个字不少地回来", vals))
            self.assertIn("备注|说明", flat, ("这一格从前整个被吃掉了", vals))
            # 公式必须还在**第三列**（金额那列），且圈住的正是那两行金额
            frow = [row for row in vals if any(isinstance(v, str) and v.startswith("=SUM") for v in row)]
            self.assertTrue(frow, ("公式必须落进表里", vals))
            self.assertTrue(isinstance(frow[0][2], str) and frow[0][2].startswith("=SUM"),
                            ("公式必须落在原来那一列（第 3 列），不许被竖线挤到别的列", frow))
            import re as _re
            m = _re.match(r"=SUM\(C(\d+):C(\d+)\)$", frow[0][2])
            self.assertIsNotNone(m, frow[0][2])
            lo, hi = int(m.group(1)), int(m.group(2))
            self.assertEqual([vals[i - 1][2] for i in range(lo, hi + 1)], [10, 20],
                             ("公式圈住的必须正是那两行金额", vals))

    def test_docx_chart_without_blip_is_counted_and_forces_save_as(self):
        """★铁律 0 钉子：docx 里「有 w:drawing 壳、没有 a:blip」的图表/艺术字/矢量形状/水印，
        必须①进盘点 ②回执如实说 ③把去向按住在「另存新文件、原件一字不动」。

        只按 a:blip 数图会让这类资产在盘点里彻底消失：回执一个字都不提，
        `inv` 空还会让去向从「另存」翻成「就地覆盖原件」——图表真丢了、用户却不知道（2026-09-06 实测）。"""
        import zipfile
        import docx
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "报告.docx")
            doc = docx.Document()
            doc.add_heading("带图表的报告", 1)
            doc.add_paragraph("正文一段。")
            doc.save(p)
            _inject_chart_drawing(p)
            self.assertEqual(DX.inventory_assets(p, "docx")["shapes"], 1, DX.inventory_assets(p, "docx"))
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict, r)
            self.assertTrue(os.path.exists(os.path.join(d, "报告（重排）.docx")), os.listdir(d))
            with zipfile.ZipFile(p) as z:      # 原件必须一个字节没动：图表还在
                self.assertEqual(z.read("word/document.xml").decode("utf-8").count("<w:drawing"), 1)
            self.assertIn("未能保留", r["text"], ("带不走就得明说，不许一个字不提", r["text"]))
            self.assertIn("图形", r["text"], r["text"])

    def test_mailto_hyperlink_really_comes_back(self):
        """mailto: 超链接从前只落文字、**地址整串丢掉**（产出里连搜都搜不到那个邮箱）。
        现在 docgen 给它建真关系；回执说「已带过来」才对得上事实。"""
        import zipfile
        import docx
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "名片.docx")
            doc = docx.Document()
            doc.add_paragraph("正文一段。")
            para = doc.add_paragraph(); para.add_run("联系 ")
            rel = doc.part.relate_to(
                "mailto:sales@example.com",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
                is_external=True)
            hl = OxmlElement("w:hyperlink"); hl.set(qn("r:id"), rel)
            rr = OxmlElement("w:r"); tt = OxmlElement("w:t"); tt.text = "销售"
            rr.append(tt); hl.append(rr); para._p.append(hl)
            doc.save(p)
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict, r)
            newp = os.path.join(d, "名片（重排）.docx")
            with zipfile.ZipFile(newp) as z:
                rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
                doc_xml = z.read("word/document.xml").decode("utf-8")
            self.assertIn('Target="mailto:sales@example.com" TargetMode="External"', rels, rels)
            self.assertIn("<w:hyperlink r:id=", doc_xml, "邮箱必须是真链接，不是一行光秃秃的字")
            self.assertIn("已随重排原样带过来", r["text"], r["text"])

    def test_link_that_cannot_be_rendered_is_not_claimed_as_kept(self):
        """★回执不许说假话：网址里带空格的超链接，docgen 渲不成真关系（行内记号正则拒了它），
        整串 `[文字](网址)` 当正文印出来。从前 kept 数的是「重排稿里还剩几个 `](网址)`」——
        于是回执照样说「已随重排原样带过来」，产出里却一个 w:hyperlink 都没有。
        现在 kept 读产出文件里的真关系，这种就该老实进「未能保留」。"""
        import zipfile
        import docx
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "手册.docx")
            doc = docx.Document()
            doc.add_paragraph("正文一段。")
            para = doc.add_paragraph(); para.add_run("详见 ")
            rel = doc.part.relate_to(
                "https://kb.example/a b",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
                is_external=True)
            hl = OxmlElement("w:hyperlink"); hl.set(qn("r:id"), rel)
            rr = OxmlElement("w:r"); tt = OxmlElement("w:t"); tt.text = "手册"
            rr.append(tt); hl.append(rr); para._p.append(hl)
            doc.save(p)
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict, r)
            newp = os.path.join(d, "手册（重排）.docx")
            with zipfile.ZipFile(newp) as z:
                doc_xml = z.read("word/document.xml").decode("utf-8")
            self.assertNotIn("<w:hyperlink", doc_xml, "前提：这种网址确实渲不成真链接")
            self.assertNotIn("已随重排原样带过来", r["text"],
                             ("渲不成真链接就不许说带过来了", r["text"]))
            self.assertIn("1 条超链接", r["text"], r["text"])
            self.assertIn("未能保留", r["text"], r["text"])

    def test_oversized_images_are_skipped_and_said_so(self):
        """采集字节预算到顶时：**采到几张带回几张**，没带回的要在回执里如实说清，不许静默少带。
        （这条新路以前根本不存在——图一张都带不回来——所以设上限不是弱化能力；
        静默吃内存才是新加的没护栏的重路径。）"""
        import zipfile
        import docx
        from docx.shared import Inches
        from owlagent_engine import docassets as DA
        old_cap = DA._COLLECT_BYTES_BUDGET
        try:
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "相册.docx")
                doc = docx.Document()
                doc.add_paragraph("正文一段。")
                for i in range(3):
                    doc.add_picture(io.BytesIO(self._png(60 + i * 10, 40)), width=Inches(1))
                doc.save(p)
                with zipfile.ZipFile(p) as z:
                    sizes = sorted(z.getinfo(n).file_size for n in z.namelist() if n.startswith("word/media/"))
                self.assertEqual(len(sizes), 3, sizes)
                DA._COLLECT_BYTES_BUDGET = sizes[0] + sizes[1]      # 只够装前两张
                got = DA.collect(p, "docx")
                self.assertEqual(len(got.get("images") or []), 2, got.get("skipped"))
                self.assertEqual(got.get("skipped"), 1, got.get("skipped"))
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
                self.assertIsInstance(r, dict, r)
                self.assertIn("太大", r["text"], ("没带回来的那张必须在回执里说清", r["text"]))
                # 回执里所有说「N 张图」的段落加起来必须**正好等于原件的张数**：
                # 「太大」那句与「未能保留」那句说的本来就是同一批图，同时印就成了 2+1+1=4 张，
                # 用户按字面加起来会以为原件有 4 张图（2026-09-06 复核实测的原话）。
                import re as _re
                seg = [int(x) for x in _re.findall(r"(\d+) 张图", r["text"])]
                self.assertEqual(sum(seg), 3,
                                 ("回执各段的张数之和必须等于原件真实张数（3）", seg, r["text"]))
                self.assertNotIn("未能保留", r["text"],
                                 ("这一张已经由「太大」那句交代过了，不许再报一遍", r["text"]))
                newp = os.path.join(d, "相册（重排）.docx")
                with zipfile.ZipFile(newp) as z:
                    media = [n for n in z.namelist() if n.startswith("word/media/")]
                self.assertEqual(len(media), 2, ("能带的两张一张都不许少", media))
        finally:
            DA._COLLECT_BYTES_BUDGET = old_cap

    def test_oversized_plus_really_lost_images_still_add_up(self):
        """反向那一半：既有「超预算没采到」的，又有「模型把记号删了、真没带回来」的——
        两句话都得印，而且加起来还是原件的张数。只扣「太大」那几张、绝不把真丢的也一并扣掉
        （把丢了的说成没丢，是反方向的假话）。"""
        import zipfile
        import docx
        from docx.shared import Inches
        from owlagent_engine import digest
        from owlagent_engine import docassets as DA
        old_cap = DA._COLLECT_BYTES_BUDGET
        keep = digest._summarize
        try:
            with tempfile.TemporaryDirectory() as d:
                p = os.path.join(d, "相册.docx")
                doc = docx.Document()
                doc.add_paragraph("正文一段。")
                for i in range(3):
                    doc.add_picture(io.BytesIO(self._png(60 + i * 10, 40)), width=Inches(1))
                doc.save(p)
                with zipfile.ZipFile(p) as z:
                    sizes = sorted(z.getinfo(n).file_size for n in z.namelist() if n.startswith("word/media/"))
                DA._COLLECT_BYTES_BUDGET = sizes[0] + sizes[1]      # 只够装前两张
                # 把图片记号全删光的模型：采到的那两张也带不回新文件了
                digest._summarize = lambda providers, system, user, **kw: "# 重排后的标题\n\n只剩一段正文。\n"
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
                self.assertIsInstance(r, dict, r)
                self.assertIn("太大", r["text"], r["text"])
                self.assertIn("未能保留", r["text"],
                              ("真丢的那两张必须照旧如实说「未能保留」", r["text"]))
                import re as _re
                seg = [int(x) for x in _re.findall(r"(\d+) 张图", r["text"])]
                self.assertEqual(seg, [1, 2], ("「太大 1 张」+「未能保留 2 张」", seg, r["text"]))
                self.assertEqual(sum(seg), 3, ("各段加起来仍是原件的 3 张", seg, r["text"]))
        finally:
            DA._COLLECT_BYTES_BUDGET = old_cap
            digest._summarize = keep

    def test_md_source_image_alt_survives_regenerate(self):
        """md/txt 源文件走重排时，用户自己写的 `![说明](原图N)` 里的说明文字必须原样活着。
        （md 这条路是把用户原文**原样**当 src_md 的，mask→unmask 一吞 alt 就是净丢字。）"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "手记.md")
            Path(p).write_text("# 标题" + chr(10) * 2 + "![公司LOGO说明](原图1)" + chr(10) * 2 + "正文一段。",
                               encoding="utf-8")
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新梳理逻辑、重新排版"})
            self.assertIsInstance(r, dict, r)
            out = Path(p).read_text(encoding="utf-8")
            self.assertIn("![公司LOGO说明](原图1)", out, ("说明文字一个字都不许吞", out))

    def test_xlsx_formula_restored_when_shape_unchanged(self):
        """含 =SUM 的表重排后形状没变 → 公式**真写回去**（产出里是 <f>SUM(…)），回执说已带过来。"""
        import zipfile
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws.append(["项目", "金额"]); ws.append(["甲", 10]); ws.append(["乙", 20])
            ws["A4"] = "合计"; ws["B4"] = "=SUM(B2:B3)"
            wb.save(p)
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict, r)
            newp = os.path.join(d, "表（重排）.xlsx")
            self.assertTrue(os.path.exists(newp), os.listdir(d))
            with zipfile.ZipFile(newp) as z:
                sheet = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
            # 产出表上方多了一行标题条，数据整体下移一行 → 公式的行号必须**跟着平移**。
            # 照抄 `SUM(B2:B3)` 会把表头那行算进去，得出的是个**错数**——原件里本来是对的计算结果值，
            # 换成一个指错格的公式是能力倒退（铁律 0）。这里不只看「有没有公式」，还看它**指对了没有**。
            import re as _re
            m = _re.search(r"<f>SUM\(B(\d+):B(\d+)\)</f>", sheet.replace("&amp;", "&"))
            self.assertIsNotNone(m, ("公式必须原样写回去", sheet[:800]))
            lo, hi = int(m.group(1)), int(m.group(2))
            wb2 = openpyxl.load_workbook(newp, data_only=False)
            ws2 = wb2.active
            self.assertEqual([ws2.cell(row=r_, column=2).value for r_ in range(lo, hi + 1)], [10, 20],
                             ("公式圈住的必须正是那两行金额，不是表头/标题",
                              [[c.value for c in row] for row in ws2.iter_rows()]))
            wb2.close()
            self.assertIn("已随重排原样带过来", r["text"], r["text"])

    def _regen_xlsx_and_read_sum(self, d, name, build):
        """造一张表 → 重排 → 回读产出里那条 =SUM(Bx:By) → (回执, 产出每行B列的值, x, y, 公式自己在第几行)。"""
        import re as _re
        import openpyxl
        from owlagent_engine import docimages
        docimages.reset_source(); docimages.reset_ledger()
        p = os.path.join(d, name + ".xlsx")
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
        build(ws)
        wb.save(p)
        r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
        self.assertIsInstance(r, dict, r)
        newp = os.path.join(d, name + "（重排）.xlsx")
        self.assertTrue(os.path.exists(newp), os.listdir(d))
        wb2 = openpyxl.load_workbook(newp, data_only=False)
        ws2 = wb2.active
        col_b = [ws2.cell(row=i, column=2).value for i in range(1, ws2.max_row + 1)]
        wb2.close()
        hits = [(i + 1, v) for i, v in enumerate(col_b) if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(len(hits), 1, ("产出里应当正好一条公式", col_b, r["text"]))
        frow, ftext = hits[0]
        m = _re.match(r"^=SUM\(B(\d+):B(\d+)\)$", ftext)
        self.assertIsNotNone(m, ("公式必须原样写回去（不是被换成计算结果值）", ftext, r["text"]))
        return r, col_b, int(m.group(1)), int(m.group(2)), frow

    def test_xlsx_formula_rows_follow_rows_dropped_by_extractor(self):
        """原件里的**空行会被抽取器过滤掉**（_row_has_content），所以「表头在第 1 行」这个前提不成立：
        公式的行号必须按「这一行在产出里的真实落点」逐条搬，不能一个 delta 走天下。

        照旧算法（整体平移 dest−1）实测出的错：第 1 行空 / 表头与数据之间空这两种排布，
        `=SUM(B3:B4)` 都被搬成 `=SUM(B4:B5)`，而 B5 正是公式自己那一格＝**循环引用**，
        原件里那个对的 30 就没了；空行落在被引用区间中间时同样搬成 `=SUM(B3:B5)`。
        按「公式自己那一行的位移」统一平移也不行：数据与合计之间隔一空行时位移是 0，
        `=SUM(B2:B3)` 原样落下去就圈住了表头。所以这里逐种排布都验「圈住的正是那两个金额」。"""
        def _plain(ws):            # 对照组：一行空行都没有
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "合计"; ws["B4"] = "=SUM(B2:B3)"

        def _blank_first(ws):      # 第 1 行整行空
            ws["A2"] = "项目"; ws["B2"] = "金额"
            ws["A3"] = "甲"; ws["B3"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B3:B4)"

        def _blank_after_head(ws):  # 表头与数据之间空一行
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A3"] = "甲"; ws["B3"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B3:B4)"

        def _blank_before_total(ws):  # 数据与合计之间空一行（最常见的排布）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B3)"

        def _blank_inside_range(ws):  # 空行落在被引用区间中间
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        cases = [("无空行", _plain), ("首行空", _blank_first), ("表头后空", _blank_after_head),
                 ("合计前空", _blank_before_total), ("区间内空", _blank_inside_range)]
        for name, build in cases:
            with self.subTest(排布=name), tempfile.TemporaryDirectory() as d:
                r, col_b, lo, hi, frow = self._regen_xlsx_and_read_sum(d, name, build)
                self.assertFalse(lo <= frow <= hi,
                                 ("公式绝不能把自己那一格圈进去（循环引用）", name, lo, hi, frow, col_b))
                self.assertEqual([v for v in col_b[lo - 1:hi] if v is not None], [10, 20],
                                 ("公式圈住的必须正是那两行金额，不是表头/标题/空格", name, lo, hi, col_b))
                self.assertIn("已随重排原样带过来", r["text"],
                              ("公式真带过来了才准这么说", name, r["text"]))

    def _regen_xlsx_sheets(self, d, name, build, cache=None, transform=None):
        """造一份 xlsx → 重排 → (回执, [每个 sheet 的二维值表])。公式格读**原文**（data_only=False）。

        cache＝{"B5": 30}：给公式格补上**缓存值**（见 _cache_formula_values）。不给就照旧不补——
        本组老用例全都不给，逐字节零回归。
        transform＝拿到「原文档 markdown」后再改一手的函数，用来模拟**真会重排内容**的模型
        （默认那个回显模型只证明「一字不动时对」，证不了「模型把两行对调时会不会指错格」）。"""
        import openpyxl
        from owlagent_engine import digest, docimages
        docimages.reset_source(); docimages.reset_ledger()
        p = os.path.join(d, name + ".xlsx")
        wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
        build(wb, ws)
        wb.save(p)
        if cache:
            _cache_formula_values(p, cache)
        _prev = digest._summarize
        if transform is not None:
            digest._summarize = lambda *a, **k: transform(_echo_summarize(*a, **k))
        try:
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
        finally:
            digest._summarize = _prev
        self.assertIsInstance(r, dict, r)
        newp = os.path.join(d, name + "（重排）.xlsx")
        self.assertTrue(os.path.exists(newp), os.listdir(d))
        wb2 = openpyxl.load_workbook(newp, data_only=False)
        grids = [[[c.value for c in row] for row in s.iter_rows()] for s in wb2.worksheets]
        wb2.close()
        return r, grids

    def _assert_backfilled_formula_is_sound(self, grid, want_value, tag, receipt):
        """产出里那条公式必须同时过三关（**与排布无关**，换任何排布都是这三条）：
          ① 不许把自己那一格圈进去（循环引用）；② 每个引用都在这张表的真实数据范围内；
          ③ 按 Excel 口径算出来的数与原件逐字一致。"""
        hits = [(ri + 1, ci + 1, v) for ri, row in enumerate(grid) for ci, v in enumerate(row)
                if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(len(hits), 1, (tag, "产出里应当正好一条公式", grid, receipt))
        frow, fcol, ftext = hits[0]
        last = max((ri + 1 for ri, row in enumerate(grid) if any(v not in (None, "") for v in row)), default=0)
        for c0, r0, c1, r1 in _xl_refs(ftext):
            self.assertFalse(min(c0, c1) <= fcol <= max(c0, c1) and min(r0, r1) <= frow <= max(r0, r1),
                             (tag, "不变量①：公式绝不能把自己那一格圈进去", ftext, (fcol, frow), grid))
            self.assertLessEqual(max(r0, r1), last,
                                 (tag, "不变量②：引用不许越过这张表的真实数据边界", ftext, last, grid))
            self.assertGreaterEqual(min(r0, r1), 1, (tag, "引用不许挪到第 1 行之前", ftext))
        self.assertEqual(_xl_value(grid, ftext), want_value,
                         (tag, "搬过来的公式算出的数必须与原件逐字一致", ftext, grid))

    def _assert_formula_fell_back_honestly(self, grid, tag, receipt):
        """搬不动就退回按值落——产出里一条公式都不许有，回执**绝不许**印「已随重排原样带过来」。"""
        hits = [v for row in grid for v in row if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(hits, [], (tag, "搬不动却硬填了一条公式", grid, receipt))
        self.assertNotIn("已随重排原样带过来", receipt, (tag, "没搬成却说搬成了＝反方向的假话", receipt))
        self.assertIn("已按计算结果值写入", receipt, (tag, "退回按值落必须在回执里如实说", receipt))

    def test_formula_rows_stay_sound_across_every_blank_row_layout(self):
        """★第三轮返工的验收：**不再按点名的排布逐个补**，而是把三条不变量钉死后，
        自己再构造一批与报告不同的排布来打自己的修法——每一条都过同一套自断言。

        复核方点名的三例（老算法「按最近一条等距外推」的真凶）：
          ① 表头/10/20/空/合计 `=SUM(B2:B4)` → 老算法出 `=SUM(B3:B5)`，B5 正是公式自己那格＝循环引用；
          ② 「留余量」`=SUM(B2:B10)`（4~11 行全空）→ 老算法出 `=SUM(B3:B11)`，同样圈住自己、还冲出表尾；
          ③ 表头/10/空/20/合计 `=B3+B4`（原值 20）→ 老算法出 `=B4+B4`＝40，数字直接翻倍。
        ③ 这一种**没有等价落点**（钳到哪一行都会凭空多算一个数），只能判搬不了、退回按值落并如实说。
        另外六种是自己构造的反例：表头前留白、区间横跨两处空行、整段全是空行、公式在数据上方、
        同一行不同列的正常写法（防误杀）、反着写的区间、跨列区间、两张表各有各的边界。"""
        def r1(wb, ws):            # ① 区间上端点落在被丢掉的空行上（原值 30）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def r2(wb, ws):            # ②「留余量」：4~11 行全空（原值 30）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A12"] = "合计"; ws["B12"] = "=SUM(B2:B10)"

        def r3(wb, ws):            # ③ 单格引用指向被丢掉的空行（原值 20）→ 必须退回按值落
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=B3+B4"

        def c1(wb, ws):            # 自构造：表头之前还留着两行空白，区间下端点落在那里（原值 30）
            ws["A3"] = "项目"; ws["B3"] = "金额"
            ws["A4"] = "甲"; ws["B4"] = 10
            ws["A5"] = "乙"; ws["B5"] = 20
            ws["A6"] = "合计"; ws["B6"] = "=SUM(B1:B5)"

        def c2(wb, ws):            # 自构造：区间横跨**两处**空行（原值 60）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A6"] = "丙"; ws["B6"] = 30
            ws["A7"] = "合计"; ws["B7"] = "=SUM(B2:B6)"

        def c3(wb, ws):            # 自构造：区间**整段都是空行**（原值 0）→ 没有等价的一段，退回按值落
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A6"] = "备用小计"; ws["B6"] = "=SUM(B4:B5)"

        def c4(wb, ws):            # 自构造：公式在数据**上方**（前向引用）+ 中间有空行（原值 30）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "合计"; ws["B2"] = "=SUM(B4:B6)"
            ws["A4"] = "甲"; ws["B4"] = 10
            ws["A6"] = "乙"; ws["B6"] = 20

        def c5(wb, ws):            # 自构造：同一行不同列的正常写法（B2 空行在前）——绝不能被误杀（原值 20）
            ws["A1"] = "项目"; ws["B1"] = "单价"; ws["C1"] = "金额"
            ws["A3"] = "甲"; ws["B3"] = 10; ws["C3"] = "=B3*2"

        def c6(wb, ws):            # 自构造：区间**反着写**（B4:B2）+ 中间空行（原值 30）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B4:B2)"

        def c7(wb, ws):            # 自构造：**跨列**区间 A2:B4，中间有空行（原值 30·文字不参与 SUM）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(A2:B4)"

        ok = [("报告①区间端点落空行", r1, 30), ("报告②留余量", r2, 30),
              ("自构造·表头前留白", c1, 30), ("自构造·横跨两处空行", c2, 60),
              ("自构造·公式在数据上方", c4, 30), ("自构造·同行不同列", c5, 20),
              ("自构造·区间反着写", c6, 30), ("自构造·跨列区间", c7, 30)]
        for tag, build, want in ok:
            with self.subTest(排布=tag), tempfile.TemporaryDirectory() as d:
                r, grids = self._regen_xlsx_sheets(d, tag, build)
                self._assert_backfilled_formula_is_sound(grids[0], want, tag, r["text"])
                self.assertIn("已随重排原样带过来", r["text"], (tag, "真带过来了才准这么说", r["text"]))

        for tag, build in [("报告③单格引用指向空行", r3), ("自构造·整段全是空行", c3)]:
            with self.subTest(排布=tag), tempfile.TemporaryDirectory() as d:
                r, grids = self._regen_xlsx_sheets(d, tag, build)
                self._assert_formula_fell_back_honestly(grids[0], tag, r["text"])

    def test_row_mapping_holds_for_hundreds_of_random_layouts(self):
        """★不靠穷举排布，靠**随机撒**：固定种子生成 400 种「哪几行是空行 / 公式在第几行 / 引用哪一段」的排布，
        每一种都验四条与排布无关的性质——

          ① 搬过来的公式算出的数**与原件逐字一致**（空行对 SUM 贡献 0，钳进区间里不改数）；
          ② 绝不把公式自己那一格圈进去；③ 每个引用都落在这张表的真实数据边界内；
          ④ **能力不许倒退**：区间里只要还有一条留下来的行，就必须搬得动，不许退化成按值落；
             单格引用指向留存行时同样必须搬得动，指向被丢掉的空行时必须老实判搬不了（没有等价落点）。

        种子固定，红了就能原样复现。这是「构造不出反例才算修完」那一步的机器版。"""
        import random
        from owlagent_engine import filewrite as FW
        rnd = random.Random(20260906)
        movable = moved = lone_ok = 0    # 记账只为证明「这一轮真跑到过那几条路」，不是靠比例判对错
        for case in range(400):
            span = rnd.randint(4, 14)                       # 原表用到的行数
            # 留存行取「至少一半」——真实的表是数据为主、空行点缀；全篇都是空行的极端排布另有专门用例。
            keep = sorted(rnd.sample(range(1, span + 1), rnd.randint(max(3, span // 2), span)))
            head_dest = rnd.randint(1, 3)                   # 产出里表头落在第几行（标题条/副标题各占一行）
            n = len(keep)
            dest_of = {r: head_dest + k for k, r in enumerate(keep)}
            # 每一行在 SUM 里贡献多少：表头是文字算 0，被丢掉的空行算 0，其余给个不重复的数
            val = {r: (0 if k == 0 else (k * 7 + 1)) for k, r in enumerate(keep)}
            f_src = rnd.choice(keep[1:])                    # 公式自己所在的原件行（不会是表头）
            bounds = (head_dest, head_dest + n - 1)
            self_cell = (2, dest_of[f_src])
            lk = FW._dest_row_lookup(keep, head_dest)

            def contrib_src(r):
                return val.get(r, 0)

            def contrib_dest(d):
                k = d - head_dest
                return val[keep[k]] if 0 <= k < n else 0

            def check(text, tag):
                got = FW._shift_formula_rows(text, lk, self_cell=self_cell, bounds=bounds)
                if got is None:
                    return None
                for c0, r0, c1, r1 in _xl_refs(got):
                    self.assertFalse(min(c0, c1) <= 2 <= max(c0, c1) and min(r0, r1) <= self_cell[1] <= max(r0, r1),
                                     (tag, "不变量①：圈住了自己那一格", text, got, keep, head_dest, f_src))
                    self.assertTrue(bounds[0] <= min(r0, r1) and max(r0, r1) <= bounds[1],
                                    (tag, "不变量②：越过了这张表的真实数据边界", text, got, keep, head_dest))
                return got

            # —— 区间引用：随机挑一段不含公式自己那一行的区间 ——
            lo = rnd.randint(1, span + 2)
            hi = rnd.randint(lo, span + 2)
            if not (lo <= f_src <= hi):                     # 含自己＝原件本来就是循环引用，不是本用例要验的
                got = check("SUM(B%d:B%d)" % (lo, hi), "区间")
                inside = [r for r in keep if lo <= r <= hi]
                movable += 1 if inside else 0
                if got is None:
                    # 只有「这一段里一条留存行都没有」才准退回按值落——否则就是把能带回的公式白丢了
                    self.assertEqual(inside, [],
                                     ("能力倒退：区间里还有留下来的行，却退化成按值落", lo, hi, keep, head_dest))
                else:
                    moved += 1
                    self.assertTrue(inside, ("一条留存行都没有，却硬凑了一段", lo, hi, got, keep))
                    m = __import__("re").fullmatch(r"SUM\(B(\d+):B(\d+)\)", got)
                    self.assertIsNotNone(m, (got,))
                    d0, d1 = int(m.group(1)), int(m.group(2))
                    self.assertEqual(sum(contrib_dest(d) for d in range(min(d0, d1), max(d0, d1) + 1)),
                                     sum(contrib_src(r) for r in range(lo, hi + 1)),
                                     ("算出的数与原件对不上", lo, hi, got, keep, head_dest, val))
            # —— 单格引用：指向留存行必须搬得动且指对，指向空行必须老实判搬不了 ——
            t = rnd.randint(1, span + 3)
            if t != f_src:
                got = check("B%d+0" % t, "单格")
                if t in dest_of:
                    lone_ok += 1
                    self.assertEqual(got, "B%d+0" % dest_of[t],
                                     ("留存行的单格引用必须搬得动且指对", t, got, keep, head_dest))
                else:
                    self.assertIsNone(got, ("指向被丢掉的空行却硬搬了一个落点", t, got, keep, head_dest))
        # 「搬得动的那些**一条不落**全搬成了」是上面逐条钉的；这里只防用例本身空转
        self.assertEqual(moved, movable, ("能带回的公式必须一条不落", moved, movable))
        self.assertGreater(movable, 100, ("随机排布里搬得动的太少，说明这一轮压根没跑到回填那条路", movable))
        self.assertGreater(lone_ok, 100, ("单格引用搬得动的那条路也得真跑到", lone_ok))

    def test_receipt_adds_up_when_some_formulas_move_and_some_cannot(self):
        """★回执两个方向都得说实话：同一张表里一条搬得动、一条搬不动时，
        「已随重排原样带过来 N 个」与「没法搬 / 未能保留 M 个」必须各报各的、加起来正好是原件的条数。
        只报前一句就是把没搬成的说成搬成了；只报后一句就是把保住的说成丢了——两个方向都是假话。"""
        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            # 第 3 行整行空
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "小计"; ws["B5"] = "=SUM(B2:B4)"   # 区间端点落空行 → 钳进来，搬得动（30）
            ws["A6"] = "校验"; ws["B6"] = "=B3+B4"        # 单格引用指向空行 → 没有等价落点，搬不动（20）

        with tempfile.TemporaryDirectory() as d:
            r, grids = self._regen_xlsx_sheets(d, "一半搬得动一半搬不动", build)
            grid, txt = grids[0], r["text"]
            hits = [(ri + 1, ci + 1, v) for ri, row in enumerate(grid) for ci, v in enumerate(row)
                    if isinstance(v, str) and v.startswith("=")]
            self.assertEqual(len(hits), 1, ("搬得动的那条要在、搬不动的那条不许硬填", grid, txt))
            frow, fcol, ftext = hits[0]
            for c0, r0, c1, r1 in _xl_refs(ftext):
                self.assertFalse(min(c0, c1) <= fcol <= max(c0, c1) and min(r0, r1) <= frow <= max(r0, r1),
                                 ("不变量①：圈住自己那一格", ftext, grid))
            self.assertEqual(_xl_value(grid, ftext), 30, ("搬过来那条算出的数要与原件一致", ftext, grid))
            self.assertIn("1 个公式，**已随重排原样带过来**", txt, txt)
            self.assertIn("还有 1 个公式没法把行号搬到", txt, txt)
            self.assertIn("原件里的 1 个公式，本次未能保留", txt, txt)

    def test_two_sheets_each_get_their_own_table_boundary(self):
        """自构造反例之八：一份工作簿里两张表、空行排布各不相同——**每张表用自己的边界与自己的行号映射**。
        共用一把尺（或者第二张表沿用第一张的落点）就会把第二张的公式搬到别的行去。"""
        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"            # 第一张：合计前空一行
            w2 = wb.create_sheet("明细")
            w2["A2"] = "项目"; w2["B2"] = "金额"                    # 第二张：表头之前先空一行
            w2["A3"] = "丙"; w2["B3"] = 100
            w2["A5"] = "丁"; w2["B5"] = 200
            w2["A6"] = "合计"; w2["B6"] = "=SUM(B3:B5)"

        with tempfile.TemporaryDirectory() as d:
            r, grids = self._regen_xlsx_sheets(d, "两张表各自的边界", build)
            self.assertEqual(len(grids), 2, ("两张表都要在", [len(g) for g in grids]))
            self._assert_backfilled_formula_is_sound(grids[0], 30, "第一张表", r["text"])
            self._assert_backfilled_formula_is_sound(grids[1], 300, "第二张表", r["text"])
            self.assertIn("已随重排原样带过来", r["text"], r["text"])

    def test_dest_row_lookup_clamps_range_ends_and_refuses_lone_cells(self):
        """行号查表器的三种口径——留存行逐行查表；**被丢掉的空行**按引用的种类分开处理：

        · 区间端点（lo/hi）钳到区间**里面**最近一条留存行。抽取器只丢整行全空的行，空行对 SUM 贡献 0，
          钳进来算出的数与原件逐字一致；绝不因为 `=SUM(B2:B5)` 的端点恰好落在空行上就整条不填（白丢能力）。
        · 单格引用（cell）没有等价落点：`=B3+B4` 里 B3 是空行时，钳成 B3 得 30、外推成 B4 得 40，
          原值却是 20——怎么挪都在凭空多算一个数，只能判搬不了、退回按值落。
        从前这里一律「按最近一条等距外推」，外推出来的行号会落到公式自己那一行甚至更下面（循环引用/数字翻倍）。"""
        from owlagent_engine import filewrite as FW
        f = FW._dest_row_lookup([1, 2, 3, 5], 2)   # 原件 1/2/3/5 行 → 产出 2/3/4/5 行
        self.assertEqual([f(1), f(2), f(3), f(5)], [2, 3, 4, 5])
        self.assertIsNone(f(4), "单格引用指向被丢掉的第 4 行：没有等价落点")
        self.assertIsNone(f(9), "表外的行同样没有等价落点（单格引用）")
        self.assertEqual(f(4, "hi"), 4, "区间上端点落在空行：钳到 ≤ 它的最近一条留存行（原第 3 行→产出 4）")
        self.assertEqual(f(4, "lo"), 5, "区间下端点落在空行：钳到 ≥ 它的最近一条留存行（原第 5 行→产出 5）")
        self.assertEqual(f(99, "hi"), 5, "「留余量」写法：上端点远在表外，钳回表的最后一行")
        self.assertIsNone(f(99, "lo"), "整段都在表之后：区间里一条留存行都没有")
        self.assertIsNone(f(0, "hi"), "整段都在表之前：同上")
        g = FW._dest_row_lookup([3, 4], 1)         # 表头之上还有两行空行
        self.assertEqual([g(3), g(4)], [1, 2])
        self.assertIsNone(g(1), "表头之上的空行：单格引用没有等价落点")
        self.assertEqual(g(1, "lo"), 1, "区间下端点：钳到表头那一行（原件那两行也是空的，值不变）")

    def test_formula_invariants_reject_self_covering_and_out_of_table_refs(self):
        """★两条**与具体排布/样本无关**的不变量，钉在回填前最后一道闸上（穷举排布是堵不完的）：

          ① 产出的公式绝不许把**自己那一格**圈进去——循环引用一出现，原件里那个对的数就没了；
          ② 每个引用都不许越过**这张表在产出里的真实数据边界**——越出去要么落到标题条、要么落到表外空白。

        用恒等映射把不变量单独拎出来验：行号一格不挪，红全部来自这两条闸本身。
        同时反过来钉住「不许误杀」：同一行不同列（`B5 = A5*2`）是最常见的正常写法，
        误杀就是白丢一条本来能带回来的公式（铁律 0）。"""
        from owlagent_engine import filewrite as FW

        def ident(r, kind="cell"):
            return r

        self.assertIsNone(FW._shift_formula_rows("SUM(B3:B5)", ident, self_cell=(2, 5), bounds=(1, 9)),
                          "不变量①：区间圈住了公式自己那一格（B5）＝循环引用")
        self.assertIsNone(FW._shift_formula_rows("B5+1", ident, self_cell=(2, 5), bounds=(1, 9)),
                          "不变量①：单格引用指向自己")
        self.assertIsNone(FW._shift_formula_rows("SUM(A3:C6)", ident, self_cell=(2, 5), bounds=(1, 9)),
                          "不变量①：跨列区间把自己那一格罩在里面")
        self.assertEqual(FW._shift_formula_rows("SUM(A3:A5)", ident, self_cell=(2, 5), bounds=(1, 9)), "SUM(A3:A5)",
                         "同样的行、不同的列：正常写法，绝不能误杀")
        self.assertEqual(FW._shift_formula_rows("A5*2", ident, self_cell=(2, 5), bounds=(1, 9)), "A5*2",
                         "B5=A5*2 是最常见的写法之一")
        self.assertIsNone(FW._shift_formula_rows("SUM(B2:B9)", ident, self_cell=(2, 12), bounds=(2, 5)),
                          "不变量②：上端点冲出表尾（「留余量」写法的老病根）")
        self.assertIsNone(FW._shift_formula_rows("SUM(B1:B4)", ident, self_cell=(2, 12), bounds=(2, 5)),
                          "不变量②：下端点落到表上方的标题条上")
        self.assertEqual(FW._shift_formula_rows("SUM(B2:B5)", ident, self_cell=(2, 12), bounds=(2, 5)), "SUM(B2:B5)",
                         "整段都在边界内：照旧回填")

    def test_range_endpoints_are_told_apart_from_lone_cells(self):
        """区间端点与单格引用必须分得开——两者「搬不动时怎么办」根本不同（钳 vs 判搬不了）。
        `SUM(B3:B4)` 是一个区间；`MAX(B3,B4)` 中间隔的是逗号、两个都是单格引用；
        `B2 : B4` 中间带空格也是区间（Excel 认）；引号里的 `h:mm` 一个字都不许当引用。"""
        from owlagent_engine import filewrite as FW
        lk = FW._dest_row_lookup([1, 2, 4, 5], 2)   # 原件第 3 行是空行，被丢掉了
        self.assertEqual(FW._shift_formula_rows("SUM(B3:B4)", lk), "SUM(B4:B4)",
                         "区间：下端点 B3 钳到区间里最近一条留存行（原第 4 行→产出 4）")
        self.assertIsNone(FW._shift_formula_rows("MAX(B3,B4)", lk),
                          "逗号分开的是两个单格引用：B3 指着空行 → 整条搬不了")
        self.assertEqual(FW._shift_formula_rows("SUM(B2 : B4)", lk), "SUM(B3 : B4)", "端点之间带空格也算一对")
        q = chr(34)
        self.assertEqual(FW._shift_formula_rows("TEXT(A2," + q + "h:mm" + q + ")", lk),
                         "TEXT(A3," + q + "h:mm" + q + ")", "引号里的 h:mm 是文字，不是区间")

    def test_xlsx_cross_sheet_formula_reported_as_value(self):
        """跨表引用（=SUM(其它表!A1:A2)）在安全白名单之外（`!` 被 _FORMULA_UNSAFE 拒）——
        **白名单一个词都不加**，改为按计算结果值写入并在回执里**单独说清是「跨表引用」**，
        否则用户会以为只是间接寻址那类函数的问题。"""
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "表.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws2 = wb.create_sheet("明细"); ws2.append(["x", 1]); ws2.append(["y", 2])
            ws.append(["项目", "金额"]); ws.append(["甲", 10])
            ws["A3"] = "合计"; ws["B3"] = "=SUM(明细!B1:B2)"
            wb.save(p)
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict, r)
            self.assertIn("跨表引用", r["text"], r["text"])
            self.assertIn("计算结果值", r["text"], r["text"])

    def test_pptx_and_pdf_images_come_back_too(self):
        """演示文稿与 PDF 两条路也要把原件的图带回来。
        **pptxgen.py 一行没动**：pptx 侧靠已经接好的 docimages.extract_images → 占位 → 按 pool 渲染。"""
        import zipfile
        from pptx import Presentation
        from pptx.util import Inches
        with tempfile.TemporaryDirectory() as d:
            ip = os.path.join(d, "x.png")
            with open(ip, "wb") as f:
                f.write(self._png(120, 80, (30, 120, 200)))
            p = os.path.join(d, "演示.pptx")
            prs = Presentation(); sl = prs.slides.add_slide(prs.slide_layouts[6])
            sl.shapes.add_textbox(Inches(1), Inches(0.5), Inches(6), Inches(1)).text_frame.text = "第一页标题"
            sl.shapes.add_picture(ip, Inches(1), Inches(2), Inches(3), Inches(2))
            prs.save(p)
            r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r, dict, r)
            newp = os.path.join(d, "演示（重排）.pptx")
            self.assertTrue(os.path.exists(newp), os.listdir(d))
            with zipfile.ZipFile(newp) as z:
                self.assertTrue([n for n in z.namelist() if n.startswith("ppt/media/")],
                                "演示文稿里的图必须真嵌回去")
            self.assertIn("已随重排原样带过来", r["text"], r["text"])

            from reportlab.lib.pagesizes import A4
            from reportlab.lib.utils import ImageReader
            from reportlab.pdfgen import canvas
            from pypdf import PdfReader
            pp = os.path.join(d, "文档.pdf")
            c = canvas.Canvas(pp, pagesize=A4); W, H = A4
            c.setFont("Helvetica", 14); c.drawString(72, H - 100, "Hello PDF")
            c.drawImage(ImageReader(io.BytesIO(self._png(120, 80, (200, 30, 30)))),
                        72, H - 300, width=120, height=80)
            c.showPage(); c.save()
            r2 = T.tool_edit_document({"path": pp, "mode": "regenerate", "instruction": "重新排版"})
            self.assertIsInstance(r2, dict, r2)
            outp = os.path.join(d, "文档（重排）.pdf")
            self.assertTrue(os.path.exists(outp), os.listdir(d))
            self.assertEqual(len(list(PdfReader(outp).pages[0].images)), 1, "PDF 里的图也要真带回来")
            self.assertIn("已随重排原样带过来", r2["text"], r2["text"])

    # ————————————— 第四轮收口：「可证明安全子集」的五条判据，一条一条钉住 —————————————
    # 主控口径：只有五条**同时**成立才准把公式搬过去，任一条不成立就退回按值落 + 回执说清是哪一类。
    # 退回按值落是基线本来就有的正确行为（原先根本没有公式回填），所以收窄边界不是弱化能力——
    # 是把「可能给出错数」换成「给出对的数 + 说清公式没搬过来」。一个指错格的公式比没有公式糟得多。

    def _assert_one_formula(self, grid, tag, receipt):
        """产出里正好一条公式 → 返回 (行, 列, 原文)。"""
        hits = [(ri + 1, ci + 1, v) for ri, row in enumerate(grid) for ci, v in enumerate(row)
                if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(len(hits), 1, (tag, "产出里应当正好一条公式", grid, receipt))
        return hits[0]

    def _assert_value_fallback(self, grid, tag, receipt, cell, want, why):
        """搬不动那一条：产出里一条公式都没有，那一格是**原件算好的那个数**，回执点名说是哪一类。"""
        hits = [v for row in grid for v in row if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(hits, [], (tag, "判据不满足却硬填了一条公式", grid, receipt))
        self.assertNotIn("已随重排原样带过来", receipt, (tag, "没搬成却说搬成了＝反方向的假话", receipt))
        self.assertIn("已按计算结果值写入", receipt, (tag, "退回按值落必须在回执里如实说", receipt))
        self.assertIn(why, receipt, (tag, "得说清卡在哪一条判据，不许糊成一句「未能保留」", receipt))
        r, c = cell
        self.assertEqual(grid[r - 1][c - 1], want,
                         (tag, "退回按值落＝原件那个算好的数照旧显示（这才是「不弱化」）", grid))

    def test_only_provable_reference_shapes_are_recognized(self):
        """判据①：公式本体必须**整条**都解析得出认得的引用形态，否则一律判搬不了。
        整列 `B:B` / `A:B` 显式放行（产出表上方多出的标题条/表头都是文字，SUM 一概不计＝值等价）。"""
        from owlagent_engine import filewrite as FW
        ok = ("SUM(B2:B3)", "SUM(B:B)", "SUM($B:$B)", "SUM(A:B)", "IF(A2>1,B2,C2)",
              "ROUND(AVERAGE(B2:B10),2)", "SUM(B2:B3)+1.5E3", "B2*2", 'TEXT(A2,"整行 2:2 只是文字")')
        for body in ok:
            self.assertTrue(FW._formula_refs_all_recognized(body), ("认得出的形态不许误杀（白丢能力）", body))
        bad = ("SUM(2:2)", "SUM($2:$2)", "SUM(金额区)", "SUM(TotalRange)", "SUM(明细!B1:B2)",
               "IF(A2>1,TRUE,FALSE)", 'CONCAT(A2,"x)')
        for body in bad:
            self.assertFalse(FW._formula_refs_all_recognized(body), ("认不出的形态一律判搬不了", body))

    def test_whole_row_and_named_range_fall_back_but_whole_column_carries(self):
        """判据①·端到端：整行区间 / 命名区域 → 退回按值落且说清「引用形态认不出来」；
        整列引用 `=SUM(B:B)` → 真带过来且算出的数与原件一致（围攻已验值等价，显式放行）。"""
        def whole_row(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "整行"; ws["B4"] = "=SUM(2:2)"        # 原件＝10

        def named(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "合计"; ws["B4"] = "=SUM(金额区)"      # 原件＝30

        def whole_col(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "整列合计"
            ws["A2"] = "甲"; ws["B2"] = 10; ws["C2"] = "=SUM(B:B)"
            ws["A3"] = "乙"; ws["B3"] = 20                    # 原件＝30

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "整行区间", whole_row, cache={"B4": 10})
            self._assert_value_fallback(g[0], "整行区间", r["text"], (5, 2), 10, "引用形态认不出来")
            r, g = self._regen_xlsx_sheets(d, "命名区域", named, cache={"B4": 30})
            self._assert_value_fallback(g[0], "命名区域", r["text"], (5, 2), 30, "引用形态认不出来")
            r, g = self._regen_xlsx_sheets(d, "整列引用", whole_col, cache={"C2": 30})
            _fr, _fc, ftext = self._assert_one_formula(g[0], "整列引用", r["text"])
            self.assertEqual(ftext, "=SUM(B:B)", ("整列引用原样带过来", g[0]))
            self.assertEqual(sum(v for row in g[0] for v in row if isinstance(v, (int, float))), 30,
                             ("整列引用圈到的那一列在产出里就是 10+20＝30，与原件一致", g[0]))

    def test_referenced_columns_must_really_be_written_as_numeric(self):
        """判据②：引用涉及的**每一列**在产出里都得真被写成数值列，否则 SUM 恒等于 0。
        判定复用 docgen_xlsx 那把尺（section_numeric_cols / cell_looks_numeric），绝不另抄一份。

        两个围攻实测的真凶各来一发：表格上方一行报表大标题、金额列里混一格「暂无」——
        整列都会被写成文本，这时回填是**净损失**（退回按值落反而显示正确）。"""
        def big_title(wb, ws):
            ws["A1"] = "2026 年 1 月费用表"                    # 表格上方的报表大标题
            ws["A2"] = "项目"; ws["B2"] = "金额"
            ws["A3"] = "甲"; ws["B3"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B3:B4)"        # 原件＝30

        def has_na(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "暂无"                  # 金额列里混一格字
            ws["A4"] = "丙"; ws["B4"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"        # 原件＝30

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "报表大标题", big_title, cache={"B5": 30})
            self._assert_value_fallback(g[0], "报表大标题", r["text"], (6, 2), "30", "会被写成文本列")
            r, g = self._regen_xlsx_sheets(d, "混一格暂无", has_na, cache={"B5": 30})
            self._assert_value_fallback(g[0], "混一格暂无", r["text"], (6, 2), "30", "会被写成文本列")

            # —— 反向自检（长驻）：把判据②那道闸架空成「每一列都是数值列」，同一份文件立刻出错数 ——
            from owlagent_engine import filewrite as FW
            _orig = FW._dest_col_roles
            FW._dest_col_roles = lambda sec: (set(range(64)), set(), [], 64)
            try:
                r2, g2 = self._regen_xlsx_sheets(d, "报表大标题·拆掉判据二", big_title, cache={"B5": 30})
            finally:
                FW._dest_col_roles = _orig
            _fr, _fc, ftext = self._assert_one_formula(g2[0], "拆掉判据二", r2["text"])
            self.assertEqual(_xl_value(g2[0], ftext), 0,
                             ("拆掉判据②就会填出一条恒等于 0 的公式——这正是它必须在的理由", ftext, g2[0]))

    def test_referenced_rows_must_stay_verbatim(self):
        """判据③：被公式**引用到的那些行**，其非公式格的文本必须与原件逐字一致。

        围攻实测：模型按「金额从大到小」把两行对调、形状一字不差，`=B2*2` 搬过去照旧是 `B2*2`，
        可 B2 已经换成别人的数了——算出 40 而原件是 20。
        只比被引用到的行、不比整表：**没被引用到的行随便怎么改都不影响这条公式**，
        拿整表去比就是白丢一堆本来能带回的公式（铁律 0）——下面第二段专门钉这一点。"""
        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "备注"; ws["B4"] = 7                    # 谁也没引用它
            ws["A5"] = "翻倍"; ws["B5"] = "=B2*2"              # 原件＝20

        def swap_two_rows(md):
            """模拟「按金额从大到小重排」：把甲、乙两行对调，形状一字不差。"""
            lines = md.split("\n")
            i = [k for k, l in enumerate(lines) if l.startswith("| 甲")]
            j = [k for k, l in enumerate(lines) if l.startswith("| 乙")]
            if i and j:
                lines[i[0]], lines[j[0]] = lines[j[0]], lines[i[0]]
            return "\n".join(lines)

        def touch_unreferenced_row(md):
            """只改**没被引用到**的那一行的文字——公式照旧必须带得过来。"""
            return md.replace("| 备注 ", "| 备注（已核） ")

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "调换两行", build, cache={"B5": 20}, transform=swap_two_rows)
            self.assertEqual([row[0] for row in g[0]][1:], ["项目", "乙", "甲", "备注", "翻倍"],
                             ("模型确实把两行对调了，用例才算真跑到", g[0]))
            self._assert_value_fallback(g[0], "调换两行", r["text"], (6, 2), 20, "被它引用的那几行内容在重排里变了")

            # 反向自检（长驻）：架空判据③ → 同一份文件立刻算出 40（原件是 20），正是围攻打穿的那一发
            from owlagent_engine import filewrite as FW
            _orig = FW._referenced_rows_verbatim
            FW._referenced_rows_verbatim = lambda *a, **k: True
            try:
                r2, g2 = self._regen_xlsx_sheets(d, "调换两行·拆掉判据三", build,
                                                 cache={"B5": 20}, transform=swap_two_rows)
            finally:
                FW._referenced_rows_verbatim = _orig
            _fr, _fc, ftext = self._assert_one_formula(g2[0], "拆掉判据三", r2["text"])
            self.assertEqual(_xl_value(g2[0], ftext), 40,
                             ("拆掉判据③就会指到别人身上、算出 40（原件 20）", ftext, g2[0]))

            # 能力不减：改的是**没被引用到**的那一行 → 公式照旧原样带过来、算出的数与原件一致
            r3, g3 = self._regen_xlsx_sheets(d, "只改没被引用的行", build,
                                             cache={"B5": 20}, transform=touch_unreferenced_row)
            self.assertIn("备注（已核）", [row[0] for row in g3[0]], ("用例得真改到那一行", g3[0]))
            _fr, _fc, ftext = self._assert_one_formula(g3[0], "只改没被引用的行", r3["text"])
            self.assertEqual(_xl_value(g3[0], ftext), 20,
                             ("没被引用到的行怎么改都不该连累这条公式", ftext, g3[0]))
            self.assertIn("已随重排原样带过来", r3["text"], r3["text"])

    def test_dropped_rows_are_handled_by_function_tier(self):
        """判据④：端点落在被抽取器丢掉的行上时**按函数分档**（表在 docgen_xlsx._CLAMP_SAFE_FUNCS）。

          · 忽略空格的那批（SUM/AVERAGE/MAX/MIN/COUNT/PRODUCT/MEDIAN/LARGE/SMALL…）→ 钳到区间内最近一条留存行；
          · 结果依赖区间长度或位次的那批（COUNTBLANK/COUNTA/INDEX/MATCH/SUBTOTAL…）→ 两端必须精确落在留存行上
            **且区间里一行都不许被丢掉**（见 deviations：只管端点挡不住空行落在区间中间的情形）；
          · 单格引用指向被丢掉的行 → 一律判搬不了（没有等价落点）。"""
        from owlagent_engine import filewrite as FW
        from owlagent_engine.docgen_xlsx import _CLAMP_SAFE_FUNCS, _SAFE_FUNCS
        # 分档表必须是安全白名单的**子集**，且位次/长度敏感的那批一个都不许混进去（两处漂开就出错数）
        self.assertTrue(_CLAMP_SAFE_FUNCS <= _SAFE_FUNCS, "允许钳的函数必须先是安全白名单里的")
        for fn in ("COUNTBLANK", "COUNTA", "SUBTOTAL", "INDEX", "MATCH", "VLOOKUP", "HLOOKUP", "RANK"):
            self.assertNotIn(fn, _CLAMP_SAFE_FUNCS, (fn, "结果依赖区间长度或位次，绝不许钳"))
        self.assertTrue(FW._clamp_allowed("SUM(B2:B4)"))
        self.assertTrue(FW._clamp_allowed("ROUND(AVERAGE(B2:B10),2)"))
        self.assertFalse(FW._clamp_allowed("COUNTBLANK(B2:B4)"))
        self.assertFalse(FW._clamp_allowed("SUM(B2:B4)+COUNTA(B2:B4)"), "混一个就整条走严格档")

        def sum_end_on_blank(wb, ws):     # 端点落在被丢掉的行上 → 钳进来，值等价（30）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def counta_end_on_blank(wb, ws):  # 同样的排布，换成长度敏感的函数 → 判搬不了（原件 2）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A5"] = "计数"; ws["B5"] = "=COUNTA(B2:B4)"

        def countblank_mid(wb, ws):       # 空行落在**区间中间**、两端都精确 → 照样判搬不了（原件 1）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "缺几项"; ws["B5"] = "=COUNTBLANK(B2:B4)"

        def index_mid(wb, ws):            # 同上，位次敏感（原件 20；硬搬会 #REF!）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "第三个"; ws["B5"] = "=INDEX(B2:B4,3)"

        def lone_on_blank(wb, ws):        # 单格引用指向被丢掉的行 → 没有等价落点（原件 20）
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "校验"; ws["B5"] = "=B3+B4"

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "SUM端点落空行", sum_end_on_blank, cache={"B5": 30})
            _fr, _fc, ftext = self._assert_one_formula(g[0], "SUM端点落空行", r["text"])
            self.assertEqual(_xl_value(g[0], ftext), 30, ("钳进来算出的数必须与原件逐字一致", ftext, g[0]))
            for name, build, want in (("COUNTA端点落空行", counta_end_on_blank, 2),
                                      ("COUNTBLANK空行在区间中间", countblank_mid, 1),
                                      ("INDEX空行在区间中间", index_mid, 20),
                                      ("单格引用指向空行", lone_on_blank, 20)):
                r, g = self._regen_xlsx_sheets(d, name, build, cache={"B5": want})
                self._assert_value_fallback(g[0], name, r["text"], (5, 2), want, "没法把行号搬到")

    def test_last_gate_invariants_are_really_wired_into_the_backfill(self):
        """判据⑤的**接线**必须真接上：回填前那道闸要拿到「公式自己那一格」与「这张表的数据边界」。

        为什么单独钉这一条：行号映射修对之后，正常排布已经**产不出**圈住自己/越界的引用了——
        这两条不变量是最后一道兜底，日常路径上看不见。真机复核（2026-09-06 反向自检）实测：
        把调用处的 self_cell/bounds 一起改成 None，65 条用例**一条都不红**——闸还在，却没人读了
        （「写了没人读」的假绿，T11 刚栽过同一个跟头）。
        所以这里把行号映射换成会产出病态落点的假件：闸接着就必须当场拦下、退回按值落并说清是哪一类。"""
        from owlagent_engine import filewrite as FW

        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "合计"; ws["B4"] = "=SUM(B2:B3)"        # 原件＝30

        # 病态映射之一：所有行都落到最后一行——那正是公式自己那一格（循环引用）
        def onto_self(srcs, head):
            return lambda r, kind="cell": head + len(srcs) - 1

        # 病态映射之二：所有行都落到表尾之外（越过这张表的真实数据边界）
        def past_end(srcs, head):
            return lambda r, kind="cell": head + len(srcs) + 5

        _orig = FW._dest_row_lookup
        with tempfile.TemporaryDirectory() as d:
            for tag, fake, why in (("圈住自己那一格", onto_self, "把公式自己那一格圈进区间"),
                                   ("越过表的数据边界", past_end, "越过这张表在产出里的数据边界")):
                FW._dest_row_lookup = fake
                try:
                    r, g = self._regen_xlsx_sheets(d, tag, build, cache={"B4": 30})
                finally:
                    FW._dest_row_lookup = _orig
                self._assert_value_fallback(g[0], tag, r["text"], (5, 2), 30, why)

    def test_every_formula_is_accounted_for_in_the_receipt(self):
        """回执守恒：**搬过去的 + 搬不动的 ＝ 原件公式条数**，且搬不动的逐条说清是哪一类。
        少记一条就会出现「搬没搬成都没说」的黑洞——用户把回执里的数加起来对不上原件。

        分母取的是**盘点出来的原件真实公式条数**（inventory_assets），不是 len(formula_pos)：
        整行只放公式、又没存下算好结果的那种行会被整行并掉，它上头的公式压根进不了 formula_pos，
        拿 len(pos) 当分母就正好把它们漏在账外（2026-09-06 终局轮）。"""
        from owlagent_engine import filewrite as FW

        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "数量"
            ws["A2"] = "甲"; ws["B2"] = 10; ws["C2"] = 3
            ws["A3"] = "乙"; ws["B3"] = 20; ws["C3"] = "暂无"     # 让 C 列在产出里变成文本列
            # 第 4 行整行空
            ws["A5"] = "丙"; ws["B5"] = 30; ws["C5"] = 5
            ws["A6"] = "合计"; ws["B6"] = "=SUM(B2:B5)"           # 搬得动（60）
            ws["C6"] = "=SUM(C2:C5)"                              # 判据②：C 列会变文本（8）
            ws["A7"] = "检查"; ws["B7"] = "=SUM(2:2)"             # 判据①：整行区间（10）
            ws["A8"] = "缺几项"; ws["B8"] = "=COUNTBLANK(B2:B5)"  # 判据④：长度敏感 + 中间有空行（1）
            ws["A9"] = "间接"; ws["B9"] = '=INDIRECT("B2")'       # 安全白名单外（10）

        seen = []
        _orig = FW._apply_formula_backfill

        def _spy(*a, **kw):          # 形参写死过一次，加一个出参就整组红——一律照原样透传
            md, done, bad, blank = _orig(*a, **kw)
            seen.append((len(a[2]), done, [w for w, _f in bad], blank))
            return md, done, bad, blank

        FW._apply_formula_backfill = _spy
        try:
            with tempfile.TemporaryDirectory() as d:
                r, g = self._regen_xlsx_sheets(d, "五条各卡一条", build,
                                               cache={"B6": 60, "C6": 8, "B7": 10, "B8": 1, "B9": 10})
                # 分母＝盘点出来的原件真实公式条数（这份用例里每条公式所在的行都留了下来，
                # 所以它恰好等于 len(pos)；不等的那一面由 test_formulas_on_a_dropped_row_stay_on_the_books 打）
                n_inv = DX.inventory_assets(os.path.join(d, "五条各卡一条.xlsx"), "xlsx")["formulas"]
        finally:
            FW._apply_formula_backfill = _orig
        txt = r["text"]
        self.assertEqual(len(seen), 1, seen)
        n_pos, done, codes, blank = seen[0]
        self.assertEqual(blank, 0, ("这份用例的公式格都补了缓存值，一格都不该算「没存过计算结果」", seen))
        self.assertNotIn("**更正**", txt, ("值都真写进去了，就不许印那句更正", txt))
        self.assertEqual(n_inv, 5, ("盘点得数得出原件真有 5 条公式", n_inv))
        self.assertEqual(n_pos, 5, ("用例得真送 5 条公式进回填", seen))
        self.assertEqual(done + len(codes), n_inv,
                         ("搬过去的 + 搬不动的必须恒等于**原件真实公式条数**（别留黑洞）", seen, n_inv))
        self.assertEqual(sorted(codes), ["col", "drop", "func", "ref"], ("四条各卡在各自那一条判据上", seen))
        # 回执两个方向都得说实话，且**逐类**点名
        self.assertIn("1 个公式，**已随重排原样带过来**", txt, txt)
        self.assertIn("原件里的 4 个公式，本次未能保留", txt, txt)
        for why in ("引用形态认不出来", "会被写成文本列", "没法把行号搬到", "安全白名单外的函数"):
            self.assertIn(why, txt, (why, "搬不动的必须逐条说清是哪一类", txt))
        _fr, _fc, ftext = self._assert_one_formula(g[0], "五条各卡一条", txt)
        self.assertEqual(_xl_value(g[0], ftext), 60, ("搬过来那条算出的数必须与原件一致", ftext, g[0]))
        # 没搬成的四条：原件那个算好的数照旧显示（文本列里就是字符串形态，逐字符仍是那个数）
        flat = [str(v) for row in g[0] for v in row]
        for want in ("8", "10", "1", "10"):
            self.assertIn(want, flat, (want, "退回按值落＝那个对的数还在", g[0]))

    def test_receipt_takes_back_the_value_claim_when_there_was_no_cached_value(self):
        """回执不许留反方向的假话：原件是第三方工具生成、公式格**没存过计算结果**时，
        「退回按值落」落下去的是**空**，不是那个算好的数——那句「已按计算结果值写入」必须当场收回。

        为什么非说不可：用户看回执决定「要不要改走就地精修」。回执说「数还在」他就不去核对了，
        可那一格实际是空的——这与「明明还在却说丢了」是同一类假话，只是方向相反。
        本组别的用例都补了缓存值（＝真实的表格软件存过的文件），这一条专打**没补**的那一面。"""
        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            # 第 3 行整行空 → 抽取器并掉
            ws["A4"] = "乙"; ws["B4"] = 20
            ws["A5"] = "校验"; ws["B5"] = "=B3+B4"        # 单格引用指向被丢掉的行 → 判搬不了

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "没存过计算结果", build)   # 故意不补缓存值
            txt = r["text"]
            self.assertEqual([v for row in g[0] for v in row if isinstance(v, str) and v.startswith("=")], [],
                             ("搬不动就一条都不许填", g[0]))
            self.assertIn(g[0][4][1], (None, ""), ("原件没存过结果 → 产出那一格确实是空的；openpyxl 将空单元格读为 None", g[0]))
            self.assertIn("没法把行号搬到", txt, txt)
            self.assertIn("**更正**", txt, ("那句「已按计算结果值写入」必须当场收回", txt))
            self.assertIn("其实是**空的**", txt, txt)
            # 反过来：补了缓存值的同一份文件，值真写进去了，就绝不许再印那句更正（免得吓唬人）
            r2, g2 = self._regen_xlsx_sheets(d, "存过计算结果", build, cache={"B5": 20})
            self.assertEqual(g2[0][4][1], 20, ("补了缓存值就该落下那个算好的数", g2[0]))
            self.assertNotIn("**更正**", r2["text"], ("值真写进去了却说是空的＝另一个方向的假话", r2["text"]))

    # —— 判据⑥：原件里「整行只放了一个公式格、又没存下算好的结果」的那种行 ——
    # 抽取器按 data_only 读的是**缓存的计算结果值**，这样一格读回是 None，整行读回全 None，
    # _row_has_content 判它为空、整行被并掉——可它在表格软件里其实**有值**。
    # 可达性不是假设：markdown_to_xlsx 自己产出的公式格实测就是 `<c><f>SUM(…)</f></c>`、一个 <v> 都没有，
    # 所以 OwlAgent 自己生成的表回头再让它重排，就正好走在这条路上。
    def _formula_only_row(self, fn, where):
        """造一份「甲10 / 乙20 / 丙30 + 合计=fn(B2:B4)」，把第 where 条数据行换成**整行只有一个公式格**。
        where=0/1/2 ＝ 那一行落在区间的头 / 中间 / 尾——三种排布一次全覆盖。"""
        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            for i, (nm, v) in enumerate((("甲", 10), ("乙", 20), ("丙", 30))):
                r = i + 2
                if i == where:
                    ws.cell(row=r, column=2).value = "=%d" % v   # 整行只有它，且**不补缓存值**
                else:
                    ws.cell(row=r, column=1).value = nm
                    ws.cell(row=r, column=2).value = v
            ws["A5"] = "合计"; ws["B5"] = "=%s(B2:B4)" % fn
        return build

    def test_a_row_that_only_holds_a_formula_is_never_summed_over(self):
        """★本轮验收：引用区间只要**覆盖到**那样一行，一律判搬不了、退回按值落。

        为什么不能再按「端点钳没钳」分档：少算那一行与钳位毫无关系。把判据⑥关掉
        （＝逐字回到修前那条路）实测：SUM 60→50/40/30、AVERAGE 20→25/20/15、MAX 30→30/30/20、
        COUNT 3→2/2/2（空行在区间头/中/尾）——其中「中间」那一档两个端点都精确落在留存行上、
        根本没走钳位，判据④的函数分档一条都管不到它。所以这里按「覆盖到就拒」收口。"""
        for fn, want in (("SUM", 60), ("AVERAGE", 20), ("MAX", 30), ("COUNT", 3)):
            for where in (0, 1, 2):
                tag = "%s·空行在第%d条数据行" % (fn, where + 1)
                with tempfile.TemporaryDirectory() as d:
                    r, g = self._regen_xlsx_sheets(d, "只放公式的一行-%s%d" % (fn, where),
                                                   self._formula_only_row(fn, where), cache={"B5": want})
                hits = [v for row in g[0] for v in row if isinstance(v, str) and v.startswith("=")]
                self.assertEqual(hits, [], (tag, "覆盖到那样一行还硬填公式＝产出一个少算一行的错数", g[0]))
                tot = [row for row in g[0] if row and row[0] == "合计"]
                self.assertEqual(len(tot), 1, (tag, "产出里得有那条合计行", g[0]))
                self.assertEqual(tot[0][1], want,
                                 (tag, "退回按值落＝原件那个算好的数照旧显示（这才是「不弱化」）", g[0]))
                self.assertNotIn("已随重排原样带过来", r["text"],
                                 (tag, "没搬成却说搬成了＝反方向的假话", r["text"]))
                self.assertIn("只放了公式、又没存下算好的结果", r["text"],
                              (tag, "得说清卡在哪一条判据，不许糊成一句「未能保留」", r["text"]))

    def test_whole_column_reference_is_refused_when_such_a_row_exists(self):
        """整列引用 `=SUM(B:B)` ＝ 这张表每一行都被圈进去：只要存在那样一行就必然覆盖到 → 判搬不了。
        （写在同一列时早被「不许圈住自己」挡下了，所以这里特意把它放在**别的列**，
        真正走到判据⑥；修前实测会填出一条少算 20 的 `=SUM(B:B)`。）"""
        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "备注"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["B3"] = "=20"                       # 整行只有它、没缓存值
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["C5"] = "=SUM(B:B)"

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "整列引用碰上只放公式的一行", build, cache={"C5": 60})
        hits = [v for row in g[0] for v in row if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(hits, [], ("整列引用圈住了那样一行，还硬填就是给错数", g[0]))
        tot = [row for row in g[0] if row and row[0] == "合计"]
        self.assertEqual(tot[0][2], 60, ("退回按值落＝原件那个算好的数照旧显示", g[0]))
        self.assertIn("只放了公式、又没存下算好的结果", r["text"], r["text"])

    def test_ranges_clear_of_such_a_row_still_carry(self):
        """铁律 0 的另一面：判据⑥**只拒覆盖到的那些**，没覆盖到的照旧真搬过去。
        一刀切成「这张表里只要有那样一行就整表不填」是白丢能力。
        同一条用例把「真空行照旧钳位」也钉住（那是本来就正确的老行为，一格都不许被带偏）。"""
        def clear_of_it(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "小计"; ws["B4"] = "=SUM(B2:B3)"   # 区间只圈 2..3，够不着第 6 行
            ws["B6"] = "=99"                              # 整行只有它、没缓存值（在区间外）
            ws["A7"] = "备注"; ws["B7"] = 5

        def real_blank(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            # 第 3 行是**真空行**（表格软件里也没有值）
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "区间够不着那一行", clear_of_it, cache={"B4": 30})
            _fr, _fc, ftext = self._assert_one_formula(g[0], "区间够不着那一行", r["text"])
            self.assertEqual(_xl_value(g[0], ftext), 30,
                             ("没覆盖到就该照旧搬过去，且算出的数与原件一致", ftext, g[0]))
            self.assertIn("已随重排原样带过来", r["text"], r["text"])

            r2, g2 = self._regen_xlsx_sheets(d, "真空行照旧钳位", real_blank, cache={"B5": 40})
            _fr2, _fc2, ftext2 = self._assert_one_formula(g2[0], "真空行照旧钳位", r2["text"])
            self.assertEqual(_xl_value(g2[0], ftext2), 40,
                             ("真空行本来就不参与运算，钳一格值等价——这条老路一格都不许被带偏", ftext2, g2[0]))

    # —— 第六轮返工：禁区装的是「读不到值的**格**」，不是「被丢掉的**行**」 ——
    # 复核方打穿的那一发：只要那一行还有别的东西撑着（文字标签 / 一个 0 / 同行另一个有缓存值的公式），
    # 整行就留下来、压根不进「被丢掉的行」那份名单；而这一格自己那条公式若被①②③④⑤ 任一条拒掉，
    # 产出里它就是**空**——覆盖它的 `=SUM(B2:B4)` 从前一路绿灯搬过去，算出 40 而原件是 60。
    def _blank_cell_layouts(self):
        """一批「行还在、格是空的」排布 → {名字: (build, cache, 合计格(行,列), 原件那个数, 允许留下的公式)}。
        产出里表格上方多一条标题条，所以合计行的行号 ＝ 原表行号 + 1。
        「允许留下的公式」通常是空的；有一种排布里撑着那一行的**本身就是条搬得动的公式**，
        它照旧该搬过去（拒的只是圈到空格的那一条）——那种就把它列在这里，别拿「一条都不许有」乱杀。"""
        def text_label(wb, ws):          # 同行一个文字标签撑着这一行
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "=其它表!A1"      # 跨表 → 判据②拒；且没存过缓存值
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def named_range(wb, ws):         # 换一条被判据①拒的公式，照样是空格
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "=SUM(金额区)"
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def a_zero_holds_the_row(wb, ws):   # 同行只有一个 0 撑着——0 也是内容，行留下来
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "数量"
            ws["A2"] = "甲"; ws["B2"] = 10; ws["C2"] = 1
            ws["B3"] = "=其它表!A1"; ws["C3"] = 0
            ws["A4"] = "丙"; ws["B4"] = 30; ws["C4"] = 1
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def sibling_formula_holds_it(wb, ws):   # 同行另一个**有缓存值**的公式格撑着这一行
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "双倍"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["B3"] = "=其它表!A1"; ws["C3"] = "=B2*2"
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def lone_ref(wb, ws):            # 单格引用直接指到那一格
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "=其它表!A1"
            ws["A4"] = "合计"; ws["B4"] = "=B2+B3"

        def whole_col(wb, ws):           # 整列引用（写在别的列，绕开「不许圈住自己」那道闸）
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "备注"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "=其它表!A1"
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["C5"] = "=SUM(B:B)"

        def safe_whitelist_only(wb, ws):
            """**可达性**：整条链只用 OwlAgent 自己会生成的安全白名单函数，不靠跨表/命名区域。
            第 3 行是真空行 → COUNTA 因「区间长度变了」被判据④拒（它又没存过缓存值）→ B5 在产出里是空的；
            覆盖到 B5 的 `=SUM(B2:B5)` 从前照旧搬过去，算出 40 而原件是 42。"""
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "计数"; ws["B5"] = "=COUNTA(B2:B4)"
            ws["A6"] = "合计"; ws["B6"] = "=SUM(B2:B5)"

        return {
            "同行有文字标签撑着": (text_label, {"B5": 60}, (6, 2), 60, []),
            "命名区域那一格是空的": (named_range, {"B5": 60}, (6, 2), 60, []),
            "同行只有一个0撑着": (a_zero_holds_the_row, {"B5": 60}, (6, 2), 60, []),
            "同行另一个公式撑着": (sibling_formula_holds_it, {"B5": 60, "C3": 20}, (6, 2), 60, ["=B3*2"]),
            "单格引用直指那一格": (lone_ref, {"B4": 30}, (5, 2), 30, []),
            "整列引用圈到那一格": (whole_col, {"C5": 60}, (6, 3), 60, []),
            "只用安全白名单函数": (safe_whitelist_only, {"B6": 42}, (6, 2), 42, []),
        }

    def test_a_formula_cell_we_cannot_read_is_fenced_off_even_when_its_row_survives(self):
        """★第六轮返工的验收：禁区按**格**划——那一行有没有被并掉，与「我们读不到这一格的值」无关。

        七种排布（含一种只用安全白名单函数、证明这条路 OwlAgent 自己就走得到），修前实测
        全都会填出一条少算那一格的公式（SUM 60→40、42→40、B2+B3 30→10）。"""
        for tag, (build, cache, cell, want, keep) in self._blank_cell_layouts().items():
            with tempfile.TemporaryDirectory() as d:
                r, g = self._regen_xlsx_sheets(d, "读不到值的那一格-" + tag, build, cache=cache)
            hits = sorted(v for row in g[0] for v in row if isinstance(v, str) and v.startswith("="))
            self.assertEqual(hits, keep, (tag, "圈到那一格还硬填公式＝产出一个少算它的错数", g[0], r["text"]))
            self.assertEqual(g[0][cell[0] - 1][cell[1] - 1], want,
                             (tag, "退回按值落＝原件那个算好的数照旧显示（这才是「不弱化」）", g[0]))
            self.assertIn("只放了公式、又没存下算好的结果", r["text"],
                          (tag, "得说清卡在哪一条判据，不许糊成一句「未能保留」", r["text"]))
            if not keep:
                self.assertNotIn("已随重排原样带过来", r["text"],
                                 (tag, "一条都没搬成，绝不许说搬成了", r["text"]))

    def test_removing_the_blocked_cell_fence_puts_the_wrong_number_back(self):
        """反向自检（长驻）：把判据⑥那道闸架空 → 同一份文件立刻填出一条算错的公式。
        这几种排布里「被丢掉的行」一行都没有，所以架空它 ＝ **逐字回到修前那条路**。"""
        from owlagent_engine import filewrite as FW
        cases = self._blank_cell_layouts()
        for tag, wrong in (("同行有文字标签撑着", 40), ("单格引用直指那一格", 10), ("只用安全白名单函数", 40)):
            build, cache, _cell, want, _keep = cases[tag]
            _orig = FW._covers_blocked_formula_cell
            FW._covers_blocked_formula_cell = lambda *a, **k: False
            try:
                with tempfile.TemporaryDirectory() as d:
                    r, g = self._regen_xlsx_sheets(d, "拆掉判据六-" + tag, build, cache=cache)
            finally:
                FW._covers_blocked_formula_cell = _orig
            _fr, _fc, ftext = self._assert_one_formula(g[0], "拆掉判据六·" + tag, r["text"])
            self.assertEqual(_xl_value(g[0], ftext), wrong,
                             ("拆掉判据⑥就会算出 %s（原件 %s）——这正是它必须在的理由" % (wrong, want),
                              ftext, g[0]))

    def test_the_blocked_cell_fence_iterates_to_a_fixed_point(self):
        """判据⑥ 必须折进判据② 那个不动点循环：撤回一条公式会让**另一格**变空，进而要撤回更多。

        这份排布是特意造的两级链——B5 只引用 B4、**够不着** B3：
          · 第 1 轮禁区只有 B3（跨表被拒、没缓存值）→ 撤掉 B4=SUM(B2:B3)；
          · 第 2 轮 B4 自己也进了禁区（它同样没存过缓存值）→ 才轮到 B5=B4*2。
        单遍判到此为止就会留下一条 `=B4*2`，算出 0（原件 60）。"""
        from owlagent_engine import filewrite as FW

        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "=其它表!A1"       # 跨表被拒 + 没缓存值
            ws["A4"] = "小计"; ws["B4"] = "=SUM(B2:B3)"    # 没缓存值 → 第 1 轮才进禁区
            ws["A5"] = "倍数"; ws["B5"] = "=B4*2"          # 只引 B4，第 1 轮碰不到 B3

        seen = []
        _orig = FW._apply_formula_backfill

        def _spy(*a, **kw):
            md, done, bad, blank = _orig(*a, **kw)
            seen.append(sorted(w for w, _f in bad))
            return md, done, bad, blank

        FW._apply_formula_backfill = _spy
        try:
            with tempfile.TemporaryDirectory() as d:
                r, g = self._regen_xlsx_sheets(d, "两级链", build, cache={"B5": 60})
        finally:
            FW._apply_formula_backfill = _orig
        self.assertEqual(seen, [["blankrow", "blankrow", "cross"]],
                         ("B4 与 B5 都得被判据⑥ 拒掉——只拒到 B4 就是单遍没收敛", seen))
        self._assert_value_fallback(g[0], "两级链", r["text"], (6, 2), 60,
                                    "只放了公式、又没存下算好的结果")

    def test_the_deep_chain_does_not_re_run_the_expensive_column_pass(self):
        """判据⑥ 的迭代**不许**把判据② 那份贵活拖着一起跑 N 遍。

        判据⑥ 只看「哪几条还活着」，判据② 每轮都要按假设重排一遍产出段、再逐列量宽度。
        混在同一轮里的话，一条 N 级深的链会让贵活白跑 N 遍——实测 600 级深 11.3 秒（其中 6.1 秒
        耗在反复重排产出段上），2000 级深 89 秒。这条用例数的是**调用次数**而不是秒数（不看机器快慢）。"""
        from owlagent_engine import filewrite as FW

        n = 24
        rows = [["项目", "金额"], ["甲", "10"], ["乙", ""]] + [["第%d级" % i, ""] for i in range(n)]
        md = "## 汇总\n\n" + "\n".join(
            ["| " + " | ".join(rows[0]) + " |", "| --- | --- |"]
            + ["| " + " | ".join(r) + " |" for r in rows[1:]]) + "\n"
        pos = {(0, 1, 1): "=其它表!A1"}          # 第 1 条数据行的 B 列：跨表被拒、且没缓存值
        for i in range(n):                       # 每一级只引上一格 → 要 n 轮才收敛
            pos[(0, 2 + i, 1)] = "=B%d*2" % (3 + i)
        seen = []
        _orig = FW._dest_col_roles
        FW._dest_col_roles = lambda sec: (seen.append(1), _orig(sec))[1]
        try:
            _md, done, bad, _blank = FW._apply_formula_backfill(
                md, md, pos, "汇总", {0: [i + 1 for i in range(len(rows))]}, {}, [], {})
        finally:
            FW._dest_col_roles = _orig
        self.assertEqual(done, 0, ("整条链都得被判据⑥ 拒掉", done, bad))
        self.assertEqual(sorted(w for w, _f in bad), ["blankrow"] * n + ["cross"],
                         ("n 级全撤＝内层真的迭代到了不动点", sorted(w for w, _f in bad)))
        self.assertLessEqual(len(seen), 2,
                             ("这张表只有一份产出段，贵活最多量一两遍；量了 %d 遍＝两条判据又混回同一轮了"
                              % len(seen)))

    def test_the_fence_is_drawn_per_cell_so_other_columns_still_carry(self):
        """铁律 0 的那一面：禁区按**格**划，不按行划——同一行里引用**别的列**的公式照旧真搬过去。
        （按行划会把这两条一起误杀，白丢一批本来能带回来的公式。）"""
        def other_column(wb, ws):        # 空格在 C 列，公式只圈 B 列
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "备注"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20; ws["C3"] = "=其它表!A1"
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def dropped_row_other_column(wb, ws):
            """整行被并掉的那一档同样按格划：被丢掉的第 3 行里，公式格在 C 列、
            B 列那一格是**真的空着**（对 SUM 贡献 0）→ `=SUM(B2:B4)` 照旧搬得动。"""
            ws["A1"] = "项目"; ws["B1"] = "金额"; ws["C1"] = "备注"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["C3"] = "=其它表!A1"                       # 整行只有它 → 整行被并掉
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        def its_own_formula_carries(wb, ws):
            """另一面：那一格没缓存值，可它自己那条公式**搬得动** → 产出里它不是空的 → 照旧放行。"""
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = "=B2*2"
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        with tempfile.TemporaryDirectory() as d:
            r, g = self._regen_xlsx_sheets(d, "空格在别的列", other_column, cache={"B5": 60})
            _fr, _fc, ftext = self._assert_one_formula(g[0], "空格在别的列", r["text"])
            self.assertEqual(_xl_value(g[0], ftext), 60,
                             ("引用碰不到那一格，就该照旧搬过去且算出的数与原件一致", ftext, g[0]))
            self.assertIn("已随重排原样带过来", r["text"], r["text"])

            r2, g2 = self._regen_xlsx_sheets(d, "被并掉那行的公式格在别的列",
                                             dropped_row_other_column, cache={"B5": 40})
            _fr2, _fc2, ftext2 = self._assert_one_formula(g2[0], "被并掉那行的公式格在别的列", r2["text"])
            self.assertEqual(_xl_value(g2[0], ftext2), 40,
                             ("B 列那一格真的空着，钳完值等价——按行划就把它白白拒了", ftext2, g2[0]))

            r3, g3 = self._regen_xlsx_sheets(d, "那一格自己搬得动", its_own_formula_carries,
                                             cache={"B5": 60})
            hits = [(ri + 1, ci + 1, v) for ri, row in enumerate(g3[0]) for ci, v in enumerate(row)
                    if isinstance(v, str) and v.startswith("=")]
            self.assertEqual(len(hits), 2, ("两条都该搬过去", g3[0], r3["text"]))
            inner = [h for h in hits if "*" in h[2]][0]
            outer = [h for h in hits if h[2].startswith("=SUM")][0]
            # 外层是 SUM 圈住内层那一格：先把内层算出来填回去，再按 Excel 的口径算外层
            # （_xl_value 不套嵌，直接算会把内层那条公式当 0 → 得出 40 的假红）。
            g3b = [list(row) for row in g3[0]]
            g3b[inner[0] - 1][inner[1] - 1] = _xl_value(g3[0], inner[2])
            self.assertEqual(g3b[inner[0] - 1][inner[1] - 1], 20, (inner, g3[0]))
            self.assertEqual(_xl_value(g3b, outer[2]), 60,
                             ("那一格在产出里是条真公式、不是空的，合计照旧算得对", hits, g3[0]))

    def test_formula_ref_boxes_does_not_over_approximate(self):
        """禁区按格问，靠的是 _formula_ref_boxes 给出**矩形块**。
        拿「引用到的行」×「引用到的列」叉乘会多算出根本没被引用的格子——那会白拒一批公式。"""
        from owlagent_engine import filewrite as FW
        self.assertEqual(sorted(FW._formula_ref_boxes("A2+B3")), [(2, 2, 0, 0), (3, 3, 1, 1)],
                         "两个单格引用就是两块 1×1，绝不能糊成 2×2")
        self.assertEqual(FW._formula_ref_boxes("SUM(B2:C4)"), [(2, 4, 1, 2)])
        self.assertEqual(FW._formula_ref_boxes('TEXT(A2,"B9")'), [(2, 2, 0, 0)],
                         "引号里的 B9 是文字，一个字都不当引用")
        boxes = FW._formula_ref_boxes("SUM(B:B)")
        self.assertEqual(len(boxes), 1)
        self.assertEqual((boxes[0][0], boxes[0][2], boxes[0][3]), (1, 1, 1))
        self.assertGreater(boxes[0][1], 1048576, "整列引用得覆盖到表尾")
        # 叉乘的那一格（A3/B2）不许落进禁区，否则「引用别的列」的公式就被误杀了
        self.assertFalse(FW._covers_blocked_formula_cell("A2+B3", {3: {0}}),
                         "A3 根本没被引用到")
        self.assertTrue(FW._covers_blocked_formula_cell("A2+B3", {3: {1}}), "B3 被引用到了")
        self.assertTrue(FW._covers_blocked_formula_cell("A2+B3", {3: None}), "None ＝ 整行都算禁区")

    def test_formulas_on_a_dropped_row_stay_on_the_books(self):
        """回执守恒·分母那一面：落在被丢掉行里的公式压根没进 formula_pos，
        既不在 done 也不在 bad 时，回执里没有一句说它为什么没保住＝黑洞。
        这里把分母钉成**原件真实公式条数**（盘点数），并要求这一类有自己的话术。"""
        from owlagent_engine import filewrite as FW

        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["B3"] = "=20"                        # ← 整行只有它：这一条根本进不了 formula_pos
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"

        seen = []
        _orig = FW._apply_formula_backfill

        def _spy(*a, **kw):          # 同上：透传，别把形参抄一遍
            md, done, bad, blank = _orig(*a, **kw)
            seen.append((len(a[2]), done, sorted(w for w, _f in bad)))
            return md, done, bad, blank

        FW._apply_formula_backfill = _spy
        try:
            with tempfile.TemporaryDirectory() as d:
                r, g = self._regen_xlsx_sheets(d, "公式落在被丢掉的行里", build, cache={"B5": 60})
                n_inv = DX.inventory_assets(os.path.join(d, "公式落在被丢掉的行里.xlsx"), "xlsx")["formulas"]
        finally:
            FW._apply_formula_backfill = _orig
        self.assertEqual(len(seen), 1, seen)
        n_pos, done, codes = seen[0]
        self.assertEqual(n_inv, 2, ("盘点得数出原件真有 2 条公式", n_inv))
        self.assertEqual(n_pos, 1, ("被丢掉那一行上的公式确实进不了 formula_pos——分母不能拿它当准", seen))
        self.assertEqual(codes, ["blankrow", "gonerow"], ("两条各归各类，一条都不许掉出账外", seen))
        self.assertEqual(done + len(codes), n_inv,
                         ("搬过去的 + 搬不动的必须恒等于原件真实公式条数", seen, n_inv))
        txt = r["text"]
        self.assertIn("自己就在那样一行上", txt, ("这一类得有自己的话术", txt))
        self.assertIn("只放了公式、又没存下算好的结果", txt, txt)
        self.assertIn("原件里的 2 个公式，本次未能保留", txt, ("总数也得按盘点数说", txt))
        self.assertNotIn("已随重排原样带过来", txt, ("一条都没搬成，绝不许说搬成了", txt))
        tot = [row for row in g[0] if row and row[0] == "合计"]
        self.assertEqual(tot[0][1], 60, ("退回按值落＝原件那个算好的数照旧显示", g[0]))

    def test_extractor_reports_which_dropped_rows_held_a_formula(self):
        """抽取器那一侧的出参本身：被丢掉的行里哪几行原本含公式格、以及那些公式的原文。
        回填侧的判据⑥与回执对账全靠它，出参错了下游全错，所以单独钉一条。"""
        import openpyxl
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "出参.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["B3"] = "=20"                     # 整行只有它 → 整行被并掉
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"
            wb.save(p)
            from owlagent_engine import docassets as DA
            av = {"formulas": (DA.collect(p, "xlsx").get("formulas") or {}),
                  "formula_pos": {}, "formula_src_rows": {},
                  "formula_dropped_rows": {}, "formula_dropped": [], "formula_dropped_cells": {}}
            DX.xlsx_to_markdown(p, keep_assets=True, assets=av)
            self.assertEqual(av["formula_dropped_rows"], {0: [3]},
                             ("被并掉的第 3 行原本放着公式，必须点名报出来", av))
            self.assertEqual(av["formula_dropped_cells"], {0: {3: [1]}},
                             ("同一件事还得**精确到列**（B 列＝0 基的 1）——"
                              "禁区按格划才不会误伤引用别的列的公式", av))
            self.assertEqual(av["formula_dropped"], ["=20"], av)
            self.assertEqual(list(av["formula_pos"].values()), ["=SUM(B2:B4)"], av)
            self.assertEqual(len(av["formula_pos"]) + len(av["formula_dropped"]),
                             DX.inventory_assets(p, "xlsx")["formulas"],
                             ("进了 pos 的 + 没进 pos 的 ＝ 原件真实公式条数", av))
            # 整张表一行都没落进 markdown 时，那上头的公式同样要带出来（否则又是一个黑洞）
            p2 = os.path.join(d, "整表皆空.xlsx")
            wb2 = openpyxl.Workbook(); ws2 = wb2.active; ws2.title = "空"
            ws2["B1"] = "=1"; ws2["B2"] = "=2"
            wb2.save(p2)
            av2 = {"formulas": (DA.collect(p2, "xlsx").get("formulas") or {}),
                   "formula_pos": {}, "formula_src_rows": {},
                   "formula_dropped_rows": {}, "formula_dropped": []}
            DX.xlsx_to_markdown(p2, keep_assets=True, assets=av2)
            self.assertEqual(av2["formula_pos"], {}, av2)
            self.assertEqual(av2["formula_dropped"], ["=1", "=2"], av2)

    def test_an_array_formula_row_is_fenced_off_too(self):
        """完备性的另一半：禁区按「**这一格是不是公式格**」划，不按「公式长什么样」划。

        数组公式 `<f t="array">` 读回来是个 ArrayFormula 对象、不是 "=…" 字符串——按字符串收集
        就会整条漏掉它，那样一行照样被并掉，`=SUM(B2:B4)` 照样少算，而闸一无所知。
        按「是不是公式格」（data_type=='f'）问，换哪种写法都绕不过去。"""
        import re as _re
        import zipfile as _zip
        import openpyxl

        def to_array(path, ref, body):
            """把某一格的普通 `<f>` 就地改成数组公式（第三方工具/表格软件里再常见不过的形态）。"""
            with _zip.ZipFile(path) as z:
                items = [(i, z.read(i.filename)) for i in z.infolist()]
            out, hit = [], 0
            for info, data in items:
                if _re.match(r"xl/worksheets/sheet\d+\.xml$", info.filename):
                    s = data.decode("utf-8")
                    old = '<c r="%s"><f>%s</f>' % (ref, body)
                    hit += s.count(old)
                    s = s.replace(old, '<c r="%s"><f t="array" ref="%s">%s</f>' % (ref, ref, body))
                    data = s.encode("utf-8")
                out.append((info, data))
            with _zip.ZipFile(path, "w") as z:
                for info, data in out:
                    z.writestr(info, data)
            self.assertEqual(hit, 1, ("用例得真把那一格改成数组公式，否则这条就是空跑", ref))

        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "数组公式那一行.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["B3"] = "=B2*2"                       # ← 整行只有它；下面改成数组公式
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"
            wb.save(p)
            to_array(p, "B3", "B2*2")
            _cache_formula_values(p, {"B5": 60})
            self.assertEqual(DX.inventory_assets(p, "xlsx")["formulas"], 2,
                             ("盘点得按「是不是公式格」数，数组公式一条都不许漏", p))
            from owlagent_engine import digest
            _prev = digest._summarize
            digest._summarize = lambda *a, **k: _echo_summarize(*a, **k)
            try:
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            finally:
                digest._summarize = _prev
            self.assertIsInstance(r, dict, r)
            wb2 = openpyxl.load_workbook(os.path.join(d, "数组公式那一行（重排）.xlsx"), data_only=False)
            grid = [[c.value for c in row] for row in wb2.worksheets[0].iter_rows()]
            wb2.close()
        hits = [v for row in grid for v in row if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(hits, [], ("数组公式那一行同样读不到值，覆盖到还硬填就是给错数", grid))
        tot = [row for row in grid if row and row[0] == "合计"]
        self.assertEqual(tot[0][1], 60, ("退回按值落＝原件那个算好的数照旧显示", grid))
        self.assertIn("只放了公式、又没存下算好的结果", r["text"], r["text"])

    def test_a_live_row_with_an_unreadable_formula_cell_is_fenced_off_too(self):
        """判据⑥ **动态**那一半的那条缝：公式格读不到值，可**那一行没被并掉**（同行有别的东西撑着）。

        以前静态那一半按「是不是公式格」收（数组公式在内），动态那一半却是从 "=…" 原文表推的——
        数组公式没有原文，进不了原文表；而只要同行有个文字标签 / 一个 0 / 一张图的锚点把整行撑活，
        它也进不了「被并掉的行」那一半。**两半都够不着**，于是覆盖它的 `=SUM(B2:B4)` 一路绿灯搬过去，
        产出算 40 而原件是 60，回执还印「已随重排原样带过来」。
        两半改用同一把尺（抽取器的 formula_live_cells，按 data_type=='f' 收）之后这条缝才真的没了。
        """
        import re as _re
        import zipfile as _zip
        import openpyxl

        def to_array(path, ref, body):
            with _zip.ZipFile(path) as z:
                items = [(i, z.read(i.filename)) for i in z.infolist()]
            out, hit = [], 0
            for info, data in items:
                if _re.match(r"xl/worksheets/sheet\d+\.xml$", info.filename):
                    t = data.decode("utf-8")
                    old = '<c r="%s"><f>%s</f>' % (ref, body)
                    hit += t.count(old)
                    t = t.replace(old, '<c r="%s"><f t="array" ref="%s">%s</f>' % (ref, ref, body))
                    data = t.encode("utf-8")
                out.append((info, data))
            with _zip.ZipFile(path, "w") as z:
                for info, data in out:
                    z.writestr(info, data)
            self.assertEqual(hit, 1, ("用例得真把那一格改成数组公式，否则这条就是空跑", ref))

        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "撑着的那一行.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "汇总"
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"                          # ← 关键：这个标签把整行撑活，行不会被并掉
            ws["B3"] = "=B2*2"                       # ← 下面改成数组公式（读回来不是 "=…" 字符串）
            ws["A4"] = "丙"; ws["B4"] = 30
            ws["A5"] = "合计"; ws["B5"] = "=SUM(B2:B4)"
            wb.save(p)
            to_array(p, "B3", "B2*2")
            _cache_formula_values(p, {"B5": 60})     # 只有合计有缓存值；数组公式那格没有
            from owlagent_engine import digest
            _prev = digest._summarize
            digest._summarize = lambda *a, **k: _echo_summarize(*a, **k)
            try:
                r = T.tool_edit_document({"path": p, "mode": "regenerate", "instruction": "重新排版"})
            finally:
                digest._summarize = _prev
            self.assertIsInstance(r, dict, r)
            dst = os.path.join(d, "撑着的那一行（重排）.xlsx")
            self.assertTrue(os.path.exists(dst), os.listdir(d))
            wb2 = openpyxl.load_workbook(dst, data_only=False)
            grid = [[c.value for c in row] for row in wb2.worksheets[0].iter_rows()]
            wb2.close()
        # 那一行确实活着（标签还在），可覆盖到那一格的公式一条都不许填
        self.assertTrue(any(row and row[0] == "乙" for row in grid), ("撑活那一行的标签得还在", grid))
        hits = [v for row in grid for v in row if isinstance(v, str) and v.startswith("=")]
        self.assertEqual(hits, [], ("行还活着不等于那一格读得到值；覆盖到还硬填就是给错数", grid))
        self.assertNotIn("已随重排原样带过来", r["text"],
                         ("一条都没搬成，就绝不许说搬成了", r["text"]))
        self.assertIn("只放了公式、又没存下算好的结果", r["text"], r["text"])

    def test_receipt_reconciles_against_the_inventory_count(self):
        """回执守恒的**兜底**：各类数目之和与盘点数对不上时，剩下几条就照实说几条。
        这一句不靠「把公式消失的路径枚举全」——枚举总能被换个写法绕过——靠的是拿盘点数当分母做减法。"""
        from owlagent_engine import filewrite as FW

        def build(wb, ws):
            ws["A1"] = "项目"; ws["B1"] = "金额"
            ws["A2"] = "甲"; ws["B2"] = 10
            ws["A3"] = "乙"; ws["B3"] = 20
            ws["A4"] = "合计"; ws["B4"] = "=SUM(B2:B3)"

        _orig = FW._apply_formula_backfill

        def _swallow(*a, **kw):
            """模拟「将来某条谁也没想到的路径把公式吞了」：一条都不搬、一条都不记。"""
            return a[1], 0, [], 0

        FW._apply_formula_backfill = _swallow
        try:
            with tempfile.TemporaryDirectory() as d:
                r, _g = self._regen_xlsx_sheets(d, "对账兜底", build, cache={"B4": 30})
        finally:
            FW._apply_formula_backfill = _orig
        self.assertIn("另有 1 个公式在抽取这一步就没能对上产出里的位置", r["text"],
                      ("说不出去向也得报数，绝不许留黑洞", r["text"]))

        # 另一面：采集那一步整个读不出公式（回填压根没被调用）——照样得走到对账那一段
        from owlagent_engine import docassets as DA
        _oc = DA._collect_xlsx_formulas
        DA._collect_xlsx_formulas = lambda path, cells_out=None: {}
        try:
            with tempfile.TemporaryDirectory() as d:
                r2, _g2 = self._regen_xlsx_sheets(d, "采集读不出公式", build, cache={"B4": 30})
        finally:
            DA._collect_xlsx_formulas = _oc
        self.assertIn("另有 1 个公式在抽取这一步就没能对上产出里的位置", r2["text"],
                      ("回填没被调用时也不许把这条从账上抹掉", r2["text"]))

    def test_every_bad_code_has_its_own_sentence_in_the_receipt(self):
        """分类码与回执人话表**钉在一起**：回填侧发得出的每一个分类码，_FORMULA_BAD_LABEL 里都得有一句。
        少一句，那一类就会掉进兜底，用户只知道「没保住」却不知道卡在哪——两处漂开的老毛病。"""
        import re as _re
        from owlagent_engine import filewrite as FW
        src = Path(FW.__file__).read_text(encoding="utf-8")
        codes = set()
        for line in src.split("\n"):
            if "_note(" in line or "bad.append(" in line or "bad.extend(" in line or '("__shape__"' in line:
                line = _re.sub(r'\["[^"]*"\]', "[]", line)     # 字典下标不是分类码（`cands[i]["text"]`）
                codes.update(_re.findall(r'"([a-z_]+)"', line))
        self.assertIn("ref", codes, ("源码扫描本身失灵了（一个分类码都没扫到就等于假绿）", codes))
        self.assertEqual(codes, set(FW._FORMULA_BAD_CODES),
                         ("发得出的分类码与回执人话表必须一一对上", sorted(codes),
                          sorted(FW._FORMULA_BAD_CODES)))

    def test_no_asset_document_output_unchanged(self):
        """零回归钉子：没有任何非文字资产的文档，重排产出与提示词都不许被 C1 带偏
        （记号一个不冒、回执一句不多、照旧就地重排）。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "old.md")
            Path(p).write_text("# 旧标题\n\n旧正文一段。", encoding="utf-8")
            r = T.tool_edit_document({"path": p, "instruction": "重新梳理逻辑"})
            self.assertIsInstance(r, dict, r)
            self.assertEqual(Path(p).read_text(encoding="utf-8"), "# 旧标题\n\n旧正文一段。",
                             "回显模型 + 无资产 → 产出与原文逐字相等")
            self.assertNotIn("@@OWLAGENT_SRCIMG_", Path(p).read_text(encoding="utf-8"))
            self.assertNotIn("未能保留", r["text"])
            self.assertNotIn("已随重排原样带过来", r["text"])
            self.assertEqual([x for x in os.listdir(d) if "（重排）" in x], [], "没资产照旧就地重排")


if __name__ == "__main__":
    unittest.main()
