# -*- coding: utf-8 -*-
"""门禁：MiniMax（海螺）音乐 / 歌曲生成走自家原生协议，真出 mp3，绝不被当成 OpenAI 接口。

用户 2026-06-26 真机反馈：配了音乐大模型，对话窗口让做歌曲 / 音乐，**一直出方案不实际生成音乐歌曲**。
根因＝没有任何工具真去调音乐接口（只有对话模型在回文字方案）。本门禁钉死音乐引擎一侧：
  ① 识别 minimaxi.com/minimax.io → 打到正确端点 /v1/music_generation（用户填到 /v1、带全路径、或只到根域名都对）；
  ② 请求体按 MiniMax 协议（model/prompt/audio_setting/output_format=hex；有词走 lyrics、纯音乐走 is_instrumental）；
  ③ 误填对话 / 生图模型名 → 提交前拦截，避免换成另一个付费型号；
  ④ 返回 data.audio 是**十六进制串** → 还原成 mp3 字节、base64 回传（mime=audio/mpeg、ext=mp3）；
  ⑤ HTTP 恒 200，base_resp.status_code 非 0（鉴权/余额/参数错）→ 抛诚实错误，绝不把失败当成功；
  ⑥ 非 MiniMax 地址 → 如实报「该服务商音乐接口未接入」，绝不假装出曲。

全程离线：把 build_opener 换成捕获用假 opener，记录真实请求 URL/体并回桩 JSON。
"""
import base64
import json
import time as _time
import unittest

from owlagent_engine import music as music_mod


_MP3 = b"ID3\x03\x00\x00\x00" + b"x" * 32           # 假 mp3 字节
_MP3_HEX = _MP3.hex()                                 # MiniMax data.audio 是十六进制串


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


def _ok_payload(audio_hex=_MP3_HEX):
    return json.dumps(
        {"data": {"audio": audio_hex}, "base_resp": {"status_code": 0, "status_msg": "success"}}
    ).encode("utf-8")


class _Base(unittest.TestCase):
    def setUp(self):
        self._orig_opener = music_mod.build_opener
        self._orig_time = music_mod.time
        music_mod.time = _FastTime

    def tearDown(self):
        music_mod.build_opener = self._orig_opener
        music_mod.time = self._orig_time

    def _install(self, payload):
        self.opener = _CapOpener(payload)
        music_mod.build_opener = lambda url, *a: self.opener


class TestMinimaxEndpoint(_Base):
    def test_preset_baseurl_hits_music_generation(self):
        self._install(_ok_payload())
        out = music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-3.0", "温暖流行", lyrics="一段歌词够长了哈")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/music_generation")
        self.assertEqual(self.opener.method, "POST")
        self.assertEqual(out["mime"], "audio/mpeg")
        self.assertEqual(out["ext"], "mp3")

    def test_manual_full_path_not_double_appended(self):
        self._install(_ok_payload())
        music_mod.generate_music("https://api.minimaxi.com/v1/music_generation", "KEY", "music-3.0", "曲风", lyrics="十个字的歌词一二三四")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/music_generation")

    def test_root_domain_gets_v1_path(self):
        self._install(_ok_payload())
        music_mod.generate_music("https://api.minimaxi.com", "KEY", "music-3.0", "曲风", lyrics="十个字的歌词一二三四")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/music_generation")


class TestMinimaxRequestBody(_Base):
    def test_body_uses_minimax_protocol_with_lyrics(self):
        self._install(_ok_payload())
        music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-3.0", "温暖流行抒情", lyrics="想你的夜晚格外漫长")
        b = self.opener.body
        self.assertEqual(b["model"], "music-3.0")
        self.assertEqual(b["prompt"], "温暖流行抒情")
        self.assertEqual(b["lyrics"], "想你的夜晚格外漫长")
        self.assertEqual(b["output_format"], "hex")
        self.assertEqual(b["audio_setting"]["format"], "mp3")
        self.assertNotIn("is_instrumental", b)

    def test_instrumental_no_lyrics(self):
        """纯音乐：instrumental=True → 带 is_instrumental、不带 lyrics。"""
        self._install(_ok_payload())
        music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-3.0", "轻快爵士背景乐", lyrics="", instrumental=True)
        b = self.opener.body
        self.assertTrue(b["is_instrumental"])
        self.assertNotIn("lyrics", b)

    def test_empty_lyrics_falls_back_instrumental(self):
        """没给歌词又没显式说纯音乐 → 当纯音乐处理（带 is_instrumental），绝不发空 lyrics 触发参数错。"""
        self._install(_ok_payload())
        music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-3.0", "纯背景乐", lyrics="")
        self.assertTrue(self.opener.body["is_instrumental"])

    def test_wrong_or_retired_model_fails_before_sending(self):
        self._install(_ok_payload())
        for name in ("gpt-4o-mini", "image-01", "", "music-1.5", "music-cover"):
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, "重新选择"):
                music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", name, "曲风", lyrics="十个字的歌词一二三四")
        self.assertIsNone(self.opener.url)
        self.assertFalse(music_mod._is_minimax("https://example.org/minimax.io"))
        self.assertFalse(music_mod._is_minimax("https://api.minimaxi.com.invalid/v1"))

    def test_ambiguous_music_submission_does_not_launch_second_task(self):
        from unittest.mock import Mock
        import urllib.error
        for err in (TimeoutError(), urllib.error.HTTPError("https://api.minimaxi.com", 502, "err", {}, None),
                    urllib.error.HTTPError("https://api.minimaxi.com", 410, "err", {}, None)):
            self._install(_ok_payload())
            self.opener.open = Mock(side_effect=err)
            with self.assertRaises(RuntimeError):
                music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-2.6", "片头")
            self.assertEqual(self.opener.open.call_count, 1)


