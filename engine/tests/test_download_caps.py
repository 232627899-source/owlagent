# -*- coding: utf-8 -*-
"""门禁（#305）：凡"连出去下载"的路，除了过 SSRF 闸（#302~#304 收在 net.py），还要给"读多少字节"封顶——
否则一个超大响应 / gzip 炸弹就能把内存或磁盘撑爆（08 篇「读取硬上限」血泪条）。抓网页 web_fetch 早有 2MB 上限，
它的三个同类处此前没有，这里一并钉死并钉成可回归样本：
  - videodl._get（解析抖音/快手/B 站分享页 + 接口 JSON）：有界读 + 有界 gunzip（防 gzip 炸弹）。
  - videotranscribe 下载短视频直链：总字节数封顶，超限就停、诚实报"视频过大"。
  - video.generate_video 取回生成视频：有界读，绝不把整条无界视频闷头吞进内存。
所有用例零网络：桩替 opener / 响应对象，喂"远超上限"的假数据，验证"被钉在上限内"且"正常大小绝不误拦"。"""
import gzip
import io
import unittest
from unittest import mock

from owlagent_engine import videodl, videotranscribe, video, lingke  # lingke：成品下载已收口到其 _download_with_retry（2026-09-01）


# ── 通用桩：可控的"响应对象" + "opener" ─────────────────────────────────────────
class _RecordingResp:
    """记录 .read 被传入的 amt（据此证明走的是有界读，而非无界 read()）；按需返回 payload 切片。
    .read(None) 会把整条 payload 吐出来——用以暴露"若代码无界读就会整吞"的隐患。"""

    def __init__(self, payload, encoding=None):
        self._payload = payload
        self.read_args = []
        self.headers = {"Content-Encoding": encoding} if encoding else {}

    def read(self, amt=None):
        self.read_args.append(amt)
        if amt is None:
            return self._payload
        return self._payload[:amt]

    def geturl(self):
        return "https://example.com/final"


class _FixedOpener:
    """opener 桩：.open 直接返回事先备好的响应对象。"""

    def __init__(self, resp):
        self._resp = resp

    def open(self, req, timeout=15):
        return self._resp


def _gz(raw: bytes) -> bytes:
    """把 raw 压成 gzip 字节（用以造"小压缩、大膨胀"的炸弹样本）。"""
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb") as g:
        g.write(raw)
    return buf.getvalue()


# ── videodl._get：有界读 + 有界 gunzip ───────────────────────────────────────────
class TestVideodlReadCap(unittest.TestCase):
    def test_get_caps_read_at_page_max(self):
        # 喂"远超上限"的响应：证明 _get 用了 read(_PAGE_MAX) 这种有界读，且拿回的内容被钉在上限内。
        payload = b"A" * (videodl._PAGE_MAX + 1_000_000)
        resp = _RecordingResp(payload)
        with mock.patch.object(videodl, "safe_web_opener", lambda u: _FixedOpener(resp)), \
             mock.patch.object(videodl, "is_safe_url", lambda u: True):
            _, text = videodl._get("http://8.8.8.8/page")
        self.assertEqual(resp.read_args, [videodl._PAGE_MAX])  # 有界读：amt 恰为 _PAGE_MAX，不是 None/无界
        self.assertEqual(len(text), videodl._PAGE_MAX)         # 超大响应被截在上限、绝不整吞

    def test_get_bounds_gzip_decompression(self):
        # gzip 炸弹：40MB 全 0 压成几十 KB（压缩流本身没超读上限）→ 解压必须被钉在上限内，绝不膨胀到 40MB。
        blob = _gz(b"\x00" * (40 * (1 << 20)))
        self.assertLess(len(blob), videodl._PAGE_MAX)  # 炸弹特征：压缩流很小（不会被读上限拦住）
        resp = _RecordingResp(blob, encoding="gzip")
        with mock.patch.object(videodl, "safe_web_opener", lambda u: _FixedOpener(resp)), \
             mock.patch.object(videodl, "is_safe_url", lambda u: True):
            _, text = videodl._get("http://8.8.8.8/bomb")
        self.assertLessEqual(len(text), videodl._PAGE_MAX)  # 解压后被钉在上限内
        self.assertGreater(len(text), 0)                    # 但确实解出了内容（不是空）

    def test_gunzip_bounded_helper(self):
        # 大输入 → 截到 limit；小的合法页 → 完整解出、绝不误截一个字节。
        out = videodl._gunzip_bounded(_gz(b"\x00" * (5 * (1 << 20))), 1 << 20)
        self.assertEqual(len(out), 1 << 20)
        legit = "正常分享页内容".encode("utf-8") * 2000
        self.assertEqual(videodl._gunzip_bounded(_gz(legit), 1 << 20), legit)


