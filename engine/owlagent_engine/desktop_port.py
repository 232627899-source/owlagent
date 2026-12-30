# -*- coding: utf-8 -*-
"""操作电脑·平台分流（desktop_port）：macOS / Linux 的看屏幕、动鼠标键盘、认控件、录制、急停都从这里找后端。

Windows 走原来的代码，这里只替它回答「现在是不是锁着屏」。非 Windows 的几个既有模块（cscreen / celementenum / cexec / chotkey / rpa.capture）
保留原函数名，只在自己的非 Windows 分支里调 `native()` 拿到的后端模块：
  · macOS → desktop_mac；  · Linux 的 X11 会话 → desktop_linux；  · Wayland / 没有图形桌面 → 同在 desktop_linux，按会话如实拒绝。

后端给不出结果时一律说清原因（`Unavailable` 或「(值, 原因)」），调用方不许把「没权限 / 不支持」说成「没有」。
"""
from __future__ import annotations

import sys


class Unavailable(RuntimeError):
    """这件事在当前系统 / 权限 / 会话下做不了。str(e) 就是可以直接给用户看的中文原因和办法。"""


def platform_key() -> str:
    """'win' / 'mac' / 'linux' / 'other'。测试替换这一个函数就能换平台。"""
    if not sys.platform.startswith(("win", "darwin", "linux")):
        return "other"
    from . import platforminfo  # 「这是什么系统」只有那一处真源

    return {"windows": "win", "macos": "mac", "linux": "linux"}[platforminfo.system()]


def native():
    """当前平台的后端模块；Windows 与不支持的系统返回 None。"""
    key = platform_key()
    if key == "mac":
        from . import desktop_mac
        return desktop_mac
    if key == "linux":
        from . import desktop_linux
        return desktop_linux
    return None


def unsupported_reason() -> str:
    return "当前系统（%s）不支持操作电脑，只支持 Windows、macOS 和 Linux 的 X11 桌面。" % sys.platform


# ───────────────────────────── 权限说明（macOS 三项；文案只此一份，状态接口与报错共用） ─────────────────────────────
_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?"
PERMISSIONS = {
    "accessibility": {
        "label": "辅助功能", "pane": _SETTINGS_URL + "Privacy_Accessibility",
        "affects": "点击、打字、按快捷键、认控件、切换窗口、全局急停热键",
    },
    "screen": {
        "label": "录屏与系统录音（旧版系统叫「屏幕录制」）", "pane": _SETTINGS_URL + "Privacy_ScreenCapture",
        "affects": "看屏幕、录制时的截图留证、读到别的程序的窗口标题",
    },
    "input_monitoring": {
        "label": "输入监控", "pane": _SETTINGS_URL + "Privacy_ListenEvent",
        "affects": "RPA 录制时记录鼠标和键盘",
    },
}


def permission_hint(name: str, app=("", "")) -> str:
    """缺某项 macOS 权限时给用户看的完整说明：缺什么、影响什么、去哪开、授权给谁。app=(名字, 路径)。"""
    p = PERMISSIONS[name]
    who = app[0] or "启动 OwlAgent 的那个程序"
    where = "；列表里没有就点「+」添加：%s" % app[1] if app[1] else ""
    return ("macOS 还没有给「%s」开“%s”权限，所以现在不能%s。请打开 系统设置 → 隐私与安全性 → %s，"
            "把「%s」的开关打开%s，然后重启 OwlAgent 再试。" % (who, p["label"], _affects_verb(name), p["label"], who, where))


def _affects_verb(name: str) -> str:
    return {"accessibility": "点击、打字、按键和认控件", "screen": "看屏幕（截屏）",
            "input_monitoring": "录制鼠标和键盘"}[name]


# ───────────────────────────── Windows：现在动不动得了手 ─────────────────────────────
_WIN_LOCKED = "电脑锁着，或正停在管理员确认界面，现在动不了鼠标键盘。请解锁后再试。"
_DESKTOP_SWITCHDESKTOP = 0x0100


def windows_session_problem() -> str:
    """锁屏、管理员确认界面都在另一个桌面上，普通程序打不开它，借此判断。能动手、或者查不出来 → 空串（查不出来绝不拦）。"""
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32")
        user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        user32.OpenInputDesktop.restype = wintypes.HANDLE       # 不设的话 64 位下句柄会被截断
        user32.CloseDesktop.argtypes = [wintypes.HANDLE]
        desk = user32.OpenInputDesktop(0, False, _DESKTOP_SWITCHDESKTOP)
        if not desk:
            return _WIN_LOCKED
        user32.CloseDesktop(desk)
    except Exception:  # noqa: BLE001
        pass
    return ""


