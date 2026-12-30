# -*- coding: utf-8 -*-
"""图表族（2026-08-24 从 pptxgen.py 等价拆出·逐字节未动）：```chart 块规格解析（_parse_chart_spec/_extract_charts·
类型别名/元信息词表）、数值/类别解析（_chart_numbers/_split_cats/_combo_num_format）、柱线组合图嫁接（_graft_combo_line·
OOXML 级）、幻灯片切换效果（_apply_slide_transition）。品牌字体模块态经 `_g.`（from . import pptxgen）调用期读取——
环安全（函数内读、绝不顶格读）。pptxgen 原样再导出（渲染侧与既有测试访问面不变·零回归）。"""
import re

from . import pptxgen as _g  # 品牌西文字体（_ACTIVE_FONT_LATIN）调用期读·环安全（见模块 docstring）
# —— 原生可编辑图表（F1-1 原生路线增强·资产化）：把 ```chart 围栏块解析成结构化规格，渲成 python-pptx 原生图表
#    （柱状/条形/折线/饼/面积），在 PowerPoint 里可直接改数据、改色——与"确定性、可编辑、优雅降级"底座一致。
#    成品 Markdown 里的写法（提示词会教模型在有可成图的数值时这样写）：
#      ```chart
#      类型: 柱状图          # 柱状图(默认)/条形图/折线图/饼图/面积图/雷达图
#      标题: 季度营收对比     # 可选
#      类别: Q1, Q2, Q3, Q4  # 横轴分类（逗号/顿号分隔）
#      营收: 120, 180, 220, 260
#      利润: 30, 45, 60, 80
#      ```
#    也兼容「直销=45、渠道=30、线上=25」成对写法（自动当成一类一值的单系列，适合饼图/快速柱图）。
_CHART_TYPE_ALIAS = {
    "柱状图": "column", "柱图": "column", "纵向柱状图": "column", "簇状柱状图": "column", "直方图": "column",
    "column": "column", "col": "column", "columns": "column", "vbar": "column",
    "条形图": "bar", "横向条形图": "bar", "横条图": "bar", "横向柱状图": "bar", "bar": "bar", "hbar": "bar",
    "折线图": "line", "曲线图": "line", "趋势图": "line", "趋势": "line", "line": "line", "lines": "line",
    "饼图": "pie", "饼状图": "pie", "占比图": "pie", "份额图": "pie", "pie": "pie",
    "环形图": "doughnut", "圆环图": "doughnut", "甜甜圈图": "doughnut", "环图": "doughnut", "环状图": "doughnut",
    "doughnut": "doughnut", "donut": "doughnut",
    "面积图": "area", "区域图": "area", "area": "area",
    "堆积面积图": "stacked_area", "堆叠面积图": "stacked_area", "层叠面积图": "stacked_area",
    "stacked_area": "stacked_area", "stacked area": "stacked_area",
    "百分比堆积面积图": "stacked_area_100", "百分比面积图": "stacked_area_100", "占比面积图": "stacked_area_100", "构成面积图": "stacked_area_100",
    "雷达图": "radar", "蛛网图": "radar", "蜘蛛图": "radar", "能力图": "radar", "能力雷达图": "radar",
    "多维图": "radar", "多维对比图": "radar", "雷达": "radar", "radar": "radar", "spider": "radar",
    "堆积柱状图": "stacked_column", "堆叠柱状图": "stacked_column", "堆积柱图": "stacked_column", "层叠柱状图": "stacked_column",
    "stacked_column": "stacked_column", "stacked column": "stacked_column",
    "堆积条形图": "stacked_bar", "堆叠条形图": "stacked_bar", "堆积条图": "stacked_bar", "横向堆积图": "stacked_bar",
    "stacked_bar": "stacked_bar", "stacked bar": "stacked_bar",
    "百分比堆积柱状图": "stacked_column_100", "百分比堆积图": "stacked_column_100", "百分比堆积": "stacked_column_100",
    "占比堆积图": "stacked_column_100", "100%堆积柱状图": "stacked_column_100", "构成图": "stacked_column_100",
    "柱线组合图": "combo", "柱线组合": "combo", "柱线图": "combo", "组合图": "combo", "双轴图": "combo",
    "主次轴图": "combo", "双坐标轴图": "combo", "柱状折线组合图": "combo", "combo": "combo", "combination": "combo",
}
_CHART_META_TYPE = {"类型", "图表类型", "图表", "种类", "type", "chart"}
_CHART_META_TITLE = {"标题", "图表标题", "title", "name"}
_CHART_META_CATS = {"类别", "分类", "横轴", "维度", "项目", "x轴", "x", "categories", "category", "labels"}


