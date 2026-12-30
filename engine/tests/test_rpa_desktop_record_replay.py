# -*- coding: utf-8 -*-
"""RPA 桌面录制与回放：录到的每一下都不丢、回放时按原样做、停得下来。

以前的问题：Ctrl+V 录成打字「v」、方括号和引号录丢、大写锁定录反、右键和双击回放成左键单击、
录到控件名的点击丢了坐标（回放时在鼠标当前位置盲点还报成功）、停止时最后一段字丢失、回放中按急停没反应。
"""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import celement, cscreen, csafety, desktop_guard, desktop_port as dp, tools
from owlagent_engine.rpa import actions, capture, dsl, precheck, recorder, runner
from tests.fixtures.desktop_fakes import pin_platform

setUpModule, tearDownModule = pin_platform("win")
C = capture


class _CaptureCase(unittest.TestCase):
    def setUp(self):
        for name, value in (("_cursor_pos", lambda: (100, 200)), ("_foreground_title", lambda: "记事本"), ("_foreground_process", lambda: "notepad.exe"),
                            ("_password_field_at", lambda x, y: {}), ("_focus_is_password", lambda: False), ("_ime_open", lambda: None), ("_caps_on", lambda: False)):
            p = mock.patch.object(capture, name, value)
            p.start()
            self.addCleanup(p.stop)

    def press(self, *frames, caps=False):
        """frames：每帧按着哪些键。返回录到的 [(类型, 值)]（含结束时的结算）。"""
        cap = capture.DesktopCapture()
        cap._grab_shot = lambda x, y: ""
        with mock.patch.object(capture, "_caps_on", lambda: caps):
            for keys in frames:
                with mock.patch.object(capture, "_key_down", lambda vk, _k=keys: vk in _k):
                    cap.record()
            cap.finish()
        return [(e["type"], e.get("value")) for e in cap.events]


