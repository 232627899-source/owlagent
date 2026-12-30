# -*- coding: utf-8 -*-
"""PDF 版式读写底座（净室·宽松许可栈，用户 2026-07-21「全量迁栈换掉 PyMuPDF」）。

只用宽松许可库（**绝不碰 PyMuPDF/AGPL**）：
  · pdfminer.six（MIT）——版面解析：逐字位置/字号/颜色/图片框（span 提取、扫描页判定）
  · pypdfium2（Apache-2.0/BSD，Google PDFium＝Chrome 同款渲染器）——页渲染成位图
  · reportlab（BSD）——往页上写中文（TTF 嵌入自动子集化）/ 整页图片页
  · pypdf（BSD-3）——页面拼装/覆盖合并

四大件各司其职，合起来覆盖原 fitz 干的全部活：
  ① 保留版式就地翻译＝pdfminer 抽 span → 内容流抹掉文字层（BT…ET 手术）→ reportlab 按原基线写回译文
  ② 扫描图纸 OCR 叠加＝pdfium 渲染 → OCR → PIL 画译文标注 → 整页图替换该扫描页

本模块是**纯函数底座**：不碰模型、不联网；翻译/OCR 都由调用方注入。
"""
from __future__ import annotations

import io
from typing import Any, Optional

# ---------------------------------------------------------------------------
# 一、内容流「文字层抹除」（保留版式翻译的第一步：把原文文字从页面上抹掉，
#    图片/矢量图形分毫不动——对应 fitz 的 apply_redactions(PDF_REDACT_IMAGE_NONE)）
# ---------------------------------------------------------------------------

_WS = b"\x00\x09\x0a\x0c\x0d\x20"


def _skip_ws_comments(data: bytes, i: int, n: int) -> int:
    while i < n:
        c = data[i]
        if c in _WS:
            i += 1
        elif c == 0x25:  # '%' 注释到行尾
            while i < n and data[i] not in b"\r\n":
                i += 1
        else:
            break
    return i


def _skip_literal_string(data: bytes, i: int, n: int) -> int:
    """i 指向 '('，返回越过整个字面串（含嵌套括号/反斜杠转义/八进制）后的位置。"""
    depth = 0
    while i < n:
        c = data[i]
        if c == 0x5C:  # backslash
            i += 2
            continue
        if c == 0x28:
            depth += 1
        elif c == 0x29:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return n


def _skip_hex_string(data: bytes, i: int, n: int) -> int:
    """i 指向 '<'（且不是 '<<'），返回越过 '>' 后的位置。"""
    j = data.find(b">", i + 1)
    return n if j < 0 else j + 1


def _skip_inline_image(data: bytes, i: int, n: int) -> int:
    """i 越过 'BI' 之后的起始位置：跳过字典、'ID'、单空白、图像字节（直到 ' EI'）。
    图像字节里可能含 'BT'/'ET'，不跳过会把内容流切烂。"""
    # 跳过键值对直到 'ID'
    while i < n:
        i = _skip_ws_comments(data, i, n)
        if data[i : i + 2] == b"ID" and (i + 2 >= n or data[i + 2] in _WS):
            i += 2
            break
        # 跳过一个 token（名/串/数/字典）
        if data[i : i + 1] == b"(":
            i = _skip_literal_string(data, i, n)
        elif data[i : i + 2] == b"<<":
            i += 2
        elif data[i : i + 2] == b">>":
            i += 2
        elif data[i : i + 1] == b"<":
            i = _skip_hex_string(data, i, n)
        else:
            if data[i : i + 1] == b"/":  # 名字对象：先越过 '/' 再扫名字字符
                i += 1
            while i < n and data[i] not in _WS + b"()<>[]{}/%":
                i += 1
    if i < n and data[i] in _WS:
        i += 1  # ID 后的单个空白
    # 找 ' EI'：EI 前后都应是空白/定界符；图像数据是二进制的，只能按这个签名扫
    while i < n - 1:
        j = data.find(b"EI", i)
        if j < 0:
            return n
        before_ok = j == 0 or data[j - 1] in _WS
        after_ok = j + 2 >= n or data[j + 2] in _WS + b"/(<%["
        if before_ok and after_ok:
            return j + 2
        i = j + 2
    return n


