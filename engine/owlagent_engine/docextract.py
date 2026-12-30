# -*- coding: utf-8 -*-
"""结构化抽取器：把 docx / xlsx / pptx / pdf **抽成带层级的 markdown**（标题#、列表、表格|、分节），
供「重排重生成」往返用（用户 2026-08-12「大文件文档编辑·重新梳理逻辑重新排版」）。

与 tools._extract_office_text 的分工：
  · _extract_office_text —— 抽**纯文字**（喂模型理解/检索），刻意丢层级。
  · 本模块 —— 抽**带层级 markdown**（标题/列表/表格结构都在），LLM 重排后能用 docgen.markdown_to_* 忠实重生成。

许可栈与引擎一致：docx=python-docx、xlsx=openpyxl、pptx=python-pptx、pdf=pdfminer.six（**绝不碰 PyMuPDF/AGPL**）。
纯读、不联网、不碰模型 → 可全离线单测。抽取失败按格式抛/返回错误说明，绝不假装成功。
"""
from __future__ import annotations

import io
import os
import re


def _md_escape_cell(s: str) -> str:
    """表格单元格里的 | 和换行会破坏 markdown 表格结构——转义/压平（内容不丢，仅显示安全）。"""
    return (s or "").replace("\\", "\\\\").replace("|", "\\|").replace("\r", " ").replace("\n", " ").strip()


def _row_has_content(r) -> bool:
    """一行里有没有非空内容——**行过滤的唯一真源**（_rows_to_md_table 与需要知道「哪几行留下了」的调用方同用一把尺）。"""
    return any((str(c).strip() if c is not None else "") for c in r)


def _rows_to_md_table(rows: list, kept_out: list = None) -> list:
    """一组行（每行 list[str]）→ markdown 表格行列表。首行当表头；空表返回 []。

    kept_out：可选出参——把「原 rows 里第几个下标真进了表」按序追加进去（None＝不记，行为逐字不变）。
    公式回填要按 markdown 表格里的行号找回原表的行，全空行会被下面这句过滤掉，
    不把幸存下标带出来就只能在调用方再抄一份同样的过滤条件（那就是两处真源）。"""
    if kept_out is not None:
        kept_out.extend(i for i, r in enumerate(rows) if _row_has_content(r))
    rows = [[_md_escape_cell(str(c)) for c in r] for r in rows if _row_has_content(r)]
    if not rows:
        return []
    ncol = max(len(r) for r in rows)
    rows = [r + [""] * (ncol - len(r)) for r in rows]  # 补齐列数
    out = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join(["---"] * ncol) + " |"]
    for r in rows[1:]:
        out.append("| " + " | ".join(r) + " |")
    return out


# —— docx 取字的一处真源：文本框与内容控件里的字（python-docx 的 .text 一概读不到）——
#   python-docx 1.2.0 的 CT_P.text 只拼 `w:r | w:hyperlink` 两种**直接子元素**，CT_R.text 只取
#   `w:t / w:tab / w:br / w:cr / w:noBreakHyphen / w:ptab` 这几个**直接子元素**。于是下面这些字一个都读不到：
#     · 文本框（w:drawing//wps:txbx 或 w:pict//v:textbox 底下的 w:txbxContent）——传单、海报、带标注框的报告全靠它装字
#     · 行内内容控件（段落里的 w:sdt）——合同/表单模板里的「签署方」「客户名称」就存在这儿
#     · 修订插入（w:ins）、域结果（w:fldSimple）里的字
#   实测（2026-09-06）：一份「合同签署方：<控件>李某某</控件>（盖章有效）」抽出来是「合同签署方：（盖章有效）」，
#   人名凭空消失；含文本框的文档走一趟「重排」，框里的字整段没了。这是**丢字**，不是版式丢了，踩的是本项目最硬那条红线。
#   两条路（读附件 attachops._extract_office_text、重排往返 docx_to_markdown）共用下面这两个函数，
#   别再各写一份——各写一份的代价已经吃过：读附件那条自己写了个 iter(w:txbxContent)，把现代文本框的字抽了**两遍**。
_MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
_MC_ALT = "{%s}AlternateContent" % _MC_NS
_MC_CHOICE = "{%s}Choice" % _MC_NS
_MC_FALLBACK = "{%s}Fallback" % _MC_NS
# 关系引用：图片（a:blip 的 r:embed / v:imagedata 的 r:id）与超链接（w:hyperlink 的 r:id）都靠它指向 rels。
_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_R_EMBED = "{%s}embed" % _R_NS
_R_ID = "{%s}id" % _R_NS
_A_BLIP = "{http://schemas.openxmlformats.org/drawingml/2006/main}blip"
_V_IMAGEDATA = "{urn:schemas-microsoft-com:vml}imagedata"
_DOCX_TAGS = None


def _docx_tags() -> dict:
    """惰性取 qn 后的标签名（python-docx 是按需导入的重依赖，模块顶层不碰它）。"""
    global _DOCX_TAGS
    if _DOCX_TAGS is None:
        from docx.oxml.ns import qn
        _DOCX_TAGS = {
            "p": qn("w:p"),
            "txbx": qn("w:txbxContent"),
            "hyperlink": qn("w:hyperlink"),
            # 与 python-docx CT_R.text 同一把尺（str(e) 对这几类元素都有定义：制表符→\t、换行→\n）
            "run_text": {qn("w:t"), qn("w:tab"), qn("w:br"), qn("w:cr"), qn("w:noBreakHyphen"), qn("w:ptab")},
        }
    return _DOCX_TAGS


