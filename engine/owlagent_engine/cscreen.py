"""篇19 操作电脑·看屏幕（截屏 + 列窗口）——"眼睛"的第一半，零新依赖。

对应需求文档第三章「看屏幕」序号一（拍摄屏幕画面·支持多显示器）与「应用与窗口管理」序号一（列出当前打开的窗口）。
本轮只做**不需要新依赖、能在真机直接验**的两件：
  ① 截屏：靠已装好的 Pillow（PIL.ImageGrab）——全屏 / 指定区域 / 覆盖多显示器虚拟桌面。
  ② 列窗口：靠系统自带接口（ctypes 调 user32 / kernel32）——枚举可见窗口的标题 / 位置 / 进程名。

**"认出屏幕上有哪些按钮 / 输入框"（识别可操作元素）需要无障碍接口、realistically 要装 uiautomation/comtypes，属另一轮、
要先跟用户说清再定**——本模块不碰它，绝不假装已能识别控件。

分两层、便于测：
  · 纯逻辑（多屏统一坐标计算 / 窗口过滤 / 稳定排序 / 文字清单）——纯函数，门禁用合成数据测透，跨平台可跑。
  · 平台 I/O（真截屏 / 真枚举窗口）——只在视窗系统生效，失败一律**优雅降级**返回如实结果（绝不抛、绝不假装成功）；
    在真机上单独 smoke 验证。
"""
from __future__ import annotations

import io

from . import desktop_port


# ───────────────────────────── 纯逻辑：多屏统一坐标（需求§五 多显示器） ─────────────────────────────
def compute_virtual_bounds(monitor_rects):
    """把多块显示器的矩形并成"虚拟桌面"整体边界。入参为若干 (left, top, right, bottom)。
    返回 (left, top, width, height)。左 / 上取最小（副屏在主屏左 / 上侧时为负，正确容纳），右 / 下取最大。
    空入参 → 全 0。这是"看与动同一套坐标基准"的地基（开发§二·多显示器统一坐标系）。"""
    if not monitor_rects:
        return (0, 0, 0, 0)
    left = min(r[0] for r in monitor_rects)
    top = min(r[1] for r in monitor_rects)
    right = max(r[2] for r in monitor_rects)
    bottom = max(r[3] for r in monitor_rects)
    return (left, top, right - left, bottom - top)


# ───────────────────────────── 纯逻辑：窗口过滤 / 排序 / 编号 ─────────────────────────────
def _basename(path: str) -> str:
    """取路径里的文件名（兼容 \\ 与 /）。"""
    if not path:
        return ""
    return path.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]


def _operable_window(w: dict) -> bool:
    """该窗口是否值得列给助手看（可见、没最小化、有实际大小、有标题）。对应开发§三的几道过滤，落到窗口层面：
      · 可见过滤：看不见的不列；  · 状态过滤：最小化的不列（屏幕上看不到）；
      · 范围过滤：零尺寸的无效窗口不列；  · 无标题的多为系统隐藏窗口，默认不列（列出来也无从指认）。"""
    if not w.get("visible"):
        return False
    if w.get("minimized"):
        return False
    rect = w.get("rect") or (0, 0, 0, 0)
    if (rect[2] - rect[0]) <= 0 or (rect[3] - rect[1]) <= 0:
        return False
    if not (w.get("title") or "").strip():
        return False
    return True


