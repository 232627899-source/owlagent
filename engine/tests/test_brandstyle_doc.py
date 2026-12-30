# -*- coding: utf-8 -*-
"""门禁（模块 E·开发文档 §7.3「落点单一」出稿侧）：品牌风格令牌真正落进 PPT/Word/Excel/PDF 成品。

与 test_brandstyle.py（中枢装配契约）、test_brandstyle_image.py（出图侧）互补，这里钉死**出稿生成器**：
  · brand_hex 派生整套专属配色，**压过** LOGO 取色 / style hex / 命名主题（§7.3 最权威）；
  · brand_font_zh / brand_font_en 真写进成品的字体声明；
  · 三者皆缺（品牌未启用）→ 生成器走原逻辑、与既往**逐字节零回归**（绝不误染普通出稿）。

纯 stdlib unittest（引擎 zero-dep），全程离线、不连模型。渲染类用例需对应三方库（python-pptx 等），缺库则跳过。
跑法（engine/ 目录下）：python -m unittest tests.test_brandstyle_doc -v
"""
import io
import os
import re
import struct
import sys
import unittest
import zipfile
import zlib
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import pptxgen  # noqa: E402
from owlagent_engine import docgen  # noqa: E402
from owlagent_engine import pdfgen  # noqa: E402
from owlagent_engine import brandstyle  # noqa: E402
from owlagent_engine import tools  # noqa: E402
from owlagent_engine.pptxgen import (  # noqa: E402
    _hex_rgb,
    _brand_palette,
    markdown_to_pptx,
    FONT,
)

try:  # 渲染真 .pptx 需 python-pptx；缺库则跳过渲染类用例（纯函数照常跑）。
    import pptx  # noqa: F401
    _HAS_PPTX = True
except Exception:  # noqa: BLE001
    _HAS_PPTX = False

try:  # PDF 渲染需 PIL + 系统中文字体；缺则跳过渲染类用例（纯函数/令牌装配照常跑）。
    import PIL  # noqa: F401
    _HAS_PDF = bool(pdfgen._find_font(False))
except Exception:  # noqa: BLE001
    _HAS_PDF = False

# 与出厂种子(apps/backend/seed/brand-style.json)同源的品牌主色/字体，和真实默认对齐。
_BRAND_HEX = "#1E4A92"
_FONT_ZH = "思源黑体"
_FONT_EN = "Montserrat"


def _slide_xml(data: bytes) -> str:
    """从 .pptx 字节里取出所有幻灯片 XML 拼成一段大写串（便于 assertIn 颜色/字体）。"""
    z = zipfile.ZipFile(io.BytesIO(data))
    return "".join(
        z.read(n).decode("utf-8", "ignore")
        for n in z.namelist()
        if re.match(r"ppt/slides/slide\d+\.xml$", n)
    )


class TestHexRgb(unittest.TestCase):
    """brand_hex 解析：'#RRGGBB' / 'RRGGBB' 都认，认不出回 None（绝不让脏值带崩出稿）。"""

    def test_parses_with_and_without_hash(self):
        self.assertEqual(_hex_rgb("#1E4A92"), (30, 74, 146))
        self.assertEqual(_hex_rgb("1e4a92"), (30, 74, 146))   # 不带 #、小写都认
        self.assertEqual(_hex_rgb("#F2B91F"), (242, 185, 31))

    def test_rejects_bad(self):
        self.assertIsNone(_hex_rgb(None))
        self.assertIsNone(_hex_rgb(""))
        self.assertIsNone(_hex_rgb("#fff"))        # 3 位简写不收（出稿要的是规范 6 位）
        self.assertIsNone(_hex_rgb("不是颜色"))
        self.assertIsNone(_hex_rgb("#GGGGGG"))     # 非十六进制


