# -*- coding: utf-8 -*-
"""操作电脑·macOS 认控件（辅助功能接口 AX）：枚举窗口里的控件、看落点 / 焦点是什么、切窗口、改窗口大小。

枚举结果整成和 Windows UI Automation 同形的原始项（control_type / name / rect / password），
后面的分类、脱敏、读屏、读聊天全部复用 celement 那一套，不另写。
隐私铁律：文字内容（AXValue）**只对静态文字读**；输入框、文本域、组合框的 AXValue 一次都不请求。
有界：节点数、深度、总时长三道上限；目标程序卡死时单次请求 1.5 秒超时，不会把我们一起拖住。
"""
from __future__ import annotations

import collections
import ctypes as C
import functools
import time

from .desktop_mac import CGPoint, CGRect, _Owned, key, libs, permission_problem, to_py
from .desktop_port import Unavailable

_P = C.c_void_p
_ERR_NO_PERMISSION = -25211   # kAXErrorAPIDisabled
_VALUE_POINT, _VALUE_SIZE = 1, 2
_CALL_TIMEOUT = 1.5
_TOTAL_BUDGET = 8.0
_MAX_DEPTH = 60

# AX 角色 → UIA 控件类型号（celement._UIA_CTRL 认的就是这套号）。没列的是纯容器，不单独列给模型。
_ROLE_TO_UIA = {
    "AXButton": 50000, "AXMenuButton": 50000, "AXDisclosureTriangle": 50000, "AXColorWell": 50000,
    "AXCheckBox": 50002, "AXRadioButton": 50013, "AXPopUpButton": 50003, "AXComboBox": 50003,
    "AXTextField": 50004, "AXTextArea": 50004, "AXLink": 50005,
    "AXStaticText": 50020, "AXHeading": 50020,
    "AXList": 50008, "AXTable": 50008, "AXRow": 50007, "AXOutline": 50023,
    "AXTabGroup": 50018, "AXSlider": 50015, "AXIncrementor": 50016, "AXMenuItem": 50011,
    "AXScrollBar": 50014, "AXToolbar": 50021, "AXProgressIndicator": 50012,
}
_SUBROLE_TO_UIA = {"AXTabButton": 50019, "AXOutlineRow": 50024, "AXSecureTextField": 50004}
_EDITABLE = frozenset({"AXTextField", "AXTextArea", "AXComboBox"})
# 自己没名字时，用里面的文字当名字的那几类（聊天列表的一行、网页里的链接都是这样）
_NAMED_BY_CONTENT = frozenset({50000, 50005, 50007, 50011, 50019, 50024})
_WINDOW_BUTTONS = frozenset({"AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"})


def uia_type(role: str, subrole: str = "") -> int:
    """AX 角色 + 子角色 → UIA 控件类型号；认不出 → 0。"""
    return _SUBROLE_TO_UIA.get(subrole or "", 0) or _ROLE_TO_UIA.get(role or "", 0)


# ───────────────────────────── 取属性 ─────────────────────────────
def _copy(el, attr: str):
    """取一个属性，返回**归调用方释放**的 CF 对象；没有这个属性 → None；没有权限 → 抛 Unavailable。"""
    out = _P()
    err = libs().AXUIElementCopyAttributeValue(el, key(attr), C.byref(out))
    if err == _ERR_NO_PERMISSION:
        raise Unavailable(permission_problem("accessibility") or "系统拒绝了辅助功能访问，请重启 OwlAgent 再试。")
    return out.value if err == 0 else None


def _get(el, attr: str):
    with _Owned(_copy(el, attr)) as v:
        return to_py(v)


def _rect(el):
    """元素的屏幕矩形 (左,上,右,下)；取不到 → None。"""
    L, p, s = libs(), CGPoint(), CGPoint()
    with _Owned(_copy(el, "AXPosition")) as vp, _Owned(_copy(el, "AXSize")) as vs:
        if not (vp and vs and L.AXValueGetValue(vp, _VALUE_POINT, C.byref(p)) and L.AXValueGetValue(vs, _VALUE_SIZE, C.byref(s))):
            return None
    return CGRect(p.x, p.y, s.x, s.y).ltrb()


def _name(el, role: str) -> str:
    """给人看的名字：标题 → 说明 → 帮助。静态文字的内容在 AXValue 里，只有这一类才读。"""
    if role in ("AXStaticText", "AXHeading"):
        v = _get(el, "AXValue")
        if isinstance(v, str) and v.strip():
            return v.strip()
    for attr in ("AXTitle", "AXDescription", "AXHelp"):
        v = _get(el, attr)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


_SNAP = ("AXRole", "AXSubrole", "AXPosition", "AXSize", "AXTitle", "AXDescription", "AXChildren")


