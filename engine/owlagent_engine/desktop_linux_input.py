# -*- coding: utf-8 -*-
"""操作电脑·Linux X11 执行层（X11Sink），以及急停按键（PanicKeys）、录制来源（RecorderKeys）。

发鼠标键盘用 XTest 扩展。几处 X11 特有的做法：
  · XTest 只能「按某个键」，不能直接送文字。键盘上有的字符直接按；中文、表情这类没有的，临时借几个空闲键位
    映射成要打的字，打完由 finish 还原——任何出口都要还原，否则用户的键盘会多出几个怪键。
  · 开着中文输入法时，英文数字会被它截走，先切到直接输入，打完再切回来。
  · 急停和录制只在旁边听按键（XInput2 的原始事件），不去抢占热键：有的桌面本来就占着 Ctrl+Alt+Esc，抢会失败。
"""
from __future__ import annotations

import ctypes as C
import queue
import select
import shutil
import subprocess
import threading
import time

from . import chotkey, cinput
from .cexec import Sink, _PressBook, _WindowOps
from .desktop_linux import _INT, _P, _UINT, _ULONG, _XI_SIGS, _XTST_SIGS, Display, XEvent, _load, active_window, session_problem
from .desktop_port import Unavailable

_SHIFT, _CTRL, _ALT, _SUPER, _CAPS = 0xFFE1, 0xFFE3, 0xFFE9, 0xFFEB, 0xFFE5
_VK_TO_KEYSYM = {
    0x11: _CTRL, 0x10: _SHIFT, 0x12: _ALT, 0x5B: _SUPER, 0x14: _CAPS,
    0x0D: 0xFF0D, 0x1B: 0xFF1B, 0x20: 0x20, 0x09: 0xFF09, 0x08: 0xFF08, 0x2E: 0xFFFF, 0x2D: 0xFF63,
    0x24: 0xFF50, 0x23: 0xFF57, 0x21: 0xFF55, 0x22: 0xFF56, 0x25: 0xFF51, 0x26: 0xFF52, 0x27: 0xFF53, 0x28: 0xFF54,
    0xBB: ord("="), 0xBD: ord("-"), 0xDB: ord("["), 0xDD: ord("]"), 0xDC: ord("\\"), 0xBA: ord(";"), 0xDE: ord("'"),
    0xBC: ord(","), 0xBE: ord("."), 0xBF: ord("/"), 0xC0: ord("`"),
}
_VK_TO_KEYSYM.update({0x70 + i: 0xFFBE + i for i in range(24)})
_VK_TO_KEYSYM.update({v: v + 32 for v in range(0x41, 0x5B)})      # 字母按小写符号找键位
_VK_TO_KEYSYM.update({v: v for v in range(0x30, 0x3A)})
_BUTTON_NO = {"left": 1, "middle": 2, "right": 3}
_KEY_GAP = 0.006
_SETTLE = 0.06            # 改完键位映射，等各程序收到通知
_SPARE_MAX = 8
_DRAG_STEPS = 12


def keysym_of(ch: str) -> int:
    """字符 → X 键符。拉丁字符键符就是码点，其余按统一码规则加前缀。"""
    cp = ord(ch)
    return cp if 0x20 <= cp <= 0x7E or 0xA0 <= cp <= 0xFF else 0x01000000 | cp


def char_of(keysym: int) -> str:
    """X 键符 → 字符；不是可打印键 → 空串。小键盘数字和运算符也算。"""
    if 0x20 <= keysym <= 0x7E or 0xA0 <= keysym <= 0xFF:
        return chr(keysym)
    if 0x01000000 < keysym <= 0x0110FFFF:
        return chr(keysym & 0xFFFFFF)
    if 0xFFB0 <= keysym <= 0xFFB9:
        return chr(keysym - 0xFFB0 + 0x30)
    return {0xFFAE: ".", 0xFFAB: "+", 0xFFAD: "-", 0xFFAA: "*", 0xFFAF: "/"}.get(keysym, "")


