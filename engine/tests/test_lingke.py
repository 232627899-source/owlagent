# -*- coding: utf-8 -*-
"""门禁：灵刻（lk888 主 / lk666 备，同一平台）统一媒体协议适配器 + 视频/语音/音乐三路的接线。

用户真机场景：他自配了灵刻聚合站（api.lk666.ai），要用它做视频 / 语音 / 音乐。这家跟 OpenAI /
火山方舟 / MiniMax 都不是一套——生图/视频/音频/TTS/音乐**统一走异步端点** POST /v1/media/generate
（返回 task_id）→ 轮询 GET /v1/media/status → 拿 result_url 下载成品。本门禁离线钉死：

  ① is_lingke 只认这家两域名(+lingkeai)，不误伤火山/MiniMax/OpenAI；
  ② _media_root 归一：完整端点削回、只到域名补 /v1、末尾 /api 去掉、/v1/images/generations 也削回；
  ③ generate_video 文生视频：建任务 URL=根+/media/generate，body 带 model+prompt+按 schema 填对的 params，
     轮询到 success 再下载 → 返回 {b64,mime:video/mp4,ext:mp4}；
  ④ 图生视频（给了本地 image_b64）如实抛错（灵刻只收公网 URL，本地 b64 传不过去），绝不悄悄退化成文生视频；
  ⑤ 只支持图生视频的模型（schema 里有必填 upload）文生视频时如实抛错，指路换文生视频模型 / 火山方舟；
  ⑥ generate_music：纯音乐 params.is_instrumental=instrumental；generate_speech：params.format=mp3、prompt=待念文字；
  ⑦ 接口错误(code=400 的 data.详情/msg，如「请先选择一个克隆音色」)如实抛出、任务失败/超时抛中文错、下载走 SSRF 安全闸；
  ⑧ 接线零回归：lk666 地址三路都改走 lingke；火山/MiniMax/OpenAI 地址一律不进 lingke（仍走各自老路）。

全程离线：把 build_opener / safe_web_opener 换成假 opener，按 URL 路由回桩 JSON / 字节；不真联网。
"""
import base64
import json
import os
import re
import unittest
import urllib.error
from unittest import mock

from owlagent_engine import lingke, video, tts, music, image as image_mod
from owlagent_engine import lingke_catalog


_MP4 = b"\x00\x00\x00\x20ftypmp42" + b"v" * 64
_MP3 = b"ID3\x04\x00" + b"a" * 64
_PNG = b"\x89PNG\r\n\x1a\n" + b"p" * 64


class _FakeResp:
    def __init__(self, payload):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self, n=-1):
        return self._b


class _MediaOpener:
    """按 URL 路由：/skills/models/ 回 schema；/media/generate 回建任务；/media/status 回状态(可多态)；其余=下载成品字节。"""

    def __init__(self, schema=None, create=None, statuses=None, media=_MP4, voices=None):
        self.calls = []            # [(method, url, body)]
        self.schema = schema or []
        # voices=None → /skills/voices 回 {"voices":[]}（走 schema 兜底）；给了列表 → 回该列表（走 voices 端点路径）。
        self.voices = voices
        self.create = create if create is not None else {"code": 200, "data": {"task_id": 777}}
        self.statuses = list(statuses or [
            {"state": "success", "is_final": True, "progress": "100",
             "result_type": "video", "result_url": "https://cos.lingkeai.vip/x.mp4"},
        ])
        self.media = media
        self._i = 0

    def open(self, req, timeout=None):
        method = req.get_method()
        url = req.full_url
        body = None
        data = getattr(req, "data", None)
        if data:
            try:
                body = json.loads(data.decode("utf-8"))
            except Exception:
                body = None
        self.calls.append((method, url, body))
        if "/skills/voices" in url:
            vs = self.voices or []
            return _FakeResp(json.dumps({"total": len(vs), "voices": vs}).encode("utf-8"))
        if "/skills/models/" in url:
            return _FakeResp(json.dumps({"params": self.schema}).encode("utf-8"))
        if url.endswith("/media/generate"):
            return _FakeResp(json.dumps(self.create).encode("utf-8"))
        if "/media/status" in url:
            st = self.statuses[min(self._i, len(self.statuses) - 1)]
            self._i += 1
            return _FakeResp(json.dumps(st).encode("utf-8"))
        return _FakeResp(self.media)  # 下载 result_url


# --- 各模型 schema 桩（取自真机 /v1/skills/models/{name}）---
_SCHEMA_GROK_VIDEO3 = [
    {"name": "prompt", "type": "textarea", "required": True},
    {"name": "aspect_ratio", "type": "radio", "required": True,
     "options": [{"value": "9:16"}, {"value": "16:9"}, {"value": "1:1"}]},
    {"name": "size", "type": "radio", "required": True,
     "options": [{"value": "720P"}, {"value": "1080P"}]},
    {"name": "duration", "type": "select", "required": True,
     "options": [{"value": "6"}, {"value": "10"}]},
]
_SCHEMA_GROK_IMAGINE = [  # 图生视频 only：images 必填 upload
    {"name": "prompt", "type": "textarea", "required": True},
    {"name": "images", "type": "upload", "required": True},
    {"name": "aspect_ratio", "type": "radio", "required": True,
     "options": [{"value": "16:9"}, {"value": "9:16"}]},
]
_SCHEMA_MUSIC = [
    {"name": "lyrics", "type": "textarea"},
    {"name": "is_instrumental", "type": "select",
     "options": [{"value": "song", "is_default": True}, {"value": "instrumental"}]},
    {"name": "sample_rate", "type": "select",
     "options": [{"value": "44100", "is_default": True}, {"value": "24000"}]},
]
_SCHEMA_TTS = [
    {"name": "speech_rate", "type": "select", "options": [{"value": "0", "is_default": True}]},
    {"name": "format", "type": "select",
     "options": [{"value": "mp3", "is_default": True}, {"value": "wav"}, {"value": "ogg_opus"}]},
]
_SCHEMA_TTS_VOICED = [  # 带音色/数值语速的 TTS schema（gemini TTS / doubao 系一类）：voice=select、speed=number
    {"name": "voice", "type": "select", "options": [
        {"value": "Serena", "label": "沉稳女声", "is_default": True},
        {"value": "Ethan", "label": "磁性男声"},
        {"value": "vivid_girl"},
    ]},
    {"name": "speed", "type": "number", "min": 0.5, "max": 2.0, "default": 1.0},
    {"name": "format", "type": "select",
     "options": [{"value": "mp3", "is_default": True}, {"value": "wav"}]},
]
_SCHEMA_TTS_DOUBAO = [  # 真机 doubao-tts-2.0：语速是带 'Nx' 标签的 select、无音色参数（音色只在 /v1/skills/voices）
    {"name": "speech_rate", "type": "select", "options": [
        {"value": "-50", "label": "0.5x"}, {"value": "-25", "label": "0.75x"},
        {"value": "0", "label": "1.0x"}, {"value": "25", "label": "1.25x"},
        {"value": "50", "label": "1.5x"}, {"value": "100", "label": "2.0x"}]},
    {"name": "emotion", "type": "select", "options": [
        {"value": "auto", "label": "Auto"}, {"value": "happy", "label": "Happy"}]},
    {"name": "format", "type": "select",
     "options": [{"value": "mp3", "label": "MP3"}, {"value": "wav", "label": "WAV"}]},
]
_VOICES_DOUBAO = [  # 真机 /v1/skills/voices?model=doubao-tts-2.0 的形状（节选 3 条；真机共 36 条）
    {"voice_id": "zh_female_vv_uranus_bigtts", "name": "Vivi 2.0", "gender": "女", "description": "多语种、方言支持"},
    {"voice_id": "zh_male_m191_uranus_bigtts", "name": "云舟 2.0", "gender": "男", "description": "成熟稳重"},
    {"voice_id": "zh_female_xiaohe_uranus_bigtts", "name": "小何 2.0", "gender": "女", "description": "清新自然"},
]
_SCHEMA_IMG = [  # Nano Banana 2 / gemini-3.1-flash-image-preview 一类：文生图，aspect_ratio 可选
    {"name": "prompt", "type": "textarea", "required": True},
    {"name": "aspect_ratio", "type": "radio", "required": True,
     "options": [{"value": "1:1", "is_default": True}, {"value": "16:9"}, {"value": "9:16"},
                 {"value": "4:1"}, {"value": "1:4"}]},
]


