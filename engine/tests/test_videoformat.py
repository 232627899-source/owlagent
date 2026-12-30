import base64
import io
import json
import os
import subprocess
import tempfile
import unittest

from owlagent_engine import screencut, videoformat, videoqa


class TestVideoFormat(unittest.TestCase):
    def setUp(self):
        self.ff = screencut._ffmpeg_bin()
        if not screencut.ffmpeg_usable(self.ff):
            self.skipTest("ffmpeg 不可用")
        self.tmp = tempfile.TemporaryDirectory(prefix="owl-video-format-test-")
        self.addCleanup(self.tmp.cleanup)
        self.src = os.path.join(self.tmp.name, "source.mp4")
        subprocess.run([
            self.ff, "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
            "-i", "color=c=blue:s=64x48:d=0.25:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", self.src,
        ], check=True, capture_output=True, timeout=30)
        from PIL import Image
        buf = io.BytesIO()
        Image.new("RGB", (12, 12), (255, 0, 0)).save(buf, "PNG")
        self.logo_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    def test_export_applies_dimensions_fps_quality_and_logo(self):
        out = os.path.join(self.tmp.name, "formatted.mov")
        profile = {
            "enabled": True, "width": 96, "height": 72, "fps": 24, "container": "mov", "quality": "draft",
            "logoEnabled": True, "logoPosition": "top_left", "logoWidthPercent": 50,
            "logoOpacity": 1, "logoMargin": 0,
        }
        result = videoformat.apply_video_format(self.src, out, profile, self.logo_b64, apply_dimensions=True)
        self.assertEqual(result["width"], 96)
        self.assertEqual(result["height"], 72)
        probe = json.loads(subprocess.check_output([
            videoqa._ffprobe_bin(self.ff), "-v", "error", "-show_streams", "-show_format", "-of", "json", out,
        ], text=True))
        stream = next(s for s in probe["streams"] if s.get("codec_type") == "video")
        self.assertEqual((stream["width"], stream["height"]), (96, 72))
        self.assertEqual(stream["r_frame_rate"], "24/1")
        self.assertEqual(stream["codec_name"], "h264")
        self.assertIn("mov", probe["format"]["format_name"])

        thumb = os.path.join(self.tmp.name, "thumb.png")
        subprocess.run([self.ff, "-y", "-hide_banner", "-loglevel", "error", "-i", out, "-frames:v", "1", thumb], check=True, capture_output=True, timeout=30)
        from PIL import Image
        with Image.open(thumb) as frame:
            pixels = frame.convert("RGB").get_flattened_data()
        red = sum(1 for r, g, b in pixels if r > 200 and g < 60 and b < 60)
        self.assertGreater(red, 100, "默认 LOGO 必须真正烧进输出画面")

    def test_b64_output_container_and_explicit_dimensions(self):
        profile = {
            "enabled": True, "width": 80, "height": 60, "fps": 30, "container": "mov", "quality": "draft",
            "logoEnabled": False,
        }
        with open(self.src, "rb") as source_file:
            raw = source_file.read()
        out = videoformat.format_video_b64({"b64": base64.b64encode(raw).decode("ascii"), "mime": "video/mp4"}, profile, apply_dimensions=True)
        self.assertEqual(out["mime"], "video/quicktime")
        decoded = base64.b64decode(out["b64"])
        self.assertGreater(len(decoded), 0)
        self.assertNotEqual(decoded, raw)

    def test_existing_same_logo_is_not_overlaid_twice(self):
        logo_path = os.path.join(self.tmp.name, "brand.png")
        with open(logo_path, "wb") as handle:
            handle.write(base64.b64decode(self.logo_b64))
        branded = os.path.join(self.tmp.name, "branded.mp4")
        subprocess.run([
            self.ff, "-y", "-hide_banner", "-loglevel", "error", "-i", self.src, "-i", logo_path,
            "-filter_complex", "[1:v]scale=32:-1[logo];[0:v][logo]overlay=W-w-4:4",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", branded,
        ], check=True, capture_output=True, timeout=30)
        profile = {
            "enabled": True, "width": 64, "height": 48, "fps": 24, "container": "mp4", "quality": "draft",
            "logoEnabled": True, "logoPosition": "top_right", "logoWidthPercent": 50, "logoMargin": 4,
        }
        self.assertTrue(videoformat._logo_already_present(self.ff, branded, logo_path, profile))
        self.assertFalse(videoformat._logo_already_present(self.ff, self.src, logo_path, profile))
        result = videoformat.apply_video_format(branded, os.path.join(self.tmp.name, "dedup.mp4"), profile, self.logo_b64, True)
        self.assertEqual(result["logoStatus"], "already_present")


    def test_compliant_video_is_remuxed_without_changing_frames(self):
        logo_path = os.path.join(self.tmp.name, "brand.png")
        with open(logo_path, "wb") as handle:
            handle.write(base64.b64decode(self.logo_b64))
        branded = os.path.join(self.tmp.name, "branded.mp4")
        subprocess.run([
            self.ff, "-y", "-hide_banner", "-loglevel", "error", "-i", self.src, "-i", logo_path,
            "-filter_complex", "[1:v]scale=32:-1[logo];[0:v][logo]overlay=W-w-4:4",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", branded,
        ], check=True, capture_output=True, timeout=30)
        profile = {
            "enabled": True, "width": 64, "height": 48, "fps": 10, "quality": "standard",
            "logoEnabled": True, "logoPosition": "top_right", "logoWidthPercent": 50, "logoMargin": 4,
        }
        out = os.path.join(self.tmp.name, "remux.mp4")
        result = videoformat.apply_video_format(branded, out, profile, self.logo_b64, apply_dimensions=True)
        self.assertTrue(result["remux"])
        self.assertEqual(result["logoStatus"], "already_present")
        def decoded_frames(path):
            return subprocess.check_output([
                self.ff, "-hide_banner", "-loglevel", "error", "-i", path, "-map", "0:v:0", "-f", "framemd5", "-",
            ], timeout=30)
        self.assertEqual(decoded_frames(branded), decoded_frames(out))


if __name__ == "__main__":
    unittest.main()