# ───────────────────────────── 桌面能力状态（给 RPA 面板和命令行看；只查询、不弹窗、不改设置） ─────────────────────────────
def status() -> dict:
    """返回 {platform, session, ready:{see, act, elements, record, panic}, permissions:[…], problems:[…], authorize_app}。
    ready 里每项是 {"ok": bool, "reason": 中文原因}。查询过程绝不触发系统授权弹窗。"""
    key = platform_key()
    if key == "win":
        why = windows_session_problem()
        return {"platform": "win", "session": "windows", "permissions": [], "problems": [why] if why else [], "authorize_app": "",
                "ready": {k: {"ok": not r, "reason": r}
                          for k, r in (("see", ""), ("act", why), ("elements", ""), ("record", why), ("panic", ""))}}
    nat = native()
    if nat is None:
        r = {"ok": False, "reason": unsupported_reason()}
        return {"platform": "other", "session": "", "permissions": [], "problems": [r["reason"]], "authorize_app": "",
                "ready": {k: dict(r) for k in ("see", "act", "elements", "record", "panic")}}
    return nat.status()


def request_permission(name: str) -> dict:
    """用户点了「去授权」才调：让系统登记并弹出授权提示，再打开对应的设置页。只有 macOS 有这一步。"""
    if name not in PERMISSIONS:
        return {"ok": False, "error": "没有这项权限：%s" % name}
    if platform_key() != "mac":
        return {"ok": False, "error": "只有 macOS 需要单独授权，这台电脑不用。"}
    return native().request_permission(name)


# ───────────────────────────── 快捷键：不同系统的主修饰键不一样 ─────────────────────────────
# 只换这几个各家软件都通用的编辑 / 文件 / 查找组合；不在表里的一律照原样按，绝不悄悄换。
_COMMON_EDIT_KEYS = frozenset("cvxazsfpnotw")
_TERMINAL_HINTS = ("terminal", "终端", "iterm", "kitty", "alacritty", "wezterm", "ghostty", "konsole", "xterm", "warp")


def adapt_hotkey(keys, front_title: str = "", front_process: str = "", platform: str = ""):
    """把另一套系统写法的通用组合换成本机的写法，返回 (实际要按的键, 说明)。说明为空＝没有换。

    规则（工具说明里同样写给模型看）：
      · macOS：`ctrl+c / v / x / a / z / s / f / p / n / o / t / w`（可带 shift）按 Command 执行，因为 Mac 上这些操作用的是 Command；
        真的要按 Mac 键盘上的 Control 键，就写 `control+c`；当前最前面是终端时不换（终端里 Ctrl+C 是中断命令）。
      · Linux：`cmd+…` 同样这几个键按 Ctrl 执行（Mac 上录的流程拿来跑时用得上）。
      · Windows：原样返回。"""
    key = platform or platform_key()
    if key not in ("mac", "linux") or not keys:
        return keys, ""
    raw = "+".join(str(k) for k in keys) if isinstance(keys, (list, tuple, set, frozenset)) else str(keys)
    parts = [p for p in raw.strip().lower().replace("-", "+").replace(" ", "+").split("+") if p]
    mods, rest = [p for p in parts if p in _MOD_WORDS], [p for p in parts if p not in _MOD_WORDS]
    if len(rest) != 1 or rest[0] not in _COMMON_EDIT_KEYS or len(rest[0]) != 1:
        return keys, ""
    others = [m for m in mods if m != "shift"]
    shift = ["shift"] if "shift" in mods else []
    if key == "mac" and others == ["ctrl"]:
        blob = (front_title + "\n" + front_process).lower()
        if any(h in blob for h in _TERMINAL_HINTS):
            return keys, ""
        new = "+".join(["cmd"] + shift + rest)
        return new, ("Mac 上这个操作用的是 Command，已把 %s 按成 %s；要按真正的 Control 键请写 control+%s"
                     % (raw, pretty_combo(new), rest[0]))
    if key == "linux" and others and others[0] in ("cmd", "command", "⌘") and len(others) == 1:
        new = "+".join(["ctrl"] + shift + rest)
        return new, "Linux 没有 Command 键，已把 %s 按成 %s" % (raw, pretty_combo(new))
    return keys, ""


_MOD_WORDS = frozenset({"ctrl", "control", "ctl", "⌃", "shift", "alt", "option", "opt", "⌥",
                        "cmd", "command", "⌘", "apple", "win", "windows", "super", "meta", "os"})


def pretty_combo(combo: str) -> str:
    """'cmd+shift+z' → 'Command+Shift+Z'（给用户看的写法）。"""
    names = {"cmd": "Command", "ctrl": "Ctrl", "shift": "Shift", "alt": "Alt", "win": "Win"}
    return "+".join(names.get(p, p.upper() if len(p) == 1 else p.capitalize()) for p in str(combo).split("+"))


def primary_modifier(platform: str = "") -> str:
    """复制 / 粘贴 / 查找这类组合用的主修饰键：macOS 是 cmd，其余是 ctrl。"""
    return "cmd" if (platform or platform_key()) == "mac" else "ctrl"
