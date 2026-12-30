# -*- coding: utf-8 -*-
"""表格族（2026-08-24 从 pptxgen.py 等价拆出·逐字节未动）：markdown 表格压平（_flatten_md_tables）／表格块抽取
（_extract_tables）／按页行数估算（_table_rows_per_page）／跨页拆行（_split_table_rows·表头每页重复）。
依赖直引 pptparse（_disp_len）/pptstyle（_lines_at）——零环。pptxgen 原样再导出（访问面不变·零回归）。"""
import math
import re

from .pptparse import _disp_len
from .pptxtheme import BODY_TOP
from .pptstyle import _lines_at, MARGIN_X, MARGIN_Y, SLIDE_H, SLIDE_W, _EMU_PER_PT
def _flatten_md_tables(md: str) -> str:
    """把 Markdown 表格块转成干净的要点行（PPT 用）：丢掉分隔行（`| --- |` 带框、`--- | ---` 无框都认）、去掉竖线，
    每行单元格用『 · 』连接——避免在幻灯里残留扎眼的原始竖线和分隔行。
    （PPT 以要点/数字卡/条形图为主、表格不常用；真要网格表走 Excel/PDF。这里只保证 PPT 里不出现竖线残骸。）
    整段无竖线时立即早退、非表格行原样保留——绝不影响 99% 不含表格的内容。"""
    if "|" not in md:
        return md

    def _is_row(s: str) -> bool:
        t = s.strip()
        return t.startswith("|") and t.count("|") >= 2

    def _is_sep(s: str) -> bool:
        cells = [c.strip() for c in s.strip().strip("|").split("|")]
        cells = [c for c in cells if c != ""]
        return bool(cells) and all(re.fullmatch(r":?-{2,}:?", c) for c in cells)

    def _emit(row: str):
        bs = chr(92)  # 反斜杠常量（不在源码里直接写转义符，免编辑层二次转义）
        s = row.strip().strip("|")
        # 按"未转义的竖线"切列，切完把转义竖线还原成字面竖线：与 Word/Excel/PDF 同口径，单元格内字面竖线要转义书写、非分隔符；
        # 旧实现一律按竖线切，会在这条要点里多切一刀、还漏个转义反斜杠（§5d 绝不丢数据 / 不露记号）。
        cells = [c.replace(bs + "|", "|").strip() for c in re.split("(?<!" + bs + bs + ")" + "[|]", s)]
        cells = [c for c in cells if c != ""]
        if cells:
            out.append("- " + " · ".join(cells))

    lines = md.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out: list[str] = []
    i, n = 0, len(lines)
    while i < n:
        cur, nxt = lines[i], (lines[i + 1] if i + 1 < n else "")
        bordered = _is_row(cur)
        # 无边框表（a | b / --- | ---，行首行尾不打竖线）：表头含竖线 + 下一行是分隔行，且表头或分隔行任一带竖线。
        # 与 Word/Excel/PDF 同口径——散文里偶夹一根竖线、或分隔行光秃 --- 都不会被误判成表。
        borderless = (not bordered) and ("|" in cur) and _is_sep(nxt) and (
            cur.strip().startswith("|") or "|" in nxt
        )
        if bordered or borderless:
            # 收整张表：带框续收以「|」开头的行；无框续收「含|」的非空行——分隔行一律丢弃，竖线不入幻灯。
            while i < n and lines[i].strip() and (
                _is_row(lines[i]) if bordered else ("|" in lines[i])
            ):
                row = lines[i]
                i += 1
                if _is_sep(row):
                    continue  # 丢掉分隔行（| --- | 或 --- | ---）
                _emit(row)
            continue
        out.append(lines[i])
        i += 1
    return "\n".join(out)


_TABLE_MAX_BODY = 9  # 原生表格每页最多正文行（连表头≈10 行）——超出按页拆、表头每页重复，绝不挤爆/丢行（§5d 绝不丢数据）