class TestWindowsPolling(_CaptureCase):
    def test_combos_are_hotkeys_not_typing(self):
        V, S = ord("V"), ord("S")
        self.assertEqual(self.press({C.VK_CTRL}, {C.VK_CTRL, V}, set()), [("hotkey", "ctrl+v")])
        self.assertEqual(self.press({C.VK_CTRL, C.VK_SHIFT}, {C.VK_CTRL, C.VK_SHIFT, S}), [("hotkey", "ctrl+shift+s")])
        self.assertEqual(self.press({C.VK_LWIN}, {C.VK_LWIN, ord("D")}), [("hotkey", "win+d")])
        self.assertEqual(self.press({C.VK_CTRL}, {C.VK_CTRL, 0xBD}), [("hotkey", "ctrl+minus")])

    def test_typing_before_a_combo_is_settled_first(self):
        self.assertEqual(self.press({ord("A")}, set(), {C.VK_CTRL}, {C.VK_CTRL, ord("S")}), [("input", "a"), ("hotkey", "ctrl+s")])

    def test_recorded_combo_can_be_replayed(self):
        from owlagent_engine import cinput
        for _t, value in self.press({C.VK_CTRL, 0xBB}, set(), {C.VK_SHIFT, C.VK_RETURN}, set(), {0x74}, set(), {C.VK_ALT, 0x25}):
            r = cinput.plan_action("key", {"keys": value})
            self.assertTrue(r["ok"], "录出来的写法「%s」执行层必须认得：%s" % (value, r["error"]))

    def test_altgr_is_typing(self):
        self.assertEqual(self.press({C.VK_CTRL, C.VK_ALT, C.VK_RALT, C.VK_LCTRL, ord("Q")}), [("input", "q")])

    def test_window_switching_combo_is_not_recorded(self):
        self.assertEqual(self.press({C.VK_ALT}, {C.VK_ALT, C.VK_TAB}), [])

    def test_brackets_quotes_and_backslash(self):
        frames = []
        for vk, sh in ((0xDB, 0), (0xDD, 0), (0xDC, 0), (0xDE, 0), (0xDB, 1), (0xDC, 1), (0xDE, 1)):
            frames += [{vk} | ({C.VK_SHIFT} if sh else set()), {C.VK_SHIFT} if sh else set()]
        self.assertEqual(self.press(*frames), [("input", "[]\\'{|\"")])

    def test_every_printable_key_is_scanned(self):
        printable = {vk for vk in range(0x01, 0xFF) if capture._vk_to_char(vk, False)}
        self.assertEqual(printable - set(capture._SCAN_VKS), set(), "映射表认得、扫描集里却没有的键，录的时候会静默丢掉")

    def test_caps_lock(self):
        self.assertEqual(self.press({ord("A")}, set(), {C.VK_SHIFT, ord("B")}, {C.VK_SHIFT}, set(), {ord("1")}, caps=True), [("input", "Ab1")])

    def test_navigation_and_lone_backspace_are_kept(self):
        self.assertEqual(self.press({0x25}, set(), {C.VK_SHIFT, 0x23}, set(), {0x2E}, set(), {C.VK_BACK}, set(), {0x1B}),
                         [("hotkey", v) for v in ("left", "shift+end", "del", "backspace", "esc")])

    def test_last_typing_survives_stop(self):
        with tempfile.TemporaryDirectory() as d:
            frames = [{ord("H")}, set(), {ord("I")}, set()]

            class Driven(capture.DesktopCapture):
                def record(self):
                    if frames:
                        keys = frames.pop(0)
                        with mock.patch.object(capture, "_key_down", lambda vk: vk in keys):
                            super().record()
                    else:
                        Path(d, "STOP").write_text("stop", encoding="utf-8")   # 从另一台设备点的停止：没有点击替它结算
            with mock.patch.object(capture, "DesktopCapture", Driven), mock.patch.object(capture, "_make_source", lambda: None), \
                    mock.patch.object(capture.time, "sleep", lambda s: None):
                capture.run_capture_loop(d)
            self.assertEqual([e["value"] for e in capture.read_events(d)], ["hi"])

    def test_ime_is_asked_through_the_ime_window(self):
        import types
        asked = []

        def send(hwnd, msg, w, _l, _f, _t, out):
            asked.append((hwnd, msg, w))
            out._obj.value = 1
            return 1
        fn = lambda f: type("F", (), {"__call__": lambda self, *a: f(*a)})()  # noqa: E731  能挂 argtypes 的可调用对象
        user32 = types.SimpleNamespace(GetForegroundWindow=fn(lambda: 11), SendMessageTimeoutW=fn(send))
        imm32 = types.SimpleNamespace(ImmGetDefaultIMEWnd=fn(lambda h: h + 1))
        with mock.patch.object(capture, "user32", user32), mock.patch.object(capture, "imm32", imm32):
            self.assertIs(_REAL_IME_OPEN(), True)
        self.assertEqual(asked, [(12, 0x0283, 0x0005)])


_REAL_IME_OPEN = capture._ime_open


class FakeSource:
    def __init__(self, *batches): self.batches, self.stopped = list(batches), False
    def poll(self): return self.batches.pop(0) if self.batches else []
    def stop(self): self.stopped = True


def key(name="", char="", *mods): return {"k": "key", "name": name, "char": char, "mods": list(mods), "t": 1}


