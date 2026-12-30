# -*- coding: utf-8 -*-
"""录屏剪辑·区间数学与画布/效果规整族（2026-08-22 从 screencut.py 等价拆出·方案 4.10）：
静音/静止区间解析、区间并交补/留白/截断/封顶、自动剪辑计划、画布滤镜与整片效果白名单规整——
纯函数零状态、整块平移逐字节未动；screencut.py 顶层 from .screencut_spans import ... 原样再导出。
"""
import re


# ════════════════════════════ 纯函数区（可脱 ffmpeg 单测） ════════════════════════════
def _parse_start_end(text: str, start_kw: str, end_kw: str, duration: float | None) -> list[tuple[float, float]]:
    """按行顺序把 ffmpeg 检测日志里的 <start_kw>: t / <end_kw>: t 配成区间。
    末尾若只有 start 没有 end（片子结尾仍静音/静止）→ 用 duration 收口（给了 duration 才收，否则丢弃不编造）。"""
    spans: list[tuple[float, float]] = []
    open_start: float | None = None
    start_re = re.compile(re.escape(start_kw) + r":\s*([-+]?\d+(?:\.\d+)?)")
    end_re = re.compile(re.escape(end_kw) + r":\s*([-+]?\d+(?:\.\d+)?)")
    for line in (text or "").splitlines():
        ms = start_re.search(line)
        if ms:
            open_start = float(ms.group(1))
            continue
        me = end_re.search(line)
        if me and open_start is not None:
            end = float(me.group(1))
            if end > open_start:
                spans.append((max(0.0, open_start), end))
            open_start = None
    if open_start is not None and duration is not None and duration > open_start:
        spans.append((max(0.0, open_start), float(duration)))
    return spans


def parse_silencedetect(stderr: str, duration: float | None = None) -> list[tuple[float, float]]:
    """解析 `-af silencedetect` 的 stderr：silence_start/silence_end → 静音区间（秒）。"""
    return _parse_start_end(stderr, "silence_start", "silence_end", duration)


def parse_freezedetect(stderr: str, duration: float | None = None) -> list[tuple[float, float]]:
    """解析 `-vf freezedetect` 的 stderr：freeze_start/freeze_end → 画面静止区间（秒）。
    兼容带不带 `lavfi.freezedetect.` 前缀两种写法（只认后缀关键词）。"""
    return _parse_start_end(stderr, "freeze_start", "freeze_end", duration)


def merge_spans(spans: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """排序并合并重叠/相接的区间。"""
    xs = sorted((float(s), float(e)) for s, e in spans if e > s)
    out: list[tuple[float, float]] = []
    for s, e in xs:
        if out and s <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], e))
        else:
            out.append((s, e))
    return out


