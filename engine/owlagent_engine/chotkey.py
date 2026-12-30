# -*- coding: utf-8 -*-
"""篇19 操作电脑·全局急停热键（chotkey）——纯 ctypes / Win32，无新依赖。

为什么要它：操作电脑「真动手」时，键盘焦点在**被操作的那个程序**上、不在浏览器标签里，
所以网页上的「停止生成」按钮得先切回浏览器才点得到——真出事时这一下切换就嫌慢。
本模块在**系统级**注册一个全局热键（默认 Ctrl+Alt+Esc），无论焦点在哪个程序、按下即触发回调；
回调把 csafety 的急停旗标竖起来，真按路径（crun 闸三：动手前再查急停 + cexec 逐步再查）下一关即收手。

设计要点（与 cexec.Win32Sink 同一套 ctypes，绝不引入任何第三方包）：
- 后台**守护线程**跑 RegisterHotKey + GetMessage 消息循环（RegisterHotKey 要求注册线程自己有消息队列）。
- 只在「操作电脑·动手」那半被授予的**这一回合**里武装；回合结束即拆除（PostThreadMessage WM_QUIT → 线程退出 → UnregisterHotKey）。
- **macOS / Linux**：按键监听分别在 desktop_mac_events.PanicTap、desktop_linux_input.PanicKeys，监听线程的骨架共用下面这一份。
- **只听不占**：同一组热键全系统只能注册一次。对话和流程同时在动手时，后来的那个引擎注册不上，改成轮询按键，两边都停得下来。
- **优雅降级**：装不上（缺权限 / 会话不支持）→ 返回 ok=False、reason 写明原因的句柄，绝不抛、绝不连累正常对话；
  没装上时 `panic_hint()` 会改口让用户点网页上的停止，不再让人去按一个没反应的热键。
- **可测**：所有 Win32 原语收在一个可注入的 api 对象里；门禁脱机注入假 api 即可确定性地测监听循环（按下触发回调、退出干净拆除），
  真 Windows 绑定另由真机冒烟验。
"""
from __future__ import annotations

import threading

from . import desktop_port

# 默认组合：Ctrl+Alt+Esc。三键同按、日常几乎不会误触；不碰系统保留键
#   （Ctrl+Alt+Del 系统保留、Ctrl+Shift+Esc 是任务管理器，都不用）。MOD_NOREPEAT 防长按狂触发。
PANIC_COMBO_TEXT = "Ctrl+Alt+Esc"

_MOD_ALT = 0x0001
_MOD_CONTROL = 0x0002
_MOD_SHIFT = 0x0004
_MOD_NOREPEAT = 0x4000
_VK_ESCAPE = 0x1B
_WM_HOTKEY = 0x0312
_WM_QUIT = 0x0012
_HOTKEY_ID = 0xB0B0  # 本进程内唯一即可

# 默认热键的修饰位与虚拟键码（Ctrl+Alt+Esc）。
_DEFAULT_MODS = _MOD_CONTROL | _MOD_ALT | _MOD_NOREPEAT
_DEFAULT_VK = _VK_ESCAPE
_LISTEN_GAP = 0.02       # 秒：旁听时隔多久看一次
_ALREADY_REGISTERED = 1409   # 系统错误码：这组热键已经有人注册了


# 最近一次安装的结果（ok=None＝这个进程还没装过）。给确认卡和提示文案用。
_LAST = {"ok": None, "reason": "", "note": ""}

_LISTEN_NOTE = "这组热键已被占用，多半是另一个 OwlAgent 任务也在操作电脑，这次改成旁听按键。前台是管理员程序时可能听不到，那时请点网页上的「停止」"


def combo_text() -> str:
    """当前系统键盘上的叫法。PANIC_COMBO_TEXT 是固定的规范写法，给用户看的一律用这个。"""
    return "Control+Option+Esc" if desktop_port.platform_key() == "mac" else PANIC_COMBO_TEXT


