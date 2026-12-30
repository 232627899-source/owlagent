# -*- coding: utf-8 -*-
"""PPT 读取/转换族（2026-08-24 从 pptxgen.py 等价拆出·逐字节未动）：pages→markdown（pages_to_markdown/
_pages_table_to_md/_pages_chart_to_md/_ppt_num_str——重排重生成回写的关键）＋ .pptx→轮廓抽取（extract_pptx_outline/
_pptx_chart_type_name/_nice_axis/_pptx_chart_spec/_is_page_number_footer/_pptx_oneline/_as_presentation）。
依赖直引 pptstyle（_takeaway_box/SLIDE_W/SLIDE_H）——零环。pptxgen 原样再导出（cli/工具/测试访问面不变·零回归）。"""
import io as _io
import re

from .pptstyle import _takeaway_box, SLIDE_W, SLIDE_H
# —————————————————————————————————————————————————————————————————————————————
def _ppt_num_str(v) -> str:
    """图表数值回写：整数值去掉 .0（12.0→'12'），小数保留有效位（2.5→'2.5'）。非数字原样。"""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v).strip()
    if f == int(f):
        return str(int(f))
    return "%g" % f


def _pages_table_to_md(rows) -> list:
    """结构化表格行 [[cell,…],…] → Markdown 表格行（首行表头 + 分隔行 + 其余）；单元格内字面竖线转义成 \\|
    （与 _extract_tables 抽取口径对称、可原样往返）。空表返回 []。"""
    rows = [list(r) for r in (rows or []) if r is not None]
    if not rows:
        return []
    bs = chr(92)  # 反斜杠常量（不在源码里直接写转义符，免编辑层二次转义；与 _extract_tables 同款）
    ncols = max((len(r) for r in rows), default=1)

    def _cell(c) -> str:
        return str("" if c is None else c).replace("|", bs + "|").strip()

    out: list = []
    for ri, r in enumerate(rows):
        cells = [_cell(c) for c in r] + [""] * (ncols - len(r))
        out.append("| " + " | ".join(cells) + " |")
        if ri == 0:
            out.append("| " + " | ".join(["---"] * ncols) + " |")
    return out


def _pages_chart_to_md(spec) -> list:
    """结构化图表规格 {type,title,cats,series:[(name,[vals]),…]} → ```chart 围栏块
    （与 _parse_chart_spec 对称、可原样往返）。规格不完整（无 series）返回 []。"""
    if not isinstance(spec, dict):
        return []
    series = spec.get("series") or []
    if not series:
        return []
    out = ["```chart"]
    ctype = str(spec.get("type") or "").strip()
    if ctype:
        out.append("type: " + ctype)
    ctitle = str(spec.get("title") or "").strip()
    if ctitle:
        out.append("title: " + ctitle)
    cats = spec.get("cats") or []
    if cats:
        out.append("类别: " + ", ".join(str(c) for c in cats))
    for item in series:
        try:
            name, vals = item[0], item[1]
        except (TypeError, IndexError, KeyError):
            continue
        out.append(str(name) + ": " + ", ".join(_ppt_num_str(v) for v in (vals or [])))
    out.append("```")
    return out


