# -*- coding: utf-8 -*-
"""操作电脑·macOS 执行层（MacSink）：真的移动鼠标、点击、滚动、按键、打字、切窗口、开软件。

和 Windows 那边接口一样，上游（解析、安全闸、确认、急停）一步不改。几处 macOS 特有的做法：
  · 动手前先查权限和锁屏。系统对没授权的程序是**静默丢弃**按键，不查就会回「已完成」、其实什么都没发生。
  · 每个键盘事件都自己写明当下按着哪些修饰键，不靠系统推断。
  · 双击的第二下要标「这是第 2 下」，否则程序只当成两次单击；按着左键移动要发「拖动」事件，而且中间要有过程点。
  · 打字直接发送文字本身，不按键盘布局换算，中文和表情原样进去。开着中文输入法时英文数字会被它截走，
    所以这种情况先临时切到英文键盘，打完再切回来；切不过去就如实报错，不硬打。
"""
from __future__ import annotations

import ctypes as C
import os
import subprocess
import sys
import time

from . import cinput, desktop_mac as M
from .cexec import Sink, _PressBook, _utf16_units, _WindowOps
from .desktop_port import Unavailable

# Windows 虚拟键码 → macOS 键码（按键位，不是按字符；和系统键盘布局无关的功能键、修饰键在前）。
_VK_TO_MAC = {
    0x11: 59, 0x10: 56, 0x12: 58, 0x5B: 55, cinput.VK_CMD: 55, 0x14: 57,
    0x0D: 36, 0x1B: 53, 0x20: 49, 0x09: 48, 0x08: 51, 0x2E: 117, 0x24: 115, 0x23: 119, 0x21: 116, 0x22: 121,
    0x25: 123, 0x27: 124, 0x28: 125, 0x26: 126, 0x2D: 114,
    0xBB: 24, 0xBD: 27, 0xDB: 33, 0xDD: 30, 0xDC: 42, 0xBA: 41, 0xDE: 39, 0xBC: 43, 0xBE: 47, 0xBF: 44, 0xC0: 50,
}
_VK_TO_MAC.update(dict(zip(range(0x70, 0x84), (122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111,
                                                105, 107, 113, 106, 64, 79, 80, 90))))           # F1..F20
_VK_TO_MAC.update(dict(zip(b"ABCDEFGHIJKLMNOPQRSTUVWXYZ", (0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12,
                                                           15, 1, 17, 32, 9, 13, 7, 16, 6))))
_VK_TO_MAC.update(dict(zip(b"0123456789", (29, 18, 19, 20, 21, 23, 22, 26, 28, 25))))

# 修饰键键码 → 事件标志位
_FLAG_OF = {59: 0x40000, 56: 0x20000, 58: 0x80000, 55: 0x100000}
_KEY_OWN_FLAGS = 0x00200000 | 0x00800000   # 方向键 / F 键自带的「小键盘区」「功能键」标志，要留着

# 鼠标键 → (按下, 抬起, 拖动, 键号)
_BUTTONS = {"left": (1, 2, 6, 0), "right": (3, 4, 7, 1), "middle": (25, 26, 27, 2)}
_MOVED, _CLICK_STATE = 5, 1
_HID_TAP = 0
_LINES_PER_NOTCH = 3            # 滚轮一格走三行，和 Windows、X11 的缺省手感一致
_DOUBLE_CLICK_SECONDS = 0.5
_KEY_GAP = 0.006                # 两次按键之间留一点空，太密时有的程序会丢字
_DRAG_STEPS = 12


def _tis(*args) -> str:
    """查 / 切输入法。系统规定这组接口只能在主线程调，否则直接崩进程，所以放到一个短命的子进程里做。"""
    helper = os.path.join(os.path.dirname(os.path.abspath(__file__)), "desktop_mac_tis.py")
    try:
        r = subprocess.run([sys.executable, "-I", helper, *args], capture_output=True, text=True, timeout=6, check=False)
    except (OSError, subprocess.SubprocessError):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


