# -*- coding: utf-8 -*-
"""PDF 嵌图（pdfgen.py · T128）回归测试——把「图真的画在页面像素上」钉死，不靠「代码看着像对」蒙混。

判法就是**看像素**：造一张纯红图，渲完去数页面上的红像素——图真贴上去了才数得出来。
文档版（A4）与幻灯版（16:9）**两条渲染路各钉一遍**（幻灯版是卡片漏掉的那条，不补就静默丢图）。
跑法（在 engine/ 目录下）：
    python -m unittest tests.test_pdfgen_images -v

钉住的铁律：
  · **绝不裁切、绝不变形、绝不放大**：超高图按整页可用高等比缩，宽高比一分不变；
  · **绝不硬塞**：本页放不下就整幅落到下一页，不切半张；
  · **绝不丢产出**：取不到的图退回成文字（页面上仍有内容），且不抛异常。
"""
import os
import struct
import sys
import tempfile
import unittest
import zlib
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import docimages as D  # noqa: E402
from owlagent_engine import pdfgen as P  # noqa: E402

try:
    from PIL import Image  # noqa: F401
    _HAS_PIL = True
except Exception:  # pragma: no cover
    _HAS_PIL = False


def _solid_png(w, h, rgb=(255, 0, 0)) -> bytes:
    """造一张**真·合法 PNG**（含正确 CRC）的纯色图——纯红最好数，与页面上任何排版色都不撞。"""
    def chunk(typ, data):
        c = typ + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    row = bytes(rgb) * w
    raw = b"".join(b"\x00" + row for _ in range(h))
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def _red_ratio(img) -> float:
    """页面里「明显是红的」像素占比——贴上纯红图才会显著大于 0（空白页恒为 0）。"""
    n_red = 0
    px = img.convert("RGB").load()
    w, h = img.size
    for y in range(0, h, 3):       # 抽样（步长 3）够判，省时间
        for x in range(0, w, 3):
            r, g, b = px[x, y]
            if r > 200 and g < 60 and b < 60:
                n_red += 1
    return n_red / float((w // 3 + 1) * (h // 3 + 1))


@unittest.skipUnless(_HAS_PIL, "没有 PIL，PDF 渲染跑不了")
class TestPdfEmbeddedImages(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owl-t128-pdf-")
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self.red = os.path.join(self.tmp, "red.png")
        with open(self.red, "wb") as f:
            f.write(_solid_png(1200, 900))   # 比版心宽 → 走「等比缩到版心」这条真路径（不是原样摆）
        D.reset_ledger()

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        D.reset_ledger()

    def _pages_of(self, fn, *a, **kw):
        """跑一次真渲染并把页面位图截下来（_build_pdf 是两条路共同的收口点）。"""
        got = []
        real = P._build_pdf

        def _spy(pages, *aa, **kk):
            got.extend(pages)
            return real(pages, *aa, **kk)

        with mock.patch.object(P, "_build_pdf", side_effect=_spy):
            out = fn(*a, **kw)
        self.assertTrue(out.startswith(b"%PDF"), "得是一份真 PDF")
        return got

    # —— ① 文档版（A4）——
    def test_doc_pdf_paints_the_image(self):
        """★卡片验收③：页内像素含该图（红像素占比与空白基线差异显著）。"""
        base = self._pages_of(P.markdown_to_pdf, "测试", "只有文字，没有图。")
        with_img = self._pages_of(P.markdown_to_pdf, "测试", "文字\n\n![](%s)\n" % self.red)
        self.assertEqual(_red_ratio(base[0]), 0.0, "没图的页面一个红像素都不该有（基线干净）")
        self.assertGreater(_red_ratio(with_img[0]), 0.2, "贴了图，页面上必须真出现大片红像素")

    # —— ② 幻灯版（16:9）——卡片漏了这条，不补就静默丢图
    def test_slides_pdf_paints_the_image(self):
        base = self._pages_of(P.markdown_to_slides_pdf, "测试", "## 一页\n\n- 只有文字\n")
        with_img = self._pages_of(P.markdown_to_slides_pdf, "测试", "## 一页\n\n![](%s)\n" % self.red)
        self.assertGreater(len(with_img), 1, "封面 + 内容页")
        self.assertEqual(max(_red_ratio(p) for p in base), 0.0)
        self.assertGreater(max(_red_ratio(p) for p in with_img), 0.05, "幻灯版也必须真把图画上去")

    # —— ③ 取不到 → 退回文字（绝不吞块、绝不抛） ——
    def test_unreachable_falls_back_to_text(self):
        from owlagent_engine import net

        with mock.patch.object(net, "is_safe_url", return_value=False):
            md = "文字\n\n![效果图](http://10.0.0.1/x.png)\n"
            blocks = P._parse_blocks(D.resolve_all(md)[0])
            pages = self._pages_of(P.markdown_to_pdf, "测试", md)
        self.assertFalse([b for b in blocks if b.get("t") == "image"], "取不到就不该产出 image 块")
        self.assertEqual(_red_ratio(pages[0]), 0.0)
        px = pages[0].convert("L").load()
        dark = sum(1 for y in range(0, pages[0].size[1], 4) for x in range(0, pages[0].size[0], 4) if px[x, y] < 120)
        self.assertGreater(dark, 50, "退回的文字必须真画在页面上——绝不把这一行整个吞掉")

    # —— ④ 超高图：等比缩、不裁切、不溢出 ——
    def test_tall_image_scaled_not_cropped(self):
        tall = os.path.join(self.tmp, "tall.png")
        with open(tall, "wb") as f:
            f.write(_solid_png(400, 4000))
        w, h = D.fit_scale(400, 4000, P.CONTENT_W, P.PAGE_H - 2 * P.MARGIN - P.FOOTER_H)
        self.assertLessEqual(h, P.PAGE_H - 2 * P.MARGIN - P.FOOTER_H, "绝不溢出整页可用高")
        self.assertAlmostEqual(w / float(h), 400 / 4000.0, delta=0.01, msg="宽高比一分不变（绝不裁切、绝不拉伸）")
        pages = self._pages_of(P.markdown_to_pdf, "测试", "![高图](%s)\n" % tall)
        self.assertGreater(max(_red_ratio(p) for p in pages), 0.05, "再高的图也得真进 PDF，而不是被拒掉")

    # —— ⑤ 本页放不下：整幅落到下一页，绝不切半张 ——
    def test_image_moves_to_next_page_when_it_does_not_fit(self):
        filler = "\n\n".join("这是第 %d 段用来把首页占满的正文，内容不重要，只要够长。" % i for i in range(40))
        pages = self._pages_of(P.markdown_to_pdf, "测试", filler + "\n\n![](%s)\n" % self.red)
        self.assertGreaterEqual(len(pages), 2, "首页写满后图必须另起一页")
        reds = [_red_ratio(p) for p in pages]
        self.assertGreater(max(reds), 0.2, "图整幅落在某一页上")
        self.assertEqual(sum(1 for r in reds if r > 0.01), 1, "只该有一页有它——绝不切成两半分两页")


if __name__ == "__main__":
    unittest.main()
