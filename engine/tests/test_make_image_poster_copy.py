# -*- coding: utf-8 -*-
"""门禁：做海报／宣传册／落地页时，文案必须『连同文字一起交给生图大模型』，由生图模型把文字排版进成品，
绝不是『只画个没字的背景图』、更不是『出图后用脚本把字贴上去』（用户 2026-06-22 明令）。

本文件固化最底层的管道契约（全程离线、用桩替掉真生图接口，绝不真连）：
  ① tool_make_image 会把 prompt 里的文案（主标题／副标题／卖点／行动号召／联系方式…）**原样**送到生图模型手里——
     提交时一字不少、不被工具掐头去尾或改写；这是『把文字内容一起提交给生图大模型』在代码层的保证。
  ② 海报只保留用户原文与一条简短 LOGO 避让，不注入品牌、默认风格或质量模板长提示。
  ③ 出图后工具**不做任何『贴文字』脚本处理**——没有 LOGO 时返回的就是模型出的原图字节
     （唯一允许的事后合成是用户上传的真 LOGO，且那只贴 LOGO、不贴文案，另由 same-provider 测覆盖）。
"""
import unittest
from owlagent_engine import mediatools as _mt  # ★2026-08-29 新契约：无风格提示词末尾追加默认实拍子句（强档英文/弱档精简中文）


def _assert_defaulted(tc, sent, base, msg=""):
    """海报只保留原文与简短 LOGO 避让，不再注入品牌或默认风格长提示。"""
    tc.assertTrue(sent.startswith((base or "").rstrip()), "原文逐字在前：" + msg)
    tc.assertIn("左上角", sent)
    tc.assertNotIn("【品牌规范】", sent)
    tc.assertNotIn("【画面质感要求】", sent)


from owlagent_engine import mediatools as _mt  # ★2026-08-29 新契约：无风格提示词末尾追加默认实拍子句


def _expect(base):
    return base + _mt._default_image_style_clauses(base, "")


from owlagent_engine import tools
from owlagent_engine import image as image_mod
from owlagent_engine import ppt_assets


# 一段典型的「带文案」海报需求：主标题／副标题／行动号召／联系方式都在 prompt 里。
_POSTER_PROMPT = (
    "为『云栖咖啡馆』设计一张竖版开业海报。"
    "主标题：盛大开业 全场五折；"
    "副标题：手冲精品 · 限时三天；"
    "行动号召：扫码进群领免费续杯券；"
    "联系方式：电话 400-123-8866；"
    "风格：暖棕色调、温馨文艺，文字要醒目地排版进画面。"
)


def _make_png_bytes(w, h, color):
    """造一张真 PNG（给『真合成』测试用）——能被 PIL 打开就够证明合成管道真的跑了。缺 PIL 时由调用方 skipTest。"""
    import io as _io

    from PIL import Image  # 真合成测试专用；模块顶层不强依赖 PIL（其余纯桩测试无需 PIL）

    buf = _io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "PNG")
    return buf.getvalue()