@functools.lru_cache(maxsize=1)
def _snap_names():
    """一次要取的那几个属性名（CFArray 常量，建一次一直用）。"""
    arr = (_P * len(_SNAP))(*[key(a) for a in _SNAP])
    return libs().CFArrayCreate(None, arr, len(_SNAP), libs().array_cb)


def _snapshot(el):
    """一次请求取齐一个控件的基本信息：(角色, 子角色, 矩形, 名字, 子元素指针列表, 要释放的数组)。

    逐个属性取的话，一个网页几千个控件要跨进程问几万次、好几秒；合成一次问快得多。
    里面**没有 AXValue**，输入框的内容不会被顺带取回来。对方不支持批量取时退回逐个取。"""
    L, out = libs(), _P()
    if L.AXUIElementCopyMultipleAttributeValues(el, _snap_names(), 0, C.byref(out)) != 0 or not out.value:
        kids = _copy(el, "AXChildren")
        return (_get(el, "AXRole") or "", _get(el, "AXSubrole") or "", _rect(el),
                _first_text(_get(el, "AXTitle"), _get(el, "AXDescription")), _array(kids), kids)
    refs = _array(out.value)   # 没有的属性，对应位置放的是错误占位，to_py 认不出 → None
    role, subrole, _p, _s, title, desc = [to_py(r) for r in refs[:6]]
    p, s, rect = CGPoint(), CGPoint(), None
    if L.CFGetTypeID(refs[2]) == L.CFGetTypeID(refs[3]) == L.AXValueGetTypeID() \
            and L.AXValueGetValue(refs[2], _VALUE_POINT, C.byref(p)) and L.AXValueGetValue(refs[3], _VALUE_SIZE, C.byref(s)):
        rect = CGRect(p.x, p.y, s.x, s.y).ltrb()
    kids = _array(refs[6]) if L.CFGetTypeID(refs[6]) == L.CFArrayGetTypeID() else []
    return role or "", subrole or "", rect, _first_text(title, desc), kids, out.value


def _first_text(*values) -> str:
    return next((v.strip() for v in values if isinstance(v, str) and v.strip()), "")


def _app(pid: int):
    """程序的根元素（调用方释放）。请求超时设在这里，目标程序没反应时不会一直等。"""
    L = libs()
    app = L.AXUIElementCreateApplication(int(pid))
    if app:
        L.AXUIElementSetMessagingTimeout(app, _CALL_TIMEOUT)
    return app


def _array(ref):
    """CFArray → 元素指针列表（不增加引用，数组还在它们就有效）。"""
    L = libs()
    return [L.CFArrayGetValueAtIndex(ref, i) for i in range(L.CFArrayGetCount(ref))] if ref else []


# ───────────────────────────── 窗口 ─────────────────────────────
def _window_id(el):
    fn, out = libs().AXUIElementGetWindow, C.c_uint32()
    return out.value if fn and fn(el, C.byref(out)) == 0 and out.value else None


def window_titles(pid: int) -> dict:
    """某个程序各窗口的标题 {窗口号: 标题}。没有录屏权限、但有辅助功能权限时靠它补标题。"""
    out = {}
    try:
        with _Owned(_app(pid)) as app, _Owned(_copy(app, "AXWindows") if app else None) as wins:
            for w in _array(wins):
                wid, title = _window_id(w), _get(w, "AXTitle")
                if wid and isinstance(title, str) and title.strip():
                    out[wid] = title.strip()
    except Unavailable:
        pass
    return out


class _Window:
    """按窗口号找到的 AX 窗口。`with _Window(hwnd) as w:` 期间 w.app / w.el 有效。找不到 → Unavailable。"""

    def __init__(self, hwnd):
        self.hwnd = int(hwnd)

    def __enter__(self):
        from .desktop_mac import raw_windows, window_pid
        pid = window_pid(self.hwnd)
        if not pid:
            raise Unavailable("这个窗口已经关了。")
        self.app, self._wins = _app(pid), None
        try:
            self._wins = _copy(self.app, "AXWindows")
        except Unavailable:
            self.__exit__()
            raise
        els = _array(self._wins)
        self.el = next((e for e in els if _window_id(e) == self.hwnd), None)
        if self.el is None and els and libs().AXUIElementGetWindow is None:
            # 系统没有「窗口号」这个查询时，退回按位置对：同一个程序里位置大小完全一样的窗口几乎不会有两个
            rect = next((w["rect"] for w in raw_windows()[0] if w["hwnd"] == self.hwnd), None)
            self.el = next((e for e in els if rect and _rect(e) == rect), None)
        if self.el is None:
            self.__exit__()
            raise Unavailable("在这个程序里没找到对应的窗口（可能刚关掉，或它不对外提供控件信息）。")
        return self

    def __exit__(self, *_exc):
        for ref in (self._wins, self.app):
            if ref:
                libs().CFRelease(ref)
        self._wins = self.app = None


