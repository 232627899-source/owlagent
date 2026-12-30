# -*- coding: utf-8 -*-
"""篇19 操作电脑·执行层（cexec）——"手"真正落下的最后一里：把 cinput 翻好的底层步骤**真发到系统**
（真移动鼠标、真敲键盘、真滚轮）。这是整个"操作电脑"里**唯一真碰外设**的地方。

对应开发文档第六章「执行动作」的后半（cinput 是前半"翻译成步骤、绝不发出"，本层是后半"把步骤发出去"）。
cinput 早已言明：真正调系统接口动鼠标键盘"依赖具体系统、且必须在不打扰用户的前提下单独谨慎验证，另立一轮"——就是本轮。

安全位置（务必看清）：本层处在整条安全链的**最末端**，只有在 csafety 急停没踩、cplan 解析+安全闸+落点复查都过、
cconfirm 用户点头核过令牌之后，才轮得到它。它**不重复**上游那些判断（同一逻辑只留一处），只额外加三道"执行期"的保命：
  ① 每发一步前都再查一次急停——一旦停止立刻收手、绝不发后续（长序列也能中途被一脚踩死）。
  ② 自带执行上限（单次最多多少步、每个"等待"最多多少秒），防失控序列把电脑一直占住。
  ③ **收手必清场**：急停 / 末步收尾查停 / 撞上限 / 遇错 / 异常兜底**五条早退出口**，一律先把「按下了还没放」的修饰键与
     鼠标键放开（_PressBook 记账 + release_all），绝不把 Ctrl / Shift / 左键粘在按下态留给用户——
     那比"没停下来"还危险（之后每一次点击都成 Ctrl+点击、每一次打字都变大写、整个桌面在拖框）。
     干净跑完那条出口刻意**不**清场：该放的它自己都放过了，成功路一步都不多发。

分两层、便于测又不留口子：
  · 纯派发逻辑 run_steps：逐条把步骤映射成"执行原语"（键名→虚拟键码用 cinput 同一套、按顺序、记账、遇错即停、绝不抛）。
    它通过一个**可注入的执行口子（sink）**干活——演练用 CollectorSink 只记录"会发什么"、绝不真碰外设，门禁全靠它脱机测透。
  · 真·执行原语 Win32Sink：用 SendInput / SetCursorPos 真发出去，只在视窗系统生效、取不到接口就如实失败。真机单独 smoke 谨慎验。

防误触发的硬约束：run_steps **不设默认执行口子**——真发必须显式传 Win32Sink()、演练必须显式传 CollectorSink()。
谁都不可能"随手一调 run_steps 就把真按键发出去"。这是开放高危能力时"白名单优于黑名单、危险动作要显式"的落地。
诚实边界：本层不判安全、不解析、不确认（都在上游）；真原语只活在 Win32Sink，其质量靠真机 smoke 背书、绝不靠嘴。
"""
from __future__ import annotations

import sys
import time

from . import cinput, csafety, cscreen, crisk, desktop_port


# ───────────────────────────── 执行口子（sink）：基类 / 演练 / 真发 ─────────────────────────────
class Sink:
    """执行原语的接口。基类每个原语都**抛未实现**——绝不静默 no-op 假装发过（漏实现要当场炸出来）。
    子类：CollectorSink（只记录、不碰外设·测试与演练）；真发的按系统分：Win32Sink / desktop_mac_input.MacSink /
    desktop_linux_input.X11Sink，由 real_sink() 按当前平台挑。
    notes：执行中需要如实告诉用户、又不算失败的情况（如「这个窗口不让改大小」），由 operate 附在回执后面。"""
    notes = ()

    def move(self, x, y): raise NotImplementedError
    def mouse_down(self, button): raise NotImplementedError
    def mouse_up(self, button): raise NotImplementedError
    def key_down(self, vk): raise NotImplementedError
    def key_up(self, vk): raise NotImplementedError
    def type_text(self, text): raise NotImplementedError
    def scroll(self, dx, dy): raise NotImplementedError
    def wait(self, seconds): raise NotImplementedError
    def focus_window(self, target): raise NotImplementedError
    def ensure_foreground(self, target): raise NotImplementedError
    def maximize_window(self): raise NotImplementedError
    def wait_window(self, name, timeout): raise NotImplementedError
    def launch_app(self, name): raise NotImplementedError

    def release_all(self):
        """把「还按着没放」的键 / 鼠标键逐个放开，返回放开了几个。

        **刻意不抛 NotImplementedError**（与上面每个原语的口径反着来，这是有意的）：
        它不是「发一个动作」，而是急停 / 失败 / 异常收手路上的**清场**。
        收手的路上再炸一次，比留着 Ctrl 粘在按下态更糟。不记账的自定义 sink → 无可释放，回 0。"""
        return 0

    def finish(self):
        """一份计划做完（或收手）后的收尾：把执行中临时改过的系统状态改回去（输入法、键盘映射）。不发任何动作；缺省什么都不用做。"""
        return None


class _PressBook:
    """「按下了还没放开」的账本（键虚拟码 + 鼠标键），CollectorSink 与 Win32Sink 共用同一份记账逻辑。

    为什么要账本：组合键是「按下修饰键 → 按主键 → 反序放开」四步（plan_hotkey），拖拽是「按下左键 → 移动 → 放开」。
    急停 / 遇错 / 异常一旦在中间那几步收手，**修饰键与鼠标键就永远留在按下态**——Ctrl 粘着之后每一次点击都变成
    Ctrl+点击、Shift 粘着之后每一次打字都变大写、左键粘着整个桌面在拖框：比"没停下来"还危险。
    用列表而不是集合：放开时**反序**放（与 plan_hotkey「修饰键最后放」同一把尺）。
    只在**真发成功之后**落账——发失败的那一下根本没按下去，不该记成欠放。"""

    def _book(self):
        b = getattr(self, "_press_book", None)
        if b is None:
            b = {"keys": [], "buttons": []}
            self._press_book = b
        return b

    def _note_down(self, kind, item):
        b = self._book()[kind]
        if item not in b:
            b.append(item)

    def _note_up(self, kind, item):
        b = self._book()[kind]
        if item in b:
            b.remove(item)

    def release_all(self):
        """逐个放开还按着的键 / 鼠标键（反序），返回放开了几个。**幂等**（放完账本即空，再调是 0）、**绝不抛**。
        某一下放不掉（真发后端拒了）也把它从账上划掉——绝不卡在死循环里反复重试同一个放不开的键。"""
        b = self._book()
        n = 0
        for vk in list(reversed(b["keys"])):
            try:
                self.key_up(vk)                            # key_up 内部会 _note_up 把它从账上划掉
                n += 1
            except Exception:  # noqa: BLE001 放不掉也划账，绝不卡在反复重试同一个键上
                b["keys"] = [k for k in b["keys"] if k != vk]
        for btn in list(reversed(b["buttons"])):
            try:
                self.mouse_up(btn)
                n += 1
            except Exception:  # noqa: BLE001
                b["buttons"] = [x for x in b["buttons"] if x != btn]
        return n