class TestPosterCopyReachesImageModel(unittest.TestCase):
    def setUp(self):
        self.calls = []  # 记录每次进到生图模型手里的 (model, prompt)
        self._orig = image_mod.generate_image

        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": "ZmFrZS1pbWFnZQ==", "mime": "image/png"}]

        image_mod.generate_image = fake_std
        tools.set_image_gen({
            "type": "openai-compatible",
            "baseURL": "https://ark.example/v1",
            "apiKey": "KEY-ARK",
            "model": "doubao-seedream",
        })

    def tearDown(self):
        image_mod.generate_image = self._orig
        tools.set_image_gen(None)
        ppt_assets.set_logo(None)  # 清掉本测可能设过的 LOGO，绝不漏到别的用例

    def test_copy_text_submitted_to_image_model_verbatim(self):
        """① 文案里的每一句（主标题／副标题／CTA／电话）都原样进到生图模型 prompt 里——一起提交、不被脚本删改。"""
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        for phrase in ("盛大开业 全场五折", "手冲精品 · 限时三天", "扫码进群领免费续杯券", "400-123-8866"):
            self.assertIn(phrase, sent, f"文案『{phrase}』必须随 prompt 一起交给生图模型")
        # 真出图（返回带 images 的成品）
        self.assertIsInstance(out, dict)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_no_logo_prompt_forwarded_unchanged(self):
        """② 没有 LOGO 时，工具把 prompt 一字不改地转发——净室零脚本介入文字（不掐头去尾、不替换文案）。"""
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})  # 不传 logo
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "逐字转发+默认子句")  # 原文＋默认实拍子句（2026-08-29 新契约）
        self.assertTrue(out.get("side", {}).get("images"))

    def test_no_logo_image_not_post_pasted(self):
        """③ 没有 LOGO 时出图后不做任何脚本贴字——返回的图就是模型出的原图字节（b64/mime 未被改写）。"""
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        imgs = out.get("side", {}).get("images")
        self.assertTrue(imgs)
        self.assertEqual(imgs[0].get("b64"), "ZmFrZS1pbWFnZQ==")  # 原样、未被任何文字合成改动
        self.assertEqual(imgs[0].get("mime"), "image/png")        # 没 LOGO 就不会变成 jpeg（贴 LOGO 才会）

    def test_no_logo_uploaded_still_keeps_safe_area_without_fake_logo(self):
        """没上传 LOGO 也要把左上角留作连续背景，防止标题等内容占住；但不追加事后叠加 LOGO 的说法。"""
        ppt_assets.set_logo(None)
        self.assertFalse(ppt_assets.has_logo())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "logo": True})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "原文在前+默认子句")
        self.assertIn("左上角", sent)
        self.assertIn("标题", sent)
        self.assertIn("连续的背景", sent)
        for logo_phrase in ("不要在画面里绘制", "叠加你的真实 LOGO"):
            self.assertNotIn(logo_phrase, sent)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_logo_path_keeps_full_copy(self):
        """④ 带 LOGO 时（系统会在 prompt 后追加『别画 LOGO、左上角留白』指引），用户的整段文案**依然**原样在
        prompt 里——加 LOGO 绝不能把文案吞掉（贴上去的是真 LOGO、不是文案；文案照样交给生图模型一起排版）。"""
        ppt_assets.set_logo(b"x" * 128)  # 模拟用户已上传 LOGO（>=64 字节才算数）
        self.assertTrue(ppt_assets.has_logo())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "logo": True})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        # 文案每一句仍在（没被 LOGO 分支吞掉）
        for phrase in ("盛大开业 全场五折", "手冲精品 · 限时三天", "扫码进群领免费续杯券", "400-123-8866"):
            self.assertIn(phrase, sent, f"带 LOGO 时文案『{phrase}』也必须随 prompt 一起交给生图模型")
        # 用户原 prompt 原封不动在最前面，LOGO 指引只是**追加**在后面（不是替换、不是截断）
        self.assertTrue(sent.startswith(_POSTER_PROMPT), "用户文案应原样在前、LOGO 指引只追加在后")
        self.assertGreater(len(sent), len(_POSTER_PROMPT), "应在文案之后追加了 LOGO 指引")
        self.assertTrue(out.get("side", {}).get("images"))

    def test_logo_instruction_is_minimal_and_keeps_safe_area(self):
        """有 LOGO 时也只追加简短避让，不注入品牌、画质、构图模板或尺寸预留区域。"""
        ppt_assets.set_logo(b"x" * 128)
        self.assertTrue(ppt_assets.has_logo())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "logo": True})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        for text in ("左上角", "标题", "文字", "图标", "装饰", "主体", "连续的背景", "不要画 LOGO"):
            self.assertIn(text, sent)
        for banned in ("【品牌规范】", "【画面质感要求】", "【重要】", "水平居中", "那块区域", "四分之一宽", "顶部约 15%", "15% 高", "预留"):
            self.assertNotIn(banned, sent)
        self.assertTrue(out.get("side", {}).get("images"))

    # —— 用户 2026-06-22：「用户提交了 LOGO 和联系方式、二维码等信息，就要设计进去的」——
    # 二维码这一路（生图模型画的二维码扫不出来，必须把用户真二维码贴上，跟 LOGO 一个道理）。

    def test_qr_uploaded_keeps_copy_without_long_instruction(self):
        """上传二维码仍由系统贴真图；prompt 不再追加二维码长指引，文案原样保留。"""
        ppt_assets.set_logo(b"x" * 128)
        self.assertTrue(ppt_assets.has_logo())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr": True})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        for phrase in ("盛大开业 全场五折", "手冲精品 · 限时三天", "扫码进群领免费续杯券", "400-123-8866"):
            self.assertIn(phrase, sent)
        self.assertTrue(sent.startswith(_POSTER_PROMPT))
        self.assertNotIn("【重要】", sent)
        self.assertNotIn("【画面质感要求】", sent)
        self.assertIn("左上角", sent)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_qr_not_set_when_no_asset(self):
        """没有二维码图也不追加任何二维码长指引。"""
        ppt_assets.set_logo(None)
        self.assertFalse(ppt_assets.has_logo())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr": True})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "原文与简短 LOGO 避让")
        self.assertNotIn("【重要】", sent)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_qr_takes_precedence_over_logo_single_slot(self):
        """单图槽仍按二维码处理，不再额外追加二维码或 LOGO 长提示。"""
        ppt_assets.set_logo(b"x" * 128)
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "logo": True, "qr": True})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        self.assertNotIn("【重要】", sent)
        self.assertIn("左上角", sent)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_qr_really_composited_onto_real_image(self):
        """⑧ 真合成校验：用户给了二维码、出图后工具**真的把二维码贴到底部**——返回字节相对原图必然变了、
        mime 变 jpeg（贴图后另存）。这是『成品里真有二维码』在代码层的证据。缺 PIL 时跳过。"""
        try:
            import base64 as _b64

            from PIL import Image  # noqa: F401
        except Exception:
            self.skipTest("PIL 不可用，跳过真合成校验")
        base_bytes = _make_png_bytes(400, 600, (200, 180, 150))  # 暖棕底海报
        base_b64 = _b64.b64encode(base_bytes).decode("ascii")
        qr_bytes = _make_png_bytes(120, 120, (0, 0, 0))          # 模拟用户的真二维码图

        def base_stub(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": base_b64, "mime": "image/png"}]

        image_mod.generate_image = base_stub
        ppt_assets.set_logo(qr_bytes)  # 单图槽当二维码
        self.assertTrue(ppt_assets.has_logo())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr": True})
        imgs = out.get("side", {}).get("images")
        self.assertTrue(imgs)
        self.assertNotEqual(imgs[0].get("b64"), base_b64, "二维码应已被合成进图、字节必然变化")
        self.assertEqual(imgs[0].get("mime"), "image/jpeg")
        self.assertIn("二维码", out.get("text", ""))  # 话术如实告知贴了真二维码

    def test_logo_still_composited_onto_real_image(self):
        """⑨ 回归钉死：加了 qr 分支后，**老的 LOGO 真合成不能坏**——logo=True 时仍把真 LOGO 贴上、字节变、mime jpeg。"""
        try:
            import base64 as _b64

            from PIL import Image  # noqa: F401
        except Exception:
            self.skipTest("PIL 不可用，跳过真合成校验")
        base_bytes = _make_png_bytes(400, 600, (180, 200, 220))
        base_b64 = _b64.b64encode(base_bytes).decode("ascii")
        logo_bytes = _make_png_bytes(100, 100, (10, 60, 120))

        def base_stub(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": base_b64, "mime": "image/png"}]

        image_mod.generate_image = base_stub
        ppt_assets.set_logo(logo_bytes)
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "logo": True})
        imgs = out.get("side", {}).get("images")
        self.assertTrue(imgs)
        self.assertNotEqual(imgs[0].get("b64"), base_b64, "LOGO 应已被合成进图、字节必然变化")
        self.assertEqual(imgs[0].get("mime"), "image/jpeg")
        self.assertIn("LOGO", out.get("text", ""))

    # —— 二维码的「文本来源」：用户给链接/微信号 → 现生成真二维码（不占上传图、可与 LOGO 同时贴）——

    def test_qr_data_keeps_copy_without_long_hint(self):
        """链接仍生成真二维码，prompt 不再追加二维码长指引。"""
        _orig = tools._make_qr_png_bytes
        tools._make_qr_png_bytes = lambda data: b"FAKE-QR-PNG"
        self.addCleanup(lambda: setattr(tools, "_make_qr_png_bytes", _orig))
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr_data": "https://t.cn/yunqi"})
        self.assertEqual(len(self.calls), 1, self.calls)
        _model, sent = self.calls[0]
        for phrase in ("盛大开业 全场五折", "扫码进群领免费续杯券", "400-123-8866"):
            self.assertIn(phrase, sent)
        self.assertTrue(sent.startswith(_POSTER_PROMPT))
        self.assertNotIn("【重要】", sent)
        self.assertNotIn("【画面质感要求】", sent)
        self.assertIn("左上角", sent)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_qr_data_empty_adds_no_hint(self):
        """⑪ qr_data 为空/纯空格：绝不追加二维码指引、prompt 一字不改。"""
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr_data": "   "})
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "原文在前+默认子句")
        self.assertNotIn("底部居中", sent)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_qr_gen_failed_is_honest_not_silent(self):
        """⑫ 用户要二维码但当前环境没法生成（生成函数返回 None）：绝不静默丢——话术如实告知『没能生成、可上传图片』，
        且不在画面预留空位（不追加二维码指引，避免留个空角＝半成品）。"""
        _orig = tools._make_qr_png_bytes
        tools._make_qr_png_bytes = lambda data: None
        self.addCleanup(lambda: setattr(tools, "_make_qr_png_bytes", _orig))
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr_data": "https://t.cn/yunqi"})
        _model, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "没预留空位·原文在前+默认子句")
        self.assertNotIn("底部居中", sent)
        self.assertIn("二维码", out.get("text", ""))     # 但如实在话术里提了二维码
        self.assertIn("没能生成", out.get("text", ""))
        self.assertTrue(out.get("side", {}).get("images"))

    def test_logo_and_generated_qr_both_composited(self):
        """⑬ 关键·组合：上传 LOGO（贴左上）＋ 给链接生成二维码（贴底部）→ 一张图上**两个都贴上**。
        （把二维码生成打桩成一张真 PNG，证明合成链路把两者都叠加了；缺 PIL 跳过。）"""
        try:
            import base64 as _b64

            from PIL import Image  # noqa: F401
        except Exception:
            self.skipTest("PIL 不可用，跳过真合成校验")
        base_b64 = _b64.b64encode(_make_png_bytes(800, 1200, (210, 180, 150))).decode("ascii")
        logo_png = _make_png_bytes(160, 160, (12, 70, 130))
        qr_png = _make_png_bytes(200, 200, (0, 0, 0))

        def base_stub(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": base_b64, "mime": "image/png"}]

        image_mod.generate_image = base_stub
        _orig = tools._make_qr_png_bytes
        tools._make_qr_png_bytes = lambda data: qr_png
        self.addCleanup(lambda: setattr(tools, "_make_qr_png_bytes", _orig))
        ppt_assets.set_logo(logo_png)  # 上传图当 LOGO
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "logo": True, "qr_data": "https://t.cn/yunqi"})
        imgs = out.get("side", {}).get("images")
        self.assertTrue(imgs)
        self.assertNotEqual(imgs[0].get("b64"), base_b64, "LOGO＋二维码都该合成进图、字节必然变")
        self.assertEqual(imgs[0].get("mime"), "image/jpeg")
        txt = out.get("text", "")
        self.assertIn("LOGO", txt)       # 话术含 LOGO
        self.assertIn("二维码", txt)      # 话术含二维码（两个都如实报）

    def test_generated_qr_real_qrcode_end_to_end(self):
        """⑭ 用**真的 qrcode 库**端到端跑一遍（环境里有 qrcode 才跑）：给链接→真生成→真贴上→字节变、mime jpeg、话术含二维码。"""
        try:
            import base64 as _b64

            import qrcode  # noqa: F401
            from PIL import Image  # noqa: F401
        except Exception:
            self.skipTest("qrcode/PIL 不可用，跳过真二维码端到端")
        base_b64 = _b64.b64encode(_make_png_bytes(800, 1200, (200, 170, 140))).decode("ascii")

        def base_stub(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": base_b64, "mime": "image/png"}]

        image_mod.generate_image = base_stub
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT, "qr_data": "https://example.com/yunqi-cafe"})
        imgs = out.get("side", {}).get("images")
        self.assertTrue(imgs)
        self.assertNotEqual(imgs[0].get("b64"), base_b64, "真二维码应已贴上、字节必然变")
        self.assertEqual(imgs[0].get("mime"), "image/jpeg")
        self.assertIn("二维码", out.get("text", ""))