class _NoSleepTime:
    """只把 sleep 换成空操作、其余一律转发给真 time 模块的替身（2026-09-05）。

    为什么不能再写 `lingke.time.sleep = 空函数`：`lingke.time` 就是**全局的 time 模块本身**，
    那一行会把整个进程的 time.sleep 改掉。原来靠 tearDown 还原还勉强成立，但本文件后来加了
    「桩时钟」用例（把 lingke.time 整个重绑成假时钟），tearDown 时 `lingke.time.sleep = 原值`
    改到的是假时钟、真 time 模块再也没被还原——此后同进程里**所有**依赖真睡眠的测试全部量到 0 秒，
    engine 全量里成片假红（实测 13 条，单跑却全绿）。改成替身对象后，污染面只剩 lingke 自己这一个名字。
    """

    def __init__(self, real):
        self._real = real

    def sleep(self, *_a, **_k):  # 单测不真睡
        return None

    def __getattr__(self, name):  # time.time / monotonic / strftime… 一律走真模块
        return getattr(self._real, name)


class _Base(unittest.TestCase):
    def setUp(self):
        self._time = lingke.time                 # 真 time 模块（保住引用，之后无论谁重绑都还得回去）
        lingke.time = _NoSleepTime(self._time)   # 只影响 lingke 这一个名字，绝不动全局 time
        self._bo = lingke.build_opener
        self._swo = lingke.safe_web_opener
        self._safe = lingke.is_safe_url
        self._fs = lingke._fetch_schema
        lingke.is_safe_url = lambda u: True

    def tearDown(self):
        lingke.time = self._time   # 还原到真 time 模块（不是往 lingke.time 上写属性——那可能是别的用例塞的假时钟）
        lingke.build_opener = self._bo
        lingke.safe_web_opener = self._swo
        lingke.is_safe_url = self._safe
        lingke._fetch_schema = self._fs

    def install(self, opener):
        lingke.build_opener = lambda url, *a: opener
        lingke.safe_web_opener = lambda url, *a: opener
        # 用户 2026-07-04：参数 schema 改从静态目录 lingke_catalog 读、不再实时向平台取。生成路径的门禁仍要能
        # 注入「这个模型的 schema 长这样」——故把 _fetch_schema 也接到假 opener 的 .schema 上（等价于当年 opener 从
        # /skills/models/ 回的那份），测试体一字不改；不带 .schema 的 opener（_Boom）→ None，走最小集兜底。
        lingke._fetch_schema = lambda root, api_key, model: getattr(opener, "schema", None)
        return opener


class TestDetectAndNormalize(_Base):
    def test_is_lingke(self):
        for good in ("https://api.lk888.ai/v1", "https://api.lk666.ai/v1",
                     "HTTPS://API.LK666.AI/V1", "https://foo.lingkeai.vip/v1"):
            self.assertTrue(lingke.is_lingke(good), good)
        for bad in ("https://ark.cn-beijing.volces.com/api/v3",
                    "https://api.minimaxi.com/v1", "https://api.openai.com/v1", "", None):
            self.assertFalse(lingke.is_lingke(bad), str(bad))

    def test_media_root(self):
        self.assertEqual(lingke._media_root("https://api.lk666.ai/v1"), "https://api.lk666.ai/v1")
        self.assertEqual(lingke._media_root("https://api.lk666.ai/v1/media/generate"), "https://api.lk666.ai/v1")
        self.assertEqual(lingke._media_root("https://api.lk666.ai/v1/images/generations"), "https://api.lk666.ai/v1")
        self.assertEqual(lingke._media_root("  https://api.lk666.ai  "), "https://api.lk666.ai/v1")
        self.assertEqual(lingke._media_root("https://api.lk888.ai/api"), "https://api.lk888.ai/v1")


class TestBuildParams(_Base):
    def test_closest_duration(self):
        self.assertEqual(lingke._closest_duration(["6", "10"], 5), "6")
        self.assertEqual(lingke._closest_duration(["auto", "4", "5", "10"], 5), "5")

    def test_match_ci(self):
        self.assertEqual(lingke._match_ci(["720P", "1080P"], "720p"), "720P")
        self.assertIsNone(lingke._match_ci(["720P"], "4k"))

    def test_video_params_from_schema(self):
        p = lingke._build_params(_SCHEMA_GROK_VIDEO3, kind="video", seconds=5, resolution="720p", ratio="adaptive")
        self.assertEqual(p, {"aspect_ratio": "16:9", "size": "720P", "duration": "6"})

    def test_music_instrumental_mapping(self):
        p = lingke._build_params(_SCHEMA_MUSIC, kind="music", instrumental=True, lyrics="")
        self.assertEqual(p.get("is_instrumental"), "instrumental")
        p2 = lingke._build_params(_SCHEMA_MUSIC, kind="music", instrumental=False, lyrics="一段歌词")
        self.assertEqual(p2.get("is_instrumental"), "song")
        self.assertEqual(p2.get("lyrics"), "一段歌词")

    def test_tts_format(self):
        p = lingke._build_params(_SCHEMA_TTS, kind="tts", fmt="mp3")
        self.assertEqual(p.get("format"), "mp3")

    def test_tts_voice_picked_case_insensitive(self):
        # 用户 2026-07-03「使用体验里可选大模型朗读音色」：用户选的音色真进 params（大小写不敏感对上选项）
        p = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", voice="ethan")
        self.assertEqual(p.get("voice"), "Ethan")

    def test_tts_voice_unknown_or_empty_falls_back_default(self):
        # 选项外的值绝不硬塞（平台会 400）→ 退平台默认；没选音色也退默认
        p = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", voice="不存在的音色")
        self.assertEqual(p.get("voice"), "Serena")
        p2 = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3")
        self.assertEqual(p2.get("voice"), "Serena")

    def test_tts_speed_clamped_to_schema_range(self):
        p = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", speed=3.0)
        self.assertEqual(p.get("speed"), 2.0)   # 超上限夹回 schema max（越界值平台会拒）
        p2 = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", speed=0.8)
        self.assertEqual(p2.get("speed"), 0.8)  # 区间内原样
        p3 = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3")
        self.assertEqual(p3.get("speed"), 1.0)  # 没给语速 → schema 默认

    def test_tts_select_speech_rate_no_parseable_labels_falls_back_default(self):
        # 语速档位 label 不是 'Nx' 形式（语义不明）→ 绝不硬猜映射，退平台默认档（_SCHEMA_TTS 的 speech_rate 无 label）
        p = lingke._build_params(_SCHEMA_TTS, kind="tts", fmt="mp3", speed=1.5)
        self.assertEqual(p.get("speech_rate"), "0")

    def test_tts_select_speech_rate_mapped_from_nx_labels(self):
        # ★doubao 真机：语速档位 label 形如 0.5x~2.0x → 用户倍率就近映射到对应 value（1.5→50、0.5→-50）
        p = lingke._build_params(_SCHEMA_TTS_DOUBAO, kind="tts", fmt="mp3", speed=1.5)
        self.assertEqual(p.get("speech_rate"), "50")
        p2 = lingke._build_params(_SCHEMA_TTS_DOUBAO, kind="tts", fmt="mp3", speed=0.5)
        self.assertEqual(p2.get("speech_rate"), "-50")
        # 没给语速（default 为 None）→ 不填 speech_rate，让平台默认 1.0x 生效
        p3 = lingke._build_params(_SCHEMA_TTS_DOUBAO, kind="tts", fmt="mp3")
        self.assertNotIn("speech_rate", p3)

    def test_speed_select_value_unit(self):
        param = {"options": [{"value": "-50", "label": "0.5x"}, {"value": "0", "label": "1.0x"},
                             {"value": "50", "label": "1.5x"}, {"value": "100", "label": "2.0x"}]}
        self.assertEqual(lingke._speed_select_value(param, 1.5), "50")
        self.assertEqual(lingke._speed_select_value(param, 0.5), "-50")
        self.assertEqual(lingke._speed_select_value(param, 1.9), "100")   # 就近 2.0x
        self.assertIsNone(lingke._speed_select_value(param, None))
        self.assertIsNone(lingke._speed_select_value({"options": [{"value": "x", "label": "标准"}]}, 1.5))

    def test_voice_label_unit(self):
        self.assertEqual(lingke._voice_label({"name": "云舟 2.0", "gender": "男", "description": "成熟稳重"}),
                         "云舟 2.0 · 男 · 成熟稳重")
        self.assertEqual(lingke._voice_label({"voice_id": "abc"}), "abc")  # 只有 id → 用 id

    def test_no_schema_falls_back_minimal(self):
        p = lingke._build_params(None, kind="video", seconds=7)
        self.assertEqual(p, {"duration": "7"})


