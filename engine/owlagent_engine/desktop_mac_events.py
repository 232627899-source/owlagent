# -*- coding: utf-8 -*-
"""操作电脑·macOS 事件监听：全局急停热键（PanicTap）和 RPA 录制的鼠标键盘来源（RecorderTap）。

两者都用系统的「事件监听」接口，装在自己的线程和运行循环里：
  · 急停要能把那一下按键吞掉，走可拦截的监听，需要「辅助功能」权限（和点击、打字是同一项）；
  · 录制只看不拦，走只读监听，需要「输入监控」权限；没有它但有辅助功能权限时也录得了。
装之前必须先查权限：没权限时去装，系统会直接弹授权窗，还可能装上一个收不到任何东西的空监听。
系统觉得监听程序太慢时会把它停掉，并发一个通知——收到就立刻重新启用，否则急停会悄悄失灵。
"""
from __future__ import annotations

import ctypes as C
import queue
import threading
import time

from . import chotkey, cinput, desktop_mac as M
from .desktop_mac_input import _VK_TO_MAC, _tis
from .desktop_port import Unavailable

_P = C.c_void_p
_CALLBACK = C.CFUNCTYPE(_P, _P, C.c_uint32, _P, _P)
_LEFT_DOWN, _RIGHT_DOWN, _OTHER_DOWN, _KEY_DOWN = 1, 3, 25, 10
_DISABLED = (0xFFFFFFFE, 0xFFFFFFFF)      # 超时被停 / 被用户输入停
_F_CLICK_STATE, _F_AUTOREPEAT, _F_KEYCODE = 1, 8, 9
_SHIFT, _CTRL, _ALT, _CMD = 0x20000, 0x40000, 0x80000, 0x100000
# Control 要记成 control：回放时 ctrl+a 会按「通用写法」换成 Command+A（见 desktop_port.adapt_hotkey），而用户当时按的就是 Control
_MODS = ((_CTRL, "control"), (_ALT, "alt"), (_SHIFT, "shift"), (_CMD, "cmd"))
_ESC = 53


class _Tap:
    """一个事件监听：open() 在当前线程的运行循环上装好，pump() 转一小段，close() 拆掉。on_event(类型, 事件) 返回 True＝吞掉。"""

    def __init__(self, types, on_event, listen_only: bool):
        self._mask = sum(1 << t for t in types)
        self._on_event = on_event
        self._listen_only = listen_only
        self._tap = self._source = self._loop = None
        self._cb = _CALLBACK(self._call)      # 必须留住引用，被回收后系统再回调就崩

    def _call(self, _proxy, kind, event, _ref):
        if kind in _DISABLED:
            M.libs().CGEventTapEnable(self._tap, True)
            return event
        try:
            return None if self._on_event(kind, event) else event
        except Exception:  # noqa: BLE001 回调里绝不能抛：抛出去这个按键就丢了
            return event

    def open(self) -> bool:
        L = M.libs()
        self._tap = L.CGEventTapCreate(1, 0, 1 if self._listen_only else 0, self._mask, C.cast(self._cb, _P), None)
        if not self._tap:
            return False
        self._source = L.CFMachPortCreateRunLoopSource(None, self._tap, 0)
        self._loop = L.CFRunLoopGetCurrent()
        L.CFRunLoopAddSource(self._loop, self._source, L.kCFRunLoopCommonModes)
        L.CGEventTapEnable(self._tap, True)
        return True

    def pump(self, seconds: float) -> None:
        L = M.libs()
        L.CFRunLoopRunInMode(L.kCFRunLoopDefaultMode, seconds, True)

    def wake(self) -> None:
        """别的线程叫醒 pump（系统保证这个调用跨线程安全）。"""
        if self._loop:
            M.libs().CFRunLoopStop(self._loop)

    def close(self) -> None:
        L = M.libs()
        if self._tap:
            L.CGEventTapEnable(self._tap, False)
            L.CFMachPortInvalidate(self._tap)
        for ref in (self._source, self._tap):
            if ref:
                L.CFRelease(ref)
        self._tap = self._source = self._loop = None


