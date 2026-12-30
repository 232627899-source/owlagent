# -*- coding: utf-8 -*-
"""把已有的图「设计成透明背景」＝交给生图模型按原图出透明底，不是调抠图工具
（用户 2026-09-20 真机截图：用户传了一张猫头鹰说「把这只猫头鹰设计为透明背景的」，AI 直接调了抠图工具。
  他的原话：「设计为透明背景应该用生图大模型直接设计透明背景的图片，而不是抠图，只有用户明确说抠图两个字的时候，再调用抠图工具」）。

本文件钉死（全程离线、用桩替掉真改图接口，绝不真连）：
  ① edit_image 带 background=transparent → 改图请求直接要透明底；不要时请求一个字不变；
  ② 生图模型真给了透明底 → 原样交付、标 PNG、回执说「透明背景 PNG」；没给 → 同一步本机抠图兜底并如实说；
  ③ 工具目录：改图有 background=transparent 这个参数；抠图工具的说明写明「只在用户明说抠图两个字时才用」，
     并指路到 edit_image / make_image（模型不知道的能力等于不存在）；
  ④ 两条改图路的参数：gpt-image 的 /images/edits 按官方参数带 background + output_format（dall-e 绝不带）；
     灵刻带上试、平台拒了就去掉重来。
"""
import base64
import io
import json
import unittest

from owlagent_engine import tools
from owlagent_engine import image as image_mod
from owlagent_engine import lingke as lingke_mod
from owlagent_engine import mediatools as mt
from owlagent_engine.mediaassets import image_has_alpha


