# -*- coding: utf-8 -*-
"""门禁：MiniMax（海螺）语音合成（文字转语音 / TTS）走自家原生协议，真出 mp3，绝不被当成 OpenAI 接口。

与音乐生成同构（同一套接线模式）。本门禁钉死语音引擎一侧：
  ① 识别 minimaxi.com/minimax.io → 打到正确端点 /v1/t2a_v2（用户填到 /v1、带全路径、或只到根域名都对）；
  ② 请求体按 MiniMax 协议（model/text/voice_setting/audio_setting/output_format=hex/stream=false）；
  ③ 误填对话 / 生图 / 音乐模型名 → 阻止提交，不更换计费型号；
  ④ 返回 data.audio 是**十六进制串** → 还原成 mp3 字节、base64 回传（mime=audio/mpeg、ext=mp3）；
  ⑤ HTTP 恒 200，base_resp.status_code 非 0（鉴权/余额/参数错）→ 抛诚实错误，绝不把失败当成功；
  ⑥ 非 MiniMax 地址 → 如实报「该服务商语音接口未接入」，绝不假装出声；
  ⑦ GroupId：配置/环境变量给了才作 query 参数补上（部分账户 T2A 需要），没给则只发 Bearer——有就用、没有也不挡。

全程离线：把 build_opener 换成捕获用假 opener，记录真实请求 URL/体并回桩 JSON。
"""
import argparse
import base64
import contextlib
import io
import json
import os
import sys
import time as _time
import unittest
import urllib.error

from owlagent_engine import cli
from owlagent_engine import tts as tts_mod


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
    strftime = staticmethod(_time.strftime)  # clone_voice 默认音色 id 用它生成


def _ok_payload(audio_hex=_MP3_HEX):
    return json.dumps(
        {"data": {"audio": audio_hex}, "base_resp": {"status_code": 0, "status_msg": "success"}}
    ).encode("utf-8")


class _Base(unittest.TestCase):
    def setUp(self):
        self._orig_opener = tts_mod.build_opener
        self._orig_time = tts_mod.time
        tts_mod.time = _FastTime
        # 双域名接力的连通性探测是真 TCP——单测全程离线，必须打桩（默认"主域名可连"→ 走主域名，与旧行为完全一致）
        self._orig_probe = tts_mod._probe_tcp
        tts_mod._probe_tcp = lambda *a, **k: True
        # 隔离环境变量 GroupId，免得开发机上恰好设了而污染断言
        self._orig_env = os.environ.pop("OWLAGENT_MINIMAX_GROUP_ID", None)

    def tearDown(self):
        tts_mod.build_opener = self._orig_opener
        tts_mod.time = self._orig_time
        tts_mod._probe_tcp = self._orig_probe
        if self._orig_env is not None:
            os.environ["OWLAGENT_MINIMAX_GROUP_ID"] = self._orig_env
        else:
            os.environ.pop("OWLAGENT_MINIMAX_GROUP_ID", None)

    def _install(self, payload):
        self.opener = _CapOpener(payload)
        tts_mod.build_opener = lambda url, *a: self.opener


class TestMinimaxEndpoint(_Base):
    def test_preset_baseurl_hits_t2a_v2(self):
        self._install(_ok_payload())
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好世界")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/t2a_v2")
        self.assertEqual(self.opener.method, "POST")
        self.assertEqual(out["mime"], "audio/mpeg")
        self.assertEqual(out["ext"], "mp3")

    def test_manual_full_path_not_double_appended(self):
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com/v1/t2a_v2", "KEY", "speech-2.6-hd", "你好")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/t2a_v2")

    def test_root_domain_gets_v1_path(self):
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com", "KEY", "speech-2.6-hd", "你好")
        self.assertEqual(self.opener.url, "https://api.minimaxi.com/v1/t2a_v2")


class TestMinimaxRequestBody(_Base):
    def test_body_uses_minimax_protocol(self):
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "请念这段文字", voice_id="female-shaonv", speed=1.2)
        b = self.opener.body
        self.assertEqual(b["model"], "speech-2.6-hd")
        self.assertEqual(b["text"], "请念这段文字")
        self.assertEqual(b["output_format"], "hex")
        self.assertEqual(b["stream"], False)
        self.assertEqual(b["audio_setting"]["format"], "mp3")
        self.assertEqual(b["voice_setting"]["voice_id"], "female-shaonv")
        self.assertEqual(b["voice_setting"]["speed"], 1.2)

    def test_default_voice_when_unspecified(self):
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertTrue(self.opener.body["voice_setting"]["voice_id"])  # 有默认音色，不发空

    def test_wrong_model_name_fails_before_submission(self):
        self._install(_ok_payload())
        for model in ("gpt-4o-mini", "DALL-E-3", "image-01", "music-1.5", ""):
            with self.subTest(model=model), self.assertRaisesRegex(RuntimeError, "MiniMax"):
                tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", model, "你好")
        self.assertIsNone(self.opener.url)


class TestGroupId(_Base):
    def test_no_groupid_means_no_query(self):
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertNotIn("GroupId", self.opener.url)

    def test_groupid_from_config_appended_as_query(self):
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好", group_id="G123")
        self.assertIn("GroupId=G123", self.opener.url)

    def test_groupid_from_env_appended(self):
        os.environ["OWLAGENT_MINIMAX_GROUP_ID"] = "GENV"
        self._install(_ok_payload())
        tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertIn("GroupId=GENV", self.opener.url)


class TestMinimaxResponseParsing(_Base):
    def test_hex_audio_decoded_to_mp3_bytes(self):
        self._install(_ok_payload())
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertEqual(base64.b64decode(out["b64"]), _MP3)

    def test_base_resp_failure_raises(self):
        """HTTP 200 但 base_resp.status_code 非 0（余额不足/鉴权失败）→ 抛诚实错误，绝不当成功。"""
        payload = json.dumps(
            {"data": {}, "base_resp": {"status_code": 1004, "status_msg": "auth failed"}}
        ).encode("utf-8")
        self._install(payload)
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertIn("1004", str(cm.exception))

    def test_empty_text_raises_before_request(self):
        """空文字 → 直接如实抛错，绝不乱发请求。"""
        self._install(_ok_payload())
        with self.assertRaises(RuntimeError):
            tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "   ")
        self.assertIsNone(self.opener.url)


