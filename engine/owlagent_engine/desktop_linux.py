# -*- coding: utf-8 -*-
"""操作电脑·Linux 后端：会话判定、窗口、屏幕、光标、截屏。用 ctypes 直呼 libX11 / libXrandr，不加任何 pip 依赖。

能做到哪一步取决于登录的是哪种会话：
  · X11：看、点、打字、切窗口、录制、急停都能做。坐标用根窗口像素，截图、鼠标、窗口位置是同一把尺子。
  · Wayland：系统出于安全设计不让程序看别家窗口、读全局坐标、替用户按键。这里只提供截屏（借桌面自带的截图命令），
    其余一律说明做不了、改用 X11 会话登录就行。XWayland 会让 X11 接口「看起来能用」，但只看得到一部分程序，所以不走它。
  · 没有图形桌面（服务器、SSH）：如实说没有桌面。
"""
from __future__ import annotations

import ctypes as C
import os
import shutil
import subprocess
import sys
import tempfile
import threading

from .desktop_port import Unavailable

_P, _INT, _UINT, _LONG, _ULONG = C.c_void_p, C.c_int, C.c_uint, C.c_long, C.c_ulong
_IP, _UP, _ULP = C.POINTER(_INT), C.POINTER(_UINT), C.POINTER(_ULONG)


# ───────────────────────────── 会话 ─────────────────────────────
def session_kind(env=None) -> str:
    """'x11' / 'wayland' / 'headless'。两套同时存在时以 Wayland 为准（那时的 DISPLAY 只是兼容层）。
    自己搭的虚拟桌面（Xvfb / VNC）可以用 OWLAGENT_DESKTOP_SESSION=x11 指定。"""
    e = os.environ if env is None else env
    forced = (e.get("OWLAGENT_DESKTOP_SESSION") or "").strip().lower()
    if forced in ("x11", "wayland", "headless"):
        return forced
    if e.get("WAYLAND_DISPLAY") or (e.get("XDG_SESSION_TYPE") or "").strip().lower() == "wayland":
        return "wayland"
    return "x11" if e.get("DISPLAY") else "headless"


_WAYLAND_WHY = ("现在登录的是 Wayland 会话，系统不允许程序%s。办法：注销后在登录界面右下角（或用户名旁的齿轮）"
                "选带「Xorg」或「X11」字样的会话再登录，就能用了。")
_HEADLESS_WHY = "这台机器现在没有图形桌面（没有 DISPLAY），%s。请在登录了桌面的会话里启动 OwlAgent。"


def session_problem(what: str = "操作别的窗口") -> str:
    """当前会话做不做得了 what；能做 → 空串。"""
    kind = session_kind()
    if kind == "wayland":
        return _WAYLAND_WHY % what
    return _HEADLESS_WHY % ("没法" + what) if kind == "headless" else ""


# ───────────────────────────── Xlib ─────────────────────────────
class XWindowAttributes(C.Structure):
    _fields_ = [("x", _INT), ("y", _INT), ("width", _INT), ("height", _INT), ("border_width", _INT), ("depth", _INT),
                ("visual", _P), ("root", _ULONG), ("cls", _INT), ("bit_gravity", _INT), ("win_gravity", _INT),
                ("backing_store", _INT), ("backing_planes", _ULONG), ("backing_pixel", _ULONG), ("save_under", _INT),
                ("colormap", _ULONG), ("map_installed", _INT), ("map_state", _INT), ("all_event_masks", _LONG),
                ("your_event_mask", _LONG), ("do_not_propagate_mask", _LONG), ("override_redirect", _INT), ("screen", _P)]


class XRRMonitorInfo(C.Structure):
    _fields_ = [("name", _ULONG), ("primary", _INT), ("automatic", _INT), ("noutput", _INT), ("x", _INT), ("y", _INT),
                ("width", _INT), ("height", _INT), ("mwidth", _INT), ("mheight", _INT), ("outputs", _P)]


class _ClientMessage(C.Structure):
    _fields_ = [("type", _INT), ("serial", _ULONG), ("send_event", _INT), ("display", _P), ("window", _ULONG),
                ("message_type", _ULONG), ("format", _INT), ("data", _LONG * 5)]