# ── videotranscribe 下载短视频：总字节数封顶 ──────────────────────────────────────
class TestVideoTranscribeSizeCap(unittest.TestCase):
    def _common_patches(self, opener_factory, video_max):
        return [
            mock.patch.object(videotranscribe.videodl, "parse_share",
                              return_value={"url": "http://8.8.8.8/v.mp4", "title": "t", "author": "a"}),
            mock.patch.object(videotranscribe, "asr_up", lambda: True),
            mock.patch.object(videotranscribe, "is_safe_url", lambda u: True),
            mock.patch.object(videotranscribe, "safe_web_opener", opener_factory),
            mock.patch.object(videotranscribe, "_VIDEO_MAX", video_max),
        ]

    def test_download_stops_when_over_cap(self):
        # 上限临时调到 3MB，喂一个"无限吐 1MB"的流 → 超限即停、诚实报"视频过大"，临时目录在 finally 照常清掉。
        class _Endless:
            def read(self, amt=1 << 20):
                return b"\x00" * (1 << 20)

        class _Op:
            def open(self, req, timeout=120):
                return _Endless()

        patches = self._common_patches(lambda u: _Op(), 3 * (1 << 20))
        for p in patches:
            p.start()
        try:
            r = videotranscribe.transcribe_link("文案")
        finally:
            for p in patches:
                p.stop()
        self.assertFalse(r.get("ok"))
        self.assertEqual(r.get("reason"), "download_fail")
        self.assertIn("过大", r.get("error", ""))

    def test_small_download_not_blocked_by_cap(self):
        # 上限 3MB，只吐 2MB 就结束 → 绝不被"视频过大"误拦；放它走到后续环节（ffmpeg 桩成空→落到"音频提取为空"）。
        class _Small:
            def __init__(self):
                self._chunks = [b"\x00" * (1 << 20), b"\x00" * (1 << 20), b""]

            def read(self, amt=1 << 20):
                return self._chunks.pop(0) if self._chunks else b""

        class _Op:
            def open(self, req, timeout=120):
                return _Small()

        patches = self._common_patches(lambda u: _Op(), 3 * (1 << 20)) + [
            mock.patch.object(videotranscribe.subprocess, "run", lambda *a, **k: None),  # ffmpeg 桩：不产 wav
        ]
        for p in patches:
            p.start()
        try:
            r = videotranscribe.transcribe_link("文案")
        finally:
            for p in patches:
                p.stop()
        self.assertNotIn("过大", r.get("error", ""))           # 2MB < 3MB：没被上限拦
        self.assertNotEqual(r.get("reason"), "download_fail")  # 顺利越过下载、落到了 ffmpeg 环节


# ── video.generate_video 取片：有界读 ────────────────────────────────────────────
class _VideoResp:
    """生成视频取片用的响应桩：支持 with 上下文 + 有界 read(amt)。"""

    def __init__(self, nbytes):
        self._n = nbytes

    def read(self, amt=None):
        n = self._n if amt is None else min(self._n, amt)
        return b"\x00" * n

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _VideoOpener:
    def __init__(self, nbytes):
        self._n = nbytes

    def open(self, req, timeout=180):
        return _VideoResp(self._n)


class TestVideoGenSizeCap(unittest.TestCase):
    @staticmethod
    def _fake_req(vurl):
        """桩替 video._req：第一发当建任务（返回 id），其后当轮询（一次即 succeeded，回种 video_url）。"""
        def _f(url, api_key, body=None, method="POST", timeout=60):
            if url.endswith("/tasks"):
                return {"id": "task1"}
            return {"status": "succeeded", "content": {"video_url": vurl}}
        return _f

    def test_caps_oversize_download(self):
        # 上限临时调到 3MB，接口回种一条"10MB"的片 → 有界读判超限、诚实报"过大"，绝不把整条吞进内存。
        with mock.patch.object(video, "_req", self._fake_req("http://8.8.8.8/out.mp4")), \
             mock.patch.object(video.time, "sleep", lambda *a: None), \
             mock.patch.object(video, "_VIDEO_MAX", 3 * (1 << 20)), \
             mock.patch.object(lingke, "safe_web_opener", lambda u: _VideoOpener(10 * (1 << 20))):  # 下载已收口 lingke._download
            with self.assertRaises(RuntimeError) as cm:
                video.generate_video("https://ark.example.com/api/v3", "k", "m", "猫")
        self.assertIn("过大", str(cm.exception))

    def test_allows_normal_download(self):
        # 正向：1MB < 3MB 上限 → 顺利取回、base64 回传（证明没把正常出片误拦）。
        with mock.patch.object(video, "_req", self._fake_req("http://8.8.8.8/out.mp4")), \
             mock.patch.object(video.time, "sleep", lambda *a: None), \
             mock.patch.object(video, "_VIDEO_MAX", 3 * (1 << 20)), \
             mock.patch.object(lingke, "safe_web_opener", lambda u: _VideoOpener(1 << 20)):  # 下载已收口 lingke._download
            out = video.generate_video("https://ark.example.com/api/v3", "k", "m", "猫")
        self.assertEqual(out.get("mime"), "video/mp4")
        self.assertTrue(out.get("b64"))


if __name__ == "__main__":
    unittest.main()