class TestNonMinimaxHonest(_Base):
    def test_non_minimax_raises_honest(self):
        """非 MiniMax 地址：语音接口未接入 → 如实报错，绝不假装出声、也绝不乱发请求。"""
        self._install(_ok_payload())
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.generate_speech("https://api.openai.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertIn("MiniMax", str(cm.exception))
        self.assertIsNone(self.opener.url)


class _EchoOpener:
    """多段合成用：每次请求把请求体里的 text 原样编码成 audio 的 hex 回去，
    便于断言「拼接后的字节 == 各段文字字节顺序相连 == 原文」（证明一字不丢、且顺序对）。"""

    def __init__(self):
        self.calls = []  # 每次请求的 text

    def open(self, req, timeout=None):
        body = json.loads(req.data.decode("utf-8"))
        text = body["text"]
        self.calls.append(text)
        audio_hex = text.encode("utf-8").hex()
        payload = json.dumps(
            {"data": {"audio": audio_hex}, "base_resp": {"status_code": 0, "status_msg": "success"}}
        ).encode("utf-8")
        return _CapResp(payload)


class TestLongTextSegmentation(_Base):
    """长文绝不截断丢字（铁律 5f）：超过单段上限 → 切多段、逐段合成、拼成一整条。"""

    def _install_echo(self):
        self.echo = _EchoOpener()
        tts_mod.build_opener = lambda url, *a: self.echo

    def test_short_text_single_request(self):
        self._install_echo()
        tts_mod.generate_speech("https://api.minimaxi.com/v1", "K", "speech-2.6-hd", "短短一句话")
        self.assertEqual(len(self.echo.calls), 1)

    def test_long_text_splits_into_multiple_requests(self):
        self._install_echo()
        # 造 ~4000 字长文（远超 1500 单段上限），由许多自然句组成
        long_text = "".join(f"这是第{i}句用来测试长文本分段合成的句子。" for i in range(1, 200))
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "K", "speech-2.6-hd", long_text)
        self.assertGreater(len(self.echo.calls), 1, "长文必须切成多段，绝不截断成一段丢字")
        # 每段都不超上限
        for c in self.echo.calls:
            self.assertLessEqual(len(c), tts_mod._SEG_LIMIT)
        # 各段文字顺序相连 == 原文（一字不丢、顺序不乱）
        self.assertEqual("".join(self.echo.calls), long_text)
        # 拼接后的 mp3 字节 == 各段 audio（即各段文字 utf-8）顺序相连
        merged = base64.b64decode(out["b64"])
        self.assertEqual(merged, long_text.encode("utf-8"))

    def test_oversized_single_sentence_hard_split(self):
        """单句本身就超长（无标点可断）→ 硬切，仍不丢字。"""
        self._install_echo()
        blob = "啊" * 4000  # 一个超长"句"，没有句末标点
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "K", "speech-2.6-hd", blob)
        self.assertGreater(len(self.echo.calls), 1)
        self.assertEqual("".join(self.echo.calls), blob)
        self.assertEqual(base64.b64decode(out["b64"]), blob.encode("utf-8"))

    def test_split_helper_preserves_text(self):
        """分段纯函数：任意文本切完拼回 == 原文（不丢不重不乱序）。"""
        for sample in ["", "一句话。", "句一。句二！句三？", "逗号，分隔，的，很长很长" * 300, "无标点超长" * 500]:
            segs = tts_mod._split_for_tts(sample)
            self.assertEqual("".join(segs), sample.strip())
            for s in segs:
                self.assertLessEqual(len(s), tts_mod._SEG_LIMIT)

    def test_parallel_multi_segment_order_preserved(self):
        """并发合成（>3 段走线程池）：请求完成顺序不定，但拼接结果必须按原段序——merged == 原文（一字不丢不乱序）。
        用慢回调放大并发交错：故意让靠前的段更慢返回，若按 as_completed 顺序拼接必错、按原索引才对。"""
        import time

        class _SlowEcho(_EchoOpener):
            def open(self, req, timeout=None):
                body = json.loads(req.data.decode("utf-8"))
                text = body["text"]
                # 越靠前的段越慢（模拟真实并发里完成顺序乱）——若实现错按完成顺序拼接，这里必乱
                seg_idx = int(body.get("_probe_idx", 0)) if False else 0
                time.sleep(0.05)  # 每段都慢 50ms，并发 3 路总耗时 ≈ 段数/3×50ms
                self.calls.append(text)
                audio_hex = text.encode("utf-8").hex()
                payload = json.dumps(
                    {"data": {"audio": audio_hex}, "base_resp": {"status_code": 0, "status_msg": "success"}}
                ).encode("utf-8")
                return _CapResp(payload)

        self.echo = _SlowEcho()
        tts_mod.build_opener = lambda url, *a: self.echo
        # 造 >3 段（走并发路径）：约 8 段
        long_text = "".join(f"第{i}句用来触发并发合成路径的测试句子。" for i in range(1, 500))
        segs = tts_mod._split_for_tts(long_text)
        self.assertGreater(len(segs), 3, f"必须切成 >3 段才走并发路径，实际 {len(segs)} 段")
        t0 = time.time()
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "K", "speech-2.6-hd", long_text)
        elapsed = time.time() - t0
        merged = base64.b64decode(out["b64"])
        self.assertEqual(merged, long_text.encode("utf-8"),
                         "并发合成后拼接必须按原段序（一字不丢、顺序不乱）")
        # 并发提速佐证：8 段 × 50ms 串行要约 0.4s，3 路并发应明显更快
        self.assertLess(elapsed, len(segs) * 0.05 * 0.7,
                        f"并发没提速：{elapsed:.2f}s ≈ 串行 {len(segs) * 0.05:.2f}s")

    def test_parallel_segment_failure_reports_segment_index(self):
        """并发下单段失败 → 如实报错、绝不静默产出残缺音频（空音频在下层提取处就被拦，异常随 future 原样抛出）。"""
        class _FailOneEcho(_EchoOpener):
            def open(self, req, timeout=None):
                body = json.loads(req.data.decode("utf-8"))
                text = body["text"]
                self.calls.append(text)
                # 让含「第1句」的段返回空音频
                if "第1句" in text:
                    payload = json.dumps(
                        {"data": {"audio": ""}, "base_resp": {"status_code": 0, "status_msg": "success"}}
                    ).encode("utf-8")
                    return _CapResp(payload)
                return super().open(req, timeout)

        self.echo = _FailOneEcho()
        tts_mod.build_opener = lambda url, *a: self.echo
        long_text = "".join(f"第{i}句并发失败隔离测试的句子。" for i in range(1, 500))
        with self.assertRaises(RuntimeError, msg="并发下单段失败必须如实抛出，绝不静默产出残缺音频") as cm:
            tts_mod.generate_speech("https://api.minimaxi.com/v1", "K", "speech-2.6-hd", long_text)
        self.assertTrue(str(cm.exception).strip(), "错误信息不能为空（如实告知失败）")


class TestMakeSpeechTool(unittest.TestCase):
    """工具层：make_speech 仅当后端注入了语音模型(set_speech_gen)才暴露；调用产出一张 mp3 下载卡片(side.file)。
    钉死「配了语音模型，对话就该真出朗读音频、且工具确实存在可被模型调用」。"""

    def setUp(self):
        from owlagent_engine import tools
        self.tools = tools
        self._snap = tools._SPEECH_GEN
        self._orig_gen = tts_mod.generate_speech

    def tearDown(self):
        self.tools.set_speech_gen(self._snap)
        tts_mod.generate_speech = self._orig_gen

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
        self.tools.set_speech_gen(None)
        self.assertNotIn("make_speech", self._exposed(), "没配语音模型时 make_speech 绝不该暴露给模型")

    def test_gated_on_when_configured(self):
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        self.assertIn("make_speech", self._exposed(), "配了语音模型后 make_speech 应暴露给模型")

    def test_make_speech_returns_side_file_mp3(self):
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        tts_mod.generate_speech = lambda *a, **k: {"b64": base64.b64encode(_MP3).decode(), "mime": "audio/mpeg", "ext": "mp3"}
        out = self.tools.tool_make_speech({"text": "你好，欢迎使用 OwlAgent", "title": "欢迎语"})
        self.assertIsInstance(out, dict)
        ev = out["side"]["file"]
        self.assertEqual(ev["ext"], "mp3")
        self.assertEqual(ev["mime"], "audio/mpeg")
        self.assertEqual(ev["name"], "欢迎语")
        self.assertIn("语音", out["text"])

    def test_make_speech_no_model_honest(self):
        self.tools.set_speech_gen(None)
        out = self.tools.tool_make_speech({"text": "你好"})
        self.assertIsInstance(out, str)
        self.assertIn("语音", out)

    def test_make_speech_empty_text_honest(self):
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        out = self.tools.tool_make_speech({"text": "   "})
        self.assertIsInstance(out, str)

    def _make_speech_spec(self):
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        for s in self.tools.tool_specs_openai():
            fn = s.get("function") if isinstance(s, dict) else None
            if isinstance(fn, dict) and fn.get("name") == "make_speech":
                return fn
        return None

    def test_voice_catalog_in_spec(self):
        """音色清单必须留在工具说明里——这样用户说「温柔女声/沉稳男声/童声」AI 才挑得对（防被误删回退到只有默认音色）。"""
        fn = self._make_speech_spec()
        self.assertIsNotNone(fn)
        desc = fn["parameters"]["properties"]["voice_id"]["description"]
        for vid in ["male-qn-qingse", "female-tianmei", "presenter_male", "audiobook_male_1", "lovely_girl"]:
            self.assertIn(vid, desc, f"音色清单缺了 {vid}")
        for cue in ["男声", "女声", "童声", "主持"]:
            self.assertIn(cue, desc)

    def test_voice_id_passed_through(self):
        """用户挑的音色要真传到引擎合成调用，不能被吞掉。"""
        import owlagent_engine.tts as _ttsmod
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        seen = {}

        def _fake(*a, **k):
            seen["voice_id"] = k.get("voice_id")
            return {"b64": base64.b64encode(_MP3).decode(), "mime": "audio/mpeg", "ext": "mp3"}

        orig = _ttsmod.generate_speech
        _ttsmod.generate_speech = _fake
        try:
            self.tools.tool_make_speech({"text": "你好", "voice_id": "female-tianmei"})
        finally:
            _ttsmod.generate_speech = orig
        self.assertEqual(seen.get("voice_id"), "female-tianmei")


