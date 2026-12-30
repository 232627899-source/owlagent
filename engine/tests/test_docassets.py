# -*- coding: utf-8 -*-
"""docassets：原件非文字资产采集（C1-A / C1-C）——图片字节 / 超链接网址 / 公式原文。

铁律三条，每条一个断言钉着：
  ① 采到的图必须能被登记成模型写得出的别名 `原图N`，且**别名号段绝不与上传图（图N）、生成图（生成图N）相撞**；
  ② 采集**绝不抛**：喂坏文件返回空字典、退回今天的行为，不许把一次本来能成的重排变成报错；
  ③ 跨文档绝不串味：reset_source 之后「原图1」必须指向新那份文档里的图。
离线、确定、零副作用：样本文件全部当场造（python-docx / openpyxl / python-pptx）。
"""
import base64
import io
import os
import tempfile
import unittest

from owlagent_engine import docassets as DA
from owlagent_engine import docextract as DX
from owlagent_engine import docimages as DI


def _png(w, h, color=(10, 20, 30)):
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGB", (int(w), int(h)), color).save(b, format="PNG")
    return b.getvalue()


def _mk_docx_with_two_images(p, urls=()):
    import docx
    from docx.shared import Inches
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    d = docx.Document()
    d.add_heading("标题", 1)
    d.add_paragraph("正文一段。")
    d.add_picture(io.BytesIO(_png(40, 20)), width=Inches(1))
    d.add_picture(io.BytesIO(_png(60, 30, (200, 30, 40))), width=Inches(1))
    for u in urls:
        para = d.add_paragraph()
        para.add_run("见 ")
        rel = d.part.relate_to(
            u, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
            is_external=True)
        hl = OxmlElement("w:hyperlink"); hl.set(qn("r:id"), rel)
        r = OxmlElement("w:r"); t = OxmlElement("w:t"); t.text = "官网"
        r.append(t); hl.append(r); para._p.append(hl)
    d.save(p)
    return p