def shape_window_list(raw_windows):
    """把枚举到的原始窗口列表过滤 + 稳定排序 + 编号，整成给助手看的干净清单。
    显示排序按左上角"从上到下、再从左到右"（与开发§三 元素排序同一直觉：界面小幅变化时编号尽量稳定，助手不易点错）。
    每条含：index（显示编号·1 起）/ z（叠放层序·0 = 最前，用于重叠时判"点到的是哪个窗口"）/
    title / process / bounds[x,y,w,h] / pid / hwnd。
    z 取自入参枚举顺序——EnumWindows 是按 Z 序"前→后"枚举的，故入参第 0 个即最前窗（不改入参、不做 I/O）。"""
    ops = [w for w in (raw_windows or []) if _operable_window(w)]
    indexed = list(enumerate(ops))                                   # (z, w)：z=枚举序=叠放层序
    indexed.sort(key=lambda zw: (zw[1]["rect"][1], zw[1]["rect"][0]))  # 显示序：top，再 left
    out = []
    for i, (z, w) in enumerate(indexed, 1):
        l, t, r, b = w["rect"]
        out.append({
            "index": i,
            "z": z,
            "title": (w.get("title") or "").strip(),
            "process": _basename(w.get("process") or ""),
            "bounds": [l, t, r - l, b - t],
            "pid": int(w.get("pid") or 0),
            "hwnd": int(w.get("hwnd") or 0),
            **({"title_limited": True} if w.get("title_limited") else {}),
        })
    return out


def windows_to_text(windows, problem: str = "") -> str:
    """把窗口清单渲染成纯文字（供助手判断要操作哪个窗口·省流量模式）。无可操作窗口时如实说明；
    problem＝取不到窗口列表的原因（来自 windows_problem）：「没有窗口」和「看不到窗口」绝不混着说。"""
    if not windows:
        return "（现在看不到窗口列表：%s）" % problem if problem else "（当前没有可操作的可见窗口）"
    lines = []
    for w in windows:
        b = w.get("bounds") or [0, 0, 0, 0]
        proc = f"  [{w['process']}]" if w.get("process") else ""
        lines.append(f"{w['index']}. {w.get('title', '')}{proc}  位置({b[0]},{b[1]}) 尺寸{b[2]}×{b[3]}")
    if any(w.get("title_limited") for w in windows):
        lines.append("（系统没给录屏权限，有些窗口读不到标题，上面显示的是软件名。"
                     "要看到标题，请在 系统设置 → 隐私与安全性 → 录屏与系统录音 里打开后重启 OwlAgent。）")
    return "\n".join(lines)


# ───────────────────────────── 平台 I/O：真截屏 / 真列窗口（视窗系统，零新依赖） ─────────────────────────────
def _on_windows() -> bool:
    return desktop_port.platform_key() == "win"


def _native():
    """macOS / Linux 的桌面后端；Windows 与不支持的系统 → None。"""
    return desktop_port.native()


# 最近一次取窗口列表失败的原因（空串＝取到了）。list_windows 照旧只返回列表，要区分「没有」和「看不到」的地方来问这里。
_WINDOWS_PROBLEM = [""]


def windows_problem() -> str:
    """最近一次 list_windows 为什么取不到；取到了 → 空串。"""
    return _WINDOWS_PROBLEM[0]


_DPI_READY = False


def _ensure_dpi_aware():
    """让本进程按**真实物理像素**工作，使"窗口坐标 / 系统度量"与"截屏像素"用同一把尺子。
    不设的话：高 DPI（如 150% 缩放）下 GetWindowRect / GetSystemMetrics 给的是缩放后的"逻辑坐标"，
    而 PIL 截屏给的是物理像素——两套坐标对不上，助手照截图点的位置会整体偏（这是真机才暴露的坑）。
    设成 Per-Monitor 感知后两者统一。进程级副作用、只尝试一次、幂等；宿主已设过 / 老系统不支持都安静吞掉
    （绝不抛、绝不影响调用方；本引擎子进程自身不画窗口，开感知纯属把测量摆正、无副作用）。"""
    global _DPI_READY
    if _DPI_READY:
        return
    _DPI_READY = True  # 无论成败都只尝试一次，避免反复调用
    if not _on_windows():
        return
    try:
        import ctypes
        from ctypes import wintypes
        # 最优：Per-Monitor v2（Win10 1703+）。-4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2。
        try:
            fn = ctypes.windll.user32.SetProcessDpiAwarenessContext
            fn.argtypes = [ctypes.c_void_p]
            fn.restype = wintypes.BOOL
            if fn(ctypes.c_void_p(-4)):
                return
        except Exception:
            pass
        # 次优：Per-Monitor（Win8.1+）。2 = PROCESS_PER_MONITOR_DPI_AWARE。
        try:
            if ctypes.windll.shcore.SetProcessDpiAwareness(2) == 0:
                return
        except Exception:
            pass
        # 兜底：系统级 DPI 感知（Vista+）。
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    except Exception:
        pass