class CollectorSink(_PressBook, Sink):
    """演练 / 测试用：只把"会发出什么"按序记进 self.calls，**绝不真碰鼠标键盘**。
    run_steps 的全部派发逻辑（顺序 / 键码 / 脱敏前后 / 急停中断 / 上限）都靠它脱机测透、确定性、跨平台。"""
    def __init__(self):
        self.calls = []

    def move(self, x, y): self.calls.append(("move", int(x), int(y)))
    # 按下 / 抬起同时记进「欠放账本」（_PressBook）——收手路上的 release_all 据它把卡着的键放开。
    def mouse_down(self, button): self.calls.append(("mouse_down", button)); self._note_down("buttons", button)
    def mouse_up(self, button): self.calls.append(("mouse_up", button)); self._note_up("buttons", button)
    def key_down(self, vk): self.calls.append(("key_down", int(vk))); self._note_down("keys", int(vk))
    def key_up(self, vk): self.calls.append(("key_up", int(vk))); self._note_up("keys", int(vk))
    def type_text(self, text): self.calls.append(("type_text", text))
    def scroll(self, dx, dy): self.calls.append(("scroll", int(dx), int(dy)))
    def wait(self, seconds): self.calls.append(("wait", float(seconds)))
    def focus_window(self, target): self.calls.append(("focus_window", target))
    def ensure_foreground(self, target): self.calls.append(("ensure_foreground", target))
    def maximize_window(self): self.calls.append(("maximize_window",))
    # 演练/测试态只记录"会去等哪个窗口、最多等几秒"——绝不真轮询、绝不真睡（真正的有限轮询只在 Win32Sink）。
    def wait_window(self, name, timeout): self.calls.append(("wait_window", name, float(timeout)))
    def launch_app(self, name): self.calls.append(("launch_app", name))


# 鼠标键 → (按下标志, 松开标志)；滚轮 / 键盘标志位。
_MOUSE_FLAGS = {"left": (0x0002, 0x0004), "right": (0x0008, 0x0010), "middle": (0x0020, 0x0040)}
_MOUSEEVENTF_WHEEL = 0x0800
_MOUSEEVENTF_HWHEEL = 0x01000
_KEYEVENTF_EXTENDEDKEY = 0x0001
_KEYEVENTF_KEYUP = 0x0002
_KEYEVENTF_UNICODE = 0x0004
_VK_MENU = 0x12           # ALT 键虚拟码——切前台前轻点一下解锁前台权限（后台进程切前台常被系统拦）
_SW_MAXIMIZE = 3          # ShowWindow 的 SW_MAXIMIZE：直接最大化（只会最大化、绝不像 Win+↑ 那样在某些状态反切回还原）
# 「有限轮询等窗口出现」的两个旋钮（开发文档 4.5：启动应用后有限轮询、超时明确报错、不盲目动别的窗口）。
_WAIT_WINDOW_CAP = 15.0   # 轮询硬上限秒数——再久也不等了（防失控；调用方传的 timeout 会被夹到这个数以内）
_WAIT_WINDOW_POLL = 0.25  # 每轮查一次窗口列表的间隔秒——窗口一出现就立刻继续，最迟也就多等这么点
_WAIT_WINDOW_DEFAULT = 8.0  # 步骤没带 timeout 时的兜底等待秒数
_INPUT_MOUSE = 0
_INPUT_KEYBOARD = 1

# 方向键 / 翻页 / Home / End / Ins / Del / Win / 菜单键 / 小键盘除号：键盘上另有一份在小键盘里，发送时要带「扩展键」标志。
# 不带的话，数字锁定开着时 Shift+方向键会被系统当成小键盘上的键，选中文字变成只移动光标。
_EXTENDED_VKS = frozenset(range(0x21, 0x29)) | {0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F}

_SM_SWAPBUTTON = 23
_MOVE_TRIES = 20          # 移完鼠标读回核对，最多重放这么多次，每次隔 10 毫秒
_DRAG_STEPS, _DRAG_STEP_PX, _DRAG_GAP = 12, 20, 0.012   # 拖拽最多分几步、每步至少几个像素、每步停几秒


def buttons_swapped(user32) -> bool:
    """系统设置里左右键对调了没有。发送和查按键认的都是实体键，不会自动换，要自己换（执行和录制共用）。查不到 → 按没对调算。"""
    try:
        return bool(user32.GetSystemMetrics(_SM_SWAPBUTTON))
    except Exception:  # noqa: BLE001
        return False


_INPUT_TYPES = None       # 缓存 (INPUT, MOUSEINPUT, KEYBDINPUT)
_SEND_API_READY = False


def _input_types():
    """惰性构建 SendInput 用的 ctypes 结构体并缓存（ctypes 在各平台都可 import，windll 才是视窗专有，留到真发时再碰）。"""
    global _INPUT_TYPES
    if _INPUT_TYPES is not None:
        return _INPUT_TYPES
    import ctypes
    from ctypes import wintypes

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG),
                    ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD),
                    ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
                    ("dwExtraInfo", ctypes.c_size_t)]

    class _U(ctypes.Union):
        _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("u", _U)]

    _INPUT_TYPES = (INPUT, MOUSEINPUT, KEYBDINPUT)
    return _INPUT_TYPES


