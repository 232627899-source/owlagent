# -*- coding: utf-8 -*-
"""把一份 PDF「**原地翻译、保留版式**」（用户 2026-06-20：把译文做成 PDF 发回、且保留原版式）。

（2026-07-21 全量迁栈：PyMuPDF/AGPL 彻底出局，换宽松许可栈——
  pdfminer.six 抽 span 位置/字号/颜色 → 内容流 BT…ET 手术抹掉文字层（图片/图表/矢量分毫不动）→
  reportlab 按原基线写回译文（Noto Sans SC TTF 嵌入·自动子集化防胀大）→ pypdf 合并输出。）

做法：抽出每个文字 span 的位置 / 字号 / 颜色 → 交注入的翻译回调译成目标语言 → 把原文文字层抹掉
（**保留图片 / 图表 / 矢量 / 整页版式分毫不动**）→ 在原基线位置写回译文（嵌入中文字体、按可用宽度
自动缩字号，绝不冲出右边距）。这样产出的就是「同一份 PDF、同样的版式、图片原封不动、只有文字变成
了译文」——和 fulldoc 重新生成一个新 Word 完全是两回事。

与 fulldoc 的分工（都叫"翻译"，但产物不同）：
  · fulldoc.transform_fulltext —— 把整本文字按段翻译，**重新生成一个新 docx**（不保留原 PDF 版式）；
  · pdftranslate.translate_pdf_inplace —— 在**原 PDF 上就地**替换文字，**图片/图表/排版原样保留**。

诚实边界（产出 stats 如实反映，绝不假装）：
  · 扫描件 / 纯图片 PDF（没有文字层）→ 没有 span 可替换：原样返回、stats.is_scanned=True，由上层如实告知；
  · 形同扫描件的页（整页几乎一张图、只剩零星薄文字层，如扫描图纸/截图式 PDF）→ 真正内容是图片像素、
    不是可换文字层：那几条杂散 span **不译**、整页原样不动（绝不糊乱码上去）；全是这种页→is_scanned=True；
    个别这种页混在正常文档里→只那几页原样保留、其余照常译，stats.scanned_pages 如实计数；
  · 译文与原文长度不同 → 自动缩字号尽量塞进原位，极端窄的格子里字号会偏小；
  · 竖排文字 → v1 按水平基线写回（最常见的横排业务文档没问题）。

纯逻辑：翻译靠注入的 translate_batch 回调（绝不在本模块直接连模型）→ 可全离线单测。
"""

from __future__ import annotations

import io

from .pdflayout import (
    extract_spans,
    find_cjk_ttf,
    page_layout_info,
    pypdf_page_invisible_text_only,
    strip_text_from_content,
)


def _batched_translate(texts, translate_batch, status_cb=None, batch_chars=1800, batch_items=40):
    """把一串原文按"累计字数 / 条数"分批交给 translate_batch，按原序拼回与入参等长的译文列表。

    铁律（绝不丢内容）：某批回调抛错 / 返回条数对不上 → 这一批整批**保留原文**（不留空洞、不错位）。
    translate_batch(list[str]) -> list[str]：条数、顺序必须与入参一致。

    并行（2026-08-14·办公提速）：各批之间无依赖 → 有界线程池并发跑（与知识库汇编 8 路并发同款模式；
    回调走 digest._summarize·无状态、限流自带退避重试，天然线程安全）。分批规则、原序拼回、
    失败批保留原文的行为与串行版逐字节一致——只是等待时间从「批数 × 单批耗时」塌缩到「≈最慢几批」。"""
    n = len(texts)
    out = [None] * n
    i = 0
    # 先把分批算好（与旧串行版同一套规则：条数/字数双上限、至少放一条防死循环）。
    groups = []  # [(start, group)]
    while i < n:
        j = i
        cc = 0
        while j < n and (j == i or (j - i) < batch_items and cc + len(texts[j]) <= batch_chars):
            cc += len(texts[j])
            j += 1
        groups.append((i, texts[i:j]))
        i = j
    total_batches = len(groups)

    if total_batches <= 1:
        # 单批：直接跑（不上线程池，省开销、行为与旧版一致）
        for start, group in groups:
            try:
                res = translate_batch(group)
            except Exception:  # noqa: BLE001 整批失败 → 保留原文
                res = None
            if not isinstance(res, list) or len(res) != len(group):
                res = list(group)
            for k, r in enumerate(res):
                out[start + k] = r if (isinstance(r, str) and r.strip()) else texts[start + k]
            if status_cb:
                status_cb("正在翻译 PDF 文字… 第 1/共 %d 批" % (total_batches or 1))
        return out

    import concurrent.futures as _cf
    import threading as _th

    _lock = _th.Lock()
    done_batches = [0]

    def _run(start, group):
        try:
            res = translate_batch(group)
        except Exception:  # noqa: BLE001 整批失败 → 保留原文
            res = None
        if not isinstance(res, list) or len(res) != len(group):
            res = list(group)  # 条数对不上 → 整批退回原文（绝不错位、绝不丢）
        return start, group, res

    with _cf.ThreadPoolExecutor(max_workers=min(4, total_batches)) as ex:
        futs = [ex.submit(_run, start, group) for start, group in groups]
        for fut in _cf.as_completed(futs):
            start, group, res = fut.result()
            for k, r in enumerate(res):
                out[start + k] = r if (isinstance(r, str) and r.strip()) else texts[start + k]
            with _lock:
                done_batches[0] += 1
                d = done_batches[0]
            if status_cb:
                status_cb("正在翻译 PDF 文字… 第 %d/共 %d 批" % (d, total_batches))
    return out


