# -*- coding: utf-8 -*-
"""操作电脑·macOS 后端：点击 / 打字 / 切窗口发的到底是什么事件、权限和锁屏怎么拦、截图坐标对不对得上、认控件读了什么没读什么。

全部脱机：用假的系统接口记录「会发出什么」，绝不真动鼠标键盘。跑在 Mac 上时，再用真的系统接口把事件造出来、读回来核对
（只造不发），确认键码、标志位、文字这些数值系统真的认。
"""
import ctypes as C
import os
import plistlib
import sys
import tempfile
import types
import unittest
from unittest import mock

from owlagent_engine import (cexec, chotkey, cinput, cscreen, desktop_mac as M, desktop_mac_apps as apps,
                             desktop_mac_ax as ax, desktop_mac_events as ev, desktop_mac_input as mi, desktop_port as dp)
from owlagent_engine.desktop_port import Unavailable

VK_CTRL, VK_SHIFT, VK_CMD = 0x11, 0x10, cinput.VK_CMD


class FakeLibs:
    """假的系统接口：事件是一个 dict，发出去的按序记在 posted 里；光标跟着「移动 / 拖动」事件走。"""

    def __init__(self, cursor=(0, 0), stuck=False):
        self.posted, self.cursor, self.stuck, self.released = [], cursor, stuck, 0
        self._objs = {}

    def _new(self, **kw):
        n = len(self._objs) + 1
        self._objs[n] = kw
        return n

    def CGEventSourceCreate(self, _s): return 0
    def CGEventCreateMouseEvent(self, _s, kind, p, num): return self._new(kind=kind, x=p.x, y=p.y, num=num, flags=None, state=0)
    def CGEventCreateKeyboardEvent(self, _s, code, down): return self._new(kind="key", code=code, down=down, flags=0x20000000 | 0x00800000 * (code in (123, 124)))
    def CGEventCreateScrollWheelEvent2(self, _s, unit, n, v, h, _z): return self._new(kind="wheel", unit=unit, v=v, h=h)
    def CGEventSetIntegerValueField(self, e, _f, v): self._objs[e]["state"] = v
    def CGEventSetFlags(self, e, f): self._objs[e]["flags"] = f
    def CGEventGetFlags(self, e): return self._objs[e]["flags"]
    def CGEventKeyboardSetUnicodeString(self, e, n, arr): self._objs[e]["text"] = bytes(arr)[:n * 2].decode("utf-16-le")
    def CFRelease(self, _e): self.released += 1

    def CGEventPost(self, _tap, e):
        o = self._objs[e]
        self.posted.append(o)
        if o["kind"] in (5, 6, 7, 27) and not self.stuck:
            self.cursor = (round(o["x"]), round(o["y"]))


class _SinkCase(unittest.TestCase):
    def make(self, tis=None, **kw):
        L = FakeLibs(**kw)
        self.tis_calls = []

        def fake_tis(*args):
            self.tis_calls.append(args)
            return (tis or {"current": "layout com.apple.keylayout.ABC"}).get(args[0], "")
        for target, value in ((M, {"libs": lambda: L, "cursor_pos": lambda: L.cursor, "input_problem": lambda: "", "session_problem": lambda: ""}),
                              (mi, {"_tis": fake_tis})):
            p = mock.patch.multiple(target, **value)
            p.start()
            self.addCleanup(p.stop)
        sink = mi.MacSink()
        sink._poll_sleep = lambda s: None
        return sink, L


