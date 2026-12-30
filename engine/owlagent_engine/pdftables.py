# -*- coding: utf-8 -*-
"""PDF 读回时把带框线的表格还原成行列（2026-09-26 本机自检 F-08：读回的 PDF 表格「指标 / 首字 / 成功率 / 数值 / 1.3 秒 / 97%」
逐格换行、按列吐出，11 列的结算表里公司、日期、金额、导演、进度散成独立行，分不清哪笔金额属于哪家）。

只用随包已有的 pdfminer.six（不加任何组件）：
  ① 一页上的横线、竖线（线段 / 细矩形 / 矩形四条边 / 横平竖直的折线）吸附对齐、首尾相接；
  ② 横竖线的交点围出单元格（合并单元格按一格算），相邻的格子连成一张表；至少两行两列才算表（加了框的一段话不算）；
  ③ 每个字按中心点落进哪一格，格内按行、按左右排好；整张表写成「| … | … |」的行列表，放在它在页面里的位置；
  ④ 表外的文字照原样；**整份没有表格时，输出与原先逐字相同**；解析中途出任何意外，退回原先的抽法（只增不减）。
"""
import re

_SNAP = 2.0      # 同一条线：坐标差在这以内就对齐成一条
_JOIN = 3.0      # 两段线首尾相距在这以内就接成一段
_TOUCH = 2.0     # 横竖线相交的容差
_THIN = 2.0      # 矩形窄到这个程度就当一条线
_CJK = re.compile(r"[⺀-鿿豈-﫿＀-￯]")


def _walk(obj, out_chars, out_segs):
    """一页的版面对象里收集每个字、每条横竖线段（含嵌在图形里的）。"""
    from pdfminer.layout import LTChar, LTContainer, LTCurve, LTLine, LTRect

    for o in obj:
        if isinstance(o, LTChar):
            out_chars.append(o)
        elif isinstance(o, LTRect):
            x0, y0, x1, y1 = o.x0, o.y0, o.x1, o.y1
            if y1 - y0 <= _THIN:
                out_segs.append(("h", (y0 + y1) / 2, x0, x1))
            elif x1 - x0 <= _THIN:
                out_segs.append(("v", (x0 + x1) / 2, y0, y1))
            else:
                out_segs += [("h", y0, x0, x1), ("h", y1, x0, x1), ("v", x0, y0, y1), ("v", x1, y0, y1)]
        elif isinstance(o, (LTLine, LTCurve)):
            pts = list(getattr(o, "pts", None) or [(o.x0, o.y0), (o.x1, o.y1)])
            for (ax, ay), (bx, by) in zip(pts, pts[1:]):
                if abs(ay - by) <= _SNAP and abs(ax - bx) > _SNAP:
                    out_segs.append(("h", (ay + by) / 2, min(ax, bx), max(ax, bx)))
                elif abs(ax - bx) <= _SNAP and abs(ay - by) > _SNAP:
                    out_segs.append(("v", (ax + bx) / 2, min(ay, by), max(ay, by)))
        elif isinstance(o, LTContainer):
            _walk(o, out_chars, out_segs)


def _merge(segs):
    """同一方向的线：位置相近的对齐成一条，首尾相接（或重叠）的接成一段。返回 [(位置, 起, 止)]。"""
    segs = sorted(segs, key=lambda s: s[0])
    rows, cur = [], []
    for s in segs:
        if cur and abs(s[0] - cur[-1][0]) > _SNAP:
            rows.append(cur)
            cur = []
        cur.append(s)
    if cur:
        rows.append(cur)
    out = []
    for grp in rows:
        pos = sum(s[0] for s in grp) / len(grp)
        spans = sorted((s[1], s[2]) for s in grp)
        a, b = spans[0]
        for c, d in spans[1:]:
            if c <= b + _JOIN:
                b = max(b, d)
            else:
                out.append((pos, a, b))
                a, b = c, d
        out.append((pos, a, b))
    return out


