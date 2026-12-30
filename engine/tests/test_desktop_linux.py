# -*- coding: utf-8 -*-
"""操作电脑·Linux 后端：会话判定、X11 执行层发的按键和鼠标、借键位打中文、认控件、开软件、急停与录制。

全部脱机：X 服务器、无障碍总线都用假的，记录「会发出什么」。真实 X11 上的运行另用 tools/desktop_smoke.py。
"""
import os
import tempfile
import types
import unittest
from unittest import mock

from owlagent_engine import (cexec, chotkey, cinput, desktop_linux as X, desktop_linux_apps as apps,
                             desktop_linux_atspi as at, desktop_linux_input as li, desktop_port as dp)
from owlagent_engine.desktop_port import Unavailable


class TestSession(unittest.TestCase):
    def test_kinds(self):
        for env, want in (({"DISPLAY": ":0"}, "x11"), ({"DISPLAY": ":0", "XDG_SESSION_TYPE": "x11"}, "x11"),
                          ({"DISPLAY": ":0", "WAYLAND_DISPLAY": "wayland-0"}, "wayland"),
                          ({"DISPLAY": ":0", "XDG_SESSION_TYPE": "wayland"}, "wayland"), ({}, "headless"),
                          ({"DISPLAY": ":9", "XDG_SESSION_TYPE": "wayland", "OWLAGENT_DESKTOP_SESSION": "x11"}, "x11")):
            self.assertEqual(X.session_kind(env), want, env)

    def test_wayland_never_pretends(self):
        with mock.patch.object(X, "session_kind", lambda env=None: "wayland"), mock.patch.object(X.shutil, "which", lambda t: None), \
                mock.patch.object(dp, "platform_key", lambda: "linux"):
            r = cexec.run_steps([("move", (1, 1)), ("mouse_down", "left")], sink=cexec.real_sink())
            self.assertEqual((r["ok"], r["fired"]), (False, 0))
            self.assertIn("Wayland", r["error"])
            self.assertIn("X11", r["error"], "要给出改用 X11 会话登录的办法")
            self.assertEqual(X.raw_windows()[0], [])
            self.assertIn("Wayland", X.raw_windows()[1])
            st = X.status()
            self.assertEqual({k for k, v in st["ready"].items() if v["ok"]}, set())
            h = chotkey.install_panic_hotkey(lambda: None)
            self.assertFalse(h.ok)
            with self.assertRaises(Unavailable):
                li.RecorderKeys().start()

    def test_black_wayland_screenshot_is_a_failure(self):
        from PIL import Image

        def shoot(color):
            def run(cmd, **_k):
                Image.new("RGB", (40, 30), color).save(cmd[-1])
            return run
        with mock.patch.object(X, "session_kind", lambda env=None: "wayland"), \
                mock.patch.object(X.shutil, "which", lambda t: "/usr/bin/grim" if t == "grim" else None):
            with mock.patch.object(X.subprocess, "run", shoot("black")), self.assertRaises(Unavailable):
                X.capture()
            with mock.patch.object(X.subprocess, "run", shoot("white")):
                self.assertEqual(X.capture().size, (40, 30))
                self.assertEqual(X.capture((5, 5, 15, 25)).size, (10, 20))

    def test_missing_library_names_the_package(self):
        with mock.patch.dict(X._libs_cache, clear=True), mock.patch.object(X.C, "CDLL", mock.Mock(side_effect=OSError("no"))):
            with self.assertRaises(Unavailable) as c:
                X._load("Xtst", X._XTST_SIGS)
        self.assertIn("libxtst6", str(c.exception))