def panic_hint() -> str:
    """「怎么急停」那半句话：热键装上了就教按热键，没装上就如实说、改指网页上的停止按钮。"""
    if _LAST["ok"] is False:
        return "全局急停热键这次没有装上（%s），要停请点网页上的「停止」" % _LAST["reason"].rstrip("。")
    return "操作期间随时按 %s 可全局急停" % combo_text() + ("。" + _LAST["note"] if _LAST["note"] else "")


class _PanicHotkey:
    """安装句柄：.ok（是否真装上）、.reason（没装上的原因）、.note（装上了但有要交代的）、.combo（人话组合，给提示用）、.uninstall()（幂等、绝不抛）。"""

    def __init__(self, ok: bool, combo: str, stop, thread_id=None, reason: str = "", note: str = ""):
        self.ok = bool(ok)
        self.reason = "" if ok else (reason or "这组快捷键可能被别的程序占用了")
        self.note = note if ok else ""
        _LAST.update(ok=self.ok, reason=self.reason, note=self.note)
        self.combo = combo
        self._stop = stop
        self._thread_id = thread_id  # 真机冒烟/门禁用：可往该线程投递合成 WM_HOTKEY
        self._done = False

    def uninstall(self) -> None:
        if self._done:
            return
        self._done = True
        try:
            if self._stop:
                self._stop()
        except Exception:  # noqa: BLE001 拆除绝不抛，连累不到对话收尾
            pass


def _spawn_listener(on_press, *, api):
    """启动监听线程；返回 (ok, stop_fn, thread_id)。

    线程体：建消息队列 → RegisterHotKey → 通知就绪 → GetMessage 循环
            → 收到 WM_HOTKEY 调 on_press（回调抛错只吞不停循环）→ 收到 WM_QUIT/结束退出
            → **无论如何** finally 里 UnregisterHotKey。
    api 收口全部 Win32 原语，门禁注入假的即可脱机确定性测。"""
    ready = threading.Event()
    state = {"ok": False, "tid": None}

    def run():
        try:
            state["tid"] = api.current_thread_id()
            api.ensure_queue()            # 先逼出线程消息队列，保证之后 PostThreadMessage 投得进（防竞态丢 WM_QUIT）
            state["ok"] = bool(api.register_hotkey())
        except Exception:  # noqa: BLE001
            state["ok"] = False
        finally:
            ready.set()                   # 成功失败都放行安装方，绝不干等
        if not state["ok"]:
            return
        try:
            while True:
                msg = api.get_message()   # 阻塞取一条；None＝WM_QUIT/结束
                if msg is None:
                    break
                kind, _wparam = msg
                if kind == _WM_HOTKEY:
                    try:
                        on_press()
                    except Exception:  # noqa: BLE001 回调抛错绝不掀翻监听线程
                        pass
        finally:
            try:
                api.unregister_hotkey()
            except Exception:  # noqa: BLE001
                pass

    t = threading.Thread(target=run, name="owlagent-operate-panic", daemon=True)
    t.start()
    ready.wait(timeout=2.0)

    def stop():
        tid = state["tid"]
        if tid is not None:
            try:
                api.post_quit(tid)        # 让该线程的 GetMessage 返回 0 → 退出循环 → 拆热键
            except Exception:  # noqa: BLE001
                pass
        t.join(timeout=2.0)

    return state["ok"], stop, state["tid"]


