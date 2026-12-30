# -*- coding: utf-8 -*-
"""Windows 桌面操作：用假的 user32 / UI Automation 对象，在任何系统上把动手、录制、认焦点、急停的逻辑测实。

真机上才看得出来的（虚表下标对不对、哪些程序认不认）不在这里。
"""
import ctypes
import sys
import threading
import types
import unittest
from ctypes import CFUNCTYPE, POINTER, c_int, c_long, c_void_p, cast
from unittest import mock

from owlagent_engine import celement, celementenum as ce, cexec, chotkey, cinput, crisk, cscreen, csafety, desktop_guard, desktop_port as dp, operate, tools
from owlagent_engine.rpa import capture, dsl, recorder
from tests.fixtures.desktop_fakes import pin_platform

setUpModule, tearDownModule = pin_platform("win")


def fn(f):
    """能挂 argtypes / restype 的可调用对象，和 ctypes 的函数一样。"""
    return type("Fn", (), {"__call__": lambda self, *a: f(*a)})()


def fake_dlls(**dlls):
    """把 ctypes 里只有 Windows 才有的入口换成假的。"""
    p = [mock.patch.object(ctypes, "windll", types.SimpleNamespace(**dlls), create=True),
         mock.patch.object(ctypes, "WinDLL", lambda name, **k: dlls[name], create=True),
         mock.patch.object(ctypes, "WINFUNCTYPE", CFUNCTYPE, create=True)]
    return _All(p)


class _All:
    def __init__(self, patches): self.patches = patches
    def __enter__(self): [p.start() for p in self.patches]
    def __exit__(self, *a): [p.stop() for p in reversed(self.patches)]


# ───────────────────────────── 动手（cexec.Win32Sink） ─────────────────────────────
class Desk:
    """假桌面：一块 1920×1080 的屏，光标出界会被收到边上，和真的一样照样回成功。"""

    def __init__(self, swapped=False, first_miss=False):
        self.pos, self.path, self.sent, self.swapped, self.miss = (100, 100), [], [], swapped, first_miss

    def SetCursorPos(self, x, y):
        self.path.append((x, y))
        off, self.miss = (40 if self.miss else 0), False
        self.pos = (max(0, min(1919, x + off)), max(0, min(1079, y)))
        return 1

    def GetSystemMetrics(self, n): return int(self.swapped) if n == 23 else 0
    def MapVirtualKeyW(self, vk, _kind): return 0


class SinkCase(unittest.TestCase):
    def sink(self, **desk):
        s = cexec.Win32Sink()
        s._u = d = Desk(**desk)
        s.slept, s.stop = [], False
        s._poll_sleep = s.slept.append
        s._poll_stopped = lambda: s.stop
        s._send_mouse = lambda flags, data=0: d.sent.append(flags)
        s._send_key = lambda vk, scan, flags: d.sent.append((vk, scan, flags))
        p = mock.patch.object(cscreen, "get_cursor_pos", lambda: d.pos)
        p.start()
        self.addCleanup(p.stop)
        return s, d


class TestMove(SinkCase):
    def test_off_screen_is_reported_and_nothing_is_clicked(self):
        s, d = self.sink()
        r = cexec.run_steps([("move", (2500, 600)), ("mouse_down", "left")], sink=s, safety=mock.Mock(is_stopped=lambda: False))
        self.assertFalse(r["ok"])
        self.assertIn("屏幕外", r["error"])
        self.assertEqual(d.sent, [], "没移到位就不能点：光标停在屏幕边上，点下去会点到别的东西")

    def test_second_try_after_crossing_screens(self):
        s, d = self.sink(first_miss=True)
        s.move(500, 600)
        self.assertEqual((d.pos, len(d.path)), ((500, 600), 2), "第一次跨屏落偏，再放一次就准")

    def test_plain_move_is_one_step_and_unreadable_cursor_counts_as_done(self):
        s, d = self.sink()
        s.move(500, 600)
        self.assertEqual((d.path, s.slept), ([(500, 600)], []))
        with mock.patch.object(cscreen, "get_cursor_pos", lambda: None):
            s.move(5000, 600)

    def test_drag_goes_through_the_middle(self):
        s, d = self.sink()
        s.mouse_down("left")
        s.move(1300, 100)
        xs = [x for x, _y in d.path]
        self.assertEqual((len(xs), xs[-1], xs), (12, 1300, sorted(xs)))
        self.assertEqual(len(s.slept), 12, "每一步都要停一下，程序才来得及看见")
        d.path.clear()
        s.move(1330, 100)
        self.assertEqual(d.path, [(1330, 100)], "聊天软件那条路每小段很短，再细分会慢上一两秒")

    def test_humanized_path_over_a_gap_between_screens_goes_straight_to_the_end(self):
        class Gap(cexec.CollectorSink):
            def move(self, x, y):
                if x < 900:
                    raise RuntimeError("鼠标没有移动到")
                super().move(x, y)
        col = Gap()
        cexec.HumanizingSink(col, rng=crisk.new_rng(1), should_stop=lambda: False, cursor_pos=lambda: (0, 0)).move(1000, 10)
        self.assertEqual(col.calls, [("move", 1000, 10)])
        with self.assertRaises(RuntimeError):
            cexec.HumanizingSink(Gap(), rng=crisk.new_rng(1), should_stop=lambda: False, cursor_pos=lambda: (0, 0)).move(800, 10)

    def test_humanized_path_stops_at_once_when_the_screen_is_locked(self):
        tried = []

        class Locked(cexec.CollectorSink):
            def move(self, x, y):
                tried.append((x, y))
                raise dp.Unavailable("请解锁后再试")
        with self.assertRaisesRegex(dp.Unavailable, "解锁"):
            cexec.HumanizingSink(Locked(), rng=crisk.new_rng(1), should_stop=lambda: False, cursor_pos=lambda: (0, 0)).move(1000, 10)
        self.assertEqual(len(tried), 1, "锁着屏，再往终点试一次也没用")


class TestSwappedButtons(SinkCase):
    def test_left_means_the_users_left(self):
        for swapped, want in ((False, [2, 4, 8, 16, 32, 64]), (True, [8, 16, 2, 4, 32, 64])):
            s, d = self.sink(swapped=swapped)
            for b in ("left", "right", "middle"):
                s.mouse_down(b)
                self.assertEqual(s._book()["buttons"], [b], "账上记用户说的那个键，收手时才放得对")
                s.mouse_up(b)
            self.assertEqual(d.sent, want)