def _extract_tables(md: str):
    """抽出 Markdown 表格块 → 结构化行（供 PPT **原生可编辑表格**渲染，F1-1），原位留一个无竖线占位行 @@OWLAGENT_TABLE_k@@。
    返回 (md2, tables)；tables[k]=[[单元格,…],…]（已丢分隔行、转义竖线已还原、按最宽行补齐列数）。
    与 _flatten_md_tables **同套识别口径**（带框 | a | b | 与无框 a | b 都认）；整段无竖线立即早退、原样返回（不碰 99% 无表格内容）。
    抽不走的畸形表随后仍由 _flatten_md_tables 兜底拍平成要点（优雅降级、绝不丢数据）。"""
    if "|" not in md:
        return md, []
    bs = chr(92)  # 反斜杠常量（不在源码里直接写转义符，免编辑层二次转义）

    def _is_row(s: str) -> bool:
        t = s.strip()
        return t.startswith("|") and t.count("|") >= 2

    def _is_sep(s: str) -> bool:
        cells = [c.strip() for c in s.strip().strip("|").split("|")]
        cells = [c for c in cells if c != ""]
        return bool(cells) and all(re.fullmatch(r":?-{2,}:?", c) for c in cells)

    def _cells(row: str) -> list:
        s = row.strip().strip("|")
        # 与 _flatten_md_tables 同口径：按未转义竖线切列、把转义竖线还原成字面竖线；**保留空单元格**（表格列结构不能丢）。
        return [c.replace(bs + "|", "|").strip() for c in re.split("(?<!" + bs + bs + ")" + "[|]", s)]

    lines = md.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out: list = []
    tables: list = []
    i, n = 0, len(lines)
    while i < n:
        cur, nxt = lines[i], (lines[i + 1] if i + 1 < n else "")
        bordered = _is_row(cur)
        borderless = (not bordered) and ("|" in cur) and _is_sep(nxt) and (
            cur.strip().startswith("|") or "|" in nxt
        )
        if bordered or borderless:
            rows: list = []
            while i < n and lines[i].strip() and (
                _is_row(lines[i]) if bordered else ("|" in lines[i])
            ):
                row = lines[i]
                i += 1
                if _is_sep(row):
                    continue  # 丢分隔行（| --- | 或 --- | ---）
                rows.append(_cells(row))
            if rows:
                cols = max(len(r) for r in rows)
                rows = [r + [""] * (cols - len(r)) for r in rows]  # 参差行补齐到最宽列数
                out.append(f"@@OWLAGENT_TABLE_{len(tables)}@@")
                tables.append(rows)
            continue
        out.append(lines[i])
        i += 1
    return "\n".join(out), tables


def _table_rows_per_page(rows: list) -> int:
    """**内容感知**地算一页最多放几行正文（含表头按页重复）。
    依据 render_table 的「整框等高分行、单元格内容超出则把行撑高」语义：一页若有 n 行（含表头），
    每行分到 版心高/n；只要最高一行的**实际内容高**超过这个均分高，整框就会被撑大、把底行顶进页脚。
    故安全行数 n ≤ floor(版心高 / 最高行内容高)，正文上限 = n-1。
    单行短句的表算出来远大于 9 → 仍封顶 9（与旧版**逐字节一致**、零回归）；只有多行长句格才相应少放，
    绝不撑出版心、绝不和页脚打架（§5d 绝不丢数据 + 绝不溢出）。"""
    if not rows:
        return _TABLE_MAX_BODY
    nrows = len(rows)
    ncols = max((len(r) for r in rows), default=1)
    rows = [list(r) + [""] * (ncols - len(r)) for r in rows]  # 本地副本补齐，不动入参
    # —— 列宽：与 render_table 完全同口径（按各列最长显示字数分配、夹区间、归一到版心宽）——
    bw = SLIDE_W - 2 * MARGIN_X
    col_len = [max((_disp_len(rows[r][c]) for r in range(nrows)), default=1.0) for c in range(ncols)]
    col_len = [max(2.0, min(v, 28.0)) for v in col_len]
    tot = sum(col_len) or 1.0
    widths = [max(int(bw * 0.09), int(bw * cl / tot)) for cl in col_len]
    widths[-1] += bw - sum(widths)
    fsz = 14 if ncols <= 4 else (12 if ncols <= 6 else 11)  # 同 render_table 的字号随列数自适应
    line_h = int(fsz * 1.25 * _EMU_PER_PT)  # 每行高（行距 ~1.25，宁可略高、宁拆早不溢出）
    v_margin = 2 * 18000  # 单元格上下内边距合计（同 render_table）
    tallest = line_h + v_margin
    for r in range(nrows):
        rlines = 1
        for c in range(ncols):
            ml = max(40000, int(widths[c] * 0.06))  # 同 render_table 的左右内边距
            mr = max(30000, int(widths[c] * 0.04))
            text_w = max(40000, widths[c] - ml - mr)
            rlines = max(rlines, _lines_at(str(rows[r][c]), fsz, text_w))
        tallest = max(tallest, rlines * line_h + v_margin)
    bh = SLIDE_H - BODY_TOP - MARGIN_Y - 330000  # 与 render_content_page 同口径的版心可用高
    n_per_page = max(2, bh // max(1, tallest))  # 含表头；至少容「表头 + 1 行正文」
    return max(1, min(_TABLE_MAX_BODY, int(n_per_page) - 1))


def _split_table_rows(rows: list) -> list:
    """表格按页拆：表头(首行)每页重复，正文每页按**内容感知上限**拆（短句封顶 9、长句多行格相应少放）——
    行多不挤爆、绝不溢出版心、绝不丢行（§5d）。多页时把正文**均摊**到各页，免末页只剩孤零零一两行。"""
    import math

    if not rows:
        return []
    header, body = rows[0], rows[1:]
    cap = _table_rows_per_page(rows)
    if len(body) <= cap:
        return [rows]
    npages = math.ceil(len(body) / cap)  # 需要几页
    per = math.ceil(len(body) / npages)  # 每页均摊几行（恒 ≤ cap，故绝不溢出）
    return [[header] + body[k:k + per] for k in range(0, len(body), per)]