def pages_to_markdown(pages, subtitle=None) -> str:
    """把「结构化大纲页」列表回写成大纲 Markdown —— _parse_outline 的**逆序列化**（纯函数、零副作用）。

    供「右击下载卡·在线编辑」两条路：① 老 PPT 还原出的 pages → markdown 供「直接改大纲」；
    ② 结构化表单的 pages → markdown 重渲染。与 _parse_outline 对称、可原样往返（同页数/同要点/层级/图标/
    数字卡/条形/表格/图表/版式/金句）。整份标题另由调用方作独立字段处理（不在此写 `# 标题`，免被重解析成一页）。

    每页字段（沿用引擎扁平模型）：title；bullets:[{text,level,strong?,icon?,stat?,bar?}]；
      table（单张 [[cell,…],…]，split_pages 用）/ tables（多张）；chart（单张）/ charts（多张）；layout_hint；takeaway。
    stat/bar 由要点 text 派生（此处只忠实写回 text＋图标＋层级，重解析自动再得数字卡/条形）。"""
    lines: list = []
    if subtitle and str(subtitle).strip():
        lines.append(str(subtitle).strip())  # 副标题＝首个非标题段（重解析被 _parse_outline 采为封面副标题）
    for pg in (pages or []):
        if not isinstance(pg, dict):
            continue
        pt = (pg.get("title") or "").strip() or "内容"
        if lines:
            lines.append("")
        lines.append("## " + pt)
        if pg.get("layout_hint"):
            _h = str(pg["layout_hint"]).strip()
            if _h:
                lines.append("版式：" + _h)  # 显式版式指令（#331）：重解析挂回 layout_hint
        for b in (pg.get("bullets") or []):
            if not isinstance(b, dict):  # 容错：纯字符串要点
                _bt = str(b).strip()
                if _bt:
                    lines.append("- " + _bt)
                continue
            bt = (b.get("text") or "").strip()
            if not bt:
                continue
            if b.get("icon"):
                bt = "[icon:%s] %s" % (str(b["icon"]).strip(), bt)  # 语义图标（_extract_icon 认 [icon:name]）
            lvl = int(b.get("level", 0) or 0)
            if b.get("strong") and lvl <= 0:
                lines.append("### " + bt)   # 加粗小标题（### 派生 strong）
            elif lvl >= 1:
                lines.append("  - " + bt)   # 二级要点：缩进 2 空格（indent≥2 → level 1）
            else:
                lines.append("- " + bt)
        for _t in ([pg["table"]] if pg.get("table") else []) + list(pg.get("tables") or []):
            _mt = _pages_table_to_md(_t)
            if _mt:
                lines.append("")
                lines.extend(_mt)
        for _c in ([pg["chart"]] if pg.get("chart") else []) + list(pg.get("charts") or []):
            _mc = _pages_chart_to_md(_c)
            if _mc:
                lines.append("")
                lines.extend(_mc)
        # T128·配图：与表格/图表同样写回，不然「在线编辑结构化表单 → 重渲」会把整页图静默丢掉（绝不丢产出）
        for _g in ([pg["image"]] if pg.get("image") else []) + list(pg.get("images") or []):
            _gr = (_g.get("ref") or "").strip() if isinstance(_g, dict) else ""
            if _gr:
                lines.append("")
                lines.append("![%s](%s)" % ((_g.get("alt") or "").strip(), _gr))
        if pg.get("takeaway"):
            _tk = str(pg["takeaway"]).strip()
            if _tk:
                lines.append("小结：" + _tk)  # 底部收口金句（#333）：重解析挂回 takeaway
    return ("\n".join(lines)).strip() + "\n"


def _pptx_chart_type_name(ct) -> str:
    """python-pptx 的 XL_CHART_TYPE 枚举 → 本引擎图表类型名（best-effort，认不出回 column）。"""
    try:
        nm = (getattr(ct, "name", "") or str(ct) or "").upper()
    except Exception:  # noqa: BLE001
        return "column"
    if "DOUGHNUT" in nm or "DONUT" in nm:
        return "doughnut"
    if "PIE" in nm:
        return "pie"
    if "BAR" in nm:
        return "bar"
    if "LINE" in nm:
        return "line"
    if "AREA" in nm:
        return "area"
    if "RADAR" in nm:
        return "radar"
    if "SCATTER" in nm or "XY" in nm:
        return "scatter"
    return "column"


def _nice_axis(vmin: float, vmax: float, target: int = 5):
    """把 [vmin,vmax] 收成「好看刻度」的 (amin, amax, step)：step∈{1,2,2.5,5,10}×10^k、
    amin=floor(lo/step)*step、amax=ceil(hi/step)*step（lo=min(0,vmin)、hi=max(vmax,0)，绝不裁掉数据 amax≥vmax）。
    与 LibreOffice/PowerPoint/WPS 的自动刻度同族——把它显式钉进 pptx 后，各渲染器与在线预览刻度完全一致（否则各自 auto-scale 出不同轴，预览与导出对不上）。"""
    try:
        import math
        lo = min(0.0, float(vmin))
        hi = max(float(vmax), 0.0)
        if hi <= lo:
            hi = lo + 1.0
        span = hi - lo
        raw = span / float(max(1, target))
        if raw <= 0:
            raw = 1.0
        mag = 10.0 ** math.floor(math.log10(raw))
        norm = raw / mag
        if norm <= 1:
            step = 1 * mag
        elif norm <= 2:
            step = 2 * mag
        elif norm <= 2.5:
            step = 2.5 * mag
        elif norm <= 5:
            step = 5 * mag
        else:
            step = 10 * mag
        amin = math.floor(lo / step) * step
        amax = math.ceil(hi / step) * step
        if amax <= amin:
            amax = amin + step
        return (amin, amax, step)
    except Exception:  # noqa: BLE001
        return (0.0, 0.0, 0.0)