# ───────────────────────────── 假键盘和假 X 服务器 ─────────────────────────────
class FakeKb:
    """美式键盘的一小块：键位 → (不按 Shift 的键符, 按 Shift 的键符)。空的键位可以借来映射别的字。"""

    def __init__(self, spare=3, caps=False):
        self.map = {37: (li._CTRL, 0), 50: (li._SHIFT, 0), 64: (li._ALT, 0), 133: (li._SUPER, 0), 66: (li._CAPS, 0),
                    36: (0xFF0D, 0), 23: (0xFF09, 0), 9: (0xFF1B, 0), 22: (0xFF08, 0), 113: (0xFF51, 0),
                    38: (ord("a"), ord("A")), 54: (ord("c"), ord("C")), 55: (ord("v"), ord("V")), 10: (ord("1"), ord("!"))}
        self.free = list(range(200, 200 + spare))
        self.map.update({c: (0, 0) for c in self.free})
        self.d, self.root, self.x, self.caps = 1, 1, self, caps
        self.at, self.mask, self.sent, self.remaps, self.props = (0, 0), 0, [], [], {}
        self.buttons = {1: 1, 2: 2, 3: 3}

    def pointer(self): return (*self.at, self.mask | (2 if self.caps else 0))
    def sym(self, code, level): return self.map.get(code, (0, 0))[level]
    def button_map(self): return self.buttons
    code_for = li._Keyboard.code_for
    def XSync(self, *_a): pass
    def XKeysymToKeycode(self, _d, s): return next((c for c, v in self.map.items() if s in v), 0)
    def atom(self, n): return n
    def prop(self, _w, n): return self.props.get(n)

    def XChangeKeyboardMapping(self, _d, code, per, syms, n):
        assert (per, n) == (2, 1)
        self.map[code] = (syms[0], syms[1])
        self.remaps.append((code, syms[0]))


class FakeXt:
    """假 XTest：把按下的键按「当时的映射」翻译成字，记进 kb.sent。"""

    def __init__(self, kb): self.kb = kb

    def XTestFakeMotionEvent(self, _d, _s, x, y, _t):
        self.kb.at = (x, y)
        self.kb.sent.append(("move", x, y))
        return 1

    def XTestFakeButtonEvent(self, _d, n, down, _t):
        self.kb.sent.append(("btn", n, down))
        return 1

    def XTestFakeKeyEvent(self, _d, code, down, _t):
        self.kb.sent.append(("key", self.kb.map[code][0], down))
        if code == 66 and down:
            self.kb.caps = not self.kb.caps
        return 1


def make_sink(**kw):
    s = li.X11Sink()
    s._kb = FakeKb(**kw)
    s._xt = FakeXt(s._kb)
    s._poll_sleep = lambda _s: None
    s._find_spare = lambda: list(s._kb.free)
    return s, s._kb


def typed(kb):
    """把记录还原成目标程序会收到的文字。"""
    out, shift = "", False
    for e in kb.sent:
        if e[0] != "key":
            continue
        if e[1] == li._SHIFT:
            shift = bool(e[2])
        elif e[2] and li.char_of(e[1]):
            out += {"1": "!"}.get(li.char_of(e[1]), li.char_of(e[1]).upper()) if shift else li.char_of(e[1])
        elif e[2] and e[1] == 0xFF0D:
            out += "\n"
    return out