class XEvent(C.Union):
    _fields_ = [("client", _ClientMessage), ("pad", _LONG * 24)]


_X11_SIGS = {
    "XInitThreads": (_INT, []), "XOpenDisplay": (_P, [C.c_char_p]), "XCloseDisplay": (_INT, [_P]),
    "XDefaultRootWindow": (_ULONG, [_P]), "XFlush": (_INT, [_P]), "XSync": (_INT, [_P, _INT]), "XFree": (_INT, [_P]),
    "XInternAtom": (_ULONG, [_P, C.c_char_p, _INT]),
    "XGetWindowProperty": (_INT, [_P, _ULONG, _ULONG, _LONG, _LONG, _INT, _ULONG, _ULP, _IP, _ULP, _ULP, C.POINTER(_P)]),
    "XGetWindowAttributes": (_INT, [_P, _ULONG, C.POINTER(XWindowAttributes)]),
    "XTranslateCoordinates": (_INT, [_P, _ULONG, _ULONG, _INT, _INT, _IP, _IP, _ULP]),
    "XQueryTree": (_INT, [_P, _ULONG, _ULP, _ULP, C.POINTER(_P), _UP]),
    "XQueryPointer": (_INT, [_P, _ULONG, _ULP, _ULP, _IP, _IP, _IP, _IP, _UP]),
    "XSendEvent": (_INT, [_P, _ULONG, _INT, _LONG, C.POINTER(XEvent)]),
    "XRaiseWindow": (_INT, [_P, _ULONG]), "XMapWindow": (_INT, [_P, _ULONG]),
    "XSetInputFocus": (_INT, [_P, _ULONG, _INT, _ULONG]), "XGetInputFocus": (_INT, [_P, _ULP, _IP]),
    "XMoveResizeWindow": (_INT, [_P, _ULONG, _INT, _INT, _UINT, _UINT]),
    "XQueryKeymap": (_INT, [_P, C.c_char_p]), "XKeysymToKeycode": (C.c_ubyte, [_P, _ULONG]),
    "XkbKeycodeToKeysym": (_ULONG, [_P, C.c_ubyte, _INT, _INT]), "XkbGetState": (_INT, [_P, _UINT, _P]),
    "XDisplayKeycodes": (_INT, [_P, _IP, _IP]), "XGetKeyboardMapping": (_ULP, [_P, C.c_ubyte, _INT, _IP]),
    "XChangeKeyboardMapping": (_INT, [_P, _INT, _INT, _ULP, _INT]),
    "XSetErrorHandler": (_P, [_P]), "XGetPointerMapping": (_INT, [_P, C.c_char_p, _INT]), "XQueryExtension": (_INT, [_P, C.c_char_p, _IP, _IP, _IP]),
    "XPending": (_INT, [_P]), "XNextEvent": (_INT, [_P, C.POINTER(XEvent)]), "XConnectionNumber": (_INT, [_P]),
    "XGetEventData": (_INT, [_P, C.POINTER(XEvent)]), "XFreeEventData": (None, [_P, C.POINTER(XEvent)]),
}
_XTST_SIGS = {
    "XTestQueryExtension": (_INT, [_P, _IP, _IP, _IP, _IP]), "XTestFakeMotionEvent": (_INT, [_P, _INT, _INT, _INT, _ULONG]),
    "XTestFakeButtonEvent": (_INT, [_P, _UINT, _INT, _ULONG]), "XTestFakeKeyEvent": (_INT, [_P, _UINT, _INT, _ULONG]),
}
_XI_SIGS = {"XIQueryVersion": (_INT, [_P, _IP, _IP]), "XISelectEvents": (_INT, [_P, _ULONG, _P, _INT])}
_XRR_SIGS = {"XRRGetMonitors": (C.POINTER(XRRMonitorInfo), [_P, _ULONG, _INT, _IP]), "XRRFreeMonitors": (None, [_P])}
_PKG = {"X11": "libx11-6", "Xtst": "libxtst6", "Xi": "libxi6", "Xrandr": "libxrandr2"}