class TestGenerateVideo(_Base):
    def test_text_to_video_ok(self):
        op = self.install(_MediaOpener(
            schema=_SCHEMA_GROK_VIDEO3,
            statuses=[
                {"state": "running", "is_final": False, "progress": "0"},
                {"state": "success", "is_final": True, "progress": "100",
                 "result_type": "video", "result_url": "https://cos.lingkeai.vip/x.mp4"},
            ],
            media=_MP4,
        ))
        seen = []
        out = lingke.generate_video("https://api.lk666.ai/v1", "KEY", "grok-video-3",
                                    "一只猫在奔跑", seconds=5, on_progress=lambda p: seen.append(p))
        self.assertEqual(out["mime"], "video/mp4")
        self.assertEqual(out["ext"], "mp4")
        self.assertEqual(base64.b64decode(out["b64"]), _MP4)
        # 建任务 URL + body 正确
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[1], "https://api.lk666.ai/v1/media/generate")
        self.assertEqual(gen[2]["model"], "grok-video-3")
        self.assertEqual(gen[2]["prompt"], "一只猫在奔跑")
        self.assertEqual(gen[2]["params"], {"aspect_ratio": "16:9", "size": "720P", "duration": "6"})
        # 轮询过 status；进度有回调
        self.assertTrue(any("/media/status" in c[1] for c in op.calls))
        self.assertIn(100, seen)

    def test_image_to_video_local_b64_refused(self):
        self.install(_MediaOpener(schema=_SCHEMA_GROK_VIDEO3))
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_video("https://api.lk666.ai/v1", "KEY", "grok-video-3",
                                  "让它动起来", image_b64="AAAA", image_mime="image/png")
        self.assertIn("公网", str(ctx.exception))

    def test_required_upload_model_refused(self):
        self.install(_MediaOpener(schema=_SCHEMA_GROK_IMAGINE))
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_video("https://api.lk666.ai/v1", "KEY",
                                  "grok-imagine-video-1.5-preview", "文生视频试试")
        self.assertIn("图生视频", str(ctx.exception))


class TestGenerateImage(_Base):
    """灵刻文生图：建任务 URL=根+/media/generate，轮询到 success 再下载 → 返回 [{b64, mime}]（与 image._extract_images 同形）。"""

    def test_text_to_image_ok(self):
        op = self.install(_MediaOpener(
            schema=_SCHEMA_IMG,
            statuses=[
                {"state": "running", "is_final": False, "progress": "0"},
                {"state": "success", "is_final": True, "progress": "100",
                 "result_type": "image", "result_url": "https://cos.lingkeai.vip/x.png"},
            ],
            media=_PNG,
        ))
        out = lingke.generate_image("https://api.lk888.ai/v1", "KEY",
                                    "gemini-3.1-flash-image-preview", "一只戴眼镜的橘猫", size="1024x1024")
        self.assertIsInstance(out, list)
        self.assertEqual(out[0]["mime"], "image/png")
        self.assertEqual(base64.b64decode(out[0]["b64"]), _PNG)
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[1], "https://api.lk888.ai/v1/media/generate")
        self.assertEqual(gen[2]["model"], "gemini-3.1-flash-image-preview")
        self.assertEqual(gen[2]["prompt"], "一只戴眼镜的橘猫")
        self.assertEqual(gen[2]["params"].get("aspect_ratio"), "1:1")  # 1024×1024 → 方形 1:1

    def test_full_media_endpoint_pasted_normalized(self):
        """用户真机：把完整 /media/generate 端点整段贴进「接入地址」——也要归一到 /v1 再建任务，绝不出错地址、绝不翻倍。"""
        op = self.install(_MediaOpener(
            schema=_SCHEMA_IMG,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "image", "result_url": "https://cos.lingkeai.vip/x.png"}],
            media=_PNG,
        ))
        out = lingke.generate_image("https://api.lk888.ai/v1/media/generate", "KEY",
                                    "gemini-3.1-flash-image-preview", "海报主视觉")
        self.assertEqual(out[0]["mime"], "image/png")
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[1], "https://api.lk888.ai/v1/media/generate")

    def test_wide_size_maps_to_aspect_ratio(self):
        op = self.install(_MediaOpener(
            schema=_SCHEMA_IMG,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "image", "result_url": "https://cos.lingkeai.vip/x.png"}],
            media=_PNG,
        ))
        lingke.generate_image("https://api.lk888.ai/v1", "KEY", "gemini-3.1-flash-image-preview",
                              "超宽横幅", size="4096x1024")
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"].get("aspect_ratio"), "4:1")  # 4096×1024 → 4:1 超宽

    def test_size_to_ratio(self):
        self.assertEqual(lingke._size_to_ratio("1024x1792"), "9:16")
        self.assertEqual(lingke._size_to_ratio("1792x1024"), "16:9")
        self.assertEqual(lingke._size_to_ratio("1024x1024"), "1:1")
        self.assertEqual(lingke._size_to_ratio(""), "adaptive")
        self.assertEqual(lingke._size_to_ratio("abc"), "adaptive")

    def test_img_mime_from_bytes(self):
        self.assertEqual(lingke._img_mime_from_bytes(_PNG), "image/png")
        self.assertEqual(lingke._img_mime_from_bytes(b"\xff\xd8\xff\xe0junk"), "image/jpeg")
        self.assertEqual(lingke._img_mime_from_bytes(b"RIFF????WEBPxx"), "image/webp")
        self.assertEqual(lingke._img_mime_from_bytes(b"", "https://x/y.jpg"), "image/jpeg")