@mock.patch.object(li, "_ime_state", lambda: None)
class TestX11Sink(unittest.TestCase):
    def test_types_ascii_shift_chinese_emoji(self):
        s, kb = make_sink()
        r = cexec.run_steps([("type_text", "aA1!\n你好😀")], sink=s)
        self.assertTrue(r["ok"], r)
        self.assertEqual(typed(kb), "aA1!\n你好😀")

    def test_borrowed_keys_are_always_given_back(self):
        for steps, ok in (([("type_text", "你好")], True), ([("type_text", "你好"), ("key_down", "没有这个键")], False)):
            s, kb = make_sink()
            self.assertEqual(cexec.run_steps(steps, sink=s)["ok"], ok)
            self.assertTrue(all(kb.map[c] == (0, 0) for c in kb.free), "借来的键位没还，用户的键盘就多出几个怪键")

    def test_given_back_on_emergency_release_too(self):
        s, kb = make_sink()
        s.type_text("你")
        self.assertNotEqual(kb.map[200], (0, 0))
        s.release_all()
        self.assertEqual(kb.map[200], (0, 0))

    def test_more_characters_than_spare_keys(self):
        s, kb = make_sink(spare=2)
        s.type_text("春眠不觉晓处处闻啼鸟")
        self.assertEqual(typed(kb), "春眠不觉晓处处闻啼鸟")

    def test_no_spare_key_is_reported(self):
        s, kb = make_sink(spare=0)
        r = cexec.run_steps([("type_text", "你")], sink=s)
        self.assertFalse(r["ok"])
        self.assertIn("空闲键位", r["error"])

    def test_caps_lock_off_while_typing_then_back_on(self):
        s, kb = make_sink(caps=True)
        states = []
        s._send, orig = (lambda c, d: (states.append(kb.caps) if c == 38 else None, orig(c, d))), s._send
        cexec.run_steps([("type_text", "a")], sink=s)
        self.assertEqual(set(states), {False})
        self.assertTrue(kb.caps, "打完要把大写锁定恢复原样")

    def test_combo_mouse_and_scroll(self):
        s, kb = make_sink()
        steps = cinput.plan_hotkey("ctrl+shift+v")[0] + cinput.plan_scroll("up", 2) + cinput.plan_scroll("right", 1)
        self.assertTrue(cexec.run_steps(steps, sink=s)["ok"])
        self.assertEqual([e for e in kb.sent if e[0] == "key"],
                         [("key", li._CTRL, 1), ("key", li._SHIFT, 1), ("key", ord("v"), 1), ("key", ord("v"), 0),
                          ("key", li._SHIFT, 0), ("key", li._CTRL, 0)])
        self.assertEqual([e[1] for e in kb.sent if e[0] == "btn" and e[2]], [4, 4, 7])

    def test_drag_has_steps_and_move_is_checked(self):
        s, kb = make_sink()
        s.mouse_down("left"); s.move(100, 50); s.mouse_up("left")
        self.assertGreaterEqual(len([e for e in kb.sent if e[0] == "move"]), 5)
        self.assertEqual(kb.at, (100, 50))
        s._xt.XTestFakeMotionEvent = lambda *a: 1
        r = cexec.run_steps([("move", (7, 7)), ("mouse_down", "left")], sink=s)
        self.assertEqual((r["ok"], r["fired"]), (False, 0))

    def test_every_key_the_model_can_name_is_mapped(self):
        self.assertEqual([n for n, vk in cinput._KEY_VK.items() if vk not in li._VK_TO_KEYSYM], [])

    def test_maximize_adds_state_only_when_missing(self):
        V, H = "_NET_WM_STATE_MAXIMIZED_VERT", "_NET_WM_STATE_MAXIMIZED_HORZ"
        for state, want in (([V, H], 0), (["_NET_WM_STATE_FULLSCREEN"], 0), ([V], 1)):
            s, kb = make_sink()
            sent = []
            kb.props = {"_NET_WM_STATE": list(state), "_NET_ACTIVE_WINDOW": [9]}
            kb.message = lambda w, n, *d: (sent.append((w, n, d)), kb.props.update(_NET_WM_STATE=[V, H]))
            with mock.patch.object(li, "active_window", lambda k: 9):
                s.maximize_window()
            self.assertEqual(len(sent), want, state)
            if sent:
                self.assertEqual(sent[0][2][0], 1, "只许「加上」，不许「切换」——切换会把已最大化的窗口还原")