def _pptx_chart_spec(chart):
    """从 python-pptx 的 chart 读出 {type,title,cats,series}（还原图表数据，绝不丢数字）；读不出系列 → None。"""
    try:
        cats = [str(c).strip() for c in chart.plots[0].categories]
    except Exception:  # noqa: BLE001
        cats = []
    series: list = []
    try:
        for s in chart.series:
            try:
                vals = [float(v) if v is not None else 0.0 for v in s.values]
            except (TypeError, ValueError):
                vals = []
            try:
                nm = s.name or ""
            except Exception:  # noqa: BLE001
                nm = ""
            series.append((nm.strip() or "数值", vals))
    except Exception:  # noqa: BLE001
        series = []
    if not series:
        return None
    return {"type": _pptx_chart_type_name(getattr(chart, "chart_type", None)),
            "title": "", "cats": cats, "series": series}


# 老 PPT（无可编辑存档）还原时要丢掉的系统结构页（与 _parse_outline._BOGUS 同口径，另加英文兜底）。
_PPT_BOGUS_TITLES = (
    "封面", "封底", "目录", "结尾", "结尾页", "结束", "结束页", "谢谢", "谢谢观看",
    "感谢", "感谢观看", "致谢", "扉页", "尾页", "结语页", "contents", "table of contents",
    "thanks", "thank you", "agenda",
)

# 还原老 PPT 时要滤掉的「右下角页码页脚」：本引擎每页页脚渲染成独立文本框，内容形如「1 / 2」「3/10」。
# 页码是版面装饰、不是内容，若被当正文要点混进大纲就成了垃圾要点（用户实测，#600）。**极保守**：只有整块文本
# **恰好**是纯页码（可含首尾空白与斜杠两侧空格）才丢；含任何别的字都不动——「线上/线下」「研发/测试/上线」
# 「9/10 分」「2020/01/01」这类含斜杠的正文一律原样保留（绝不误伤内容，§5d）。仅作用于**还原**路径、绝不碰生成。
_PAGE_NUMBER_FOOTER_RE = re.compile(r"^\s*\d+\s*/\s*\d+\s*$")


def _is_page_number_footer(s) -> bool:
    """整块文本是否**恰好**是一个纯页码页脚（形如「1 / 2」「3/10」）——是则还原时丢弃，绝不当正文要点。"""
    return bool(_PAGE_NUMBER_FOOTER_RE.match(str(s or "")))


