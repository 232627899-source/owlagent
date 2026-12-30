# -*- coding: utf-8 -*-
"""操作电脑·Linux 认控件：经系统无障碍总线（AT-SPI）枚举窗口里的控件、看落点 / 焦点是什么。

用 ctypes 调桌面自带的 libatspi（它负责和无障碍总线通信），不加 pip 依赖。没装这个库、无障碍没开、
或者目标程序不提供控件信息时，如实返回原因，由上层改走「看截图按坐标点」，绝不编造控件。
枚举结果和 Windows / macOS 同形，后面的分类、脱敏、读屏共用 celement。
隐私铁律：只对静态文字读内容；输入框的文字内容一次都不请求。
"""
from __future__ import annotations

import collections
import ctypes as C
import functools
import time

from .desktop_port import Unavailable

_P, _INT = C.c_void_p, C.c_int


class _Rect(C.Structure):
    _fields_ = [("x", _INT), ("y", _INT), ("width", _INT), ("height", _INT)]


_SIGS = {
    "atspi_init": (_INT, []), "atspi_get_desktop": (_P, [_INT]), "atspi_set_timeout": (None, [_INT, _INT]),
    "atspi_accessible_get_child_count": (_INT, [_P, _P]), "atspi_accessible_get_child_at_index": (_P, [_P, _INT, _P]),
    "atspi_accessible_get_parent": (_P, [_P, _P]),
    "atspi_accessible_get_name": (_P, [_P, _P]), "atspi_accessible_get_role": (_INT, [_P, _P]),
    "atspi_accessible_get_process_id": (C.c_uint, [_P, _P]), "atspi_accessible_get_state_set": (_P, [_P]),
    "atspi_state_set_contains": (_INT, [_P, _INT]),
    "atspi_accessible_get_component_iface": (_P, [_P]), "atspi_component_get_extents": (C.POINTER(_Rect), [_P, _INT, _P]),
    "atspi_component_get_accessible_at_point": (_P, [_P, _INT, _INT, _INT, _P]),
}

# AT-SPI 角色号（atspi-constants.h，数值固定不变）→ UIA 控件类型号
_ROLE_TO_UIA = {
    7: 50002, 8: 50011, 11: 50003, 31: 50008, 32: 50007, 33: 50011, 34: 50011, 35: 50011,   # 勾选框 / 勾选菜单项 / 下拉 / 列表 / 列表项 / 菜单 / 菜单栏 / 菜单项
    37: 50019, 38: 50018, 40: 50004, 42: 50012, 43: 50000, 44: 50013, 45: 50011,            # 标签页 / 标签页组 / 密码框 / 进度条 / 按钮 / 单选 / 单选菜单项
    48: 50014, 51: 50015, 52: 50016, 55: 50008, 56: 50007, 62: 50000, 63: 50021,            # 滚动条 / 滑块 / 微调 / 表格 / 单元格 / 切换按钮 / 工具栏
    98: 50008, 65: 50023, 66: 50023, 29: 50020, 61: 50004, 73: 50020, 79: 50004, 83: 50020, 88: 50005, # 列表框 / 树 / 树表 / 标签文字 / 文本 / 段落 / 输入框 / 标题 / 链接
    90: 50007, 91: 50024, 116: 50020,                                                       # 表格行 / 树项 / 静态文字
}
_ROLE_PASSWORD, _ROLE_TEXT, _ROLE_ENTRY, _ROLE_WINDOWS = 40, 61, 79, (16, 23, 69)   # 对话框 / 窗框 / 窗口
_ST_EDITABLE, _ST_FOCUSED, _ST_SHOWING, _ST_ACTIVE = 7, 12, 25, 1
_SCREEN = 0
_TOTAL_BUDGET = 8.0


@functools.lru_cache(maxsize=1)
def _libs():
    try:
        lib, gobj, glib = C.CDLL("libatspi.so.0"), C.CDLL("libgobject-2.0.so.0"), C.CDLL("libglib-2.0.so.0")
    except OSError as e:
        raise Unavailable("系统里没有无障碍组件 libatspi，认不出控件，只能看截图按位置点。"
                          "Debian / Ubuntu 请运行 sudo apt install at-spi2-core；其他发行版装同名的包。") from e
    for name, (res, args) in _SIGS.items():
        fn = getattr(lib, name)
        fn.restype, fn.argtypes = res, args
    gobj.g_object_unref.restype, gobj.g_object_unref.argtypes = None, [_P]
    glib.g_free.restype, glib.g_free.argtypes = None, [_P]
    if lib.atspi_init() not in (0, 1):      # 0＝刚初始化好，1＝早就初始化过
        raise Unavailable("连不上系统的无障碍总线，认不出控件，只能看截图按位置点。请确认是在桌面会话里启动的 OwlAgent。")
    lib.atspi_set_timeout(1500, 1500)       # 目标程序没反应时最多等 1.5 秒
    return lib, gobj, glib