class _Keyboard(Display):
    """带键盘查询的连接：当前布局组、字符对应哪个键、键盘状态快照。"""

    def group(self) -> int:
        buf = (C.c_ubyte * 32)()                       # XkbStateRec：第一个字节是当前生效的布局组
        return int(buf[0]) if self.x.XkbGetState(self.d, 0x100, buf) == 0 else 0

    def sym(self, code: int, level: int) -> int:
        return int(self.x.XkbKeycodeToKeysym(self.d, code, self.group(), level))

    def code_for(self, keysym: int):
        """(键位, 要不要按 Shift)；当前布局打不出 → None。"""
        code = int(self.x.XKeysymToKeycode(self.d, keysym))
        if code:
            for level in (0, 1):
                if self.sym(code, level) == keysym:
                    return code, level == 1
        return None

    def pressed(self) -> set:
        """此刻按着的全部键位。"""
        buf = C.create_string_buffer(32)
        self.x.XQueryKeymap(self.d, buf)
        return {i * 8 + b for i, byte in enumerate(buf.raw) for b in range(8) if byte >> b & 1}

    def button_map(self) -> dict:
        """鼠标上的第几个键 → 当第几个键用。左手用户会把左右键对调。"""
        buf = C.create_string_buffer(32)
        n = self.x.XGetPointerMapping(self.d, buf, 32)
        return dict(enumerate(buf.raw[:n], 1))


class _Cookie(C.Structure):         # XGenericEventCookie
    _fields_ = [("type", _INT), ("serial", _ULONG), ("send_event", _INT), ("display", _P), ("extension", _INT),
                ("evtype", _INT), ("cookie", _UINT), ("data", _P)]


class _RawEvent(C.Structure):       # XIRawEvent 的前半截，后面的用不到
    _fields_ = [("type", _INT), ("serial", _ULONG), ("send_event", _INT), ("display", _P), ("extension", _INT),
                ("evtype", _INT), ("time", _ULONG), ("deviceid", _INT), ("sourceid", _INT), ("detail", _INT)]


class _EventMask(C.Structure):
    _fields_ = [("deviceid", _INT), ("mask_len", _INT), ("mask", _P)]


_KEY_PRESS, _KEY_RELEASE, _BUTTON_PRESS = 13, 14, 15      # XI_Raw…


class _Listener(_Keyboard):
    """听整个桌面的键盘和鼠标键。X 服务器把每次按下、松开排着队送来，电脑再忙也不会漏；隔几毫秒看一眼的办法会漏掉按得快的。"""

    def __init__(self):
        super().__init__()
        try:
            xi, op, a, b, major, minor = _load("Xi", _XI_SIGS), _INT(), _INT(), _INT(), _INT(2), _INT(2)
            if not self.x.XQueryExtension(self.d, b"XInputExtension", C.byref(op), C.byref(a), C.byref(b)) \
                    or xi.XIQueryVersion(self.d, C.byref(major), C.byref(minor)):
                raise Unavailable("这个图形桌面不支持监听按键（XInput 2 扩展），急停热键和录制用不了。")
            self._op = op.value
            bits = (C.c_ubyte * 2)()
            for kind in (_KEY_PRESS, _KEY_RELEASE, _BUTTON_PRESS):
                bits[kind >> 3] |= 1 << (kind & 7)
            mask = _EventMask(1, len(bits), C.cast(bits, _P))     # 1＝全部主设备；听「全部设备」的话每次按键会送来两遍
            xi.XISelectEvents(self.d, self.root, C.byref(mask), 1)
            self.x.XSync(self.d, 0)
            self.down = self.pressed()      # 现在按着哪些键
        except BaseException:
            self.close()
            raise

    def _read(self, seconds: float):
        """等到有事件或到时间，把排着的逐个取出来：(哪一种, 键位或鼠标键号)。"""
        if not self.x.XPending(self.d):
            select.select([self.x.XConnectionNumber(self.d)], [], [], seconds)
        ev = XEvent()
        while self.x.XPending(self.d):
            self.x.XNextEvent(self.d, C.byref(ev))
            cookie = C.cast(C.byref(ev), C.POINTER(_Cookie)).contents
            if cookie.type != 35 or cookie.extension != self._op or not self.x.XGetEventData(self.d, C.byref(ev)):
                continue
            kind, detail = cookie.evtype, C.cast(cookie.data, C.POINTER(_RawEvent)).contents.detail
            self.x.XFreeEventData(self.d, C.byref(ev))
            yield kind, detail

    def presses(self, seconds: float):
        """新按下的，按先后：("key", 键位) 或 ("button", 鼠标键号)。取到时 self.down 正好是按下那一刻的样子。"""
        quiet = True
        for kind, detail in self._read(seconds):
            quiet = False
            if kind == _BUTTON_PRESS:
                yield "button", detail
            elif kind == _KEY_RELEASE:
                self.down.discard(detail)
            elif detail not in self.down:       # 按住不放会反复送来，只算一次
                self.down.add(detail)
                yield "key", detail
        if quiet and self.down:
            self.down &= self.pressed()         # 切到别的控制台、拔掉键盘时收不到松开，闲下来核对一次


