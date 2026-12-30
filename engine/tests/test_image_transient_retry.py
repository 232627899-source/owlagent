# -*- coding: utf-8 -*-
"""门禁：tool_make_image **外层瞬时网络错误重试** 契约（_gen_with_transient_retry + _is_transient_image_error）。

用户 2026-07-25 真机：工业温度计「再设计10张海报」只出了 1 张就自己停。根因＝gpt-image-2 走海外通道
通道『Remote end closed connection without response』瞬时抖动——内层 _run_image_gen/_open_images_request
各自已重试 4-6 次都没救回，外层 tool_make_image 当时**一次失败就让模型放弃**，导致进度闸拦下批量接续、
用户只看到 1 张。本门禁钉死外层重试契约：

  ① 瞬时网络错（连接重置 / RemoteDisconnected / 超时 / SSL / 5xx）→ 自动重试，下一次通了就成功；
  ② 重试期间发"正在重试"进度（不干等）；
  ③ 退避用指数 backoff（2s→5s），可注入 sleep 避免单测真等；
  ④ 非瞬时错（401/403/404/429/quota/参数错）→ 一次就抛、绝不重试（重试无意义、白浪费时间）；
  ⑤ 重试用尽仍失败 → 抛最后一次异常（交上层走 _friendly_image_error 翻友好中文）。

_is_transient_image_error 单独测各分支（异常类型层 / OSError errno 层 / HTTPError 5xx 层 / 文本层）。
全程离线、纯函数，单测不真等。
"""
import base64
import os
import socket
import ssl
import unittest
import urllib.error
from unittest import mock

from owlagent_engine import tools


def _http_error(code, msg=b"err"):
    """构造一个 urllib.error.HTTPError 桩（不必真发请求）。"""
    return urllib.error.HTTPError("https://x", code, f"HTTP {code}", {}, __import__("io").BytesIO(msg))


class TestIsTransientImageError(unittest.TestCase):
    """_is_transient_image_error：精确区分"瞬时网络错"与"业务/参数错"。"""

    # —— 命中（瞬时网络错，重试可能救回）——
    def test_connection_reset_error(self):
        self.assertTrue(tools._is_transient_image_error(ConnectionResetError("reset by peer")))

    def test_connection_aborted_error(self):
        self.assertTrue(tools._is_transient_image_error(ConnectionAbortedError("aborted")))

    def test_connection_refused_error(self):
        self.assertTrue(tools._is_transient_image_error(ConnectionRefusedError("refused")))

    def test_timeout_error(self):
        self.assertTrue(tools._is_transient_image_error(TimeoutError("timed out")))

    def test_socket_timeout(self):
        self.assertTrue(tools._is_transient_image_error(socket.timeout("read timeout")))

    def test_ssl_error(self):
        self.assertTrue(tools._is_transient_image_error(ssl.SSLError("certificate verify failed")))

    def test_oserror_with_network_errno(self):
        """OSError 带 errno=104 (ECONNRESET) → 视为网络瞬时错。"""
        e = OSError("Connection reset by peer")
        e.errno = 104
        self.assertTrue(tools._is_transient_image_error(e))

    def test_http_error_502(self):
        with _http_error(502) as error:
            self.assertTrue(tools._is_transient_image_error(error))

    def test_http_error_503(self):
        with _http_error(503) as error:
            self.assertTrue(tools._is_transient_image_error(error))

    def test_http_error_504(self):
        with _http_error(504) as error:
            self.assertTrue(tools._is_transient_image_error(error))

    def test_text_remote_end_closed(self):
        """工业温度计那次的真实错误文本（被翻译成 string 后仍命中）。"""
        self.assertTrue(tools._is_transient_image_error(
            RuntimeError("Remote end closed connection without response")
        ))

    def test_text_broken_pipe(self):
        self.assertTrue(tools._is_transient_image_error(RuntimeError("[Errno 32] Broken pipe")))

    def test_text_urlopen_error(self):
        self.assertTrue(tools._is_transient_image_error(RuntimeError("urlopen error [Errno 110] Connection timed out")))

    def test_text_ssl_string(self):
        self.assertTrue(tools._is_transient_image_error(ValueError("SSL: WRONG_VERSION_NUMBER")))

    # —— 不命中（业务错/参数错，重试无意义）——
    def test_http_error_401_not_transient(self):
        with _http_error(401) as error:
            self.assertFalse(tools._is_transient_image_error(error))

    def test_http_error_403_not_transient(self):
        with _http_error(403) as error:
            self.assertFalse(tools._is_transient_image_error(error))

    def test_http_error_404_not_transient(self):
        with _http_error(404) as error:
            self.assertFalse(tools._is_transient_image_error(error))

    def test_http_error_429_not_transient(self):
        """429 限流：重试更糟，应交 _friendly_image_error 走"额度/限流"话术。"""
        with _http_error(429) as error:
            self.assertFalse(tools._is_transient_image_error(error))

    def test_http_error_400_size_not_transient(self):
        with _http_error(400, b"size not supported") as error:
            self.assertFalse(tools._is_transient_image_error(error))

    def test_quota_exceeded_not_transient(self):
        self.assertFalse(tools._is_transient_image_error(RuntimeError("quota exceeded")))

    def test_invalid_key_not_transient(self):
        self.assertFalse(tools._is_transient_image_error(RuntimeError("invalid api key")))

    def test_file_not_found_not_transient(self):
        """OSError 文件不存在（errno 2）→ 不是网络瞬时错（不该当生图重试）。"""
        self.assertFalse(tools._is_transient_image_error(FileNotFoundError("no such file")))

    def test_oserror_no_errno_not_transient(self):
        """OSError 没 errno 也没匹配文本 → 保守不命中（不当瞬时错乱重试）。"""
        self.assertFalse(tools._is_transient_image_error(OSError("plain oserror")))