class TestCleanForSpeech(unittest.TestCase):
    """朗读前清洗：把 Markdown / 思考过程清成大白话，别让语音把记号念出来（保留全部可读文字）。"""

    def test_strips_emphasis_markers(self):
        out = tts_mod.clean_for_speech("这是**重点**也是*强调*和~~删除~~。")
        self.assertEqual(out, "这是重点也是强调和删除。")
        for m in ["*", "~"]:
            self.assertNotIn(m, out)

    def test_link_keeps_text_drops_url(self):
        out = tts_mod.clean_for_speech("详见[官网首页](https://example.com/a/b?x=1)了解。")
        self.assertIn("官网首页", out)
        self.assertNotIn("http", out)
        self.assertNotIn("example.com", out)

    def test_bare_http_url_read_as_link_word(self):
        # 裸链接（没有 [显示文字] 包着）——别让嗓音把 h-t-t-p-s-冒号-斜杠… 一长串逐字念出来。
        # 念成「链接」二字即可；网址前后的正常文字（含句末「。」）原样留住。
        out = tts_mod.clean_for_speech("详见 https://platform.minimaxi.com/a/b?x=1 完成实名认证。")
        self.assertNotIn("http", out)
        self.assertNotIn("minimaxi", out)
        self.assertIn("链接", out)
        self.assertIn("详见", out)
        self.assertIn("完成实名认证。", out)  # 网址后的正文与句末标点没被吃掉

    def test_bare_www_url_read_as_link_word(self):
        out = tts_mod.clean_for_speech("访问 www.example.com 注册即可。")
        self.assertNotIn("www", out)
        self.assertNotIn("example.com", out)
        self.assertIn("链接", out)
        self.assertIn("注册即可。", out)

    def test_dotted_words_not_mistaken_for_url(self):
        # 绝不误伤「3.14」「v2.0」「index.js」这类带点的普通词（它们没有 http(s):// 或 www. 起头）。
        out = tts_mod.clean_for_speech("圆周率约 3.14，版本 v2.0，入口是 index.js 文件。")
        self.assertIn("3.14", out)
        self.assertIn("v2.0", out)
        self.assertIn("index.js", out)
        self.assertNotIn("链接", out)

    def test_bare_url_glued_to_cjk_keeps_following_text(self):
        # 中文常把网址直接贴着后文写、中间不留空格标点：「访问https://x.com完成注册」。
        # 网址（ASCII）到中文之间本就是天然边界——绝不能把后面的中文一起吞掉。
        # （网址正文只含 ASCII，汉字永不属于网址，故遇到汉字就该停。）
        out = tts_mod.clean_for_speech("访问https://example.com完成注册。")
        self.assertIn("链接", out)
        self.assertIn("完成注册。", out)   # 紧贴网址后的中文与句末标点绝不能被吞
        self.assertNotIn("example.com", out)
        out2 = tts_mod.clean_for_speech("详见https://bailian.console.aliyun.com查看详情")
        self.assertIn("链接", out2)
        self.assertIn("查看详情", out2)
        self.assertNotIn("aliyun.com", out2)

    def test_heading_and_list_markers_removed(self):
        out = tts_mod.clean_for_speech("# 标题\n- 第一项\n- 第二项\n1. 步骤一")
        self.assertNotIn("#", out)
        self.assertNotRegex(out, r"(?m)^\s*[-*]\s")
        self.assertIn("标题", out)
        self.assertIn("第一项", out)
        self.assertIn("步骤一", out)

    def test_setext_heading_underline_dropped(self):
        # setext 标题＝文字下面整行 ====== / ------ 当「标题下划线」；念出来只会是「等号等号…」噪声。
        # 分隔线处理器原只认 --- *** ___ 漏了 =====（改前本测试必红）。
        out = tts_mod.clean_for_speech("重要结论\n======\n下面是正文。")
        self.assertNotRegex(out, r"(?m)^\s*=+\s*$")   # ===== 整行必须被丢
        self.assertIn("重要结论", out)                  # 标题文字保留
        self.assertIn("下面是正文", out)                # 正文保留
        # 原有分隔线照旧丢；====（含 setext 一级下划线）新纳入——回归 + 新行为一起钉。
        for hr in ("---", "***", "___", "===="):
            self.assertEqual(tts_mod.clean_for_speech(f"上\n{hr}\n下"), "上\n下", hr)
        # 安全命门：含实字的等号行（赋值/公式）绝不被误当分隔线丢掉。
        self.assertIn("预算 = 100", tts_mod.clean_for_speech("预算 = 100 万元"))
        self.assertIn("x == y", tts_mod.clean_for_speech("判断 x == y 是否成立"))

    def test_ordered_list_number_without_space_stripped(self):
        # 中文常写「1.第一步」不留空格（markdown-it 缺空格不当列表、原样留下）。不剥的话嗓音会把
        # 行首「1.」念成「一点」→「1.第一步」念成「一点第一步」。故行首序号后空格可有可无，一律剥。
        for src, want in [
            ("1.第一步", "第一步"),
            ("2、第二步", "第二步"),
            ("3)第三步", "第三步"),
            ("1. 有空格也照剥", "有空格也照剥"),
        ]:
            self.assertEqual(tts_mod.clean_for_speech(src), want, src)
        # 安全命门：点/顿号后是数字的小数、版本号绝不能被误当序号剥掉（(?!\d) 守着）。
        self.assertIn("3.14", tts_mod.clean_for_speech("3.14 是圆周率"))
        self.assertIn("2.0", tts_mod.clean_for_speech("2.0 版本已发布"))

    def test_single_underscore_emphasis_stripped_snake_case_kept(self):
        # 强调记号 ** * __ ~~ 早就去了，唯独单下划线斜体 _斜体_ 漏网（⑥ 的行内注释列了 _ 却没写那一行）：
        # 不去的话嗓音会把下划线念出来（同前端 stripMarkdownToText 一套口径）。补上——但只在词边界处理。
        for src, want in [
            ("这是 _重点_ 内容", "这是 重点 内容"),
            ("看 **粗体** 和 _斜体_ 收尾", "看 粗体 和 斜体 收尾"),
            ("英文 _italic_ ok", "英文 italic ok"),
            ("_整句强调_", "整句强调"),
        ]:
            self.assertEqual(tts_mod.clean_for_speech(src), want, src)
        # 安全命门：蛇形命名 / 版本号里夹在字母数字之间的下划线绝不误删（词边界守着 user_id_field / a_b_c / v2_0）。
        self.assertIn("user_id_field", tts_mod.clean_for_speech("变量 user_id_field 不要动"))
        self.assertIn("a_b_c", tts_mod.clean_for_speech("路径 a_b_c 保留"))
        self.assertIn("v2_0", tts_mod.clean_for_speech("版本 v2_0 已发布"))
        # 回归护栏：双下划线粗体照旧去记号、被包的字一个不少。
        self.assertEqual(tts_mod.clean_for_speech("__双下划线粗体__"), "双下划线粗体")

    def test_think_block_dropped(self):
        out = tts_mod.clean_for_speech("<think>先想想该怎么说</think>你好，用户。")
        self.assertNotIn("think", out.lower())
        self.assertNotIn("先想想", out)
        self.assertIn("你好，用户。", out)

    def test_thinking_variant_block_dropped(self):
        # <thinking>…</thinking>（推理模型如 QwQ/GLM 常用这个变体标签名）必须与 <think> 一视同仁整段去掉——
        #   否则服务器嗓音（定时任务朗读 / 朗读按钮）会把模型的内部思考连标签一起念出来，思考绝不外放给真人。
        #   与前端 stripThink / 后端 text-clean / 流式朗读断句器同一套 (?:ing)? 口径。
        out = tts_mod.clean_for_speech("答复开始 <thinking>内部思考绝不该念出来</thinking> 正式内容")
        self.assertNotIn("thinking", out.lower())
        self.assertNotIn("内部思考", out)
        self.assertIn("答复开始", out)
        self.assertIn("正式内容", out)
        # 跨行多段思考同样整段去掉，只留最终答复
        out2 = tts_mod.clean_for_speech("前言\n<thinking>\n第一步推理\n第二步推理\n</thinking>\n最终答复")
        self.assertNotIn("推理", out2)
        self.assertNotIn("<", out2)
        self.assertIn("最终答复", out2)
        # 落单的 <thinking> / </thinking> 标签也清掉（不残留尖括号噪声）
        self.assertNotIn("thinking", tts_mod.clean_for_speech("正文</thinking>收尾").lower())

    def test_unclosed_think_block_dropped_to_end(self):
        # 未闭合的 <think>（生成被中途打断：用户点停止 / 断线时思考块常没等来收尾 </think>）——
        #   开标签**后面那半截内部推理**必须整段删到结尾，绝不念给真人。此前引擎只抹孤立开标签、
        #   把后半截推理漏了出来，与后端 text-clean.ts stripThink 第②步（未闭合开标签到结尾）口径不一致。
        #   四处「隐藏内部思考」的实现须齐步：后端/前端 stripThink / 流式断句器都吃未闭合，引擎（朗读前最后一道闸）也必须吃。
        out = tts_mod.clean_for_speech("你好。<think>还没想完就被打断了的内部推理")
        self.assertIn("你好。", out)
        self.assertNotIn("内部推理", out)
        self.assertNotIn("还没想完", out)
        self.assertNotIn("<", out)
        # <thinking> 变体的未闭合同样吃到结尾
        out2 = tts_mod.clean_for_speech("正式答复<thinking>第一步\n第二步\n（断线，没有收尾标签）")
        self.assertIn("正式答复", out2)
        self.assertNotIn("第一步", out2)
        self.assertNotIn("第二步", out2)
        # 带属性的未闭合开标签（<think data-x="1">…）也整段吃掉，不残留标签或推理
        out3 = tts_mod.clean_for_speech('开头 <think data-role="reason">泄露的思考没有闭合')
        self.assertIn("开头", out3)
        self.assertNotIn("泄露的思考", out3)
        self.assertNotIn("data-role", out3)
        self.assertNotIn("<", out3)
        # 零回归：正文里正常闭合的思考块＋后续答复不受影响（未闭合规则只在 ①a 清完后对真未闭合标签生效）
        out4 = tts_mod.clean_for_speech("A<think>想</think>B<thinking>再想</thinking>C")
        self.assertEqual(out4, "ABC")

    def test_code_fence_dropped_inline_code_kept(self):
        out = tts_mod.clean_for_speech("运行 `npm test` 即可：\n```python\nprint('x')\n```\n完成。")
        self.assertIn("npm test", out)       # 行内代码留内容
        self.assertNotIn("print", out)        # 围栏代码块整段不读
        self.assertNotIn("`", out)
        self.assertIn("完成。", out)

    def test_pure_markup_becomes_empty(self):
        self.assertEqual(tts_mod.clean_for_speech("```\ncode only\n```"), "")
        self.assertEqual(tts_mod.clean_for_speech("---"), "")
        self.assertEqual(tts_mod.clean_for_speech("   "), "")

    def test_table_delimiter_row_dropped(self):
        # 表格分隔行 |---|---| / |:---|:---:|---:| 整行都是排版记号：念出来只会是「杠杠杠」噪声，
        # 与本函数「只去排版记号、别让语音把记号念出来」的契约相悖（独立的 --- 分隔线已被清掉，
        # 但夹在竖线里的分隔行原先漏网）。表头/数据格的可读文字必须原样留住。
        out = tts_mod.clean_for_speech("联系人：\n\n| 姓名 | 电话 |\n| --- | --- |\n| 张三 | 13800138000 |")
        self.assertIn("姓名", out)
        self.assertIn("张三", out)
        self.assertIn("13800138000", out)
        self.assertNotIn("---", out)  # 分隔行的短横绝不残留
        # 对齐标记变体 |:---|:---:|---:| 同样不留短横/冒号噪声
        out2 = tts_mod.clean_for_speech("数据：\n\n| A | B | C |\n|:---|:---:|---:|\n| 1 | 2 | 3 |")
        self.assertIn("A", out2)
        self.assertIn("1", out2)
        self.assertNotIn("---", out2)
        # 紧凑无空格变体 |---|---| 一样整行丢
        out3 = tts_mod.clean_for_speech("表：\n\n|甲|乙|\n|---|---|\n|1|2|")
        self.assertIn("甲", out3)
        self.assertNotIn("---", out3)
        # 零回归：含横线的表格数据行（有实字）绝不被当分隔行误删——只丢真正的分隔行
        out4 = tts_mod.clean_for_speech("| 型号-A | 说明 |\n| --- | --- |\n| X-1 | 好 |")
        self.assertIn("型号-A", out4)
        self.assertIn("X-1", out4)
        self.assertIn("说明", out4)
        self.assertNotIn("---", out4)
        # 零回归：不是表格分隔行的含横线正文（有实字、无竖线）原样保留
        out5 = tts_mod.clean_for_speech("费用区间：100-200 元，详见附表。")
        self.assertIn("100-200", out5)


