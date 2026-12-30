# -*- coding: utf-8 -*-
"""门禁：画图工具 `tool_make_image` 的「绝不偷偷换别家计费」铁律（与知识库 digest 同一类，发生在画图域）。

用户那笔 ¥23.9 的病根＝某通道主模型失败时静默滑到「别家」还按别家计费。digest 通道已修+钉死；
画图这条是全系统里**唯一另有「退而求其次」逻辑**的地方（gpt-image 没权限→自动换 dall-e-3）。
本文件把它的安全前提沉淀成常驻断言、绝不让它日后被改成跨家换计费：

  ① 一律只走 image.generate_image；gpt-image 没出图时**只在同一把 baseURL/apiKey 下换型号 dall-e-3**，
     两次调用的 (baseURL, apiKey) 必须完全相同——绝不构造别家的地址/密钥。
  ② 非 gpt-image 的型号没出图时**不触发任何回退**（更不会跳别家），如实回「没成功」。
全程离线：用桩替掉 image 的 generate_image，只记录每次调用的服务商凭据，绝不真连任何生图接口。
"""
import unittest

from owlagent_engine import tools
from owlagent_engine import image as image_mod


class _ImageGenAudit(unittest.TestCase):
    def setUp(self):
        # 记录每次「标准 /images 生图」用到的 (baseURL, apiKey, model)
        self.std_calls = []
        self._orig_std = image_mod.generate_image

        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, **_kw):
            self.std_calls.append((base_url, api_key, model))
            # gpt-image 这类标签当作「没权限、出不来图」→ 触发同家换 dall-e-3；dall-e-3 才给图。
            if isinstance(model, str) and model.startswith("gpt-image"):
                return []
            if model == "dall-e-3":
                return [{"b64": "ZmFrZQ==", "mime": "image/png"}]
            return []  # 其它型号：默认「这次没出图」，用于验证「不触发任何回退」

        image_mod.generate_image = fake_std

    def tearDown(self):
        image_mod.generate_image = self._orig_std
        tools.set_image_gen(None)


class TestPictureToolNeverCrossBills(_ImageGenAudit):
    def test_gptimage_fallback_stays_same_provider(self):
        """gpt-image 出不来图 → 只在**同一把 baseURL/apiKey** 下换成 dall-e-3，绝不漏到别家。"""
        tools.set_image_gen({
            "type": "openai-compatible",
            "baseURL": "https://ark.example/v1",
            "apiKey": "KEY-ARK",
            "model": "gpt-image-1",
        })
        out = tools.tool_make_image({"prompt": "画一只猫"})
        # 恰好两次：先 gpt-image-1（空）→ 再 dall-e-3（出图）
        self.assertEqual(len(self.std_calls), 2, self.std_calls)
        self.assertTrue(self.std_calls[0][2].startswith("gpt-image"))
        self.assertEqual(self.std_calls[1][2], "dall-e-3")
        # 核心铁律：两次调用的 (baseURL, apiKey) 完全相同——换的只是型号，绝不是「别家」
        self.assertEqual(self.std_calls[0][0], self.std_calls[1][0])
        self.assertEqual(self.std_calls[0][1], self.std_calls[1][1])
        self.assertEqual({(b, k) for (b, k, _m) in self.std_calls}, {("https://ark.example/v1", "KEY-ARK")})
        # 真出图了
        self.assertIsInstance(out, dict)
        self.assertTrue(out.get("side", {}).get("images"))

    def test_nongptimage_empty_triggers_no_fallback_no_switch(self):
        """非 gpt-image 的型号没出图 → **不触发任何回退**（更不跳别家），如实回「没成功」字符串。"""
        tools.set_image_gen({
            "type": "openai-compatible",
            "baseURL": "https://ark.example/v1",
            "apiKey": "KEY-ARK",
            "model": "doubao-seedream",
        })
        out = tools.tool_make_image({"prompt": "画点东西"})
        # 只调一次、就此打住：没有偷偷换 dall-e-3，更没有跳到别家
        self.assertEqual(len(self.std_calls), 1, self.std_calls)
        self.assertEqual(self.std_calls[0], ("https://ark.example/v1", "KEY-ARK", "doubao-seedream"))
        # 没出图就如实说，不假装成功
        self.assertIsInstance(out, str)
        self.assertIn("没成功", out)


if __name__ == "__main__":
    unittest.main()