class TestTypeText(SinkCase):
    U, UP = 4, 6

    def test_newline_and_tab_are_real_keys(self):
        s, d = self.sink()
        s.type_text("a\n\t😀")
        self.assertEqual(d.sent, [(0, 97, self.U), (0, 97, self.UP), (13, 0, 0), (13, 0, 2), (9, 0, 0), (9, 0, 2),
                                  (0, 0xD83D, self.U), (0, 0xD83D, self.UP), (0, 0xDE00, self.U), (0, 0xDE00, self.UP)])

    def test_stop_is_checked_between_characters(self):
        s, d = self.sink()
        left = [2]
        s._poll_stopped = lambda: (left.__setitem__(0, left[0] - 1), left[0] < 0)[1]
        s.type_text("abcdef")
        self.assertEqual(len(d.sent), 4, "打了两个字后收手")

    def test_windows_line_ends_press_enter_once(self):
        self.assertEqual(cinput.plan_type("一\r\n二\r三"), [("type_text", "一\n二\n三")])

    SOFT = [("type_text", "甲"), ("key_down", 0x10), ("key_down", 0x0D), ("key_up", 0x0D), ("key_up", 0x10), ("type_text", "乙"),
            ("type_text", cinput.CHAT_TAB), ("type_text", "丙")]
    REAL = [("type_text", c) for c in "甲\n乙\t丙"]

    def typed_into(self, fg, windows):
        """真走一遍 operate_computer，只把最里面那层换成记录。"""
        col = cexec.CollectorSink()
        csafety.reset_stop()
        with mock.patch.object(cexec, "real_sink", lambda: col), mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), \
                mock.patch.object(cscreen, "list_windows", lambda: windows), mock.patch.object(cscreen, "foreground_window", lambda: fg):
            self.assertIn("已完成", str(tools.run_tool("operate_computer", {"action": "type", "text": "甲\r\n乙\t丙"})))
        return [c for c in col.calls if c[0] != "wait"]

    def test_chat_apps_get_soft_newlines(self):
        # 三个系统共用：聊天软件里真回车就是发送，一段话会被劈成几条发出去，还绕过发消息的频率控制；Tab 会跳出输入框
        def win(title, process): return {"title": title, "process": process, "z": 0, "rect": [0, 0, 900, 900]}
        for title, process in (("张三 - 微信", "WeChat.exe"), ("聊天", "Feishu.exe"), ("张三 - 微信", "")):       # 最后一种：程序名取不到，按标题算
            self.assertEqual(self.typed_into({"title": title, "process": process}, [win(title, process)]), self.SOFT, (title, process))
        self.assertEqual(self.typed_into({}, [win("微信", "WeChat.exe")]), self.SOFT, "前台没单独取到，看窗口列表最上面那个")
        self.assertEqual(self.typed_into({"title": "微信", "process": ""}, [win("便签", "notes.exe")]), self.SOFT, "置顶的便签不是收字的那个")

    def test_a_chat_name_in_the_title_is_not_a_chat_app(self):
        # 照旧放慢节奏，但换行、换格得是真按键：表格里 Shift+回车是往上跳一格，会盖掉上面的内容
        for title, process in (("微信客户名单.xlsx", "sheet.exe"), ("报价表 - 飞书云文档", "browser.exe")):
            window = {"title": title, "process": process, "z": 0, "rect": [0, 0, 900, 900]}
            self.assertEqual(self.typed_into({"title": title, "process": process}, [window]), self.REAL, title)
            chat_on_top = {"title": "微信", "process": "WeChat.exe", "z": 0, "rect": [0, 0, 300, 300]}
            self.assertEqual(self.typed_into({"title": title, "process": process}, [chat_on_top]), self.REAL, "置顶的聊天窗口不是收字的那个")

    def test_messages_never_press_tab(self):
        steps = cinput.plan_action("send_message", {"text": "姓名\t金额\n甲\t1"})["steps"]
        self.assertEqual([a for k, a in steps if k == "type_text"], ["姓名" + cinput.CHAT_TAB + "金额", "甲" + cinput.CHAT_TAB + "1"])

    def test_the_tool_says_the_same(self):
        said = tools.TOOLS["operate_computer"]["description"].split("手动发**（", 1)[1].split("）", 1)[0]
        self.assertIn("软换行", said)
        for name in crisk._IM_NAMES.values():
            self.assertIn(name, said, "哪几个软件里换行不会发出去，要和真的一样")


class TestLockedScreen(SinkCase):
    def user32(self, desk):
        closed = []
        return types.SimpleNamespace(OpenInputDesktop=fn(lambda *a: desk), CloseDesktop=fn(closed.append)), closed

    def test_reason_reaches_status_and_the_failed_step(self):
        u, _closed = self.user32(None)
        with fake_dlls(user32=u):
            st = dp.status()
            self.assertEqual([k for k, v in st["ready"].items() if not v["ok"]], ["act", "record"])
            self.assertIn("锁着", st["ready"]["act"]["reason"])
            self.assertEqual(st["problems"], [st["ready"]["act"]["reason"]])
            s, d = self.sink()
            d.SetCursorPos = lambda x, y: 0
            r = cexec.run_steps([("move", (1, 1))], sink=s, safety=mock.Mock(is_stopped=lambda: False))
            self.assertIn("解锁", r["error"])
            self.assertNotIn("SetCursorPos", r["error"])
            with self.assertRaises(dp.Unavailable):
                capture.WinKeys().start()

    def test_refused_keys_and_clicks_say_so_too(self):
        for desk, said in ((None, "解锁"), (77, "SendInput")):
            u, _closed = self.user32(desk)
            with fake_dlls(user32=u):
                for step in (("mouse_down", "left"), ("key_down", "a"), ("type_text", "a")):
                    s = cexec.Win32Sink()
                    s._u = types.SimpleNamespace(SendInput=lambda *a: 0, GetSystemMetrics=lambda n: 0, MapVirtualKeyW=lambda *a: 0)
                    r = cexec.run_steps([step], sink=s, safety=mock.Mock(is_stopped=lambda: False))
                    self.assertFalse(r["ok"])
                    self.assertIn(said, r["error"], step)
                    self.assertEqual("SendInput" in r["error"], desk is not None, step)

    def test_unlocked_or_unknown_never_blocks(self):
        u, closed = self.user32(77)
        with fake_dlls(user32=u):
            self.assertTrue(all(v["ok"] for v in dp.status()["ready"].values()))
            self.assertEqual(closed, [77], "拿到的句柄要还")
        with fake_dlls(user32=object()):
            self.assertEqual(dp.windows_session_problem(), "")
            s, d = self.sink()
            d.SetCursorPos = lambda x, y: 0
            with self.assertRaisesRegex(RuntimeError, "SetCursorPos"):
                s.move(1, 1)


