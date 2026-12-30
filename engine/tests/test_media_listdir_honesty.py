# -*- coding: utf-8 -*-
"""试运行和真做说同一句实话 + 列目录能按时间排（2026-09-26 本机自检 F-09 / F-21 / F-24）。钉死：
① 视频秒数这款模型做不了 → 试运行与真调回执都写「会按几秒做（你要的是几秒）」（灵刻吸附到可选档、火山按上下限夹紧），做得了就不多嘴；
② 音色标签的男女以音色编号为准；试运行说清会用哪个音色 / 会换成本家哪个 / 会原样透传；
③ 列目录可按改动时间 / 大小排、只看前几项，按时间排时带改动时间；不带就与原来一样。"""
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import lingke, tools, video  # noqa: E402

LK = "https://api.lk888.ai/v1"
ARK = "https://ark.cn-beijing.volces.com/api/v3"


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


class TestVideoDurationSaidOutLoud(unittest.TestCase):
    def test_lingke_snaps_to_the_models_options_and_says_so(self):
        _, notes = video.input_issues(LK, "sora-2", seconds=30)
        self.assertEqual(notes, ["这款视频模型只支持 4/8/12 秒，会按 12 秒做（你要的是 30 秒）"])
        self.assertEqual(video.input_issues(LK, "sora-2", seconds=8), ([], []), "做得了就不多嘴")

    def test_lingke_model_without_a_catalog_entry_caps_at_15(self):
        _, notes = video.input_issues(LK, "some-new-video-model", seconds=30)
        self.assertEqual(notes, ["这款视频模型最长 15 秒，会按 15 秒做（你要的是 30 秒）"])

    def test_volces_clamps_to_the_model_range_and_says_so(self):
        _, notes = video.input_issues(ARK, "doubao-seedance-2-0-260128", seconds=30)
        self.assertEqual(notes, ["这款视频模型时长在 4~15 秒之间，会按 15 秒做（你要的是 30 秒）"])
        self.assertEqual(video.input_issues(ARK, "doubao-seedance-2-0-260128", seconds=10)[1], [])
        self.assertEqual(video.input_issues(ARK, "doubao-seedance-2-0-260128", seconds=-1)[1], [], "智能时长不算夹紧")

    def test_dry_run_and_the_real_call_say_the_same_thing(self):
        old = tools._VIDEO_GEN
        tools._VIDEO_GEN = {"baseURL": LK, "model": "sora-2", "apiKey": "x"}
        try:
            dry = tools.paid_dry_run("make_video", {"prompt": "海边日落延时", "seconds": 30})
            with mock.patch.object(video, "generate_video", return_value={"b64": "AAAA", "mime": "video/mp4"}):
                real = _text(tools.tool_make_video({"prompt": "海边日落延时", "seconds": 30}))
        finally:
            tools._VIDEO_GEN = old
        self.assertIn("真调时：这款视频模型只支持 4/8/12 秒，会按 12 秒做（你要的是 30 秒）", dry)
        self.assertIn("这款视频模型只支持 4/8/12 秒，会按 12 秒做（你要的是 30 秒）", real)
        self.assertIn("视频已生成", real)


class TestVoiceLabelsAndDryRun(unittest.TestCase):
    def test_gender_follows_the_voice_id(self):
        self.assertEqual(lingke._voice_label({"voice_id": "zh_male_m191_uranus_bigtts", "name": "云舟 2.0", "gender": "女", "description": "成熟稳重"}),
                         "云舟 2.0 · 男 · 成熟稳重")
        self.assertEqual(lingke._voice_label({"voice_id": "zh_female_vv_uranus_bigtts", "name": "薇薇", "gender": "男声"}), "薇薇 · 女")
        self.assertEqual(lingke._voice_label({"voice_id": "zh_female_vv_uranus_bigtts", "name": "薇薇"}), "薇薇 · 女", "没给男女就按编号补上")
        self.assertEqual(lingke._voice_label({"voice_id": "my_clone_voice", "name": "我的声音", "gender": "女"}), "我的声音 · 女", "编号看不出男女就照服务商的")

    def test_dry_run_says_which_voice_will_be_used(self):
        old = tools._SPEECH_GEN
        tools._SPEECH_GEN = {"baseURL": "https://openspeech.bytedance.com", "model": "doubao-seed-tts-2.0", "apiKey": "x"}
        try:
            mine = tools.paid_dry_run("make_speech", {"text": "你好", "voice_id": "zh_male_m191_uranus_bigtts"})
            custom = tools.paid_dry_run("make_speech", {"text": "你好", "voice_id": "my_clone_voice"})
            clone = tools.paid_dry_run("make_speech", {"text": "你好", "voice_id": "S_abc123"})
        finally:
            tools._SPEECH_GEN = old
        self.assertIn("音色：云舟（男）（zh_male_m191_uranus_bigtts）", mine)
        self.assertIn("不在这家列得出的清单里，真调会原样透传", custom)
        self.assertNotIn("不在这家列得出的清单里", clone, "火山自建复刻音色（S_ 开头）不多嘴")


class TestListDirSort(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_listsort_")
        now = time.time()
        for name, age, size in (("甲.txt", 3000, 10), ("乙.txt", 10, 3000), ("丙.txt", 600, 200)):
            p = Path(self.tmp, name)
            p.write_bytes(b"x" * size)
            os.utime(p, (now - age, now - age))
        tools._READ_SERVED.clear()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_newest_first_with_times_and_a_limit(self):
        out = tools.tool_list_dir({"path": self.tmp, "sort": "mtime", "limit": 2})
        self.assertLess(out.index("乙.txt"), out.index("丙.txt"))
        self.assertNotIn("甲.txt", out)
        self.assertIn("共 3 项·按改动时间只列了前 2 项", out)
        self.assertIn(time.strftime("%m-%d", time.localtime(time.time() - 10)), out, "按时间排时带改动时间")

    def test_largest_first(self):
        out = tools.tool_list_dir({"path": self.tmp, "sort": "size"})
        self.assertLess(out.index("乙.txt"), out.index("丙.txt"))
        self.assertLess(out.index("丙.txt"), out.index("甲.txt"))

    def test_default_is_unchanged(self):
        out = tools.tool_list_dir({"path": self.tmp})
        self.assertIn("共 3 项】", out)
        self.assertNotIn("新改的在前", out)


if __name__ == "__main__":
    unittest.main()
