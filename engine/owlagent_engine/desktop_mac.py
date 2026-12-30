# -*- coding: utf-8 -*-
"""操作电脑·macOS 后端：屏幕、窗口、光标、权限、截屏。用 ctypes 直呼系统框架，不加任何依赖。

坐标口径（全链只有这一把尺）：**全局显示点**——主屏左上角是 (0,0)，y 向下，副屏在左边 / 上面时为负。
鼠标事件、窗口位置、控件位置本来就是这套点坐标；Retina 屏截出来是 2 倍像素，所以截图先缩回点尺寸再往外给，
这样「图上量到的位置」和「要点的位置」永远对得上，后面的换算不用区分是不是 Retina。

权限纪律：
  · 查权限只用 Preflight 系列，不弹窗；只有用户点了「去授权」才调 Request 系列。
  · 截屏、发按键、装监听之前必须先查：没权限时系统会静默丢弃，不查就会变成「报成功、其实什么都没发生」。
  · 屏幕锁着时一律不动手——锁屏界面在等密码，这时发按键等于往密码框里打字。
内存纪律：名字里带 Create / Copy 的函数返回的对象都要 CFRelease，统一走 `_Owned`。
"""
from __future__ import annotations

import ctypes as C
import functools
import os
import subprocess
import sys
import tempfile

from . import desktop_port
from .desktop_port import Unavailable

_FW = "/System/Library/Frameworks/%s.framework/%s"
_UTF8 = 0x08000100


class CGPoint(C.Structure):
    _fields_ = [("x", C.c_double), ("y", C.c_double)]


class CGRect(C.Structure):
    _fields_ = [("x", C.c_double), ("y", C.c_double), ("w", C.c_double), ("h", C.c_double)]

    def ltrb(self):
        """(左, 上, 右, 下) 整数。先取两条边再取整，相邻两块屏之间不会因为各自取整而多出一条缝。"""
        return (round(self.x), round(self.y), round(self.x + self.w), round(self.y + self.h))


