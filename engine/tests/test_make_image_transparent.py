# -*- coding: utf-8 -*-
"""透明背景出图（用户 2026-09-19：「用户要设计透明背景的图片，就不要自动抠图了，因为生图大模型本身就可以生成透明背景的图片」）。

真机：让画一只透明背景的猫头鹰——AI 先画了一张不透明的，再去调抠图工具，抠图工具找不到同一轮刚画的图，反过来让用户上传。
本文件钉死（全程离线、用桩替掉真生图接口，绝不真连）：
  ① make_image 带 background=transparent → 生图请求直接要透明底；不要透明时请求一个字不变；
  ② 生图模型真给了透明底 → 原样用、标 PNG、回执说「透明背景 PNG」；没给 → 在同一步用本机抠图兜底、回执如实说；
  ③ 贴 LOGO / 二维码 / 水印时保住透明（存 PNG）；不透明的照旧 JPEG；
  ④ 刚画 / 刚改的图登记进本轮图片池：同一轮接着抠图，抠的就是刚画的那张；
  ⑤ 两条生图路：gpt-image 按官方参数带 background / output_format（dall-e 绝不带）；灵刻带上试，参数被拒就去掉重来；
  ⑥ 任务计划「用 read_file 读回成品逐份核对」：生成的图磁盘上没有文件——read_file 认「生成图1」这类名字、交识图亲眼看。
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


def _size_of(b64):
    from PIL import Image

    return Image.open(io.BytesIO(base64.b64decode(b64))).size


class _Base(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._orig = image_mod.generate_image
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://img.example/v1", "apiKey": "K", "model": "gpt-image-1"})
        tools.set_conv_images([])
        tools.set_video_sources([])

    def tearDown(self):
        image_mod.generate_image = self._orig
        tools.set_image_gen(None)
        tools.set_conv_images([])
        tools.set_video_sources([])

    def fake_returning(self, b64):
        def fake(base_url, api_key, model, prompt, size="", timeout=180, **kw):
            self.calls.append({"model": model, "kw": kw})
            return [{"b64": b64, "mime": "image/png"}]

        image_mod.generate_image = fake


class TestTransparentRequest(_Base):
    def test_native_transparent_kept_and_registered(self):
        img = _png(48, 40, transparent_bg=True)
        self.fake_returning(img)
        r = tools.tool_make_image({"prompt": "一只深蓝与鎏金配色的猫头鹰，透明背景", "background": "transparent"})
        self.assertEqual(self.calls[0]["kw"].get("background"), "transparent", "生图请求直接要透明底")
        out = r["side"]["images"][0]
        self.assertTrue(image_has_alpha(out["b64"]), "生图模型给的透明底原样保住")
        self.assertEqual(out["mime"], "image/png")
        self.assertIn("透明背景 PNG", r["text"])
        self.assertNotIn("本机抠", r["text"], "模型自己给了透明底就不说抠图")
        # 登记进本轮图片池：最近一张就是它（抠图 / 改图 / 图生视频默认用它）
        self.assertEqual(tools._CONV_IMAGES[-1]["b64"], out["b64"])
        self.assertEqual(tools._CONV_IMAGES[-1]["from"], "ai")
        self.assertEqual(tools._VIDEO_SOURCE["b64"], out["b64"])

    def test_without_background_request_unchanged(self):
        self.fake_returning(_png(32, 32, transparent_bg=False))
        r = tools.tool_make_image({"prompt": "一只猫"})
        self.assertNotIn("background", self.calls[0]["kw"], "不要透明时请求一个字不变")
        self.assertNotIn("透明", r["text"])

    def test_opaque_result_falls_back_to_local_cutout_in_same_step(self):
        self.fake_returning(_png(48, 48, transparent_bg=False))
        r = tools.tool_make_image({"prompt": "猫头鹰贴纸", "background": "transparent"})
        out = r["side"]["images"][0]
        self.assertTrue(image_has_alpha(out["b64"]), "模型没给透明底：同一步在本机抠成透明")
        self.assertEqual(out["mime"], "image/png")
        self.assertIn("已在本机抠成透明背景", r["text"], "回执如实说是兜底抠的")

    def test_cutout_same_turn_uses_fresh_image(self):
        tools.set_conv_images([{"b64": _png(20, 20, transparent_bg=False), "mime": "image/png"}])  # 本轮之前的一张旧图
        fresh = _png(56, 44, transparent_bg=False)
        self.fake_returning(fresh)
        tools.tool_make_image({"prompt": "一只猫头鹰"})
        r = tools.tool_cutout_image({})
        self.assertNotIn("没找到要抠的图", r if isinstance(r, str) else r.get("text", ""))
        self.assertEqual(_size_of(r["side"]["file"]["b64"]), (56, 44), "同一轮接着抠，抠的是刚画的那张、不是旧图")


class TestReadBackGeneratedImage(_Base):
    def test_read_file_accepts_generated_name(self):
        from owlagent_engine import docimages, fileread

        docimages.reset_generated()
        img = _png(40, 36, transparent_bg=True)
        self.fake_returning(img)
        tools.tool_make_image({"prompt": "猫头鹰", "background": "transparent"})
        seen = {}
        orig = tools._vision_read_image

        def fake_vision(full, disp, size=None, used=None):  # 与真函数同签名（used：读成了放进看图的模型名）
            with open(full, "rb") as f:
                seen["bytes"] = f.read()
            return ("一只深蓝色的猫头鹰，背景透明", "")

        tools._vision_read_image = fake_vision
        try:
            r = fileread.tool_read_file({"path": "生成图1"})
            miss = fileread.tool_read_file({"path": "生成图99"})
        finally:
            tools._vision_read_image = orig
            docimages.reset_generated()
        text = r if isinstance(r, str) else r.get("text", "")
        self.assertIn("猫头鹰", text, "按名字读回了刚生成的图")
        self.assertNotIn("没找到", text)
        self.assertEqual(base64.b64encode(seen["bytes"]).decode("ascii"), img, "交给识图的就是生成图原字节（透明底一个字节不差）")
        miss_text = miss if isinstance(miss, str) else miss.get("text", "")
        self.assertIn("没找到", miss_text, "不是生成图的名字照旧报没找到")


class TestCompositeKeepsAlpha(unittest.TestCase):
    def test_logo_on_transparent_stays_png_with_alpha(self):
        base = _png(200, 160, transparent_bg=True)
        logo = base64.b64decode(_png(40, 20, transparent_bg=False))
        out = mt._composite_logo_b64(base, logo)
        self.assertNotEqual(out, base, "LOGO 真贴上了")
        self.assertEqual(image_mod._sniff_mime(out), "image/png", "透明底合成完存 PNG")
        self.assertTrue(image_has_alpha(out), "透明保住")

    def test_logo_on_opaque_still_jpeg(self):
        base = _png(200, 160, transparent_bg=False)
        logo = base64.b64decode(_png(40, 20, transparent_bg=False))
        out = mt._composite_logo_b64(base, logo)
        self.assertEqual(image_mod._sniff_mime(out), "image/jpeg", "不透明的照旧 JPEG（与原来同一条路）")


class TestProviderParams(unittest.TestCase):
    def setUp(self):
        self._orig_open = image_mod._open_images_request
        self.bodies = []

        def fake_open(req, model, url, timeout):
            self.bodies.append(json.loads(req.data.decode("utf-8")))
            return {"data": [{"b64_json": _png(8, 8, transparent_bg=True)}]}

        image_mod._open_images_request = fake_open

    def tearDown(self):
        image_mod._open_images_request = self._orig_open

    def test_gpt_image_gets_official_params_dalle_never(self):
        image_mod.generate_image("https://api.example.com/v1", "K", "gpt-image-1", "猫", "1:1", background="transparent")
        image_mod.generate_image("https://api.example.com/v1", "K", "dall-e-3", "猫", "1:1", background="transparent")
        image_mod.generate_image("https://api.example.com/v1", "K", "gpt-image-1", "猫", "1:1")
        self.assertEqual(self.bodies[0].get("background"), "transparent")
        self.assertEqual(self.bodies[0].get("output_format"), "png")
        self.assertNotIn("background", self.bodies[1], "dall-e 没有这个参数，绝不带")
        self.assertNotIn("background", self.bodies[2], "不要透明时一个字不带")

    def test_lingke_tries_background_then_retries_without(self):
        calls = []
        orig = (lingke_mod._create_task, lingke_mod._poll, lingke_mod._download_with_retry)

        def fake_create(root, api_key, model, prompt, params, timeout=90):
            calls.append(dict(params or {}))
            if (params or {}).get("background"):
                raise RuntimeError("参数错误：不支持 background")
            return "task-1"

        lingke_mod._create_task = fake_create
        lingke_mod._poll = lambda *a, **k: {"result_url": "https://cdn.example/x.png"}
        lingke_mod._download_with_retry = lambda *a, **k: base64.b64decode(_png(8, 8, transparent_bg=False))
        try:
            out = lingke_mod.generate_image("https://api.lk888.ai/v1", "K", "tt-image-2.5", "猫", background="transparent")
            self.assertEqual(len(out), 1, "参数被拒就去掉重来，照样出图")
            self.assertEqual(calls[0].get("background"), "transparent", "先带上透明底试")
            self.assertNotIn("background", calls[1], "被拒后去掉重来")
            calls.clear()
            lingke_mod.generate_image("https://api.lk888.ai/v1", "K", "tt-image-2.5", "猫")
            self.assertEqual(len(calls), 1)
            self.assertNotIn("background", calls[0], "不要透明时一个字不带")
        finally:
            lingke_mod._create_task, lingke_mod._poll, lingke_mod._download_with_retry = orig



if __name__ == "__main__":
    unittest.main()
