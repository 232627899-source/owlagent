# -*- coding: utf-8 -*-
"""操作电脑·平台分流：选哪个后端、快捷键怎么换、说明文字换成本机说法、安全闸在三个系统上口径一致。"""
import subprocess
import sys
import unittest
from unittest import mock

from owlagent_engine import cexec, chotkey, cinput, cscreen, csafety, desktop_port as dp, desktop_wording as dw, tools
from owlagent_engine.rpa import precheck


def on(key):
    return mock.patch.object(dp, "platform_key", lambda: key)


class TestBackendChoice(unittest.TestCase):
    def test_native_by_platform(self):
        for key, name in (("mac", "desktop_mac"), ("linux", "desktop_linux")):
            with on(key):
                self.assertTrue(dp.native().__name__.endswith(name))
        for key in ("win", "other"):
            with on(key):
                self.assertIsNone(dp.native())

    def test_windows_never_loads_other_backends(self):
        # 另起一个干净进程：按 Windows 判时走一遍列窗口 / 截屏 / 取执行后端，macOS、Linux 的模块一个都不许被加载。
        code = ("import sys\n"
                "from owlagent_engine import desktop_port as d; d.platform_key = lambda: 'win'\n"
                "from owlagent_engine import cscreen, cexec, chotkey, celement, tools\n"
                "cscreen.list_windows(); cscreen.get_cursor_pos(); cexec.real_sink(); chotkey.panic_hint(); celement.label_at_point(1, 1)\n"
                "print([m for m in sys.modules if 'desktop_mac' in m or 'desktop_linux' in m])")
        r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60, check=False)
        self.assertEqual(r.stdout.strip(), "[]", r.stderr[-500:])

    def test_real_sink_per_platform(self):
        with on("win"):
            self.assertIsInstance(cexec.real_sink(), cexec.Win32Sink)
        with on("mac"):
            self.assertEqual(type(cexec.real_sink()).__name__, "MacSink")
        with on("linux"):
            self.assertEqual(type(cexec.real_sink()).__name__, "X11Sink")

    def test_empty_and_unavailable_are_told_apart(self):
        # 「没有窗口」和「看不到窗口」必须是两句话；预检看不到时跳过，绝不说「窗口没开着」。
        self.assertIn("没有可操作的可见窗口", cscreen.windows_to_text([], ""))
        fake = mock.Mock(raw_windows=lambda: ([], "屏幕锁着。"))
        with mock.patch.object(cscreen, "_native", lambda: fake), mock.patch.object(cscreen, "_on_windows", lambda: False):
            self.assertEqual(cscreen.list_windows(), [])
            self.assertIn("屏幕锁着", cscreen.windows_to_text([], cscreen.windows_problem()))
            self.assertIsNone(precheck._current_windows())
        fake.raw_windows = lambda: ([], "")
        with mock.patch.object(cscreen, "_native", lambda: fake), mock.patch.object(cscreen, "_on_windows", lambda: False):
            cscreen.list_windows()
            self.assertEqual(precheck._current_windows(), [])

    def test_unsupported_system_says_so(self):
        with on("other"):
            st = dp.status()
            self.assertFalse(st["ready"]["act"]["ok"])
            self.assertIn("只支持", st["ready"]["act"]["reason"])
            self.assertFalse(dp.request_permission("accessibility")["ok"])


class TestHotkeyAdaptation(unittest.TestCase):
    def test_mac_common_combos_use_command_and_say_so(self):
        for key, want in (("ctrl+c", "cmd+c"), ("Ctrl+V", "cmd+v"), ("ctrl+shift+z", "cmd+shift+z"), (["ctrl", "s"], "cmd+s")):
            got, note = dp.adapt_hotkey(key, platform="mac")
            self.assertEqual(got, want)
            self.assertIn("Command", note, "换了键必须说明，不悄悄换")

    def test_mac_leaves_everything_else_alone(self):
        for key in ("control+c", "cmd+c", "ctrl+tab", "ctrl+left", "ctrl+alt+c", "enter", "ctrl", "", None):
            self.assertEqual(dp.adapt_hotkey(key, platform="mac"), (key, ""), key)

    def test_mac_terminal_keeps_real_control(self):
        # 终端里 Ctrl+C 是中断命令，换成 Command+C 就变成复制了
        for proc in ("终端（Terminal）", "iTerm2", "Ghostty"):
            self.assertEqual(dp.adapt_hotkey("ctrl+c", "zsh", proc, platform="mac"), ("ctrl+c", ""))

    def test_windows_untouched_linux_accepts_command(self):
        self.assertEqual(dp.adapt_hotkey("ctrl+c", platform="win"), ("ctrl+c", ""))
        self.assertEqual(dp.adapt_hotkey("cmd+c", platform="win"), ("cmd+c", ""))
        got, note = dp.adapt_hotkey("cmd+c", platform="linux")
        self.assertEqual(got, "ctrl+c")
        self.assertTrue(note)

    def test_command_key_only_exists_on_mac(self):
        with on("mac"):
            self.assertEqual(cinput.key_to_vk("command"), cinput.VK_CMD)
        for key in ("win", "linux"):
            with on(key):
                self.assertIsNone(cinput.key_to_vk("cmd"))
                r = cinput.plan_action("key", {"keys": "cmd+c"})
                self.assertFalse(r["ok"], "认不出的键如实报错，绝不只按剩下的那个")

    def test_plus_and_minus_are_real_keys(self):
        for combo, name in (("ctrl+-", "minus"), ("ctrl++", "plus"), ("ctrl+shift+-", "minus")):
            steps = cinput.plan_action("key", {"keys": combo})["steps"]
            self.assertIn(("key_down", name), steps, combo + " 里的加减号是要按的键，不是分隔符")
            self.assertIsNotNone(cinput.key_to_vk(name))
        self.assertEqual(csafety._normalize_combo("ctrl-alt-del"), frozenset({"ctrl", "alt", "del"}))

    def test_whole_chain_presses_and_reports_the_converted_combo(self):
        col = cexec.CollectorSink()
        with on("mac"), mock.patch.object(tools, "_operate_sink", lambda *a, **k: col), \
                mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), \
                mock.patch.object(cscreen, "list_windows", lambda: []), \
                mock.patch.object(cscreen, "foreground_window", lambda: {"title": "无标题", "process": "文本编辑（TextEdit）"}):
            csafety.reset_stop()
            out = tools.tool_operate_computer({"action": "key", "keys": "ctrl+c"})
        self.assertIn(("key_down", cinput.VK_CMD), col.calls)
        self.assertNotIn(("key_down", 0x11), col.calls)
        self.assertIn("已把 ctrl+c 按成 Command+C", out)


