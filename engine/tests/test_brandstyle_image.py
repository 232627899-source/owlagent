# -*- coding: utf-8 -*-
"""门禁（模块 E·§7.3/§7.4/§7.5）：出图(make_image)一处装配品牌风格 + 来源水印。

钉死：
  · 品牌关 / 后端没下发 brandStyle → 不贴 LOGO、不加水印、无声明；海报只保留原文与简短 LOGO 避让；
  · 品牌开 + 设计类提示词(海报/封面…) → 不注入品牌长提示，标准 LOGO 仍自动合成并如实声明；
  · 品牌开 + **非设计**提示词(画只猫) → 一律不套品牌（§7.4 判不准宁可不套、不破坏非设计任务）；
  · 标准 LOGO：设计类出图自动贴品牌标准 LOGO（无需模型 logo=true）；非设计出图绝不自动贴；
  · 来源水印(§7.5)：独立开关、默认关；开了给**任何**出图（含画只猫）叠浅色水印——与品牌主题相互独立。
全程离线（桩替真生图接口）。真合成校验需 PIL，缺则 skip。
"""
import base64
import unittest
from owlagent_engine import mediatools as _mt


def _assert_defaulted(tc, sent, base, msg=""):
    """海报只保留原文与简短 LOGO 避让，不再注入品牌或默认风格长提示。"""
    tc.assertTrue(sent.startswith((base or "").rstrip()), "原文逐字在前：" + msg)
    tc.assertIn("左上角", sent)
    tc.assertNotIn("【品牌规范】", sent)
    tc.assertNotIn("【画面质感要求】", sent)



from owlagent_engine import tools
from owlagent_engine import image as image_mod
from owlagent_engine import ppt_assets
from owlagent_engine import brandstyle


_POSTER_PROMPT = "为『云栖咖啡馆』设计一张竖版开业海报，暖棕色调、温馨文艺，文字醒目排版进画面。"
_CAT_PROMPT = "画一只在窗台上晒太阳的橘猫，写实风格、自然光。"  # 不含任何设计关键词 → 非设计类

_BRAND_CFG = {
    "enabled": True,
    "colors": {"deep": "#163A7A", "brand": "#1E4A92", "gold": "#F2B91F"},
    "fonts": {"zh": "思源黑体", "en": "Montserrat"},
    "tone": "稳重专业、值得信赖",
    "voice": "云栖科技 · 让智能触手可及",
    "forbidden": ["低俗", "夸大宣传"],
}


def _png(w, h, color):
    import io as _io

    from PIL import Image

    buf = _io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, "PNG")
    return buf.getvalue()


def _has_pil():
    try:
        from PIL import Image  # noqa: F401
        return True
    except Exception:
        return False