# ───────────────────────────── 急停热键 ─────────────────────────────
class TestPanicListening(unittest.TestCase):
    COMBO = {0x11, 0x12, 0x1B}

    def setUp(self):
        saved = dict(chotkey._LAST)
        self.addCleanup(chotkey._LAST.update, saved)
        self.down, self.unregistered = set(self.COMBO), []

    def dlls(self, taken, code=1409):
        p = mock.patch.object(ctypes, "get_last_error", lambda: code, create=True)
        p.start()
        self.addCleanup(p.stop)
        user32 = types.SimpleNamespace(
            RegisterHotKey=fn(lambda *a: 0 if taken else 1), UnregisterHotKey=fn(lambda *a: self.unregistered.append(a)), PeekMessageW=fn(lambda *a: 0),
            GetMessageW=fn(lambda *a: 0), PostThreadMessageW=fn(lambda *a: 1), GetAsyncKeyState=fn(lambda vk: -32768 if vk in self.down else 0))
        return fake_dlls(user32=user32, kernel32=types.SimpleNamespace(GetCurrentThreadId=fn(lambda: 7)))

    def test_second_engine_listens_instead_of_giving_up(self):
        fired, said = threading.Semaphore(0), []
        with self.dlls(taken=True), mock.patch.object(chotkey, "_LISTEN_GAP", 0.001):
            h = chotkey.install_panic_hotkey(fired.release)
            self.assertTrue(h.ok)
            self.assertFalse(fired.acquire(timeout=0.05), "装上之前就按着的不算")
            self.down.clear()
            threading.Event().wait(0.2)
            self.down |= self.COMBO
            self.assertTrue(fired.acquire(timeout=2), "两边都要听得到")
            self.assertFalse(fired.acquire(timeout=0.05), "按住不放只算一次")
            h.uninstall()
            self.assertEqual(self.unregistered, [], "热键是别人注册的，不能去拆")
            hint = chotkey.panic_hint()
            for word in ("Ctrl+Alt+Esc", "旁听", "管理员", "网页上的「停止」"):
                self.assertIn(word, hint)
            with mock.patch.object(chotkey, "install_panic_hotkey", lambda cb: h):
                desktop_guard.arm(said.append)
            self.assertIn("旁听", said[0], "可能不灵，要当面说")

    def test_refused_for_another_reason_is_not_called_installed(self):
        with self.dlls(taken=True, code=5):
            h = chotkey.install_panic_hotkey(lambda: None)
            h.uninstall()
        self.assertEqual((h.ok, h.note, self.unregistered), (False, "", []))
        hint = chotkey.panic_hint()
        for word in ("没有装上", "错误码 5", "网页上的「停止」"):
            self.assertIn(word, hint)
        self.assertNotIn("占用", hint, "不是被占用，别指错方向")

    def test_registered_normally_says_nothing_extra(self):
        with self.dlls(taken=False):
            h = chotkey.install_panic_hotkey(lambda: None)
            h.uninstall()
        self.assertEqual((h.ok, h.note, len(self.unregistered)), (True, "", 1))
        self.assertNotIn("旁听", chotkey.panic_hint())


# ───────────────────────────── 认焦点（UI Automation） ─────────────────────────────
class FakeUia:
    """按虚表下标摆一套假接口：只实现用得到的那几格，下标错了就会调到空指针。"""

    def __init__(self, focused=None, listed=()):
        self.keep, self.created, self.closed = [], 0, 0
        self.els = {}
        root = self.obj({6: (self.find_all, c_int, c_void_p, POINTER(c_void_p))})
        self.arr = self.obj({3: (self.count, POINTER(c_int)), 4: (self.get, c_int, POINTER(c_void_p))})
        self.listed = [self.element(**e) for e in listed]
        self.focused = self.element(**focused) if focused else 0
        self.uia = self.obj({6: (lambda _s, _h, out: self.give(out, root), c_void_p, POINTER(c_void_p)),
                             8: (lambda _s, out: self.give(out, self.focused), POINTER(c_void_p)),
                             18: (lambda _s, out: self.give(out, self.obj({})), POINTER(c_void_p))})

    def obj(self, slots):
        table = (c_void_p * 24)()
        for i, (f, *args) in {2: (lambda _s: 0,), **slots}.items():
            cb = CFUNCTYPE(c_long, c_void_p, *args)(f)
            self.keep.append(cb)
            table[i] = cast(cb, c_void_p).value
        this = (c_void_p * 1)(cast(table, c_void_p).value)
        self.keep += [table, this]
        return ctypes.addressof(this)

    @staticmethod
    def give(out, p):
        out[0] = p or None
        return 0

    def find_all(self, _s, _scope, _cond, out): return self.give(out, self.arr)
    def get(self, _s, i, out): return self.give(out, self.listed[i])

    def count(self, _s, out):
        out[0] = len(self.listed)
        return 0

    def element(self, **props):
        p = self.obj({10: (self.prop, c_int, c_void_p),
                      5: (lambda this, scope, _cond, out: self.give(out, self.els[this].get("filled") and scope == 2 and self.obj({})), c_int, c_void_p, POINTER(c_void_p))})
        self.els[p] = props
        return p

    def prop(self, this, pid, out):
        key = {30005: "name", 30003: "kind", 30001: "rect", 30022: "offscreen", 30019: "password"}[pid]
        v = self.els[this].get(key)
        vt, val = 0, 0
        if key == "name" and v is not None:
            buf = ctypes.create_unicode_buffer(v)
            self.keep.append(buf)
            self.els[this]["name_read"] = True
            vt, val = 8, ctypes.addressof(buf)
        elif key == "kind" and v:
            vt, val = 3, v
        elif key == "rect" and v:
            nums = (ctypes.c_double * 4)(*v)
            sa = (ctypes.c_byte * 64)()
            c_void_p.from_buffer(sa, 16 if ctypes.sizeof(ctypes.c_ulong) == 4 else 24).value = ctypes.addressof(nums)     # Windows 上 ULONG 是 4 字节
            self.keep += [nums, sa]
            vt, val = 0x2005, ctypes.addressof(sa)
        elif isinstance(v, bool):
            vt, val = 11, 0xFFFF if v else 0
        ctypes.c_ushort.from_address(out).value = vt
        ctypes.c_longlong.from_address(out + 8).value = val
        return 0

    def ole32(self):
        def create(_clsid, _outer, _ctx, _iid, out):
            self.created += 1
            out._obj.value = self.uia
            return 0
        return types.SimpleNamespace(CoCreateInstance=fn(create), CoInitializeEx=fn(lambda *a: 0),
                                     CoUninitialize=fn(lambda: setattr(self, "closed", self.closed + 1)))