class TestOneConnection(unittest.TestCase):
    """X 服务器缺省只给 256 个名额：每次操作都新开一条又不关，一百多步之后谁都开不了新窗口。"""

    def setUp(self):
        self.opened, self.closed, self.xtest = [], [], 1
        case = self

        class Kb(FakeKb):
            def __init__(self):
                super().__init__()
                case.opened.append(self)

            def close(self): case.closed.append(self)

        def load(_name, _sigs):
            xt = FakeXt(self.opened[-1])
            xt.XTestQueryExtension = lambda *a: self.xtest
            return xt
        for target, name, value in ((li, "_Keyboard", Kb), (li, "_load", load), (li, "session_problem", lambda: ""), (li, "_ime_state", lambda: None)):
            p = mock.patch.object(target, name, value)
            p.start()
            self.addCleanup(p.stop)
        shared = mock.patch.dict(li._shared, clear=True)
        shared.start()
        self.addCleanup(shared.stop)

    def _act(self):
        s = li.X11Sink()
        s._poll_sleep = lambda _s: None
        return cexec.run_steps([("move", (3, 4)), ("mouse_down", "left"), ("mouse_up", "left")], sink=s)

    def test_many_actions_share_one(self):
        for _ in range(5):
            self.assertTrue(self._act()["ok"])
        self.assertEqual((len(self.opened), self.closed), (1, []), "急停线程可能同时在用，不能关")

    def test_created_once_even_when_threads_race(self):
        import threading
        threads = [threading.Thread(target=self._act) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(self.opened), 1)

    def test_refused_xtest_does_not_leak(self):
        self.xtest = 0
        for _ in range(3):
            self.assertIn("XTEST", self._act()["error"])
        self.assertEqual(len(self.opened), 3)
        self.assertEqual(self.closed, self.opened, "没用上的连接要还掉")

    def test_session_is_checked_every_time(self):
        self.assertTrue(self._act()["ok"])
        with mock.patch.object(li, "session_problem", lambda: "没有图形桌面"):
            self.assertIn("没有图形桌面", self._act()["error"])

    def test_query_connection_goes_away_with_its_thread(self):
        """查窗口、看屏幕常在临时线程里跑：线程结束，它那条连接也要关。"""
        import gc
        import threading
        opened, closed = [], []
        x = types.SimpleNamespace(XOpenDisplay=lambda _n: opened.append(1) or len(opened), XDefaultRootWindow=lambda d: 1, XCloseDisplay=closed.append)
        with mock.patch.object(X, "session_problem", lambda what="": ""), mock.patch.object(X, "_load", lambda n, s: x):
            for _ in range(3):
                t = threading.Thread(target=lambda: (X.conn(), X.conn()))
                t.start()
                t.join()
            gc.collect()
        self.assertEqual((len(opened), sorted(closed)), (3, [1, 2, 3]))


class TestIme(unittest.TestCase):
    def test_switch_off_type_switch_back(self):
        ran = []
        with mock.patch.object(li, "_ime_state", lambda: (True, ["fcitx5-remote", "-c"], ["fcitx5-remote", "-o"])), \
                mock.patch.object(li, "_run", lambda cmd: ran.append(list(cmd)) or ""):
            s, _kb = make_sink()
            self.assertTrue(cexec.run_steps([("type_text", "a"), ("type_text", "c")], sink=s)["ok"])
        self.assertEqual(ran, [["fcitx5-remote", "-c"], ["fcitx5-remote", "-o"]])

    def test_reported_when_it_cannot_be_switched(self):
        with mock.patch.object(li, "_ime_state", lambda: (True, ["x"], ["y"])), mock.patch.object(li, "_run", lambda cmd: None):
            s, kb = make_sink()
            r = cexec.run_steps([("type_text", "a")], sink=s)
        self.assertIn("中文输入法", r["error"])
        self.assertEqual(kb.sent, [])

    def test_state_from_ibus_and_fcitx(self):
        for tool, out, want in (("ibus", "libpinyin", True), ("ibus", "xkb:us::eng", False), ("fcitx5-remote", "2", True), ("fcitx5-remote", "1", False)):
            with mock.patch.object(li.shutil, "which", lambda t, _k=tool: t == _k), mock.patch.object(li, "_run", lambda cmd, _o=out: _o):
                self.assertEqual(li.ime_open(), want, (tool, out))
        with mock.patch.object(li.shutil, "which", lambda t: None):
            self.assertIsNone(li.ime_open())


