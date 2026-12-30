# -*- coding: utf-8 -*-
"""门禁：把上传的 PDF「原地翻译、保留版式」整条**接线**打通且各处兜底（核心引擎 pdftranslate 另有单测）。

用户 2026-06-20：上传 1.pdf 要「把文字翻译成中文、**保留原版式**、还以 PDF 发我」。引擎拿不到附件原始字节
（80MB base64 没法当工具参数传），故 enrich 进主循环前把上传 PDF 落盘+登记、路径化工具据此读回就地翻译。这里钉死：
  ① 落盘登记：同份 PDF 重复上传不堆副本（幂等）、内容不同路径不同、坏 dataUrl 不崩；
  ② enrich：上传 PDF 被登记、**绝不设 f["text"]**（一设就毁掉 Claude 通道原生 document 块、丢图丢版式）、每轮只登记本轮；
  ③ 逐行翻译协议：行数对不上整批退原文、空行那条退原文、模型抛错整批退原文（绝不错位、绝不留空洞）；
  ④ 工具端到端：没 PDF / 没模型 / 扫描件都友好告知（绝不假装翻译）；happy path 真出译文 PDF、**图片仍在**；
     显式 source_path 也能译。全程**假模型**（绝不连真模型、全离线）。
谁日后把"落盘登记"省掉、或让 enrich 给 PDF 设 f["text"]、或把"行数对不上仍硬塞"，这里当场红灯。
"""
import base64
import io
import os
import shutil
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools


def _png_bytes(color=(200, 60, 60)):
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (80, 60), color).save(buf, "PNG")
    return buf.getvalue()


def _pdf_with(texts, with_image=False):
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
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


def _scanned_pdf():
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    c.drawImage(ImageReader(io.BytesIO(_png_bytes((60, 120, 200)))), 72, 522, 328, 248)
    c.showPage()
    c.save()
    return buf.getvalue()


def _scanned_like_pdf(thin_texts):
    """整页一张铺满版面的扫描图 + 零星薄文字层（用户真机踩坑的扫描图纸：内容长在图片像素里）。"""
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    c.drawImage(ImageReader(io.BytesIO(_png_bytes())), 2, 2, 591, 838)
    c.setFont("Helvetica", 12)
    y = 700
    for t in thin_texts:
        c.drawString(72, y, t)
        y -= 30
    c.showPage()
    c.save()
    return buf.getvalue()


def _mixed_pdf():
    """混排：第 0 页是满版扫描图（无文字层、几何上判为扫描页）、第 1 页是普通文字页——
    验「文字页就地翻译 + 图纸页也接 OCR 叠加译文」，不留半成品。"""
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    c.drawImage(ImageReader(io.BytesIO(_png_bytes())), 2, 2, 591, 838)
    c.showPage()
    c.setFont("Helvetica", 14)
    c.drawString(72, 700, "Hello World Contract")
    c.showPage()
    c.save()
    return buf.getvalue()


def _data_url(raw, mime="application/pdf"):
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


def _extract_text(pdf_bytes, page_index=0):
    from pdfminer.high_level import extract_text

    return extract_text(io.BytesIO(pdf_bytes), page_numbers=[page_index]).replace(" ", " ")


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


def _reddish_px_count(pdf_bytes, page_index=0, step=2):
    """渲染该页、数醒目红像素（位图叠加层的颜色断言：文字在像素里，不再是可抽的文字层）。"""
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf_bytes)
    try:
        img = doc[page_index].render(scale=1.0).to_pil().convert("RGB")
    finally:
        doc.close()
    px = img.load()
    w, h = img.size
    n = 0
    for y in range(0, h, step):
        for x in range(0, w, step):
            p = px[x, y]
            if p[0] > 120 and p[0] > p[1] + 40 and p[0] > p[2] + 40:
                n += 1
    return n


_ZH = {
    "Hello World Contract": "你好世界合同",
    "Party A and Party B agree.": "甲方与乙方约定。",
}