def _chart_numbers(s: str) -> list:
    """从一行抽出所有数值（负号/小数支持；逗号/顿号当分隔；百分号/单位等后缀忽略）。"""
    out: list = []
    for tok in re.findall(r"[+\-]?\d+(?:\.\d+)?", (s or "").replace(",", " ").replace("，", " ")):
        try:
            out.append(float(tok))
        except ValueError:
            pass
    return out


def _split_cats(s: str) -> list:
    """把类别串按逗号/顿号/竖线/分号切成标签列表（去空）。"""
    parts = re.split(r"[,，、|/；;]+", (s or "").strip())
    return [p.strip() for p in parts if p.strip()]


def _combo_num_format(vals) -> str:
    """组合图次轴/折线的数字格式：全是 |v|≤1 的小数（如 0.12）→ 当百分比 `0%`（显示 12%）；否则原样 `General`。
    刻意只在「明显是小数比率」时才上百分号，避免把 10/25 这种整数误显示成 1000%/2500%（§安全：宁可朴素也不误导）。"""
    nums = [float(v) for v in (vals or [])]
    if nums and all(abs(v) <= 1.0 for v in nums):
        return "0%"
    return "General"


def _graft_combo_line(chart, name, vals, cats, line_hex, label_hex, axis_hex, font_name, num_fmt) -> bool:
    """把一条折线序列嫁接到已建好的柱状图上、挂到**次坐标轴（右轴）**——做成「柱+线双轴组合图」(F1-1)。
    python-pptx 无组合图高阶接口，故纯 OOXML 手术：plotArea 里 barChart 后插一个 lineChart（引用新建的次类别轴/次数值轴），
    再补一条右侧次数值轴 + 一条隐藏次类别轴。全程 try 包住，任何异常 → 返回 False，调用方退回普通簇状柱（绝不崩、不丢数据）。
    line_hex/label_hex/axis_hex 为 6 位十六进制；num_fmt 如 '0%' / 'General'。返回 True/False。"""
    try:
        from lxml import etree
        from xml.sax.saxutils import escape as _esc

        C = "http://schemas.openxmlformats.org/drawingml/2006/chart"

        def _q(tag):
            return "{%s}%s" % (C, tag)

        chart_el = chart._chartSpace.find(_q("chart"))
        plot = chart_el.find(_q("plotArea")) if chart_el is not None else None
        if plot is None:
            return False
        bar = plot.find(_q("barChart"))
        val_ax = plot.find(_q("valAx"))
        if bar is None or val_ax is None:
            return False
        order = len(bar.findall(_q("ser")))  # 折线序列排在已有柱序列之后
        sec_cat_id, sec_val_id = "910100001", "910100002"

        def _num(v):
            s = ("%.4f" % float(v)).rstrip("0").rstrip(".")
            return s if s not in ("", "-") else "0"

        n = len(cats)
        cats_pts = "".join('<c:pt idx="%d"><c:v>%s</c:v></c:pt>' % (i, _esc(str(c))) for i, c in enumerate(cats))
        val_pts = "".join('<c:pt idx="%d"><c:v>%s</c:v></c:pt>' % (i, _num(v)) for i, v in enumerate(vals))
        # 字体三通道（同 _set_font 口径）：latin 走西文字体（配了品牌西文时）、ea/cs 走中文字体——
        # 只写 a:latin 的话，折线标签/右轴里的中文会回落主题默认（宋体）。
        _fn = _esc(str(font_name))
        _lat = _esc(str(_g._ACTIVE_FONT_LATIN)) if _g._ACTIVE_FONT_LATIN else _fn
        _fonts3 = '<a:latin typeface="%s"/><a:ea typeface="%s"/><a:cs typeface="%s"/>' % (_lat, _fn, _fn)
        line_w = "28575"  # 2.25pt
        line_xml = (
            '<c:lineChart xmlns:c="%s" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            '<c:grouping val="standard"/><c:varyColors val="0"/>'
            '<c:ser><c:idx val="%d"/><c:order val="%d"/>'
            '<c:tx><c:strRef><c:f>Sheet1!$ZZ$1</c:f><c:strCache><c:ptCount val="1"/>'
            '<c:pt idx="0"><c:v>%s</c:v></c:pt></c:strCache></c:strRef></c:tx>'
            '<c:spPr><a:ln w="%s" cap="rnd"><a:solidFill><a:srgbClr val="%s"/></a:solidFill><a:round/></a:ln></c:spPr>'
            '<c:marker><c:symbol val="circle"/><c:size val="6"/>'
            '<c:spPr><a:solidFill><a:srgbClr val="%s"/></a:solidFill>'
            '<a:ln><a:solidFill><a:srgbClr val="%s"/></a:solidFill></a:ln></c:spPr></c:marker>'
            '<c:dLbls><c:numFmt formatCode="%s" sourceLinked="0"/>'
            '<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>'
            '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000" b="1">'
            '<a:solidFill><a:srgbClr val="%s"/></a:solidFill>%s</a:defRPr></a:pPr>'
            '<a:endParaRPr lang="zh-CN"/></a:p></c:txPr><c:dLblPos val="t"/>'
            '<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/>'
            '<c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>'
            '<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$%d</c:f><c:strCache><c:ptCount val="%d"/>%s</c:strCache></c:strRef></c:cat>'
            '<c:val><c:numRef><c:f>Sheet1!$ZZ$2:$ZZ$%d</c:f><c:numCache><c:formatCode>%s</c:formatCode>'
            '<c:ptCount val="%d"/>%s</c:numCache></c:numRef></c:val><c:smooth val="0"/></c:ser>'
            '<c:marker val="1"/><c:axId val="%s"/><c:axId val="%s"/></c:lineChart>'
        ) % (C, order, order, _esc(str(name)), line_w, line_hex, line_hex, line_hex,
             num_fmt, label_hex, _fonts3, n + 1, n, cats_pts, n + 1, num_fmt, n, val_pts,
             sec_cat_id, sec_val_id)

        sec_val_xml = (
            '<c:valAx xmlns:c="%s" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            '<c:axId val="%s"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>'
            '<c:axPos val="r"/><c:numFmt formatCode="%s" sourceLinked="0"/>'
            '<c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>'
            '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100">'
            '<a:solidFill><a:srgbClr val="%s"/></a:solidFill>%s</a:defRPr></a:pPr>'
            '<a:endParaRPr lang="zh-CN"/></a:p></c:txPr>'
            '<c:crossAx val="%s"/><c:crosses val="max"/></c:valAx>'
        ) % (C, sec_val_id, num_fmt, axis_hex, _fonts3, sec_cat_id)
        sec_cat_xml = (
            '<c:catAx xmlns:c="%s"><c:axId val="%s"/><c:scaling><c:orientation val="minMax"/></c:scaling>'
            '<c:delete val="1"/><c:axPos val="b"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/>'
            '<c:tickLblPos val="nextTo"/><c:crossAx val="%s"/></c:catAx>'
        ) % (C, sec_cat_id, sec_val_id)

        bar.addnext(etree.fromstring(line_xml))
        val_ax.addnext(etree.fromstring(sec_val_xml))
        val_ax.addnext(etree.fromstring(sec_cat_xml))
        return True
    except Exception:  # noqa: BLE001
        return False


