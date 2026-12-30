# -*- coding: utf-8 -*-
"""门禁：扫描件 / 图纸 PDF 的「OCR→翻译→醒目色叠加」——pdfocr.overlay_translate_scanned_pdf 的铁律。

用户 2026-06-20 两条明确要求，这里用**真** reportlab 造的 PDF + 假 OCR/假翻译回调（全程离线、绝不连模型）钉死：
  ① 接 OCR、把图纸里的文字识别出来再翻 —— 扫描件没有可替换文字层，只能识别后把译文**叠加**上去；
  ② 译文颜色要和原始文件有区分（绝不糊在一起）—— 叠加的译文必用醒目色（默认红、可配蓝），**绝不是黑色**；
并守住一贯铁律：
  · 原图整页像素保留（叠加后图片仍在、页数不变）；
  · 编号 / 尺寸数字原样保留（翻译回调对不上 / 失败 → 退原文，绝不编造）；
  · OCR 认不出（空）/ 抛错 → 那页只留原图、原样返回、如实计 no_ocr（绝不假装翻好、绝不糊字）；
  · 只处理「扫描页」，正常带文字层的页不糊标注；
  · 多页：各页译文各就各位、绝不串页；没中文字体 → 抛错由上层友好告知。

（2026-07-21 全量迁栈：产物扫描页是**位图页**（文字在像素里），文本级验证走 drawn_log 观测口
（每条标注的原文/落版文字/像素框），真画上没画走 pdfium 渲染像素断言。）
谁日后把叠加色改回黑色 / 让识别不出的页也硬糊字 / 把数字改写，这里当场红灯。
"""
import io
import unittest
from unittest import mock

from owlagent_engine import pdfocr


def _png_bytes(color=(200, 60, 60)):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (80, 60), color).save(buf, "PNG")
    return buf.getvalue()


def _scanned_like_pdf(thin_texts=("A1",), pages=1, page_size=(595, 842)):
    """仿扫描图纸：每页一张几乎铺满整页的扫描图 + 极少量薄文字层（零星杂散 span）。"""
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    w, h = page_size
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=page_size)
    for _ in range(pages):
        c.drawImage(ImageReader(io.BytesIO(_png_bytes())), 2, 2, w - 4, h - 4)
        c.setFont("Helvetica", 12)
        y = h - 140
        for t in thin_texts:
            c.drawString(72, y, t)
            y -= 30
        c.showPage()
    c.save()
    return buf.getvalue()


def _render(pdf_bytes, page_index=0, scale=1.0):
    """pdfium 渲染一页成 PIL 图（像素级断言用）。"""
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf_bytes)
    try:
        return doc[page_index].render(scale=scale).to_pil().convert("RGB")
    finally:
        doc.close()


def _px_count(img, pred, step=2):
    """按步长抽样数满足 pred 的像素个数。"""
    px = img.load()
    w, h = img.size
    n = 0
    for y in range(0, h, step):
        for x in range(0, w, step):
            if pred(px[x, y]):
                n += 1
    return n


def _is_reddish(p):
    return p[0] > 120 and p[0] > p[1] + 40 and p[0] > p[2] + 40


def _is_bluish(p):
    return p[2] > 120 and p[2] > p[0] + 30 and p[2] > p[1] + 20


def _is_orig_red(p):
    return p[0] > 170 and 30 < p[1] < 100 and 30 < p[2] < 100  # 固件原图红 (200,60,60)


def _image_count(pdf_bytes, page_index=0):
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LTImage

    def count(obj):
        try:
            it = iter(obj)
        except TypeError:
            return 0
        n = 0
        for ch in it:
            if isinstance(ch, LTImage):
                n += 1
            else:
                n += count(ch)
        return n

    for i, pg in enumerate(extract_pages(io.BytesIO(pdf_bytes))):
        if i == page_index:
            return count(pg)
    return 0


def _page_text(pdf_bytes, page_index=0):
    from pdfminer.high_level import extract_text

    return extract_text(io.BytesIO(pdf_bytes), page_numbers=[page_index]).replace("\xa0", " ")


