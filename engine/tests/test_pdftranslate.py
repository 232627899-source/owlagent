# -*- coding: utf-8 -*-
"""门禁：PDF「原地翻译、保留版式」——pdftranslate.translate_pdf_inplace 的铁律。

用户 2026-06-20：把译文做成 PDF 发回、且**保留原版式**。这条不是"重新生成一个新 Word"，而是在**原 PDF
上就地**把文字换成译文、图片/图表/排版分毫不动。这里用**真** reportlab 造的 PDF + 假翻译回调（全程离线、
绝不连模型）把铁律钉死（2026-07-21 起验证栈换 pdfminer/pypdf——PyMuPDF 已全量迁出）：
  ① 原地替换：原文被抹掉、译文写得进、抽得到；**图片仍在**、页数不变（版式保留）；
  ② 绝不丢内容：某条译不出 / 整批失败 / 回调条数对不上 → 一律写回**原文**（绝不留空洞、绝不错位）；
  ③ 扫描件（无文字层）→ 原样返回、is_scanned=True、回调根本不被调（绝不假装翻译了）；
  ④ 没有中文字体 → 抛错由上层友好告知（绝不写出一堆方框冒充译文）；
  ⑤ 多页：各页译文按原序各就各位、不串页。
谁日后把"就地替换"改成"丢图重排"、或让失败的 span 留空洞，这里当场红灯。
"""
import io
import unittest
from unittest import mock

from owlagent_engine import pdftranslate
from owlagent_engine.pdflayout import extract_spans


def _png_bytes(color=(200, 60, 60)):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (80, 60), color).save(buf, "PNG")
    return buf.getvalue()


def _rl_canvas(buf):
    from reportlab.pdfgen import canvas as rl_canvas

    return rl_canvas.Canvas(buf, pagesize=(595, 842))


def _pdf_with(texts, with_image=False):
    """真 PDF：每行一句（Helvetica 西文，便于抽回原文校验）；可选嵌一张真图。"""
    from reportlab.lib.utils import ImageReader

    buf = io.BytesIO()
    c = _rl_canvas(buf)
    y = 700
    c.setFont("Helvetica", 14)
    for t in texts:
        c.drawString(72, y, t)
        y -= 40
    if with_image:
        c.drawImage(ImageReader(io.BytesIO(_png_bytes())), 72, y - 60, 80, 60)
    c.showPage()
    c.save()
    return buf.getvalue()


def _pdf_pages(pages_texts):
    buf = io.BytesIO()
    c = _rl_canvas(buf)
    for texts in pages_texts:
        y = 700
        c.setFont("Helvetica", 14)
        for t in texts:
            c.drawString(72, y, t)
            y -= 40
        c.showPage()
    c.save()
    return buf.getvalue()


def _scanned_pdf():
    """纯图片页（无文字层）——仿扫描件。"""
    from reportlab.lib.utils import ImageReader

    buf = io.BytesIO()
    c = _rl_canvas(buf)
    c.drawImage(ImageReader(io.BytesIO(_png_bytes((60, 120, 200)))), 72, 522, 328, 248)
    c.showPage()
    c.save()
    return buf.getvalue()


def _fullpage_image(c):
    from reportlab.lib.utils import ImageReader

    c.drawImage(ImageReader(io.BytesIO(_png_bytes())), 2, 2, 591, 838)


def _scanned_like_pdf(thin_texts, pages=1):
    """仿用户真机踩坑那种：每页一张几乎铺满整页的扫描图 + 极少量薄文字层（零星杂散 span）。
    真正的内容长在图片像素里，那几条薄文字不该被翻译（翻了只会把乱码糊在扫描图上）。"""
    buf = io.BytesIO()
    c = _rl_canvas(buf)
    for _ in range(pages):
        _fullpage_image(c)
        c.setFont("Helvetica", 12)
        y = 700
        for t in thin_texts:
            c.drawString(72, y, t)
            y -= 30
        c.showPage()
    c.save()
    return buf.getvalue()