class TestSafetyAcrossPlatforms(unittest.TestCase):
    def test_every_spelling_of_the_same_key_gets_the_same_verdict_on_mac(self):
        for name in ("cmd", "command", "win", "super", "meta", "os", "⌘"):
            for rest in ("ctrl+%s+q", "%s+shift+q", "%s+alt+esc"):
                self.assertTrue(csafety.is_blocked_hotkey(rest % name, "mac")[0], rest % name)

    def test_linux_only_blocks(self):
        for keys in ("ctrl+alt+backspace", "ctrl+alt+f3", "alt+f2", "super+l"):
            self.assertTrue(csafety.is_blocked_hotkey(keys, "linux")[0], keys)
        for keys in ("ctrl+alt+backspace", "ctrl+alt+f3", "alt+f2"):
            self.assertFalse(csafety.is_blocked_hotkey(keys, "win")[0], keys + " 在 Windows 上是普通快捷键，不许多拦")

    def test_ordinary_combos_allowed_everywhere(self):
        for key in ("win", "mac", "linux"):
            for keys in ("ctrl+c", "cmd+c", "cmd+q", "cmd+x", "cmd+r", "alt+tab", "win+d", "f5", "ctrl+alt+esc"):
                self.assertFalse(csafety.is_blocked_hotkey(keys, key)[0], (key, keys))

    def test_built_in_password_apps(self):
        for title, proc in (("登录", "密码（Passwords）"), ("", "Passwords"), ("", "seahorse"), ("", "钱包（Wallet）"), ("密码和密钥", ""), ("", "Wallet.exe")):
            self.assertTrue(csafety.is_blocked_app(title, proc)[0], (title, proc))
        for title, proc in (("密码学教材.pdf", "预览（Preview）"), ("钱包预算.docx", "WINWORD.EXE"), ("忘记密码怎么办 - 知乎", "Google Chrome")):
            self.assertFalse(csafety.is_blocked_app(title, proc)[0], (title, proc))

    def _click_with(self, wins, fg):
        col = cexec.CollectorSink()
        with on("win"), mock.patch.object(tools, "_operate_sink", lambda *a, **k: col), mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), \
                mock.patch.object(cscreen, "list_windows", lambda: wins), mock.patch.object(cscreen, "foreground_window", lambda: fg), \
                mock.patch.object(tools, "_focused_field", lambda: {"password": False, "secret_label": False, "known": True}):
            csafety.reset_stop()
            return tools.tool_operate_computer({"action": "type", "text": "你好"}), col.calls

    def test_topmost_note_does_not_hide_the_real_foreground(self):
        # 置顶便签排在窗口列表最前面，真正接收键盘的是后面的网银：必须拦。
        note = {"index": 1, "z": 0, "title": "便签", "process": "StickyNotes.exe", "bounds": [0, 0, 100, 100], "pid": 1, "hwnd": 1}
        out, calls = self._click_with([note], {"title": "网上银行", "process": "bank.exe"})
        self.assertIn("没法执行", out["text"])
        self.assertEqual(calls, [])
        out, calls = self._click_with([note], {"title": "无标题 - 记事本", "process": "notepad.exe"})
        self.assertIn(("type_text", "你好"), calls)

    def test_password_focus_blocks_typing_and_sending(self):
        for action in ("type", "send_message"):
            col = cexec.CollectorSink()
            with on("mac"), mock.patch.object(tools, "_operate_sink", lambda *a, **k: col), mock.patch.object(tools, "_ALLOW_OPERATE_ACT", True), \
                    mock.patch.object(cscreen, "list_windows", lambda: []), mock.patch.object(cscreen, "foreground_window", lambda: {}), \
                    mock.patch.object(tools, "_focused_field", lambda: {"password": True, "secret_label": False, "known": True}):
                csafety.reset_stop()
                out = tools.tool_operate_computer({"action": action, "text": "abc"})
            self.assertIn("没法执行", out["text"], action)
            self.assertEqual(col.calls, [], "焦点在密码框里，一个键都不许按")