def _cells(hs, vs):
    """横竖线的交点围出单元格（与常见的「按线找表」同一个办法）：从每个交点往右、往下找最近的、有线连着的交点，
    四个角都在、四条边都连着才算一格。返回 [(x0, y0, x1, y1)]（y 向上为正，与 pdfminer 同一坐标）。"""
    pts = {}  # (x, y) → ({所在竖线编号}, {所在横线编号})
    for vi, (x, vy0, vy1) in enumerate(vs):
        for hi, (y, hx0, hx1) in enumerate(hs):
            if hx0 - _TOUCH <= x <= hx1 + _TOUCH and vy0 - _TOUCH <= y <= vy1 + _TOUCH:
                p = (round(x, 1), round(y, 1))
                slot = pts.setdefault(p, (set(), set()))
                slot[0].add(vi)
                slot[1].add(hi)
    order = sorted(pts, key=lambda p: (-p[1], p[0]))  # 从上到下、从左到右

    def linked(p, q):
        if p[0] == q[0]:
            return bool(pts[p][0] & pts[q][0])
        return bool(pts[p][1] & pts[q][1])

    cells = []
    for i, p in enumerate(order):
        below = sorted((q for q in order[i + 1:] if q[0] == p[0] and q[1] < p[1]), key=lambda q: -q[1])
        right = sorted((q for q in order[i + 1:] if q[1] == p[1] and q[0] > p[0]), key=lambda q: q[0])
        done = False
        for b in below:
            if not linked(p, b):
                continue
            for r in right:
                if not linked(p, r):
                    continue
                br = (r[0], b[1])
                if br in pts and linked(br, r) and linked(br, b):
                    cells.append((p[0], b[1], r[0], p[1]))
                    done = True
                    break
            if done:
                break
    return cells


def _tables(cells):
    """挨着的单元格（共用一个角）连成一张表。"""
    corners = lambda c: {(c[0], c[1]), (c[0], c[3]), (c[2], c[1]), (c[2], c[3])}  # noqa: E731
    left, out = list(cells), []
    while left:
        tbl = [left.pop(0)]
        seen = set(corners(tbl[0]))
        grew = True
        while grew:
            grew = False
            for c in list(left):
                if corners(c) & seen:
                    tbl.append(c)
                    seen |= corners(c)
                    left.remove(c)
                    grew = True
        out.append(tbl)
    return out


def _cell_text(chars):
    """格子里的字：按行（上到下）、行内按左右排；西文词之间按间距补空格，中文不补。"""
    lines = []
    for ch in sorted(chars, key=lambda c: (-(c.y0 + c.y1) / 2, c.x0)):
        mid = (ch.y0 + ch.y1) / 2
        if lines and abs(lines[-1][0] - mid) <= max(2.0, (ch.y1 - ch.y0) * 0.5):
            lines[-1][1].append(ch)
        else:
            lines.append([mid, [ch]])
    parts = []
    for _mid, row in lines:
        row.sort(key=lambda c: c.x0)
        s, prev = "", None
        for c in row:
            t = c.get_text()
            if prev is not None and c.x0 - prev.x1 > max(1.0, (prev.x1 - prev.x0) * 0.3) \
                    and not (_CJK.match(t) or _CJK.match(prev.get_text())) and not s.endswith(" "):
                s += " "
            s += t
            prev = c
        parts.append(s.strip())
    return " ".join(p for p in parts if p)


