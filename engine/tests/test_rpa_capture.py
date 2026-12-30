# -*- coding: utf-8 -*-
"""rpa/capture.py 桌面捕获层离线测试（monkeypatch 系统调用·确定性）：
· 键盘拼字（Shift 映射/退格回删/回车结算成 input 事件）；
· 点击边沿检测（按住不重复记·松开再按才记第二次）；
· 窗口切换先结算打字再记 navigate；
· run_capture_loop：STOP 旗标即退、增量落盘、坏行跳过。
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.rpa import capture  # noqa: E402
from tests.fixtures.desktop_fakes import pin_platform  # noqa: E402

setUpModule, tearDownModule = pin_platform("win")   # 这里钉的是 Windows 的按键码轮询；macOS / Linux 的事件来源另测


class TestKeyboardTyping(unittest.TestCase):
    def setUp(self):
        self._orig_key = capture._key_down
        self._orig_pos = capture._cursor_pos
        self._orig_title = capture._foreground_title

    def tearDown(self):
        capture._key_down = self._orig_key
        capture._cursor_pos = self._orig_pos
        capture._foreground_title = self._orig_title

    def _cap(self, title="记事本"):
        cap = capture.DesktopCapture()
        cap._last_title = title
        self._title = title
        capture._cursor_pos = lambda: (100, 200)
        capture._foreground_title = lambda: self._title
        return cap

    def _set_keys(self, keys):
        capture._key_down = lambda vk: vk in keys

    def test_shift_map(self):
        self.assertEqual(capture._vk_to_char(ord("1"), True), "!")
        self.assertEqual(capture._vk_to_char(ord("A"), False), "a")
        self.assertEqual(capture._vk_to_char(ord("A"), True), "A")
        self.assertIsNone(capture._vk_to_char(0x70, False))  # F1 之类不可打印

    def test_typing_flush_on_enter(self):
        cap = self._cap()
        # 按 h i 两帧（模拟按下→松开）
        self._set_keys({ord("H")})
        cap.record()
        self._set_keys(set())
        cap.record()
        self._set_keys({ord("I")})
        cap.record()
        self._set_keys({capture.VK_RETURN})
        cap.record()
        kinds = [(e["type"], e.get("value")) for e in cap.events]
        self.assertIn(("input", "hi"), kinds, "打字要结算成一条 input 事件")
        self.assertIn(("hotkey", "enter"), kinds, "回车记 hotkey")
        # input 必须在 enter 之前结算
        self.assertLess(kinds.index(("input", "hi")), kinds.index(("hotkey", "enter")))

    def test_backspace_edits_typing(self):
        cap = self._cap()
        self._set_keys({ord("A")})
        cap.record()
        self._set_keys(set())
        cap.record()
        self._set_keys({ord("B")})
        cap.record()
        self._set_keys({capture.VK_BACK})
        cap.record()
        self._set_keys({capture.VK_RETURN})
        cap.record()
        inputs = [e["value"] for e in cap.events if e["type"] == "input"]
        self.assertEqual(inputs, ["a"], "退格要回删最后一个字（ab→a）")

    def test_window_change_flushes_typing(self):
        cap = self._cap("窗口甲")
        self._set_keys({ord("X")})
        cap.record()
        self._set_keys(set())
        self._title = "窗口乙"
        cap.record()
        kinds = [e["type"] for e in cap.events]
        self.assertEqual(kinds, ["input", "navigate"], "切窗口前先把打字结算、再记 navigate")
        self.assertEqual(cap.events[0]["window"], "窗口甲", "打字归属开始时的窗口")

    def test_click_edge_detection(self):
        cap = self._cap()
        cap._grab_shot = lambda x, y: ""  # 留证截图不打磁盘
        self._set_keys({capture.VK_LBUTTON})
        cap.record()
        cap.record()  # 按住不动 → 不重复记
        self._set_keys(set())
        cap.record()
        self._set_keys({capture.VK_LBUTTON})
        cap.record()  # 松开再按 → 第二次
        clicks = [e for e in cap.events if e["type"] == "click"]
        self.assertEqual(len(clicks), 2, "边沿检测：按住只记一次、松开再按记第二次")
        self.assertEqual(clicks[0]["target"]["x"], 100)


class TestCaptureLoop(unittest.TestCase):
    def setUp(self):
        # 主循环由假的捕获器驱动，不另起收键线程（在 Windows 上跑这套测试时，缺省会起）
        p = mock.patch.object(capture, "_make_source", lambda: None)
        p.start()
        self.addCleanup(p.stop)

    def test_backend_stop_during_startup_never_opens_event_source(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "STOP").write_text("{}", encoding="utf-8")
            old = Path(d, "events.jsonl")
            old.write_text("previous\n", encoding="utf-8")
            with mock.patch.object(capture, "_make_source", side_effect=AssertionError("不应打开输入设备")):
                self.assertEqual(capture.run_capture_loop(d, parent_gone=lambda: False), 0)
            self.assertEqual(old.read_text(encoding="utf-8"), "previous\n")
            self.assertTrue(Path(d, "STOP").exists())

    def test_parent_disappearing_closes_fake_capture_and_flushes(self):
        with tempfile.TemporaryDirectory() as d:
            ended = []
            frames = []

            class NoInput:
                def __init__(self):
                    self.events = []

                def record(self):
                    frames.append(1)
                    if len(frames) > 1:
                        raise AssertionError("父进程退出后不应再取下一帧")

                def finish(self):
                    ended.append(True)
                    self.events.append({"type": "input", "value": "synthetic"})

            with mock.patch.object(capture, "DesktopCapture", NoInput):
                self.assertEqual(capture.run_capture_loop(d, poll_ms=1, parent_gone=lambda: bool(frames)), 1)
            self.assertEqual(ended, [True])
            self.assertEqual(json.loads(Path(d, "events.jsonl").read_text(encoding="utf-8"))["value"], "synthetic")

    def test_parent_link_ends_at_eof(self):
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, 'rb') as stream:
            try:
                gone = capture.watch_backend(stream.fileno())
                self.assertFalse(gone.is_set())
            finally:
                os.close(write_fd)
            self.assertTrue(gone.wait(5), "管道关闭后应停止")

    def test_stop_flag_and_incremental_write(self):
        with tempfile.TemporaryDirectory() as d:
            cap_count = {"n": 0}

            class FakeCap:
                def __init__(self):
                    self.events = []
                    self._shots_dir = ""

                def record(self):
                    cap_count["n"] += 1
                    if cap_count["n"] == 2:
                        self.events.append({"type": "click", "target": {}, "window": "w", "timestamp": 1})
                    if cap_count["n"] >= 4:
                        # 第 4 帧落下 STOP 旗标
                        Path(d, "STOP").write_text("stop", encoding="utf-8")

            orig = capture.DesktopCapture
            capture.DesktopCapture = FakeCap
            orig_sleep = capture.time.sleep
            capture.time.sleep = lambda s: None
            try:
                n = capture.run_capture_loop(d, poll_ms=1)
            finally:
                capture.DesktopCapture = orig
                capture.time.sleep = orig_sleep
            self.assertEqual(n, 1)
            evs = capture.read_events(d)
            self.assertEqual(len(evs), 1)
            self.assertEqual(evs[0]["type"], "click")

    def test_typed_vks_cover_punctuation(self):
        """2026-08-19 用户真机「www.baidu.com 录成 wwwbaiducom」根修门禁：
        标点 VK（0xBA-0xC0 OEM 键区）必须进轮询集——原先只扫 0x20-0x7E，句号/逗号/
        分号/斜杠从来没被录到（_vk_to_char 的映射根本轮不到用）。"""
        for vk in (0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF, 0xC0):
            self.assertIn(vk, capture.TYPED_VKS, f"VK 0x{vk:02X} 必须在键盘轮询集里")
        self.assertEqual(capture._vk_to_char(0xBE, False), ".")
        self.assertEqual(capture._vk_to_char(0xBE, True), ">")
        self.assertEqual(capture._vk_to_char(0xBF, False), "/")

    def test_npad_digits_mapped(self):
        """rpa-browse-13（2026-09-12 审查发现）：小键盘数字在轮询集里却无字符映射、静默丢弃——
        中文场景报价/数量高频用小键盘，必须录出数字与运算符。"""
        self.assertEqual(capture._vk_to_char(0x61, False), "1")   # NUMPAD1
        self.assertEqual(capture._vk_to_char(0x69, False), "9")   # NUMPAD9
        self.assertEqual(capture._vk_to_char(0x6E, False), ".")   # DECIMAL
        self.assertEqual(capture._vk_to_char(0x6B, False), "+")   # ADD
        self.assertEqual(capture._vk_to_char(0x6D, False), "-")   # SUBTRACT
        self.assertEqual(capture._vk_to_char(0x6A, False), "*")   # MULTIPLY
        self.assertEqual(capture._vk_to_char(0x6F, False), "/")   # DIVIDE
        # 既有门禁不回归：标点、Shift 变体、不可打印键
        self.assertEqual(capture._vk_to_char(0xBE, False), ".")
        self.assertIsNone(capture._vk_to_char(0x70, False))       # F1 仍不可打印

    def test_ime_flag_marks_typing_honestly(self):
        """2026-08-19 保真度补全：输入法开着录的打字如实打标 ime（按键流≠上屏字，转换/预览层据此提醒核对）。"""
        cap = capture.DesktopCapture()
        cap._typing = "nihao "
        cap._typing_target = "新建标签页 - Edge"
        cap._typing_ime = True
        cap._flush_typing()
        self.assertTrue(cap.events[-1].get("ime"))
        self.assertEqual(cap.events[-1]["value"], "nihao ")
        self.assertFalse(cap._typing_ime, "结算后输入法标应复位（下一段打字重新探测）")

    def test_no_ime_flag_when_off(self):
        cap = capture.DesktopCapture()
        cap._typing = "hello"
        cap._typing_ime = False
        cap._flush_typing()
        self.assertNotIn("ime", cap.events[-1])

    def test_ime_open_unknown_when_imm32_missing(self):
        """非视窗/接口缺失＝未知（None）——绝不当开着也不当关着。"""
        orig = capture.imm32
        capture.imm32 = None
        try:
            self.assertIsNone(capture._ime_open())
        finally:
            capture.imm32 = orig

    def test_read_events_skips_bad_lines(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "events.jsonl"), "w", encoding="utf-8") as fh:
                fh.write('{"type":"click"}\n')
                fh.write('这不是JSON\n')
                fh.write('{"type":"input","value":"好"}\n')
            evs = capture.read_events(d)
            self.assertEqual(len(evs), 2, "坏行跳过不连累整份")


class TestSecretTyping(unittest.TestCase):
    """T163 录制期密码脱敏：打进密码 / 验证码框的原文一个字都不进事件、不进 events.jsonl。
    三条独立证据取或（落点探测 / 点击粘性 / 键盘焦点 ES_PASSWORD），探测出任何岔子一律按非密码处理、绝不挡录制。"""

    def setUp(self):
        self._orig = (capture._key_down, capture._cursor_pos, capture._foreground_title,
                      capture._password_field_at, capture._focus_is_password, capture._ime_open)
        capture._cursor_pos = lambda: (100, 200)
        capture._foreground_title = lambda: "登录"
        capture._password_field_at = lambda x, y: {"password": False, "secret_label": False}
        capture._focus_is_password = lambda: False
        capture._ime_open = lambda: None

    def tearDown(self):
        (capture._key_down, capture._cursor_pos, capture._foreground_title,
         capture._password_field_at, capture._focus_is_password, capture._ime_open) = self._orig

    def _type_ab_then_enter(self, cap):
        """打 a、b 两帧后回车结算（与 TestKeyboardTyping 同款手法）。"""
        for keys in ({ord("A")}, set(), {ord("B")}, {capture.VK_RETURN}):
            capture._key_down = lambda vk, _k=keys: vk in _k
            cap.record()
        return [e for e in cap.events if e["type"] == "input"][0]

    def test_password_field_redacts_value(self):
        capture._password_field_at = lambda x, y: {"password": True, "secret_label": False}
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        ev = self._type_ab_then_enter(cap)
        self.assertEqual(ev["value"], "***", "密码框打字：事件里只留 ***")
        self.assertIs(ev["secret"], True)
        self.assertEqual(ev["secret_len"], 2, "只记长度供预览核对，不记内容")
        self.assertNotIn("ab", json.dumps(cap.events, ensure_ascii=False), "原文一个字都不许进事件")

    def test_secret_label_also_redacts(self):
        """验证码框系统常常不标 PROTECTED，只能靠标签认——同样脱敏。"""
        capture._password_field_at = lambda x, y: {"password": False, "secret_label": True}
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        ev = self._type_ab_then_enter(cap)
        self.assertEqual(ev["value"], "***")
        self.assertIs(ev["secret"], True)

    def test_non_password_keeps_plaintext(self):
        """零回归钉子：普通输入框一字不改（脱敏绝不误伤正常录制）。"""
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        ev = self._type_ab_then_enter(cap)
        self.assertEqual(ev["value"], "ab")
        self.assertNotIn("secret", ev)

    def test_probe_exception_does_not_break_recording(self):
        def _boom(x, y):
            raise RuntimeError("无障碍接口炸了")
        capture._password_field_at = _boom
        capture._focus_is_password = lambda: (_ for _ in ()).throw(RuntimeError("焦点也炸了"))
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        ev = self._type_ab_then_enter(cap)
        self.assertEqual(ev["value"], "ab", "探测异常一律按非密码处理，绝不中断录制")
        self.assertNotIn("secret", ev)

    def test_focus_password_covers_tab_path(self):
        """「账号 → Tab → 密码」这条最常见的登录路径：按 Tab 时鼠标还停在账号框上，
        只按光标位置探必漏——焦点证据（ES_PASSWORD）把它兜住。"""
        capture._focus_is_password = lambda: True
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        ev = self._type_ab_then_enter(cap)
        self.assertIs(ev["secret"], True)
        self.assertEqual(ev["value"], "***")

    def test_click_stickiness(self):
        """点进密码框那一下记了粘性证据；随后打字时落点探测即便失灵也照样脱敏。"""
        capture._password_field_at = lambda x, y: {"password": True, "secret_label": False}
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        cap._grab_shot = lambda x, y: ""
        cap._on_click("left")
        capture._password_field_at = lambda x, y: {"password": False, "secret_label": False}
        ev = self._type_ab_then_enter(cap)
        self.assertIs(ev["secret"], True)

    def test_tab_clears_stickiness(self):
        """Tab 换框了，上一次点击的粘性证据当场作废——否则普通框会被误判成密码框。"""
        capture._password_field_at = lambda x, y: {"password": True, "secret_label": False}
        cap = capture.DesktopCapture()
        cap._last_title = "登录"
        cap._grab_shot = lambda x, y: ""
        cap._on_click("left")
        capture._password_field_at = lambda x, y: {"password": False, "secret_label": False}
        capture._key_down = lambda vk: vk == capture.VK_TAB
        cap.record()
        capture._key_down = lambda vk: False
        cap.record()
        ev = self._type_ab_then_enter(cap)
        self.assertEqual(ev["value"], "ab")
        self.assertNotIn("secret", ev)

    def test_events_jsonl_has_no_plaintext(self):
        """落盘件零明文：run_capture_loop 追加的 events.jsonl 里搜不到原文。"""
        capture._password_field_at = lambda x, y: {"password": True, "secret_label": False}
        frames = [{ord("A")}, set(), {ord("B")}, {capture.VK_RETURN}]

        class _DrivenCap(capture.DesktopCapture):
            def record(self):
                if frames:
                    keys = frames.pop(0)
                    capture._key_down = lambda vk, _k=keys: vk in _k
                else:
                    Path(self._shots_dir, "..", "STOP").resolve().write_text("stop", encoding="utf-8")
                return super().record()

        with tempfile.TemporaryDirectory() as d, mock.patch.object(capture, "_make_source", lambda: None):
            orig_cls, orig_sleep = capture.DesktopCapture, capture.time.sleep
            capture.DesktopCapture = _DrivenCap
            capture.time.sleep = lambda s: None
            try:
                capture.run_capture_loop(d, poll_ms=1)
            finally:
                capture.DesktopCapture = orig_cls
                capture.time.sleep = orig_sleep
            text = Path(d, "events.jsonl").read_text(encoding="utf-8")
            self.assertNotIn("ab", text, "events.jsonl 里绝不许有密码原文")
            self.assertIn('"secret": true', text, "密文事件如实打标（预览据此亮 🔒 徽章）")


if __name__ == "__main__":
    unittest.main()