# 函数签名集中登记：不写明 argtypes / restype，64 位下指针会被截断成 32 位。
_P, _B, _I32, _U32, _LONG = C.c_void_p, C.c_bool, C.c_int32, C.c_uint32, C.c_long
_SIGS = {
    "CoreFoundation": {
        "CFRelease": (None, [_P]), "CFGetTypeID": (C.c_ulong, [_P]),
        "CFStringGetTypeID": (C.c_ulong, []), "CFNumberGetTypeID": (C.c_ulong, []), "CFBooleanGetTypeID": (C.c_ulong, []),
        "CFArrayGetTypeID": (C.c_ulong, []), "CFDictionaryGetTypeID": (C.c_ulong, []),
        "CFStringCreateWithBytes": (_P, [_P, C.c_char_p, _LONG, _U32, _B]), "CFStringGetLength": (_LONG, [_P]),
        "CFStringGetMaximumSizeForEncoding": (_LONG, [_LONG, _U32]), "CFStringGetCString": (_B, [_P, C.c_char_p, _LONG, _U32]),
        "CFNumberGetValue": (_B, [_P, _LONG, _P]), "CFBooleanGetValue": (_B, [_P]),
        "CFArrayGetCount": (_LONG, [_P]), "CFArrayGetValueAtIndex": (_P, [_P, _LONG]),
        "CFDictionaryGetValue": (_P, [_P, _P]), "CFDictionaryCreate": (_P, [_P, _P, _P, _LONG, _P, _P]),
        "CFArrayCreate": (_P, [_P, _P, _LONG, _P]),
        "CFMachPortCreateRunLoopSource": (_P, [_P, _P, _LONG]), "CFMachPortInvalidate": (None, [_P]),
        "CFRunLoopGetCurrent": (_P, []), "CFRunLoopAddSource": (None, [_P, _P, _P]),
        "CFRunLoopRunInMode": (_I32, [_P, C.c_double, _B]), "CFRunLoopStop": (None, [_P]),
    },
    "ApplicationServices": {   # 含 CoreGraphics 与 AX（辅助功能）
        "CGPreflightScreenCaptureAccess": (_B, []), "CGRequestScreenCaptureAccess": (_B, []),
        "CGPreflightListenEventAccess": (_B, []), "CGRequestListenEventAccess": (_B, []),
        "CGPreflightPostEventAccess": (_B, []),
        "AXIsProcessTrusted": (_B, []), "AXIsProcessTrustedWithOptions": (_B, [_P]),
        "CGGetActiveDisplayList": (_I32, [_U32, C.POINTER(_U32), C.POINTER(_U32)]), "CGDisplayBounds": (CGRect, [_U32]),
        "CGSessionCopyCurrentDictionary": (_P, []),
        "CGWindowListCopyWindowInfo": (_P, [_U32, _U32]), "CGRectMakeWithDictionaryRepresentation": (_B, [_P, C.POINTER(CGRect)]),
        "CGEventCreate": (_P, [_P]), "CGEventGetLocation": (CGPoint, [_P]), "CGEventPost": (None, [_U32, _P]),
        "CGEventSourceCreate": (_P, [_I32]),
        "CGEventCreateMouseEvent": (_P, [_P, _U32, CGPoint, _U32]),
        "CGEventCreateKeyboardEvent": (_P, [_P, C.c_uint16, _B]),
        "CGEventCreateScrollWheelEvent2": (_P, [_P, _U32, _U32, _I32, _I32, _I32]),
        "CGEventKeyboardSetUnicodeString": (None, [_P, C.c_ulong, C.POINTER(C.c_uint16)]),
        "CGEventKeyboardGetUnicodeString": (None, [_P, C.c_ulong, C.POINTER(C.c_ulong), C.POINTER(C.c_uint16)]),
        "CGEventGetFlags": (C.c_uint64, [_P]), "CGEventSetFlags": (None, [_P, C.c_uint64]),
        "CGEventGetType": (_U32, [_P]),
        "CGEventGetIntegerValueField": (C.c_int64, [_P, _U32]), "CGEventSetIntegerValueField": (None, [_P, _U32, C.c_int64]),
        "CGEventTapCreate": (_P, [_U32, _U32, _U32, C.c_uint64, _P, _P]), "CGEventTapEnable": (None, [_P, _B]),
        "AXUIElementCreateApplication": (_P, [_I32]), "AXUIElementCreateSystemWide": (_P, []),
        "AXUIElementCopyAttributeValue": (_I32, [_P, _P, C.POINTER(_P)]),
        "AXUIElementCopyMultipleAttributeValues": (_I32, [_P, _P, _U32, C.POINTER(_P)]),
        "AXUIElementSetAttributeValue": (_I32, [_P, _P, _P]), "AXUIElementPerformAction": (_I32, [_P, _P]),
        "AXUIElementCopyElementAtPosition": (_I32, [_P, C.c_float, C.c_float, C.POINTER(_P)]),
        "AXUIElementGetPid": (_I32, [_P, C.POINTER(_I32)]), "AXUIElementSetMessagingTimeout": (_I32, [_P, C.c_float]),
        "AXValueCreate": (_P, [_U32, _P]), "AXValueGetValue": (_B, [_P, _U32, _P]),
        "AXUIElementGetTypeID": (C.c_ulong, []), "AXValueGetTypeID": (C.c_ulong, []),
    },
}
# 私有或可能被系统拿掉的符号：取不到就走各自的退路，不影响其余能力。
_OPTIONAL = {"_AXUIElementGetWindow": (_I32, [_P, C.POINTER(_U32)])}