def _load_overlay_font(font_path: str):
    """注册 reportlab 中文字体（TTF/TTC），返回字体名。加载失败抛 RuntimeError（上层人话告知）。"""
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    for kwargs in ({}, {"subfontIndex": 0}):
        try:
            pdfmetrics.registerFont(TTFont("OwlCJK", font_path, **kwargs))
            return "OwlCJK"
        except Exception:  # noqa: BLE001
            continue
    raise RuntimeError(f"中文字体加载失败：{font_path}（需要 TrueType 中文字体）")


def _fit_font_size(font_name, text, base_size, avail_w, floor=6.0):
    """自动缩字号：让 text 在嵌入字体下的宽度 <= 可用宽度（底线 floor pt），绝不冲出右边距。"""
    from reportlab.pdfbase import pdfmetrics

    size = float(base_size) if base_size else 12.0
    if size < floor:
        size = floor
    try:
        while size > floor and pdfmetrics.stringWidth(text, font_name, size) > avail_w:
            size -= 0.5
    except Exception:  # noqa: BLE001 测宽异常：用原字号（最坏稍宽，但绝不报错中断整本）
        return float(base_size) if base_size else 12.0
    return size


def page_scanned_like(img_frac, txt_frac):
    """判定一页是否「形同扫描件」——单一事实来源（用户 2026-06-20 真机踩坑就出在这条判定上）。

    判据：整页几乎被一张图盖满（图占版面 ≥80%）、可换文字层却薄到可怜（文字覆盖 <5%）——说明真正
    内容是图片像素（扫描图纸 / 截图式 PDF），不是能就地替换的文字层。**两条都满足才算**，免得错杀
    「满版背景图 + 真正文」的设计稿。img_frac/txt_frac 由 pdflayout.page_layout_info 量出；
    供原地翻译（跳过这种页）与 OCR 叠加翻译（专挑这种页）共用同一判定，绝不让两处对「扫描页」的理解悄悄分叉。"""
    return img_frac >= 0.80 and txt_frac < 0.05


def _baseline_of(span, font_name):
    """pdfminer 的 span origin 是字符格底（含下伸部）；reportlab drawString 要基线。
    基线 ≈ 格底 - descent（descent 为负 → 往上加）。字体度量读不出就按 0.2×字号估。"""
    from reportlab.pdfbase import pdfmetrics

    try:
        face = pdfmetrics.getFont(font_name).face
        descent = float(getattr(face, "descent", -200)) / 1000.0
    except Exception:  # noqa: BLE001
        descent = -0.2
    return span["origin"][1] - span["size"] * descent


def _make_overlay(page_specs, font_name):
    """把整本译文画成一份覆盖 PDF（每页尺寸与原页一致）。page_specs=[(w,h,items)]，
    items=[(origin_x, origin_y, text, size, (r,g,b), avail_w)]。"""
    from reportlab.pdfgen import canvas as rl_canvas

    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf)
    for w, h, items in page_specs:
        c.setPageSize((max(1.0, float(w)), max(1.0, float(h))))
        for ox, oy, text, size, color, avail in items:
            fs = _fit_font_size(font_name, text, size, avail)
            c.setFillColorRGB(min(1.0, max(0.0, color[0])), min(1.0, max(0.0, color[1])), min(1.0, max(0.0, color[2])))
            c.setFont(font_name, fs)
            c.drawString(float(ox), float(oy), text)
        c.showPage()
    c.save()
    return buf.getvalue()


