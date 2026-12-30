# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·目标定位与按落点查安全」ctarget —— 把"点哪个坐标 / 切到哪个窗口"
落成确定的目标窗口，并就地接 csafety 安全闸（禁止应用按落点生效）。纯逻辑、离线、不碰外设。

四块钉死：① 坐标钳制（防点到屏外·末像素 w-1）；② 点命中窗口（半开区间·边界不重复命中）；
③ 重叠时取最前（z 序）；④ 按名/编号找窗口；⑤ 核心——按落点接安全闸：点落在银行类窗口要 blocked、
点在普通窗口不拦、点到桌面空处不拦；且"被遮住的后台银行窗口"不误伤（按实际会点到的最前窗口判）。
"""
import unittest

from owlagent_engine import ctarget as t


# ============== ① 坐标钳制 ==============
class TestClampPoint(unittest.TestCase):
    def test_inside_unchanged(self):
        self.assertEqual(t.clamp_point(100, 100, [0, 0, 800, 600]), (100, 100))

    def test_left_top_clamped(self):
        self.assertEqual(t.clamp_point(-50, -10, [0, 0, 800, 600]), (0, 0))

    def test_right_bottom_clamped_to_last_pixel(self):
        # 末像素 = left+w-1 / top+h-1（像素是格子，最后可点的是 799/599）。
        self.assertEqual(t.clamp_point(9999, 9999, [0, 0, 800, 600]), (799, 599))

    def test_offset_origin(self):
        self.assertEqual(t.clamp_point(5, 5, [100, 100, 50, 50]), (100, 100))
        self.assertEqual(t.clamp_point(999, 999, [100, 100, 50, 50]), (149, 149))

    def test_zero_size_falls_back_to_origin(self):
        self.assertEqual(t.clamp_point(50, 50, [10, 20, 0, 0]), (10, 20))

    def test_bad_bounds_returns_point(self):
        self.assertEqual(t.clamp_point(7, 8, None), (7, 8))
        self.assertEqual(t.clamp_point(7, 8, [1, 2, 3]), (7, 8))


# ============== ② 点命中窗口（半开区间） ==============
class TestPointInWindow(unittest.TestCase):
    def _w(self, b):
        return {"bounds": b}

    def test_inside(self):
        self.assertTrue(t.point_in_window(50, 50, self._w([0, 0, 100, 100])))

    def test_left_top_edge_inclusive(self):
        self.assertTrue(t.point_in_window(0, 0, self._w([0, 0, 100, 100])))

    def test_right_bottom_edge_exclusive(self):
        # 右/下边界不含——相邻窗口共享边界时不会双命中。
        self.assertFalse(t.point_in_window(100, 100, self._w([0, 0, 100, 100])))
        self.assertFalse(t.point_in_window(100, 50, self._w([0, 0, 100, 100])))

    def test_outside(self):
        self.assertFalse(t.point_in_window(200, 200, self._w([0, 0, 100, 100])))

    def test_zero_size_never_hits(self):
        self.assertFalse(t.point_in_window(0, 0, self._w([0, 0, 0, 0])))


# ============== ③ 重叠时取最前（z 序） ==============
class TestWindowAtPoint(unittest.TestCase):
    def _wins(self):
        return [
            {"index": 2, "z": 1, "title": "后", "bounds": [0, 0, 200, 200]},   # 在后
            {"index": 1, "z": 0, "title": "前", "bounds": [0, 0, 100, 100]},   # 最前
        ]

    def test_overlap_picks_frontmost(self):
        w = t.window_at_point(50, 50, self._wins())
        self.assertEqual(w["title"], "前")               # z=0 在最前 → 点到它

    def test_only_back_covers(self):
        w = t.window_at_point(150, 150, self._wins())    # 超出"前"的范围、只在"后"里
        self.assertEqual(w["title"], "后")

    def test_none_when_no_hit(self):
        self.assertIsNone(t.window_at_point(999, 999, self._wins()))

    def test_windows_at_point_sorted_front_to_back(self):
        hits = t.windows_at_point(50, 50, self._wins())
        self.assertEqual([w["title"] for w in hits], ["前", "后"])  # z 升序

    def test_empty_inputs(self):
        self.assertIsNone(t.window_at_point(0, 0, []))
        self.assertEqual(t.windows_at_point(0, 0, None), [])


# ============== ④ 按名/编号找窗口 ==============
class TestFindWindow(unittest.TestCase):
    def _wins(self):
        return [
            {"index": 1, "z": 1, "title": "记事本", "process": "notepad.exe"},
            {"index": 2, "z": 0, "title": "Visual Studio Code", "process": "Code.exe"},
            {"index": 3, "z": 2, "title": "设置", "process": "SystemSettings.exe"},
        ]

    def test_by_index_int(self):
        self.assertEqual(t.find_window(self._wins(), 3)["title"], "设置")

    def test_by_index_digit_string(self):
        self.assertEqual(t.find_window(self._wins(), "1")["title"], "记事本")

    def test_by_title_substring_ci(self):
        self.assertEqual(t.find_window(self._wins(), "studio")["title"], "Visual Studio Code")

    def test_by_process(self):
        self.assertEqual(t.find_window(self._wins(), "systemsettings")["title"], "设置")

    def test_no_match(self):
        self.assertIsNone(t.find_window(self._wins(), "不存在的窗口"))

    def test_empty_and_bool_queries(self):
        self.assertIsNone(t.find_window(self._wins(), ""))
        self.assertIsNone(t.find_window(self._wins(), None))
        self.assertIsNone(t.find_window(self._wins(), True))   # 布尔不当 1/0

    def test_multiple_matches_pick_frontmost(self):
        wins = [
            {"index": 1, "z": 2, "title": "项目-记事本", "process": "notepad.exe"},
            {"index": 2, "z": 0, "title": "草稿-记事本", "process": "notepad.exe"},  # z 最小 = 最前
        ]
        self.assertEqual(t.find_window(wins, "记事本")["title"], "草稿-记事本")


# ============== ⑤ 核心：按落点接安全闸 ==============
class TestResolveBlockedAppAt(unittest.TestCase):
    def _wins(self):
        return [
            {"index": 1, "z": 0, "title": "招商银行", "process": "bank.exe", "bounds": [0, 0, 400, 300]},
            {"index": 2, "z": 1, "title": "记事本", "process": "notepad.exe", "bounds": [0, 0, 800, 600]},
        ]

    def test_click_on_banking_frontmost_blocked(self):
        r = t.resolve_blocked_app_at(50, 50, self._wins())
        self.assertTrue(r["blocked"])
        self.assertEqual(r["window"]["title"], "招商银行")
        self.assertTrue(r["reason"])                       # 有人话理由

    def test_click_on_normal_window_not_blocked(self):
        r = t.resolve_blocked_app_at(600, 500, self._wins())  # 只在记事本范围内
        self.assertFalse(r["blocked"])
        self.assertEqual(r["window"]["title"], "记事本")

    def test_click_empty_desktop_not_blocked(self):
        r = t.resolve_blocked_app_at(2000, 2000, self._wins())
        self.assertFalse(r["blocked"])
        self.assertIsNone(r["window"])

    def test_banking_behind_is_not_misfired(self):
        # 银行窗口被记事本盖在后面（z 更大），点重叠处实际点到的是记事本 → 不拦（不误伤后台窗口）。
        wins = [
            {"index": 1, "z": 0, "title": "记事本", "process": "notepad.exe", "bounds": [0, 0, 400, 300]},
            {"index": 2, "z": 1, "title": "招商银行", "process": "bank.exe", "bounds": [0, 0, 400, 300]},
        ]
        r = t.resolve_blocked_app_at(50, 50, wins)
        self.assertFalse(r["blocked"])
        self.assertEqual(r["window"]["title"], "记事本")


if __name__ == "__main__":
    unittest.main()