def problem() -> str:
    try:
        _libs()
        return ""
    except Unavailable as e:
        return str(e)


class _Node:
    """一个控件的引用，丢掉时自动还给系统。"""
    __slots__ = ("p",)

    def __init__(self, p):
        self.p = p

    def __del__(self):
        if self.p:
            _libs()[1].g_object_unref(self.p)

    def role(self) -> int:
        return _libs()[0].atspi_accessible_get_role(self.p, None)

    def name(self) -> str:
        lib, _g, glib = _libs()
        s = lib.atspi_accessible_get_name(self.p, None)
        if not s:
            return ""
        try:
            return C.string_at(s).decode("utf-8", "replace").strip()
        finally:
            glib.g_free(s)

    def pid(self) -> int:
        return int(_libs()[0].atspi_accessible_get_process_id(self.p, None))

    def states(self) -> frozenset:
        lib, gobj, _ = _libs()
        ss = lib.atspi_accessible_get_state_set(self.p)
        if not ss:
            return frozenset()
        try:
            return frozenset(s for s in (_ST_ACTIVE, _ST_EDITABLE, _ST_FOCUSED, _ST_SHOWING) if lib.atspi_state_set_contains(ss, s))
        finally:
            gobj.g_object_unref(ss)

    def rect(self):
        lib, gobj, glib = _libs()
        comp = lib.atspi_accessible_get_component_iface(self.p)
        if not comp:
            return None
        try:
            r = lib.atspi_component_get_extents(comp, _SCREEN, None)
            if not r:
                return None
            v = (r.contents.x, r.contents.y, r.contents.x + r.contents.width, r.contents.y + r.contents.height)
            glib.g_free(r)
            return v
        finally:
            gobj.g_object_unref(comp)

    def children(self) -> list:
        lib = _libs()[0]
        n = lib.atspi_accessible_get_child_count(self.p, None)
        kids = (lib.atspi_accessible_get_child_at_index(self.p, i, None) for i in range(min(max(n, 0), 1000)))
        return [_Node(k) for k in kids if k]

    def parent(self):
        p = _libs()[0].atspi_accessible_get_parent(self.p, None)
        return _Node(p) if p else None

    def at(self, x: int, y: int):
        lib, gobj, _ = _libs()
        comp = lib.atspi_accessible_get_component_iface(self.p)
        if not comp:
            return None
        try:
            hit = lib.atspi_component_get_accessible_at_point(comp, x, y, _SCREEN, None)
            return _Node(hit) if hit else None
        finally:
            gobj.g_object_unref(comp)


def _desktop() -> _Node:
    return _Node(_libs()[0].atspi_get_desktop(0))


def _window_node(win: dict):
    """X11 窗口 → 无障碍树里的窗口节点：先按进程号找程序，再按标题、大小找窗口。"""
    best = None
    for app in _desktop().children():
        if win["pid"] and app.pid() != win["pid"]:
            continue
        for node in app.children():
            if node.role() not in _ROLE_WINDOWS:
                continue
            if node.name() == win["title"]:
                return node
            best = best or (node if win["pid"] else None)
    return best


def uia_type(role: int, states=frozenset()) -> int:
    """AT-SPI 角色 → UIA 控件类型号。「文本」角色既可能是输入框也可能是只读文字，看能不能编辑。"""
    if role == _ROLE_TEXT and _ST_EDITABLE not in states:
        return 50020
    return _ROLE_TO_UIA.get(role, 0)


def _offset(node_rect, win_rect):
    """无障碍给的坐标和 X11 对不上时的平移量。新版 GTK 只报「相对窗口」的位置，整个窗口会挪到左上角去。"""
    if not node_rect or not win_rect:
        return (0, 0)
    dx, dy = win_rect[0] - node_rect[0], win_rect[1] - node_rect[1]
    same_size = abs((node_rect[2] - node_rect[0]) - (win_rect[2] - win_rect[0])) <= 80
    return (dx, dy) if same_size and max(abs(dx), abs(dy)) > 80 else (0, 0)