_libs_cache = {}
_libs_lock = threading.Lock()
_keep = []     # 交给 Xlib 的回调必须一直有引用


def _load(name: str, sigs: dict):
    """加载一个 X 库并登记签名；缺库时说清装哪个包。"""
    with _libs_lock:
        if name in _libs_cache:
            return _libs_cache[name]
        soname = {"X11": "libX11.so.6", "Xtst": "libXtst.so.6", "Xi": "libXi.so.6", "Xrandr": "libXrandr.so.2"}[name]
        try:
            lib = C.CDLL(soname)
        except OSError as e:
            raise Unavailable("系统里缺少 %s，操作电脑用不了。Debian / Ubuntu 请运行 sudo apt install %s；其他发行版装同名的库。"
                              % (soname, _PKG[name])) from e
        for fn_name, (res, args) in sigs.items():
            fn = getattr(lib, fn_name)
            fn.restype, fn.argtypes = res, args
        if name == "X11":
            lib.XInitThreads()
            # 缺省的错误处理会直接退出整个进程：操作途中窗口刚好关掉就会触发。换成什么都不做，由返回值判断成败。
            handler = C.CFUNCTYPE(_INT, _P, _P)(lambda _d, _e: 0)
            _keep.append(handler)
            lib.XSetErrorHandler(C.cast(handler, _P))
        _libs_cache[name] = lib
        return lib


class Display:
    """一条到 X 服务器的连接。急停线程、录制线程各开各的、用完就关；执行层整个进程共用一条（见 desktop_linux_input）。"""

    def __init__(self):
        why = session_problem()
        if why:
            raise Unavailable(why)
        self.x = _load("X11", _X11_SIGS)
        self.d = self.x.XOpenDisplay(None)
        if not self.d:
            raise Unavailable("连不上图形桌面（DISPLAY=%s）。如果是从系统服务启动的 OwlAgent，请改成在桌面会话里启动。"
                              % os.environ.get("DISPLAY", ""))
        self.root = self.x.XDefaultRootWindow(self.d)
        self._atoms = {}

    def close(self):
        if self.d:
            self.x.XCloseDisplay(self.d)
            self.d = None

    def atom(self, name: str) -> int:
        if name not in self._atoms:
            self._atoms[name] = self.x.XInternAtom(self.d, name.encode(), 0)
        return self._atoms[name]

    def prop(self, win: int, name: str):
        """读窗口属性：32 位的返回整数列表，8 位的返回 bytes；没有 → None。"""
        typ, fmt, n, after, data = _ULONG(), _INT(), _ULONG(), _ULONG(), _P()
        rc = self.x.XGetWindowProperty(self.d, win, self.atom(name), 0, 65536, 0, 0, C.byref(typ), C.byref(fmt),
                                       C.byref(n), C.byref(after), C.byref(data))
        if rc != 0 or not data.value:
            return None
        try:
            if fmt.value == 32:      # 32 位属性在 64 位程序里按 long 存放
                # Xlib 取出来会带符号扩展：0xFFFFFFFF（「在所有工作区」）会变成 64 位全 1，截回 32 位再比
                return [v & 0xFFFFFFFF for v in C.cast(data, _ULP)[:n.value]]
            return C.string_at(data, n.value) if fmt.value == 8 else None
        finally:
            self.x.XFree(data)

    def text(self, win: int, name: str) -> str:
        v = self.prop(win, name)
        return v.decode("utf-8", "replace") if isinstance(v, bytes) else ""

    def attrs(self, win: int):
        a = XWindowAttributes()
        return a if self.x.XGetWindowAttributes(self.d, win, C.byref(a)) else None

    def children(self, win: int) -> list:
        root, parent, kids, n = _ULONG(), _ULONG(), _P(), _UINT()
        if not self.x.XQueryTree(self.d, win, C.byref(root), C.byref(parent), C.byref(kids), C.byref(n)) or not kids.value:
            return []
        try:
            return list(C.cast(kids, _ULP)[:n.value])
        finally:
            self.x.XFree(kids)

    def pointer(self):
        """(x, y, 按着哪些鼠标键和修饰键的掩码)。"""
        r, c, m = _ULONG(), _ULONG(), _UINT()
        x, y, wx, wy = _INT(), _INT(), _INT(), _INT()
        ok = self.x.XQueryPointer(self.d, self.root, C.byref(r), C.byref(c), C.byref(x), C.byref(y), C.byref(wx), C.byref(wy), C.byref(m))
        return (x.value, y.value, m.value) if ok else None

    def message(self, win: int, name: str, *data) -> None:
        """给窗口管理器发一条请求（切前台、最大化）。"""
        ev = XEvent()
        ev.client.type, ev.client.window, ev.client.format = 33, win, 32
        ev.client.message_type, ev.client.display, ev.client.send_event = self.atom(name), self.d, 1
        for i, v in enumerate(data[:5]):
            ev.client.data[i] = v
        self.x.XSendEvent(self.d, self.root, 0, (1 << 20) | (1 << 19), C.byref(ev))
        self.x.XSync(self.d, 0)

    def rect(self, win: int):
        """窗口在屏幕上的矩形：客户区 + 标题栏边框；自己画阴影的窗口（GTK）把阴影去掉。"""
        a = self.attrs(win)
        if a is None:
            return None
        x, y, child = _INT(), _INT(), _ULONG()
        self.x.XTranslateCoordinates(self.d, win, self.root, 0, 0, C.byref(x), C.byref(y), C.byref(child))
        l, t, r, b = x.value, y.value, x.value + a.width, y.value + a.height
        shadow, frame = self.prop(win, "_GTK_FRAME_EXTENTS"), self.prop(win, "_NET_FRAME_EXTENTS")
        if isinstance(shadow, list) and len(shadow) == 4:
            return (l + shadow[0], t + shadow[2], r - shadow[1], b - shadow[3])
        if isinstance(frame, list) and len(frame) == 4:
            return (l - frame[0], t - frame[2], r + frame[1], b + frame[3])
        return (l, t, r, b)


