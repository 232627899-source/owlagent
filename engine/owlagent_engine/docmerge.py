# -*- coding: utf-8 -*-
"""多文档合并（2026-08-14·办公批量处理）：把多份 Excel / PDF / Word / 文本合并成一份成品。

真实痛点（用户「让办公能力不断提升」）：销售/文员高频要做「把这几份周报合成一份」「把几个区域的
Excel 汇总成一个表」「把几份 PDF 合成一册」——此前模型只能逐个读出来再重新生成，慢且容易出错。
本模块做**确定性合并**（不走模型、原样拼接），三种合并形态：

  · Excel：多个 .xlsx/.csv → 一个 .xlsx——表头一致的纵向合并（加「来源」列标哪份来的）；表头不一致的各占一个 sheet。
  · PDF：多个 .pdf → 一个 .pdf——按顺序逐页拼接（pypdf，原版式原样保留）。
  · Word/文本：多个 .docx/.txt/.md → 一个 .docx——按源文件分节（每份一个 # 标题），正文原样拼接。

铁律（与全引擎同一套）：
  · 逐份容错——某份读不了/损坏 → 记进失败清单、继续下一份，绝不让一份坏档连累整批；
  · 绝不丢内容——合并是**原样拼接**，绝不压缩、绝不摘要、绝不改写正文；
  · 诚实——失败的、不支持的类型都如实报给用户，绝不假装合进去了。

许可栈与引擎一致：xlsx=openpyxl、pdf=pypdf、docx=python-docx / docgen.markdown_to_docx（**绝不碰 PyMuPDF/AGPL**）。
离线可测：合并逻辑全是纯文件操作、不调模型，直接单测。
"""

from __future__ import annotations

import io

# 各形态支持的扩展名（小写带点）
EXCEL_EXTS = (".xlsx", ".xlsm", ".csv")
PDF_EXTS = (".pdf",)
WORD_EXTS = (".docx", ".txt", ".md")


def classify_merge_mode(exts):
    """按扩展名集合判合并形态：全 Excel 类→excel；全 PDF→pdf；全 Word/文本→word；混合→None（调用方如实拒）。"""
    s = set(exts)
    if s and all(e in EXCEL_EXTS for e in s):
        return "excel"
    if s and all(e in PDF_EXTS for e in s):
        return "pdf"
    if s and all(e in WORD_EXTS for e in s):
        return "word"
    return None


def merge_excels(items, title="合并表"):
    """多份 Excel/CSV → 一个 .xlsx 字节。items=[(来源名, 路径)]。

    合并规则：
      · 表头一致（含顺序）→ 纵向合并进同一张表，末尾加「来源」列标该行来自哪份（便于追溯、绝不混淆）；
      · 表头不一致 → 各占一个 sheet（sheet 名取来源名）。
    返回 (xlsx_bytes, merged_rows_note, fails)。fails=[(来源名, 原因)]，某份读不了不连累整批。"""
    import openpyxl
    from . import docgen

    tables = []   # [(来源名, header_tuple, rows)] 读成功的表
    fails = []
    banners = 0   # 表头之上有标题条的份数（回执说明：标题条没当数据）
    multi_sheet = []  # 有好几张工作表的：只合并了当前那张（回执写明）
    for name, path in items:
        try:
            t = read_table(path)
            if t is None:
                fails.append((name, "没能读出表格内容"))
                continue
            tables.append((name, t["header"], t["rows"]))
            banners += 1 if t["banner"] else 0
            if t["others"]:
                multi_sheet.append(f"{name}（合并的是「{t['sheet']}」，另有 {len(t['others'])} 张没并）")
        except Exception as e:  # noqa: BLE001 单份失败不连累整批
            fails.append((name, str(e)[:60]))
    if not tables:
        return None, "", fails

    # 按表头分组：同表头的纵向合并（加「来源」列），不同表头各占一个 sheet
    groups = {}   # header_tuple -> [(来源名, rows)]
    order = []    # 保持首次出现顺序
    for name, header, rows in tables:
        if header not in groups:
            groups[header] = []
            order.append(header)
        groups[header].append((name, rows))

    # 拼成 docgen 的 markdown 表格（复用排版 + 可计算数值格），每组一个 ## 分节
    md_parts = []
    total_rows = 0
    for header in order:
        members = groups[header]
        hdr = list(header)
        multi = len(members) > 1 or len(tables) > 1
        if multi and "来源" not in hdr:
            hdr = hdr + ["来源"]
        md_parts.append("## " + (members[0][0] if len(members) == 1 else "合并表"))
        md_parts.append("| " + " | ".join(str(h) for h in hdr) + " |")
        md_parts.append("| " + " | ".join("---" for _ in hdr) + " |")
        for name, rows in members:
            for r in rows:
                r = list(r)
                if multi and "来源" not in header:
                    r = r + [name]
                r = [md_cell(c) for c in r]  # 竖线转义（原样保住）、换行压成空格
                md_parts.append("| " + " | ".join(r) + " |")
                total_rows += 1
    md = "\n".join(md_parts)
    how = ("表头一致、纵向合并进同一张表（末列「来源」标出每行来自哪份）" if len(order) == 1 and len(tables) > 1
           else f"表头不一致的各占一个 sheet（共 {len(order)} 个）" if len(order) > 1 else "")
    note = f"共 {total_rows} 行" + (f"；{how}" if how else "") + (
        f"；{banners} 份表头之上有标题条，表头按它实际所在的行认、标题条没当数据" if banners else "") + (
        "；有几份不止一张工作表，只合并了当前那张：" + "、".join(multi_sheet[:5]) if multi_sheet else "")
    return docgen.markdown_to_xlsx(title, md), note, fails