def _extract_text(pdf_bytes, page_index=0):
    from pdfminer.high_level import extract_text

    return extract_text(io.BytesIO(pdf_bytes), page_numbers=[page_index]).replace("\xa0", " ")


def _page_spans(pdf_bytes, page_index=0):
    from pdfminer.high_level import extract_pages

    for i, pg in enumerate(extract_pages(io.BytesIO(pdf_bytes))):
        if i == page_index:
            return extract_spans(pg)
    return []


def _spans_oi(pdf_bytes, page_index=0):
    """抽某页所有非空文字 span 的 (text, origin)——origin=字符格底左端点 (x,y)，用来验「译文落在原文位置」。"""
    return [(s["text"], tuple(s["origin"])) for s in _page_spans(pdf_bytes, page_index)]


def _span_colors(pdf_bytes, page_index=0):
    """抽某页非空文字 span 的 (text, rgb)——验「就地翻译保留原文颜色」（红标题译完仍红、不变黑）。"""
    return [(s["text"], tuple(s["color"])) for s in _page_spans(pdf_bytes, page_index)]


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


def _embedded_font_bytes(pdf_bytes):
    """全文档去重后的嵌入字体程序总字节数：reportlab 子集化后只有几十~几百 KB，整套 CJK 字体十几 MB。"""
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(pdf_bytes))
    seen, total = set(), 0

    def walk_font(font_obj):
        nonlocal total
        try:
            obj = font_obj.get_object()
        except Exception:  # noqa: BLE001
            return
        oid = id(obj)
        if oid in seen:
            return
        seen.add(oid)
        for desc_key in ("/DescendantFonts",):
            for sub in obj.get(desc_key, []) or []:
                walk_font(sub)
        try:
            desc = obj.get("/FontDescriptor")
            if desc:
                desc = desc.get_object()
                for fk in ("/FontFile", "/FontFile2", "/FontFile3"):
                    ff = desc.get(fk)
                    if ff is not None:
                        total += len(ff.get_object().get_data())
        except Exception:  # noqa: BLE001 取不到该字体程序：跳过（按 0 计、绝不崩）
            pass

    for page in reader.pages:
        try:
            fonts = (page.get("/Resources") or {}).get("/Font") or {}
            for f in fonts.values():
                walk_font(f)
        except Exception:  # noqa: BLE001
            pass
    return total


_ZH = {
    "Hello World Contract": "你好世界合同",
    "Party A and Party B agree.": "甲方与乙方约定。",
    "First page heading.": "第一页标题。",
    "Second page heading.": "第二页标题。",
}


def _stub_translate(group):
    return [_ZH.get(x.strip(), x) for x in group]


