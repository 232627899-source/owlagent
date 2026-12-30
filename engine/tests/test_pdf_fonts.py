"""PDF 材料包只保留一个可变 TrueType 时，也能正确绘制两个字重。"""
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import ImageFont
from owlagent_engine import pdfgen


class TestPdfFont(unittest.TestCase):
    def setUp(self):
        self.light = pdfgen._find_font(False)
        if not self.light or Path(self.light).name != "NotoSansSC-Light.ttf":
            self.skipTest("需要随包思源黑体可变字库")

    def test_single_face_uses_two_weights(self):
        with patch.object(pdfgen, "_find_font", return_value=self.light):
            font = pdfgen._document_fonts()
        text = "标题与正文，繁體 2026 ABC"
        faces = [font(32), font(32, True)]
        self.assertIsNot(*faces)
        for weight, face in zip((300, 700), faces):
            ref = ImageFont.truetype(self.light, 32)
            ref.set_variation_by_axes([weight])
            self.assertEqual(bytes(face.getmask(text)), bytes(ref.getmask(text)))
        self.assertGreater(sum(faces[1].getmask(text)), sum(faces[0].getmask(text)))
        self.assertIs(font(32), faces[0])

    def test_package_prefers_variable_over_windows(self):
        with patch.object(os.path, "isfile", side_effect=lambda p: os.path.normpath(p) == self.light):
            self.assertEqual(pdfgen._find_font(True), self.light)

    def test_mixed_width_matches_drawn_line(self):
        page = pdfgen._Pager("")
        regular, bold = page.font(28), page.font(28, True)
        runs = [("中文", False), ("MMmmWW", True), ("行。", False)] * 5
        width = 260
        lines = page.wrap(runs, regular, width)
        self.assertGreater(len(lines), 1)
        self.assertEqual("".join(tok for line in lines for tok, _ in line), "".join(t for t, _ in runs))
        for line in lines:
            measured = sum(page.text_w(t, bold if b else regular) for t, b in line)
            self.assertLessEqual(measured, width)
            self.assertEqual(page.draw_line(0, 0, line, regular, pdfgen.INK, bold), measured)