class TestPanicAndRecorder(unittest.TestCase):
    def test_panic_fires_once_per_press(self):
        down, up = li._KEY_PRESS, li._KEY_RELEASE
        combo = [(down, 37), (down, 64), (down, 9)]
        p, kb = li.PanicKeys(), self._listener([combo + [(down, 9), (down, 38), (up, 38), (up, 9), (down, 9)], [(up, 37), (down, 38)]])
        p._codes, p._kb = [{37, 105}, {64, 108}, {9}], kb
        p._quit = types.SimpleNamespace(is_set=lambda: not kb.batches)
        got = 0
        while p.get_message() is not None:
            got += 1
        self.assertEqual(got, 2, "按住不放只算一次，松开再按算第二次；按着时又按了别的键不算")

    def _listener(self, batches, really_down=lambda: set()):
        """不连 X 服务器的监听：每次等待取一批事件。"""
        kb = li._Listener.__new__(li._Listener)
        kb.batches, kb.down, kb.pressed, kb.close = [iter(b) for b in batches], set(), really_down, lambda: None

        def read(_seconds):
            while kb.batches:
                for one in kb.batches[0]:
                    yield one
                kb.batches.pop(0)
                return
        kb._read = read
        return kb

    def test_missed_release_is_dropped_when_idle(self):
        """切走控制台时收不到松开：Ctrl 不能一直算按着，不然以后录到的每个键都带 Ctrl。"""
        kb = self._listener([[(li._KEY_PRESS, 37)], [], [(li._KEY_PRESS, 38)]])
        self.assertEqual([list(kb.presses(0)) for _ in range(3)], [[("key", 37)], [], [("key", 38)]])
        self.assertEqual(kb.down, {38})

    def _step(self, down, before=(), caps=False, button=0):
        r, kb = li.RecorderKeys(), FakeKb(caps=caps)
        kb.at, kb.down = (30, 40), set(down)
        for code in [button] if button else sorted(set(down) - set(before)):
            r.note(kb, "button" if button else "key", code)
        return r.poll()

    def test_recorder_events(self):
        self.assertEqual([(e["name"], e["char"], e["mods"]) for e in self._step({38})], [("a", "a", [])])
        self.assertEqual([(e["char"]) for e in self._step({38, 50}, before={50})], ["A"])
        self.assertEqual([(e["char"]) for e in self._step({38}, caps=True)], ["A"], "大写锁定开着录到的就是大写")
        self.assertEqual([(e["char"]) for e in self._step({10, 50}, before={50}, caps=True)], ["!"], "大写锁定不影响数字键")
        self.assertEqual([(e["name"], e["mods"]) for e in self._step({55, 37}, before={37})], [("v", ["ctrl"])])
        self.assertEqual([(e["name"], e["char"]) for e in self._step({36})], [("enter", "")])
        self.assertEqual([(e["button"], e["x"], e["y"]) for e in self._step(set(), button=3)], [("right", 30, 40)])
        self.assertEqual(self._step(set(), button=4), [], "滚轮不录")

    def test_button_map_is_read_after_the_call_fills_it(self):
        def fill(_d, buf, _size):
            buf[0], buf[1], buf[2] = b"\x03", b"\x02", b"\x01"
            return 3
        kb = li._Keyboard.__new__(li._Keyboard)
        kb.d, kb.x = 1, types.SimpleNamespace(XGetPointerMapping=fill)
        self.assertEqual(kb.button_map(), {1: 3, 2: 2, 3: 1})

    def test_left_handed_mouse(self):
        """左右键对调过：录到的是用户当什么键用，回放时发的键到了程序那里也还是那个键。"""
        r, kb = li.RecorderKeys(), FakeKb()
        kb.down, kb.buttons = set(), {1: 3, 2: 2, 3: 1}
        r.note(kb, "button", 3)
        self.assertEqual([e["button"] for e in r.poll()], ["left"])
        s, kb = make_sink()
        kb.buttons = {1: 3, 2: 2, 3: 1}
        self.assertTrue(cexec.run_steps(cinput.plan_click(), sink=s)["ok"])
        self.assertEqual([e for e in kb.sent if e[0] == "btn"], [("btn", 3, 1), ("btn", 3, 0)])


class TestWindowList(unittest.TestCase):
    def test_order_titles_and_filters(self):
        wins = {1: ("终端", 10, [], 0), 2: ("面板", 11, ["_NET_WM_WINDOW_TYPE_DOCK"], 0), 3: ("别的工作区", 12, [], 1), 4: ("文档", 13, [], 0xFFFFFFFF)}

        class Fake:
            root = 99
            def atom(self, n): return n
            def rect(self, w): return (0, 0, 100, 100)
            def text(self, w, n): return wins[w][0] if n == "_NET_WM_NAME" else ""

            def prop(self, w, n):
                if w == 99:
                    return {"_NET_CLIENT_LIST_STACKING": [1, 2, 3, 4], "_NET_CURRENT_DESKTOP": [0]}.get(n)
                t, pid, typ, desk = wins[w]
                return {"_NET_WM_PID": [pid], "_NET_WM_WINDOW_TYPE": typ, "_NET_WM_DESKTOP": [desk], "WM_CLASS": b"x\0App\0",
                        "_NET_WM_STATE": ["_NET_WM_STATE_HIDDEN"] if w == 1 else []}.get(n)
        with mock.patch.object(X, "conn", Fake), mock.patch.object(X, "process_path", lambda pid: "/usr/bin/app-%d" % pid):
            got, why = X.raw_windows()
        self.assertEqual(why, "")
        self.assertEqual([w["title"] for w in got], ["文档", "别的工作区", "终端"], "从前到后；面板不列")
        self.assertEqual([w["visible"] for w in got], [True, False, True])
        self.assertEqual([w["minimized"] for w in got], [False, False, True])
        self.assertEqual(got[0]["process"], "App（app-13）")