class TestGenWithTransientRetry(unittest.TestCase):
    """_gen_with_transient_retry：重试行为契约（用注入 sleep 避免单测真等）。"""

    def test_success_first_try_no_retry(self):
        """首发成功 → 不重试、不退避、不发进度。"""
        calls = []
        def make_call():
            calls.append(1)
            return [{"b64": "ok", "mime": "image/png"}]
        sleeps = []
        statuses = []
        out = tools._gen_with_transient_retry(
            make_call, on_status=statuses.append, _sleep=sleeps.append
        )
        self.assertEqual(out, [{"b64": "ok", "mime": "image/png"}])
        self.assertEqual(len(calls), 1)
        self.assertEqual(sleeps, [])
        self.assertEqual(statuses, [])

    def test_transient_then_success(self):
        """瞬时错 2 次后成功 → 总共 3 次调用、退避 2 次（2s+5s）、发 2 次进度。"""
        calls = []
        def make_call():
            calls.append(1)
            if len(calls) < 3:
                raise ConnectionResetError("Remote end closed connection without response")
            return [{"b64": "ok", "mime": "image/png"}]
        sleeps = []
        statuses = []
        out = tools._gen_with_transient_retry(
            make_call, on_status=statuses.append, _sleep=sleeps.append
        )
        self.assertEqual(out, [{"b64": "ok", "mime": "image/png"}])
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [2.0, 5.0])  # 第 1/2 次重试前各等几秒
        self.assertEqual(len(statuses), 2)
        # 进度文本含关键信息：重试次数 / 错误类型
        self.assertIn("1/2", statuses[0])
        self.assertIn("2/2", statuses[1])
        self.assertIn("ConnectionResetError", statuses[0])

    def test_transient_exhausts_raises_last(self):
        """瞬时错 3 次都败 → 抛最后一次异常（上层走 _friendly_image_error 翻中文）。"""
        calls = []
        def make_call():
            calls.append(1)
            raise socket.timeout("read timeout")
        sleeps = []
        with self.assertRaises(socket.timeout) as cm:
            tools._gen_with_transient_retry(make_call, _sleep=sleeps.append)
        self.assertIn("read timeout", str(cm.exception))
        self.assertEqual(len(calls), 3)  # 首发 + 2 次重试
        self.assertEqual(sleeps, [2.0, 5.0])

    def test_non_transient_raises_immediately(self):
        """非瞬时错（401 鉴权）→ 第一次就抛、绝不重试（重试无意义）。"""
        calls = []
        def make_call():
            calls.append(1)
            raise _http_error(401)
        sleeps = []
        with self.assertRaises(urllib.error.HTTPError) as caught:
            tools._gen_with_transient_retry(make_call, _sleep=sleeps.append)
        self.addCleanup(caught.exception.close)
        self.assertEqual(len(calls), 1)
        self.assertEqual(sleeps, [])

    def test_quota_exceeded_not_retried(self):
        """额度用尽（429/quota）→ 不重试（重试更糟）。"""
        calls = []
        def make_call():
            calls.append(1)
            raise RuntimeError("quota exceeded")
        with self.assertRaises(RuntimeError):
            tools._gen_with_transient_retry(make_call, _sleep=lambda _: None)
        self.assertEqual(len(calls), 1)

    def test_status_callback_failure_doesnt_break_retry(self):
        """进度回调抛错（如 UI 已卸载）→ 不影响重试主流程。"""
        calls = []
        def make_call():
            calls.append(1)
            if len(calls) < 2:
                raise ConnectionResetError("reset")
            return ["img"]
        def bad_status(_):
            raise RuntimeError("UI gone")
        out = tools._gen_with_transient_retry(
            make_call, on_status=bad_status, _sleep=lambda _: None
        )
        self.assertEqual(out, ["img"])
        self.assertEqual(len(calls), 2)

    def test_make_call_returns_empty_list_no_retry(self):
        """make_call 没抛错但返空（API 返空图）→ 不重试，直接返回空（让上层走"画图没成功"话术）。"""
        calls = []
        def make_call():
            calls.append(1)
            return []  # 没图但没抛错
        sleeps = []
        out = tools._gen_with_transient_retry(make_call, _sleep=sleeps.append)
        self.assertEqual(out, [])
        self.assertEqual(len(calls), 1)
        self.assertEqual(sleeps, [])

    def test_make_call_returns_none_no_retry(self):
        """make_call 返 None（同上）→ 不重试，直接返回 None。"""
        calls = []
        def make_call():
            calls.append(1)
            return None
        out = tools._gen_with_transient_retry(make_call, _sleep=lambda _: None)
        self.assertIsNone(out)
        self.assertEqual(len(calls), 1)


