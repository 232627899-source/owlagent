# -*- coding: utf-8 -*-
"""文档拆分（2026-08-14·办公批量处理）：把一份大文档拆成多份成品——合并（docmerge）的逆操作。

真实痛点（用户「让办公能力不断提升」）：「把这份 100 页的资料按章节拆成几份」「把这个大 Excel
按地区拆成几个表」「把这份 PDF 每 20 页拆一份」——此前只能手工或用脚本，没有现成能力。
本模块做**确定性拆分**（不走模型、原样切分），三种形态：

  · Excel：按**某列的值**分组拆（如按「地区」列拆成几个表，每组一个 .xlsx，表头原样保留）。
  · PDF：按**页码**拆——每 N 页一份、或给定页码范围段（如 1-10,11-20），原版式原样保留。
  · Word/文本：按**一级标题**（# / Heading 1）拆，每章一份 .docx（正文原样保留）。

铁律（与全引擎同一套）：
  · 绝不丢内容——拆分是**原样切分**，每一段都落到某份成品里，绝不压缩、绝不改写；
  · 诚实——拆不出（没有可分组的列/没有章节标题/页码范围越界）如实报，绝不硬凑；
  · 空组/空段不落盘（绝不产空文件）。

许可栈与引擎一致：xlsx=openpyxl、pdf=pypdf、docx=python-docx / docgen.markdown_to_docx（**绝不碰 PyMuPDF/AGPL**）。
离线可测：拆分逻辑全是纯文件操作、不调模型，直接单测。
"""

from __future__ import annotations

import io


def split_excel_by_column(path, column, title_prefix="拆分", info=None):
    """按某列的值把一份 Excel / CSV 拆成多份（每个分组值一份 .xlsx，表头原样保留、列序不变）。

    返回 ([(分组名, xlsx_bytes)], skipped_rows)。分组名为该列去重后的值（出现顺序）。
    skipped_rows：该列为空的行数（如实报、不静默丢）。
    找不到该列 / 全空 → 返回 ([], 0) 由调用方如实拒。
    表头按 docmerge.read_table 定位（本系统出的表第 1 行是标题条、表头在第 2 行——2026-09-27 云端自检 F-01/F-02）；
    info（传一个 dict 进来）会填上：header_row / header / banner / col（认出的列，没认出＝None）/ counts（每组几行）/
    mismatch（拆出来逐格读回对不上的组）——回执据实说用。"""
    from . import docgen
    from .docmerge import md_cell, read_table, same_cells

    info = {} if info is None else info
    t = read_table(path)
    if t is None:
        return [], 0
    header = [str(c) for c in t["header"]]
    info.update(header_row=t["header_row"], header=header, banner=t["banner"], col=None, sheet=t["sheet"], others=t["others"])
    # 列定位：支持列名（如「地区」）或列号（A/B/C 或 1基数字）
    col_idx = _column_index(header, column)
    info["col"] = col_idx
    if col_idx is None or not t["rows"]:
        return [], 0
    groups = {}   # 分组值 -> rows
    order = []
    skipped = 0
    for r in t["rows"]:
        key = str(r[col_idx]).strip() if col_idx < len(r) else ""
        if not key:
            skipped += 1
            continue
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(r)
    out = []
    info["counts"], info["mismatch"] = [], []
    for key in order:
        rows = groups[key]
        md = ["| " + " | ".join(md_cell(h) for h in header) + " |", "| " + " | ".join("---" for _ in header) + " |"]
        for r in rows:
            md.append("| " + " | ".join(md_cell(c) for c in r) + " |")
        data = docgen.markdown_to_xlsx(f"{title_prefix}-{key}", "\n".join(md))
        back = read_table(data, header_row=2)  # 读回核对（自家出的表：第 1 行标题条、第 2 行表头）：表头与每一格都对得上，回执才敢说
        if back is None or not same_cells([back["header"]], [header]) or not same_cells(back["rows"], rows):
            info["mismatch"].append(key)
        info["counts"].append((key, len(rows)))
        out.append((key, data))
    return out, skipped


