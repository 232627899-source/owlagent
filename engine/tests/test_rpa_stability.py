# -*- coding: utf-8 -*-
"""回放稳定三件套（2026-08-19）合同测试：
① 就绪预检（窗口齐不齐/分辨率变没变·全程只读）② 步间节奏（desktop 步之间默认 300ms·流程可调·变量可覆盖）
③ 重试退避（第 1 次重试前等 1 秒、第 2 次前等 2 秒·节奏如实写进该步运行账）。
另：录制 meta.json 落盘/读回 + 分辨率随 convert 进 recording_metadata。
"""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import cscreen  # noqa: E402
from owlagent_engine.rpa import capture, precheck, recorder, runner  # noqa: E402
from tests.fixtures.desktop_fakes import pin_platform  # noqa: E402

setUpModule, tearDownModule = pin_platform("win")   # 预检会看本机桌面能不能操作；固定系统，免得结果跟着跑测试的电脑变


def _desktop_step(sid, window="", value="x"):
    params = {"value": value}
    if window:
        params["window"] = window
    return {"id": sid, "kind": "desktop.type", "risk": "low", "params": params,
            "success_check": {"not_empty": True}, "on_error": "skip"}


class TestCaptureMeta(unittest.TestCase):
    """录制启动写 meta.json（分辨率）·读回；convert 时并进 recording_metadata。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="oa_rpa_meta_")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_meta_written_and_read_back(self):
        with mock.patch.object(capture, "time"):  # time 只用于 recorded_at·不动真钟
            pass  # 占位：不 patch 也能过——这里真写真读
        m = capture.write_session_meta(self.dir)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "meta.json")))
        back = capture.read_meta(self.dir)
        self.assertEqual(back.get("screen_w"), m.get("screen_w"))
        self.assertEqual(back.get("screen_h"), m.get("screen_h"))
        self.assertIsInstance(back.get("screen_w"), int)

    def test_read_meta_missing_or_broken(self):
        self.assertEqual(capture.read_meta(self.dir), {})  # 没有 → {}
        with open(os.path.join(self.dir, "meta.json"), "w", encoding="utf-8") as fh:
            fh.write("不是JSON")
        self.assertEqual(capture.read_meta(self.dir), {})  # 损坏 → {}（绝不抛）

    def test_recorder_merges_resolution_into_metadata(self):
        evs = [{"type": "input", "value": "hi", "target": {"window": "记事本"}, "window": "记事本",
                "timestamp": int(time.time() * 1000)}]
        flow = recorder.create_flow_from_recording(evs, "t", meta={"screen_w": 2560, "screen_h": 1440})
        md = flow["recording_metadata"]
        self.assertEqual(md.get("screen_w"), 2560)
        self.assertEqual(md.get("screen_h"), 1440)

    def test_recorder_without_meta_keeps_old_shape(self):
        evs = [{"type": "input", "value": "hi", "target": {"window": "记事本"}, "window": "记事本",
                "timestamp": int(time.time() * 1000)}]
        flow = recorder.create_flow_from_recording(evs, "t")  # 老调用方式（不带 meta）零回归
        md = flow["recording_metadata"]
        self.assertNotIn("screen_w", md)  # 没录到就不带·绝不编造
        self.assertEqual(md.get("step_count"), 1)


class TestPrecheck(unittest.TestCase):
    """就绪预检：窗口缺失点名·窗口齐不冤枉·分辨率变了且有用坐标的步才提示。"""

    def setUp(self):
        # 窗口和分辨率场景均为模拟桌面，不应混入宿主机真的锁屏状态。
        desktop = mock.patch.object(precheck, "_desktop_problem", return_value="")
        desktop.start()
        self.addCleanup(desktop.stop)

    def test_locked_desktop_blocks_actions_but_not_background_steps(self):
        with mock.patch.object(precheck, "_desktop_problem", return_value="屏幕已锁定"):
            r = precheck.precheck([_desktop_step("s1", window="")])
            self.assertEqual(r["issues"][0]["type"], "desktop_unavailable")
            self.assertFalse(precheck.precheck([{"kind": "wait"}])["issues"])

    def test_missing_window_named(self):
        steps = [_desktop_step("s1", window="绝不存在的窗口甲乙丙"), _desktop_step("s2", window="记事本")]
        with mock.patch.object(precheck, "_current_windows", return_value=["记事本 - 无标题", "另一个窗口"]), \
             mock.patch.object(precheck, "_current_screen", return_value=(1920, 1080)):
            r = precheck.precheck(steps)
        self.assertEqual(len(r["issues"]), 1)
        self.assertEqual(r["issues"][0]["type"], "window_missing")
        self.assertIn("绝不存在的窗口甲乙丙", r["issues"][0]["label"])
        self.assertNotIn("记事本」", r["issues"][0]["label"].replace("记事本 - 无标题", ""))  # 开着的窗口不点名

    def test_window_present_no_issue(self):
        steps = [_desktop_step("s1", window="记事本")]
        with mock.patch.object(precheck, "_current_windows", return_value=["记事本 - 无标题"]), \
             mock.patch.object(precheck, "_current_screen", return_value=(1920, 1080)):
            r = precheck.precheck(steps)
        self.assertEqual(r["issues"], [])

    def test_window_on_another_virtual_desktop_is_open(self):
        """Windows：窗口开在别的虚拟桌面上，回放时按名字切得过去，不能说它没开着。"""
        steps = [_desktop_step("s1", window="微信"), _desktop_step("s2", window="绝不存在的窗口甲乙丙")]
        away = [{"title": "微信", "hwnd": 601}]
        for front in ([{"title": "记事本 - 无标题", "hwnd": 101}], []):   # 当前桌面一个窗口都没有时也一样
            with mock.patch.object(cscreen, "list_windows", lambda: list(front)), mock.patch.object(cscreen, "windows_problem", lambda: ""), \
                    mock.patch.object(cscreen, "other_desktop_windows", lambda: list(away)), \
                    mock.patch.object(precheck, "_current_screen", return_value=(1920, 1080)):
                labels = [i["label"] for i in precheck.precheck(steps)["issues"] if i["type"] == "window_missing"]
            self.assertEqual(len(labels), 1)
            self.assertIn("绝不存在的窗口甲乙丙", labels[0])
        with mock.patch.object(cscreen, "list_windows", lambda: []), mock.patch.object(cscreen, "windows_problem", lambda: "屏幕锁着"), \
                mock.patch.object(cscreen, "other_desktop_windows", lambda: list(away)):
            self.assertIsNone(precheck._current_windows(), "看不到窗口列表时照旧跳过这一项")

    def test_window_check_skipped_when_unavailable(self):
        """列不了窗口（非 Windows）→ 这项如实跳过，绝不编造「缺窗口」。"""
        steps = [_desktop_step("s1", window="任何窗口都行")]
        with mock.patch.object(precheck, "_current_windows", return_value=None), \
             mock.patch.object(precheck, "_current_screen", return_value=(0, 0)):
            r = precheck.precheck(steps)
        self.assertEqual(r["issues"], [])

    def test_resolution_changed_with_absolute_step(self):
        step = {"id": "c1", "kind": "desktop.click", "risk": "low",
                "locator": {"absolute": "100,200"}, "params": {"action": "click"},
                "success_check": {"not_empty": True}, "on_error": "skip"}
        with mock.patch.object(precheck, "_current_screen", return_value=(2560, 1440)):
            r = precheck.precheck([step], {"screen_w": 1920, "screen_h": 1080})
        types = [i["type"] for i in r["issues"]]
        self.assertIn("resolution_changed", types)
        self.assertTrue(r["screen"]["changed"])
        self.assertEqual(r["screen"]["recorded_w"], 1920)
        self.assertEqual(r["screen"]["w"], 2560)

    def test_resolution_changed_but_no_absolute_step_no_warning(self):
        """分辨率变了但流程没有用坐标点的步（文字定位不受影响）→ 不冤枉。"""
        step = _desktop_step("s1")
        with mock.patch.object(precheck, "_current_screen", return_value=(2560, 1440)):
            r = precheck.precheck([step], {"screen_w": 1920, "screen_h": 1080})
        self.assertEqual(r["issues"], [])
        self.assertTrue(r["screen"]["changed"])  # 事实照样如实报（screen.changed），只是不弹 ⚠

    def test_resolution_same_no_issue(self):
        step = {"id": "c1", "kind": "desktop.click", "risk": "low",
                "locator": {"absolute": "100,200"}, "params": {"action": "click"},
                "success_check": {"not_empty": True}, "on_error": "skip"}
        with mock.patch.object(precheck, "_current_screen", return_value=(1920, 1080)):
            r = precheck.precheck([step], {"screen_w": 1920, "screen_h": 1080})
        self.assertEqual(r["issues"], [])
        self.assertFalse(r["screen"]["changed"])

    def test_no_recorded_resolution_skips_screen_check(self):
        step = {"id": "c1", "kind": "desktop.click", "risk": "low",
                "locator": {"absolute": "100,200"}, "params": {"action": "click"},
                "success_check": {"not_empty": True}, "on_error": "skip"}
        with mock.patch.object(precheck, "_current_screen", return_value=(2560, 1440)):
            r = precheck.precheck([step], None)
        self.assertEqual(r["issues"], [])
        self.assertFalse(r["screen"]["changed"])


class TestPacing(unittest.TestCase):
    """步间节奏：desktop 步之间按 pacing_ms 留空档；其余动作不加；变量可覆盖。"""

    def _run_with_clock(self, flow):
        calls = []

        def fake(name, args):
            calls.append(time.monotonic())
            return ("好了", {})

        r = runner.run_flow(flow, run_tool_fn=fake)
        return r, calls

    def test_default_pacing_300_between_desktop_steps(self):
        flow = {"id": "p1", "name": "t", "steps": [_desktop_step("s1"), _desktop_step("s2"), _desktop_step("s3")]}
        r, calls = self._run_with_clock(flow)
        self.assertEqual(r.status, "succeeded")
        self.assertEqual(len(calls), 3)
        self.assertGreaterEqual(calls[1] - calls[0], 0.25, "默认节奏：两个桌面动作间至少约 300ms")
        self.assertGreaterEqual(calls[2] - calls[1], 0.25)
        self.assertIn("步间节奏", r.steps[1].get("detail", ""), "留了空档要如实写进该步运行账")
        self.assertNotIn("步间节奏", r.steps[0].get("detail", ""), "首个桌面步前面没有可等的·不冤枉")

    def test_pacing_zero_compact(self):
        flow = {"id": "p2", "name": "t", "pacing_ms": 0,
                "steps": [_desktop_step("s1"), _desktop_step("s2")]}
        r, calls = self._run_with_clock(flow)
        self.assertEqual(r.status, "succeeded")
        self.assertLess(calls[1] - calls[0], 0.2, "紧凑档 0：桌面步之间不加等待")
        self.assertNotIn("步间节奏", r.steps[1].get("detail", ""))

    def test_pacing_600_custom(self):
        flow = {"id": "p3", "name": "t", "pacing_ms": 600,
                "steps": [_desktop_step("s1"), _desktop_step("s2")]}
        r, calls = self._run_with_clock(flow)
        self.assertEqual(r.status, "succeeded")
        self.assertGreaterEqual(calls[1] - calls[0], 0.55, "流程级 600ms 节奏真生效")

    def test_variable_overrides_flow_pacing(self):
        flow = {"id": "p4", "name": "t", "pacing_ms": 1000,
                "steps": [_desktop_step("s1"), _desktop_step("s2")]}
        calls = []
        r = runner.run_flow(flow, variables={"pacing_ms": 0},
                            run_tool_fn=lambda n, a: (calls.append(time.monotonic()) or "好了", {}))
        self.assertEqual(r.status, "succeeded")
        self.assertLess(calls[1] - calls[0], 0.2, "${pacing_ms} 变量压过流程值")

    def test_no_pacing_around_non_desktop_steps(self):
        """browser/file 等毫秒级动作不加节奏；desktop 隔着一个 browser 步也不算「连打」。"""
        flow = {"id": "p5", "name": "t", "steps": [
            {"id": "b1", "kind": "browser.navigate", "risk": "low",
             "params": {"url": "https://example.com"}, "success_check": {"not_empty": True}, "on_error": "skip"},
            _desktop_step("s1"),
        ]}
        r, calls = self._run_with_clock(flow)
        self.assertEqual(r.status, "succeeded")
        self.assertLess(calls[1] - calls[0], 0.2, "browser 步后面紧跟 desktop 步不加节奏")
        self.assertNotIn("步间节奏", r.steps[1].get("detail", ""))

    def test_dirty_pacing_value_falls_back_to_default(self):
        flow = {"id": "p6", "name": "t", "pacing_ms": "不是数字",
                "steps": [_desktop_step("s1"), _desktop_step("s2")]}
        r, calls = self._run_with_clock(flow)
        self.assertEqual(r.status, "succeeded")
        self.assertGreaterEqual(calls[1] - calls[0], 0.25, "脏值回落默认 300ms·绝不连打也不睡死")


class TestRetryBackoff(unittest.TestCase):
    """重试退避：第 1 次重试前等 1 秒、第 2 次前等 2 秒；节奏如实写进该步运行账。"""

    def _fail_step(self, on_error="retry"):
        return {"id": "s1", "kind": "browser.navigate", "risk": "low",
                "params": {"url": "https://example.com"},
                "success_check": {"not_empty": True}, "on_error": on_error}

    def test_all_fail_backoff_and_ledger(self):
        calls = []

        def always_fail(name, args):
            calls.append(time.monotonic())
            return ("失败", {"error": True})

        flow = {"id": "r1", "name": "t", "steps": [self._fail_step()]}
        r = runner.run_flow(flow, run_tool_fn=always_fail)
        self.assertEqual(r.status, "failed")
        self.assertEqual(len(calls), 3, "首败 + 重试 2 次＝真调 3 次")
        self.assertGreaterEqual(calls[1] - calls[0], 0.9, "第 1 次重试前等约 1 秒")
        self.assertGreaterEqual(calls[2] - calls[1], 1.85, "第 2 次重试前等约 2 秒")
        detail = r.steps[0].get("detail", "")
        self.assertIn("第 1 次重试前等 1 秒", detail)
        self.assertIn("第 2 次重试前等 2 秒", detail)
        self.assertIn("仍失败", detail)

    def test_retry_success_carries_backoff_note(self):
        state = {"n": 0}

        def stub(name, args):
            state["n"] += 1
            if state["n"] < 2:
                return ("失败", {"error": True})
            return ("好了", {})

        flow = {"id": "r2", "name": "t", "steps": [self._fail_step()]}
        r = runner.run_flow(flow, run_tool_fn=stub)
        self.assertEqual(r.status, "succeeded")
        detail = r.steps[0].get("detail", "")
        self.assertIn("重试第 2 次成功", detail)
        self.assertIn("第 1 次重试前等 1 秒", detail, "成功的那次也要如实写清等过多久")


if __name__ == "__main__":
    unittest.main()