class TestMediaDownloadDecoupled(unittest.TestCase):
    """2026-08-31 云端真机：中转站生图——图其实已生成（后台出了好几张），但下载回本地 SSL 失败，
    被外层瞬时重试当成「生成失败」**重复发起生成**，最终报失败。钉死新契约：
      ① 下载失败只重试下载（指数退避 3s/8s/20s），绝不重新生成（不重复花钱）；
      ② 确定性错误（SSRF 安全拒绝/超大）不重试、原样抛；
      ③ 重试用尽抛 MediaDownloadError（带成品地址，文件仍在生成方服务器上）；
      ④ MediaDownloadError 不被瞬时分类器命中 → 外层 _gen_with_transient_retry 一次即抛、绝不重生成。"""

    def test_download_retry_succeeds_after_transient_failures(self):
        from owlagent_engine import lingke
        calls = []

        def fake_dl(url, cap):
            calls.append(1)
            if len(calls) < 3:
                raise ssl.SSLError("certificate verify failed")
            return b"img-bytes"

        sleeps = []
        with mock.patch.object(lingke, "_download", fake_dl), \
                mock.patch.object(lingke.time, "sleep", sleeps.append):
            out = lingke._download_with_retry("https://cdn.example.com/a.png", 1024, "图片")
        self.assertEqual(out, b"img-bytes")
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [3.0, 8.0])  # 首发失败后退避两次

    def test_download_exhausted_raises_with_url_and_no_regen_hint(self):
        from owlagent_engine import lingke
        calls = []
        sleeps = []
        with mock.patch.object(lingke, "_download", lambda u, c: (_ for _ in ()).throw(TimeoutError("timed out")) or calls.append(1)), \
                mock.patch.object(lingke.time, "sleep", sleeps.append):
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                lingke._download_with_retry("https://cdn.example.com/a.png", 1024, "图片")
        self.assertIn("https://cdn.example.com/a.png", str(cm.exception))  # 成品地址带给用户
        self.assertIn("已生成", str(cm.exception))
        self.assertEqual(sleeps, [3.0, 8.0, 20.0])  # 三次退避用尽

    def test_deterministic_errors_not_retried(self):
        from owlagent_engine import lingke
        for msg in ("出于安全拒绝下载非公网媒体地址（生成接口返回了内网/本机地址）。",
                    "生成的媒体过大（超出 200 MB 下载上限），已停止下载。"):
            calls = []
            def fake_dl(url, cap, _m=msg):
                calls.append(1)
                raise RuntimeError(_m)
            sleeps = []
            with mock.patch.object(lingke, "_download", fake_dl), \
                    mock.patch.object(lingke.time, "sleep", sleeps.append):
                with self.assertRaises(RuntimeError) as cm:
                    lingke._download_with_retry("https://cdn.example.com/a.png", 1024, "图片")
            self.assertNotIsInstance(cm.exception, lingke.MediaDownloadError)  # 原样抛、不包装
            self.assertEqual(len(calls), 1)
            self.assertEqual(sleeps, [])

    def test_media_download_error_not_transient(self):
        from owlagent_engine import lingke
        self.assertFalse(tools._is_transient_image_error(lingke.MediaDownloadError("图片已生成，下载失败")))

    def test_outer_shell_never_regenerates_on_download_failure(self):
        """外层瞬时重试外壳见到 MediaDownloadError：第一次就抛、绝不重新发起生成（本条就是这个 bug 的命门）。"""
        from owlagent_engine import lingke
        calls = []

        def make_call():
            calls.append(1)
            raise lingke.MediaDownloadError("图片已生成，但下载回本地多次重试仍失败")

        sleeps = []
        with self.assertRaises(lingke.MediaDownloadError):
            tools._gen_with_transient_retry(make_call, _sleep=sleeps.append)
        self.assertEqual(len(calls), 1)  # 只调一次：不重新生成
        self.assertEqual(sleeps, [])

    def test_generate_image_download_failure_creates_task_once(self):
        """端到端（灵刻链路桩）：下载环节彻底失败时，建任务只发生一次（不重复生图）、错误带成品地址。"""
        from owlagent_engine import lingke
        creates = []
        with mock.patch.object(lingke, "_fetch_schema", lambda *a, **k: {}), \
                mock.patch.object(lingke, "_create_task", lambda *a, **k: creates.append(1) or "tid-1"), \
                mock.patch.object(lingke, "_poll", lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/a.png"}), \
                mock.patch.object(lingke, "_download_with_retry",
                                  lambda *a, **k: (_ for _ in ()).throw(lingke.MediaDownloadError("图片已生成但下载失败：https://cdn.example.com/a.png"))):
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                lingke.generate_image("https://api.example.com", "k", "m", "画一张海报")
        self.assertEqual(len(creates), 1)  # 只建了一次任务
        self.assertIn("cdn.example.com", str(cm.exception))

    def test_video_music_speech_also_use_download_retry(self):
        """同族收口（2026-09-01 排查）：视频/音乐/语音的成品下载也必须走 _download_with_retry（独立重试·绝不重新生成）——
        几分钟生成的成品不该被一次网络抖动作废，也绝不重蹈「下载失败当生成失败」的覆辙。"""
        import io as _io
        for mod, fname in (("video", "video.py"), ("music", "music.py"), ("tts", "tts.py")):
            with _io.open(f"owlagent_engine/{fname}", encoding="utf-8") as source:
                src = source.read()
            self.assertIn("_download_with_retry", src, f"{fname} 的成品下载必须走独立重试")
            self.assertIn("MediaDownloadError", src, f"{fname} 必须引 MediaDownloadError 语义（绝不重新生成）")