def docx_paragraph_text(p_el, links: dict = None) -> str:
    """一个 w:p 的可见文字：**按子树取**，所以行内内容控件 / 修订插入 / 域结果里的字一并算数。

    刻意**不含**这个段落里文本框的字——那些由 iter_docx_textbox_paragraphs 按块单独产出，
    两边各取各的，既不会丢也不会重复。
    用显式栈而不是递归：文档能嵌得很深，递归撞栈上限就等于丢字，而这里最不能出的事就是丢字。

    links：可选的「关系 Id → 外部网址」映射，**默认 None＝逐字不变**。
      给了才把 w:hyperlink 渲成 `[文字](网址)`——只有「重排往返」这条路需要把网址带回新文件；
      读附件 / 知识库入库那条路共用本函数，给它凭空加上 markdown 记号会污染检索、给模型多喂噪声，
      所以那边一律不传（本函数是两条路的唯一真源，用参数分档，绝不另写第二份）。
    """
    T = _docx_tags()
    txbx, run_text, w_hyper = T["txbx"], T["run_text"], T["hyperlink"]
    parts: list = []
    stack = [p_el]
    while stack:
        node = stack.pop()
        tag = node.tag
        if tag == txbx:
            continue  # 文本框另算
        if links is not None and tag == w_hyper:
            inner = docx_paragraph_text(node)   # 内层不再传 links：超链接不会自套超链接
            url = links.get(node.get(_R_ID) or "") or ""
            # 文字里带 ] 或网址里带 ) 就没法写成合法的 [文字](网址)——那种少见形态只落文字，
            # 宁可这一条丢掉网址，也绝不吐出半截记号让下游把语法当正文渲出来（字一个都不会少）。
            if url and inner and "]" not in inner and "[" not in inner and ")" not in url:
                parts.append("[%s](%s)" % (inner, url))
            else:
                parts.append(inner)
            continue
        if tag in run_text:
            parts.append(str(node))
            continue
        kids = list(node)
        for k in reversed(kids):
            stack.append(k)
    return "".join(parts)


def docx_paragraph_images(p_el) -> list:
    """一个 w:p 里按文档序引用到的**图片关系 Id**（a:blip 的 r:embed、v:imagedata 的 r:id）。

    与 docx_paragraph_text 同一把尺：跳过 w:txbxContent（框里的图归框里的段落），
    进 mc:AlternateContent 只走第一个 mc:Choice——现代图形在 Choice（drawing）与 Fallback（v:pict）里
    **各存一份同一张图**，两份都数就是虚高一倍。
    """
    T = _docx_tags()
    txbx = T["txbx"]
    out: list = []
    stack = [p_el]
    while stack:
        node = stack.pop()
        tag = node.tag
        if tag == txbx:
            continue
        if tag == _MC_ALT:
            pick = None
            for c in node.iterchildren(_MC_CHOICE):
                pick = c
                break
            if pick is None:
                for c in node.iterchildren(_MC_FALLBACK):
                    pick = c
                    break
            if pick is not None:
                stack.append(pick)
            continue
        if tag == _A_BLIP:
            rid = node.get(_R_EMBED)
            if rid:
                out.append(rid)
            continue
        if tag == _V_IMAGEDATA:
            rid = node.get(_R_ID)
            if rid:
                out.append(rid)
            continue
        for k in reversed(list(node)):
            stack.append(k)
    return out


def iter_docx_textbox_paragraphs(el):
    """按文档序产出 el 子树里**文本框内**的 w:p 元素，每个只产一次。

    去重不是可选项：现代文本框存成 mc:AlternateContent —— mc:Choice 里存一份（wps:txbx）、
    mc:Fallback 里把同样的字**再存一份**（v:textbox），真实 Word 存出来就是这个形状。
    直接 iter(w:txbxContent) 会把同一段字取两遍（实测读附件那条路一直在重复）。
    规则：进到 mc:AlternateContent 只走第一个 mc:Choice，没有 Choice 才走 Fallback。
    """
    T = _docx_tags()
    w_p, w_txbx = T["p"], T["txbx"]
    stack = [(el, False)]
    while stack:
        node, in_box = stack.pop()
        tag = node.tag
        if tag == _MC_ALT:
            pick = None
            for c in node.iterchildren(_MC_CHOICE):
                pick = c
                break
            if pick is None:
                for c in node.iterchildren(_MC_FALLBACK):
                    pick = c
                    break
            if pick is not None:
                stack.append((pick, in_box))
            continue
        if tag == w_txbx:
            in_box = True
        elif in_box and tag == w_p:
            yield node  # 先产出自己，再往深处找嵌套的框（框里还能套框）
        for k in reversed(list(node)):
            stack.append((k, in_box))


