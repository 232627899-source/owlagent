# -*- coding: utf-8 -*-
"""门禁：对话出图（tool_make_image）必须像视频/音乐/语音那样播报进度，别让用户对着空白干等。

来龙去脉（用户 2026-07-04「继续优化」自主排查）：媒体四件套里，视频(tool_make_video)、音乐(tool_make_music)、
语音合成都用 _task_status 播报进度，唯独**生图 tool_make_image 一条状态都不发**——而生图常要十几秒到一分钟
（尤其灵刻异步生图），整段黑屏干等。本门禁盯死：
  ① 任何生图路径，一开始就发一条"正在生成图片"总览（消灭黑屏）；
  ② 灵刻异步生图能回报百分比时，image.generate_image 必须把 on_progress 透传到灵刻适配器、逐档刷"图片生成中… N%"；
这是"改前必红"的真护栏：谁把 on_progress 接线拆了 / 把开场状态删了，这里当场红灯。
"""
import unittest

from owlagent_engine import tools
from owlagent_engine import image as image_mod


class _Base(unittest.TestCase):
    def setUp(self):
        self._progress = []
        tools.set_task_progress(lambda t: self._progress.append(t))
        self._orig_std = image_mod.generate_image

    def tearDown(self):
        image_mod.generate_image = self._orig_std
        tools.set_image_gen(None)
        tools.set_task_progress(None)


class TestMakeImageProgress(_Base):
    def test_lingke_path_streams_percentage(self):
        # 灵刻异步生图：适配器会回调 on_progress(pct)。让替身在返回图前回报 40/80，验证百分比逐档刷出来。
        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, user_params=None, on_progress=None):
            if callable(on_progress):
                on_progress(40)
                on_progress(80)
            return [{"b64": "QUJD", "mime": "image/png"}]

        image_mod.generate_image = fake_std
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://lk.example/v1",
                             "apiKey": "K", "model": "gpt-image-2"})
        out = tools.tool_make_image({"prompt": "画一只猫"})
        self.assertTrue(out.get("side", {}).get("images"), "应真出图")
        self.assertTrue(any("正在生成图片" in t for t in self._progress),
                        f"生图一开始必发『正在生成图片』总览，别让人黑屏干等：{self._progress!r}")
        pcts = [t for t in self._progress if "图片生成中" in t]
        self.assertTrue(any("40%" in t for t in pcts) and any("80%" in t for t in pcts),
                        f"灵刻异步生图的百分比进度必须透传刷出来：{self._progress!r}")

    def test_any_path_is_never_silent(self):
        # 核心护栏：不管走哪条路，生图过程绝不能一条进度都不发（黑屏干等就是这条要挡的病）。
        def fake_std(base_url, api_key, model, prompt, size="", timeout=180, user_params=None, on_progress=None):
            return [{"b64": "QUJD", "mime": "image/png"}]

        image_mod.generate_image = fake_std
        tools.set_image_gen({"type": "openai-compatible", "baseURL": "https://ark.example/v1",
                             "apiKey": "K", "model": "doubao-seedream-5.0-lite"})
        tools.tool_make_image({"prompt": "画一只猫"})
        self.assertTrue(self._progress, "生图全程绝不能静默无进度（这正是本次要修的黑屏干等）")