class TestMouse(_SinkCase):
    def test_move_then_click(self):
        s, L = self.make()
        s.move(300, 200)
        s.mouse_down("left")
        s.mouse_up("left")
        self.assertEqual([(o["kind"], o["x"], o["y"]) for o in L.posted], [(5, 300, 200), (1, 300, 200), (2, 300, 200)])
        self.assertEqual([o["state"] for o in L.posted[1:]], [1, 1])

    def test_double_click_marks_the_second_one(self):
        # 第二下不标「第 2 下」的话，程序只当成两次单击，文件打不开
        s, L = self.make()
        for _ in range(2):
            s.mouse_down("left")
            s.mouse_up("left")
        self.assertEqual([o["state"] for o in L.posted], [1, 1, 2, 2])

    def test_two_clicks_far_apart_are_not_a_double_click(self):
        s, L = self.make()
        s.mouse_down("left"); s.mouse_up("left")
        s.move(500, 500)
        s.mouse_down("left"); s.mouse_up("left")
        self.assertEqual([o["state"] for o in L.posted if o["kind"] in (1, 2)], [1, 1, 1, 1])

    def test_drag_sends_drag_events_with_steps_in_between(self):
        s, L = self.make(cursor=(10, 10))
        s.mouse_down("left")
        s.move(210, 110)
        s.mouse_up("left")
        mid = [o for o in L.posted if o["kind"] == 6]
        self.assertGreaterEqual(len(mid), 5, "一步跳到终点很多程序认不出是拖拽")
        self.assertFalse([o for o in L.posted if o["kind"] == 5], "按着键移动绝不能发普通移动事件")
        self.assertEqual((mid[-1]["x"], mid[-1]["y"]), (210, 110))

    def test_right_and_middle(self):
        s, L = self.make()
        for b in ("right", "middle"):
            s.mouse_down(b); s.mouse_up(b)
        self.assertEqual([(o["kind"], o["num"]) for o in L.posted], [(3, 1), (4, 1), (25, 2), (26, 2)])

    def test_dropped_move_is_an_error_not_a_blind_click(self):
        s, L = self.make(stuck=True)
        r = cexec.run_steps([("move", (300, 200)), ("mouse_down", "left"), ("mouse_up", "left")], sink=s)
        self.assertFalse(r["ok"])
        self.assertIn("没有移动到", r["error"])
        self.assertFalse([o for o in L.posted if o["kind"] in (1, 2)], "鼠标没到位就绝不点下去")

    def test_scroll_directions(self):
        s, L = self.make()
        for step in cinput.plan_scroll("up", 1) + cinput.plan_scroll("down", 2) + cinput.plan_scroll("right", 1):
            cexec._fire_one(step, s, 1.0)
        self.assertEqual([(o["v"], o["h"]) for o in L.posted], [(3, 0), (-6, 0), (0, -3)], "横向正负和 Windows 相反")


class TestKeyboard(_SinkCase):
    def test_combo_carries_flags_and_releases_clean(self):
        s, L = self.make()
        with mock.patch.object(dp, "platform_key", lambda: "mac"):
            steps, unknown = cinput.plan_hotkey("cmd+shift+z")
            self.assertEqual(unknown, [])
            self.assertTrue(cexec.run_steps(steps, sink=s)["ok"])
        got = [(o["code"], o["down"], o["flags"]) for o in L.posted]
        self.assertEqual(got, [(56, True, 0x20000), (55, True, 0x120000), (6, True, 0x120000), (6, False, 0x120000),
                               (55, False, 0x20000), (56, False, 0)])
        self.assertEqual(s._book()["keys"], [])

    def test_arrow_keeps_its_own_flags(self):
        s, L = self.make()
        s.key_down(VK_SHIFT); s.key_down(0x25); s.key_up(0x25); s.key_up(VK_SHIFT)
        self.assertEqual(L.posted[1]["flags"], 0x00800000 | 0x20000)

    def test_every_key_the_model_can_name_has_a_mac_key(self):
        missing = [n for n, vk in cinput._KEY_VK.items() if vk not in mi._VK_TO_MAC and vk < 0x84]
        self.assertEqual(missing, [])
        self.assertEqual(len({c for v, c in mi._VK_TO_MAC.items() if v not in (0x5B, VK_CMD)}),
                         len([v for v in mi._VK_TO_MAC if v not in (0x5B, VK_CMD)]), "两个不同的键映射到同一个键码，必有一个是错的")

    def test_type_chinese_emoji_and_newline(self):
        s, L = self.make()
        s.type_text("你😀\na")
        self.assertEqual([o.get("text") for o in L.posted if o["down"]], ["你", "😀", None, "a"], "表情的两半必须在同一个事件里")
        self.assertEqual([o["code"] for o in L.posted if "text" not in o], [36, 36], "换行按真回车键")

    def test_ime_is_switched_off_and_restored(self):
        s, L = self.make(tis={"current": "ime com.apple.inputmethod.SCIM.ITABC", "ascii": "ok", "select": "ok"})
        r = cexec.run_steps([("type_text", "你好 abc")], sink=s)
        self.assertTrue(r["ok"], r)
        self.assertEqual(self.tis_calls, [("current",), ("ascii",), ("select", "com.apple.inputmethod.SCIM.ITABC")])

    def test_ime_restored_even_when_a_later_step_fails(self):
        s, _L = self.make(tis={"current": "ime X", "ascii": "ok", "select": "ok"})
        self.assertFalse(cexec.run_steps([("type_text", "abc"), ("key_down", "没有这个键")], sink=s)["ok"])
        self.assertIn(("select", "X"), self.tis_calls)

    def test_ime_that_cannot_be_switched_is_reported(self):
        s, L = self.make(tis={"current": "ime X", "ascii": ""})
        r = cexec.run_steps([("type_text", "abc")], sink=s)
        self.assertFalse(r["ok"])
        self.assertIn("中文输入法", r["error"])
        self.assertEqual(L.posted, [], "英文会被输入法截走时一个字都不打")

    def test_pure_chinese_does_not_touch_the_ime(self):
        s, _L = self.make(tis={"current": "ime X"})
        s.type_text("你好，世界")
        self.assertEqual(self.tis_calls, [])

    def test_unknown_key_is_refused(self):
        s, L = self.make()
        with self.assertRaises(Unavailable):
            s.key_down(0x2C)
        self.assertEqual(L.posted, [])
        self.assertEqual(s._book()["keys"], [])

    def test_locking_the_screen_mid_drag_still_lets_go(self):
        """拖到一半屏幕锁了：锁屏时什么都不许按下去，但已经按着的键和鼠标必须松开，否则解锁后每次点击都带着 Control。"""
        s, L = self.make()
        s.key_down(VK_CTRL)
        s.mouse_down("left")
        with mock.patch.object(M, "session_problem", lambda: "屏幕现在锁着"):
            before = len(L.posted)
            for act in (lambda: s.key_down(0x41), lambda: s.mouse_down("left"), lambda: s.type_text("x"), lambda: s.move(9, 9), lambda: s.scroll(0, 120)):
                with self.assertRaises(Unavailable):
                    act()
            self.assertEqual(len(L.posted), before, "锁着屏，按下类的动作一个都不发")
            self.assertEqual(s.release_all(), 2)
        self.assertEqual([(o["kind"], o.get("code"), o.get("down"), o["flags"]) for o in L.posted[before:]], [("key", 59, False, 0), (2, None, None, 0)])
        self.assertEqual(s._book(), {"keys": [], "buttons": []})

    def test_nothing_was_pressed_so_nothing_is_lifted(self):
        """还没动过手（连权限都没核对过）时，抬起也照样先核对。"""
        s, L = self.make()
        with mock.patch.object(M, "input_problem", lambda: "还没有给「辅助功能」权限。"), self.assertRaises(Unavailable):
            s.key_up(VK_CTRL)
        self.assertEqual(L.posted, [])

    def test_release_all_after_emergency_stop(self):
        s, L = self.make()
        saf = types.SimpleNamespace(n=0, stop_reason=lambda: "停")
        saf.is_stopped = lambda: (setattr(saf, "n", saf.n + 1), saf.n > 2)[1]
        cexec.run_steps([("key_down", "ctrl"), ("mouse_down", "left"), ("move", (5, 5))], sink=s, safety=saf)
        self.assertEqual((L.posted[-2]["code"], L.posted[-2]["down"]), (59, False))
        self.assertEqual(L.posted[-1]["kind"], 2, "急停后按着的 Ctrl 和左键都要松开")