def strip_text_from_content(content: bytes) -> bytes:
    """从 PDF 页面内容流里抹掉全部文字绘制段（BT…ET 整段），其余（图形/图片/裁剪/标记内容）原样保留。

    对应 fitz apply_redactions(images=PDF_REDACT_IMAGE_NONE) 的「只抹文字层」语义。
    字符串/十六进制串/内联图像（BI…ID…EI）里的 'BT'/'ET' 字节绝不误判（完整 token 解析）。
    """
    data = bytes(content or b"")
    n = len(data)
    out = bytearray()
    i = 0
    in_text = False
    while i < n:
        i = _skip_ws_comments(data, i, n)
        if i >= n:
            break
        c = data[i : i + 1]
        if c == b"(":
            j = _skip_literal_string(data, i, n)
            if not in_text:
                out += data[i:j]
            i = j
            continue
        if data[i : i + 2] == b"<<":
            if not in_text:
                out += b"<<"
            i += 2
            continue
        if data[i : i + 2] == b">>":
            if not in_text:
                out += b">>"
            i += 2
            continue
        if c == b"<":
            j = _skip_hex_string(data, i, n)
            if not in_text:
                out += data[i:j]
            i = j
            continue
        if c in b"[]{}":
            if not in_text:
                out += c
            i += 1
            continue
        # 普通 token（名字/数字/运算符）
        j = i
        while j < n and data[j] not in _WS + b"()<>[]{}/%":
            j += 1
        tok = data[i:j]
        if not tok and data[j : j + 1] == b"/":  # 名字对象 /Name
            j += 1
            while j < n and data[j] not in _WS + b"()<>[]{}/%":
                j += 1
            tok = data[i:j]
        if tok == b"BT":
            in_text = True
            i = j
            continue
        if tok == b"ET":
            in_text = False
            i = j
            continue
        if tok == b"BI" and not in_text:
            # 内联图像：连同 BI 一起原样带过（BI 段里的字节不参与 token 解析）
            j2 = _skip_inline_image(data, j, n)
            out += data[i:j2]
            i = j2
            continue
        if not in_text:
            out += tok + b" "
        i = j
    return bytes(out)


# ---------------------------------------------------------------------------
# 二、版面解析（pdfminer）：span 提取 + 扫描页判定
# ---------------------------------------------------------------------------

def _rgb_of(color: Any) -> tuple[float, float, float]:
    """pdfminer 颜色值 → (r,g,b) 0..1（灰度/CMYK 折算；认不出给黑）。"""
    try:
        if color is None:
            return (0.0, 0.0, 0.0)
        if isinstance(color, (int, float)):
            g = float(color)
            return (g, g, g)
        vals = [float(c) for c in color]
        if len(vals) == 1:
            return (vals[0], vals[0], vals[0])
        if len(vals) == 3:
            return (vals[0], vals[1], vals[2])
        if len(vals) == 4:  # CMYK → 粗略 RGB
            c, m, y, k = vals
            return ((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k))
    except Exception:  # noqa: BLE001
        pass
    return (0.0, 0.0, 0.0)


def _iter_text_lines(obj):
    """递归产出 LTTextLine（LTPage→LTTextBox→LTTextLine，LTFigure 里也可能藏）。"""
    from pdfminer.layout import LTTextLine

    if isinstance(obj, LTTextLine):
        yield obj
        return
    try:
        it = iter(obj)
    except TypeError:
        return
    for ch in it:
        yield from _iter_text_lines(ch)


