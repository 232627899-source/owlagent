import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools, videoformat


class TestSendFileVideo(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="owl-send-file-video-")
        self.root = Path(self.tmp.name)
        self.env = {key: os.environ.get(key) for key in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        os.environ["OWLAGENT_APP_DATA"] = str(self.root / "appdata")
        tools.set_video_format(None)
        self.addCleanup(self._restore)

    def _restore(self):
        tools.set_video_format(None)
        for key, value in self.env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tmp.cleanup()

    def test_large_file_uses_workspace_path_not_base64(self):
        source = self.root / "成片.mp4"
        with source.open("wb") as handle:
            handle.truncate(tools._CMD_CARD_MAX_BYTES + 1)
        with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("大文件不能读进内存")):
            result = tools.tool_send_file({"path": source.name})
        self.assertIsInstance(result, dict)
        card = result["side"]["file"]
        self.assertEqual(card["source_path"], str(source.resolve()))
        self.assertNotIn("b64", card)
        self.assertEqual(card["ext"], "mp4")
        self.assertEqual(card["name"], "成片")

    def test_small_file_keeps_legacy_delivery(self):
        source = self.root / "结果.txt"
        source.write_text("完整内容", encoding="utf-8")
        result = tools.tool_send_file({"path": source.name})
        card = result["side"]["file"]
        self.assertIn("b64", card)
        self.assertNotIn("source_path", card)

    def test_scripted_video_uses_enabled_format(self):
        source = self.root / "剪辑.mp4"
        source.write_bytes(b"source-video")
        profile = {
            "enabled": True, "width": 1080, "height": 1920, "container": "mov",
            "fps": 30, "logoB64": "TE9HTw==",
        }
        tools.set_video_format(profile)
        seen = []

        def render(src, out, received, logo, apply_dimensions=False):
            seen.append((src, received, logo, apply_dimensions))
            Path(out).write_bytes(b"formatted-video")

        with mock.patch.object(videoformat, "apply_video_format", side_effect=render):
            result = tools.tool_send_file({"path": source.name})
        self.assertIsInstance(result, dict)
        self.assertEqual(source.read_bytes(), b"source-video")
        self.assertEqual(seen[0][1], profile)
        self.assertEqual(seen[0][2], "TE9HTw==")
        self.assertTrue(seen[0][3])
        card = result["side"]["file"]
        self.assertEqual(card["ext"], "mov")
        self.assertEqual(card["name"], "剪辑")
        self.assertTrue(str(self.root) in card["src_path"])
        self.assertNotEqual(card["src_path"], str(source))

    def test_format_failure_does_not_claim_delivery(self):
        source = self.root / "剪辑.mp4"
        source.write_bytes(b"source-video")
        tools.set_video_format({"enabled": True})
        with mock.patch.object(videoformat, "apply_video_format", side_effect=videoformat.VideoFormatError("无法导出")):
            result = tools.tool_send_file({"path": source.name})
        self.assertIsInstance(result, str)
        self.assertIn("未把未处理的原片冒充成品", result)
        self.assertEqual(source.read_bytes(), b"source-video")


if __name__ == "__main__":
    unittest.main()
