# -*- coding: utf-8 -*-
"""图片版 PDF 叠隐形真文字层（2026-09-23·「正常用法」冒烟抓到：OwlAgent 自己出的 PDF 自己读不回一个字，
「出完读回核对」把成品当成扫描件 / 空文档；发出去的 PDF 对方也没法选中、复制、搜索）的门禁：
  ① 文档版 / 幻灯版出的 PDF 里读得出字：标题、要点、表格里的数、数字与汉字之间的空格都在；读文件工具读回不再说「没解析出文字」；
  ② 画面一个像素不变：嵌进 PDF 的页图就是原来那张图按原质量存的 JPEG（原样嵌入、不转码不膨胀）；
  ③ 同样内容两次输出逐字节一致；
  ④ 文字层做不出来（缺字体）→ 照旧出纯图片版，出 PDF 本身不失败；
  ⑤ 「文字全隐形」的页，就地翻译照旧按扫描件处理（抹掉隐形字抹不掉图里的字，绝不把译文和原文叠成两层）。
"""
import io
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import pdfgen as P
from owlagent_engine import pdflayout, tools

MD = """# 三季度销售复盘

## 一、总体情况
- 本季度签约 37 家，同比增长 18%
- 回款 1,284 万元，达成率 96.5%

## 二、分区域数据

| 区域 | 签约数 | 回款（万元） |
| --- | --- | --- |
| 华东 | 15 | 562 |
| 西南 | 5 | 128 |
"""
MUST = ["三季度销售复盘", "本季度签约 37 家", "1,284 万元", "96.5%", "华东", "562", "西南", "128"]


def _text_pdfminer(data):
    from pdfminer.high_level import extract_text
    return extract_text(io.BytesIO(data))


def _text_pypdf(data):
    import pypdf
    return "\n".join(pg.extract_text() or "" for pg in pypdf.PdfReader(io.BytesIO(data)).pages)


@unittest.skipUnless(P._find_font(False), "需要中文字体")
class TestTextLayer(unittest.TestCase):
    def test_doc_pdf_text_is_extractable(self):
        data = P.markdown_to_pdf("复盘", MD)
        for extract in (_text_pdfminer, _text_pypdf):
            got = extract(data)
            for m in MUST:
                self.assertIn(m, got, "%s 读不出「%s」" % (extract.__name__, m))

    def test_slides_pdf_text_is_extractable(self):
        got = _text_pdfminer(P.markdown_to_slides_pdf("复盘", MD))
        for m in ("三季度销售复盘", "本季度签约 37 家", "1,284 万元"):
            self.assertIn(m, got)

    def test_page_picture_embedded_unchanged(self):
        """页图就是原来那张图按原质量存的 JPEG：原样嵌入（DCTDecode），不转码、不套文本编码。"""
        import pypdf
        from PIL import Image  # noqa: F401
        pages = []
        real = P._build_pdf

        def _spy(pp, *a, **k):
            pages.extend(pp)
            return real(pp, *a, **k)

        with mock.patch.object(P, "_build_pdf", side_effect=_spy):
            data = P.markdown_to_pdf("复盘", MD)
        bio = io.BytesIO()
        pages[0].save(bio, "JPEG", quality=86)
        xo = pypdf.PdfReader(io.BytesIO(data)).pages[0]["/Resources"]["/XObject"]
        imgs = [xo[k].get_object() for k in xo]
        self.assertEqual(len(imgs), 1)
        flt = imgs[0].get("/Filter")
        self.assertEqual(list(flt) if isinstance(flt, list) else [flt], ["/DCTDecode"], "页图原样按 JPEG 存（没有再套一层文本编码）")
        self.assertEqual(imgs[0].get_data(), bio.getvalue(), "嵌进去的页图与原来那张一字节不差")

    def test_deterministic(self):
        self.assertEqual(P.markdown_to_pdf("复盘", MD), P.markdown_to_pdf("复盘", MD), "同样内容两次输出逐字节一致")

    def test_falls_back_to_picture_only_pdf(self):
        with mock.patch.object(P, "_text_layer_font", return_value=None):
            data = P.markdown_to_pdf("复盘", MD)
        self.assertTrue(data.startswith(b"%PDF-1.4"), "缺字体时照旧出纯图片版")
        self.assertIn(b"/DCTDecode", data)
        self.assertNotIn(b"/FontFile2", data)

    def test_read_file_reads_generated_pdf(self):
        root = tempfile.mkdtemp(prefix="owl-pdftext-")
        old = os.environ.get("OWLAGENT_FS_ROOT")
        saved = tools._ALLOW_FS_READ
        try:
            os.environ["OWLAGENT_FS_ROOT"] = root
            tools.set_fs_read(True)
            tools._READ_SERVED.clear()
            with open(os.path.join(root, "复盘.pdf"), "wb") as f:
                f.write(P.markdown_to_pdf("复盘", MD))
            out = tools.tool_read_file({"path": "复盘.pdf"})
            out = out["text"] if isinstance(out, dict) else out
            self.assertNotIn("没解析出文字", out, "自己出的 PDF 读回核对必须读得到字")
            self.assertIn("本季度签约 37 家", out)
        finally:
            tools.set_fs_read(saved)
            tools._READ_SERVED.clear()
            if old is None:
                os.environ.pop("OWLAGENT_FS_ROOT", None)
            else:
                os.environ["OWLAGENT_FS_ROOT"] = old
            shutil.rmtree(root, ignore_errors=True)