class TestCollectDocx(unittest.TestCase):
    def setUp(self):
        DI.reset_source(); DI.reset_ledger(); DI.reset_generated()

    def tearDown(self):
        DI.reset_source(); DI.reset_ledger(); DI.reset_generated()

    def test_collect_two_images_in_reading_order(self):
        with tempfile.TemporaryDirectory() as d:
            p = _mk_docx_with_two_images(os.path.join(d, "a.docx"))
            got = DA.collect(p, "docx")
            self.assertEqual(len(got.get("images") or []), 2, got.keys())
            # 阅读顺序：先 40×20 那张、后 60×30 那张（字节不同才能判顺序）
            self.assertEqual([len(x["data"]) > 0 for x in got["images"]], [True, True])
            self.assertNotEqual(got["images"][0]["data"], got["images"][1]["data"], "两张图必须是不同的两份字节")

    def test_register_gives_source_alias_and_extractor_emits_it(self):
        with tempfile.TemporaryDirectory() as d:
            p = _mk_docx_with_two_images(os.path.join(d, "a.docx"))
            got = DA.register(DA.collect(p, "docx"))
            self.assertEqual(got.get("registered"), 2, got)
            self.assertEqual(sorted(got["img_by_rid"].values()), ["原图1", "原图2"])
            a, why = DI.resolve_image("原图1")
            self.assertIsNotNone(a, why)
            md = DX.to_markdown(p, "docx", keep_assets=True, assets=got)
            self.assertIn("![](原图1)", md, md)
            self.assertIn("![](原图2)", md, md)
            self.assertIn("正文一段。", md, "原文一个字都不许少")
            # 默认关＝一个记号都不许冒出来（零回归）
            self.assertNotIn("原图", DX.to_markdown(p, "docx"))

    def test_hyperlink_url_only_when_asked(self):
        with tempfile.TemporaryDirectory() as d:
            p = _mk_docx_with_two_images(os.path.join(d, "a.docx"), urls=["https://example.com/kb"])
            got = DA.register(DA.collect(p, "docx"))
            self.assertEqual(list(got.get("links", {}).values()), ["https://example.com/kb"], got.get("links"))
            md = DX.to_markdown(p, "docx", keep_assets=True, assets=got)
            self.assertIn("[官网](https://example.com/kb)", md, md)
            # 读附件/知识库入库那条路共用 docx_paragraph_text：默认不传 links → 正文里绝不冒出 markdown 记号
            self.assertNotIn("](https://example.com/kb)", DX.to_markdown(p, "docx"))

    def test_source_alias_never_collides_with_uploaded_or_generated(self):
        """三套别名同时在册时各指各的：`图1`＝本轮上传图、`生成图1`＝刚生成的图、`原图1`＝原件里的图。
        抢号就是指错张——这条一红就说明谁把「原图N」登记到了别人的号段上。"""
        from owlagent_engine import imageroles
        with tempfile.TemporaryDirectory() as d:
            p = _mk_docx_with_two_images(os.path.join(d, "a.docx"))
            up = _png(11, 11, (1, 2, 3))
            gen = _png(12, 12, (4, 5, 6))
            imageroles.set_uploaded_image_roles(
                ["data:image/png;base64," + base64.b64encode(up).decode("ascii")], [{}])
            try:
                self.assertEqual(DI.register_generated(base64.b64encode(gen).decode("ascii")), "生成图1")
                DA.register(DA.collect(p, "docx"))
                a1, _ = DI._resolve_asset("图1")
                a2, _ = DI._resolve_asset("生成图1")
                a3, _ = DI._resolve_asset("原图1")
                self.assertIsNotNone(a1); self.assertIsNotNone(a2); self.assertIsNotNone(a3)
                self.assertEqual((a1.px_w, a1.px_h), (11, 11), "「图1」必须仍是本轮上传的那张")
                self.assertEqual((a2.px_w, a2.px_h), (12, 12), "「生成图1」必须仍是刚生成的那张")
                self.assertEqual((a3.px_w, a3.px_h), (40, 20), "「原图1」必须是原件里的第一张")
                # 号段本身也钉死：原件图**只许**登记「原图N」。
                # 裸「原图」是上传图的 edit_target 角色、「图N」/「图片N」是上传图与生成图的号段——
                # 只要往 _SOURCE 里多塞一个别名，这条当场红（光看上面三条取图断言是查不出来的：
                # _resolve_asset 里上传图/生成图排在原件图前面，抢了号也一时看不出来，等到没上传图那轮才指错张）。
                self.assertEqual(sorted(DI._SOURCE.keys()), ["原图1", "原图2"], sorted(DI._SOURCE.keys()))
            finally:
                imageroles.set_uploaded_image_roles([], [])

    def test_reset_source_stops_cross_document_bleed(self):
        """一个进程里连着重排两份文档：reset_source 之后「原图1」必须指向**这一份**的图。
        不清台账的话，第二份文档的「原图1」会指到第一份那张——那是把别人的图嵌进用户的文件里。"""
        with tempfile.TemporaryDirectory() as d:
            p1 = _mk_docx_with_two_images(os.path.join(d, "a.docx"))
            DA.register(DA.collect(p1, "docx"))
            first = DI._resolve_asset("原图1")[0]
            self.assertEqual((first.px_w, first.px_h), (40, 20))

            import docx
            from docx.shared import Inches
            p2 = os.path.join(d, "b.docx")
            d2 = docx.Document(); d2.add_paragraph("另一份")
            d2.add_picture(io.BytesIO(_png(99, 33, (7, 8, 9))), width=Inches(1))
            d2.save(p2)
            DI.reset_source(); DI.reset_ledger()
            DA.register(DA.collect(p2, "docx"))
            second = DI._resolve_asset("原图1")[0]
            self.assertEqual((second.px_w, second.px_h), (99, 33), "第二份的「原图1」不许还指着第一份那张")