def elements(hwnd, max_nodes: int = 4000):
    """枚举窗口里的控件，返回 (原始项列表, 取不到的原因)。"""
    from .desktop_linux import raw_windows
    try:
        _libs()
        win = next((w for w in raw_windows()[0] if w["hwnd"] == int(hwnd)), None)
        if win is None:
            return [], "这个窗口已经关了。"
        root = _window_node(win)
        if root is None:
            return [], ("这个程序没有把控件信息交给系统的无障碍总线，认不出控件，只能看截图按位置点。"
                        "浏览器和 Electron 类软件加上启动参数 --force-renderer-accessibility 再开就能认。")
        return walk(root, _offset(root.rect(), win["rect"]), max_nodes), ""
    except Unavailable as e:
        return [], str(e)


def walk(root, offset=(0, 0), max_nodes: int = 4000) -> list:
    """广度遍历；只看得见的才列。节点数和总时长都有上限。"""
    out, seen, deadline = [], 0, time.monotonic() + _TOTAL_BUDGET
    queue = collections.deque([(root, 0)])
    while queue and seen < max_nodes and time.monotonic() < deadline:
        node, depth = queue.popleft()
        seen += 1
        role, states = node.role(), node.states()
        if depth and _ST_SHOWING not in states:
            continue
        ct, rect = uia_type(role, states), node.rect()
        if ct and rect and rect[2] > rect[0] and rect[3] > rect[1]:
            secret = role == _ROLE_PASSWORD
            editable = ct == 50004
            out.append({"control_type": ct, "password": secret, "visible": True, "name": "" if editable else node.name(),
                        "rect": (rect[0] + offset[0], rect[1] + offset[1], rect[2] + offset[0], rect[3] + offset[1])})
            if editable:
                continue
        if depth < 60:
            queue.extend((k, depth + 1) for k in node.children())
    return out


def _describe(node) -> dict:
    from . import csafety
    role, states, name = node.role(), node.states(), node.name()
    if uia_type(role, states) == 50004:
        secure = role == _ROLE_PASSWORD
        return {"label": "", "editable": True, "password": secure,
                "secret_label": not secure and bool(name) and csafety.looks_like_secret_field_label(name)}
    if not name:                       # 点在按钮里的图标上时，名字在外面那层
        up = node.parent()
        name = up.name() if up and uia_type(up.role(), up.states()) in (50000, 50005, 50007, 50011) else ""
    return {"label": name, "editable": False, "password": False, "secret_label": False}


def _front_root():
    from .desktop_linux import foreground, raw_windows
    fg = foreground()
    win = next((w for w in raw_windows()[0] if w["hwnd"] == fg.get("hwnd")), None)
    node = _window_node(win) if win else None
    return node, win


def probe_point(x, y):
    """落点下是什么：{label, editable, password, secret_label}；探不到 → None。"""
    from .desktop_linux import raw_windows
    try:
        win = next((w for w in raw_windows()[0] if w["visible"] and not w["minimized"]
                    and w["rect"][0] <= x < w["rect"][2] and w["rect"][1] <= y < w["rect"][3]), None)
        node = _window_node(win) if win else None
        if node is None:
            return None
        dx, dy = _offset(node.rect(), win["rect"])
        for _ in range(40):            # 每次只往下走一层，走到最里面那个为止
            hit = node.at(int(x) - dx, int(y) - dy)
            if hit is None or hit.p == node.p:
                break
            node = hit
        return _describe(node)
    except Unavailable:
        return None


def probe_focus():
    """键盘焦点在什么上面；探不到 → None。"""
    try:
        root, _win = _front_root()
        if root is None:
            return None
        queue, seen, deadline = collections.deque([root]), 0, time.monotonic() + 2.0
        while queue and seen < 1500 and time.monotonic() < deadline:
            node = queue.popleft()
            seen += 1
            states = node.states()
            if _ST_FOCUSED in states and node.p != root.p:
                return _describe(node)
            if _ST_SHOWING in states or node.p == root.p:
                queue.extend(node.children())
        return None
    except Unavailable:
        return None