def docx_to_markdown(path: str, keep_assets: bool = False, assets: dict = None) -> str:
    """docx → 带层级 markdown：Heading1-6→#..######、列表→- / 1.、表格→| |，按原阅读顺序（段落与表格交错·不甩到末尾）。
    复用 _extract_office_text 的 _walk 交错遍历思路，额外读 paragraph.style 定层级、读编号属性判列表。

    keep_assets=True（只有「重排往返」这条路会传）：原件里的图片就地发成 `![](原图N)` 一行、
    超链接就地写成 `[文字](网址)`，重生成时四个生成器照 `![](别名)` 把真图嵌回去。
    别名与网址由 docassets.collect + docimages.register_source 事先备好，从 assets 里取：
      assets["img_by_rid"] = {关系 Id: 别名}，assets["links"] = {关系 Id: 网址}。
    默认 False ＝ 一个字符都不变（摘要 / 知识库入库 / 预览这些调用方逐字节零回归）。"""
    import docx
    from docx.oxml.table import CT_Tbl
    from docx.oxml.text.paragraph import CT_P
    from docx.oxml.ns import qn
    from docx.table import Table as _Table
    from docx.text.paragraph import Paragraph as _Para

    d = docx.Document(str(path))
    lines: list[str] = []
    _av = assets if (keep_assets and isinstance(assets, dict)) else {}
    _links = _av.get("links") or None          # None ＝ docx_paragraph_text 逐字不变
    _img_by_rid = _av.get("img_by_rid") or {}

    def _img_marks(el) -> list:
        """这个段落里的图片 → `![](原图N)` 行。没开 keep_assets 时永远是空表（零回归）。"""
        if not _img_by_rid:
            return []
        out = []
        for rid in docx_paragraph_images(el):
            alias = _img_by_rid.get(rid)
            if alias:
                out.append("![](%s)" % alias)
        return out

    def _heading_level(p) -> int:
        """段落是否标题：按 style 名 Heading N / 标题 N 取级（1-6）；正文返回 0。"""
        try:
            name = (p.style.name or "") if p.style else ""
        except Exception:  # noqa: BLE001
            name = ""
        nl = name.lower()
        if nl.startswith("heading") or name.startswith("标题") or nl.startswith("title"):
            if nl.startswith("title") or name == "标题":
                return 1
            for tok in name.replace("标题", "").replace("Heading", "").replace("heading", "").split():
                if tok.isdigit():
                    return min(max(int(tok), 1), 6)
            # Heading 无数字（如 "Title"）→ 视为 1 级
            return 1
        return 0

    def _is_list(p) -> str:
        """列表项判定：段落有编号属性(numPr) → 返回 marker（'-' 无序 / '1.' 有序·粗略）；否则 ''。"""
        try:
            ppr = p._p.pPr
            if ppr is not None and ppr.find(qn("w:numPr")) is not None:
                return "-"  # 有无序/有序难精确区分，统一用 - （重生成时层级/序号由 docgen 处理，内容不丢）
        except Exception:  # noqa: BLE001
            pass
        return ""

    _W_SDT = qn("w:sdt")        # 块级内容控件（表单域/模板域）：里头是整段整表，不走进去就整块丢
    _W_SDTC = qn("w:sdtContent")

    def _emit_para(p_el):
        p = _Para(p_el, d)
        txt = docx_paragraph_text(p_el, _links).strip()  # 不用 p.text：它读不到行内控件/修订插入里的字
        marks = _img_marks(p_el)
        if not txt and not marks:
            return
        lv = _heading_level(p)
        if txt:
            if lv:
                lines.append("#" * lv + " " + txt)
            elif _is_list(p):
                lines.append("- " + txt)
            else:
                lines.append(txt)
        # 图片单独成行、排在本段文字之后：`![](…)` 必须**独占一行**四个生成器才认得出是图（行内写法只在表格里用）。
        # 图原本在段中间时位置会往后挪半段——重排本来就要把内容重新编排，位置可动、图不能丢。
        lines.extend(marks)

    def _emit_table(tbl_el):
        tb = _Table(tbl_el, d)
        rows = []
        for row in tb.rows:
            cells, prev = [], None
            for c in row.cells:
                if c._tc is prev:  # 合并占位格：跳过不重复（与 _extract_office_text 同口径）
                    continue
                prev = c._tc
                segs = []
                for cp in c.paragraphs:
                    s = docx_paragraph_text(cp._p, _links)
                    mk = _img_marks(cp._p)   # 格里的图走行内写法（生成侧 _runs 认得，表格结构不被打散）
                    if mk:
                        s = (s + " " + " ".join(mk)).strip() if s.strip() else " ".join(mk)
                    segs.append(s)
                cells.append("\n".join(segs))
            rows.append(cells)
        md = _rows_to_md_table(rows)
        if md:
            lines.append("")
            lines.extend(md)
            lines.append("")

    def _emit_boxes(el):
        """段落/表格里锚定的文本框：框里的字 p.text 一个都读不到，不专门取就是重排回来整框消失。"""
        for p_el in iter_docx_textbox_paragraphs(el):
            _emit_para(p_el)

    def _walk(parent):
        for child in parent.iterchildren():
            if isinstance(child, CT_P):
                _emit_para(child)
                _emit_boxes(child)
            elif isinstance(child, CT_Tbl):
                _emit_table(child)
                _emit_boxes(child)
            elif child.tag == _W_SDT:
                # 内容控件：递归它的 sdtContent，**保持原位置顺序**（与 _extract_office_text 同口径）
                for sc in child.iterchildren(_W_SDTC):
                    _walk(sc)

    _walk(d.element.body)
    return "\n".join(lines).strip()


