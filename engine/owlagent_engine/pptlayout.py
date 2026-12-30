# -*- coding: utf-8 -*-
"""把成品 .pptx 字节反读成「版面清单」——供「PPT·在线编辑」前端做**所见即所得**的实时预览与缩略图。

设计要点（净室自研，不参照任何第三方产品的命名与代码）：
  · **零侵入**：只读取 python-pptx 已生成好的 Presentation，绝不改动 pptxgen 的任何渲染逻辑（零回归）。
    引擎那 60+ 种版式最终都落成一堆带绝对坐标(EMU)的 shape，这里统一按 shape 反读几何 + 样式 + 文字 + 图片，
    因此**新版式自动被覆盖**、无需在这里逐一适配。
  · **坐标即真相**：每个元素的 x/y/w/h 是引擎排版后的真实 EMU 坐标，前端换算成百分比绝对定位即可与最终 PPT 几何一致。
  · **颜色即最终**：反读到的是经主题/品牌色决议后的最终 hex，前端直接用，无需再懂主题逻辑。
  · **防御式**：任何单个 shape 反读失败都只跳过它、绝不连累整页（§5d 绝不因一处异常丢掉整页预览）。

输出结构（全部长度单位为 EMU 整数，颜色为不带 # 的 6 位 hex）：
  {"w": 12192000, "h": 6858000, "pages": [ {"bg": <背景>, "shapes": [ <元素>… ]}, … ]}
  背景 bg：{"kind":"solid","color":"RRGGBB"} | {"kind":"gradient","stops":[{"pos":0.0,"color":"RRGGBB"},…],"angle":度}
           | {"kind":"none"}
  元素 shapes[]（均带 x,y,w,h）：
    文本 {"kind":"text","align","anchor","paras":[{"align","runs":[{"t","sz"(pt),"bold","color"}]}],
          "margins":{"l","r","t","b"}(EMU 内边距),"wrap":bool(是否自动换行)}
          （margins/wrap＝文本框真实排版参数：tight 窄框内边距为 0、wrap=False 的徽标不换行；前端据此设 padding/white-space，
            否则套默认留白会把「01」这类两位数编号挤成上下两行——必须忠实反读才能与成品一字不差。）
    形状 {"kind":"shape","geom":"rect|round|oval|donut|blockArc","fill":"hex"|null,"alpha":0-100,
          "grad":{"stops":[{"pos":0-1,"color":"hex","alpha":0-100}],"angle":度}|null,"radius":0-1,
          "line":{"color":"hex","w":pt}|null,"arc":{…圆环/扇环时}|缺,"paras":[…同上，形状内含文字时]}
          （渐变遮罩由逐档 alpha 定义，故 grad.stops 必带每档透明度，前端按 rgba 逐档铺；忽略 alpha 会把透明遮罩误画成实色块。
           geom=donut 时 arc={"hole":孔径比0-1}；geom=blockArc 时 arc={"start":起角°,"end":止角°,"hole":孔径比}——
           OOXML 角度约定东=0°、顺时针；前端据此画精确圆环/扇环，绝不再拍平成方块，与成品分毫不差。）
    图片 {"kind":"image","data":"data:image/…;base64,…","crop":{"l","r","t","b"}}
    表格 {"kind":"table","rows":[["单元格文本",…],…],"fills":[[ "hex"|null,…],…]}
    图表 {"kind":"chart","ctype":"column|bar|line|area|pie|doughnut|radar…","cats":[…],"series":[{"name","vals":[…]}],
          "colors":["hex",…]|缺}
          （ctype 规整成干净类型名，前端按型分画；colors＝成品每系列/每切片的真实颜色，前端照它上色、与导出分毫不差；
           读不出颜色则不挂 colors、前端回落默认色。）
    连线 {"kind":"line","x1","y1","x2","y2"(绝对 EMU 两端),"arrow":bool,"line":{"color":"hex"|null,"w":pt|null}|null}
          （辐射细线/循环带箭头连线/组织架构母线/时间线轴等；几何真相＝两端 x1..y2，另带 x/y/w/h 包围盒使字段齐整。）
    多边形 {"kind":"poly","pts":[[x,y],…](绝对 EMU 顶点),"fill":"hex"|null,"alpha":0-100,"line":{"color","w"}|null}
          （漏斗/金字塔梯形等 freeform；带 x/y/w/h 包围盒，形状由 pts 精确定义。）
"""
from __future__ import annotations

import base64
import io


def _hexstr(rgb) -> str | None:
    """RGBColor / 其它 → 'RRGGBB'；取不到返回 None（绝不抛）。"""
    try:
        s = str(rgb).strip().upper()
    except Exception:  # noqa: BLE001
        return None
    if len(s) == 6 and all(c in "0123456789ABCDEF" for c in s):
        return s
    return None


def _emu(v) -> int:
    try:
        return int(v)
    except Exception:  # noqa: BLE001
        return 0


def _align_name(a) -> str:
    # PP_ALIGN: LEFT=1 CENTER=2 RIGHT=3 JUSTIFY=4 …
    try:
        v = int(a)
    except Exception:  # noqa: BLE001
        return "left"
    return {1: "left", 2: "center", 3: "right", 4: "justify"}.get(v, "left")


def _anchor_name(a) -> str:
    # MSO_ANCHOR: TOP=1 MIDDLE=3 BOTTOM=4
    try:
        v = int(a)
    except Exception:  # noqa: BLE001
        return "top"
    return {1: "top", 3: "middle", 4: "bottom"}.get(v, "top")


def _qn(tag):
    from pptx.oxml.ns import qn
    return qn(tag)


def _read_alpha(shape) -> int:
    """从 spPr/solidFill/srgbClr/alpha 读不透明度（0~100）；没写 alpha ＝ 完全不透明 100。"""
    try:
        spPr = shape._element.spPr
        sf = spPr.find(_qn("a:solidFill"))
        if sf is None:
            return 100
        srgb = sf.find(_qn("a:srgbClr"))
        if srgb is None:
            return 100
        al = srgb.find(_qn("a:alpha"))
        if al is None:
            return 100
        return max(0, min(100, int(round(int(al.get("val")) / 1000.0))))
    except Exception:  # noqa: BLE001
        return 100