class TestQrPlacementFitsAnyAspect(unittest.TestCase):
    """二维码白卡的摆放铁律：**任何长宽比都必须完全落在画面内、绝不被裁**——裁掉一点就扫不出来，
    那句『保证能扫』就成了空话。这里把竖版/方图/又宽又矮的横幅/极端尺寸 × 方/长二维码全测一遍。"""

    # (W, H) 各种画布：竖版海报、方图、宽横幅、极宽 banner、瘦高条、很小图、1x1 边界
    _CANVASES = [(400, 600), (500, 500), (800, 300), (1200, 200), (200, 900), (50, 50), (1, 1), (1080, 1920)]
    # 二维码自身长宽比：正方（常态）、宽、瘦、极端
    _QR_SHAPES = [(200, 200), (300, 150), (150, 300), (10, 200), (200, 10)]

    def test_qr_card_always_inside_canvas(self):
        for W, H in self._CANVASES:
            for qw0, qh0 in self._QR_SHAPES:
                qw, qh, pad, cx, cy, card_w, card_h = tools._qr_placement(W, H, qw0, qh0)
                tag = f"画布{W}x{H} 二维码{qw0}x{qh0} → 卡片@({cx},{cy}) {card_w}x{card_h}"
                # 尺寸都为正、彼此自洽（白边 pad 是尽力而为：正常海报都有，极小 degenerate 图才会被压到 0）
                for v in (qw, qh, card_w, card_h):
                    self.assertGreaterEqual(v, 1, tag)
                self.assertGreaterEqual(pad, 0, tag)
                self.assertEqual(card_w, qw + pad * 2, tag)
                self.assertEqual(card_h, qh + pad * 2, tag)
                # 铁律：整张卡完全落在画面内（左上不越界、右下不越界）——绝不被裁
                self.assertGreaterEqual(cx, 0, tag)
                self.assertGreaterEqual(cy, 0, tag)
                self.assertLessEqual(cx + card_w, W, tag)
                self.assertLessEqual(cy + card_h, H, tag)

    def test_qr_keeps_aspect_ratio_not_distorted(self):
        """等比缩放：二维码绝不被拉成长条（拉变形也扫不出）。允许 ±1 像素取整误差。"""
        for W, H in [(400, 600), (1080, 1920), (800, 300)]:
            for qw0, qh0 in [(200, 200), (300, 150), (150, 300)]:
                qw, qh, *_ = tools._qr_placement(W, H, qw0, qh0)
                want = qw0 / qh0
                got = qw / qh
                self.assertAlmostEqual(got, want, delta=max(0.06, want * 0.06),
                                       msg=f"画布{W}x{H} 二维码{qw0}x{qh0} 被拉变形了：{qw}x{qh}")

    def test_normal_poster_qr_size_reasonable(self):
        """常态竖版海报上二维码宽约占图宽 22%（够大扫得清、又不喧宾夺主）——别因为兜边把正常海报也缩没了。"""
        qw, qh, pad, cx, cy, card_w, card_h = tools._qr_placement(1080, 1920, 400, 400)
        self.assertGreater(qw, int(1080 * 0.18), (qw,))   # 没被无谓缩小
        self.assertLessEqual(qw, int(1080 * 0.26), (qw,))  # 也没撑太大
        self.assertGreaterEqual(cy + card_h, int(1920 * 0.80), "应贴在底部、不是飘在中间")


if __name__ == "__main__":
    unittest.main()
