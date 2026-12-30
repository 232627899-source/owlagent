# -*- coding: utf-8 -*-
"""扫描件 / 图纸 PDF：OCR 识别图里的文字 → 翻译 → 在原图上叠加译文（醒目色 + 浅底，绝不糊在一起）。

用户 2026-06-20 两条明确要求：
  ① 接 OCR，把图纸里的文字识别出来再翻（扫描件的「文字」是图片像素、没有可替换文字层，
     in-place 换字根本动不了——只能先识别、再把译文叠加上去）；
  ② 译文颜色要和原始文件有区分，否则糊在一起难以区分。

（2026-07-21 全量迁栈：PyMuPDF/AGPL 彻底出局，换宽松许可栈——
  pypdfium2 渲染页成位图（Chrome 同款 PDFium）→ PIL 在**像素层面**画译文标注
  （浅色半透明底 + 细边框 + 醒目色文字，自动缩字号/折行/就近让位）→ reportlab 把标好的图
  整页写回 PDF、pypdf 拼装（正常页原样拷贝，只有扫描页换成标注图）。）

铁律：
  · 原图绝不抹除 / 绝不替换（扫描件的「文字」本就是像素，动不了）——只叠加译文标注；
  · 译文必用与黑色正文有区分的醒目色 + 浅底，绝不让译文糊进图里看不清；
  · 编号 / 尺寸数字原样保留（翻译回调逐行对应、对不上退原文，绝不编造）；
  · ocr_fn 认不出（空）/ 抛错 → 那页只保留原图、不叠任何字，stats 如实计数（绝不假装翻好）；
  · 只处理「扫描页」（pdftranslate.page_scanned_like）；正常带文字层的页不归本模块（那是
    pdftranslate.translate_pdf_inplace 就地换字的活）——绝不在真有文字层的页上糊一层标注。

诚实边界（stats 如实反映）：
  · 机器 OCR 对密集工程图纸可能漏字 / 位置略偏 —— 原图完整保留，译文是「参考标注」，需对照原图核对；
  · 整份没有一页是扫描页 → is_scanned=False、不动（该走 in-place 翻译，不该来这里）；
  · 标注后的扫描页是位图页（其本就源于扫描图）——文字不可框选，打印/查看清晰度与原扫描件同级。

纯逻辑：OCR、翻译都靠注入回调 → 全离线可单测（live OCR 适配器在 tools 层，本模块不直连模型）。
"""

from __future__ import annotations

import io
import math

from .pdflayout import find_cjk_any, page_layout_info, pypdf_page_invisible_text_only
from .pdftranslate import _batched_translate, page_scanned_like


def _clamp01(c, default=(0.0, 0.0, 0.0)):
    """把颜色规整成 (r,g,b) 浮点 0..1；非法值退回 default（绝不让坏颜色把整页画崩）。"""
    try:
        r, g, b = (float(c[0]), float(c[1]), float(c[2]))
    except (TypeError, ValueError, IndexError):
        return default
    return (min(1.0, max(0.0, r)), min(1.0, max(0.0, g)), min(1.0, max(0.0, b)))


def _rgb255(c):
    """(r,g,b) 0..1 → (r,g,b) 0..255 整数（PIL 用）。"""
    return (int(round(c[0] * 255)), int(round(c[1] * 255)), int(round(c[2] * 255)))