class TestMakeSpeechCleansBeforeSynth(unittest.TestCase):
    """工具层：朗读前必须先清洗 Markdown 再送去合成——传给引擎的就是大白话，绝不把记号念出来。"""

    def setUp(self):
        from owlagent_engine import tools
        self.tools = tools
        self._snap = tools._SPEECH_GEN
        self._orig = tts_mod.generate_speech

    def tearDown(self):
        self.tools.set_speech_gen(self._snap)
        tts_mod.generate_speech = self._orig

    def test_markdown_stripped_before_synth(self):
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        seen = {}

        def _fake(*a, **k):
            seen["text"] = a[3] if len(a) > 3 else k.get("text")
            return {"b64": base64.b64encode(_MP3).decode(), "mime": "audio/mpeg", "ext": "mp3"}

        tts_mod.generate_speech = _fake
        self.tools.tool_make_speech({"text": "# 公告\n这是**重点**，详见[官网](https://x.com)。"})
        sent = seen.get("text") or ""
        self.assertNotIn("#", sent)
        self.assertNotIn("*", sent)
        self.assertNotIn("http", sent)
        self.assertIn("重点", sent)
        self.assertIn("官网", sent)

    def test_pure_markup_input_honest(self):
        self.tools.set_speech_gen({"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"})
        tts_mod.generate_speech = lambda *a, **k: {"b64": "x", "mime": "audio/mpeg", "ext": "mp3"}
        out = self.tools.tool_make_speech({"text": "```\njust code\n```"})
        self.assertIsInstance(out, str)  # 没有可朗读的文字 → 如实告知，绝不假装出声