class TestProxyDownloadExhausted(unittest.TestCase):
    """T173（用户 2026-09-05 真机）：代理不通 / CDN 连不上导致成品下不回来时——
    ① 必须抛 MediaDownloadError（**绝不是 NameError**：lingke.py 漏了 is_direct 的 import，
       整条「成品还在生成方那边、可直接点开下载」的话术被一个 NameError 废掉，用户花了钱、拿不到货、
       还被 _friendly_image_error 谎报成「图没生成」）；
    ② 消息必须同时含：成品地址、下载轨道（直连/经代理）、任务号；
    ③ 真能凭任务号取回的路子（灵刻四路 + 灵刻改图）才带「取回」话术；
       火山视频只带任务号不带取回（它的号只能去它自家后台查）；MiniMax 的语音/音乐两者都不带
       ——对没有取回通道的服务商说「说『取回 xxx』」＝教用户做一件必然失败的事（假承诺）。"""

    def setUp(self):
        from owlagent_engine import lingke
        self.lingke = lingke
        self._bk = lingke._DOWNLOAD_BACKOFF
        lingke._DOWNLOAD_BACKOFF = ()  # 免真睡
        self._proxy = os.environ.get("OWLAGENT_PROXY")
        os.environ["OWLAGENT_PROXY"] = "http://127.0.0.1:1"

    def tearDown(self):
        self.lingke._DOWNLOAD_BACKOFF = self._bk
        if self._proxy is None:
            os.environ.pop("OWLAGENT_PROXY", None)
        else:
            os.environ["OWLAGENT_PROXY"] = self._proxy

    def _boom(self):
        return mock.patch.object(self.lingke, "_download",
                                 lambda u, c: (_ for _ in ()).throw(TimeoutError("boom")))

    def test_download_exhausted_is_media_download_error_not_name_error(self):
        lingke = self.lingke
        with self._boom():
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                lingke._download_with_retry("https://cdn.example.com/a.png", 1024, "图片",
                                            task_id="T-1", retrievable=True)
        e = cm.exception
        self.assertNotIsInstance(e, NameError)  # ← 本卡命门：修前这里是 NameError: is_direct
        s = str(e)
        self.assertIn("cdn.example.com/a.png", s)  # 成品地址绝不能丢
        self.assertIn("经代理", s)
        self.assertIn("T-1", s)
        self.assertIn("取回", s)

    def test_direct_track_when_no_proxy(self):
        lingke = self.lingke
        os.environ.pop("OWLAGENT_PROXY", None)
        with self._boom():
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                lingke._download_with_retry("https://cdn.example.com/a.png", 1024, "图片")
        self.assertIn("直连", str(cm.exception))

    def _lingke_route(self, fn, kind_tid):
        """灵刻四路共用桩：建任务→轮询成功→下载炸。返回异常文案。"""
        lingke = self.lingke
        with mock.patch.object(lingke, "_fetch_schema", lambda *a, **k: {}), \
                mock.patch.object(lingke, "_create_task", lambda *a, **k: kind_tid), \
                mock.patch.object(lingke, "_poll",
                                  lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/a.bin"}), \
                self._boom():
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                fn()
        return str(cm.exception)

    def test_four_lingke_routes_carry_own_task_id_and_retake(self):
        lingke = self.lingke
        base, key = "https://api.lk666.ai/v1", "K"
        cases = (
            ("tid-video", lambda: lingke.generate_video(base, key, "sora-2", "一只猫")),
            ("tid-speech", lambda: lingke.generate_speech(base, key, "doubao-tts-2.0", "你好")),
            ("tid-music", lambda: lingke.generate_music(base, key, "suno-v5", "轻快")),
            ("tid-image", lambda: lingke.generate_image(base, key, "gpt-image-2", "海报")),
        )
        for tid, fn in cases:
            with self.subTest(tid=tid):
                s = self._lingke_route(fn, tid)
                self.assertIn(tid, s, "四路的报错都要带自己的任务号")
                self.assertIn("取回", s, "灵刻四路真能凭号取回 → 必须给取回话术")

    def test_lingke_image_edit_route_carries_task_id(self):
        """image.py 的灵刻改图路（走 _lingke._download_with_retry）同样带号 + 取回话术。"""
        from owlagent_engine import image as image_mod
        lingke = self.lingke
        with mock.patch.object(lingke, "_fetch_schema", lambda *a, **k: {}), \
                mock.patch.object(lingke, "_create_task", lambda *a, **k: "tid-edit"), \
                mock.patch.object(lingke, "_poll",
                                  lambda *a, **k: {"state": "success", "result_url": "https://cdn.example.com/a.png"}), \
                self._boom():
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                image_mod.edit_image("https://api.lk666.ai/v1", "K", "gpt-image-2", "改成夜景",
                                     base64.b64encode(b"x").decode("ascii"), "image/png")
        s = str(cm.exception)
        self.assertIn("tid-edit", s)
        self.assertIn("取回", s)

    def test_volc_video_has_task_id_but_no_retake_promise(self):
        """火山视频：任务号对排障有用（带上），但本产品没有凭它取回的通道 → **绝不**说「取回」（诚实收口）。"""
        from owlagent_engine import video as video_mod
        lingke = self.lingke
        with mock.patch.object(video_mod, "_req", self._volc_req), \
                mock.patch.object(video_mod.time, "sleep", lambda *a, **k: None), self._boom():
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                video_mod.generate_video("https://ark.cn-beijing.volces.com/api/v3", "K",
                                         "doubao-seedance", "一只猫")
        s = str(cm.exception)
        self.assertIn("volc-tid", s, "火山任务号要带上（去它后台自查用得着）")
        self.assertNotIn("取回", s, "本产品取不回火山的成品——绝不给假承诺")

    @staticmethod
    def _volc_req(url, api_key, body=None, method="POST", timeout=60):
        if method == "POST":
            return {"id": "volc-tid"}
        return {"status": "succeeded", "content": {"video_url": "https://cdn.example.com/a.mp4"}}

    def test_minimax_routes_have_neither_task_id_nor_retake(self):
        """MiniMax 的 tts / music 根本没有任务号 → 文案里既无任务号也无取回话术（源码一个字没改，默认参数即可）。"""
        lingke = self.lingke
        with self._boom():
            with self.assertRaises(lingke.MediaDownloadError) as cm:
                lingke._download_with_retry("https://cdn.example.com/a.mp3", 1024, "音频")
        s = str(cm.exception)
        self.assertNotIn("任务号", s)
        self.assertNotIn("取回", s)


class TestNetErrnosOnEverySystem(unittest.TestCase):
    """同一种网络错误在各系统上号码不同：macOS 的「连接被重置」是 54，只认 Linux / Windows 的号会当成不可重试。"""

    def test_current_and_foreign_numbers(self):
        import errno

        from owlagent_engine import mediatools
        for name in ("ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"):
            self.assertTrue(mediatools._is_transient_image_error(OSError(getattr(errno, name), name)), name)
        for number in (104, 110, 113, 10054, 10061):
            self.assertTrue(mediatools._is_transient_image_error(OSError(number, "x")), number)
        for name in ("ENOENT", "EACCES", "ENOSPC"):
            self.assertFalse(mediatools._is_transient_image_error(OSError(getattr(errno, name), "磁盘上的事")), name)


if __name__ == "__main__":
    unittest.main()
