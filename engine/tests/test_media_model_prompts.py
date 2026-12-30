"""当前模型的工具参数、试运行和用户切换必须一致。"""
import unittest
from unittest.mock import patch

from owlagent_engine import lingke, mediatools, tools
from owlagent_engine.lingke_current import VIDEO_MODELS


def cfg(model, **extra):
    return dict(baseURL="https://api.lk888.ai/v1", model=model, **extra)


class MediaModelPrompts(unittest.TestCase):
    def test_omni_limits_match_both_apis_and_do_not_mutate_defaults(self):
        with patch.object(tools, "_VIDEO_GEN", cfg("omni-flash-1.2")):
            flat = next(f for f in tools.tool_specs_responses() if f["name"] == "make_video")
            nested = next(f["function"] for f in tools.tool_specs_openai() if f["function"]["name"] == "make_video")
            self.assertEqual(nested["parameters"], flat["parameters"])
            self.assertNotIn("Seedance", flat["description"])
            p = flat["parameters"]["properties"]
            self.assertEqual(p["reference_last_images"]["maximum"], 3)
            self.assertEqual(p["seconds"]["enum"], list(range(4, 16)))
            self.assertEqual(p["ratio"]["enum"], ["16:9", "9:16"])
            self.assertEqual(p["resolution"]["enum"], ["720p", "1080p"])
            self.assertNotIn("reference_video_url", p)
            self.assertNotIn("generate_audio", p)
        self.assertIn("generate_audio", tools.TOOLS["make_video"]["parameters"]["properties"])
        self.assertNotIn("enum", tools.TOOLS["make_video"]["parameters"]["properties"]["seconds"])

    def test_catalog_emits_complete_specs(self):
        for model in VIDEO_MODELS:
            with self.subTest(model=model), patch.object(tools, "_VIDEO_GEN", cfg(model)):
                spec = tools._current_media_spec("make_video", tools.TOOLS["make_video"])
                self.assertIn(model, spec["description"])
                params = spec["parameters"]
                self.assertTrue(set(params["required"]).issubset(params["properties"]))

    def test_suno_dry_run_and_prompt(self):
        with patch.object(tools, "_MUSIC_GEN", cfg("suno-v6")):
            spec = tools._current_media_spec("make_music", tools.TOOLS["make_music"])
            self.assertIn("自动作词", spec["description"])
            self.assertEqual(spec["parameters"]["properties"]["lyrics"]["maxLength"], 5000)
            self.assertIn("歌词由模型现写", mediatools.paid_dry_run("make_music", {"prompt": "摇滚"}))
            self.assertIn("5000", mediatools.paid_dry_run("make_music", {"lyrics": "字"*5001}))
        with patch.object(tools, "_MUSIC_GEN", cfg("suno-v6", userParams={"make_instrumental":"instrumental"})):
            self.assertIn("纯音乐需要曲风", mediatools.paid_dry_run("make_music", {"lyrics":"清唱"}))
            self.assertIn("纯音乐", mediatools.paid_dry_run("make_music", {"prompt":"钢琴曲"}))
        with patch.object(tools, "_MUSIC_GEN", dict(model="music-1.5", baseURL="https://api.minimaxi.com/v1")):
            self.assertIn("纯音乐", mediatools.paid_dry_run("make_music", {"prompt":"钢琴曲"}))
            self.assertNotIn("自动作词", tools._current_media_spec("make_music", tools.TOOLS["make_music"])["description"])

    def test_suno_never_submits_invalid_or_overlong_request(self):
        with patch.object(lingke, "_create_task") as create:
            for style, words, pure in [("", "歌词", True), ("", "", False), ("a"*1001, "", False), ("", "b"*5001, False)]:
                with self.assertRaises(RuntimeError):
                    lingke.generate_music("https://api.lk888.ai/v1", "", "suno-v6", style, words, pure)
            create.assert_not_called()