_shared = {}                       # {"kb": 连接, "xt": XTest 库}
_shared_lock = threading.Lock()


def _action_connection():
    """执行用的连接，整个进程共用一条，开了就不关。

    每次操作电脑都新建一个 X11Sink：各开各的又不关，一百多步之后 X 服务器的名额（缺省 256 个）就用完了，用户自己也打不开新窗口。
    也不能「用完就关」：急停线程可能正拿着同一条连接松键，关掉的瞬间整个引擎会崩。装库时已经调过 XInitThreads，多个线程可以共用。"""
    why = session_problem()
    if why:
        raise Unavailable(why)
    with _shared_lock:
        if not _shared:
            kb = _Keyboard()
            try:
                xt = _load("Xtst", _XTST_SIGS)
                a = [C.byref(C.c_int()) for _ in range(4)]
                if not xt.XTestQueryExtension(kb.d, *a):
                    raise Unavailable("这个图形桌面关掉了模拟输入（XTEST 扩展），没法替你点击和打字。")
            except BaseException:
                kb.close()             # 没用上的这条要还掉，不然每试一次漏一条
                raise
            _shared.update(kb=kb, xt=xt)
        return _shared["kb"], _shared["xt"]


class X11Sink(_WindowOps, _PressBook, Sink):
    """真发到 X11。做不到一律抛 Unavailable（中文原因 + 办法），由 run_steps 记成失败。"""

    def __init__(self):
        self._kb = None
        self._xt = None
        self._aliases = {}
        self.notes = []
        self._spare = None          # 可以借用的空闲键位；None＝还没找过
        self._borrowed = {}         # 字符 → 借来的键位（按借用先后排）
        self._ime_restore = None    # 收尾时要执行的「切回输入法」命令
        self._caps_off = False

    def _x(self) -> _Keyboard:
        if self._kb is None:
            self._kb, self._xt = _action_connection()
        return self._kb

    # —— 鼠标 ——
    def move(self, x, y):
        kb = self._x()
        x, y = int(x), int(y)
        start = kb.pointer()
        steps = _DRAG_STEPS if self._book()["buttons"] and start else 1     # 按着键移动时走过程点，程序才认得出是拖拽
        for i in range(1, steps + 1):
            px = x if i == steps else round(start[0] + (x - start[0]) * i / steps)
            py = y if i == steps else round(start[1] + (y - start[1]) * i / steps)
            self._xt.XTestFakeMotionEvent(kb.d, -1, px, py, 0)
            kb.x.XSync(kb.d, 0)
            if steps > 1:
                self._poll_sleep(0.012)
        at = kb.pointer()
        if not at or abs(at[0] - x) > 2 or abs(at[1] - y) > 2:
            raise RuntimeError("鼠标没有移动到 (%d,%d)，现在停在 %s。可能这个位置在屏幕外" % (x, y, at and at[:2]))

    def _button(self, n: int, down: bool):
        kb = self._x()
        n = next((k for k, used_as in kb.button_map().items() if used_as == n), n)      # 左右键对调过的，要发另一个键才是左键
        if not self._xt.XTestFakeButtonEvent(kb.d, n, int(down), 0):
            raise RuntimeError("系统没有接受这次鼠标按键")
        kb.x.XSync(kb.d, 0)
        self._poll_sleep(_KEY_GAP)      # 双击的两下落在同一毫秒里，有的程序会把第二下当成重复的丢掉

    def mouse_down(self, button):
        b = button if button in _BUTTON_NO else "left"
        self._button(_BUTTON_NO[b], True)
        self._note_down("buttons", b)

    def mouse_up(self, button):
        b = button if button in _BUTTON_NO else "left"
        self._button(_BUTTON_NO[b], False)
        self._note_up("buttons", b)

    def scroll(self, dx, dy):
        for amount, plus, minus in ((dy, 4, 5), (dx, 7, 6)):     # 4 上 5 下 6 左 7 右，一次按下抬起＝一格
            for _ in range(max(1, round(abs(amount) / 120)) if amount else 0):
                n = plus if amount > 0 else minus
                self._button(n, True)
                self._button(n, False)
                self._poll_sleep(0.01)

    # —— 键盘 ——
    def _send(self, code: int, down: bool):
        kb = self._x()
        if not self._xt.XTestFakeKeyEvent(kb.d, code, int(down), 0):
            raise RuntimeError("系统没有接受这次按键")
        kb.x.XSync(kb.d, 0)
        self._poll_sleep(_KEY_GAP)

    def _code_of_vk(self, vk) -> int:
        sym = _VK_TO_KEYSYM.get(int(vk))
        code = int(self._x().x.XKeysymToKeycode(self._x().d, sym)) if sym else 0
        if not code:
            raise Unavailable("当前键盘布局里没有这个键（键码 0x%02X），这一步没有执行。" % int(vk))
        return code

    def key_down(self, vk):
        self._send(self._code_of_vk(vk), True)
        self._note_down("keys", int(vk))

    def key_up(self, vk):
        self._send(self._code_of_vk(vk), False)
        self._note_up("keys", int(vk))

    def type_text(self, text):
        s = ("" if text is None else str(text)).replace("\r\n", "\n").replace("\r", "\n")
        self._before_typing(s)
        for ch in s:
            if self._poll_stopped():
                return
            if ch in "\n\t":
                code, shift = self._code_of_vk(0x0D if ch == "\n" else 0x09), False
            else:
                code, shift = self._x().code_for(keysym_of(ch)) or (self._borrow(ch), False)
            sh = self._code_of_vk(0x10) if shift else 0
            if sh:
                self._send(sh, True)
            try:
                self._send(code, True)
                self._send(code, False)
            finally:
                if sh:
                    self._send(sh, False)

    def _before_typing(self, s: str) -> None:
        kb = self._x()
        if any(33 <= ord(c) < 127 for c in s) and self._ime_restore is None:
            self._ime_restore = _leave_ime() or ()
            if self._ime_restore:
                self._poll_sleep(0.1)
        if not self._caps_off and any(c.isalpha() and c.isascii() for c in s) and kb.pointer()[2] & 2:
            code = self._code_of_vk(0x14)          # 大写锁定开着会把大小写打反，先关掉，收尾再开回来
            self._send(code, True)
            self._send(code, False)
            self._caps_off = True

    def _borrow(self, ch: str) -> int:
        """给键盘上没有的字借一个空闲键位。已经借过的直接用；借满了就换掉最早借的那个。"""
        if ch in self._borrowed:
            return self._borrowed[ch]
        if self._spare is None:
            self._spare = self._find_spare()
        if not self._spare:
            raise Unavailable("当前键盘布局没有空闲键位，打不出「%s」这类键盘上没有的字。可以先复制好文字，再用 ctrl+v 粘贴。" % ch)
        used = list(self._borrowed.values())
        code = next((c for c in self._spare if c not in used), None)
        if code is None:
            self._poll_sleep(_SETTLE)              # 换掉之前，等程序把上一个用它打的字收完
            old = next(iter(self._borrowed))
            code = self._borrowed.pop(old)
        self._remap(code, keysym_of(ch))
        self._borrowed[ch] = code
        self._poll_sleep(_SETTLE)
        return code

    def _remap(self, code: int, keysym: int) -> None:
        kb = self._x()
        kb.x.XChangeKeyboardMapping(kb.d, code, 2, (_ULONG * 2)(keysym, keysym), 1)
        kb.x.XSync(kb.d, 0)

    def _find_spare(self) -> list:
        kb = self._x()
        lo, hi, per = C.c_int(), C.c_int(), C.c_int()
        kb.x.XDisplayKeycodes(kb.d, C.byref(lo), C.byref(hi))
        n = hi.value - lo.value + 1
        syms = kb.x.XGetKeyboardMapping(kb.d, lo.value, n, C.byref(per))
        if not syms:
            return []
        try:
            free = [lo.value + i for i in range(n) if not any(syms[i * per.value + j] for j in range(per.value))]
        finally:
            kb.x.XFree(syms)
        return free[-_SPARE_MAX:]

    def release_all(self):
        n = super().release_all()
        self._give_back()
        return n

    def _give_back(self) -> None:
        """把借来的键位清空还回去。"""
        if self._borrowed and self._kb is not None:
            self._poll_sleep(0.12)                 # 等目标程序把最后几个字收完，太早还会变成空白
            for code in self._borrowed.values():
                self._remap(code, 0)
            self._borrowed.clear()

    def finish(self):
        self._give_back()
        if self._caps_off:
            self._caps_off = False
            code = self._code_of_vk(0x14)
            self._send(code, True)
            self._send(code, False)
        cmd, self._ime_restore = self._ime_restore, None
        if cmd and _run(cmd) is None:
            self.notes.append("打完字后没能切回原来的输入法，请自己切一下")

    # —— 窗口 ——
    def _set_foreground(self, hwnd, nudge=False):
        kb = self._x()
        w = int(hwnd)
        if kb.prop(kb.root, "_NET_ACTIVE_WINDOW") is None:      # 没有窗口管理器：自己抬上来、把焦点给它
            kb.x.XMapWindow(kb.d, w)
            kb.x.XRaiseWindow(kb.d, w)
            kb.x.XSetInputFocus(kb.d, w, 2, 0)
            kb.x.XSync(kb.d, 0)
        else:
            kb.message(w, "_NET_ACTIVE_WINDOW", 2, 0, 0)        # 2＝由任务栏这类工具发起，不受「防抢焦点」限制

    def _read_foreground(self):
        try:
            return active_window(self._x())
        except Unavailable:
            return None

    def maximize_window(self):
        kb = self._x()
        hwnd = self._read_foreground()
        if not hwnd:
            raise RuntimeError("读不到当前前台窗口，没法最大化")
        vert, horz = kb.atom("_NET_WM_STATE_MAXIMIZED_VERT"), kb.atom("_NET_WM_STATE_MAXIMIZED_HORZ")
        full = kb.atom("_NET_WM_STATE_FULLSCREEN")

        def done():
            st = kb.prop(hwnd, "_NET_WM_STATE") or []
            return full in st or (vert in st and horz in st)
        if done():
            return
        if kb.prop(kb.root, "_NET_ACTIVE_WINDOW") is not None:
            kb.message(hwnd, "_NET_WM_STATE", 1, vert, horz, 2)  # 1＝加上这个状态；只加不切换，重复发也不会还原
            self._poll_sleep(0.3)
            if done():
                return
        area = (kb.prop(kb.root, "_NET_WORKAREA") or [])[:4]
        a = kb.attrs(kb.root)
        l, t, w, h = area if len(area) == 4 else (0, 0, a.width, a.height)
        kb.x.XMoveResizeWindow(kb.d, hwnd, int(l), int(t), int(w), int(h))
        kb.x.XSync(kb.d, 0)
        self._poll_sleep(0.2)
        got = kb.rect(hwnd)
        if got and (abs(got[2] - got[0] - w) > 60 or abs(got[3] - got[1] - h) > 60):
            self.notes.append("这个软件的窗口大小有限制，没有完全铺满屏幕")

    def launch_app(self, name):
        from . import desktop_linux_apps as apps
        self._x()
        app = apps.find(name)
        if app is None:
            raise Unavailable("没有在应用菜单里找到「%s」。请核对软件名，或先装好它。" % name)
        apps.launch(app)
        self._aliases[str(name).strip().lower()] = [n.lower() for n in app["names"]]


