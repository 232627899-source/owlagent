# -*- coding: utf-8 -*-
"""celementenum —— 操作电脑·认控件的「平台 I/O 枚举」族（2026-08-27 从 celement.py 等价拆出）：
Win32 子窗口枚举（_enum_child_controls·原生控件·先认这个）、系统无障碍 MSAA/IAccessible 枚举
（_enum_accessible_elements·自绘界面·vtable 下标直呼 COM·零新依赖）、UIA 枚举（_enum_uia_elements·稳态重试）、
三源汇总入口（list_elements·先原生后无障碍·认不到如实说）、读屏文字（read_screen_text·隐私脱敏·绝不回显输入内容）、
单点探测（label_at_point/password_field_at·accHitTest·只回标签/是不是密码框）、聊天记录整理
（shape_chat_transcript/read_chat·按气泡位置猜谁说的+从旧到新）。仍**只看不动**；失败一律优雅降级、绝不抛绝不假装。
分类/整形纯逻辑从 celement 静态引入（全是无状态纯函数与常量·快照安全）；celement.py 底部原样再导出全部公开名
（tools.py 与测试的 celement.XXX 直引零改动）。★加载序：本模块只能经 celement 触达——celement 底部 import 本模块时
其纯逻辑已定义完毕，from .celement import 这些名即安全；单独先 import 本模块会因 celement 半初始化而失败（勿直引）。
"""
from __future__ import annotations

import ctypes
import sys
import time
from ctypes import POINTER, byref, c_int, c_long, c_void_p, wintypes

from . import cscreen  # 复用 DPI 感知 / 取文件名，保持"看与动同一把尺子"，不另起炉灶
from . import celement as _C  # 枚举缝运行期访问（测试 monkeypatch celement._enum_* 要穿透到本族的调用点）
from .celement import (  # 纯逻辑族（无状态纯函数/常量·静态快照安全）
    _STATE_INVISIBLE, _STATE_OFFSCREEN,
    classify_accessible, classify_uia, is_password_state,
    shape_accessible, shape_elements, extract_readable_text,
    _looks_like_ui_control_name,
)


# ───────────────────────────── macOS / Linux：转到各自后端（desktop_mac_ax / desktop_linux_atspi） ─────────────────────────────
# 最近一次枚举为什么取不到（空串＝取到了，或本来就没有控件）。缺权限和「这个窗口没有控件」必须分开说。
_ENUM_PROBLEM = [""]


def _native_elements(hwnd, max_nodes: int):
    """非 Windows 的控件枚举，返回与 UI Automation 同形的原始项。"""
    nat = cscreen._native()
    if not hwnd or nat is None:
        return []
    items, _ENUM_PROBLEM[0] = nat.elements(hwnd, max_nodes)
    return items


def _api_label() -> str:
    """说明文字里对系统接口的叫法：按当前系统说，不拿别的系统的名词。"""
    from . import desktop_port
    return {"mac": "系统辅助功能接口", "linux": "系统无障碍接口(AT-SPI)"}.get(desktop_port.platform_key(), "系统无障碍接口(UI Automation)")


def _shot_hint() -> str:
    """认不出控件时的下一步。缺权限时先把怎么开说清楚。"""
    why = _ENUM_PROBLEM[0]
    return (why + "在这之前，") if why else ""


# ───────────────────────────── 平台 I/O：真枚举子控件（视窗系统，零新依赖） ─────────────────────────────
_CHILD_API_READY = False


def _ensure_child_winapi(user32):
    """给枚举子控件要用的 user32 函数设好 argtypes/restype（64 位下不设会截断句柄出错）。幂等。"""
    global _CHILD_API_READY
    if _CHILD_API_READY:
        return
    import ctypes
    from ctypes import wintypes
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.restype = ctypes.c_int
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user32.GetWindowRect.restype = wintypes.BOOL
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsWindowVisible.restype = wintypes.BOOL
    user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.GetWindowLongW.restype = ctypes.c_long
    _CHILD_API_READY = True


def _enum_child_controls(hwnd):
    """枚举一个窗口内全部子控件的原始信息（hwnd/class/text/rect(屏幕坐标)/visible/style）。只做 I/O、不过滤、不脱敏；
    非视窗 / 无 hwnd / 失败→[]。GetWindowRect 给的是**屏幕坐标**，和截屏像素同一把尺子（已开 DPI 感知）。"""
    if not hwnd or not sys.platform.startswith("win"):
        return []
    try:
        import ctypes
        from ctypes import wintypes
        cscreen._ensure_dpi_aware()
        user32 = ctypes.windll.user32
        _ensure_child_winapi(user32)
        results = []

        def _cb(child, lparam):
            try:
                cbuf = ctypes.create_unicode_buffer(256)
                user32.GetClassNameW(child, cbuf, 256)
                cls = cbuf.value
                length = user32.GetWindowTextLengthW(child)
                text = ""
                if length > 0:
                    tbuf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(child, tbuf, length + 1)
                    text = tbuf.value
                rect = wintypes.RECT()
                user32.GetWindowRect(child, ctypes.byref(rect))
                style = int(user32.GetWindowLongW(child, -16)) & 0xFFFFFFFF  # GWL_STYLE = -16
                results.append({
                    "hwnd": int(child) if child else 0,
                    "class": cls, "text": text,
                    "rect": (rect.left, rect.top, rect.right, rect.bottom),
                    "visible": bool(user32.IsWindowVisible(child)),
                    "style": style,
                })
            except Exception:  # noqa: BLE001 单个控件取信息失败不连累整窗枚举
                pass
            return True

        EnumChildProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumChildWindows(hwnd, EnumChildProc(_cb), 0)
        return results
    except Exception:  # noqa: BLE001
        return []


# ─────────────────────── 平台 I/O：经系统无障碍接口(MSAA/IAccessible)枚举自绘界面元素（零新依赖） ───────────────────────
# 纯 ctypes 调 oleacc.dll —— 用 vtable 下标直呼 COM 方法（IAccessible 是冻结的稳定接口，下标固定），不引入 comtypes/pywin32。
# IAccessible vtable 下标（IUnknown 0-2、IDispatch 3-6 之后）：
#   8 get_accChildCount / 10 get_accName / 13 get_accRole / 14 get_accState / 22 accLocation
_GUID_IACCESSIBLE = (0x618736E0, 0x3C3D, 0x11CF, (0x81, 0x0C, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71))


