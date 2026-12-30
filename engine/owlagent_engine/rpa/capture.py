# -*- coding: utf-8 -*-
"""RPA 录制·桌面捕获层（用户 2026-08-17 第二十轮·WP5 接面）。

设计：每个系统有一个事件来源，在自己的线程里收「按下了什么键、打出了什么字、点了哪里」；本文件的主循环把它们整成同一种事件，
认控件、截图这些慢活也在主循环里做，再慢也不漏键。macOS / Linux 的来源在 desktop_mac_events.RecorderTap / desktop_linux_input.RecorderKeys，
Windows 的是下面的 WinKeys（ctypes 零依赖·与 chotkey/cexec 同族手法）——
· 鼠标点击：GetAsyncKeyState 边沿检测 + GetCursorPos + 点中的窗口标题；控件名由主循环用 celement.label_at_point 认；
· 键盘打字：VK 轮询拼文本（Shift 感知），回车/Tab/点击时结算成一条 input 事件；Backspace 回删；
· 窗口切换：前台窗口标题变化记 navigate 标记；
· 全程不钩系统（不装 SetWindowsHookEx·不驻留 DLL）——纯轮询，录制进程停即净。
事件格式与 recorder.make_event 对齐（type/target/value/window/process/timestamp）。
"""
import collections
import ctypes
import json
import queue
import re
import threading
import time
from ctypes import wintypes

from .. import cexec, cinput, desktop_port

user32 = ctypes.windll.user32 if hasattr(ctypes, "windll") else None
imm32 = ctypes.windll.imm32 if hasattr(ctypes, "windll") else None


def _ime_open():
    """前台窗口的中文输入法此刻是否开着（只读状态位·绝不读输入框内容——隐私铁律照守）。
    取不到（非视窗/接口缺失）如实返回 None=未知，绝不当开着也不当关着。"""
    nat = desktop_port.native()
    if nat is not None:
        return nat.ime_open()
    if not imm32 or not user32:
        return None
    try:
        # 别的程序的输入法上下文拿不到（ImmGetContext 只对自己的窗口有效），要向它的默认输入法窗口问「开着没有」。
        # 带 50 毫秒超时：对方卡住时宁可答「不知道」，不能把录制拖住漏键。
        imm32.ImmGetDefaultIMEWnd.restype = wintypes.HWND
        imm32.ImmGetDefaultIMEWnd.argtypes = [wintypes.HWND]
        user32.GetForegroundWindow.restype = wintypes.HWND
        ime = imm32.ImmGetDefaultIMEWnd(user32.GetForegroundWindow())
        if not ime:
            return None
        out = ctypes.c_size_t()
        user32.SendMessageTimeoutW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t,
                                               wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)]
        user32.SendMessageTimeoutW.restype = ctypes.c_ssize_t
        ok = user32.SendMessageTimeoutW(ime, _WM_IME_CONTROL, _IMC_GETOPENSTATUS, 0, _SMTO_ABORTIFHUNG, 50, ctypes.byref(out))
        return bool(out.value) if ok else None
    except Exception:  # noqa: BLE001 状态取不到不连累录制
        return None


_WM_IME_CONTROL, _IMC_GETOPENSTATUS, _SMTO_ABORTIFHUNG = 0x0283, 0x0005, 0x0002


VK_LBUTTON = 0x01
VK_RBUTTON = 0x02
VK_MBUTTON = 0x04
VK_BACK = 0x08
VK_TAB = 0x09
VK_RETURN = 0x0D
VK_SHIFT = 0x10
VK_SPACE = 0x20
VK_CTRL, VK_ALT, VK_CAPITAL, VK_LWIN, VK_RWIN, VK_LCTRL, VK_RALT = 0x11, 0x12, 0x14, 0x5B, 0x5C, 0xA2, 0xA5

_SHIFT_MAP = {
    "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
    "-": "_", "=": "+", "[": "{", "]": "}", "\\": "|", ";": ":", "'": "\"", ",": "<", ".": ">", "/": "?", "`": "~",
}

# 键盘轮询要扫的全部「可打印键」VK（2026-08-19 用户真机「www.baidu.com 录成 wwwbaiducom」根修：
# 原先只扫 0x20-0x7E，标点符号的 VK 全在 0xBA-0xC0（OEM 键区）——分号/句号/逗号/斜杠/引号从来没被录进去，
# _vk_to_char 里备好的映射根本轮不到用。这里显式列全，单元测试钉死 0xBE（句号）必须在扫描集里。）
# 0xDB-0xDE（方括号、反斜杠、引号）当时漏了，路径、JSON、带引号的字照样录丢，2026-12-23 补上；
# 测试改成按映射表核对：凡是 _vk_to_char 认得的键都必须在扫描集里。
TYPED_VKS = tuple(range(0x20, 0x7F)) + (0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF, 0xC0, 0xDB, 0xDC, 0xDD, 0xDE)

# 打不出字、但按下去有动作的键：方向键、Home / End、翻页、Del、Esc、F1~F12……以前全部悄悄丢掉，现在各记一步。
_NAMED_VKS = {vk: name for name, vk in cinput._KEY_VK.items()
              if 0x21 <= vk <= 0x28 or vk in (0x2D, 0x2E, 0x1B) or 0x70 <= vk <= 0x7B}
