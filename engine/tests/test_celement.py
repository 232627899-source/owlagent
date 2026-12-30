# -*- coding: utf-8 -*-
"""门禁：篇19「操作电脑·认控件」celement —— "眼睛"的第二半：认出窗口里的按钮 / 输入框 / 复选框 / 列表…。

对应需求文档第三章「看屏幕」序号二（识别界面上的可操作元素）。分两层钉：
  ① 纯逻辑（类名→语义类型 / 几何中心 / 过滤排序编号 / 隐私脱敏 / 文字清单）——合成数据测透，跨平台确定性。
  ② 平台 I/O（真枚举子控件）——只验"**总能返回、绝不抛、形状对、降级如实**"，注入合成枚举口子脱机测；无头也过。
隐私铁律单独钉死：输入框内容**绝不回显**，任何输出里都不许出现密码 / 文字原文。真机"认到真控件了没"另行 smoke 亲验。
全程离线、零外设、不动鼠标键盘。
"""
import json
import unittest

from owlagent_engine import celement as ce
from tests.fixtures.desktop_fakes import pin_platform


# 本文件钉的是 Windows 那套说法（UI Automation / MSAA）和行为，固定按 Windows 判，免得在别的系统上跑时跟着宿主变。
# macOS / Linux 的认控件在 test_desktop_mac.py、test_desktop_linux.py。
setUpModule, tearDownModule = pin_platform("win")


# ============== ① 纯逻辑：标准类名 → 语义类型 ==============
class TestClassifyExact(unittest.TestCase):
    def test_button_default(self):
        self.assertEqual(ce.classify_control("Button"), ("button", "按钮"))

    def test_edit(self):
        self.assertEqual(ce.classify_control("Edit"), ("edit", "输入框"))

    def test_richedit_variants(self):
        for cn in ("RichEdit", "RichEdit20A", "RichEdit20W", "RichEdit50W"):
            self.assertEqual(ce.classify_control(cn), ("edit", "输入框"), cn)

    def test_combobox(self):
        self.assertEqual(ce.classify_control("ComboBox"), ("combobox", "下拉框"))
        self.assertEqual(ce.classify_control("ComboBoxEx32"), ("combobox", "下拉框"))

    def test_listbox(self):
        self.assertEqual(ce.classify_control("ListBox"), ("listbox", "列表框"))

    def test_common_shell_controls(self):
        self.assertEqual(ce.classify_control("SysListView32"), ("listview", "列表"))
        self.assertEqual(ce.classify_control("SysTreeView32"), ("treeview", "树"))
        self.assertEqual(ce.classify_control("SysTabControl32"), ("tab", "标签页"))
        self.assertEqual(ce.classify_control("Static"), ("label", "文本"))
        self.assertEqual(ce.classify_control("SysLink"), ("link", "链接"))
        self.assertEqual(ce.classify_control("#32770"), ("dialog", "对话框"))

    def test_progress_and_track(self):
        self.assertEqual(ce.classify_control("msctls_progress32"), ("progress", "进度条"))
        self.assertEqual(ce.classify_control("msctls_trackbar32"), ("slider", "滑块"))
        self.assertEqual(ce.classify_control("msctls_updown32"), ("spinner", "微调"))

    def test_case_insensitive(self):
        self.assertEqual(ce.classify_control("BUTTON"), ("button", "按钮"))
        self.assertEqual(ce.classify_control("edit"), ("edit", "输入框"))


# ============== ② 纯逻辑：Button 按样式低 4 位细分 ==============
class TestButtonByStyle(unittest.TestCase):
    def test_checkbox_styles(self):
        for bs in (2, 3, 5, 6):  # CHECKBOX / AUTOCHECKBOX / 3STATE / AUTO3STATE
            self.assertEqual(ce.classify_control("Button", bs), ("checkbox", "复选框"), bs)

    def test_radio_styles(self):
        for bs in (4, 9):  # RADIOBUTTON / AUTORADIOBUTTON
            self.assertEqual(ce.classify_control("Button", bs), ("radio", "单选框"), bs)

    def test_groupbox_style(self):
        self.assertEqual(ce.classify_control("Button", 7), ("groupbox", "分组框"))

    def test_plain_pushbutton(self):
        self.assertEqual(ce.classify_control("Button", 0), ("button", "按钮"))
        self.assertEqual(ce.classify_control("Button", 1), ("button", "按钮"))  # DEFPUSHBUTTON

    def test_high_bits_ignored_only_low_nibble_counts(self):
        # 真实样式会带 WS_CHILD|WS_VISIBLE|WS_TABSTOP 等高位，必须只看低 4 位（BS_AUTOCHECKBOX=3）。
        style = 0x50010000 | 0x00000003
        self.assertEqual(ce.classify_control("Button", style), ("checkbox", "复选框"))


# ============== ③ 纯逻辑：WinForms / 宿主长类名子串兜底 ==============
class TestClassifySubstringFallback(unittest.TestCase):
    def test_winforms_button(self):
        self.assertEqual(
            ce.classify_control("WindowsForms10.BUTTON.app.0.141b42a_r9_ad1"),
            ("button", "按钮"),
        )

    def test_winforms_checkbox_by_style(self):
        # WinForms 复选框类名也含 .BUTTON.，靠 style 才分得出是复选框。
        self.assertEqual(
            ce.classify_control("WindowsForms10.BUTTON.app.0.141b42a_r9_ad1", 3),
            ("checkbox", "复选框"),
        )

    def test_winforms_edit(self):
        self.assertEqual(
            ce.classify_control("WindowsForms10.EDIT.app.0.141b42a_r9_ad1"),
            ("edit", "输入框"),
        )

    def test_winforms_combobox(self):
        self.assertEqual(
            ce.classify_control("WindowsForms10.COMBOBOX.app.0.x"),
            ("combobox", "下拉框"),
        )

    def test_thirdparty_listview(self):
        self.assertEqual(ce.classify_control("MyApp_SysListView32_host"), ("listview", "列表"))

    def test_static_substring(self):
        self.assertEqual(ce.classify_control("WindowsForms10.STATIC.app.0.x"), ("label", "文本"))


# ============== ④ 纯逻辑：未知 / 坏输入绝不抛 ==============
class TestClassifyRobust(unittest.TestCase):
    def test_unknown(self):
        self.assertEqual(ce.classify_control("Chrome_RenderWidgetHostHWND"), ("other", "未知"))
        self.assertEqual(ce.classify_control("Intermediate D3D Window"), ("other", "未知"))

    def test_empty_and_none(self):
        self.assertEqual(ce.classify_control(""), ("other", "未知"))
        self.assertEqual(ce.classify_control("   "), ("other", "未知"))
        self.assertEqual(ce.classify_control(None), ("other", "未知"))

    def test_weird_style_does_not_throw(self):
        self.assertEqual(ce.classify_control("Button", "notanumber"), ("button", "按钮"))
        self.assertEqual(ce.classify_control("Button", None), ("button", "按钮"))


# ============== ⑤ 纯逻辑：is_interactive ==============
class TestIsInteractive(unittest.TestCase):
    def test_interactive_types(self):
        for t in ("button", "checkbox", "radio", "edit", "combobox", "listbox",
                  "listview", "treeview", "tab", "link", "slider", "spinner"):
            self.assertTrue(ce.is_interactive(t), t)

    def test_non_interactive_types(self):
        for t in ("label", "groupbox", "progress", "dialog", "other"):
            self.assertFalse(ce.is_interactive(t), t)


# ============== ⑥ 纯逻辑：过滤 + 分类 + 排序 + 编号 + 几何 ==============
class TestShapeElements(unittest.TestCase):
    def _raw(self):
        return [
            {"hwnd": 11, "class": "Button", "text": "确定", "rect": (100, 200, 200, 230),
             "visible": True, "style": 0},
            {"hwnd": 12, "class": "Static", "text": "用户名", "rect": (10, 10, 90, 30),
             "visible": True, "style": 0},
            {"hwnd": 13, "class": "Edit", "text": "", "rect": (100, 10, 300, 30),
             "visible": True, "style": 0},
            {"hwnd": 14, "class": "Button", "text": "隐藏", "rect": (0, 0, 50, 20),
             "visible": False, "style": 0},                       # 不可见 → 滤掉
            {"hwnd": 15, "class": "Edit", "text": "x", "rect": (5, 5, 5, 5),
             "visible": True, "style": 0},                        # 零尺寸 → 滤掉
        ]

    def test_filter_sort_index_bounds_center(self):
        out = ce.shape_elements(self._raw())
        els = out["elements"]
        self.assertEqual(len(els), 3)                  # 隐藏、零尺寸 已滤
        self.assertEqual(out["truncated"], 0)
        # 排序：从上到下（top 10 的两个在前，再 top 200），同上沿按 left（Static left10 < Edit left100）
        self.assertEqual([e["type_name"] for e in els], ["文本", "输入框", "按钮"])
        self.assertEqual([e["index"] for e in els], [1, 2, 3])
        btn = els[2]
        self.assertEqual(btn["bounds"], [100, 200, 100, 30])    # [x,y,w,h]
        self.assertEqual(btn["center"], [150, 215])             # 可点中心
        self.assertTrue(btn["interactive"])
        self.assertEqual(btn["name"], "确定")

    def test_label_marked_non_interactive(self):
        out = ce.shape_elements(self._raw())
        label = out["elements"][0]
        self.assertEqual(label["type"], "label")
        self.assertFalse(label["interactive"])
        self.assertEqual(label["name"], "用户名")               # 标签文字保留（供定位）

    def test_empty_and_none(self):
        self.assertEqual(ce.shape_elements([]), {"elements": [], "truncated": 0})
        self.assertEqual(ce.shape_elements(None), {"elements": [], "truncated": 0})