def translate_pdf_inplace(
    pdf_bytes,
    translate_batch,
    font_path=None,
    status_cb=None,
    right_margin=6.0,
):
    """把 pdf_bytes 原地翻译、保留版式，返回 (out_bytes, stats)。

    translate_batch(list[str]) -> list[str]：把一批原文译成目标语言（顺序/条数与入参一致；某条返回空→保留原文）。
    font_path：中文 TrueType 字体（缺省自动找随包 Noto Sans SC/系统字体；找不到→抛 RuntimeError 由上层友好告知）。
    stats = {pages, text_spans, translated, kept_original, is_scanned, scanned_pages}。

    绝不丢内容：译不出 / 失败的 span 一律写回**原文**（原文已被抹掉，故必须补回，绝不留空洞）。
    保留版式：内容流只抹 BT…ET 文字段 → 图片原样；只动文字层。
    """
    from pdfminer.high_level import extract_pages
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import DecodedStreamObject, NameObject

    if not pdf_bytes:
        raise ValueError("空的 PDF 内容")
    if not font_path:
        font_path = find_cjk_ttf()
    if not font_path:
        raise RuntimeError("没有可用的中文 TrueType 字体，无法把译文写回 PDF（请放置 Noto Sans SC / 思源黑体等开源中文字体）")
    font_name = _load_overlay_font(font_path)

    reader = PdfReader(io.BytesIO(bytes(pdf_bytes)))
    n_pages = len(reader.pages)

    # ① 收集每页文字 span（跳过纯空白）；同时判定本页是否「形同扫描件」（与 OCR 叠加翻译同一铁律）。
    per_page = []  # [(page_index, recs, scanned_like)]
    all_texts = []
    miner_pages = list(extract_pages(io.BytesIO(bytes(pdf_bytes))))
    for pno in range(n_pages):
        if pno >= len(miner_pages):
            per_page.append((pno, [], False))
            continue
        mp = miner_pages[pno]
        page_area = float(mp.width) * float(mp.height) or 1.0
        img_frac, txt_frac = page_layout_info(  # 文字全隐形的图片版页（本产品出的 PDF）→ 字在图里，照扫描件办
            mp, page_area, invisible_text=pypdf_page_invisible_text_only(reader.pages[pno]))
        if page_scanned_like(img_frac, txt_frac):
            per_page.append((pno, [], True))       # 扫描页：不收 span、整页原样不动
            continue
        recs = extract_spans(mp)
        per_page.append((pno, recs, False))
        all_texts.extend(r["text"] for r in recs)

    text_spans = len(all_texts)
    scanned_pages = sum(1 for _p, _r, _sc in per_page if _sc)

    # ② 没有一条可换的文字（纯扫描件 / 整份都是图片型页）：原样返回、如实标记（绝不假装翻译了）。
    if text_spans == 0:
        return pdf_bytes, {
            "pages": n_pages,
            "text_spans": 0,
            "translated": 0,
            "kept_original": 0,
            "is_scanned": True,
            "scanned_pages": n_pages,
        }

    # ③ 批量翻译（按原序），与 all_texts 等长。
    translations = _batched_translate(all_texts, translate_batch, status_cb=status_cb)

    # ④ 逐页：内容流抹掉本页文字层（图片/矢量分毫不动）→ 覆盖页按原基线写回译文（或原文兜底）。
    writer = PdfWriter()
    overlay_specs = []
    translated = 0
    kept_original = 0
    idx = 0
    for pno, recs, scanned_like in per_page:
        page = reader.pages[pno]
        w = float(page.mediabox.width)
        h = float(page.mediabox.height)
        items = []
        if not scanned_like and recs:
            # 4a 抹原文：只删 BT…ET 文字段（图片/图表分毫不动）。
            try:
                contents = page.get_contents()
                raw = contents.get_data() if contents is not None else b""
            except Exception:  # noqa: BLE001 内容流读不出：当无内容（本页不再画文字，防双影）
                raw = b""
            stripped = strip_text_from_content(raw)
            stream = DecodedStreamObject()
            stream.set_data(stripped)
            page[NameObject("/Contents")] = stream
            # 4b 写回：原基线、自动缩字号防溢出。译文空→写回原文（绝不留空洞）。
            page_trans = translations[idx: idx + len(recs)]
            idx += len(recs)
            for r, zh in zip(recs, page_trans):
                src_text = r["text"]
                use = zh if (isinstance(zh, str) and zh.strip()) else src_text
                changed = use.strip() != src_text.strip()
                x0 = r["origin"][0]
                avail = max(24.0, w - right_margin - x0)
                items.append((x0, _baseline_of(r, font_name), use, r["size"], r["color"], avail))
                if changed:
                    translated += 1
                else:
                    kept_original += 1
        writer.add_page(page)
        overlay_specs.append((w, h, items))

    # ⑤ 覆盖合并：译文覆盖页逐页贴到抹净文字的原页上（旋转页先把覆盖内容逆转回去，显示时再转正）。
    overlay_pdf = _make_overlay(overlay_specs, font_name)
    overlay_reader = PdfReader(io.BytesIO(overlay_pdf))
    for pno in range(len(writer.pages)):
        if not overlay_specs[pno][2]:
            continue
        rot = 0
        try:
            rot = int(writer.pages[pno].get("/Rotate") or 0) % 360
        except Exception:  # noqa: BLE001
            rot = 0
        ov = overlay_reader.pages[pno]
        if rot:
            writer.pages[pno].merge_rotated_page(ov, (360 - rot) % 360)
        else:
            writer.pages[pno].merge_page(ov)

    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue(), {
        "pages": n_pages,
        "text_spans": text_spans,
        "translated": translated,
        "kept_original": kept_original,
        "is_scanned": False,
        "scanned_pages": scanned_pages,
    }
