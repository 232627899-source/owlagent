# -*- coding: utf-8 -*-
"""录屏快操作：宽或高是奇数的录像也必须做得成。

录某一个窗口时，得到奇数宽高很常见；H.264 不收奇数尺寸，以前转 MP4、裁片头、压缩、变速、淡化、加进度条、定格、
来回播放、锐化全部失败，用户只看到「请稍后重试」、重试永远失败。这里用真 ffmpeg 造一段 641×361 的录像逐个真跑。
"""
import os
import subprocess
import tempfile
import unittest

from owlagent_engine import screencut


@unittest.skipUnless(screencut.ffmpeg_usable(screencut._ffmpeg_bin()), "本机没有可用的 ffmpeg，跳过真机转码")
class TestOddSizedRecording(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.src = os.path.join(cls._tmp.name, "odd.webm")
        subprocess.run([screencut._ffmpeg_bin(), "-y", "-loglevel", "error", "-f", "lavfi", "-i",
                        "testsrc=size=641x361:rate=10:duration=2", "-pix_fmt", "yuv444p", "-c:v", "libvpx-vp9",
                        "-deadline", "realtime", "-cpu-used", "8", cls.src], check=True, timeout=60)

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def _check(self, name, fn, size=(640, 360)):
        out = os.path.join(self._tmp.name, name + ".mp4")
        r = fn(self.src, out)
        self.assertTrue(r.get("ok"), "%s 失败：%s" % (name, r.get("message")))
        self.assertGreater(os.path.getsize(out), 0)
        w, h = screencut._probe_dims(screencut._ffmpeg_bin(), out)
        self.assertEqual((w, h), size, "%s：只裁掉多出来的那一个像素，不缩放" % name)

    def test_source_really_is_odd(self):
        self.assertEqual(screencut._probe_dims(screencut._ffmpeg_bin(), self.src), (641, 361))

    def test_every_whole_clip_operation_works(self):
        for name, fn in (
            ("transcode", screencut.transcode_to_mp4),
            ("trim", lambda s, o: screencut.trim_head_tail(s, o, head_s=0.5)),
            ("speed", lambda s, o: screencut.change_speed(s, o, speed=2.0)),
            ("compress", screencut.compress_for_share),
            ("fade", screencut.fade_edges),
            ("progress", screencut.make_progress_video),
            ("freeze", screencut.make_freeze_video),
            ("boomerang", screencut.make_boomerang_video),
            ("sharpen", screencut.make_sharpen_video),
        ):
            with self.subTest(name):
                self._check(name, fn)


if __name__ == "__main__":
    unittest.main()