# ============== ⑦ 纯逻辑：隐私脱敏（输入框内容绝不回显） ==============
class TestEditPrivacy(unittest.TestCase):
    def test_edit_content_never_echoed(self):
        secret = "P@ssw0rd-绝密-123"
        raw = [{"hwnd": 1, "class": "Edit", "text": secret, "rect": (0, 0, 100, 20),
                "visible": True, "style": 0}]
        out = ce.shape_elements(raw)
        e = out["elements"][0]
        self.assertEqual(e["name"], "")                # 名字清空
        self.assertTrue(e["has_content"])              # 只标"有内容"
        self.assertNotIn("password", e)                # 非密码框不加该标
        # 铁律：整个返回结构里任何角落都不许出现原文
        self.assertNotIn(secret, json.dumps(out, ensure_ascii=False))

    def test_empty_edit_has_no_content(self):
        raw = [{"hwnd": 1, "class": "Edit", "text": "", "rect": (0, 0, 100, 20),
                "visible": True, "style": 0}]
        e = ce.shape_elements(raw)["elements"][0]
        self.assertEqual(e["name"], "")
        self.assertFalse(e["has_content"])

    def test_password_flag_set_but_content_hidden(self):
        secret = "hunter2"
        raw = [{"hwnd": 1, "class": "Edit", "text": secret, "rect": (0, 0, 100, 20),
                "visible": True, "style": 0x0020}]   # ES_PASSWORD
        out = ce.shape_elements(raw)
        e = out["elements"][0]
        self.assertTrue(e.get("password"))
        self.assertTrue(e["has_content"])
        self.assertEqual(e["name"], "")
        self.assertNotIn(secret, json.dumps(out, ensure_ascii=False))


# ============== ⑧ 纯逻辑：上限截断（保留最靠上） + 坏数据跳过 ==============
class TestTruncateAndRobust(unittest.TestCase):
    def test_truncate_keeps_topmost(self):
        raw = [{"hwnd": i, "class": "Button", "text": f"b{i}",
                "rect": (0, i * 10, 50, i * 10 + 8), "visible": True, "style": 0}
               for i in range(10)]
        out = ce.shape_elements(raw, max_items=3)
        self.assertEqual(len(out["elements"]), 3)
        self.assertEqual(out["truncated"], 7)
        self.assertEqual([e["name"] for e in out["elements"]], ["b0", "b1", "b2"])  # 最靠上的留下

    def test_bad_items_skipped_not_throw(self):
        raw = [
            None,                                                       # 非字典
            {"class": "Button"},                                        # 缺 rect
            {"class": "Button", "text": "好", "rect": (0, 0, 10, 10), "visible": True, "style": 0},
            {"class": "Edit", "rect": "garbage", "visible": True},      # rect 非法
            123,                                                        # 非字典
        ]
        out = ce.shape_elements(raw)
        self.assertEqual(len(out["elements"]), 1)                       # 只有"好"那个活下来
        self.assertEqual(out["elements"][0]["name"], "好")

    def test_missing_visible_defaults_visible(self):
        raw = [{"class": "Button", "text": "x", "rect": (0, 0, 10, 10), "style": 0}]
        out = ce.shape_elements(raw)
        self.assertEqual(len(out["elements"]), 1)                       # 没给 visible 默认当可见


# ============== ⑨ 纯逻辑：文字清单渲染 ==============
class TestElementsToText(unittest.TestCase):
    def test_render_with_privacy_and_flags(self):
        els = ce.shape_elements([
            {"class": "Button", "text": "保存", "rect": (10, 10, 60, 30), "visible": True, "style": 0},
            {"class": "Edit", "text": "secret", "rect": (10, 40, 200, 60), "visible": True, "style": 0},
            {"class": "Edit", "text": "pw", "rect": (10, 70, 200, 90), "visible": True, "style": 0x0020},
            {"class": "Static", "text": "说明", "rect": (10, 100, 200, 120), "visible": True, "style": 0},
        ])["elements"]
        txt = ce.elements_to_text(els)
        self.assertIn("[按钮] 保存", txt)
        self.assertIn("（输入框·有内容）", txt)
        self.assertIn("（密码框）", txt)
        self.assertIn("（不可点·供定位）", txt)        # Static 标注不可点
        self.assertNotIn("secret", txt)                # 隐私：原文绝不出现
        self.assertNotIn("pw", txt)

    def test_empty_is_honest(self):
        self.assertEqual(ce.elements_to_text([]), "（没认出可指认的控件）")
        self.assertEqual(ce.elements_to_text(None), "（没认出可指认的控件）")


# ============== ⑩ list_elements：注入枚举口子脱机测 + 降级如实 ==============
class TestListElements(unittest.TestCase):
    def test_no_hwnd_is_honest_not_ok(self):
        r = ce.list_elements(hwnd=None)
        self.assertFalse(r["ok"])
        self.assertEqual(r["elements"], [])
        self.assertIn("未指定", r["note"])

    def test_injected_enumerator_shapes_result(self):
        fake = [
            {"hwnd": 1, "class": "Button", "text": "登录", "rect": (50, 100, 150, 130),
             "visible": True, "style": 0},
            {"hwnd": 2, "class": "Edit", "text": "admin", "rect": (50, 50, 250, 80),
             "visible": True, "style": 0},
        ]
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: fake)
        self.assertTrue(r["ok"])
        self.assertEqual(r["count"], 2)
        self.assertEqual(r["note"], "")                        # 认到了原生控件 → 无降级提示
        names = [e["type_name"] for e in r["elements"]]
        self.assertEqual(names, ["输入框", "按钮"])            # 上(50) 在前
        self.assertNotIn("admin", json.dumps(r, ensure_ascii=False))  # 隐私贯穿到顶层 API

    def test_empty_raw_says_self_drawn(self):
        # 原生没认到、无障碍也没认到 → method=none，如实说多半自绘、已试过无障碍、给截图这条路。
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: [],
                             _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: [])
        self.assertTrue(r["ok"])
        self.assertEqual(r["count"], 0)
        self.assertEqual(r["method"], "none")
        self.assertIn("自绘", r["note"])
        self.assertIn("无障碍接口", r["note"])                 # 诚实点出已试过无障碍接口
        self.assertIn("observe_screen", r["note"])             # 给"截图看一眼"这条退路

    def test_raw_but_no_usable_says_container(self):
        # 枚举到子窗口、但全是看不见 / 零尺寸 → 没有可指认控件、无障碍也空 → "自绘容器"提示。
        raw = [{"hwnd": 1, "class": "Static", "text": "", "rect": (0, 0, 0, 0),
                "visible": True, "style": 0}]
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: raw,
                             _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: [])
        self.assertTrue(r["ok"])
        self.assertEqual(r["count"], 0)
        self.assertEqual(r["method"], "none")
        self.assertIn("自绘容器", r["note"])

    def test_enumerator_raising_degrades_not_throws(self):
        def boom(h):
            raise RuntimeError("驱动炸了")
        r = ce.list_elements(hwnd=999, _enumerator=boom,
                             _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: [])
        self.assertTrue(r["ok"])                               # 优雅降级
        self.assertEqual(r["count"], 0)
        self.assertEqual(r["method"], "none")
        self.assertIn("自绘", r["note"])


# ============== ⑪ 平台 I/O：总能返回、绝不抛（无头也过） ==============
class TestPlatformIoIsTotal(unittest.TestCase):
    def test_enum_child_controls_no_hwnd_returns_empty(self):
        self.assertEqual(ce._enum_child_controls(None), [])
        self.assertEqual(ce._enum_child_controls(0), [])

    def test_list_elements_real_enumerator_on_bogus_hwnd_never_throws(self):
        # 不注入口子，走真枚举，给个不存在的 hwnd：必须优雅返回、绝不抛。
        r = ce.list_elements(hwnd=0xDEAD)
        self.assertIsInstance(r, dict)
        self.assertIn("ok", r)
        self.assertIsInstance(r["elements"], list)

    def test_ensure_child_winapi_idempotent_never_throws(self):
        # 用假 user32 验绑定本身，各系统都跑得到；窗口句柄的参数类型必须写明，否则 64 位下句柄会被截断。
        import types
        from ctypes import wintypes
        from owlagent_engine import celementenum
        names = ("GetClassNameW", "GetWindowTextLengthW", "GetWindowTextW", "GetWindowRect", "IsWindowVisible", "GetWindowLongW")
        user32 = types.SimpleNamespace(**{n: types.SimpleNamespace() for n in names})
        saved, celementenum._CHILD_API_READY = celementenum._CHILD_API_READY, False
        try:
            ce._ensure_child_winapi(user32)
            for n in names:
                self.assertIs(getattr(user32, n).argtypes[0], wintypes.HWND, n)
            user32.GetClassNameW.argtypes = "动过"
            ce._ensure_child_winapi(user32)   # 第二次什么都不做、不抛
            self.assertEqual(user32.GetClassNameW.argtypes, "动过")
        finally:
            celementenum._CHILD_API_READY = saved