def _fake_summarize_lines(providers, system, user):
    """假模型：逐行翻译（命中 _ZH 就换，否则原样），保持行数——模拟「逐行对应」协议的乖模型。"""
    return "\n".join(_ZH.get(ln.strip(), ln) for ln in user.split("\n")) + "\n"  # 末尾 \n 模拟真模型常见收尾


class _Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent_pdft_")
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        self._old_providers = tools._CHAT_PROVIDERS
        tools._UPLOADED_PDFS.clear()

    def tearDown(self):
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        tools._CHAT_PROVIDERS = self._old_providers
        tools._UPLOADED_PDFS.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)


class TestStashRegister(_Base):
    def test_stash_roundtrip_and_idempotent(self):
        raw = _pdf_with(["Hello World Contract"])
        du = _data_url(raw)
        p1 = tools._stash_pdf_bytes("1.pdf", du)
        p2 = tools._stash_pdf_bytes("1.pdf", du)
        self.assertTrue(p1 and p1 == p2)  # 同份重复上传 → 同一落点（幂等、不堆副本）
        with open(p1, "rb") as fh:
            self.assertEqual(fh.read(), raw)  # 读回字节与原件逐字节相等
        tools._register_uploaded_pdf("1.pdf", p1)
        tools._register_uploaded_pdf("1.pdf", p1)
        self.assertEqual(len(tools._UPLOADED_PDFS), 1)  # 同路径不重复登记

    def test_different_bytes_different_path(self):
        a = tools._stash_pdf_bytes("a.pdf", _data_url(_pdf_with(["AAA"])))
        b = tools._stash_pdf_bytes("a.pdf", _data_url(_pdf_with(["BBB different"])))
        self.assertTrue(a and b and a != b)  # 内容不同 → 路径不同（互不覆盖）

    def test_bad_dataurl_returns_none(self):
        self.assertIsNone(tools._stash_pdf_bytes("x.pdf", None))
        self.assertIsNone(tools._stash_pdf_bytes("x.pdf", "data:application/pdf;base64,"))  # 空体


class TestEnrichRegistersPdf(_Base):
    def test_enrich_registers_pdf_keeps_native_block(self):
        raw = _pdf_with(["Hello World Contract", "Party A and Party B agree."], with_image=True)
        f = {"name": "1.pdf", "mime": "application/pdf", "dataUrl": _data_url(raw)}
        msgs = [{"role": "user", "content": "翻译成中文还以 pdf 发我", "files": [f]}]
        tools.enrich_attachments_in_messages(msgs)
        # 绝不设 f["text"]（否则 Claude 通道改走纯文字块、丢掉原生 document 块的图片/版式）
        self.assertFalse(f.get("text"))
        # 登记了这份上传 PDF，且按路径读回 == 原件
        self.assertEqual(len(tools._UPLOADED_PDFS), 1)
        rec = tools._most_recent_uploaded_pdf()
        self.assertEqual(rec["name"], "1.pdf")
        with open(rec["path"], "rb") as fh:
            self.assertEqual(fh.read(), raw)

    def test_enrich_only_this_round(self):
        tools._UPLOADED_PDFS.append({"name": "旧.pdf", "path": "/不存在/旧.pdf"})
        f = {"name": "新.pdf", "mime": "application/pdf", "dataUrl": _data_url(_pdf_with(["X only"]))}
        tools.enrich_attachments_in_messages([{"role": "user", "content": "翻译", "files": [f]}])
        self.assertEqual(len(tools._UPLOADED_PDFS), 1)  # 上一轮的被清掉、只剩本轮
        self.assertEqual(tools._most_recent_uploaded_pdf()["name"], "新.pdf")