def _ensure_send_api(user32):
    """给 SendInput / SetCursorPos / SetForegroundWindow 设好 argtypes（64 位下不设会出错）。幂等。"""
    global _SEND_API_READY
    if _SEND_API_READY:
        return
    import ctypes
    from ctypes import wintypes
    INPUT = _input_types()[0]
    user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
    user32.SendInput.restype = wintypes.UINT
    user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
    user32.SetCursorPos.restype = wintypes.BOOL
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.SetForegroundWindow.restype = wintypes.BOOL
    user32.GetForegroundWindow.argtypes = []
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.keybd_event.argtypes = [ctypes.c_ubyte, ctypes.c_ubyte, wintypes.DWORD, ctypes.c_size_t]
    user32.keybd_event.restype = None
    user32.IsZoomed.argtypes = [wintypes.HWND]          # 判窗口是否已最大化（已最大化就别再动它）
    user32.IsZoomed.restype = wintypes.BOOL
    user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.ShowWindow.restype = wintypes.BOOL
    _SEND_API_READY = True


class _WindowOps:
    """等待、按名找窗口、切前台并核实、等窗口出现——这些和系统无关，Windows / macOS / Linux 的执行层共用这一份。
    平台差异只在子类的两个原语里：`_set_foreground(hwnd, nudge)` 发出切换请求、`_read_foreground()` 读回真正的前台窗口号。"""

    def wait(self, seconds):
        """按秒等待，但**拆成小段、每段之间查一次急停**：用户随时按下全局急停，正等着的这一下也能立刻收手，
        不必干等到这段睡完（与 wait_window 同一口径——聊天"发完等对方回"的持续陪聊全是这种盲等，急停必须当场生效）。
        被急停 → 提前结束这段等待就返回（不抛：wait 只是"停一下"、不是"必须等到某事"；置停后由 run_steps 在下一步动手前查停收手）。
        取时钟 / 分段睡 / 查停三处都复用可替身的 _poll_*（与 wait_window 同一套）→ 脱机可确定性验"中途置停即早返回"。
        没被停时累计睡满 seconds、总时长与旧版 time.sleep 一致 → 拟人化节奏逐字节零变化。坏 / 非正数秒 → 立即返回、不睡。"""
        try:
            budget = max(0.0, float(seconds))
        except (TypeError, ValueError):                    # 坏秒数（None / 非数字）→ 不睡、不抛
            return
        deadline = self._poll_now() + budget
        while True:
            if self._poll_stopped():                       # 途中被急停 → 提前结束这段等待
                return
            remaining = deadline - self._poll_now()
            if remaining <= 0.0:                           # 睡满了
                return
            # 复用 wait_window 的轮询粒度：盲等也每 _WAIT_WINDOW_POLL 秒查一次急停；末段只睡余量、绝不睡过头。
            self._poll_sleep(min(_WAIT_WINDOW_POLL, remaining))

    def focus_window(self, target):
        """切到目标窗口并**核实切到位了**：找不到窗口、或切完前台仍不是它 → 抛错，
        交由 run_steps 在后续打字/点击**之前**就收手。聊天自动化最怕"切窗没成却照样打字"——
        内容打进错的窗口（甚至误触发别处）。这道前台守卫专堵这个口子（实测飞书/钉钉/企业微信都靠它）。"""
        hwnd = self._resolve_window(target)
        self._bring_to_foreground(hwnd, target)

    def _names_for(self, target):
        """按名找窗口时要比对的全部名字（小写）。缺省就是用户说的那个；
        用 launch_app 开过的软件会带上它的其他名字（用户说「微信」，窗口可能挂在 WeChat 名下）。"""
        t = (target or "").strip().lower()
        return [t] + list(getattr(self, "_aliases", {}).get(t, ())) if t else []

    def _resolve_window(self, target):
        """按名找窗口 hwnd：先精确标题、再子串标题、**末了按进程名**——与 wait_window 同一口径（标题/进程名任一含名就算它）。
        两处口径必须一致：否则会出现"开软件后 wait_window 靠进程名等到了窗口、focus_window 却因标题里不含这名字而切不过去"的
        打架（正是用户 2026-06-24 真机踩到的：开完没切到前台、最大化与搜索全落到别处）。没给名 / 没找到 → 抛错。（_list_windows 可在测试里替身）"""
        names = self._names_for(target)
        if not names:
            raise RuntimeError("没给要切换的窗口名")
        for listing in (self._list_windows, self._other_desktop_windows):   # 眼前的窗口优先，都对不上才去别的虚拟桌面找
            wins = listing()
            for hit in (lambda w: (w.get("title") or "").strip().lower() in names,                # ① 先精确标题
                        lambda w: any(t in (w.get("title") or "").lower() for t in names),        # ② 再子串标题
                        lambda w: any(t in (w.get("process") or "").lower() for t in names)):     # ③ 末了按进程名（与 wait_window 一致，免两处口径打架）
                hwnd = next((w.get("hwnd") for w in wins if hit(w)), None)
                if hwnd:
                    return hwnd
        raise RuntimeError("没找到名为「%s」的窗口" % target)

    def _list_windows(self):
        """列当前窗口（测试可替身，脱机锁定标题解析逻辑）。"""
        return cscreen.list_windows()

    def _other_desktop_windows(self):
        """放在别的虚拟桌面上的窗口（测试可替身；只有 Windows 有）。"""
        return cscreen.other_desktop_windows()

    def _bring_to_foreground(self, hwnd, target, *, attempts=2, settle=0.5):
        """切前台并**核实到位**：每切一次都停一下再读前台，确实是目标窗口才算成。
        连试 attempts 次仍核实不到 → 抛错，让整条序列在打字前收手——
        宁可这条动作失败，也绝不把内容打进**错的**窗口里（聊天自动化最容易在这出事）。"""
        want = int(hwnd)
        last = None
        for i in range(max(1, int(attempts))):
            self._set_foreground(hwnd, nudge=(i > 0))     # 头次直来；不灵再用 ALT 解锁重试
            self.wait(settle)
            last = self._read_foreground()
            if last == want:
                return
        raise RuntimeError("没能把窗口「%s」切到前台并核实（当前前台=%s，怕打错窗口已收手）" % (target, last))

    def ensure_foreground(self, target):
        """**只核实、绝不切换**：确认目标窗口此刻确实是前台，不是就抛错——交由 run_steps 在后续"发送"前收手。
        用途（focus_window 的姊妹保险）：切窗到真正按下"发送"之间，拟人化逐字输入要花好几秒，这中间前台
        可能被弹窗 / 通知 / 别的程序抢走；在按 Enter 发送前插一句本检查，前台一旦飘走就**绝不发送**——
        宁可这条草稿留在原地，也绝不把消息发进**错的**窗口（已发出去的消息收不回，没发的草稿还能补救）。
        与 focus_window 的区别：本检查**一根手指都不动**（不切前台、不点 ALT、不改任何状态），是纯只读复核，
        故在安全分级里归"安全类"、可直接执行、无需逐次确认（否则自动发消息每条都要弹确认就没法用了）。"""
        hwnd = self._resolve_window(target)
        fg = self._read_foreground()
        if fg != int(hwnd):
            raise RuntimeError(
                "当前前台已不是窗口「%s」（现为=%s），怕把消息发进错窗口，发送前已收手。" % (target, fg))

    def wait_window(self, name, timeout):
        """开发文档 4.5「窗口没有出现：启动应用后**有限轮询**；超时后返回明确错误，**不盲目点击其他窗口**」的落地。
        启动应用、按下回车之后调它：在 timeout 秒内反复查窗口列表——**一旦**有可见窗口的标题或进程名含 name 就立刻返回
        （不再像旧版那样写死等 1.5 秒：软件快则零点几秒就继续、慢则多等几秒，都比"赌一个固定数"稳）；
        到点仍没等到 → **抛错**，让 run_steps 当场收手、**绝不让后续「最大化」落到别的（错的）窗口上**。
        急停优先：每一轮都先查一次急停，置停立即如实抛错收手。name 为空 → 不等（不抛、不卡）。
        测试态把 _list_windows / _poll_now / _poll_sleep / _poll_stopped 全替成可编排的假动作，脱机确定性验透。"""
        want = self._names_for(name)
        if not want:
            return
        try:
            budget = min(max(0.0, float(timeout)), _WAIT_WINDOW_CAP)
        except (TypeError, ValueError):
            budget = _WAIT_WINDOW_DEFAULT
        deadline = self._poll_now() + budget
        while True:
            if self._poll_stopped():
                raise RuntimeError("等待「%s」的窗口出现时被紧急停止，已收手。" % name)
            if self._window_present(want):
                return
            if self._poll_now() >= deadline:
                raise RuntimeError(
                    "等了约%d秒也没等到「%s」的窗口出现——可能是没启动起来、名字对不上、或启动太慢；"
                    "为避免点错，没有去动别的窗口。你可以让我再试一次，或确认一下软件名。" % (int(round(budget)), name))
            self._poll_sleep(_WAIT_WINDOW_POLL)

    def _window_present(self, want):
        """当前是否有窗口的标题或进程名含 want 里任一名字（小写子串）。读不到窗口列表 → False（继续轮询、绝不误判"已出现"）。"""
        names = [want] if isinstance(want, str) else want
        try:
            for listing in (self._list_windows, self._other_desktop_windows):
                for w in listing():
                    blob = ((w.get("title") or "") + "\n" + (w.get("process") or "")).lower()
                    if any(n in blob for n in names):
                        return True
        except Exception:  # noqa: BLE001 列窗口出错 → 当作还没出现、继续轮询到超时，绝不假装已出现
            return False
        return False

    def _poll_now(self):
        """轮询用的单调时钟（测试可替身成可编排的假时钟，确定性地走到超时）。"""
        return time.monotonic()

    def _poll_sleep(self, seconds):
        """两轮轮询之间的停顿（测试可替身成 no-op，绝不真睡）。"""
        time.sleep(max(0.0, float(seconds)))

    def _poll_stopped(self):
        """轮询途中查急停（默认问 csafety；测试可替身编排"第几轮置停"）。任何意外 → 当作没停、绝不卡死正常路。"""
        try:
            return bool(csafety.is_stopped())
        except Exception:  # noqa: BLE001
            return False