class _Libs:
    """按需加载的系统框架；函数统一挂在这一个对象上。测试可以整个换掉（替换模块级 `libs`）。"""

    def __init__(self):
        if sys.platform != "darwin":
            raise Unavailable("这不是 macOS，macOS 的桌面接口用不了。")
        for fw, sigs in _SIGS.items():
            lib = C.CDLL(_FW % (fw, fw))
            for name, (res, args) in sigs.items():
                fn = getattr(lib, name)
                fn.restype, fn.argtypes = res, args
                setattr(self, name, fn)
            if fw == "CoreFoundation":
                self.kCFBooleanTrue = _P.in_dll(lib, "kCFBooleanTrue")
                self.kCFBooleanFalse = _P.in_dll(lib, "kCFBooleanFalse")
                self.kCFRunLoopDefaultMode = _P.in_dll(lib, "kCFRunLoopDefaultMode")
                self.kCFRunLoopCommonModes = _P.in_dll(lib, "kCFRunLoopCommonModes")
                self.array_cb = C.addressof(C.c_char.in_dll(lib, "kCFTypeArrayCallBacks"))
                self.dict_key_cb = C.addressof(C.c_char.in_dll(lib, "kCFTypeDictionaryKeyCallBacks"))
                self.dict_val_cb = C.addressof(C.c_char.in_dll(lib, "kCFTypeDictionaryValueCallBacks"))
            else:
                for name, (res, args) in _OPTIONAL.items():
                    try:
                        fn = getattr(lib, name)
                        fn.restype, fn.argtypes = res, args
                    except AttributeError:
                        fn = None
                    setattr(self, name.lstrip("_"), fn)


@functools.lru_cache(maxsize=1)
def libs() -> _Libs:
    return _Libs()


# ───────────────────────────── CoreFoundation 小工具 ─────────────────────────────
class _Owned:
    """持有一个「归我们释放」的 CF 对象：`with _Owned(ref) as r:` 退出时自动 CFRelease。空指针也能用。"""

    def __init__(self, ref):
        self.ref = ref

    def __enter__(self):
        return self.ref

    def __exit__(self, *_exc):
        if self.ref:
            libs().CFRelease(self.ref)
            self.ref = None


def cfstr(text: str):
    """新建一个 CFString（调用方负责释放）。"""
    raw = str(text).encode("utf-8")
    return libs().CFStringCreateWithBytes(None, raw, len(raw), _UTF8, False)


@functools.lru_cache(maxsize=128)
def key(name: str):
    """属性名 / 字典键用的 CFString 常量：数量固定（都是代码里写死的名字），建一次一直留着用。"""
    return cfstr(name)


def to_py(ref, depth: int = 0):
    """CF 对象 → Python 值（字符串 / 数字 / 布尔 / 列表）。认不出的类型返回 None。不接管所有权。"""
    if not ref:
        return None
    L = libs()
    t = L.CFGetTypeID(ref)
    if t == L.CFStringGetTypeID():
        size = L.CFStringGetMaximumSizeForEncoding(L.CFStringGetLength(ref), _UTF8) + 1
        buf = C.create_string_buffer(size)
        return buf.value.decode("utf-8", "replace") if L.CFStringGetCString(ref, buf, size, _UTF8) else None
    if t == L.CFBooleanGetTypeID():
        return bool(L.CFBooleanGetValue(ref))
    if t == L.CFNumberGetTypeID():
        out = C.c_double()
        if not L.CFNumberGetValue(ref, 13, C.byref(out)):   # 13 = kCFNumberDoubleType
            return None
        return int(out.value) if out.value == int(out.value) else out.value
    if t == L.CFArrayGetTypeID() and depth < 4:
        return [to_py(L.CFArrayGetValueAtIndex(ref, i), depth + 1) for i in range(L.CFArrayGetCount(ref))]
    return None


def dict_get(ref, name: str):
    """从 CFDictionary 里取一个值并转成 Python 值。"""
    return to_py(libs().CFDictionaryGetValue(ref, key(name)))


# ───────────────────────────── 权限与会话 ─────────────────────────────
def permissions() -> dict:
    """四项开关的现状（只查询、不弹窗）。post＝能不能发出鼠标键盘事件，跟着辅助功能走。"""
    L = libs()
    return {
        "accessibility": bool(L.AXIsProcessTrusted()),
        "post": bool(L.CGPreflightPostEventAccess()),
        "screen": bool(L.CGPreflightScreenCaptureAccess()),
        "input_monitoring": bool(L.CGPreflightListenEventAccess()),
    }