def xlsx_to_markdown(path: str, keep_assets: bool = False, assets: dict = None) -> str:
    """xlsx → 每个 sheet 一节：`## sheet名` + markdown 表格（只读值·data_only 取公式计算值·不改原表）。

    keep_assets=True（重排往返专用）：
      · 嵌在格上的图片就地写成 `![](原图N)`（别名由 assets["xlsx_images"] 给：{sheet名: {(行0基,列0基): 别名}}）；
      · **公式格照旧只落算好的值**（一个字符都不变），公式原文另按「第几张 markdown 表 / 第几行 / 第几列」
        写进 assets["formula_pos"]（配套 assets["formula_src_rows"]＝每张表每行的原表行号，
        回填要靠它把公式里的引用逐个搬对——原表里的空行会被过滤掉，不能假定表头在第 1 行；
        再配套 assets["formula_dropped_rows"] / ["formula_dropped_cells"]＝被丢掉的行里
        哪几行、哪几格原本是公式格、assets["formula_dropped"]＝那些没能进 formula_pos 的公式原文，
        见下方出参说明），
        由重排链在「重排后表格形状与原件完全一致」时才回填成真公式——
        表格结构一变还硬回填，`=SUM(B2:B9)` 就会指到毫不相干的格，那是拿「正确的值」换「错的公式」。"""
    import openpyxl

    wb = openpyxl.load_workbook(str(path), data_only=True, read_only=True)
    _av = assets if (keep_assets and isinstance(assets, dict)) else {}
    _pics = _av.get("xlsx_images") or {}
    _formulas = _av.get("formulas") or {}          # {sheet名: {(行1基, 列1基): "=SUM(...)"}}
    # 「这一格是不是公式格」的真源（含数组公式这类读回来不是 "=…" 字符串的）——判据⑥的禁区按它划。
    # 采集器没给就退回按公式原文表的坐标算（与改前逐字等价）。**别按公式长什么样判**：
    # 那是在枚举形态，换一种写法（数组公式、共享公式…）就能绕过去；按 data_type=='f' 问，
    # 问的才是「这一格在表格软件里可能有值、只是我们读不到」这件事本身。
    _fcells = _av.get("formula_cells") if isinstance(_av.get("formula_cells"), dict) else None
    _pos = _av.get("formula_pos") if isinstance(_av.get("formula_pos"), dict) else None
    # 出参之二：第 i 张 markdown 表的第 k 行**来自原表第几行**（1 基）。与 formula_pos 同生同灭。
    _src_rows = _av.get("formula_src_rows") if isinstance(_av.get("formula_src_rows"), dict) else None
    # 出参之三/之四/之五：**被丢掉的行里，哪几行（哪几格）原本是公式格**，以及那些公式的原文。
    #   · formula_dropped_rows  ＝ {第 i 张 markdown 表: [原表行号 1 基…]}
    #   · formula_dropped_cells ＝ {第 i 张 markdown 表: {原表行号 1 基: [列号 0 基…]}}——同一件事，
    #     但精确到格。回填侧拿它当「禁区」的一半：引用只要圈到这样一格就判搬不了
    #     （filewrite._covers_blocked_formula_cell）。按格给而不是按行给，是为了别误伤那些
    #     只引用同一行**别的列**、根本碰不到这一格的公式（铁律 0）。
    #     **拿不到公式格坐标时没有「更严的那一档」可退**：那时本函数只能按「=…」原文表算，
    #     没有原文的形态（数组公式）就不在里面——这是已知缺口，别写成「退回更严一档同样拦得住」。
    #     为什么非出这一份不可：本函数按 data_only 读**缓存的计算结果值**，公式格没存过结果就读回 None；
    #     一行里若只有公式格，整行读回来全是 None，_row_has_content 判它为空、整行被并掉——
    #     可它在表格软件里其实是有值的，被并掉之后区间就少算了那一格（不管端点钳没钳）。
    #     注意这份只管「整行被并掉」这一类；**行还留着、只有那一格读回是空**的公式格同样危险，
    #     那一类回填侧自己按「原件那一格抽出来是不是空的」去判（见 filewrite 的 blank_at）。
    #   · formula_dropped ＝ 那些**根本没进 formula_pos** 的公式原文（含整张表都没落进 markdown 的）。
    #     回执要按「原件真实公式条数」对账，这几条不带出来就成了「搬没搬成都没说」的黑洞。
    #   · formula_live_cells ＝ {第 i 张 markdown 表: [(markdown 第 k 行, 列号 0 基)…]}——
    #     **行还留着**的公式格坐标。回填侧拿它当禁区里**动态**的那一半（见 filewrite 的 blank_at）：
    #     那一格自己那条公式若没能回填进产出，产出里它就是空的，覆盖它的公式一律搬不了。
    #     以前动态那一半是从 formula_pos（「=…」原文表）推的，**数组公式没有原文**、进不去，
    #     于是「数组公式格 + 同行有别的东西撑着」这一档两半都够不着——静态那半只收被并掉的行、
    #     动态那半又看不见它。两半改用同一把尺（data_type=='f'）之后这条缝才真的没了。
    _drop_rows = _av.get("formula_dropped_rows") if isinstance(_av.get("formula_dropped_rows"), dict) else None
    _drop_cells = _av.get("formula_dropped_cells") if isinstance(_av.get("formula_dropped_cells"), dict) else None
    _live_cells = _av.get("formula_live_cells") if isinstance(_av.get("formula_live_cells"), dict) else None
    _dropped = _av.get("formula_dropped") if isinstance(_av.get("formula_dropped"), list) else None
    _tbl_i = 0
    out: list[str] = []
    try:
        for ws in wb.worksheets:
            out.append(f"## {ws.title}")
            rows = []
            for row in ws.iter_rows(values_only=True):
                rows.append(["" if v is None else v for v in row])
            pics = _pics.get(ws.title) or {}
            for (r0, c0), alias in sorted(pics.items()):
                # 锚点落在数据区之外（图挂在空白处）→ 贴到数据末尾新起一行：位置近似，但图一张都不丢。
                r0 = min(int(r0), len(rows))
                while len(rows) <= r0:
                    rows.append([])
                row = rows[r0]
                while len(row) <= int(c0):
                    row.append("")
                cur = str(row[int(c0)]).strip()
                row[int(c0)] = (cur + " " if cur else "") + "![](%s)" % alias
            # 去掉尾部全空行
            while rows and not _row_has_content(rows[-1]):
                rows.pop()
            kept: list = [] if _pos is not None else None
            md = _rows_to_md_table(rows, kept)
            by_row: dict = {}
            if _pos is not None:
                for (fr, fc), text in (_formulas.get(ws.title) or {}).items():
                    by_row.setdefault(int(fr) - 1, []).append((int(fc) - 1, text))
            if md:
                if _pos is not None:
                    # kept[k] ＝ markdown 表第 k 行对应原表的第几行（0 基）；k=0 是表头行 → 记 -1。
                    # 先按行建索引再单遍扫：大表 × 满篇公式也不会退化成两重全扫。
                    for k, src_i in enumerate(kept):
                        for c0, text in by_row.get(src_i, ()):
                            _pos[(_tbl_i, -1 if k == 0 else k - 1, c0)] = text
                    if _src_rows is not None:
                        # 同一把 kept 再出一份「markdown 第 k 行 ← 原表第几行」给回填用：
                        # 原表里**整行全空的行会被 _row_has_content 过滤掉**，所以「表头在原表第 1 行」
                        # 这个前提根本不成立。「表头 / 数据 / 空行 / 合计」这种再常见不过的排布里，
                        # 合计行与它引用的数据行平移量并不相同——只给一个整体 delta 就会把
                        # `=SUM(B3:B4)` 搬成指向表头、甚至指到公式自己那一格（循环引用）。
                        _src_rows[_tbl_i] = [i + 1 for i in kept]
                    # 这张表里被丢掉的行当中，哪几行原本放着公式格（1 基原表行号）——见上方出参说明。
                    # 判据用的是「这一行原本有没有公式格」，不是「公式长什么样」：
                    # 有公式格就意味着这一行在表格软件里可能有值，而我们**读不到**那个值。
                    _live = set(kept)
                    _gone = sorted(i + 1 for i in by_row if i not in _live)
                    if _drop_rows is not None or _drop_cells is not None:
                        # 禁区按**公式格坐标**划（数组公式没有 "=…" 原文，上面那份 by_row 收不到它，
                        # 可它照样让整行读回来是空——漏掉就等于给这一类留了一条绕过去的缝）。
                        _hit: dict = {}
                        for (_r, _c) in ((_fcells or {}).get(ws.title) or ()):
                            _hit.setdefault(int(_r), set()).add(int(_c) - 1)
                        if not _hit:      # 采集器没给公式格坐标 → 退回按公式原文表算（与改前逐字等价）
                            _hit = {i: {c for c, _t in by_row[i - 1]} for i in _gone}
                        _hit = {r: cs for r, cs in _hit.items() if r - 1 not in _live}
                        if _hit:
                            if _drop_rows is not None:
                                _drop_rows[_tbl_i] = sorted(_hit)
                            if _drop_cells is not None:
                                _drop_cells[_tbl_i] = {r: sorted(cs) for r, cs in sorted(_hit.items())}
                    if _live_cells is not None and _fcells:
                        # 行还留着的公式格：按 kept 换算成 markdown 行号交给回填侧。
                        # 与上面那半同一把尺（data_type=='f'），所以数组公式、共享公式一并在内。
                        _kidx = {_si: _k for _k, _si in enumerate(kept)}   # 原表 0 基行号 → markdown 第 k 行
                        _lv = set()
                        for (_r, _c) in (_fcells.get(ws.title) or ()):
                            _k = _kidx.get(int(_r) - 1)
                            if _k is not None:
                                _lv.add((_k, int(_c) - 1))
                        if _lv:
                            _live_cells[_tbl_i] = sorted(_lv)
                    if _dropped is not None:
                        for _i in _gone:
                            _dropped.extend(t for _c, t in by_row[_i - 1])
                    _tbl_i += 1
                out.extend(md)
            elif _pos is not None and _dropped is not None:
                # 整张表一行都没落进 markdown（读回来全是空）：它上面的公式一条都没进 formula_pos，
                # 不在这里记一笔，回执按原件公式条数对账时就会剩下一段说不出去向的黑洞。
                for _i in sorted(by_row):
                    _dropped.extend(t for _c, t in by_row[_i])
            out.append("")
    finally:
        wb.close()
    return "\n".join(out).strip()