def parse_ocr_grounding(resp, img_w_px, img_h_px):
    """把视觉模型的 grounding 回答解析成 [{"text", "bbox":(x1,y1,x2,y2) 像素}]（容错：代码围栏 / 多余说明 /
    归一坐标 / 框反序都兜住）。解析不出 → []（上层据此判这页没识别到、保留原图，**绝不编造框**）。

    约定：每个元素含 text + 四数框（键名认 bbox_2d / bbox / box / rect）。坐标默认按图片像素绝对值；
    若四数都 ≤ 1.5 视作归一 0..1、乘回像素尺寸。框反序自动规整、并夹进图内；退化成线/点的框丢弃。"""
    import json
    import re

    if not resp or not str(resp).strip():
        return []
    s = str(resp).strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", s, re.S)   # 去 ```json …``` 围栏
    if m:
        s = m.group(1).strip()
    a, b = s.find("["), s.rfind("]")
    if a < 0 or b <= a:
        return []
    payload = s[a:b + 1]
    try:
        arr = json.loads(payload)
    except Exception:  # noqa: BLE001 先按标准 JSON 解析
        # LLM 很常见把数组写成 [{..},] / 对象写成 {..,}（标准 JSON 不允许尾随逗号）——**仅在标准解析失败后**
        # 修一次：只删紧贴闭括号 ] } 的那个逗号，绝不碰正常 JSON、绝不改任何坐标/文字值。还修不出 → []（绝不瞎猜框）。
        try:
            arr = json.loads(re.sub(r",(\s*[\]}])", r"\1", payload))
        except Exception:  # noqa: BLE001
            return []
    if not isinstance(arr, list):
        return []
    iw = float(img_w_px) or 1.0
    ih = float(img_h_px) or 1.0
    out = []
    for it in arr:
        if not isinstance(it, dict):
            continue
        t = str(it.get("text") or it.get("label") or it.get("content") or "").strip()
        bb = it.get("bbox_2d") or it.get("bbox") or it.get("box") or it.get("rect")
        if not t or not isinstance(bb, (list, tuple)) or len(bb) < 4:
            continue
        try:
            x1, y1, x2, y2 = float(bb[0]), float(bb[1]), float(bb[2]), float(bb[3])
        except (TypeError, ValueError):
            continue
        if max(abs(x1), abs(y1), abs(x2), abs(y2)) <= 1.5:   # 归一 0..1 → 乘回像素
            x1, x2, y1, y2 = x1 * iw, x2 * iw, y1 * ih, y2 * ih
        lo_x, hi_x = sorted((x1, x2))
        lo_y, hi_y = sorted((y1, y2))
        lo_x, hi_x = max(0.0, min(lo_x, iw)), max(0.0, min(hi_x, iw))
        lo_y, hi_y = max(0.0, min(lo_y, ih)), max(0.0, min(hi_y, ih))
        if hi_x - lo_x < 1.0 or hi_y - lo_y < 1.0:   # 退化框丢弃（绝不在一个点上糊字）
            continue
        out.append({"text": t, "bbox": (lo_x, lo_y, hi_x, hi_y)})
    return out


def _rect_overlap_area(a, b):
    """两个 (x0,y0,x1,y1) 矩形的重叠面积（不相交 → 0）。"""
    ix = min(a[2], b[2]) - max(a[0], b[0])
    iy = min(a[3], b[3]) - max(a[1], b[1])
    if ix <= 0 or iy <= 0:
        return 0.0
    return ix * iy


def _iou_min(a, b):
    """重叠面积 ÷ 较小框面积（判「同一处被重复框选」用，0..1）。"""
    inter = _rect_overlap_area(a, b)
    if inter <= 0:
        return 0.0
    a_area = max(1e-6, (a[2] - a[0]) * (a[3] - a[1]))
    b_area = max(1e-6, (b[2] - b[0]) * (b[3] - b[1]))
    return inter / min(a_area, b_area)


def _dedup_items(items):
    """丢掉「文字完全相同 + 框重叠 >60%」的重复识别——视觉模型对同一处常重复框选，
    密集图纸不去重就一堆重影叠成糊。只丢**纯重复检测**（同文字同位置、不丢任何新信息）；
    文字不同 / 位置不同一律保留（绝不合并、绝不漏字）。"""
    out = []
    for t, bb in items:
        dup = False
        for t2, bb2 in out:
            if t.strip() == t2.strip() and _iou_min(bb, bb2) > 0.6:
                dup = True
                break
        if not dup:
            out.append((t, bb))
    return out


def _resolve_position(x0, y0, w, h, bounds, placed, gap=1.2):
    """给一条 w×h 的译文标注挑落点：从原文框左上角 (x0,y0) 起，若压住 placed 里任何已画标注，就
    **就近往下叠**让开；下方一列排满了再右移一列、纵向回到原 y 继续——尽量贴近原文又互不遮挡。
    实在整页都挪不开（极密）→ 返回压得最少的那个落点（绝不丢标注、只求尽量可读）。纯函数、可单测。

    bounds=(bx0,by0,bx1,by1) 页边界；placed=已画标注的 (x0,y0,x1,y1) 列表。返回 (x,y) 左上角。"""
    bx0, by0, bx1, by1 = bounds
    w = min(w, bx1 - bx0)
    h = min(h, by1 - by0)

    def clamp(x, y):
        return (min(max(x, bx0), bx1 - w), min(max(y, by0), by1 - h))

    cx, cy = clamp(x0, y0)
    best, best_ov = (cx, cy), None
    col_x = cx
    for _ in range(160):
        ov = 0.0
        push_to = None
        for r in placed:
            a = _rect_overlap_area((cx, cy, cx + w, cy + h), r)
            if a > 0.5:
                ov += a
                if push_to is None or r[3] > push_to:
                    push_to = r[3]            # 记下冲突块里最靠下的底边，好一次让到它下面
        if ov <= 0.5:
            return (cx, cy)                   # 找到完全不压别人的落点
        if best_ov is None or ov < best_ov:
            best_ov, best = ov, (cx, cy)      # 留个「压得最少」的兜底
        ny = (push_to + gap) if push_to is not None else (cy + h + gap)
        if ny + h <= by1:
            cx, cy = clamp(cx, ny)            # 往下让
        else:
            col_x = col_x + w + gap           # 下方排满 → 右移一列、回到原 y 继续
            if col_x + w > bx1:
                break                         # 整页都满了：用压得最少的兜底
            cx, cy = clamp(col_x, y0)
    return best