def _apply_slide_transition(slide, kind="fade", speed="med") -> bool:
    """给单页加一个温和的「幻灯片切换动画」（基础动画，开发文档 4.4「原生可编辑生成（增强）」范围）——
    放映（F5）时翻到本页用淡入过渡，让整套演示更顺滑专业。**纯放映元数据，不影响任何静态排版、文字可编辑性与导出**。
    做法：纯 OOXML，在 `<p:sld>` 里**按 schema 顺序**（cSld, clrMapOvr, transition, timing…）插一个 `<p:transition>`。
    全程 try 包住——任何异常即跳过（该页就是无过渡的普通页，绝不崩、不动一字内容）；已有过渡则不重复加。返回 True/False。"""
    try:
        from lxml import etree

        P = "http://schemas.openxmlformats.org/presentationml/2006/main"

        def _p(tag):
            return "{%s}%s" % (P, tag)

        sld = slide._element  # CT_Slide(<p:sld>)
        if sld.find(_p("transition")) is not None:
            return True  # 已有过渡，不重复加
        inner = {
            "fade": "<p:fade/>",
            "push": '<p:push dir="l"/>',
            "wipe": '<p:wipe dir="l"/>',
            "cut": "<p:cut/>",
        }.get(kind, "<p:fade/>")
        tx = etree.fromstring('<p:transition xmlns:p="%s" spd="%s">%s</p:transition>' % (P, speed, inner))
        anchor = sld.find(_p("clrMapOvr"))  # schema 顺序：插在 clrMapOvr（无则 cSld）之后
        if anchor is None:
            anchor = sld.find(_p("cSld"))
        if anchor is not None:
            anchor.addnext(tx)
        else:
            sld.append(tx)
        return True
    except Exception:  # noqa: BLE001
        return False