_WINAPI_READY = False


def _ensure_winapi(user32, kernel32):
    """给要用到的 user32 / kernel32 函数设好 argtypes/restype——**64 位下不设会把窗口句柄截断成 32 位**导致出错。
    幂等：只设一次。"""
    global _WINAPI_READY
    if _WINAPI_READY:
        return
    import ctypes
    from ctypes import wintypes
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsWindowVisible.restype = wintypes.BOOL
    user32.IsIconic.argtypes = [wintypes.HWND]
    user32.IsIconic.restype = wintypes.BOOL
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user32.GetWindowRect.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSystemMetrics.restype = ctypes.c_int
    _WINAPI_READY = True


def virtual_screen_bounds():
    """真机取"虚拟桌面"整体边界（覆盖所有显示器）。返回 (left, top, width, height)。
    用 GetSystemMetrics 的 SM_*VIRTUALSCREEN（副屏在左 / 上时 left/top 为负，正确）。macOS / Linux 由各自后端给。取不到 → (0,0,0,0)。"""
    if not _on_windows():
        nat = _native()
        return nat.virtual_bounds() if nat else (0, 0, 0, 0)
    try:
        import ctypes
        _ensure_dpi_aware()
        user32 = ctypes.windll.user32
        _ensure_winapi(user32, ctypes.windll.kernel32)
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN = 76, 77
        SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN = 78, 79
        left = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
        top = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
        w = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
        h = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
        return (int(left), int(top), int(w), int(h))
    except Exception:
        return (0, 0, 0, 0)


def get_cursor_pos():
    """真机读当前鼠标光标位置（**物理像素**，与窗口坐标 / 截屏 / SetCursorPos 同一把尺子）。
    返回 (x, y)；取不到 → None。只读、零副作用、绝不抛——
    拟人化外壳拿它当"鼠标轨迹起点"，取不到就退化成"这一步直接到位"（绝不卡、绝不漏发该发的）。
    设 DPI 感知后 GetCursorPos 给的就是物理像素，和 Win32Sink 用的 SetCursorPos 对得上、轨迹不偏。"""
    if not _on_windows():
        nat = _native()
        return nat.cursor_pos() if nat else None
    try:
        import ctypes
        from ctypes import wintypes
        _ensure_dpi_aware()
        user32 = ctypes.windll.user32
        user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
        user32.GetCursorPos.restype = wintypes.BOOL
        pt = wintypes.POINT()
        if not user32.GetCursorPos(ctypes.byref(pt)):
            return None
        return (int(pt.x), int(pt.y))
    except Exception:
        return None


def _process_name(pid: int) -> str:
    """由进程号取可执行文件名（不含路径）。用 OpenProcess(QUERY_LIMITED_INFORMATION)+QueryFullProcessImageNameW，
    零新依赖。系统进程取不到（权限）时返回空串、绝不报错（敏感应用黑名单比对仍可靠窗口标题兜底）。"""
    if not pid or not _on_windows():
        return ""
    try:
        import ctypes
        from ctypes import wintypes
        k = ctypes.windll.kernel32
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k.OpenProcess.restype = wintypes.HANDLE
        k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD,
                                                 wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        k.QueryFullProcessImageNameW.restype = wintypes.BOOL
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        h = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not h:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(32768)
            size = wintypes.DWORD(32768)
            ok = k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
            full = buf.value if ok else ""
        finally:
            k.CloseHandle(h)
        return _basename(full)
    except Exception:
        return ""