# ============== ⑫ 纯逻辑：无障碍(MSAA)角色 → 语义类型（认自绘界面的命门） ==============
# MSAA ROLE_SYSTEM_* 与 STATE_SYSTEM_* 常量（十进制 / 十六进制），与 celement 内表一致。
_R_PUSHBUTTON, _R_CHECK, _R_RADIO, _R_COMBO, _R_DROPLIST = 43, 44, 45, 46, 47
_R_LINK, _R_TEXT, _R_STATICTEXT, _R_LIST, _R_LISTITEM = 30, 42, 41, 33, 34
_R_OUTLINE, _R_OUTLINEITEM, _R_PAGETAB, _R_MENUITEM, _R_PANE = 35, 36, 37, 12, 16
_R_SPLITBUTTON, _R_SLIDER, _R_SPINBUTTON = 62, 51, 52
_ST_FOCUSABLE, _ST_READONLY, _ST_PROTECTED = 0x100000, 0x40, 0x20000000
_ST_INVISIBLE, _ST_OFFSCREEN = 0x8000, 0x10000


class TestClassifyAccessible(unittest.TestCase):
    def test_buttons_links_checks(self):
        self.assertEqual(ce.classify_accessible(_R_PUSHBUTTON), ("button", "按钮"))
        self.assertEqual(ce.classify_accessible(_R_SPLITBUTTON), ("button", "按钮"))
        self.assertEqual(ce.classify_accessible(_R_CHECK), ("checkbox", "复选框"))
        self.assertEqual(ce.classify_accessible(_R_RADIO), ("radio", "单选框"))
        self.assertEqual(ce.classify_accessible(_R_COMBO), ("combobox", "下拉框"))
        self.assertEqual(ce.classify_accessible(_R_DROPLIST), ("combobox", "下拉框"))
        self.assertEqual(ce.classify_accessible(_R_LINK), ("link", "链接"))

    def test_list_tree_tab_menu_items(self):
        self.assertEqual(ce.classify_accessible(_R_LIST), ("listbox", "列表框"))
        self.assertEqual(ce.classify_accessible(_R_LISTITEM), ("listitem", "列表项"))
        self.assertEqual(ce.classify_accessible(_R_OUTLINE), ("treeview", "树"))
        self.assertEqual(ce.classify_accessible(_R_OUTLINEITEM), ("treeitem", "树项"))
        self.assertEqual(ce.classify_accessible(_R_PAGETAB), ("tab", "标签页"))
        self.assertEqual(ce.classify_accessible(_R_MENUITEM), ("menuitem", "菜单项"))
        self.assertTrue(ce.is_interactive("listitem"))
        self.assertTrue(ce.is_interactive("treeitem"))
        self.assertTrue(ce.is_interactive("menuitem"))

    def test_text_role_split_by_state(self):
        # TEXT(42)：可聚焦且非只读 → 输入框；其余 → 纯文本标签。
        self.assertEqual(ce.classify_accessible(_R_TEXT, _ST_FOCUSABLE), ("edit", "输入框"))
        self.assertEqual(ce.classify_accessible(_R_TEXT, _ST_FOCUSABLE | _ST_READONLY), ("label", "文本"))
        self.assertEqual(ce.classify_accessible(_R_TEXT, 0), ("label", "文本"))
        self.assertEqual(ce.classify_accessible(_R_STATICTEXT), ("label", "文本"))

    def test_unknown_role_is_other_and_non_interactive(self):
        self.assertEqual(ce.classify_accessible(_R_PANE), ("other", "未知"))   # 容器
        self.assertEqual(ce.classify_accessible(99999), ("other", "未知"))
        self.assertFalse(ce.is_interactive("other"))

    def test_bad_input_never_throws(self):
        self.assertEqual(ce.classify_accessible(None), ("other", "未知"))
        self.assertEqual(ce.classify_accessible("notanumber"), ("other", "未知"))
        self.assertEqual(ce.classify_accessible(_R_TEXT, "garbage"), ("label", "文本"))


# ============== ⑫b 纯逻辑：is_password_state —— 落点是不是密码框（输入框 + PROTECTED，篇18 §7.4） ==============
class TestIsPasswordState(unittest.TestCase):
    def test_focusable_protected_text_is_password(self):
        self.assertTrue(ce.is_password_state(_R_TEXT, _ST_FOCUSABLE | _ST_PROTECTED))

    def test_focusable_plain_edit_is_not_password(self):
        # 普通输入框（可聚焦、非只读、未受保护）→ 不是密码框（该正常代填）。
        self.assertFalse(ce.is_password_state(_R_TEXT, _ST_FOCUSABLE))

    def test_readonly_protected_text_is_not_password(self):
        # 只读 → 连"输入框"都不算（classify 归 label）→ 不是密码框。
        self.assertFalse(ce.is_password_state(_R_TEXT, _ST_FOCUSABLE | _ST_READONLY | _ST_PROTECTED))

    def test_non_edit_role_is_not_password(self):
        # 按钮 / 静态文字即便带 PROTECTED 也不是"要打字进去的密码框"。
        self.assertFalse(ce.is_password_state(_R_PUSHBUTTON, _ST_FOCUSABLE | _ST_PROTECTED))
        self.assertFalse(ce.is_password_state(_R_STATICTEXT, _ST_PROTECTED))

    def test_protected_but_not_focusable_is_not_password(self):
        # 不可聚焦 → 不算输入框 → 不是密码框（防把非可编辑的受保护文本误当密码框）。
        self.assertFalse(ce.is_password_state(_R_TEXT, _ST_PROTECTED))

    def test_bad_input_never_throws(self):
        self.assertFalse(ce.is_password_state(None, None))
        self.assertFalse(ce.is_password_state("x", "y"))
        self.assertFalse(ce.is_password_state(_R_TEXT, None))


# ============== ⑬ 纯逻辑：shape_accessible —— 只留可操作项 + 排序编号 + 隐私 ==============
class TestShapeAccessible(unittest.TestCase):
    def test_only_interactive_kept_labels_containers_dropped(self):
        raw = [
            {"role": _R_PUSHBUTTON, "name": "提交", "rect": (10, 100, 90, 130), "visible": True, "state": 0},
            {"role": _R_STATICTEXT, "name": "一段说明", "rect": (10, 40, 300, 60), "visible": True, "state": 0},
            {"role": _R_PANE, "name": "容器", "rect": (0, 0, 800, 600), "visible": True, "state": 0},
            {"role": _R_LINK, "name": "更多", "rect": (10, 10, 80, 30), "visible": True, "state": 0},
        ]
        out = ce.shape_accessible(raw)
        els = out["elements"]
        self.assertEqual([e["type_name"] for e in els], ["链接", "按钮"])  # 标签 / 容器丢掉，链接(top10) 在按钮(top100) 前
        self.assertEqual([e["name"] for e in els], ["更多", "提交"])
        self.assertEqual(els[1]["center"], [50, 115])
        self.assertTrue(all(e["interactive"] for e in els))

    def test_password_edit_never_reads_value(self):
        # 无障碍这条对输入框：名字置空、不探内容、按 PROTECTED 标密码框；任何角落不许出现疑似内容。
        leak = "hunter2-绝密"
        raw = [{"role": _R_TEXT, "name": leak, "rect": (0, 0, 200, 24),
                "visible": True, "state": _ST_FOCUSABLE | _ST_PROTECTED}]
        out = ce.shape_accessible(raw)
        e = out["elements"][0]
        self.assertEqual(e["type"], "edit")
        self.assertTrue(e.get("password"))
        self.assertEqual(e["name"], "")              # 名字置空
        self.assertNotIn("has_content", e)           # 无障碍这条根本不探"有无内容"
        self.assertNotIn(leak, json.dumps(out, ensure_ascii=False))

    def test_plain_edit_name_blanked(self):
        raw = [{"role": _R_TEXT, "name": "可能被某些控件塞了值", "rect": (0, 0, 200, 24),
                "visible": True, "state": _ST_FOCUSABLE}]
        e = ce.shape_accessible(raw)["elements"][0]
        self.assertEqual(e["type"], "edit")
        self.assertEqual(e["name"], "")
        self.assertNotIn("password", e)

    def test_invisible_and_zero_size_filtered(self):
        raw = [
            {"role": _R_PUSHBUTTON, "name": "看得见", "rect": (0, 0, 50, 20), "visible": True, "state": 0},
            {"role": _R_PUSHBUTTON, "name": "隐藏", "rect": (0, 0, 50, 20), "visible": False, "state": 0},
            {"role": _R_PUSHBUTTON, "name": "零尺寸", "rect": (5, 5, 5, 5), "visible": True, "state": 0},
        ]
        out = ce.shape_accessible(raw)
        self.assertEqual([e["name"] for e in out["elements"]], ["看得见"])

    def test_truncate_keeps_topmost(self):
        raw = [{"role": _R_PUSHBUTTON, "name": f"b{i}", "rect": (0, i * 10, 40, i * 10 + 8),
                "visible": True, "state": 0} for i in range(8)]
        out = ce.shape_accessible(raw, max_items=3)
        self.assertEqual(out["truncated"], 5)
        self.assertEqual([e["name"] for e in out["elements"]], ["b0", "b1", "b2"])

    def test_bad_data_skipped_not_throw(self):
        raw = [None, 123, {"role": _R_PUSHBUTTON},                       # 缺 rect
               {"role": _R_PUSHBUTTON, "name": "好", "rect": (0, 0, 10, 10), "visible": True, "state": 0},
               {"role": _R_PUSHBUTTON, "rect": "garbage", "visible": True}]
        out = ce.shape_accessible(raw)
        self.assertEqual([e["name"] for e in out["elements"]], ["好"])

    def test_empty_and_none(self):
        self.assertEqual(ce.shape_accessible([]), {"elements": [], "truncated": 0})
        self.assertEqual(ce.shape_accessible(None), {"elements": [], "truncated": 0})