@unittest.skipUnless(P._find_font(False), "需要中文字体")
class TestSlidesOverflowKeepsEverything(unittest.TestCase):
    """幻灯版 PDF 一页放不下接着开一页（2026-09-23·此前一个小节 20 条要点只留前 10 条、回执照说「已生成」）。"""
    MD = "# 年度总结\n\n## 二十条经验\n" + "".join(
        "- 第%02d条经验：客户拜访前先查清对方组织结构与决策链条\n" % i for i in range(1, 21)) + "\n## 下一步\n- 继续推进\n"

    def test_all_bullets_present_same_title_no_xu(self):
        got = _text_pdfminer(P.markdown_to_slides_pdf("年度总结", self.MD))
        self.assertEqual([i for i in range(1, 21) if ("第%02d条" % i) not in got], [], "20 条一条不少")
        self.assertIn("继续推进", got)
        self.assertGreaterEqual(got.count("二十条经验"), 2, "接着的那页标题照旧")
        self.assertNotIn("（续）", got, "不加「续」（与 PPT 同一条规矩）")

    def test_lines_stay_above_footer_and_pages_numbered(self):
        pages, runs = [], []
        real = P._build_pdf

        def _spy(pp, *a, **k):
            pages.extend(pp)
            runs.extend(k.get("texts") or [])
            return real(pp, *a, **k)

        with mock.patch.object(P, "_build_pdf", side_effect=_spy):
            P.markdown_to_slides_pdf("年度总结", self.MD)
        body = len(pages) - 1  # 封面不编页码
        self.assertGreaterEqual(body, 3)
        for i, page_runs in enumerate(runs[1:], start=1):
            texts = [r[2] for r in page_runs]
            self.assertIn("%d / %d" % (i, body), texts, "页码等排完再统一编：第几页 / 共几页")
            for x, base, s, size, w in page_runs:
                if s.startswith("第") and "条经验" in s:
                    self.assertLess(base, P._S_H - 90 + size, "正文行不压进页脚区域")


class TestInvisibleTextDetection(unittest.TestCase):
    def test_content_stream_shapes(self):
        self.assertTrue(pdflayout.invisible_text_only(b"q 1 0 0 1 0 0 cm /Im0 Do Q BT 3 Tr /F1 12 Tf (abc) Tj ET BT 3 Tr (d) Tj ET"))
        self.assertTrue(pdflayout.invisible_text_only(b"3 Tr BT /F1 12 Tf (abc) Tj ET BT [(x) 2 (y)] TJ ET"), "3 Tr 设在文字段外也延续")
        self.assertFalse(pdflayout.invisible_text_only(b"BT /F1 12 Tf (abc) Tj ET"), "正常可见文字")
        self.assertFalse(pdflayout.invisible_text_only(b"BT 3 Tr (a) Tj ET BT 0 Tr (b) Tj ET"), "混着一段可见字就不算")
        self.assertFalse(pdflayout.invisible_text_only(b"q /Im0 Do Q"), "一个写字操作都没有（纯图片页）交给原判定")
        self.assertTrue(pdflayout.invisible_text_only(b"BT 3 Tr (0 Tr Tj) Tj ET"), "字符串里夹的 0 Tr / Tj 不当操作解析")
        self.assertTrue(pdflayout.invisible_text_only(b"BT 3 Tr (a) Tj ET BT (b) Tj ET"), "渲染模式跨文字段延续（没再设就还是隐形）")
        self.assertTrue(pdflayout.invisible_text_only(b"q BT 3 Tr (a) Tj ET Q 3 Tr BT (b) Tj ET"), "q/Q 保存恢复渲染模式")

    @unittest.skipUnless(P._find_font(False), "需要中文字体")
    def test_generated_pdf_is_scanned_like_for_inplace_translation(self):
        from owlagent_engine import pdftranslate
        data = P.markdown_to_pdf("复盘", MD)
        calls = []

        def fake_translate(texts):
            calls.append(list(texts))
            return ["EN:" + t for t in texts]

        out, stats = pdftranslate.translate_pdf_inplace(data, fake_translate)
        self.assertTrue(stats["is_scanned"], "字在图里：照扫描件处理，绝不把译文和原文叠成两层")
        self.assertEqual(out, data, "原样返回")
        self.assertEqual(calls, [], "不去翻译隐形文字层")


if __name__ == "__main__":
    unittest.main()