def iter_pptx_shapes(shapes):
    """按文档序产出 shape，组合形状就地展开——**pptx 侧遍历的唯一真源**。
    抽文字（pptx_to_markdown）与采集图片（docassets）必须走同一条遍历，否则第 k 张图对不上第 k 个别名。"""
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for sh in shapes:
        try:
            is_group = sh.shape_type == MSO_SHAPE_TYPE.GROUP
        except Exception:  # noqa: BLE001 认不出形状类型就当普通 shape，绝不因此漏掉它
            is_group = False
        if is_group:
            for sub in iter_pptx_shapes(sh.shapes):
                yield sub
            continue
        yield sh


def _pptx_shape_kind(sh) -> str:
    """一个 shape 归哪类：'chart' / 'picture' / ''（其余）。
    inventory_assets 的盘点与 docassets 的采集共用这一把尺（同一逻辑只留一处真源，两边绝不各判各的）。"""
    try:
        if getattr(sh, "has_chart", False):
            return "chart"
        from pptx.enum.shapes import MSO_SHAPE_TYPE
        if sh.shape_type == MSO_SHAPE_TYPE.PICTURE:
            return "picture"
    except Exception:  # noqa: BLE001 单个 shape 认不出不连累整份
        return ""
    return ""


def pptx_to_markdown(path: str, keep_assets: bool = False, assets: dict = None) -> str:
    """pptx → 每页一节：`## 第N页` + 该页文字（首个非空文本框当页标题→###；其余按段落/要点；表格→| |）。
    复用 _extract_office_text 的组合形状递归思路，保证组合内文字不丢。

    keep_assets=True（重排往返专用）：每张图片按遍历序落成独立一行 `![](原图N)`，
    别名从 assets["pptx_images"] 按序取——pptxlayout 会把这种独立图片行换成占位、pptxgen 再照 pool 渲成真图。"""
    from pptx import Presentation

    prs = Presentation(str(path))
    out: list[str] = []
    _av = assets if (keep_assets and isinstance(assets, dict)) else {}
    _pic_aliases = _av.get("pptx_images") or []   # 第 k 张图（同一条遍历序）的别名
    _pic_seq = [0]

    def _shape_blocks(shapes, bucket):
        for sh in iter_pptx_shapes(shapes):
            if _pic_aliases and _pptx_shape_kind(sh) == "picture":
                i = _pic_seq[0]
                _pic_seq[0] += 1
                if i < len(_pic_aliases) and _pic_aliases[i]:
                    bucket.append(("image", _pic_aliases[i]))
                # 不 continue：图片占位符也可能带文字框，那些字照旧要抽出来（绝不丢字）
            if getattr(sh, "has_table", False):
                rows = []
                for row in sh.table.rows:
                    cells = [c.text for c in row.cells if not getattr(c, "is_spanned", False)]
                    rows.append(cells)
                bucket.append(("table", rows))
                continue
            if getattr(sh, "has_text_frame", False):
                for para in sh.text_frame.paragraphs:
                    s = "".join(r.text or "" for r in para.runs).strip()
                    if not s and para.text:
                        s = para.text.strip()
                    if s:
                        bucket.append(("text", s))

    for i, slide in enumerate(prs.slides, 1):
        out.append(f"## 第{i}页")
        bucket: list = []
        _shape_blocks(slide.shapes, bucket)
        first_text_done = False
        for kind, val in bucket:
            if kind == "table":
                md = _rows_to_md_table(val)
                if md:
                    out.append("")
                    out.extend(md)
                    out.append("")
            elif kind == "image":
                # 独立成行：pptxlayout 只认「整行就是一张图」这种写法（与既有表格/图表占位同一套路）
                out.append("")
                out.append("![](%s)" % val)
                out.append("")
            else:
                if not first_text_done:
                    out.append(f"### {val}")  # 页内首条文字当小标题
                    first_text_done = True
                else:
                    out.append("- " + val)
        out.append("")
    return "\n".join(out).strip()