def responsible_app():
    """系统把权限记在谁名下：返回 (名字, 路径)。

    macOS 不看是哪个 python 在动手，只看「最初由哪个程序拉起来的」：从安装包启动就是 OwlAgent，
    从终端里启动就是那个终端。取不到时返回 ("", "")，文案退回通用说法。"""
    try:
        fn = C.CDLL("/usr/lib/libSystem.B.dylib").responsibility_get_pid_responsible_for_pid
        fn.restype, fn.argtypes = C.c_int, [C.c_int]
        path = process_path(fn(os.getpid()))
    except (AttributeError, OSError):
        return ("", "")
    if ".app/" in path:
        path = path[:path.index(".app/") + 4]
    name = os.path.basename(path)
    return (name[:-4] if name.endswith(".app") else name, path)


def process_path(pid: int) -> str:
    """进程号 → 可执行文件完整路径；取不到返回空串。"""
    if not pid or pid < 0:
        return ""
    buf = C.create_string_buffer(4096)
    n = C.CDLL("/usr/lib/libproc.dylib").proc_pidpath(int(pid), buf, len(buf))
    return buf.value.decode("utf-8", "replace") if n > 0 else ""


def session_state() -> dict:
    """{gui: 有没有图形会话, locked: 屏幕是不是锁着, secure_pid: 谁开着「安全输入」(0=没有)}。"""
    with _Owned(libs().CGSessionCopyCurrentDictionary()) as d:
        if not d:
            return {"gui": False, "locked": False, "secure_pid": 0}
        return {"gui": True, "locked": bool(dict_get(d, "CGSSessionScreenIsLocked")),
                "secure_pid": int(dict_get(d, "kCGSSessionSecureInputPID") or 0)}


_NO_GUI = ("OwlAgent 没有跑在登录桌面里（多半是用 SSH 或系统级后台服务启动的），碰不到屏幕和鼠标键盘。"
           "请在这台 Mac 上登录桌面后，从桌面启动 OwlAgent。")
_LOCKED = "屏幕现在锁着，看不到桌面，也不能替你操作。请先解锁屏幕再试。"


def session_problem() -> str:
    """当前会话能不能看桌面 / 动手；能 → 空串。"""
    s = session_state()
    return _NO_GUI if not s["gui"] else (_LOCKED if s["locked"] else "")


def permission_problem(name: str) -> str:
    """缺这项权限 → 完整的中文指引；有 → 空串。"""
    p = permissions()
    ok = p[name] and (name != "accessibility" or p["post"])
    return "" if ok else desktop_port.permission_hint(name, responsible_app())


def input_problem() -> str:
    """现在能不能真发鼠标键盘；能 → 空串。会话问题优先说（锁屏时去翻权限设置是白费功夫）。"""
    return session_problem() or permission_problem("accessibility")


def request_permission(name: str) -> dict:
    """用户点了「去授权」：先让系统把这个程序登记进列表（会弹一次系统提示），再打开对应设置页。"""
    L = libs()
    if name == "accessibility":
        keys, vals = (_P * 1)(key("AXTrustedCheckOptionPrompt")), (_P * 1)(L.kCFBooleanTrue)
        with _Owned(L.CFDictionaryCreate(None, keys, vals, 1, L.dict_key_cb, L.dict_val_cb)) as opts:
            granted = L.AXIsProcessTrustedWithOptions(opts)
    elif name == "screen":
        granted = L.CGRequestScreenCaptureAccess()
    else:
        granted = L.CGRequestListenEventAccess()
    subprocess.run(["/usr/bin/open", desktop_port.PERMISSIONS[name]["pane"]], capture_output=True, timeout=10, check=False)
    return {"ok": True, "granted": bool(granted), "hint": permission_problem(name)}