class TestPermissionGate(unittest.TestCase):
    def _run(self, locked=False, perms=None):
        L = FakeLibs()
        p = {"accessibility": True, "post": True, "screen": True, "input_monitoring": True, **(perms or {})}
        with mock.patch.multiple(M, libs=lambda: L, permissions=lambda: p, responsible_app=lambda: ("终端", "/System/终端.app"),
                                 session_state=lambda: {"gui": True, "locked": locked, "secure_pid": 0}):
            return cexec.run_steps([("move", (1, 1)), ("mouse_down", "left")], sink=mi.MacSink()), L

    def test_missing_accessibility_fires_nothing_and_says_where_to_go(self):
        for perms in ({"accessibility": False}, {"post": False}):
            r, L = self._run(perms=perms)
            self.assertFalse(r["ok"])
            self.assertEqual((r["fired"], L.posted), (0, []), "系统会静默丢弃，所以必须先查、一个都不发")
            for word in ("辅助功能", "隐私与安全性", "「终端」", "/System/终端.app", "重启"):
                self.assertIn(word, r["error"])

    def test_locked_screen_never_types_into_the_lock_window(self):
        r, L = self._run(locked=True)
        self.assertEqual((r["ok"], L.posted), (False, []))
        self.assertIn("锁着", r["error"])

    def test_status_for_every_permission_combination(self):
        for a in (True, False):
            for s in (True, False):
                for i in (True, False):
                    p = {"accessibility": a, "post": a, "screen": s, "input_monitoring": i}
                    with mock.patch.multiple(M, permissions=lambda: p, responsible_app=lambda: ("OwlAgent", ""), secure_input_note=lambda: "",
                                             session_state=lambda: {"gui": True, "locked": False, "secure_pid": 0}):
                        st = M.status()
                    self.assertEqual({k: v["ok"] for k, v in st["ready"].items()},
                                     {"see": s, "act": a, "elements": a, "panic": a, "record": a or i}, (a, s, i))
                    self.assertEqual([x["granted"] for x in st["permissions"]], [a, s, i])
                    for v in st["ready"].values():
                        self.assertEqual(v["ok"], not v["reason"])

    def test_status_never_asks_the_system_to_prompt(self):
        asked = []

        class Spy(FakeLibs):
            def __getattr__(self, name):
                if name.startswith("CGRequest") or name.endswith("WithOptions"):
                    asked.append(name)
                if name.startswith(("CGPreflight", "AXIsProcessTrusted")):
                    return lambda: False
                raise AttributeError(name)
        with mock.patch.multiple(M, libs=Spy, responsible_app=lambda: ("", ""), secure_input_note=lambda: "",
                                 session_state=lambda: {"gui": True, "locked": False, "secure_pid": 0}):
            self.assertFalse(M.status()["ready"]["act"]["ok"])
        self.assertEqual(asked, [])

    def test_ssh_session_has_no_desktop(self):
        with mock.patch.object(M, "session_state", lambda: {"gui": False, "locked": False, "secure_pid": 0}):
            self.assertIn("没有跑在登录桌面里", M.input_problem())