class TestGenerateAudio(_Base):
    def test_music_ok(self):
        self.install(_MediaOpener(
            schema=_SCHEMA_MUSIC,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/song.mp3"}],
            media=_MP3,
        ))
        out = lingke.generate_music("https://api.lk666.ai/v1", "KEY", "music-2.5+",
                                    "温暖治愈的轻音乐", instrumental=True)
        self.assertEqual(out["mime"], "audio/mpeg")
        self.assertEqual(out["ext"], "mp3")
        self.assertEqual(base64.b64decode(out["b64"]), _MP3)

    def test_speech_ok_and_body(self):
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        out = lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0", "你好，测试")
        self.assertEqual(out["ext"], "mp3")
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["prompt"], "你好，测试")
        self.assertEqual(gen[2]["params"].get("format"), "mp3")

    def test_speech_body_carries_chosen_voice_and_speed(self):
        # 用户选的音色/语速必须真进建任务请求体（此前 generate_speech 收了 voice_id/speed 却悄悄丢掉——钉死不回潮）
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS_VOICED,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "gemini-2.5-flash-tts",
                               "你好", voice_id="ethan", speed=1.4)
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"].get("voice"), "Ethan")  # 大小写不敏感对上选项、真进请求体
        self.assertEqual(gen[2]["params"].get("speed"), 1.4)

    def test_speech_no_voice_uses_platform_default(self):
        # 没选音色（voice_id 空）→ 用平台默认音色；语速 1.0＝默认 → 不显式覆盖、让 schema 默认生效
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS_VOICED,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "gemini-2.5-flash-tts", "你好", speed=1.0)
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"].get("voice"), "Serena")
        self.assertEqual(gen[2]["params"].get("speed"), 1.0)  # 来自 schema 默认，而非用户覆盖

    def test_speech_injects_speaker_for_doubao_no_schema_voice(self):
        # ★真机核心（用户 2026-07-03「doubao-tts-2.0 也要能选朗读音色」）：doubao 的 schema 里**没有**音色参数，
        # 音色只在 /v1/skills/voices；平台用 params.speaker 收音色（已真机实测：换成 voice_id/voice_type/voice 都被
        # 静默忽略、只有传错 speaker 值才报「资源ID与发言者相关资源不匹配」）。用户选了音色→必须注入 speaker=voice_id，
        # 否则平台永远用默认女声＝假装能选实则没选。语速档位也一并按 Nx 标签就近映射进请求体。
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS_DOUBAO,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0",
                               "你好", voice_id="zh_male_m191_uranus_bigtts", speed=1.5)
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"].get("speaker"), "zh_male_m191_uranus_bigtts")
        self.assertEqual(gen[2]["params"].get("speech_rate"), "50")

    def test_speech_no_voice_no_speaker_injected(self):
        # 没选音色（voice_id 空）→ 不注入 speaker，让平台用默认嗓音（绝不硬塞空值）
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS_DOUBAO,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0", "你好")
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertNotIn("speaker", gen[2].get("params", {}))

    def test_speech_schema_voice_param_not_double_written_as_speaker(self):
        # 个别模型把音色写在 schema 里（voice select）→ _build_params 已填 voice，就**不再**另注入 speaker（尊重 schema、不双写）
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS_VOICED,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "gemini-2.5-flash-tts", "你好", voice_id="ethan")
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"].get("voice"), "Ethan")
        self.assertNotIn("speaker", gen[2]["params"])


class TestSpeechVoicesList(_Base):
    """音色列表（用户 2026-07-03「使用体验里可选大模型朗读音色」）：从平台 schema 列真实选项，取不到如实回空，绝不编造。"""

    def test_list_from_voices_endpoint(self):
        # ★doubao-tts-2.0：音色只在 /v1/skills/voices（真机 36 条）→ id=voice_id、label=名字·性别·描述、首个标默认
        self.install(_MediaOpener(schema=_SCHEMA_TTS_DOUBAO, voices=_VOICES_DOUBAO))
        out = lingke.list_speech_voices("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0")
        self.assertEqual(out, [
            {"id": "zh_female_vv_uranus_bigtts", "label": "Vivi 2.0 · 女 · 多语种、方言支持", "default": True},
            {"id": "zh_male_m191_uranus_bigtts", "label": "云舟 2.0 · 男 · 成熟稳重", "default": False},
            {"id": "zh_female_xiaohe_uranus_bigtts", "label": "小何 2.0 · 女 · 清新自然", "default": False},
        ])

    def test_voices_endpoint_preferred_over_schema(self):
        # voices 端点非空时优先用它（更全），即便 schema 里也声明了音色参数也不用 schema 的
        self.install(_MediaOpener(schema=_SCHEMA_TTS_VOICED, voices=_VOICES_DOUBAO))
        out = lingke.list_speech_voices("https://api.lk666.ai/v1", "KEY", "some-tts")
        self.assertEqual(out[0]["id"], "zh_female_vv_uranus_bigtts")  # 来自 voices 端点，不是 schema 的 Serena

    def test_list_from_schema_when_voices_endpoint_empty(self):
        # voices 端点空 → 退回扫 schema 里声明的音色类 select 参数（个别模型把音色写在 schema 里）
        self.install(_MediaOpener(schema=_SCHEMA_TTS_VOICED))  # voices=None → 该端点回空
        out = lingke.list_speech_voices("https://api.lk666.ai/v1", "KEY", "gemini-2.5-flash-tts")
        self.assertEqual(out, [
            {"id": "Serena", "label": "沉稳女声", "default": True},
            {"id": "Ethan", "label": "磁性男声", "default": False},
            {"id": "vivid_girl", "label": "vivid_girl", "default": False},  # 平台没给展示名 → 用取值本身
        ])

    def test_no_voice_param_returns_empty(self):
        self.install(_MediaOpener(schema=_SCHEMA_TTS))
        self.assertEqual(lingke.list_speech_voices("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0"), [])

    def test_schema_unreachable_returns_empty(self):
        class _Boom:
            def open(self, req, timeout=None):
                raise OSError("网络不通")

        self.install(_Boom())
        self.assertEqual(lingke.list_speech_voices("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0"), [])


class TestErrorsAndSafety(_Base):
    def test_create_error_detail_surfaced(self):
        self.install(_MediaOpener(create={"code": 400, "data": {"详情": "缺少必要参数 prompt"},
                                          "msg": "Invalid request parameters"}))
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_video("https://api.lk666.ai/v1", "KEY", "grok-video-3", "x")
        self.assertIn("缺少必要参数 prompt", str(ctx.exception))

    def test_clone_voice_error_surfaced(self):
        self.install(_MediaOpener(create={"code": 400, "data": None, "msg": "请先选择一个克隆音色"}))
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "speech-2.8", "念一段")
        self.assertIn("请先选择一个克隆音色", str(ctx.exception))

    def test_create_error_under_cn_error_key_surfaced(self):
        # 真机实测：有些拒绝把可读原因放在 data.错误（而非 data.详情）里——也要如实捞出来转述，
        # 否则只剩一句泛泛的 msg，用户看不到「到底哪里错」。（钉死本轮对 _create_task 的加固）
        self.install(_MediaOpener(create={
            "code": 400,
            "data": {"错误字段": ["images"], "错误": "字段 images 只接受公网可访问的 URL，不支持 base64"},
            "msg": "参数校验未通过",
        }))
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_music("https://api.lk666.ai/v1", "KEY", "music-2.5+", "轻音乐")
        self.assertIn("只接受公网可访问的 URL", str(ctx.exception))

    def test_task_failed(self):
        self.install(_MediaOpener(statuses=[{"state": "failed", "is_final": True, "error": "内容不合规"}]))
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_video("https://api.lk666.ai/v1", "KEY", "grok-video-3", "x")
        self.assertIn("内容不合规", str(ctx.exception))

    def test_download_ssrf_blocked(self):
        self.install(_MediaOpener(
            statuses=[{"state": "success", "is_final": True,
                       "result_type": "video", "result_url": "http://127.0.0.1/x.mp4"}]))
        lingke.is_safe_url = lambda u: False  # 模拟命中内网/本机
        with self.assertRaises(RuntimeError) as ctx:
            lingke.generate_video("https://api.lk666.ai/v1", "KEY", "grok-video-3", "x")
        self.assertIn("非公网", str(ctx.exception))


class _Marker(RuntimeError):
    pass