def _real_api():
    """真 Win32 原语（ctypes，与 cexec.Win32Sink 同一套；显式 argtypes/restype 防 64 位指针截断）。"""
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    class _MSG(ctypes.Structure):
        _fields_ = [
            ("hwnd", wintypes.HWND),
            ("message", wintypes.UINT),
            ("wParam", ctypes.c_size_t),
            ("lParam", ctypes.c_ssize_t),
            ("time", wintypes.DWORD),
            ("pt_x", wintypes.LONG),
            ("pt_y", wintypes.LONG),
        ]

    user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
    user32.RegisterHotKey.restype = wintypes.BOOL
    user32.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.UnregisterHotKey.restype = wintypes.BOOL
    user32.GetMessageW.argtypes = [ctypes.POINTER(_MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.GetMessageW.restype = ctypes.c_int
    user32.PeekMessageW.argtypes = [ctypes.POINTER(_MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
    user32.PeekMessageW.restype = wintypes.BOOL
    user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
    user32.PostThreadMessageW.restype = wintypes.BOOL
    user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
    user32.GetAsyncKeyState.restype = ctypes.c_short
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD

    _msg = _MSG()

    class _RealAPI:
        note = ""                  # 非空＝没注册上，在轮询按键
        reason = ""                # 没装上的原因

        def __init__(self):
            self._quit = threading.Event()
            self._held = True      # 开始旁听时就按着的不算一次新的按下

        def current_thread_id(self):
            return int(kernel32.GetCurrentThreadId())

        def ensure_queue(self):
            # PeekMessage(PM_NOREMOVE=0) 强制为本线程建消息队列，保证随后 PostThreadMessage 投得进。
            user32.PeekMessageW(ctypes.byref(_msg), None, 0, 0, 0)

        def register_hotkey(self):
            if user32.RegisterHotKey(None, _HOTKEY_ID, _DEFAULT_MODS, _DEFAULT_VK):
                return True
            code = ctypes.get_last_error()
            if code == _ALREADY_REGISTERED:
                self.note = _LISTEN_NOTE
                return True
            self.reason = "系统没有接受这组热键，错误码 %d" % code      # 别的原因：旁听多半也听不到，不能说装上了
            return False

        def _heard(self):
            """旁听：三个键从没有同时按着变成同时按着，算按了一次。"""
            down = all(user32.GetAsyncKeyState(vk) & 0x8000 for vk in (0x11, 0x12, _DEFAULT_VK))
            fired, self._held = down and not self._held, down
            return fired

        def get_message(self):
            if self.note:
                while not self._quit.wait(_LISTEN_GAP):
                    if self._heard():
                        return (_WM_HOTKEY, _HOTKEY_ID)
                return None
            r = user32.GetMessageW(ctypes.byref(_msg), None, 0, 0)
            if r == 0 or r == -1:          # 0＝WM_QUIT，-1＝错误：都收手
                return None
            return (int(_msg.message), int(_msg.wParam))

        def unregister_hotkey(self):
            if not self.note:
                user32.UnregisterHotKey(None, _HOTKEY_ID)

        def post_quit(self, tid):
            self._quit.set()
            user32.PostThreadMessageW(int(tid), _WM_QUIT, 0, 0)

        def post_hotkey(self, tid):        # 真机冒烟：合成一次按下（无需真敲键，也不惊动系统）
            user32.PostThreadMessageW(int(tid), _WM_HOTKEY, _HOTKEY_ID, 0)

    return _RealAPI()


def install_panic_hotkey(on_press, *, api=None) -> _PanicHotkey:
    """武装全局急停热键（默认 Ctrl+Alt+Esc），返回安装句柄。

    on_press：按下时在监听线程里被调用（通常 = 把 csafety 急停旗标竖起来）。
    api：仅测试注入；缺省按系统取（Windows 注册热键，macOS / Linux 监听按键；用不了就 ok=False 并写明原因）。
    任何异常都收敛成「没装上」的句柄，绝不抛——操作电脑的主路绝不能被一个可选保险栓拖垮。"""
    combo = combo_text()
    if api is None:
        try:
            nat = desktop_port.native()
            if nat is not None:
                why = nat.panic_problem()
                if why:
                    return _PanicHotkey(False, combo, None, reason=why)
                api = nat.panic_api()
            elif desktop_port.platform_key() == "win":
                api = _real_api()
            else:
                return _PanicHotkey(False, combo, None, reason=desktop_port.unsupported_reason())
        except Exception as e:  # noqa: BLE001
            return _PanicHotkey(False, combo, None, reason=str(e))
    try:
        ok, stop, tid = _spawn_listener(on_press, api=api)
    except Exception as e:  # noqa: BLE001
        return _PanicHotkey(False, combo, None, reason=str(e))
    return _PanicHotkey(ok, combo, stop, thread_id=tid, reason=getattr(api, "reason", ""), note=getattr(api, "note", ""))