def focused_window_id():
    """正在接收键盘的窗口号；取不到 → None。"""
    L = libs()
    try:
        with _Owned(L.AXUIElementCreateSystemWide()) as sysw:
            L.AXUIElementSetMessagingTimeout(sysw, _CALL_TIMEOUT)
            with _Owned(_copy(sysw, "AXFocusedApplication")) as app, \
                    _Owned(_copy(app, "AXFocusedWindow") if app else None) as win:
                return _window_id(win) if win else None
    except Unavailable:
        return None


def focused_app_pid() -> int:
    """正在接收键盘的是哪个程序（进程号）；取不到 → 0。程序没有「焦点窗口」时（浮动面板、菜单栏小程序）靠它认。"""
    L, pid = libs(), C.c_int32()
    try:
        with _Owned(L.AXUIElementCreateSystemWide()) as sysw:
            L.AXUIElementSetMessagingTimeout(sysw, _CALL_TIMEOUT)
            with _Owned(_copy(sysw, "AXFocusedApplication")) as app:
                return int(pid.value) if app and L.AXUIElementGetPid(app, C.byref(pid)) == 0 else 0
    except Unavailable:
        return 0


def activate(hwnd) -> None:
    """把窗口切到最前面：还原最小化 → 程序置前 → 窗口抬到最上。只管发请求，切没切到由调用方读回核实。"""
    L = libs()
    with _Window(hwnd) as w:
        if _get(w.el, "AXMinimized"):
            L.AXUIElementSetAttributeValue(w.el, key("AXMinimized"), L.kCFBooleanFalse)
        L.AXUIElementSetAttributeValue(w.app, key("AXFrontmost"), L.kCFBooleanTrue)
        L.AXUIElementSetAttributeValue(w.el, key("AXMain"), L.kCFBooleanTrue)
        L.AXUIElementPerformAction(w.el, key("AXRaise"))


def window_rect(hwnd):
    with _Window(hwnd) as w:
        return _rect(w.el)


def set_window_rect(hwnd, rect) -> None:
    """移动并调整窗口。先挪位置再改大小：系统会按窗口当时所在的屏幕限制大小，顺序反了会被截短。"""
    L, (l, t, r, b) = libs(), rect
    with _Window(hwnd) as w:
        for attr, kind, x, y in (("AXPosition", _VALUE_POINT, l, t), ("AXSize", _VALUE_SIZE, r - l, b - t),
                                 ("AXPosition", _VALUE_POINT, l, t)):
            with _Owned(L.AXValueCreate(kind, C.byref(CGPoint(x, y)))) as v:
                L.AXUIElementSetAttributeValue(w.el, key(attr), v)


# ───────────────────────────── 枚举控件 ─────────────────────────────
def elements(hwnd, max_nodes: int = 4000):
    """枚举窗口里的控件，返回 (原始项列表, 取不到的原因)。

    网页和 Electron 程序平时不建控件树，要先告诉它「有辅助工具在用」才会建，而且是边用边建：
    第一遍只看到窗口自带的几个按钮时，打开开关、等数量稳定再取。"""
    why = permission_problem("accessibility")
    if why:
        return [], why
    try:
        with _Window(hwnd) as w:
            items = _walk(w.el, max_nodes)
            if any(it["_real"] for it in items):
                return _strip(items), ""
            L, prev = libs(), len(items)
            for attr in ("AXManualAccessibility", "AXEnhancedUserInterface"):
                L.AXUIElementSetAttributeValue(w.app, key(attr), L.kCFBooleanTrue)
            for _ in range(6):
                time.sleep(0.45)
                items = _walk(w.el, max_nodes)
                if len(items) == prev and any(it["_real"] for it in items):
                    break
                prev = len(items)
            return _strip(items), ""
    except Unavailable as e:
        return [], str(e)


def _strip(items):
    return [{k: v for k, v in it.items() if not k.startswith("_")} for it in items]