_BANNER_MAX = 3  # 表头之上最多认几行标题条（标题 + 副标题 + 一行说明）


def _header_at(rows):
    """表头是第几条非空行（0 起）：开头「只有一格有字」的行（标题条 / 副标题）、紧接着一行两格以上有字 → 那行是表头；否则 0。"""
    def _filled(r):
        return sum(1 for c in r if str(c).strip())

    i = 0
    while i < min(_BANNER_MAX, len(rows) - 1) and _filled(rows[i]) <= 1:
        i += 1
    return i if i and _filled(rows[i]) >= 2 else 0


def read_table(src, header_row=None):
    """读一份 Excel（活动表）/ CSV 的表格（src＝路径，或 xlsx 字节）→ dict；读不出 / 一行字都没有 → None：
      header＝表头（tuple）· rows＝表头以下的数据行（去掉全空行）· rownums＝每条数据行在原表第几行
      header_row＝表头在原表第几行（1 起）· banner＝表头之上跳过的标题条（每行的字）。只读值（data_only），公式取缓存结果。
      sheet＝读的是哪张工作表（当前那张）· others＝这本表里另外几张（回执写明没动它们·F-08 同类）。
    header_row（入参）＝已知表头在第几行就照它（核对自家出的表用：第 1 行标题条、第 2 行表头；单列表认不出标题条也不误判）。

    ★表头定位（2026-09-27 云端自检 F-01/F-02）：本系统出的表第 1 行是合并标题条（可能还有一行副标题），真表头在它下面；
      原先一律把第 1 行当表头——按列名拆一律「没这一列」、按列号拆把表头行当成一组拆出一份废表、合并时同样的两张表被当成两种表头。
      口径与读回（read_file 的 R 行号）一致：开头只有一格有字的行（最多 3 行）且紧跟着两格以上有字的行 → 那行才是表头；
      否则照旧第 1 个非空行（首行就是表头的普通表、单列表一个字不变）。"""
    import openpyxl

    rows = []  # [(原表第几行, [格])]
    sheet, others = "", []  # 读的是哪张工作表、这本表里还有哪几张（CSV 没有）
    if not isinstance(src, (bytes, bytearray)) and str(src).lower().rsplit(".", 1)[-1] == "csv":
        with open(src, "rb") as f:
            raw = f.read()
        text = None
        for enc in ("utf-8-sig", "utf-8", "gb18030"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            return None
        import csv as _csv

        rows = list(enumerate(_csv.reader(io.StringIO(text)), 1))  # 引号里的换行照 CSV 规矩留在格里（不按行硬切）
    else:
        wb = openpyxl.load_workbook(io.BytesIO(src) if isinstance(src, (bytes, bytearray)) else str(src),
                                    data_only=True, read_only=True)
        try:
            sheet = wb.active.title
            others = [n for n in wb.sheetnames if n != sheet]
            rows = [(i, [("" if c is None else c) for c in row])
                    for i, row in enumerate(wb.active.iter_rows(values_only=True, min_row=1), 1)]
        finally:
            wb.close()
    rows = [(n, list(r)) for n, r in rows if any(str(c).strip() for c in r)]  # 去全空行（行号照原表记）
    if not rows:
        return None
    h = _header_at([r for _, r in rows])
    if header_row:
        h = next((k for k, (n, _r) in enumerate(rows) if n >= header_row), len(rows) - 1)
    return {"header": tuple(str(c) for c in rows[h][1]), "rows": [r for _, r in rows[h + 1:]],
            "rownums": [n for n, _ in rows[h + 1:]], "header_row": rows[h][0],
            "banner": [" ".join(str(c).strip() for c in r if str(c).strip()) for _, r in rows[:h]],
            "sheet": sheet, "others": others}


def md_cell(c):
    """一格写进 Markdown 表：字面竖线转义成 \\|（读表那头会还原，原样不丢）；换行（含回车）压成空格（表格一行写不下换行，
    回车留着会把一行拆成两行、后半截丢掉）。"""
    return str(c).replace("|", "\\|").replace("\r\n", "\n").replace("\r", "\n").replace("\n", " ")


def same_cells(got, want):
    """读回的一行行格子与要写的是否一致（逐格比字；空白差异、行尾空格不算——换行在表里本就压成空格）。"""
    if len(got) != len(want):
        return False
    for g, w in zip(got, want):
        gg, ww = [" ".join(str(c).split()) for c in g], [" ".join(str(c).split()) for c in w]
        n = max(len(gg), len(ww))
        if gg + [""] * (n - len(gg)) != ww + [""] * (n - len(ww)):
            return False
    return True


def merge_pdfs(items, title="合并文档"):
    """多份 PDF → 一个 .pdf 字节（按顺序逐页拼接、原版式原样保留）。
    items=[(来源名, 路径)]。返回 (pdf_bytes, total_pages, fails)。某份读不了不连累整批。"""
    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter()
    total = 0
    fails = []
    for name, path in items:
        try:
            reader = PdfReader(str(path))
            for page in reader.pages:
                writer.add_page(page)
                total += 1
        except Exception as e:  # noqa: BLE001 加密/损坏/异常 → 记失败、继续下一份
            fails.append((name, str(e)[:60]))
    if total == 0:
        return None, 0, fails
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue(), total, fails


def merge_words(items, title="合并文档"):
    """多份 Word/文本 → 一个 .docx 字节（按源文件分节：每份一个 # 标题，正文原样拼接）。
    items=[(来源名, 路径)]。返回 (docx_bytes, merged_count, fails)。某份读不了不连累整批。"""
    from . import docextract, docgen

    md_parts = []
    merged = 0
    fails = []
    for name, path in items:
        try:
            text = _extract_text(path)
            if not text or not text.strip():
                fails.append((name, "没能读出文字（可能是扫描件/空文档）"))
                continue
            md_parts.append("# " + name)          # 分节标题＝来源文件名
            md_parts.append(text.strip())
            md_parts.append("")                   # 节间空行
            merged += 1
        except Exception as e:  # noqa: BLE001 单份失败不连累整批
            fails.append((name, str(e)[:60]))
    if merged == 0:
        return None, 0, fails
    return docgen.markdown_to_docx(title, "\n".join(md_parts)), merged, fails


def _extract_text(path):
    """按扩展名抽出文档正文（Word 走 docextract 带层级 markdown；txt/md 直接读字节解码）。"""
    from . import docextract
    suffix = str(path).lower().rsplit(".", 1)[-1]
    if suffix == "docx":
        return docextract.docx_to_markdown(str(path))
    with open(path, "rb") as fh:
        raw = fh.read()
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")