def pdf_to_markdown(path: str, keep_assets: bool = False, assets: dict = None) -> str:
    """pdf → 带层级 markdown：pdfminer 逐行取文字 + 字号启发定标题（显著大于正文中位字号的行→## / ###）。
    每页以 `<!-- 第N页 -->` 分隔（注释形态·不污染正文、重生成时可据此保留分页感）。纯 pdfminer.six、绝不碰 fitz。

    keep_assets=True（重排往返专用）：该页采到的图按页落成独立 `![](原图N)` 行（页内位置只能近似——
    PDF 里的图是绝对坐标画上去的，没有「在第几段之后」这种信息；宁可位置近似，也绝不把图丢掉）。"""
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LTTextContainer, LTTextLine, LTChar
    from . import pdftables as _pt

    def _line_size(line) -> float:
        sizes = [o.size for o in line if isinstance(o, LTChar)]
        return (sum(sizes) / len(sizes)) if sizes else 0.0

    # 先扫一遍收集所有行的字号，取中位数当"正文基准"。
    pages = list(extract_pages(str(path)))
    all_sizes: list[float] = []
    per_page_lines: list[list] = []
    per_page_tables: list[list] = []
    for page in pages:
        plines = []
        try:  # 带框线的表格还原成行列（2026-09-26 自检 F-08·与读文件同一处）；认不出就当没有，绝不连累转换
            tables = _pt.page_tables(page)
        except Exception:  # noqa: BLE001
            tables = []
        for el in page:
            if isinstance(el, LTTextContainer):
                for line in el:
                    if isinstance(line, LTTextLine):
                        txt = line.get_text().strip()
                        if txt:
                            ti = _pt.table_index(line, tables) if tables else None
                            if ti is not None:  # 表格里的行不逐行写，由整张表代替（放在它第一行的位置）
                                plines.append((None, ti))
                                continue
                            sz = _line_size(line)
                            plines.append((txt, sz))
                            if sz > 0:
                                all_sizes.extend([sz] * max(1, len(txt)))  # 按字符数加权：正文字多→主导中位，短标题不会带偏
        per_page_lines.append(plines)
        per_page_tables.append(tables)

    body = 0.0
    if all_sizes:
        s = sorted(all_sizes)
        body = s[len(s) // 2]  # 字符加权中位字号≈正文（标题字大但字少，压不动这个中位）

    _av = assets if (keep_assets and isinstance(assets, dict)) else {}
    _pdf_pics = _av.get("pdf_images") or {}
    out: list[str] = []
    for pno, plines in enumerate(per_page_lines, 1):
        if pno > 1:
            out.append("")
        out.append(f"<!-- 第{pno}页 -->")
        for alias in (_pdf_pics.get(pno) or ()):
            out.append("![](%s)" % alias)
        tables, placed = per_page_tables[pno - 1], set()
        for txt, sz in plines:
            if txt is None:  # 表格：整张写一次
                if sz not in placed:
                    placed.add(sz)
                    out += ["", tables[sz][4], ""]
                continue
            if body and sz >= body * 1.5:
                out.append("## " + txt)      # 显著大 → 一级标题
            elif body and sz >= body * 1.2:
                out.append("### " + txt)     # 略大 → 二级标题
            else:
                out.append(txt)
        for ti, t in enumerate(tables):  # 表格里一个能归位的字都没有也不丢那张表
            if ti not in placed:
                out += ["", t[4], ""]
    return "\n".join(out).strip()


_ASSET_KEYS = ("images", "textboxes", "hyperlinks", "charts", "shapes", "pivots", "formulas", "backgrounds")


def _mc_fallback_spans(b: bytes) -> list:
    """一份 document.xml 里所有 mc:Fallback 区间 (起, 止)。前缀写死成 mc:（Word 存出来一直是这个前缀）——
    万一某个生成器换了前缀，最坏也只是退回「同一份内容数两遍」，绝不会少数、更不会把有的数成没有。"""
    spans, i = [], 0
    while True:
        a = b.find(b"<mc:Fallback", i)
        if a < 0:
            break
        e = b.find(b"</mc:Fallback>", a)
        if e < 0:
            break
        spans.append((a, e))
        i = e + 1
    return spans


def _count_outside_fallback(b: bytes, pattern) -> int:
    """数 pattern（字面量或已编译的字节正则）在 b 里出现几次，**落在 mc:Fallback 区间里的那份不算**
    （按字节扫、不整份解析，对齐「大文档不卡死」口径）。

    去重不是可选项：现代文本框 / 现代图形在 mc:Choice 与 mc:Fallback 里**各存一份同样的东西**，
    照字面数就会把每个框、每张图都数成两个，回执当场多报一倍。"""
    spans = _mc_fallback_spans(b)

    def _dup(a: int) -> bool:
        return any(s <= a < e for s, e in spans)

    if isinstance(pattern, bytes):
        n, i = 0, 0
        while True:
            a = b.find(pattern, i)
            if a < 0:
                break
            if not _dup(a):
                n += 1
            i = a + 1
        return n
    return sum(1 for m in pattern.finditer(b) if not _dup(m.start()))


# 真图片引用：`<a:blip r:embed="rIdN">`（现代 drawing）与 `<v:imagedata r:id="rIdN">`（老式 pict）。
# 前缀写成「任意前缀:」而不是写死 a:/v:，免得换个生成器就少数——少数是**反方向的假话**（明明丢了却说没丢）。
_RE_BLIP = re.compile(rb'<(?:[A-Za-z0-9_.\-]+:)?blip\b[^>]*\br:embed="')
_RE_IMAGEDATA = re.compile(rb'<(?:[A-Za-z0-9_.\-]+:)?imagedata\b[^>]*\br:id="')


def _count_txbx(b: bytes) -> int:
    """数一份 document.xml 里**真实的**文本框个数。"""
    return _count_outside_fallback(b, b"<w:txbxContent")


# w:drawing / w:pict 的起止标签（含自闭合），用来框出「一个壳」的完整范围。
_RE_DRAW_TAG = re.compile(rb"<(/?)w:(?:drawing|pict)\b[^>]*?(/?)>")


def _count_shell_only_drawings(b: bytes) -> int:
    """数「有 w:drawing / w:pict 这个壳、里面却一张真图片引用都没有」的那些。

    Word 里的**图表 / SmartArt / 艺术字 / 矢量形状 / VML 水印**正是这一类：壳在、a:blip 没有。
    只按 blip 数图会把它们数成 0——2026-09-06 实测：一份「正文一段 + 一个 c:chart 的 w:drawing」的 docx，
    盘点全 0 → 回执**一个字都不提**，去向判定还从「另存新文件」翻成「就地覆盖原件」，图表真丢了用户却不知道。
    所以壳单独记一笔（res["shapes"]），既进得了盘点、也进得了「有资产会丢 → 另存」的判据。
    · 文本框（w:txbxContent）不算：那是另一项、框里的字已并进正文，重复报会吓着用户；
    · 嵌套的壳（形状里又放了一张图/一个框）只按**最外层**算一次，宁可少报也不多报（多报＝反方向的假话）；
    · mc:Fallback 里那份是同一个东西的备份，照旧跳过。"""
    spans = _mc_fallback_spans(b)

    def _dup(a: int) -> bool:
        return any(s <= a < e for s, e in spans)

    n, depth, start, skip = 0, 0, -1, False
    for m in _RE_DRAW_TAG.finditer(b):
        if m.group(1):                       # 关闭标签
            if depth <= 0:
                continue                     # 落单的关闭标签（不该有）：忽略，别把深度带成负数
            depth -= 1
            if depth == 0:
                blob = b[start:m.end()]
                if (not skip and _RE_BLIP.search(blob) is None and _RE_IMAGEDATA.search(blob) is None
                        and b"<w:txbxContent" not in blob):
                    n += 1
                start, skip = -1, False
            continue
        if m.group(2):                       # 自闭合 <w:drawing/>：空壳，既没图也没字
            if depth == 0 and not _dup(m.start()):
                n += 1
            continue
        if depth == 0:
            start, skip = m.start(), _dup(m.start())
        depth += 1
    return n


def inventory_assets(path: str, ext: str = "") -> dict:
    """只读盘点「重排重生成会丢掉的非文字资产」——纯读、不改、不联网、**绝不抛**。
    返回 {images, textboxes, hyperlinks, charts, shapes, pivots, formulas, backgrounds, unknown}。
    铁律：任何异常都吞掉、返回全 0 + unknown=True——盘点读不出来**绝不能**把一次本来能成的重排变成报错。
    口径（只数「重生成时真会丢的」）：
      · docx：w:drawing/w:pict 图片、**有壳没图**的图表/SmartArt/艺术字/矢量形状/水印（shapes）、w:txbxContent 文本框（2026-09-06 起**框里的文字已经不丢了**——docx_paragraph_text/iter_docx_textbox_paragraphs 会把它们并进正文；这里数的是「框这个壳」：边框与摆放位置带不走）、w:hyperlink 超链接
      · xlsx：xl/charts/ 图表、xl/media/ 图片、xl/pivotTables/ 透视表（只探 zip 成员名）；公式格用 read_only 流式数
      · pptx：图表 shape、图片 shape、**显式**背景（p:cSld/p:bg 存在才算——默认继承背景不算，免得空白样例假阳性）
      · pdf：页级 /XObject 里 /Subtype /Image 的个数
      · md/txt：全 0
    """
    res = {k: 0 for k in _ASSET_KEYS}
    res["unknown"] = False
    try:
        ext = (ext or os.path.splitext(str(path))[1].lstrip(".")).lower()
        if ext in ("md", "markdown", "txt", "text"):
            return res
        if ext == "docx":
            import zipfile
            with zipfile.ZipFile(str(path)) as zf:
                names = [n for n in zf.namelist()
                         if n == "word/document.xml" or (n.startswith("word/header") or n.startswith("word/footer")) and n.endswith(".xml")]
                for n in names:
                    b = zf.read(n)  # 按标签字节计数：大文档也不整份解析（对齐「海量数据不卡死」口径）
                    # 数**真图片引用**而不是 w:drawing/w:pict 这两个壳：一个现代文本框自带一个
                    # w:drawing（mc:Choice）+ 一个 w:pict（mc:Fallback），照壳数会把它算成 2 张图，
                    # 回填后再做减法就会剩下「并不存在的丢失图片」——那是反方向的假话。
                    res["images"] += (_count_outside_fallback(b, _RE_BLIP)
                                      + _count_outside_fallback(b, _RE_IMAGEDATA))
                    # 「有壳没图」的那些（图表/SmartArt/艺术字/矢量形状/水印）单独记一笔：
                    # 只数 blip 会让它们在盘点里彻底消失，回执一字不提、去向还翻成就地覆盖（见函数注释）。
                    res["shapes"] += _count_shell_only_drawings(b)
                    res["textboxes"] += _count_txbx(b)
                    res["hyperlinks"] += b.count(b"<w:hyperlink ")
            return res
        if ext == "xlsx":
            import zipfile
            with zipfile.ZipFile(str(path)) as zf:
                names = zf.namelist()
            res["charts"] = sum(1 for n in names if n.startswith("xl/charts/chart") and n.endswith(".xml"))
            res["images"] = sum(1 for n in names if n.startswith("xl/media/"))
            res["pivots"] = sum(1 for n in names if n.startswith("xl/pivotTables/pivotTable") and n.endswith(".xml"))
            import openpyxl
            wb = None
            try:  # read_only 流式：大表也不整本载进内存（绝不引入新的 OOM 风险）
                wb = openpyxl.load_workbook(str(path), read_only=True, data_only=False)
                n = 0
                for ws in wb.worksheets:
                    # 按 **data_type=='f'** 数，不按「值是不是 '=' 开头的字符串」数：
                    # 数组公式 `<f t="array">` 读回来是个 ArrayFormula 对象，照字符串数会把它漏掉——
                    # 而这个数是回执对账的**分母**，分母漏了，回执里就会少说几条公式的去向。
                    for row in ws.iter_rows():
                        for c in row:
                            if getattr(c, "data_type", "") == "f":
                                n += 1
                res["formulas"] = n
            finally:
                if wb is not None:
                    try:
                        wb.close()
                    except Exception:  # noqa: BLE001
                        pass
            return res
        if ext == "pptx":
            from pptx import Presentation
            from pptx.oxml.ns import qn
            prs = Presentation(str(path))
            for sl in prs.slides:
                for sh in sl.shapes:
                    kind = _pptx_shape_kind(sh)   # 与 docassets 的采集共用同一把尺，绝不各判各的
                    if kind == "chart":
                        res["charts"] += 1
                    elif kind == "picture":
                        res["images"] += 1
                cs = sl._element.find(qn("p:cSld"))
                if cs is not None and cs.find(qn("p:bg")) is not None:
                    res["backgrounds"] += 1   # 只认显式 p:bg：继承母版的默认背景不算「会丢的资产」
            return res
        if ext == "pdf":
            from pypdf import PdfReader
            reader = PdfReader(str(path))
            for pg in reader.pages:
                try:
                    xo = pg["/Resources"]["/XObject"].get_object()
                    for k in xo:
                        try:
                            if xo[k].get_object().get("/Subtype") == "/Image":
                                res["images"] += 1
                        except Exception:  # noqa: BLE001
                            pass
                except Exception:  # noqa: BLE001 该页没有资源字典/取不到 → 跳过这页，不算「读不出来」
                    pass
            return res
    except Exception:  # noqa: BLE001 盘点失败绝不连累主功能：全 0 + unknown，由调用方按 0 处理
        for k in _ASSET_KEYS:
            res[k] = 0
        res["unknown"] = True
    return res


# 分发：按扩展名选抽取器。md/txt 本就是文本、直接读（保原样）。
_EXTRACTORS = {
    "docx": docx_to_markdown,
    "xlsx": xlsx_to_markdown,
    "pptx": pptx_to_markdown,
    "pdf": pdf_to_markdown,
}


def to_markdown(path: str, ext: str = "", keep_assets: bool = False, assets: dict = None) -> str:
    """把 path 指向的文档抽成带层级 markdown。ext 缺省则按后缀判。md/txt 直接读原文。
    不支持的扩展抛 ValueError（由调用方友好告知）。

    keep_assets / assets：只有「重排往返」这条路会传（见四个抽取器的 docstring）。
    **默认全关＝所有既有调用方（摘要 / 知识库入库 / 预览 / 合并 / 拆分）逐字节零回归**，
    这条零回归由 test_docextract.test_plain_document_output_unchanged 逐字钉死。"""
    ext = (ext or os.path.splitext(str(path))[1].lstrip(".")).lower()
    if ext in ("md", "markdown", "txt", "text"):
        with open(path, "rb") as f:
            raw = f.read()
        try:
            txt = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            try:
                txt = raw.decode("gb18030")
            except Exception:  # noqa: BLE001
                txt = raw.decode("utf-8", errors="replace")
        return txt.replace("\r\n", "\n").replace("\r", "\n")  # 统一换行（换行非内容·与管线其余处同口径 \n）
    fn = _EXTRACTORS.get(ext)
    if not fn:
        raise ValueError(f"不支持抽取这种格式：{ext}")
    return fn(str(path), keep_assets=keep_assets, assets=assets)