def extract_spans(page) -> list[dict[str, Any]]:
    """从一页（pdfminer LTPage）提出全部文字 span：
    {text, bbox, origin, size, color}——与旧 fitz 版同形，供就地翻译逐条替换。
    span＝同一行内 字体/字号/颜色相同的连续字符串。"""
    from pdfminer.layout import LTChar

    spans: list[dict[str, Any]] = []
    for line in _iter_text_lines(page):
        cur: Optional[dict[str, Any]] = None
        for ch in line:
            if not isinstance(ch, LTChar):
                # LTAnno（换行/空格记号）：视作断点
                if cur and cur["text"].strip():
                    spans.append(cur)
                cur = None
                continue
            gs = getattr(ch, "graphicstate", None)
            color = _rgb_of(getattr(gs, "ncolor", None))
            key = (round(float(ch.size), 2), color, getattr(ch, "fontname", ""))
            if cur is None or cur["_key"] != key:
                if cur and cur["text"].strip():
                    spans.append(cur)
                cur = {
                    "_key": key,
                    "text": "",
                    "x0": ch.x0, "y0": ch.y0, "x1": ch.x1, "y1": ch.y1,
                    "ox": ch.x0, "oy": ch.y0,
                    "size": float(ch.size),
                    "color": color,
                }
            cur["text"] += ch.get_text()
            cur["x0"] = min(cur["x0"], ch.x0)
            cur["y0"] = min(cur["y0"], ch.y0)
            cur["x1"] = max(cur["x1"], ch.x1)
            cur["y1"] = max(cur["y1"], ch.y1)
        if cur and cur["text"].strip():
            spans.append(cur)
    out = []
    for s in spans:
        out.append({
            "text": s["text"],
            "bbox": (s["x0"], s["y0"], s["x1"], s["y1"]),
            "origin": (s["ox"], s["oy"]),
            "size": s["size"],
            "color": s["color"],
        })
    return out


def _iter_images(obj):
    """递归产出位图对象（LTImage；LTFigure 里的也算）。"""
    from pdfminer.layout import LTImage

    try:
        it = iter(obj)
    except TypeError:
        return
    for ch in it:
        if isinstance(ch, LTImage):
            yield ch
        else:
            yield from _iter_images(ch)


def invisible_text_only(content: bytes) -> bool:
    """页面上的**每一段**写字操作是否都是隐形文字（渲染模式 3 Tr）——「整页一张图 + 隐形文字层」的图片版 PDF
    （本产品出的 PDF、加过文字层的扫描件都是这样）：字其实画在图里，文字层只供选中 / 复制 / 搜索 / 读回。
    对就地翻译来说这种页**形同扫描件**：抹掉隐形字抹不掉图里的字，译文会和原文叠成两层（2026-09-23）。
    页上一个写字操作都没有 → False（纯图片页交给原有的图片 / 文字比例判定）。与 strip_text_from_content 同一套 token 解析。"""
    data = bytes(content or b"")
    n = len(data)
    i = 0
    mode, stack, shows, last = 0, [], 0, None
    while i < n:
        i = _skip_ws_comments(data, i, n)
        if i >= n:
            break
        c = data[i : i + 1]
        if c == b"(":
            i = _skip_literal_string(data, i, n)
            last = None
            continue
        if data[i : i + 2] in (b"<<", b">>"):
            i += 2
            last = None
            continue
        if c == b"<":
            i = _skip_hex_string(data, i, n)
            last = None
            continue
        if c in b"[]{}":
            i += 1
            last = None
            continue
        j = i
        while j < n and data[j] not in _WS + b"()<>[]{}/%":
            j += 1
        tok = data[i:j]
        if not tok and data[j : j + 1] == b"/":
            j += 1
            while j < n and data[j] not in _WS + b"()<>[]{}/%":
                j += 1
            tok = data[i:j]
        if tok == b"BI":
            i = _skip_inline_image(data, j, n)
            last = None
            continue
        if tok == b"Tr" and last is not None:
            try:
                mode = int(last)
            except ValueError:
                pass
        elif tok == b"q":
            stack.append(mode)
        elif tok == b"Q":
            mode = stack.pop() if stack else 0
        elif tok in (b"Tj", b"TJ", b"'", b'"'):
            shows += 1
            if mode != 3:
                return False
        last = tok
        i = j if j > i else i + 1
    return shows > 0