def _png(w, h, transparent_bg):
    """造一张真 PNG：中间一个深色圆；背景要么全透明、要么纯白不透明。"""
    from PIL import Image, ImageDraw

    im = Image.new("RGBA", (w, h), (0, 0, 0, 0) if transparent_bg else (255, 255, 255, 255))
    ImageDraw.Draw(im).ellipse([w // 4, h // 4, w * 3 // 4, h * 3 // 4], fill=(30, 40, 90, 255))
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class _Base(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._orig = image_mod.edit_image
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://img.example/v1", "apiKey": "K", "model": "gpt-image-1"})
        tools.set_conv_images([{"b64": _png(64, 48, transparent_bg=False), "mime": "image/png"}])  # 用户上传的原图

    def tearDown(self):
        image_mod.edit_image = self._orig
        tools.set_image_gen(None)
        tools.set_conv_images([])
        tools.set_video_sources([])

    def fake_returning(self, b64):
        def fake(base_url, api_key, model, prompt, image_b64, image_mime="image/png", size="", timeout=180, **kw):
            self.calls.append({"model": model, "kw": kw, "src": image_b64})
            return [{"b64": b64, "mime": "image/png"}]

        image_mod.edit_image = fake


class TestEditTransparent(_Base):
    def test_native_transparent_kept(self):
        self.fake_returning(_png(64, 48, transparent_bg=True))
        r = mt.tool_edit_image({"prompt": "保持造型与配色，背景改成透明", "background": "transparent"})
        self.assertEqual(self.calls[0]["kw"].get("background"), "transparent", "改图请求直接要透明底")
        out = r["side"]["images"][0]
        self.assertTrue(image_has_alpha(out["b64"]), "模型给的透明底原样保住")
        self.assertEqual(out["mime"], "image/png")
        self.assertIn("透明背景 PNG", r["text"])
        self.assertNotIn("本机抠", r["text"], "模型自己给了透明底就不说抠图")
        self.assertEqual(tools._CONV_IMAGES[-1]["from"], "ai", "改好的图登记进本轮图片池（接着改 / 做视频用它）")

    def test_opaque_result_falls_back_in_same_step(self):
        self.fake_returning(_png(64, 48, transparent_bg=False))
        r = mt.tool_edit_image({"prompt": "背景改成透明", "background": "transparent"})
        out = r["side"]["images"][0]
        self.assertTrue(image_has_alpha(out["b64"]), "模型没给透明底：同一步在本机抠成透明")
        self.assertIn("已在本机抠成透明背景", r["text"], "回执如实说是兜底抠的")

    def test_without_background_request_and_receipt_unchanged(self):
        self.fake_returning(_png(64, 48, transparent_bg=False))
        r = mt.tool_edit_image({"prompt": "背景换成米色"})
        self.assertNotIn("background", self.calls[0]["kw"], "不要透明时请求一个字不变")
        self.assertNotIn("透明", r["text"])
        self.assertIn("已按原图改好", r["text"])


class TestToolCatalog(unittest.TestCase):
    def test_edit_image_has_transparent_param_and_cutout_is_narrowed(self):
        cat = tools.TOOLS if hasattr(tools, "TOOLS") else tools._TOOLS
        edit = cat["edit_image"]
        self.assertEqual(edit["parameters"]["properties"]["background"]["enum"], ["transparent"], "改图能直接要透明底")
        self.assertIn("edit_image", cat["cutout_image"]["description"], "抠图说明指路到改图")
        self.assertIn("只在用户明说", cat["cutout_image"]["description"], "抠图只在用户明说「抠图」时才用")
        self.assertIn("透明背景", edit["description"], "改图说明写明「要透明背景走这里」")


class TestProviderParams(unittest.TestCase):
    def setUp(self):
        self._orig_open = image_mod._open_images_request
        self.bodies = []

        def fake_open(req, model, url, timeout):
            self.bodies.append(req.data)
            return {"data": [{"b64_json": _png(8, 8, transparent_bg=True)}]}

        image_mod._open_images_request = fake_open

    def tearDown(self):
        image_mod._open_images_request = self._orig_open

    def test_gpt_image_edits_get_official_params_dalle_never(self):
        src = _png(8, 8, transparent_bg=False)
        image_mod.edit_image("https://api.example.com/v1", "K", "gpt-image-1", "去掉背景", src, background="transparent")
        image_mod.edit_image("https://api.example.com/v1", "K", "dall-e-3", "去掉背景", src, background="transparent")
        image_mod.edit_image("https://api.example.com/v1", "K", "gpt-image-1", "换个背景", src)
        first = self.bodies[0].decode("utf-8", "ignore")
        self.assertIn('name="background"', first)
        self.assertIn("transparent", first)
        self.assertIn('name="output_format"', first)
        self.assertNotIn('name="background"', self.bodies[1].decode("utf-8", "ignore"), "dall-e 没有这个参数，绝不带")
        self.assertNotIn('name="background"', self.bodies[2].decode("utf-8", "ignore"), "不要透明时一个字不带")

    def test_lingke_edit_tries_background_then_retries_without(self):
        calls = []
        orig = (lingke_mod._create_task, lingke_mod._poll, lingke_mod._download_with_retry, lingke_mod._fetch_schema)

        def fake_create(root, api_key, model, prompt, params, timeout=90):
            calls.append(dict(params or {}))
            if (params or {}).get("background"):
                raise RuntimeError("参数错误：不支持 background")
            return "task-1"

        lingke_mod._fetch_schema = lambda *a, **k: {"params": [{"type": "upload", "name": "images"}]}
        lingke_mod._create_task = fake_create
        lingke_mod._poll = lambda *a, **k: {"result_url": "https://cdn.example/x.png"}
        lingke_mod._download_with_retry = lambda *a, **k: base64.b64decode(_png(8, 8, transparent_bg=False))
        try:
            out = image_mod.edit_image("https://api.lk888.ai/v1", "K", "tt-image-2.5", "去掉背景",
                                       _png(8, 8, transparent_bg=False), background="transparent")
            self.assertEqual(len(out), 1, "参数被拒就去掉重来，照样改得出图")
            self.assertEqual(calls[0].get("background"), "transparent", "先带上透明底试")
            self.assertNotIn("background", calls[1], "被拒后去掉重来")
            calls.clear()
            image_mod.edit_image("https://api.lk888.ai/v1", "K", "tt-image-2.5", "换个背景", _png(8, 8, transparent_bg=False))
            self.assertEqual(len(calls), 1)
            self.assertNotIn("background", calls[0], "不要透明时一个字不带")
        finally:
            lingke_mod._create_task, lingke_mod._poll, lingke_mod._download_with_retry, lingke_mod._fetch_schema = orig



if __name__ == "__main__":
    unittest.main()
