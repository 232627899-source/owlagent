# -*- coding: utf-8 -*-
"""rpa/recommend.py 视觉定位推荐（离线确定性）：
· 正常：模型回带围栏/废话的 JSON 都解析得出；
· 诚实边界：看不清（空 nearby_text/0 置信）、非 JSON 废话、没图、没模型、模型抛错 → 一律 None，绝不编造定位器。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import recommend  # noqa: E402


class TestParseRecommendation(unittest.TestCase):
    def test_plain_json(self):
        r = recommend.parse_recommendation('{"nearby_text": "保存", "role": "button", "confidence": 0.9, "note": "右下角按钮"}')
        self.assertEqual(r["nearby_text"], "保存")
        self.assertEqual(r["role"], "button")
        self.assertAlmostEqual(r["confidence"], 0.9)

    def test_fenced_and_noisy(self):
        r = recommend.parse_recommendation('好的，识别结果如下：\n```json\n{"nearby_text": "下一页", "role": "link", "confidence": 0.7}\n```\n以上。')
        self.assertEqual(r["nearby_text"], "下一页")

    def test_garbage_returns_none(self):
        self.assertIsNone(recommend.parse_recommendation("我看不清这张图"))
        self.assertIsNone(recommend.parse_recommendation(""))
        self.assertIsNone(recommend.parse_recommendation(None))

    def test_model_says_cant_see_returns_none(self):
        r = recommend.parse_recommendation('{"nearby_text": "", "role": "other", "confidence": 0, "note": "截图太模糊"}')
        self.assertIsNone(r, "模型自认看不清 → 绝不编一个定位器")

    def test_confidence_clamped(self):
        r = recommend.parse_recommendation('{"nearby_text": "确定", "confidence": 9}')
        self.assertEqual(r["confidence"], 1.0)


class TestRecommendLocator(unittest.TestCase):
    def _ev(self):
        return {"type": "click", "target": "保存按钮", "value": "", "process": "微信", "window": "聊天"}

    def test_happy_path(self):
        seen = {}

        def fake_vision(system, user, imgs):
            seen["imgs"] = imgs
            seen["user"] = user
            return '{"nearby_text": "保存", "role": "button", "confidence": 0.85}'

        r = recommend.recommend_locator(self._ev(), fake_vision, "data:image/png;base64,xx")
        self.assertEqual(r["nearby_text"], "保存")
        self.assertEqual(seen["imgs"], ["data:image/png;base64,xx"])
        self.assertIn("点击", seen["user"])
        self.assertIn("保存按钮", seen["user"], "已知目标线索要喂给模型")

    def test_no_shot_returns_none(self):
        self.assertIsNone(recommend.recommend_locator(self._ev(), lambda s, u, i: "{}", ""))

    def test_no_vision_fn_returns_none(self):
        self.assertIsNone(recommend.recommend_locator(self._ev(), None, "data:image/png;base64,xx"))

    def test_vision_raises_returns_none(self):
        def boom(s, u, i):
            raise RuntimeError("模型超时")
        self.assertIsNone(recommend.recommend_locator(self._ev(), boom, "data:image/png;base64,xx"))


if __name__ == "__main__":
    unittest.main()