def _enum_raw_windows():
    """枚举全部顶层窗口的原始信息（hwnd/title/rect/visible/minimized/pid），从前到后。只做 I/O、不过滤；取不到→[]，
    原因记进 _WINDOWS_PROBLEM。"""
    if not _on_windows():
        nat = _native()
        wins, _WINDOWS_PROBLEM[0] = nat.raw_windows() if nat else ([], desktop_port.unsupported_reason())
        return wins
    _WINDOWS_PROBLEM[0] = "系统没有返回窗口列表（可能正停在锁屏或管理员确认界面）"   # 桌面上总有窗口：一个都没拿到就是没取成
    try:
        import ctypes
        from ctypes import wintypes
        _ensure_dpi_aware()
        user32 = ctypes.windll.user32
        _ensure_winapi(user32, ctypes.windll.kernel32)
        results = []
        cloaked = _cloak_probe()

        def _cb(hwnd, lparam):
            try:
                shown, hidden_by = bool(user32.IsWindowVisible(hwnd)), cloaked(hwnd)
                length = user32.GetWindowTextLengthW(hwnd)
                title = ""
                if length > 0:
                    tbuf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, tbuf, length + 1)
                    title = tbuf.value
                rect = wintypes.RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                results.append({
                    "hwnd": int(hwnd) if hwnd else 0,
                    "title": title,
                    "rect": (rect.left, rect.top, rect.right, rect.bottom),
                    "visible": shown and not hidden_by,
                    "shown": shown,
                    "cloaked": hidden_by,
                    "minimized": bool(user32.IsIconic(hwnd)),
                    "pid": int(pid.value),
                })
            except Exception:
                pass
            return True

        EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows(EnumWindowsProc(_cb), 0)
        if results:
            _WINDOWS_PROBLEM[0] = ""
        return results
    except Exception:
        return []


_CLOAKED_BY_SHELL = 2      # 被外壳藏起来的：别的虚拟桌面上的窗口，也有挂起的应用商店程序留下的空壳


def _cloak_probe():
    """返回「这个窗口被谁藏起来了」的判定函数：0＝没藏，1＝程序自己，2＝外壳，4＝跟着主窗口一起藏。
    后台的应用商店程序、别的虚拟桌面上的窗口，IsWindowVisible 仍说可见，其实屏幕上看不到，还常排在最前面，
    会让「最前面的窗口」判错。查不了（老系统）就一律当没藏。"""
    try:
        import ctypes
        from ctypes import wintypes
        fn = ctypes.windll.dwmapi.DwmGetWindowAttribute
        fn.argtypes, fn.restype = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD], ctypes.c_long
    except Exception:  # noqa: BLE001
        return lambda _hwnd: 0

    def cloaked(hwnd):
        v = wintypes.DWORD()
        return int(v.value) if fn(hwnd, 14, ctypes.byref(v), ctypes.sizeof(v)) == 0 else 0   # 14 = DWMWA_CLOAKED
    return cloaked


def _away_from_this_desktop(hwnds) -> set:
    """这些窗口里，哪些确实在别的虚拟桌面上（问系统的虚拟桌面管理器）。问不到一律当「不是」，宁可少认。"""
    import ctypes
    import uuid
    from ctypes import wintypes

    def guid(text):
        return (ctypes.c_ubyte * 16).from_buffer_copy(uuid.UUID(text).bytes_le)

    ole32, mgr, started = ctypes.WinDLL("ole32"), ctypes.c_void_p(), None

    def method(index, *argtypes):
        table = ctypes.cast(mgr, ctypes.POINTER(ctypes.c_void_p))[0]
        return ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *argtypes)(ctypes.cast(table, ctypes.POINTER(ctypes.c_void_p))[index])

    away = set()
    try:
        started = ole32.CoInitializeEx(None, 2)
        ole32.CoCreateInstance.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p]
        ole32.CoCreateInstance.restype = ctypes.c_long
        if ole32.CoCreateInstance(guid("aa509086-5ca9-4c25-8f95-589d3c07b48a"), None, 23,
                                  guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), ctypes.byref(mgr)) != 0 or not mgr.value:
            return away
        for hwnd in hwnds:
            here = wintypes.BOOL(1)
            if method(3, wintypes.HWND, ctypes.POINTER(wintypes.BOOL))(mgr, hwnd, ctypes.byref(here)) == 0 and not here.value:
                away.add(hwnd)
        return away
    finally:
        if mgr.value:
            method(2)(mgr)                 # Release
        if started in (0, 1):              # 我们初始化的才由我们收尾
            ole32.CoUninitialize()