class TestNativeSource(_CaptureCase):
    """macOS / Linux：后端给的是「打出了什么字、按了什么组合」，整成和 Windows 一样的事件。"""

    def run_events(self, *evs, blocked=False):
        src = FakeSource(list(evs))
        cap = capture.DesktopCapture(src)
        cap._grab_shot = lambda x, y: ""
        with mock.patch.object(capture, "_keys_blocked", lambda: blocked):
            cap.record()
            cap.finish()
        self.assertTrue(src.stopped, "录完要拆掉监听")
        return cap.events

    def test_typing_hotkeys_clicks(self):
        evs = self.run_events(key("a", "A", "shift"), key("8", "•", "alt"), key("v", "v", "cmd"), key("left", "", "shift"),
                              {"k": "down", "button": "right", "x": -30, "y": 40, "t": 1}, key("backspace", ""), key("tab", "", "cmd"), key("b", "b"))
        self.assertEqual([(e["type"], e.get("value")) for e in evs],
                         [("input", "A•"), ("hotkey", "cmd+v"), ("hotkey", "shift+left"), ("click", None), ("hotkey", "backspace"), ("input", "b")])
        self.assertEqual((evs[3]["target"]["x"], evs[3]["target"]["button"]), (-30, "right"), "落点用事件自带的，不用事后再读的光标位置")
        self.assertTrue(all(e["process"] == "notepad.exe" for e in evs))

    def test_mac_control_combo_comes_back_as_control(self):
        """Mac 上用户按的是 Control+A（跳到行首），回放绝不能变成 Command+A（全选）——接着打字会把整篇内容替换掉。"""
        from owlagent_engine import cexec, cinput, desktop_mac_events as mac
        names = dict((n, bit) for bit, n in mac._MODS)
        self.assertEqual(set(names), {"control", "alt", "shift", "cmd"})
        for held, letter, want in ((("control",), "a", {0x11, ord("A")}), (("control", "shift"), "f", {0x11, 0x10, ord("F")}), (("cmd",), "c", {cinput.VK_CMD, ord("C")}),
                                   (("control", "alt"), "v", {0x11, 0x12, ord("V")})):
            evs = self.run_events(key(letter, letter, *held))
            step = recorder.create_flow_from_recording(evs)["steps"][-1]
            step["params"].pop("window", None)
            for system in ("mac", "linux", "win"):
                if system != "mac" and "cmd" in held:
                    continue
                col = cexec.CollectorSink()
                with mock.patch.object(dp, "platform_key", lambda _s=system: _s), mock.patch.object(tools, "_operate_sink", lambda *a, **k: col), \
                        mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), mock.patch.object(cscreen, "list_windows", lambda: []):
                    csafety.reset_stop()
                    self.assertEqual(actions.execute_step(step)["status"], "succeeded", (system, held, letter))
                self.assertEqual({c[1] for c in col.calls if c[0] == "key_down"}, want, "%s 上回放 %s" % (system, step["params"]["keys"]))

    def test_mac_panic_combo_is_not_recorded(self):
        self.assertEqual(self.run_events(key("esc", "", "control", "alt"), key("tab", "", "cmd")), [], "急停键录进去，回放到那一步就把自己停了")

    def test_blocked_password_typing_becomes_a_credential_step(self):
        # macOS 在密码框里不把按键交给任何程序：录不到内容，但要留下「这里打过密码」这一步
        evs = self.run_events({"k": "down", "button": "left", "x": 1, "y": 1, "t": 1}, blocked=True)
        self.assertEqual([e["type"] for e in evs], ["input", "click"], "停在密码框里只记一步，不重复记")
        self.assertEqual((evs[0]["value"], evs[0]["secret"], evs[0]["blind"]), ("***", True, True))
        flow = recorder.create_flow_from_recording(evs)
        self.assertEqual(flow["variables"]["密码"]["type"], "credential")
        self.assertIn("回车", flow["steps"][0]["note"])

    def test_reason_is_left_for_the_panel_when_it_cannot_record(self):
        class Nope:
            def start(self): raise dp.Unavailable("还没有给「输入监控」权限。")
        with tempfile.TemporaryDirectory() as d, mock.patch.object(dp, "native", lambda: mock.Mock(make_recorder_source=Nope)):
            self.assertEqual(capture.run_capture_loop(d), 0)
            self.assertIn("输入监控", capture.read_meta(d)["error"])