_SCAN_VKS = tuple(v for v in TYPED_VKS if v not in (VK_LWIN, VK_RWIN)) + tuple(v for v in _NAMED_VKS if v not in TYPED_VKS)
_SPECIAL_VKS = (VK_RETURN, VK_TAB, VK_BACK)
_BUTTON_VKS = frozenset({VK_LBUTTON, VK_RBUTTON, VK_MBUTTON})
_WATCH_VKS = _SCAN_VKS + _SPECIAL_VKS + tuple(_BUTTON_VKS)
# 切窗口的组合不记：回放时每一步本来就会先切到当时那个窗口，再按一遍反而切乱。
_SKIP_COMBOS = frozenset({"alt+tab", "alt+shift+tab", "cmd+tab", "shift+cmd+tab", "ctrl+alt+esc", "control+alt+esc"})
_MOD_ORDER = ("ctrl", "control", "alt", "shift", "win", "cmd")   # Mac 上的 Control 记成 control，见 desktop_mac_events


def _combo(mods, name):
    """修饰键 + 主键 → 'ctrl+shift+z'（写法与执行层认的一致）。"""
    return "+".join([m for m in _MOD_ORDER if m in mods] + [name])


def _vk_name(vk):
    """键码 → 组合键里用的名字；认不出 → 空串。"""
    if 0x30 <= vk <= 0x39 or 0x41 <= vk <= 0x5A:
        return chr(vk).lower()
    name = next((n for n, v in cinput._KEY_VK.items() if v == vk), "")
    return name or (_vk_to_char(vk, False) or "")


def _caps_on():
    """大写锁定开着没有。取不到 → False。"""
    try:
        return bool(user32.GetKeyState(VK_CAPITAL) & 1) if user32 is not None else False
    except Exception:  # noqa: BLE001
        return False


def _held_mods():
    """此刻按着的 ctrl / alt / win（Windows 轮询用）。AltGr 在系统里报成「左 Ctrl + 右 Alt」，那是在打字，不算组合键。"""
    ctrl, alt = _key_down(VK_CTRL), _key_down(VK_ALT)
    if ctrl and alt and _key_down(VK_RALT) and _key_down(VK_LCTRL):
        ctrl = alt = False
    win = _key_down(VK_LWIN) or _key_down(VK_RWIN)
    return {n for n, on in (("ctrl", ctrl), ("alt", alt), ("win", win)) if on}


def _key_down(vk):
    return user32 is not None and (user32.GetAsyncKeyState(vk) & 0x8000) != 0


def _cursor_pos():
    if user32 is None:
        from .. import cscreen
        return cscreen.get_cursor_pos() or (0, 0)
    pt = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    return pt.x, pt.y


def _foreground_process():
    """正在操作的程序名（认浏览器用：有的系统上窗口标题只有网页名，看不出是浏览器）。取不到 → 空串。"""
    try:
        from .. import cscreen
        return cscreen.foreground_window().get("process") or ""
    except Exception:  # noqa: BLE001
        return ""


def _foreground_title():
    if user32 is None:
        from .. import cscreen
        return cscreen.foreground_window().get("title") or ""
    try:
        return _title_of(user32.GetForegroundWindow())
    except Exception:  # noqa: BLE001
        return ""


def _title_of(hwnd):
    n = user32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value or ""


_GA_ROOTOWNER = 3


def _window_at(x, y):
    """点中的那个窗口的标题。点到后面的窗口时，按下那一刻前台还是原来那个，所以看鼠标底下的。
    菜单和下拉列表没有标题，算它所属的程序；任务栏没有标题也不属于前台程序 → 空串。取不到 → 前台窗口的标题。"""
    if user32 is None:
        return _foreground_title()
    try:
        user32.WindowFromPoint.argtypes, user32.WindowFromPoint.restype = [wintypes.POINT], wintypes.HWND
        user32.GetAncestor.argtypes, user32.GetAncestor.restype = [wintypes.HWND, wintypes.UINT], wintypes.HWND
        hit = user32.WindowFromPoint(wintypes.POINT(x, y))
        hwnd = user32.GetAncestor(hit, _GA_ROOTOWNER) or hit
        title = _title_of(hwnd)
        if title or not hwnd:
            return title or _foreground_title()
        pids = []
        for h in (hwnd, user32.GetForegroundWindow()):
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
            pids.append(pid.value)
        return _foreground_title() if pids[0] == pids[1] else ""
    except Exception:  # noqa: BLE001
        return _foreground_title()