class TestWiringZeroRegression(unittest.TestCase):
    """接线：lk666 三路都改走 lingke；火山/MiniMax/OpenAI 一律不进 lingke（仍走各自老路）。"""

    def setUp(self):
        self._v = lingke.generate_video
        self._s = lingke.generate_speech
        self._m = lingke.generate_music
        self._vreq = video._req

    def tearDown(self):
        lingke.generate_video = self._v
        lingke.generate_speech = self._s
        lingke.generate_music = self._m
        video._req = self._vreq

    def test_video_lk666_routes_to_lingke(self):
        lingke.generate_video = lambda *a, **k: {"b64": "Zg==", "mime": "video/mp4", "ext": "mp4", "_via": "lingke"}
        out = video.generate_video("https://api.lk666.ai/v1", "K", "grok-video-3", "cat")
        self.assertEqual(out.get("_via"), "lingke")

    def test_video_volces_bypasses_lingke(self):
        lingke.generate_video = lambda *a, **k: (_ for _ in ()).throw(AssertionError("lingke should NOT be called"))
        video._req = lambda *a, **k: (_ for _ in ()).throw(_Marker("VOLCES_REACHED"))
        with self.assertRaises(_Marker):
            video.generate_video("https://ark.cn-beijing.volces.com/api/v3", "K", "doubao-seedance", "cat")

    def test_speech_lk666_routes_to_lingke(self):
        lingke.generate_speech = lambda *a, **k: {"b64": "Zg==", "mime": "audio/mpeg", "ext": "mp3", "_via": "lingke"}
        out = tts.generate_speech("https://api.lk666.ai/v1", "K", "doubao-tts-2.0", "你好")
        self.assertEqual(out.get("_via"), "lingke")

    def test_speech_openai_not_lingke_raises(self):
        # 非灵刻非 MiniMax → 仍走原「未接入」拒绝（不进 lingke）
        with self.assertRaises(RuntimeError) as ctx:
            tts.generate_speech("https://api.openai.com/v1", "K", "tts-1", "你好")
        self.assertIn("MiniMax", str(ctx.exception))

    def test_music_lk666_routes_to_lingke(self):
        lingke.generate_music = lambda *a, **k: {"b64": "Zg==", "mime": "audio/mpeg", "ext": "mp3", "_via": "lingke"}
        out = music.generate_music("https://api.lk666.ai/v1", "K", "suno-v4.5", "轻音乐")
        self.assertEqual(out.get("_via"), "lingke")

    def test_music_openai_not_lingke_raises(self):
        with self.assertRaises(RuntimeError) as ctx:
            music.generate_music("https://api.openai.com/v1", "K", "suno", "轻音乐")
        self.assertIn("MiniMax", str(ctx.exception))