class TestWindowsAndMaximize(_SinkCase):
    WANT = (0, 30, 1920, 1000)

    def _max(self, before, after=None):
        s, _L = self.make()
        rects, moved = [before, after or self.WANT], []
        with mock.patch.multiple(ax, focused_window_id=lambda: 7, window_rect=lambda h: rects.pop(0),
                                 set_window_rect=lambda h, r: moved.append((h, r))), \
                mock.patch.object(M, "visible_frame", lambda x, y: self.WANT):
            s.maximize_window()
        return s, moved

    def test_maximize_only_when_needed(self):
        _s, moved = self._max((100, 100, 900, 700))
        self.assertEqual(moved, [(7, self.WANT)])
        for already in (self.WANT, (0, 32, 1918, 998), (0, 0, 1920, 1080)):
            _s, moved = self._max(already)
            self.assertEqual(moved, [], "已经铺满（或全屏）就一下都不动")

    def test_fixed_size_window_is_mentioned(self):
        s, _moved = self._max((100, 100, 500, 400), after=(0, 30, 400, 330))
        self.assertIn("大小有限制", s.notes[0])

    def test_no_foreground_raises(self):
        s, _L = self.make()
        with mock.patch.object(ax, "focused_window_id", lambda: None), self.assertRaises(RuntimeError):
            s.maximize_window()

    def test_never_types_when_window_did_not_come_forward(self):
        s, L = self.make()
        s._list_windows = lambda: [{"title": "微信", "process": "微信（WeChat）", "hwnd": 5}]
        with mock.patch.multiple(ax, activate=lambda h: None, focused_window_id=lambda: 99):
            r = cexec.run_steps([("focus_window", "微信"), ("type_text", "你好")], sink=s)
        self.assertFalse(r["ok"])
        self.assertEqual(L.posted, [])

    def test_launch_then_find_by_other_name(self):
        s, _L = self.make()
        opened = []
        with mock.patch.multiple(apps, find=lambda n: {"path": "/Applications/WeChat.app", "names": ["WeChat", "微信"]}, launch=opened.append):
            s.launch_app("微信")
        s._list_windows = lambda: [{"title": "Weixin", "process": "WeChat", "hwnd": 5}]
        self.assertEqual(s._resolve_window("微信"), 5, "窗口只挂着英文名，也要能按用户说的中文名找到")
        s.wait_window("微信", 0)
        with mock.patch.object(apps, "find", lambda n: None):
            r = cexec.run_steps(cinput.plan_open_app("没这个软件", platform="mac"), sink=s)
        self.assertIn("没有在「应用程序」里找到", r["error"])
        self.assertEqual(r["fired"], 0)