def _vk_to_char(vk, shift):
    if 0x41 <= vk <= 0x5A:  # A-Z
        c = chr(vk)
        return c if shift else c.lower()
    if 0x30 <= vk <= 0x39:  # 0-9
        c = chr(vk)
        return _SHIFT_MAP.get(c, c) if shift else c
    # 小键盘（2026-09-12·rpa-browse-13 审查发现：TYPED_VKS 本就扫它们，却没字符映射、静默丢弃）：
    #   数字小键盘在中文场景是高频（报价/数量顺手用小键盘）——NUMPAD 无 Shift 变体（NumLock 由系统管，录到即数字）。
    if 0x60 <= vk <= 0x69:  # VK_NUMPAD0-9
        return str(vk - 0x60)
    if vk == 0x6E:          # VK_DECIMAL
        return "."
    if vk == 0x6A:          # VK_MULTIPLY
        return "*"
    if vk == 0x6B:          # VK_ADD
        return "+"
    if vk == 0x6D:          # VK_SUBTRACT
        return "-"
    if vk == 0x6F:          # VK_DIVIDE
        return "/"
    if vk == VK_SPACE:
        return " "
    # 主键盘符号区
    base = {0xBD: "-", 0xBB: "=", 0xDB: "[", 0xDD: "]", 0xDC: "\\", 0xBA: ";", 0xDE: "'", 0xBC: ",", 0xBE: ".", 0xBF: "/", 0xC0: "`"}
    c = base.get(vk)
    if c:
        return _SHIFT_MAP.get(c, c) if shift else c
    return None


def _probe_secret_field(x, y):
    """把「落点是不是密码 / 验证码框」收成一个布尔。**探测出任何岔子都当非密码**（绝不挡录制）——
    含桩件 / 无障碍接口本身抛异常的情形（_password_field_at 内部已兜一层，这里再兜一层给外部替换件）。"""
    try:
        r = _password_field_at(x, y) or {}
        return bool(r.get("password") or r.get("secret_label"))
    except Exception:  # noqa: BLE001 探测失败一律按非密码处理
        return False


def _probe_focus_secret():
    """把「键盘焦点框是不是密码框」收成一个布尔（同样绝不抛，绝不挡录制）。"""
    try:
        return bool(_focus_is_password())
    except Exception:  # noqa: BLE001 焦点探测失败一律按非密码处理
        return False


def _password_field_at(x, y):
    """探屏幕落点下那个控件是不是密码 / 验证码框（只回两个布尔·绝不外传标签或内容原文）。
    走 celement.password_field_at 这一处真源（operate._password_field_at 是同款封装）。
    任何意外 → {password:False, secret_label:False}：探不到一律按非密码处理，绝不挡录制。
    抽成模块级一处，是为了测试能 monkeypatch 成定值（与 operate._password_field_at 同一手法）。"""
    try:
        from .. import celement
        r = celement.password_field_at(x, y)
        return r if isinstance(r, dict) else {"password": False, "secret_label": False}
    except Exception:  # noqa: BLE001 探测失败绝不连累录制
        return {"password": False, "secret_label": False}


def _focus_is_password():
    """键盘焦点停在密码 / 验证码框里吗——补「账号 → Tab → 密码」这条最常见的登录路径：按 Tab 进密码框时鼠标还停在账号框上，
    只按光标位置探必漏。怎么问只有 celement.focused_field 那一处；取不到 → False，绝不抛。"""
    from .. import celement
    info = celement.focused_field()
    return bool(info.get("password") or info.get("secret_label"))


# ───────────────────────────── Windows 的事件来源 ─────────────────────────────
_NATIVE_NAMED = frozenset(_NAMED_VKS.values()) | {"enter", "tab"}
_STAY_KEYS = frozenset({"left", "right", "up", "down", "home", "end", "pageup", "pagedown", "del", "insert", "backspace"})


def _moves_focus(ev):
    """这一下可能把键盘焦点挪走：点击、回车、Tab、Esc、功能键、快捷键。在框里移光标、删字的不算。"""
    if ev["k"] == "down":
        return True
    return bool(set(ev["mods"]) - {"shift"}) or (ev["name"] in _NATIVE_NAMED and ev["name"] not in _STAY_KEYS)


_POLL_GAP = 0.01        # 秒：隔多久看一遍键盘鼠标
_FOCUS_GAP = 0.05       # 秒：隔多久看一次要不要再问焦点
_FOCUS_RETRY = 0.4      # 秒：问了没答上来、又没有接着打字，隔多久再问
_FOCUS_SETTLE = 0.15    # 秒：点击 / Tab 之后等程序把焦点挪过去再问，问早了答的还是上一个框
_TITLE_ECHO = 0.1       # 秒：打完字这么快标题就变，是标题跟着内容走，不是换了页
_FOCUS_FRESH = 0.5      # 秒：「不是密码框」这个回答管多久
_FOCUS_PATIENCE = 50    # 轮（每轮 20 毫秒）：结算时还没问出结果，一段焦点总共最多等这么久
_EDIT_MARKS = re.compile(r"[\s*•●]+")     # 编辑器一改内容就加在标题上的记号


class _Focus:
    """键盘焦点没挪过地方的一段时间。

    「是不是密码框」要跨进程问，赶不上打字的速度；等主循环处理到再问，用户可能已经打完密码换了页。所以字先记在当时这一段名下，
    只认这一段还没结束时得到的回答：答过一次「是」，整段都算密码；一直没有答上来，也按密码处理。"""
    __slots__ = ("since", "typed", "asked", "clear", "plain", "loose", "secret", "patience", "ready", "retitled")

    def __init__(self, now, ready=None, retitled=False):
        self.since = now                # 焦点从什么时候起停在这里
        self.ready = now + _FOCUS_SETTLE if ready is None else ready    # 从什么时候起可以当场认定
        self.retitled = retitled        # 上一段打过字、标题跟着变，才重开的这一段。换窗口带来的标题变化不算
        self.typed = float("-inf")      # 最近一次打字的时刻
        self.asked = float("-inf")      # 最近一次去问的时刻
        self.clear = float("-inf")      # 最近一次答「不是密码框」的那一问，是什么时候问的
        self.plain = float("-inf")      # 最近一次当场看出「不是密码框」的时刻（系统自带的编辑框）
        self.loose = 0                  # 最近一次答「不是密码框」以后又打了几个字
        self.secret = False
        self.patience = _FOCUS_PATIENCE

    def unsure(self):
        return max(self.clear, self.plain) < max(self.since, self.typed - _FOCUS_FRESH)