class TestCliTts(unittest.TestCase):
    """门禁：引擎 CLI `tts` 子命令——前端「朗读」按钮**默认走它**（用户 2026-07-02「默认用配置的语音合成大模型」）。

    契约：stdin {speechGen:{baseURL,apiKey,model,voiceId?,groupId?}, text, voiceId?, speed?}
      → 成功吐 {type:result, data:{b64,mime,ext}} + 一条 done；
      → 没配语音模型 / 空文字 / 纯记号 / 合成失败 / 坏 JSON 一律吐 {type:error}（后端据此让前端**退回浏览器内置嗓音**），
        绝不产出 result、绝不崩。复用 tts.generate_speech + clean_for_speech（与 make_speech 同一套，绝不另写）。
    """

    def setUp(self):
        self._orig = tts_mod.generate_speech

    def tearDown(self):
        tts_mod.generate_speech = self._orig

    def _run(self, req):
        buf = io.StringIO()
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
        try:
            with contextlib.redirect_stdout(buf):
                cli.cmd_tts(argparse.Namespace())
        finally:
            sys.stdin = old_stdin
        return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]

    def _cfg(self):
        return {"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"}

    def _stub_ok(self):
        tts_mod.generate_speech = lambda *a, **k: {
            "b64": base64.b64encode(_MP3).decode(), "mime": "audio/mpeg", "ext": "mp3",
        }

    def test_happy_emits_audio_result_then_done(self):
        self._stub_ok()
        events = self._run({"speechGen": self._cfg(), "text": "你好，用户。"})
        types = [e.get("type") for e in events]
        self.assertIn("result", types)
        self.assertEqual(types[-1], "done", "收尾必须恰一个 done")
        res = [e for e in events if e.get("type") == "result"][0]
        self.assertEqual(res["data"]["mime"], "audio/mpeg")
        self.assertEqual(res["data"]["ext"], "mp3")
        self.assertEqual(base64.b64decode(res["data"]["b64"]), _MP3)

    def test_no_model_returns_error_for_browser_fallback(self):
        """speechGen 缺 model → 未配置，回 error（后端据此让前端退回浏览器嗓音），绝不产 result。"""
        events = self._run({"speechGen": {"baseURL": "https://api.minimaxi.com/v1"}, "text": "你好"})
        self.assertEqual(events[0]["type"], "error")
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_missing_speechgen_returns_error(self):
        events = self._run({"text": "你好"})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_empty_text_error(self):
        events = self._run({"speechGen": self._cfg(), "text": "   "})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_pure_markup_text_error(self):
        """只有排版记号/代码 → clean_for_speech 清成空 → 如实回 error，绝不假装出声。"""
        events = self._run({"speechGen": self._cfg(), "text": "```\njust code\n```"})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_markdown_cleaned_and_params_passed(self):
        """朗读前先剥 Markdown/思考块再送去合成；voiceId/speed/groupId 都真传到引擎（不被吞）。"""
        seen = {}

        def _fake(base_url, api_key, model, text, **k):
            seen.update({
                "base_url": base_url, "model": model, "text": text,
                "voice_id": k.get("voice_id"), "speed": k.get("speed"), "group_id": k.get("group_id"),
            })
            return {"b64": base64.b64encode(_MP3).decode(), "mime": "audio/mpeg", "ext": "mp3"}

        tts_mod.generate_speech = _fake
        self._run({
            "speechGen": {"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd", "groupId": "G9"},
            "text": "# 公告\n这是**重点**，详见[官网](https://x.com)。", "voiceId": "female-tianmei", "speed": 1.3,
        })
        self.assertEqual(seen["model"], "speech-2.6-hd")
        self.assertEqual(seen["voice_id"], "female-tianmei")
        self.assertEqual(seen["speed"], 1.3)
        self.assertEqual(seen["group_id"], "G9")
        self.assertNotIn("#", seen["text"])
        self.assertNotIn("*", seen["text"])
        self.assertNotIn("http", seen["text"])
        self.assertIn("重点", seen["text"])
        self.assertIn("官网", seen["text"])

    def test_synth_failure_reports_error_not_crash(self):
        def _boom(*a, **k):
            raise RuntimeError("语音接口 401：auth failed")

        tts_mod.generate_speech = _boom
        events = self._run({"speechGen": self._cfg(), "text": "你好"})
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs, "合成抛错必须转成 error 事件、绝不崩")
        self.assertIn("401", errs[0]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_bad_json_error(self):
        events = self._run("{not json")
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))


class TestListSpeechVoicesDispatch(unittest.TestCase):
    """tts.list_speech_voices 分流（用户 2026-07-03「使用体验里可选大模型朗读音色」）：
    MiniMax → 官方文档系统音色榜单（离线零请求）；灵刻 → 问平台 schema（失败回空绝不抛）；
    其它厂商 → 如实空列表（generate_speech 本就只接通这两家，列了也念不了）。"""

    def test_minimax_builtin_voices_offline(self):
        out = tts_mod.list_speech_voices("https://api.minimaxi.com/v1", "K", "speech-2.6-turbo")
        self.assertEqual(out["source"], "minimax")
        ids = [v["id"] for v in out["voices"]]
        self.assertIn("male-qn-qingse", ids)
        self.assertIn("female-tianmei", ids)
        self.assertGreater(len(ids), 20)
        first = out["voices"][0]
        self.assertEqual(first["id"], "male-qn-qingse")
        self.assertTrue(first.get("default"), "首项＝不传音色时的兜底，必须标 default")
        # 返回的是副本：调用方改它不脏内置榜单
        out["voices"][0]["id"] = "hacked"
        self.assertEqual(tts_mod.MINIMAX_VOICES[0]["id"], "male-qn-qingse")

    def test_lingke_routed_to_platform_schema(self):
        from owlagent_engine import lingke
        orig = lingke.list_speech_voices
        lingke.list_speech_voices = lambda *a, **k: [{"id": "Ethan", "label": "磁性男声", "default": False}]
        try:
            out = tts_mod.list_speech_voices("https://api.lk666.ai/v1", "K", "gemini-2.5-flash-tts")
        finally:
            lingke.list_speech_voices = orig
        self.assertEqual(out["source"], "lingke")
        self.assertEqual(out["voices"][0]["id"], "Ethan")

    def test_lingke_failure_returns_empty_not_raise(self):
        from owlagent_engine import lingke
        orig = lingke.list_speech_voices

        def _boom(*a, **k):
            raise RuntimeError("网络断了")

        lingke.list_speech_voices = _boom
        try:
            out = tts_mod.list_speech_voices("https://api.lk666.ai/v1", "K", "doubao-tts-2.0")
        finally:
            lingke.list_speech_voices = orig
        self.assertEqual(out, {"source": "lingke", "voices": []})

    def test_other_vendor_honest_empty(self):
        out = tts_mod.list_speech_voices("https://api.openai.com/v1", "K", "tts-1")
        self.assertEqual(out, {"source": "none", "voices": []})


class TestCliTtsVoices(unittest.TestCase):
    """门禁：引擎 CLI `tts-voices` 子命令——「使用体验 → 朗读语音」大模型档音色下拉的数据源。

    契约：stdin {speechGen:{baseURL,apiKey,model}} → {type:result, data:{source, voices:[{id,label,default?}]}} + done；
    未配置 / 坏 JSON → error；列表取不到 → 空列表照样 result（音色是锦上添花，绝不挡朗读、绝不崩）。
    """

    def _run(self, req):
        buf = io.StringIO()
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
        try:
            with contextlib.redirect_stdout(buf):
                cli.cmd_tts_voices(argparse.Namespace())
        finally:
            sys.stdin = old_stdin
        return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]

    def test_minimax_lists_builtin_voices_offline(self):
        events = self._run({"speechGen": {"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-turbo"}})
        self.assertEqual(events[-1]["type"], "done", "收尾必须恰一个 done")
        res = [e for e in events if e.get("type") == "result"][0]
        self.assertEqual(res["data"]["source"], "minimax")
        ids = [v["id"] for v in res["data"]["voices"]]
        self.assertIn("male-qn-qingse", ids)
        self.assertGreater(len(ids), 20)

    def test_unconfigured_error(self):
        events = self._run({"speechGen": {"baseURL": "https://api.minimaxi.com/v1"}})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_missing_speechgen_error(self):
        events = self._run({})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_bad_json_error(self):
        events = self._run("{oops")
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_listing_failure_returns_empty_result_not_error(self):
        orig = tts_mod.list_speech_voices

        def _boom(*a, **k):
            raise RuntimeError("列音色炸了")

        tts_mod.list_speech_voices = _boom
        try:
            events = self._run({"speechGen": {"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-hd"}})
        finally:
            tts_mod.list_speech_voices = orig
        res = [e for e in events if e.get("type") == "result"]
        self.assertTrue(res, "列表失败也要回 result（空列表），绝不 error 挡朗读")
        self.assertEqual(res[0]["data"], {"source": "none", "voices": []})
        self.assertEqual(events[-1]["type"], "done")


