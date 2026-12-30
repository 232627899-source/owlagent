# -*- coding: utf-8 -*-
"""RPA 录制器合同测试：去噪·合并·定位器·质量分数·事件→DSL 全链。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import recorder  # noqa: E402


def _ev(event_type, target="btn1", value="", **kw):
    return recorder.make_event(event_type, target=target, value=value, **kw)


class TestDenoise(unittest.TestCase):
    def test_filters_mousemove_and_hover(self):
        events = [
            _ev("mousemove"), _ev("hover"), _ev("focus"),
            _ev("click", target="btn1"),
            _ev("blur"), _ev("mousemove"),
        ]
        cleaned = recorder.denoise_events(events)
        self.assertEqual(len(cleaned), 1)  # 只剩 click
        self.assertEqual(cleaned[0]["type"], "click")

    def test_double_click_merged(self):
        events = [
            _ev("click", target="btn1", timestamp=1000),
            _ev("click", target="btn1", timestamp=1200),  # 200ms 内→双击
        ]
        cleaned = recorder.denoise_events(events)
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["type"], "dblclick")

    def test_slow_clicks_not_merged(self):
        events = [
            _ev("click", target="btn1", timestamp=1000),
            _ev("click", target="btn1", timestamp=5000),  # 4s 后→两次独立点击
        ]
        cleaned = recorder.denoise_events(events)
        self.assertEqual(len(cleaned), 2)

    def test_consecutive_input_merged(self):
        events = [
            _ev("input", target="search", value="h", timestamp=1000),
            _ev("input", target="search", value="he", timestamp=1050),
            _ev("input", target="search", value="hel", timestamp=1100),
            _ev("input", target="search", value="hello", timestamp=1150),
        ]
        cleaned = recorder.denoise_events(events)
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["value"], "hello")  # 合并为最后一次值

    def test_hotkey_preserved(self):
        events = [_ev("hotkey", target="", value="ctrl+a")]
        cleaned = recorder.denoise_events(events)
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["value"], "ctrl+a")

    def test_different_targets_not_merged(self):
        events = [
            _ev("input", target="field1", value="a", timestamp=1000),
            _ev("input", target="field2", value="b", timestamp=1050),
        ]
        cleaned = recorder.denoise_events(events)
        self.assertEqual(len(cleaned), 2)


class TestLocator(unittest.TestCase):
    def test_stable_id_first(self):
        ev = _ev("click", control_semantics={"data-testid": "submit-btn", "id": "btn"})
        candidates = recorder.generate_locator(ev)
        self.assertEqual(candidates[0]["type"], "stable_id")
        self.assertEqual(candidates[0]["value"], "submit-btn")
        self.assertEqual(candidates[0]["level"], 1)

    def test_absolute_last_with_warning(self):
        ev = _ev("click", control_semantics={"coordinates": "100,200"})
        candidates = recorder.generate_locator(ev)
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]["type"], "absolute")
        self.assertIn("warning", candidates[0])

    def test_multi_level(self):
        ev = _ev("click", control_semantics={
            "id": "btn1", "role": "button", "aria-label": "提交",
            "css_path": "div>button#btn1", "nearby_text": "提交订单",
        })
        candidates = recorder.generate_locator(ev)
        self.assertGreater(len(candidates), 2)
        types = [c["type"] for c in candidates]
        self.assertIn("stable_id", types)
        self.assertIn("role_name", types)
        self.assertIn("structure", types)


class TestQualityScore(unittest.TestCase):
    def test_high_quality(self):
        steps = [{"locator_candidates": [{"type": "stable_id", "level": 1, "value": "x"}]}
                 for _ in range(5)]
        score = recorder.recording_quality_score(steps)
        self.assertGreaterEqual(score, 0.8)
        self.assertEqual(recorder.quality_label(score), "green")

    def test_low_quality(self):
        steps = [{"locator_candidates": [{"type": "absolute", "level": 7, "value": "1,2"}]}
                 for _ in range(5)]
        score = recorder.recording_quality_score(steps)
        self.assertLess(score, 0.5)
        self.assertEqual(recorder.quality_label(score), "red")

    def test_empty_steps(self):
        self.assertEqual(recorder.recording_quality_score([]), 0.0)


class TestEventsToDsl(unittest.TestCase):
    def test_full_pipeline(self):
        events = [
            _ev("navigate", target="", value="https://example.com"),
            _ev("click", target="search", control_semantics={"id": "search-box"}),
            _ev("input", target="search", value="hello world"),
            _ev("click", target="go", control_semantics={"data-testid": "search-go"}),
        ]
        flow = recorder.create_flow_from_recording(events, "搜索流程")
        self.assertEqual(flow["name"], "搜索流程")
        self.assertEqual(flow["recording_metadata"]["original_event_count"], 4)
        self.assertGreater(flow["recording_metadata"]["step_count"], 0)
        # 步骤含定位器
        for step in flow["steps"]:
            if step["kind"] == "browser.click":
                self.assertTrue(step.get("locator_candidates"))

    def test_mousemove_filtered_in_pipeline(self):
        events = [
            _ev("mousemove"), _ev("mousemove"),
            _ev("click", target="btn1"),
        ]
        flow = recorder.create_flow_from_recording(events)
        self.assertEqual(flow["recording_metadata"]["original_event_count"], 3)
        self.assertEqual(flow["recording_metadata"]["step_count"], 1)


class TestSecretToCredential(unittest.TestCase):
    """T163：录制期打了 *** 的那一步 → 凭据变量引用 ${密码N} + 草稿里成对补上 credential 变量声明。
    「原文没落盘」不等于「流程跑不了」——填参卡填一次即可照跑，这是等价路径不是能力削减。"""

    @staticmethod
    def _secret_input(window="登录", ts=1000):
        return {"type": "input", "value": "***", "secret": True, "secret_len": 9,
                "target": {"window": window}, "window": window, "control_semantics": {},
                "timestamp": ts}

    def test_secret_input_becomes_credential_ref(self):
        steps = recorder.events_to_dsl_steps([self._secret_input()])
        self.assertEqual(steps[0]["kind"], "desktop.type")
        self.assertEqual(steps[0]["params"]["value"], "${密码}")
        self.assertIs(steps[0]["params"]["secret"], True)
        self.assertIn("原文未落盘", steps[0]["note"])

    def test_create_flow_declares_credential_variable(self):
        flow = recorder.create_flow_from_recording([self._secret_input()], "登录流程")
        self.assertEqual(flow["variables"]["密码"]["type"], "credential")
        self.assertEqual(flow["variables"]["密码"]["default"], "")

    def test_two_password_fields_do_not_collide(self):
        events = [self._secret_input(ts=1000),
                  _ev("click", target={"window": "登录", "x": 1, "y": 2}, timestamp=3000),
                  self._secret_input(ts=5000)]
        flow = recorder.create_flow_from_recording(events, "两个密码框")
        refs = [s["params"].get("value") for s in flow["steps"] if s["kind"] == "desktop.type"]
        self.assertEqual(refs, ["${密码}", "${密码2}"], "同一次录制里第 N 个密码框各用各的变量，绝不串号")
        self.assertEqual(set(flow["variables"]), {"密码", "密码2"})

    def test_browser_input_secret_writes_text_key(self):
        """browser.input 的参数键是 text（dsl.validate_node 按 text 校验）——写错键这步过不了校验。"""
        ev = {"type": "input", "value": "***", "secret": True, "target": "#pwd",
              "control_semantics": {}, "timestamp": 1000}
        steps = recorder.events_to_dsl_steps([ev])
        self.assertEqual(steps[0]["kind"], "browser.input")
        self.assertEqual(steps[0]["params"]["text"], "${密码}")

    def test_denoise_keeps_secret_only_increasing(self):
        """合并连续输入时 secret 只增不减——区间里有一段是密码框，整条合并事件就是密文事件。"""
        events = [
            {"type": "input", "value": "a", "target": {"window": "登录"}, "window": "登录", "timestamp": 1000},
            {"type": "input", "value": "***", "secret": True, "secret_len": 9,
             "target": {"window": "登录"}, "window": "登录", "timestamp": 1200},
            {"type": "input", "value": "abc", "target": {"window": "登录"}, "window": "登录", "timestamp": 1400},
        ]
        merged = recorder.denoise_events(events)
        self.assertEqual(len(merged), 1)
        self.assertIs(merged[0]["secret"], True)
        self.assertEqual(merged[0]["value"], "***", "合并绝不把明文带回来")
        self.assertEqual(merged[0]["secret_len"], 9)

    def test_secret_input_never_upgraded_to_url(self):
        """密码那段字是 ***，绝不能被「打字+回车＝打开网页」的智能升级吞掉。"""
        win = "登录 - Chrome"
        events = [self._secret_input(window=win, ts=1000),
                  {"type": "hotkey", "value": "enter", "target": {"window": win},
                   "window": win, "timestamp": 1100}]
        steps = recorder.events_to_dsl_steps(events)
        kinds = [s["kind"] for s in steps]
        self.assertNotIn("browser.navigate", kinds)
        self.assertIn("desktop.type", kinds)

    def test_no_secret_flow_unchanged(self):
        """零回归钉子：不带 secret 的录制结果与改动前一模一样（连 variables 键都不出现）。"""
        events = [
            _ev("navigate", target="", value="https://example.com"),
            _ev("click", target="search", control_semantics={"id": "search-box"}),
            _ev("input", target="search", value="hello world"),
        ]
        flow = recorder.create_flow_from_recording(events, "搜索流程")
        self.assertNotIn("variables", flow)
        for s in flow["steps"]:
            self.assertNotIn("secret", s.get("params", {}))
            self.assertNotIn("note", s)


if __name__ == "__main__":
    unittest.main()