class TestForeground(unittest.TestCase):
    """焦点停在浮动面板（密码管理器的快速窗口）上时，它不在普通窗口列表里：要认出是哪个程序，不能拿后面的窗口顶替。"""

    NOTE = {"title": "记事", "process": "备忘录（Notes）", "hwnd": 5, "pid": 50, "visible": True}

    def _fg(self, focused=None, app_pid=0, trusted=True, info=(0, "", ""), why="", titles=None):
        with mock.patch.multiple(M, raw_windows=lambda: ([] if why else [dict(self.NOTE)], why), libs=lambda: types.SimpleNamespace(AXIsProcessTrusted=lambda: trusted),
                                 _window_info=lambda hwnd: info, _all_owners=lambda: [{"pid": 9, "owner": "别的"}, {"pid": 70, "owner": "密码"}],
                                 process_path=lambda pid: {70: "/Applications/1Password.app/Contents/MacOS/1Password", 50: "/x/Notes"}.get(pid, "")), \
                mock.patch.multiple(ax, focused_window_id=lambda: focused, focused_app_pid=lambda: app_pid, window_titles=lambda pid: titles or {}):
            return M.foreground()

    def test_floating_panel_is_recognised(self):
        from owlagent_engine import csafety
        for got in (self._fg(focused=77, info=(70, "密码", "")), self._fg(focused=77, app_pid=70), self._fg(app_pid=70)):
            self.assertEqual((got["process"], got["pid"]), ("密码（1Password）", 70), "翻译过的名字和可执行文件名都要带上")
            self.assertTrue(csafety.is_blocked_app(got["title"], got["process"])[0])
        self.assertEqual(self._fg(focused=77, info=(70, "密码", ""), titles={77: "快速访问"})["title"], "快速访问")

    def test_hotkey_into_the_panel_is_refused(self):
        from owlagent_engine import csafety, tools
        col = cexec.CollectorSink()
        panel = self._fg(focused=77, info=(70, "密码", ""))
        with mock.patch.object(cscreen, "list_windows", lambda: [dict(self.NOTE, z=0, index=1, bounds=[0, 0, 9, 9])]), mock.patch.object(cscreen, "foreground_window", lambda: panel), \
                mock.patch.object(tools, "_operate_sink", lambda *a, **k: col), mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), mock.patch.object(dp, "platform_key", lambda: "mac"):
            csafety.reset_stop()
            out = tools.tool_operate_computer({"action": "key", "keys": "enter"})
        self.assertTrue(out["side"]["error"])
        self.assertEqual(col.calls, [])

    def test_ordinary_windows_as_before(self):
        want = {k: self.NOTE[k] for k in ("title", "process", "hwnd", "pid")}
        self.assertEqual(self._fg(focused=5, info=(50, "备忘录", "记事")), want)
        self.assertEqual(self._fg(app_pid=50), want, "取不到焦点窗口，但知道是哪个程序：用它自己的窗口")
        self.assertEqual(self._fg(trusted=False), want, "没有辅助功能权限：退回最前面的普通窗口")
        self.assertEqual(self._fg(), want)
        self.assertEqual(self._fg(why="屏幕锁着"), {})


class TestScreenshotCoordinates(unittest.TestCase):
    def _img(self, w, h, color):
        from PIL import Image
        return Image.new("RGB", (w, h), color)

    def test_retina_capture_is_scaled_back_to_points(self):
        from owlagent_engine import operate
        for pts in ((1440, 900), (1512, 982), (1728, 1117), (2560, 1440)):
            img = M.stitch([((0, 0, *pts), self._img(pts[0] * 2, pts[1] * 2, "white"))])
            self.assertEqual(img.size, pts)
            # 模型在缩略图上量到的位置，换算回来要落在真实位置 1 个点以内
            scale = operate._screenshot_scale(*pts)
            shown = (round(pts[0] / scale), round(pts[1] / scale))
            for fx, fy in ((0.1, 0.2), (0.5, 0.5), (0.93, 0.97)):
                px, py = round(shown[0] * fx), round(shown[1] * fy)
                got = operate._scale_screenshot_coords({"x": px, "y": py}, scale, *pts)
                self.assertLessEqual(abs(got["x"] - px * pts[0] / shown[0]), 1.0)
                self.assertLessEqual(abs(got["y"] - py * pts[1] / shown[1]), 1.0)

    def test_second_screen_on_the_left(self):
        main, left = (0, 0, 100, 60), (-80, 10, 0, 50)
        img = M.stitch([(main, self._img(200, 120, "red")), (left, self._img(80, 40, "blue"))])
        self.assertEqual(img.size, cscreen.compute_virtual_bounds([main, left])[2:])
        self.assertEqual(img.getpixel((5, 15)), (0, 0, 255), "左边那块屏的画面在最左侧")
        self.assertEqual(img.getpixel((85, 5)), (255, 0, 0))
        self.assertEqual(img.getpixel((5, 2)), (0, 0, 0), "两块屏高低错开的地方是空的")

    def test_mixed_up_displays_are_refused(self):
        with self.assertRaises(Unavailable):
            M.stitch([((0, 0, 100, 60), self._img(60, 100, "red")), ((100, 0, 160, 100), self._img(100, 60, "blue"))])

    def test_no_permission_or_dark_screen(self):
        for patch, word in (({"session_problem": lambda: "", "permission_problem": lambda n: "还没有给“录屏”权限"}, "录屏"),
                            ({"session_problem": lambda: "", "permission_problem": lambda n: "", "displays": lambda: []}, "休眠")):
            ran = []
            with mock.patch.multiple(M, _screencapture=lambda *a: ran.append(a), **patch), \
                    mock.patch.object(dp, "platform_key", lambda: "mac"):
                r = cscreen.capture_screen()
            self.assertFalse(r["ok"])
            self.assertIn(word, r["error"])
            self.assertEqual(ran, [], "没权限时连截屏命令都不跑，免得弹窗或截出一张只有壁纸的图")