class TestBrandPaletteFromHex(unittest.TestCase):
    """brand_hex → 整套 9 键专属配色：色相保真（确是"你家品牌色"），深浅两套各自齐全。"""

    def _hue(self, hexstr):
        import colorsys
        r, g, b = _hex_rgb(hexstr)
        return colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)[0]

    def test_palette_has_nine_keys_both_modes(self):
        for light in (True, False):
            pal = _brand_palette(_hex_rgb(_BRAND_HEX), light)
            self.assertIsNotNone(pal)
            for k in ("bg", "bg2", "title", "body", "accent", "accent2", "dim", "card", "card_border"):
                self.assertIn(k, pal, f"{k} 缺失（与命名主题/_DARK/_LIGHT 必须同构 9 键）")

    def test_accent_preserves_brand_hue(self):
        # 强调色应保持品牌主色的色相（蓝就是蓝，绝不漂成别的颜色）。
        src_h = self._hue(_BRAND_HEX)
        for light in (True, False):
            acc = _brand_palette(_hex_rgb(_BRAND_HEX), light)["accent"]
            acc_h = self._hue("#" + acc)
            d = abs(acc_h - src_h)
            d = min(d, 1.0 - d)  # 色相环最近距离
            self.assertLess(d, 0.04, f"强调色色相漂移过大({d:.3f})，light={light}")

    def test_none_rgb_returns_none(self):
        self.assertIsNone(_brand_palette(None, True))   # 取不到色 → None → 调用方回默认主题（零回归）


@unittest.skipUnless(_HAS_PPTX, "需要 python-pptx 才能装配真 .pptx")
class TestPptBrandTokens(unittest.TestCase):
    """出稿 PPT：brand_hex 驱动配色、brand_font_* 写进字体声明；不传则逐字节零回归。"""

    def tearDown(self):
        # 复位模块级当前字体（每次 markdown_to_pptx 本会重设，这里再兜一层，绝不漏到别的用例）。
        pptxgen._ACTIVE_FONT = FONT
        pptxgen._ACTIVE_FONT_LATIN = None

    _MD_TABLE = "## 对比\n| 维度 | A | B |\n| --- | --- | --- |\n| 成本 | 低 | 高 |\n"

    def test_brand_hex_drives_accent_color(self):
        # 表头填充用当前主题强调色（既有铁律见 test_render_table_follows_theme_accent）；
        # 传 brand_hex 后该强调色应＝由品牌主色派生的强调色。style="深色" 固定走深色派生，断言确定。
        expect = _brand_palette(_hex_rgb(_BRAND_HEX), False)["accent"].upper()
        data = markdown_to_pptx("对比", self._MD_TABLE, style="深色", with_images=False, brand_hex=_BRAND_HEX)
        sx = _slide_xml(data).upper()
        self.assertIn("<A:TBL>", sx)
        self.assertIn(expect, sx, "表头未用品牌主色派生的强调色——brand_hex 没驱动配色")

    def test_brand_hex_overrides_named_theme(self):
        # §7.3：brand_hex 最权威，压过 style 里点名的命名主题。即便 style 点了「清新绿」，
        # 配色仍应走品牌蓝（绿 2FA567 不该出现，品牌派生强调色应出现）。
        expect = _brand_palette(_hex_rgb(_BRAND_HEX), False)["accent"].upper()
        data = markdown_to_pptx("对比", self._MD_TABLE, style="清新绿 健康 深色", with_images=False, brand_hex=_BRAND_HEX)
        sx = _slide_xml(data).upper()
        self.assertIn(expect, sx, "brand_hex 应压过命名主题")
        self.assertNotIn("2FA567", sx, "命名主题强调色不该出现（被 brand_hex 压过）")

    def test_brand_fonts_written_into_xml(self):
        data = markdown_to_pptx("品牌字体", "## 一节\n- 要点甲\n- 要点乙\n",
                                style="深色", with_images=False,
                                brand_font_zh=_FONT_ZH, brand_font_en=_FONT_EN)
        sx = _slide_xml(data)
        self.assertIn(_FONT_ZH, sx, "中文品牌字体未写进 a:ea/a:cs typeface")
        self.assertIn(_FONT_EN, sx, "西文品牌字体未写进 a:latin typeface")

    def test_zero_regression_when_no_brand(self):
        # 不传任何品牌令牌 → 默认字体 FONT 在、品牌字体不在、品牌派生强调色不在；
        # 且两次同参生成字节级一致（确定性·无品牌泄漏）。
        data = markdown_to_pptx("对比", self._MD_TABLE, style="深色", with_images=False)
        sx = _slide_xml(data)
        self.assertIn(FONT, sx, "默认字体 微软雅黑 Light 应在")
        self.assertNotIn(_FONT_ZH, sx, "没传品牌字体却出现了——发生泄漏")
        brand_acc = _brand_palette(_hex_rgb(_BRAND_HEX), False)["accent"].upper()
        self.assertNotIn(brand_acc, sx.upper(), "没传 brand_hex 却出现品牌派生强调色——发生泄漏")
        # 模块级当前字体调用后回到默认（不污染后续任何出稿）。
        self.assertEqual(pptxgen._ACTIVE_FONT, FONT)
        self.assertIsNone(pptxgen._ACTIVE_FONT_LATIN)

    def test_same_args_deterministic(self):
        a = markdown_to_pptx("对比", self._MD_TABLE, style="深色", with_images=False)
        b = markdown_to_pptx("对比", self._MD_TABLE, style="深色", with_images=False)
        self.assertEqual(_slide_xml(a), _slide_xml(b), "同参两次生成幻灯片 XML 应一致（确定性）")

    def test_brand_hex_changes_output_vs_plain(self):
        plain = _slide_xml(markdown_to_pptx("对比", self._MD_TABLE, style="深色", with_images=False))
        brand = _slide_xml(markdown_to_pptx("对比", self._MD_TABLE, style="深色", with_images=False, brand_hex=_BRAND_HEX))
        self.assertNotEqual(plain, brand, "传 brand_hex 后输出应随品牌配色改变")