def _enum_accessible_elements(hwnd, max_nodes: int = 6000, max_depth: int = 60):
    """经系统无障碍接口(MSAA/IAccessible, oleacc)枚举一个窗口（含其自绘内容）里元素的原始信息
    （role/state/name/rect(屏幕坐标)/visible）。只做 I/O、不分类不脱敏；非视窗 / 无 hwnd / 失败 / 取不到一律 []，绝不抛。
    **有界**：节点总数 max_nodes、递归深度 max_depth 双封顶，绝不在超大网页 DOM 上跑飞。**绝不读取输入框的值**（隐私）。"""
    if not hwnd or not sys.platform.startswith("win"):
        return []
    import ctypes
    from ctypes import wintypes
    try:
        cscreen._ensure_dpi_aware()
        ole32 = ctypes.windll.ole32
        oleacc = ctypes.windll.oleacc
        oleaut32 = ctypes.windll.oleaut32
    except Exception:  # noqa: BLE001
        return []

    class GUID(ctypes.Structure):
        _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

    class VARIANT(ctypes.Structure):
        # 够放 VT_I4 / VT_DISPATCH；尾部补到真实 24 字节（x64）防 COM 方写 DECIMAL 越界。
        _fields_ = [("vt", wintypes.USHORT), ("r1", wintypes.USHORT),
                    ("r2", wintypes.USHORT), ("r3", wintypes.USHORT),
                    ("val", ctypes.c_longlong), ("val_hi", ctypes.c_longlong)]

    VT_I4, VT_DISPATCH = 3, 9
    OBJID_CLIENT = 0xFFFFFFFC
    S_OK = 0
    iid_acc = GUID(_GUID_IACCESSIBLE[0], _GUID_IACCESSIBLE[1], _GUID_IACCESSIBLE[2],
                   (ctypes.c_ubyte * 8)(*_GUID_IACCESSIBLE[3]))
    try:
        oleacc.AccessibleObjectFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD,
                                                      ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
        oleacc.AccessibleObjectFromWindow.restype = ctypes.c_long
        oleacc.AccessibleChildren.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_long,
                                              ctypes.POINTER(VARIANT), ctypes.POINTER(ctypes.c_long)]
        oleacc.AccessibleChildren.restype = ctypes.c_long
        oleaut32.SysFreeString.argtypes = [ctypes.c_void_p]
    except Exception:  # noqa: BLE001
        return []

    def _vt(ptr, index, restype, *argtypes):
        """取 COM 对象 vtable 第 index 个方法为可调用（首参隐含 this）。"""
        vtbl = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))[0]
        fp = ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))[index]
        return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(fp)

    def _release(p):
        try:
            _vt(p, 2, ctypes.c_long)(p)        # IUnknown::Release
        except Exception:  # noqa: BLE001
            pass

    def _self():
        v = VARIANT(); v.vt = VT_I4; v.val = 0  # CHILDID_SELF
        return v

    def _child_var(cid):
        v = VARIANT(); v.vt = VT_I4; v.val = cid
        return v

    def _role(pacc, cv):
        try:
            out = VARIANT()
            if _vt(pacc, 13, ctypes.c_long, VARIANT, ctypes.POINTER(VARIANT))(pacc, cv, ctypes.byref(out)) == S_OK \
                    and out.vt == VT_I4:
                return int(out.val & 0xFFFFFFFF)
        except Exception:  # noqa: BLE001
            pass
        return 0

    def _state(pacc, cv):
        try:
            out = VARIANT()
            if _vt(pacc, 14, ctypes.c_long, VARIANT, ctypes.POINTER(VARIANT))(pacc, cv, ctypes.byref(out)) == S_OK \
                    and out.vt == VT_I4:
                return int(out.val & 0xFFFFFFFF)
        except Exception:  # noqa: BLE001
            pass
        return 0

    def _name(pacc, cv):
        try:
            b = ctypes.c_void_p(0)
            if _vt(pacc, 10, ctypes.c_long, VARIANT, ctypes.POINTER(ctypes.c_void_p))(pacc, cv, ctypes.byref(b)) == S_OK and b.value:
                try:
                    return ctypes.cast(b, ctypes.c_wchar_p).value or ""
                finally:
                    oleaut32.SysFreeString(b)
        except Exception:  # noqa: BLE001
            pass
        return ""

    def _location(pacc, cv):
        try:
            x, y, w, h = (ctypes.c_long(0) for _ in range(4))
            if _vt(pacc, 22, ctypes.c_long, ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.c_long),
                   ctypes.POINTER(ctypes.c_long), ctypes.POINTER(ctypes.c_long), VARIANT)(
                    pacc, ctypes.byref(x), ctypes.byref(y), ctypes.byref(w), ctypes.byref(h), cv) == S_OK:
                return (x.value, y.value, x.value + w.value, y.value + h.value)
        except Exception:  # noqa: BLE001
            pass
        return (0, 0, 0, 0)

    def _children(pacc):
        """取直接子节点的 VARIANT 列表（每层最多 1000 个，防超大单层撑爆）。VT_DISPATCH 项的引用由调用方负责 Release。"""
        try:
            cnt = ctypes.c_long(0)
            if _vt(pacc, 8, ctypes.c_long, ctypes.POINTER(ctypes.c_long))(pacc, ctypes.byref(cnt)) != S_OK:
                return []
            n = min(int(cnt.value), 1000)
            if n <= 0:
                return []
            arr = (VARIANT * n)()
            got = ctypes.c_long(0)
            if oleacc.AccessibleChildren(pacc, 0, n, arr, ctypes.byref(got)) != S_OK:
                return []
            return list(arr[:max(0, got.value)])
        except Exception:  # noqa: BLE001
            return []

    def _qi_accessible(pdisp):
        try:
            out = ctypes.c_void_p(0)
            if _vt(pdisp, 0, ctypes.c_long, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))(
                    pdisp, ctypes.byref(iid_acc), ctypes.byref(out)) == S_OK and out.value:
                return out
        except Exception:  # noqa: BLE001
            pass
        return None

    results = []
    emitted = set()
    seen = [0]
    _HIDDEN = _STATE_INVISIBLE | _STATE_OFFSCREEN

    def _emit(pacc, cv):
        st = _state(pacc, cv)
        if st & _HIDDEN:
            return
        l, t, r, b = _location(pacc, cv)
        if (r - l) <= 0 or (b - t) <= 0:
            return
        role = _role(pacc, cv)
        name = _name(pacc, cv)
        key = (role, name, ((l + r) // 2) // 4, ((t + b) // 2) // 4)
        if key in emitted:            # 多根遍历会撞见同一元素（chrome 树与内容树重叠），去重，绝不重复列
            return
        emitted.add(key)
        results.append({"role": role, "state": st,
                        "name": name, "rect": (l, t, r, b), "visible": True})

    def _walk(pacc, depth):
        if depth > max_depth or seen[0] >= max_nodes:
            return
        seen[0] += 1
        _emit(pacc, _self())
        if depth >= max_depth or seen[0] >= max_nodes:
            return
        for ch in _children(pacc):
            if seen[0] >= max_nodes:
                break
            if ch.vt == VT_DISPATCH and ch.val:
                pdisp = ctypes.c_void_p(ch.val & 0xFFFFFFFFFFFFFFFF)
                pacc2 = _qi_accessible(pdisp)
                _release(pdisp)                 # VARIANT 持的 IDispatch 引用，QI 后即可释放
                if pacc2:
                    try:
                        _walk(pacc2, depth + 1)
                    finally:
                        _release(pacc2)
            elif ch.vt == VT_I4 and (ch.val & 0xFFFFFFFF):   # 简单子元素（叶子）：父对象 + childid 取信息，不再下钻
                seen[0] += 1
                _emit(pacc, _child_var(int(ch.val & 0xFFFFFFFF)))

    # 收集要遍历的根：顶层窗口 + 其"内容承载"子窗口。Chromium/Electron 把**网页/页面内容**的无障碍树
    # 挂在 render-widget 等子 HWND 下，只认顶层窗口只会拿到浏览器外壳（标签页/前进后退）的按钮、认不到
    # 网页里的按钮——多走这些子根才认得到"网页里的按钮"（用户的目标）。重复元素由 _emit 去重。
    _INTEREST = ("renderwidget", "corewindow", "widgetwin", "intermediate", "chrome_", "mozilla")
    roots = [hwnd]
    try:
        for c in _C._enum_child_controls(hwnd):
            if len(roots) >= 60:                # 根数封顶，绝不在子窗口超多的窗上跑飞
                break
            cls = (c.get("class") or "").lower()
            ch = c.get("hwnd")
            if ch and ch not in roots and any(k in cls for k in _INTEREST):
                roots.append(ch)
    except Exception:  # noqa: BLE001 收集子根失败不致命，至少还有顶层根可走
        pass

    co_hr = None
    try:
        try:
            co_hr = ole32.CoInitializeEx(None, 0x2)   # COINIT_APARTMENTTHREADED
        except Exception:  # noqa: BLE001
            co_hr = None
        for root in roots:
            if seen[0] >= max_nodes:            # 节点总数封顶，跨根累计
                break
            proot = ctypes.c_void_p(0)
            try:
                hr = oleacc.AccessibleObjectFromWindow(root, OBJID_CLIENT, ctypes.byref(iid_acc), ctypes.byref(proot))
            except Exception:  # noqa: BLE001
                hr = -1
            if hr == S_OK and proot.value:
                try:
                    _walk(proot, 0)
                finally:
                    _release(proot)
        return results
    except Exception:  # noqa: BLE001
        return results
    finally:
        try:
            if co_hr in (0, 1):                 # 我们初始化的才由我们收尾（S_OK / S_FALSE）
                ole32.CoUninitialize()
        except Exception:  # noqa: BLE001
            pass


# ─────────────── 平台 I/O：经 UI Automation 枚举自绘界面元素（零新依赖·纯 ctypes 调 UIAutomationCore） ───────────────
# UIA 是 Windows 现代无障碍接口，能认到**浏览器网页内部 / Electron / UWP / WPF** 里的控件（MSAA 认不到网页内容）。
# 同样用 vtable 下标直呼 COM 方法（UIA 接口冻结、下标固定），不引入 comtypes/pywin32。关键下标（IUnknown 0-2 之后）：
#   IUIAutomation：6 ElementFromHandle / 8 GetFocusedElement / 18 get_ControlViewCondition / 21 CreateTrueCondition
#   IUIAutomationElement：6 FindAll / 10 GetCurrentPropertyValue；IUIAutomationElementArray：3 get_Length / 4 GetElement
# 属性号：Name 30005 / ControlType 30003 / BoundingRectangle 30001(VT_ARRAY|VT_R8,4 个 double=左,上,宽,高) /
#   IsOffscreen 30022 / IsPassword 30019。这套下标 / GUID / 属性号已在真机 Edge 上用纯 ctypes 验过命中网页按钮。
_CLSID_CUIAUTOMATION = (0xFF48DBA4, 0x60EF, 0x4201, (0xAA, 0x87, 0x54, 0x10, 0x3E, 0xEF, 0x59, 0x4E))
_IID_IUIAUTOMATION = (0x30CBE57D, 0xD9D0, 0x452A, (0xAB, 0x13, 0x7A, 0xC5, 0xAC, 0x48, 0x25, 0xEE))
_UIA_CT_EDIT, _UIA_CT_DOCUMENT = 50004, 50030
_UIA_NAME, _UIA_KIND, _UIA_RECT, _UIA_OFFSCREEN, _UIA_PASSWORD = 30005, 30003, 30001, 30022, 30019


class _Uia:
    """一次 UI Automation 查询的底子：建好接口、直呼方法、读属性。只读不动。
    建不起来（非视窗 / 接口缺失）时 uia 是空指针；用完必须 close()，和新建在同一个线程里。"""

    def __init__(self):
        self.uia, self._co_hr, self._ole32 = c_void_p(0), None, None
        try:
            cscreen._ensure_dpi_aware()
            ole32, self._oleaut32 = ctypes.windll.ole32, ctypes.windll.oleaut32
        except Exception:  # noqa: BLE001
            return

        class GUID(ctypes.Structure):
            _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                        ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

        class VARIANT(ctypes.Structure):
            _fields_ = [("vt", wintypes.USHORT), ("r1", wintypes.USHORT), ("r2", wintypes.USHORT),
                        ("r3", wintypes.USHORT), ("val", ctypes.c_longlong), ("val_hi", ctypes.c_longlong)]

        class SAFEARRAYBOUND(ctypes.Structure):
            _fields_ = [("cElements", ctypes.c_ulong), ("lLbound", ctypes.c_long)]

        class SAFEARRAY(ctypes.Structure):
            _fields_ = [("cDims", ctypes.c_ushort), ("fFeatures", ctypes.c_ushort),
                        ("cbElements", ctypes.c_ulong), ("cLocks", ctypes.c_ulong),
                        ("pvData", c_void_p), ("rgsabound", SAFEARRAYBOUND * 1)]

        def guid(t):
            return GUID(t[0], t[1], t[2], (ctypes.c_ubyte * 8)(*t[3]))

        self._VARIANT, self._SAFEARRAY = VARIANT, SAFEARRAY
        clsid, iid = guid(_CLSID_CUIAUTOMATION), guid(_IID_IUIAUTOMATION)
        try:
            ole32.CoCreateInstance.argtypes = [POINTER(GUID), c_void_p, wintypes.DWORD, POINTER(GUID), POINTER(c_void_p)]
            ole32.CoCreateInstance.restype = c_long
            self._ole32 = ole32
            self._co_hr = ole32.CoInitializeEx(None, 0x2)   # COINIT_APARTMENTTHREADED
        except Exception:  # noqa: BLE001 初始化不成也照样试着建，建不起来再说
            pass
        try:
            if ole32.CoCreateInstance(byref(clsid), None, 1, byref(iid), byref(self.uia)) != 0:
                self.uia = c_void_p(0)
        except Exception:  # noqa: BLE001
            self.uia = c_void_p(0)

    def close(self):
        try:
            if self.uia.value:
                self.release(self.uia)
                self.uia = c_void_p(0)
        except Exception:  # noqa: BLE001
            pass
        try:
            if self._co_hr in (0, 1):                 # 我们初始化的才由我们收尾
                self._ole32.CoUninitialize()
        except Exception:  # noqa: BLE001
            pass

    @staticmethod
    def vt(ptr, index, restype, *argtypes):
        vtbl = ctypes.cast(ptr, POINTER(c_void_p))[0]
        fp = ctypes.cast(vtbl, POINTER(c_void_p))[index]
        return ctypes.WINFUNCTYPE(restype, c_void_p, *argtypes)(fp)

    def release(self, p):
        try:
            self.vt(p, 2, c_long)(p)
        except Exception:  # noqa: BLE001
            pass

    def _read(self, el, pid, vt, convert):
        """读一个属性：类型对得上才交给 convert，否则 None。"""
        out = self._VARIANT()
        try:
            if self.vt(el, 10, c_long, c_int, POINTER(self._VARIANT))(el, pid, byref(out)) != 0:
                out.vt = 0
        except Exception:  # noqa: BLE001
            out.vt = 0
        try:
            return convert(out.val) if out.vt == vt else None
        finally:
            self._oleaut32.VariantClear(byref(out))

    def name(self, el) -> str:
        return self._read(el, _UIA_NAME, 8, lambda v: v and ctypes.cast(c_void_p(v), ctypes.c_wchar_p).value) or ""

    def kind(self, el) -> int:
        return self._read(el, _UIA_KIND, 3, lambda v: int(v & 0xFFFFFFFF)) or 0

    def flag(self, el, pid):
        """真假属性；读不到 → None（和「不是」分开）。"""
        return self._read(el, pid, 11, lambda v: bool(v & 0xFFFF))   # VARIANT_BOOL：0xFFFF=True、0=False

    def has_child(self, el) -> bool:
        """它底下有没有控件；问不到按没有算。"""
        cond, child = c_void_p(0), c_void_p(0)
        try:
            return self.vt(self.uia, 18, c_long, POINTER(c_void_p))(self.uia, byref(cond)) == 0 and bool(cond.value) \
                and self.vt(el, 5, c_long, c_int, c_void_p, POINTER(c_void_p))(el, 2, cond, byref(child)) == 0 and bool(child.value)
        except Exception:  # noqa: BLE001
            return False
        finally:
            for p in (child, cond):
                if p.value:
                    self.release(p)

    def rect(self, el):
        def convert(v):
            psa = ctypes.cast(c_void_p(v), POINTER(self._SAFEARRAY))[0] if v else None
            if psa is None or not psa.pvData:
                return None
            d = ctypes.cast(psa.pvData, POINTER(ctypes.c_double * 4))[0]
            left, top, w, h = int(d[0]), int(d[1]), int(d[2]), int(d[3])
            return (left, top, left + w, top + h)
        return self._read(el, _UIA_RECT, 0x2000 | 5, convert)       # VT_ARRAY | VT_R8


def _enum_uia_elements(hwnd, max_nodes: int = 4000, settle_tries: int = 6, settle_wait: float = 0.45):
    """经 UI Automation 枚举一个窗口（含其自绘内容：网页 / Electron / UWP）里元素的原始信息
    （control_type/name/rect(屏幕坐标)/password/visible）。只做 I/O、不分类不脱敏；非视窗 / 无 hwnd / 失败 / 取不到一律 []，绝不抛。
    **有界**：元素总数 max_nodes 封顶（绝不在超大网页 DOM 上跑飞）。**绝不读取输入框的值**（隐私）——只读 IsPassword 标位、输入框名也置空。
    自绘界面的无障碍树是**异步**构建的（首次被无障碍客户端触碰后才建、要一会儿）：用"元素数稳定即止"的有界轮询等它建好
    （最多 settle_tries 次 × settle_wait 秒），冷启动等得到、已就绪则一两拍即返回。"""
    if not sys.platform.startswith("win"):
        return _native_elements(hwnd, max_nodes)
    if not hwnd:
        return []
    TREESCOPE_DESCENDANTS = 4
    client = _Uia()
    uia, _vt, _release = client.uia, client.vt, client.release
    cond = c_void_p(0)
    try:
        if not uia.value:
            return []
        # 取 ControlView 条件（滤掉纯结构节点、只留"控件"），取不到再退 TrueCondition 兜底
        if _vt(uia, 18, c_long, POINTER(c_void_p))(uia, byref(cond)) != 0 or not cond.value:
            cond = c_void_p(0)
            if _vt(uia, 21, c_long, POINTER(c_void_p))(uia, byref(cond)) != 0 or not cond.value:
                return []

        results = []
        prev = -1
        for attempt in range(max(1, settle_tries)):
            root = c_void_p(0)
            try:
                _vt(uia, 6, c_long, c_void_p, POINTER(c_void_p))(uia, c_void_p(int(hwnd)), byref(root))  # ElementFromHandle
            except Exception:  # noqa: BLE001
                root = c_void_p(0)
            if not root.value:
                time.sleep(settle_wait)
                continue
            arr = c_void_p(0)
            try:
                _vt(root, 6, c_long, c_int, c_void_p, POINTER(c_void_p))(root, TREESCOPE_DESCENDANTS, cond, byref(arr))  # FindAll
            except Exception:  # noqa: BLE001
                arr = c_void_p(0)
            n = 0
            if arr.value:
                cnt = c_int(0)
                try:
                    _vt(arr, 3, c_long, POINTER(c_int))(arr, byref(cnt))
                    n = int(cnt.value)
                except Exception:  # noqa: BLE001
                    n = 0
            stable = (n > 0 and n == prev)              # 元素数两拍不变＝异步树已建好
            last = (attempt == settle_tries - 1)
            if arr.value and n > 0 and (stable or last):
                take = min(n, max_nodes)                 # 有界：超大页只取前 max_nodes 个
                for i in range(take):
                    e = c_void_p(0)
                    try:
                        _vt(arr, 4, c_long, c_int, POINTER(c_void_p))(arr, i, byref(e))  # GetElement
                    except Exception:  # noqa: BLE001
                        e = c_void_p(0)
                    if not e.value:
                        continue
                    try:
                        if client.flag(e, _UIA_OFFSCREEN):
                            continue
                        rect = client.rect(e)
                        if not rect or (rect[2] - rect[0]) <= 0 or (rect[3] - rect[1]) <= 0:
                            continue
                        ctrl = client.kind(e)
                        pwd = bool(client.flag(e, _UIA_PASSWORD))
                        name = "" if ctrl == _UIA_CT_EDIT else client.name(e)   # 输入框名不读、值更绝不碰（隐私）
                        results.append({"control_type": ctrl, "name": name,
                                        "rect": rect, "password": pwd, "visible": True})
                    finally:
                        _release(e)
                _release(arr)
                _release(root)
                return results
            if arr.value:
                _release(arr)
            _release(root)
            prev = n
            time.sleep(settle_wait)
        return results
    except Exception:  # noqa: BLE001
        return []
    finally:
        try:
            if cond.value:
                _release(cond)
        except Exception:  # noqa: BLE001
            pass
        client.close()


def list_elements(hwnd=None, max_items: int = 500, _enumerator=None,
                  _uia_enumerator=None, _acc_enumerator=None) -> dict:
    """识别指定窗口里的可操作元素（需求§三·二）。hwnd 从 cscreen.list_windows() 的某条取。
    返回 {ok, elements, count, truncated, note, method}。**只看不动**。
    三条认法（"改一处先摸全链"·先快后全，先 Win32 原生控件，认不到可操作的再走系统无障碍接口认自绘界面）：
      · method="native"——Win32 子窗口枚举认到了可操作原生控件（传统桌面程序 / 系统对话框）；
      · method="accessibility"——原生没有可操作控件、转系统无障碍接口认出了自绘界面里的按钮输入框：
        先走 **UI Automation**（认得**浏览器网页内部 / Electron / UWP / WPF**），UIA 没拿到再退 MSAA/IAccessible 兜底；
      · method="none"——都没认到，如实说、并提示可用 observe_screen 截图看一眼，绝不假装。
    _enumerator / _uia_enumerator / _acc_enumerator 三个可注入枚举口子（默认各自真枚举），门禁用合成数据脱机测透。"""
    if not hwnd:
        return {"ok": False, "elements": [], "count": 0, "truncated": 0, "method": "none",
                "note": "未指定要识别的窗口——请先列出窗口、选定一个，再识别其中的控件。"}
    _ENUM_PROBLEM[0] = ""
    # ① 先走 Win32 原生控件枚举（最快、最稳）
    enum = _enumerator or _C._enum_child_controls
    try:
        raw = enum(hwnd)
    except Exception:  # noqa: BLE001 枚举口子异常也优雅降级、绝不抛
        raw = []
    shaped = shape_elements(raw, max_items=max_items)
    els = shaped["elements"]
    if any(e.get("interactive") for e in els):     # 认到了可操作原生控件 → 直接用，不必再惊动无障碍接口
        return {"ok": True, "elements": els, "count": len(els),
                "truncated": shaped["truncated"], "note": "", "method": "native"}
    # ② 原生没有可操作控件（多半自绘界面）→ 先走 UI Automation（认得网页 / Electron / UWP 内部的按钮输入框）
    uia_enum = _uia_enumerator or _C._enum_uia_elements
    try:
        raw_uia = uia_enum(hwnd)
    except Exception:  # noqa: BLE001
        raw_uia = []
    shaped_uia = shape_accessible(raw_uia, max_items=max_items)
    uia_els = shaped_uia["elements"]
    if uia_els:
        head = "这是自绘界面（浏览器网页 / Electron / UWP 等），已" if cscreen._on_windows() else ""
        note = (f"{head}**经{_api_label()}**认出下面这些可操作元素"
                "（含网页内部的按钮 / 链接 / 输入框）；纯文字段落不在此列——要看整页文字用 observe_screen 截图。")
        return {"ok": True, "elements": uia_els, "count": len(uia_els),
                "truncated": shaped_uia["truncated"], "note": note, "method": "accessibility"}
    # ③ UIA 没拿到 → 退 MSAA/IAccessible 兜底（部分窗口只暴露老式无障碍树）
    acc_enum = _acc_enumerator or _C._enum_accessible_elements
    try:
        raw_acc = acc_enum(hwnd)
    except Exception:  # noqa: BLE001
        raw_acc = []
    shaped_acc = shape_accessible(raw_acc, max_items=max_items)
    acc_els = shaped_acc["elements"]
    if acc_els:
        note = ("这是自绘界面，已**经系统无障碍接口**认出下面这些可操作元素；"
                "纯文字段落不在此列——要看整页文字用 observe_screen 截图。")
        return {"ok": True, "elements": acc_els, "count": len(acc_els),
                "truncated": shaped_acc["truncated"], "note": note, "method": "accessibility"}
    # ④ 都没认到——如实说，给截图这条路（绝不假装）
    if _ENUM_PROBLEM[0]:
        note = "没能认控件：" + _shot_hint() + "可以用 observe_screen 截图看一眼。"
    elif not raw:
        note = ("没认出可操作控件——这个窗口多半是自绘界面（少数封死无障碍的程序 / 部分游戏等），"
                f"已试过{_api_label().replace('Automation)', 'Automation / MSAA)')}也没拿到可操作元素；可以用 observe_screen 截图看一眼。")
    else:
        note = "枚举到一些子窗口、但没有可指认的可操作控件（多半是自绘容器）；可以用 observe_screen 截图看一眼。"
    return {"ok": True, "elements": [], "count": 0,
            "truncated": 0, "note": note, "method": "none"}


def read_screen_text(hwnd=None, max_chars: int = 20000,
                     _uia_enumerator=None, _acc_enumerator=None) -> dict:
    """把某个窗口（含其自绘内容：网页 / Electron / UWP）屏上**可读的文字**读出来，供模型「读屏」——
    尤其让**看不了图片的纯文字模型也能读懂屏上写了什么**（不必识图、离线、即时、零 OCR 误差）。**只看不动**。
    与「认控件」共用同一处无障碍枚举（"改一处先摸全链"）：先走 **UI Automation**（认得网页 / Electron / UWP 内部的文字），
    没拿到再退 **MSAA** 兜底；都没拿到如实说（多半整屏是图 / 画布，或封死了无障碍），绝不假装。
    隐私铁律：**绝不取输入框的值**（与 list_elements 同一红线，extract_readable_text 再按类型挡一道）。
    两个枚举口子可注入（默认各自真枚举），门禁用合成数据脱机测透。返回 {ok, text, lines, truncated, method, note}。"""
    if not hwnd:
        return {"ok": False, "text": "", "lines": 0, "truncated": False, "method": "none",
                "note": "未指定要读的窗口——请先列出窗口、选定一个，再读它屏上的文字。"}
    _ENUM_PROBLEM[0] = ""
    # ① 先走 UI Automation（认得网页 / Electron / UWP 内部的文字）
    uia_enum = _uia_enumerator or _C._enum_uia_elements
    try:
        raw_uia = uia_enum(hwnd)
    except Exception:  # noqa: BLE001 枚举口子异常也优雅降级、绝不抛
        raw_uia = []
    res = extract_readable_text(raw_uia, max_chars=max_chars)
    if res["text"]:
        return {"ok": True, "text": res["text"], "lines": res["lines"],
                "truncated": res["truncated"], "method": "accessibility",
                "note": f"经{_api_label()}读到的屏上文字。"}
    # ② UIA 没拿到 → 退 MSAA 兜底（部分窗口只暴露老式无障碍树）
    acc_enum = _acc_enumerator or _C._enum_accessible_elements
    try:
        raw_acc = acc_enum(hwnd)
    except Exception:  # noqa: BLE001
        raw_acc = []
    res2 = extract_readable_text(raw_acc, max_chars=max_chars)
    if res2["text"]:
        return {"ok": True, "text": res2["text"], "lines": res2["lines"],
                "truncated": res2["truncated"], "method": "accessibility",
                "note": "经系统无障碍接口读到的屏上文字。"}
    # ③ 都没读到——如实说（绝不假装读到了字）
    return {"ok": True, "text": "", "lines": 0, "truncated": False, "method": "none",
            "note": ("没能读屏上的文字：" + _shot_hint() if _ENUM_PROBLEM[0] else "没从这个窗口读到可读的文字（多半整屏是图片 / 画布，或封死了无障碍）；")
            + "可以用 observe_screen 截图看一眼。"}


# ─────────────── 平台 I/O：读「落点下那一个控件」（单点直读·配合跨动作高危治理 / 打字前字段语义复查） ───────────────
# 经系统无障碍接口 oleacc.AccessibleObjectFromPoint 只读**屏幕坐标落点下那一个**控件，**不枚举整窗**（极轻、按一下点一次也不卡，
# 区别于上面 list_elements 那条要等异步树建好的整窗枚举）。两个用途共用同一套 COM 脚手架（_probe_point_accessible，绝不两处各写一遍）：
#  · label_at_point —— 读落点按钮 / 菜单项的**标签文字**，交 crisk.classify_action 归成"加好友 / 群发"这类高危批量动作，喂给 cgov
#    跨动作治理台——于是"狂加好友""群发助手"这类最招封控、单看坐标认不出的批量动作也能数出来并提醒（认不出就退普通动作种类）。
#  · password_field_at —— 判落点输入框**是不是密码框 / 验证码框**（只回两个布尔），给"打字前按落点复查·该不该把字代填进去"用（篇18 §7.4）。
# 隐私铁律（两者共守）：**绝不读取输入框的值**——只调 accName(标签 idx10)、从不调 accValue(内容 idx11)；accName 还**不预读**，
# 只在调用方真要时才读（于是 label_at_point 落点是输入框可连标签都不读、一律返回 ""；password_field_at 只把标签就地化成一个布尔、绝不外传标签 / 内容原文）。
def _probe_point_accessible(x, y, reduce_fn, default):
    """[平台 I/O·私有·共用脚手架] 经 MSAA·oleacc.AccessibleObjectFromPoint 单点直读落点 (x,y) 下那一个控件，
    把它的 (role, state, 读标签的惰性回调) 交给 reduce_fn 当场归约成调用方要的结果。
    reduce_fn(role:int, state:int, read_name:()->str) -> 任意结果；read_name 只在被真调时才去读 accName(标签)。
    坏坐标 / 取不到接口 / 任何异常 → 返回 default（绝不抛）。只读不动。只管 Windows；macOS / Linux 在两个公开函数里先行转走。"""
    if not sys.platform.startswith("win"):
        return default
    try:
        x, y = int(x), int(y)
    except Exception:  # noqa: BLE001 坏坐标 → 认不出、绝不抛
        return default
    import ctypes
    from ctypes import wintypes
    try:
        cscreen._ensure_dpi_aware()
        ole32 = ctypes.windll.ole32
        oleacc = ctypes.windll.oleacc
        oleaut32 = ctypes.windll.oleaut32
    except Exception:  # noqa: BLE001
        return default

    class GUID(ctypes.Structure):
        _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    class VARIANT(ctypes.Structure):
        # 够放 VT_I4；尾部补到真实 24 字节（x64）防 COM 方写越界（与枚举层同构）。
        _fields_ = [("vt", wintypes.USHORT), ("r1", wintypes.USHORT),
                    ("r2", wintypes.USHORT), ("r3", wintypes.USHORT),
                    ("val", ctypes.c_longlong), ("val_hi", ctypes.c_longlong)]

    VT_I4 = 3
    S_OK = 0
    iid_acc = GUID(_GUID_IACCESSIBLE[0], _GUID_IACCESSIBLE[1], _GUID_IACCESSIBLE[2],
                   (ctypes.c_ubyte * 8)(*_GUID_IACCESSIBLE[3]))
    try:
        # AccessibleObjectFromPoint(POINT ptScreen 传值, IAccessible** ppacc, VARIANT* pvarChild)
        oleacc.AccessibleObjectFromPoint.argtypes = [POINT, ctypes.POINTER(ctypes.c_void_p),
                                                     ctypes.POINTER(VARIANT)]
        oleacc.AccessibleObjectFromPoint.restype = ctypes.c_long
        oleaut32.SysFreeString.argtypes = [ctypes.c_void_p]
    except Exception:  # noqa: BLE001
        return default

    def _vt(ptr, index, restype, *argtypes):
        vtbl = ctypes.cast(ptr, ctypes.POINTER(ctypes.c_void_p))[0]
        fp = ctypes.cast(vtbl, ctypes.POINTER(ctypes.c_void_p))[index]
        return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(fp)

    def _release(p):
        try:
            _vt(p, 2, ctypes.c_long)(p)        # IUnknown::Release
        except Exception:  # noqa: BLE001
            pass

    def _role(pacc, cv):
        try:
            out = VARIANT()
            if _vt(pacc, 13, ctypes.c_long, VARIANT, ctypes.POINTER(VARIANT))(pacc, cv, ctypes.byref(out)) == S_OK \
                    and out.vt == VT_I4:
                return int(out.val & 0xFFFFFFFF)
        except Exception:  # noqa: BLE001
            pass
        return 0

    def _state(pacc, cv):
        try:
            out = VARIANT()
            if _vt(pacc, 14, ctypes.c_long, VARIANT, ctypes.POINTER(VARIANT))(pacc, cv, ctypes.byref(out)) == S_OK \
                    and out.vt == VT_I4:
                return int(out.val & 0xFFFFFFFF)
        except Exception:  # noqa: BLE001
            pass
        return 0

    def _name(pacc, cv):
        try:
            b = ctypes.c_void_p(0)
            if _vt(pacc, 10, ctypes.c_long, VARIANT, ctypes.POINTER(ctypes.c_void_p))(pacc, cv, ctypes.byref(b)) == S_OK and b.value:
                try:
                    return ctypes.cast(b, ctypes.c_wchar_p).value or ""
                finally:
                    oleaut32.SysFreeString(b)
        except Exception:  # noqa: BLE001
            pass
        return ""

    co_hr = None
    try:
        try:
            co_hr = ole32.CoInitializeEx(None, 0x2)   # COINIT_APARTMENTTHREADED
        except Exception:  # noqa: BLE001
            co_hr = None
        pacc = ctypes.c_void_p(0)
        child = VARIANT()
        pt = POINT(x, y)
        try:
            hr = oleacc.AccessibleObjectFromPoint(pt, ctypes.byref(pacc), ctypes.byref(child))
        except Exception:  # noqa: BLE001
            hr = -1
        if hr != S_OK or not pacc.value:
            return default
        try:
            if child.vt != VT_I4:               # API 正常给 VT_I4 子号；异常值 → 退回 CHILDID_SELF
                child = VARIANT(); child.vt = VT_I4; child.val = 0
            role = _role(pacc, child)
            state = _state(pacc, child)
            return reduce_fn(role, state, lambda: (_name(pacc, child) or "").strip())
        finally:
            _release(pacc)
    except Exception:  # noqa: BLE001
        return default
    finally:
        try:
            if co_hr in (0, 1):                 # 我们初始化的才由我们收尾（S_OK / S_FALSE）
                ole32.CoUninitialize()
        except Exception:  # noqa: BLE001
            pass


def _native_probe(kind: str, *args):
    """macOS / Linux 的单点探测（probe_point / probe_focus）；坏坐标、探不到、任何异常 → None。"""
    try:
        nat = cscreen._native()
        return getattr(nat, kind)(*(int(a) for a in args)) if nat else None
    except Exception:  # noqa: BLE001
        return None


class _GuiThreadInfo(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("flags", wintypes.DWORD),
                ("hwndActive", wintypes.HWND), ("hwndFocus", wintypes.HWND),
                ("hwndCapture", wintypes.HWND), ("hwndMenuOwner", wintypes.HWND),
                ("hwndMoveSize", wintypes.HWND), ("hwndCaret", wintypes.HWND),
                ("rcCaret", wintypes.RECT)]


_ES_PASSWORD, _GWL_STYLE, _GW_HWNDPREV = 0x0020, -16, 3


def win32_focus(user32):
    """(前台窗口, 键盘焦点所在的窗口, 它是不是原生密码框)。当场就有答案，不等目标程序；取不到 → (0, 0, False)。
    浏览器、Electron 整个页面是一个大窗口，里面的密码框这里认不出，要靠 _windows_focus 去问。"""
    try:
        user32.GetForegroundWindow.restype = wintypes.HWND
        fg = user32.GetForegroundWindow()
        gti = _GuiThreadInfo(cbSize=ctypes.sizeof(_GuiThreadInfo))
        tid = user32.GetWindowThreadProcessId(fg, None)
        if not user32.GetGUIThreadInfo(tid, ctypes.byref(gti)) or not gti.hwndFocus:
            return int(fg or 0), 0, False
        style = user32.GetWindowLongW(wintypes.HWND(gti.hwndFocus), _GWL_STYLE)
        return int(fg or 0), int(gti.hwndFocus), bool(style & _ES_PASSWORD)
    except Exception:  # noqa: BLE001 焦点探测失败绝不连累调用方
        return 0, 0, False


def _window_class(user32, hwnd) -> str:
    buf = ctypes.create_unicode_buffer(128)
    return buf.value.lower() if hwnd and user32.GetClassNameW(wintypes.HWND(hwnd), buf, 128) else ""


_PLAIN_CLASSES = ("edit", "excel6", "excel7")     # 系统自带的编辑框；后两个是电子表格的网格和格内编辑框，整个窗口里没有别的输入框


def win32_plain_edit(user32, hwnd) -> bool:
    """这个窗口是不是普通的编辑框，前面那行标签又不像密码、验证码。有没有密码样式看 win32_focus。当场就有答案；拿不准 → False。"""
    try:
        if not any(c in _window_class(user32, hwnd) for c in _PLAIN_CLASSES):
            return False
        user32.GetWindow.restype = wintypes.HWND
        label = ctypes.create_unicode_buffer(128)
        user32.GetWindowTextW(wintypes.HWND(user32.GetWindow(wintypes.HWND(hwnd), _GW_HWNDPREV)), label, 128)
        from . import csafety
        return not csafety.looks_like_secret_field_label(label.value)
    except Exception:  # noqa: BLE001
        return False


def _uia_focused():
    """经 UI Automation 问键盘焦点在什么控件上：(控件类型, 是不是密码框, 标签像不像密码 / 验证码, 是不是已经有内容的整页文档)；问不到 → None。
    输入框的标签当场化成一个布尔，内容一次都不读。"""
    client = _Uia()
    el = c_void_p(0)
    try:
        if not client.uia.value or client.vt(client.uia, 8, c_long, POINTER(c_void_p))(client.uia, byref(el)) != 0 or not el.value:
            return None
        secure = client.flag(el, _UIA_PASSWORD)
        if secure is None:
            return None
        kind = client.kind(el)
        if secure or kind not in (_UIA_CT_EDIT, 50003):      # 50003＝能打字的下拉框
            return kind, secure, False, kind == _UIA_CT_DOCUMENT and client.has_child(el)
        from . import csafety
        return kind, False, bool(csafety.looks_like_secret_field_label(client.name(el))), False
    except Exception:  # noqa: BLE001
        return None
    finally:
        if el.value:
            client.release(el)
        client.close()


# 里面装着网页的窗口（浏览器、Electron、内嵌网页）。只有它们会「先答整页，过一会儿才答得出里面的输入框」。
_WEB_CLASSES = ("chrome_", "cef", "mozilla", "internet explorer_server", "webview")


def _windows_focus() -> dict:
    """Windows 上键盘焦点停在什么框里，只问一次。seen：系统只答得出整块时是哪一种——
    page＝整页网页（无障碍内容第一次被访问后才慢慢建，等一下再问就有）；window＝整个自绘窗口，再问也一样；其余为空。"""
    out = {"password": False, "secret_label": False, "known": False, "seen": ""}
    try:
        u = ctypes.windll.user32
        fg, focus, native_password = win32_focus(u)
        if native_password:
            return dict(out, password=True, known=True)
        cls = _window_class(u, focus) or _window_class(u, fg)
        web = any(h in cls for h in _WEB_CLASSES)
        out["known"] = "edit" in cls                         # 系统自带的编辑框：没有密码样式就不是密码框，不必再等
    except Exception:  # noqa: BLE001 取不到窗口也照样去问，拿不准的按「像网页」算
        web = True
    got = _uia_focused()
    if got is None:
        return out
    kind, secure, named, filled = got
    if secure or named:
        return dict(out, password=secure, secret_label=named, known=True)
    # 没报类型 / 窗口 / 窗格 / 还空着的整页文档。文档里已经有内容还答文档，说明焦点真在页面本身（网页邮箱的正文就是整页可编辑），密码框会单独答成输入框
    if kind in (0, 50032, 50033) or (kind == _UIA_CT_DOCUMENT and web and not filled):
        return dict(out, seen="page" if web else "window")
    return dict(out, known=True)


_PAGE_TRIES, _PAGE_WAIT = 3, 0.25   # 第一次碰网页时，等它把无障碍内容建好


def focused_field() -> dict:
    """键盘焦点停在什么框里：{password, secret_label, known}。known=False＝探不到，不等于「不是密码框」。
    打字没带坐标时靠它补上密码框护栏——字是打进焦点里的，不是打进某个坐标的。"""
    if sys.platform.startswith("win"):
        info = _windows_focus()
        for _ in range(_PAGE_TRIES):
            if info["known"] or info["seen"] == "window":
                break
            time.sleep(_PAGE_WAIT)
            info = _windows_focus()
        return info
    info = _native_probe("probe_focus")
    if info is None:
        return {"password": False, "secret_label": False, "known": False}
    return {"password": bool(info.get("password")), "secret_label": bool(info.get("secret_label")), "known": True}


def label_at_point(x, y) -> str:
    """读屏幕坐标 (x,y) 落点下那个控件的标签文字（经 MSAA·oleacc.AccessibleObjectFromPoint 单点直读、不枚举整窗）。
    落点是输入框(edit) → 返回 ""（隐私：绝不读输入框、连其标签都不读）；非视窗 / 取不到 / 任何异常 → ""，绝不抛。只读不动。"""
    if not sys.platform.startswith("win"):
        return (_native_probe("probe_point", x, y) or {}).get("label") or ""

    def _reduce(role, state, read_name):
        if classify_accessible(role, state)[0] == "edit":   # 隐私：落点是输入框 → 绝不读其标签 / 值
            return ""
        return read_name()
    return _probe_point_accessible(x, y, _reduce, "")


def password_field_at(x, y) -> dict:
    """读屏幕坐标 (x,y) 落点下那个控件「是不是该由人亲手填的敏感输入框」，只回**两个布尔**（绝不外传字段标签 / 内容原文）：
      password     —— 系统层标记的**密码框**（输入框 + MSAA PROTECTED 受保护状态位）；最硬的一条。
      secret_label —— 不是密码框、但其**标签**像「密码 / 口令 / 验证码 / 安全码 / OTP / CVV」一类敏感字段名
                      （有些验证码框系统不标 PROTECTED，只能靠标签认）。
    给"打字前按落点复查·该不该把字代填进去"用（篇18 §7.4 拦截疑似密码 / 验证码）。落点不是输入框 / 非视窗 / 取不到 / 任何异常
    → {password:False, secret_label:False}（绝不抛、绝不挡正常操作）。隐私铁律：标签只在本函数内就地化成一个布尔、**绝不返回 / 留痕**；
    只调 accName(标签)、从不调 accValue(内容)；已是密码框就够了、连标签都不读。"""
    if not sys.platform.startswith("win"):
        info = _native_probe("probe_point", x, y) or {}
        return {"password": bool(info.get("password")), "secret_label": bool(info.get("secret_label"))}

    def _reduce(role, state, read_name):
        if classify_accessible(role, state)[0] != "edit":   # 落点不是输入框 → 不是要打字的目标字段
            return {"password": False, "secret_label": False}
        if is_password_state(role, state):                  # 硬证据：系统已标密码框 → 连标签都不必读
            return {"password": True, "secret_label": False}
        try:
            from . import csafety
            secret = bool(csafety.looks_like_secret_field_label(read_name()))
        except Exception:  # noqa: BLE001 读标签 / 判定任何意外 → 当作不敏感，绝不挡操作
            secret = False
        return {"password": False, "secret_label": secret}
    return _probe_point_accessible(x, y, _reduce, {"password": False, "secret_label": False})


# ─────────────── 纯逻辑：把屏上文字整成「对话记录」（聊天软件·读懂上下文再接着聊） ───────────────
# 微信 / 企业微信 / 钉钉 / 飞书这类聊天软件——AI 操控它们「跟好友继续聊」时，回复必须**贴着这段对话的上下文与历史**来
# （先读懂对方说了什么、最近聊到哪，再顺着往下回），而不是发一句预设的死话。这条把读屏读到的文字按"聊天专用"的尺子摆成
# 「谁说的 + 说了什么、从旧到新」一段对话记录喂给模型。换的只是排版尺子，枚举仍复用读屏 / 认控件那一处（"改一处先摸全链"）。
# 几何经验值（聊天软件惯常版面）：
#  · 主窗口最左约 1/4 是**会话列表**（别的联系人名字 + 消息预览），不是当前这段对话——按横向位置滤掉；
#  · 聊天区里"对方"气泡靠左、"自己"气泡靠右——按气泡横向中点猜"谁说的"（**这是按位置猜、可能猜错**·诚实边界，见 read_chat 话术）。
_CHAT_LEFT_PANEL_FRAC = 0.22     # 窗宽这一比例以左算"会话列表"、滤掉（气泡中心横坐标 < 此线）
_CHAT_SENDER_MID_FRAC = 0.62     # 聊天区里气泡中心横坐标 > 此线算"我"(右)、否则算"对方"(左)


def _is_oversized_panel(l, t, r, b, win_bounds) -> bool:
    """这个元素大得不像"一条消息"、而像"一整块面板 / 网页容器"——Electron 自绘聊天里 messenger / messenger-chat /
    MultiWebView 这类**壳节点**：它们横贯整列或纵贯大半屏（真机实读飞书亲见：672×1478、1601×1478、2561×1529）。
    **只**用于结构类型(other)元素的二次过滤——真消息一律是 Text/label、永不进这道判，故绝不会误删一句真对话（再长的气泡也只占一侧、
    不会纵贯大半屏；真机实测最大的一条也才 1218×326）。判据：宽 ≥ 窗宽 66% 或 高 ≥ 窗高 55%。拿不到窗口尺寸 → 不判（返 False）。"""
    try:
        if win_bounds is None or len(win_bounds) < 4:
            return False
        ww = int(win_bounds[2])
        wh = int(win_bounds[3])
        if ww <= 0 or wh <= 0:
            return False
        return (r - l) >= 0.66 * ww or (b - t) >= 0.55 * wh
    except Exception:  # noqa: BLE001 坏窗口尺寸 → 不判、绝不抛
        return False


# ── 聊天对话里"不是人说的话"的控件**语义类型**——界面镶边(按钮 / 菜单 / 工具栏 / 滚动条 / 标签页 / 勾选 / 下拉 / 进度 / 树…) ──
# 真机实读飞书亲见：标题栏的"最小化 / 还原 / 关闭"(都是 button)、工具栏的 HistoryButton 会漏进对话、被误当成"对方说的一句话"，
# 模型就顺着一句根本没人说过的按钮名瞎接话(答非所问)。按**语义类型**挡掉，与按钮上写什么字、什么语言无关——中文按钮"关闭"照样挡，
# 比按文字内容判稳得多(绝不会误删一句叫"关闭"的真消息，因为真消息是 Text/ListItem 类型、不在此列)。复用 classify_uia /
# classify_accessible 同一套分类器("看与动同一把尺子")。真聊天气泡＝Text(纯文字) / ListItem(消息行)，刻意**不**列入此集、照常留。
_CHAT_NONMESSAGE_TYPES = frozenset({
    "button", "checkbox", "radio", "combobox", "tab", "slider", "spinner",
    "menuitem", "scrollbar", "toolbar", "progress", "treeview", "treeitem",
})


def shape_chat_transcript(raw_list, win_bounds=None, max_msgs: int = 200, max_chars: int = 8000, win_title=None) -> dict:
    """把无障碍枚举到的原始文字元素整成一段**对话记录**（谁说的 + 说了什么、按时间从旧到新），
    供模型「读懂这段聊天的上下文与历史、再贴着语境继续往下回」——微信 / 企业微信 / 钉钉 / 飞书这类聊天软件用。
    与读屏 / 认控件**共用同一处无障碍枚举**（"改一处先摸全链"），只是换一把"聊天专用"的尺子来摆：
      · 隐私铁律：输入框一律跳过——**绝不读你正在输入框里打的字**（UIA 的 Edit、与 MSAA 兜底里"可聚焦非只读"的 TEXT 都挡，复用 classify_accessible 同一处分类器；与 shape_accessible / extract_readable_text 同一红线）；
      · 主窗口最左约 1/4 是会话列表（别的联系人 / 别的对话），按横向位置滤掉、只留当前这段对话（滤完若一条不剩则判假设站不住、全留，绝不把对话滤空）；
      · 谁说的：聊天软件里"对方"气泡靠左、"自己"气泡靠右，按气泡横向中点猜——**这是按位置猜、可能猜错**（诚实边界）；
      · 顺序：按纵向从上到下（＝时间从旧到新）排、同高再左到右；同处重叠重复的去掉；
    有界：条数 max_msgs、总字数 max_chars 双封顶；**超出时保留最新的那批**（聊天看最近上下文最要紧），并标 truncated。
    win_bounds 为窗口屏幕矩形 [x,y,w,h]（来自 cscreen.list_windows()），用来定"会话列表分界"与"左右分界"；
    缺省（None / 坏值）则从所有文字块自身的横向范围推。坏数据一律跳过、绝不抛。
    返回 {messages:[{side, text}], transcript, count, truncated}。"""
    if not isinstance(raw_list, (list, tuple)):     # 整个入参就不是列表 → 当空，绝不让 for 自身抛
        raw_list = []
    title_norm = (win_title or "").strip() if isinstance(win_title, str) else ""
    spans = []
    for w in raw_list:
        try:
            if not isinstance(w, dict):
                continue
            if not w.get("visible", True):
                continue
            # 认这个元素"是什么控件"——复用读屏 / 认控件同一套分类器（"看与动同一把尺子"·"同一逻辑只留一处"）：
            #   · UIA 项带 control_type → classify_uia；MSAA 项带 role/state → classify_accessible。
            # 据此挡掉两类"不是人说的话"的元素：
            #   ① 输入框(edit)——隐私铁律：绝不读你正在输入框里打的字（与 shape_accessible / extract_readable_text 同一道挡；
            #      MSAA 角色42(TEXT)"可聚焦且非只读"才算输入框、静态文字标签不误伤）；
            #   ② 界面镶边控件(按钮 / 菜单 / 工具栏 / 滚动条 / 标签页…)——标题栏"最小化 / 还原 / 关闭"、工具栏 HistoryButton
            #      这类会被误当成"对方说的一句话"，按语义类型挡掉（与按钮上写什么字、什么语言无关）。真气泡 Text / ListItem 照常留。
            if "control_type" in w:
                type_key = classify_uia(w.get("control_type", 0))[0]
            else:
                type_key = classify_accessible(w.get("role", 0), w.get("state", 0))[0]
            if type_key == "edit":
                continue
            if type_key in _CHAT_NONMESSAGE_TYPES:
                continue
            text = (w.get("name") or "").strip()
            if not text:
                continue
            if title_norm and text == title_norm:   # 窗口标题/应用名(如 WeMail)漏成元素名——不是人说的话，滤掉
                continue
            if _looks_like_ui_control_name(text):    # 结构容器的控件类名(ContentsView/MainWidget…)——不是人说的话，滤掉
                continue
            rect = w.get("rect") or (0, 0, 0, 0)
            l, t, r, b = int(rect[0]), int(rect[1]), int(rect[2]), int(rect[3])
            if (r - l) <= 0 or (b - t) <= 0:
                continue
            if type_key == "other" and _is_oversized_panel(l, t, r, b, win_bounds):
                continue   # 面板 / 网页容器大小的结构壳节点(messenger / MultiWebView…)——不是一条消息，滤掉（只滤 other、绝不碰真气泡）
            spans.append((t, l, (l + r) // 2, text))     # (top, left, center_x, 文字)
        except Exception:  # noqa: BLE001 坏数据跳过、绝不连累整批
            continue
    if not spans:
        return {"messages": [], "transcript": "", "count": 0, "truncated": False}
    # 定几何：优先用窗口矩形 [x,y,w,h]；缺省 / 坏值则从文字块自身横向范围推（够分左右即可）。
    have_bounds = False
    wx = ww = 0
    try:
        if win_bounds is not None and len(win_bounds) >= 4 and int(win_bounds[2]) > 0:
            wx, ww = int(win_bounds[0]), int(win_bounds[2])
            have_bounds = True
    except Exception:  # noqa: BLE001 坏 win_bounds → 退回从文字块推
        have_bounds = False
        wx = ww = 0
    if ww <= 0:
        lefts = [s[1] for s in spans]
        rights = [s[2] for s in spans]                  # 用中心最右兜底（够分左右即可）
        wx = min(lefts)
        ww = max(1, max(rights) - wx)
        have_bounds = False
    left_cut = wx + _CHAT_LEFT_PANEL_FRAC * ww
    mid = wx + _CHAT_SENDER_MID_FRAC * ww
    # 滤掉最左会话列表——**只有拿到真实窗口矩形时才滤**（那时窗口最左那条确实是会话列表）；
    # 没有窗口矩形、只能从文字块自身横向范围推时，这些文字块本就只是聊天内容、并无"左侧列表"可滤——滤了反会误删最左的气泡。
    if have_bounds:
        kept = [s for s in spans if s[2] >= left_cut]
        if kept:                                        # 滤完还留得下对话才用；否则假设站不住、全留（绝不滤空）
            spans = kept
    spans.sort(key=lambda s: (s[0], s[1]))              # 从上到下（时间旧→新）、同高再左→右
    seen = set()
    deduped = []
    for s in spans:
        key = (s[3], s[0] // 12, s[2] // 12)            # 同处重叠重复（同文字·同高·同横）去掉，异处重复保留
        if key in seen:
            continue
        seen.add(key)
        deduped.append(s)
    # 有界：从**最新**（末尾）往回收，保住最近的上下文；超预算则丢最旧的、标 truncated。
    picked = []
    total = 0
    truncated = False
    for (t, l, cx, text) in reversed(deduped):
        if len(picked) >= max_msgs or (picked and total + len(text) > max_chars):
            truncated = True
            break
        picked.append({"side": "我" if cx > mid else "对方", "text": text})
        total += len(text)
    picked.reverse()                                   # 收完转回"从旧到新"供阅读
    transcript = "\n".join("%s：%s" % (m["side"], m["text"]) for m in picked)
    return {"messages": picked, "transcript": transcript,
            "count": len(picked), "truncated": truncated}


# ─────────────── 平台 I/O：读「当前聊天窗口里这段对话」（聊天软件·读懂上下文再接着聊） ───────────────
_CHAT_READ_NOTE = ("这是经系统无障碍接口读到的**当前屏上这段对话**（谁说的按气泡左右位置猜·可能猜错；"
                   "只含**屏上看得见**的部分，更早的要往上滚才看得到；**绝不含你正在输入框里打的字**）。"
                   "回复前先读懂这段上下文与历史、再贴着往下聊，别答非所问、别重复发过的话。")


def read_chat(hwnd=None, win_bounds=None, max_chars: int = 8000, max_msgs: int = 200,
              _uia_enumerator=None, _acc_enumerator=None, win_title=None) -> dict:
    """把某个聊天窗口（微信 / 企业微信 / 钉钉 / 飞书等）屏上**当前这段对话**读成"谁说的 + 说了什么"的对话记录，
    供模型「顺着上下文与历史继续聊」——读完对方说了什么、最近聊到哪，再贴合语境往下回（而不是发预设的死话）。**只看不动**。
    与读屏 / 认控件**共用同一处无障碍枚举**（"改一处先摸全链"）：先 UI Automation、没拿到再退 MSAA；
    隐私：**绝不读你正在输入框里打的字**（UIA 与 MSAA 兜底里的输入框都跳过）。两个枚举口子可注入，门禁用合成数据脱机测透。
    返回 {ok, messages, transcript, count, truncated, method, note}。"""
    if not hwnd:
        return {"ok": False, "messages": [], "transcript": "", "count": 0, "truncated": False,
                "method": "none", "note": "未指定要读的聊天窗口——请先列出窗口、选定一个聊天软件窗口，再读其中的对话。"}
    _ENUM_PROBLEM[0] = ""
    # ① 先走 UI Automation（认得微信 / 企业微信 / 钉钉 / 飞书这类自绘 / Electron 聊天界面里的文字）
    uia_enum = _uia_enumerator or _C._enum_uia_elements
    try:
        raw_uia = uia_enum(hwnd)
    except Exception:  # noqa: BLE001 枚举口子异常也优雅降级、绝不抛
        raw_uia = []
    shaped = shape_chat_transcript(raw_uia, win_bounds=win_bounds, max_msgs=max_msgs, max_chars=max_chars, win_title=win_title)
    if shaped["count"] > 0:
        return {"ok": True, "messages": shaped["messages"], "transcript": shaped["transcript"],
                "count": shaped["count"], "truncated": shaped["truncated"],
                "method": "accessibility", "note": _CHAT_READ_NOTE}
    # ② UIA 没拿到 → 退 MSAA 兜底（部分聊天窗口只暴露老式无障碍树）
    acc_enum = _acc_enumerator or _C._enum_accessible_elements
    try:
        raw_acc = acc_enum(hwnd)
    except Exception:  # noqa: BLE001
        raw_acc = []
    shaped2 = shape_chat_transcript(raw_acc, win_bounds=win_bounds, max_msgs=max_msgs, max_chars=max_chars, win_title=win_title)
    if shaped2["count"] > 0:
        return {"ok": True, "messages": shaped2["messages"], "transcript": shaped2["transcript"],
                "count": shaped2["count"], "truncated": shaped2["truncated"],
                "method": "accessibility", "note": _CHAT_READ_NOTE}
    # ③ 都没读到——如实说（绝不假装读到了对话）
    return {"ok": True, "messages": [], "transcript": "", "count": 0, "truncated": False,
            "method": "none",
            "note": (("没能读对话：" + _shot_hint()) if _ENUM_PROBLEM[0]
                     else "没从这个窗口读到对话文字（多半整屏是图 / 把无障碍封死了，或当前没打开聊天对话）；") + (
                     "可以用 observe_screen 截图看一眼。")}