def window(cls, style=0, focus=22, title="窗口"):
    """假 user32：前台窗口 11，焦点在 focus 上，窗口类名都是 cls，文字都是 title；22 前面那个控件是 21。"""
    def gui(_tid, ref):
        ref._obj.hwndFocus = focus
        return 1

    def text(value):
        def put(_h, buf, _n):
            buf.value = value
            return len(value)
        return put
    return types.SimpleNamespace(GetForegroundWindow=fn(lambda: 11), GetWindowThreadProcessId=fn(lambda h, p: 5), GetGUIThreadInfo=fn(gui),
                                 GetWindowLongW=fn(lambda h, i: style), GetWindow=fn(lambda h, kind: 21 if (h.value, kind) == (22, 3) else None), GetClassNameW=fn(text(cls)),
                                 GetWindowTextLengthW=fn(lambda h: len(title)),
                                 GetWindowTextW=fn(lambda h, buf, n: text(title if getattr(h, "value", h) else "")(h, buf, n)))


class TestFocusedField(unittest.TestCase):
    def ask(self, cls, focused, style=0, once=True):
        self.fake = f = FakeUia(focused)
        with fake_dlls(user32=window(cls, style), ole32=f.ole32(), oleaut32=types.SimpleNamespace(VariantClear=fn(lambda v: 0))), \
                mock.patch.object(ce, "sys", types.SimpleNamespace(platform="win32")), mock.patch.object(ce.time, "sleep", lambda s: None):
            r = celement._windows_focus() if once else celement.focused_field()
        self.assertEqual(f.created, f.closed, "每次问完都要收干净")
        return r

    def test_web_password_box(self):
        r = self.ask("Chrome_WidgetWin_1", dict(kind=50004, password=True, name="密码"))
        self.assertEqual((r["password"], r["known"]), (True, True))
        self.assertNotIn("name_read", self.fake.els[self.fake.focused], "已经知道是密码框，标签不必读")

    def test_code_box_by_its_label_and_plain_box(self):
        r = self.ask("MozillaWindowClass", dict(kind=50004, password=False, name="短信验证码"))
        self.assertEqual((r["password"], r["secret_label"], r["known"]), (False, True, True))
        r = self.ask("Chrome_WidgetWin_1", dict(kind=50004, password=False, name="搜索"))
        self.assertEqual((r["password"], r["secret_label"], r["known"]), (False, False, True))
        self.assertNotIn("搜索", str(r), "标签只化成真假，不外传")

    def test_page_not_ready_is_unknown(self):
        for kind in (50030, 50033, 50032):
            r = self.ask("Chrome_WidgetWin_1", dict(kind=kind, password=False), once=False)
            self.assertEqual((r["known"], r["seen"]), (False, "page"), "只拿到整页，不能当成「不是密码框」")
        self.assertEqual(self.fake.created, 1 + ce._PAGE_TRIES, "网页的无障碍内容要等一下才建好，多问几次")

    def test_a_page_that_is_itself_the_text_box(self):
        r = self.ask("Chrome_WidgetWin_1", dict(kind=50030, password=False, filled=True), once=False)
        self.assertEqual((r["password"], r["known"], self.fake.created), (False, True, 1), "网页邮箱的正文就是整页可编辑：内容建好了还答整页，不用再等")
        r = self.ask("Chrome_WidgetWin_1", dict(kind=50030, password=True, filled=True))
        self.assertTrue(r["password"])
        for kind in (0, 50032, 50033):
            self.assertFalse(self.ask("Chrome_WidgetWin_1", dict(kind=kind, password=False, filled=True))["known"], "窗口、窗格不是页面，里面总有东西")

    def test_plain_boxes_are_known_on_the_spot(self):
        for cls, label, want in (("Edit", "备注", True), ("RICHEDIT50W", "", True), ("EXCEL7", "", True), ("Edit", "短信验证码：", False), ("Edit", "登录密码", False),
                                 ("Chrome_WidgetWin_1", "备注", False), ("Qt5QWindowIcon", "备注", False)):
            self.assertEqual(celement.win32_plain_edit(window(cls, title=label), 22), want, (cls, label))
        self.assertFalse(celement.win32_plain_edit(object(), 22), "看不出来就老实去问")

    def test_unanswered_is_unknown(self):
        for focused in (None, dict(kind=50004)):       # 没有焦点元素 / 问不出是不是密码框
            r = self.ask("Chrome_WidgetWin_1", focused)
            self.assertEqual((r["password"], r["known"], r["seen"]), (False, False, ""))

    def test_native_boxes_answer_at_once(self):
        r = self.ask("Edit", None, style=0x20)
        self.assertEqual((r["password"], r["known"], self.fake.created), (True, True, 0))
        self.assertTrue(self.ask("RichEdit20W", None)["known"], "系统自带的编辑框，没有密码样式就不是密码框")
        self.assertTrue(self.ask("_WwG", dict(kind=50030, password=False))["known"], "Word 正文也是「文档」，不是没建好的网页")

    def test_self_drawn_window_says_so(self):
        r = self.ask("WeChatMainWndForPC", dict(kind=50033, password=False), once=False)
        self.assertEqual((r["known"], r["seen"], self.fake.created), (False, "window", 1), "再问也一样，不用等")

    def test_element_listing_still_works(self):
        f = FakeUia(listed=[dict(kind=50000, password=False, offscreen=False, name="登录", rect=(10, 20, 30, 40)),
                            dict(kind=50004, password=True, offscreen=False, name="密码", rect=(1, 2, 3, 4)),
                            dict(kind=50000, password=False, offscreen=True, name="看不见", rect=(1, 2, 3, 4)),
                            dict(kind=50000, password=False, offscreen=False, name="没有大小")])
        with fake_dlls(ole32=f.ole32(), oleaut32=types.SimpleNamespace(VariantClear=fn(lambda v: 0)), user32=window("x")), \
                mock.patch.object(ce, "sys", types.SimpleNamespace(platform="win32")), mock.patch.object(ce.time, "sleep", lambda s: None):
            got = celement._enum_uia_elements(11)
        self.assertEqual(got, [{"control_type": 50000, "name": "登录", "rect": (10, 20, 40, 60), "password": False, "visible": True},
                               {"control_type": 50004, "name": "", "rect": (1, 2, 4, 6), "password": True, "visible": True}])
        self.assertEqual((f.created, f.closed), (1, 1))

    def test_operator_says_when_it_could_not_check(self):
        col = cexec.CollectorSink()
        csafety.reset_stop()
        for known, said in ((False, True), (True, False)):
            with mock.patch.object(tools, "_focused_field", lambda _k=known: {"password": False, "secret_label": False, "known": _k}), \
                    mock.patch.object(tools, "_operate_sink", lambda *a, **k: col), mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), \
                    mock.patch.object(cscreen, "list_windows", lambda: []):
                r = str(tools.run_tool("operate_computer", {"action": "type", "text": "你好"}))
            self.assertIn("已完成", r)
            self.assertEqual("没能核对光标是不是停在密码框里" in r, said)