def extract_pptx_outline(path: str) -> dict:
    """把一份**已有 .pptx**尽力还原成可编辑大纲（老 PPT 没有可编辑存档时的兜底，§六）。

    还原「文字 + 结构」：逐页取标题(最靠上的文本块首段)＋要点(其余段落)＋表格＋图表数据；
    首页认作封面（取最大字号文本当整份标题、次一块当副标题，不占内容页）；系统结构页（目录/结尾/谢谢…）与
    只有标题没内容的过渡页丢弃。诚实边界：背景图/定位/装饰等**视觉样式不保证**（derived=True）。
    缺 python-pptx 抛 ImportError 由调用方降级；绝不返回空大纲。
    返回 {title, subtitle, pages:[{title, bullets:[{text,level}], tables?, charts?}], derived:True}。"""
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    prs = Presentation(str(path))

    def _oneline(s) -> str:
        return re.sub(r"[ \t　]+", " ", str(s or "").replace("\r", " ").replace("\n", " ")).strip()

    def _collect(shapes, acc) -> None:
        for sh in shapes:
            try:
                is_group = sh.shape_type == MSO_SHAPE_TYPE.GROUP
            except Exception:  # noqa: BLE001
                is_group = False
            if is_group:  # 组合形状：递归取子形状，否则整组文字全丢
                _collect(sh.shapes, acc)
                continue
            if getattr(sh, "has_table", False):
                rows = []
                for row in sh.table.rows:
                    cells = [_oneline(c.text) for c in row.cells if not getattr(c, "is_spanned", False)]
                    if any(cells):
                        rows.append(cells)
                if rows:
                    acc["tables"].append(rows)
                continue
            if getattr(sh, "has_chart", False):
                spec = _pptx_chart_spec(sh.chart)
                if spec:
                    acc["charts"].append(spec)
                continue
            if getattr(sh, "has_text_frame", False):
                tf = sh.text_frame
                if not (tf.text or "").strip():
                    continue
                if _is_page_number_footer(_oneline(tf.text)):
                    continue  # 右下角页码页脚（「1 / 2」）是装饰、非内容——绝不当标题/要点（#600）
                try:
                    top = int(sh.top)
                except (TypeError, ValueError):
                    top = 10 ** 12  # 无坐标的排到最后（不抢标题位）

                def _geom(v):  # 缺几何 → 给个绝不可能与 takeaway 盒子吻合的哨兵（免误认成收口小结）
                    try:
                        return int(v)
                    except (TypeError, ValueError):
                        return -(10 ** 12)
                left, width, height = _geom(sh.left), _geom(sh.width), _geom(sh.height)
                maxsz = 0
                paras = []
                for para in tf.paragraphs:
                    ptxt = _oneline("".join(r.text for r in para.runs) or para.text)
                    lvl = 1 if int(getattr(para, "level", 0) or 0) >= 1 else 0
                    for r in para.runs:
                        sz = getattr(r.font, "size", None)
                        if sz is not None:
                            try:
                                maxsz = max(maxsz, int(sz))
                            except (TypeError, ValueError):
                                pass
                    if ptxt:
                        paras.append({"text": ptxt, "level": lvl})
                if paras:
                    acc["texts"].append({"top": top, "left": left, "width": width, "height": height,
                                         "size": maxsz, "paras": paras})

    slides_data = []
    for slide in prs.slides:
        acc = {"texts": [], "tables": [], "charts": []}
        _collect(slide.shapes, acc)
        slides_data.append(acc)

    # 封面（首页）：取最大字号文本块当整份标题、次一块当副标题；要点很少（≤3 段、无表无图）即认作封面、不占内容页。
    deck_title = ""
    subtitle = ""
    start = 0
    if slides_data and slides_data[0]["texts"] and not slides_data[0]["tables"] and not slides_data[0]["charts"]:
        s0 = slides_data[0]
        by_size = sorted(s0["texts"], key=lambda t: (-(t["size"] or 0), t["top"]))
        deck_title = by_size[0]["paras"][0]["text"] if by_size[0]["paras"] else ""
        for t in by_size[1:]:
            if t["paras"] and t["paras"][0]["text"] != deck_title:
                subtitle = t["paras"][0]["text"]
                break
        if sum(len(t["paras"]) for t in s0["texts"]) <= 3:
            start = 1  # 首页确是"薄封面" → 跳过；内容厚（可能是真内容页）则保留、绝不丢内容

    # 底部「收口小结」takeaway（#333 渲成的底部居中一行）：反读时靠**精确版面盒子**把它认出来、还原回 pg["takeaway"]，
    #   绝不当普通要点混进正文（#620：每页都带小结后，这条兜底路更常撞见）。盒子几何与渲染共用 _takeaway_box，
    #   正文卡片的 left/top/width 与它差着十万八千里，容差 60000EMU(≈1.6mm) 只吸收极小取整误差、绝不误伤正文。
    try:
        _tk_box = _takeaway_box(int(prs.slide_width), int(prs.slide_height))
    except (TypeError, ValueError):
        _tk_box = _takeaway_box(SLIDE_W, SLIDE_H)
    _TK_BOX_TOL = 60000

    def _is_takeaway_block(t):  # 单段、且四条几何都与 takeaway 盒子精确吻合 → 就是那句收口小结
        if len(t.get("paras") or []) != 1:
            return False
        return (abs(t.get("left", -(10 ** 12)) - _tk_box[0]) <= _TK_BOX_TOL
                and abs(t.get("top", 10 ** 12) - _tk_box[1]) <= _TK_BOX_TOL
                and abs(t.get("width", -(10 ** 12)) - _tk_box[2]) <= _TK_BOX_TOL
                and abs(t.get("height", -(10 ** 12)) - _tk_box[3]) <= _TK_BOX_TOL)

    pages = []
    for acc in slides_data[start:]:
        texts = sorted(acc["texts"], key=lambda t: t["top"])
        # 先摘出底部收口小结（唯一与 takeaway 盒子吻合的那块），别让它落进标题/要点
        takeaway = ""
        kept = []
        for t in texts:
            if not takeaway and _is_takeaway_block(t):
                takeaway = t["paras"][0]["text"]
            else:
                kept.append(t)
        texts = kept
        title, bullets = "", []
        if texts:
            head = texts[0]  # 标题＝最靠上文本块首段；同块其余段与其余文本块 → 要点
            title = head["paras"][0]["text"] if head["paras"] else ""
            for p in head["paras"][1:]:
                bullets.append({"text": p["text"], "level": p["level"]})
            for t in texts[1:]:
                for p in t["paras"]:
                    bullets.append({"text": p["text"], "level": p["level"]})
        pg = {"title": _oneline(title) or "内容", "bullets": bullets}
        if takeaway:
            pg["takeaway"] = _oneline(takeaway)  # 还原回收口小结字段（与正向 md「小结：X」同一处消费）
        if acc["tables"]:
            pg["tables"] = acc["tables"]
        if acc["charts"]:
            pg["charts"] = acc["charts"]
        pages.append(pg)

    cleaned = []
    for pg in pages:
        t = (pg.get("title") or "").strip()
        if t in _PPT_BOGUS_TITLES or t.lower() in _PPT_BOGUS_TITLES:
            continue  # 系统结构页（目录/结尾/谢谢…）不进编辑大纲
        if not pg.get("bullets") and not pg.get("tables") and not pg.get("charts") and not pg.get("takeaway"):
            continue  # 只有标题没内容的章节过渡页等空页丢弃（有收口小结也算有内容、不丢）
        cleaned.append(pg)
    pages = cleaned or pages  # 万一全过滤光 → 退回未过滤版（绝不返回空大纲、绝不丢内容）

    if not deck_title:
        deck_title = pages[0]["title"] if pages else "演示文稿"
    return {"title": _oneline(deck_title) or "演示文稿", "subtitle": _oneline(subtitle),
            "pages": pages, "derived": True}


