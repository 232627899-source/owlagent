"""离线校验灵刻 2026-12 文档中的实际请求格式，不触发付费生成。"""
from unittest import TestCase, mock

from owlagent_engine import image, lingke, video
from owlagent_engine.lingke_current import CURRENT_CATALOG

BASE = "https://api.lk888.ai/v1"
URL = "https://cdn.example/output.mp4"


class TestCurrentCatalog(TestCase):
    def setUp(self):
        self.post = self.enterContext(mock.patch.object(lingke, "_post", return_value={
            "code": 200, "data": {"task_id": 123}}))
        self.get = self.enterContext(mock.patch.object(lingke, "_get", return_value={
            "state": "success", "is_final": True, "result_url": URL}))
        self.enterContext(mock.patch.object(lingke.time, "sleep"))
        self.enterContext(mock.patch.object(video.time, "sleep"))
        self.enterContext(mock.patch.object(lingke, "_download_with_retry", return_value=b"sample"))

    def body(self):
        self.assertEqual(self.post.call_args.args[0], BASE + "/media/generate")
        return self.post.call_args.args[2]

    def test_catalog(self):
        self.assertEqual(len(CURRENT_CATALOG), 128)
        for model, entry in CURRENT_CATALOG.items():
            with self.subTest(model=model):
                schema = lingke._fetch_schema(BASE, "", model)
                self.assertEqual(schema, lingke.fetch_media_schema(BASE, "", model)["params"])
                self.assertTrue(schema)
                self.assertEqual(len({p["name"] for p in schema}), len(schema))
                self.assertNotIn("notify_url", [p["name"] for p in schema])
                for p in schema:
                    self.assertTrue(p["label"])
                    if p["type"] == "enum":
                        self.assertTrue(p["options"])
                        for v in p["options"]:
                            self.assertEqual(v["value"], lingke._coerce_user_value(p, v["value"]))

    def test_gem_uses_preset_catalog_but_synthesizes_on_38(self):
        self.get.return_value = {"data": {"voices": [{"voice_id": "Zephyr", "name": "清新女声"}]}}
        voices = lingke.list_speech_voices(BASE, "", "gem-3.8-tts")
        self.assertEqual(self.get.call_args.args[0], BASE + "/skills/voices?model=gem-2.5-tts")
        self.assertEqual(voices[0]["id"], "Zephyr")
        self.get.side_effect = [
            {"state": "success", "result_url": "temporary", "progress": "45%"},
            {"is_final": False, "state": "success", "result_url": "temporary", "progress": "45%"},
            {"is_final": True, "state": "success", "result_url": URL, "progress": "100%"},
        ]
        progress = []
        result = lingke.generate_speech(BASE, "", "gem-3.8-tts", "你好", voice_id="Zephyr",
                                       user_params={"style": "cheerful, slightly fast", "bad": 1},
                                       on_progress=progress.append)
        self.assertEqual(self.body(), {"model": "gem-3.8-tts", "prompt": "你好",
                                       "params": {"style": "cheerful, slightly fast", "voice_id": "Zephyr"}})
        self.assertEqual(progress, [45, 100])
        self.assertEqual(result["mime"], "audio/wav")
        self.assertEqual(self.get.call_args.args[0], BASE + "/media/status?task_id=123")

    def test_failed_task_with_stale_url(self):
        self.get.return_value = {"is_final": True, "state": "failed", "result_url": URL,
                                 "status": "已完成", "error": "无可用渠道分组"}
        with self.assertRaisesRegex(RuntimeError, "无可用渠道分组"):
            lingke.generate_speech(BASE, "", "gem-3.8-tts", "测试")
        self.post.assert_called_once()

    def test_banana_edit(self):
        image.edit_image(BASE, "", "banana-3-token", "改图", "AAAA", size="1024x1792", background="transparent",
                         user_params={"imageSize": "8K", "thinkingLevel": "high", "web_search": False})
        self.assertEqual(self.body()["params"], {"images": ["data:image/png;base64,AAAA"], "aspectRatio": "9:16",
                         "imageSize": "8K", "background": "TRANSPARENT", "thinkingLevel": "high", "web_search": False})
        with self.assertRaisesRegex(RuntimeError, "14"):
            lingke.generate_image(BASE, "", "banana-3-token", "图", reference_images=["x"] * 15)
        self.post.assert_called_once()

    def test_tt_gif_and_custom_size(self):
        params = {"size": "1024x1024", "output_format": "gif", "frame_count": 6,
                  "frame_duration_ms": 300, "aspect_ratio": "16:9", "output_compression": 80}
        lingke.generate_image(BASE, "", "tt-image-2.6-guan", "图", user_params=params)
        self.assertEqual(self.body()["params"], {"output_format": "gif", "frame_count": "6", "frame_duration_ms": "300"})
        params["output_format"] = "webp"
        lingke.generate_image(BASE, "", "tt-image-2.6-guan", "图", user_params=params)
        self.assertEqual(self.body()["params"], {"size": "1024x1024", "output_format": "webp", "output_compression": "80"})
        with self.assertRaisesRegex(RuntimeError, "16"):
            lingke.generate_image(BASE, "", "tt-image-2.6-guan", "图", user_params={"size": "47x57"})

    def test_suno_autowrite_and_instrumental(self):
        lingke.generate_music(BASE, "", "suno-v6", "流行", user_params={"mv": "v6-wild", "vocal_gender": "f"})
        self.assertEqual(self.body()["params"], {"mv": "v6-wild", "vocal_gender": "f", "make_instrumental": "song"})
        lingke.generate_music(BASE, "", "suno-v6", "", lyrics="春天")
        self.assertEqual(self.body()["prompt"], "")
        self.assertEqual(self.body()["params"]["lyrics"], "春天")
        lingke.generate_music(BASE, "", "suno-v6", "钢琴", instrumental=True, user_params={"lyrics": "旧歌词"})
        self.assertNotIn("lyrics", self.body()["params"])
        self.assertEqual(self.body()["params"]["make_instrumental"], "instrumental")

    def test_omni_references_and_long_video(self):
        img = {"mime": "image/png", "b64": "AAAA"}
        video.generate_video(BASE, "", "omni-flash-1.2", "视频", reference_images=[img], seconds=15,
                             ratio="9:16", user_params={"resolution": "1080p"})
        self.assertEqual(self.body()["params"], {"images": ["data:image/png;base64,AAAA"], "duration": "15",
                                                 "aspect_ratio": "9:16", "resolution": "1080p"})
        self.assertEqual(video.input_issues(BASE, "omni-flash-1.2", n_images=1), ([], []))
        with self.assertRaisesRegex(RuntimeError, "最多接受 3"):
            video.generate_video(BASE, "", "omni-flash-1.2", "视频", reference_images=[img] * 4)
        self.assertEqual(lingke.video_duration_note("wan3.0", 30), "")
        video.generate_video(BASE, "", "wan3.0", "视频", seconds=30)
        self.assertEqual(self.body()["params"]["duration"], "30")

    def test_flash_native_route(self):
        with mock.patch.object(video, "_req", side_effect=[
                {"id": "task"}, {"status": "succeeded", "content": {"video_url": URL}}]) as req:
            video.generate_video(BASE, "", "seedance-2.5-flash", "影片", user_params={"duration": "28"})
        url, _, body = req.call_args_list[0].args
        self.assertEqual(url, "https://api.lk888.ai/api/v3/contents/generations/tasks")
        self.assertEqual(body["model"], "doubao-seedance-2-5-flash-261115")
        self.assertEqual(body["duration"], 28)
        self.post.assert_not_called()