# ============== ⑭ list_elements：原生→无障碍 两条认法的串接（注入两个口子脱机测） ==============
class TestListElementsAccessibilityFallback(unittest.TestCase):
    def test_native_empty_falls_through_to_accessibility(self):
        acc_raw = [
            {"role": _R_PUSHBUTTON, "name": "登录", "rect": (50, 100, 150, 130), "visible": True, "state": 0},
            {"role": _R_LINK, "name": "忘记密码", "rect": (50, 140, 160, 160), "visible": True, "state": 0},
            {"role": _R_TEXT, "name": "secret-不该出现", "rect": (50, 50, 250, 80),
             "visible": True, "state": _ST_FOCUSABLE},   # 可编辑 → 输入框，名字会被抹
        ]
        # UIA 这条空着 → 退 MSAA 兜底（部分窗口只暴露老式无障碍树）
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: [],
                             _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: acc_raw)
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "accessibility")
        self.assertEqual(r["count"], 3)
        self.assertIn("无障碍", r["note"])
        self.assertEqual([e["type_name"] for e in r["elements"]], ["输入框", "按钮", "链接"])  # top 50/100/140
        self.assertNotIn("secret-不该出现", json.dumps(r, ensure_ascii=False))   # 隐私贯穿到顶层 API

    def test_native_interactive_short_circuits_accessibility(self):
        # 认到可操作原生控件就收，绝不再惊动无障碍接口两条口子（省事、也避免无谓 COM）。
        called = []

        def spy_uia(h):
            called.append("uia")
            return []

        def spy_acc(h):
            called.append("acc")
            return []
        native = [{"hwnd": 1, "class": "Button", "text": "确定", "rect": (0, 0, 80, 30),
                   "visible": True, "style": 0}]
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: native,
                             _uia_enumerator=spy_uia, _acc_enumerator=spy_acc)
        self.assertEqual(r["method"], "native")
        self.assertEqual(r["count"], 1)
        self.assertEqual(called, [])               # 无障碍两条口子一次都没被调

    def test_accessibility_raising_degrades_to_none(self):
        def boom(h):
            raise RuntimeError("无障碍炸了")
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: [],
                             _uia_enumerator=lambda h: [], _acc_enumerator=boom)
        self.assertTrue(r["ok"])                   # 优雅降级、绝不抛
        self.assertEqual(r["method"], "none")
        self.assertIn("observe_screen", r["note"])


# ============== ⑮ 平台 I/O：无障碍枚举总能返回、绝不抛（无头也过） ==============
class TestAccessibleIoIsTotal(unittest.TestCase):
    def test_enum_accessible_no_hwnd_returns_empty(self):
        self.assertEqual(ce._enum_accessible_elements(None), [])
        self.assertEqual(ce._enum_accessible_elements(0), [])

    def test_enum_accessible_on_bogus_hwnd_never_throws(self):
        r = ce._enum_accessible_elements(0xDEAD)   # 不存在的 hwnd：必优雅返回 list、绝不抛
        self.assertIsInstance(r, list)


# ============== ⑯ 纯逻辑：UIA 控件类型 → 语义类型（认网页 / Electron / UWP 内部的命门） ==============
# UIA ControlTypeId（UIAutomationClient.h，50000 起），与 celement 内 _UIA_CTRL 表一致。
_U_BUTTON, _U_CHECK, _U_RADIO, _U_COMBO, _U_EDIT = 50000, 50002, 50013, 50003, 50004
_U_LINK, _U_LISTITEM, _U_TABITEM, _U_MENUITEM = 50005, 50007, 50019, 50011
_U_TEXT, _U_PANE, _U_SPLITBUTTON, _U_TREEITEM = 50020, 50033, 50031, 50024


class TestClassifyUia(unittest.TestCase):
    def test_common_controls(self):
        self.assertEqual(ce.classify_uia(_U_BUTTON), ("button", "按钮"))
        self.assertEqual(ce.classify_uia(_U_SPLITBUTTON), ("button", "按钮"))
        self.assertEqual(ce.classify_uia(_U_EDIT), ("edit", "输入框"))
        self.assertEqual(ce.classify_uia(_U_LINK), ("link", "链接"))
        self.assertEqual(ce.classify_uia(_U_CHECK), ("checkbox", "复选框"))
        self.assertEqual(ce.classify_uia(_U_RADIO), ("radio", "单选框"))
        self.assertEqual(ce.classify_uia(_U_COMBO), ("combobox", "下拉框"))
        self.assertEqual(ce.classify_uia(_U_LISTITEM), ("listitem", "列表项"))
        self.assertEqual(ce.classify_uia(_U_TABITEM), ("tab", "标签页"))
        self.assertEqual(ce.classify_uia(_U_MENUITEM), ("menuitem", "菜单项"))
        self.assertEqual(ce.classify_uia(_U_TREEITEM), ("treeitem", "树项"))

    def test_text_and_containers_not_interactive(self):
        self.assertEqual(ce.classify_uia(_U_TEXT), ("label", "文本"))   # 纯文字、不可操作
        self.assertEqual(ce.classify_uia(_U_PANE), ("other", "未知"))   # 容器
        self.assertFalse(ce.is_interactive("label"))
        self.assertFalse(ce.is_interactive("other"))

    def test_bad_input_never_throws(self):
        self.assertEqual(ce.classify_uia(None), ("other", "未知"))
        self.assertEqual(ce.classify_uia("notnum"), ("other", "未知"))
        self.assertEqual(ce.classify_uia(999999), ("other", "未知"))


# ============== ⑰ shape_accessible 吃 UIA 原始项（control_type）：只留可操作 + 隐私 ==============
class TestShapeAccessibleUia(unittest.TestCase):
    def test_uia_items_classified_and_text_dropped(self):
        raw = [
            {"control_type": _U_BUTTON, "name": "保存", "rect": (10, 100, 90, 130), "visible": True},
            {"control_type": _U_TEXT, "name": "一段说明", "rect": (10, 40, 300, 60), "visible": True},
            {"control_type": _U_LINK, "name": "更多", "rect": (10, 10, 80, 30), "visible": True},
        ]
        els = ce.shape_accessible(raw)["elements"]
        self.assertEqual([e["type_name"] for e in els], ["链接", "按钮"])   # 文字丢掉、链接(top10) 在按钮(top100) 前
        self.assertEqual([e["name"] for e in els], ["更多", "保存"])
        self.assertTrue(all(e["interactive"] for e in els))

    def test_uia_password_edit_never_reads_value(self):
        # UIA 输入框：名字置空、password 取自项上的 password 属性（不是状态位）；任何角落不许出现疑似内容。
        leak = "secret不该出现"
        raw = [{"control_type": _U_EDIT, "name": leak, "rect": (0, 0, 200, 24),
                "visible": True, "password": True}]
        e = ce.shape_accessible(raw)["elements"][0]
        self.assertEqual(e["type"], "edit")
        self.assertEqual(e["name"], "")
        self.assertTrue(e.get("password"))
        self.assertNotIn("has_content", e)            # UIA 这条根本不探"有无内容"
        self.assertNotIn(leak, json.dumps({"elements": [e]}, ensure_ascii=False))

    def test_uia_plain_edit_blanked_no_password(self):
        raw = [{"control_type": _U_EDIT, "name": "x", "rect": (0, 0, 200, 24), "visible": True, "password": False}]
        e = ce.shape_accessible(raw)["elements"][0]
        self.assertEqual(e["name"], "")
        self.assertNotIn("password", e)