class TestMinimaxResponseParsing(_Base):
    def test_hex_audio_decoded_to_mp3_bytes(self):
        self._install(_ok_payload())
        out = music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-3.0", "曲风", lyrics="十个字的歌词一二三四")
        self.assertEqual(base64.b64decode(out["b64"]), _MP3)

    def test_base_resp_failure_raises(self):
        """HTTP 200 但 base_resp.status_code 非 0（余额不足/鉴权失败）→ 抛诚实错误，绝不当成功。"""
        payload = json.dumps(
            {"data": {}, "base_resp": {"status_code": 1008, "status_msg": "insufficient balance"}}
        ).encode("utf-8")
        self._install(payload)
        with self.assertRaises(RuntimeError) as cm:
            music_mod.generate_music("https://api.minimaxi.com/v1", "KEY", "music-3.0", "曲风", lyrics="十个字的歌词一二三四")
        self.assertIn("1008", str(cm.exception))


class TestNonMinimaxHonest(_Base):
    def test_non_minimax_raises_honest(self):
        """非 MiniMax 地址：音乐接口未接入 → 如实报错，绝不假装出曲、也绝不乱发请求。"""
        self._install(_ok_payload())
        with self.assertRaises(RuntimeError) as cm:
            music_mod.generate_music("https://api.openai.com/v1", "KEY", "music-3.0", "曲风", lyrics="十个字的歌词一二三四")
        self.assertIn("MiniMax", str(cm.exception))
        self.assertIsNone(self.opener.url)


class TestMakeMusicTool(unittest.TestCase):
    """工具层：make_music 仅当后端注入了音乐模型(set_music_gen)才暴露；调用产出一张 mp3 下载卡片(side.file)。
    钉死用户那条「一直出方案不实际生成音乐歌曲」——配了音乐模型，对话就该真出曲、且工具确实存在可被模型调用。"""

    def setUp(self):
        from owlagent_engine import tools
        self.tools = tools
        self._snap = tools._MUSIC_GEN
        self._orig_gen = music_mod.generate_music

    def tearDown(self):
        self.tools.set_music_gen(self._snap)
        music_mod.generate_music = self._orig_gen

    def _exposed(self):
        out = set()
        for s in self.tools.tool_specs_openai() + self.tools.tool_specs_responses():
            fn = s.get("function") if isinstance(s, dict) else None
            if isinstance(fn, dict) and fn.get("name"):
                out.add(fn["name"])
            elif isinstance(s, dict) and s.get("name"):
                out.add(s["name"])
        return out

    def test_gated_off_by_default(self):
        self.tools.set_music_gen(None)
        self.assertNotIn("make_music", self._exposed(), "没配音乐模型时 make_music 绝不该暴露给模型")

    def test_gated_on_when_configured(self):
        self.tools.set_music_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "music-3.0"})
        self.assertIn("make_music", self._exposed(), "配了音乐模型后 make_music 应暴露给模型")

    def test_make_music_returns_side_file_mp3(self):
        self.tools.set_music_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "music-3.0"})
        music_mod.generate_music = lambda *a, **k: {"b64": base64.b64encode(_MP3).decode(), "mime": "audio/mpeg", "ext": "mp3"}
        out = self.tools.tool_make_music({"prompt": "温暖流行", "lyrics": "想你的夜晚格外漫长", "title": "夜晚"})
        self.assertIsInstance(out, dict)
        ev = out["side"]["file"]
        self.assertEqual(ev["ext"], "mp3")
        self.assertEqual(ev["mime"], "audio/mpeg")
        self.assertEqual(ev["name"], "夜晚")
        self.assertIn("歌曲", out["text"])

    def test_make_music_no_model_honest(self):
        self.tools.set_music_gen(None)
        out = self.tools.tool_make_music({"prompt": "温暖流行"})
        self.assertIsInstance(out, str)
        self.assertIn("音乐", out)

    def test_lyrics_too_long_error_is_honest_about_upper_bound(self):
        """歌词太长时也要给出可执行提示（精简 / 拆成多首），不能只说『需 10 字以上』误导用户去加词。"""
        self.tools.set_music_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "music-3.0"})

        def _boom(*a, **k):
            raise RuntimeError("MiniMax 音乐接口错误 2013：lyrics too long")

        music_mod.generate_music = _boom
        out = self.tools.tool_make_music({"prompt": "流行", "lyrics": "词" * 5000})
        self.assertIsInstance(out, str)
        self.assertIn("上限", out)        # 点明有上限
        self.assertTrue("精简" in out or "拆" in out, "应给出精简 / 拆分的可执行建议")


if __name__ == "__main__":
    unittest.main()