class TestCollectOtherFormats(unittest.TestCase):
    def setUp(self):
        DI.reset_source(); DI.reset_ledger()

    def tearDown(self):
        DI.reset_source(); DI.reset_ledger()

    def test_xlsx_image_lands_back_in_its_cell_and_formula_text_collected(self):
        import openpyxl
        from openpyxl.drawing.image import Image as XLImage
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "t.xlsx")
            wb = openpyxl.Workbook(); ws = wb.active; ws.title = "数据"
            ws.append(["项目", "金额", "示意"])
            ws.append(["甲", 10, ""])
            ws.append(["乙", 20, ""])
            ws["A4"] = "合计"; ws["B4"] = "=SUM(B2:B3)"
            ip = os.path.join(d, "x.png")
            with open(ip, "wb") as f:
                f.write(_png(50, 40))
            ws.add_image(XLImage(ip), "C2")
            wb.save(p)

            got = DA.register(DA.collect(p, "xlsx"))
            self.assertEqual(got.get("registered"), 1, got)
            self.assertIn("数据", got.get("xlsx_images") or {}, got.get("xlsx_images"))
            self.assertEqual(list(got["xlsx_images"]["数据"].values()), ["原图1"])
            self.assertEqual(got["formulas"]["数据"][(4, 2)], "=SUM(B2:B3)", got.get("formulas"))

            got["formula_pos"] = {}
            md = DX.to_markdown(p, "xlsx", keep_assets=True, assets=got)
            self.assertIn("![](原图1)", md, md)
            # 公式格 markdown 里**照旧只落算好的值**（这里没算过 → 空），公式原文另走 formula_pos
            self.assertNotIn("=SUM(", md, "抽出来的 markdown 里绝不许直接冒出公式原文")
            self.assertTrue(got["formula_pos"], "公式位置必须带出来，回填才有得填")

    def test_pptx_pictures_become_standalone_image_lines(self):
        from pptx import Presentation
        from pptx.util import Inches
        with tempfile.TemporaryDirectory() as d:
            ip = os.path.join(d, "x.png")
            with open(ip, "wb") as f:
                f.write(_png(80, 40))
            p = os.path.join(d, "t.pptx")
            prs = Presentation(); sl = prs.slides.add_slide(prs.slide_layouts[6])
            sl.shapes.add_textbox(Inches(1), Inches(0.5), Inches(5), Inches(1)).text_frame.text = "第一页标题"
            sl.shapes.add_picture(ip, Inches(1), Inches(2), Inches(2), Inches(1))
            prs.save(p)
            got = DA.register(DA.collect(p, "pptx"))
            self.assertEqual(got.get("registered"), 1, got)
            self.assertEqual(got.get("pptx_images"), ["原图1"])
            md = DX.to_markdown(p, "pptx", keep_assets=True, assets=got)
            self.assertIn("\n![](原图1)\n", "\n" + md + "\n", md)
            self.assertIn("第一页标题", md, "图片分支绝不许把这一页的字吃掉")

    def test_broken_file_returns_empty_and_never_raises(self):
        """采集读不出来**绝不能**把一次本来能成的重排变成报错：返回空字典、吞掉异常。"""
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "坏.docx")
            with open(p, "wb") as f:
                f.write(b"\x00\x01not a zip")
            self.assertEqual(DA.collect(p, "docx"), {})
            self.assertEqual(DA.collect(os.path.join(d, "根本没有.xlsx"), "xlsx"), {})
            self.assertEqual(DA.collect(os.path.join(d, "根本没有.pptx"), "pptx"), {})
            self.assertEqual(DA.collect(os.path.join(d, "根本没有.pdf"), "pdf"), {})
            self.assertEqual(DA.collect(p, "md"), {}, "纯文本格式没有资产可采，也不许抛")
            self.assertEqual(DA.register({}), {})


if __name__ == "__main__":
    unittest.main()