class WinKeys:
    """Windows 录制用的事件来源，接口和事件形状同 desktop_mac_events.RecorderTap，另外带上按下那一刻的窗口、程序、输入法和焦点——
    这些等主循环慢慢处理到时早就变了。窗口标题一变也当场放一条 {"k":"window"}，先后顺序才对得上。

    两个线程：收键的只做当场就有答案的事；问焦点和输入法要等目标程序回话，另开一个，它卡住也不耽误收键。"""

    def __init__(self):
        self._q = queue.SimpleQueue()
        self._quit = threading.Event()
        self._thread = None
        self._watching = False
        self._down = set()
        self._title = _foreground_title()
        self._hwnd = None
        self._plain = False         # 焦点所在的窗口当场就看得出不是密码框
        self._ime = None
        self._focus = _Focus(time.monotonic())

    def start(self) -> None:
        why = desktop_port.windows_session_problem()
        if why:
            raise desktop_port.Unavailable(why)
        self._watching = True
        self._down = self._pressed()        # 开始之前就按着的不算
        self._thread = threading.Thread(target=self._collect, name="owlagent-rpa-record", daemon=True)
        self._thread.start()
        threading.Thread(target=self._watch, name="owlagent-rpa-focus", daemon=True).start()

    def _collect(self) -> None:
        while not self._quit.wait(_POLL_GAP):
            try:
                self.scan()
            except Exception:  # noqa: BLE001 一次没看成就看下一次，收键线程不能停
                pass

    def _buttons(self):
        """[(按钮名, 键码)]。查按键查的是实体键；系统里左右键对调过的，实体右键才是用户的左键。"""
        left, right = (VK_RBUTTON, VK_LBUTTON) if cexec.buttons_swapped(user32) else (VK_LBUTTON, VK_RBUTTON)
        return [("left", left), ("right", right), ("middle", VK_MBUTTON)]

    @staticmethod
    def _pressed():
        return {vk for vk in _WATCH_VKS if _key_down(vk)}

    def _refocus(self, **kept) -> None:
        self._focus = _Focus(time.monotonic(), **kept)

    def scan(self) -> None:
        """看一遍键盘鼠标，把刚按下的放进队列。"""
        from .. import celement
        t = int(time.time() * 1000)
        now_down, before = self._pressed(), self._down
        self._down, new = now_down, now_down - before
        fg, focus_hwnd, native_password = celement.win32_focus(user32) if user32 is not None else (0, 0, False)
        if (fg, focus_hwnd) != self._hwnd:      # 焦点自己换了窗口（弹出登录框、程序跳转）
            self._hwnd = (fg, focus_hwnd)
            self._plain = not native_password and celement.win32_plain_edit(user32, focus_hwnd)
            self._refocus(ready=time.monotonic())       # 已经换过去了，不用再等（表格打第一个字就换到格内的编辑窗口）
        title = _foreground_title()
        if title and title != self._title:      # 任务栏没有标题，切换瞬间也会短暂取不到前台，都不算换了窗口
            # 网页可能自己跳走了，跳走以后才得到的回答不能给前面打的字作证。只多了「没保存」记号的不算；
            # 问出过结果、之后只打了一两个字的也不算：标题跟着内容变的网页，刚打第一个字标题就变
            focus = self._focus
            # 已经重开过、又是刚打完字就变的也不算，不然每打一个字重开一次，整行都问不出结果
            echo = focus.retitled and time.monotonic() - focus.typed < _TITLE_ECHO
            if (focus.clear < focus.since or focus.loose > 2) and not echo and _EDIT_MARKS.sub("", title) != _EDIT_MARKS.sub("", self._title):
                self._refocus(ready=focus.ready, retitled=focus.typed >= focus.since)   # 焦点窗口没换，当场认定的时间接着算
            self._title = title
            self._q.put({"k": "window", "window": title, "t": t})
        for button, vk in self._buttons():
            if vk in new:
                x, y = _cursor_pos()
                self._put({"k": "down", "button": button, "x": x, "y": y, "window": _window_at(x, y), "t": t})
            if vk in before and vk not in now_down:     # 有的网页等松开鼠标才把焦点挪过去
                self._refocus()
        keys = new - _BUTTON_VKS
        if not keys:
            return
        shift, held = _key_down(VK_SHIFT), _held_mods()
        for vk in sorted(keys, key=lambda v: (v not in _SPECIAL_VKS, v)):
            char = ""
            if vk not in _SPECIAL_VKS and vk not in _NAMED_VKS:
                # 大写锁定只影响字母：开着时 Shift 反过来
                char = _vk_to_char(vk, shift != _caps_on() if 0x41 <= vk <= 0x5A else shift) or ""
            x, y = _cursor_pos()
            self._put({"k": "key", "name": _vk_name(vk), "char": char, "mods": sorted(held | ({"shift"} if shift else set())),
                       "window": self._title, "x": x, "y": y, "secret": native_password, "t": t})

    def _put(self, ev) -> None:
        ev["process"] = _foreground_process()
        if self._watching:
            ev.update(focus=self._focus, ime=self._ime)
        moved = _moves_focus(ev)
        if not moved and ev["char"]:
            now = time.monotonic()
            self._focus.typed = now                 # 先记后放：主循环拿到这个字时，这一段已经知道要重新问过才算数
            self._focus.loose += 1
            if self._plain and now >= self._focus.ready:    # 刚按过 Tab 的不算：程序还没来得及换框，字是打给下一个框的
                self._focus.plain = now
        self._q.put(ev)
        if moved:
            self._refocus()

    def _watch(self) -> None:
        try:
            # 这个线程自己先占住 COM，免得每问一次都把整套组件装卸一遍；用多线程模式（0），它平时在等待，不处理窗口消息
            ctypes.windll.ole32.CoInitializeEx(None, 0)
        except Exception:  # noqa: BLE001 占不住也能问，只是慢一点
            pass
        while not self._quit.wait(_FOCUS_GAP):
            try:
                self._ime = _ime_open()
                self.ask_focus()
            except Exception:  # noqa: BLE001 这一次没问成就下一次再问；一直问不成，字按密码处理
                pass

    def ask_focus(self) -> None:
        """这一段里还没问过、或者问过之后又打了字，就问一次。每段开头那一问也顺带让网页提前建好无障碍内容。"""
        from .. import celement
        focus, asked = self._focus, time.monotonic()
        latest = max(focus.since, focus.typed)
        if focus.secret or asked < focus.since + _FOCUS_SETTLE or focus.clear >= latest \
                or (focus.asked >= latest and asked - focus.asked < _FOCUS_RETRY):
            return
        focus.asked = asked
        info = celement._windows_focus()
        self._quit.wait(_POLL_GAP * 2)          # 收键隔 10 毫秒才看一次，等它再看一遍，确认问的时候焦点没有挪走
        if focus is not self._focus:
            return
        if info["password"] or info["secret_label"]:
            focus.secret = True
        elif info["known"] or info["seen"] == "window":     # 整个自绘窗口再问也一样，只能和以前一样照实录
            focus.clear, focus.loose, focus.patience = asked, 0, _FOCUS_PATIENCE

    def await_answer(self, focus) -> None:
        """这一段焦点没挪走、只是还没来得及问出结果：在主循环里等那个线程答上来，收键不受影响。
        一直问不出来的，一段焦点总共只等一秒左右，不能每结算一次又等一次。"""
        while focus is self._focus and focus.unsure() and not focus.secret and focus.patience:
            focus.patience -= 1
            self._quit.wait(_POLL_GAP * 2)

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