# ============== ⑱ list_elements：自绘界面先走 UIA（认网页内部），UIA 没有再退 MSAA ==============
class TestListElementsUiaPrimary(unittest.TestCase):
    def test_native_empty_uia_surfaces_page_buttons(self):
        uia_raw = [
            {"control_type": _U_BUTTON, "name": "发送", "rect": (50, 100, 150, 130), "visible": True},
            {"control_type": _U_LINK, "name": "登录", "rect": (50, 60, 150, 90), "visible": True},
        ]
        spy = []

        def spy_acc(h):
            spy.append(1)
            return []
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: [],
                             _uia_enumerator=lambda h: uia_raw, _acc_enumerator=spy_acc)
        self.assertEqual(r["method"], "accessibility")
        self.assertEqual(r["count"], 2)
        self.assertIn("UI Automation", r["note"])
        self.assertEqual([e["type_name"] for e in r["elements"]], ["链接", "按钮"])  # top 60/100
        self.assertEqual(spy, [])               # UIA 拿到了，就不再惊动 MSAA 兜底

    def test_uia_empty_falls_back_to_msaa(self):
        acc_raw = [{"role": _R_PUSHBUTTON, "name": "确定", "rect": (10, 10, 90, 40), "visible": True, "state": 0}]
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: [],
                             _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: acc_raw)
        self.assertEqual(r["method"], "accessibility")
        self.assertEqual(r["count"], 1)
        self.assertEqual(r["elements"][0]["name"], "确定")

    def test_uia_raising_degrades_to_msaa_then_none(self):
        def boom(h):
            raise RuntimeError("UIA 炸了")
        r = ce.list_elements(hwnd=999, _enumerator=lambda h: [],
                             _uia_enumerator=boom, _acc_enumerator=lambda h: [])
        self.assertEqual(r["method"], "none")    # UIA 抛被吞、MSAA 空 → 老实 none，绝不抛
        self.assertIn("observe_screen", r["note"])


# ============== ⑲ 平台 I/O：UIA 枚举总能返回、绝不抛（无头也过） ==============
class TestUiaIoIsTotal(unittest.TestCase):
    def test_enum_uia_no_hwnd_returns_empty(self):
        self.assertEqual(ce._enum_uia_elements(None), [])
        self.assertEqual(ce._enum_uia_elements(0), [])

    def test_enum_uia_on_bogus_hwnd_never_throws(self):
        # 给个不存在的 hwnd，settle 设最小、不真睡：必优雅返回 list、绝不抛。
        r = ce._enum_uia_elements(0xDEAD, settle_tries=1, settle_wait=0)
        self.assertIsInstance(r, list)


# ============== ⑳ 纯逻辑：extract_readable_text 把屏上文字按阅读顺序汇成一段（读屏命门·#290） ==============
class TestExtractReadableText(unittest.TestCase):
    def test_reading_order_top_to_bottom_then_left_to_right(self):
        # 故意打乱给入；应按「从上到下、同一行再从左到右」排好。
        raw = [
            {"control_type": _U_TEXT, "name": "第二行右", "rect": (200, 100, 300, 120), "visible": True},
            {"control_type": _U_TEXT, "name": "第一行", "rect": (10, 20, 120, 40), "visible": True},
            {"control_type": _U_TEXT, "name": "第二行左", "rect": (10, 100, 120, 120), "visible": True},
        ]
        r = ce.extract_readable_text(raw)
        self.assertEqual(r["text"], "第一行\n第二行左\n第二行右")
        self.assertEqual(r["lines"], 3)
        self.assertFalse(r["truncated"])

    def test_includes_buttons_links_listitems_not_only_labels(self):
        # 读屏要把屏上一切写着的字都读到：按钮名 / 链接 / 列表项也算（纯文字模型靠这读懂屏上写了啥）。
        raw = [
            {"control_type": _U_TEXT, "name": "标题", "rect": (10, 10, 200, 30), "visible": True},
            {"control_type": _U_BUTTON, "name": "登录", "rect": (10, 50, 90, 80), "visible": True},
            {"control_type": _U_LINK, "name": "忘记密码", "rect": (10, 90, 120, 110), "visible": True},
            {"control_type": _U_LISTITEM, "name": "条目甲", "rect": (10, 130, 200, 150), "visible": True},
        ]
        r = ce.extract_readable_text(raw)
        self.assertEqual(r["text"].split("\n"), ["标题", "登录", "忘记密码", "条目甲"])

    def test_electron_control_class_names_dropped_real_text_kept(self):
        # 自绘界面(Electron/Chromium)无障碍树里冒出来的控件 C++ 类名是结构噪声、不是屏上人能读的字——
        # 读屏必须滤掉(否则纯文字模型会把"ContentsView"当成屏上写的一句话)；与 read_chat 同一把保守尺子("同类毛病一起修")。
        raw = [
            # —— 该滤掉：精确名单里的结构类名 ——
            {"control_type": _U_PANE, "name": "ContentsView", "rect": (0, 0, 1200, 800), "visible": True},
            {"control_type": _U_PANE, "name": "Chrome_WidgetWin_1", "rect": (0, 0, 1200, 800), "visible": True},
            {"control_type": _U_TEXT, "name": "BrowserRootView", "rect": (0, 10, 1200, 30), "visible": True},
            {"control_type": _U_TEXT, "name": "scrollable content", "rect": (0, 30, 1200, 48), "visible": True},
            # —— 该滤掉：不在名单里、但 PascalCase + 结构后缀(…View/…Layer)规则命中 ——
            {"control_type": _U_PANE, "name": "MessageListView", "rect": (0, 50, 1200, 400), "visible": True},
            {"control_type": _U_PANE, "name": "InputOverlayLayer", "rect": (0, 50, 1200, 400), "visible": True},
            # —— 反向哨兵·必须留下的真文字：中日韩消息 / 英文标签 / 按钮名 / 链接(读屏要的正是这些) ——
            {"control_type": _U_TEXT, "name": "欢迎登录", "rect": (10, 100, 200, 120), "visible": True},
            {"control_type": _U_BUTTON, "name": "Submit", "rect": (10, 140, 90, 170), "visible": True},
            {"control_type": _U_TEXT, "name": "关闭", "rect": (10, 180, 60, 200), "visible": True},
            {"control_type": _U_LINK, "name": "Help", "rect": (10, 220, 80, 240), "visible": True},
        ]
        lines = ce.extract_readable_text(raw)["text"].split("\n")
        for noise in ("ContentsView", "Chrome_WidgetWin_1", "BrowserRootView",
                      "scrollable content", "MessageListView", "InputOverlayLayer"):
            self.assertNotIn(noise, lines)            # 结构类名一个不留
        self.assertEqual(lines, ["欢迎登录", "Submit", "关闭", "Help"])  # 真文字一字不少、按阅读序

    def test_uia_edit_value_never_read_even_if_name_present(self):
        # 纵深防御：万一 UIA 输入框名没被枚举层置空（注入脏数据模拟），读屏也绝不把它读出来。
        leak = "用户偷打的密码123"
        raw = [
            {"control_type": _U_EDIT, "name": leak, "rect": (10, 10, 200, 34), "visible": True},
            {"control_type": _U_TEXT, "name": "用户名", "rect": (10, 50, 100, 70), "visible": True},
        ]
        r = ce.extract_readable_text(raw)
        self.assertEqual(r["text"], "用户名")
        self.assertNotIn(leak, json.dumps(r, ensure_ascii=False))

    def test_msaa_static_text_label_is_kept_not_over_excluded(self):
        # MSAA 角色 42(ROLE_SYSTEM_TEXT) 静态文字与输入框共用——读屏必须保留正经的静态标签，绝不因角色 42 一刀切丢掉。
        raw = [
            {"role": _R_TEXT, "name": "一段说明文字", "rect": (10, 10, 300, 30), "visible": True},
            {"role": _R_STATICTEXT, "name": "另一个标签", "rect": (10, 40, 300, 60), "visible": True},
        ]
        r = ce.extract_readable_text(raw)
        self.assertEqual(r["text"].split("\n"), ["一段说明文字", "另一个标签"])

    def test_dedup_same_spot_keep_repeats_elsewhere(self):
        # 同一处重叠节点的重复文字去重；异处真重复（如多行同名条目）保留。
        raw = [
            {"control_type": _U_TEXT, "name": "项", "rect": (10, 10, 50, 30), "visible": True},
            {"control_type": _U_TEXT, "name": "项", "rect": (11, 11, 51, 31), "visible": True},   # 几乎同一处→去掉
            {"control_type": _U_TEXT, "name": "项", "rect": (10, 200, 50, 220), "visible": True},  # 另一处→保留
        ]
        r = ce.extract_readable_text(raw)
        self.assertEqual(r["text"], "项\n项")
        self.assertEqual(r["lines"], 2)

    def test_invisible_zero_rect_and_empty_skipped(self):
        raw = [
            {"control_type": _U_TEXT, "name": "看不见", "rect": (10, 10, 100, 30), "visible": False},
            {"control_type": _U_TEXT, "name": "零尺寸", "rect": (10, 40, 10, 40), "visible": True},
            {"control_type": _U_TEXT, "name": "   ", "rect": (10, 70, 100, 90), "visible": True},
            {"control_type": _U_TEXT, "name": "留下", "rect": (10, 100, 100, 120), "visible": True},
        ]
        self.assertEqual(ce.extract_readable_text(raw)["text"], "留下")

    def test_truncates_at_max_chars(self):
        raw = [{"control_type": _U_TEXT, "name": "字" * 50, "rect": (10, i * 20, 400, i * 20 + 18), "visible": True}
               for i in range(20)]
        r = ce.extract_readable_text(raw, max_chars=120)
        self.assertTrue(r["truncated"])
        self.assertLessEqual(len(r["text"]), 120)

    def test_bad_data_never_throws(self):
        for bad in (None, [], [None], [{}], [{"name": "x"}], [{"rect": "坏", "name": "y", "visible": True}],
                    "notalist", 123):
            r = ce.extract_readable_text(bad)
            self.assertIsInstance(r, dict)
            self.assertIn("text", r)


