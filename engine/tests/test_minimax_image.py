# -*- coding: utf-8 -*-
"""门禁：MiniMax（海螺）生图走自家原生协议，绝不被当成 OpenAI /images/generations。

用户 2026-06-26 真机踩坑：买了 MiniMax Token Plan，在「生图」标签用「OpenAI 兼容」填了
MiniMax 地址 + gpt-image-1 → 测试连通 404、画图失败。根因＝MiniMax 多模态接口**不是** OpenAI 那套：
端点是 POST /v1/image_generation、请求/返回结构都不同、且 **HTTP 恒 200，成败藏在 base_resp.status_code**。
本门禁钉死：
  ① 识别 minimaxi.com/minimax.io → 打到正确端点 /v1/image_generation（无论用户填到 /v1 还是带全路径或只到根域名）；
  ② 请求体按 MiniMax 协议（model/prompt/response_format=base64/aspect_ratio…），误填 gpt-image/dall-e 时阻止提交；
  ③ 返回 data.image_base64 / data.image_urls 都能取出；
  ④ base_resp.status_code 非 0（鉴权/余额/参数错）→ 抛诚实错误，绝不把失败当成功；
  ⑤ 尺寸映射到 MiniMax 支持的画幅比例；
  ⑥ MiniMax 改图（图生图未接入）→ 如实报错，**绝不退化成凭空文生图**（守改图铁律）；
  ⑦ prompt 超 1500 字符（MiniMax image-01 硬限制）→ 只在 MiniMax 适配器里收进安全线内，让超长海报提示词也能出图、
     不随长短忽好忽坏；常规短提示词一字不动（零回归）。别家生图没这限制、不受影响。

全程离线：把 build_opener 换成捕获用假 opener，记录真实请求 URL/体并回桩 JSON。
"""
import base64
import json
import time as _time
import unittest

from owlagent_engine import image as image_mod


_PNG_B64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 24).decode()  # 带 PNG 魔数 → sniff 成 png


class _CapResp:
    def __init__(self, payload):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._b


class _CapOpener:
    """记录最近一次请求的 URL/方法/请求体，并回固定桩响应。"""

    def __init__(self, payload):
        self._payload = payload
        self.url = None
        self.method = None
        self.body = None

    def open(self, req, timeout=None):
        self.url = req.full_url
        self.method = req.get_method()
        self.body = json.loads(req.data.decode("utf-8")) if req.data else None
        return _CapResp(self._payload)


class _FastTime:
    sleep = staticmethod(lambda *_a, **_k: None)
    monotonic = staticmethod(_time.monotonic)


def _ok_payload(b64s=None, urls=None):
    data = {}
    if b64s is not None:
        data["image_base64"] = b64s
    if urls is not None:
        data["image_urls"] = urls
    return json.dumps({"data": data, "base_resp": {"status_code": 0, "status_msg": "success"}}).encode("utf-8")


class _Base(unittest.TestCase):
    def setUp(self):
        self._orig_opener = image_mod.build_opener
        self._orig_interval = image_mod._MIN_INTERVAL
        self._orig_time = image_mod.time
        image_mod._MIN_INTERVAL = 0.0
        image_mod.time = _FastTime

    def tearDown(self):
        image_mod.build_opener = self._orig_opener
        image_mod._MIN_INTERVAL = self._orig_interval
        image_mod.time = self._orig_time

    def _install(self, payload):
        self.opener = _CapOpener(payload)
        image_mod.build_opener = lambda url, *a: self.opener


class TestMinimaxEndpoint(_Base):
    def test_preset_baseurl_hits_image_generation(self):
        """预设填到 /v1 → 端点应是 /v1/image_generation，绝不是 OpenAI 的 /images/generations。"""
        self._install(_ok_payload(b64s=[_PNG_B64]))
        out = image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "一只猫", size="1024x1024")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/image_generation")
        self.assertEqual(self.opener.method, "POST")
        self.assertNotIn("/images/generations", self.opener.url)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["mime"], "image/png")

    def test_manual_full_path_not_double_appended(self):
        """用户手填到完整 /v1/image_generation → 不能再拼一截变成 .../image_generation/image_generation。"""
        self._install(_ok_payload(b64s=[_PNG_B64]))
        image_mod.generate_image("https://api.minimaxi.com/v1/image_generation", "KEY", "image-01", "猫", size="")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/image_generation")

    def test_root_domain_gets_v1_path(self):
        self._install(_ok_payload(b64s=[_PNG_B64]))
        image_mod.generate_image("https://api.minimaxi.com", "KEY", "image-01", "猫", size="")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/image_generation")