# ───────────────────────────── 录制（capture.WinKeys） ─────────────────────────────
K = capture
CLEAR, SECRET = dict(password=False, secret_label=False, known=True, seen=""), dict(password=True, secret_label=False, known=True, seen="")
UNKNOWN, PAGE, WINDOW = dict(CLEAR, known=False), dict(CLEAR, known=False, seen="page"), dict(CLEAR, known=False, seen="window")


class Recording(unittest.TestCase):
    """时间、按键、窗口都由用例拨：at(时刻) 拨钟，hold(...) 看一遍键盘，ask(回答) 问一次焦点；主循环什么时候处理由用例决定。"""

    def setUp(self):
        self.now, self.keys, self.title, self.pos, self.process = 100.0, set(), "登录 - Edge", (300, 400), "msedge.exe"
        self.answer, self.native, self.asked, self.hit = CLEAR, (11, 22, False), 0, None
        clock = types.SimpleNamespace(monotonic=lambda: self.now, time=lambda: self.now, sleep=lambda s: None)
        for obj, name, value in ((K, "time", clock), (K, "_key_down", lambda vk: vk in self.keys), (K, "_foreground_title", lambda: self.title),
                                 (K, "_window_at", lambda x, y: self.title if self.hit is None else self.hit), (K, "_cursor_pos", lambda: self.pos),
                                 (K, "_foreground_process", lambda: self.process), (K, "_password_field_at", lambda x, y: {}),
                                 (K, "_focus_is_password", self.never), (K, "_ime_open", lambda: False), (K, "_caps_on", lambda: False),
                                 (K, "user32", types.SimpleNamespace(GetSystemMetrics=lambda n: int(self.swapped))),
                                 (celement, "win32_focus", lambda u: self.native), (celement, "_windows_focus", self.focus),
                                 (celement, "label_at_point", lambda x, y: "")):
            p = mock.patch.object(obj, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.swapped = False
        self.src = K.WinKeys()
        self.src._watching = True
        self.src._quit = mock.Mock()
        self.cap = K.DesktopCapture(self.src)
        self.cap._grab_shot = lambda x, y: ""
        self.src.scan()

    def never(self): self.fail("录制时不能等到处理时才问焦点")

    def focus(self):
        self.asked += 1
        return self.answer() if callable(self.answer) else self.answer

    def at(self, t): self.now = 100.0 + t

    def hold(self, *keys):
        self.keys = {ord(k) if isinstance(k, str) else k for k in keys}
        self.src.scan()

    def tap(self, *keys):
        self.hold(*keys)
        self.hold()

    def ask(self, answer):
        self.answer = answer
        self.src.ask_focus()

    def while_waiting(self, answer):
        """主循环停下来等的时候，问焦点的线程照常在问。"""
        waited = []

        def wait(gap):
            waited.append(gap)
            self.now += gap
            self.ask(answer)
        self.src._quit.wait = wait
        return waited

    def events(self):
        self.cap.record()
        self.cap._flush_typing()
        return self.cap.events

    def typed(self): return [e for e in self.events() if e["type"] == "input"]


class TestNothingIsLost(Recording):
    def test_double_click_and_typing_during_slow_work(self):
        """主循环还在给第一下点击截图，用户已经双击完、打完字、换了窗口。"""
        self.title = "下载"
        self.src.scan()
        self.tap(K.VK_LBUTTON)
        self.at(0.12)
        self.tap(K.VK_LBUTTON)
        self.at(0.3)
        self.title, self.process = "报价单 - Word", "winword.exe"
        self.src.scan()
        self.at(0.6)
        self.ask(CLEAR)
        self.tap("H")
        self.tap("I")
        self.at(9)
        flow = recorder.create_flow_from_recording(self.events())
        self.assertEqual([(s["kind"], s["params"].get("action"), s["params"]["window"]) for s in flow["steps"]],
                         [("desktop.click", "dblclick", "下载"), ("desktop.type", None, "报价单 - Word")])
        self.assertEqual(flow["steps"][1]["params"]["value"], "hi")
        clicks = [e for e in self.cap.events if e["type"] == "click"]
        self.assertEqual([c["timestamp"] for c in clicks], [100000, 100120], "时刻用按下的时候，不用处理完的时候")
        self.assertEqual({c["process"] for c in clicks}, {"msedge.exe"})

    def test_double_click_in_a_window_behind(self):
        self.hit = "桌面文件夹"
        self.tap(K.VK_LBUTTON)
        self.at(0.05)
        self.title = "桌面文件夹"          # 第一下把后面的窗口点到前台
        self.src.scan()
        self.at(0.15)
        self.tap(K.VK_LBUTTON)
        evs = self.events()
        self.assertEqual([e["type"] for e in evs], ["click", "navigate", "click"])
        self.assertEqual([e["type"] for e in recorder.denoise_events(evs)], ["dblclick", "navigate"])
        self.assertEqual(evs[0]["window"], "桌面文件夹", "点的是后面那个窗口，不是当时的前台")

    def test_middle_and_swapped_buttons(self):
        for swapped, want in ((False, ["left", "right", "middle"]), (True, ["right", "left", "middle"])):
            self.swapped, self.cap.events = swapped, []
            for vk in (K.VK_LBUTTON, K.VK_RBUTTON, K.VK_MBUTTON):
                self.tap(vk)
            self.assertEqual([e["target"]["button"] for e in self.events()], want)

    def test_threads_collect_while_the_target_hangs(self):
        hang = threading.Event()
        self.addCleanup(hang.set)
        self.src = K.WinKeys()
        self.answer = lambda: (hang.wait(5), UNKNOWN)[1]
        import time as real
        with mock.patch.object(K, "time", real), mock.patch.object(K, "_FOCUS_SETTLE", 0), mock.patch.object(K, "_FOCUS_GAP", 0.001):
            def until(cond):
                end = real.monotonic() + 4
                while not cond() and real.monotonic() < end:
                    real.sleep(0.002)
            self.src.start()
            until(lambda: self.asked)             # 问焦点的线程已经卡在目标程序上
            got = []
            for letter in "ABC":
                self.keys = {ord(letter)}
                until(lambda: got.extend(self.src.poll()) or len(got) > "ABC".index(letter))    # noqa: B023 当场就用完
                self.keys = set()
                until(lambda: not self.src._down)
            self.assertFalse(hang.is_set())
            self.assertEqual([e["char"] for e in got], ["a", "b", "c"], "目标程序卡住时，收键不能跟着停")
            hang.set()
            self.src.stop()


class TestTaskbar(Recording):
    def test_untitled_foreground_is_not_a_window_change(self):
        self.hit = ""
        self.tap(K.VK_LBUTTON)
        self.title = ""
        self.src.scan()
        self.title = "记事本"
        self.src.scan()
        evs = self.events()
        self.assertEqual([(e["type"], e["window"]) for e in evs], [("click", ""), ("navigate", "记事本")])
        steps = recorder.create_flow_from_recording(evs)["steps"]
        self.assertEqual([s["kind"] for s in steps], ["desktop.click"])
        self.assertNotIn("window", steps[0]["params"])

    def test_same_rule_when_the_loop_watches_the_window(self):
        # macOS / Linux 由主循环自己看窗口，走的是另一条路
        cap = K.DesktopCapture(types.SimpleNamespace(poll=lambda: []))
        for self.title in ("", "登录 - Edge", "", "记事本"):
            self.now += 1
            cap.record()
        self.assertEqual([e["window"] for e in cap.events], ["记事本"])

    def test_old_recordings_convert_too(self):
        blank = {"window": "", "target": {"window": ""}, "timestamp": 1}
        steps = recorder.create_flow_from_recording([dict(blank, type="navigate"), dict(blank, type="input", value="你好"),
                                                     {"type": "navigate", "target": "", "value": "", "timestamp": 2}])["steps"]
        self.assertEqual([(s["kind"], s["params"]) for s in steps], [("desktop.type", {"value": "你好"})])
        self.assertTrue(dsl.validate_node(steps[0]))


class TestPasswords(Recording):
    def secret(self, *, unsure=False):
        ev, = self.typed()
        self.assertEqual((ev["value"], ev["secret"], ev.get("unsure", False)), ("***", True, unsure))
        self.assertNotIn("hunter", str(self.cap.events))
        return ev

    def word(self, text="HUNTER"):
        for c in text:
            self.now += 0.05
            self.tap(c)

    def test_page_changed_before_the_loop_got_there(self):
        """按 Tab 进网页密码框、打完、回车换了页，主循环才轮到处理：那时再问已经不是密码框了。"""
        self.tap(K.VK_TAB)
        self.at(0.3)
        self.word()
        self.ask(SECRET)
        self.tap(K.VK_RETURN)
        self.title = "我的首页 - Edge"
        self.src.scan()
        self.at(5)
        self.ask(CLEAR)
        self.secret()

    def test_never_answered_in_time(self):
        self.tap(K.VK_TAB)
        self.at(0.01)
        self.word()                           # 密码软件代打：比问焦点还快
        self.tap(K.VK_RETURN)
        self.at(3)
        self.ask(CLEAR)                       # 问的是下一页的框，不能拿来给上一段作证
        self.secret(unsure=True)
        step = next(s for s in recorder.create_flow_from_recording(self.cap.events)["steps"] if s["kind"] == "desktop.type")
        self.assertEqual(step["params"]["value"], "${密码}")
        self.assertIn("没看清", step["note"])

    def test_answer_that_came_after_the_focus_moved_is_dropped(self):
        self.at(0.3)
        self.word()

        def slow():
            self.tap(K.VK_TAB)                # 问到一半，用户已经换了框
            return CLEAR
        self.ask(slow)
        self.secret(unsure=True)

    def test_asking_too_early_does_not_count(self):
        self.tap(K.VK_TAB)
        self.at(0.05)
        self.ask(CLEAR)
        self.assertEqual(self.asked, 0, "焦点还没挪过去就问，答的是上一个框")
        self.word()
        self.secret(unsure=True)

    def test_page_that_moved_on_cannot_vouch(self):
        """打完密码网页自己跳走，打字期间一次都没问出来：跳走以后答的是下一页的框。"""
        for asked_before, typed in ((False, "HU"), (False, "HUNTER"), (True, "HUNTER")):
            with self.subTest(asked_before=asked_before, typed=typed):
                self.cap.events, self.title = [], "登录 - Edge"
                self.src._quit.wait = lambda gap: None
                self.tap(K.VK_LBUTTON)
                self.now += 0.3
                if asked_before:              # 页面隔一会儿才跳出密码框，先前答的是「不是」
                    self.ask(CLEAR)
                    self.now += 2
                self.word(typed)
                self.title = "我的首页 - Edge"
                self.src.scan()
                self.while_waiting(CLEAR)
                self.secret(unsure=True)

    def test_answer_that_comes_while_waiting(self):
        self.at(0.3)
        self.word()
        waited = self.while_waiting(SECRET)
        self.secret()
        self.assertLess(sum(waited), 0.1, "问出来了就不用再等")

    def test_waiting_is_bounded(self):
        self.at(0.3)
        self.word()
        waited = self.while_waiting(UNKNOWN)
        self.secret(unsure=True)
        self.assertAlmostEqual(sum(waited), 1, delta=0.2)
        self.tap(0x25)                        # 左移光标又会结算一次，还是同一段焦点
        self.tap("A")
        waited.clear()
        self.events()
        self.assertLess(sum(waited), 0.1, "这个程序一直不答，不能每结算一次又等一秒")

    def test_every_answer_renews_the_patience(self):
        self.at(0.3)
        for _ in range(K._FOCUS_PATIENCE + 10):       # 在同一个框里改了很久，每次停一会儿再打一个字
            self.now += 1
            self.tap("A")
            self.while_waiting(CLEAR)
            self.tap(0x25)
            self.cap.record()
        self.assertEqual({e["value"] for e in self.typed()}, {"a"})

    def test_plain_box_does_not_vouch_for_the_next_one(self):
        """在普通框里按 Tab，密码软件马上代打：程序还没来得及换框，看到的还是原来那个。"""
        self.native = (11, 33, False)
        with mock.patch.object(celement, "win32_plain_edit", lambda u, h: h == 33):
            self.src.scan()
            self.now += 0.3
            self.tap(K.VK_TAB)
            self.now += 0.02
            self.tap("H")
            self.tap("U")
            self.native = (11, 44, False)
            self.src.scan()
            self.secret(unsure=True)

    def test_another_window_took_the_focus(self):
        """没按任何键，焦点自己换到了别的窗口：上一个窗口的回答管不到这里。"""
        self.at(0.3)
        self.ask(CLEAR)
        self.native = (11, 44, False)
        self.src.scan()
        self.word()
        self.secret(unsure=True)

    def test_releasing_the_mouse_asks_again(self):
        """有的网页等松开鼠标才把焦点挪过去：按着的时候问到的不算。"""
        self.hold(K.VK_LBUTTON)
        self.at(0.3)
        self.ask(CLEAR)
        self.hold()
        self.word()
        self.secret(unsure=True)
        self.ask(CLEAR)
        self.assertEqual(self.asked, 2)

    def test_focus_moving_right_after_the_answer(self):
        """刚答完，收键那边才看到 Tab：答的时候焦点可能已经挪走。"""
        self.at(0.3)
        self.word()
        taps = [K.VK_TAB]
        self.src._quit.wait = lambda gap: taps and self.tap(taps.pop())
        self.ask(CLEAR)
        self.assertEqual((self.asked, taps), (1, []))
        self.secret(unsure=True)

    def test_focus_moved_by_the_page_itself(self):
        """登录页隔一会儿才自己跳出密码框：先前答的「不是」管不到后面打的字。"""
        self.at(0.3)
        self.ask(CLEAR)
        self.at(2)
        self.word()
        self.assertTrue(self.src._focus.unsure())
        self.ask(SECRET)
        self.ask(CLEAR)
        self.secret()

    def test_page_level_answer_is_not_a_no(self):
        for answer in (PAGE, UNKNOWN):
            with self.subTest(answer):
                self.cap.events = []
                self.now += 1
                self.tap(K.VK_TAB)
                self.now += 0.3
                self.word()
                self.ask(answer)
                self.secret(unsure=True)

    def test_native_password_style_is_read_on_the_spot(self):
        self.native = (11, 33, True)
        self.src.scan()
        self.word()
        self.native = (11, 44, False)
        self.src.scan()
        self.secret()

    def test_ordinary_typing_stays_readable(self):
        self.at(0.3)
        self.ask(CLEAR)
        self.at(0.6)
        self.word("ZHANG")
        self.ask(CLEAR)
        self.tap(K.VK_TAB)
        self.now += 0.3
        self.word("SAN")
        self.ask(WINDOW)                      # 自绘窗口认不出里面的框，照旧录原文，不然聊天软件就录不成了
        evs = self.typed()
        self.assertEqual([e["value"] for e in evs], ["zhang", "san"])
        self.assertFalse(any("secret" in e for e in evs))

    def test_lone_letter_when_the_title_changes_at_once(self):
        """点进去想两秒再打字，编辑器一改内容就在标题上加记号：结算时问焦点的线程还没来得及再问。"""
        for before, after in (("a.py - 编辑器", "● a.py - 编辑器"), ("新标签页 - Edge", "h - 搜索 - Edge")):
            with self.subTest(after):
                self.cap.events, self.title = [], before
                self.tap(K.VK_LBUTTON)
                self.now += 0.3
                self.word("ABC")
                self.ask(CLEAR)
                self.now += 2
                self.tap("H")
                self.title = after
                self.src.scan()
                self.while_waiting(CLEAR)
                self.cap.record()
                self.tap("I")
                self.assertEqual([(e["value"], "secret" in e) for e in self.typed()], [("abch", False), ("i", False)])

    def test_edit_mark_alone_is_the_same_document(self):
        """刚换到编辑器就打字，还一次都没问过。"""
        self.title = "a.py - 编辑器"
        self.src.scan()
        self.tap("H")
        self.title = "● a.py - 编辑器"
        self.src.scan()
        self.while_waiting(CLEAR)
        self.assertEqual([e["value"] for e in self.typed()], ["h"])

    def test_quick_entry_in_plain_boxes(self):
        """表格里一格打一个字就回车，比问焦点还快。"""
        self.native = (11, 33, False)
        with mock.patch.object(celement, "win32_plain_edit", lambda u, h: h == 33):
            self.src.scan()
            for key in "57":
                self.now += 0.16
                self.tap(key)
                self.now += 0.04
                self.tap(K.VK_RETURN)
            self.assertEqual([(e["value"], "secret" in e) for e in self.typed()], [("5", False), ("7", False)])
            self.assertEqual(self.asked, 0)
            self.now += 0.2
            self.ask(SECRET)
            self.tap("9")
            self.assertEqual(self.typed()[-1]["value"], "***", "问出来是验证码框，还是按密码处理")

    def test_quick_entry_when_the_cell_opens_its_own_editor(self):
        """电子表格打第一个字，焦点就从网格换到格内的编辑窗口，紧跟着的第二个字也要录成原文。"""
        with mock.patch.object(celement, "win32_plain_edit", lambda u, h: h in (33, 34)):
            for value in ("53", "46"):
                self.native = (11, 33, False)
                self.src.scan()
                self.now += 0.1
                self.tap(value[0])
                self.native = (11, 34, False)
                self.src.scan()
                self.now += 0.1
                self.tap(value[1])
                self.now += 0.05
                self.tap(K.VK_RETURN)
            self.assertEqual([(e["value"], "secret" in e) for e in self.typed()], [("53", False), ("46", False)])

    def test_page_that_jumps_right_after_the_last_letter(self):
        """刚换到登录页就打完密码，网页立刻自己跳走：跳走以后问到的是下一页的框，不能给密码作证。"""
        self.title = "登录 - Edge"
        self.src.scan()
        self.now += 0.3
        self.title = "请输入密码 - Edge"
        self.src.scan()
        self.now += 0.05
        self.tap("P")
        self.tap("W")
        self.now += 0.01
        self.title = "首页 - Edge"
        self.src.scan()
        self.while_waiting(CLEAR)
        evs = self.typed()
        self.assertEqual([(e["value"], e.get("secret")) for e in evs], [("***", True)])

    def test_title_that_follows_every_letter(self):
        """标题逐字跟着内容变，一开始还没问出结果：不能每个字都重新认一遍，整行变成密码。"""
        self.title = "无标题 - 记事本"
        self.src.scan()
        self.tap(K.VK_LBUTTON)
        self.now += 0.3
        text = ""
        for i, key in enumerate("ABCDEFGH"):
            self.tap(key)
            text += key.lower()
            self.title = text + " - 记事本"
            self.now += 0.01
            self.src.scan()
            self.now += 0.09
            self.ask(PAGE if i < 2 else CLEAR)
        self.while_waiting(CLEAR)
        self.assertEqual("".join(e["value"] for e in self.typed() if "secret" not in e), "bcdefgh", "只有最开头那个字说不准")

    def test_title_that_follows_letters_in_a_plain_box(self):
        with mock.patch.object(celement, "win32_plain_edit", lambda u, h: h > 33):
            for hwnd, text in ((34, "ab"), (35, "abcdef")):
                self.cap.events, self.native, self.title = [], (11, hwnd, False), "无标题 - 记事本"
                self.src.scan()
                self.now += 0.2
                for i, key in enumerate(text.upper()):
                    self.tap(key)
                    self.title = text[:i + 1] + " - 记事本"
                    self.now += 0.01
                    self.src.scan()
                    self.now += 0.09
                evs = self.typed()
                self.assertEqual("".join(e["value"] for e in evs), text)
                self.assertFalse(any("secret" in e for e in evs))

    def test_editing_keys_keep_the_answer(self):
        self.at(0.3)
        self.ask(CLEAR)
        self.tap("A")
        self.tap(0x25)
        self.tap("B")
        self.assertEqual([e["value"] for e in self.typed()], ["a", "b"], "左右移光标没有离开这个框，不必重新问")

    def test_asks_only_when_needed(self):
        self.at(0.3)
        for _ in range(3):
            self.ask(CLEAR)
        self.assertEqual(self.asked, 1, "没有新打的字就不反复打扰目标程序")
        self.at(0.4)
        self.tap("A")
        self.ask(PAGE)
        self.ask(PAGE)
        self.assertEqual(self.asked, 2)
        self.now += K._FOCUS_RETRY
        self.ask(CLEAR)
        self.assertEqual(self.asked, 3)

    def test_ime_state_travels_with_the_key(self):
        self.at(0.3)
        self.ask(CLEAR)
        self.src._ime = True
        self.tap("N")
        self.src._ime = False
        self.assertTrue(self.typed()[0]["ime"])


class TestLateFocusOnLinux(unittest.TestCase):
    """Linux 只能在处理时现查焦点：用 Tab 换的框，后面已经排着回车，就不能拿查到的结果当「不是密码框」。"""

    def run_events(self, *evs, late=True):
        key = lambda name, char="": {"k": "key", "name": name, "char": char, "mods": [], "t": 1}  # noqa: E731
        batches = [[key(*e) if isinstance(e, tuple) else e for e in evs]]
        src = types.SimpleNamespace(asks_focus_late=late, poll=lambda: batches.pop() if batches else [], stop=lambda: None)
        with mock.patch.object(K, "_foreground_title", lambda: "登录"), mock.patch.object(K, "_password_field_at", lambda x, y: {}), \
                mock.patch.object(K, "_focus_is_password", lambda: False), mock.patch.object(K, "_ime_open", lambda: None), \
                mock.patch.object(celement, "label_at_point", lambda x, y: ""):
            cap = K.DesktopCapture(src)
            cap._grab_shot = lambda x, y: ""
            cap.record()
            cap.finish()
        return [(e["value"], e.get("unsure", False)) for e in cap.events if e["type"] == "input"]

    def test_rules(self):
        self.assertEqual(self.run_events(("tab",), ("a", "a"), ("b", "b"), ("enter",)), [("***", True)])
        self.assertEqual(self.run_events(("tab",), ("a", "a"), ("left",)), [("a", False)], "还停在这个框里，查到的就是它")
        click = {"k": "down", "button": "left", "x": 1, "y": 1, "t": 1}
        self.assertEqual(self.run_events(("tab",), click, ("a", "a"), ("enter",)), [("a", False)], "用鼠标点的框，有落点作证")
        self.assertEqual(self.run_events(("tab",), ("a", "a"), ("enter",), late=False), [("a", False)])

    def test_linux_source_declares_it(self):
        from owlagent_engine.desktop_linux_input import RecorderKeys
        from owlagent_engine.desktop_mac_events import RecorderTap
        self.assertTrue(RecorderKeys.asks_focus_late)
        self.assertFalse(getattr(RecorderTap, "asks_focus_late", False))


class TestWindowUnderTheMouse(unittest.TestCase):
    def at(self, titles, owner, pids):
        def text(h, buf, _n):
            buf.value = titles.get(h, "")
            return len(buf.value)

        def pid(h, ref):
            ref._obj.value = pids[h]
            return 1
        u = types.SimpleNamespace(WindowFromPoint=fn(lambda p: (p.x, p.y) == (3, -4) and 50), GetAncestor=fn(lambda h, kind: owner if (h, kind) == (50, 3) else 0),
                                  GetForegroundWindow=fn(lambda: 11), GetWindowTextLengthW=fn(lambda h: len(titles.get(h, ""))),
                                  GetWindowTextW=fn(text), GetWindowThreadProcessId=fn(pid))
        with mock.patch.object(K, "user32", u):
            return K._window_at(3, -4)

    def test_rules(self):
        titles = {11: "记事本", 60: "资源管理器"}
        self.assertEqual(self.at(titles, 60, {}), "资源管理器")
        self.assertEqual(self.at(titles, 70, {70: 1, 11: 1}), "记事本", "没有标题的菜单算它所属的程序")
        self.assertEqual(self.at(titles, 70, {70: 2, 11: 1}), "", "任务栏不属于前台程序")


class TestSourceChoice(unittest.TestCase):
    def test_windows_records_in_its_own_thread(self):
        with mock.patch.object(K, "user32", object()):
            self.assertIsInstance(K._make_source(), K.WinKeys)
        with mock.patch.object(K, "user32", None):
            self.assertIsNone(K._make_source())


# ───────────────────────────── 超时收进程 ─────────────────────────────
class TestTimeoutKillsTheWholeTree(unittest.TestCase):
    def test_windows_does_not_wait_for_the_real_ffmpeg(self):
        import subprocess
        from owlagent_engine import procutil
        calls = []

        class Child:
            pid, returncode = 1, 1
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def kill(self): calls.append("kill")
            def wait(self, timeout=None): return 1

            def communicate(self, timeout=None):
                if timeout is not None:
                    raise subprocess.TimeoutExpired("ffmpeg", timeout)
                calls.append("drain")
                return b"out", b"err"
        windows = mock.Mock(wraps=procutil.os)
        windows.name = "nt"
        with mock.patch.object(procutil, "os", windows), mock.patch.object(subprocess, "Popen", lambda *a, **k: Child()), \
                mock.patch.object(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0, create=True), mock.patch.object(procutil, "link_child", lambda c: False), \
                mock.patch.object(procutil, "kill_tree", lambda c: calls.append("tree")):
            with self.assertRaises(subprocess.TimeoutExpired) as got:
                procutil._run_linked(["ffmpeg"], timeout=1)
        self.assertEqual((calls, got.exception.stdout), (["tree", "drain"], b"out"), "只结束启动壳的话，取剩余输出那一步会一直等")


if __name__ == "__main__":
    unittest.main()