class TestTranslateBatch(_Base):
    def test_batch_maps_each_line(self):
        with mock.patch("owlagent_engine.digest._summarize", _fake_summarize_lines):
            tb = tools._pdf_translate_batch("中文")
            out = tb(["Hello World Contract", "Party A and Party B agree."])
        self.assertEqual(out, ["你好世界合同", "甲方与乙方约定。"])  # 逐行对应换成译文

    def test_batch_count_mismatch_keeps_original(self):
        def extra(providers, system, user):
            return user + "\n多出来的一行"  # 行数比入参多 → 对不上

        with mock.patch("owlagent_engine.digest._summarize", extra):
            tb = tools._pdf_translate_batch("中文")
            out = tb(["Hello World Contract", "Party A and Party B agree."])
        self.assertEqual(out, ["Hello World Contract", "Party A and Party B agree."])  # 整批退原文

    def test_batch_empty_line_keeps_that_original(self):
        def half(providers, system, user):
            lines = user.split("\n")
            return "\n".join(("" if i == 0 else _ZH.get(ln.strip(), ln)) for i, ln in enumerate(lines)) + "\n"

        with mock.patch("owlagent_engine.digest._summarize", half):
            tb = tools._pdf_translate_batch("中文")
            out = tb(["Hello World Contract", "Party A and Party B agree."])
        # 首条译文为空 → 退回该条原文（不错位、不留空洞）；第二条照常翻
        self.assertEqual(out, ["Hello World Contract", "甲方与乙方约定。"])

    def test_batch_model_exception_keeps_original(self):
        def boom(providers, system, user):
            raise RuntimeError("model down")

        with mock.patch("owlagent_engine.digest._summarize", boom):
            tb = tools._pdf_translate_batch("中文")
            out = tb(["Hello World Contract"])
        self.assertEqual(out, ["Hello World Contract"])  # 整批失败 → 保留原文