def _read_text_meta(text_frame):
    """文本框「内边距(EMU) + 是否自动换行」——预览必须照它排版才能与成品一字不差。
    引擎给目录大编号/徽标数字用 tight（清零内边距）＋窄框（宽≈1.45×字号，两位数刚好一行放下）；
    预览若一律套 PowerPoint 默认留白(0.1\"/0.05\")，窄框会被挤到不够宽 → 「01」被拆成上下两行（用户 2026-07-09 真机截图）。
    故这里忠实反读每个文本框的真实边距与 wrap，前端据此设 padding / white-space，tight 窄框内边距＝0 → 两位数不再换行。
    返回：({"l","r","t","b"} EMU, wrap:bool)。读不到 → PowerPoint 默认边距 + 换行开（与旧行为一致，零回归）。"""
    m = {"l": 91440, "r": 91440, "t": 45720, "b": 45720}  # PowerPoint 默认：左右 0.1\"、上下 0.05\"
    wrap = True
    try:
        for k, attr in (("l", "margin_left"), ("r", "margin_right"),
                        ("t", "margin_top"), ("b", "margin_bottom")):
            v = getattr(text_frame, attr, None)
            if v is not None:
                m[k] = max(0, _emu(v))
    except Exception:  # noqa: BLE001
        pass
    try:
        if text_frame.word_wrap is False:   # None＝继承(默认换行)、True＝换行、False＝不换行
            wrap = False
    except Exception:  # noqa: BLE001
        pass
    return m, wrap


def _run_font(r):
    """反读单个 run 的真实字体名——优先东亚字体(a:ea，中文字形所在)，次西文(a:latin)，再 run.font.name。
    引擎 _set_font 给每个 run 都显式写了 a:ea/a:latin/a:cs typeface（默认微软雅黑 Light / 品牌启用时＝品牌字体），
    预览若不反读它、一律套写死的常规雅黑，就会比成品粗、且品牌字体整个丢掉（用户 2026-07-09「字体也没统一」）。
    取不到 → None（前端回落默认字体栈，逐字节零回归）。"""
    try:
        rPr = r._r.find(_qn("a:rPr"))
    except Exception:  # noqa: BLE001
        rPr = None
    if rPr is not None:
        for tag in ("a:ea", "a:latin", "a:cs"):  # 中文优先：反读的是中文正文/标题，a:ea 才是真身
            try:
                el = rPr.find(_qn(tag))
                if el is not None:
                    face = (el.get("typeface") or "").strip()
                    if face:
                        return face
            except Exception:  # noqa: BLE001
                pass
    try:
        nm = (r.font.name or "").strip()
        if nm:
            return nm
    except Exception:  # noqa: BLE001
        pass
    return None


def _read_runs(text_frame):
    """text_frame → paras:[{align, ls?/lsPt?, runs:[{t,sz,bold,color,font?}]}]（忠实反读每段每 run 的样式）。
    font＝该 run 真实字体名（反读到才带；预览据此渲染，与成品字体一模一样）。
    ls＝行距倍数、lsPt＝固定行距磅值（读到才带；预览据此还原真实行距，不再写死）。"""
    paras = []
    try:
        for p in text_frame.paragraphs:
            runs = []
            for r in p.runs:
                t = r.text or ""
                if not t:
                    continue
                sz = None
                try:
                    sz = r.font.size.pt if r.font.size is not None else None
                except Exception:  # noqa: BLE001
                    sz = None
                col = None
                try:
                    col = _hexstr(r.font.color.rgb)
                except Exception:  # noqa: BLE001
                    col = None
                d = {"t": t, "sz": sz, "bold": bool(r.font.bold), "color": col}
                fnt = _run_font(r)
                if fnt:  # 反读到真实字体才带出（没带＝前端回落默认字体栈，零回归）
                    d["font"] = fnt
                runs.append(d)
            if runs:
                pd = {"align": _align_name(p.alignment), "runs": runs}
                # 忠实反读该段行距：倍数走 ls（float），固定磅值走 lsPt；读不出就不带（前端回落自然行距）
                try:
                    ls = p.line_spacing
                    if ls is not None:
                        if isinstance(ls, float):
                            pd["ls"] = ls
                        else:
                            try:
                                pd["lsPt"] = float(ls.pt)
                            except Exception:  # noqa: BLE001
                                pass
                except Exception:  # noqa: BLE001
                    pass
                paras.append(pd)
    except Exception:  # noqa: BLE001
        pass
    return paras


def _read_gradient(fill):
    """fill(GRADIENT) → {"stops":[{pos,color}],"angle":度}；读不出返回 None。"""
    try:
        stops = []
        for gs in fill.gradient_stops:
            c = _hexstr(gs.color.rgb)
            stops.append({"pos": float(getattr(gs, "position", 0.0) or 0.0), "color": c or "1B3658"})
        if not stops:
            return None
        ang = None
        try:
            ang = float(fill.gradient_angle)
        except Exception:  # noqa: BLE001
            ang = 60.0
        return {"stops": stops, "angle": ang}
    except Exception:  # noqa: BLE001
        return None


def _read_gradfill_xml(spPr):
    """从 shape 的 spPr/a:gradFill 读带**逐档透明度**的渐变：{"stops":[{pos,color,alpha}],"angle":度}；读不出 None。
    add_fade / add_overlay 系遮罩用逐档 alpha 定义（颜色常全同、只透明度在变），忽略 alpha 会把透明遮罩误画成实色块，故必须连 alpha 一起读。"""
    try:
        grad = spPr.find(_qn("a:gradFill"))
        if grad is None:
            return None
        gsLst = grad.find(_qn("a:gsLst"))
        if gsLst is None:
            return None
        stops = []
        for gs in gsLst.findall(_qn("a:gs")):
            try:
                pos = int(gs.get("pos", "0")) / 100000.0
            except Exception:  # noqa: BLE001
                pos = 0.0
            srgb = gs.find(_qn("a:srgbClr"))
            color = None
            alpha = 100
            if srgb is not None:
                v = srgb.get("val")
                color = v.upper() if v else None
                al = srgb.find(_qn("a:alpha"))
                if al is not None:
                    try:
                        alpha = max(0, min(100, int(round(int(al.get("val")) / 1000.0))))
                    except Exception:  # noqa: BLE001
                        alpha = 100
            stops.append({"pos": max(0.0, min(1.0, pos)), "color": color or "1B3658", "alpha": alpha})
        if not stops:
            return None
        ang = 90.0
        lin = grad.find(_qn("a:lin"))
        if lin is not None and lin.get("ang") is not None:
            try:
                ang = (int(lin.get("ang")) / 60000.0) % 360.0
            except Exception:  # noqa: BLE001
                ang = 90.0
        return {"stops": stops, "angle": ang}
    except Exception:  # noqa: BLE001
        return None


