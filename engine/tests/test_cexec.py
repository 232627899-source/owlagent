# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·执行层」cexec —— "手"真正落下的最后一里（把底层步骤真发到系统）。

这是整个"操作电脑"里唯一真碰外设的一层，所以门禁尤其严：全部派发逻辑用 CollectorSink **只记录、绝不真发**地脱机测透——
顺序对不对、键名→键码对不对、急停能不能中途踩死、上限夹没夹住、遇错是否如实停而不假装。真原语 Win32Sink 的"真发到了没"
另行真机 smoke 谨慎验（趁用户不在用电脑）。本文件零外设、不动鼠标键盘、确定性、跨平台可跑。
"""
import os
import shutil
import tempfile
import unittest

from owlagent_engine import cexec, cinput, csafety, crisk


class _FakeSafety:
    """可注入的假急停：is_stopped 第 (stop_after+1) 次被问起时才说"停了"，用来精确测"发到第几步被踩死"。"""
    def __init__(self, stop_after=None, reason="测试急停"):
        self.checks = 0
        self.stop_after = stop_after
        self._reason = reason

    def is_stopped(self):
        self.checks += 1
        return self.stop_after is not None and self.checks > self.stop_after

    def stop_reason(self):
        return self._reason


# ============== ① CollectorSink：单步派发 → 正确原语 ==============
class TestDispatchPrimitives(unittest.TestCase):
    def _run(self, steps):
        s = cexec.CollectorSink()
        r = cexec.run_steps(steps, sink=s, safety=_FakeSafety())
        return s.calls, r

    def test_move(self):
        calls, r = self._run([("move", (30, 40))])
        self.assertEqual(calls, [("move", 30, 40)])
        self.assertTrue(r["done"])
        self.assertEqual(r["fired"], 1)

    def test_mouse_down_up(self):
        calls, _ = self._run([("mouse_down", "right"), ("mouse_up", "right")])
        self.assertEqual(calls, [("mouse_down", "right"), ("mouse_up", "right")])

    def test_bad_button_falls_back_left(self):
        calls, _ = self._run([("mouse_down", "weird")])
        self.assertEqual(calls, [("mouse_down", "left")])

    def test_key_down_up_maps_to_vk(self):
        calls, _ = self._run([("key_down", "ctrl"), ("key_up", "ctrl")])
        self.assertEqual(calls, [("key_down", 0x11), ("key_up", 0x11)])  # VK_CONTROL

    def test_type_text_preserved(self):
        calls, _ = self._run([("type_text", "你好Hi")])
        self.assertEqual(calls, [("type_text", "你好Hi")])

    def test_scroll_v_and_h(self):
        calls, _ = self._run([("scroll_v", -360), ("scroll_h", 120)])
        self.assertEqual(calls, [("scroll", 0, -360), ("scroll", 120, 0)])

    def test_focus_window(self):
        calls, _ = self._run([("focus_window", "记事本")])
        self.assertEqual(calls, [("focus_window", "记事本")])

    def test_wait_clamped_to_max(self):
        s = cexec.CollectorSink()
        cexec.run_steps([("wait", 999)], sink=s, safety=_FakeSafety(), max_wait=10.0)
        self.assertEqual(s.calls, [("wait", 10.0)])           # 执行期夹死：等待绝不超上限

    def test_wait_bad_value_becomes_zero(self):
        s = cexec.CollectorSink()
        cexec.run_steps([("wait", "abc")], sink=s, safety=_FakeSafety())
        self.assertEqual(s.calls, [("wait", 0.0)])

    def test_wait_window_recorded_not_polled(self):
        # 演练/测试态：只把"会去等哪个窗口、最多几秒"记下来，绝不真轮询、绝不真睡（真有限轮询只在 Win32Sink）。
        s = cexec.CollectorSink()
        cexec.run_steps([("wait_window", {"name": "企业微信", "timeout": 8.0})], sink=s, safety=_FakeSafety())
        self.assertEqual(s.calls, [("wait_window", "企业微信", 8.0)])

    def test_wait_window_bad_timeout_falls_back_to_default(self):
        # timeout 给了认不出的值 → 回落兜底秒数（绝不因脏值崩，也绝不无限等）。
        s = cexec.CollectorSink()
        cexec.run_steps([("wait_window", {"name": "记事本", "timeout": "abc"})], sink=s, safety=_FakeSafety())
        self.assertEqual(s.calls, [("wait_window", "记事本", cexec._WAIT_WINDOW_DEFAULT)])


# ============== ② 整段动作（cinput 翻译 → cexec 派发）端到端顺序 ==============
class TestFullActionSequences(unittest.TestCase):
    def _fire(self, action, params):
        tr = cinput.plan_action(action, params)
        self.assertTrue(tr["ok"], tr.get("error"))
        s = cexec.CollectorSink()
        r = cexec.run_steps(tr["steps"], sink=s, safety=_FakeSafety())
        return s.calls, r

    def test_click_at_point(self):
        calls, r = self._fire("click", {"point": [100, 200]})
        self.assertEqual(calls, [("move", 100, 200), ("mouse_down", "left"), ("mouse_up", "left")])
        self.assertTrue(r["done"])

    def test_double_click(self):
        calls, _ = self._fire("double_click", {"point": [5, 6]})
        self.assertEqual(calls, [("move", 5, 6),
                                 ("mouse_down", "left"), ("mouse_up", "left"),
                                 ("mouse_down", "left"), ("mouse_up", "left")])

    def test_hotkey_ctrl_s_order(self):
        # 组合键：修饰键先按、主键后按；再反序放开。键码：ctrl=0x11、S=0x53。
        calls, _ = self._fire("hotkey", {"keys": "ctrl+s"})
        self.assertEqual(calls, [("key_down", 0x11), ("key_down", 0x53),
                                 ("key_up", 0x53), ("key_up", 0x11)])

    def test_type_chinese(self):
        calls, _ = self._fire("type", {"text": "订单已发货"})
        self.assertEqual(calls, [("type_text", "订单已发货")])

    def test_scroll_down_three(self):
        calls, _ = self._fire("scroll", {"direction": "down", "amount": 3})
        self.assertEqual(calls, [("scroll", 0, -360)])        # 3 格 × 120，向下为负

    def test_drag(self):
        calls, _ = self._fire("drag", {"from": [0, 0], "to": [50, 60]})
        self.assertEqual(calls, [("move", 0, 0), ("mouse_down", "left"),
                                 ("move", 50, 60), ("mouse_up", "left")])


# ============== ③ 急停：先于一切、能中途踩死 ==============
class TestEmergencyStop(unittest.TestCase):
    def test_no_sink_refuses_to_fire(self):
        r = cexec.run_steps([("move", (1, 1))], sink=None)
        self.assertFalse(r["ok"])
        self.assertIn("显式", r["error"])                     # 不设默认后端，防误触发
        self.assertEqual(r["fired"], 0)

    def test_stop_before_fires_nothing_memory_channel(self):
        csafety.request_stop("用户急停")                       # 纯内存通道，不碰磁盘
        try:
            s = cexec.CollectorSink()
            r = cexec.run_steps([("move", (1, 1)), ("type_text", "x")], sink=s)  # 默认 safety=csafety
            self.assertTrue(r["stopped"])
            self.assertFalse(r["ok"])
            self.assertEqual(r["fired"], 0)
            self.assertEqual(s.calls, [])                      # 一个原语都没发
        finally:
            csafety.reset_stop()

    def test_stop_midway_fires_only_prefix(self):
        # 允许发 2 步后第 3 次查急停时踩死：只发出前 2 步，绝不发后续。
        s = cexec.CollectorSink()
        steps = [("move", (1, 1)), ("move", (2, 2)), ("move", (3, 3)), ("move", (4, 4))]
        r = cexec.run_steps(steps, sink=s, safety=_FakeSafety(stop_after=2, reason="中途急停"))
        self.assertTrue(r["stopped"])
        self.assertEqual(r["fired"], 2)
        self.assertEqual(s.calls, [("move", 1, 1), ("move", 2, 2)])
        self.assertIn("中途急停", r["error"])

    def test_stop_reason_surfaced(self):
        s = cexec.CollectorSink()
        r = cexec.run_steps([("move", (1, 1))], sink=s, safety=_FakeSafety(stop_after=0, reason="老板来电"))
        self.assertTrue(r["stopped"])
        self.assertEqual(r["fired"], 0)
        self.assertIn("老板来电", r["error"])

    def test_stop_during_final_step_reports_stopped_not_done(self):
        # 末步正好被踩死（wait 原语置停即早返回、逐字输入也会 break，见 Win32Sink.wait / HumanizingSink）：
        # for 循环会径直走完、来不及在"下一步前"查停，全靠收尾再查一次。stop_after=2 ＋ 2 步：两次逐步查停都放行
        # （两步都真发出），第 3 次（新增的收尾查停）才说"停了"——正是"最后一下在等待里被一脚踩死"的真实时序。
        s = cexec.CollectorSink()
        steps = [("type_text", "在吗"), ("wait", 5)]
        r = cexec.run_steps(steps, sink=s, safety=_FakeSafety(stop_after=2, reason="持续陪聊里一脚踩死"))
        self.assertTrue(r["stopped"], "末步在等待里被急停 → 必须如实报 stopped")
        self.assertFalse(r["done"], "被急停就绝不含糊报 done")
        self.assertFalse(r["ok"])
        self.assertIn("持续陪聊里一脚踩死", r["error"])
        self.assertEqual(r["fired"], 2)                        # 两步都进了执行（踩死发生在末步之中，不是没发）
        self.assertEqual(s.calls, [("type_text", "在吗"), ("wait", 5.0)])

    def test_clean_run_to_end_still_reports_done(self):
        # 回归护栏：全程没踩急停（stop_after=None 永不停）→ 照旧 done=True / stopped=False，
        # 新增的"收尾查停"绝不误伤正常跑完的序列（哪怕末步是 wait）。
        s = cexec.CollectorSink()
        r = cexec.run_steps([("type_text", "在吗"), ("wait", 1)], sink=s, safety=_FakeSafety())
        self.assertTrue(r["done"])
        self.assertFalse(r["stopped"])
        self.assertTrue(r["ok"])
        self.assertEqual(r["fired"], 2)


# ============== ④ 上限 / 遇错即停 / 绝不抛 ==============
class TestCapsAndRobust(unittest.TestCase):
    def test_max_steps_cap(self):
        s = cexec.CollectorSink()
        steps = [("move", (i, i)) for i in range(50)]
        r = cexec.run_steps(steps, sink=s, safety=_FakeSafety(), max_steps=10)
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 10)
        self.assertIn("上限", r["error"])

    def test_unknown_key_stops_honestly(self):
        s = cexec.CollectorSink()
        r = cexec.run_steps([("key_down", "ctrl"), ("key_down", "喵")], sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 1)                       # ctrl 发了，喵 认不出就停
        self.assertIn("认不出", r["error"])
        self.assertEqual(s.calls, [("key_down", 0x11), ("key_up", 0x11)],
                         "遇错收手必须把已按下的 ctrl 放开——留着卡键之后每一次点击都变成 Ctrl+点击")

    def test_bad_step_format_stops_honestly(self):
        s = cexec.CollectorSink()
        r = cexec.run_steps([("move", (1, 1)), "not-a-tuple"], sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 1)
        self.assertIn("格式不对", r["error"])

    def test_unknown_kind_stops_honestly(self):
        s = cexec.CollectorSink()
        r = cexec.run_steps([("teleport", 1)], sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertIn("不认识", r["error"])

    def test_sink_raising_is_reported_not_thrown(self):
        class _Boom(cexec.CollectorSink):
            def move(self, x, y):
                raise RuntimeError("驱动炸了")
        s = _Boom()
        r = cexec.run_steps([("move", (1, 1))], sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 0)
        self.assertIn("出错", r["error"])

    def test_empty_steps_is_done(self):
        s = cexec.CollectorSink()
        r = cexec.run_steps([], sink=s, safety=_FakeSafety())
        self.assertTrue(r["done"])
        self.assertEqual(r["fired"], 0)
        self.assertTrue(r["ok"])


# ============== ⑤ Win32Sink：可构造、不一调就发；utf-16 码元正确 ==============
class TestWin32SinkInert(unittest.TestCase):
    def test_construct_does_not_fire(self):
        # 仅构造，不调任何原语 → 不该碰外设、不该抛。
        cexec.Win32Sink()

    def test_utf16_units_ascii_and_cjk(self):
        self.assertEqual(cexec._utf16_units("AB"), [0x41, 0x42])
        self.assertEqual(cexec._utf16_units("你"), [0x4F60])   # U+4F60
        self.assertEqual(cexec._utf16_units(""), [])

    def test_utf16_units_surrogate_pair(self):
        # U+1F600（😀）= 代理对 D83D DE00，必须拆成两个 16 位码元。
        self.assertEqual(cexec._utf16_units("\U0001F600"), [0xD83D, 0xDE00])

    def test_base_sink_methods_raise_not_silent(self):
        # 基类绝不静默 no-op（漏实现要炸出来）。
        base = cexec.Sink()
        for fn in (lambda: base.move(0, 0), lambda: base.key_down(1), lambda: base.type_text("x")):
            with self.assertRaises(NotImplementedError):
                fn()


class TestWin32ExtendedKeys(unittest.TestCase):
    def test_arrows_and_navigation_carry_the_extended_flag(self):
        # 数字锁定开着时，Shift+方向键不带「扩展键」标志会被当成小键盘上的键：选中文字变成只移动光标。
        s, sent = cexec.Win32Sink(), []
        s._send_key = lambda vk, scan, flags: sent.append((vk, scan, flags))
        s._u = type("U", (), {"MapVirtualKeyW": lambda self, vk, kind: 0x4B if vk == 0x25 else 0x1E})()
        for vk in (0x25, 0x41):
            s.key_down(vk)
            s.key_up(vk)
        self.assertEqual(sent, [(0x25, 0x4B, 1), (0x25, 0x4B, 3), (0x41, 0x1E, 0), (0x41, 0x1E, 2)])
        for vk in (0x21, 0x22, 0x23, 0x24, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B):
            self.assertIn(vk, cexec._EXTENDED_VKS)

    def test_missing_scan_code_is_not_fatal(self):
        s, sent = cexec.Win32Sink(), []
        s._send_key = lambda vk, scan, flags: sent.append(scan)
        s._u = object()
        s.key_down(0x41)
        self.assertEqual(sent, [0], "查不到扫描码就按 0 发，和原来一样能用")


# ====== ⑤b 状态感知最大化：已最大化就一根手指都不动（用户 2026-06-23 真机指正固化的铁律）======
class _FakeUser32:
    """假 user32：只实现 maximize_window 真正用到的三个调用，全部可编排、可记录——绝不碰真窗口、绝不真最大化。
    GetForegroundWindow→给定前台 hwnd（0 表示读不到）；IsZoomed→是否已最大化；ShowWindow→只记录 (hwnd, cmd)。"""

    def __init__(self, foreground=4242, zoomed=False):
        self._foreground = foreground
        self._zoomed = zoomed
        self.show_calls = []                       # 记录每次 ShowWindow(hwnd, cmd)——验"到底动没动手、动手传的是不是 SW_MAXIMIZE"

    def GetForegroundWindow(self):
        return self._foreground

    def IsZoomed(self, hwnd):
        return 1 if self._zoomed else 0            # Win32 IsZoomed 返回非零即"已最大化"

    def ShowWindow(self, hwnd, cmd):
        self.show_calls.append((int(hwnd), int(cmd)))
        return True


class TestWin32SinkMaximize(unittest.TestCase):
    """状态感知最大化的真判（用户 2026-06-23 真机指正固化）：**已最大化就一根手指都不动**、没最大化才
    ShowWindow(SW_MAXIMIZE) 直接最大化、读不到前台就如实抛错。注入假 user32 → 确定性脱机验，绝不碰真窗口。
    （这正是修掉"开软件末步硬发 Win+↑、把已最大化的窗口反切回还原"那个真机坑的核心判据。）"""

    def _sink(self, foreground=4242, zoomed=False):
        s = cexec.Win32Sink()
        s._u = _FakeUser32(foreground=foreground, zoomed=zoomed)   # 注入假 user32：_user32() 见 _u 非 None 直接返它、不走 ctypes/平台判
        return s

    def test_not_maximized_calls_showwindow_maximize(self):
        # 没最大化 → 调一次 ShowWindow(前台 hwnd, SW_MAXIMIZE=3)，把窗口最大化。
        s = self._sink(foreground=4242, zoomed=False)
        s.maximize_window()
        self.assertEqual(s._u.show_calls, [(4242, cexec._SW_MAXIMIZE)])

    def test_already_maximized_is_noop(self):
        # **用户的规矩**：已最大化 → ShowWindow 一次都不调（一动反而把最大化切回还原）。
        s = self._sink(foreground=4242, zoomed=True)
        s.maximize_window()
        self.assertEqual(s._u.show_calls, [], "已最大化绝不再动手")

    def test_no_foreground_raises(self):
        # 读不到前台窗口（GetForegroundWindow 返回 0）→ 如实抛错，绝不瞎调 ShowWindow、绝不假装最大化过。
        s = self._sink(foreground=0, zoomed=False)
        with self.assertRaises(RuntimeError):
            s.maximize_window()
        self.assertEqual(s._u.show_calls, [], "读不到前台时绝不乱调 ShowWindow")

    def test_uses_sw_maximize_not_toggle(self):
        # 钉死用的是 SW_MAXIMIZE（只会最大化、绝不像 Win+↑ 那样在某些状态反切回还原）——cmd 必须正是 3。
        s = self._sink(foreground=777, zoomed=False)
        s.maximize_window()
        self.assertEqual(s._u.show_calls, [(777, 3)])
        self.assertEqual(cexec._SW_MAXIMIZE, 3)


# ====== ⑤c 有限轮询等窗口出现：开发文档 4.5「窗口没出现→有限轮询→超时明确报错、不盲目动别的窗口」======
class _WaitWindowSink(cexec.Win32Sink):
    """脱机替身：把 wait_window 真正用到的四个缝（列窗口 / 取时钟 / 停顿 / 查急停）全替成可编排的假动作。
    用来**确定性**地验有限轮询：窗口一出现就立刻返回、到点没出现就抛干净中文错、急停能中途踩死——
    绝不真碰窗口、绝不真睡、绝不真读时钟（假时钟随每轮停顿前进，确定性地走到超时）。"""

    def __init__(self, windows_by_tick=None, stop_at_check=None):
        super().__init__()
        # windows_by_tick：第 i 次"查窗口列表"返回的窗口集（编排"第几轮窗口才浮现"）；越界后沿用最后一帧
        self._windows_by_tick = windows_by_tick if windows_by_tick is not None else [[]]
        self._stop_at_check = stop_at_check     # 第几次"查急停"时说"停了"（None＝从不停）
        self.now = 0.0                          # 假时钟（_poll_now 读它、_poll_sleep 推它前进）
        self.list_calls = 0                     # 查了几次窗口列表
        self.sleeps = []                        # 每轮轮询间隔（证"绝不真睡"且节奏对）
        self.stop_checks = 0

    def _list_windows(self):
        i = min(self.list_calls, len(self._windows_by_tick) - 1)
        self.list_calls += 1
        return self._windows_by_tick[i]

    def _poll_now(self):
        return self.now

    def _poll_sleep(self, seconds):
        self.sleeps.append(float(seconds))
        self.now += float(seconds)              # 假时钟随每轮停顿前进 → 确定性地走到超时，绝不真睡

    def _poll_stopped(self):
        self.stop_checks += 1
        return self._stop_at_check is not None and self.stop_checks >= self._stop_at_check


class TestWaitWindowPolling(unittest.TestCase):
    """有限轮询的真判：窗口一出现就立刻继续（快则零点几秒）；到点没出现 → 抛**干净中文**错、绝不动别的窗口；
    急停先于一切、能中途踩死；空名不等不抛；调用方传的超时被夹到硬上限内。注入假窗口/假时钟 → 脱机确定性验。"""

    @staticmethod
    def _win(title):
        return {"title": title, "hwnd": 1, "process": ""}

    def test_returns_immediately_when_window_already_present(self):
        # 窗口头一轮就在 → 立刻返回：一次都不睡（软件秒开就秒继续，不再赌一个固定等待数）。
        s = _WaitWindowSink(windows_by_tick=[[self._win("企业微信")]])
        s.wait_window("企业微信", 8.0)
        self.assertEqual(s.list_calls, 1)
        self.assertEqual(s.sleeps, [], "窗口已在就绝不停顿，立刻继续")

    def test_returns_once_window_appears_after_a_few_polls(self):
        # 窗口第 3 轮才浮现 → 前两轮各停一次（每次 _WAIT_WINDOW_POLL），第 3 轮一见到就返回。
        s = _WaitWindowSink(windows_by_tick=[[], [], [self._win("企业微信 - 工作台")]])
        s.wait_window("企业微信", 8.0)
        self.assertEqual(s.list_calls, 3)
        self.assertEqual(s.sleeps, [cexec._WAIT_WINDOW_POLL, cexec._WAIT_WINDOW_POLL])

    def test_matches_on_process_name_too(self):
        # 标题没含名、但进程名含 → 也算"已出现"（有些软件标题花、进程名才是 WXWork.exe 这类）。
        s = _WaitWindowSink(windows_by_tick=[[{"title": "聊天", "hwnd": 1, "process": "WXWork.exe"}]])
        s.wait_window("wxwork", 8.0)
        self.assertEqual(s.list_calls, 1)

    def test_timeout_raises_clean_chinese_and_mentions_not_touching_others(self):
        # 一直没出现 → 到点抛**干净中文**错：含"没等到"+软件名+"没有去动别的窗口"，且绝不含英文步骤名。
        s = _WaitWindowSink(windows_by_tick=[[]])     # 永远空 → 必超时
        with self.assertRaises(RuntimeError) as ctx:
            s.wait_window("企业微信", 1.0)
        msg = str(ctx.exception)
        self.assertIn("没等到", msg)
        self.assertIn("企业微信", msg)
        self.assertIn("没有去动别的窗口", msg)         # 开发文档 4.5 的承诺：不盲目动别的窗口
        self.assertNotIn("wait_window", msg, "英文步骤名绝不漏到话里")

    def test_stop_interrupts_polling_immediately(self):
        # 急停先于一切：第一次查急停就置停 → 立刻抛"被紧急停止"、连窗口列表都不查。
        s = _WaitWindowSink(windows_by_tick=[[]], stop_at_check=1)
        with self.assertRaises(RuntimeError) as ctx:
            s.wait_window("企业微信", 8.0)
        self.assertIn("紧急停止", str(ctx.exception))
        self.assertEqual(s.list_calls, 0, "已急停就绝不再查窗口、绝不傻等")

    def test_empty_name_returns_without_waiting(self):
        # 名字为空 → 不等、不抛、不卡：直接返回（没东西可等）。
        s = _WaitWindowSink(windows_by_tick=[[]])
        s.wait_window("   ", 8.0)
        self.assertEqual(s.list_calls, 0)
        self.assertEqual(s.sleeps, [])

    def test_timeout_clamped_to_cap(self):
        # 调用方传了超大超时（999 秒）→ 被夹到硬上限：超时话术里报的是上限秒数（约15秒），绝不真等 999 秒。
        s = _WaitWindowSink(windows_by_tick=[[]])
        with self.assertRaises(RuntimeError) as ctx:
            s.wait_window("企业微信", 999.0)
        self.assertIn("约%d秒" % int(round(cexec._WAIT_WINDOW_CAP)), str(ctx.exception))


class TestWaitInterruptible(unittest.TestCase):
    """盲等一段（wait 原语）现在也**分小段轮询、每段之间查急停**——与 wait_window 复用同一套可替身 _poll_* 插件。
    要害（聊天持续陪聊全是"发完等对方回"的盲等）：用户随时按下全局急停，正等着的这一下也能当场收手、不必干等到这段睡完。
    复用 _WaitWindowSink 的假时钟 / 假睡 / 可编排急停 → 脱机确定性验：没停时累计睡满且总时长不变、被停时提前返回。"""

    def test_sleeps_out_full_budget_when_not_stopped(self):
        # 没被急停：累计睡满 seconds（拆成若干小段），总时长与旧版 time.sleep 一致 → 拟人化节奏零变化。
        s = _WaitWindowSink()                          # stop_at_check=None → 从不停
        s.wait(1.0)
        self.assertAlmostEqual(sum(s.sleeps), 1.0, places=6)                    # 累计睡满，总时长不变
        self.assertTrue(all(x <= cexec._WAIT_WINDOW_POLL for x in s.sleeps))    # 每小段都不超一个轮询粒度
        self.assertGreaterEqual(len(s.sleeps), 3, "确实被拆成了小段、不是一口气睡满")

    def test_stop_ends_wait_early(self):
        # 第 3 次查急停时置停 → 这段盲等提前收手：只睡了两小段，绝不干等满 10 秒（急停当场生效）。
        s = _WaitWindowSink(stop_at_check=3)
        s.wait(10.0)
        self.assertEqual(len(s.sleeps), 2, "被急停就提前结束、绝不睡满整段")
        self.assertLess(s.now, 10.0, "远没走到 10 秒就返回了")

    def test_last_partial_chunk_does_not_overshoot(self):
        # 余量不足一小段时，最后一段只睡余量（min(_WAIT_WINDOW_POLL, remaining)）→ 睡满而绝不睡过头。
        s = _WaitWindowSink()
        s.wait(0.6)
        self.assertAlmostEqual(sum(s.sleeps), 0.6, places=6)
        self.assertLessEqual(s.sleeps[-1], cexec._WAIT_WINDOW_POLL, "末段绝不超一个轮询粒度")

    def test_zero_negative_and_bad_seconds_return_without_sleeping(self):
        # 0 / 负数 / 坏值（None / 非数字）→ 立即返回、一段都不睡（不卡、不抛）。
        for bad in (0, 0.0, -5, "x", None):
            s = _WaitWindowSink()
            s.wait(bad)
            self.assertEqual(s.sleeps, [], "非正数 / 坏秒数绝不睡：%r" % (bad,))

    def test_collector_sink_wait_still_records_single_call(self):
        # 零回归护栏：演练 / 门禁用的 CollectorSink.wait 一如既往只记一条 ("wait", 秒)——
        # 所有靠 CollectorSink 断言节奏形状的门禁逐字节不变（分小段轮询只发生在真 Win32Sink 里）。
        c = cexec.CollectorSink()
        c.wait(2.5)
        self.assertEqual(c.calls, [("wait", 2.5)])


class TestWaitWindowDispatchAbort(unittest.TestCase):
    """派发层命门：等窗口没等到时，run_steps 必须当场收手、**绝不让后续「最大化」落到别的（错的）窗口上**；
    且超时/急停的干净中文原因**原样上抛**，绝不被套上"发出[英文步骤名]时出错"的壳（用户看不懂英文）。"""

    def test_timeout_aborts_before_maximize_and_surfaces_clean_chinese(self):
        class _Timeout(cexec.CollectorSink):
            def wait_window(self, name, timeout):
                raise RuntimeError("等了约8秒也没等到「企业微信」的窗口出现，没有去动别的窗口。")
        s = _Timeout()
        r = cexec.run_steps(
            [("type_text", "企业微信"),
             ("wait_window", {"name": "企业微信", "timeout": 8.0}),
             ("maximize_window",)],
            sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 1)                    # 只发到打字；等窗口没成 → 后续最大化绝不发
        self.assertEqual(s.calls, [("type_text", "企业微信")], "最大化这步绝没落到别的窗口上")
        self.assertIn("没等到", r["error"])                # 干净中文原样上抛
        self.assertNotIn("wait_window", r["error"], "英文步骤名绝不原样漏给用户")
class _GuardSink(cexec.Win32Sink):
    """脱机替身：把 Win32Sink 里碰系统的几个缝（列窗口 / 切前台 / 读前台 / 停顿 / 打字）全替成可编排的假动作，
    用来**确定性**地测"前台守卫"的核实 + 重试 + 失败收手逻辑——绝不真碰外设、绝不真睡、绝不真打字。"""

    def __init__(self, windows=None, reads=None):
        super().__init__()
        self._windows = windows or []
        self._reads = list(reads or [])        # 每次"读前台"依次返回这些 hwnd（编排成功/失败）
        self.sets = []                          # 记录每次切前台 (hwnd, 是否用了 ALT 解锁)
        self.waits = []                         # 记录每次停顿秒数（不真睡）
        self.typed = []                         # 记录打了什么字（用来证"没往错窗口打"）
        self.keys = []                          # 记录按了哪些键（用来证"发送 Enter 没按下"）

    def _list_windows(self):
        return self._windows

    def _set_foreground(self, hwnd, nudge=False):
        self.sets.append((int(hwnd), bool(nudge)))

    def _read_foreground(self):
        return self._reads.pop(0) if self._reads else None

    def wait(self, seconds):
        self.waits.append(float(seconds))

    def type_text(self, text):
        self.typed.append(text)

    def key_down(self, vk):                     # 替掉真发键——只记录，证"发送键到底按没按"
        self.keys.append(("down", int(vk)))

    def key_up(self, vk):
        self.keys.append(("up", int(vk)))


class TestForegroundGuard(unittest.TestCase):
    """前台守卫：找窗口（先精确再子串）→ 切前台 → **读回核实**；不到位就用 ALT 解锁重试，再不到位 → 抛错让整条序列
    在打字**之前**收手。聊天自动化最容易"切窗没成却照样打字"，内容落进错窗口——这道守卫专堵此口。全程替身、脱机、确定。"""

    WINS = [
        {"title": "飞书", "hwnd": 68208},
        {"title": "钉钉 - 工作台", "hwnd": 330120},
    ]

    def test_resolve_exact_title(self):
        s = _GuardSink(windows=self.WINS)
        self.assertEqual(s._resolve_window("飞书"), 68208)

    def test_resolve_substring_title(self):
        s = _GuardSink(windows=self.WINS)
        self.assertEqual(s._resolve_window("钉钉"), 330120)   # 子串命中"钉钉 - 工作台"

    def test_window_on_another_virtual_desktop(self):
        """Windows：微信放在第二个虚拟桌面，照样能按名字切过去；眼前有同名的，先用眼前的。"""
        s = _GuardSink(windows=self.WINS, reads=[77])
        s._other_desktop_windows = lambda: [{"title": "微信", "process": "WeChat.exe", "hwnd": 77}, {"title": "飞书", "hwnd": 78}]
        s.focus_window("微信")
        self.assertEqual(s.sets, [(77, False)])
        self.assertEqual(s._resolve_window("wechat"), 77, "按进程名也找得到")
        self.assertEqual(s._resolve_window("飞书"), 68208)
        s.wait_window("微信", 0)
        s._reads = [68208]
        with self.assertRaises(RuntimeError, msg="它不在最前面：发送前的核对照样收手"):
            s.ensure_foreground("微信")

    def test_resolve_not_found_raises(self):
        s = _GuardSink(windows=self.WINS)
        with self.assertRaises(RuntimeError):
            s._resolve_window("微信")

    def test_resolve_empty_name_raises(self):
        s = _GuardSink(windows=self.WINS)
        with self.assertRaises(RuntimeError):
            s._resolve_window("   ")

    def test_verified_on_first_try_no_alt(self):
        # 头一次切就核实到位 → 只切一次、不动 ALT、切完停一下再读。
        s = _GuardSink(windows=self.WINS, reads=[68208])
        s.focus_window("飞书")
        self.assertEqual(s.sets, [(68208, False)])
        self.assertEqual(len(s.waits), 1)

    def test_retry_with_alt_then_succeeds(self):
        # 头次前台不是它（被别的窗口占着）→ 第二次用 ALT 解锁重试，这次到位。
        s = _GuardSink(windows=self.WINS, reads=[999, 68208])
        s.focus_window("飞书")
        self.assertEqual(s.sets[0], (68208, False))   # 头次直来，不动 ALT
        self.assertEqual(s.sets[1], (68208, True))    # 不灵 → 第二次 ALT 解锁
        self.assertEqual(len(s.sets), 2)

    def test_never_foreground_raises_after_attempts(self):
        # 连试都核实不到 → 抛错（试满 2 次才放弃）。
        s = _GuardSink(windows=self.WINS, reads=[999, 888])
        with self.assertRaises(RuntimeError):
            s.focus_window("飞书")
        self.assertEqual(len(s.sets), 2)

    def test_guard_aborts_sequence_before_typing(self):
        # **命门**：切窗核实不到位时，run_steps 必须在打字**之前**就收手——一个字都不许落进（错的）窗口。
        s = _GuardSink(windows=self.WINS, reads=[999, 888])
        r = cexec.run_steps([("focus_window", "飞书"), ("type_text", "你好，世界！")],
                            sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 0)        # focus 这步就没成，整条没发出去
        self.assertEqual(s.typed, [])          # 绝没往窗口里打任何字
        self.assertIn("前台", r["error"])      # 错因如实写明：切前台没核实到位

    def test_guard_ok_then_types_through(self):
        # 正路：切窗核实到位 → 后续打字照常发；行为不被守卫误伤。
        s = _GuardSink(windows=self.WINS, reads=[68208])
        r = cexec.run_steps([("focus_window", "飞书"), ("type_text", "你好，小鑫！")],
                            sink=s, safety=_FakeSafety())
        self.assertTrue(r["ok"])
        self.assertTrue(r["done"])
        self.assertEqual(r["fired"], 2)
        self.assertEqual(s.typed, ["你好，小鑫！"])


# ============== ②c 发送前姊妹保险：ensure_foreground 只核实"仍在目标窗口"、绝不切窗，飘走就拦住 Enter ==============
class TestEnsureForeground(unittest.TestCase):
    """focus_window 守的是"切窗那一刻"；但切窗到真正按"发送"(Enter)之间，拟人化逐字输入要花好几秒，
    这中间前台可能被弹窗/通知抢走。ensure_foreground 在按 Enter 前再核实一次：仍在目标窗口才放行、飘走就抛错——
    让 run_steps 把发送**拦在门外**。本检查**只读、绝不动窗口**（不切前台、不点 ALT）。全程替身、脱机、确定。"""

    WINS = [
        {"title": "飞书", "hwnd": 68208},
        {"title": "钉钉 - 工作台", "hwnd": 330120},
    ]

    def test_passes_when_still_on_target_and_never_switches(self):
        # 前台仍是目标 → 不抛；且**绝不切窗、绝不停顿**（纯只读复核，一根手指都不动）。
        s = _GuardSink(windows=self.WINS, reads=[68208])
        s.ensure_foreground("飞书")
        self.assertEqual(s.sets, [])      # 没切过窗
        self.assertEqual(s.waits, [])     # 没停顿过

    def test_raises_when_foreground_drifted(self):
        # 前台已飘走（被别的窗口占着）→ 抛错；仍然绝不切窗（只核实、不抢回）。
        s = _GuardSink(windows=self.WINS, reads=[999])
        with self.assertRaises(RuntimeError):
            s.ensure_foreground("飞书")
        self.assertEqual(s.sets, [])

    def test_raises_when_window_not_found(self):
        s = _GuardSink(windows=self.WINS, reads=[68208])
        with self.assertRaises(RuntimeError):
            s.ensure_foreground("微信")     # 压根没这窗口

    def test_blocks_send_when_focus_drifts_before_enter(self):
        # **命门·姊妹版**：切窗到位 → 慢慢打字 → 真正按"发送"(Enter)前再核实一次；
        # 这中间前台被抢走 → ensure_foreground 让 Enter **绝不按下**：消息宁可不发，也绝不发进错窗口。
        s = _GuardSink(windows=self.WINS, reads=[68208, 999])   # 切窗时在飞书；到发送前已飘走
        r = cexec.run_steps(
            [("focus_window", "飞书"),
             ("type_text", "你好，世界！"),
             ("ensure_foreground", "飞书"),
             ("key_down", "enter"), ("key_up", "enter")],
            sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(r["fired"], 2)            # 只发到打字为止；核实没过，发送被拦在门外
        self.assertEqual(s.typed, ["你好，世界！"])
        self.assertEqual(s.keys, [])               # **Enter 绝没按下**——消息没被发出去
        self.assertIn("错窗口", r["error"])        # 错因如实写明：怕发进错窗口

    def test_passes_then_send_goes_through(self):
        # 正路：切窗到位 → 打字 → 发送前核实仍在飞书 → Enter 照常按下、消息发出；不被保险误伤。
        s = _GuardSink(windows=self.WINS, reads=[68208, 68208])  # 切窗在飞书；发送前仍在飞书
        r = cexec.run_steps(
            [("focus_window", "飞书"),
             ("type_text", "你好，小鑫！"),
             ("ensure_foreground", "飞书"),
             ("key_down", "enter"), ("key_up", "enter")],
            sink=s, safety=_FakeSafety())
        self.assertTrue(r["ok"])
        self.assertTrue(r["done"])
        self.assertEqual(r["fired"], 5)
        self.assertEqual(s.typed, ["你好，小鑫！"])
        self.assertEqual(s.keys, [("down", 0x0D), ("up", 0x0D)])   # Enter 真按下 → 消息发出

    def test_collector_records_ensure_foreground(self):
        # 演练口子（零外设）也要认得这步：记成 ("ensure_foreground", 目标)，给审计/演练看。
        col = cexec.CollectorSink()
        r = cexec.run_steps([("ensure_foreground", "飞书")], sink=col, safety=_FakeSafety())
        self.assertTrue(r["ok"])
        self.assertEqual(col.calls, [("ensure_foreground", "飞书")])


# ============== ③ HumanizingSink：防风控拟人化外壳（包住 CollectorSink 脱机验节奏形状） ==============
class TestHumanizingSink(unittest.TestCase):
    """把"瞬移/秒按/整段秒输"抹成"像真人"——逐字打、走轨迹、按下到抬起有停顿；急停能中途踩死；
    读不到光标就退化成"直接到位"绝不卡；scroll/按键/切窗口/wait 原样透传；同种子→逐底层调用完全一致。
    全用 CollectorSink 只记录、零外设。"""

    def _mk(self, seed=123, stop=None, cursor=None, pre_delay=0.0):
        col = cexec.CollectorSink()
        h = cexec.HumanizingSink(
            col, profile="im", rng=crisk.new_rng(seed),
            should_stop=(stop if stop is not None else (lambda: False)),
            cursor_pos=(cursor if cursor is not None else (lambda: None)),
            pre_delay=pre_delay,
        )
        return col, h

    def test_type_text_is_per_char_with_waits(self):
        col, h = self._mk(seed=1)
        h.type_text("abc")
        typed = [c[1] for c in col.calls if c[0] == "type_text"]
        self.assertEqual(typed, ["a", "b", "c"], "逐字发、不是整段灌进去")
        self.assertEqual("".join(typed), "abc", "一个字都不能丢")
        self.assertTrue(any(c[0] == "wait" for c in col.calls), "字与字之间有停顿")

    def test_type_text_chinese_lossless(self):
        col, h = self._mk(seed=2)
        h.type_text("你好世界")
        typed = "".join(c[1] for c in col.calls if c[0] == "type_text")
        self.assertEqual(typed, "你好世界")

    def test_move_with_known_cursor_traces_and_lands_exact(self):
        col, h = self._mk(seed=3, cursor=lambda: (0, 0))
        h.move(100, 200)
        moves = [c for c in col.calls if c[0] == "move"]
        self.assertGreaterEqual(len(moves), 2, "走轨迹、不是一步瞬移")
        self.assertEqual(moves[-1], ("move", 100, 200), "末点必精确落在目标")

    def test_move_without_cursor_teleports_once(self):
        # 读不到当前光标（cursor_pos→None）→ 这一步直接到位、绝不卡死。
        col, h = self._mk(seed=3, cursor=lambda: None)
        h.move(100, 200)
        moves = [c for c in col.calls if c[0] == "move"]
        self.assertEqual(moves, [("move", 100, 200)])

    def test_second_move_traces_from_last_point(self):
        # 第一次到位后记下落点；第二次从那个落点走轨迹（不必再读光标）。
        col, h = self._mk(seed=4, cursor=lambda: None)
        h.move(100, 100)
        col.calls.clear()
        h.move(300, 400)
        moves = [c for c in col.calls if c[0] == "move"]
        self.assertGreaterEqual(len(moves), 2, "第二段走轨迹")
        self.assertEqual(moves[-1], ("move", 300, 400))

    def test_mouse_down_holds_up_does_not(self):
        col, h = self._mk(seed=5)
        h.mouse_down("left")
        self.assertEqual(col.calls[0], ("mouse_down", "left"))
        self.assertEqual(col.calls[1][0], "wait", "按下后停一下再抬（像真人按键）")
        self.assertGreater(col.calls[1][1], 0.0)
        col.calls.clear()
        h.mouse_up("left")
        self.assertEqual(col.calls, [("mouse_up", "left")], "抬起不额外停留")

    def test_stop_aborts_mid_type(self):
        # 急停纵深：逐字之间查急停，一停立刻收手——绝不把整段打完。
        flips = {"n": 0}

        def stop():
            flips["n"] += 1
            return flips["n"] > 2          # 第 3 次询问起说"停了"

        col, h = self._mk(seed=6, stop=stop)
        h.type_text("abcdefgh")
        typed = "".join(c[1] for c in col.calls if c[0] == "type_text")
        self.assertLess(len(typed), 8, "急停后立刻收手、不打完整段")
        self.assertGreaterEqual(len(typed), 1)

    def test_passthrough_scroll_keys_focus_wait(self):
        # 这些动作没有"瞬移/秒输"特征 → 原样透传给内层，绝不另加节奏。
        col, h = self._mk(seed=7)
        h.scroll(0, -360)
        h.key_down(0x11)
        h.key_up(0x11)
        h.focus_window("微信")
        h.wait(0.5)
        self.assertEqual(col.calls, [
            ("scroll", 0, -360),
            ("key_down", 0x11),
            ("key_up", 0x11),
            ("focus_window", "微信"),
            ("wait", 0.5),
        ])

    def test_deterministic_same_seed(self):
        col1, h1 = self._mk(seed=99, cursor=lambda: (5, 5))
        col2, h2 = self._mk(seed=99, cursor=lambda: (5, 5))
        for h in (h1, h2):
            h.move(200, 150)
            h.mouse_down("left")
            h.mouse_up("left")
            h.type_text("你好ok")
        self.assertEqual(col1.calls, col2.calls, "同种子 → 逐底层调用完全一致（可断言、可复现）")

    # —— 频率限速（pre_delay）：开手前先停一次，由 cgov 治理层算出、经拟人化壳唯一节奏口发出 ——
    def test_pre_delay_leads_with_one_wait(self):
        # 带限速 → 第一条底层调用必是这次"开手前的停顿"，停够再动手。
        col, h = self._mk(seed=10, pre_delay=5.0)
        h.move(100, 200)
        self.assertEqual(col.calls[0], ("wait", 5.0), "限速停顿要排在所有动作之前")
        self.assertIn(("move", 100, 200), col.calls)

    def test_pre_delay_fires_only_once(self):
        # 一次动作里跨多条原语也只补一次停顿（不是每条原语都停）。
        col, h = self._mk(seed=11, pre_delay=5.0)
        h.move(100, 200)
        h.type_text("hi")
        leads = [c for c in col.calls if c == ("wait", 5.0)]
        self.assertEqual(len(leads), 1, "限速停顿至多发一次")
        self.assertEqual(h._pre_pending, 0.0, "发过后内部待发量清零")

    def test_no_pre_delay_no_leading_wait(self):
        # 不限速（默认 0）→ 绝不无故插停顿，行为与从前一模一样。
        col, h = self._mk(seed=12)            # pre_delay 默认 0.0
        h.move(100, 200)
        self.assertEqual(col.calls, [("move", 100, 200)], "无限速 → 不多插任何 wait")

    def test_pre_delay_skipped_when_stopped(self):
        # 急停时连这次限速停顿都不发、更不卡——一停立刻收手。
        col, h = self._mk(seed=13, stop=lambda: True, pre_delay=5.0)
        h.move(100, 200)
        self.assertNotIn(("wait", 5.0), col.calls, "急停时不发限速停顿")
        self.assertEqual(h._pre_pending, 0.0, "待发量照样清零、不残留")


# ============== ⑦ 收手必清场：急停 / 末步收尾查停 / 上限 / 失败 / 异常五条收手路都不许把按着的键留下 ==============
class TestReleaseAllOnExits(unittest.TestCase):
    """T162：组合键是「按下修饰键 → 按主键 → 反序放开」、拖拽是「按下左键 → 移动 → 放开」——
    收手若停在中间那几步，Ctrl / Shift / 鼠标左键就永远留在按下态：之后每一次点击都变 Ctrl+点击、
    每一次打字都变大写、整个桌面在拖框，比"没停下来"还危险。这里把**五条收手出口各自清场**钉死，
    并钉死「干净跑完那条出口一步都不多发」（清场只属于收手路）。全程 CollectorSink、零外设。

    数据根隔离（与 test_csafety._StopBase 同一把尺）：下面两条要**真落跨进程旗文件**，
    必须先把 OWLAGENT_APP_DATA 指到临时目录——绝不往用户真数据根写旗（那会把本机正在跑的
    操作电脑一脚踩停），收尾的 reset_stop 也绝不误删用户自己升起的那面旗。"""

    def setUp(self):
        self._old_app = os.environ.get("OWLAGENT_APP_DATA")
        self._tmp = tempfile.mkdtemp(prefix="owlagent_t162_")
        os.environ["OWLAGENT_APP_DATA"] = self._tmp

    def tearDown(self):
        if self._old_app is None:
            os.environ.pop("OWLAGENT_APP_DATA", None)
        else:
            os.environ["OWLAGENT_APP_DATA"] = self._old_app
        shutil.rmtree(self._tmp, ignore_errors=True)

    @staticmethod
    def _leftover(calls):
        """按调用序算「按下了还没放开」的残留：键按虚拟码、鼠标按键名，各自配对抵消。"""
        keys, buttons = [], []
        for c in calls:
            if c[0] == "key_down":
                keys.append(c[1])
            elif c[0] == "key_up" and c[1] in keys:
                keys.remove(c[1])
            elif c[0] == "mouse_down":
                buttons.append(c[1])
            elif c[0] == "mouse_up" and c[1] in buttons:
                buttons.remove(c[1])
        return keys + buttons

    def test_release_on_stop_frees_modifier(self):
        # 急停出口：Ctrl 已按下、主键还没敲的当口被一脚踩死 → 收手前必须把 Ctrl 放开。
        s = cexec.CollectorSink()
        steps = [("key_down", "ctrl"), ("move", (1, 1)), ("key_down", "s")]
        r = cexec.run_steps(steps, sink=s, safety=_FakeSafety(stop_after=2, reason="踩死在组合键中间"))
        self.assertTrue(r["stopped"])
        self.assertEqual(s.calls[-1], ("key_up", 0x11), "急停收手末尾必须把 ctrl 放开")
        self.assertEqual(self._leftover(s.calls), [], "残留按键必须是 0 个")

    def test_release_on_stop_frees_mouse_during_drag(self):
        # 急停出口·鼠标：左键按着正在拖的当口被踩死 → 必须松开左键，绝不把桌面留在拖框态。
        s = cexec.CollectorSink()
        r = cexec.run_steps(cinput.plan_drag((0, 0), (100, 100)), sink=s,
                            safety=_FakeSafety(stop_after=2, reason="拖到一半踩死"))
        self.assertTrue(r["stopped"])
        self.assertEqual(s.calls[-1], ("mouse_up", "left"), "拖拽中途急停必须松开左键")
        self.assertEqual(self._leftover(s.calls), [])

    def test_release_on_failure_exit(self):
        # 失败出口：认不出的步骤让整条序列收手 → 前面已按下的 shift 必须放开。
        s = cexec.CollectorSink()
        r = cexec.run_steps([("key_down", "shift"), ("teleport", 1)], sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(s.calls, [("key_down", 0x10), ("key_up", 0x10)])

    def test_release_on_max_steps_cap(self):
        # 上限出口（卡片没列、但它一样能停在组合键中间）：撞上限收手照样清场。
        s = cexec.CollectorSink()
        steps = [("key_down", "ctrl")] + [("move", (i, i)) for i in range(10)]
        r = cexec.run_steps(steps, sink=s, safety=_FakeSafety(), max_steps=3)
        self.assertFalse(r["ok"])
        self.assertIn("上限", r["error"])
        self.assertEqual(s.calls[-1], ("key_up", 0x11), "撞上限收手也要把 ctrl 放开")
        self.assertEqual(self._leftover(s.calls), [])

    def test_release_on_exception_exit(self):
        # 异常兜底出口：连查急停这一步本身都炸了 → 收手前仍要松手（左键按着最危险）。
        class _BoomSafety:
            def __init__(self):
                self.n = 0

            def is_stopped(self):
                self.n += 1
                if self.n >= 2:
                    raise RuntimeError("急停通道自己炸了")
                return False

            def stop_reason(self):
                return ""

        s = cexec.CollectorSink()
        r = cexec.run_steps([("mouse_down", "left"), ("move", (1, 1))], sink=s, safety=_BoomSafety())
        self.assertFalse(r["ok"])
        self.assertIn("出错", r["error"])
        self.assertIn(("mouse_up", "left"), s.calls, "异常兜底也要松开左键")
        self.assertEqual(self._leftover(s.calls), [])

    def test_no_release_on_clean_done(self):
        # 反向哨兵：干净跑完那条出口**一步都不多发**（与 test_bad_button_falls_back_left 同一条契约的正面钉子）。
        s = cexec.CollectorSink()
        r = cexec.run_steps([("mouse_down", "weird")], sink=s, safety=_FakeSafety())
        self.assertTrue(r["done"])
        self.assertEqual(s.calls, [("mouse_down", "left")], "成功路绝不多发清场原语")

    def test_release_is_idempotent_and_never_throws(self):
        s = cexec.CollectorSink()
        s.key_down(0x11)
        self.assertEqual(s.release_all(), 1)
        self.assertEqual(s.release_all(), 0, "放完账本即空，再调是 0（幂等）")
        self.assertEqual(cexec.Sink().release_all(), 0, "基类 release_all 刻意不抛——收手路上再炸一次比卡键更糟")

    def test_release_survives_sink_refusing_to_release(self):
        # 真发后端拒了这一下放开 → 也把它从账上划掉，绝不卡在死循环里反复重试同一个放不开的键。
        class _NoRelease(cexec.CollectorSink):
            def key_up(self, vk):
                raise RuntimeError("系统拒绝松开")
        s = _NoRelease()
        s.key_down(0x11)
        self.assertEqual(s.release_all(), 0)
        self.assertEqual(s.release_all(), 0, "放不掉也只试一次，绝不反复重试")

    def test_release_after_stop_flag_file(self):
        # 卡片验收明列的那条：后端落了跨进程旗文件 → 引擎停手路上照样调一次清场（这里没按下过键，故放开 0 个）。
        flag = csafety._stop_flag_path()
        calls_n = {"n": 0}

        class _Counting(cexec.CollectorSink):
            def release_all(self):
                calls_n["n"] += 1
                return super().release_all()

        s = _Counting()
        try:
            os.makedirs(os.path.dirname(flag), exist_ok=True)
            with open(flag, "w", encoding="utf-8") as f:
                f.write("后端点了停止")
            r = cexec.run_steps([("key_down", "ctrl"), ("move", (1, 1))], sink=s)   # 默认 safety=csafety
            self.assertTrue(r["stopped"])
            self.assertEqual(r["fired"], 0)
            self.assertEqual(calls_n["n"], 1, "收到旗文件停手后 release_all 恰调 1 次")
            self.assertEqual(s.calls, [], "开跑前就有旗＝一个原语都没发，也就没得放")
        finally:
            csafety.reset_stop()                       # 一定要清，绝不把旗留给后面的用例

    def test_release_after_stop_flag_raised_midway(self):
        # 更狠的一条：ctrl 已按下之后后端才落旗 → 下一步查停即收手，且必须把 ctrl 放开。
        flag = csafety._stop_flag_path()

        class _RaiseFlagMidway:
            """真实时序替身：第 1 次查停放行，之后落旗并转问真 csafety（走的就是生产那条旗文件通道）。"""

            def __init__(self):
                self.n = 0

            def is_stopped(self):
                self.n += 1
                if self.n == 2:
                    os.makedirs(os.path.dirname(flag), exist_ok=True)
                    with open(flag, "w", encoding="utf-8") as f:
                        f.write("后端点了停止")
                return csafety.is_stopped()

            def stop_reason(self):
                return csafety.stop_reason()

        s = cexec.CollectorSink()
        try:
            r = cexec.run_steps([("key_down", "ctrl"), ("move", (1, 1))], sink=s, safety=_RaiseFlagMidway())
            self.assertTrue(r["stopped"])
            self.assertEqual(r["fired"], 1)
            self.assertEqual(s.calls, [("key_down", 0x11), ("key_up", 0x11)])
        finally:
            csafety.reset_stop()

    def test_live_sinks_registry_is_clean_after_run(self):
        # 登记簿进出配平：正常跑完、失败收手、异常兜底三条路后都不许留在簿上（留了就等于泄漏一份手）。
        before = list(cexec._LIVE_SINKS)
        cexec.run_steps([("move", (1, 1))], sink=cexec.CollectorSink(), safety=_FakeSafety())
        cexec.run_steps([("teleport", 1)], sink=cexec.CollectorSink(), safety=_FakeSafety())

        class _BoomSafety:
            def is_stopped(self):
                raise RuntimeError("炸了")

            def stop_reason(self):
                return ""
        cexec.run_steps([("move", (1, 1))], sink=cexec.CollectorSink(), safety=_BoomSafety())
        self.assertEqual(cexec._LIVE_SINKS, before, "run_steps 出来必须把 sink 从簿上摘干净")

    def test_release_all_live_from_another_thread(self):
        # 急停热键的回调跑在**监听线程**里：它得能从另一个线程把此刻按着的键松开（run_steps 正卡在一记盲等时的活路）。
        import threading
        s = cexec.CollectorSink()
        cexec._LIVE_SINKS.append(s)
        try:
            s.key_down(0x11)
            got = {}
            t = threading.Thread(target=lambda: got.setdefault("n", cexec.release_all_live()))
            t.start()
            t.join(5)
            self.assertEqual(got.get("n"), 1, "另一线程调 release_all_live 必须真放开一个")
            self.assertEqual(s.calls[-1], ("key_up", 0x11))
            self.assertEqual(cexec.release_all_live(), 0, "幂等：放完再调是 0")
        finally:
            try:
                cexec._LIVE_SINKS.remove(s)
            except ValueError:
                pass

    def test_humanizing_sink_release_passes_through_without_rhythm(self):
        # 清场是收尾、不是动作：直穿内层，绝不加拟人化节奏、也绝不触发限速停顿（急停时最不该先睡几秒再放手）。
        col = cexec.CollectorSink()
        h = cexec.HumanizingSink(col, profile="im", rng=crisk.new_rng(1),
                                 should_stop=lambda: False, cursor_pos=lambda: None, pre_delay=5.0)
        h.key_down(0x11)
        col.calls.clear()
        self.assertEqual(h.release_all(), 1)
        self.assertEqual(col.calls, [("key_up", 0x11)], "清场只发放开、不掺任何 wait")


# ============== ⑧ 软换行复合原语：一步展开成四记真原语（步数与行数解耦的地基） ==============
class TestSoftNewlinePrimitive(unittest.TestCase):
    """长消息发不完整的根子：一个换行展开成 4 步，60 行正文 = 299 步，撞爆 200 步上限——
    字打了一半、结尾那记回车根本没发、消息卡在输入框里。折成一条复合原语后「一行一步」，
    但**发到系统的键序逐字节不变**（下面第一条就是这个钉子）。"""

    def test_soft_newline_expands_to_four_primitives(self):
        s = cexec.CollectorSink()
        r = cexec.run_steps([("soft_newline", None)], sink=s, safety=_FakeSafety())
        self.assertEqual(s.calls, [("key_down", 0x10), ("key_down", 0x0D),
                                   ("key_up", 0x0D), ("key_up", 0x10)],
                         "折步绝不改真发的键序：仍是 Shift↓ 回车↓ 回车↑ Shift↑")
        self.assertEqual(r["fired"], 1, "一条复合原语只记 1 步——步数与行数解耦靠的就是这条")
        self.assertTrue(r["done"])

    def test_soft_newline_takes_no_argument_from_model(self):
        # 安全：键写死 shift+enter、参数一律不看——模型无法借它按任意键，危险快捷键黑名单一点没被绕过。
        s = cexec.CollectorSink()
        cexec.run_steps([("soft_newline", "ctrl+alt+del")], sink=s, safety=_FakeSafety())
        self.assertEqual(s.calls, [("key_down", 0x10), ("key_down", 0x0D),
                                   ("key_up", 0x0D), ("key_up", 0x10)], "参数被彻底无视")

    def test_soft_newline_midfail_releases_shift(self):
        # 展开到一半被系统拒 → 失败收手，shift 绝不留在按下态（否则之后打的字全变大写）。
        class _FailSecondKeyDown(cexec.CollectorSink):
            def __init__(self):
                super().__init__()
                self.downs = 0

            def key_down(self, vk):
                self.downs += 1
                if self.downs == 2:
                    raise RuntimeError("系统拒发")
                super().key_down(vk)
        s = _FailSecondKeyDown()
        r = cexec.run_steps([("soft_newline", None)], sink=s, safety=_FakeSafety())
        self.assertFalse(r["ok"])
        self.assertEqual(s.calls, [("key_down", 0x10), ("key_up", 0x10)], "shift 必须被放开")


if __name__ == "__main__":
    unittest.main()
