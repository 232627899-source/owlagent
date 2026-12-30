# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·看屏幕」cscreen —— "眼睛"的第一半：截屏 + 列窗口。

对应需求文档第三章「看屏幕」（拍摄屏幕画面·支持多显示器）与「应用与窗口管理」（列出当前打开的窗口）。
分两层钉：
  ① 纯逻辑（多屏统一坐标 / 窗口过滤 / 稳定排序编号 / 文字清单）——合成数据测透，跨平台可跑、确定性。
  ② 平台 I/O（真截屏 / 真列窗口 / 虚拟桌面边界 / DPI 感知）——只验"**总能返回、绝不抛、形状对**"，
     无显示会话（无头）也照样过：失败一律优雅降级（ok=False+人话 / 空列表），绝不假装成功。
真机的"截到图了没、坐标和截图同尺"已另行 smoke 亲验（见 DPI 物理像素统一）。全程离线、零外设、不动鼠标键盘。
"""
import io
import unittest
from unittest import mock

from owlagent_engine import cscreen as cs


# ============== ① 纯逻辑：多屏统一坐标（需求·多显示器） ==============
class TestComputeVirtualBounds(unittest.TestCase):
    def test_single_monitor(self):
        self.assertEqual(cs.compute_virtual_bounds([(0, 0, 1920, 1080)]), (0, 0, 1920, 1080))

    def test_two_side_by_side(self):
        self.assertEqual(
            cs.compute_virtual_bounds([(0, 0, 1920, 1080), (1920, 0, 3840, 1080)]),
            (0, 0, 3840, 1080),
        )

    def test_secondary_to_the_left_negative_origin(self):
        # 副屏在主屏左侧 → left 为负，必须正确容纳（不是裁成 0）。
        self.assertEqual(
            cs.compute_virtual_bounds([(0, 0, 1920, 1080), (-1920, 0, 0, 1080)]),
            (-1920, 0, 3840, 1080),
        )

    def test_secondary_above_negative_top(self):
        self.assertEqual(
            cs.compute_virtual_bounds([(0, 0, 1920, 1080), (0, -1080, 1920, 0)]),
            (0, -1080, 1920, 2160),
        )

    def test_empty_is_all_zero(self):
        self.assertEqual(cs.compute_virtual_bounds([]), (0, 0, 0, 0))


# ============== ② 纯逻辑：路径取名 ==============
class TestBasename(unittest.TestCase):
    def test_windows_path(self):
        self.assertEqual(cs._basename("C:\\Windows\\explorer.exe"), "explorer.exe")

    def test_posix_path(self):
        self.assertEqual(cs._basename("/usr/bin/python"), "python")

    def test_bare_name(self):
        self.assertEqual(cs._basename("notepad.exe"), "notepad.exe")

    def test_trailing_sep(self):
        self.assertEqual(cs._basename("C:\\folder\\"), "folder")

    def test_empty(self):
        self.assertEqual(cs._basename(""), "")


# ============== ③ 纯逻辑：窗口过滤 ==============
class TestOperableWindow(unittest.TestCase):
    def _w(self, **kw):
        base = {"visible": True, "minimized": False, "rect": (0, 0, 100, 100), "title": "X"}
        base.update(kw)
        return base

    def test_normal_is_operable(self):
        self.assertTrue(cs._operable_window(self._w()))

    def test_invisible_filtered(self):
        self.assertFalse(cs._operable_window(self._w(visible=False)))

    def test_minimized_filtered(self):
        self.assertFalse(cs._operable_window(self._w(minimized=True)))

    def test_zero_size_filtered(self):
        self.assertFalse(cs._operable_window(self._w(rect=(0, 0, 0, 0))))

    def test_empty_title_filtered(self):
        self.assertFalse(cs._operable_window(self._w(title="")))
        self.assertFalse(cs._operable_window(self._w(title="   ")))
        self.assertFalse(cs._operable_window(self._w(title=None)))


# ============== ④ 纯逻辑：过滤 + 稳定排序 + 编号 ==============
class TestShapeWindowList(unittest.TestCase):
    def _raw(self):
        return [
            {"hwnd": 11, "title": "B", "process": "C:\\a\\b.exe", "rect": (100, 200, 300, 400),
             "visible": True, "minimized": False, "pid": 2},
            {"hwnd": 12, "title": "A", "process": "x.exe", "rect": (0, 0, 50, 50),
             "visible": True, "minimized": False, "pid": 1},
            {"hwnd": 13, "title": "hidden", "process": "y.exe", "rect": (0, 0, 10, 10),
             "visible": False, "minimized": False, "pid": 3},      # 不可见 → 滤掉
            {"hwnd": 14, "title": "min", "process": "z.exe", "rect": (5, 5, 30, 30),
             "visible": True, "minimized": True, "pid": 4},        # 最小化 → 滤掉
            {"hwnd": 15, "title": "", "process": "w.exe", "rect": (5, 5, 20, 20),
             "visible": True, "minimized": False, "pid": 5},       # 无标题 → 滤掉
        ]

    def test_filter_sort_number_and_bounds(self):
        out = cs.shape_window_list(self._raw())
        self.assertEqual(len(out), 2)                     # 只剩 A、B
        self.assertEqual(out[0]["index"], 1)
        self.assertEqual(out[0]["title"], "A")            # top=0 排在前
        self.assertEqual(out[0]["bounds"], [0, 0, 50, 50])
        self.assertEqual(out[0]["process"], "x.exe")
        self.assertEqual(out[1]["index"], 2)
        self.assertEqual(out[1]["title"], "B")            # top=200 排在后
        self.assertEqual(out[1]["bounds"], [100, 200, 200, 200])  # [x,y,w,h]
        self.assertEqual(out[1]["process"], "b.exe")      # 取了 basename
        self.assertEqual(out[1]["pid"], 2)
        self.assertEqual(out[1]["hwnd"], 11)

    def test_z_order_is_enumeration_not_display(self):
        # z 来自入参枚举序（B 先入参 → z=0=最前），与显示编号（A 在上 → index=1）刻意不同：
        # 重叠时"点到谁"按 z 判（最前），列表给人看按 index（位置）排——两者各司其职，钉死别混。
        out = cs.shape_window_list(self._raw())
        bytitle = {w["title"]: w for w in out}
        self.assertEqual(bytitle["B"]["z"], 0)            # B 入参第 0 个 → 最前
        self.assertEqual(bytitle["A"]["z"], 1)
        self.assertEqual(bytitle["A"]["index"], 1)        # A 显示在最上 → 编号 1
        self.assertEqual(bytitle["B"]["index"], 2)

    def test_sort_same_top_by_left(self):
        raw = [
            {"hwnd": 1, "title": "right", "process": "", "rect": (500, 0, 600, 100),
             "visible": True, "minimized": False, "pid": 1},
            {"hwnd": 2, "title": "left", "process": "", "rect": (0, 0, 100, 100),
             "visible": True, "minimized": False, "pid": 2},
        ]
        out = cs.shape_window_list(raw)
        self.assertEqual([w["title"] for w in out], ["left", "right"])  # 同一上沿，左者先

    def test_empty_input(self):
        self.assertEqual(cs.shape_window_list([]), [])
        self.assertEqual(cs.shape_window_list(None), [])


# ============== ⑤ 纯逻辑：文字清单 ==============
class TestWindowsToText(unittest.TestCase):
    def test_render(self):
        wins = [
            {"index": 1, "title": "记事本", "process": "notepad.exe", "bounds": [10, 20, 800, 600],
             "pid": 1, "hwnd": 1},
            {"index": 2, "title": "无名进程", "process": "", "bounds": [0, 0, 100, 50], "pid": 2, "hwnd": 2},
        ]
        txt = cs.windows_to_text(wins)
        self.assertIn("1. 记事本  [notepad.exe]  位置(10,20) 尺寸800×600", txt)
        self.assertIn("2. 无名进程  位置(0,0) 尺寸100×50", txt)     # 无进程名 → 不渲染方括号

    def test_empty_is_honest(self):
        self.assertEqual(cs.windows_to_text([]), "（当前没有可操作的可见窗口）")
        self.assertEqual(cs.windows_to_text(None), "（当前没有可操作的可见窗口）")


# ============== ⑥ 平台 I/O：总能返回、绝不抛、形状对（无头也过） ==============
class TestPlatformIoIsTotal(unittest.TestCase):
    def test_dpi_aware_idempotent_never_throws(self):
        cs._ensure_dpi_aware()
        cs._ensure_dpi_aware()  # 第二次必须是 no-op，且不抛

    def test_virtual_screen_bounds_shape(self):
        vb = cs.virtual_screen_bounds()
        self.assertIsInstance(vb, tuple)
        self.assertEqual(len(vb), 4)
        for v in vb:
            self.assertIsInstance(v, int)

    def test_list_windows_well_shaped(self):
        wins = cs.list_windows()
        self.assertIsInstance(wins, list)
        for w in wins:
            for k in ("index", "title", "process", "bounds", "pid", "hwnd"):
                self.assertIn(k, w)
            self.assertEqual(len(w["bounds"]), 4)
            self.assertIsInstance(w["title"], str)
            self.assertIsInstance(w["process"], str)

    def test_windows_on_another_virtual_desktop(self):
        """Windows：别的虚拟桌面上的窗口不列给助手看（眼前没有它），但按名字切窗时找得到；程序自己藏的、挂起的商店程序留下的空壳都不算。"""
        def win(hwnd, title, cloaked=0, shown=True, **more):
            return {"hwnd": hwnd, "title": title, "rect": (0, 0, 100, 80), "visible": shown and not cloaked, "shown": shown, "cloaked": cloaked,
                    "minimized": False, "pid": hwnd, **more}
        raw = [win(1, "设置", 2), win(2, "微信", 2), win(3, "记事本"), win(4, "自己藏的", 1), win(5, "没显示", 2, shown=False), win(6, "最小化", 2, minimized=True)]
        asked = []
        with mock.patch.object(cs, "_enum_raw_windows", lambda: raw), mock.patch.object(cs, "_on_windows", lambda: True), \
                mock.patch.object(cs, "_process_name", lambda pid: "p%d.exe" % pid), \
                mock.patch.object(cs, "_away_from_this_desktop", lambda hwnds: asked.extend(hwnds) or {2}):
            self.assertEqual([(w["title"], w["z"]) for w in cs.list_windows()], [("记事本", 0)], "藏着的不列，也不算最前面的窗口")
            self.assertEqual([(w["title"], w["hwnd"], w["process"]) for w in cs.other_desktop_windows()], [("微信", 2, "p2.exe")])
            self.assertEqual(asked, [1, 2], "外壳藏起来的才去问在不在别的桌面")
            for why in ("", "屏幕锁着"):   # 查别的桌面这一趟，不能把「list_windows 为什么取不到」改掉
                with mock.patch.object(cs, "_WINDOWS_PROBLEM", [why]), \
                        mock.patch.object(cs, "_enum_raw_windows", lambda: cs._WINDOWS_PROBLEM.__setitem__(0, "这一趟的结果") or raw):
                    cs.other_desktop_windows()
                    self.assertEqual(cs.windows_problem(), why)
            with mock.patch.object(cs, "_away_from_this_desktop", mock.Mock(side_effect=OSError("没有这个接口"))):
                self.assertEqual(cs.other_desktop_windows(), [], "老系统问不到：当没有，不能抛")
        with mock.patch.object(cs, "_on_windows", lambda: False):
            self.assertEqual(cs.other_desktop_windows(), [])

    def test_capture_screen_returns_dict_never_throws(self):
        r = cs.capture_screen()
        self.assertIsInstance(r, dict)
        self.assertIn("ok", r)
        self.assertIsInstance(r["ok"], bool)
        self.assertIn("size", r)
        if r["ok"]:                       # 有显示会话时：尺寸为正
            self.assertGreater(r["size"][0], 0)
            self.assertGreater(r["size"][1], 0)

    def test_capture_png_bytes_returns_dict_never_throws(self):
        r = cs.capture_png_bytes()
        self.assertIsInstance(r, dict)
        self.assertIn("ok", r)
        self.assertIsInstance(r["ok"], bool)
        if r["ok"]:
            self.assertIsInstance(r["png"], (bytes, bytearray))
            self.assertGreater(len(r["png"]), 0)

    def test_bad_region_degrades_not_throws(self):
        # 给个不合法区域，要么优雅 ok=False，要么 PIL 容忍——总之绝不抛。
        r = cs.capture_screen(region=(10, 10, 5, 5))
        self.assertIsInstance(r, dict)
        self.assertIn("ok", r)


# ============== 缩略图下采样：显式 LANCZOS（缩文字更锐）且不改坐标语义 ==============
class TestPngDownscaleFilter(unittest.TestCase):
    """observe_screen 发给模型看的是「长边缩到 max_edge 的缩略图」——这张图是模型读屏（尤其自绘 IM 小字）的唯一凭据。
    这里脱机（monkeypatch 掉真截屏、喂一张合成的高频文字图）钉死两件事：
      ① 缩略图尺寸与「默认滤镜」完全一致（长边≤max_edge）→ 坐标换算系数一字不改、点击不偏；
      ② 缩放确实走了 LANCZOS（与独立算的 LANCZOS 缩略图逐像素相同、且与 BICUBIC 明显不同）——升级 Pillow 也不会被无声降质。"""

    def setUp(self):
        from PIL import Image, ImageDraw
        self._orig = cs.capture_screen
        # 造一张 2560×1600、带细字的合成图（细字最考验下采样滤镜；纯色块两种滤镜看不出差别）。
        img = Image.new("RGB", (2560, 1600), (255, 255, 255))
        d = ImageDraw.Draw(img)
        y = 20
        for _ in range(30):
            d.text((30, y), "王升鑫 12345 ABCDE 尺寸125-89 ГОСТ 这批货明天发", fill=(15, 15, 15))
            y += 34
        self._src = img
        cs.capture_screen = lambda region=None, all_screens=True: {
            "ok": True, "error": "", "image": img, "size": img.size, "bbox": region}

    def tearDown(self):
        cs.capture_screen = self._orig

    def test_downscale_dims_match_default_filter_so_coords_unchanged(self):
        # 缩略图尺寸必须和「不指定滤镜（默认）」缩出来的一模一样——否则坐标换算系数就变了、点击会偏。
        from PIL import Image
        r = cs.capture_png_bytes(max_edge=1568)
        self.assertTrue(r["ok"])
        got = Image.open(io.BytesIO(r["png"])).size
        ref = self._src.copy()
        ref.thumbnail((1568, 1568))                      # 默认滤镜的尺寸
        self.assertEqual(got, ref.size, "换了滤镜后缩略图尺寸变了＝坐标换算会偏，绝不允许")
        self.assertEqual(max(got), 1568)                 # 长边确实缩到上限
        self.assertEqual(r["orig_size"], (2560, 1600))   # 真实分辨率照旧如实给出

    def test_downscale_actually_uses_lanczos_not_softer_default(self):
        from PIL import Image
        r = cs.capture_png_bytes(max_edge=1568)
        self.assertTrue(r["ok"])
        got = Image.open(io.BytesIO(r["png"])).convert("RGB").tobytes()   # tobytes 稳定、无弃用告警
        lanczos = self._src.copy(); lanczos.thumbnail((1568, 1568), Image.Resampling.LANCZOS)
        bicubic = self._src.copy(); bicubic.thumbnail((1568, 1568), Image.Resampling.BICUBIC)
        self.assertEqual(got, lanczos.convert("RGB").tobytes(), "缩略图必须走 LANCZOS")
        self.assertNotEqual(lanczos.convert("RGB").tobytes(),
                            bicubic.convert("RGB").tobytes(),
                            "LANCZOS 与 BICUBIC 在细字上确有差别（否则这条门禁没意义）")

    def test_no_downscale_when_within_edge_is_untouched(self):
        # 图本来就没超上限时不缩（与历史逐字节一致）：给个大 max_edge，尺寸原样。
        from PIL import Image
        r = cs.capture_png_bytes(max_edge=9999)
        self.assertTrue(r["ok"])
        self.assertEqual(Image.open(io.BytesIO(r["png"])).size, (2560, 1600))


if __name__ == "__main__":
    unittest.main()