# 「PPT 在线编辑」的两个反读助手（都作用于**已生成的成品 .pptx**、绝不改动生成逻辑，零回归）——
# 用于「在成品基础上改」：首屏**直读**真成品（含背景大图、分毫不差）、编辑后重渲**复用原背景**（背景纹丝不动、不再花钱生图）。
# 系统结构页细分（都在 _PPT_BOGUS_TITLES 里，这里再分成"目录类/结尾类"两桶，好给预览页更准的角色标签）：
_TOC_TITLES = ("目录", "contents", "table of contents", "agenda")
_CLOSING_TITLES = (
    "封底", "结尾", "结尾页", "结束", "结束页", "谢谢", "谢谢观看",
    "感谢", "感谢观看", "致谢", "尾页", "结语页", "thanks", "thank you",
)


def _pptx_oneline(s) -> str:
    """多行/多空白压成单行（与 extract_pptx_outline 内的 _oneline 同口径，抽到模块级供反读助手共用）。"""
    return re.sub(r"[ \t　]+", " ", str(s or "").replace("\r", " ").replace("\n", " ")).strip()


def _as_presentation(src):
    """把 Presentation / 字节 / 路径 统一成一个 Presentation（缺 python-pptx 抛 ImportError 由调用方降级）。"""
    from pptx import Presentation
    if hasattr(src, "slides"):
        return src
    if isinstance(src, (bytes, bytearray)):
        import io as _io
        return Presentation(_io.BytesIO(bytes(src)))
    return Presentation(str(src))