class DesktopCapture:
    """桌面操作捕获器。record() 处理一帧；事件进 self.events。
    source：事件来源（start / poll / stop），已经 start 过；不给就每帧自己看一遍键盘鼠标，录制时不要这样用——认控件、截图期间会漏键。"""

    def __init__(self, source=None):
        self.events = []
        self._source = source
        self._keys = WinKeys() if source is None else None
        self._raw = {}               # 正在处理的那条原始事件：时刻和程序名以它为准，不用处理到它的时候
        self._pending = collections.deque()   # 取来还没处理的原始事件
        self._blocked = False        # 上一次看时系统是不是正挡着按键
        self._checked_at = float("-inf")
        self._blind_secret = False   # 系统正挡着按键（安全输入）：这期间打的字一个都收不到，只知道「在密码框里打过字」
        self._typing = ""           # 正在累积的打字
        self._typing_target = None  # 打字落点（开始打字时的窗口）
        self._typing_ime = False    # 这段打字期间中文输入法开过（上屏文字可能与按键流不符·如实标注）
        self._typing_secret = False  # 这段打字落在密码 / 验证码框（原文绝不进事件·只留长度）
        self._typing_unsure = False  # 没能看清是不是密码框（同样不留原文，另外打标让人核对）
        self._typing_focus = []      # 这段字打在哪几段焦点里（见 _Focus）
        self._typing_raw = {}        # 最后一个字的原始事件
        self._focus_secret = False   # 最近一次点击落在密码框（按 Tab 换框前的粘性证据）
        self._tabbed = False         # 上一次挪焦点用的是键盘，没有点击落点可以作证
        self._last_title = _foreground_title()
        self._shots_dir = ""  # 留证截图目录（run_capture_loop 注入）

    def _event(self, kind, title, **more):
        """追加一条事件（窗口、程序、时间统一在这里带上）。"""
        self.events.append({"type": kind, "target": {"window": title}, "window": title, **self._stamp(self._raw), **more})

    @staticmethod
    def _stamp(raw):
        return {"process": raw["process"] if "process" in raw else _foreground_process(),
                "timestamp": raw.get("t") or int(time.time() * 1000)}

    def _hotkey(self, value, title):
        """一次按键或组合键：先结算前面打的字，再单独记一步。"""
        self._flush_typing()
        if value not in _SKIP_COMBOS:
            self._event("hotkey", title, value=value)

    def _typed(self, char, title):
        """打出了一个字。"""
        raw = self._raw
        focus = raw.get("focus")
        if not self._typing:
            self._typing_target = title
            self._typing_focus, self._typing_unsure = [], False
            # 开打前定一次「这段字是不是打进密码框」：三条独立证据取或，只增不减——
            # ①光标落点探测 ②最近一次点击的粘性证据 ③键盘焦点（补 Tab 进密码框那条路）。
            # 来源当场带了焦点的，③ 看它带来的，结算时定；没带的只能现在问。
            self._typing_secret = bool(
                _probe_secret_field(*((raw["x"], raw["y"]) if "x" in raw else _cursor_pos()))
                or self._focus_secret or (focus is None and _probe_focus_secret()))
            if focus is None and not self._typing_secret:
                self._typing_unsure = self._asked_too_late()
        self._typing_secret = self._typing_secret or bool(raw.get("secret"))
        if focus is not None and focus not in self._typing_focus:
            self._typing_focus.append(focus)
        if raw["ime"] if "ime" in raw else _ime_open():  # 有一个键是在输入法开着时按的，整段打字都标上
            self._typing_ime = True
        self._typing += char
        self._typing_raw = raw

    def _asked_too_late(self):
        """Linux 要在处理到这个字时现查焦点，查一次可能要一两秒。用 Tab 换的框、后面又已经排着回车 / Tab，
        说明查到的可能是下一个框，不能当成「不是密码框」。用鼠标点的框有落点作证，不受影响；macOS 在密码框里根本不给按键。"""
        if not self._tabbed or not getattr(self._source, "asks_focus_late", False):
            return False
        self._pending.extend(self._source.poll())
        return any(_moves_focus(e) for e in self._pending)

    def _erase(self, title):
        """退格：删掉正在累积的最后一个字；前面没有累积的字，说明删的是框里原有的内容，要单独记一步，不能丢。"""
        if self._typing:
            self._typing = self._typing[:-1]
        else:
            self._hotkey("backspace", title)

    def finish(self):
        """录制结束：把还没结算的最后一段打字记下来，再停掉事件来源。"""
        if self._source is not None:
            self.record()          # 先把队列里剩下的取完
        self._flush_typing()
        if self._source is not None:
            self._source.stop()

    def _flush_typing(self):
        if self._blind_secret:
            self._blind_secret = False
            if not self._typing:
                self._event("input", self._last_title, value="***", secret=True, blind=True)
        if self._typing:
            if self._typing_focus and not self._typing_secret:
                self._source.await_answer(self._typing_focus[-1])
            secret = bool(self._typing_secret or any(f.secret for f in self._typing_focus))
            unsure = not secret and bool(self._typing_unsure or any(f.unsure() for f in self._typing_focus))
            secret = secret or unsure
            ev = {
                "type": "input", "value": ("***" if secret else self._typing),
                "target": {"window": self._typing_target or ""},
                "window": self._typing_target or "",
                **self._stamp(self._typing_raw),
            }
            if secret:
                # 密码 / 验证码框：原文一个字都不进事件、不进 events.jsonl、不进任何落盘件。
                # 只留长度供预览核对「是不是我刚打的那个密码」（不是黑盒）；转 DSL 时这步变成 ${密码N} 凭据变量。
                ev["secret"] = True
                ev["secret_len"] = len(self._typing)
            if unsure:
                ev["unsure"] = True   # 预览和转流程时说明「没看清」，不冤枉成密码
            if self._typing_ime:
                # 输入法开着时按键流≠上屏字（拼音键/候选空格）——如实打标，预览/转换层给出核对提醒
                ev["ime"] = True
            self.events.append(ev)
            self._typing = ""
            self._typing_target = None
            self._typing_ime = False
            self._typing_secret = self._typing_unsure = False
            self._typing_focus, self._typing_raw = [], {}

    def _on_click(self, button, at=None):
        x, y = at or _cursor_pos()
        title = self._raw["window"] if "window" in self._raw else _foreground_title()
        label = ""
        try:
            from .. import celement  # 复用 UIA 控件识别（定位器 nearby_text 的原料）
            label = celement.label_at_point(x, y) or ""
        except Exception:  # noqa: BLE001 识别不到就空着（质量分会如实反映）
            pass
        self._flush_typing()  # 先按「上一个焦点」的状态结算上一段打字
        self._focus_secret = _probe_secret_field(x, y)  # 再更新焦点证据：本次点进去的框是不是密码框（粘性到下次换框）
        shot = self._grab_shot(x, y)  # 截屏留证（预览时人眼核对「点的是哪」）
        self.events.append({
            "type": "click",
            "target": {"x": x, "y": y, "window": title, "label": label[:80], "button": button},
            "window": title,
            "shot": shot,
            **self._stamp(self._raw),
        })

    def _grab_shot(self, x, y):
        """点击点周边截一小块存 PNG（recording/shots/）。失败返回空串不连累录制。"""
        try:
            import os
            from .. import cscreen
            if not self._shots_dir:
                return ""
            # 按整块虚拟桌面夹取，不按 0 夹：左边 / 上边的副屏坐标是负数，夹成 0 就截到主屏去了
            l, t, w, h = cscreen.virtual_screen_bounds()
            box = (x - 160, y - 120, x + 160, y + 120)
            if w and h:
                box = (max(l, box[0]), max(t, box[1]), min(l + w, box[2]), min(t + h, box[3]))
            r = cscreen.capture_screen(box, all_screens=True)
            if not r["ok"]:
                return ""
            img = r["image"]
            img.thumbnail((240, 180))
            name = f"shot_{len(self.events)+1}.png"
            img.save(os.path.join(self._shots_dir, name), "PNG")
            return name
        except Exception:  # noqa: BLE001
            return ""

    def record(self):
        """处理一帧（主循环按 ~20ms 调用）：取来新的原始事件，按先后整成录制事件。打出的字由来源给，布局、大写锁定都已算好。"""
        if self._keys is not None:
            self._keys.scan()
        self._pending.extend((self._keys or self._source).poll())
        title = self._last_title
        if self._watches_window():
            now = time.monotonic()
            if not self._pending and now - self._checked_at < _WINDOW_CHECK_GAP:
                return                  # 没有新事件时不必每帧都查一遍窗口列表，那比等事件本身费电得多
            self._checked_at = now
            title = self._check_window()
        blocked = _keys_blocked()
        if blocked and not self._blocked:
            self._blind_secret = True   # 进密码框记一次；停在里面期间不重复记
        self._blocked = blocked
        while self._pending:
            ev = self._raw = self._pending.popleft()
            if ev["k"] == "window":
                title = self._check_window(ev["window"])
            elif ev["k"] == "down":
                self._on_click(ev["button"], at=(ev["x"], ev["y"]))
                self._tabbed = False
            else:
                self._key(ev, title)
        self._raw = {}

    def _watches_window(self):
        """窗口有没有换要不要自己去看。Windows 的来源会当场报上来，macOS / Linux 的不会。"""
        return self._keys is None and not isinstance(self._source, WinKeys)

    def _key(self, ev, title):
        mods, name, char = set(ev["mods"]), ev["name"], ev["char"]
        held = mods - {"shift"}
        if char and held == {"alt"} and not char.isascii():
            held = set()            # Mac 上 Option+键 打出的是特殊符号（如 Option+8 是 •），属于打字
        if name == "backspace" and not held:
            self._erase(title)
        elif held or name in _NATIVE_NAMED or not char:
            # Ctrl+V 这类组合绝不能当打字记：否则回放时往文档里打出一个 v，真正的粘贴却没发生
            if name:
                self._hotkey(_combo(mods, name), title)
                self._focus_secret = self._focus_secret and name != "tab"   # Tab 换框了，上一次点击留下的粘性证据当场作废（下段打字重新探）
                self._tabbed = self._tabbed or _moves_focus(ev)
        else:
            self._typed(char, title)

    def _check_window(self, title=None):
        """切窗口了就先结算打字、再记一条 navigate。返回当前窗口标题。
        任务栏没有标题，切换瞬间也会短暂取不到前台，都不算换了窗口。"""
        title = _foreground_title() if title is None else title
        if not title:
            return self._last_title
        if title != self._last_title:
            self._flush_typing()
            self._event("navigate", title)
            self._last_title = title
        return title