def _make_png(w: int = 120, h: int = 40) -> bytes:
    """造一张**真·合法 PNG**（含正确 CRC，不是占位字节）——给页眉 LOGO 关系图/字节保真用例（绝不用假数据测真功能）。"""
    def chunk(typ, data):
        c = typ + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)  # 8-bit、彩色 RGB(2)
    raw = b"".join(b"\x00" + b"\x80\x80\x80" * w for _ in range(h))  # 每行：过滤字节0 + 灰像素
    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


# 故意取**非蓝**品牌色（绿+金），与本档默认蓝(标题1F3864/二级1E4A92/三级C8951A、Excel三蓝1F4E79/2E75B6/D6E4F0)
# 全不撞色——这样配色出现＝品牌确实生效，无歧义。形同 brandstyle.doc_tokens() 的一份令牌。
_GREEN = {
    "font_zh": "思源黑体", "font_en": "Montserrat",
    "title_hex": "0E5A2F", "accent_hex": "1E8E4A", "gold_hex": "C8A21E",
    "logo": None, "footer_line": "云栖科技·让智能触手可及", "watermark": None,
}


def _zip_parts(data: bytes) -> dict:
    z = zipfile.ZipFile(io.BytesIO(data))
    return {n: z.read(n) for n in z.namelist()}


def _assert_all_xml_wellformed(tc: unittest.TestCase, parts: dict):
    """每个 .xml/.rels 部件都能被 ElementTree 解析（任一非良构即整份文档打不开）。"""
    for n, raw in parts.items():
        if n.endswith(".xml") or n.endswith(".rels"):
            try:
                ET.fromstring(raw)
            except ET.ParseError as e:  # noqa: BLE001
                tc.fail(f"{n} 非良构 XML：{e}")