class TestUnitHelpers(unittest.TestCase):
    def test_batched_translate_preserves_order_and_batches(self):
        texts = [str(i) for i in range(10)]
        seen = []

        def tb(group):
            seen.append(len(group))
            return [g + "!" for g in group]

        out = pdftranslate._batched_translate(texts, tb, batch_items=3)
        self.assertEqual(out, [str(i) + "!" for i in range(10)])  # 顺序不乱
        self.assertEqual(sum(seen), 10)  # 每条都被翻到
        self.assertTrue(all(b <= 3 for b in seen))  # 真按 batch_items 分批

    def test_batched_translate_batch_failure_keeps_original(self):
        texts = ["a", "b", "c"]

        def tb(group):
            raise RuntimeError("boom")

        self.assertEqual(pdftranslate._batched_translate(texts, tb), ["a", "b", "c"])  # 整批失败→保留原文

    def test_batched_translate_length_mismatch_keeps_original(self):
        texts = ["a", "b", "c"]
        self.assertEqual(
            pdftranslate._batched_translate(texts, lambda g: ["only-one"]), ["a", "b", "c"]
        )  # 条数对不上→整批退回原文（绝不错位）

    def test_batched_translate_empty_item_keeps_that_original(self):
        texts = ["keep", "translate"]
        out = pdftranslate._batched_translate(texts, lambda g: ["", "OK"])
        self.assertEqual(out, ["keep", "OK"])  # 空译文→保留该条原文

    # —— 并行提速（2026-08-14·办公提速）：各批无依赖 → 有界并发；原序拼回/失败批保留原文铁律不变 ——
    def test_batched_translate_parallel_faster_than_serial(self):
        """多批并发：总耗时 ≈ 单批耗时 × 并发系数，而不是逐批累加。用「每批 sleep 0.2s」的可控假回调测真耗时。"""
        import time
        texts = [f"第{i}条" for i in range(12)]  # batch_items=3 → 4 批

        def slow_tb(group):
            time.sleep(0.2)
            return [g + "!" for g in group]

        t0 = time.time()
        out = pdftranslate._batched_translate(texts, slow_tb, batch_items=3)
        elapsed = time.time() - t0
        self.assertEqual(out, [f"第{i}条!" for i in range(12)], "并发下顺序绝不能乱")
        self.assertLess(elapsed, 0.2 * 4 * 0.75,  # 串行要 0.8s；4 路并发应 ≈0.2s 出头（给 25% 抖动余量）
                        f"并发没提速：{elapsed:.2f}s ≈ 串行耗时")

    def test_batched_translate_parallel_failure_isolation(self):
        """并发下某批失败 → 只那批保留原文，别批照常译出（失败隔离不连累）。"""
        texts = [f"t{i}" for i in range(9)]  # batch_items=3 → 3 批
        calls = [0]

        def flaky(group):
            calls[0] += 1
            if group[0] == "t3":  # 第二批必败
                raise RuntimeError("boom")
            return [g + "!" for g in group]

        out = pdftranslate._batched_translate(texts, flaky, batch_items=3)
        self.assertEqual(out[:3], ["t0!", "t1!", "t2!"], "正常批照常译出")
        self.assertEqual(out[3:6], ["t3", "t4", "t5"], "失败批整批保留原文")
        self.assertEqual(out[6:], ["t6!", "t7!", "t8!"], "后续批不受失败连累")

    def test_batched_translate_single_batch_no_threadpool(self):
        """单批：不上线程池直接跑（零开销路径·行为与旧版一致）。"""
        texts = ["a", "b"]
        out = pdftranslate._batched_translate(texts, lambda g: [x + "!" for x in g], batch_items=40)
        self.assertEqual(out, ["a!", "b!"])