class FakeNode:
    def __init__(self, role, name="", rect=(0, 0, 10, 10), kids=(), states=(25,), pid=0):
        self.p, self._r = id(self), (role, name, rect, list(kids), frozenset(states), pid)

    def role(self): return self._r[0]

    def name(self):
        if at.uia_type(self._r[0], self._r[4]) == 50004:
            raise AssertionError("输入框的名字和内容都不许读")
        return self._r[1]

    def rect(self): return self._r[2]
    def children(self): return self._r[3]
    def states(self): return self._r[4]
    def pid(self): return self._r[5]


class TestAtspi(unittest.TestCase):
    def test_walk(self):
        tree = FakeNode(69, "窗口", (0, 0, 500, 500), [
            FakeNode(43, "发送", (10, 10, 60, 30)), FakeNode(40, "密码", (10, 40, 60, 60)), FakeNode(79, "搜索", (10, 70, 60, 90)),
            FakeNode(61, "只读文字", (10, 100, 60, 120)), FakeNode(43, "看不见的", states=())])
        got = at.walk(tree, offset=(100, 200))
        self.assertEqual([(g["control_type"], g["name"], g["password"]) for g in got],
                         [(50000, "发送", False), (50004, "", True), (50004, "", False), (50020, "只读文字", False)])
        self.assertEqual(got[0]["rect"], (110, 210, 160, 230))

    def test_offset_only_when_the_window_really_moved(self):
        self.assertEqual(at._offset((0, 0, 300, 200), (500, 400, 800, 600)), (500, 400))
        self.assertEqual(at._offset((498, 370, 802, 600), (500, 400, 800, 600)), (0, 0), "差个标题栏不算")
        self.assertEqual(at._offset(None, (1, 2, 3, 4)), (0, 0))

    def test_big_tree_is_capped(self):
        self.assertLessEqual(len(at.walk(FakeNode(69, kids=[FakeNode(43, "b") for _ in range(99)]), max_nodes=10)), 10)

    def test_missing_library_says_how_to_install(self):
        at._libs.cache_clear()
        with mock.patch.object(at.C, "CDLL", mock.Mock(side_effect=OSError("no"))):
            self.assertIn("at-spi2-core", at.problem())
        at._libs.cache_clear()


class TestFindLinuxApp(unittest.TestCase):
    def test_find_and_launch(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "applications"))

            def add(fid, **kw):
                with open(os.path.join(d, "applications", fid + ".desktop"), "w", encoding="utf-8") as f:
                    f.write("[Desktop Entry]\n" + "".join("%s=%s\n" % (k.replace("_zh", "[zh_CN]"), v) for k, v in kw.items())
                            + "[Desktop Action new]\nName=新窗口\nExec=evil\n")
            add("org.gedit", Name="Text Editor", Name_zh="文本编辑器", Exec="/usr/bin/gedit %U")
            add("hidden", Name="秘密", Exec="x", NoDisplay="true")
            find = lambda n: apps.find(n, dirs=[d])  # noqa: E731
            self.assertEqual(find("文本编辑器")["argv"], ["/usr/bin/gedit"])
            self.assertEqual(find("gedit")["id"], "org.gedit")
            self.assertIsNone(find("秘密"))
            self.assertIsNone(find("新窗口"), "只认主段，不认快捷动作")
            ran = []
            with mock.patch.object(apps.shutil, "which", lambda t: None), \
                    mock.patch.object(apps.subprocess, "Popen", lambda cmd, **k: ran.append((cmd, k))), \
                    mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": "t"}):
                apps.launch(find("文本编辑器"))
            self.assertEqual(ran[0][0], ["/usr/bin/gedit"])
            self.assertTrue(ran[0][1]["start_new_session"], "开的软件不能跟着引擎一起被结束")


if __name__ == "__main__":
    unittest.main()