class TestDocBrandWord(unittest.TestCase):
    """出稿 Word：文字色不随品牌变化；品牌字体/装饰/LOGO/页脚/水印保留，不传品牌则零回归。"""

    _MD = ("## 章一\n正文一段。\n\n### 小节\n- 甲\n- 乙\n\n> 引用一句\n\n"
           "| 维度 | A | B |\n| --- | --- | --- |\n| 成本 | 低 | 高 |\n")

    def tearDown(self):
        docgen._reset_doc_brand()  # 复位，绝不漏到别的用例（模块级状态）

    def _parts(self, **brand):
        return _zip_parts(docgen.markdown_to_docx("品牌报告", self._MD, brand=(brand or None)))

    def test_all_parts_wellformed_with_full_brand(self):
        b = dict(_GREEN, logo=_make_png(), watermark={"text": "内部资料", "position": "br", "opacity": 0.15})
        _assert_all_xml_wellformed(self, self._parts(**b))

    def test_brand_fonts_do_not_change_word_text_colors(self):
        green = self._parts(**_GREEN)
        purple = self._parts(**dict(_GREEN, title_hex="5E2B7F", accent_hex="8A4FAD", gold_hex="C42C72"))
        st = green["word/styles.xml"].decode("utf-8")
        for default_color in (docgen.H1_COLOR, docgen.H2_COLOR, docgen.H3_COLOR, docgen.BODY_INK):
            self.assertIn(f'w:val="{default_color}"', st)
        for brand_color in ("0E5A2F", "1E8E4A", "C8A21E"):
            self.assertNotIn(f'w:val="{brand_color}"', st)
        self.assertIn("思源黑体", st)
        self.assertIn("Montserrat", st)

        def text_colors(parts):
            colors = {}
            for name, raw in parts.items():
                if not re.fullmatch(r"word/(?:styles|document|header\d+|footer\d+)\.xml", name):
                    continue
                root = ET.fromstring(raw)
                colors[name] = [
                    (node.get("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}val") or "").upper()
                    for node in root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}color")
                ]
            return colors

        self.assertEqual(text_colors(green), text_colors(purple), "切换品牌配色不得改变任何 Word 文字颜色")
        self.assertIn('w:fill="0E5A2F"', green["word/document.xml"].decode("utf-8"), "品牌表格底纹应保留")
        self.assertIn('w:fill="5E2B7F"', purple["word/document.xml"].decode("utf-8"), "品牌表格底纹应随装饰色更新")

    def test_header_logo_relationship_graph_and_bytes(self):
        png = _make_png()
        parts = self._parts(**dict(_GREEN, logo=png))
        self.assertIn("word/header1.xml", parts)
        self.assertIn("word/media/logo.png", parts)
        self.assertEqual(parts["word/media/logo.png"], png, "LOGO 原图字节须一字不动（不重新编码/不变形，守品牌禁用项）")
        rels = parts["word/_rels/header1.xml.rels"].decode("utf-8")
        self.assertIn('Id="rId1"', rels)
        self.assertIn("media/logo.png", rels)
        doc = parts["word/document.xml"].decode("utf-8")
        header_ref = re.search(r'<w:headerReference w:type="default" r:id="(rId\d+)"/>', doc)
        self.assertIsNotNone(header_ref, '正文必须引用默认页眉')
        header_rid = header_ref.group(1)
        drels = parts["word/_rels/document.xml.rels"].decode("utf-8")
        self.assertRegex(drels, rf'Id="{header_rid}"[^>]*Target="header1.xml"',
                         '正文引用的关系号必须真正指向 header1.xml；关系号本身由 python-docx 分配')
        ct = parts["[Content_Types].xml"].decode("utf-8")
        self.assertIn('Extension="png"', ct)
        self.assertIn('PartName="/word/header1.xml"', ct)
        self.assertIn('r:embed="rId1"', parts["word/header1.xml"].decode("utf-8"))

    def test_footer_brand_line_and_watermark(self):
        parts = self._parts(**dict(_GREEN, watermark={"text": "内部资料", "position": "br", "opacity": 0.15}))
        ft = parts["word/footer1.xml"].decode("utf-8")
        self.assertIn("云栖科技·让智能触手可及", ft)  # 页脚品牌线（取 voice/tone）
        self.assertIn("内部资料", ft)                  # 来源水印浅色文本
        self.assertIn("第 ", ft)                       # 原有页码仍在（品牌叠加不破坏既有页脚）

    def test_zero_regression_when_no_brand(self):
        parts = self._parts()  # 不传品牌
        st = parts["word/styles.xml"].decode("utf-8")
        self.assertIn(docgen.FONT, st)                 # 默认字体在
        self.assertNotIn("思源黑体", st)                # 品牌字体不在（无泄漏）
        self.assertIn('w:val="1F3864"', st)            # 默认一级标题色在
        self.assertNotIn("word/header1.xml", parts)    # 无页眉 LOGO 部件
        self.assertNotIn("云栖科技", parts["word/footer1.xml"].decode("utf-8"))  # 无品牌线


