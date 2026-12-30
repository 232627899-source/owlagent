"""剪辑中的章节名与角标。画布和字幕共用 ASS 时间轴、字体和一次编码。"""

from __future__ import annotations

import re

from . import screencut, studio
from .studiosub import _ass_escape_text


def prepare(cue):
    start, end = round(cue["start"] * 1000), round(cue["end"] * 1000)
    text = " ".join(cue["text"].split())
    label = cue.get("label", "")
    anchor = cue.get("anchor", "auto")
    role = "下方说明" if cue.get("kind") == "footer" else "章节标题"
    if not text or len(text) > 96 or not isinstance(label, str) or len(label) > 48:
        raise ValueError(f"{role}需为 1 到 96 个字符，短标签最多 48 个字符。")
    if role == "下方说明" and anchor != "auto":
        raise ValueError("下方说明区会自动排版，请移除角落设置。")
    if anchor not in ("auto", "top_left", "top_right", "bottom_left", "bottom_right"):
        raise ValueError("章节标题可自动放置或指定 top_left、top_right、bottom_left、bottom_right。")
    if end - start < 350:
        raise ValueError(f"{role}至少显示 0.35 秒。")
    return dict(
        start=start, end=end, kind=cue.get("kind", "title"), text=text, label=" ".join(label.split()), anchor=anchor
    )


def _lines(text):
    """候选断点从中间向外选。保留英文单词、数字单位与行首标点。"""
    for i in sorted(range(1, len(text)), key=lambda p: abs(2 * p - len(text))):
        if text[i] in "。！？，、）》】」：；,.:!?" or text[i - 1] in "（《【「":
            continue
        if re.fullmatch(r"[A-Za-z0-9._%/+-]{2}", text[i - 1 : i + 1]):
            continue
        yield text[:i].rstrip(), text[i:].lstrip()


def _plan(cue, w, h, measure):
    short = min(w, h)
    max_width = w * (0.80 if h > w else 0.62)
    # 短标题尽量单行，长标题允许两行。先尝试自然断句，再缩字号。
    for fs in range(round(short * (0.053 if h > w else 0.043)), max(8, round(0.029 * short)) - 1, -1):
        tiny = max(7, round(fs * 0.54))
        label = cue["label"]
        top = measure(tiny, label) + 1.44 * fs if label else 0.0
        if top > max_width:
            continue
        text = cue["text"]
        lines = _pair_lines(text, fs, max_width, measure)
        if not lines:
            continue
        pad = round(0.58 * fs)
        size = int(max(top, *(measure(fs, t) for t in lines))) + 2 * pad
        line = round(fs * 1.32)
        head = round(0.86 * fs) if label else 0
        return fs, tiny, pad, lines, line, head, size, head + line * len(lines) + round(0.85 * fs)
    raise ValueError("标题文字在该画幅放不下，请缩短标题、缩短标签或拆成两段。")


