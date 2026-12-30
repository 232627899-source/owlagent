"""Rounded ASS vector plates shared by the editor and both canvases of the promo renderer."""
from functools import lru_cache


def plates(x, y, width, height, *, light=False, studio=False):
    """Geometry is in actual script pixels. ASS opacity is inverted (00 is opaque)."""
    x, y, w, h = map(round, (x, y, width, height))
    r = max(1, min(w // 4, h // 4, round(h * .13)))
    k = round(.45 * r)
    path = (f"m {r} 0 l {w-r} 0 b {w-k} 0 {w} {k} {w} {r} l {w} {h-r} "
            f"b {w} {h-k} {w-k} {h} {w-r} {h} l {r} {h} b {k} {h} 0 {h-k} 0 {h-r} "
            f"l 0 {r} b 0 {k} {k} 0 {r} 0")
    color = "FFFFFF" if light else "1A130D"
    alpha = "28" if light else "48" if studio else "20"
    head = rf"{{\an7\pos({x},{y})\p1\fsp0\bord0\shad0"
    rule = max(2, round(h * .064))
    edge = max(1, round(h * .15))
    return (head + rf"\1c&H{color}&\1a&H{alpha}&}}" + path,
            head + rf"\1c&H4130EB&\1a&H00&}}m 1 {edge} l {rule+1} {edge} {rule+1} {h-edge} 1 {h-edge}")


@lru_cache(maxsize=24)
def _face(size):
    from PIL import ImageFont
    from pathlib import Path
    path = str(Path(__file__).resolve().parents[1] / "fonts" / "NotoSansCJK-Regular.ttc")
    return ImageFont.truetype(path, size, index=2 if path.lower().endswith(".ttc") else 0)


def caption(ev, start, end, text, fs, style, width, center_y):
    if end <= start:
        return
    # Keep user text out of the ASS command blocks, including literal \N and braces.
    value = " ".join(text.split()).translate(str.maketrans({"\\": "＼", "{": "｛", "}": "｝"}))
    if not value:
        return
    fs = int(fs)
    limit = width * .86
    actual = _face(round(fs * .69)).getlength(value)
    if actual > limit:
        fs = max(1, int(fs * limit / actual))
    size = max(1, round(fs * .69))
    length = _face(size).getlength(value)
    w = min(width * .94, length + 1.85 * size)
    h = round(size * 1.93)
    for layer, drawing in enumerate(plates((width - w) / 2, center_y - h / 2, w, h), 10):
        ev(start, end, drawing, style, layer)
    ev(start, end, rf"{{\an5\pos({width//2},{center_y})\q2\fs{fs}\b0\fsp0\bord0\shad0\1c&HFFFFFF&}}{value}",
       style, 12)