# ---------------------------------------------------------------------------
# PIL 标注层（像素空间）：字体缓存 + 折行 + 画一条译文标注
# ---------------------------------------------------------------------------

_FONT_CACHE: dict = {}


def _pil_font(font_path, size_px):
    key = (font_path, int(size_px))
    if key not in _FONT_CACHE:
        from PIL import ImageFont

        _FONT_CACHE[key] = ImageFont.truetype(font_path, int(size_px))
    return _FONT_CACHE[key]


def _wrap_text(font, text, max_w, max_lines=40):
    """把 text 按像素宽逐字折行（CJK 逐字、拉丁按词优先），绝不把字切掉。"""
    lines = []
    cur = ""
    for ch in str(text or ""):
        if ch == "\n":
            lines.append(cur)
            cur = ""
            continue
        trial = cur + ch
        try:
            too_wide = font.getlength(trial) > max_w and cur
        except Exception:  # noqa: BLE001
            too_wide = False
        if too_wide:
            lines.append(cur)
            cur = ch
            if len(lines) >= max_lines:
                break
        else:
            cur = trial
    if cur and len(lines) < max_lines:
        lines.append(cur)
    return lines or [""]


def _draw_label_px(draw_ov, rect_px, text, font_path, zoom, text_color, bg_color, bg_opacity, iw, ih, placed):
    """在页图（像素坐标）上叠加一条译文标注：浅色半透明底 + 细边框 + 醒目色文字，自动缩字号+折行防溢出。
    返回最终占用的 (x0,y0,x1,y1) 像素框。"""
    x0, y0, x1, y1 = rect_px
    pad = max(2.0, 1.4 * zoom)
    box_w = max(34.0 * zoom, (x1 - x0))     # 太窄的零星框给个可读最小宽（密集图纸里别太宽、免得彼此压）
    box_h0 = max(0.0, (y1 - y0))
    fs = max(7.0 * zoom, min(13.0 * zoom, box_h0 if box_h0 > zoom else 10.0 * zoom))
    avail = max(1.0, box_w - 2 * pad)
    # 缩字号：让最长一行宽度 <= 可用宽（绝不冲出标签）
    font = _pil_font(font_path, fs)
    while fs > 6.5 * zoom:
        lines = _wrap_text(font, text, avail)
        longest = max((font.getlength(ln) for ln in lines), default=0.0)
        if longest <= avail or len(lines) > 1:
            break
        fs -= 0.5 * zoom
        font = _pil_font(font_path, fs)
    lines = _wrap_text(font, text, avail)
    line_h = fs * 1.45
    label_h = fs * 1.25 + (len(lines) - 1) * line_h + 2 * pad
    # 落点：原文框左上角；让开已画标注、就近往下/右挪（密集图纸防叠成一团）。
    rx, ry = _resolve_position(x0, y0, box_w, label_h, (0.0, 0.0, float(iw), float(ih)), placed, gap=max(1.2, 1.2 * zoom / 2))
    rx = min(max(0.0, rx), max(0.0, iw - box_w))
    ry = min(max(0.0, ry), max(0.0, ih - label_h))
    # 浅底 + 细边框（半透明层，稍后统一 alpha 合成）
    bg = _rgb255(bg_color) + (int(round(bg_opacity * 255)),)
    border = (140, 140, 140, 235)
    draw_ov.rectangle([rx, ry, rx + box_w, ry + label_h], fill=bg, outline=border, width=1)
    fg = _rgb255(text_color) + (255,)
    ty = ry + pad
    for ln in lines:
        draw_ov.text((rx + pad, ty), ln, font=font, fill=fg)
        ty += line_h
    box = (rx, ry, rx + box_w, ry + label_h)
    placed.append(box)
    return box