class TestBrandImage(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._orig = image_mod.generate_image

        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": "ZmFrZS1pbWFnZQ==", "mime": "image/png"}]  # 默认假图（仅验 prompt 装配）

        image_mod.generate_image = fake_std
        tools.set_image_gen({
            "type": "openai-compatible", "baseURL": "https://ark.example/v1",
            "apiKey": "K", "model": "doubao-seedream",
        })

    def tearDown(self):
        image_mod.generate_image = self._orig
        tools.set_image_gen(None)
        ppt_assets.set_logo(None)
        brandstyle.set_brand_style(None)  # 复位品牌状态，绝不漏到别的用例

    def _real_png_stub(self, b64):
        def stub(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.calls.append((model, prompt))
            return [{"b64": b64, "mime": "image/png"}]
        image_mod.generate_image = stub

    # —— 零回归：品牌关 ——
    def test_brand_off_zero_regression(self):
        brandstyle.set_brand_style(None)  # 后端没下发
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        _m, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "品牌关·原文在前+默认子句")
        self.assertNotIn("品牌规范", sent)
        self.assertNotIn("已自动套用品牌风格", out.get("text", ""))
        self.assertEqual(out["side"]["images"][0]["b64"], "ZmFrZS1pbWFnZQ==")  # 图字节未动
        self.assertEqual(out["side"]["images"][0]["mime"], "image/png")

    def test_brand_enabled_but_off_flag_zero_regression(self):
        brandstyle.set_brand_style({**_BRAND_CFG, "enabled": False})
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        _m, sent = self.calls[0]
        _assert_defaulted(self, sent, _POSTER_PROMPT, "原文在前+默认子句")
        self.assertNotIn("已自动套用品牌风格", out.get("text", ""))

    def test_brand_design_keeps_prompt_minimal(self):
        brandstyle.set_brand_style(_BRAND_CFG)
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        _m, sent = self.calls[0]
        self.assertTrue(sent.startswith(_POSTER_PROMPT))
        self.assertNotIn("【品牌规范】", sent)
        self.assertNotIn("#1E4A92", sent)
        self.assertNotIn("稳重专业", sent)
        self.assertNotIn("【画面质感要求】", sent)
        self.assertIn("左上角", sent)
        self.assertNotIn("已自动套用品牌风格", out.get("text", ""), "没自动合成品牌 LOGO 时不额外声明")

    # —— §7.4：品牌开 + 非设计 → 一律不套 ——
    def test_brand_on_non_design_not_applied(self):
        brandstyle.set_brand_style(_BRAND_CFG)
        out = tools.tool_make_image({"prompt": _CAT_PROMPT})
        _m, sent = self.calls[0]
        self.assertEqual(sent, _CAT_PROMPT)  # 写实风格=已指定 → 无默认子句·逐字转发
        self.assertNotIn("品牌规范", sent)
        self.assertNotIn("已自动套用品牌风格", out.get("text", ""))

    # —— §7.5：来源水印独立、默认关 ——
    def test_watermark_off_no_change(self):
        brandstyle.set_brand_style(_BRAND_CFG)                 # 主题开、但没配水印
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        self.assertNotIn("来源水印", out.get("text", ""))
        self.assertEqual(out["side"]["images"][0]["b64"], "ZmFrZS1pbWFnZQ==")  # 没水印 → 图字节未动

    def test_watermark_on_composites_real(self):
        if not _has_pil():
            self.skipTest("PIL 不可用")
        base_b64 = base64.b64encode(_png(800, 1200, (210, 180, 150))).decode("ascii")
        self._real_png_stub(base_b64)
        brandstyle.set_brand_style({**_BRAND_CFG, "sourceWatermark": {
            "enabled": True, "text": "云栖科技出品", "position": "br", "opacity": 0.2}})
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        img = out["side"]["images"][0]
        self.assertNotEqual(img["b64"], base_b64, "水印应已叠加、字节必然变")
        self.assertEqual(img["mime"], "image/jpeg")
        self.assertIn("来源水印", out.get("text", ""))

    def test_watermark_independent_applies_to_non_design(self):
        """水印与品牌主题相互独立：画只猫（非设计、不染品牌色）+ 水印开 → 仍叠水印，但 prompt 不加品牌子句、无品牌声明。"""
        if not _has_pil():
            self.skipTest("PIL 不可用")
        base_b64 = base64.b64encode(_png(600, 600, (120, 120, 120))).decode("ascii")
        self._real_png_stub(base_b64)
        brandstyle.set_brand_style({**_BRAND_CFG, "sourceWatermark": {
            "enabled": True, "text": "AI 生成", "position": "tl", "opacity": 0.18}})
        out = tools.tool_make_image({"prompt": _CAT_PROMPT})
        _m, sent = self.calls[0]
        self.assertEqual(sent, _CAT_PROMPT)  # 写实风格=已指定（非设计不加品牌·也无默认子句）
        self.assertNotIn("已自动套用品牌风格", out.get("text", ""))
        self.assertNotEqual(out["side"]["images"][0]["b64"], base_b64, "水印仍应叠加（独立于品牌主题）")
        self.assertIn("来源水印", out.get("text", ""))

    # —— §7.3：设计类出图自动用品牌标准 LOGO（无需模型 logo=true）——
    def test_brand_standard_logo_auto_on_design(self):
        if not _has_pil():
            self.skipTest("PIL 不可用")
        base_b64 = base64.b64encode(_png(800, 1200, (210, 180, 150))).decode("ascii")
        self._real_png_stub(base_b64)
        logo_png = _png(120, 120, (12, 70, 130))
        # 复刻 cli 接线：注入含标准 LOGO 的品牌配置 → 推进 ppt_assets LOGO 通道 → 标记是品牌 LOGO
        brandstyle.set_brand_style({**_BRAND_CFG, "logoB64": base64.b64encode(logo_png).decode("ascii")})
        self.assertTrue(brandstyle.has_logo())
        ppt_assets.set_logo(brandstyle.logo_bytes())
        brandstyle.mark_logo_pushed(True)
        # 设计类出图，且**没传 logo=true** → 仍应自动贴品牌标准 LOGO
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})
        _m, sent = self.calls[0]
        self.assertNotIn("【品牌规范】", sent)                     # 不注入品牌长提示
        self.assertIn("左上角", sent)                          # LOGO 占位指引在（自动启用了 LOGO 分支）
        img = out["side"]["images"][0]
        self.assertNotEqual(img["b64"], base_b64, "品牌标准 LOGO 应已自动合成、字节必然变")
        self.assertEqual(img["mime"], "image/jpeg")
        self.assertIn("品牌标准 LOGO", out.get("text", ""))    # 话术如实告知用的是品牌标准 LOGO
        self.assertIn("已自动套用品牌风格", out.get("text", ""))

    def test_brand_standard_logo_not_auto_on_non_design(self):
        """非设计出图（画只猫）即便有品牌标准 LOGO 也绝不自动贴（§7.4 不破坏非设计任务）。"""
        if not _has_pil():
            self.skipTest("PIL 不可用")
        base_b64 = base64.b64encode(_png(600, 600, (120, 120, 120))).decode("ascii")
        self._real_png_stub(base_b64)
        logo_png = _png(120, 120, (12, 70, 130))
        brandstyle.set_brand_style({**_BRAND_CFG, "logoB64": base64.b64encode(logo_png).decode("ascii")})
        ppt_assets.set_logo(brandstyle.logo_bytes())
        brandstyle.mark_logo_pushed(True)
        out = tools.tool_make_image({"prompt": _CAT_PROMPT})
        self.assertEqual(out["side"]["images"][0]["b64"], base_b64, "非设计图：LOGO 不该自动合成、字节不变")
        self.assertNotIn("品牌标准 LOGO", out.get("text", ""))

    # —— 用户 2026-07-05 真机根因：批量「设计100张…完全不同风格海报」里，对话模型给**单张**写的 prompt
    #     偶尔没带「海报」字样 → 单看那张判成非设计 → 那几张漏套品牌、LOGO 中途没放上。
    #     修复：本轮是设计/海报会话（session_design）时，每张出图都按设计类兜住 → 整批都稳定贴品牌标准 LOGO。
    _KEYWORDLESS_PROMPT = "国潮插画风格，大红与描金配色，一条盘旋的金龙腾于祥云之间，庄重喜庆。"

    def test_session_design_saves_logo_on_keywordless_poster(self):
        if not _has_pil():
            self.skipTest("PIL 不可用")
        self.assertFalse(brandstyle.is_design_image(self._KEYWORDLESS_PROMPT))  # 自证：这张单看判不出设计
        base_b64 = base64.b64encode(_png(800, 1200, (210, 180, 150))).decode("ascii")
        self._real_png_stub(base_b64)
        logo_png = _png(120, 120, (12, 70, 130))
        brandstyle.set_brand_style({**_BRAND_CFG, "logoB64": base64.b64encode(logo_png).decode("ascii")})
        ppt_assets.set_logo(brandstyle.logo_bytes())
        brandstyle.mark_logo_pushed(True)
        brandstyle.set_session_design(True)  # 复刻 cli：本轮是「设计100张海报」会话
        out = tools.tool_make_image({"prompt": self._KEYWORDLESS_PROMPT})
        _m, sent = self.calls[0]
        self.assertNotIn("【品牌规范】", sent)                       # 会话级意图兜住 → 仍带 LOGO 参考
        self.assertIn("左上角", sent)                            # LOGO 分支已启用
        img = out["side"]["images"][0]
        self.assertNotEqual(img["b64"], base_b64, "本轮是海报会话 → 这张（没带设计词）也应自动贴品牌标准 LOGO")
        self.assertIn("品牌标准 LOGO", out.get("text", ""))
        self.assertIn("已自动套用品牌风格", out.get("text", ""))

    def test_keywordless_poster_no_session_zero_regression(self):
        """非设计会话（session_design=False）里，单看没带设计词的 prompt → 不套品牌、不贴 LOGO（逐字节零回归）。"""
        if not _has_pil():
            self.skipTest("PIL 不可用")
        base_b64 = base64.b64encode(_png(600, 600, (120, 120, 120))).decode("ascii")
        self._real_png_stub(base_b64)
        logo_png = _png(120, 120, (12, 70, 130))
        brandstyle.set_brand_style({**_BRAND_CFG, "logoB64": base64.b64encode(logo_png).decode("ascii")})
        ppt_assets.set_logo(brandstyle.logo_bytes())
        brandstyle.mark_logo_pushed(True)
        # 未置 session_design（默认 False，模拟"不是海报会话"）
        out = tools.tool_make_image({"prompt": self._KEYWORDLESS_PROMPT})
        _m, sent = self.calls[0]
        self.assertEqual(sent, self._KEYWORDLESS_PROMPT)          # 一字不改
        self.assertEqual(out["side"]["images"][0]["b64"], base_b64, "非设计会话 + 没带设计词 → LOGO 不该贴")

    def test_user_uploaded_logo_still_model_controlled(self):
        """用户本条上传的 LOGO（logo_is_brand=False）仍只由模型 logo=true 控制——设计类也不擅自贴用户上传图。"""
        if not _has_pil():
            self.skipTest("PIL 不可用")
        base_b64 = base64.b64encode(_png(800, 1200, (210, 180, 150))).decode("ascii")
        self._real_png_stub(base_b64)
        ppt_assets.set_logo(_png(120, 120, (12, 70, 130)))    # 用户上传 LOGO（非品牌）
        brandstyle.set_brand_style(_BRAND_CFG)                # 没标记为品牌 LOGO → logo_is_brand=False
        self.assertFalse(brandstyle.logo_is_brand())
        out = tools.tool_make_image({"prompt": _POSTER_PROMPT})  # 没传 logo=true
        self.assertEqual(out["side"]["images"][0]["b64"], base_b64, "没 logo=true、且非品牌 LOGO → 不自动贴")

    def test_brand_logo_is_style_reference_only_when_enabled(self):
        calls = []

        def stub(base_url, api_key, model, prompt, size="", timeout=180, **kwargs):
            calls.append((prompt, kwargs))
            return [{"b64": "ZmFrZS1pbWFnZQ==", "mime": "image/png"}]

        image_mod.generate_image = stub
        logo = b"x" * 128
        brandstyle.set_brand_style({**_BRAND_CFG, "logoB64": base64.b64encode(logo).decode("ascii")})
        ppt_assets.set_logo(brandstyle.logo_bytes())
        brandstyle.mark_logo_pushed(True)
        tools.tool_make_image({"prompt": _POSTER_PROMPT})
        prompt, kwargs = calls[-1]
        refs = kwargs.get("reference_images") or []
        self.assertEqual(len(refs), 1, "品牌开启时，标准 LOGO 必须作为参考图随生图请求发送")
        self.assertEqual(base64.b64decode(refs[0].split(",", 1)[1]), logo)
        self.assertIn("仅作风格参考", prompt)
        self.assertIn("自主规划", prompt)
        self.assertNotIn("【品牌规范】", prompt)

        brandstyle.set_brand_style({**_BRAND_CFG, "enabled": False, "logoB64": base64.b64encode(logo).decode("ascii")})
        tools.tool_make_image({"prompt": _POSTER_PROMPT})
        prompt, kwargs = calls[-1]
        self.assertNotIn("reference_images", kwargs, "品牌开关关闭时绝不发送 LOGO 参考图")
        self.assertNotIn("仅作风格参考", prompt)