# ============== ㉑ read_screen_text：先 UIA 读网页文字、没有再退 MSAA、都没有如实说（#290） ==============
class TestReadScreenTextFallback(unittest.TestCase):
    def test_uia_text_surfaces_and_msaa_not_touched(self):
        uia_raw = [{"control_type": _U_TEXT, "name": "网页里的一段话", "rect": (10, 10, 300, 30), "visible": True}]
        spy = []

        def spy_acc(h):
            spy.append(1)
            return []
        r = ce.read_screen_text(hwnd=999, _uia_enumerator=lambda h: uia_raw, _acc_enumerator=spy_acc)
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "accessibility")
        self.assertIn("网页里的一段话", r["text"])
        self.assertIn("UI Automation", r["note"])
        self.assertEqual(spy, [])                 # UIA 读到了就不再惊动 MSAA

    def test_uia_empty_falls_back_to_msaa(self):
        acc_raw = [{"role": _R_STATICTEXT, "name": "老式无障碍树里的字", "rect": (10, 10, 300, 30), "visible": True}]
        r = ce.read_screen_text(hwnd=999, _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: acc_raw)
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "accessibility")
        self.assertIn("老式无障碍树里的字", r["text"])

    def test_nothing_anywhere_is_honest_none(self):
        r = ce.read_screen_text(hwnd=999, _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: [])
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "none")
        self.assertEqual(r["text"], "")
        self.assertIn("observe_screen", r["note"])   # 给截图这条路，绝不假装读到了

    def test_uia_raising_degrades_to_msaa_then_none_never_throws(self):
        def boom(h):
            raise RuntimeError("UIA 炸了")
        r = ce.read_screen_text(hwnd=999, _uia_enumerator=boom, _acc_enumerator=lambda h: [])
        self.assertEqual(r["method"], "none")
        self.assertEqual(r["text"], "")


# ============== ㉒ read_screen_text I/O 总能返回、绝不抛（无 hwnd / 枚举炸了都优雅）（#290） ==============
class TestReadScreenTextIoIsTotal(unittest.TestCase):
    def test_no_hwnd_returns_not_ok(self):
        for h in (None, 0):
            r = ce.read_screen_text(h)
            self.assertFalse(r["ok"])
            self.assertEqual(r["text"], "")

    def test_both_enumerators_raise_still_graceful(self):
        def boom(h):
            raise RuntimeError("炸")
        r = ce.read_screen_text(hwnd=0xDEAD, _uia_enumerator=boom, _acc_enumerator=boom)
        self.assertIsInstance(r, dict)
        self.assertEqual(r["method"], "none")
        self.assertEqual(r["text"], "")


# ============== ㉓ shape_chat_transcript：屏上文字整成「对话记录」（谁说的+说了什么·从旧到新）（#294） ==============
_WIN = [0, 0, 1000, 800]   # 主窗口屏幕矩形 [x,y,w,h]：左 22%（中心<220）算会话列表、中点 620 分左右(对方/我)