def status() -> dict:
    """桌面能力总表（字段口径见 desktop_port.status）。"""
    from . import desktop_mac_events
    perms, blocked = permissions(), session_problem()
    app = responsible_app()
    act = blocked or permission_problem("accessibility")
    see = blocked or permission_problem("screen")
    rec = blocked or desktop_mac_events.record_problem()
    one = lambda reason: {"ok": not reason, "reason": reason}  # noqa: E731
    return {
        "platform": "mac", "session": "locked" if blocked == _LOCKED else ("aqua" if not blocked else "none"),
        "authorize_app": app[0], "authorize_path": app[1],
        "permissions": [{"id": k, "label": v["label"], "affects": v["affects"], "granted": bool(perms[k])}
                        for k, v in desktop_port.PERMISSIONS.items()],
        "ready": {"see": one(see), "act": one(act), "elements": one(act), "record": one(rec), "panic": one(act)},
        "problems": [r for r in dict.fromkeys((blocked, see, act, rec, secure_input_note())) if r],
    }


def secure_input_note() -> str:
    """有程序开着「安全输入」时的提醒：这期间系统不把按键交给任何监听者。"""
    pid = session_state()["secure_pid"]
    if not pid:
        return ""
    name = os.path.basename(process_path(pid)) or "某个程序"
    return ("「%s」正开着系统的“安全输入”（通常是停在密码框里），这期间录制录不到键盘，"
            "急停热键也可能收不到。离开密码框或退出那个程序就会恢复。" % name)


# ───────────────────────────── 屏幕与光标 ─────────────────────────────
def displays():
    """当前点亮的显示器 [(显示器号, (左,上,右,下))]，主屏排第一。屏幕休眠时为空。"""
    L = libs()
    ids, n = (_U32 * 32)(), _U32()
    if L.CGGetActiveDisplayList(32, ids, C.byref(n)) != 0:
        return []
    return [(ids[i], L.CGDisplayBounds(ids[i]).ltrb()) for i in range(n.value)]


def virtual_bounds():
    """整块虚拟桌面 (左, 上, 宽, 高)，单位是点。取不到 → 全 0。"""
    from .cscreen import compute_virtual_bounds
    return compute_virtual_bounds([r for _id, r in displays()])


def cursor_pos():
    """鼠标当前位置 (x, y)，单位是点。不需要任何权限。"""
    L = libs()
    with _Owned(L.CGEventCreate(None)) as ev:
        if not ev:
            return None
        p = L.CGEventGetLocation(ev)
        return (round(p.x), round(p.y))


# ───────────────────────────── 窗口 ─────────────────────────────
_MIN_WINDOW_EDGE = 40   # 没有标题又比这还小的，是角标、阴影这类附属窗口，不列


def raw_windows():
    """当前桌面上的普通窗口，**从前到后**排，字段口径与 cscreen._enum_raw_windows 一致。返回 (列表, 取不到的原因)。

    没有录屏权限时系统不给别的程序的窗口标题：先用辅助功能补，补不到就用程序名顶上，并标 title_limited，
    由上层如实告诉用户「这不是窗口标题」。只含当前桌面空间里没最小化的窗口（系统只给这些）。"""
    blocked = session_problem()
    if blocked:
        return [], blocked
    L, out = libs(), []
    with _Owned(L.CGWindowListCopyWindowInfo(1 | 16, 0)) as arr:   # 只要屏幕上的 + 去掉桌面图标层
        if not arr:
            return [], "系统没有返回窗口列表，请稍后再试。"
        for i in range(L.CFArrayGetCount(arr)):
            d = L.CFArrayGetValueAtIndex(arr, i)
            if dict_get(d, "kCGWindowLayer") != 0 or not dict_get(d, "kCGWindowAlpha"):
                continue
            rect = CGRect()
            if not L.CGRectMakeWithDictionaryRepresentation(L.CFDictionaryGetValue(d, key("kCGWindowBounds")), C.byref(rect)):
                continue
            pid, owner = int(dict_get(d, "kCGWindowOwnerPID") or 0), dict_get(d, "kCGWindowOwnerName") or ""
            out.append({"hwnd": int(dict_get(d, "kCGWindowNumber") or 0), "pid": pid, "owner": owner,
                        "title": dict_get(d, "kCGWindowName") or "", "rect": rect.ltrb(),
                        "visible": True, "minimized": False})
    _fill_titles(out)
    return [w for w in out if w["title"]], ""