class PanicTap:
    """Control+Option+Esc 急停。方法名和 chotkey 的 Windows 接口一致，监听线程的骨架完全共用。"""

    def __init__(self):
        self._pressed = 0
        self._quit = threading.Event()
        self._tap = _Tap([_KEY_DOWN], self._on_event, listen_only=False)

    def _on_event(self, kind, event) -> bool:
        L = M.libs()
        flags = L.CGEventGetFlags(event)
        hit = (kind == _KEY_DOWN and L.CGEventGetIntegerValueField(event, _F_KEYCODE) == _ESC
               and flags & _CTRL and flags & _ALT and not flags & _CMD)   # 带 Command 的是系统的「强制退出」，不碰
        if hit and not L.CGEventGetIntegerValueField(event, _F_AUTOREPEAT):
            self._pressed += 1
        return bool(hit)

    def current_thread_id(self):
        return threading.get_ident()

    def ensure_queue(self):
        pass

    def register_hotkey(self) -> bool:
        return self._tap.open()

    def get_message(self):
        while not self._quit.is_set():
            if self._pressed:
                self._pressed -= 1
                return (chotkey._WM_HOTKEY, chotkey._HOTKEY_ID)
            self._tap.pump(0.5)
        return None

    def unregister_hotkey(self):
        self._tap.close()

    def post_quit(self, _tid):
        self._quit.set()
        self._tap.wake()


# ───────────────────────────── 录制 ─────────────────────────────
_NAME_OF_VK = {vk: name for name, vk in cinput._KEY_VK.items()}
_NAME_OF_CODE = {code: _NAME_OF_VK.get(vk) or chr(vk).lower() for vk, code in _VK_TO_MAC.items()
                 if vk in _NAME_OF_VK or 0x30 <= vk <= 0x5A}


def record_problem() -> str:
    """现在能不能录；能 → 空串。"""
    p = M.permissions()
    return "" if p["input_monitoring"] or p["accessibility"] else M.permission_problem("input_monitoring")


class RecorderTap:
    """录制用的事件来源。start() 起线程；poll() 取走这段时间里的事件；stop() 拆掉。

    监听线程只管把事件放进队列，认控件、截图这些慢活在录制主循环里做，所以再慢也不会漏键。
    事件形状（X11 那边一样）：{"k":"down","button","x","y","t"}
                          / {"k":"key","name","char","mods":[…],"t"}；t 是毫秒时间戳。"""

    def __init__(self):
        self._q = queue.SimpleQueue()
        self._quit = threading.Event()
        self._thread = None
        self._tap = None

    def _on_event(self, kind, event) -> bool:
        L, t = M.libs(), int(time.time() * 1000)
        if kind == _KEY_DOWN:
            if L.CGEventGetIntegerValueField(event, _F_AUTOREPEAT):
                return False
            flags, buf, n = L.CGEventGetFlags(event), (C.c_uint16 * 8)(), C.c_ulong()
            L.CGEventKeyboardGetUnicodeString(event, 8, C.byref(n), buf)
            char = bytes(buf)[:n.value * 2].decode("utf-16-le", "ignore")
            self._q.put({"k": "key", "char": char if char.isprintable() else "", "t": t,
                         "name": _NAME_OF_CODE.get(L.CGEventGetIntegerValueField(event, _F_KEYCODE), ""),
                         "mods": [name for bit, name in _MODS if flags & bit]})
        else:
            p = L.CGEventGetLocation(event)
            self._q.put({"k": "down", "x": round(p.x), "y": round(p.y), "t": t,
                         "button": {_LEFT_DOWN: "left", _RIGHT_DOWN: "right"}.get(kind, "middle")})
        return False

    def start(self) -> None:
        why = M.session_problem() or record_problem()
        if why:
            raise Unavailable(why)
        ready, state = threading.Event(), {"ok": False}
        listen_only = M.permissions()["input_monitoring"]

        def run():
            tap = _Tap([_LEFT_DOWN, _RIGHT_DOWN, _OTHER_DOWN, _KEY_DOWN], self._on_event, listen_only)
            self._tap = tap
            state["ok"] = tap.open()
            ready.set()
            try:
                while state["ok"] and not self._quit.is_set():
                    tap.pump(0.5)
            finally:
                tap.close()

        self._thread = threading.Thread(target=run, name="owlagent-rpa-record", daemon=True)
        self._thread.start()
        ready.wait(3.0)
        if not state["ok"]:
            raise Unavailable("系统没有允许录制鼠标和键盘。请在 系统设置 → 隐私与安全性 → 输入监控 里重新勾选一次，然后重启 OwlAgent 再试。")

    def poll(self) -> list:
        out = []
        while True:
            try:
                out.append(self._q.get_nowait())
            except queue.Empty:
                return out

    def stop(self) -> None:
        self._quit.set()
        if self._tap:
            self._tap.wake()
        if self._thread:
            self._thread.join(2.0)


_ime_cache = {"at": -10.0, "open": None}


def ime_open():
    """当前是不是中文输入法。查一次约几十毫秒，两秒内不重复查；查不到 → None。"""
    now = time.monotonic()
    if now - _ime_cache["at"] > 2.0:
        kind = _tis("current").partition(" ")[0]
        _ime_cache.update(at=now, open=(kind == "ime") if kind else None)
    return _ime_cache["open"]
