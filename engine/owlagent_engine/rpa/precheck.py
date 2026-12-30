# -*- coding: utf-8 -*-
"""RPA 就绪预检（2026-08-19·回放稳定三件套之一）：跑前只读检查，绝不执行任何动作。

检查五件事：
· 窗口齐不齐——流程里 desktop.* 步骤声明的 params.window（录制时的前台窗口），
  对照当前真实窗口列表（cscreen.list_windows·只读枚举，加上别的虚拟桌面上的窗口）；缺哪个就点名哪个。
· 分辨率变没变——录制时记下的虚拟屏分辨率（recording_metadata.screen_w/screen_h，
  capture.py 录制启动时写 meta.json、convert 时随流程落库）对照当前屏；
  变了且流程里有「按绝对坐标点」的步骤 → 提示可能点偏。
· 动不动得了——缺系统授权、屏幕锁着、会话不支持时，桌面步骤一步都做不成，跑之前就说。
· 换没换系统——在 Windows 上录的拿到 Mac 上跑（或反过来），快捷键和坐标多半不适用。
· 权限带没带齐——在后端算（computeRpaGrant·跑前已自动补齐），引擎这里不管。

全程只读：不碰鼠标键盘、不写任何文件、不联网。任何一环取不到（非 Windows/枚举失败）
如实跳过那一项，绝不编造「没问题」。
"""
import re


def _norm_title(t):
    """窗口标题归一（大小写/空白不敏感）——录制标题与现窗口标题比对用。"""
    return re.sub(r"\s+", " ", str(t or "")).strip().lower()


def _title_hit(need, titles_norm):
    """需要的窗口标题在现窗口列表里找不找得到：先精确，再互相包含（标题会随内容变长变短）。
    互相包含只在两边都 ≥3 字符时认（中文窗口名常就 3 字，如「记事本」；再短防乱命中）。"""
    n = _norm_title(need)
    if not n:
        return True
    for t in titles_norm:
        if not t:
            continue
        if t == n:
            return True
        if len(n) >= 3 and len(t) >= 3 and (n in t or t in n):
            return True
    return False


def _current_windows():
    """只读枚举当前可见窗口标题。取不到（没权限 / 锁屏 / 会话不支持 / 异常）→ None（=这项查不了，如实跳过）。
    「一个窗口都没有」和「看不到窗口」要分清：看不到时说「窗口没开着」就是编造。
    别的虚拟桌面上的窗口也算开着：回放时按名字切窗切得过去（cexec._resolve_window 同一个口径）。"""
    try:
        from .. import cscreen
        wins = cscreen.list_windows()
        if wins is None or (not wins and cscreen.windows_problem()):
            return None
        return [str(w.get("title") or "") for w in [*wins, *cscreen.other_desktop_windows()] if isinstance(w, dict)]
    except Exception:  # noqa: BLE001 枚举失败不连累预检
        return None


def _desktop_problem():
    """现在为什么动不了鼠标键盘；能动 → 空串。只查询，不弹授权窗。"""
    try:
        from .. import desktop_port
        act = desktop_port.status()["ready"]["act"]
        return "" if act["ok"] else act["reason"]
    except Exception:  # noqa: BLE001 查不出来就跳过这一项
        return ""


def _current_screen():
    """当前虚拟屏 (w, h)。取不到 → (0, 0)。"""
    try:
        from .. import cscreen
        _l, _t, w, h = cscreen.virtual_screen_bounds()
        return int(w or 0), int(h or 0)
    except Exception:  # noqa: BLE001
        return 0, 0


def _has_absolute_desktop_step(steps):
    """流程里有没有「按绝对坐标点」的桌面步骤（分辨率一变最容易点偏的就是它们）。
    认定口径：desktop.* 步骤的**在用定位器**（locator）里带 absolute 键——
    候选链（locator_candidates）里有坐标但没用上的不算（文字定位不受分辨率影响）。"""
    for s in steps:
        if not isinstance(s, dict):
            continue
        if not str(s.get("kind") or "").startswith("desktop."):
            continue
        loc = s.get("locator")
        if isinstance(loc, dict) and str(loc.get("absolute") or "").strip():
            return True
    return False


def precheck(steps, recorded_screen=None):
    """跑前只读预检。返回 {"issues": [{"type", "label"}], "screen": {...}}。

    steps：流程步骤列表（或单步列表）。recorded_screen：{"screen_w", "screen_h", "platform"}（录制时的
    虚拟屏分辨率和系统；没录过/浏览器流程 → None 或空值，分辨率这项跳过）。
    """
    steps = [s for s in steps if isinstance(s, dict)] if isinstance(steps, list) else []
    issues = []

    # ── ① 窗口齐不齐（只查声明了 params.window 的 desktop.* 步骤）──
    needed = []
    for s in steps:
        if not str(s.get("kind") or "").startswith("desktop."):
            continue
        params = s.get("params") if isinstance(s.get("params"), dict) else {}
        w = str(params.get("window") or "").strip()
        if w and w not in needed:
            needed.append(w)
    if needed:
        titles = _current_windows()
        if titles is not None:
            titles_norm = [_norm_title(t) for t in titles]
            for w in needed:
                if not _title_hit(w, titles_norm):
                    issues.append({
                        "type": "window_missing",
                        "label": f"没找到窗口「{w[:40]}」——录制时是在这个窗口里操作的，"
                                 "现在它没开着，回放这几步可能落到别的窗口上",
                    })
        # titles 为 None＝现在看不到窗口列表——这项如实跳过，不编造「齐」也不编造「缺」

    # ── ② 分辨率变没变（录制时记过分辨率才对照）──
    rw = rh = 0
    if isinstance(recorded_screen, dict):
        try:
            rw = int(recorded_screen.get("screen_w") or 0)
            rh = int(recorded_screen.get("screen_h") or 0)
        except (TypeError, ValueError):
            rw = rh = 0
    cw, ch = _current_screen()
    changed = bool(rw > 0 and rh > 0 and cw > 0 and ch > 0 and (rw != cw or rh != ch))
    if changed and _has_absolute_desktop_step(steps):
        issues.append({
            "type": "resolution_changed",
            "label": f"屏幕分辨率从录制时的 {rw}×{rh} 变成了现在的 {cw}×{ch}——"
                     "按坐标点击的步骤可能点偏，建议盯一眼或重录",
        })
    # ── ③ 现在动不动得了鼠标键盘（缺系统授权、锁屏、会话不支持）──
    if any(str(s.get("kind") or "").startswith("desktop.") for s in steps):
        why = _desktop_problem()
        if why:
            issues.insert(0, {"type": "desktop_unavailable", "label": why})

    # ── ④ 是不是在另一种系统上录的 ──
    from .. import desktop_port
    here, there = desktop_port.platform_key(), str((recorded_screen or {}).get("platform") or "")
    names = {"win": "Windows", "mac": "macOS", "linux": "Linux"}
    if there in names and here in names and there != here and any(str(s.get("kind") or "").startswith("desktop.") for s in steps):
        issues.append({
            "type": "platform_changed",
            "label": f"这个流程是在 {names[there]} 上录的，现在这台是 {names[here]}——窗口名、快捷键和点击位置都可能对不上，建议在这台电脑上重录",
        })
    return {
        "issues": issues,
        "screen": {"w": cw, "h": ch, "changed": changed, "recorded_w": rw, "recorded_h": rh},
    }