def _column_index(header, column):
    """列名/列号 → 列索引（0 基）。认：列名精确匹配、列名字含、A/B/C 列号、1 基数字。认不出 → None。"""
    column = (column or "").strip()
    if not column:
        return None
    for i, h in enumerate(header):  # 精确列名优先
        if h.strip() == column:
            return i
    for i, h in enumerate(header):  # 列名包含（如「所在地区」匹配「地区」）
        if column in h:
            return i
    if len(column) <= 2 and column.isalpha():  # A/B/C 列号
        idx = 0
        for ch in column.upper():
            idx = idx * 26 + (ord(ch) - ord("A") + 1)
        if 1 <= idx <= len(header):
            return idx - 1
    if column.isdigit():  # 1 基数字列号
        idx = int(column)
        if 1 <= idx <= len(header):
            return idx - 1
    return None


def split_pdf(path, per_pages=0, ranges=""):
    """把一份 PDF 按页拆成多份。两种方式（二选一）：
      · per_pages=N：每 N 页一份（如每 20 页拆一份）；
      · ranges="1-10,11-20"：按给定页码段拆（1 基、闭区间）。
    返回 ([(分段名, pdf_bytes)], total_pages)。页码越界/没可拆 → 返回空由调用方如实拒。"""
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(str(path))
    total = len(reader.pages)
    if total == 0:
        return [], 0
    spans = []  # [(start0, end0, 名)] 0 基半开区间
    if ranges and ranges.strip():
        for seg in ranges.replace("，", ",").split(","):
            seg = seg.strip()
            if not seg:
                continue
            if "-" in seg or "–" in seg or "~" in seg or "至" in seg:
                import re as _re
                m = _re.split(r"[-–~至]", seg)
                try:
                    a, b = int(m[0].strip()), int(m[1].strip())
                except (ValueError, IndexError):
                    continue
                a, b = max(1, min(a, b)), min(total, max(a, b))
                if a <= total:
                    spans.append((a - 1, b, f"第{a}-{b}页"))
            else:
                try:
                    a = int(seg)
                except ValueError:
                    continue
                if 1 <= a <= total:
                    spans.append((a - 1, a, f"第{a}页"))
    elif per_pages and per_pages > 0:
        s = 0
        while s < total:
            e = min(s + per_pages, total)
            spans.append((s, e, f"第{s + 1}-{e}页"))
            s = e
    else:
        return [], total
    out = []
    for s0, e0, name in spans:
        writer = PdfWriter()
        for pno in range(s0, e0):
            writer.add_page(reader.pages[pno])
        buf = io.BytesIO()
        writer.write(buf)
        out.append((name, buf.getvalue()))
    return out, total


def split_word_by_heading(path, title_prefix="拆分"):
    """把一份 Word/文本按**一级标题**（# / Heading 1）拆成多份 .docx（每章一份、正文原样保留）。
    返回 ([(章节名, docx_bytes)], preamble_kept)。全文没有一个一级标题 → 返回空由调用方如实拒。
    preamble_kept：一级标题之前的前言内容是否非空（会并进第一章开头，绝不丢）。"""
    from . import docextract, docgen

    suffix = str(path).lower().rsplit(".", 1)[-1]
    if suffix == "docx":
        text = docextract.docx_to_markdown(str(path))
    else:
        with open(path, "rb") as fh:
            raw = fh.read()
        text = None
        for enc in ("utf-8-sig", "utf-8", "gb18030"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            text = raw.decode("utf-8", "replace")
    if not text or not text.strip():
        return [], False
    # 按一级标题切（# 开头、非 ##）
    sections = []   # [(章节名, 正文)]
    preamble = []
    cur_name, cur_lines = None, []
    for ln in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if ln.startswith("# ") and not ln.startswith("##"):
            if cur_name is not None:
                sections.append((cur_name, "\n".join(cur_lines).strip()))
            elif cur_lines and any(x.strip() for x in cur_lines):
                preamble = cur_lines
            cur_name = ln[2:].strip() or "章节"
            cur_lines = []
        else:
            if cur_name is None:
                preamble.append(ln)
            else:
                cur_lines.append(ln)
    if cur_name is not None:
        sections.append((cur_name, "\n".join(cur_lines).strip()))
    if not sections:
        return [], bool(preamble and any(x.strip() for x in preamble))
    out = []
    pre = "\n".join(preamble).strip()
    for i, (name, body) in enumerate(sections):
        # 前言并进第一章开头（绝不丢一级标题之前的内容）
        content = (pre + "\n\n" + body).strip() if (i == 0 and pre) else body
        if not content:
            content = name  # 该章只有标题没有正文 → 至少落标题（绝不产空文件）
        md = "# " + name + "\n\n" + content
        out.append((name, docgen.markdown_to_docx(f"{title_prefix}-{name}", md)))
    return out, bool(pre)