# ───────────────────────────── 中文输入法 ─────────────────────────────
def _run(cmd):
    """跑一条短命令，返回输出；失败 → None。"""
    try:
        r = subprocess.run(list(cmd), capture_output=True, text=True, timeout=3, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def _ime_state():
    """(中文输入法是不是开着, 关掉它的命令, 开回来的命令)；没有输入法框架或查不到 → None。"""
    for remote in ("fcitx5-remote", "fcitx-remote"):
        if shutil.which(remote):
            v = _run([remote])
            if v in ("1", "2"):
                return v == "2", [remote, "-c"], [remote, "-o"]
    if shutil.which("ibus"):
        engine = _run(["ibus", "engine"])
        if engine:
            return not engine.startswith("xkb:"), ["ibus", "engine", "xkb:us::eng"], ["ibus", "engine", engine]
    return None


def ime_open():
    st = _ime_state()
    return st[0] if st else None


def _leave_ime():
    """开着中文输入法就先关掉，返回切回去的命令；没开 → None。关不掉就如实报错，不硬打。"""
    st = _ime_state()
    if not st or not st[0]:
        return None
    if _run(st[1]) is None:
        raise Unavailable("现在开着中文输入法，英文和数字会被它截走，也没能自动关掉它。请先手动切到英文再试，这一步没有打字。")
    return st[2]


# ───────────────────────────── 急停 ─────────────────────────────
class PanicKeys:
    """Ctrl+Alt+Esc 急停。方法名和 chotkey 的 Windows 接口一致；只听不抢占热键。"""

    def __init__(self):
        self._quit = threading.Event()
        self._kb = None

    def current_thread_id(self):
        return threading.get_ident()

    def ensure_queue(self):
        pass

    def register_hotkey(self) -> bool:
        self._kb = kb = _Listener()
        codes = [{int(kb.x.XKeysymToKeycode(kb.d, s)) for s in pair} - {0}
                 for pair in ((_CTRL, _CTRL + 1), (_ALT, _ALT + 1), (0xFF1B,))]
        self._codes = codes
        return all(codes)

    def get_message(self):
        while not self._quit.is_set():
            for _kind, code in self._kb.presses(0.1):
                if any(code in group for group in self._codes) and all(group & self._kb.down for group in self._codes):
                    return (chotkey._WM_HOTKEY, chotkey._HOTKEY_ID)
        return None

    def unregister_hotkey(self):
        if self._kb:
            self._kb.close()

    def post_quit(self, _tid):
        self._quit.set()


# ───────────────────────────── 录制 ─────────────────────────────
_NAME_OF_SYM = {sym: next((n for n, v in cinput._KEY_VK.items() if v == vk and n != "plus"), chr(vk).lower())
                for vk, sym in _VK_TO_KEYSYM.items()}
_MOD_SYMS = {_CTRL: "ctrl", _CTRL + 1: "ctrl", _ALT: "alt", _ALT + 1: "alt", _SHIFT: "shift", _SHIFT + 1: "shift",
             _SUPER: "win", _SUPER + 1: "win"}
_BUTTON_NAME = {n: name for name, n in _BUTTON_NO.items()}


class RecorderKeys:
    """录制用的事件来源，接口和事件形状同 desktop_mac_events.RecorderTap。在自己的线程里听，
    认控件、截图这些慢活在录制主循环里做，不会拖慢这里：鼠标位置是收到点击时才问的，慢了就不准。"""
    asks_focus_late = True      # 焦点在什么框里要翻一遍无障碍树，没法当场带上，见 capture._asked_too_late

    def __init__(self):
        self._q = queue.SimpleQueue()
        self._quit = threading.Event()
        self._thread = None

    def start(self) -> None:
        kb = _Listener()             # 连不上 / 会话不对，在这里就抛出原因
        self._thread = threading.Thread(target=self._loop, args=(kb,), name="owlagent-rpa-record", daemon=True)
        self._thread.start()

    def _loop(self, kb) -> None:
        try:
            while not self._quit.is_set():
                for kind, code in kb.presses(0.1):
                    self.note(kb, kind, code)
        finally:
            kb.close()

    def note(self, kb, kind: str, code: int) -> None:
        """把一次按下放进队列。"""
        t, p = int(time.time() * 1000), kb.pointer()
        if kind == "button":
            name = _BUTTON_NAME.get(kb.button_map().get(code, code))      # 滚轮也是鼠标键（4 到 7），不录
            if p and name:
                self._q.put({"k": "down", "button": name, "x": p[0], "y": p[1], "t": t})
            return
        sym = kb.sym(code, 0)
        if sym in _MOD_SYMS or not sym:
            return
        mods = sorted({_MOD_SYMS[s] for s in (kb.sym(c, 0) for c in kb.down) if s in _MOD_SYMS})
        shift = "shift" in mods
        if char_of(sym).isalpha() and p and p[2] & 2:          # 大写锁定开着
            shift = not shift
        char = char_of(kb.sym(code, 1 if shift else 0) or sym)
        if 0xFF80 <= sym <= 0xFFAF and not char:               # 小键盘：数字在第二层
            char = char_of(kb.sym(code, 1))
        self._q.put({"k": "key", "name": _NAME_OF_SYM.get(sym, ""), "char": char, "mods": mods, "t": t})

    def poll(self) -> list:
        out = []
        while True:
            try:
                out.append(self._q.get_nowait())
            except queue.Empty:
                return out

    def stop(self) -> None:
        self._quit.set()
        if self._thread:
            self._thread.join(2.0)