def _embedded_font_bytes(pdf_bytes):
    """全文档去重后的嵌入字体程序总字节数（位图页不嵌字体→应为 0；普通页按 reportlab 子集）。"""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(pdf_bytes))
    seen, total = set(), 0

    def walk_font(font_obj):
        nonlocal total
        try:
            obj = font_obj.get_object()
        except Exception:  # noqa: BLE001
            return
        if id(obj) in seen:
            return
        seen.add(id(obj))
        for sub in obj.get("/DescendantFonts", []) or []:
            walk_font(sub)
        try:
            desc = obj.get("/FontDescriptor")
            if desc:
                desc = desc.get_object()
                for fk in ("/FontFile", "/FontFile2", "/FontFile3"):
                    ff = desc.get(fk)
                    if ff is not None:
                        total += len(ff.get_object().get_data())
        except Exception:  # noqa: BLE001
            pass

    for page in reader.pages:
        try:
            fonts = (page.get("/Resources") or {}).get("/Font") or {}
            for f in fonts.values():
                walk_font(f)
        except Exception:  # noqa: BLE001
            pass
    return total


def _ov_min(a, b):
    """两个 bbox 的重叠面积 ÷ 较小框面积（0..1）：判两条标注叠得有多狠。"""
    ix = min(a[2], b[2]) - max(a[0], b[0])
    iy = min(a[3], b[3]) - max(a[1], b[1])
    if ix <= 0 or iy <= 0:
        return 0.0
    inter = ix * iy
    sa = max(1e-6, (a[2] - a[0]) * (a[3] - a[1]))
    sb = max(1e-6, (b[2] - b[0]) * (b[3] - b[1]))
    return inter / min(sa, sb)


def _engine_px(page_w_pt=595, page_h_pt=842, dpi=200):
    """引擎内部渲染像素尺寸（OCR 框/标注框都在这个坐标系里）。"""
    zoom = max(1.0, float(dpi) / 72.0)
    return (page_w_pt * zoom, page_h_pt * zoom)


def _ocr_const(items):
    """固定 OCR：items=[(text, (rx0,ry0,rx1,ry1))]，相对框 0..1，按实际像素换算回去。"""

    def _fn(png, pw, ph, iw, ih):
        return [
            {"text": t, "bbox": (rx0 * iw, ry0 * ih, rx1 * iw, ry1 * ih)}
            for t, (rx0, ry0, rx1, ry1) in items
        ]

    return _fn


def _ocr_paged(texts_per_page):
    """按调用次序逐页返回不同文字（验多页不串页）；None/空 → 这页识别不出。"""
    box = {"i": 0}

    def _fn(png, pw, ph, iw, ih):
        i = box["i"]
        box["i"] += 1
        t = texts_per_page[i] if i < len(texts_per_page) else None
        if not t:
            return []
        return [{"text": t, "bbox": (0.1 * iw, 0.1 * ih, 0.6 * iw, 0.2 * ih)}]

    return _fn


_ZH = {
    "Size 125 mm": "尺寸 125 毫米",
    "GOST 12345-89": "国标 12345-89",
    "Steel plate": "钢板",
    "PageOne": "第一页",
    "PageTwo": "第二页",
}


def _stub_translate(group):
    return [_ZH.get(x.strip(), x) for x in group]