# ───────────────────────────── 认控件：假的控件树 ─────────────────────────────
def _node(role, *kids, sub="", rect=(0, 0, 10, 10), title=None, value=None, desc=None):
    return {"role": role, "sub": sub, "rect": rect, "title": title, "value": value, "desc": desc, "kids": list(kids)}


class TestElements(unittest.TestCase):
    def _walk(self, root, max_nodes=4000):
        self.value_reads = []

        def name(el, role):
            if role in ("AXStaticText", "AXHeading"):
                self.value_reads.append(el["role"])
                return el["value"] or ""
            return el["title"] or el["desc"] or ""
        with mock.patch.multiple(ax, _snapshot=lambda el: (el["role"], el["sub"], el["rect"], el["title"] or el["desc"] or "", el["kids"], None),
                                 _name=name, _rect=lambda el: el["rect"], libs=lambda: None):
            return ax._walk(root, max_nodes)

    def test_roles_names_and_secrets(self):
        secret = _node("AXTextField", _node("AXStaticText", value="hunter2"), sub="AXSecureTextField", title="密码")
        plain = _node("AXTextField", _node("AXStaticText", value="我正在打的字"), title="搜索")
        row = _node("AXRow", _node("AXCell", _node("AXStaticText", value="张三"), _node("AXStaticText", value="在吗")))
        btn = _node("AXButton", title="发送")
        items = self._walk(_node("AXWindow", btn, secret, plain, row, rect=(0, 0, 500, 500)))
        by = [(i["control_type"], i["name"], i["password"]) for i in items]
        self.assertIn((50000, "发送", False), by)
        self.assertIn((50004, "", True), by)
        self.assertIn((50004, "", False), by)
        self.assertIn((50007, "张三", False), by, "一行自己没名字时用里面第一段文字")
        everything = repr(items)
        self.assertNotIn("hunter2", everything)
        self.assertNotIn("我正在打的字", everything, "输入框里的内容一个字都不许带出来")

    def test_shaped_like_other_platforms(self):
        from owlagent_engine import celement
        items = ax._strip(self._walk(_node("AXWindow", _node("AXButton", title="保存", rect=(10, 20, 110, 50)), rect=(0, 0, 500, 500))))
        got = celement.shape_accessible(items)["elements"]
        self.assertEqual([(e["type"], e["name"], e["center"]) for e in got], [("button", "保存", [60, 35])])

    def test_offscreen_rows_and_caps(self):
        rows = [_node("AXRow", _node("AXStaticText", value=str(i)), rect=(0, i * 20, 100, i * 20 + 20)) for i in range(500)]
        items = self._walk(_node("AXWindow", *rows, rect=(0, 0, 100, 100)))
        self.assertLessEqual(len([i for i in items if i["control_type"] == 50007]), 6, "滚到窗口外面的行不列")
        deep = _node("AXGroup", rect=(0, 0, 50, 50))
        for _ in range(200):
            deep = _node("AXGroup", deep, rect=(0, 0, 50, 50))
        self.assertEqual(self._walk(deep), [], "再深也要能停下来")
        many = [_node("AXButton", title="b") for _ in range(50)]
        self.assertLessEqual(len(self._walk(_node("AXWindow", *many, rect=(0, 0, 500, 500)), max_nodes=10)), 10)

    def test_role_table(self):
        from owlagent_engine import celement
        for role, want in (("AXButton", "button"), ("AXCheckBox", "checkbox"), ("AXRadioButton", "radio"), ("AXPopUpButton", "combobox"),
                           ("AXTextField", "edit"), ("AXTextArea", "edit"), ("AXLink", "link"), ("AXStaticText", "label"),
                           ("AXRow", "listitem"), ("AXMenuItem", "menuitem"), ("AXSlider", "slider"), ("AXGroup", "other")):
            self.assertEqual(celement.classify_uia(ax.uia_type(role))[0], want, role)
        self.assertEqual(celement.classify_uia(ax.uia_type("AXRadioButton", "AXTabButton"))[0], "tab")

    def test_permission_reason_is_passed_through(self):
        from owlagent_engine import celement
        with mock.patch.object(dp, "platform_key", lambda: "mac"), mock.patch.object(ax, "permission_problem", lambda n: "还没有给「辅助功能」权限。"), \
                mock.patch.object(sys, "platform", "darwin"):
            for note in (celement.list_elements(5)["note"], celement.read_screen_text(5)["note"], celement.read_chat(5)["note"]):
                self.assertIn("辅助功能", note)
                self.assertIn("observe_screen", note)
                self.assertNotIn("自绘", note, "没权限不能说成「这个窗口是自绘界面」")