class TestWatermarkHelper(unittest.TestCase):
    """来源水印合成器 _composite_watermark_b64：真合成 + 兜底（缺 PIL/空文字/坏输入绝不丢图）。"""

    def test_empty_or_bad_input_returns_original(self):
        self.assertEqual(tools._composite_watermark_b64("ABC", None), "ABC")
        self.assertEqual(tools._composite_watermark_b64("ABC", {"text": "  "}), "ABC")  # 空文字
        self.assertEqual(tools._composite_watermark_b64("", {"text": "x"}), "")
        self.assertEqual(tools._composite_watermark_b64("@@notb64@@", {"text": "x"}), "@@notb64@@")  # 解码失败 → 原样

    def test_real_composite_changes_bytes(self):
        if not _has_pil():
            self.skipTest("PIL 不可用")
        b64 = base64.b64encode(_png(640, 480, (200, 200, 200))).decode("ascii")
        out = tools._composite_watermark_b64(b64, {"text": "云栖科技出品", "position": "br", "opacity": 0.2})
        self.assertNotEqual(out, b64, "水印应改变图字节")
        # 产出是能被 PIL 打开的合法图
        import io as _io
        from PIL import Image
        Image.open(_io.BytesIO(base64.b64decode(out))).convert("RGB")

    def test_all_positions_ok(self):
        if not _has_pil():
            self.skipTest("PIL 不可用")
        b64 = base64.b64encode(_png(500, 500, (180, 180, 180))).decode("ascii")
        for pos in ("tl", "tr", "bl", "br", "center"):
            out = tools._composite_watermark_b64(b64, {"text": "水印A", "position": pos, "opacity": 0.15})
            self.assertNotEqual(out, b64, pos)


if __name__ == "__main__":
    unittest.main()
