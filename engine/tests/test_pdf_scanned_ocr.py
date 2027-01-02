# -*- coding: utf-8 -*-
"""门禁：扫描件/图片型 PDF 的 OCR 兜底（用户 2026-09-01 云端真机「云端无法识别 PDF、本机可以」——pdfminer 抽空（扫描件）时整页渲染喂识图 OCR 逐页转录。

  ① _ocr_backend()=="none"（纯文本模型）→ 不兜，走如实文案（扫描件需识图模型）；② 能识图 → 逐页渲染+转录、页数有界、单页失败跳过；③ 一页都没识别出 → None（如实兜底、绝不编造）。
全程离线：真造一份「只有图没有文字层」的 PDF（reportlab 画布贴一张画了字的图）+ 桩识图模型，真渲染真走 OCR 回调。"""
import base64
import io
import os
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools as tools_mod  # noqa: F401  先 tools 后 fileread（两模块按设计环互引·import 顺序铁律）
from owlagent_engine import fileread


def _make_scanned_pdf(path):
    """造一份「只有图、没有文字层」的 PDF（reportlab 画布贴一张画了字的 PIL 图）——pdfminer 必抽空。"""
    from PIL import Image, ImageDraw
    from reportlab.pdfgen import canvas as _rl_canvas

    img = Image.new("RGB", (400, 120), "white")
    d = ImageDraw.Draw(img)
    d.text((20, 40), "招标编号 ABC-123", fill="black")
    tmp_img = os.path.join(os.path.dirname(path), "scan-page.png")
    img.save(tmp_img)
    c = _rl_canvas.Canvas(path, pagesize=(400, 120))
    c.drawImage(tmp_img, 0, 0, 400, 120)
    c.showPage()
    c.save()
    os.unlink(tmp_img)


class TestPdfScannedOcrFallback(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.mkdtemp()
        self.pdf = os.path.join(self._dir, "scanned.pdf")

    def test_ocr_backend_none_returns_none(self):
        """纯文本模型（_ocr_backend()=none）→ 不兜，返回 None（调用方走如实文案）。"""
        _make_scanned_pdf(self.pdf)
        with mock.patch.object(fileread._t, "_ocr_backend", lambda: "none"):
            self.assertIsNone(fileread._pdf_scanned_ocr_text(self.pdf, "x.pdf"))

    def test_scanned_pdf_transcribed_via_vision(self):
        """能识图时：扫描件 → 整页渲染 → 识图 OCR → 转录文本（含页码标记·原文逐字）。"""
        from owlagent_engine import fileread, pdfops
        _make_scanned_pdf(self.pdf)
        # pdfminer 必然抽空（没有文字层）；OCR 桩按页回「识别结果」
        fake_fn = lambda *a, **k: [{"text": "招标编号 ABC-123", "bbox": (0, 0, 10, 10)}]
        with mock.patch.object(fileread._t, "_ocr_backend", lambda: "chat"), \
                mock.patch.object(fileread._t, "_CHAT_PROVIDERS", [{"model": "vision-x"}]), \
                mock.patch.object(pdfops, "_pdf_ocr_fn", lambda backend=None: fake_fn):
            out = fileread._pdf_scanned_ocr_text(self.pdf, "scanned.pdf")
        self.assertIsNotNone(out, "扫描件必须走 OCR 兜底产出转录文本")
        self.assertIn("招标编号 ABC-123", out, "转录文本含 OCR 结果")
        self.assertIn("第 1 页", out, "带页码标记")

    def test_fatal_vision_timeout_stops_ocr_before_next_page(self):
        from owlagent_engine import digest, pdfops

        _make_scanned_pdf(self.pdf)
        with mock.patch.object(tools_mod, "_ocr_backend", return_value="chat"), \
                mock.patch.object(pdfops, "_ocr_backend", return_value="chat"), \
                mock.patch.object(tools_mod, "_CHAT_PROVIDERS", [{"model": "vision-x"}]), \
                mock.patch.object(digest, "_vision_describe", side_effect=digest.FatalModelTimeout("timeout")) as vision:
            with self.assertRaises(digest.FatalModelTimeout):
                fileread._pdf_scanned_ocr_text(self.pdf, "scanned.pdf")
            self.assertEqual(vision.call_count, 1)

    def test_no_ocr_result_returns_none(self):
        """OCR 一页都没识别出 → None（调用方走如实文案、绝不编造）。"""
        from owlagent_engine import fileread, pdfops
        _make_scanned_pdf(self.pdf)
        empty_fn = lambda *a, **k: []
        with mock.patch.object(fileread._t, "_ocr_backend", lambda: "chat"), \
                mock.patch.object(fileread._t, "_CHAT_PROVIDERS", [{"model": "vision-x"}]), \
                mock.patch.object(pdfops, "_pdf_ocr_fn", lambda backend=None: empty_fn):
            self.assertIsNone(fileread._pdf_scanned_ocr_text(self.pdf, "scanned.pdf"))


if __name__ == "__main__":
    unittest.main()