class TestFindApp(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)

    def _app(self, stem, name, zh=None, folder=""):
        res = os.path.join(self._tmp.name, folder, stem + ".app", "Contents", "Resources")
        os.makedirs(res)
        with open(os.path.join(res, "..", "Info.plist"), "wb") as f:
            plistlib.dump({"CFBundleName": name}, f)
        if zh:
            os.makedirs(os.path.join(res, "zh-Hans.lproj"))
            with open(os.path.join(res, "zh-Hans.lproj", "InfoPlist.strings"), "w", encoding="utf-16") as f:
                f.write('/* 名字 */\n"CFBundleDisplayName" = "%s";\n' % zh)

    def find(self, name):
        with mock.patch.object(apps, "_FINDER", "/不存在"):
            r = apps.find(name, roots=(self._tmp.name,))
        return r and os.path.basename(r["path"])

    def test_by_chinese_english_and_subfolder(self):
        self._app("WeChat", "WeChat", "微信")
        self._app("WeCom", "WeCom", "企业微信", folder="腾讯")
        self.assertEqual(self.find("微信"), "WeChat.app", "完全一致优先，绝不开成企业微信")
        self.assertEqual(self.find("企业微信"), "WeCom.app")
        self.assertEqual(self.find("wechat.app"), "WeChat.app")
        self.assertIsNone(self.find("we"), "对得上两个就不猜")
        self.assertIsNone(self.find("钉钉"))
        self.assertIsNone(self.find(""))

    def test_name_never_becomes_a_command_argument(self):
        self._app("Notes", "Notes")
        ran = []
        with mock.patch.object(apps.subprocess, "run", lambda cmd, **k: ran.append(cmd) or types.SimpleNamespace(returncode=0, stderr="")):
            apps.launch({"path": "/Applications/A B.app", "names": ["A B"]})
        self.assertEqual(ran, [["/usr/bin/open", "/Applications/A B.app"]])
        for bad in ('-a Terminal"; rm -rf ~', "--args", "; ls"):
            self.assertIsNone(self.find(bad))


class TestPanicTap(unittest.TestCase):
    def _tap(self, code, flags, repeat=0):
        L = types.SimpleNamespace(CGEventGetFlags=lambda e: flags, CGEventGetIntegerValueField=lambda e, f: {9: code, 8: repeat}[f])
        t = ev.PanicTap()
        with mock.patch.object(M, "libs", lambda: L):
            return t._on_event(10, 1), t._pressed

    def test_only_the_exact_combo(self):
        ctrl, alt, cmd = 0x40000, 0x80000, 0x100000
        self.assertEqual(self._tap(53, ctrl | alt), (True, 1))
        self.assertEqual(self._tap(53, ctrl | alt, repeat=1), (True, 0), "按住不放只算一次")
        self.assertEqual(self._tap(53, cmd | alt), (False, 0), "Command+Option+Esc 是系统的强制退出，不许抢")
        self.assertEqual(self._tap(53, ctrl | alt | cmd), (False, 0))
        self.assertEqual(self._tap(0, ctrl | alt), (False, 0))

    def test_reenabled_after_the_system_disables_it(self):
        calls = []
        L = types.SimpleNamespace(CGEventTapEnable=lambda tap, on: calls.append(on))
        t = ev._Tap([10], lambda k, e: True, False)
        with mock.patch.object(M, "libs", lambda: L):
            self.assertEqual(t._call(None, 0xFFFFFFFE, 123, None), 123)
        self.assertEqual(calls, [True], "监听被系统停掉后不重新启用，急停就悄悄失灵了")

    def test_same_thread_contract_as_windows(self):
        class Fake(ev.PanicTap):
            def register_hotkey(self): return True
            def unregister_hotkey(self): self.gone = True
        api, hits = Fake(), []
        api._tap = types.SimpleNamespace(pump=lambda s: api._quit.wait(0.01), wake=lambda: None)
        h = chotkey.install_panic_hotkey(lambda: hits.append(1), api=api)
        api._pressed = 1
        for _ in range(200):
            if hits:
                break
            api._quit.wait(0.01)
        h.uninstall()
        self.assertEqual(hits, [1])
        self.assertTrue(api.gone)