def other_desktop_windows():
    """在别的虚拟桌面上的窗口，形状同 list_windows。只有 Windows 查得到，别的系统一律空列表。
    它们不在眼前，所以 list_windows 照旧不列、也不参与「谁在最前面」；可用户点名要切过去、要读它时得找得到，切过去系统会跟着换桌面。
    这里查成没查成，不改 windows_problem()：那句说的是 list_windows。"""
    if not _on_windows():
        return []
    problem = _WINDOWS_PROBLEM[0]
    try:
        found = [dict(w, visible=True) for w in _enum_raw_windows() if w.get("shown") and w.get("cloaked") == _CLOAKED_BY_SHELL]
        found = [w for w in found if _operable_window(w)]
        away = _away_from_this_desktop([w["hwnd"] for w in found]) if found else set()
    except Exception:  # noqa: BLE001 查不到就当没有，绝不挡按名字切窗
        return []
    finally:
        _WINDOWS_PROBLEM[0] = problem
    found = [w for w in found if w["hwnd"] in away]
    for w in found:
        w["process"] = w.get("process") or _process_name(w.get("pid", 0))
    return shape_window_list(found)


def foreground_window() -> dict:
    """**真正在接收键盘输入**的窗口 {title, process, hwnd}；取不到 → {}。
    和「窗口列表里排最前的」不是一回事：置顶的便签、画中画排在最前，但字是打进后面那个窗口的。
    敏感应用判定必须看这个，否则前台是银行、上面盖着一张便签时就漏了。"""
    try:
        if not _on_windows():
            nat = _native()
            return nat.foreground() if nat else {}
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.windll.user32
        _ensure_winapi(user32, ctypes.windll.kernel32)
        user32.GetForegroundWindow.restype = wintypes.HWND
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return {}
        buf = ctypes.create_unicode_buffer(user32.GetWindowTextLengthW(hwnd) + 1)
        user32.GetWindowTextW(hwnd, buf, len(buf))
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return {"title": buf.value, "process": _process_name(pid.value), "hwnd": int(hwnd), "pid": int(pid.value)}
    except Exception:  # noqa: BLE001 前台读不到就只按窗口列表判，绝不挡操作
        return {}


def list_windows():
    """列出当前可操作的可见窗口（需求·窗口管理 序号一）。过滤 + 排序 + 编号 + 补进程名。取不到→[]，原因问 windows_problem()。
    进程名只对"可操作"那批解析（省去对一堆隐藏窗口白做 I/O）。"""
    raw = _enum_raw_windows()
    operable = [w for w in raw if _operable_window(w)]
    for w in operable:
        w["process"] = w.get("process") or _process_name(w.get("pid", 0))   # macOS / Linux 枚举时就带上了
    return shape_window_list(operable)


