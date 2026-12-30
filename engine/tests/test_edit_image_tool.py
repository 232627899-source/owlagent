# -*- coding: utf-8 -*-
"""门禁：edit_image 改图工具（用户 2026-09-01 企微真机「通过企业微信通道发送请求，不能改图」）：

  ① 工具注册与闸控：配了生图模型才暴露 edit_image（与生图同闸）；未配不暴露；
  ② 源图解析：默认最近一张用户上传图；source=ai 优先 AI 生成图；数字取倒数第 N 张；无图如实说；
  ③ 灵刻（中转站）改图先试 data URL 直传「参考图片」参数（gpt-image-2/Nano Banana 支持图生图）——
     catalog 里有 upload 参数就按它的名字传，不再一概拒；
  ④ 铁律：任何通道改图失败都如实报错，**绝不退化成凭空文生图**（丢原图）。
全程离线（桩替 lingke/火山/OpenAI 接口）。
"""
import base64
import unittest
from unittest import mock

from owlagent_engine import tools
from owlagent_engine import mediatools
from owlagent_engine import image as image_mod
from owlagent_engine import lingke


_B64 = base64.b64encode(b"\x89PNG-fake").decode("ascii")


def _conv_images():
    return [
        {"b64": "older-user", "mime": "image/png"},
        {"b64": "older-ai", "mime": "image/png", "from": "ai"},
        {"b64": _B64, "mime": "image/png"},  # 最新一张（用户上传）
    ]


