# -*- coding: utf-8 -*-
"""门禁：生图/改图请求遇「上游高峰期临时过载」时的**自动重试**契约。

用户真机反馈：生图大模型有额度、却经常报"服务器繁忙/Our servers are currently overloaded"、时好时坏。
根因＝`_open_images_request` 过去只对干净的 HTTP 429/5xx 退避重试；而高峰期上游往往是把连接**掐断/重置**、
或响应慢到**读超时**——这类是网络层异常(URLError / RemoteDisconnected / socket 超时 / ConnectionReset)，
不是 HTTPError，过去**一次都没重试**就直接报错。本门禁钉死：

  ① 网络层瞬时失败（连接重置 / RemoteDisconnected / 读超时）→ **自动退避重试**，下一次通了就成功，用户无感；
  ② HTTP 5xx 瞬时失败 → 同样重试（原行为不退步）；
  ③ 重试用尽仍连不上 → 抛**诚实**的"连接失败…已自动重试多次…请稍后再试"，绝不假装成功；
  ④ HTTP 4xx 参数错（如 400 尺寸不合规）→ **立刻**如实报错、**绝不**白白重试 6 次让用户干等；
  ⑤ 改图(edit_image)与生图(generate_image)共用同一条请求通道，韧性一致。

全程离线：把 build_opener 换成假 opener 按预设序列抛异常/返回桩 JSON；把退避里的 sleep 变成空操作，单测不真等。
"""
import base64
import http.client
import io
import json
import time as _time
import unittest
import urllib.error

from owlagent_engine import image as image_mod


_RESP_B64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"x" * 24).decode()  # 带 PNG 魔数 → sniff 成 png
_OK_PAYLOAD = json.dumps({"data": [{"b64_json": _RESP_B64}]}).encode("utf-8")
_VOLCES = "https://ark.cn-beijing.volces.com/api/v3"


class _FakeResp:
    def __init__(self, payload):
        self._b = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._b


class _SeqOpener:
    """open() 按预设序列依次动作：BaseException → raise；bytes → 成功返回该响应。
    序列用尽后**重复最后一项**（方便构造"一直失败"）。self.calls 记真实调用次数（含重试）。"""

    def __init__(self, seq):
        self._seq = list(seq)
        self._last = seq[-1] if seq else _OK_PAYLOAD
        self.calls = 0

    def open(self, req, timeout=None):
        self.calls += 1
        item = self._seq.pop(0) if self._seq else self._last
        if isinstance(item, BaseException):
            raise item
        return _FakeResp(item)


class _FastTime:
    """退避里的 time.sleep 变空操作（单测不真等几十秒）；monotonic 仍走真时钟（错峰逻辑照常）。"""
    sleep = staticmethod(lambda *_a, **_k: None)
    monotonic = staticmethod(_time.monotonic)


def _http_error(code, body=b""):
    return urllib.error.HTTPError(
        _VOLCES + "/images/generations", code, "err", {}, io.BytesIO(body)
    )


class _RetryBase(unittest.TestCase):
    def _install(self, seq):
        self.opener = _SeqOpener(seq)
        image_mod.build_opener = lambda url, *a: self.opener

    def setUp(self):
        self._orig_opener = image_mod.build_opener
        self._orig_interval = image_mod._MIN_INTERVAL
        self._orig_time = image_mod.time
        image_mod._MIN_INTERVAL = 0.0   # 关错峰，单测不等 2.5s
        image_mod.time = _FastTime      # 退避 sleep 空操作

    def tearDown(self):
        image_mod.build_opener = self._orig_opener
        image_mod._MIN_INTERVAL = self._orig_interval
        image_mod.time = self._orig_time

    def _gen(self):
        return image_mod.generate_image(_VOLCES, "KEY", "doubao-seedream", "一只猫", size="")


class TestTransientNetworkRetries(_RetryBase):
    def test_connection_reset_then_success(self):
        """连接被上游重置(ConnectionReset 包进 URLError) → 自动重试，下次通了就出图。"""
        self._install([urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer")), _OK_PAYLOAD])
        out = self._gen()
        self.assertEqual(out, [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(self.opener.calls, 2)  # 失败 1 次 + 成功 1 次（确实重试了）

    def test_remote_disconnected_then_success(self):
        """上游直接掐断连接(RemoteDisconnected) → 自动重试成功。"""
        self._install([http.client.RemoteDisconnected("Remote end closed connection without response"), _OK_PAYLOAD])
        self.assertEqual(self._gen(), [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(self.opener.calls, 2)

    def test_read_timeout_then_success(self):
        """响应慢到读超时(TimeoutError/socket.timeout) → 自动重试成功。"""
        self._install([TimeoutError("timed out"), _OK_PAYLOAD])
        self.assertEqual(self._gen(), [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(self.opener.calls, 2)

    def test_multiple_transient_then_success(self):
        """连续几次抖动后才通 → 一路重试直到成功（不会半途放弃）。"""
        self._install([
            urllib.error.URLError(ConnectionResetError("reset")),
            _http_error(503, b"overloaded"),
            TimeoutError("timed out"),
            _OK_PAYLOAD,
        ])
        self.assertEqual(self._gen(), [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(self.opener.calls, 4)

    def test_http_503_then_success(self):
        """HTTP 5xx 瞬时错误仍照常重试（原行为不退步）。"""
        self._install([_http_error(503, b"Service Unavailable"), _OK_PAYLOAD])
        self.assertEqual(self._gen(), [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(self.opener.calls, 2)


class TestHonestFailures(_RetryBase):
    def test_network_error_exhausts_then_honest_error(self):
        """一直连不上(持续网络抖断) → 重试用尽后抛**诚实**的"连接失败…请稍后再试"，绝不假装成功。"""
        self._install([urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer"))])
        with self.assertRaises(RuntimeError) as cm:
            self._gen()
        msg = str(cm.exception)
        self.assertIn("连接失败", msg)
        self.assertIn("请稍后再试", msg)
        self.assertEqual(self.opener.calls, 6)  # 真的重试满了 6 次才放弃

    def test_http_4xx_not_retried_fails_immediately(self):
        """HTTP 4xx 参数错(如 400 尺寸不合规) → **立刻**如实报错，绝不白白重试 6 次让用户干等。"""
        self._install([_http_error(400, b'{"error":{"message":"\xe5\xb0\xba\xe5\xaf\xb8\xe4\xb8\x8d\xe5\x90\x88\xe8\xa7\x84"}}')])
        with self.assertRaises(RuntimeError) as cm:
            self._gen()
        msg = str(cm.exception)
        self.assertIn("图像接口 400", msg)
        self.assertIn("尺寸不合规", msg)
        self.assertEqual(self.opener.calls, 1)  # 一次就报错，没有重试


class TestEditSharesResilience(_RetryBase):
    def test_edit_image_also_retries_network_error(self):
        """改图(画布·按标注改图)与生图共用同一请求通道 → 网络抖断同样自动重试，韧性一致。"""
        self._install([urllib.error.URLError(ConnectionResetError("reset")), _OK_PAYLOAD])
        src = base64.b64encode(b"PNG-source").decode()
        out = image_mod.edit_image(_VOLCES, "KEY", "doubao-seededit", "把红框文字改掉", src, "image/png", size="")
        self.assertEqual(out, [{"b64": _RESP_B64, "mime": "image/png"}])
        self.assertEqual(self.opener.calls, 2)


if __name__ == "__main__":
    unittest.main()
