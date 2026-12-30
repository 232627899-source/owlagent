# -*- coding: utf-8 -*-
"""门禁：自配「OpenAI 兼容」生图模型的「接入地址」归一——完整端点也能用，绝不把 /images/generations 拼两遍。

真机踩坑：自己配了一个 OpenAI 兼容生图模型，照服务商 API 文档把**完整端点**
`https://api.gpt-relay.com/v1/images/generations` 整段填进「接入地址」，结果不生效。
根因＝引擎一律在基地址后补 `/images/generations`，于是拼成
`https://api.gpt-relay.com/v1/images/generations/images/generations` → 404 / 出图失败。

本门禁钉死 `image._openai_images_base` 归一 + generate_image / edit_image 的真实请求 URL：
  ① 用户填**完整端点**(.../v1/images/generations) → 削回基地址再拼，最终 URL 只有一段端点、不翻倍；
  ② 用户填**基地址**(.../v1) → 照常拼，行为不变（不回归）；
  ③ 首尾空白、末尾斜杠都能容错（真机里粘贴常带空格）；
  ④ 改图 edit_image 同理：完整端点也削回基地址，非火山方舟走 /images/edits、绝不翻倍；
  ⑤ 火山方舟 /api/plan/v3 等预设地址不被误削（不过度归一；MiniMax 另有自家归一，见 test_minimax_image）。

注：灵刻（lk888/lk666）地址的生图已改走统一媒体端点 /media/generate（它家新生图模型不在 /images/generations 上、
   平台会直接 400 让改用它），那条分流与归一在 test_lingke 里钉死；本文件只管「非灵刻的 OpenAI 兼容」这条老路。

全程离线：把 build_opener 换成假 opener，捕获真实请求 URL 并回桩 JSON；不真联网。
"""
import base64
import json
import unittest

from owlagent_engine import image as image_mod

_RESP_B64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 24).decode()  # 带 PNG 魔数 → sniff 成 png
_OK_PAYLOAD = json.dumps({"data": [{"b64_json": _RESP_B64}]}).encode("utf-8")


class _FakeResp:
    def __init__(self, payload):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._b


class _CaptureOpener:
    """捕获引擎真正发出的请求 URL / body（不联网），一律回同一段成功 JSON。"""

    def __init__(self):
        self.urls = []
        self.bodies = []

    def open(self, req, timeout=None):
        self.urls.append(req.full_url)
        try:
            self.bodies.append(json.loads((req.data or b"{}").decode("utf-8")))
        except Exception:
            self.bodies.append(None)
        return _FakeResp(_OK_PAYLOAD)


class _NormalizeBase(unittest.TestCase):
    def setUp(self):
        self.opener = _CaptureOpener()
        self._orig_opener = image_mod.build_opener
        self._orig_interval = image_mod._MIN_INTERVAL
        image_mod.build_opener = lambda url, *a: self.opener
        image_mod._MIN_INTERVAL = 0.0  # 关错峰，单测不等

    def tearDown(self):
        image_mod.build_opener = self._orig_opener
        image_mod._MIN_INTERVAL = self._orig_interval


class TestHelperNormalize(_NormalizeBase):
    def test_strips_full_generations_endpoint(self):
        self.assertEqual(
            image_mod._openai_images_base("https://api.gpt-relay.com/v1/images/generations"),
            "https://api.gpt-relay.com/v1",
        )

    def test_strips_full_edits_endpoint(self):
        self.assertEqual(
            image_mod._openai_images_base("https://api.gpt-relay.com/v1/images/edits"),
            "https://api.gpt-relay.com/v1",
        )

    def test_base_only_unchanged(self):
        self.assertEqual(
            image_mod._openai_images_base("https://api.gpt-relay.com/v1"),
            "https://api.gpt-relay.com/v1",
        )

    def test_tolerates_whitespace_and_trailing_slash(self):
        self.assertEqual(
            image_mod._openai_images_base("  https://api.gpt-relay.com/v1/images/generations/  "),
            "https://api.gpt-relay.com/v1",
        )

    def test_does_not_overstrip_volces(self):
        self.assertEqual(
            image_mod._openai_images_base("https://ark.cn-beijing.volces.com/api/plan/v3"),
            "https://ark.cn-beijing.volces.com/api/plan/v3",
        )


class TestGenerateImageURL(_NormalizeBase):
    def test_full_endpoint_not_doubled(self):
        """填了完整端点 → 最终 URL 只有一段 /images/generations，绝不翻倍。"""
        image_mod.generate_image(
            "https://api.gpt-relay.com/v1/images/generations", "KEY", "gpt-image-2", "一只猫", size=""
        )
        self.assertEqual(self.opener.urls[-1], "https://api.gpt-relay.com/v1/images/generations")
        self.assertNotIn("generations/images/generations", self.opener.urls[-1])

    def test_base_only_still_works(self):
        """填基地址 → 照旧拼出正确端点（不回归）。"""
        image_mod.generate_image("https://api.gpt-relay.com/v1", "KEY", "gpt-image-2", "一只猫", size="")
        self.assertEqual(self.opener.urls[-1], "https://api.gpt-relay.com/v1/images/generations")

    def test_whitespace_and_trailing_slash(self):
        image_mod.generate_image(
            " https://api.gpt-relay.com/v1/images/generations/ ", "KEY", "gpt-image-2", "一只猫", size=""
        )
        self.assertEqual(self.opener.urls[-1], "https://api.gpt-relay.com/v1/images/generations")

    def test_openai_compatible_body_shape(self):
        """自配 OpenAI 兼容生图（非火山方舟）→ 标准 body：带 n=1，不夹火山方舟专属的 watermark 字段。"""
        image_mod.generate_image(
            "https://api.gpt-relay.com/v1/images/generations", "KEY", "gpt-image-2", "一只猫", size="1024x1024"
        )
        body = self.opener.bodies[-1]
        self.assertEqual(body.get("model"), "gpt-image-2")
        self.assertEqual(body.get("n"), 1)
        self.assertNotIn("watermark", body)


class TestEditImageURL(_NormalizeBase):
    def test_edit_full_endpoint_not_doubled(self):
        """改图填了完整生图端点 → 削回基地址后走 /images/edits，绝不拼成 .../images/generations/images/edits。"""
        src = base64.b64encode(b"PNG-source").decode()
        image_mod.edit_image(
            "https://api.gpt-relay.com/v1/images/generations", "KEY", "gpt-image-2",
            "把红框文字改掉", src, "image/png", size="",
        )
        self.assertEqual(self.opener.urls[-1], "https://api.gpt-relay.com/v1/images/edits")
        self.assertNotIn("generations/images/edits", self.opener.urls[-1])

    def test_edit_base_only_still_works(self):
        src = base64.b64encode(b"PNG-source").decode()
        image_mod.edit_image(
            "https://api.gpt-relay.com/v1", "KEY", "gpt-image-2",
            "把红框文字改掉", src, "image/png", size="",
        )
        self.assertEqual(self.opener.urls[-1], "https://api.gpt-relay.com/v1/images/edits")


if __name__ == "__main__":
    unittest.main()