class TestShapeChatTranscript(unittest.TestCase):
    def _chat_raw(self):
        # 合成微信式版面：最左是别的会话(要滤掉)；聊天区里对方靠左、自己靠右；底部输入框(隐私不读)。
        return [
            {"control_type": _U_TEXT, "name": "别的联系人", "rect": (60, 10, 260, 30), "visible": True},      # 会话列表 center160<220
            {"control_type": _U_TEXT, "name": "别处消息预览", "rect": (60, 30, 280, 48), "visible": True},    # 会话列表 center170<220
            {"control_type": _U_TEXT, "name": "在吗？", "rect": (320, 100, 500, 130), "visible": True},        # 对方 center410
            {"control_type": _U_TEXT, "name": "在的，怎么了", "rect": (760, 160, 940, 190), "visible": True},  # 我 center850
            {"control_type": _U_TEXT, "name": "周五的方案定了吗", "rect": (320, 220, 560, 250), "visible": True},  # 对方 center440
            {"control_type": _U_TEXT, "name": "定了，下午发你", "rect": (700, 280, 940, 310), "visible": True},  # 我 center820
            {"control_type": _U_EDIT, "name": "我正在打的草稿别外泄", "rect": (320, 720, 900, 750), "visible": True},  # 输入框·隐私不读
        ]

    def test_sides_and_order_with_win_bounds(self):
        r = ce.shape_chat_transcript(self._chat_raw(), win_bounds=_WIN)
        self.assertEqual(r["count"], 4)
        self.assertEqual(r["messages"], [
            {"side": "对方", "text": "在吗？"},
            {"side": "我", "text": "在的，怎么了"},
            {"side": "对方", "text": "周五的方案定了吗"},
            {"side": "我", "text": "定了，下午发你"},
        ])
        self.assertEqual(r["transcript"],
                         "对方：在吗？\n我：在的，怎么了\n对方：周五的方案定了吗\n我：定了，下午发你")
        self.assertFalse(r["truncated"])

    def test_left_contact_list_excluded(self):
        blob = json.dumps(ce.shape_chat_transcript(self._chat_raw(), win_bounds=_WIN), ensure_ascii=False)
        self.assertNotIn("别的联系人", blob)        # 会话列表里别的联系人/预览不进当前这段对话
        self.assertNotIn("别处消息预览", blob)

    def test_input_box_draft_never_read_privacy(self):
        leak = "我正在打的草稿别外泄"
        blob = json.dumps(ce.shape_chat_transcript(self._chat_raw(), win_bounds=_WIN), ensure_ascii=False)
        self.assertNotIn(leak, blob)                # 绝不读输入框里正在打的字

    def test_chronological_even_if_input_shuffled(self):
        r = ce.shape_chat_transcript(list(reversed(self._chat_raw())), win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]],
                         ["在吗？", "在的，怎么了", "周五的方案定了吗", "定了，下午发你"])

    def test_msaa_role_text_also_shaped(self):
        raw = [
            {"role": _R_TEXT, "name": "你好", "rect": (320, 100, 500, 130), "visible": True},        # 对方
            {"role": _R_STATICTEXT, "name": "你也好", "rect": (760, 160, 940, 190), "visible": True},  # 我
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual(r["messages"],
                         [{"side": "对方", "text": "你好"}, {"side": "我", "text": "你也好"}])

    def test_win_bounds_none_still_splits_sender(self):
        # 没给窗口矩形：从文字块自身横向范围推几何、**不滤左侧列表**(没列表可滤)，左右仍分得开。
        raw = [
            {"control_type": _U_TEXT, "name": "左边这句", "rect": (100, 50, 300, 80), "visible": True},   # center200
            {"control_type": _U_TEXT, "name": "右边这句", "rect": (700, 100, 900, 130), "visible": True},  # center800
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=None)
        self.assertEqual(r["count"], 2)
        self.assertEqual(r["messages"],
                         [{"side": "对方", "text": "左边这句"}, {"side": "我", "text": "右边这句"}])

    def test_truncate_keeps_newest(self):
        # 条数超 max_msgs：保留**最新**那批(聊天看最近上下文最要紧)，并标 truncated。
        raw = [{"control_type": _U_TEXT, "name": "第%d句" % i, "rect": (760, i * 30, 940, i * 30 + 20), "visible": True}
               for i in range(10)]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN, max_msgs=3)
        self.assertTrue(r["truncated"])
        self.assertEqual([m["text"] for m in r["messages"]], ["第7句", "第8句", "第9句"])

    def test_char_budget_keeps_newest(self):
        raw = [{"control_type": _U_TEXT, "name": "字" * 50, "rect": (760, i * 30, 940, i * 30 + 20), "visible": True}
               for i in range(10)]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN, max_chars=120)
        self.assertTrue(r["truncated"])
        self.assertLessEqual(sum(len(m["text"]) for m in r["messages"]), 120)

    def test_dedup_same_spot_keep_repeats_elsewhere(self):
        raw = [
            {"control_type": _U_TEXT, "name": "嗯", "rect": (760, 100, 800, 120), "visible": True},
            {"control_type": _U_TEXT, "name": "嗯", "rect": (761, 101, 801, 121), "visible": True},   # 几乎同处→去
            {"control_type": _U_TEXT, "name": "嗯", "rect": (760, 300, 800, 320), "visible": True},   # 另一处→留
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]], ["嗯", "嗯"])

    def test_kept_not_emptied_when_all_left(self):
        # 万一全部气泡都落在"左侧列表"线以左(版面假设站不住)：绝不把整段对话滤空、全留。
        raw = [
            {"control_type": _U_TEXT, "name": "甲", "rect": (10, 50, 60, 70), "visible": True},
            {"control_type": _U_TEXT, "name": "乙", "rect": (10, 100, 60, 120), "visible": True},
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)   # center35 都 <220
        self.assertEqual(r["count"], 2)

    def test_invisible_zero_rect_empty_skipped(self):
        raw = [
            {"control_type": _U_TEXT, "name": "看不见", "rect": (320, 50, 500, 70), "visible": False},
            {"control_type": _U_TEXT, "name": "零尺寸", "rect": (320, 80, 320, 80), "visible": True},
            {"control_type": _U_TEXT, "name": "  ", "rect": (320, 110, 500, 130), "visible": True},
            {"control_type": _U_TEXT, "name": "留下", "rect": (320, 140, 500, 160), "visible": True},
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]], ["留下"])

    def test_bad_data_never_throws(self):
        for bad in (None, [], [None], [{}], [{"name": "x"}], [{"rect": "坏", "name": "y", "visible": True}],
                    "notalist", 123, [123, "x", {"name": "正常", "rect": (320, 10, 500, 30), "visible": True}]):
            r = ce.shape_chat_transcript(bad, win_bounds=_WIN)
            self.assertIsInstance(r, dict)
            self.assertIn("transcript", r)
            self.assertIn("messages", r)

    def test_bad_win_bounds_falls_back_not_throw(self):
        raw = [
            {"control_type": _U_TEXT, "name": "左", "rect": (100, 50, 300, 80), "visible": True},
            {"control_type": _U_TEXT, "name": "右", "rect": (700, 100, 900, 130), "visible": True},
        ]
        for bad in ([], [1, 2], "xxx", [0, 0, 0, 0], [0, 0, -5, 9], 123):
            r = ce.shape_chat_transcript(raw, win_bounds=bad)
            self.assertEqual(r["count"], 2)         # 坏窗口矩形→退回从文字块推，仍出对话

    def test_msaa_input_box_draft_never_read_privacy(self):
        # 隐私·双层：MSAA 兜底路径同样绝不读输入框里正在打的字（角色42可聚焦非只读=输入框）；周围静态消息照常读。
        leak = "我在输入框打了一半的话别外泄"
        raw = [
            {"role": _R_STATICTEXT, "name": "在吗？", "rect": (320, 100, 500, 130), "visible": True, "state": 0},   # 对方·静态文字
            {"role": _R_TEXT, "name": leak, "rect": (320, 720, 900, 750), "visible": True,
             "state": _ST_FOCUSABLE},                                                                              # 输入框·绝不读
            {"role": _R_STATICTEXT, "name": "在的", "rect": (760, 160, 940, 190), "visible": True, "state": 0},     # 我·静态文字
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertNotIn(leak, json.dumps(r, ensure_ascii=False))    # 草稿绝不进对话记录
        self.assertEqual([m["text"] for m in r["messages"]], ["在吗？", "在的"])

    def test_msaa_static_text_not_mistaken_for_input_box(self):
        # 别误删：MSAA 里静态文字(角色41；或角色42只读 / 无状态位)是真消息、保留（复用同一处分类器、口径一致）。
        raw = [
            {"role": _R_STATICTEXT, "name": "左边这句", "rect": (320, 100, 500, 130), "visible": True, "state": 0},
            {"role": _R_TEXT, "name": "只读的也是消息", "rect": (760, 160, 940, 190), "visible": True,
             "state": _ST_FOCUSABLE | _ST_READONLY},                  # 可聚焦但只读 → 不是输入框 → 留
            {"role": _R_TEXT, "name": "没状态位的文字", "rect": (320, 220, 560, 250), "visible": True, "state": 0},  # 角色42无状态 → 文本 → 留
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]],
                         ["左边这句", "只读的也是消息", "没状态位的文字"])

    def test_msaa_protected_field_also_skipped(self):
        # 角色42可聚焦+受保护(密码 / 支付PIN这类)也算输入框、同样不读。
        secret = "支付密码6位别外泄"
        raw = [
            {"role": _R_STATICTEXT, "name": "对方消息", "rect": (320, 100, 500, 130), "visible": True, "state": 0},
            {"role": _R_TEXT, "name": secret, "rect": (320, 700, 900, 740), "visible": True,
             "state": _ST_FOCUSABLE | _ST_PROTECTED},
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertNotIn(secret, json.dumps(r, ensure_ascii=False))
        self.assertEqual([m["text"] for m in r["messages"]], ["对方消息"])

    def test_electron_control_class_names_filtered_real_samples(self):
        # 真机实读飞书亲见：Electron/Chromium 的结构容器类名(C++ 控件类名)漏进无障碍树、被误当"对方说的一句话"。
        # 一旦混进对话，模型就会顺着一句根本没人说过的"ContentsView"瞎接话(答非所问)。这些类名一律滤掉，真中文消息照常留。
        raw = [
            {"control_type": _U_TEXT, "name": "ContentsView", "rect": (300, 60, 520, 90), "visible": True},
            {"control_type": _U_TEXT, "name": "在吗？在的，方案我看了", "rect": (320, 100, 600, 130), "visible": True},   # 对方
            {"control_type": _U_TEXT, "name": "NonClientFrameView", "rect": (300, 150, 540, 180), "visible": True},
            {"control_type": _U_TEXT, "name": "ClientView", "rect": (300, 200, 520, 230), "visible": True},
            {"control_type": _U_TEXT, "name": "Chrome_WidgetWin_1", "rect": (300, 250, 560, 280), "visible": True},
            {"control_type": _U_TEXT, "name": "好的，我下午发你", "rect": (700, 300, 940, 330), "visible": True},        # 我
            {"control_type": _U_TEXT, "name": "MainWidget", "rect": (300, 360, 520, 390), "visible": True},
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]], ["在吗？在的，方案我看了", "好的，我下午发你"])
        blob = json.dumps(r, ensure_ascii=False)
        for noise in ("ContentsView", "NonClientFrameView", "ClientView", "Chrome_WidgetWin_1", "MainWidget"):
            self.assertNotIn(noise, blob)               # 一个结构容器名都不许漏进对话记录

    def test_window_title_app_name_not_a_message(self):
        # 真机实读企业邮 WeMail 亲见：窗口标题/应用名漏成元素名("对方：WeMail")——靠 win_title 认出滤掉；真消息照常留。
        raw = [
            {"control_type": _U_TEXT, "name": "WeMail", "rect": (300, 60, 420, 90), "visible": True},        # 应用名·不是话
            {"control_type": _U_TEXT, "name": "晚上一起吃饭吗", "rect": (320, 120, 560, 150), "visible": True},  # 对方·真消息
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN, win_title="WeMail")
        self.assertEqual([m["text"] for m in r["messages"]], ["晚上一起吃饭吗"])
        self.assertNotIn("WeMail", json.dumps(r, ensure_ascii=False))
        # 整窗只剩应用名一条(非聊天窗)：诚实降级成空，绝不把应用名当成一句对话编出来。
        only = [{"control_type": _U_TEXT, "name": "WeMail", "rect": (300, 60, 420, 90), "visible": True}]
        r2 = ce.shape_chat_transcript(only, win_bounds=_WIN, win_title="WeMail")
        self.assertEqual(r2["count"], 0)

    def test_real_messages_never_misfiltered_reverse_sentinel(self):
        # 反向哨兵·最关键的保守性证明：真消息(中文 / 纯大写词 OK / 首字母大写但非驼峰 Hello / 含空格标点 / 纯小写 haha)
        # 一律**不被误当控件名滤掉**，且一字不改、原序保留——宁可放过个别噪声，也绝不误删一句真话。
        keep = ["在吗", "OK", "Hello", "Thanks a lot!", "Preview", "haha", "我在的，你说"]
        raw = [{"control_type": _U_TEXT, "name": s, "rect": (300, 60 + i * 40, 520, 80 + i * 40), "visible": True}
               for i, s in enumerate(keep)]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN, win_title="某聊天窗")
        self.assertEqual([m["text"] for m in r["messages"]], keep)   # 全留·原序·一字不改

    def test_window_chrome_buttons_dropped_by_control_type(self):
        # 真机实读飞书亲见：标题栏"最小化/还原/关闭"(都是 button)、工具栏 HistoryButton、菜单项漏进对话被误当对方消息。
        # 按**语义类型**挡掉、与按钮上写什么字 / 什么语言无关——中文按钮"关闭"照样挡，真气泡(Text)照常留、一字不删。
        raw = [
            {"control_type": _U_TEXT, "name": "在吗？", "rect": (320, 100, 500, 130), "visible": True},          # 对方·真消息
            {"control_type": _U_BUTTON, "name": "HistoryButton", "rect": (700, 40, 760, 70), "visible": True},  # 工具栏按钮
            {"control_type": _U_BUTTON, "name": "最小化", "rect": (900, 8, 930, 30), "visible": True},           # 标题栏按钮·中文
            {"control_type": _U_BUTTON, "name": "还原", "rect": (940, 8, 970, 30), "visible": True},
            {"control_type": _U_BUTTON, "name": "关闭", "rect": (978, 8, 998, 30), "visible": True},
            {"control_type": _U_MENUITEM, "name": "文件", "rect": (300, 40, 360, 60), "visible": True},          # 菜单项
            {"control_type": _U_TEXT, "name": "在的，下午发你", "rect": (700, 160, 940, 190), "visible": True},   # 我·真消息
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]], ["在吗？", "在的，下午发你"])
        blob = json.dumps(r, ensure_ascii=False)
        for chrome in ("HistoryButton", "最小化", "还原", "关闭", "文件"):
            self.assertNotIn(chrome, blob)              # 镶边控件一个都不许漏进对话

    def test_msaa_chrome_roles_dropped_keep_messages(self):
        # MSAA 兜底路径同理：按钮(角色43)/菜单项(角色12)等镶边控件按语义类型挡掉，静态文字消息照常留（复用同一处分类器、口径一致）。
        raw = [
            {"role": _R_STATICTEXT, "name": "你好", "rect": (320, 100, 500, 130), "visible": True, "state": 0},     # 对方
            {"role": _R_PUSHBUTTON, "name": "关闭", "rect": (978, 8, 998, 30), "visible": True, "state": 0},          # 按钮·中文
            {"role": _R_MENUITEM, "name": "设置", "rect": (300, 40, 360, 60), "visible": True, "state": 0},           # 菜单项
            {"role": _R_STATICTEXT, "name": "你也好", "rect": (760, 160, 940, 190), "visible": True, "state": 0},     # 我
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=_WIN)
        self.assertEqual([m["text"] for m in r["messages"]], ["你好", "你也好"])
        blob = json.dumps(r, ensure_ascii=False)
        self.assertNotIn("关闭", blob)
        self.assertNotIn("设置", blob)

    def test_oversized_webview_container_panels_dropped(self):
        # 真机实读飞书亲见：Electron 网页容器壳节点(messenger / messenger-chat / MultiWebView - messenger，含空格、躲过类名 pattern)
        # 横贯整列、纵贯大半屏(672×1478 / 1601×1478)，被误当成对方的一句话。这些是 other 类型 + 面板大小——按几何挡掉；
        # 另有 Chromium 的"scrollable content"(小块但已知噪声名)精确滤掉。真气泡(Text)虽长也只占一侧、绝不误删。
        win = [-11, -11, 2582, 1550]
        raw = [
            {"control_type": _U_PANE, "name": "messenger", "rect": (270, 42, 942, 1520), "visible": True},
            {"control_type": _U_PANE, "name": "MultiWebView - messenger", "rect": (270, 42, 942, 1520), "visible": True},
            {"control_type": _U_PANE, "name": "messenger-chat", "rect": (951, 42, 2552, 1520), "visible": True},
            {"control_type": _U_PANE, "name": "scrollable content", "rect": (270, 297, 942, 389), "visible": True},
            {"control_type": _U_TEXT, "name": "在吗？这条虽长但只占一侧，别误删", "rect": (1062, 100, 2280, 430), "visible": True},  # 真消息·1218×330
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=win)
        self.assertEqual([m["text"] for m in r["messages"]], ["在吗？这条虽长但只占一侧，别误删"])
        blob = json.dumps(r, ensure_ascii=False)
        for noise in ("messenger", "MultiWebView", "messenger-chat", "scrollable content"):
            self.assertNotIn(noise, blob)               # 壳节点 / 容器名一个都不许漏进对话

    def test_small_other_kept_and_huge_real_message_never_size_filtered(self):
        # 保守性双证：① other 类型只在"面板大小"时才按几何滤——小块 other 照常留(可能是某些 app 的自绘气泡)；
        # ② 真消息(label)即便巨大也绝不按尺寸滤(类型就豁免)——"宁可放过个别噪声，也绝不误删真对话"。
        win = [0, 0, 1000, 800]
        raw = [
            {"control_type": _U_PANE, "name": "一句被算成 other 的短消息", "rect": (300, 100, 520, 130), "visible": True},  # other 但小 → 留
            {"control_type": _U_TEXT, "name": "这是一条很长的真消息，" * 8, "rect": (300, 200, 980, 760), "visible": True},  # label 巨大 → 仍留
        ]
        r = ce.shape_chat_transcript(raw, win_bounds=win)
        self.assertEqual(len(r["messages"]), 2)         # 两条都在：小 other 留、巨大真消息也留