def _fill_titles(wins) -> None:
    """补齐 process 与缺失的标题（就地改）。"""
    exe = {pid: os.path.basename(process_path(pid)) for pid in {w["pid"] for w in wins}}
    ax_titles = {}
    if any(not w["title"] for w in wins) and libs().AXIsProcessTrusted():
        from . import desktop_mac_ax
        for pid in {w["pid"] for w in wins if not w["title"]}:
            ax_titles.update(desktop_mac_ax.window_titles(pid))
    for w in wins:
        stem = exe.get(w["pid"]) or ""
        owner = w.pop("owner") or stem
        w["process"] = _program_label(owner, stem)
        if not w["title"]:
            w["title"] = ax_titles.get(w["hwnd"], "")
        l, t, r, b = w["rect"]
        if not w["title"] and r - l >= _MIN_WINDOW_EDGE and b - t >= _MIN_WINDOW_EDGE:
            w["title"], w["title_limited"] = owner, True


def _program_label(owner: str, stem: str) -> str:
    """程序名是跟着系统语言翻译过的，可执行文件名不会变：两个都带上，按名字找窗口和敏感应用判定才不会漏。"""
    return owner if not stem or stem.lower() == owner.lower() else "%s（%s）" % (owner, stem)


def foreground() -> dict:
    """真正在接收键盘输入的窗口 {title, process, hwnd, pid}；取不到 → 空字典。

    焦点在浮动面板上（密码管理器的快速窗口、启动器）时，它不在普通窗口的列表里：照样要说清是哪个程序，
    绝不能拿后面那个普通窗口顶替——敏感应用就是靠这里认的。"""
    from . import desktop_mac_ax as ax
    wins, why = raw_windows()
    if why:
        return {}
    front = wins[0] if wins else None           # 没有辅助功能权限、什么都问不到时，退回「最前面那个普通窗口」
    if libs().AXIsProcessTrusted():
        hwnd = ax.focused_window_id()
        pid, owner, title = _window_info(hwnd) if hwnd else (0, "", "")
        pid = pid or ax.focused_app_pid()
        hit = next((w for w in wins if (w["hwnd"] == hwnd if hwnd else w["pid"] == pid)), None)
        if hit is None and pid:
            stem = os.path.basename(process_path(pid))
            owner = owner or next((w["owner"] for w in _all_owners() if w["pid"] == pid), "") or stem
            return {"title": title or ax.window_titles(pid).get(hwnd, ""), "process": _program_label(owner, stem),
                    "hwnd": int(hwnd or 0), "pid": pid}
        front = hit or front
    return {k: front[k] for k in ("title", "process", "hwnd", "pid")} if front else {}


def _all_owners() -> list:
    """所有窗口（不管哪一层、看不看得见）的 [{pid, owner}]：只为按进程号查到翻译过的程序名。"""
    L = libs()
    with _Owned(L.CGWindowListCopyWindowInfo(0, 0)) as arr:
        rows = [L.CFArrayGetValueAtIndex(arr, i) for i in range(L.CFArrayGetCount(arr))] if arr else []
        return [{"pid": int(dict_get(d, "kCGWindowOwnerPID") or 0), "owner": dict_get(d, "kCGWindowOwnerName") or ""} for d in rows]