class _ThreadDisplay(Display):
    """只给一个线程用的连接：线程结束、没人再拿着它时自己关掉。工具常在临时线程里跑，不关就一次漏一条，漏满 256 条谁都开不了新窗口。"""

    d = None

    def __del__(self):
        if not sys.is_finalizing():
            self.close()


_tls = threading.local()


def conn() -> Display:
    """当前线程的只读连接（窗口、光标、屏幕查询用）。"""
    d = getattr(_tls, "display", None)
    if d is None or not d.d:
        d = _tls.display = _ThreadDisplay()
    return d


# ───────────────────────────── 屏幕与光标 ─────────────────────────────
def monitors() -> list:
    """各显示器矩形 [(左,上,右,下)]；没有 XRandR 时当成一整块。"""
    c = conn()
    try:
        rr = _load("Xrandr", _XRR_SIGS)
        n = _INT()
        arr = rr.XRRGetMonitors(c.d, c.root, 1, C.byref(n))
        if arr and n.value > 0:
            try:
                return [(m.x, m.y, m.x + m.width, m.y + m.height) for m in arr[:n.value]]
            finally:
                rr.XRRFreeMonitors(arr)
    except (Unavailable, AttributeError):
        pass
    a = c.attrs(c.root)
    return [(0, 0, a.width, a.height)] if a else []


def virtual_bounds():
    """整块桌面 (左, 上, 宽, 高)。用根窗口尺寸，和截图同一口径。"""
    try:
        c = conn()
        a = c.attrs(c.root)
        return (0, 0, a.width, a.height) if a else (0, 0, 0, 0)
    except Unavailable:
        return (0, 0, 0, 0)


def cursor_pos():
    try:
        p = conn().pointer()
        return (p[0], p[1]) if p else None
    except Unavailable:
        return None


# ───────────────────────────── 窗口 ─────────────────────────────
_SKIP_TYPES = ("_NET_WM_WINDOW_TYPE_DOCK", "_NET_WM_WINDOW_TYPE_DESKTOP")
_ALL_DESKTOPS = 0xFFFFFFFF


def process_path(pid: int) -> str:
    try:
        return os.readlink("/proc/%d/exe" % int(pid)).replace(" (deleted)", "") if pid else ""
    except OSError:
        return ""


