import unittest

from owlagent_engine import mediatools, tools, video, videoformat


class TestVideoFormatDefaults(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.formats = []
        self._generate = video.generate_video
        self._format = videoformat.format_video_b64

        def fake_generate(_base, _key, _model, _prompt, **kwargs):
            self.calls.append(kwargs)
            return {"b64": "ZmFrZQ==", "mime": "video/mp4"}

        def fake_format(vid, profile, logo_b64, apply_dimensions=False):
            self.formats.append((profile, logo_b64, apply_dimensions))
            return {**vid, "mime": "video/quicktime"}

        video.generate_video = fake_generate
        videoformat.format_video_b64 = fake_format
        tools.set_video_gen({"type": "openai-compatible", "baseURL": "https://example.test/v1", "model": "seedance-test", "apiKey": "k"})

    def tearDown(self):
        video.generate_video = self._generate
        videoformat.format_video_b64 = self._format
        tools.set_video_gen(None)
        tools.set_video_format(None)

    def test_defaults_reach_model_and_postprocess(self):
        profile = {
            "enabled": True, "aspect": "9:16", "width": 1080, "height": 1920,
            "secondsPerImage": 3, "fps": 30, "container": "mov", "quality": "standard",
            "logoEnabled": True, "logoB64": "TE9HTw==",
        }
        tools.set_video_format(profile)
        out = tools.tool_make_video({"prompt": "做一段产品视频"})
        self.assertEqual(self.calls[0]["ratio"], "9:16")
        self.assertEqual(self.calls[0]["seconds"], 3)
        self.assertEqual(self.calls[0]["resolution"], "1080p")
        self.assertEqual(self.formats[0][1], "TE9HTw==")
        self.assertTrue(self.formats[0][2])
        self.assertEqual(out["side"]["video"]["mime"], "video/quicktime")

    def test_explicit_ratio_wins_and_disabled_format_does_nothing(self):
        profile = {"enabled": True, "aspect": "9:16", "width": 1080, "height": 1920, "logoEnabled": False}
        tools.set_video_format(profile)
        tools.tool_make_video({"prompt": "横版视频", "ratio": "16:9", "seconds": 10, "resolution": "720p"})
        self.assertEqual(self.calls[0]["ratio"], "16:9")
        self.assertEqual(self.calls[0]["seconds"], 10)
        self.assertEqual(self.calls[0]["resolution"], "720p")
        self.assertFalse(self.formats[0][2])

        self.formats.clear()
        tools.set_video_format(None)
        out = tools.tool_make_video({"prompt": "普通视频"})
        self.assertEqual(out["side"]["video"]["mime"], "video/mp4")
        self.assertEqual(self.formats, [])


if __name__ == "__main__":
    unittest.main()