class TestStopButtonClick(unittest.TestCase):
    PAGE = "OwlAgent · AI业务助手"

    def ev(self, t, ts=9000, window="别的窗口", **target): return {"type": t, "window": window, "target": {"window": window, **target}, "timestamp": ts}

    def test_removed_only_with_evidence(self):
        work, stop = self.ev("click", 1000, x=1, y=1), self.ev("click", window=self.PAGE + " - Edge", x=500, y=60)
        trim = capture.trim_stop_click
        self.assertEqual(trim([work, stop], {"title": self.PAGE}, 9500), [work])
        same_spot = self.ev("click", x=750, y=90)
        self.assertEqual(trim([work, same_spot], {"title": self.PAGE, "x": 500, "y": 60, "dpr": 1.5}, 9500), [work], "150% 缩放下按位置也认得出")
        for info, now, evs in (({}, 9500, [work, stop]), ({"title": self.PAGE}, 60000, [work, stop]), ({"title": self.PAGE}, 9500, [work, same_spot]),
                               ({"title": self.PAGE}, 9500, [work, stop, self.ev("input")]), ({"title": self.PAGE}, 9500, [])):
            self.assertEqual(trim(evs, info, now), evs, "拿不准就一条都不删")

    def test_loop_rewrites_the_file(self):
        with tempfile.TemporaryDirectory() as d:
            import time
            now = int(time.time() * 1000)

            class Fake:
                events, _shots_dir = [], ""

                def record(self):
                    if not self.events:
                        self.events += [TestStopButtonClick().ev("click", now - 9000, x=1, y=1), TestStopButtonClick().ev("click", now, window=TestStopButtonClick.PAGE)]
                    else:
                        Path(d, "STOP").write_text(json.dumps({"title": TestStopButtonClick.PAGE}), encoding="utf-8")
            with mock.patch.object(capture, "DesktopCapture", Fake), mock.patch.object(capture, "_make_source", lambda: None):
                self.assertEqual(capture.run_capture_loop(d, poll_ms=1), 1)
            self.assertEqual(len(capture.read_events(d)), 1)
            self.assertTrue(capture.read_meta(d)["stop_click_removed"])


class TestShotOnSecondScreen(unittest.TestCase):
    def test_clamped_to_the_whole_desktop(self):
        from PIL import Image
        boxes = []

        def cap(box, all_screens=True):
            boxes.append((box, all_screens))
            return {"ok": True, "image": Image.new("RGB", (box[2] - box[0], box[3] - box[1]))}
        with tempfile.TemporaryDirectory() as d, mock.patch.object(cscreen, "virtual_screen_bounds", lambda: (-1920, 0, 3840, 1080)), \
                mock.patch.object(cscreen, "capture_screen", cap):
            c = capture.DesktopCapture()
            c._shots_dir = d
            self.assertTrue(c._grab_shot(-1900, 500))
            self.assertTrue(os.listdir(d))
        self.assertEqual(boxes, [((-1920, 380, -1740, 620), True)], "左边副屏的坐标是负数，不能夹成 0 截到主屏去")


class TestConvert(unittest.TestCase):
    def click(self, ts, x=390, y=306, button="left", label="确定"):
        return {"type": "click", "window": "设置", "timestamp": ts, "target": {"x": x, "y": y, "window": "设置", "label": label, "button": button}}

    def steps(self, *evs): return recorder.create_flow_from_recording(list(evs))["steps"]

    def test_named_click_keeps_its_coordinates(self):
        s = self.steps(self.click(1))[0]
        self.assertEqual(s["locator"], {"nearby_text": "确定", "absolute": "390,306"})
        _t, args = actions.resolve_node(s)
        self.assertEqual((args["action"], args["x"], args["y"], args["target"]), ("click", 390, 306, "确定"))
        self.assertTrue(dsl.validate_node(s))

    def test_right_double_middle(self):
        for evs, want in (([self.click(1, button="right")], "right_click"), ([self.click(1, button="middle")], "middle_click"),
                          ([self.click(1), self.click(200, x=392, label="确定(&O)")], "double_click")):
            got = self.steps(*evs)
            self.assertEqual(len(got), 1)
            _t, args = actions.resolve_node(got[0])
            self.assertEqual((args["action"], args["x"]), (want, 390))

    def test_not_a_double_click(self):
        for second in (self.click(900), self.click(200, x=600), self.click(200, button="right")):
            self.assertEqual(len(self.steps(self.click(1), second)), 2)
        self.assertEqual(len(self.steps(self.click(1, button="right"), self.click(200, button="right"))), 2, "连点两次右键不是双击")

    def test_old_flow_gets_coordinates_from_candidates(self):
        old = {"kind": "desktop.click", "locator": {"nearby_text": "确定"}, "params": {"action": "click"},
               "locator_candidates": [{"level": 4, "type": "nearby_text", "value": "确定"}, {"level": 7, "type": "absolute", "value": "-5,8"}]}
        _t, args = actions.resolve_node(old)
        self.assertEqual((args["x"], args["y"]), (-5, 8))

    def test_browser_known_by_process_name(self):
        def evs(window, process):
            return [{"type": "input", "value": "www.example.com", "window": window, "process": process, "target": {"window": window}, "timestamp": 1},
                    {"type": "hotkey", "value": "enter", "window": window, "process": process, "target": {"window": window}, "timestamp": 2}]
        self.assertEqual([s["kind"] for s in self.steps(*evs("起始页", "Safari浏览器（Safari）"))], ["browser.navigate"])
        self.assertEqual([s["kind"] for s in self.steps(*evs("起始页", "文本编辑（TextEdit）"))], ["desktop.type", "desktop.hotkey"])

    def test_platform_travels_with_the_flow(self):
        flow = recorder.create_flow_from_recording([self.click(1)], meta={"screen_w": 100, "screen_h": 100, "platform": "mac"})
        self.assertEqual(flow["recording_metadata"]["platform"], "mac")
        with mock.patch.object(precheck, "_current_windows", lambda: None), mock.patch.object(precheck, "_current_screen", lambda: (0, 0)):
            labels = [i["label"] for i in precheck.precheck(flow["steps"], flow["recording_metadata"])["issues"]]
            self.assertTrue(any("macOS" in x and "Windows" in x for x in labels))
            self.assertEqual(precheck.precheck(flow["steps"], {"platform": "win"})["issues"], [])
            with mock.patch.object(precheck, "_desktop_problem", lambda: "屏幕现在锁着。"):
                self.assertEqual(precheck.precheck(flow["steps"], {})["issues"][0]["type"], "desktop_unavailable")