def _read_bg(slide):
    """页背景：纯色 / 渐变 / 无。"""
    try:
        fill = slide.background.fill
        ftype = int(fill.type) if fill.type is not None else None
    except Exception:  # noqa: BLE001
        return {"kind": "none"}
    try:
        if ftype == 1:  # SOLID
            c = _hexstr(fill.fore_color.rgb)
            return {"kind": "solid", "color": c} if c else {"kind": "none"}
        if ftype == 3:  # GRADIENT
            g = _read_gradient(fill)
            if g:
                return {"kind": "gradient", **g}
    except Exception:  # noqa: BLE001
        pass
    return {"kind": "none"}


def _geom_of(shape) -> str:
    """AUTO_SHAPE 的几何：圆角矩形 / 椭圆 / 圆环(donut) / 扇环(blockArc) / 多边形·箭头族 / 直角矩形（认不出按直角矩形）。
    圆环、扇环用于仪表盘进度弧、同心圈层等版式——认出来后预览才能精确画环，绝不再拍平成方块。
    多边形·箭头族（菱形/六角/八角/五角星/五边形/人字/上下右向箭头/凹口右向箭头/圆匾）用于流程/对比/痛点对策/榜单等版式——
    认出来后预览才能画成真形状，绝不再拍平成正方形框（用户 2026-07-11：对比·痛点对策的箭头被画成两个正方形框）。"""
    try:
        from pptx.enum.shapes import MSO_SHAPE
        ast = shape.auto_shape_type
        # —— 圆/环族（已有：预览走 SVG 精确画环）——
        if ast == MSO_SHAPE.OVAL:
            return "oval"
        if ast == MSO_SHAPE.DONUT:
            return "donut"
        if ast == MSO_SHAPE.BLOCK_ARC:
            return "blockArc"
        if ast == MSO_SHAPE.ROUNDED_RECTANGLE:
            return "round"
        # —— 上两角圆角矩形（列头帽檐）：预览走 CSS 圆角（只圆上两角）——
        if ast == MSO_SHAPE.ROUND_2_SAME_RECTANGLE:
            return "round2top"
        # —— 多边形族（预览走 SVG polygon，随框拉伸、描边不缩放）——
        if ast == MSO_SHAPE.DIAMOND:
            return "diamond"
        if ast == MSO_SHAPE.HEXAGON:
            return "hexagon"
        if ast == MSO_SHAPE.OCTAGON:
            return "octagon"
        if ast == MSO_SHAPE.PENTAGON:
            return "pentagon"          # 人字流程首块（右尖五边形）
        if ast == MSO_SHAPE.CHEVRON:
            return "chevron"           # 人字流程中/末块（左凹右尖）
        if ast == MSO_SHAPE.STAR_5_POINT:
            return "star5"
        if ast == MSO_SHAPE.PLAQUE:
            return "plaque"            # 圆匾（四角内凹）
        # —— 箭头族（预览走 SVG polygon）——
        if ast == MSO_SHAPE.RIGHT_ARROW:
            return "rightArrow"
        if ast == MSO_SHAPE.NOTCHED_RIGHT_ARROW:
            return "notchedRightArrow"  # 凹口右向箭头（痛点→对策的连接箭头）
        if ast == MSO_SHAPE.UP_ARROW:
            return "upArrow"
        if ast == MSO_SHAPE.DOWN_ARROW:
            return "downArrow"
    except Exception:  # noqa: BLE001
        pass
    return "rect"


def _read_arc(shape, geom):
    """圆环/扇环的几何参数（供预览精确画环，绝不再拍平成方块）：
       donut    → {hole}          孔径比＝内径/外径，由环厚 adj[0] 反推：hole = 1 − 2·thick；
       blockArc → {start,end,hole} 起止角＝adj[0..1] ÷ 0.6（度·OOXML 约定东=0°、顺时针）；孔径 = 1 − 2·adj[2]。
       与 pptxgen 的正向编码严格互逆（round-trip 恒等·已实测）；外部 PPT 未显式设 adj 时按 python-pptx
       预设默认反读（donut 默认孔 0.5、blockArc 默认半环）；任何异常优雅退化返回 None，绝不崩。"""
    def _clamp(v, lo, hi):
        try:
            v = float(v)
        except Exception:  # noqa: BLE001
            return None
        return lo if v < lo else (hi if v > hi else v)

    try:
        adj = shape.adjustments
    except Exception:  # noqa: BLE001
        return None
    if geom == "donut":
        try:
            thick = float(adj[0])
        except Exception:  # noqa: BLE001
            thick = 0.25
        hole = _clamp(1.0 - 2.0 * thick, 0.0, 0.98)
        return {"hole": round(hole, 4)} if hole is not None else None
    if geom == "blockArc":
        try:
            start = float(adj[0]) / 0.6
        except Exception:  # noqa: BLE001
            start = -90.0
        try:
            end = float(adj[1]) / 0.6
        except Exception:  # noqa: BLE001
            end = 0.0
        try:
            thick = float(adj[2])
        except Exception:  # noqa: BLE001
            thick = 0.25
        hole = _clamp(1.0 - 2.0 * thick, 0.0, 0.98)
        return {"start": round(start, 2), "end": round(end, 2), "hole": round(hole if hole is not None else 0.5, 4)}
    return None


def _read_line(shape):
    """描边：{color,w(pt)}；无描边返回 None。"""
    try:
        ln = shape.line
        c = None
        try:
            c = _hexstr(ln.color.rgb)
        except Exception:  # noqa: BLE001
            c = None
        w = None
        try:
            w = ln.width.pt if ln.width is not None else None
        except Exception:  # noqa: BLE001
            w = None
        if c or w:
            return {"color": c, "w": w}
    except Exception:  # noqa: BLE001
        pass
    return None


def _read_radius(shape):
    try:
        return float(shape.adjustments[0])
    except Exception:  # noqa: BLE001
        return None


def _connector_endpoints(shape):
    """直连接线（add_connector 生成的 cxnSp）→ (x1,y1,x2,y2) 绝对 EMU。
    python-pptx 把两端存成「包围盒(off/ext) + flipH/flipV」：无翻转＝左上→右下"\"，单翻转＝左下→右上"/"，
    双翻转＝右下→左上（同"\"、只反向，作为线看等价）。据此从包围盒 + 翻转标志精确还原两端。"""
    x, y = _emu(shape.left), _emu(shape.top)
    w, h = _emu(shape.width), _emu(shape.height)
    flipH = flipV = False
    try:
        xfrm = shape._element.spPr.find(_qn("a:xfrm"))
        if xfrm is not None:
            flipH = str(xfrm.get("flipH") or "").lower() in ("1", "true")
            flipV = str(xfrm.get("flipV") or "").lower() in ("1", "true")
    except Exception:  # noqa: BLE001
        pass
    if flipH != flipV:                       # "/" 对角线（单向翻转）
        return x, y + h, x + w, y
    return x, y, x + w, y + h                 # "\" 对角线（无翻转 / 双翻转）