class TestImageWiring(unittest.TestCase):
    """接线：灵刻地址生图改走 lingke.generate_image(/media/generate)；非灵刻地址仍走 OpenAI /images/generations，不进 lingke。"""

    def setUp(self):
        self._gi = lingke.generate_image
        self._req = image_mod._open_images_request

    def tearDown(self):
        lingke.generate_image = self._gi
        image_mod._open_images_request = self._req

    def test_lingke_image_routes_to_media(self):
        lingke.generate_image = lambda *a, **k: [{"b64": "cA==", "mime": "image/png", "_via": "lingke"}]
        out = image_mod.generate_image("https://api.lk888.ai/v1", "K", "gemini-3.1-flash-image-preview", "cat")
        self.assertEqual(out[0].get("_via"), "lingke")

    def test_lingke_full_media_endpoint_routes_to_media(self):
        # 用户真机：接入地址整段贴了 /v1/media/generate —— is_lingke 照样认出、改走媒体端点（_media_root 再归一）。
        lingke.generate_image = lambda *a, **k: [{"b64": "cA==", "mime": "image/png", "_via": "lingke"}]
        out = image_mod.generate_image("https://api.lk666.ai/v1/media/generate", "K",
                                       "gemini-3.1-flash-image-preview", "cat")
        self.assertEqual(out[0].get("_via"), "lingke")

    def test_non_lingke_image_bypasses_lingke(self):
        lingke.generate_image = lambda *a, **k: (_ for _ in ()).throw(AssertionError("非灵刻不该进 lingke"))
        seen = {}

        def _fake_req(req, model, url, timeout):
            seen["url"] = url
            return {"data": [{"b64_json": base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 8).decode()}]}

        image_mod._open_images_request = _fake_req  # 替掉真正发请求那步（它才会 _throttle），无需动 _MIN_INTERVAL
        image_mod.generate_image("https://api.gpt-relay.com/v1", "K", "gpt-image-2", "cat")
        self.assertEqual(seen["url"], "https://api.gpt-relay.com/v1/images/generations")

    def test_lingke_edit_image_sends_data_url(self):
        # 2026-09-01 起：灵刻改图先试 data URL 直传「参考图片」参数（gpt-image-2/Nano Banana 支持图生图），
        #   不再一概以「需公网地址」拒收；平台真拒时抛它的真实原因（绝不退化文生图）。
        src = base64.b64encode(b"PNG").decode()
        seen = {}
        with mock.patch.object(lingke, "_fetch_schema", lambda *a, **k: {"params": [{"name": "images", "type": "upload"}]}), \
                mock.patch.object(lingke, "_create_task", lambda root, key, model, prompt, params: seen.update(params=params) or "t-1"), \
                mock.patch.object(lingke, "_poll", lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/e.png"}), \
                mock.patch.object(lingke, "_download_with_retry", lambda *a, **k: b"edited"):
            out = image_mod.edit_image("https://api.lk888.ai/v1", "K", "gemini-3.1-flash-image-preview",
                                       "把红框文字改掉", src, "image/png")
        imgs = seen.get("params", {}).get("images")
        self.assertTrue(imgs and imgs[0].startswith("data:image/png;base64,"), "灵刻改图必须把原图按 data URL 传给「参考图片」参数")
        self.assertEqual(out[0]["b64"], base64.b64encode(b"edited").decode("ascii"))


class TestFetchMediaSchema(_Base):
    """用户 2026-07-04「照他给的《大模型调用平台开放API文档整理》离线填死、不再自动更新」：
    fetch_media_schema 改从静态目录 lingke_catalog 读该媒体模型的完整功能与参数（面板「功能备注 + 参数配置表单」
    直接用），**不再实时向平台取**（平台 /v1/skills/models/{name} 要登录后台才看得到参数，导致面板一直填不上）；
    非灵刻厂商 / 表里没有该模型 → None（守诚实边界）。"""

    def test_reads_from_static_catalog(self):
        from owlagent_engine import lingke_catalog
        sch = lingke.fetch_media_schema("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0")
        self.assertIsNotNone(sch)
        self.assertEqual(sch["name"], "doubao-tts-2.0")
        self.assertTrue(sch["display_name"])                    # 展示名照文档填死、非空
        self.assertIsInstance(sch["tags"], list)
        self.assertIsInstance(sch["params"], list)
        self.assertTrue(sch["params"])
        # 面板取的就是目录访问器 schema_for 的那份（同源同形）
        from owlagent_engine.lingke_current import CURRENT_CATALOG
        self.assertEqual(sch, CURRENT_CATALOG["doubao-tts-2.0"])
        # 每个参数都带 name/label/type/required；有 options 的（enum / 带选项的 bool）每项含 label/value
        for p in sch["params"]:
            self.assertLessEqual({"name", "label", "type", "required"}, set(p))
            for o in p.get("options", []):
                self.assertIn("label", o)
                self.assertIn("value", o)

    def test_result_is_deepcopy_safe(self):
        # 返回深拷贝：面板改了它不该污染目录（下次取还是原样）
        a = lingke.fetch_media_schema("https://api.lk666.ai/v1", "KEY", "viduq3")
        a["display_name"] = "改坏了"
        a["params"].append({"name": "_hacked"})
        b = lingke.fetch_media_schema("https://api.lk666.ai/v1", "KEY", "viduq3")
        self.assertNotEqual(b["display_name"], "改坏了")
        self.assertTrue(all(p.get("name") != "_hacked" for p in b["params"]))

    def test_non_lingke_returns_none(self):
        # 非灵刻地址：直接 None，绝不编造（火山/OpenAI 的媒体参数不从这里来）
        self.assertIsNone(lingke.fetch_media_schema("https://api.openai.com/v1", "K", "gpt-image-2"))

    def test_never_touches_network(self):
        # ★本轮改动的核心保证：连灵刻地址也**绝不联网**（用户就是因为「要登录后台才拿得到参数」才改成离线填死的）。
        # 装一个「一 open 就爆」的 opener，fetch 仍正常返回目录内容 → 证明它压根没走网络。
        class _Boom:
            def open(self, req, timeout=None):
                raise AssertionError("fetch_media_schema 不该联网")

        self.install(_Boom())
        sch = lingke.fetch_media_schema("https://api.lk666.ai/v1", "K", "doubao-tts-2.0")
        self.assertEqual(sch["name"], "doubao-tts-2.0")

    def test_unknown_model_returns_none(self):
        self.assertIsNone(lingke.fetch_media_schema("https://api.lk666.ai/v1", "K", "totally-not-a-model"))


class TestUserParamsOverlay(_Base):
    """用户 2026-07-03「把这个多模态大模型的所有功能都配置进去，不要偷懒」：
    用户在「参数配置」里显式选的参数值覆盖自动推断——只认 schema 真有的参数名 + 合法值（select 必须是选项、
    number 夹进 min/max、switch 归一布尔），off-schema 键/非法值一律丢弃（绝不硬塞让平台 400）。"""

    def test_user_value_overrides_auto_inference(self):
        # 视频自动推断 size=720P/duration=6；用户选 1080P/10 秒 → 覆盖；不认的键 foo 丢弃
        p = lingke._build_params(_SCHEMA_GROK_VIDEO3, kind="video", seconds=5, resolution="720p",
                                 ratio="adaptive", user_params={"size": "1080P", "duration": "10", "foo": "bar"})
        self.assertEqual(p["size"], "1080P")
        self.assertEqual(p["duration"], "10")
        self.assertNotIn("foo", p)

    def test_illegal_select_value_dropped_keeps_auto(self):
        # 用户填了选项外的 size（4K 不在 720P/1080P 里）→ 丢弃、保留自动推断的 720P（绝不硬塞让平台 400）
        p = lingke._build_params(_SCHEMA_GROK_VIDEO3, kind="video", seconds=5, resolution="720p",
                                 ratio="adaptive", user_params={"size": "4K"})
        self.assertEqual(p["size"], "720P")

    def test_number_clamped_to_min_max(self):
        p = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", user_params={"speed": 9})
        self.assertEqual(p["speed"], 2.0)   # 超上限夹回 max
        p2 = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", user_params={"speed": 1.3})
        self.assertEqual(p2["speed"], 1.3)  # 区间内原样
        p3 = lingke._build_params(_SCHEMA_TTS_VOICED, kind="tts", fmt="mp3", user_params={"speed": "abc"})
        self.assertEqual(p3["speed"], 1.0)  # 非数字丢弃 → 保留 schema 默认

    def test_number_integer_kept_integer(self):
        # emotion_scale min1/max5 default4：用户选 3 → 保持整数 3（不写成 3.0，免得平台挑剔类型）
        sch = [{"name": "emotion_scale", "type": "number", "min": 1, "max": 5, "default": 4}]
        p = lingke._build_params(sch, kind="tts", fmt="mp3", user_params={"emotion_scale": 3})
        self.assertEqual(p["emotion_scale"], 3)
        self.assertIsInstance(p["emotion_scale"], int)

    def test_switch_coerced_to_bool(self):
        sch = [{"name": "web_search", "type": "switch", "default": False}]
        self.assertEqual(lingke._build_params(sch, kind="image", user_params={"web_search": "true"})["web_search"], True)
        self.assertEqual(lingke._build_params(sch, kind="image", user_params={"web_search": "0"})["web_search"], False)
        self.assertEqual(lingke._build_params(sch, kind="image", user_params={"web_search": True})["web_search"], True)

    def test_doubao_emotion_and_format_now_configurable(self):
        # ★Ask 7 核心：doubao-tts 的 emotion/format 此前只吃平台默认（自动推断不碰）→ 现在用户可配、真进请求体。
        # 没配时 emotion 不出现（用平台默认）；配了 happy + wav 就都进 params。
        auto = lingke._build_params(_SCHEMA_TTS_DOUBAO, kind="tts", fmt="mp3")
        self.assertNotIn("emotion", auto)
        p = lingke._build_params(_SCHEMA_TTS_DOUBAO, kind="tts", fmt="mp3",
                                 user_params={"emotion": "happy", "format": "wav"})
        self.assertEqual(p["emotion"], "happy")
        self.assertEqual(p["format"], "wav")   # 用户显式选 wav 覆盖了自动的 mp3

    def test_no_schema_ignores_user_params(self):
        # 拿不到 schema 时无法校验参数合法性 → 一律不发用户参数（宁可退平台默认，绝不盲发可能被拒的键）
        p = lingke._build_params(None, kind="video", seconds=7, user_params={"size": "1080P"})
        self.assertEqual(p, {"duration": "7"})

    def test_underscore_prefixed_param_skipped(self):
        # 下划线开头＝内部/不可配项（与前端 isConfigurableParam 同口径）：即便 schema 里真有、用户也填了，也不下发。
        sch = [{"name": "_internal", "type": "string"}, {"name": "size", "type": "select",
                "options": [{"value": "720P"}, {"value": "1080P"}]}]
        p = lingke._build_params(sch, kind="video", seconds=5, resolution="720p",
                                 user_params={"_internal": "x", "size": "1080P"})
        self.assertNotIn("_internal", p)
        self.assertEqual(p["size"], "1080P")


class TestUserParamsEndToEnd(_Base):
    """端到端：generate_speech 收到 user_params → 真进 /media/generate 请求体（与音色 speaker、语速一起）。"""

    def test_speech_user_params_reach_request_body(self):
        op = self.install(_MediaOpener(
            schema=_SCHEMA_TTS_DOUBAO,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "audio", "result_url": "https://cos.lingkeai.vip/say.mp3"}],
            media=_MP3,
        ))
        lingke.generate_speech("https://api.lk666.ai/v1", "KEY", "doubao-tts-2.0", "你好",
                               voice_id="zh_male_m191_uranus_bigtts", speed=1.5,
                               user_params={"emotion": "happy", "format": "wav", "foo": "bar"})
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        params = gen[2]["params"]
        self.assertEqual(params["speaker"], "zh_male_m191_uranus_bigtts")  # 音色仍走 speaker 注入
        self.assertEqual(params["speech_rate"], "50")                       # 语速 1.5x 就近映射
        self.assertEqual(params["emotion"], "happy")                        # 用户配的情感进请求体
        self.assertEqual(params["format"], "wav")                          # 用户配的格式覆盖默认
        self.assertNotIn("foo", params)                                    # off-schema 键丢弃

    def test_video_user_params_reach_request_body(self):
        op = self.install(_MediaOpener(
            schema=_SCHEMA_GROK_VIDEO3,
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "video", "result_url": "https://cos.lingkeai.vip/x.mp4"}],
            media=_MP4,
        ))
        lingke.generate_video("https://api.lk666.ai/v1", "KEY", "grok-video-3", "一只猫", seconds=5,
                              user_params={"size": "1080P"})
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"]["size"], "1080P")  # 用户选的清晰度覆盖自动 720P


class TestNormType(unittest.TestCase):
    """文档原词 → 引擎内部词的归一（静态目录沿用《API 文档》原词，生成侧按内部词分支，用 _norm_type 在边界统一）。"""

    def test_doc_words_map_to_engine_words(self):
        self.assertEqual(lingke._norm_type("enum"), "select")
        self.assertEqual(lingke._norm_type("bool"), "switch")
        self.assertEqual(lingke._norm_type("boolean"), "switch")
        self.assertEqual(lingke._norm_type("string"), "textarea")
        self.assertEqual(lingke._norm_type("integer"), "number")
        self.assertEqual(lingke._norm_type("float"), "number")

    def test_engine_words_pass_through(self):
        for t in ("select", "radio", "switch", "number", "textarea", "upload"):
            self.assertEqual(lingke._norm_type(t), t)

    def test_accepts_param_dict_and_unknown(self):
        self.assertEqual(lingke._norm_type({"type": "ENUM"}), "select")   # 取 dict 的 type、大小写不敏感
        self.assertEqual(lingke._norm_type("weird"), "weird")             # 未知类型原样小写透传
        self.assertEqual(lingke._norm_type({}), "")