class Win32Sink(_WindowOps, _PressBook, Sink):
    """真·执行层：用系统底层接口真发出去。**唯一真碰外设的地方。**
    只在视窗系统生效；非视窗 / 接口取不到 / 系统不接受（被更高权限窗口拦截）→ 抛 RuntimeError，
    由 run_steps 记成如实失败、绝不假装"发过了"。已复用 cscreen 的 DPI 感知，坐标与截屏同一把尺子。"""

    def __init__(self):
        self._u = None

    def _user32(self):
        if self._u is None:
            if not sys.platform.startswith("win"):
                raise RuntimeError("非视窗系统，真·执行层不可用。")
            import ctypes
            cscreen._ensure_dpi_aware()
            self._u = ctypes.windll.user32
            _ensure_send_api(self._u)
        return self._u

    def _send_mouse(self, flags, data=0):
        import ctypes
        INPUT, MOUSEINPUT, _ = _input_types()
        u = self._user32()
        inp = INPUT()
        inp.type = _INPUT_MOUSE
        inp.u.mi = MOUSEINPUT(0, 0, ctypes.c_uint32(data & 0xFFFFFFFF).value, flags, 0, 0)
        if u.SendInput(1, ctypes.byref(inp), ctypes.sizeof(inp)) != 1:
            raise self._refused("SendInput(鼠标) 未被系统接受")

    def _send_key(self, vk, scan, flags):
        import ctypes
        INPUT, _, KEYBDINPUT = _input_types()
        u = self._user32()
        inp = INPUT()
        inp.type = _INPUT_KEYBOARD
        inp.u.ki = KEYBDINPUT(vk, scan, flags, 0, 0)
        if u.SendInput(1, ctypes.byref(inp), ctypes.sizeof(inp)) != 1:
            raise self._refused("SendInput(键盘) 未被系统接受")

    @staticmethod
    def _refused(what):
        """系统没接受这一下：锁着屏就把原因说明白，否则照实报是哪个接口。"""
        why = desktop_port.windows_session_problem()
        return desktop_port.Unavailable(why) if why else RuntimeError(what)

    def move(self, x, y):
        u = self._user32()
        x, y = int(x), int(y)
        start = cscreen.get_cursor_pos() if self._book()["buttons"] else None
        if start:                                           # 按着键移动时走过程点，一步跳到终点的话很多程序认不出这是拖拽
            far = max(abs(x - start[0]), abs(y - start[1]))
            steps = max(1, min(_DRAG_STEPS, far // _DRAG_STEP_PX))   # 聊天软件那条路自带过程点，每小段很短，不再细分
            for i in range(1, steps):
                u.SetCursorPos(round(start[0] + (x - start[0]) * i / steps), round(start[1] + (y - start[1]) * i / steps))
                self._poll_sleep(_DRAG_GAP)
        self._place(u, x, y)
        if start:
            self._poll_sleep(_DRAG_GAP)

    def _place(self, u, x, y):
        """放到位并读回核对：坐标在屏幕外时系统会把光标收到屏幕边上，还照样回成功，不核对就会点在别的东西上。
        每次重读之前再放一次——几块屏缩放比例不同时，第一次跨屏移动可能落偏。"""
        for _ in range(_MOVE_TRIES):
            if not u.SetCursorPos(x, y):
                raise self._refused("移动鼠标失败（SetCursorPos）")
            at = cscreen.get_cursor_pos()
            if at is None or (abs(at[0] - x) <= 2 and abs(at[1] - y) <= 2):   # 读不到就按系统说的成功算
                return
            self._poll_sleep(0.01)
        raise RuntimeError("鼠标没有移动到 (%d,%d)，现在停在 %s。可能这个位置在屏幕外，或者有别的程序在控制鼠标" % (x, y, at))

    def _mouse_flags(self, b):
        if b != "middle" and buttons_swapped(self._user32()):
            b = "right" if b == "left" else "left"
        return _MOUSE_FLAGS[b]

    def mouse_down(self, button):
        b = button if button in _MOUSE_FLAGS else "left"    # 与放开时用同一个归一后的名字，免得记进去的账放不掉
        self._send_mouse(self._mouse_flags(b)[0])
        self._note_down("buttons", b)                       # 真发成功才记欠放（SendInput 抛了＝根本没按下去）

    def mouse_up(self, button):
        b = button if button in _MOUSE_FLAGS else "left"
        self._send_mouse(self._mouse_flags(b)[1])
        self._note_up("buttons", b)

    def _scan_of(self, vk):
        """虚拟键码 → 扫描码（有些程序只认扫描码）。查不到按 0 发，和原来一样能用。"""
        try:
            return int(self._user32().MapVirtualKeyW(int(vk), 0)) & 0xFF
        except Exception:  # noqa: BLE001
            return 0

    def key_down(self, vk):
        self._send_key(int(vk), self._scan_of(vk), _KEYEVENTF_EXTENDEDKEY if int(vk) in _EXTENDED_VKS else 0)
        self._note_down("keys", int(vk))

    def key_up(self, vk):
        self._send_key(int(vk), self._scan_of(vk),
                       _KEYEVENTF_KEYUP | (_KEYEVENTF_EXTENDEDKEY if int(vk) in _EXTENDED_VKS else 0))
        self._note_up("keys", int(vk))

    def type_text(self, text):
        # 按 UTF-16 码元逐个发 UNICODE 键事件——中文 / emoji（代理对）都能原样打进去，不依赖键盘布局。
        for ch in "" if text is None else str(text):
            if self._poll_stopped():
                return
            if ch in "\n\t":                    # 换行、制表按真键发：当成普通字发过去，靠回车键换行、换格的网页和表格不认
                vk = 0x0D if ch == "\n" else 0x09
                self.key_down(vk)
                self.key_up(vk)
                continue
            for unit in _utf16_units(ch):
                self._send_key(0, unit, _KEYEVENTF_UNICODE)
                self._send_key(0, unit, _KEYEVENTF_UNICODE | _KEYEVENTF_KEYUP)

    def scroll(self, dx, dy):
        if dy:
            self._send_mouse(_MOUSEEVENTF_WHEEL, int(dy))
        if dx:
            self._send_mouse(_MOUSEEVENTF_HWHEEL, int(dx))

    def _set_foreground(self, hwnd, nudge=False):
        """把窗口切到前台。nudge=True 时先用 ALT 轻点解锁前台权限——后台进程直接 SetForegroundWindow
        常被系统拦下，轻点 ALT 后才肯放行（只在头一次没切动时才用这招，免得平时乱动 ALT 触发菜单）。"""
        u = self._user32()
        if nudge:
            try:
                u.keybd_event(_VK_MENU, 0, 0, 0)
                u.keybd_event(_VK_MENU, 0, _KEYEVENTF_KEYUP, 0)
            except Exception:  # noqa: BLE001 解锁这步失败不致命，照样试着切
                pass
        u.SetForegroundWindow(hwnd)

    def _read_foreground(self):
        """读当前前台窗口 hwnd；读不到 → None。"""
        try:
            fg = self._user32().GetForegroundWindow()
            return int(fg) if fg else None
        except Exception:  # noqa: BLE001
            return None

    def maximize_window(self):
        """把当前前台窗口最大化——但**只在它还没最大化时**才动手；已经最大化就一根手指都不动
        （用户 2026-06-23 真机指正：窗口已最大化时若再按一下「最大化」，反而把它从最大化弄成了还原）。
        靠 IsZoomed 精确判「是否已最大化」；要动手就用 ShowWindow(SW_MAXIMIZE) 直接最大化——它**只会最大化**，
        绝不像快捷键 Win+↑ 那样在某些窗口状态下反切成还原，既稳又不会误把窗口弄回原状。
        读不到前台窗口 / 接口不可用 → 如实抛错，由 run_steps 记成失败、绝不假装最大化过。"""
        u = self._user32()
        hwnd = self._read_foreground()
        if not hwnd:
            raise RuntimeError("读不到当前前台窗口，没法最大化")
        if u.IsZoomed(hwnd):              # 已最大化 → 绝不再动（这正是用户指正的那一下：再动反而还原）
            return
        u.ShowWindow(hwnd, _SW_MAXIMIZE)


def real_sink():
    """当前平台真发鼠标键盘的执行后端。不支持的系统 / 会话也给一个对象：一动手就如实报原因，绝不静默吞掉。"""
    nat = desktop_port.native()
    if nat is None:
        return Win32Sink()          # Windows；其他系统上它一动手就报「非视窗系统」
    return nat.make_sink()


def _utf16_units(text):
    """把字符串编成一串 16 位码元（小端），供逐个发 UNICODE 键事件——天然涵盖中文与代理对。"""
    raw = text.encode("utf-16-le")
    return [raw[i] | (raw[i + 1] << 8) for i in range(0, len(raw), 2)]


# ───────────────────────────── 拟人化外壳（防风控）：包住任意 sink，把动作抹成"像真人" ─────────────────────────────
class HumanizingSink(Sink):
    """防风控拟人化外壳：包住任意内层 sink，把"瞬移 / 秒按 / 整段秒输"抹成"像真人"——
    鼠标走轨迹、按下到抬起有停顿、打字逐字带不等间隔。**唯一加节奏的地方**（同一逻辑只留一处）。
    节奏数学全在 crisk（纯逻辑、注入 rng 即确定）；本壳只负责"按节奏调用内层 sink 的原语"。
    内层是 CollectorSink → 只记录（门禁脱机测透节奏形状、确定性）；内层是 Win32Sink → 真发 + 真 time.sleep(节奏)。

    急停纵深：逐字 / 逐段轨迹之间各查一次急停（可注入 should_stop，默认 csafety.is_stopped），一停立刻收手——
    比原先"整段秒输、中途无法打断"更安全（拟人化把单步拉长了，更要随时能停）。
    鼠标轨迹的起点：用注入的 cursor_pos() 读当前光标位置（默认 cscreen.get_cursor_pos）；读不到就这一步直接到位（绝不卡）。
    诚实边界：拟人化只**降低**被风控识别的概率，**绝不保证不被封号**。任何环节坏了一律退化成"直接发"、绝不抛、绝不漏发该发的。"""

    def __init__(self, inner, *, profile=None, rng=None, should_stop=None, cursor_pos=None, pre_delay=0.0, chat_app=False):
        self._inner = inner
        # 收字的程序本身就是聊天软件：真回车是发送，Tab 会跳出输入框。标题里带聊天软件名字的表格、网页也会套上本壳，但不算：那里换行得是真回车
        self._chat_app = bool(chat_app)
        self._profile = profile or crisk.DEFAULT_PROFILE
        self._rng = rng if rng is not None else crisk.new_rng()
        self._should_stop = should_stop if should_stop is not None else csafety.is_stopped
        # 光标起点读取口子（可注入）：默认读真光标；测试可传 lambda:None 关掉、或传定值。
        self._cursor_pos = cursor_pos if cursor_pos is not None else _default_cursor_pos
        self._last = None     # 上一次鼠标落点，用来画下一段轨迹
        # 频率限速：本次动作"开手前"先停多久（秒）——由 cgov 治理层算出、只在第一条原语前发一次。
        try:
            self._pre_pending = max(0.0, float(pre_delay))
        except Exception:  # noqa: BLE001 坏值 → 不限速
            self._pre_pending = 0.0

    def _flush_pre(self):
        """把"开手前的限速停顿"发出去——至多一次（哪条原语先来就由它发）。急停时不发、也不卡。"""
        pre = self._pre_pending
        self._pre_pending = 0.0
        if pre > 0 and not self._stopped():
            self._inner.wait(pre)

    def _stopped(self):
        try:
            return bool(self._should_stop())
        except Exception:  # noqa: BLE001 急停判断本身出错 → 当作没停、绝不卡死正常路
            return False

    def _start_point(self):
        """画轨迹的起点：优先用上一次落点；没有就读当前真光标；都没有 → None（这一步直接到位）。"""
        if self._last is not None:
            return self._last
        try:
            p = self._cursor_pos()
        except Exception:  # noqa: BLE001
            p = None
        if p and len(p) == 2:
            try:
                return (int(p[0]), int(p[1]))
            except Exception:  # noqa: BLE001
                return None
        return None

    def move(self, x, y):
        self._flush_pre()
        try:
            tx, ty = int(x), int(y)
        except Exception:  # noqa: BLE001 坏坐标交给内层去如实失败
            self._inner.move(x, y)
            return
        start = self._start_point()
        if start is None:
            self._inner.move(tx, ty)              # 不知道从哪起 → 直接到位
        else:
            for px, py, d in crisk.mouse_path(start[0], start[1], tx, ty, self._rng, self._profile):
                if self._stopped():
                    break
                try:
                    self._inner.move(px, py)
                except desktop_port.Unavailable:
                    raise
                except Exception:  # noqa: BLE001 几块屏没对齐时，过程点会落在屏幕外的空当里，直接去终点；终点也到不了再报错
                    self._inner.move(tx, ty)
                    break
                if d > 0:
                    self._inner.wait(d)
        self._last = (tx, ty)

    def mouse_down(self, button):
        self._flush_pre()
        self._inner.mouse_down(button)
        hold = crisk.click_hold(self._rng, self._profile)    # 按下后停一下再抬，像真人按键
        if hold > 0:
            self._inner.wait(hold)

    def mouse_up(self, button):
        self._flush_pre()
        self._inner.mouse_up(button)

    def key_down(self, vk):
        self._flush_pre()
        self._inner.key_down(vk)

    def key_up(self, vk):
        self._flush_pre()
        self._inner.key_up(vk)

    def type_text(self, text):
        self._flush_pre()
        # 逐字发 + 每字之间不等停顿——把"整段瞬间灌进去"这个最明显的机器特征抹掉（IM 风控最看这个）。
        for ch, delay in crisk.typing_plan(text, self._rng, self._profile):
            if self._stopped():
                break
            if self._chat_app and ch == "\n":
                _soft_newline(self._inner)     # 真回车会把一段话劈成几条发出去
            else:
                self._inner.type_text(cinput.CHAT_TAB if self._chat_app and ch == "\t" else ch)
            if delay > 0:
                self._inner.wait(delay)

    def scroll(self, dx, dy):
        self._flush_pre()
        self._inner.scroll(dx, dy)

    def wait(self, seconds):
        self._flush_pre()
        self._inner.wait(seconds)

    def focus_window(self, target):
        self._flush_pre()
        self._inner.focus_window(target)

    def ensure_foreground(self, target):
        self._flush_pre()
        self._inner.ensure_foreground(target)

    def maximize_window(self):
        self._flush_pre()
        self._inner.maximize_window()

    def wait_window(self, name, timeout):
        # 等窗口出现不需要拟人化（它只是"看窗口列表"、不发任何键鼠），原样转给内层去真轮询。
        self._flush_pre()
        self._inner.wait_window(name, timeout)

    def launch_app(self, name):
        self._flush_pre()
        self._inner.launch_app(name)

    @property
    def notes(self):
        return self._inner.notes

    def release_all(self):
        """清场直穿内层：释放是**收尾**、不是动作——绝不加拟人化节奏，也**绝不触发 _flush_pre 的限速停顿**
        （急停时最不该做的事就是先睡几秒再放手）。账本记在真正发键的内层 sink 上，这里只转发。"""
        return self._inner.release_all()

    def finish(self):
        return self._inner.finish()


def _default_cursor_pos():
    """读当前鼠标光标位置（物理像素）。取不到 / 非视窗 → None（拟人化壳据此退化成"直接到位"、绝不卡）。"""
    try:
        return cscreen.get_cursor_pos()
    except Exception:  # noqa: BLE001
        return None


# 正在 run_steps 里执行的 sink（进 / 出各登记一次）。为什么要这个簿子：全局急停热键的回调跑在**另一个线程**
# （chotkey 的监听线程），它得有个地方找得到「此刻手上正按着键的是谁」；进程退出钩子同理。只在本进程内，绝不跨进程。
_LIVE_SINKS = []


def release_all_live() -> int:
    """把此刻所有「在执行中的 sink」上还按着的键 / 鼠标键全部放开，返回共放开几个。**幂等、绝不抛**。
    与 run_steps 各出口的那一次互不冲突（账本放完即空，谁先到谁放、另一边就是 0 个）。
    急停热键回调（另一线程）、回合收尾、进程退出钩子都用它——不能因为「没走到 run_steps 的出口」就把 Ctrl 留在按下态。"""
    n = 0
    for s in list(_LIVE_SINKS):
        n += _release_quietly(s)
        _finish_quietly(s)
    return n


def _finish_quietly(sink) -> None:
    """还原临时改过的输入法 / 键盘映射，任何意外都吞掉（与 _release_quietly 同一口径）。"""
    try:
        sink.finish()
    except Exception:  # noqa: BLE001
        pass


def _release_quietly(sink) -> int:
    """收手路上的清场：把还按着的键放开，任何意外都吞掉（收手时再炸一次比留着卡键更糟）。"""
    try:
        return int(sink.release_all() or 0)
    except Exception:  # noqa: BLE001
        return 0


# ───────────────────────────── 纯派发：底层步骤 → 执行原语（绝不抛、遇错即停、急停先于一切） ─────────────────────────────
def _btn(arg) -> str:
    b = (arg or "left")
    return b if b in ("left", "right", "middle") else "left"


def _soft_newline(sink):
    """按住 Shift 敲回车：聊天软件里「换行不发送」。键写死，模型无法借它按别的键。"""
    vk_shift, vk_enter = cinput.key_to_vk("shift"), cinput.key_to_vk("enter")
    sink.key_down(vk_shift)
    sink.key_down(vk_enter)
    sink.key_up(vk_enter)
    sink.key_up(vk_shift)


def _fire_one(step, sink, max_wait):
    """把一条底层步骤发给 sink，返回 (ok, error)。步骤格式不对 / 认不出键 / sink 抛错 → 如实失败、绝不假装。"""
    # 步骤必须是 (动作, 参数) 这样的元组 / 列表——裸字符串等绝不"按字符当动作名"瞎解读。
    if not isinstance(step, (tuple, list)) or len(step) < 1:
        return False, "步骤格式不对：%r" % (step,)
    kind = step[0]
    arg = step[1] if len(step) > 1 else None
    try:
        if kind == "move":
            sink.move(int(arg[0]), int(arg[1]))
        elif kind == "mouse_down":
            sink.mouse_down(_btn(arg))
        elif kind == "mouse_up":
            sink.mouse_up(_btn(arg))
        elif kind in ("key_down", "key_up"):
            vk = cinput.key_to_vk(arg)
            if vk is None:
                return False, "认不出要按的键：%s。" % (arg,)
            (sink.key_down if kind == "key_down" else sink.key_up)(vk)
        elif kind == "soft_newline":
            # 软换行复合原语（按住 Shift 敲回车·聊天软件里"换行不发送"）——**一步展开成四记真原语**。
            # 折成一步是为了让「一行＝一步」：长消息的步数与行数解耦，60 行正文不再把 200 步上限撑爆
            # （改前实测：60 行 = 299 步 → fired=200、结尾那记回车根本没发出去，消息卡在输入框里）。
            # 发到系统的键序与原来展开写四步**逐字节相同**（门禁按 CollectorSink 的调用序断言，一个字没变）。
            # 安全：本原语**不带参数、键写死 shift+enter**——模型无法借它按任意键，危险快捷键黑名单一点都没被绕过。
            _soft_newline(sink)
        elif kind == "type_text":
            sink.type_text("" if arg is None else str(arg))
        elif kind == "scroll_v":
            sink.scroll(0, int(arg))
        elif kind == "scroll_h":
            sink.scroll(int(arg), 0)
        elif kind == "wait":
            try:
                secs = float(arg)
            except (TypeError, ValueError):
                secs = 0.0
            sink.wait(max(0.0, min(secs, max_wait)))      # 执行期再夹一道：单次等待绝不超过上限
        elif kind == "focus_window":
            sink.focus_window("" if arg is None else str(arg))
        elif kind == "ensure_foreground":
            sink.ensure_foreground("" if arg is None else str(arg))
        elif kind == "maximize_window":
            sink.maximize_window()                        # 状态感知最大化：已最大化就 no-op（不传参数）
        elif kind == "wait_window":
            # 有限轮询等窗口出现：arg 是 {"name":..., "timeout":...}。不套 max_wait（它不是"盲等一段"、
            # 是"窗口一出现就返回"的可中断轮询，自带 _WAIT_WINDOW_CAP 硬上限）。超时/急停的中文原因**原样上抛**——
            # 绝不套"发出[英文步骤名]时出错"的壳（用户看不懂英文步骤名），让干净话直接到他眼前。
            a = arg if isinstance(arg, dict) else {}
            nm = a.get("name", "")
            try:
                to = float(a.get("timeout", _WAIT_WINDOW_DEFAULT))
            except (TypeError, ValueError):
                to = _WAIT_WINDOW_DEFAULT
            try:
                sink.wait_window("" if nm is None else str(nm), to)
            except Exception as e:  # noqa: BLE001 超时/急停：把干净中文原因直接回给上层，不加英文壳
                return False, str(e)
        elif kind == "launch_app":
            sink.launch_app("" if arg is None else str(arg))
        else:
            return False, "不认识的底层步骤：%s。" % (kind,)
        return True, ""
    except desktop_port.Unavailable as e:                 # 缺权限 / 会话不支持 / 软件没找到：本身就是写给用户看的完整一句话
        return False, str(e)
    except Exception as e:                                # sink 真发失败一律如实记、绝不假装发过
        return False, "发出[%s]时出错：%s" % (kind, e)


def run_steps(steps, sink=None, *, max_steps: int = 200, max_wait: float = 10.0,
              between: float = 0.0, safety=None) -> dict:
    """把 cinput 翻好的底层步骤逐条真发出去（经 sink）。**这是把动作落到外设的入口。**
    返回 {ok, fired, total, stopped, error, done}——fired=已发出几步；stopped=是否被急停打断；done=是否全发完。

    安全约束（执行期再加固，不重复上游）：
      · sink **必须显式传**——None 直接拒绝（ok=False），防"随手一调就真按键"。真发传 Win32Sink()，演练传 CollectorSink()。
      · 每发一步前都查急停（safety.is_stopped，默认 csafety、可注入）——一停立刻收手、绝不发后续。
      · 单次最多 max_steps 步、每个"等待"最多 max_wait 秒——防失控序列。**调用方可按"这一份计划自己的
        长度"放宽 max_steps**（operate.py 正是这么传的：确定性的有限计划有多长就发多长，长消息绝不被腰斩）；
        默认 200 一个字没改，非计划序列照旧夹住。
      · 五条**收手**出口（急停 / 末步收尾查停 / 撞上限 / 遇错 / 异常）各清一次场：把还按着的修饰键、鼠标键放开。
    全程 try/except 兜底，绝不抛。"""
    saf = safety or csafety
    total = len(steps or [])
    res = {"ok": True, "fired": 0, "total": total, "stopped": False, "error": "", "done": False}
    if sink is None:
        res["ok"] = False
        res["error"] = "安全起见，执行层不设默认后端：真发请显式传 real_sink()、演练传 CollectorSink()。"
        return res
    if total == 0:
        res["done"] = True
        return res
    # 登记进「在执行中的 sink」簿：急停热键回调（另一线程）与进程退出钩子据此找得到「此刻按着键的是谁」。
    _LIVE_SINKS.append(sink)
    try:
        for step in steps:
            if saf.is_stopped():                          # ① 急停先于一切——长序列也能中途被踩死
                res["stopped"] = True
                res["ok"] = False
                res["error"] = (saf.stop_reason() or "已触发紧急停止，执行已收手。")
                _release_quietly(sink)                    # 急停收手：还按着的 Ctrl/Shift/鼠标键一律放开，绝不留卡键
                return res                                #   （也覆盖"后端落了旗文件"这条跨进程停手路）
            if res["fired"] >= max_steps:                 # ② 执行上限——防失控
                res["ok"] = False
                res["error"] = "超过单次最多 %d 步的执行上限，已收手。" % max_steps
                _release_quietly(sink)                    # 撞上限收手同样清场（它一样可能停在组合键中间）
                return res
            ok, err = _fire_one(step, sink, max_wait)
            if not ok:
                res["ok"] = False
                res["error"] = err
                _release_quietly(sink)                    # 遇错即停：认不出的键 / 系统拒发时，前面已按下的修饰键必须放开
                return res
            res["fired"] += 1
            if between > 0:
                try:
                    sink.wait(between)
                except Exception:  # noqa: BLE001 步间间隔失败不算硬错
                    pass
        # 步骤都发完了——但"末步恰好是被急停提前结束的等待 / 拟人化输入"时（wait 原语置停即早返回、不抛，见
        # Win32Sink.wait；逐字 / 逐段输入也会在急停时 break），for 循环会径直落到这里、来不及在"下一步前"再查停。
        # 故收尾再独立查一次：让"最后一下正好被踩死"也如实报 stopped、而非含糊报 done——持续陪聊全是 wait→observe、
        # 末尾常是一段 wait，这个口径必须准（与逐步查停同一套 saf.is_stopped / stop_reason，只在真被停时才改口径）。
        if saf.is_stopped():
            res["stopped"] = True
            res["ok"] = False
            res["error"] = (saf.stop_reason() or "已触发紧急停止，执行已收手。")
            _release_quietly(sink)                        # 末步正好被踩死也照样清场
            return res
        res["done"] = True
        # ★ 刻意**不**在这条出口 release_all：跑完整段计划＝该放的 plan_hotkey / plan_drag 自己都已经放过了；
        #   在成功路上多发原语会破坏「run_steps 只发计划里的步骤、一步不多」这条契约
        #   （既有用例 test_bad_button_falls_back_left 钉的正是这个：一条只有 mouse_down 的成功序列，
        #    calls 必须恰好是 [("mouse_down","left")]）。清场只属于**收手**路。
        return res
    except Exception as e:                                # 兜底：任何意外都不抛
        res["ok"] = False
        res["error"] = "执行步骤时出错：%s" % e
        _release_quietly(sink)                            # 异常兜底：任何意外收手前先把手松开
        return res
    finally:
        _finish_quietly(sink)
        try:
            _LIVE_SINKS.remove(sink)                      # 出簿子（同一个 sink 并发跑两次时只摘一份，剩下那份仍在簿上）
        except ValueError:
            pass
