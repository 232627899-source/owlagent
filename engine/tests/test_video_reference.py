# -*- coding: utf-8 -*-
"""make_video「多模态参考生视频」门禁（Seedance 2.5 全模态参考，用户 2026-08-15）。

全离线（monkeypatch _req / generate_video，不联网不烧额度）钉死：
①seedance_caps 系列识别（时长上限 2.5=30 / 2.0=15 / 1.5=12 / 1.0=12、参考素材与自动配音仅 2.x（配音 1.5 也行））；
②build_task_content：提示词干净不带 --参数、首帧 role=first_frame、参考图/视频/音频各就各位（role 互斥由调用方定）；
③validate_reference_inputs 诚实校验：不支持的模型/超张数/只给音频/参考视频非公网地址 → 当场中文指引，绝不带病发出去吃 400；
④generate_video 请求体：resolution/ratio/duration/generate_audio 走 request body（官方推荐·强校验），时长按系列夹紧、-1 智能时长；
⑤tool_make_video 工具层：多张参考图取对话最近 N 张（新→旧）、参考视频/音频 URL 透传、首帧与参考互斥、
  无图如实说、不支持参考素材的模型给换模型指引（不是瞎做）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import video, tools  # noqa: E402


# ─────────────────────────── ① 系列识别 ───────────────────────────
class TestSeedanceCaps(unittest.TestCase):
    def test_series_caps(self):
        # 2.5：30 秒、支持参考素材/配音/智能时长
        self.assertEqual(video.seedance_caps("doubao-seedance-2-5-260628"), (30, 4, True, True, True))
        # 2.0 系（含 fast）：15 秒、参考素材/配音/智能时长
        self.assertEqual(video.seedance_caps("doubao-seedance-2-0-fast"), (15, 4, True, True, True))
        self.assertEqual(video.seedance_caps("doubao-seedance-2.0"), (15, 4, True, True, True))
        # 1.5 pro：12 秒、无参考素材、有配音/智能时长
        self.assertEqual(video.seedance_caps("doubao-seedance-1.5-pro"), (12, 4, False, True, True))
        # 1.0：12 秒、无参考素材、无配音、无智能时长
        self.assertEqual(video.seedance_caps("doubao-seedance-1.0-pro"), (12, 2, False, False, False))
        # 非命名模型保守按通用区间
        self.assertEqual(video.seedance_caps("some-video-model"), (12, 2, False, False, False))
        self.assertEqual(video.seedance_caps(""), (12, 2, False, False, False))


# ─────────────────────── ② content 数组构造（纯函数） ───────────────────────
class TestBuildTaskContent(unittest.TestCase):
    def test_clean_prompt_and_first_frame(self):
        c = video.build_task_content("一只猫跳舞", image_b64="QQ==", image_mime="image/JPEG")
        self.assertEqual(c[0], {"type": "text", "text": "一只猫跳舞"})  # 提示词干净，不再追加 --resolution 等
        self.assertEqual(c[1]["type"], "image_url")
        self.assertEqual(c[1]["role"], "first_frame")
        self.assertEqual(c[1]["image_url"]["url"], "data:image/jpeg;base64,QQ==")  # mime 小写（官方要求）

    def test_reference_blocks(self):
        c = video.build_task_content(
            "以第一张图为主角",
            reference_images=[{"b64": "QQ==", "mime": "image/png"}, {"b64": "ww==", "mime": "image/webp"}],
            reference_video_urls=["https://cdn.example.com/a.mp4"],
            reference_audios=[{"url": "https://cdn.example.com/voice.mp3"}, {"b64": "eA==", "mime": "audio/WAV"}],
        )
        roles = [x.get("role") for x in c[1:]]
        self.assertEqual(roles, ["reference_image", "reference_image", "reference_video", "reference_audio", "reference_audio"])
        self.assertEqual(c[1]["image_url"]["url"], "data:image/png;base64,QQ==")
        self.assertEqual(c[3]["video_url"]["url"], "https://cdn.example.com/a.mp4")
        self.assertEqual(c[4]["audio_url"]["url"], "https://cdn.example.com/voice.mp3")
        self.assertEqual(c[5]["audio_url"]["url"], "data:audio/wav;base64,eA==")  # 音频 base64 内联 + mime 小写

    def test_text_only(self):
        self.assertEqual(video.build_task_content("文生"), [{"type": "text", "text": "文生"}])


# ─────────────────────── ③ 参考素材诚实校验 ───────────────────────
class TestValidateReferenceInputs(unittest.TestCase):
    def test_ok_when_none(self):
        video.validate_reference_inputs("doubao-seedance-1.0-pro")  # 没给参考素材→任何模型都过

    def test_unsupported_model(self):
        with self.assertRaises(RuntimeError) as cm:
            video.validate_reference_inputs("doubao-seedance-1.5-pro", reference_images=[{"b64": "QQ=="}])
        self.assertIn("不支持参考素材", str(cm.exception))
        self.assertIn("Seedance 2", str(cm.exception))  # 给换模型指引，不是干巴巴拒绝

    def test_too_many(self):
        m = "doubao-seedance-2-5"
        imgs = [{"b64": "QQ=="}] * 10
        with self.assertRaisesRegex(RuntimeError, "最多 9 张"):
            video.validate_reference_inputs(m, reference_images=imgs)
        with self.assertRaisesRegex(RuntimeError, "最多 3 个"):
            video.validate_reference_inputs(m, reference_video_urls=["https://x/a.mp4"] * 4)
        with self.assertRaisesRegex(RuntimeError, "最多 3 段"):
            video.validate_reference_inputs(
                m, reference_images=[{"b64": "QQ=="}], reference_audios=[{"url": "https://x/a.mp3"}] * 4
            )

    def test_audio_only_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "不能只给参考音频"):
            video.validate_reference_inputs("doubao-seedance-2-5", reference_audios=[{"url": "https://x/a.mp3"}])
        # 带一张参考图就合法
        video.validate_reference_inputs(
            "doubao-seedance-2-5",
            reference_images=[{"b64": "QQ=="}],
            reference_audios=[{"url": "https://x/a.mp3"}],
        )
        # 有首帧图也算「不是只给音频」
        video.validate_reference_inputs(
            "doubao-seedance-2-5", reference_audios=[{"url": "https://x/a.mp3"}], first_frame=True
        )

    def test_video_url_must_be_public(self):
        with self.assertRaisesRegex(RuntimeError, "公网"):
            video.validate_reference_inputs("doubao-seedance-2-5", reference_video_urls=["file:///D:/a.mp4"])
        video.validate_reference_inputs("doubao-seedance-2-5", reference_video_urls=["asset://ASSET_1"])


# ─────────────────────── ④ generate_video 请求体（离线捕获） ───────────────────────
class TestGenerateVideoBody(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self._old = video._req
        video._req = lambda url, key, body=None, method="POST", timeout=60: (
            self.calls.append({"url": url, "body": body, "method": method}),
            {},  # 无任务 id → 当场抛「任务创建失败」，只留请求体供断言
        )[1]

    def tearDown(self):
        video._req = self._old
        tools.set_video_gen(None)
        tools.set_video_sources([])

    def _create(self, **kw):
        base = kw.pop("base", "https://ark.cn-beijing.volces.com/api/v3")
        model = kw.pop("model", "doubao-seedance-2-5-260628")
        prompt = kw.pop("prompt", "一只猫跳舞")
        with self.assertRaises(RuntimeError):
            video.generate_video(base, "KEY", model, prompt, **kw)
        self.assertTrue(self.calls, "至少发出一次建任务请求")
        return self.calls[-1]  # 每次断言都取**最新一次**请求（同测试内多次 _create 各自对应）

    def test_body_params_new_style(self):
        call = self._create(seconds=25, ratio="9:16", resolution="1080p")
        body = call["body"]
        self.assertEqual(body["model"], "doubao-seedance-2-5-260628")
        self.assertEqual(body["resolution"], "1080p")
        self.assertEqual(body["ratio"], "9:16")
        self.assertEqual(body["duration"], 25)
        self.assertNotIn("generate_audio", body)  # 不指定 → 不发（按模型默认，2.x 默认有声）
        self.assertEqual(call["url"].endswith("/contents/generations/tasks"), True)
        # 提示词干净：不再有 --resolution/--duration/--ratio 老式后缀
        self.assertEqual(body["content"][0], {"type": "text", "text": "一只猫跳舞"})

    def test_duration_clamped_by_series(self):
        self.assertEqual(self._create(seconds=40)["body"]["duration"], 30)  # 2.5 上限 30
        self.assertEqual(self._create(seconds=1)["body"]["duration"], 4)  # 2.5 下限 4
        self.assertEqual(self._create(model="doubao-seedance-1.0-pro", seconds=15)["body"]["duration"], 12)
        self.assertEqual(self._create(model="doubao-seedance-2-0", seconds=20)["body"]["duration"], 15)

    def test_smart_duration(self):
        self.assertEqual(self._create(seconds=-1)["body"]["duration"], -1)  # 2.5 支持 -1 智能时长
        with self.assertRaisesRegex(RuntimeError, "智能时长"):
            video.generate_video("https://ark.example.com/api/v3", "k", "doubao-seedance-1.0-pro", "猫", seconds=-1)

    def test_generate_audio_flag(self):
        self.assertIs(self._create(generate_audio=False)["body"]["generate_audio"], False)
        self.assertIs(self._create(generate_audio=True)["body"]["generate_audio"], True)
        with self.assertRaisesRegex(RuntimeError, "自动配音"):
            video.generate_video(
                "https://ark.example.com/api/v3", "k", "doubao-seedance-1.0-pro", "猫", generate_audio=True
            )

    def test_reference_materials_in_body(self):
        call = self._create(
            reference_images=[{"b64": "QQ==", "mime": "image/png"}, {"b64": "ww==", "mime": "image/png"}],
            reference_video_urls=["https://cdn.example.com/ref.mp4"],
            reference_audios=[{"url": "https://cdn.example.com/v.mp3"}],
            generate_audio=True,
        )
        c = call["body"]["content"]
        self.assertEqual([x.get("role") for x in c[1:]],
                         ["reference_image", "reference_image", "reference_video", "reference_audio"])
        self.assertEqual(call["body"]["content"][0]["text"], "一只猫跳舞")  # 参数不混进提示词

    def test_unsupported_reference_model_raises_before_send(self):
        with self.assertRaisesRegex(RuntimeError, "不支持参考素材"):
            video.generate_video(
                "https://ark.example.com/api/v3", "k", "doubao-seedance-1.5-pro", "猫",
                reference_images=[{"b64": "QQ=="}],
            )
        self.assertEqual(self.calls, [], "校验失败绝不发出请求")


# ─────────────────────── ⑤ tool_make_video 工具层 ───────────────────────
class TestToolMakeVideoReferences(unittest.TestCase):
    def setUp(self):
        tools.set_video_gen({"baseURL": "https://ark.cn-beijing.volces.com/api/v3", "apiKey": "k",
                             "model": "doubao-seedance-2-5-260628"})
        tools.set_video_sources([
            {"b64": "QQ==", "mime": "image/png"},   # 最近一张
            {"b64": "ww==", "mime": "image/jpeg"},
            {"b64": "eA==", "mime": "image/png"},
        ])
        self.captured = []
        self._old = video.generate_video
        video.generate_video = lambda *a, **k: (self.captured.append({"a": a, "k": k}),
                                                {"b64": "Zg==", "mime": "video/mp4"})[1]

    def tearDown(self):
        video.generate_video = self._old
        tools.set_video_gen(None)
        tools.set_video_sources([])
        tools._CONV_IMAGES = []

    def test_no_cfg(self):
        tools.set_video_gen(None)
        out = tools.tool_make_video({"prompt": "x"})
        self.assertIn("没有配置可用的视频模型", out)

    def test_reference_last_images(self):
        r = tools.tool_make_video({
            "prompt": "以第一张参考图的产品为主角，第二张图当背景",
            "reference_last_images": 2,
            "ratio": "9:16", "seconds": 10, "generate_audio": False,
        })
        self.assertIsInstance(r, dict) and self.assertIn("side", r)
        k = self.captured[0]["k"]
        self.assertEqual(k["reference_images"], [{"b64": "QQ==", "mime": "image/png"},
                                                 {"b64": "ww==", "mime": "image/jpeg"}])  # 新→旧取前 N
        self.assertIsNone(k["image_b64"])  # 参考模式≠首帧模式
        self.assertEqual(k["ratio"], "9:16")
        self.assertEqual(k["seconds"], 10)
        self.assertIs(k["generate_audio"], False)

    def test_reference_video_and_audio_url_passthrough(self):
        tools.tool_make_video({
            "prompt": "照参考视频的运镜做新品广告",
            "reference_last_images": 1,
            "reference_video_url": "https://cdn.example.com/demo.mp4",
            "reference_audio_url": "https://cdn.example.com/voice.mp3",
        })
        k = self.captured[0]["k"]
        self.assertEqual(k["reference_video_urls"], ["https://cdn.example.com/demo.mp4"])
        self.assertEqual(k["reference_audios"], [{"url": "https://cdn.example.com/voice.mp3"}])

    def test_first_frame_still_works(self):
        r = tools.tool_make_video({"prompt": "镜头缓缓推近", "animate_last_image": True})
        self.assertIn("side", r)
        k = self.captured[0]["k"]
        self.assertEqual(k["image_b64"], "QQ==")  # 最近一张作首帧（零回归）
        self.assertIsNone(k["reference_images"])

    def test_first_frame_plus_reference_goes_reference_mode(self):
        # 两者互斥：给了参考素材就走参考模式，最近图已在参考池首位（prompt 里可写「以第一张参考图为首帧」）
        tools.tool_make_video({"prompt": "P", "animate_last_image": True, "reference_last_images": 2})
        k = self.captured[0]["k"]
        self.assertIsNone(k["image_b64"])
        self.assertEqual(len(k["reference_images"]), 2)

    def test_no_images_honest(self):
        tools.set_video_sources([])
        out = tools.tool_make_video({"prompt": "P", "reference_last_images": 3})
        self.assertIn("没找到可以作参考素材的图片", out)
        out2 = tools.tool_make_video({"prompt": "P", "animate_last_image": True})
        self.assertIn("没找到可以做成视频的图片", out2)

    def test_unsupported_model_friendly_error(self):
        tools.set_video_gen({"baseURL": "https://ark.example.com/api/v3", "apiKey": "k",
                             "model": "doubao-seedance-1.5-pro"})
        # 用真 generate_video（只 mock 传输层 _req）走真校验链：1.5 + 参考图 → 当场中文指引、绝不发请求。
        video.generate_video = self._old
        sent = []
        self._oldreq = video._req
        video._req = lambda *a, **k: (sent.append(1), {})[1]
        try:
            out = tools.tool_make_video({"prompt": "P", "reference_last_images": 1})
        finally:
            video._req = self._oldreq
        self.assertIn("不支持参考素材", out)  # 友好中文给换模型指引，不是原始报错
        self.assertEqual(sent, [])

    def test_conv_images_fallback_pool(self):
        # 后端没带 sourceImages（如外部通道）→ 退用消息图池（新在后 → 倒序成新→旧）
        tools.set_video_sources([])
        tools._CONV_IMAGES = [{"b64": "AA==", "mime": "image/png"}, {"b64": "BB==", "mime": "image/png"}]
        tools.tool_make_video({"prompt": "P", "reference_last_images": 2})
        self.assertEqual(self.captured[0]["k"]["reference_images"],
                         [{"b64": "BB==", "mime": "image/png"}, {"b64": "AA==", "mime": "image/png"}])

    def test_sources_sync_single_state(self):
        # set_video_sources 后 _VIDEO_SOURCE＝池里第一张（最近图）：图生3D/抠图共用那口零回归
        self.assertEqual(tools._VIDEO_SOURCE, {"b64": "QQ==", "mime": "image/png"})
        tools.set_video_source({"b64": "ZZ==", "mime": "image/png"})
        self.assertEqual(tools._VIDEO_SOURCES, [{"b64": "ZZ==", "mime": "image/png"}])  # 单图注入时两处一致
        tools.set_video_source(None)
        self.assertEqual(tools._VIDEO_SOURCES, [])


if __name__ == "__main__":
    unittest.main()
