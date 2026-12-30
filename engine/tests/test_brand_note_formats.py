# -*- coding: utf-8 -*-
"""「已自动套用品牌风格」只在真套了的格式说（2026-09-27 两份自检：txt / md 原样存、不可能套风格，回执却每份都要求模型转告这句——
一次出 5 份就刷 5 遍）。钉死：品牌开着时——
① txt / md / 幻灯版 PDF：不附这句；
② Word / Excel：照附（真改了颜色字体）；
③ PPT：有品牌色 / 字体时照附；只开了来源水印（PPT 不带水印）时不附。"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import brandstyle  # noqa: E402
from owlagent_engine import tools  # noqa: E402

BRAND = {"enabled": True, "colors": {"deep": "#0E5A2F", "brand": "#1E8E4A", "gold": "#C8A21E"}, "fonts": {"zh": "思源黑体", "en": "Montserrat"}}
WATERMARK_ONLY = {"enabled": False, "sourceWatermark": {"enabled": True, "text": "内部资料", "position": "br", "opacity": 0.15}}
MD = "# 季度品牌报告\n\n## 概览\n正文一段。\n\n- 甲\n- 乙\n"
NOTE = "已自动套用品牌风格"


class TestBrandNoteOnlyWhereItApplies(unittest.TestCase):
    def setUp(self):
        brandstyle.set_brand_style(None)
        tools.set_user_format_hint(None)

    def tearDown(self):
        brandstyle.set_brand_style(None)
        tools.set_user_format_hint(None)

    def _make(self, **kw):
        res = tools.tool_make_document({"title": "季度品牌报告", "content": MD, **kw})
        self.assertIsInstance(res, dict, res)
        return res["text"]

    def test_plain_text_formats_do_not_claim_it(self):
        brandstyle.set_brand_style(BRAND)
        for fmt in ("txt", "md"):
            self.assertNotIn(NOTE, self._make(format=fmt), fmt)

    def test_slides_pdf_does_not_claim_it(self):
        brandstyle.set_brand_style(BRAND)
        try:
            text = self._make(format="pdf", layout="slides")
        except Exception as e:  # noqa: BLE001 缺字体 / 渲染库时如实跳过
            self.skipTest(f"幻灯版 PDF 这台机器出不了：{e}")
        if "生成文件失败" in text or "没能" in text:
            self.skipTest("幻灯版 PDF 这台机器出不了")
        self.assertNotIn(NOTE, text)

    def test_word_and_excel_still_claim_it(self):
        brandstyle.set_brand_style(BRAND)
        self.assertIn(NOTE, self._make(format="docx"))
        self.assertIn(NOTE, self._make(format="xlsx", content="| 维度 | A |\n| --- | --- |\n| 成本 | 低 |\n"))

    def test_pptx_with_colors_claims_it_but_watermark_only_does_not(self):
        try:
            import pptx  # noqa: F401
        except Exception:  # noqa: BLE001
            self.skipTest("缺 python-pptx")
        brandstyle.set_brand_style(BRAND)
        self.assertIn(NOTE, self._make(format="pptx", with_images=False))
        brandstyle.set_brand_style(WATERMARK_ONLY)
        self.assertNotIn(NOTE, self._make(format="pptx", with_images=False))
        self.assertIn(NOTE, self._make(format="docx"), "Word 照样带水印、照附")


if __name__ == "__main__":
    unittest.main()