class TestDocBrandExcel(unittest.TestCase):
    """出稿 Excel：品牌色标题条/表头/斑马底 + 品牌字体 + 原生页脚品牌线/来源水印；不传则零回归（既有三蓝原样）。"""

    _MD = ("## 维度对比\n| 维度 | A | B |\n| --- | --- | --- |\n| 成本 | 低 | 高 |\n| 周期 | 短 | 长 |\n")

    def tearDown(self):
        docgen._reset_doc_brand()

    def _parts(self, **brand):
        return _zip_parts(docgen.markdown_to_xlsx("数据表", self._MD, brand=(brand or None)))

    def test_all_parts_wellformed_with_full_brand(self):
        b = dict(_GREEN, watermark={"text": "内部资料", "position": "br", "opacity": 0.15})
        _assert_all_xml_wellformed(self, self._parts(**b))

    def test_brand_colors_and_font_in_styles(self):
        st = self._parts(**_GREEN)["xl/styles.xml"].decode("utf-8")
        self.assertIn("FF0E5A2F", st)   # 标题条＝品牌深色
        self.assertIn("FF1E8E4A", st)   # 表头＝品牌主色
        self.assertIn("思源黑体", st)    # 品牌字体
        self.assertNotIn("FF1F4E79", st)  # 既有默认蓝被品牌色顶替
        self.assertNotIn("FF2E75B6", st)

    def test_native_footer_brand_line_and_watermark(self):
        parts = self._parts(**dict(_GREEN, watermark={"text": "内部资料", "position": "br", "opacity": 0.15}))
        sheet = parts["xl/worksheets/sheet1.xml"].decode("utf-8")
        self.assertIn("<headerFooter>", sheet)
        self.assertIn("云栖科技·让智能触手可及", sheet)  # 页脚品牌线
        self.assertIn("内部资料", sheet)                  # 来源水印

    def test_zero_regression_when_no_brand(self):
        parts = self._parts()
        st = parts["xl/styles.xml"].decode("utf-8")
        self.assertIn("FF1F4E79", st)   # 默认三蓝仍在（逐字节零回归）
        self.assertIn("FF2E75B6", st)
        self.assertIn("FFD6E4F0", st)
        self.assertIn(docgen.FONT, st)
        self.assertNotIn("思源黑体", st)
        self.assertNotIn("<headerFooter>", parts["xl/worksheets/sheet1.xml"].decode("utf-8"))  # 无页脚元素


class TestPdfBrandTokens(unittest.TestCase):
    """出稿 PDF·令牌装配（纯函数，无需 PIL）：hex 解析、水印灰度、装配/复位、只水印不动色、None 复位。"""

    def tearDown(self):
        pdfgen._reset_doc_brand()

    def test_hex_rgb(self):
        self.assertEqual(pdfgen._hex_rgb("#1E8E4A"), (30, 142, 74))
        self.assertEqual(pdfgen._hex_rgb("0e5a2f"), (14, 90, 47))
        self.assertIsNone(pdfgen._hex_rgb(None))
        self.assertIsNone(pdfgen._hex_rgb("#fff"))       # 3 位简写不收
        self.assertIsNone(pdfgen._hex_rgb("zzzzzz"))     # 非十六进制

    def test_wm_gray_is_gray_and_clamped(self):
        g = pdfgen._wm_gray(0.15)
        self.assertEqual(g[0], g[1])
        self.assertEqual(g[1], g[2])                     # 真灰（R=G=B）
        for op in (9, 0, 0.3, "坏值", None):
            v = pdfgen._wm_gray(op)
            self.assertTrue(120 <= v[0] <= 210, f"灰度越界 op={op}")

    def test_apply_sets_and_reset_restores(self):
        pdfgen._apply_doc_brand({
            "title_hex": "0E5A2F", "accent_hex": "1E8E4A",
            "footer_line": "云栖科技", "watermark": {"text": "内部", "position": "br", "opacity": 0.2},
        })
        self.assertEqual(pdfgen._ACTIVE_HEAD, (14, 90, 47))     # 大标题/标题色＝品牌深色
        self.assertEqual(pdfgen._ACTIVE_ACCENT, (30, 142, 74))  # 强调色＝品牌主色
        self.assertEqual(pdfgen._ACTIVE_FOOTER_LINE, "云栖科技")
        self.assertIsNotNone(pdfgen._ACTIVE_WATERMARK)
        pdfgen._reset_doc_brand()
        self.assertEqual(pdfgen._ACTIVE_HEAD, pdfgen.INK)       # 复位＝默认（零回归）
        self.assertEqual(pdfgen._ACTIVE_ACCENT, pdfgen.ACCENT)
        self.assertIsNone(pdfgen._ACTIVE_FOOTER_LINE)
        self.assertIsNone(pdfgen._ACTIVE_WATERMARK)

    def test_none_resets(self):
        pdfgen._apply_doc_brand({"title_hex": "0E5A2F", "accent_hex": "1E8E4A"})
        pdfgen._apply_doc_brand(None)
        self.assertEqual(pdfgen._ACTIVE_ACCENT, pdfgen.ACCENT)  # None → 复位默认

    def test_watermark_only_keeps_default_colors(self):
        pdfgen._apply_doc_brand({"watermark": {"text": "内部", "position": "br", "opacity": 0.2}})
        self.assertEqual(pdfgen._ACTIVE_HEAD, pdfgen.INK)       # 只水印 → 颜色/字体一律不动
        self.assertEqual(pdfgen._ACTIVE_ACCENT, pdfgen.ACCENT)
        self.assertIsNotNone(pdfgen._ACTIVE_WATERMARK)