def _window_info(hwnd):
    """窗口号 → (进程号, 程序名, 标题)，不管它在哪一层；窗口已经关了 → (0, "", "")。"""
    L = libs()
    with _Owned(L.CGWindowListCopyWindowInfo(8, int(hwnd))) as arr:   # 8 = 只要这一个窗口
        if not arr or not L.CFArrayGetCount(arr):
            return 0, "", ""
        d = L.CFArrayGetValueAtIndex(arr, 0)
        return int(dict_get(d, "kCGWindowOwnerPID") or 0), dict_get(d, "kCGWindowOwnerName") or "", dict_get(d, "kCGWindowName") or ""


def window_pid(hwnd) -> int:
    """窗口号 → 进程号；窗口已经关了 → 0。"""
    return _window_info(hwnd)[0]


def visible_frame(x: int, y: int):
    """(x,y) 所在屏幕去掉菜单栏和程序坞之后的可用区域 (左,上,右,下)。最大化窗口用。"""
    rects = [r for _id, r in displays()]
    if not rects:
        raise Unavailable("现在没有点亮的显示器，没法调整窗口。")
    main_h = rects[0][3] - rects[0][1]
    hit = next((r for r in rects if r[0] <= x < r[2] and r[1] <= y < r[3]), rects[0])
    for full, usable in _nsscreen_frames():
        # AppKit 的坐标以主屏**左下角**为原点、y 向上，换成我们的左上角口径再比
        top = main_h - (full.y + full.h)
        if (round(full.x), round(top)) == hit[:2]:
            t = main_h - (usable.y + usable.h)
            return (round(usable.x), round(t), round(usable.x + usable.w), round(t + usable.h))
    return (hit[0], hit[1] + 25, hit[2], hit[3])   # 取不到就只让开菜单栏


def _nsscreen_frames():
    """[(整屏, 可用区)]，来自 NSScreen。任何一步取不到都返回空表，由调用方退回保守值。"""
    try:
        C.CDLL(_FW % ("AppKit", "AppKit"))
        objc = C.CDLL("/usr/lib/libobjc.A.dylib")
        objc.objc_getClass.restype, objc.objc_getClass.argtypes = _P, [C.c_char_p]
        objc.sel_registerName.restype, objc.sel_registerName.argtypes = _P, [C.c_char_p]
        send = C.CFUNCTYPE(_P, _P, _P)(("objc_msgSend", objc))
        send_i = C.CFUNCTYPE(_P, _P, _P, C.c_ulong)(("objc_msgSend", objc))
        count = C.CFUNCTYPE(C.c_ulong, _P, _P)(("objc_msgSend", objc))
        if os.uname().machine == "arm64":
            rect_of = C.CFUNCTYPE(CGRect, _P, _P)(("objc_msgSend", objc))
        else:   # x86_64 上返回大结构体要走 _stret，第一个参数是接收结果的地址
            stret = C.CFUNCTYPE(None, C.POINTER(CGRect), _P, _P)(("objc_msgSend_stret", objc))

            def rect_of(obj, sel_):
                r = CGRect()
                stret(C.byref(r), obj, sel_)
                return r
        sel = lambda n: objc.sel_registerName(n)  # noqa: E731
        pool = send(send(objc.objc_getClass(b"NSAutoreleasePool"), sel(b"alloc")), sel(b"init"))
        try:
            screens = send(objc.objc_getClass(b"NSScreen"), sel(b"screens"))
            return [(rect_of(s, sel(b"frame")), rect_of(s, sel(b"visibleFrame")))
                    for s in (send_i(screens, sel(b"objectAtIndex:"), i) for i in range(count(screens, sel(b"count"))))]
        finally:
            send(pool, sel(b"drain"))
    except Exception:  # noqa: BLE001 可用区只影响最大化时贴不贴程序坞，取不到有保守退路
        return []