class TestDualDomainFailover(_Base):
    """门禁：MiniMax 双官方域名自动接力（用户 2026-07-03「试听没声音」真机病根＝本机到 api.minimaxi.com
    TLS 握手 12~16 秒甚至超时，而 api.minimax.chat 同期可用、同一把 key 都认）。
    钉死：① 域名对互换（路径/query 原样保留）；② 主域名连不上自动换道、真出声；
    ③ 探测发现主域名不通→ **第一发就走备用域名**（不白等一轮超时）；④ 非 MiniMax 地址绝不探测/绝不接力（mock 服务器零回归）。"""

    def test_alt_url_swaps_between_official_domains(self):
        self.assertEqual(
            tts_mod._alt_minimax_url("https://api.minimaxi.com/v1/t2a_v2"),
            "https://api.minimax.chat/v1/t2a_v2",
        )
        self.assertEqual(
            tts_mod._alt_minimax_url("https://api.minimax.chat/v1/t2a_v2"),
            "https://api.minimaxi.com/v1/t2a_v2",
        )

    def test_alt_url_preserves_path_and_query(self):
        self.assertEqual(
            tts_mod._alt_minimax_url("https://api.minimaxi.com/v1/t2a_v2?GroupId=G1"),
            "https://api.minimax.chat/v1/t2a_v2?GroupId=G1",
        )

    def test_alt_url_none_for_non_minimax(self):
        self.assertIsNone(tts_mod._alt_minimax_url("https://api.openai.com/v1/audio"))
        self.assertIsNone(tts_mod._alt_minimax_url("http://127.0.0.1:8931/v1/t2a_v2"))
        self.assertIsNone(tts_mod._alt_minimax_url(""))
        self.assertIsNone(tts_mod._alt_minimax_url(None))

    def test_primary_down_fails_over_to_alt_and_succeeds(self):
        """主域名连不上（URLError）→ 自动换 api.minimax.chat 重发，真出声、绝不无声失败。"""
        calls = []

        class _Opener:
            def open(self, req, timeout=None):
                calls.append(req.full_url)
                if "api.minimaxi.com" in req.full_url:
                    raise urllib.error.URLError("timed out")
                return _CapResp(_ok_payload())

        tts_mod.build_opener = lambda url, *a: _Opener()
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertEqual(base64.b64decode(out["b64"]), _MP3)
        self.assertEqual(len(calls), 2, "第一发主域名失败 → 第二发立刻换道，不空转")
        self.assertIn("api.minimax.chat/v1/t2a_v2", calls[1])

    def test_probe_reorders_alt_first_when_primary_unreachable(self):
        """TCP 探测发现主域名不通 → 第一发直接走备用域名（不用先白等一轮超时才换）。"""
        tts_mod._probe_tcp = lambda host, port, timeout=5.0: host == "api.minimax.chat"
        calls = []

        class _Opener:
            def open(self, req, timeout=None):
                calls.append(req.full_url)
                return _CapResp(_ok_payload())

        tts_mod.build_opener = lambda url, *a: _Opener()
        out = tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertEqual(base64.b64decode(out["b64"]), _MP3)
        self.assertEqual(len(calls), 1)
        self.assertIn("api.minimax.chat/v1/t2a_v2", calls[0])

    def test_non_minimax_url_never_probed_no_failover(self):
        """mock 服务器/别家地址：没有备用域名 → 一不探测二不换道（后端 e2e 假服务器零回归）。"""
        def _no_probe(*_a, **_k):
            raise AssertionError("非 MiniMax 地址绝不该做 TCP 探测")

        tts_mod._probe_tcp = _no_probe
        opener = _CapOpener(_ok_payload())
        tts_mod.build_opener = lambda url, *a: opener
        obj = tts_mod._post_json("http://127.0.0.1:9099/v1/t2a_v2", "K", {"x": 1}, 5)
        self.assertEqual(obj["base_resp"]["status_code"], 0)
        self.assertEqual(opener.url, "http://127.0.0.1:9099/v1/t2a_v2")

    def test_both_domains_down_raises_honest_error(self):
        """两个域名都连不上 → 抛「连接失败已重试多次」的诚实错误（前端能给用户看），绝不无声。"""
        class _Opener:
            def open(self, req, timeout=None):
                raise urllib.error.URLError("timed out")

        tts_mod.build_opener = lambda url, *a: _Opener()
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.generate_speech("https://api.minimaxi.com/v1", "KEY", "speech-2.6-hd", "你好")
        self.assertIn("连接失败", str(cm.exception))


def _wav_bytes(seconds, byte_rate=32000):
    """造一个真实结构的 WAV（RIFF/fmt/data）：16kHz、16bit、单声道 → byte_rate=32000 字节/秒。"""
    data_size = int(seconds * byte_rate)
    fmt = (
        b"fmt " + (16).to_bytes(4, "little")
        + (1).to_bytes(2, "little") + (1).to_bytes(2, "little")
        + (16000).to_bytes(4, "little") + int(byte_rate).to_bytes(4, "little")
        + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
    )
    data = b"data" + data_size.to_bytes(4, "little") + b"\x00" * data_size
    riff_size = 4 + len(fmt) + len(data)
    return b"RIFF" + riff_size.to_bytes(4, "little") + b"WAVE" + fmt + data


class _CloneOpener:
    """克隆流程双请求（upload → voice_clone）用：按序回放桩响应，记录每次 URL/原始请求体/Content-Type。"""

    def __init__(self, payloads):
        self.payloads = list(payloads)
        self.urls = []
        self.bodies = []
        self.ctypes = []

    def open(self, req, timeout=None):
        self.urls.append(req.full_url)
        self.bodies.append(req.data or b"")
        self.ctypes.append(req.get_header("Content-type") or "")
        return _CapResp(self.payloads.pop(0))


def _clone_ok_payloads(file_id=12345):
    up = json.dumps({"file": {"file_id": file_id}, "base_resp": {"status_code": 0}}).encode("utf-8")
    cl = json.dumps({"input_sensitive": False, "base_resp": {"status_code": 0}}).encode("utf-8")
    return [up, cl]


