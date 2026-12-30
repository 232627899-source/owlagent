"""篇19 操作电脑·目标定位与"按落点查安全" —— 把"点哪个坐标 / 切到哪个窗口"落成具体目标窗口，
并就地接安全闸：判这次操作是不是落在了禁止应用（密码管理器 / 支付银行）上。纯逻辑、不碰外设、不加新依赖。

对应需求文档第三章「应用与窗口管理」（切换 / 指认窗口）与第四章「安全」（敏感应用禁止操作）的接合点：
  · cscreen 给出"现在有哪些窗口、各在哪、谁在最前（z）"；
  · 本模块据此把一个像素坐标或一句"切到设置"解析成确定的目标窗口；
  · 再把目标窗口的标题/进程名喂给 csafety.is_blocked_app —— 这样"禁止操作银行类应用"就能**按落点**生效，
    而不只依赖有人把前台标题手填进来。安全方向取保守：重叠存疑时宁可判到、宁可多问一句（高危能力·安全先行）。

坐标统一为"物理像素"（与 cscreen 的截屏 / 窗口位置同一把尺子，见 cscreen 的 DPI 校正）。窗口 bounds=[x,y,w,h]。
全程纯函数、确定性、可离线测透；绝不真移动鼠标、绝不真切窗口（那属执行层、另立一轮）。
"""
from __future__ import annotations


# ───────────────────────────── 坐标钳制（防点到屏幕外） ─────────────────────────────
def clamp_point(x, y, bounds):
    """把坐标钳进给定矩形内（bounds=[left,top,width,height]），防止助手把鼠标点到桌面之外。
    右/下边界取"末像素"（left+w-1 / top+h-1，因为像素是格子、最后一个可点的是 w-1）。零/负尺寸 → 退到左上角。"""
    if not bounds or len(bounds) < 4:
        return (int(x), int(y))
    left, top, w, h = bounds[0], bounds[1], bounds[2], bounds[3]
    if w <= 0 or h <= 0:
        return (int(left), int(top))
    cx = min(max(int(x), int(left)), int(left) + int(w) - 1)
    cy = min(max(int(y), int(top)), int(top) + int(h) - 1)
    return (cx, cy)


# ───────────────────────────── 点命中窗口 ─────────────────────────────
def point_in_window(x, y, window) -> bool:
    """点 (x,y) 是否落在某窗口矩形内。左/上含、右/下不含（标准半开区间，相邻窗口边界不重复命中）。"""
    b = (window or {}).get("bounds") or [0, 0, 0, 0]
    if len(b) < 4 or b[2] <= 0 or b[3] <= 0:
        return False
    return b[0] <= x < b[0] + b[2] and b[1] <= y < b[1] + b[3]


def windows_at_point(x, y, windows):
    """所有"盖住这个点"的窗口，按叠放层序前→后排（z 升序）。没有 z 时退回按显示编号。"""
    hits = [w for w in (windows or []) if point_in_window(x, y, w)]
    hits.sort(key=lambda w: (w.get("z", w.get("index", 0))))
    return hits


def window_at_point(x, y, windows):
    """点落在最前面的那个窗口（重叠时鼠标实际会点到的那个）。没有命中 → None。"""
    hits = windows_at_point(x, y, windows)
    return hits[0] if hits else None


# ───────────────────────────── 按名/编号找窗口（支持"切到设置"这类指令） ─────────────────────────────
def find_window(windows, query):
    """按查询找窗口：query 可是显示编号（int 或纯数字串）、或标题/进程名的子串（不分大小写）。
    多个命中时取最前（z 最小）那个。找不到 → None。供"切换到 X 窗口 / 指认 X"用。"""
    wins = windows or []
    if query is None:
        return None
    # 数字 → 当显示编号
    q = query
    if isinstance(q, bool):  # 防 True/False 被当 1/0
        return None
    if isinstance(q, int):
        for w in wins:
            if w.get("index") == q:
                return w
        return None
    s = str(q).strip()
    if not s:
        return None
    if s.isdigit():
        n = int(s)
        for w in wins:
            if w.get("index") == n:
                return w
        # 数字但不匹配编号时，继续当子串找（如标题里就含这个数）
    low = s.lower()
    cands = [w for w in wins
             if low in (w.get("title") or "").lower() or low in (w.get("process") or "").lower()]
    if not cands:
        return None
    cands.sort(key=lambda w: (w.get("z", w.get("index", 0))))
    return cands[0]


# ───────────────────────────── 按落点接安全闸（核心：禁止应用按落点生效） ─────────────────────────────
def resolve_blocked_app_at(x, y, windows):
    """给一个将要点击的坐标，查它落在哪个窗口、那个窗口是不是禁止操作的应用（银行/密码管理器等）。
    返回 {blocked, reason, window}。按"鼠标实际会点到的最前窗口"判定（准确反映落点，不误伤被遮住的后台窗口）；
    最前窗口若命中禁止应用即 blocked=True，让上层据此拒绝或追问。落点没盖到任何窗口 → 不阻断（window=None）。"""
    from . import csafety
    w = window_at_point(x, y, windows)
    if w is None:
        return {"blocked": False, "reason": "", "window": None}
    blocked, reason = csafety.is_blocked_app(w.get("title", ""), w.get("process", ""))
    return {"blocked": bool(blocked), "reason": reason or "", "window": w}