def _client_windows(c: Display) -> list:
    """普通窗口的编号，从前到后。窗口管理器给了叠放顺序就用它；没有（极简桌面、虚拟桌面）就自己数。"""
    stack = c.prop(c.root, "_NET_CLIENT_LIST_STACKING")
    if not isinstance(stack, list):
        stack = []
        for w in c.children(c.root):
            a = c.attrs(w)
            if a and a.map_state == 2 and not a.override_redirect:
                # 有的窗口管理器在外面套了一层框，真正的窗口带 WM_CLASS
                inner = w if c.prop(w, "WM_CLASS") else next((k for k in c.children(w) if c.prop(k, "WM_CLASS")), w)
                stack.append(inner)
    return [int(w) for w in reversed(stack)]


def raw_windows():
    """当前桌面的窗口，从前到后，字段口径同 cscreen._enum_raw_windows。返回 (列表, 取不到的原因)。"""
    try:
        c = conn()
    except Unavailable as e:
        return [], str(e)
    desk, skip, out = c.prop(c.root, "_NET_CURRENT_DESKTOP"), {c.atom(t) for t in _SKIP_TYPES}, []
    hidden = c.atom("_NET_WM_STATE_HIDDEN")
    for w in _client_windows(c):
        if skip & set(c.prop(w, "_NET_WM_WINDOW_TYPE") or ()):
            continue
        rect = c.rect(w)
        if rect is None:
            continue                       # 刚好关掉了
        on = c.prop(w, "_NET_WM_DESKTOP")
        here = not (on and desk) or on[0] in (desk[0], _ALL_DESKTOPS)
        pid = (c.prop(w, "_NET_WM_PID") or [0])[0]
        cls = [p.decode("utf-8", "replace") for p in (c.prop(w, "WM_CLASS") or b"").split(b"\0") if p]
        exe, name = os.path.basename(process_path(pid)), cls[-1] if cls else ""
        out.append({"hwnd": w, "pid": int(pid), "rect": rect, "visible": here,
                    "title": c.text(w, "_NET_WM_NAME") or c.text(w, "WM_NAME") or name,
                    "minimized": hidden in (c.prop(w, "_NET_WM_STATE") or ()),
                    "process": name if not exe or exe.lower() == name.lower() else ("%s（%s）" % (name, exe) if name else exe)})
    return out, ""


def active_window(c: Display):
    """正在接收键盘的窗口号；取不到 → None。没有窗口管理器时按输入焦点往上找到它所在的窗口。"""
    v = c.prop(c.root, "_NET_ACTIVE_WINDOW")
    if isinstance(v, list) and v and v[0]:
        return int(v[0])
    w, revert = _ULONG(), _INT()
    c.x.XGetInputFocus(c.d, C.byref(w), C.byref(revert))
    known, cur = set(_client_windows(c)), w.value
    for _ in range(12):
        if cur in known or cur in (0, 1, c.root):
            return cur if cur in known else None
        root, parent, kids, n = _ULONG(), _ULONG(), _P(), _UINT()
        if not c.x.XQueryTree(c.d, cur, C.byref(root), C.byref(parent), C.byref(kids), C.byref(n)):
            return None
        if kids.value:
            c.x.XFree(kids)
        cur = parent.value
    return None


def foreground() -> dict:
    try:
        hwnd = active_window(conn())
    except Unavailable:
        return {}
    for w in raw_windows()[0]:
        if w["hwnd"] == hwnd:
            return {"title": w["title"], "process": w["process"], "hwnd": hwnd, "pid": w["pid"]}
    return {}


# ───────────────────────────── 截屏 ─────────────────────────────
# Wayland 下没有统一接口，用各桌面自带的截图命令；{f} 是输出文件。
_WAYLAND_TOOLS = (("grim", ["{f}"]), ("gnome-screenshot", ["-f", "{f}"]), ("spectacle", ["-b", "-n", "-f", "-o", "{f}"]))