def _parse_chart_spec(block: str):
    """把 ```chart 块体解析成 {type,title,cats,series}；解析不出有效系列 → None（调用方留原文兜底，绝不丢）。"""
    ctype = "column"
    ctitle = ""
    cats: list = []
    series: list = []   # [(name, [float,...])]
    pairs: list = []    # [(label, value)]：「a=1、b=2」成对写法兜底
    for ln in (block or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        ln = ln.strip()
        if not ln:
            continue
        m = re.match(r"^([^:：=]{1,24})[:：]\s*(.*)$", ln)
        if m and "=" not in m.group(1):
            key = m.group(1).strip()
            kl = key.lower()
            val = m.group(2).strip()
            if key in _CHART_META_TYPE or kl in _CHART_META_TYPE:
                ctype = _CHART_TYPE_ALIAS.get(val.strip(), _CHART_TYPE_ALIAS.get(val.strip().lower(), ctype))
                continue
            if key in _CHART_META_TITLE or kl in _CHART_META_TITLE:
                ctitle = val
                continue
            if key in _CHART_META_CATS or kl in _CHART_META_CATS:
                cats = _split_cats(val)
                continue
            vals = _chart_numbers(val)
            if vals:
                series.append((key, vals))   # 具名数据系列
                continue
        kvs = re.findall(r"([^=,，、;；]+?)\s*=\s*([+\-]?\d+(?:\.\d+)?)", ln)  # 「直销=45、渠道=30」每行可多对
        if kvs:
            for lbl, v in kvs:
                lbl = lbl.strip()
                if lbl:
                    pairs.append((lbl, float(v)))
    if not series and pairs:
        cats = [p[0] for p in pairs]
        series = [("数值", [p[1] for p in pairs])]
    if not series:
        return None
    # 多行「名称: 值」且每行只有一个值、又没显式写「类别:」→ 这是「逐项 label: 值」写法（饼图最常见、柱/条同理）：
    #   把各行的**名字当类别、值当数据**收成单系列；否则会被错当成 N 个「单值系列」——饼图只取第一组就塌成一个 100% 大饼、
    #   柱/条也挤成一个无名类别（#335 修：真渲那份年报的饼图就塌成了「1 / 100%」一个金圈）。**两道护栏防误伤**：
    #   ①有显式「类别:」或②任一系列是多值序列 → 那是正常多系列图、绝不动；只有「≥2 个全是单值的具名系列」才命中
    #   （单个单值系列＝单数据点，留给下面的默认索引，不动）。
    if not cats and len(series) >= 2 and all(len(v) == 1 for _, v in series):
        cats = [nm for nm, _ in series]
        series = [("数值", [v[0] for _, v in series])]
    if not cats:
        cats = [str(i + 1) for i in range(max(len(v) for _, v in series))]
    L = len(cats)
    series = [(nm, (list(vals) + [0.0] * L)[:L]) for nm, vals in series]  # 系列长度对齐类别数（短补0、长截断）
    if ctype in ("pie", "doughnut") and len(series) > 1:
        series = series[:1]  # 饼图/圆环图只画一组（构成占比，多系列收成第一组）
    return {"type": ctype, "title": ctitle, "cats": cats, "series": series}


def _extract_charts(md: str):
    """抽出 ```chart 围栏块 → 结构化图表规格（F1-1），原位留占位行 @@OWLAGENT_CHART_k@@。返回 (md2, charts)。
    无 ``` 立即早退；无闭合围栏不当图表（原样留）；解析失败则去围栏留内部文字（绝不静默丢，§5d）。"""
    if "```" not in md:
        return md, []
    lines = md.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out: list = []
    charts: list = []
    i, n = 0, len(lines)
    while i < n:
        s = lines[i].strip()
        mf = re.match(r"^`{3,}\s*([^\s`]+)", s)
        info = mf.group(1).strip().lower() if mf else ""
        if info in ("chart", "图表", "图", "graph", "diagram"):
            j = i + 1
            while j < n and not lines[j].strip().startswith("```"):
                j += 1
            if j >= n:
                out.append(lines[i])  # 无闭合围栏：不当图表，原样保留
                i += 1
                continue
            spec = _parse_chart_spec("\n".join(lines[i + 1:j]))
            if spec is not None:
                out.append(f"@@OWLAGENT_CHART_{len(charts)}@@")
                charts.append(spec)
            else:
                out.extend(lines[i + 1:j])  # 解析失败：去围栏、留内部文字给正常管线
            i = j + 1
            continue
        out.append(lines[i])
        i += 1
    return "\n".join(out), charts