class TestTranslatePdfInplace(unittest.TestCase):
    def test_inplace_replaces_text_keeps_image_and_pages(self):
        raw = _pdf_with(["Hello World Contract", "Party A and Party B agree."], with_image=True)
        self.assertEqual(_image_count(raw), 1)  # 源 PDF 确有 1 张图
        out, stats = pdftranslate.translate_pdf_inplace(raw, _stub_translate)
        txt = _extract_text(out)
        # 译文写进去、抽得到
        self.assertIn("你好世界合同", txt)
        self.assertIn("甲方与乙方约定", txt)
        # 原文被抹掉
        self.assertNotIn("Hello World Contract", txt)
        self.assertNotIn("Party A", txt)
        # 版式保留：图片还在、页数不变
        self.assertEqual(_image_count(out), 1)
        self.assertEqual(stats["pages"], 1)
        self.assertEqual(stats["text_spans"], 2)
        self.assertEqual(stats["translated"], 2)
        self.assertFalse(stats["is_scanned"])

    def test_failed_translation_keeps_original_text_no_hole(self):
        """整批翻译失败 → 每个 span 写回原文（绝不留空洞、绝不丢内容）。"""
        raw = _pdf_with(["Hello World Contract", "Party A and Party B agree."])

        def boom(group):
            raise RuntimeError("model down")

        out, stats = pdftranslate.translate_pdf_inplace(raw, boom)
        txt = _extract_text(out)
        # 失败→原文被写回来（内容一字没丢）
        self.assertIn("Hello World Contract", txt)
        self.assertIn("Party A and Party B agree", txt)
        self.assertEqual(stats["translated"], 0)
        self.assertEqual(stats["kept_original"], 2)

    def test_partial_empty_translation_keeps_that_span(self):
        """部分译文为空：空的那条写回原文、能译的照常换成译文。"""
        raw = _pdf_with(["Hello World Contract", "Party A and Party B agree."])

        def half(group):
            # 第一条给空、第二条正常翻
            return ["" if x.strip() == "Hello World Contract" else _ZH.get(x.strip(), x) for x in group]

        out, _ = pdftranslate.translate_pdf_inplace(raw, half)
        txt = _extract_text(out)
        self.assertIn("Hello World Contract", txt)  # 空译文那条→保留原文
        self.assertIn("甲方与乙方约定", txt)  # 能译那条→换成译文
        self.assertNotIn("Party A", txt)

    def test_scanned_pdf_returns_unchanged_and_flagged(self):
        """扫描件（无文字层）：原样返回、is_scanned=True、回调根本不被调（绝不假装翻译）。"""
        raw = _scanned_pdf()
        called = []
        out, stats = pdftranslate.translate_pdf_inplace(raw, lambda g: called.append(g) or g)
        self.assertEqual(out, raw)  # 字节原样返回、没乱动
        self.assertTrue(stats["is_scanned"])
        self.assertEqual(stats["text_spans"], 0)
        self.assertEqual(called, [])  # 没文字→压根没调翻译

    def test_scanned_drawing_thin_textlayer_not_messed(self):
        """用户 2026-06-20 真机：整页一张扫描图 + 零星薄文字层（扫描图纸）。
        铁律：判为扫描件→原样返回、回调根本不被调、绝不把那几条杂散字译成乱码糊在图上。"""
        raw = _scanned_like_pdf(["A1", "Rz40"])  # 两条极短杂散文字，仿图纸里的代号
        called = []
        out, stats = pdftranslate.translate_pdf_inplace(
            raw, lambda g: called.append(g) or ["乱码%d" % i for i in range(len(g))]
        )
        self.assertTrue(stats["is_scanned"])         # 形同扫描件，识别出来
        self.assertEqual(stats["text_spans"], 0)     # 杂散薄文字不算可换文字层
        self.assertEqual(stats["scanned_pages"], 1)
        self.assertEqual(called, [])                 # 压根没调翻译
        self.assertEqual(out, raw)                    # 原样返回、绝不糊乱码
        self.assertNotIn("乱码", _extract_text(out))   # 扫描图上没被糊上任何译文

    def test_mixed_scan_page_untouched_text_page_translated(self):
        """扫描页 + 正常文字页混排：扫描页原样不动，正常页照常译；scanned_pages 如实计数、译文不串到扫描页。"""
        buf = io.BytesIO()
        c = _rl_canvas(buf)
        _fullpage_image(c)                      # 第 1 页：扫描图 + 一条薄字
        c.setFont("Helvetica", 12)
        c.drawString(72, 700, "Xx")
        c.showPage()
        c.setFont("Helvetica", 14)              # 第 2 页：正常文字页（无大图）
        c.drawString(72, 700, "Hello World Contract")
        c.showPage()
        c.save()
        raw = buf.getvalue()

        out, stats = pdftranslate.translate_pdf_inplace(raw, _stub_translate)
        self.assertFalse(stats["is_scanned"])        # 还有正常页可译→不是整份扫描
        self.assertEqual(stats["pages"], 2)
        self.assertEqual(stats["scanned_pages"], 1)  # 扫描页计 1
        self.assertIn("你好世界合同", _extract_text(out, 1))     # 正常页译进去
        self.assertNotIn("Hello World Contract", _extract_text(out, 1))  # 原文抹掉
        self.assertNotIn("你好世界合同", _extract_text(out, 0))  # 译文绝不串到扫描页

    def test_fullpage_bg_image_with_rich_text_still_translates(self):
        """满版背景图 + 厚实正文（海报/设计稿）：文字是真的、照常译，绝不被误判成扫描件而漏译。"""
        buf = io.BytesIO()
        c = _rl_canvas(buf)
        _fullpage_image(c)
        c.setFont("Helvetica", 14)
        y = 760
        for _ in range(20):  # 厚实正文：文字层覆盖远超 5%
            c.drawString(72, y, "Party A and Party B agree.")
            y -= 30
        c.showPage()
        c.save()
        raw = buf.getvalue()

        out, stats = pdftranslate.translate_pdf_inplace(raw, _stub_translate)
        self.assertFalse(stats["is_scanned"])        # 文字厚→不是扫描件
        self.assertEqual(stats["scanned_pages"], 0)
        self.assertIn("甲方与乙方约定", _extract_text(out))  # 照常译

    def test_no_cjk_font_raises(self):
        """找不到中文字体 → 抛错（由上层友好告知，绝不写一堆方框冒充译文）。"""
        raw = _pdf_with(["Hello World Contract"])
        with mock.patch("owlagent_engine.pdftranslate.find_cjk_ttf", return_value=None):
            with self.assertRaises(RuntimeError):
                pdftranslate.translate_pdf_inplace(raw, _stub_translate, font_path=None)

    def test_multipage_translations_do_not_cross_pages(self):
        """多页：各页译文按原序各就各位、不串页。"""
        raw = _pdf_pages([["First page heading."], ["Second page heading."]])
        out, stats = pdftranslate.translate_pdf_inplace(raw, _stub_translate)
        self.assertEqual(stats["pages"], 2)
        self.assertIn("第一页标题", _extract_text(out, 0))
        self.assertIn("第二页标题", _extract_text(out, 1))
        # 不串页：第二页的译文不该跑到第一页
        self.assertNotIn("第二页标题", _extract_text(out, 0))
        self.assertNotIn("第一页标题", _extract_text(out, 1))

    def test_translation_lands_at_original_span_position(self):
        """落位红线（与 pdfocr 叠加门禁同治·想全局、举一反三）：就地翻译必把译文写在**原文那个
        span 的位置**（按原 span 的基线写回）——放「上方」「下方」相距很远的两条原文，
        译完两条译文必各自落回原位：顶的仍在原 y（页面上半）、底的仍在原 y（页面下半），绝不上下互换、
        绝不整体偏移堆到角落。现有别的测试都只用 _extract_text 抽全文验「译文在文字里」、贴在哪儿全不管
        ——谁把写入坐标算错 / 把 per-page 译文切片串了，译文会贴错地方而那些断言照样绿，唯独这条当场红灯。"""
        buf = io.BytesIO()
        c = _rl_canvas(buf)
        c.setFont("Helvetica", 14)
        c.drawString(72, 732, "TopHeading")     # 页面上方（reportlab 坐标自底向上）
        c.drawString(72, 192, "BottomNote")     # 页面下方
        c.showPage()
        c.save()
        raw = buf.getvalue()
        src = dict(_spans_oi(raw))                                # 原文两条的位置（ground truth）
        self.assertEqual(len(src), 2, "原文两条 span 没都抽到")

        def _tr(group):
            m = {"TopHeading": "顶部标题", "BottomNote": "底部注脚"}
            return [m.get(x.strip(), x) for x in group]

        out, stats = pdftranslate.translate_pdf_inplace(raw, _tr)
        self.assertEqual(stats["translated"], 2)
        sp = _spans_oi(out)
        top = [o for t, o in sp if "顶" in t]
        bot = [o for t, o in sp if "底" in t]
        self.assertTrue(top, "顶部译文没写回")
        self.assertTrue(bot, "底部译文没写回")
        for o in top:                                             # 顶部译文必落回原「顶」位置、且在上半
            self.assertLess(abs(o[0] - src["TopHeading"][0]), 8, "顶部译文 x 偏离原位")
            self.assertLess(abs(o[1] - src["TopHeading"][1]), 8, "顶部译文 y 偏离原位")
            self.assertGreater(o[1], 421, "顶部译文跑到了页面下半")
        for o in bot:                                             # 底部译文必落回原「底」位置、且在下半
            self.assertLess(abs(o[0] - src["BottomNote"][0]), 8, "底部译文 x 偏离原位")
            self.assertLess(abs(o[1] - src["BottomNote"][1]), 8, "底部译文 y 偏离原位")
            self.assertLess(o[1], 421, "底部译文跑到了页面上半")

    def test_translation_preserves_original_text_color(self):
        """保留版式红线：颜色也是版式的一部分（红色警示、蓝色标题）——就地翻译必沿用**原文 span 的
        颜色**，红的译完仍红、蓝的仍蓝，绝不一律变黑。现有测试只验「译文在文字里」、颜色全不管——谁把
        颜色改丢（默认黑），版式里的颜色信息就全毁了、而旧断言照样绿，唯独这条当场红灯。"""
        buf = io.BytesIO()
        c = _rl_canvas(buf)
        c.setFillColorRGB(0.9, 0.1, 0.1)
        c.setFont("Helvetica", 14)
        c.drawString(72, 732, "RedTitle")       # 红
        c.setFillColorRGB(0.1, 0.1, 0.9)
        c.drawString(72, 682, "BlueNote")       # 蓝
        c.showPage()
        c.save()
        raw = buf.getvalue()

        def _tr(group):
            m = {"RedTitle": "红色标题", "BlueNote": "蓝色注脚"}
            return [m.get(x.strip(), x) for x in group]

        out, stats = pdftranslate.translate_pdf_inplace(raw, _tr)
        self.assertEqual(stats["translated"], 2)
        red = [rgb for t, rgb in _span_colors(out) if "红" in t]
        blue = [rgb for t, rgb in _span_colors(out) if "蓝" in t]
        self.assertTrue(red, "红色标题译文没写回")
        self.assertTrue(blue, "蓝色注脚译文没写回")
        for rgb in red:                       # 译完仍是红：红通道高、蓝通道低（既没变黑也没变蓝）
            self.assertGreater(rgb[0], 0.5, "红色标题译完红通道塌了——颜色没保留（变黑/变蓝）")
            self.assertLess(rgb[2], 0.4, "红色标题译完蓝通道高了——颜色串了")
        for rgb in blue:                      # 译完仍是蓝：蓝通道高、红通道低
            self.assertGreater(rgb[2], 0.5, "蓝色注脚译完蓝通道塌了——颜色没保留（变黑/变红）")
            self.assertLess(rgb[0], 0.4, "蓝色注脚译完红通道高了——颜色串了")

    def test_long_translation_autoshrinks_no_crash(self):
        """译文比原文长很多（窄框）→ 自动缩字号塞进去、不崩、文字在。"""
        raw = _pdf_with(["Hi"])
        longzh = "这是一段被故意写得很长很长的中文译文用来逼迫自动缩字号逻辑生效确保不会冲出页面右边距也不会报错"
        out, stats = pdftranslate.translate_pdf_inplace(raw, lambda g: [longzh for _ in g])
        self.assertIn("这是一段被故意写得很长", _extract_text(out))
        self.assertEqual(stats["translated"], 1)

    def test_empty_bytes_raises(self):
        with self.assertRaises(ValueError):
            pdftranslate.translate_pdf_inplace(b"", _stub_translate)

    def test_translated_pdf_font_subsetted_not_bloated(self):
        """瘦身铁律（与 pdfocr 叠加同治·想全局）：就地把英文换成中文译文，会把中文字体嵌进 PDF——
        reportlab 按「用到的字」自动子集化（绝不把整套 CJK 字体十几 MB 原样塞进来）。这里用真解析验：
        译完去重的嵌入字体程序总字节数必 < 2MB（子集化 ≈ 几十~几百 KB）。谁日后把子集化弄丢，这条当场红灯。"""
        raw = _pdf_with(["Hello World Contract", "Party A and Party B agree."])
        out, stats = pdftranslate.translate_pdf_inplace(raw, _stub_translate)
        self.assertEqual(stats["translated"], 2)                      # 确实写了中文（嵌了字体才有意义）
        self.assertIn("你好世界合同", _extract_text(out))
        fb = _embedded_font_bytes(out)
        self.assertGreater(fb, 0, "没嵌入任何字体？说明译文压根没写进去")  # 兜底：确有字体被嵌
        self.assertLess(
            fb, 2_000_000,
            "嵌入字体 %d 字节（>2MB）——整套 CJK 字体被原样塞进来了，子集化没生效" % fb,
        )


if __name__ == "__main__":
    unittest.main()