@unittest.skipUnless(_HAS_PDF, "需要 PIL + 系统中文字体才能渲染 PDF")
class TestPdfBrandRender(unittest.TestCase):
    """出稿 PDF·真渲染：品牌主色**真落进页面像素**（标题细线/小标题）；不传则零回归（默认暖蓝紫在、品牌色不在）。"""

    _MD = "## 章一\n正文一段。\n\n### 小节\n- 甲\n- 乙\n"

    def tearDown(self):
        pdfgen._reset_doc_brand()

    def _page0_pixels(self, brand):
        pdfgen._apply_doc_brand(brand)
        pager = pdfgen._Pager("品牌报告")
        pager.render(pdfgen._parse_blocks(self._MD))
        page = pager.pages[0]
        # 按色计数可以避免为整页的每个像素建立一个元组。超过色数上限时再完整读取。
        colors = page.getcolors(65536)
        px = {color for _, color in colors} if colors is not None else set(page.get_flattened_data())
        pdfgen._reset_doc_brand()
        return px

    def test_brand_accent_lands_in_pixels(self):
        px = self._page0_pixels(_GREEN)
        self.assertIn((30, 142, 74), px, "品牌强调色(1E8E4A)未落进像素——品牌色没驱动 PDF 配色")
        self.assertNotIn((95, 92, 215), px, "默认暖蓝紫仍在——品牌色未顶替")

    def test_zero_regression_default_accent_in_pixels(self):
        px = self._page0_pixels(None)
        self.assertIn((95, 92, 215), px, "默认暖蓝紫应在（零回归）")
        self.assertNotIn((30, 142, 74), px, "没传品牌却出现品牌色——发生泄漏")

    def test_deterministic_change_and_no_leak(self):
        a = pdfgen.markdown_to_pdf("品牌报告", self._MD)
        b = pdfgen.markdown_to_pdf("品牌报告", self._MD)
        self.assertEqual(a, b, "同参两次 PDF 应逐字节一致（确定性）")
        brd = pdfgen.markdown_to_pdf("品牌报告", self._MD,
                                     brand=dict(_GREEN, watermark={"text": "内部资料", "position": "br", "opacity": 0.15}))
        self.assertNotEqual(a, brd, "传品牌后输出应改变")
        c = pdfgen.markdown_to_pdf("品牌报告", self._MD)
        self.assertEqual(a, c, "品牌后再出普通稿应与首份逐字节一致（零泄漏）")

    def test_footer_line_and_watermark_leave_ink(self):
        colors_only = pdfgen.markdown_to_pdf("品牌报告", self._MD,
                                             brand={"title_hex": "0E5A2F", "accent_hex": "1E8E4A"})
        with_fw = pdfgen.markdown_to_pdf("品牌报告", self._MD,
                                         brand={"title_hex": "0E5A2F", "accent_hex": "1E8E4A",
                                                "footer_line": "云栖科技", "watermark": {"text": "内部资料", "position": "br", "opacity": 0.15}})
        self.assertNotEqual(colors_only, with_fw, "页脚品牌线/来源水印应在页面上真落墨")


# 注入用：和出厂种子同源、但取**非蓝**色（绿+金），与各默认蓝全不撞——配色一出现即证品牌经
# make_document 全链真下传到了生成器。形同后端下发、brandstyle.set_brand_style 规范化后的一份配置。
_BRAND_CFG = {
    "enabled": True,
    "colors": {"deep": "#0E5A2F", "brand": "#1E8E4A", "gold": "#C8A21E"},
    "fonts": {"zh": "思源黑体", "en": "Montserrat"},
    "voice": "云栖科技·让智能触手可及",
}


def _doc_bytes(res) -> bytes:
    """从 make_document 回执里取出成品文件字节（单份/分卷首份都认）。"""
    import base64 as _b64
    side = res["side"]
    ev = side["file"] if "file" in side else side["files"][0]
    return _b64.b64decode(ev["b64"])