class TestReplayClick(unittest.TestCase):
    WINS = [{"title": "设置", "hwnd": 7, "z": 0}]

    def go(self, locator, elements=(), act=True, candidates=None):
        calls = []
        node = {"kind": "desktop.click", "locator": locator, "locator_candidates": candidates or [], "params": {"action": "click", "window": "设置"},
                "success_check": {"not_empty": True}}
        with mock.patch.object(tools, "_ALLOW_OPERATE_ACT", act), mock.patch.object(cscreen, "list_windows", lambda: self.WINS), \
                mock.patch.object(celement, "list_elements", lambda h: {"elements": list(elements)}):
            r = actions.execute_step(node, run_tool_fn=lambda t, a: (calls.append(dict(a)), ("已完成", {}))[1])
        return r, [c for c in calls if c["action"] != "switch_window"]

    def el(self, name, x, y): return {"name": name, "center": [x, y], "interactive": True}

    def test_prefers_where_the_control_is_now(self):
        r, calls = self.go({"nearby_text": "确定", "absolute": "10,20"}, [self.el("确定", 300, 400), self.el("取消", 1, 1)])
        self.assertEqual((calls[0]["x"], calls[0]["y"]), (300, 400))
        self.assertIn("按名字找到", r["detail"])

    def test_same_name_takes_the_nearest_and_missing_falls_back(self):
        _r, calls = self.go({"nearby_text": "删除", "absolute": "10,220"}, [self.el("删除", 10, 20), self.el("删除", 10, 200)])
        self.assertEqual((calls[0]["x"], calls[0]["y"]), (10, 200))
        _r, calls = self.go({"nearby_text": "确定", "absolute": "10,20"}, [])
        self.assertEqual((calls[0]["x"], calls[0]["y"]), (10, 20))

    def test_never_clicks_blindly(self):
        for els in ([], [self.el("确定", 1, 1), self.el("确定", 9, 9)]):
            r, calls = self.go({"nearby_text": "确定"}, els)
            self.assertEqual(r["status"], "failed")
            self.assertIn("没有点击", r["detail"])
            self.assertEqual(calls, [], "不知道点哪里时，绝不能在鼠标当前位置点一下")