class MacSink(_WindowOps, _PressBook, Sink):
    """真发到 macOS。做不到一律抛 Unavailable（中文原因 + 办法），由 run_steps 记成失败。"""

    def __init__(self):
        self._ready = False
        self._src = None
        self._aliases = {}
        self.notes = []
        self._last_click = (None, 0.0, None, 0)   # (键, 时刻, 位置, 第几下)
        self._ime_restore = ""                    # 临时切到英文键盘后，收尾时要切回去的输入法
        self._layout_seen = None                  # 上次确认「没开输入法」的时刻

    # —— 准备与发送 ——
    def _lib(self, lifting=False):
        """第一次真动手前核对权限和会话；之后每一步也再看一眼有没有锁屏（锁屏界面在等密码，绝不能往里打字）。
        lifting＝这一下是抬起：锁着屏也照发。抬起打不出字，拦下来的话按着的键和鼠标会一直留在按下态，解锁后每次点击都带着 Control。"""
        if lifting and self._ready:
            return M.libs()
        why = M.input_problem() if not self._ready else M.session_problem()
        if why:
            raise Unavailable(why)
        if not self._ready:
            self._src = M.libs().CGEventSourceCreate(1)
            self._ready = True
        return M.libs()

    def _post(self, ev, what: str):
        if not ev:
            raise RuntimeError("系统没能生成%s事件" % what)
        with M._Owned(ev) as e:
            M.libs().CGEventPost(_HID_TAP, e)

    def _flags(self) -> int:
        out = 0
        for vk in self._book()["keys"]:
            out |= _FLAG_OF.get(_VK_TO_MAC.get(vk), 0)
        return out

    def _mouse(self, kind: int, x: int, y: int, button: int, click_state: int = 0, lifting=False):
        L = self._lib(lifting)
        ev = L.CGEventCreateMouseEvent(self._src, kind, M.CGPoint(x, y), button)
        if ev:
            if click_state:
                L.CGEventSetIntegerValueField(ev, _CLICK_STATE, click_state)
            L.CGEventSetFlags(ev, self._flags())
        self._post(ev, "鼠标")

    # —— 鼠标 ——
    def move(self, x, y):
        self._lib()
        held = self._book()["buttons"]
        start = M.cursor_pos()
        if held and start:
            _down, _up, dragged, num = _BUTTONS[held[-1]]
            for i in range(1, _DRAG_STEPS + 1):   # 一步跳到终点的话，很多程序认不出这是拖拽
                self._mouse(dragged, round(start[0] + (x - start[0]) * i / _DRAG_STEPS),
                            round(start[1] + (y - start[1]) * i / _DRAG_STEPS), num)
                self._poll_sleep(0.012)
        else:
            self._mouse(_MOVED, int(x), int(y), 0)
        self._confirm_at(int(x), int(y))

    def _confirm_at(self, x, y):
        """发完读回光标位置：系统把事件丢掉时光标不会动，这里就能发现，不会拿错的位置去点。"""
        for _ in range(20):
            p = M.cursor_pos()
            if p and abs(p[0] - x) <= 2 and abs(p[1] - y) <= 2:
                return
            self._poll_sleep(0.01)
        raise RuntimeError("鼠标没有移动到 (%d,%d)，现在停在 %s。可能这个位置在屏幕外，或者有别的程序在控制鼠标" % (x, y, M.cursor_pos()))

    def mouse_down(self, button):
        b = button if button in _BUTTONS else "left"
        self._lib()
        pos, now = M.cursor_pos() or (0, 0), self._poll_now()
        last_b, last_t, last_pos, n = self._last_click
        near = last_pos is not None and abs(last_pos[0] - pos[0]) <= 4 and abs(last_pos[1] - pos[1]) <= 4
        n = n + 1 if (b == last_b and near and now - last_t <= _DOUBLE_CLICK_SECONDS) else 1
        self._last_click = (b, now, pos, n)
        self._mouse(_BUTTONS[b][0], pos[0], pos[1], _BUTTONS[b][3], n)
        self._note_down("buttons", b)

    def mouse_up(self, button):
        b = button if button in _BUTTONS else "left"
        pos = M.cursor_pos() or (0, 0)
        self._mouse(_BUTTONS[b][1], pos[0], pos[1], _BUTTONS[b][3], self._last_click[3] or 1, lifting=True)
        self._note_up("buttons", b)

    def scroll(self, dx, dy):
        L = self._lib()
        # 竖直方向和 Windows 同号（正数＝往上）；水平方向相反（系统里正数＝往左）
        v, h = round(dy / 120 * _LINES_PER_NOTCH), -round(dx / 120 * _LINES_PER_NOTCH)
        self._post(L.CGEventCreateScrollWheelEvent2(self._src, 1, 2, v, h, 0), "滚轮")

    # —— 键盘 ——
    def _key(self, vk, down: bool):
        code = _VK_TO_MAC.get(int(vk))
        if code is None:
            raise Unavailable("Mac 键盘上没有这个键（键码 0x%02X），这一步没有执行。" % int(vk))
        L = self._lib(lifting=not down)
        ev = L.CGEventCreateKeyboardEvent(self._src, code, down)
        if ev:
            own = _FLAG_OF.get(code, 0) if down else 0
            L.CGEventSetFlags(ev, (L.CGEventGetFlags(ev) & _KEY_OWN_FLAGS) | self._flags() | own)
        self._post(ev, "键盘")
        self._poll_sleep(_KEY_GAP)

    def key_down(self, vk):
        self._key(vk, True)
        self._note_down("keys", int(vk))

    def key_up(self, vk):
        self._note_up("keys", int(vk))      # 先划账：抬起事件上的修饰键标志里不该再有它自己
        self._key(vk, False)

    def type_text(self, text):
        s = "" if text is None else str(text)
        L = self._lib()
        self._leave_ime(s)
        for ch in s:
            if self._poll_stopped():
                return
            if ch in "\r\n\t":              # 换行、制表按真键发，程序才会当成换行 / 跳格
                vk = 0x09 if ch == "\t" else 0x0D
                self.key_down(vk)
                self.key_up(vk)
                continue
            units = _utf16_units(ch)
            arr = (C.c_uint16 * len(units))(*units)
            for down in (True, False):
                ev = L.CGEventCreateKeyboardEvent(self._src, 49, down)   # 键码用空格键占位，真正的内容是下面这串文字
                if ev:
                    L.CGEventKeyboardSetUnicodeString(ev, len(units), arr)
                    L.CGEventSetFlags(ev, 0)
                self._post(ev, "打字")
            self._poll_sleep(_KEY_GAP)

    def _leave_ime(self, s: str) -> None:
        """文字里有英文 / 数字 / 半角符号、又开着中文输入法时，先切到英文键盘；整份计划做完由 finish 切回去。"""
        if self._ime_restore or not any(33 <= ord(c) < 127 for c in s):
            return
        now = self._poll_now()
        if self._layout_seen is not None and now - self._layout_seen < 3.0:
            return                            # 逐字打的时候不必每个字都问一遍
        kind, _, ident = _tis("current").partition(" ")
        if kind != "ime":
            self._layout_seen = now
            return
        if _tis("ascii") != "ok":
            raise Unavailable("现在开着中文输入法，英文和数字会被它截走，也没能自动切到英文键盘。请先手动切到英文（ABC）再试，这一步没有打字。")
        self._ime_restore = ident
        self._poll_sleep(0.1)

    def finish(self):
        """把临时切走的输入法切回来。"""
        ident, self._ime_restore = self._ime_restore, ""
        if ident:
            self._poll_sleep(0.15)            # 等目标程序把最后几个字收完再切
            if _tis("select", ident) != "ok":
                self.notes.append("打完字后没能切回原来的输入法，请自己切一下")

    # —— 窗口 ——
    def _set_foreground(self, hwnd, nudge=False):
        from . import desktop_mac_ax as ax
        self._lib()
        ax.activate(hwnd)

    def _read_foreground(self):
        from . import desktop_mac_ax as ax
        try:
            return ax.focused_window_id()
        except Exception:  # noqa: BLE001 读不到就当没切到位，由上层重试 / 收手
            return None

    def maximize_window(self):
        """把前台窗口铺满当前屏幕（让开菜单栏和程序坞）。已经差不多铺满就不动；不点绿色按钮——那会进全屏、换到另一个桌面空间。"""
        from . import desktop_mac_ax as ax
        self._lib()
        hwnd = self._read_foreground()
        if not hwnd:
            raise RuntimeError("读不到当前前台窗口，没法最大化")
        before = ax.window_rect(hwnd)
        if not before:
            raise RuntimeError("读不到这个窗口的位置，没法最大化")
        want = M.visible_frame((before[0] + before[2]) // 2, (before[1] + before[3]) // 2)
        if _close(before, want) or _covers(before, want):   # 已铺满，或本来就是全屏
            return
        ax.set_window_rect(hwnd, want)
        self._poll_sleep(0.2)
        after = ax.window_rect(hwnd)
        if after and not _close(after, want):
            self.notes.append("这个软件的窗口大小有限制，没有完全铺满屏幕")

    def launch_app(self, name):
        """按名字打开软件：先在「应用程序」里找到它本身，再交给系统打开。找不到就如实说，绝不去开一个名字像的。"""
        from . import desktop_mac_apps as apps
        why = M.session_problem()
        if why:
            raise Unavailable(why)
        app = apps.find(name)
        if app is None:
            raise Unavailable("没有在「应用程序」里找到「%s」。请核对软件名（可以用访达里显示的名字），或先装好它。" % name)
        apps.launch(app)
        self._aliases[str(name).strip().lower()] = [n.lower() for n in app["names"]]


def _close(a, b, tol: int = 12) -> bool:
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def _covers(a, b) -> bool:
    return a[0] <= b[0] and a[1] <= b[1] and a[2] >= b[2] and a[3] >= b[3]