class TestMakeDocumentBrandWiring(unittest.TestCase):
    """门禁（§7.3 落点单一·端到端）：tool_make_document 在出稿入口一处取 brandstyle.doc_tokens()，
    下传 Word/Excel/PPT/PDF 各生成器，并附「注入即声明」那一行；品牌关 + 水印关 → 全链零回归。

    这是把「中枢装配（test_brandstyle）」与「生成器消费（本档前面几类）」**接起来**的那一段：
    证 make_document 真的进了 doc_output() 区间、真取了令牌、真把令牌喂给了对应生成器、真复了位。
    """

    _MD = "# 季度品牌报告\n\n## 概览\n正文一段。\n\n### 要点\n- 甲\n- 乙\n"

    def setUp(self):
        brandstyle.set_brand_style(None)
        tools.set_user_format_hint(None)  # 防别的用例残留的「用户明确格式」强制纠正掉本用例的 format

    def tearDown(self):
        brandstyle.set_brand_style(None)
        tools.set_user_format_hint(None)

    # —— Word：品牌字体与装饰色保留，文字颜色独立 + 附声明；不开则零回归 ——
    def test_docx_branded_and_declared_and_context_reset(self):
        brandstyle.set_brand_style(_BRAND_CFG)
        res = tools.tool_make_document({"format": "docx", "title": "季度品牌报告", "content": self._MD})
        self.assertIsInstance(res, dict, res)
        styles = _zip_parts(_doc_bytes(res))["word/styles.xml"].decode("utf-8")
        self.assertIn('w:val="1F3864"', styles, "Word 标题文字应保持默认色")
        self.assertNotIn('w:val="0E5A2F"', styles, "品牌配色不得染 Word 标题文字")
        self.assertIn('w:color="0E5A2F"', styles, "品牌装饰分隔线应保留")
        self.assertIn("思源黑体", styles, "品牌字体未落进 Word")
        self.assertIn("已自动套用品牌风格", res["text"], "缺「注入即声明」那一行")
        # 落点单一：出稿区间用完即复位，绝不漏到后续别的文档调用。
        self.assertFalse(brandstyle.doc_active(), "make_document 退出后 doc_output 区间未复位")
        self.assertIsNone(brandstyle.doc_tokens(), "区间外仍能拿到令牌——落点泄漏")

    def test_docx_zero_regression_when_brand_off(self):
        # 没注入品牌 → 默认蓝标题色在、品牌绿不在、字体仍默认、回执无声明（逐字节零回归路径）。
        res = tools.tool_make_document({"format": "docx", "title": "普通文档", "content": self._MD})
        styles = _zip_parts(_doc_bytes(res))["word/styles.xml"].decode("utf-8")
        self.assertIn("1F3864", styles, "默认标题色应在（零回归）")
        self.assertNotIn("0E5A2F", styles, "没开品牌却出现品牌色——泄漏")
        self.assertNotIn("思源黑体", styles, "没开品牌却换了字体——泄漏")
        self.assertNotIn("已自动套用品牌风格", res["text"], "没套品牌却附了声明")

    # —— Excel：真套品牌色/字体 + 附声明；不开则零回归 ——
    def test_xlsx_branded_and_declared(self):
        brandstyle.set_brand_style(_BRAND_CFG)
        res = tools.tool_make_document({"format": "xlsx", "title": "数据表", "content": "| 维度 | A |\n| --- | --- |\n| 成本 | 低 |\n"})
        styles = _zip_parts(_doc_bytes(res))["xl/styles.xml"].decode("utf-8")
        self.assertIn("FF0E5A2F", styles, "品牌标题条色未落进 Excel")
        self.assertIn("FF1E8E4A", styles, "品牌表头色未落进 Excel")
        self.assertIn("思源黑体", styles, "品牌字体未落进 Excel")
        self.assertIn("已自动套用品牌风格", res["text"])

    def test_xlsx_zero_regression_when_brand_off(self):
        res = tools.tool_make_document({"format": "xlsx", "title": "数据表", "content": "| 维度 | A |\n| --- | --- |\n| 成本 | 低 |\n"})
        styles = _zip_parts(_doc_bytes(res))["xl/styles.xml"].decode("utf-8")
        self.assertIn("FF1F4E79", styles, "Excel 默认蓝标题条应在（零回归）")
        self.assertNotIn("FF0E5A2F", styles, "没开品牌却出现品牌色——泄漏")
        self.assertNotIn("已自动套用品牌风格", res["text"])

    # —— 仅来源水印（品牌主题关）：也要附声明、且颜色字体一律不动（§7.5 独立子开关、零回归） ——
    def test_watermark_only_declares_and_keeps_default_colors(self):
        brandstyle.set_brand_style({
            "enabled": False,
            "sourceWatermark": {"enabled": True, "text": "内部资料", "position": "br", "opacity": 0.15},
        })
        res = tools.tool_make_document({"format": "docx", "title": "带水印", "content": self._MD})
        styles = _zip_parts(_doc_bytes(res))["word/styles.xml"].decode("utf-8")
        self.assertIn("1F3864", styles, "仅水印时颜色应保持默认（不动品牌色）")
        self.assertNotIn("0E5A2F", styles)
        self.assertIn("已自动套用品牌风格", res["text"], "开了水印也应附声明（让用户知道可关）")

    # —— PDF：品牌驱动配色，开/不开输出有别；附声明 ——
    @unittest.skipUnless(_HAS_PDF, "需 PIL + 系统中文字体")
    def test_pdf_branded_differs_and_declared(self):
        plain = tools.tool_make_document({"format": "pdf", "title": "季度品牌报告", "content": self._MD})
        self.assertNotIn("已自动套用品牌风格", plain["text"])
        brandstyle.set_brand_style(_BRAND_CFG)
        brand = tools.tool_make_document({"format": "pdf", "title": "季度品牌报告", "content": self._MD})
        self.assertNotEqual(_doc_bytes(plain), _doc_bytes(brand), "品牌色未驱动 PDF——令牌没下传到 markdown_to_pdf")
        self.assertIn("已自动套用品牌风格", brand["text"])

    # —— PPT：品牌主色/字体令牌经入口下传，开/不开输出有别；附声明 ——
    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx")
    def test_pptx_brand_passed_through_and_declared(self):
        args = {"format": "pptx", "title": "品牌演示", "content": "# 品牌演示\n\n## 章一\n- 甲\n- 乙\n", "with_images": False}
        plain = tools.tool_make_document(dict(args))
        self.assertNotIn("已自动套用品牌风格", plain["text"])
        brandstyle.set_brand_style(_BRAND_CFG)
        brand = tools.tool_make_document(dict(args))
        self.assertNotEqual(_doc_bytes(plain), _doc_bytes(brand), "品牌主色/字体未经入口下传到 markdown_to_pptx")
        self.assertIn("已自动套用品牌风格", brand["text"])

    # —— PPT 自动用品牌标准 LOGO 上封面（与 Word 自动放页眉 LOGO 一致）：cli 推进通道+置位后，无需模型 logo=true ——
    @unittest.skipUnless(_HAS_PPTX, "需 python-pptx")
    def test_pptx_auto_uses_brand_logo_on_cover(self):
        import base64 as _b64
        from owlagent_engine import ppt_assets
        png = _make_png(200, 80)
        brandstyle.set_brand_style(dict(_BRAND_CFG, logoB64=_b64.b64encode(png).decode("ascii")))
        # 复刻 cli 接线：品牌启用、用户本条没自传 LOGO、有标准 LOGO → 推进既有 LOGO 通道并置位 logo_is_brand。
        ppt_assets.set_logo(brandstyle.logo_bytes())
        brandstyle.mark_logo_pushed(True)
        try:
            res = tools.tool_make_document({"format": "pptx", "title": "品牌演示",
                                            "content": "# 品牌演示\n\n## 章一\n- 甲\n- 乙\n",
                                            "with_images": False, "logo": False})  # 模型没要 LOGO
            media = [n for n in _zip_parts(_doc_bytes(res)) if n.startswith("ppt/media/")]
            self.assertTrue(media, "品牌标准 LOGO 未自动放上 PPT 封面——auto-use 没生效")
        finally:
            ppt_assets.set_logo(None)  # 复位 ppt_assets 全局，绝不漏给别的用例

    # —— 落点单一（再钉一遍）：注入了品牌、但**不经 make_document**直接调生成器 → 拿不到令牌、绝不染 ——
    def test_single_injection_point_other_paths_stay_clean(self):
        brandstyle.set_brand_style(_BRAND_CFG)
        self.assertIsNone(brandstyle.doc_tokens(), "出稿区间外 doc_tokens 必须为 None")
        # 直接调 markdown_to_docx（模拟聊天存档等别的路径）——不传 brand → 默认色，绝不被品牌误染。
        styles = _zip_parts(docgen.markdown_to_docx("存档", "# 存档\n正文。"))["word/styles.xml"].decode("utf-8")
        self.assertIn("1F3864", styles, "非出稿入口被品牌误染——落点不单一")
        self.assertNotIn("0E5A2F", styles)


if __name__ == "__main__":
    unittest.main()