class TestStopDuringReplay(unittest.TestCase):
    def setUp(self):
        csafety.reset_stop()
        self.addCleanup(csafety.reset_stop)

    def flow(self, *kinds, **first):
        params = {"file.write": {"path": "a", "content": "b"}, "wait.timeout": {"seconds": 20}, "desktop.type": {"value": "x"}}
        return {"id": "f", "name": "n", "steps": [{"id": "s%d" % i, "kind": k, "params": params.get(k, {}), "success_check": {"not_empty": True},
                                                   "on_error": "retry", **(first if i == 0 else {})} for i, k in enumerate(kinds)]}

    def test_nothing_runs_after_the_stop(self):
        ran = []

        def tool(name, args):
            ran.append(name)
            csafety.request_stop("你按下了急停。")
            return "执行到一半被紧急停止打断了", {"error": True}
        with mock.patch.object(runner.time, "sleep", lambda s: None):
            r = runner.run_flow(self.flow("desktop.type", "file.write", "file.write"), run_tool_fn=tool)
        self.assertEqual(r.status, "stopped")
        self.assertIn("你按下了急停", r.error)
        self.assertEqual(ran, ["operate_computer"], "急停之后不重试，后面写文件的步骤也不再执行")

    def test_stop_on_the_last_step_is_stopped_not_failed(self):
        def tool(name, args):
            csafety.request_stop("停")
            return "被打断", {"error": True}
        for on_error in ("abort", "retry", "skip"):
            csafety.reset_stop()
            self.assertEqual(runner.run_flow(self.flow("desktop.type", on_error=on_error), run_tool_fn=tool).status, "stopped", on_error)

    def test_waiting_and_loops_stop_too(self):
        naps = []

        def sleep(s):
            naps.append(s)
            csafety.request_stop("停")
        with mock.patch.object(runner.time, "sleep", sleep):
            r = runner.run_flow(self.flow("wait.timeout", "file.write"), run_tool_fn=lambda n, a: self.fail("停了还在跑"))
        self.assertEqual((r.status, len(naps)), ("stopped", 1))
        csafety.reset_stop()
        ran = []
        f = self.flow("loop.forEach", "file.write")
        f["steps"][0]["params"] = {"list": ["1", "2", "3"]}
        f["steps"][0]["on_error"] = "skip"
        r = runner.run_flow(f, run_tool_fn=lambda n, a: (ran.append(n), csafety.request_stop("停"), ("ok", {}))[2])
        self.assertEqual((r.status, len(ran)), ("stopped", 1))

    def test_normal_run_is_untouched(self):
        self.assertEqual(runner.run_flow(self.flow("file.write", "file.write"), run_tool_fn=lambda n, a: ("ok", {})).status, "succeeded")


class TestGuard(unittest.TestCase):
    def test_tells_the_user_when_the_hotkey_is_not_there(self):
        from owlagent_engine import chotkey, cli_chat
        said, saved = [], dict(chotkey._LAST)
        try:
            with mock.patch.object(cli_chat, "_arm_release_atexit", lambda: None):
                for ok, n in ((False, 1), (True, 0)):
                    said.clear()
                    with mock.patch.object(chotkey, "install_panic_hotkey", lambda cb, _ok=ok: chotkey._PanicHotkey(_ok, "x", None, reason="被占用")):
                        self.assertEqual(desktop_guard.arm(said.append).ok, ok)
                    self.assertEqual(len(said), n)
                    if n:
                        self.assertIn("网页上的「停止」", said[0])
        finally:
            chotkey._LAST.update(saved)

    def test_pressing_it_stops_and_releases(self):
        from owlagent_engine import chotkey, cli_chat
        got, released = [], []
        with mock.patch.object(chotkey, "install_panic_hotkey", lambda cb: got.append(cb)), \
                mock.patch.multiple(cli_chat, _arm_release_atexit=lambda: None, _release_pressed_keys=lambda: released.append(1)):
            desktop_guard.arm()
            csafety.reset_stop()
            got[0]()
        self.assertTrue(csafety.is_stopped())
        self.assertEqual(released, [1])
        csafety.reset_stop()

    def test_only_for_flows_that_touch_the_desktop(self):
        self.assertTrue(desktop_guard.needs_desktop([{"kind": "file.read"}, {"kind": "desktop.click"}]))
        self.assertTrue(desktop_guard.needs_desktop([{"kind": "plugin.call", "params": {"tool": "operate_computer"}}]))
        self.assertFalse(desktop_guard.needs_desktop([{"kind": "file.read"}, "坏数据", {"kind": "browser.click"}]))


if __name__ == "__main__":
    unittest.main()