class TestOptionsWins(_Base):
    """★中央规则「有 options 即当下拉」（与前端 ModelManager.isSelectParam 同一处理）：
    bool 型常带 false/true 两个 options → 按选项精确匹配、回传选项原值；只有**没有 options** 的 bool 才走真开关。"""

    def test_bool_with_options_coerces_to_option_string(self):
        param = {"name": "off_peak", "type": "bool",
                 "options": [{"value": "false"}, {"value": "true"}]}
        self.assertEqual(lingke._coerce_user_value(param, "true"), "true")   # 回传选项原值（字符串），不是 Python True
        self.assertEqual(lingke._coerce_user_value(param, "FALSE"), "false")  # 大小写不敏感对上选项
        self.assertIsNone(lingke._coerce_user_value(param, "maybe"))          # 选项外 → 丢弃

    def test_bool_without_options_coerces_to_python_bool(self):
        param = {"name": "add_subtitle", "type": "bool"}
        self.assertIs(lingke._coerce_user_value(param, "true"), True)
        self.assertIs(lingke._coerce_user_value(param, "0"), False)

    def test_build_params_bool_with_options_via_user(self):
        # 目录真样：viduq3 的 off_peak 是「带 false/true 选项的 bool」→ 用户开启 → 请求体里是选项原值 'true'
        sch = lingke_catalog.params_for("viduq3")
        p = lingke._build_params(sch, kind="video", seconds=8, resolution="1080p", ratio="16:9",
                                 user_params={"off_peak": "true"})
        self.assertEqual(p["off_peak"], "true")
        # 必填 enum 也都填齐（否则平台会因缺必填参数 400）
        for req in ("model_variant", "resolution", "duration", "aspect_ratio"):
            self.assertIn(req, p)

    def test_catalog_backed_generation_no_network(self):
        # 端到端：generate_video 走静态目录取 viduq3 的 schema（不联网），把用户参数填进 /media/generate 请求体。
        op = self.install(_MediaOpener(
            schema=lingke_catalog.params_for("viduq3"),   # 等价于目录内容，喂给假 opener 的 .schema
            statuses=[{"state": "success", "is_final": True, "progress": "100",
                       "result_type": "video", "result_url": "https://cos.lingkeai.vip/x.mp4"}],
            media=_MP4,
        ))
        lingke.generate_video("https://api.lk666.ai/v1", "KEY", "viduq3", "一只猫", seconds=8,
                              resolution="1080p", ratio="16:9", user_params={"off_peak": "true"})
        gen = [c for c in op.calls if c[1].endswith("/media/generate")][0]
        self.assertEqual(gen[2]["params"]["off_peak"], "true")


class TestCatalogIntegrity(unittest.TestCase):
    """静态目录 lingke_catalog 的形状与完整性（★由 tools/gen_lingke_catalog.py 从 docx 生成，勿手改条目）。"""

    _ALLOWED_TYPES = {"upload", "enum", "bool", "string", "number", "textarea", "integer", "float"}

    def test_count_and_entry_shape(self):
        cat = lingke_catalog.MEDIA_CATALOG
        self.assertEqual(len(cat), 72)   # 生图 18 · 视频 47 · 音频 7
        for mid, e in cat.items():
            self.assertEqual(set(e.keys()), {"display_name", "description", "tags", "input_hint", "params"}, mid)
            self.assertNotIn("category", e)          # 归类只由 relayCatalog.ts / relay-catalog.ts 负责，本表不重复
            self.assertIsInstance(e["tags"], list)
            self.assertIsInstance(e["params"], list)

    def test_param_shape_and_upload_has_no_options(self):
        for mid, e in lingke_catalog.MEDIA_CATALOG.items():
            for p in e["params"]:
                self.assertLessEqual({"name", "label", "type", "required"}, set(p), (mid, p.get("name")))
                self.assertIn(p["type"], self._ALLOWED_TYPES, (mid, p.get("name"), p["type"]))
                # upload 只收公网 URL，其「可选值」是最大张数等垃圾、绝不能当选项 → 生成时已剥掉
                if p["type"] == "upload":
                    self.assertNotIn("options", p, (mid, p["name"]))
                for o in p.get("options", []):
                    self.assertIn("label", o)
                    self.assertIn("value", o)

    def test_accessors_none_and_deepcopy(self):
        self.assertIsNone(lingke_catalog.schema_for("nope"))
        self.assertIsNone(lingke_catalog.params_for("nope"))
        a = lingke_catalog.params_for("viduq3")
        a.append({"name": "_x"})
        b = lingke_catalog.params_for("viduq3")
        self.assertTrue(all(p.get("name") != "_x" for p in b))   # 返回深拷贝，改了不污染目录

    def test_ids_match_frontend_relay_catalog(self):
        # 硬不变式：新旧目录合并后的 id 必须与前端权威分类表 relayCatalog.ts 完全一致（生成/归类两处对齐、零漏零多）。
        ts = os.path.join(os.path.dirname(__file__), os.pardir, os.pardir,
                          "apps", "frontend", "src", "data", "relayCatalog.ts")
        if not os.path.exists(ts):
            self.skipTest("relayCatalog.ts 不在（引擎单独分发时无前端源）——跳过 id 对齐校验")
        with open(ts, encoding="utf-8") as f:
            relay_ids = set(re.findall(r'id:\s*"([^"]+)"', f.read()))
        from owlagent_engine import lingke_catalog_extra, lingke_current
        self.assertEqual(set(lingke_catalog.MEDIA_CATALOG) | set(lingke_catalog_extra.EXTRA_CATALOG)
                         | set(lingke_current.CURRENT_CATALOG), relay_ids)


class _FakeClock:
    """桩时钟：sleep 不真睡、只把表往前拨，让「连续失败多久」这类时长判定在单测里秒级跑完且完全确定。"""

    def __init__(self, t0=1000.0):
        self.now = float(t0)

    def time(self):
        return self.now

    monotonic = time

    def sleep(self, s):
        self.now += float(s or 0)