def pypdf_page_invisible_text_only(page) -> bool:
    """pypdf 的一页是否「文字全隐形」（见 invisible_text_only）；内容流读不出一律 False（按原判定走）。"""
    try:
        contents = page.get_contents()
        return invisible_text_only(contents.get_data() if contents is not None else b"")
    except Exception:  # noqa: BLE001
        return False


def page_layout_info(page, page_area: float, invisible_text: bool = False) -> tuple[float, float]:
    """一页的 (图片覆盖比例, 文字覆盖比例)——扫描页判定的两个原料（pdfminer 版面树）。
    invisible_text=True（这页的字全是隐形文字层）→ 文字覆盖按 0 算：字在图里，与扫描件同样处理（2026-09-23）。"""
    img_area = 0.0
    for im in _iter_images(page):
        x0, y0, x1, y1 = im.bbox
        img_area += max(0.0, (x1 - x0)) * max(0.0, (y1 - y0))
    txt_area = 0.0
    for s in ([] if invisible_text else extract_spans(page)):
        x0, y0, x1, y1 = s["bbox"]
        txt_area += max(0.0, (x1 - x0)) * max(0.0, (y1 - y0))
    pa = page_area or 1.0
    return (min(1.0, img_area / pa), min(1.0, txt_area / pa))


# ---------------------------------------------------------------------------
# 三、字体（写中文的两条路共用一套查找：优先随包开源字体，系统字体兜底）
# ---------------------------------------------------------------------------

def find_cjk_ttf() -> Optional[str]:
    """找 reportlab 能嵌入的** TrueType** 中文字体（reportlab 吃不了 CFF/OTF）：
    优先随包的思源黑体 **Light**（用户 2026-07-30 明令默认字体；开源可商用·不依赖系统），Regular 次之，其后系统 TTF 兜底。"""
    import os

    here = os.path.dirname(os.path.abspath(__file__))
    dirs = [
        # 随包/本地多模态 fonts 夹（引擎相对位置：owlagent_engine/ → engine/ → 仓库根）
        os.path.join(here, "..", "..", "本地多模态", "engines", "fonts"),
        os.path.join(here, "..", "..", "app", "本地多模态", "engines", "fonts"),
        os.path.join(here, "..", "..", "apps", "frontend", "dist", "fonts"),   # 安装包布局
        os.path.join(here, "..", "..", "apps", "frontend", "public", "fonts"),  # 仓库源码布局
    ]
    cands = [os.path.join(d, fn) for d in dirs for fn in ("NotoSansSC-Light.ttf", "NotoSansSC-Regular.ttf")]
    cands += [
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\Deng.ttf",
        r"C:\Windows\Fonts\simsun.ttc",
    ]
    for p in cands:
        if p and os.path.isfile(p):
            return os.path.normpath(p)
    return None


def find_cjk_any(light_first: bool = True) -> Optional[str]:
    """找 PIL 能用的中文字体（PIL 通吃 TTF/OTF/TTC）：默认优先随包思源黑体 Light（用户 2026-07-30 明令默认）。
    light_first=False → 优先 Regular——扫描件译文叠加标注等需要笔画存在感、不追 Light 观感的场景用。"""
    import os

    here = os.path.dirname(os.path.abspath(__file__))
    dirs = [
        os.path.join(here, "..", "..", "本地多模态", "engines", "fonts"),
        os.path.join(here, "..", "..", "app", "本地多模态", "engines", "fonts"),
        os.path.join(here, "..", "..", "apps", "frontend", "dist", "fonts"),
        os.path.join(here, "..", "..", "apps", "frontend", "public", "fonts"),
    ]
    names = ("NotoSansSC-Light.ttf", "NotoSansSC-Regular.otf", "NotoSansSC-Regular.ttf") if light_first else (
        "NotoSansSC-Regular.otf", "NotoSansSC-Regular.ttf", "NotoSansSC-Light.ttf")
    cands = [os.path.join(d, fn) for d in dirs for fn in names]
    for p in cands:
        if os.path.isfile(p):
            return os.path.normpath(p)
    from .pdfgen import _find_font

    return _find_font(False)