class TestOverlayTranslateScannedPdf(unittest.TestCase):
    def test_overlay_distinct_color_keeps_image_and_pages(self):
        """核心：扫描页识别出文字→译文以**醒目色**叠加上去；原图仍在、页数不变。"""
        raw = _scanned_like_pdf()
        self.assertEqual(_image_count(raw), 1)
        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_const([("Size 125 mm", (0.1, 0.1, 0.6, 0.16))]), _stub_translate, drawn_log=log
        )
        texts = [t for _p, _s, t, _b in log]
        self.assertIn("尺寸 125 毫米", texts)      # 译文叠加进来了（观测口）
        img = _render(out)
        self.assertGreater(_px_count(img, _is_reddish), 100)   # 醒目红真画到了图上
        self.assertGreater(_px_count(img, _is_orig_red), 1000)  # 原图红还在（原图保留）
        self.assertEqual(_image_count(out), 1)  # 原图保留（位图页）
        self.assertEqual(stats["pages"], 1)
        self.assertEqual(stats["scanned_pages"], 1)
        self.assertEqual(stats["overlaid_pages"], 1)
        self.assertEqual(stats["translated"], 1)
        self.assertTrue(stats["is_scanned"])

    def test_overlay_color_is_not_black(self):
        """要求②：叠加的译文颜色必与黑色原图有区分——绝不是黑色（否则糊在一起看不清）。"""
        raw = _scanned_like_pdf()
        log = []
        out, _ = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_const([("Steel plate", (0.1, 0.1, 0.5, 0.16))]), _stub_translate, drawn_log=log
        )
        self.assertEqual([t for _p, _s, t, _b in log], ["钢板"])
        # 渲染后标注框内的文字像素是醒目红、绝不是黑：取框内最暗的若干像素，红通道必须显著高于绿蓝
        img = _render(out)
        x0, y0, x1, y1 = (int(v) for v in log[0][3])
        dark = []
        px = img.load()
        for y in range(y0, min(y1, img.size[1])):
            for x in range(x0, min(x1, img.size[0])):
                p = px[x, y]
                if sum(p) < 500:      # 文字笔画像素（底是浅黄、笔画是彩色）
                    dark.append(p)
        self.assertTrue(dark, "标注框里没找到文字像素（没画上去？）")
        self.assertTrue(all(p[0] > p[1] + 40 and p[0] > p[2] + 40 for p in dark[:200]),
                        "文字像素不是醒目红——颜色糊成黑/深色了")

    def test_overlay_color_configurable_blue(self):
        """醒目色可配：传蓝色 → 叠加层就是蓝的（不是红、不是黑）。"""
        raw = _scanned_like_pdf()
        log = []
        out, _ = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_const([("Steel plate", (0.1, 0.1, 0.5, 0.16))]), _stub_translate,
            text_color=(0.1, 0.1, 0.86), drawn_log=log,
        )
        self.assertEqual([t for _p, _s, t, _b in log], ["钢板"])
        img = _render(out)
        self.assertGreater(_px_count(img, _is_bluish, step=1), 100)    # 蓝色层真画上了
        # 对照实验：同一份固件、默认红色再跑一遍——标注框位置相同，蓝版框里蓝像素一大片、红版框里≈0
        log2 = []
        out2, _ = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_const([("Steel plate", (0.1, 0.1, 0.5, 0.16))]), _stub_translate, drawn_log=log2
        )
        img2 = _render(out2)
        x0, y0, x1, y1 = (int(v / (200 / 72.0)) for v in log[0][3])
        blue_in_blue = sum(
            1 for y in range(max(0, y0 - 2), min(y1 + 2, img.size[1]))
            for x in range(max(0, x0 - 2), min(x1 + 2, img.size[0]))
            if _is_bluish(img.load()[x, y])
        )
        blue_in_red = sum(
            1 for y in range(max(0, y0 - 2), min(y1 + 2, img2.size[1]))
            for x in range(max(0, x0 - 2), min(x1 + 2, img2.size[0]))
            if _is_bluish(img2.load()[x, y])
        )
        self.assertGreater(blue_in_blue, 80, "蓝版标注框里蓝色译文像素太少")
        self.assertLess(blue_in_red, 10, "默认红版的框里不该有蓝色——颜色配置串了")

    def test_numbers_codes_preserved_verbatim(self):
        """绝不编造：图纸编号/尺寸数字原样保留（翻译回调保号→叠加层里数字一字不差）。"""
        raw = _scanned_like_pdf()
        log = []
        out, _ = pdfocr.overlay_translate_scanned_pdf(
            raw,
            _ocr_const([
                ("GOST 12345-89", (0.1, 0.10, 0.6, 0.15)),
                ("Size 125 mm", (0.1, 0.20, 0.6, 0.25)),
            ]),
            _stub_translate, drawn_log=log,
        )
        joined = " ".join(t for _p, _s, t, _b in log)
        self.assertIn("12345-89", joined)   # 标准号原样
        self.assertIn("125", joined)        # 尺寸数字原样

    def test_label_maps_to_correct_page_quadrant(self):
        """映射红线：OCR 框在位图的哪个位置，译文就必贴到页面**对应**的位置——放「左上」「右下」
        两个相距很远的框，叠加后『左上那条译文』必落在左上象限、『右下那条』必落在右下象限。
        这条钉死：① 渲染/OCR/落版全在像素空间同一坐标系（绝无 px↔pt 换算错向）；② 多框各自的译文
        绝不串到别的框的位置上（zip 对齐不错位）。谁日后让译文贴错地方，唯独这条当场红灯。"""
        raw = _scanned_like_pdf()

        def _tr(group):  # 两个不同的短译文（便于各自精确定位）
            m = {"Alpha": "甲标", "Beta": "乙标"}
            return [m.get(x.strip(), x) for x in group]

        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw,
            _ocr_const([
                ("Alpha", (0.05, 0.05, 0.42, 0.11)),   # 位图：左上角
                ("Beta", (0.58, 0.82, 0.95, 0.88)),    # 位图：右下角
            ]),
            _tr, drawn_log=log,
        )
        self.assertEqual(stats["overlaid_pages"], 1)
        iw, ih = _engine_px()   # 标注框在引擎渲染像素坐标系（200dpi），不是页 pt
        boxes = {t: b for _p, _s, t, b in log}
        self.assertIn("甲标", boxes)
        self.assertIn("乙标", boxes)
        cx, cy = (boxes["甲标"][0] + boxes["甲标"][2]) / 2, (boxes["甲标"][1] + boxes["甲标"][3]) / 2
        self.assertLess(cx, iw / 2, "左上框的译文跑到了右半边——x 映射方向错了")
        self.assertLess(cy, ih / 2, "左上框的译文跑到了下半边——y 映射方向错了")
        cx, cy = (boxes["乙标"][0] + boxes["乙标"][2]) / 2, (boxes["乙标"][1] + boxes["乙标"][3]) / 2
        self.assertGreater(cx, iw / 2, "右下框的译文跑到了左半边——x 映射方向错了")
        self.assertGreater(cy, ih / 2, "右下框的译文跑到了上半边——y 映射方向错了")
        # 像素级旁证：渲染产物后，左上半图的红像素远多于右下（甲标在左上），右下半图也有红（乙标在右下）
        img = _render(out)
        rw, rh = img.size
        tl = _px_count(img.crop((0, 0, rw // 2, rh // 2)), _is_reddish)
        br = _px_count(img.crop((rw // 2, rh // 2, rw, rh)), _is_reddish)
        self.assertGreater(tl, 50)
        self.assertGreater(br, 30)

    def test_translate_failure_overlays_original_not_fabricate(self):
        """翻译整批失败：叠加层退回**原文**（绝不编造、绝不留空），kept_original 如实计、仍是醒目色标注。"""
        raw = _scanned_like_pdf()

        def boom(group):
            raise RuntimeError("model down")

        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_const([("Size 125 mm", (0.1, 0.1, 0.6, 0.16))]), boom, drawn_log=log
        )
        self.assertEqual([t for _p, _s, t, _b in log], ["Size 125 mm"])  # 译不出→原文如实叠上（不编造）
        self.assertGreater(_px_count(_render(out), _is_reddish), 100)    # 仍是醒目色标注
        self.assertEqual(stats["translated"], 0)
        self.assertEqual(stats["kept_original"], 1)
        self.assertEqual(stats["overlaid_pages"], 1)

    def test_ocr_empty_keeps_page_untouched(self):
        """OCR 认不出（返回空）：那页只留原图、原 PDF 字节原样返回、翻译压根不被调（绝不假装翻好、绝不糊字）。"""
        raw = _scanned_like_pdf()
        called = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, lambda *a: [], lambda g: called.append(g) or g
        )
        self.assertEqual(out, raw)                     # 字节原样返回
        self.assertEqual(stats["overlaid_pages"], 0)
        self.assertEqual(stats["no_ocr_pages"], 1)
        self.assertEqual(stats["scanned_pages"], 1)
        self.assertTrue(stats["is_scanned"])
        self.assertEqual(called, [])                   # 没识别到→不调翻译
        self.assertEqual(_px_count(_render(out), _is_reddish), _px_count(_render(raw), _is_reddish))  # 没多糊红字

    def test_ocr_raises_keeps_page_untouched(self):
        """OCR 回调抛错：保留原图、原样返回、如实计 no_ocr（绝不崩、绝不糊字）。"""
        raw = _scanned_like_pdf()

        def ocr_boom(*a):
            raise RuntimeError("ocr crashed")

        out, stats = pdfocr.overlay_translate_scanned_pdf(raw, ocr_boom, _stub_translate)
        self.assertEqual(out, raw)
        self.assertEqual(stats["overlaid_pages"], 0)
        self.assertEqual(stats["no_ocr_pages"], 1)

    def test_only_scanned_pages_get_overlay(self):
        """只处理扫描页：正常带文字层的页绝不被糊标注（原文字层不动、位图页只落在扫描页）。"""
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas as rl_canvas

        buf = io.BytesIO()
        c = rl_canvas.Canvas(buf, pagesize=(595, 842))
        c.drawImage(ImageReader(io.BytesIO(_png_bytes())), 2, 2, 591, 838)   # 第 1 页：扫描页
        c.setFont("Helvetica", 12)
        c.drawString(72, 700, "A1")
        c.showPage()
        c.setFont("Helvetica", 14)                                           # 第 2 页：正常文字页
        c.drawString(72, 700, "Steel plate")
        c.showPage()
        c.save()
        raw = buf.getvalue()

        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_const([("Size 125 mm", (0.1, 0.1, 0.6, 0.16))]), _stub_translate
        )
        self.assertEqual(stats["scanned_pages"], 1)
        self.assertEqual(stats["overlaid_pages"], 1)
        self.assertGreater(_px_count(_render(out, 0), _is_reddish), 100)  # 扫描页叠加了醒目译文
        self.assertIn("Steel plate", _page_text(out, 1))                  # 正常页原文字层不动
        self.assertEqual(_image_count(out, 1), 0)                          # 正常页没被换成位图页

    def test_multipage_overlays_do_not_cross(self):
        """多页扫描：各页译文各就各位、绝不串页。"""
        raw = _scanned_like_pdf(pages=2)
        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_paged(["PageOne", "PageTwo"]), _stub_translate, drawn_log=log
        )
        self.assertEqual(stats["scanned_pages"], 2)
        self.assertEqual(stats["overlaid_pages"], 2)
        p0 = [t for p, _s, t, _b in log if p == 0]
        p1 = [t for p, _s, t, _b in log if p == 1]
        self.assertEqual(p0, ["第一页"])
        self.assertEqual(p1, ["第二页"])

    def test_no_scanned_page_returns_unchanged(self):
        """整份没有扫描页（普通文字 PDF）：不归本模块处理、原样返回、is_scanned=False。"""
        from reportlab.pdfgen import canvas as rl_canvas

        buf = io.BytesIO()
        c = rl_canvas.Canvas(buf, pagesize=(595, 842))
        c.setFont("Helvetica", 14)
        c.drawString(72, 700, "Steel plate")
        c.showPage()
        c.save()
        raw = buf.getvalue()
        called = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, lambda *a: called.append(1) or [], _stub_translate
        )
        self.assertEqual(out, raw)
        self.assertFalse(stats["is_scanned"])
        self.assertEqual(stats["scanned_pages"], 0)
        self.assertEqual(called, [])  # 没扫描页→OCR 压根不被调

    def test_no_cjk_font_raises(self):
        """找不到中文字体 → 抛错（由上层友好告知，绝不写一堆方框冒充译文）。"""
        raw = _scanned_like_pdf()
        with mock.patch("owlagent_engine.pdfocr.find_cjk_any", return_value=None):
            with self.assertRaises(RuntimeError):
                pdfocr.overlay_translate_scanned_pdf(
                    raw, _ocr_const([("Steel plate", (0.1, 0.1, 0.5, 0.16))]),
                    _stub_translate, font_path=None,
                )

    def test_empty_bytes_raises(self):
        with self.assertRaises(ValueError):
            pdfocr.overlay_translate_scanned_pdf(b"", _ocr_const([]), _stub_translate)

    def test_raster_output_no_font_bloat(self):
        """瘦身铁律（迁栈后天然成立）：标注是画在位图上的——产物**不嵌任何 CJK 字体**，
        整套字体十几 MB 不可能被塞进 PDF（旧 fitz 版靠 subset_fonts 防胀，迁栈后从根上不存在这个问题）。
        同时页数不变、图片仍在。"""
        raw = _scanned_like_pdf(pages=2)
        out, stats = pdfocr.overlay_translate_scanned_pdf(
            raw, _ocr_paged(["PageOne", "PageTwo"]), _stub_translate
        )
        self.assertEqual(stats["overlaid_pages"], 2)
        fb = _embedded_font_bytes(out)
        self.assertLess(fb, 100_000, "扫描页位图化后不该嵌 CJK 字体（%d 字节）" % fb)
        self.assertEqual(stats["pages"], 2)
        self.assertEqual(_image_count(out, 0), 1)
        self.assertEqual(_image_count(out, 1), 1)


class TestDenseLabelLayout(unittest.TestCase):
    """门禁：密集图纸译文标注**绝不叠在一起看不清**（用户 2026-06-20 真机反馈：翻译有些乱、
    有的叠加在一起看不清）。靠两条：① 同处重复框选先去重；② 标注落点互相让开（就近往下/右挪）。
    谁日后把防叠去掉、让标注又糊成一团，这里当场红灯。"""

    def test_resolve_position_empty_returns_anchor(self):
        """没有任何已画标注 → 就放在原文框左上角（不无谓乱挪）。"""
        self.assertEqual(pdfocr._resolve_position(10, 20, 50, 14, (0, 0, 600, 800), []), (10, 20))

    def test_resolve_position_avoids_overlap(self):
        """落点会压住已画标注 → 让到它下面去（叠加面积≈0、且确实往下挪了）。"""
        placed = [(10, 20, 60, 40)]
        x, y = pdfocr._resolve_position(10, 20, 50, 16, (0, 0, 600, 800), placed)
        self.assertLessEqual(pdfocr._rect_overlap_area((x, y, x + 50, y + 16), placed[0]), 0.5)
        self.assertGreaterEqual(y, 40)

    def test_resolve_position_stays_in_bounds(self):
        """极端：整页几乎被占满，仍把落点夹在页内（绝不画到页外、绝不丢标注）。"""
        x, y = pdfocr._resolve_position(10, 10, 50, 16, (0, 0, 600, 800), [(0, 0, 600, 790)])
        self.assertGreaterEqual(x, 0)
        self.assertGreaterEqual(y, 0)
        self.assertLessEqual(x + 50, 600)
        self.assertLessEqual(y + 16, 800)

    def test_dedup_drops_same_text_overlapping(self):
        """同一段文字 + 框高度重叠 = 重复框选 → 只留一条；文字不同的绝不丢（不漏字）。"""
        items = [("Sergiy", (10, 10, 60, 30)), ("Sergiy", (11, 11, 61, 31)),
                 ("Other", (10, 10, 60, 30))]
        texts = [t for t, _ in pdfocr._dedup_items(items)]
        self.assertEqual(texts.count("Sergiy"), 1)
        self.assertIn("Other", texts)

    def test_dedup_keeps_same_text_far_apart(self):
        """同一段文字但在两处（不重叠）→ 两条都留（各是一处真标注、绝不误删）。"""
        items = [("R5", (10, 10, 30, 20)), ("R5", (400, 500, 420, 510))]
        self.assertEqual(len(pdfocr._dedup_items(items)), 2)

    def _boxes_of(self, out_log):
        """drawn_log → 最终落版标注框列表（像素）。"""
        return [tuple(b) for _p, _s, _t, b in out_log]

    def test_dense_cluster_labels_do_not_pile_up(self):
        """一簇挨在一起的识别框（签名块那种）→ 叠加后每条译文各占一块、互不严重遮挡。
        没有防叠时这些标注会糊成一团（重叠≈1.0）；有防叠后两两重叠都很小。"""
        raw = _scanned_like_pdf()
        cluster = [
            ("Razrab", (0.05, 0.05, 0.16, 0.07)),
            ("Sergiy", (0.05, 0.07, 0.18, 0.09)),
            ("Proveril", (0.05, 0.09, 0.17, 0.11)),
            ("Ozerzh", (0.05, 0.11, 0.18, 0.13)),
            ("Nkontr", (0.05, 0.13, 0.17, 0.15)),
            ("Vitaliy", (0.05, 0.15, 0.19, 0.17)),
        ]
        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(raw, _ocr_const(cluster), _stub_translate, drawn_log=log)
        self.assertEqual(stats["overlaid_pages"], 1)
        boxes = self._boxes_of(log)
        self.assertEqual(len(boxes), 6)   # 六条都画上了（一条不丢）
        worst = 0.0
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                worst = max(worst, _ov_min(boxes[i], boxes[j]))
        self.assertLess(worst, 0.35, "有译文标注严重叠在一起（重叠 %.2f）——防叠没生效" % worst)

    def test_very_dense_60_labels_all_placed_no_pileup(self):
        """压力（贴用户真机最糊的密集图纸）：60 条互相严重重叠的识别框全挤在一小块——叠加后
        **每一条都画上了、都在页内、两两都不严重遮挡**。专防日后把防叠的迭代上限/换列兜底改弱，
        密度一上来又悄悄糊成一团。确定布局（不靠随机），60 条源框步进很小、本会严重重叠。"""
        raw = _scanned_like_pdf()
        items = []
        for i in range(60):                      # 步进 0.005/0.01 但框宽 0.10/高 0.02 → 源框严重相叠
            x = 0.05 + (i % 10) * 0.005
            y = 0.05 + (i // 10) * 0.01
            items.append(("D%02d" % i, (x, y, x + 0.10, y + 0.02)))
        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(raw, _ocr_const(items), _stub_translate, drawn_log=log)
        self.assertEqual(stats["overlaid_pages"], 1)
        self.assertEqual(stats["ocr_regions"], 60)          # 60 条一条不丢（文字各不同、不会被去重）
        boxes = self._boxes_of(log)
        self.assertEqual(len(boxes), 60)
        iw, ih = _engine_px()   # 标注框在引擎渲染像素坐标系
        for b in boxes:                                     # 全在页内（绝不画到页外丢标注）
            self.assertTrue(-1 <= b[0] and b[2] <= iw + 1 and -1 <= b[1] and b[3] <= ih + 1)
        worst = 0.0
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                worst = max(worst, _ov_min(boxes[i], boxes[j]))
        self.assertLess(worst, 0.35, "60 条密集标注里有严重叠在一起的（重叠 %.2f）" % worst)

    def test_mixed_height_cluster_tall_and_short_do_not_pile_up(self):
        """贴用户真机标题栏 / 注释块：同一簇里译文**长短不一**——长俄文注释在窄框里译成中文会
        换行成「高块」，紧挨着短编号的「矮块」。高块吃掉更多纵向空间、逼防叠多换几列。断言长短混排
        仍每条都画上、都在页内、两两不严重遮挡——防日后有人按「标注等高」的假设把下移/换列数学写死。"""
        raw = _scanned_like_pdf()
        items = []
        for i in range(12):                        # 窄框、彼此严重相叠的一簇；文字长短交替
            x = 0.05 + (i % 3) * 0.006
            y = 0.05 + (i // 3) * 0.012
            t = ("LongNote%02d" % i) if (i % 2 == 0) else ("Code%02d" % i)
            items.append((t, (x, y, x + 0.12, y + 0.02)))

        def _tr(group):                            # 长注释→很长中文(窄框里换多行=高块)；短编号→单行矮块
            res = []
            for x in group:
                s = x.strip()
                if s.startswith("LongNote"):
                    res.append("表面须去除毛刺锐边并按国标做防锈处理粗糙度不大于编号" + s[-2:])
                else:
                    res.append("孔" + s[-2:])
            return res

        log = []
        out, stats = pdfocr.overlay_translate_scanned_pdf(raw, _ocr_const(items), _tr, drawn_log=log)
        self.assertEqual(stats["overlaid_pages"], 1)
        self.assertEqual(stats["ocr_regions"], 12)         # 12 条都在（文字各不同、不会被去重）
        boxes = self._boxes_of(log)
        self.assertEqual(len(boxes), 12)
        iw, ih = _engine_px()   # 标注框在引擎渲染像素坐标系
        for b in boxes:                                    # 全在页内（高块也绝不被挤出页外丢字）
            self.assertTrue(-1 <= b[0] and b[2] <= iw + 1 and -1 <= b[1] and b[3] <= ih + 1)
        worst = 0.0
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                worst = max(worst, _ov_min(boxes[i], boxes[j]))
        self.assertLess(worst, 0.35, "长短混排标注糊在一起（重叠 %.2f）——高块没被正确让开" % worst)


class TestParseOcrGrounding(unittest.TestCase):
    """门禁：视觉模型 grounding 回答 → [(text, 像素框)] 的解析容错（解析不出宁可返回空，绝不编造框）。"""

    def test_clean_json_pixels(self):
        resp = '[{"text":"GOST 12345","bbox_2d":[10,20,210,60]},{"text":"R5","bbox":[300,400,340,440]}]'
        got = pdfocr.parse_ocr_grounding(resp, 1000, 800)
        self.assertEqual(len(got), 2)
        self.assertEqual(got[0]["text"], "GOST 12345")
        self.assertEqual(tuple(round(v) for v in got[0]["bbox"]), (10, 20, 210, 60))

    def test_code_fenced_with_prose(self):
        resp = "这是识别结果：\n```json\n[{\"text\":\"A1\",\"bbox_2d\":[1,2,50,30]}]\n```\n以上。"
        got = pdfocr.parse_ocr_grounding(resp, 500, 500)
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0]["text"], "A1")

    def test_normalized_coords_scaled_to_pixels(self):
        resp = '[{"text":"X","bbox_2d":[0.1,0.2,0.5,0.4]}]'
        got = pdfocr.parse_ocr_grounding(resp, 1000, 800)
        self.assertEqual(tuple(round(v) for v in got[0]["bbox"]), (100, 160, 500, 320))

    def test_reversed_coords_normalized_order(self):
        resp = '[{"text":"Y","bbox_2d":[210,60,10,20]}]'  # x2<x1, y2<y1
        x1, y1, x2, y2 = pdfocr.parse_ocr_grounding(resp, 1000, 800)[0]["bbox"]
        self.assertLess(x1, x2)
        self.assertLess(y1, y2)

    def test_garbage_returns_empty(self):
        for bad in ["", "  ", "no json here", "{not a list}", "[oops", "[]", "[1,2,3]"]:
            self.assertEqual(pdfocr.parse_ocr_grounding(bad, 100, 100), [], bad)

    def test_missing_bbox_or_text_skipped(self):
        resp = '[{"text":"ok","bbox_2d":[1,2,40,30]},{"text":"","bbox_2d":[1,2,40,30]},{"text":"nobox"}]'
        got = pdfocr.parse_ocr_grounding(resp, 200, 200)
        self.assertEqual([g["text"] for g in got], ["ok"])

    def test_degenerate_box_dropped(self):
        resp = '[{"text":"point","bbox_2d":[50,50,50,50]},{"text":"line","bbox_2d":[10,10,10,80]}]'
        self.assertEqual(pdfocr.parse_ocr_grounding(resp, 200, 200), [])

    def test_boxes_clamped_into_image(self):
        resp = '[{"text":"edge","bbox_2d":[-20,-10,9999,9999]}]'
        x1, y1, x2, y2 = pdfocr.parse_ocr_grounding(resp, 300, 200)[0]["bbox"]
        self.assertGreaterEqual(x1, 0.0)
        self.assertGreaterEqual(y1, 0.0)
        self.assertLessEqual(x2, 300.0)
        self.assertLessEqual(y2, 200.0)

    def test_trailing_commas_tolerated(self):
        """LLM 很常见把数组写成 [{..},] / 对象写成 {..,}（标准 JSON 不允许尾随逗号）——以前这会让**整页**
        OCR 解析失败、那页一个字都叠不上。现在仅在标准解析失败后修一次尾随逗号、把每条都救回来，
        坐标/文字一字不改（编号 12345-89 原样）。谁日后把这条容错去掉、又让带尾随逗号的识别整页丢掉，当场红灯。"""
        resp = '[{"text":"GOST 12345-89","bbox_2d":[10,20,210,60],},{"text":"R5","bbox_2d":[300,400,340,440]},]'
        got = pdfocr.parse_ocr_grounding(resp, 1000, 800)
        self.assertEqual([g["text"] for g in got], ["GOST 12345-89", "R5"])     # 两条都救回、编号一字不差
        self.assertEqual(tuple(round(v) for v in got[0]["bbox"]), (10, 20, 210, 60))

    def test_valid_json_with_bracket_comma_in_text_untouched(self):
        """安全护栏（关键）：正常 JSON 首次就解析成功 → 绝不进尾随逗号修复分支。哪怕识别到的原文里恰好含
        「,]」这种会被修复正则命中的子串，也原样保留、绝不被改掉一个字符（修复只在已经坏掉的 JSON 上兜底，
        绝不碰好的、绝不动文字/数字内容）。"""
        resp = '[{"text":"items [1,2,] ok","bbox_2d":[10,20,210,60]}]'
        got = pdfocr.parse_ocr_grounding(resp, 1000, 800)
        self.assertEqual(got[0]["text"], "items [1,2,] ok")    # 含「,]」的原文一字不改（没被修复正则误伤）


if __name__ == "__main__":
    unittest.main()