def _paint(cue, name):
    start, end = studio.ms_to_ass_ts(cue["start"]), studio.ms_to_ass_ts(cue["end"])
    fade = min(175, (cue["end"] - cue["start"]) // 5)

    def layer(idx, content):
        return f"Dialogue: {idx},{start},{end},Default,{name},0,0,0,,{content}\n"

    def marks(px, py, color, alpha):
        # 矢量底板和文字一起淡入淡出。绝对位置均为局部计算的整数，用户输入只进入转义后的正文。
        return (
            rf"\pos({round(px)},{round(py)})\bord0\shad0\fad({fade},{fade})"
            rf"\1c&H{color}&\1a&H{alpha}&"
        )

    def rect(px, py, w, h, color, alpha):
        tags = marks(px, py, color, alpha)
        return layer(3, r"{\an7" + tags + r"\p1}" + f"m 0 0 l {w} 0 {w} {h} 0 {h}" + r"{\p0}")

    def text(px, py, size, t, color, bold=0):
        actual = round(size * screencut._ASS_FONT_SIZE_RATIO)
        tags = marks(px, py, color, "00")
        return layer(4, r"{\an4" + tags + rf"\fs{actual}\b{bold}" + "}" + _ass_escape_text(t))

    return rect, text


def _events(cue, plan, x, y):
    fs, tiny, pad, lines, line, head, bw, bh = plan
    rect, text = _paint(cue, "Chapter")
    yield rect(x, y, bw, bh, "23180E", "31")
    tx = x + pad
    top = y + (bh - head - len(lines) * line) * 0.5
    if head:
        bar = max(2, round(0.085 * fs))
        cy = top + tiny * 0.61
        yield rect(tx, cy - bar / 2, round(1.08 * fs), bar, "4559FA", "00")
        yield text(tx + fs * 1.44, cy, tiny, cue["label"], "F6E9DF")
    for i, t in enumerate(lines):
        yield text(tx, top + head + line * (0.48 + i), fs, t, "FFFFFF", 1)


def document(cues, width, height):
    """只在显式要求标题时叠加。普通对白仍走剪辑台的换行和时间规则。"""
    titles = [c for c in cues if c.get("kind") == "title"]
    captions = [c for c in cues if c.get("kind") != "title"]
    size = min(max(12, round(height / 22)), max(12, round(width / 16)))
    # 直接使用输出字幕切行、校正位置后的逐条底板。显式时间线按原切点结束。
    bounds = []
    if captions:
        ass, n = screencut.subtitle_document(captions, width, height, font_size=size, bounds=bounds, min_dwell_ms=0)
        if not n:
            raise ValueError("字幕没有可显示的时段，请检查起止时间。")
    else:
        ass = studio.cues_to_ass(
            [],
            width=width,
            height=height,
            font=screencut._ASS_FONT,
            font_size=round(size * screencut._ASS_FONT_SIZE_RATIO),
            margin_v=0,
        )
    if not titles:
        return ass, len(captions)
    measure = screencut.subtitle_measure()
    mx, my = round(0.053 * width), round(0.072 * height)
    events = [ass]
    occupied = []
    for cue in titles:
        start, end = cue["start"], cue["end"]
        occupied = [r for r in occupied if r[0] > start]
        plan = _plan(cue, width, height, measure)
        bw, bh = plan[-2:]
        places = (
            ("top_left", "bottom_left", "top_right", "bottom_right")
            if cue["anchor"] == "auto"
            else (cue["anchor"],)
        )
        for pos in places:
            x = mx if pos.endswith("left") else width - mx - bw
            y = my if pos.startswith("top") else height - my - bh
            if x < 0 or y < 0 or y + bh > height or x + bw > width:
                continue
            if any(x < xx + b and xx < x + bw and y < yy + h and yy < y + bh for _, xx, yy, b, h in occupied):
                continue
            if any(
                a < end and start < b and x < cx + cw and cx < x + bw and y < cy + ch and cy < y + bh
                for a, b, cx, cy, cw, ch in bounds
            ):
                continue
            occupied.append((end, x, y, bw, bh))
            events.extend(_events(cue, plan, x, y))
            break
        else:
            raise ValueError("标题与其他文字重叠，请调整角落、删减文字或错开显示时间。")
    return "".join(events), len(cues)


def _pair_lines(text, size, limit, measure):
    if measure(size, text) <= limit:
        return (text,)
    return next((pair for pair in _lines(text) if all(measure(size, t) <= limit for t in pair)), None)


def _footer_plan(cues, w, h, bar, measure):
    """全片共用一套字级和列宽。竖版把标签放在正文上方。"""
    stacked = w <= h * 1.1
    edge = round(0.056 * w)
    label = any(c["label"] for c in cues)
    short = min(w, h)
    for fs in range(round(short * (0.047 if stacked else 0.041)), max(9, round(short * 0.028)) - 1, -1):
        small = max(7, round(fs * (0.68 if stacked else 0.83)))
        mark = max(2, round(fs * 0.1))
        col = max(measure(small, c["label"]) for c in cues) if label else 0
        if stacked:
            if col > w - 2 * edge - fs * 1.85:
                continue
            start = edge
        else:
            if col > w * 0.305:
                continue
            start = edge + round(col + 2.66 * fs if label else 0.67 * fs)
        limit = w - edge - start
        line = round(fs * 1.36)
        head = round(small * 1.57) if label and stacked else 0
        lines = [_pair_lines(c["text"], fs, limit, measure) for c in cues]
        if any(not p or len(p) * line + head > bar * 0.872 for p in lines):
            continue
        return fs, small, edge, start, mark, head, line, lines
    raise ValueError("下方说明区放不下这段文字，请缩短标签或把长句拆开。")


def footer_document(cues, width, height, bar):
    """说明区位于画面之外，保留细节镜头的完整底边。"""
    measure = screencut.subtitle_measure()
    fs, small, edge, start, mark, head, line, lines = _footer_plan(cues, width, height, bar, measure)
    events = [
        studio.cues_to_ass([], width=width, height=height, font=screencut._ASS_FONT, font_size=fs, margin_v=0)
    ]
    cy = height - bar * 0.5
    for cue, rows in zip(cues, lines):
        rect, text = _paint(cue, "Footer")
        top = cy - (head + line * len(rows)) * 0.5
        if head:
            if cue["label"]:
                y = top + 0.58 * small
                events.append(rect(edge, y - 0.5 * mark, round(fs * 1.22), mark, "485CF5", "00"))
                events.append(text(edge + 1.74 * fs, y, small, cue["label"], "F5E1C8"))
        else:
            events.append(rect(edge, cy - 0.62 * fs, mark, round(1.24 * fs), "485CF5", "00"))
            if cue["label"]:
                events.append(text(edge + fs * 0.64, cy, small, cue["label"], "F5E1C8"))
                events.append(
                    rect(start - fs, cy - 0.56 * fs, max(1, round(0.025 * fs)), round(1.12 * fs), "665143", "00")
                )
        for i, row in enumerate(rows):
            events.append(text(start, top + head + line * (i + 0.5), fs, row, "FFFFFF", 0))
    return "".join(events)