class TestPollFailAccounting(_Base):
    """T173（用户 2026-09-05）：轮询期取状态失败的记账。

    改前：`except ...: continue` 把所有取状态失败一律忽略——密钥错/任务号不存在也要空转到 600 秒才报「超时」。
    改后分两档，且**都带任务号 + 取回话术**（放弃轮询 ≠ 丢成品）：
      · 终态类（HTTP 400/401/403/404）连续 2 次即抛——永远不会自愈，早说早好；
      · 网络类要「连续失败满 5 分钟」**且**「已用掉六成超时预算」才抛——
        断网五分半后恢复的任务照旧能出片（铁律 0：不许把本来能等到的成品丢掉）。
    """

    def _use_clock(self):
        clock = _FakeClock()
        real = lingke.time
        lingke.time = clock
        self.addCleanup(lambda: setattr(lingke, "time", real))
        return clock

    @staticmethod
    def _http(code):
        return urllib.error.HTTPError("https://x", code, "boom", {}, None)

    def test_terminal_http_gives_up_fast_with_task_id_and_retake(self):
        self._use_clock()
        calls = []

        def _get(url, key, timeout):
            calls.append(url)
            raise self._http(401)

        with mock.patch.object(lingke, "_get", _get):
            with self.assertRaises(RuntimeError) as cm:
                lingke._poll("https://api.lk666.ai/v1", "K", "T-401", poll_timeout=600)
        s = str(cm.exception)
        self.assertIn("401", s, "鉴权错要如实说是 401，别混成一句「超时」")
        self.assertIn("T-401", s, "带任务号")
        self.assertIn("取回", s, "放弃轮询也要告诉用户成品还能凭号取回")
        self.assertLessEqual(len(calls), 3, "终态错连着两次就该抛，绝不空转到超时")

    def test_network_error_waits_before_giving_up(self):
        """网络类：既没到「连续失败 5 分钟」也没用掉六成预算之前，绝不放弃（抖动 5 分半仍救得回）。"""
        clock = self._use_clock()
        calls = []

        def _get(url, key, timeout):
            calls.append(clock.now)
            raise urllib.error.URLError("connection refused")

        with mock.patch.object(lingke, "_get", _get):
            with self.assertRaises(RuntimeError) as cm:
                lingke._poll("https://api.lk666.ai/v1", "K", "T-net", poll_timeout=600)
        elapsed = clock.now - 1000.0
        self.assertGreaterEqual(elapsed, 360.0, "至少要等到用掉六成超时预算（600×0.6）才允许放弃")
        self.assertLess(elapsed, 600.0, "也不该空转到整个超时才报（那就白等了）")
        s = str(cm.exception)
        self.assertIn("T-net", s)
        self.assertIn("取回", s)
        self.assertIn("connection refused", s, "要说清是什么网络原因，别只说一句失败")

    def test_transient_blips_are_ridden_out(self):
        """先抖 3 次再好 → 照旧正常返回（瞬时抖动绝不误判成放弃）。"""
        self._use_clock()
        state = {"n": 0}

        def _get(url, key, timeout):
            state["n"] += 1
            if state["n"] <= 3:
                raise urllib.error.URLError("temporary failure")
            return {"state": "success", "result_url": "https://cdn.example.com/x.mp4"}

        with mock.patch.object(lingke, "_get", _get):
            st = lingke._poll("https://api.lk666.ai/v1", "K", "T-ok", poll_timeout=600)
        self.assertEqual(st["result_url"], "https://cdn.example.com/x.mp4")

    def test_fail_counter_resets_after_a_good_read(self):
        """读到一次状态就把失败记账清零：抖—好—抖—好…这种长任务不该被凑成「连续失败」提前放弃。"""
        clock = self._use_clock()
        state = {"n": 0}

        def _get(url, key, timeout):
            state["n"] += 1
            if state["n"] % 2:
                raise urllib.error.URLError("flaky")
            if clock.now - 1000.0 > 500:
                return {"state": "success", "result_url": "https://cdn.example.com/x.mp4"}
            return {"state": "running"}

        with mock.patch.object(lingke, "_get", _get):
            st = lingke._poll("https://api.lk666.ai/v1", "K", "T-flaky", poll_timeout=600)
        self.assertEqual(st["result_url"], "https://cdn.example.com/x.mp4")

    def test_not_found_gets_a_grace_window_before_giving_up(self):
        """404「查不到这个任务号」**能自愈**（刚建完、平台还没登记进查询库的头几秒就是 404）——
        铁律 0：绝不跟鉴权错一样两次就放弃，否则一个本来能出片的任务就被白丢了。
        本例：前 20 秒一直 404、之后正常 → 必须照旧等到成品。"""
        clock = self._use_clock()

        def _get(url, key, timeout):
            if clock.now - 1000.0 < 20:
                raise self._http(404)
            return {"state": "success", "result_url": "https://cdn.example.com/late.mp4"}

        with mock.patch.object(lingke, "_get", _get):
            st = lingke._poll("https://api.lk666.ai/v1", "K", "T-late", poll_timeout=600)
        self.assertEqual(st["result_url"], "https://cdn.example.com/late.mp4", "慢半拍才登记的任务照旧要能等到成品")

    def test_not_found_forever_still_gives_up_with_task_id(self):
        """真不存在的号：过了宽限期照旧早说早好（最多白等半分钟，绝不空转到 600 秒），且带号带取回话术。"""
        clock = self._use_clock()
        with mock.patch.object(lingke, "_get", lambda *a, **k: (_ for _ in ()).throw(self._http(404))):
            with self.assertRaises(RuntimeError) as cm:
                lingke._poll("https://api.lk666.ai/v1", "K", "T-404", poll_timeout=600)
        elapsed = clock.now - 1000.0
        self.assertGreaterEqual(elapsed, 30.0, "宽限期没满不许放弃（刚建完那几秒的 404 是能自愈的）")
        self.assertLess(elapsed, 120.0, "宽限期一过就该早说早好，绝不空转到整个超时")
        s = str(cm.exception)
        self.assertIn("404", s)
        self.assertIn("T-404", s)
        self.assertIn("取回", s)

    def test_timeout_message_carries_task_id_and_retake(self):
        self._use_clock()
        with mock.patch.object(lingke, "_get", lambda *a, **k: {"state": "running"}):
            with self.assertRaises(RuntimeError) as cm:
                lingke._poll("https://api.lk666.ai/v1", "K", "T-slow", poll_timeout=60)
        s = str(cm.exception)
        self.assertIn("超时", s)
        self.assertIn("T-slow", s)
        self.assertIn("取回", s)


class TestFetchResultByTask(_Base):
    """T173：凭任务号取回**已生成但没下载回来**的成品——只查一次、只重下载，绝不重新生成。"""

    def test_success_returns_bytes_and_mime(self):
        with mock.patch.object(lingke, "_get",
                               lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/a.mp3"}), \
                mock.patch.object(lingke, "_download", lambda u, c: b"ID3audio"):
            got = lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "T-1", kind="speech")
        self.assertEqual(base64.b64decode(got["b64"]), b"ID3audio")
        self.assertEqual(got["ext"], "mp3")
        self.assertEqual(got["mime"], "audio/mpeg")

    def test_image_kind_sniffs_real_mime(self):
        with mock.patch.object(lingke, "_get",
                               lambda *a, **k: {"data": {"state": "success", "result_url": "https://cdn.example.com/a.png"}}), \
                mock.patch.object(lingke, "_download", lambda u, c: _PNG):
            got = lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "T-2", kind="image")
        self.assertEqual(got["mime"], "image/png")  # data 包裹也认（与 _poll 同一把尺）

    def test_still_running_says_so_and_does_not_pretend(self):
        with mock.patch.object(lingke, "_get", lambda *a, **k: {"state": "running", "progress": 42}):
            with self.assertRaises(RuntimeError) as cm:
                lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "T-3", kind="video")
        self.assertIn("还在生成", str(cm.exception))

    def test_failed_task_says_failed(self):
        with mock.patch.object(lingke, "_get", lambda *a, **k: {"state": "failed", "error": "内容审核不过"}):
            with self.assertRaises(RuntimeError) as cm:
                lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "T-4")
        self.assertIn("失败", str(cm.exception))

    def test_unknown_task_id_says_not_found(self):
        with mock.patch.object(lingke, "_get", lambda *a, **k: {}):
            with self.assertRaises(RuntimeError) as cm:
                lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "T-none")
        self.assertIn("查不到", str(cm.exception))

    def test_task_id_is_url_quoted(self):
        """任务号原样拼进 URL＝路径穿越/注入面：必须 quote（safe=""），斜杠要变 %2F。"""
        seen = []

        def _get(url, key, timeout):
            seen.append(url)
            return {"state": "running"}

        with mock.patch.object(lingke, "_get", _get):
            with self.assertRaises(RuntimeError):
                lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "../../etc/passwd")
        self.assertIn("%2F", seen[0])
        self.assertNotIn("../", seen[0])

    def test_empty_task_id_refused(self):
        with self.assertRaises(RuntimeError) as cm:
            lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "  ")
        self.assertIn("任务号", str(cm.exception))

    def test_download_failure_still_carries_retake_hint(self):
        """取回时下载又失败 → 仍是 MediaDownloadError，且照旧带号带话术（下次还能再取）。"""
        bk = lingke._DOWNLOAD_BACKOFF
        lingke._DOWNLOAD_BACKOFF = ()
        self.addCleanup(lambda: setattr(lingke, "_DOWNLOAD_BACKOFF", bk))
        with mock.patch.object(lingke, "_get",
                               lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/a.mp4"}), \
                mock.patch.object(lingke, "_download",
                                  lambda u, c: (_ for _ in ()).throw(TimeoutError("boom"))):
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                lingke.fetch_result_by_task("https://api.lk666.ai/v1", "K", "T-5", kind="video")
        s = str(cm.exception)
        self.assertIn("T-5", s)
        self.assertIn("取回", s)


if __name__ == "__main__":
    unittest.main()
