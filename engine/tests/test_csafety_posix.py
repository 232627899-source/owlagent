# -*- coding: utf-8 -*-
"""操作电脑的安全闸在 macOS / Linux 上：危险快捷键换个写法也认得出、正常快捷键不误拦；系统自带的密码程序不碰。纯判断，不按键。"""
import sys
import unittest

from owlagent_engine import cinput, csafety as c


class TestHotkeys(unittest.TestCase):
    def test_every_spelling_of_the_same_danger(self):
        for keys in ("ctrl+cmd+q", "win+ctrl+q", "super+ctrl+q", "meta+control+q", ["⌃", "⌘", "q"], "cmd+option+esc", "win+alt+esc", "cmd+shift+q", "meta+shift+q"):
            self.assertTrue(c.is_blocked_hotkey(keys, "mac")[0], keys)  # win、super、meta 只有在 Mac 上才是 Command

    def test_ordinary_shortcuts_stay_open(self):
        for keys in ("cmd+c", "cmd+v", "cmd+q", "cmd+l", "cmd+r", "cmd+x", "cmd+shift+4", "ctrl+c", "ctrl++", "ctrl+-", "cmd+space", "ctrl+f2"):
            self.assertFalse(c.is_blocked_hotkey(keys)[0], keys)

    def test_linux_console_switch_is_blocked_only_there(self):
        for keys in ("ctrl+alt+f2", "ctrl+alt+backspace", "alt+f2"):
            self.assertEqual(c.is_blocked_hotkey(keys)[0], sys.platform == "linux", keys)

    def test_plus_and_minus_are_keys_not_separators(self):
        self.assertEqual(c._normalize_combo("ctrl++"), {"ctrl", "plus"})
        self.assertEqual(c._normalize_combo(["ctrl", "+"]), {"ctrl", "plus"})
        self.assertEqual(c._normalize_combo("ctrl+-"), {"ctrl", "minus"})
        self.assertEqual(c._normalize_combo("Ctrl -"), {"ctrl", "minus"})
        self.assertEqual(c._normalize_combo("ctrl-alt-del"), {"ctrl", "alt", "del"}, "中间的横杠仍是分隔符")
        self.assertEqual(c._normalize_combo("ctrl+"), {"ctrl"})
        steps, unknown = cinput.plan_hotkey("ctrl++")
        self.assertTrue(unknown or ("key_down", "plus") in steps, "按不出来就说按不出来，不能只按 ctrl 还报成功")


class TestApps(unittest.TestCase):
    def test_built_in_password_programs(self):
        for title, process in (("登录", "Passwords"), ("", "Passwords"), ("所有项目", "/System/Applications/Passwords.app"), ("密码", ""), ("", "com.apple.Passwords"),
                               ("卡片", "Wallet"), ("钥匙串访问", ""), ("密码和密钥", "seahorse"), ("", "seahorse"), ("", "kwalletmanager5"), ("x", "KeePassXC")):
            self.assertTrue(c.is_blocked_app(title, process)[0], (title, process))

    def test_documents_about_passwords_are_fine(self):
        for title, process in (("钱包预算.docx", "WINWORD.EXE"), ("密码学教材.pdf", "Preview"), ("密码", "TextEdit"), ("Passwords.txt", "TextEdit"), ("wallet design", "Figma")):
            self.assertFalse(c.is_blocked_app(title, process)[0], (title, process))


if __name__ == "__main__":
    unittest.main()