class TestMinimaxRequestBody(_Base):
    def test_body_uses_minimax_protocol(self):
        self._install(_ok_payload(b64s=[_PNG_B64]))
        image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "一只猫", size="1024x1024")
        b = self.opener.body
        self.assertEqual(b["model"], "image-01")
        self.assertEqual(b["prompt"], "一只猫")
        self.assertEqual(b["response_format"], "base64")
        self.assertEqual(b["aspect_ratio"], "1:1")

    def test_mismatched_model_fails_before_submission(self):
        self._install(_ok_payload(b64s=[_PNG_B64]))
        for model in ("gpt-image-1", "DALL-E-3", "speech-2.6-hd", "music-3.0", ""):
            with self.subTest(model=model), self.assertRaisesRegex(RuntimeError, "MiniMax"):
                image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", model, "猫", size="")
        self.assertIsNone(self.opener.url)
        self.assertFalse(image_mod._is_minimax("https://minimax.io.example.org/v1"))
        self.assertFalse(image_mod._is_minimax("https://gateway.example.org/api.minimaxi.com"))
        self.assertTrue(image_mod._is_minimax("https://API.MINIMAXI.COM/v1"))

    def test_aspect_ratio_mapping(self):
        self._install(_ok_payload(b64s=[_PNG_B64]))
        image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "猫", size="1920x1080")
        self.assertEqual(self.opener.body["aspect_ratio"], "16:9")
        image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "猫", size="1080x1920")
        self.assertEqual(self.opener.body["aspect_ratio"], "9:16")


class TestMinimaxResponseParsing(_Base):
    def test_extract_image_urls(self):
        self._install(_ok_payload(urls=["https://cdn.minimaxi.com/a.png"]))
        out = image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "猫", size="")
        self.assertEqual(out, [{"url": "https://cdn.minimaxi.com/a.png"}])

    def test_base_resp_failure_raises(self):
        """HTTP 200 但 base_resp.status_code 非 0（如余额不足/鉴权失败）→ 抛诚实错误，绝不当成功。"""
        payload = json.dumps(
            {"data": {}, "base_resp": {"status_code": 1008, "status_msg": "insufficient balance"}}
        ).encode("utf-8")
        self._install(payload)
        with self.assertRaises(RuntimeError) as cm:
            image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "猫", size="")
        self.assertIn("1008", str(cm.exception))


class TestMinimaxPromptClamp(_Base):
    """⑦ prompt < 1500 是 MiniMax image-01 硬限制；超长海报提示词要自动收进安全线内出图，别硬失败。"""

    def test_short_prompt_untouched(self):
        """常规短提示词一字不动（零回归）。"""
        self._install(_ok_payload(b64s=[_PNG_B64]))
        image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", "一只戴眼镜的橘猫在窗台看书", size="")
        self.assertEqual(self.opener.body["prompt"], "一只戴眼镜的橘猫在窗台看书")

    def test_oversize_prompt_clamped_under_limit(self):
        """超 1500 字符的海报级提示词 → 实际发出的 prompt 收到 < 1500，绝不整段甩给 MiniMax 触发 2013。"""
        self._install(_ok_payload(b64s=[_PNG_B64]))
        long_prompt = "为 OwlAgent 设计品牌海报，主视觉是一只智慧的猫头鹰。" * 80  # 远超 1500 字符
        self.assertGreater(len(long_prompt), 1500)
        image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", long_prompt, size="1024x1024")
        sent = self.opener.body["prompt"]
        self.assertLess(len(sent), 1500)
        self.assertTrue(sent)  # 收窄不等于清空——仍要有内容出图
        self.assertTrue(long_prompt.startswith(sent[:20]))  # 保留的是开头（主体/品牌/风格最重要）

    def test_clamp_prefers_sentence_boundary(self):
        """收窄时优先断在句末标点，不把句子劈一半。"""
        self._install(_ok_payload(b64s=[_PNG_B64]))
        # 造一个「1300 字正文。+ 一长串没有标点的尾巴」→ 应收在 1300 处那个句号，而不是硬切在 1400。
        body = "画面主体是一只猫头鹰，稳重专业的品牌气质。" * 62  # 每段以「。」结尾，约 1300+ 字
        tail = "细节" * 300  # 无标点长尾，把总长顶过 1400
        image_mod.generate_image("https://api.minimaxi.com/v1", "KEY", "image-01", body + tail, size="")
        sent = self.opener.body["prompt"]
        self.assertTrue(sent.endswith("。"))  # 收在句末标点
        self.assertNotIn("细节细节", sent)     # 没把无标点的长尾切进来


class TestMinimaxEditHonest(_Base):
    def test_edit_raises_not_text2img(self):
        """MiniMax 改图未接入 → 如实报错；绝不退化成 /images/generations 凭空文生图。"""
        self._install(_ok_payload(b64s=[_PNG_B64]))
        with self.assertRaises(RuntimeError) as cm:
            image_mod.edit_image(
                "https://api.minimaxi.com/v1", "KEY", "image-01", "把猫改成狗", _PNG_B64, "image/png", size=""
            )
        self.assertIn("MiniMax", str(cm.exception))
        # 关键：没有发出任何文生图请求
        self.assertIsNone(self.opener.url)


if __name__ == "__main__":
    unittest.main()