def capture(region=None):
    """截屏，返回 PIL 图。region=(左,上,右,下)；不给就截整块桌面。"""
    from PIL import Image, ImageGrab
    kind = session_kind()
    if kind == "headless":
        raise Unavailable(session_problem("截屏"))
    if kind == "wayland":
        img = _capture_wayland(Image)
    else:
        conn()                             # 先确认连得上，给出中文原因
        try:
            img = ImageGrab.grab(xdisplay=os.environ.get("DISPLAY", ""))
        except (OSError, ValueError) as e:
            raise Unavailable("截屏没有成功（%s）。" % e) from e
    img = img.convert("RGB")
    return img.crop(tuple(int(v) for v in region)) if region else img


def _capture_wayland(Image):
    with tempfile.TemporaryDirectory(prefix="owl-shot-") as tmp:
        f = os.path.join(tmp, "s.png")
        tried = [t for t, _a in _WAYLAND_TOOLS if shutil.which(t)]
        for tool, args in _WAYLAND_TOOLS:
            if tool not in tried:
                continue
            try:
                subprocess.run([tool, *(a.format(f=f) for a in args)], capture_output=True, timeout=20, check=False)
                if os.path.exists(f) and os.path.getsize(f):
                    with Image.open(f) as im:
                        im.load()
                        if im.convert("L").getextrema()[1] > 0:   # 全黑说明桌面拒绝了，只给了一张空图
                            return im.copy()
            except (OSError, subprocess.SubprocessError):
                continue
    raise Unavailable("Wayland 会话里截屏要靠桌面自带的截图命令，%s。GNOME 请装 gnome-screenshot，KDE 请装 spectacle，"
                      "Sway / Hyprland 请装 grim；或者改用 X11（Xorg）会话登录。"
                      % ("试过 %s 都没有成功" % "、".join(tried) if tried else "这台机器上一个都没装"))


# ───────────────────────────── 状态 ─────────────────────────────
def status() -> dict:
    """桌面能力总表（字段口径见 desktop_port.status）。"""
    from . import desktop_linux_atspi
    kind = session_kind()
    act = panic_problem()
    see = ""
    if kind == "headless":
        see = session_problem("截屏")
    elif kind == "wayland" and not any(shutil.which(t) for t, _a in _WAYLAND_TOOLS):
        see = "Wayland 会话里没有找到能用的截图命令（grim / gnome-screenshot / spectacle）。"
    elif kind == "x11":
        see = act
    els = act or desktop_linux_atspi.problem()
    one = lambda reason: {"ok": not reason, "reason": reason}  # noqa: E731
    rec = record_problem()
    return {"platform": "linux", "session": kind, "authorize_app": "", "permissions": [],
            "ready": {"see": one(see), "act": one(act), "elements": one(els), "record": one(rec), "panic": one(act)},
            "problems": [r for r in dict.fromkeys((see, act, els, rec)) if r]}


# ───────────────────────────── 其余能力转到各自的文件 ─────────────────────────────
def elements(hwnd, max_nodes: int = 4000):
    from . import desktop_linux_atspi
    why = session_problem("认控件")
    return ([], why) if why else desktop_linux_atspi.elements(hwnd, max_nodes)


def probe_point(x, y):
    from . import desktop_linux_atspi
    return None if session_problem() else desktop_linux_atspi.probe_point(x, y)


def probe_focus():
    from . import desktop_linux_atspi
    return None if session_problem() else desktop_linux_atspi.probe_focus()


def make_sink():
    from .desktop_linux_input import X11Sink
    return X11Sink()


def panic_api():
    from .desktop_linux_input import PanicKeys
    return PanicKeys()


def panic_problem() -> str:
    """X11 上能不能发按键、收热键：会话对、库齐、连得上。"""
    try:
        d = Display()
        d.close()
        _load("Xtst", _XTST_SIGS)
        _load("Xi", _XI_SIGS)
        return ""
    except Unavailable as e:
        return str(e)


def keys_blocked() -> bool:
    return False


def make_recorder_source():
    from .desktop_linux_input import RecorderKeys
    return RecorderKeys()


def record_problem() -> str:
    return session_problem("录制别的窗口里的鼠标和键盘") or panic_problem()


def ime_open():
    from . import desktop_linux_input
    return desktop_linux_input.ime_open()