def intersect_spans(a: list[tuple[float, float]], b: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """两组区间求交（双指针扫描）；输入无需已合并，内部会先规整。"""
    aa, bb = merge_spans(a), merge_spans(b)
    out: list[tuple[float, float]] = []
    i = j = 0
    while i < len(aa) and j < len(bb):
        lo = max(aa[i][0], bb[j][0])
        hi = min(aa[i][1], bb[j][1])
        if hi > lo:
            out.append((lo, hi))
        if aa[i][1] < bb[j][1]:
            i += 1
        else:
            j += 1
    return out


def pad_spans(spans: list[tuple[float, float]], pad_s: float) -> list[tuple[float, float]]:
    """把每段向内收 pad_s（两端各留呼吸）；收到不足正长度即丢弃。"""
    if pad_s <= 0:
        return [(float(s), float(e)) for s, e in spans if e > s]
    out: list[tuple[float, float]] = []
    for s, e in spans:
        ns, ne = float(s) + pad_s, float(e) - pad_s
        if ne > ns:
            out.append((ns, ne))
    return out


def filter_min_duration(spans: list[tuple[float, float]], min_s: float) -> list[tuple[float, float]]:
    """只保留时长 >= min_s 的区间。"""
    return [(float(s), float(e)) for s, e in spans if (e - s) >= min_s]


def cap_dead_spans(
    dead: list[tuple[float, float]], duration: float, max_ratio: float
) -> tuple[list[tuple[float, float]], bool]:
    """按删除比例上限封顶：总时长在预算内 → 原样(不封顶)；超预算 → 优先剪最长的几段，
    加到再加一段就超预算为止，返回(按起点排序的入选段, capped=True)。绝不把片子剪碎。"""
    total = sum(e - s for s, e in dead)
    budget = max(0.0, float(max_ratio)) * float(duration)
    if duration <= 0 or total <= budget:
        return (sorted((float(s), float(e)) for s, e in dead), False)
    chosen: list[tuple[float, float]] = []
    used = 0.0
    for s, e in sorted(dead, key=lambda p: (p[1] - p[0]), reverse=True):
        seg = e - s
        if used + seg <= budget:
            chosen.append((float(s), float(e)))
            used += seg
    return (sorted(chosen), True)


def invert_spans(dead: list[tuple[float, float]], duration: float) -> list[tuple[float, float]]:
    """在 [0, duration] 内取「废片区间」的补集 = 保留段。"""
    keeps: list[tuple[float, float]] = []
    cur = 0.0
    for s, e in merge_spans(dead):
        s = max(0.0, min(s, duration))
        e = max(0.0, min(e, duration))
        if s > cur:
            keeps.append((cur, s))
        cur = max(cur, e)
    if cur < duration:
        keeps.append((cur, float(duration)))
    return [(s, e) for s, e in keeps if e > s]


def plan_autocut(
    silence_stderr: str,
    freeze_stderr: str,
    duration: float,
    *,
    has_audio: bool,
    min_dead_s: float,
    max_cut_ratio: float,
    pad_s: float,
) -> dict:
    """把两趟检测的 stderr → 最终「保留段 + 废片段 + 统计」。纯函数，全部可单测。

    判定：有音轨 → 废片＝静音∩静止（说话时绝不剪）；无音轨/整轨静音 → 废片＝画面静止。
    再向内收边(pad)、按最短时长过滤、按删除比例上限封顶，取补集得保留段。"""
    duration = float(duration)
    silence = parse_silencedetect(silence_stderr, duration)
    freeze = parse_freezedetect(freeze_stderr, duration)
    dead_raw = intersect_spans(silence, freeze) if has_audio else merge_spans(freeze)
    dead = filter_min_duration(pad_spans(dead_raw, pad_s), min_dead_s)
    dead, capped = cap_dead_spans(dead, duration, max_cut_ratio)
    keeps = invert_spans(dead, duration)
    removed = sum(e - s for s, e in dead)
    return {
        "duration_s": round(duration, 3),
        "has_audio": bool(has_audio),
        "silence_spans": [(round(s, 3), round(e, 3)) for s, e in merge_spans(silence)],
        "freeze_spans": [(round(s, 3), round(e, 3)) for s, e in merge_spans(freeze)],
        "dead_spans": [(round(s, 3), round(e, 3)) for s, e in dead],
        "keep_segments": [(round(s, 3), round(e, 3)) for s, e in keeps],
        "removed_s": round(removed, 3),
        "final_s": round(max(0.0, duration - removed), 3),
        "cut_ratio": round((removed / duration) if duration > 0 else 0.0, 6),
        "cut_count": len(dead),
        "capped": bool(capped),
        "cut": bool(dead),
    }


def build_canvas_vfilter(width: int, height: int, fit: str) -> str:
    """把画面装进指定画布（竖版/横版/方形）的 ffmpeg 视频滤镜串（纯字符串构造，可单测）。
      · fit='contain'（适应·默认）：等比缩到框内、四周补黑边——画面完整不裁切，是「横转竖」不丢内容的稳妥法。
      · fit='cover'（填满）：等比放大到铺满、超出部分裁掉——不留黑边但会切掉边角。
      · fit='blur'（模糊铺满）：画面等比缩到框内完整可见、居中；留白处拿同一画面放大高斯模糊铺底——既不裁掉内容也不留黑边，
        就是抖音/视频号里横转竖最常见那种观感（原来的「一键转竖屏」现成了任意画布都能挑的一种装框方式）。
    宽高一律夹成偶数（H.264 + yuv420p 要求），未知 fit 一律当 contain 兜底。
    注：本串会被拼进上层 filter_complex 的 `[vcat]{vf}[vout]`——blur 分支是多链（split→bg/fg→overlay），
    首链 split 接住 [vcat]、末链 setsar 产出 [vout]，中间用不会撞名的私有标签，整图仍合法。"""
    w = _even(max(2, int(width)))
    h = _even(max(2, int(height)))
    if fit == "cover":
        return (f"scale={w}:{h}:force_original_aspect_ratio=increase:"
                f"force_divisible_by=2,crop={w}:{h}")
    if fit == "blur":
        # 背景层：同画面放大铺满整块画布（increase 再 crop 到精确尺寸）+ 高斯模糊，专填留白绝不露黑边；
        # 前景层：同画面等比缩到框内（decrease·绝不拉伸变形）居中盖上。与「一键转竖屏」render_vertical 同一口径。
        return (f"split[cbz0][cbz1];"
                f"[cbz0]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},gblur=sigma=20[cbzbg];"
                f"[cbz1]scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2[cbzfg];"
                f"[cbzbg][cbzfg]overlay=(W-w)/2:(H-h)/2,setsar=1")
    return (f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black")


def normalize_export_canvas(raw) -> dict | None:
    """把请求里的 canvas（可能缺失/脏）归一成 {'width','height','fit'} 或 None（→按素材原尺寸导出）。
    宽高强转正偶数（H.264 要偶数·与实际输出尺寸一致，回执才不撒谎），fit 只认 'cover' / 'blur' 其余一律 'contain'；
    任何不合法（非字典/无正整数宽高/宽高强转失败）一律返回 None 走原尺寸，绝不产歪尺寸。"""
    if not isinstance(raw, dict):
        return None
    try:
        w = _even(int(raw.get("width", 0)))
        h = _even(int(raw.get("height", 0)))
    except (TypeError, ValueError):
        return None
    if w < 2 or h < 2:
        return None
    _MAX = 7680  # 8K 上限——超了夹回（防 ffmpeg OOM/卡死·用户 2026-07-23）
    w, h = min(_MAX, w), min(_MAX, h)
    raw_fit = raw.get("fit")
    fit = raw_fit if raw_fit in ("cover", "blur") else "contain"
    return {"width": w, "height": h, "fit": fit}


# 整片输出效果：导出时对「拼好的整段成片」整体套一次的美化（不是逐段挂在片段上的实时 seg 效果）。
# 白名单只认这两种，且固定「先美化衬底、后加进度条」：衬底把画面缩进留边，进度条再压在最底部——
# 反了的话进度条会落进衬底那圈边距、不贴成片最底边。顺序恒定，回执才不撒谎。
_OUTPUT_EFFECT_ORDER = ("beautify", "progress")


def normalize_output_effects(raw) -> list[str]:
    """把请求里的「整片输出效果」清单（可能缺失/脏/乱序/重复/夹着认不得的项）归一成去重后、按固定顺序排列的白名单清单。
    只认 'beautify'（美化衬底）与 'progress'（加进度条）；元素可是字符串或 {'type':…} 字典（与逐段效果层同形，前端好复用）。
    固定顺序恒为先 beautify 后 progress（与实际叠加顺序一致）。非清单/空/全是脏值 → 返回 []（→导出不套任何整片效果，零回归）。
    认不得的一律丢弃，绝不臆造。"""
    if not isinstance(raw, (list, tuple)):
        return []
    seen = set()
    for x in raw:
        t = x.get("type") if isinstance(x, dict) else x
        if isinstance(t, str) and t in _OUTPUT_EFFECT_ORDER:
            seen.add(t)
    return [t for t in _OUTPUT_EFFECT_ORDER if t in seen]


def _keep_parts(k) -> tuple[float, float, list]:
    """归一化一个保留段：接受 (s,e) 或 (s,e,effects)，恒返回 (s, e, effects_list)。
    autocut_video / plan_autocut 传的是 2 元组 → effects 为空列表，逐字保持老行为（零回归）。"""
    s = float(k[0])
    e = float(k[1])
    effects = k[2] if len(k) > 2 and isinstance(k[2], list) else []
    return s, e, effects


def _even(n: int) -> int:
    """H.264 + yuv420p 要求宽高都是偶数——向下取到最近的偶数。"""
    n = int(n)
    return n - (n % 2)