def _render_table(tbl, chars):
    """一张表 → 「| … |」行列表（第一行当表头）；至少两行两列才算，否则 None。"""
    xs = sorted({c[0] for c in tbl})
    ys = sorted({c[3] for c in tbl}, reverse=True)  # 各行的上沿，从上到下
    if len(xs) < 2 or len(ys) < 2:
        return None
    grid = [["" for _ in xs] for _ in ys]
    for c in tbl:
        inside = [ch for ch in chars
                  if c[0] - 0.5 <= (ch.x0 + ch.x1) / 2 <= c[2] + 0.5 and c[1] - 0.5 <= (ch.y0 + ch.y1) / 2 <= c[3] + 0.5]
        grid[ys.index(c[3])][xs.index(c[0])] = _cell_text(inside).replace("|", "\\|")
    rows = ["| " + " | ".join(r) + " |" for r in grid]
    return "\n".join([rows[0], "| " + " | ".join("---" for _ in xs) + " |"] + rows[1:])


def _page_text(page, tables):
    """一页的文字：与 pdfminer 原本的抽法同一套走法（文本框逐个写、每框后换行、页尾分页符）；
    落在表格里的那几行不照原样写，换成整张表（放在表格第一行原本的位置）。没有表格时逐字与原先相同。"""
    from pdfminer.layout import LTContainer, LTText, LTTextBox, LTTextLine

    out, placed = [], set()

    def put_table(md):
        """表格前后各空一行（前面已经空着就不再补），不多出一串空行。"""
        tail = "".join(out[-2:])
        if out and not tail.endswith("\n\n"):
            out.append("\n" if tail.endswith("\n") else "\n\n")
        out.append(md + "\n\n")

    def render(item):
        """照原样写这一项；返回它有没有写出字（整框的行都进了表格时，这一框后面不再补换行）。"""
        if tables and isinstance(item, LTTextLine):
            i = table_index(item, tables)
            if i is not None:
                if i not in placed:
                    placed.add(i)
                    put_table(tables[i][4])
                return False
        wrote = False
        if isinstance(item, LTContainer):
            for child in item:
                wrote = render(child) or wrote
        elif isinstance(item, LTText):
            out.append(item.get_text())
            wrote = True
        if isinstance(item, LTTextBox) and wrote:
            out.append("\n")
        return wrote

    render(page)
    for i, t in enumerate(tables):  # 表格里一个能归位的字都没有（纯线框 + 字在图里）也不丢那张表
        if i not in placed:
            put_table(t[4])
    return "".join(out) + "\f"


def extract_text_with_tables(path):
    """整份 PDF 的文字，带框线的表格写成行列表。没有表格＝与 pdfminer 原本的抽法逐字相同。
    返回 (文字, 还原出的表格张数)。"""
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LAParams

    texts, n_tables = [], 0
    for page in extract_pages(str(path), laparams=LAParams()):
        tables = page_tables(page)
        n_tables += len(tables)
        texts.append(_page_text(page, tables))
    return "".join(texts), n_tables


def page_tables(page):
    """一页里带框线的表格：[(x0, y0, x1, y1, 行列表文字)]（坐标同 pdfminer：y 向上为正）；没有＝[]。
    读文件与「转成别的格式」两条路共用这一处。"""
    chars, segs = [], []
    _walk(page, chars, segs)
    if not segs:
        return []
    hs = _merge([(s[1], s[2], s[3]) for s in segs if s[0] == "h"])
    vs = _merge([(s[1], s[2], s[3]) for s in segs if s[0] == "v"])
    if len(hs) < 3 or len(vs) < 3:  # 两行两列至少要三横三竖
        return []
    out = []
    for tbl in _tables(_cells(hs, vs)):
        md = _render_table(tbl, chars)
        if md:
            out.append((min(c[0] for c in tbl), min(c[1] for c in tbl), max(c[2] for c in tbl), max(c[3] for c in tbl), md))
    return out


def table_index(item, tables):
    """这一行（或一个字块）落在第几张表里；不在任何表里＝None。"""
    cx, cy = (item.x0 + item.x1) / 2, (item.y0 + item.y1) / 2
    for i, (bx0, by0, bx1, by1, _md) in enumerate(tables):
        if bx0 - 1 <= cx <= bx1 + 1 and by0 - 1 <= cy <= by1 + 1:
            return i
    return None