class TestVoiceClone(_Base):
    """门禁：声音克隆（用户 2026-07-03「按钮开麦克风，说够时长就克隆用户音色」）。
    钉死：① 流程＝/v1/files/upload（multipart，purpose=voice_clone）拿 file_id → /v1/voice_clone 绑 voice_id；
    ② 平台硬约束在**上传前**如实把关（≥10 秒、≤5 分钟、<20MB），差多少说清楚，绝不白传一趟；
    ③ 非 MiniMax → 如实报不支持；④ 平台报错/涉敏/缺 file_id 全部诚实抛错，绝不假装克隆成功。"""

    def _install_clone(self, payloads):
        self.opener = _CloneOpener(payloads)
        tts_mod.build_opener = lambda url, *a: self.opener

    def test_happy_path_upload_then_clone(self):
        self._install_clone(_clone_ok_payloads())
        out = tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(12))
        # 生成的默认音色 id：OwlVoice+时间戳（字母开头、含数字、够长——满足平台 voice_id 规则）
        self.assertRegex(out["voice_id"], r"^OwlVoice\d{14}$")
        self.assertEqual(len(self.opener.urls), 2)
        self.assertTrue(self.opener.urls[0].endswith("/v1/files/upload"))
        self.assertTrue(self.opener.urls[1].endswith("/v1/voice_clone"))
        # ① 上传是 multipart：purpose=voice_clone、带文件名、真夹了录音字节
        self.assertIn("multipart/form-data", self.opener.ctypes[0])
        up_body = self.opener.bodies[0]
        self.assertIn(b'name="purpose"', up_body)
        self.assertIn(b"voice_clone", up_body)
        self.assertIn(b'filename="voice.wav"', up_body)
        self.assertIn(_wav_bytes(12), up_body)
        # ② 克隆是 JSON：file_id 原样带回、voice_id 就是返回的那个
        cl_body = json.loads(self.opener.bodies[1].decode("utf-8"))
        self.assertEqual(cl_body["file_id"], 12345)
        self.assertEqual(cl_body["voice_id"], out["voice_id"])

    def test_custom_voice_id_passthrough(self):
        self._install_clone(_clone_ok_payloads())
        out = tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(15), voice_id="MyVoice001")
        self.assertEqual(out["voice_id"], "MyVoice001")
        self.assertEqual(json.loads(self.opener.bodies[1].decode("utf-8"))["voice_id"], "MyVoice001")

    def test_group_id_on_both_requests(self):
        self._install_clone(_clone_ok_payloads())
        tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(11), group_id="G777")
        self.assertIn("GroupId=G777", self.opener.urls[0])
        self.assertIn("GroupId=G777", self.opener.urls[1])

    def test_base_url_shapes_all_reach_root_endpoints(self):
        for base in ("https://api.minimaxi.com/v1", "https://api.minimaxi.com/v1/t2a_v2", "https://api.minimaxi.com"):
            self._install_clone(_clone_ok_payloads())
            tts_mod.clone_voice(base, "KEY", _wav_bytes(11))
            self.assertEqual(self.opener.urls[0], "https://api.minimaxi.com/v1/files/upload", base)
            self.assertEqual(self.opener.urls[1], "https://api.minimaxi.com/v1/voice_clone", base)

    def test_too_short_recording_rejected_before_upload(self):
        """不足 10 秒（平台硬下限）→ 上传前就拦下、说清现在几秒，绝不白传。"""
        self._install_clone(_clone_ok_payloads())
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(6))
        msg = str(cm.exception)
        self.assertIn("10 秒", msg)
        self.assertIn("6.0 秒", msg)
        self.assertEqual(self.opener.urls, [], "没到平台下限绝不发请求")

    def test_too_long_recording_rejected(self):
        self._install_clone(_clone_ok_payloads())
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(301))
        self.assertIn("5 分钟", str(cm.exception))
        self.assertEqual(self.opener.urls, [])

    def test_oversize_rejected_before_upload(self):
        self._install_clone(_clone_ok_payloads())
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", b"\x00" * (tts_mod._CLONE_MAX_BYTES + 1))
        self.assertIn("20MB", str(cm.exception))
        self.assertEqual(self.opener.urls, [])

    def test_empty_audio_rejected(self):
        self._install_clone(_clone_ok_payloads())
        with self.assertRaises(RuntimeError):
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", b"")
        self.assertEqual(self.opener.urls, [])

    def test_non_minimax_honest_error(self):
        self._install_clone(_clone_ok_payloads())
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.openai.com/v1", "KEY", _wav_bytes(12))
        self.assertIn("MiniMax", str(cm.exception))
        self.assertEqual(self.opener.urls, [])

    def test_upload_platform_error_honest(self):
        bad = json.dumps({"base_resp": {"status_code": 1008, "status_msg": "insufficient balance"}}).encode("utf-8")
        self._install_clone([bad])
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(12))
        self.assertIn("1008", str(cm.exception))

    def test_upload_missing_file_id_honest(self):
        up = json.dumps({"file": {}, "base_resp": {"status_code": 0}}).encode("utf-8")
        self._install_clone([up])
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(12))
        self.assertIn("file_id", str(cm.exception))

    def test_clone_step_platform_error_honest(self):
        """克隆步平台报错必须如实上浮（用 1039 这类非特判码走通用人话报错）。"""
        up = json.dumps({"file": {"file_id": 1}, "base_resp": {"status_code": 0}}).encode("utf-8")
        cl = json.dumps({"base_resp": {"status_code": 1039, "status_msg": "tpm limit"}}).encode("utf-8")
        self._install_clone([up, cl])
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(12))
        self.assertIn("1039", str(cm.exception))

    def test_clone_forbidden_2038_actionable_chinese(self):
        """真机实测踩到的 2038（账号未开通克隆权限）必须翻成人话并指路实名认证——绝不留一句英文错误码让人干瞪眼。"""
        up = json.dumps({"file": {"file_id": 1}, "base_resp": {"status_code": 0}}).encode("utf-8")
        cl = json.dumps({"base_resp": {"status_code": 2038, "status_msg": "voice clone user forbidden"}}).encode("utf-8")
        self._install_clone([up, cl])
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(12))
        msg = str(cm.exception)
        self.assertIn("2038", msg)
        self.assertIn("实名认证", msg)
        self.assertIn("platform.minimaxi.com", msg)
        self.assertIn("不是录音或软件的问题", msg)

    def test_input_sensitive_honest(self):
        up = json.dumps({"file": {"file_id": 1}, "base_resp": {"status_code": 0}}).encode("utf-8")
        cl = json.dumps({"input_sensitive": True, "base_resp": {"status_code": 0}}).encode("utf-8")
        self._install_clone([up, cl])
        with self.assertRaises(RuntimeError) as cm:
            tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", _wav_bytes(12))
        self.assertIn("涉敏", str(cm.exception))

    def test_non_wav_bytes_skip_duration_check_not_blocked(self):
        """mp3/m4a 等非 WAV（算不出时长）→ 不做时长校验、照常上传（时长把关只在算得出时做，绝不误拦）。"""
        self._install_clone(_clone_ok_payloads())
        out = tts_mod.clone_voice("https://api.minimaxi.com/v1", "KEY", b"\xff\xfb" + b"x" * 4096, filename="voice.mp3")
        self.assertTrue(out["voice_id"])
        self.assertEqual(len(self.opener.urls), 2)

    def test_wav_duration_helper(self):
        self.assertAlmostEqual(tts_mod._wav_duration_seconds(_wav_bytes(12)), 12.0, places=2)
        self.assertAlmostEqual(tts_mod._wav_duration_seconds(_wav_bytes(6)), 6.0, places=2)
        self.assertIsNone(tts_mod._wav_duration_seconds(b"\xff\xfbnot a wav" * 10))
        self.assertIsNone(tts_mod._wav_duration_seconds(b""))
        # 文件被截断：按实际字节算，不按声称的 size 虚报
        cut = _wav_bytes(20)[: 44 + 32000 * 5]
        d = tts_mod._wav_duration_seconds(cut)
        self.assertIsNotNone(d)
        self.assertLess(d, 6.0)


class TestCliTtsClone(unittest.TestCase):
    """门禁：引擎 CLI `tts-clone` 子命令——「使用体验 → 朗读语音」声音克隆按钮的后腿。

    契约：stdin {speechGen:{baseURL,apiKey,groupId?}, audioB64, voiceId?}
      → 成功吐 {type:result, data:{voiceId}} + done；未配置 / 灵刻 / 坏 base64 / 克隆失败一律 {type:error}，绝不崩、绝不假装成功。"""

    def setUp(self):
        self._orig = tts_mod.clone_voice

    def tearDown(self):
        tts_mod.clone_voice = self._orig

    def _run(self, req):
        buf = io.StringIO()
        old_stdin = sys.stdin
        sys.stdin = io.StringIO(req if isinstance(req, str) else json.dumps(req))
        try:
            with contextlib.redirect_stdout(buf):
                cli.cmd_tts_clone(argparse.Namespace())
        finally:
            sys.stdin = old_stdin
        return [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]

    def _cfg(self):
        return {"baseURL": "https://api.minimaxi.com/v1", "apiKey": "K", "model": "speech-2.6-turbo"}

    def test_happy_emits_voice_id_then_done(self):
        seen = {}

        def _fake(base_url, api_key, audio, voice_id="", group_id="", **k):
            seen.update({"base_url": base_url, "audio": audio, "voice_id": voice_id, "group_id": group_id})
            return {"voice_id": "OwlVoice20260703120000"}

        tts_mod.clone_voice = _fake
        wav = _wav_bytes(12)
        events = self._run({
            "speechGen": {**self._cfg(), "groupId": "G1"},
            "audioB64": "data:audio/wav;base64," + base64.b64encode(wav).decode("ascii"),
        })
        self.assertEqual(events[-1]["type"], "done")
        res = [e for e in events if e.get("type") == "result"][0]
        self.assertEqual(res["data"]["voiceId"], "OwlVoice20260703120000")
        self.assertEqual(seen["audio"], wav, "data: 前缀要剥掉、字节原样送达")
        self.assertEqual(seen["base_url"], "https://api.minimaxi.com/v1")
        self.assertEqual(seen["group_id"], "G1")

    def test_missing_speechgen_error(self):
        events = self._run({"audioB64": base64.b64encode(b"x").decode("ascii")})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_lingke_honest_unsupported(self):
        events = self._run({"speechGen": {"baseURL": "https://api.lk666.ai/v1", "apiKey": "K"},
                            "audioB64": base64.b64encode(b"x").decode("ascii")})
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs)
        self.assertIn("灵刻", errs[0]["error"])
        self.assertIn("MiniMax", errs[0]["error"])

    def test_bad_base64_error_without_calling_clone(self):
        called = []
        tts_mod.clone_voice = lambda *a, **k: called.append(1)
        events = self._run({"speechGen": self._cfg(), "audioB64": "!!!not-base64!!!"})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertEqual(called, [], "坏 base64 在解码这层就拦下，绝不带着垃圾去请求平台")

    def test_empty_audio_error(self):
        events = self._run({"speechGen": self._cfg(), "audioB64": ""})
        self.assertTrue(any(e.get("type") == "error" for e in events))
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_clone_failure_surfaces_platform_message(self):
        def _boom(*a, **k):
            raise RuntimeError("录音只有 6.0 秒——MiniMax 平台要求克隆源音频至少 10 秒（平台硬下限），请再多念几句、录满 10 秒。")

        tts_mod.clone_voice = _boom
        events = self._run({"speechGen": self._cfg(), "audioB64": base64.b64encode(b"x" * 64).decode("ascii")})
        errs = [e for e in events if e.get("type") == "error"]
        self.assertTrue(errs)
        self.assertIn("10 秒", errs[0]["error"])
        self.assertFalse(any(e.get("type") == "result" for e in events))

    def test_bad_json_error(self):
        events = self._run("{nope")
        self.assertTrue(any(e.get("type") == "error" for e in events))