class TestMouseButtonParam(unittest.TestCase):
    def test_button_is_honoured(self):
        for action, params, want in (
            ("click", {"point": [1, 2], "button": "right"}, "right"),
            ("click", {"point": [1, 2], "button": "middle"}, "middle"),
            ("click", {"point": [1, 2]}, "left"),
            ("click", {"point": [1, 2], "button": "喵"}, "left"),
            ("drag", {"from": [1, 2], "to": [3, 4], "button": "right"}, "right"),
        ):
            steps = cinput.plan_action(action, params)["steps"]
            self.assertIn(("mouse_down", want), steps)
            self.assertIn(("mouse_up", want), steps)


class TestMacros(unittest.TestCase):
    def test_open_app_by_platform(self):
        for key in ("mac", "linux"):
            steps = cinput.plan_open_app("微信", platform=key)
            self.assertEqual([s[0] for s in steps], ["launch_app", "wait_window", "focus_window", "maximize_window", "wait"])
            self.assertEqual(steps[0], ("launch_app", "微信"))
        self.assertEqual(cinput.plan_open_app("微信", platform="win")[0], ("key_down", "win"))

    def test_open_chat_uses_the_right_modifier(self):
        mac = cinput.plan_open_chat("小王", platform="mac")
        self.assertIn(("key_down", "cmd"), mac)
        self.assertNotIn(("key_down", "ctrl"), mac)
        self.assertIn(("key_down", "backspace"), mac)
        self.assertIn(("key_down", "ctrl"), cinput.plan_open_chat("小王", platform="linux"))


class TestWording(unittest.TestCase):
    _WIN_ONLY = ("任务栏", "开始菜单", "∧", "win+up", "Win+", "托盘", "按 Win", "Windows 键", "UI Automation", "UWP")

    def test_windows_text_is_untouched(self):
        from owlagent_engine import prompt
        for text in ("右下角的∧、按 Win 弹开始菜单、Ctrl+F", prompt.TOOL_GUIDE):
            self.assertEqual(dw.localize(text, "win", note=True), text)

    def _raw_texts(self):
        # 从源码取没有换过说法的原文（跑测试的电脑可能已经是 Mac，模块里存的是换过的）
        code = ("from owlagent_engine import desktop_port as d; d.platform_key = lambda: 'win'\n"
                "import json\nfrom owlagent_engine import tools, prompt\n"
                "names = ('list_windows', 'list_elements', 'observe_screen', 'read_chat', 'operate_computer')\n"
                "out = [prompt.TOOL_GUIDE_OPERATE] + [tools.TOOLS[n]['description'] for n in names]\n"
                "out += [p['description'] for n in names for p in tools.TOOLS[n]['parameters']['properties'].values()]\n"
                "print(json.dumps(out))")
        r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=90, check=True)
        import json
        return json.loads(r.stdout)

    def test_no_windows_only_things_left_on_mac_and_linux(self):
        raw = self._raw_texts()
        self.assertTrue(any("任务栏" in t for t in raw), "原文里应当有 Windows 说法，否则这条测试在空转")
        for key in ("mac", "linux"):
            for text in raw:
                got = dw.localize(text, key)
                for w in self._WIN_ONLY:
                    i = got.find(w)
                    self.assertEqual(i, -1, "%s 上还留着「%s」：…%s…" % (key, w, got[max(0, i - 30):i + 40]))

    def test_model_is_told_which_system_and_modifier(self):
        self.assertIn("Command", dw.localize("x", "mac", note=True))
        self.assertIn("control+c", dw.localize("x", "mac", note=True))
        self.assertIn("X11", dw.localize("x", "linux", note=True))


class TestPanicHint(unittest.TestCase):
    def test_wording_follows_install_result(self):
        saved = dict(chotkey._LAST)
        try:
            with on("mac"):
                chotkey._LAST.update(ok=True, reason="")
                self.assertIn("Control+Option+Esc", chotkey.panic_hint())
                fake = mock.Mock(panic_problem=lambda: "还没有给「辅助功能」权限。")
                with mock.patch.object(dp, "native", lambda: fake):
                    h = chotkey.install_panic_hotkey(lambda: None)
                self.assertFalse(h.ok)
                self.assertIn("辅助功能", h.reason)
                hint = chotkey.panic_hint()
                self.assertIn("没有装上", hint)
                self.assertIn("网页上的「停止」", hint)
                self.assertNotIn("Control+Option+Esc", hint, "没装上就不能再教人按这个热键")
        finally:
            chotkey._LAST.update(saved)


if __name__ == "__main__":
    unittest.main()