# ───────────────────────────── 截屏 ─────────────────────────────
def _screencapture(args, out_file) -> None:
    """调系统自带的截屏命令（-x 不出快门声）。失败 → Unavailable，不把英文命令行甩给用户。"""
    try:
        subprocess.run(["/usr/sbin/screencapture", "-x", "-t", "png", *args, out_file],
                       capture_output=True, timeout=20, check=True)
    except (OSError, subprocess.SubprocessError) as e:
        raise Unavailable("系统截屏命令没有成功（%s），请稍后再试。" % type(e).__name__) from e
    if not os.path.exists(out_file) or os.path.getsize(out_file) == 0:
        raise Unavailable("系统截屏命令没有产出图片，请稍后再试。")


def capture(region=None):
    """截屏并缩回点尺寸，返回 PIL 图。region=(左,上,右,下) 用全局点坐标；不给就截整块虚拟桌面（所有显示器拼成一张）。"""
    from PIL import Image
    blocked = session_problem() or permission_problem("screen")
    if blocked:
        raise Unavailable(blocked)
    screens = displays()
    if not screens:
        raise Unavailable("显示器现在是关着的（休眠），截不到画面。动一下鼠标点亮屏幕再试。")
    with tempfile.TemporaryDirectory(prefix="owl-shot-") as tmp:
        if region:
            l, t, r, b = (int(v) for v in region)
            f = os.path.join(tmp, "r.png")
            _screencapture(["-R%d,%d,%d,%d" % (l, t, r - l, b - t)], f)
            return _to_points(Image.open(f), (r - l, b - t))
        shots = []
        for i, (_id, rect) in enumerate(screens, 1):
            f = os.path.join(tmp, "d%d.png" % i)
            _screencapture(["-D", str(i)], f)
            shots.append((rect, Image.open(f)))
        return stitch(shots)


def _to_points(img, size):
    from PIL import Image
    img.load()
    img = img.convert("RGB")
    return img if img.size == tuple(size) else img.resize(tuple(size), Image.Resampling.LANCZOS)


def stitch(shots):
    """[(点坐标矩形, 该屏原图)] → 一张与虚拟桌面同尺寸的图（空档填黑）。

    图和矩形的长宽比对不上，说明「第几块屏」认错了——宁可报错，也不能把 A 屏的画面贴到 B 屏的位置让人点错地方。"""
    from PIL import Image
    from .cscreen import compute_virtual_bounds
    left, top, w, h = compute_virtual_bounds([r for r, _img in shots])
    canvas = Image.new("RGB", (w, h))
    for (l, t, r, b), img in shots:
        want, got = (r - l) / (b - t), img.size[0] / max(1, img.size[1])
        if abs(want - got) > 0.02 * want:
            raise Unavailable("多块显示器的截图和屏幕排列对不上，这次没有采用。请重新截一次；仍不行就只留一块屏再试。")
        canvas.paste(_to_points(img, (r - l, b - t)), (l - left, t - top))
    return canvas


# ───────────────────────────── 其余能力转到各自的文件 ─────────────────────────────
def elements(hwnd, max_nodes: int = 4000):
    """窗口里的控件（UIA 同形的原始项）。返回 (列表, 取不到的原因)。"""
    from . import desktop_mac_ax
    return desktop_mac_ax.elements(hwnd, max_nodes)


def probe_point(x, y):
    from . import desktop_mac_ax
    return desktop_mac_ax.probe_point(x, y)


def probe_focus():
    from . import desktop_mac_ax
    return desktop_mac_ax.probe_focus()


def make_sink():
    from .desktop_mac_input import MacSink
    return MacSink()


def panic_api():
    from . import desktop_mac_events
    return desktop_mac_events.PanicTap()


def panic_problem() -> str:
    return input_problem()


def keys_blocked() -> bool:
    """系统正挡着按键，而且就是最前面这个程序开的（焦点停在它的密码框里）。"""
    pid = session_state()["secure_pid"]
    return bool(pid) and foreground().get("pid") == pid


def make_recorder_source():
    from . import desktop_mac_events
    return desktop_mac_events.RecorderTap()


def record_problem() -> str:
    from . import desktop_mac_events
    return session_problem() or desktop_mac_events.record_problem()


def ime_open():
    from . import desktop_mac_events
    return desktop_mac_events.ime_open()