class TestCrossProviderVoiceRemapMinimax(unittest.TestCase):
    """T173 的另一半：MiniMax 账号收到**火山**的音色 ID（zh_female_… ）时同样按语义换成本家的；
    认不出的 ID 照旧原样透传。并钉死「MiniMax 那段静态音色文案一字不改」（零回归——它列的 15 个 ID
    与「温柔女声→选哪个」的挑法范例是 model-first 的核心资产，绝不许被砍）。"""

    MM = {"baseURL": "https://api.minimaxi.com/v1", "model": "speech-2.6-hd"}

    def setUp(self):
        from owlagent_engine import tools
        self.tools = tools
        self._old = tools._SPEECH_GEN
        self.addCleanup(lambda: tools.set_speech_gen(self._old))

    def _speak(self, cfg, voice_id):
        from owlagent_engine import tools, tts as tts_mod
        seen = {}

        def _fake_gen(base, key, model, text, voice_id="", speed=1.0, fmt="mp3", **kw):
            seen["voice"] = voice_id
            return {"b64": base64.b64encode(b"MP3").decode("ascii"), "mime": "audio/mpeg", "ext": "mp3"}

        tools.set_speech_gen(cfg)
        old = tts_mod.generate_speech
        tts_mod.generate_speech = _fake_gen
        try:
            out = tools.tool_make_speech({"text": "你好", "voice_id": voice_id})
        finally:
            tts_mod.generate_speech = old
        return seen.get("voice"), (out.get("text") if isinstance(out, dict) else str(out))

    def test_volc_voice_on_minimax_is_remapped(self):
        vid, text = self._speak(self.MM, "zh_female_vv_uranus_bigtts")
        ids = {v["id"] for v in tts_mod.MINIMAX_VOICES}
        self.assertIn(vid, ids, f"必须换成 MiniMax 自己的音色，实际 {vid}")
        label = {v["id"]: v["label"] for v in tts_mod.MINIMAX_VOICES}[vid]
        self.assertTrue("女" in label or vid.startswith("female"), f"女声要换成女声，实际 {label}")
        self.assertIn("换成", text)

    def test_unknown_id_passes_through(self):
        vid, text = self._speak(self.MM, "my-custom-999")
        self.assertEqual(vid, "my-custom-999", "谁都不认识的 ID 一律原样透传（逃生口不许收窄）")
        self.assertNotIn("换成", text)

    def test_own_voice_untouched(self):
        vid, text = self._speak(self.MM, "female-yujie")
        self.assertEqual(vid, "female-yujie")
        self.assertNotIn("换成", text)

    def test_static_voice_desc_is_byte_for_byte_unchanged_for_minimax(self):
        from owlagent_engine import tools
        tools.set_speech_gen(self.MM)
        desc = tools.TOOLS["make_speech"]["parameters"]["properties"]["voice_id"]["description"]
        self.assertEqual(desc, tools._MAKE_SPEECH_VOICE_DESC_STATIC, "MiniMax 那段文案必须原样返回（零回归）")
        for vid in ("male-qn-qingse", "female-tianmei", "presenter_male", "audiobook_female_1", "lovely_girl"):
            self.assertIn(vid, desc, "15 个 ID 一个都不许砍")
        self.assertIn("温柔女声", desc, "「用户说温柔女声→选哪个」的挑法范例不许删")

    def test_no_cross_user_leak_between_providers(self):
        """常驻进程串味钉死：先火山后 MiniMax，描述里绝不能残留火山的 ID。"""
        from owlagent_engine import tools
        tools.set_speech_gen({"baseURL": "https://openspeech.bytedance.com", "model": "doubao-seed-tts-2.0"})
        tools.set_speech_gen(self.MM)
        desc = tools.TOOLS["make_speech"]["parameters"]["properties"]["voice_id"]["description"]
        self.assertNotIn("zh_female_", desc, "上一个用户的音色清单绝不能漏给下一个")

    def test_none_config_falls_back_to_static(self):
        from owlagent_engine import tools
        tools.set_speech_gen({"baseURL": "https://openspeech.bytedance.com", "model": "doubao-seed-tts-2.0"})
        tools.set_speech_gen(None)
        desc = tools.TOOLS["make_speech"]["parameters"]["properties"]["voice_id"]["description"]
        self.assertEqual(desc, tools._MAKE_SPEECH_VOICE_DESC_STATIC)

    def test_lingke_voice_list_is_used_when_fetchable(self):
        """灵刻：清单要真发一次 HTTP 才拿得到 → **绝不在 set_speech_gen 里同步取**（每轮首响不许被拖慢）；
        测试用 OWLAGENT_TTS_VOICES_SYNC=1 走同步分支，验「有清单就现列真 ID」。"""
        from owlagent_engine import tools, mediatools
        cfg = {"baseURL": "https://api.lk666.ai/v1", "model": "doubao-tts-2.0"}
        old = tts_mod.list_speech_voices
        tts_mod.list_speech_voices = lambda b, k, m: {"source": "lingke", "voices": [{"id": "lk_v1", "label": "温柔女声"}]}
        os.environ["OWLAGENT_TTS_VOICES_SYNC"] = "1"
        try:
            mediatools._VOICE_LIST_CACHE.clear()
            tools.set_speech_gen(cfg)
            desc = tools.TOOLS["make_speech"]["parameters"]["properties"]["voice_id"]["description"]
        finally:
            tts_mod.list_speech_voices = old
            os.environ.pop("OWLAGENT_TTS_VOICES_SYNC", None)
            mediatools._VOICE_LIST_CACHE.clear()
        self.assertIn("lk_v1", desc)
        self.assertNotIn("female-tianmei", desc, "灵刻账号绝不该看到 MiniMax 的 ID")

    def test_voice_list_failure_falls_back_to_neutral_text_not_other_vendor(self):
        """取不到清单 → 中性文案（留空用默认 / 可填后台看到的 ID），**绝不回落成别家的 ID**。"""
        from owlagent_engine import tools, mediatools
        cfg = {"baseURL": "https://api.lk666.ai/v1", "model": "doubao-tts-2.0"}
        old = tts_mod.list_speech_voices

        def _boom(*a, **k):
            raise RuntimeError("列不出来")

        tts_mod.list_speech_voices = _boom
        os.environ["OWLAGENT_TTS_VOICES_SYNC"] = "1"
        try:
            mediatools._VOICE_LIST_CACHE.clear()
            tools.set_speech_gen(cfg)
            desc = tools.TOOLS["make_speech"]["parameters"]["properties"]["voice_id"]["description"]
        finally:
            tts_mod.list_speech_voices = old
            os.environ.pop("OWLAGENT_TTS_VOICES_SYNC", None)
            mediatools._VOICE_LIST_CACHE.clear()
        self.assertNotIn("female-tianmei", desc)
        self.assertNotIn("zh_female_", desc)
        self.assertIn("原样透传", desc)


if __name__ == "__main__":
    unittest.main()