class TestEditImageToolGating(unittest.TestCase):
    def tearDown(self):
        tools.set_image_gen(None)

    def test_not_exposed_without_image_model(self):
        tools.set_image_gen(None)
        names = [s.get("function", {}).get("name") for s in tools.tool_specs_openai()]
        self.assertNotIn("edit_image", names, "未配生图模型不暴露 edit_image")

    def test_exposed_with_image_model(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1", "apiKey": "K", "model": "gpt-image-1"})
        names = [s.get("function", {}).get("name") for s in tools.tool_specs_openai()]
        self.assertIn("edit_image", names, "配了生图模型必须暴露 edit_image")
        spec = [s for s in tools.tool_specs_openai() if s.get("function", {}).get("name") == "edit_image"][0]
        desc = spec["function"]["description"]
        self.assertIn("改图", desc)
        self.assertIn("保持不变", desc, "引导语必须教模型点名「什么保持不变」")
        self.assertIn("绝不用 make_image", desc, "引导语必须禁止用文生图冒充改图")

    def test_registered_as_mutating_tool(self):
        self.assertIn("edit_image", tools._MUTATE_TOOLS)


class TestEditSourceResolution(unittest.TestCase):
    def tearDown(self):
        tools.set_conv_images([])

    def test_default_latest_user_image(self):
        tools.set_conv_images(_conv_images())
        src = mediatools._resolve_edit_source({})
        self.assertEqual(src["b64"], _B64, "默认取最近一张用户上传图")

    def test_prefers_ai_when_asked(self):
        tools.set_conv_images(_conv_images())
        src = mediatools._resolve_edit_source({"source": "ai"})
        self.assertEqual(src["b64"], "older-ai", "source=ai 优先 AI 生成图")

    def test_index_from_latest(self):
        tools.set_conv_images(_conv_images())
        src = mediatools._resolve_edit_source({"source": "2"})
        self.assertEqual(src["b64"], "older-user", "数字取倒数第 N 张（默认池＝用户上传图·2026-09-01 起默认池为用户上传图优先）")

    def test_falls_back_to_ai_image_when_no_user_image(self):
        """2026-09-01·「改刚生成的那张」：对话里只有 AI 生成图（无用户上传图）时，
        默认源图回退 AI 生成图（不再报「没有可改的图片」）。"""
        tools.set_conv_images([{"b64": "ai-latest", "mime": "image/png", "from": "ai"}])
        src = mediatools._resolve_edit_source({})
        self.assertIsNotNone(src, "只有 AI 生成图时也要能改（回退 AI 图）")
        self.assertEqual(src["b64"], "ai-latest", "无用户上传图时回退 AI 生成图")

    def test_none_when_no_images(self):
        tools.set_conv_images([])
        self.assertIsNone(mediatools._resolve_edit_source({}))


class TestEditImageFlow(unittest.TestCase):
    def setUp(self):
        tools.set_conv_images(_conv_images())
        self._orig_edit = image_mod.edit_image

    def tearDown(self):
        tools.set_conv_images([])
        tools.set_image_gen(None)
        image_mod.edit_image = self._orig_edit

    def test_edit_calls_with_source_and_prompt(self):
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1", "apiKey": "K", "model": "gpt-image-1"})
        seen = {}

        def fake_edit(base_url, api_key, model, prompt, image_b64, image_mime="image/png", size="", timeout=180):
            seen.update(model=model, prompt=prompt, b64=image_b64)
            return [{"b64": "ZWRpdGVk", "mime": "image/png"}]

        image_mod.edit_image = fake_edit
        out = mediatools.tool_edit_image({"prompt": "产品主体一点不变，背景换成柔和科技风"})
        self.assertEqual(seen["b64"], _B64, "源图必须是最近上传那张")
        self.assertIn("一点不变", seen["prompt"], "保持不变的指令必须传给编辑端")
        self.assertIsInstance(out, dict, "改图成功必须返回交付结构")
        self.assertTrue(out.get("side", {}).get("images"), "改图成功必须带交付图")

    def test_no_image_honest_message(self):
        tools.set_conv_images([])
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1", "apiKey": "K", "model": "m"})
        out = mediatools.tool_edit_image({"prompt": "换个背景"})
        self.assertIn("还没有可改的图片", out)

    def test_failure_never_falls_back_to_text2image(self):
        """铁律：编辑端失败 → 如实报错，**绝不调 generate_image 文生图冒充**。"""
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://x/v1", "apiKey": "K", "model": "minimax-image"})
        image_mod.edit_image = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("MiniMax 暂不支持"))
        with mock.patch.object(image_mod, "generate_image") as mg:
            out = mediatools.tool_edit_image({"prompt": "换个背景"})
        self.assertIn("没能按原图改好", out)
        self.assertIn("MiniMax", out)
        self.assertFalse(mg.called, "改图失败绝不允许退化成文生图")


class TestLingkeEditDataUrl(unittest.TestCase):
    """③ 灵刻改图：把原图按 data URL 塞进「参考图片」参数（不再一概拒收）。"""

    def test_lingke_edit_sends_data_url_in_upload_param(self):
        seen = {}
        schema = {"params": [{"name": "images", "type": "upload", "required": False}]}
        with mock.patch.object(lingke, "_fetch_schema", lambda *a, **k: schema), \
                mock.patch.object(lingke, "_create_task", lambda root, key, model, prompt, params: seen.update(params=params) or "tid-9"), \
                mock.patch.object(lingke, "_poll", lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/e.png"}), \
                mock.patch.object(lingke, "_download_with_retry", lambda *a, **k: b"edited-bytes"):
            out = image_mod.edit_image("https://api.lingkeai.vip", "K", "gpt-image-2", "背景换柔和科技风", _B64, "image/png")
        imgs = seen.get("params", {}).get("images")
        self.assertTrue(imgs and imgs[0].startswith("data:image/png;base64,"), "灵刻改图必须把原图按 data URL 塞进 images 参数")
        self.assertIn(_B64, imgs[0], "data URL 里必须是原图字节")
        self.assertEqual(out[0]["b64"], base64.b64encode(b"edited-bytes").decode("ascii"))




if __name__ == "__main__":
    unittest.main()
if __name__ == "__main__":
    unittest.main()