# ============== ㉔ read_chat：先 UIA 读聊天、没有再退 MSAA、都没有如实说；隐私话术钉死（#294） ==============
class TestReadChat(unittest.TestCase):
    def _chat(self):
        return [
            {"control_type": _U_TEXT, "name": "在吗", "rect": (320, 100, 500, 130), "visible": True},
            {"control_type": _U_TEXT, "name": "在的", "rect": (760, 160, 940, 190), "visible": True},
        ]

    def test_uia_surfaces_and_msaa_not_touched(self):
        spy = []

        def spy_acc(h):
            spy.append(1)
            return []
        r = ce.read_chat(hwnd=999, win_bounds=_WIN,
                         _uia_enumerator=lambda h: self._chat(), _acc_enumerator=spy_acc)
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "accessibility")
        self.assertEqual(r["count"], 2)
        self.assertIn("对方：在吗", r["transcript"])
        self.assertIn("我：在的", r["transcript"])
        self.assertEqual(spy, [])                   # UIA 读到了就不再惊动 MSAA

    def test_uia_empty_falls_back_to_msaa(self):
        acc_raw = [
            {"role": _R_TEXT, "name": "你好", "rect": (320, 100, 500, 130), "visible": True},
            {"role": _R_STATICTEXT, "name": "你好呀", "rect": (760, 160, 940, 190), "visible": True},
        ]
        r = ce.read_chat(hwnd=999, win_bounds=_WIN,
                         _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: acc_raw)
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "accessibility")
        self.assertEqual(r["count"], 2)

    def test_nothing_anywhere_is_honest_none(self):
        r = ce.read_chat(hwnd=999, win_bounds=_WIN,
                         _uia_enumerator=lambda h: [], _acc_enumerator=lambda h: [])
        self.assertTrue(r["ok"])
        self.assertEqual(r["method"], "none")
        self.assertEqual(r["transcript"], "")
        self.assertIn("observe_screen", r["note"])  # 给截图这条路，绝不假装读到了

    def test_uia_raising_degrades_then_none_never_throws(self):
        def boom(h):
            raise RuntimeError("UIA 炸了")
        r = ce.read_chat(hwnd=999, win_bounds=_WIN, _uia_enumerator=boom, _acc_enumerator=lambda h: [])
        self.assertEqual(r["method"], "none")
        self.assertEqual(r["transcript"], "")

    def test_note_states_honest_boundaries(self):
        r = ce.read_chat(hwnd=999, win_bounds=_WIN, _uia_enumerator=lambda h: self._chat())
        self.assertIn("猜", r["note"])              # 谁说的按位置猜·可能猜错
        self.assertIn("输入框", r["note"])          # 绝不读输入框里正在打的字


# ============== ㉕ read_chat I/O 总能返回、绝不抛（无 hwnd / 枚举炸了都优雅）（#294） ==============
class TestReadChatIoIsTotal(unittest.TestCase):
    def test_no_hwnd_returns_not_ok(self):
        for h in (None, 0):
            r = ce.read_chat(h)
            self.assertFalse(r["ok"])
            self.assertEqual(r["transcript"], "")

    def test_both_enumerators_raise_still_graceful(self):
        def boom(h):
            raise RuntimeError("炸")
        r = ce.read_chat(hwnd=0xDEAD, win_bounds=_WIN, _uia_enumerator=boom, _acc_enumerator=boom)
        self.assertIsInstance(r, dict)
        self.assertEqual(r["method"], "none")
        self.assertEqual(r["transcript"], "")


if __name__ == "__main__":
    unittest.main()