def _connector_has_arrow(shape) -> bool:
    """连线是否带箭头（描边挂了 a:tailEnd / a:headEnd）——循环版式的带向连线靠它标方向。"""
    try:
        ln = shape._element.spPr.find(_qn("a:ln"))
        if ln is None:
            return False
        return ln.find(_qn("a:tailEnd")) is not None or ln.find(_qn("a:headEnd")) is not None
    except Exception:  # noqa: BLE001
        return False


def _read_freeform(shape):
    """自由曲线（build_freeform 生成的 custGeom）→ 绝对 EMU 多边形顶点 [[x,y],…]；读不出/顶点不足返回 None。
    路径坐标是「以包围盒左上为原点、量纲＝path 声明的 w/h」的局部坐标，按 off + pt/path*ext 映射回绝对 EMU
    （漏斗/金字塔梯形是直线段多边形，只认 moveTo/lnTo；曲线段等其它节点跳过，绝不臆造）。"""
    try:
        spPr = shape._element.spPr
        cust = spPr.find(_qn("a:custGeom"))
        if cust is None:
            return None
        pathLst = cust.find(_qn("a:pathLst"))
        if pathLst is None:
            return None
        path = pathLst.find(_qn("a:path"))
        if path is None:
            return None
        try:
            pw = int(path.get("w") or 0)
            ph = int(path.get("h") or 0)
        except Exception:  # noqa: BLE001
            pw = ph = 0
        ox, oy = _emu(shape.left), _emu(shape.top)
        ex, ey = _emu(shape.width), _emu(shape.height)

        def mapx(lx):
            v = int(lx)
            return ox + (v * ex // pw if pw else v)

        def mapy(ly):
            v = int(ly)
            return oy + (v * ey // ph if ph else v)

        pts = []
        for node in path:                    # moveTo / lnTo …（按文档顺序）
            tag = node.tag
            if tag in (_qn("a:moveTo"), _qn("a:lnTo")):
                pt = node.find(_qn("a:pt"))
                if pt is not None and pt.get("x") is not None and pt.get("y") is not None:
                    pts.append([mapx(pt.get("x")), mapy(pt.get("y"))])
        if len(pts) < 3:
            return None
        return pts
    except Exception:  # noqa: BLE001
        return None


# PP_ALIGN 数值 → CSS text-align（1=左 2=中 3=右 4/5/6/7=两端类）；未知/未设＝None（前端回落默认）。
_ALIGN_MAP = {1: "left", 2: "center", 3: "right", 4: "justify", 5: "justify", 6: "justify", 7: "justify"}


def _align_name(a):
    """把段落对齐枚举安全映射成 'left'/'center'/'right'/'justify'；拿不到就 None（绝不猜）。"""
    if a is None:
        return None
    try:
        return _ALIGN_MAP.get(int(a))
    except Exception:  # noqa: BLE001
        return None


def _cell_style(cell):
    """如实反读一个表格单元格的文字样式：取首段首个 run 的字号(pt)/对齐/颜色(hex)/粗细，
    供前端 1:1 渲染表格（成品字号随列数自适应、全列居中含首列、表头白正文主题色）。
    读不到的项就省略、绝不编造；整个单元格都没有可反读样式则返回 None。"""
    color = sz = align = bold = None
    try:
        tf = cell.text_frame
        paras = tf.paragraphs
        if paras:
            para = paras[0]
            align = _align_name(getattr(para, "alignment", None))
            runs = para.runs
            if runs:
                r = runs[0]
                try:
                    if r.font.size is not None:
                        sz = float(r.font.size.pt)
                except Exception:  # noqa: BLE001
                    sz = None
                try:
                    b = r.font.bold
                    if b is not None:
                        bold = bool(b)
                except Exception:  # noqa: BLE001
                    bold = None
                try:
                    hexc = _hexstr(r.font.color.rgb)
                    if hexc:
                        color = hexc
                except Exception:  # noqa: BLE001 主题色/继承色取不到 rgb，如实留空
                    color = None
    except Exception:  # noqa: BLE001
        return None
    out = {}
    if color:
        out["color"] = color
    if sz:
        out["sz"] = sz
    if align:
        out["align"] = align
    if bold is not None:
        out["bold"] = bold
    return out or None


def _read_table(shape):
    rows, fills, styles = [], [], []
    try:
        tbl = shape.table
        for row in tbl.rows:
            rcells, rfills, rstyles = [], [], []
            for cell in row.cells:
                rcells.append(cell.text or "")
                fc = None
                try:
                    if int(cell.fill.type) == 1:
                        fc = _hexstr(cell.fill.fore_color.rgb)
                except Exception:  # noqa: BLE001
                    fc = None
                rfills.append(fc)
                rstyles.append(_cell_style(cell))
            rows.append(rcells)
            fills.append(rfills)
            styles.append(rstyles)
    except Exception:  # noqa: BLE001
        return None
    if not rows:
        return None
    out = {"rows": rows, "fills": fills}
    # 列宽反读：成品表格三列常是不等宽（如 17.9%/48.5%/33.7%），预览若按等宽平分，会把每一格文字都挪位、
    # 连折行位置都变——故把每列真实宽度（归一成占比）读出来，前端用 <colgroup> 精确还原列宽。
    # 读不出 / 列数对不上（合并单元格等）就不挂，前端回落等宽，零回归。
    try:
        widths = [int(c.width) for c in tbl.columns]
        tot = sum(w for w in widths if w and w > 0)
        if tot > 0 and len(widths) == len(rows[0]):
            out["cols"] = [round(max(0, w) / tot, 5) for w in widths]
    except Exception:  # noqa: BLE001
        pass
    # 有任一单元格反读出了样式才挂 styles（无样式的表格保持旧结构、零回归）。
    if any(any(s for s in rs) for rs in styles):
        out["styles"] = styles
    return out


def _read_chart(shape):
    try:
        ch = shape.chart
        cats = []
        try:
            cats = [str(c) for c in ch.plots[0].categories]
        except Exception:  # noqa: BLE001
            cats = []
        series = []
        for s in ch.series:
            try:
                vals = [float(v) if v is not None else 0.0 for v in s.values]
            except Exception:  # noqa: BLE001
                vals = []
            try:
                nm = s.name or ""
            except Exception:  # noqa: BLE001
                nm = ""
            series.append({"name": nm, "vals": vals})
        # ctype：规整成前端认得的干净类型名（doughnut/pie/bar/line/area/radar/column…），
        # 复用 pptxgen 的枚举归一逻辑（DRY，同一份映射只留一处），认不出回 column。
        # 旧实现直接 str(ch.chart_type) 会给出 "COLUMN_CLUSTERED (51)" 之类原始枚举字符串，
        # 前端认不出、于是不管什么图都当柱状画——保真度第一处病根就在这。
        ctype = "column"
        try:
            from .pptxgen import _pptx_chart_type_name
            ctype = _pptx_chart_type_name(ch.chart_type)
        except Exception:  # noqa: BLE001
            try:
                ctype = str(ch.chart_type)
            except Exception:  # noqa: BLE001
                ctype = "column"
        # 颜色回读：成品图表每个系列/切片的颜色都是引擎按主题显式上的（见 pptxgen 调色板 palette），
        # 直读时把真实颜色读回来，前端就能和成品分毫不差地上色（不再各自硬编一套会撞色的调色板）。
        # 语义随图型：饼/圆环＝逐「切片」（第一系列每个数据点，与类别一一对应）；折线/雷达＝每系列「描边色」；
        # 柱/条/面积等＝每系列「填充色」——与 pptxgen 上色处一一对应。
        # 读不出（主题色/无填充/任何异常）→ 该项留空串，前端对空位回落自己的默认色（§5d 防御式·零回归）。
        def _rgb_hex(color_fmt):
            try:
                rgb = color_fmt.rgb
                if rgb is None:
                    return ""
                return "#" + str(rgb)
            except Exception:  # noqa: BLE001
                return ""
        colors = []
        try:
            if ctype in ("pie", "doughnut"):
                for pt in ch.series[0].points:
                    colors.append(_rgb_hex(pt.format.fill.fore_color))
            elif ctype in ("line", "radar"):
                for ser in ch.series:
                    colors.append(_rgb_hex(ser.format.line.color))
            else:
                for ser in ch.series:
                    colors.append(_rgb_hex(ser.format.fill.fore_color))
        except Exception:  # noqa: BLE001
            colors = []
        out = {"ctype": ctype, "cats": cats, "series": series}
        if any(c for c in colors):  # 至少读到一个真色才挂 colors（全空则不挂、前端回落默认）
            out["colors"] = colors
        # 数值轴刻度（引擎已钉死 min/max/步长）→ 前端据此画与导出完全一致的刻度线与刻度值；
        # 读不出（老数据未钉轴/饼图无轴）就不挂，前端回落自算好看刻度（§5d 防御式·零回归）。
        try:
            vax = ch.value_axis
            amin = vax.minimum_scale
            amax = vax.maximum_scale
            aunit = vax.major_unit
            if amin is not None and amax is not None and aunit and float(amax) > float(amin):
                pct = False
                try:
                    pct = "%" in (vax.tick_labels.number_format or "")
                except Exception:  # noqa: BLE001
                    pct = False
                out["axis"] = {"min": float(amin), "max": float(amax),
                               "unit": float(aunit), "pct": bool(pct)}
        except Exception:  # noqa: BLE001
            pass
        # 轴装饰真实颜色（网格线/数值刻度文字/类别标签文字）→ 前端用成品同色：
        # 雷达/网格线不再写死白色（那在 9 款浅色主题上根本看不见，是老 bug），彻底随主题走。
        try:
            g = _rgb_hex(ch.value_axis.major_gridlines.format.line.color)
            if g:
                out["gridColor"] = g
        except Exception:  # noqa: BLE001
            pass
        try:
            ac = _rgb_hex(ch.value_axis.tick_labels.font.color)
            if ac:
                out["axisColor"] = ac
        except Exception:  # noqa: BLE001
            pass
        try:
            cc = _rgb_hex(ch.category_axis.tick_labels.font.color)
            if cc:
                out["catColor"] = cc
        except Exception:  # noqa: BLE001
            pass
        # 数据标签文字色（主要针对饼/圆环切片上的「类别名＋百分比」标签）：成品按主题显式上色（深底白字/浅底深字），
        # 把这个真实标签色读回来，前端就照成品色画——绝不再写死白字（浅色主题上白标签会「白字压浅片」看不见，是老 bug，
        # 与轴/类别/表格数据行「浅底不再回落白字」同一族修复）。读不出（无数据标签/主题默认色/任何异常）→ 不挂，
        # 前端按底色明暗自适应回落（§5d 防御式·零回归）。饼图无轴故 catColor 缺席，正靠这条把切片标签色补齐。
        try:
            dlc = _rgb_hex(ch.plots[0].data_labels.font.color)
            if dlc:
                out["dlblColor"] = dlc
        except Exception:  # noqa: BLE001
            pass
        # 图例：成品对多系列/组合图在（默认底部）出图例——把「有没有图例＋位置」读回来，
        # 前端据此补一条图例带（系列名+色块），与导出一致；单系列成品无图例故不挂（前端不画·零回归）。
        # 读不出/无图例／任何异常→不挂 legend（§5d 防御式）。位置按枚举名映射成短码，认不出就当底部。
        try:
            if ch.has_legend:
                _nm = str(getattr(ch.legend.position, "name", "") or "").upper()
                out["legend"] = {"BOTTOM": "b", "TOP": "t", "RIGHT": "r",
                                 "LEFT": "l", "CORNER": "tr"}.get(_nm, "b")
        except Exception:  # noqa: BLE001
            pass
        return out
    except Exception:  # noqa: BLE001
        return None


# —— 预览用图片瘦身 ——
# 成品 PPT 里的背景大图常是 1600px+ 的整幅照片，而「在线编辑」的放大预览最宽也就 ~720px、缩略图才 150px——
# 直读时若把每张原图整幅塞进版面清单，一份 31 页的成品能滚到 ~69MB JSON（几十张全分辨率图），
# 后端单行缓冲扫描退化 + 前端解析并一次性解码几十张大图 → 预览「一直卡在正在生成」。
# 故直读时把每张图缩到预览分辨率并重压（不透明走 JPEG、带透明走 PNG），负载可从数十 MB 砍到 ~2MB，
# 预览照样清晰、背景照样在位（等比缩放不改 crop 的相对比例，几何分毫不差）。
# 缺 Pillow / 出任何岔子 → 原图原样返回（§5d 防御式·零回归）；导出成品那条路不经此函数、仍是全分辨率。
_PREVIEW_IMG_MAXDIM = 900   # 预览图最长边上限(px)：稳压在放大预览最宽 720px 之上、保清晰
_PREVIEW_JPEG_Q = 72        # 不透明图重压质量（肉眼无损、体积大降）


def _downscale_for_preview(blob: bytes, content_type: str):
    """(原图字节, content_type) → (瘦身后字节, 对应 content_type)。已够小/带透明/任何异常都稳妥回退，绝不连累预览。"""
    try:
        from PIL import Image
    except Exception:  # noqa: BLE001
        return blob, content_type  # 没装 Pillow：原图原样（与改动前完全一致·零回归）
    try:
        im = Image.open(io.BytesIO(blob))
        im.load()
        w, h = im.size
        longest = max(int(w), int(h))
        scale = (float(_PREVIEW_IMG_MAXDIM) / float(longest)) if longest > 0 else 1.0
        if scale < 1.0:
            im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
        has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
        out = io.BytesIO()
        if has_alpha:
            im.convert("RGBA").save(out, format="PNG", optimize=True)
            new_ct = "image/png"
        else:
            im.convert("RGB").save(out, format="JPEG", quality=_PREVIEW_JPEG_Q)
            new_ct = "image/jpeg"
        enc = out.getvalue()
        if not enc or len(enc) >= len(blob):
            return blob, content_type  # 没更小（多为小图标/已压得很紧）就用原图、别白搭
        return enc, new_ct
    except Exception:  # noqa: BLE001
        return blob, content_type


def _read_image(shape):
    try:
        blob = shape.image.blob
        ct = shape.image.content_type or "image/png"
        blob, ct = _downscale_for_preview(blob, ct)  # 预览瘦身（导出不经此路、仍全分辨率）
        b64 = base64.b64encode(blob).decode("ascii")
        crop = {
            "l": float(getattr(shape, "crop_left", 0.0) or 0.0),
            "r": float(getattr(shape, "crop_right", 0.0) or 0.0),
            "t": float(getattr(shape, "crop_top", 0.0) or 0.0),
            "b": float(getattr(shape, "crop_bottom", 0.0) or 0.0),
        }
        return {"data": "data:%s;base64,%s" % (ct, b64), "crop": crop}
    except Exception:  # noqa: BLE001
        return None


# 出身记号白名单：渲染时 add_text(name="owl:title"/"owl:takeaway"/"owl:cover_title"/"owl:cover_subtitle"/"owl:bullet:{k}")
# 盖章，回读时只认这几个已知语义，认不出的一律当没盖（绝不把陌生 shape.name 塞进 src 污染前端「点哪改哪」的映射）。
# cover_title/cover_subtitle＝封面大标题/副标题（写回**整份** PPT 的 title/subtitle，非某内容页字段）——封面是在线编辑的
# 默认落点页，不盖它「点封面没反应」（用户 2026-07-10 真机反馈的根因）。
_OWL_SRC_TOKENS = ("title", "takeaway", "cover_title", "cover_subtitle")


def _src_of(shape):
    """从 shape.name 还原「这文字框是谁」：'owl:title'→'title'、'owl:takeaway'→'takeaway'、
    'owl:bullet:{k}'→'bullet:{k}'（k＝源大纲该页第几条要点·0基·随内容拆页也带绝对序号不错位）；其余（含默认名如
    'TextBox 3'）返回 None。这是渲染侧盖章的对读端——让在线编辑一眼认出页标题 / 小结 / 每条正文要点框，实现真正的页内直接编辑。"""
    try:
        nm = (shape.name or "").strip()
    except Exception:  # noqa: BLE001
        return None
    if nm.startswith("owl:"):
        tok = nm[4:]
        if tok in _OWL_SRC_TOKENS:
            return tok
        # owl:bullet:{k}：正文要点卡（k＝该页第几条要点·0基）。只认「bullet: + 纯数字」，其余一律当没盖（绝不误认）。
        if tok.startswith("bullet:"):
            k = tok[7:]
            if k.isdigit():
                return "bullet:" + k
    return None


def _text_handle(shape):
    """文字框的「编辑句柄」——供在线编辑在预览上认框、并把改动按框写回真 pptx。
    优先返回引擎盖的 owl 出身记号（'title'/'takeaway'/'bullet:{k}'…，引擎自己生成的 PPT 走大纲重渲）；
    没盖记号（外部 / 老 PPT 的默认名文字框）则退回 'shape:{shape_id}'——让**任意** PPT 的每个文字框都带一个
    稳定身份，既能在预览上直接点着改、又能按 shape_id 精确写回**这一个**框（不动版式、不动背景、不重新生成整份）。
    shape_id 在**同一页内唯一**（版面清单本就逐页组织，故按页 + shape:{id} 定位即可）；取不到则返回 None（不加句柄·零回归）。"""
    src = _src_of(shape)
    if src:
        return src
    try:
        sid = int(shape.shape_id)
    except Exception:  # noqa: BLE001
        return None
    return "shape:%d" % sid


def _shape_oid(shape):
    """文字框的「数字身份」＝ shape_id（页内唯一）。与 src（owl 出身记号）**并存**、各司其职：
      · src 认「这是页标题 / 第几条要点」——供**可选的**大纲回填（引擎 PPT 换版式重渲时把改动带回大纲）；
      · oid 认「这是本页的哪一个形状」——供**统一的**就地写回（把改动按 shape_id 精确写回**这一个**框，与原件分毫不差）。
    关键：**任意** PPT 的每个文字框都带 oid（无论有没有源大纲旁车、无论盖没盖 owl 记号），
    让「点任意一处文字直接改」在所有 PPT 上一个口径——这正是根治用户「怎么没统一」的地基。取不到→None（不加·零回归）。"""
    try:
        return int(shape.shape_id)
    except Exception:  # noqa: BLE001
        return None


def _shape_to_item(shape):
    """单个 shape → 版面清单元素；无法表达/失败返回 None（跳过、不连累整页）。"""
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    try:
        x, y, w, h = _emu(shape.left), _emu(shape.top), _emu(shape.width), _emu(shape.height)
    except Exception:  # noqa: BLE001
        return None
    base = {"x": x, "y": y, "w": w, "h": h}
    st = shape.shape_type

    # 图片
    if st == MSO_SHAPE_TYPE.PICTURE:
        img = _read_image(shape)
        return {**base, "kind": "image", **img} if img else None
    # 表格
    if getattr(shape, "has_table", False) and shape.has_table:
        tb = _read_table(shape)
        if not tb:
            return None
        item = {**base, "kind": "table", **tb}
        _oid = _shape_oid(shape)
        if _oid is not None:
            item["oid"] = _oid  # 表格的数字身份（shape_id）：供「点单元格直接改·按格分毫不差写回」定位到这张表（与文字框 oid 同一套）
        return item
    # 图表
    if getattr(shape, "has_chart", False) and shape.has_chart:
        ch = _read_chart(shape)
        return {**base, "kind": "chart", **ch} if ch else {**base, "kind": "chart", "ctype": "", "cats": [], "series": []}

    # 纯文本框
    if st == MSO_SHAPE_TYPE.TEXT_BOX:
        paras = _read_runs(shape.text_frame) if shape.has_text_frame else []
        if not paras:
            return None
        anchor = "top"
        try:
            anchor = _anchor_name(shape.text_frame.vertical_anchor)
        except Exception:  # noqa: BLE001
            anchor = "top"
        margins, wrap = _read_text_meta(shape.text_frame)
        item = {**base, "kind": "text", "anchor": anchor, "paras": paras, "margins": margins, "wrap": wrap}
        src = _text_handle(shape)
        if src:
            item["src"] = src  # 编辑句柄：owl 出身记号（引擎 PPT）或 'shape:{id}'（外部/老 PPT）——供预览认框、按框写回真 pptx
        _oid = _shape_oid(shape)
        if _oid is not None:
            item["oid"] = _oid  # 数字身份（shape_id）：任意 PPT 每个文字框都带，统一「点任意一处直接改·按框分毫不差写回」
        return item

    # 自选图形（矩形/圆角矩形/椭圆…）：填充 + 描边 + 圆角 + 内含文字
    if st == MSO_SHAPE_TYPE.AUTO_SHAPE:
        fill_hex, alpha, grad = None, 100, None
        try:
            ft = int(shape.fill.type)
            if ft == 1:  # SOLID
                fill_hex = _hexstr(shape.fill.fore_color.rgb)
                alpha = _read_alpha(shape)
            elif ft == 3:  # GRADIENT（含 add_fade/add_overlay 的逐档透明遮罩）
                grad = _read_gradfill_xml(shape._element.spPr)
        except Exception:  # noqa: BLE001
            fill_hex = None
        geom = _geom_of(shape)
        item = {
            **base, "kind": "shape", "geom": geom,
            "fill": fill_hex, "alpha": alpha, "grad": grad,
            "radius": _read_radius(shape), "line": _read_line(shape),
        }
        if geom in ("donut", "blockArc"):
            arc = _read_arc(shape, geom)
            if arc:
                item["arc"] = arc  # 圆环/扇环真参数：供预览精确画环，绝不拍平成方块
        if shape.has_text_frame:
            paras = _read_runs(shape.text_frame)
            if paras:
                item["paras"] = paras
                margins, wrap = _read_text_meta(shape.text_frame)
                item["margins"] = margins
                item["wrap"] = wrap
                try:
                    item["anchor"] = _anchor_name(shape.text_frame.vertical_anchor)
                except Exception:  # noqa: BLE001
                    item["anchor"] = "middle"
                # 自选图形里的文字（圆角矩形卡片/色块标题…）同样带编辑句柄——外部/老 PPT 大量正文长在这类框里，都要能点着改
                _h = _text_handle(shape)
                if _h:
                    item["src"] = _h
                _oid = _shape_oid(shape)
                if _oid is not None:
                    item["oid"] = _oid  # 同上：自选图形里的文字框也带数字身份，统一就地写回（数字卡/目录条/页脚都靠它变可编辑）
        return item

    # 连接线（辐射细线 / 循环带箭头连线 / 组织架构母线 / 时间线轴…）：反读两端坐标 + 描边(嵌套 line={color,w}) + 箭头标志，
    #  成一条 line 元素——描边走**嵌套 line 对象**（与 shape 同构、避免线宽与包围盒宽键名相撞）；仍带 x/y/w/h 包围盒，
    #  使版面清单所有元素几何字段齐整（前端通用取框逻辑零改）。几何真相仍是两端 x1..y2。
    if st == MSO_SHAPE_TYPE.LINE:
        x1, y1, x2, y2 = _connector_endpoints(shape)
        return {
            **base, "kind": "line", "x1": x1, "y1": y1, "x2": x2, "y2": y2,
            "arrow": _connector_has_arrow(shape), "line": _read_line(shape),
        }

    # 自由曲线多边形（漏斗 / 金字塔梯形…）：反读 custGeom 顶点 + 填充/描边，成一个 poly 多边形元素
    if st == MSO_SHAPE_TYPE.FREEFORM:
        pts = _read_freeform(shape)
        if pts:
            fill_hex, alpha = None, 100
            try:
                if int(shape.fill.type) == 1:  # SOLID
                    fill_hex = _hexstr(shape.fill.fore_color.rgb)
                    alpha = _read_alpha(shape)
            except Exception:  # noqa: BLE001
                fill_hex = None
            return {**base, "kind": "poly", "pts": pts, "fill": fill_hex, "alpha": alpha, "line": _read_line(shape)}
        # custGeom 读不出顶点：落下去让文字兜底 / 返回 None（绝不臆造几何）

    # 其它（组合等）暂不表达为预览元素——但组合里若有文字仍尽力捞
    if shape.has_text_frame:
        paras = _read_runs(shape.text_frame)
        if paras:
            margins, wrap = _read_text_meta(shape.text_frame)
            it = {**base, "kind": "text", "anchor": "top", "paras": paras, "margins": margins, "wrap": wrap}
            _h = _text_handle(shape)
            if _h:
                it["src"] = _h
            return it
    return None


def _deck_default_font(prs) -> str | None:
    """反读演示文稿**主题默认中文字体**（theme minorFont/majorFont 的 a:ea typeface）。
    引擎生成时 _set_theme_default_fonts 把它钉成当前字体（默认微软雅黑 Light / 品牌启用时＝品牌字体），
    这里如实读回，供预览把**没有 run 级字体**的文字（表格单元格 / 图表标签等）也统一到成品字体、不再零星退成默认雅黑。
    读不到 → None（前端回落默认字体栈，零回归）。"""
    try:
        import re as _re
        from pptx.opc.constants import RELATIONSHIP_TYPE as _RT

        for master in prs.slide_masters:
            try:
                part = master.part.part_related_by(_RT.THEME)
                blob = part.blob
                if not isinstance(blob, (bytes, bytearray)):
                    continue
                xml = blob.decode("utf-8", "ignore")
            except Exception:  # noqa: BLE001
                continue
            for which in ("minor", "major"):  # 正文字体优先(minorFont)，取不到再退标题字体(majorFont)
                m = _re.search(r"<a:%sFont>(.*?)</a:%sFont>" % (which, which), xml, _re.S)
                if not m:
                    continue
                em = _re.search(r'<a:ea\b[^>]*\btypeface="([^"]*)"', m.group(1))
                if em:
                    face = (em.group(1) or "").strip()
                    if face:
                        return face
    except Exception:  # noqa: BLE001
        pass
    return None


def _is_group_shape(shape) -> bool:
    """是不是组合形状（MSO_SHAPE_TYPE.GROUP=6）。取不到类型一律当否（绝不误判普通形状为组·零回归）。"""
    try:
        st = getattr(shape, "shape_type", None)
        return st is not None and int(st) == 6
    except Exception:  # noqa: BLE001
        return False


def _group_child_xform(group):
    """组合形状「子坐标系 → 组所在父坐标系」的仿射参数 (ox, oy, sx, sy)：父x=ox+子x·sx、父y=oy+子y·sy、宽高各乘 sx/sy。
    读 grpSpPr/a:xfrm 的 off/ext/chOff/chExt；缺项按 PowerPoint 常见默认兜底（chOff=0、chExt=ext）。
    整段读不出 → None（调用方回落恒等：子形状按原始坐标出，位置可能偏但绝不整组漏掉，优于当前『直接丢』）。"""
    try:
        grpSpPr = group._element.find(_qn("p:grpSpPr"))
        if grpSpPr is None:
            return None
        xfrm = grpSpPr.find(_qn("a:xfrm"))
        if xfrm is None:
            return None
        off = xfrm.find(_qn("a:off"))
        ext = xfrm.find(_qn("a:ext"))
        chOff = xfrm.find(_qn("a:chOff"))
        chExt = xfrm.find(_qn("a:chExt"))
        off_x = int(off.get("x")) if off is not None else 0
        off_y = int(off.get("y")) if off is not None else 0
        ext_cx = int(ext.get("cx")) if ext is not None else 0
        ext_cy = int(ext.get("cy")) if ext is not None else 0
        ch_x = int(chOff.get("x")) if chOff is not None else 0
        ch_y = int(chOff.get("y")) if chOff is not None else 0
        ch_cx = int(chExt.get("cx")) if chExt is not None else ext_cx
        ch_cy = int(chExt.get("cy")) if chExt is not None else ext_cy
        sx = (ext_cx / ch_cx) if ch_cx else 1.0
        sy = (ext_cy / ch_cy) if ch_cy else 1.0
        ox = off_x - ch_x * sx
        oy = off_y - ch_y * sy
        return (ox, oy, sx, sy)
    except Exception:  # noqa: BLE001
        return None


def _compose_xform(outer, inner):
    """两层仿射合成一层「子→上层」（先 inner：子→组，后 outer：组→上层）。任一为 None 视作恒等。"""
    if outer is None:
        return inner
    if inner is None:
        return outer
    oox, ooy, osx, osy = outer
    iox, ioy, isx, isy = inner
    return (oox + iox * osx, ooy + ioy * osy, isx * osx, isy * osy)


def _apply_xform(item, tf) -> None:
    """把仿射 tf 就地施加到一个版面元素的所有绝对坐标字段（x/y/w/h + 连线两端 x1..y2 + 多边形顶点 pts）。"""
    if not tf:
        return
    ox, oy, sx, sy = tf

    def _px(v):
        return int(round(ox + v * sx))

    def _py(v):
        return int(round(oy + v * sy))

    if "x" in item:
        item["x"] = _px(item["x"])
    if "y" in item:
        item["y"] = _py(item["y"])
    if "w" in item:
        item["w"] = int(round(item["w"] * sx))
    if "h" in item:
        item["h"] = int(round(item["h"] * sy))
    if item.get("kind") == "line":
        item["x1"] = _px(item.get("x1", 0))
        item["y1"] = _py(item.get("y1", 0))
        item["x2"] = _px(item.get("x2", 0))
        item["y2"] = _py(item.get("y2", 0))
    if item.get("kind") == "poly" and isinstance(item.get("pts"), list):
        item["pts"] = [
            [_px(p[0]), _py(p[1])] for p in item["pts"] if isinstance(p, (list, tuple)) and len(p) >= 2
        ]


def _collect_page_items(shapes, tf, out) -> None:
    """逐个 shape 收集版面元素；遇**组合形状**递归进子形状（把子坐标经组变换映射回幻灯片坐标），绝不再把整组内容漏掉。
    与写回路径 pptwrite._iter_shapes『组合里的文字框也要能按 shape_id 找到写回』同口径——§改一处先摸全链：
    四个读形状的地方（大纲反读 / 背景取图 / 关键要素扫描 / 版面清单）都要进组合，一类毛病同类处一起修。
    顶层 tf=None＝恒等，故非组合形状逐字节零回归；只有组合子形状才被施加变换（自研生成 PPT 无组合，天然不受影响）。"""
    for shape in shapes:
        if _is_group_shape(shape):
            composed = _compose_xform(tf, _group_child_xform(shape))
            try:
                children = list(shape.shapes)
            except Exception:  # noqa: BLE001
                children = []
            _collect_page_items(children, composed, out)
            continue
        try:
            it = _shape_to_item(shape)
        except Exception:  # noqa: BLE001
            it = None
        if it is None:
            continue
        if tf is not None:
            _apply_xform(it, tf)
        out.append(it)


def layout_from_presentation(prs) -> dict:
    """Presentation → 版面清单（每页背景 + 元素列表 + 整份默认字体）。"""
    try:
        w = _emu(prs.slide_width)
        h = _emu(prs.slide_height)
    except Exception:  # noqa: BLE001
        w, h = 12192000, 6858000
    deck_font = _deck_default_font(prs)  # 整份默认字体：供无 run 字体处（表格/图表标签）统一到成品字体
    pages = []
    for slide in prs.slides:
        items = []
        _collect_page_items(slide.shapes, None, items)  # tf=None：顶层恒等；组合子形状按组变换映射回幻灯片坐标
        pg = {"bg": _read_bg(slide), "shapes": items}
        if deck_font:  # 反读到才带（前端 props.page.font 直接用，无需额外传参）
            pg["font"] = deck_font
        pages.append(pg)
    out = {"w": w, "h": h, "pages": pages}
    if deck_font:
        out["font"] = deck_font
    return out


def layout_from_pptx_bytes(data: bytes) -> dict:
    """成品 .pptx 字节 → 版面清单。缺 python-pptx 抛 ImportError 由调用方降级。"""
    from pptx import Presentation
    prs = Presentation(io.BytesIO(data))
    return layout_from_presentation(prs)