def _image_page_pdf(jpeg_bytes, w_pt, h_pt):
    """把一张图整页写成一个单页 PDF（reportlab），页尺寸 pt。"""
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(max(1.0, float(w_pt)), max(1.0, float(h_pt))))
    c.drawImage(ImageReader(io.BytesIO(jpeg_bytes)), 0, 0, float(w_pt), float(h_pt))
    c.showPage()
    c.save()
    return buf.getvalue()


def overlay_translate_scanned_pdf(
    pdf_bytes,
    ocr_fn,
    translate_batch,
    font_path=None,
    text_color=(0.86, 0.08, 0.08),
    bg_color=(1.0, 0.97, 0.72),
    bg_opacity=0.80,
    dpi=200,
    only_scanned=True,
    status_cb=None,
    drawn_log=None,
):
    """把扫描件 PDF 里的文字 OCR 出来、翻译、在原图上用醒目色叠加，返回 (out_bytes, stats)。

    ocr_fn(png_bytes, page_w_pt, page_h_pt, img_w_px, img_h_px) -> [{"text":str, "bbox":(x1,y1,x2,y2)像素}]
        识别这一页图里所有文字及其在位图上的像素框。认不出返回 []（或抛错）→ 那页只留原图、不叠字。
    translate_batch(list[str]) -> list[str]：把一批原文译成目标语言（顺序/条数一致；某条空→保留原文）。
    text_color：译文颜色（默认醒目红，必与黑色原图有区分）；bg_color/bg_opacity：译文底色与透明度。
    only_scanned=True：只处理「扫描页」（page_scanned_like）；正常带文字层的页跳过（不糊标注）。
    drawn_log：可选——传一个 list 则逐条追加 (页码, 原文, 落版文字, 标注像素框)，供观测/测试
        核对每条标注的真内容与真落点（产物是图、文字不可框选，这本是唯一的文本级观测口）。

    stats = {pages, scanned_pages, overlaid_pages, ocr_regions, translated, kept_original,
             no_ocr_pages, is_scanned, used_color}。
    没有任何一页被叠加（无扫描页 / 全没识别出来）→ 原 PDF 字节原样返回（绝不假装动过）。
    """
    import pypdfium2 as pdfium
    from pdfminer.high_level import extract_pages
    from PIL import Image, ImageDraw
    from pypdf import PdfReader, PdfWriter

    if not pdf_bytes:
        raise ValueError("空的 PDF 内容")
    if not font_path:
        font_path = find_cjk_any(light_first=False)  # 叠加标注要笔画存在感：Regular 优先（Light 太细压不住扫描图）
    if not font_path:
        raise RuntimeError("系统没有可用中文字体，无法把译文写到图上（请放置 Noto Sans SC / 思源黑体等开源中文字体）")

    text_color = _clamp01(text_color, (0.86, 0.08, 0.08))
    bg_color = _clamp01(bg_color, (1.0, 0.97, 0.72))
    try:
        bg_opacity = min(1.0, max(0.0, float(bg_opacity)))
    except (TypeError, ValueError):
        bg_opacity = 0.80
    zoom = max(1.0, float(dpi) / 72.0) if dpi else 2.78

    raw = bytes(pdf_bytes)
    reader = PdfReader(io.BytesIO(raw))
    n_pages = len(reader.pages)
    miner_pages = list(extract_pages(io.BytesIO(raw)))
    pdf = pdfium.PdfDocument(raw)

    scanned_pages = overlaid_pages = ocr_regions = translated = kept = no_ocr = 0
    replaced: dict[int, bytes] = {}   # page_index -> 标注后的单页 PDF 字节
    try:
        for pno in range(n_pages):
            # 扫描页判定走单一事实来源（与就地翻译同一条铁律）。
            if pno < len(miner_pages):
                mp = miner_pages[pno]
                area = float(mp.width) * float(mp.height) or 1.0
                img_frac, txt_frac = page_layout_info(  # 文字全隐形的图片版页 → 字在图里，与扫描页同样识图
                    mp, area, invisible_text=pypdf_page_invisible_text_only(reader.pages[pno]))
                scanned_like = page_scanned_like(img_frac, txt_frac)
            else:
                scanned_like = False
            if only_scanned and not scanned_like:
                continue
            scanned_pages += 1
            if status_cb:
                status_cb("正在识别第 %d/%d 页图里的文字…" % (pno + 1, n_pages))
            page = reader.pages[pno]
            w_pt = float(page.mediabox.width)
            h_pt = float(page.mediabox.height)
            # /Rotate 页：pdfium 渲染出来就是转正后的显示方向，页尺寸按显示口径
            try:
                rot = int(page.get("/Rotate") or 0) % 360
            except Exception:  # noqa: BLE001
                rot = 0
            if rot in (90, 270):
                w_pt, h_pt = h_pt, w_pt
            # 渲染本页为位图喂 OCR（净室：PDFium 光栅化，不依赖外部命令）。
            try:
                pil_img = pdf[pno].render(scale=zoom).to_pil().convert("RGB")
                iw, ih = pil_img.size
                png_buf = io.BytesIO()
                pil_img.save(png_buf, "PNG")
                png = png_buf.getvalue()
            except Exception:  # noqa: BLE001 渲染异常：这页只能留原图（绝不崩整本）
                no_ocr += 1
                continue
            # 识别（注入回调）：抛错 / 返回空 → 这页只留原图、不叠字（绝不假装翻好）。
            try:
                regions = ocr_fn(png, w_pt, h_pt, iw, ih) or []
            except Exception:  # noqa: BLE001 OCR 失败：保留原图、如实计 no_ocr
                regions = []
            items = []
            for r in regions:
                try:
                    t = (r.get("text") or "").strip()
                    bb = r.get("bbox")
                    if not t or not bb or len(bb) != 4:
                        continue
                    items.append((t, tuple(float(x) for x in bb)))
                except Exception:  # noqa: BLE001 单条坏数据跳过（不拖累整页）
                    continue
            items = _dedup_items(items)   # 同处重复框选先去重（密集图纸不去重就一堆重影叠成糊）
            if not items:
                no_ocr += 1
                if status_cb:
                    status_cb("第 %d 页未识别到可翻译文字，保留原图" % (pno + 1))
                continue
            # 翻译（按原序、与 items 等长；某批失败整批退原文，绝不错位/编造）。
            texts = [t for t, _bb in items]
            trans = _batched_translate(texts, translate_batch, status_cb=status_cb)
            # 在页图上逐条画标注（像素空间：OCR 框直接就是像素框，免换算）。
            work = pil_img.convert("RGBA")
            overlay = Image.new("RGBA", work.size, (0, 0, 0, 0))
            draw_ov = ImageDraw.Draw(overlay)
            drew = 0
            placed = []   # 本页已画标注的占用框：让后续标注让开它们、绝不叠在一起看不清
            for (src, bb), zh in zip(items, trans):
                use = zh if (isinstance(zh, str) and zh.strip()) else src
                changed = use.strip() != src.strip()
                try:
                    box = _draw_label_px(draw_ov, bb, use, font_path, zoom, text_color, bg_color, bg_opacity, iw, ih, placed)
                except Exception:  # noqa: BLE001 个别标注画失败：跳过，绝不阻断整页
                    continue
                if drawn_log is not None:
                    drawn_log.append((pno, src, use, box))
                drew += 1
                ocr_regions += 1
                if changed:
                    translated += 1
                else:
                    kept += 1
            if drew:
                overlaid_pages += 1
                out_img = Image.alpha_composite(work, overlay).convert("RGB")
                jpg_buf = io.BytesIO()
                out_img.save(jpg_buf, "JPEG", quality=88)
                replaced[pno] = _image_page_pdf(jpg_buf.getvalue(), w_pt, h_pt)
                if status_cb:
                    status_cb("第 %d 页已叠加 %d 处译文" % (pno + 1, drew))
    finally:
        pdf.close()

    stats = {
        "pages": n_pages,
        "scanned_pages": scanned_pages,
        "overlaid_pages": overlaid_pages,
        "ocr_regions": ocr_regions,
        "translated": translated,
        "kept_original": kept,
        "no_ocr_pages": no_ocr,
        "is_scanned": scanned_pages > 0,
        "used_color": text_color,
    }
    # 一页都没叠到（没扫描页 / 全没识别出来）：原样返回，绝不假装动过。
    if overlaid_pages == 0:
        return pdf_bytes, stats

    # 拼装：正常页原样拷贝；标注过的扫描页换成标注图页（原图在上、译文在下——图里本就是原图）。
    writer = PdfWriter()
    rep_readers = []  # pypdf 官方约定：源 reader 必须活到 write 完成（图片对象按引用克隆）
    for pno in range(n_pages):
        if pno in replaced:
            rep_reader = PdfReader(io.BytesIO(replaced[pno]))
            rep_readers.append(rep_reader)
            writer.add_page(rep_reader.pages[0])
        else:
            writer.add_page(reader.pages[pno])
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue(), stats