def _walk(root, max_nodes: int):
    """广度遍历。先遍历到的在上层，节点数封顶时丢的是最深处的细节，不会漏掉整块区域。"""
    L, deadline = libs(), time.monotonic() + _TOTAL_BUDGET
    bounds = _rect(root)
    out, held, by_index = [], [], {}
    queue = collections.deque([(root, 0, -1)])   # (元素, 深度, 最近一个「列出来的」祖先在 out 里的下标)
    seen = 0
    try:
        while queue and seen < max_nodes and time.monotonic() < deadline:
            el, depth, owner = queue.popleft()
            seen += 1
            role, subrole, rect, name, kids, ref = _snapshot(el)
            if ref:
                held.append(ref)                  # 子元素指针跟着这个数组活，遍历完再一起放
            shown = bool(rect and rect[2] > rect[0] and rect[3] > rect[1] and _overlaps(rect, bounds))
            if depth and rect and not shown:
                continue                          # 滚出可视区的行不列、也不往下走（长列表里绝大多数都是这种）
            ct = uia_type(role, subrole)
            if ct and shown:
                editable = role in _EDITABLE or subrole == "AXSecureTextField"
                if editable:
                    name = ""
                elif ct == 50020 or not name:
                    name = _name(el, role)
                by_index[len(out)] = ct
                out.append({"control_type": ct, "name": name, "rect": rect, "visible": True,
                            "password": subrole == "AXSecureTextField",
                            "_real": subrole not in _WINDOW_BUTTONS and ct != 50020})
                if ct == 50020 and name:          # 静态文字顺手给「没有自己名字」的上一层用
                    if owner >= 0 and not out[owner]["name"] and by_index[owner] in _NAMED_BY_CONTENT:
                        out[owner]["name"] = name[:80]
                else:
                    owner = len(out) - 1
                if editable:
                    continue                      # 输入框里面的文字节点就是用户打的字，不往下走
            if depth < _MAX_DEPTH:
                queue.extend((k, depth + 1, owner) for k in kids)
    finally:
        for ref in held:
            L.CFRelease(ref)
    return out


def _overlaps(a, b) -> bool:
    return not b or (a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3])


# ───────────────────────────── 单点探测：落点 / 焦点 ─────────────────────────────
def _describe(el) -> dict:
    """{label, editable, password, secret_label}。输入框只回布尔，标签当场化成「像不像密码 / 验证码」，不外传。"""
    role, subrole = _get(el, "AXRole") or "", _get(el, "AXSubrole") or ""
    if role in _EDITABLE or subrole == "AXSecureTextField":
        secure = subrole == "AXSecureTextField"
        return {"label": "", "editable": True, "password": secure, "secret_label": not secure and _secret_named(el)}
    label = _name(el, role)
    if not label:   # 点在按钮的图标上时，名字在外面那层按钮身上
        with _Owned(_copy(el, "AXParent")) as parent:
            if parent and uia_type(_get(parent, "AXRole") or "") in _NAMED_BY_CONTENT:
                label = _name(parent, "")
    return {"label": label, "editable": False, "password": False, "secret_label": False}


def _secret_named(el) -> bool:
    from . import csafety
    texts = [_get(el, a) for a in ("AXTitle", "AXDescription", "AXPlaceholderValue")]
    with _Owned(_copy(el, "AXTitleUIElement")) as t:
        texts.append(_get(t, "AXValue") if t else None)
    return any(isinstance(s, str) and s and csafety.looks_like_secret_field_label(s) for s in texts)


def probe_point(x, y):
    """落点 (x,y) 下是什么。返回 _describe 的字典；探不到（没权限 / 程序没反应 / 那里没有控件）→ None。"""
    L = libs()
    if not L.AXIsProcessTrusted():
        return None
    try:
        with _Owned(L.AXUIElementCreateSystemWide()) as sysw:
            L.AXUIElementSetMessagingTimeout(sysw, _CALL_TIMEOUT)
            out = _P()
            if L.AXUIElementCopyElementAtPosition(sysw, float(x), float(y), C.byref(out)) != 0:
                return None
            with _Owned(out.value) as el:
                return _describe(el) if el else None
    except Unavailable:
        return None


def probe_focus():
    """键盘焦点在什么上面。同 probe_point；探不到 → None。

    有些程序的密码框不报「安全输入框」，但系统的「安全输入」开着、开它的正好就是最前面这个程序，也按密码框算。"""
    from .desktop_mac import session_state
    L = libs()
    if not L.AXIsProcessTrusted():
        return None
    try:
        with _Owned(L.AXUIElementCreateSystemWide()) as sysw:
            L.AXUIElementSetMessagingTimeout(sysw, _CALL_TIMEOUT)
            with _Owned(_copy(sysw, "AXFocusedUIElement")) as el:
                info = _describe(el) if el else None
            if info is None or not (info["editable"] or info["password"]):
                pid = C.c_int32()
                with _Owned(_copy(sysw, "AXFocusedApplication")) as app:
                    if app and L.AXUIElementGetPid(app, C.byref(pid)) == 0 and pid.value == session_state()["secure_pid"] != 0:
                        return {"label": "", "editable": True, "password": True, "secret_label": False}
            return info
    except Unavailable:
        return None