class TestAgainstTheRealSystem(unittest.TestCase):
    """跑在 Mac 上时用真的系统接口核对（只造事件、只查询，一个都不发出去）；在别的系统上核对它会如实拒绝。"""

    def setUp(self):
        if sys.platform != "darwin":
            with self.assertRaises(Unavailable):
                M._Libs()

    def test_events_read_back_as_intended(self):
        if sys.platform != "darwin":
            return
        L, seen = M.libs(), []

        class NoPost:
            def __getattr__(self, name):
                return getattr(L, name)

            def CGEventPost(self, _tap, e):
                buf, n = (C.c_uint16 * 8)(), C.c_ulong()
                L.CGEventKeyboardGetUnicodeString(e, 8, C.byref(n), buf)
                seen.append({"type": L.CGEventGetType(e), "flags": L.CGEventGetFlags(e), "code": L.CGEventGetIntegerValueField(e, 9),
                             "state": L.CGEventGetIntegerValueField(e, 1), "text": bytes(buf)[:n.value * 2].decode("utf-16-le"),
                             "wheel": (L.CGEventGetIntegerValueField(e, 11), L.CGEventGetIntegerValueField(e, 12))})
        with mock.patch.multiple(M, libs=lambda: fake, input_problem=lambda: "", session_problem=lambda: "", cursor_pos=lambda: (40, 50)), \
                mock.patch.object(mi, "_tis", lambda *a: "layout x"), mock.patch.object(dp, "platform_key", lambda: "mac"):
            fake = NoPost()
            s = mi.MacSink()
            s._poll_sleep = lambda _s: None
            s.key_down(VK_CMD); s.key_down(0x56); s.key_up(0x56); s.key_up(VK_CMD)
            s.type_text("好😀")
            s.mouse_down("left"); s.mouse_up("left"); s.mouse_down("left"); s.mouse_up("left")
            s.scroll(120, -120)
        self.assertEqual([e["type"] for e in seen[:4]], [12, 10, 11, 12], "修饰键是「标志变化」事件，字母键是按下 / 抬起")
        self.assertTrue(seen[1]["flags"] & 0x100000 and seen[1]["code"] == 9)
        self.assertFalse(seen[3]["flags"] & 0x100000, "松开后标志要清掉")
        self.assertEqual([e["text"] for e in seen[4:8]], ["好", "好", "😀", "😀"])
        self.assertEqual([(e["type"], e["state"]) for e in seen[8:12]], [(1, 1), (2, 1), (1, 2), (2, 2)])
        self.assertEqual((seen[12]["type"], seen[12]["wheel"]), (22, (-3, -3)))

    def test_recorder_reads_real_key_events(self):
        if sys.platform != "darwin":
            return
        L = M.libs()
        tap = ev.RecorderTap()
        for code, flags in ((0, 0), (9, 0x100000), (36, 0), (51, 0), (123, 0x20000), (0, 0x40000)):
            e = L.CGEventCreateKeyboardEvent(None, code, True)
            L.CGEventSetFlags(e, flags)
            tap._on_event(10, e)
            L.CFRelease(e)
        got = [(e["name"], e["mods"]) for e in tap.poll()]
        self.assertEqual(got, [("a", []), ("v", ["cmd"]), ("enter", []), ("backspace", []), ("left", ["shift"]), ("a", ["control"])])

    def test_queries_work_without_any_permission(self):
        if sys.platform != "darwin":
            return
        with M._Owned(M.cfstr("中文 😀 abc")) as r:
            self.assertEqual(M.to_py(r), "中文 😀 abc")
        self.assertEqual(set(M.permissions()), {"accessibility", "post", "screen", "input_monitoring"})
        self.assertIsInstance(M.session_state()["locked"], bool)
        self.assertEqual(os.path.realpath(M.process_path(os.getpid())).split("/")[-1][:6].lower(), "python")
        for w in M.raw_windows()[0]:
            self.assertTrue(w["title"] and w["process"])
            self.assertEqual(M.window_pid(w["hwnd"]), w["pid"])
        self.assertEqual(M.window_pid(0x7FFFFFF0), 0)
        self.assertEqual(M._window_info(0x7FFFFFF0), (0, "", ""))
        self.assertIsInstance(M._all_owners(), list)
        self.assertIsInstance(ax.focused_app_pid(), int)
        self.assertIn(mi._tis("current").split(" ")[0], ("layout", "ime"))

    def test_finds_system_apps_by_chinese_name(self):
        if sys.platform != "darwin":
            return
        self.assertEqual(os.path.basename(apps.find("计算器")["path"]), "Calculator.app")
        self.assertEqual(os.path.basename(apps.find("访达")["path"]), "Finder.app")


if __name__ == "__main__":
    unittest.main()