class TestToolEndToEnd(_Base):
    def test_no_uploaded_pdf_friendly(self):
        tools._CHAT_PROVIDERS = [{"x": 1}]
        out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, str)
        self.assertIn("没找到要翻译的 PDF", out)

    def test_no_model_friendly(self):
        # 有上传 PDF 但没注入对话模型 → 友好告知（绝不硬来）
        p = tools._stash_pdf_bytes("1.pdf", _data_url(_pdf_with(["Hello World Contract"])))
        tools._register_uploaded_pdf("1.pdf", p)
        tools._CHAT_PROVIDERS = None
        out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, str)
        self.assertIn("没有可用的对话模型", out)

    def test_happy_path_translates_and_keeps_image(self):
        raw = _pdf_with(["Hello World Contract", "Party A and Party B agree."], with_image=True)
        p = tools._stash_pdf_bytes("合同.pdf", _data_url(raw))
        tools._register_uploaded_pdf("合同.pdf", p)
        tools._CHAT_PROVIDERS = [{"x": 1}]
        with mock.patch("owlagent_engine.digest._summarize", _fake_summarize_lines):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, dict)
        ev = out["side"]["file"]
        self.assertEqual(ev["ext"], "pdf")
        self.assertEqual(ev["mime"], "application/pdf")
        pdf_out = base64.b64decode(ev["b64"])
        txt = _extract_text(pdf_out)
        self.assertIn("你好世界合同", txt)  # 译文写进去了
        self.assertIn("甲方与乙方约定", txt)
        self.assertNotIn("Hello World Contract", txt)  # 原文被抹掉
        self.assertEqual(_image_count(pdf_out), 1)  # 版式保留：图片仍在
        self.assertIn("保留原版式", out["text"])  # 给用户的话点明"保留版式"

    def test_scanned_drawing_ocr_overlay_distinct_color(self):
        """用户 2026-06-20：①接 OCR 把图纸文字识别出来再翻 ②译文颜色要和原图有区分别糊一起、
        ③「我切换的大模型也有识图功能」。端到端铁律：扫描图纸 → 识图模型 OCR（mock 返回带框 JSON）→ 翻译 →
        在**原图**上用**醒目红色**叠加译文，产出 PDF 文件卡片：图片仍在、数字编号原样、译文是红色（非黑）。"""
        p = tools._stash_pdf_bytes("图纸.pdf", _data_url(_scanned_like_pdf(["A1"])))
        tools._register_uploaded_pdf("图纸.pdf", p)
        tools._CHAT_PROVIDERS = [{"x": 1}]
        # 识图模型（mock）：把图里两处文字连同**归一坐标**框抠出来（0..1，parse 会按像素尺寸缩放）。
        grounding = (
            '[{"text": "Size 125 mm", "bbox_2d": [0.08, 0.08, 0.55, 0.13]},'
            ' {"text": "GOST 12345-89", "bbox_2d": [0.08, 0.20, 0.62, 0.25]}]'
        )
        _zh = {"Size 125 mm": "尺寸 125 毫米", "GOST 12345-89": "国标 12345-89"}

        def fake_translate(providers, system, user):  # 逐行翻译（数字/编号原样带过去）
            return "\n".join(_zh.get(ln.strip(), ln) for ln in user.split("\n")) + "\n"

        with mock.patch("owlagent_engine.digest._vision_describe", lambda *a, **k: grounding), \
             mock.patch("owlagent_engine.digest._summarize", fake_translate):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, dict)                 # 产出叠加译文的 PDF 文件（不再只是"做不了"的话）
        ev = out["side"]["file"]
        self.assertEqual(ev["ext"], "pdf")
        self.assertEqual(ev["mime"], "application/pdf")
        pdf_out = base64.b64decode(ev["b64"])
        self.assertGreaterEqual(_image_count(pdf_out), 1)   # 原图分毫未抹除：图片仍在
        # 译文必用醒目色（偏红、非黑）叠到原图上——和原图有区分，绝不糊在一起（位图叠加层·像素级断言；
        # 文字内容级「编号/数字原样保留」由 pdfocr 单元门禁经 drawn_log 钉死，不重复在此验）
        self.assertGreater(_reddish_px_count(pdf_out), 100)
        self.assertIn("OCR", out["text"])                # 给用户的话点明走了 OCR 识别

    def test_scanned_pdf_no_ocr_result_friendly_no_fake(self):
        """扫描件 PDF：接了 OCR 但没识别出可翻译文字（这里没有可用识图模型、识别取不到结果）→
        如实告知是扫描件、给两条出路、点明已尝试 OCR，绝不假装翻好、绝不糊乱码上去、绝不进翻译。"""
        p = tools._stash_pdf_bytes("scan.pdf", _data_url(_scanned_pdf()))
        tools._register_uploaded_pdf("scan.pdf", p)
        tools._CHAT_PROVIDERS = [{"x": 1}]            # 占位 provider：没有 baseURL/model → 识图取不到结果
        translate_called = []
        with mock.patch("owlagent_engine.digest._summarize", lambda *a, **k: translate_called.append(a) or ""):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, str)               # 诚实告知（不是糊了乱码的文件 dict）
        self.assertIn("扫描件", out)
        self.assertIn("OCR", out)                     # 点明已尝试 OCR
        self.assertEqual(translate_called, [])        # 没识别到文字 → 压根没进翻译

    def test_scanned_drawing_ocr_garbage_no_mess(self):
        """用户 2026-06-20 真机：扫描图纸被译得一塌糊涂。端到端铁律：识图模型即便回了**非 JSON 的废话**，
        parse 也解析成空、绝不编造框 → 工具返回**诚实告知**字符串（不是糊了乱码的 PDF 文件）、且根本没进翻译。"""
        p = tools._stash_pdf_bytes("图纸.pdf", _data_url(_scanned_like_pdf(["A1", "Rz40"])))
        tools._register_uploaded_pdf("图纸.pdf", p)
        tools._CHAT_PROVIDERS = [{"x": 1}]
        translate_called = []
        with mock.patch("owlagent_engine.digest._vision_describe",
                        lambda *a, **k: "这是一张工程图，我看不太清楚上面的字。"), \
             mock.patch("owlagent_engine.digest._summarize",
                        lambda *a, **k: translate_called.append(a) or "乱码"):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, str)               # 诚实告知（没产出糊了乱码的 PDF）
        self.assertIn("扫描", out)                     # 点明是扫描 / 图片型
        self.assertEqual(translate_called, [])        # 没解析出框 → 没进翻译（绝不糊乱码上去）

    def test_scanned_textonly_model_says_switch_to_vision_model(self):
        """用户 2026-06-26：本地 Qwen-VL 已移除——OCR 后端只剩两层（当前对话/识图模型 > 都没有）。
        当前对话模型确定纯文本、不识图（model_lacks_vision 命中 deepseek 系）→ 扫描件 OCR 走不通：绝不白跑、
        更绝不把锅甩给「图纸太密集」误导用户去重扫 / 换专业 OCR。铁律：如实点破「当前模型不具备**识图能力**」、
        请他**切换**到能识图的模型（在线视觉模型，或本地 Ollama 识图模型）；识图 / 翻译压根不被调。"""
        p = tools._stash_pdf_bytes("图纸.pdf", _data_url(_scanned_pdf()))
        tools._register_uploaded_pdf("图纸.pdf", p)
        # 用户当前选的是确定纯文本、不识图的模型（model_lacks_vision 保守白名单命中 deepseek 系）
        tools._CHAT_PROVIDERS = [{"model": "deepseek-chat", "baseURL": "http://x", "apiKey": "y"}]
        vision_called, translate_called = [], []
        with mock.patch("owlagent_engine.digest._vision_describe",
                        lambda *a, **k: vision_called.append(a) or ""), \
             mock.patch("owlagent_engine.digest._summarize",
                        lambda *a, **k: translate_called.append(a) or ""):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, str)               # 走不通 → 没产出文件、是诚实告知
        self.assertIn("识图能力", out)                 # 点破真正原因＝当前模型不具备识图能力（用户指定字样）
        self.assertIn("切换", out)                     # 并明确请他切换模型（用户指定字样）
        self.assertIn("Ollama", out)                   # 给出「配置本地 Ollama 识图模型」这条本地路
        self.assertNotIn("密集", out)                  # 绝不甩锅给「图纸太密集」（那是旧的误导话术）
        self.assertEqual(vision_called, [])           # 确定不识图 → 根本不发图给模型（不白跑一整本扫描页）
        self.assertEqual(translate_called, [])        # 更没进翻译

    def test_model_lacks_vision_never_flags_real_vision_models(self):
        """核对 model_lacks_vision（决定走不走 OCR / 要不要劝换模型的总开关）：用户红线＝绝不误伤
        当前已切换的识图模型。只把**确定纯文本**的 deepseek 文本系判 True；视觉模型 / 拿不准一律 False
        （含 deepseek-vl 这种同厂视觉款，绝不被它的 deepseek- 前缀误伤）。"""
        from owlagent_engine import imagedesc as _id
        for m in ("deepseek-chat", "deepseek-reasoner", "deepseek-coder", "deepseek-r1", "DeepSeek-V3"):
            self.assertTrue(_id.model_lacks_vision(m), m)        # 确定纯文本 → 判 True
        for m in ("deepseek-vl", "deepseek-vl2", "gpt-4o", "qwen-vl-max", "glm-4v",
                  "claude-3-5-sonnet", "gemini-1.5-pro", "doubao-vision", "", None, "some-future-model"):
            self.assertFalse(_id.model_lacks_vision(m), m)       # 视觉 / 同厂视觉款 / 拿不准 → 一律 False（不误伤）

    def test_mixed_pdf_text_page_translated_and_figure_page_ocr_overlaid(self):
        """混排 PDF（文字页 + 扫描图纸页）：文字页就地翻译，图纸页**也**按用户本意接 OCR、把译文用醒目红色
        叠加上去——不再「文字页翻了、图纸页还是原文」的半成品。识图模型（mock）认出图纸文字 → 红色叠加。"""
        p = tools._stash_pdf_bytes("混排.pdf", _data_url(_mixed_pdf()))
        tools._register_uploaded_pdf("混排.pdf", p)
        tools._CHAT_PROVIDERS = [{"model": "gpt-4o", "baseURL": "http://x", "apiKey": "y"}]  # 能识图
        grounding = '[{"text": "Steel 45", "bbox_2d": [0.1, 0.1, 0.5, 0.16]}]'
        _zh = {"Steel 45": "45 号钢", "Hello World Contract": "你好世界合同"}

        def fake_tr(providers, system, user):  # 同一口翻译既服务文字页、也服务图纸页 OCR 出来的文字
            return "\n".join(_zh.get(ln.strip(), ln) for ln in user.split("\n")) + "\n"

        with mock.patch("owlagent_engine.digest._vision_describe", lambda *a, **k: grounding), \
             mock.patch("owlagent_engine.digest._summarize", fake_tr):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, dict)
        pdf_out = base64.b64decode(out["side"]["file"]["b64"])
        self.assertIn("你好世界合同", _extract_text(pdf_out, 1))    # 文字页（第 1 页）就地翻成中文
        self.assertGreaterEqual(_image_count(pdf_out, 0), 1)        # 图纸页（第 0 页）原图仍在
        self.assertGreater(_reddish_px_count(pdf_out, 0), 100)      # 图纸页译文用醒目红色叠加上去了
        self.assertIn("OCR", out["text"])                          # 给用户的话点明图纸页走了 OCR

    def test_mixed_pdf_textonly_model_translates_text_keeps_figure_honest(self):
        """混排 + 当前模型不识图（纯文本如 DeepSeek）：文字页照常就地翻译交付（绝不因图纸页丢掉已翻好的），
        图纸页没法 OCR、原样保留、并如实点明「要切换识图模型（在线视觉模型，或本地 Ollama 识图模型）」
        ——绝不静默漏翻、绝不白跑 OCR。（本地 Qwen-VL 已移除，OCR 后端只剩两层。）"""
        p = tools._stash_pdf_bytes("混排.pdf", _data_url(_mixed_pdf()))
        tools._register_uploaded_pdf("混排.pdf", p)
        tools._CHAT_PROVIDERS = [{"model": "deepseek-chat", "baseURL": "http://x", "apiKey": "y"}]
        vision_called = []
        with mock.patch("owlagent_engine.digest._vision_describe",
                        lambda *a, **k: vision_called.append(a) or ""), \
             mock.patch("owlagent_engine.digest._summarize", _fake_summarize_lines):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, dict)                           # 文字页翻好了 → 仍出文件
        pdf_out = base64.b64decode(out["side"]["file"]["b64"])
        self.assertIn("你好世界合同", _extract_text(pdf_out, 1))    # 文字页照常翻译交付
        self.assertEqual(vision_called, [])                        # 确定不识图 → 不对图纸页白跑 OCR
        self.assertIn("识图", out["text"])                         # 如实点明图纸页要切换识图模型

    def test_mixed_pdf_vision_model_ocr_finds_nothing_stays_honest(self):
        """混排 + 当前模型**能**识图、但识图模型在图纸页**没认出任何文字**（返回空）：
        绝不能编造「已 OCR 叠加」的战果（用户最硬的红线＝不能编造）——文字页照常翻译交付，
        图纸页原样保留、如实说「原样保留」，不谎称识图成功、也不叫用户去换识图模型（他本来就有）。"""
        p = tools._stash_pdf_bytes("混排.pdf", _data_url(_mixed_pdf()))
        tools._register_uploaded_pdf("混排.pdf", p)
        tools._CHAT_PROVIDERS = [{"model": "gpt-4o", "baseURL": "http://x", "apiKey": "y"}]  # 能识图
        vision_called = []
        with mock.patch("owlagent_engine.digest._vision_describe",
                        lambda *a, **k: vision_called.append(a) or "[]"), \
             mock.patch("owlagent_engine.digest._summarize", _fake_summarize_lines):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文"})
        self.assertIsInstance(out, dict)
        pdf_out = base64.b64decode(out["side"]["file"]["b64"])
        self.assertIn("你好世界合同", _extract_text(pdf_out, 1))    # 文字页照常翻译交付（绝不因图纸页丢翻好的）
        self.assertGreaterEqual(_image_count(pdf_out, 0), 1)        # 图纸页原图仍在、未动
        self.assertNotEqual(vision_called, [])                      # 识图模型确实被试过（不是跳过、是真没认出）
        self.assertNotIn("OCR", out["text"])                       # 没认出 → 绝不编造「已 OCR 叠加」的战果
        self.assertIn("原样保留", out["text"])                     # 如实说图纸页原样保留
        self.assertNotIn("识图", out["text"])                      # 他本来就有识图模型 → 不叫他去换

    def test_explicit_source_path_translates(self):
        raw = _pdf_with(["Hello World Contract"])
        # 写一份 PDF 到受管根，用相对路径喂 source_path
        target_pdf = os.path.join(self._tmp, "doc.pdf")
        with open(target_pdf, "wb") as fh:
            fh.write(raw)
        tools._CHAT_PROVIDERS = [{"x": 1}]
        with mock.patch("owlagent_engine.digest._summarize", _fake_summarize_lines):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文", "source_path": "doc.pdf"})
        self.assertIsInstance(out, dict)
        txt = _extract_text(base64.b64decode(out["side"]["file"]["b64"]))
        self.assertIn("你好世界合同", txt)

    def test_source_path_bare_displayname_matches_upload(self):
        """模型照附件显示名给 source_path=「1.pdf」（真身落在 _pending_uploads/1_<指纹>.pdf）→ 按名兜中、照译。"""
        raw = _pdf_with(["Hello World Contract"])
        p = tools._stash_pdf_bytes("1.pdf", _data_url(raw))
        tools._register_uploaded_pdf("1.pdf", p)
        self.assertNotEqual(os.path.basename(p).lower(), "1.pdf")  # 落盘名带了内容指纹，跟显示名对不上
        tools._CHAT_PROVIDERS = [{"x": 1}]
        with mock.patch("owlagent_engine.digest._summarize", _fake_summarize_lines):
            out = tools.tool_translate_pdf_keep_layout({"target": "中文", "source_path": "1.pdf"})
        self.assertIsInstance(out, dict)  # 没白报"文件不存在"
        txt = _extract_text(base64.b64decode(out["side"]["file"]["b64"]))
        self.assertIn("你好世界合同", txt)

    def test_source_path_unknown_name_still_errors(self):
        """给了个谁都对不上的名 + 没那个文件 → 如实报"文件不存在"（绝不张冠李戴拿别的 PDF 顶上）。"""
        p = tools._stash_pdf_bytes("合同.pdf", _data_url(_pdf_with(["X"])))
        tools._register_uploaded_pdf("合同.pdf", p)
        tools._CHAT_PROVIDERS = [{"x": 1}]
        out = tools.tool_translate_pdf_keep_layout({"target": "中文", "source_path": "不相干.pdf"})
        self.assertIsInstance(out, str)
        self.assertIn("不存在", out)

    def test_match_by_name_most_recent_first(self):
        """同显示名上传多次 → 按名兜以最近一次为准（最近上传优先）。"""
        p1 = tools._stash_pdf_bytes("a.pdf", _data_url(_pdf_with(["First AAA"])))
        p2 = tools._stash_pdf_bytes("a.pdf", _data_url(_pdf_with(["Second BBB different"])))
        tools._register_uploaded_pdf("a.pdf", p1)
        tools._register_uploaded_pdf("a.pdf", p2)
        rec = tools._match_uploaded_pdf_by_name("a.pdf")
        self.assertEqual(rec["path"], p2)  # 最近上传的那份


if __name__ == "__main__":
    unittest.main()