_WINDOW_CHECK_GAP = 0.15   # 秒：没有新事件时多久看一次窗口有没有换


def _keys_blocked():
    """系统是不是正挡着按键（macOS 的「安全输入」，焦点在密码框里时会开）。取不到 → False。"""
    try:
        nat = desktop_port.native()
        return bool(nat.keys_blocked()) if nat is not None else False
    except Exception:  # noqa: BLE001
        return False


def write_session_meta(session_dir):
    """录制启动时往会话目录写一行 meta.json（{"screen_w","screen_h"}·取虚拟屏整体）——
    回放预检据此对照「分辨率变没变」（变了，按坐标点的步骤可能点偏）。
    取不到如实写 0，预检那项会自动跳过；写盘失败不连累录制。"""
    import os
    w = h = 0
    try:
        from .. import cscreen
        _l, _t, w, h = cscreen.virtual_screen_bounds()
    except Exception:  # noqa: BLE001 分辨率取不到不连累录制
        w = h = 0
    meta = {"screen_w": int(w or 0), "screen_h": int(h or 0), "recorded_at": int(time.time() * 1000),
            "platform": desktop_port.platform_key()}
    _write_meta(session_dir, meta)
    return meta


def _write_meta(session_dir, meta):
    import os
    try:
        with open(os.path.join(session_dir, "meta.json"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps(meta, ensure_ascii=False))
    except OSError:
        pass


def read_meta(session_dir):
    """读回录制会话的 meta.json（convert 时把分辨率并进流程的 recording_metadata）。没有/损坏 → {}。"""
    import os
    try:
        with open(os.path.join(session_dir, "meta.json"), encoding="utf-8") as fh:
            m = json.load(fh)
        return m if isinstance(m, dict) else {}
    except (OSError, ValueError):
        return {}


def _make_source():
    """当前系统的事件来源；没有（不支持的系统）→ None。"""
    nat = desktop_port.native()
    if nat is not None:
        return nat.make_recorder_source()
    return WinKeys() if user32 is not None else None


def watch_backend(fd):
    """后端持有管道的写端。后端中途退出时，录制器也要停下并保存未结算的操作。"""
    import os
    import threading

    gone = threading.Event()

    def watch():
        try:
            # 这里不传业务数据。断开或异常收到数据都停止，不等待新的指令。
            os.read(fd, 1)
        except OSError:
            pass
        finally:
            gone.set()

    threading.Thread(target=watch, name="recorder-parent", daemon=True).start()
    return gone


def run_capture_loop(session_dir, poll_ms=20, *, parent_gone=None):
    """录制主循环：事件逐条追加 events.jsonl；见到 STOP 旗标即退。
    供后端以独立子进程拉起（录制期间常驻）。"""
    import os
    os.makedirs(session_dir, exist_ok=True)
    events_file = os.path.join(session_dir, "events.jsonl")
    stop_flag = os.path.join(session_dir, "STOP")
    # 后端已在创建本进程前清理了旧标记。这里再删会丢失启动期间刚收到的停止请求。
    if parent_gone is None:
        if os.path.exists(stop_flag):
            os.remove(stop_flag)
    elif parent_gone() or os.path.exists(stop_flag):
        return 0
    if os.path.exists(events_file):
        os.remove(events_file)
    meta = write_session_meta(session_dir)  # 先记下录制时的屏幕分辨率和系统（回放预检对照用）
    source = _make_source()
    if source is not None:
        try:
            source.start()
        except desktop_port.Unavailable as e:   # 录不了就把原因留在会话里，面板读得到，不留一个空录制让人猜
            _write_meta(session_dir, dict(meta, error=str(e)))
            return 0
        cap = DesktopCapture(source)
    else:
        cap = DesktopCapture()
    cap._shots_dir = os.path.join(session_dir, "shots")
    os.makedirs(cap._shots_dir, exist_ok=True)
    last_n = 0
    while not os.path.exists(stop_flag) and not (parent_gone and parent_gone()):
        cap.record()
        if len(cap.events) != last_n:  # 有新增就落盘（崩溃也不丢已录的）
            with open(events_file, "a", encoding="utf-8") as fh:
                for ev in cap.events[last_n:]:
                    fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
            last_n = len(cap.events)
        time.sleep(poll_ms / 1000.0)
    # 收尾：最后一段打字还没结算就先结算（在另一台设备上点停止时，没有点击替它结算），再整份落盘
    finish = getattr(cap, "finish", None)
    if finish:
        finish()
    kept = trim_stop_click(cap.events, _read_stop(stop_flag), int(time.time() * 1000))
    if len(kept) != len(cap.events):
        _write_meta(session_dir, dict(meta, stop_click_removed=True))
        tmp = events_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            for ev in kept:
                fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
        os.replace(tmp, events_file)
    else:
        with open(events_file, "a", encoding="utf-8") as fh:
            for ev in cap.events[last_n:]:
                fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
    return len(kept)


def _read_stop(path):
    """停止旗里带的「停止按钮」信息 {title, x, y, dpr}；没有 / 是旧写法 → {}。"""
    try:
        with open(path, encoding="utf-8") as fh:
            v = json.load(fh)
        return v if isinstance(v, dict) else {}
    except (OSError, ValueError):
        return {}


_STOP_CLICK_WINDOW_MS = 5000


def trim_stop_click(events, stop, now_ms):
    """去掉「点停止录制按钮」这一下：它不是用户要录的操作，留着的话回放会在同一个位置多点一次。

    只认有凭据的：最后一次点击离停止不到 5 秒，**并且**窗口标题就是停止按钮所在的那个网页、或者落点就在按钮上。
    两样都对不上（比如在手机上点的停止）就一条不动。纯函数，返回新列表。"""
    if not stop or not events:
        return list(events)
    i = next((n for n in range(len(events) - 1, -1, -1) if events[n].get("type") == "click"), -1)
    if i < 0 or any(e.get("type") != "navigate" for e in events[i + 1:]):
        return list(events)              # 点击之后又录到了别的操作，说明那一下不是停止按钮
    ev = events[i]
    t = ev.get("target") if isinstance(ev.get("target"), dict) else {}
    if now_ms - (ev.get("timestamp") or 0) > _STOP_CLICK_WINDOW_MS:
        return list(events)
    title = str(stop.get("title") or "").strip()
    hit = bool(title) and title in str(ev.get("window") or "")
    try:
        sx, sy, dpr = float(stop["x"]), float(stop["y"]), float(stop.get("dpr") or 1)
        x, y = float(t["x"]), float(t["y"])
        # 网页给的是逻辑像素；Windows 上录的是物理像素，差一个缩放倍数
        hit = hit or any(abs(x - sx * k) <= 6 and abs(y - sy * k) <= 6 for k in (1.0, dpr))
    except (KeyError, TypeError, ValueError):
        pass
    return list(events[:i]) if hit else list(events)


def read_events(session_dir):
    """读回录制事件（convert 用）。"""
    import os
    events_file = os.path.join(session_dir, "events.jsonl")
    out = []
    if os.path.exists(events_file):
        with open(events_file, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except json.JSONDecodeError:
                        continue
    return out
