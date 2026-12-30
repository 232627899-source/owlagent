# -*- coding: utf-8 -*-
"""P0-SEC-04：媒体属主贯穿真实 DOCX/PPT 生成与逐请求缓存复核。"""
import base64
import io
import json
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import cli_doc, docimages as D  # noqa: E402


def _png(tag: bytes = b"OWL") -> bytes:
    def chunk(kind, data):
        raw = kind + data
        return struct.pack(">I", len(data)) + raw + struct.pack(">I", zlib.crc32(raw) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0)
    row = b"\x00" + tag[:3].ljust(3, b"X") * 2
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(row * 2)) + chunk(b"IEND", b"")


class TestMediaOwnerP0(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="owl-media-owner-p0-")
        self.files = os.path.join(self.tmp, "files")
        self.old_env = {k: os.environ.get(k) for k in ("OWLAGENT_FILES_ROOT", "OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA", "OWLAGENT_DATA_ROOTS")}
        os.environ["OWLAGENT_FILES_ROOT"] = self.files
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        os.environ.pop("OWLAGENT_DATA_ROOTS", None)
        self.other = self._write("u-b/images/secret.png", _png(b"BAD"))
        self.own = self._write("u-a/images/own.png", _png(b"OWN"))
        self.alias = self._write("r_a/images/alias.png", _png(b"ALS"))
        D.reset_ledger()
        D.reset_generated()
        D.reset_media_access()

    def tearDown(self):
        D.reset_ledger()
        D.reset_generated()
        D.reset_media_access()
        for key, value in self.old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write(self, rel, data):
        full = os.path.join(self.files, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as f:
            f.write(data)
        return full

    @staticmethod
    def _access(*segments, enforce=True):
        return {"enforce": enforce, "allowedSegments": list(segments)}

    def _docgen(self, markdown, access, fmt="docx"):
        req = {"format": fmt, "title": "隔离安全测试", "markdown": markdown, "mediaAccess": access}
        stdout = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps(req))), \
                mock.patch.object(sys, "stdout", stdout):
            cli_doc.cmd_docgen(None)
        events = [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]
        return events

    @staticmethod
    def _file(events):
        return next((ev for ev in events if ev.get("type") == "file" and ev.get("b64")), None)

    @staticmethod
    def _zip(events):
        ev = TestMediaOwnerP0._file(events)
        if not ev:
            return None
        return zipfile.ZipFile(io.BytesIO(base64.b64decode(ev["b64"])))

    def _assert_no_file(self, events):
        ev = self._file(events)
        if ev:
            blob = base64.b64decode(ev["b64"])
            with zipfile.ZipFile(io.BytesIO(blob)) as z:
                leaked = any(z.read(name) == _png(b"BAD") for name in z.namelist() if name.startswith("word/media/"))
            self.fail("越权出稿仍返回文件；他人图片字节已嵌入=%s" % leaked)
        self.assertTrue(any(ev.get("type") == "error" and "无权" in ev.get("error", "") for ev in events), events)

    def test_cross_tenant_docx_export_returns_no_file_or_image_bytes(self):
        before = Path(self.other).read_bytes()
        events = self._docgen("正文\n\n![他人秘密](/api/media/u-b/images/secret.png)", self._access("u-a"))
        self._assert_no_file(events)
        self.assertEqual(Path(self.other).read_bytes(), before, "拒绝导出不能改动源图片")

    def test_cache_is_rechecked_before_next_request_identity(self):
        first = self._docgen("![本人](/api/media/u-b/images/secret.png)", self._access("u-b"))
        self.assertIsNotNone(self._file(first), "先建立合法缓存")
        os.unlink(self.other)
        second = self._docgen("![同一缓存](/api/media/u-b/images/secret.png)", self._access("u-a"))
        self._assert_no_file(second)

    def test_own_default_and_alias_segments_still_generate_real_docx(self):
        for url in ("/api/media/u-a/images/own.png", "/api/media/r_a/images/alias.png"):
            with self.subTest(url=url):
                events = self._docgen("![本人](%s)" % url, self._access("u-a", "r_a"))
                z = self._zip(events)
                self.assertIsNotNone(z)
                with z:
                    media = [name for name in z.namelist() if name.startswith("word/media/")]
                    self.assertTrue(media, "本人图片必须真嵌进 DOCX")
                    expected = self.own if "u-a" in url else self.alias
                    self.assertIn(Path(expected).read_bytes(), [z.read(name) for name in media])

    def test_admin_unrestricted_positive(self):
        events = self._docgen("![管理员合法读取](/api/media/u-b/images/secret.png)", self._access(enforce=False))
        z = self._zip(events)
        self.assertIsNotNone(z)
        with z:
            self.assertIn(Path(self.other).read_bytes(), [z.read(name) for name in z.namelist() if name.startswith("word/media/")])

    def test_own_missing_source_is_not_confused_with_owner_denial(self):
        events = self._docgen("![本人缺图](/api/media/u-a/images/missing.png)", self._access("u-a"))
        z = self._zip(events)
        self.assertIsNotNone(z, "本人图片只是不存在时保留原文字回退能力")
        with z:
            self.assertIn("本人缺图", z.read("word/document.xml").decode("utf-8"))

    def test_public_web_and_local_images_are_not_blanket_blocked(self):
        self._docgen("# 只设置本轮上下文", self._access("u-a"))
        data, ext = D.resolve_image(self.own)
        self.assertEqual(ext, "png")
        self.assertEqual(data, Path(self.own).read_bytes())

        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, _limit):
                return _png(b"WEB")

        class Opener:
            def open(self, _req, timeout=None):
                return Response()

        from owlagent_engine import net
        with mock.patch.object(net, "is_safe_url", return_value=True), \
                mock.patch.object(net, "safe_web_opener", return_value=Opener()):
            web, ext = D.resolve_image("https://example.com/public.png")
        self.assertEqual(ext, "png")
        self.assertEqual(web, _png(b"WEB"))

    def test_cross_tenant_ppt_generation_returns_no_ppt(self):
        self._docgen("# 设置本轮媒体授权", self._access("u-a"))
        from owlagent_engine import brandstyle, docformat, doctools, pptformat
        brandstyle.set_brand_style(None)
        docformat.set_doc_format(None)
        pptformat.set_ppt_format(None)
        before = Path(self.other).read_bytes()
        result = doctools.tool_make_document({
            "format": "pptx", "title": "越权 PPT", "content": "![他人秘密](/api/media/u-b/images/secret.png)",
            "with_images": False,
        })
        if isinstance(result, dict):
            self.fail("越权 PPT 仍返回了文件事件：%s" % list(result.get("side") or {}))
        self.assertIn("无权", str(result))
        self.assertEqual(Path(self.other).read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