def capture_screen(region=None, all_screens: bool = True) -> dict:
    """截屏（需求·看屏幕 序号一）。region=(left,top,right,bottom) 截指定区域、否则整屏；all_screens 覆盖多显示器虚拟桌面。
    返回 {ok, error, image(PIL.Image|None), size(w,h), bbox}。**失败优雅降级**：无 Pillow / 无显示会话→ok=False+人话，绝不抛。
    macOS 上返回的图已经缩回「点」尺寸，和鼠标、窗口坐标同一把尺子（见 desktop_mac）。"""
    try:
        from PIL import ImageGrab
    except Exception:
        return {"ok": False, "error": "缺少截图所需的 Pillow 组件。", "image": None, "size": (0, 0), "bbox": region}
    nat = _native()
    if nat is not None:
        try:
            img = nat.capture(tuple(region) if region else None)
            return {"ok": True, "error": "", "image": img, "size": tuple(img.size), "bbox": region}
        except desktop_port.Unavailable as e:
            return {"ok": False, "error": str(e).rstrip("。"), "image": None, "size": (0, 0), "bbox": region}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": f"截屏失败：{e}", "image": None, "size": (0, 0), "bbox": region}
    _ensure_dpi_aware()
    try:
        kwargs = {}
        if region:
            kwargs["bbox"] = tuple(region)
        try:
            img = ImageGrab.grab(all_screens=all_screens, **kwargs)
        except TypeError:
            img = ImageGrab.grab(**kwargs)  # 老版本 PIL 无 all_screens 参数
        return {"ok": True, "error": "", "image": img, "size": tuple(img.size), "bbox": region}
    except Exception as e:
        return {"ok": False, "error": f"截屏失败：{e}", "image": None, "size": (0, 0), "bbox": region}


def capture_png_bytes(region=None, all_screens: bool = True, max_edge=None) -> dict:
    """截屏并编码成 PNG 字节（供后续发给模型看）。返回 {ok, error, png(bytes|None), size, orig_size}。失败优雅降级。

    max_edge：给一个正整数，就把长边缩到不超过它再编码（发给模型省流量、躲开各家图片大小/边长上限；
    各家接口本来也会把超大图自动降采样，这里先缩等于不丢可用信息）。**缩放只影响这张图的清晰度，
    不改坐标语义**：真实屏幕分辨率仍以 orig_size 如实给出；要「点哪个 / 在哪打字」的精确中心点该走「认控件」
    （那给的是真实屏幕坐标），绝不让模型拿这张缩略图去量坐标。max_edge=None（默认）＝不缩、与历史逐字节一致。"""
    r = capture_screen(region, all_screens)
    if not r["ok"]:
        return {"ok": False, "error": r["error"], "png": None, "size": (0, 0), "orig_size": (0, 0)}
    try:
        img = r["image"]
        orig = tuple(img.size)
        if isinstance(max_edge, int) and max_edge > 0 and max(orig) > max_edge:
            img = img.copy()
            # 等比缩放，长边≤max_edge。**显式用 LANCZOS 高质量下采样**：这张缩略图是模型「看」屏幕的唯一凭据，
            # 尤其企业微信 / 微信这类自绘软件的小字聊天气泡（认不出控件、只能靠看图读），缩完越锐模型越认得清。
            # 且不随 Pillow 版本默认漂移——老版 thumbnail 默认就是 ANTIALIAS(=LANCZOS)，9.1 起默认悄悄改成偏软的 BICUBIC，
            # 显式钉死 LANCZOS 才不会因升级被无声降质。缩后尺寸与默认滤镜完全一致（长边仍≤max_edge）→ **坐标换算系数一字不改**。
            from PIL import Image as _PILImage
            _lanczos = getattr(getattr(_PILImage, "Resampling", _PILImage), "LANCZOS", None)
            if _lanczos is not None:
                img.thumbnail((max_edge, max_edge), _lanczos)
            else:                                  # 极老 Pillow 取不到 LANCZOS 常量 → 回退默认、绝不因此抛
                img.thumbnail((max_edge, max_edge))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return {"ok": True, "error": "", "png": buf.getvalue(), "size": tuple(img.size), "orig_size": orig}
    except Exception as e:
        return {"ok": False, "error": f"图片编码失败：{e}", "png": None, "size": (0, 0), "orig_size": (0, 0)}
