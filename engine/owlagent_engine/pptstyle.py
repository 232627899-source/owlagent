# -*- coding: utf-8 -*-
"""PPT 配色族（2026-08-22 从 pptxgen.py 等价拆出·升级方案 4.10 热点下降）：
品牌/主题配色常量和纯函数（色值换算/明暗推演/图表配色/墨色选择/品牌色板）整块平移——逐字节未动、零状态。
pptxgen.py 顶层 from .pptstyle import ... 原样再导出：渲染函数与既有测试零改动。
（字体三件 _set_font* 依赖 _ACTIVE_FONT 可变全局·与渲染侧共享状态，留在 pptxgen 不搬——状态边界想清楚前不动。）
"""
import re


# 设计令牌（默认主题「深蓝鎏金」：参照用户满意的会销母版取色——深海军蓝底 + 鎏金/铜橙强调 + 暖白文字，
# 整套深色、高端质感。后续可由风格主题 / LOGO 取色覆盖，§2.3/四）
NAVY = "0F2B46"         # 页面底色：深海军蓝（全套深色）


NAVY_HI = "163C5E"      # 渐变副色 / 面板底：略亮海军蓝


def _hex(v: str):
    from pptx.dml.color import RGBColor

    return RGBColor.from_string(v)


def _shade_hex(hexc: str, t: float) -> str:
    """把一个十六进制色朝白(t>0 提亮)或黑(t<0 压暗)方向调，|t|∈0..1；用于给图表补足**可区分**的同族衍生色。"""
    s = hexc.lstrip("#")
    try:
        r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
    except Exception:  # noqa: BLE001 解析异常原样返回，绝不崩
        return s.upper()
    if t >= 0:
        r, g, b = (round(c + (255 - c) * t) for c in (r, g, b))
    else:
        r, g, b = (round(c * (1 + t)) for c in (r, g, b))
    clamp = lambda x: max(0, min(255, int(x)))  # noqa: E731
    return "%02X%02X%02X" % (clamp(r), clamp(g), clamp(b))


def _chart_series_colors(seed, n: int) -> list:
    """返回 n 个**视觉上彼此可区分**的图表用色（饼图切片 / 多系列柱线通用）。

    根因：深色主题为了让卡片描边发出「鎏金/亮蓝」的边光，会刻意把 card_border 设成与 accent 同色；部分主题
    accent2 又恰好等于 COPPER。于是老调色板 [GOLD, ACCENT2, CHART_NEUTRAL, CARD_BORDER, COPPER] 里第 4 色
    (card_border) 与第 1 色(accent) 撞成一模一样、第 5 色(copper) 与第 2 色(accent2) 也可能相同——**饼图第 4 片
    绕回来正好紧挨第 1 片**，两片同为鎏金糊成一团（用户 2026-07-13 甘特复核后的整套图体检发现）。

    做法：先**按十六进制去重**（保持先后次序）→ 1~3 片/系列时与旧调色板逐一相同（**零回归**，绝大多数图就 1~3 系列）；
    只有 4+ 片/系列不够上色时，才按品牌色系派生明暗变体补足（先压暗一档、再提亮一档，逐轮加大幅度），确保**任意相邻两
    片都拉得开**、也永不再与前面的原色撞色。"""
    seen, uniq = set(), []
    for c in (seed or []):
        k = (c or "").lstrip("#").upper()
        if k and k not in seen:
            seen.add(k)
            uniq.append(k)
    if not uniq:
        uniq = ["B89A5E"]
    out = list(uniq)
    i = len(uniq)
    guard = 0
    while len(out) < max(1, n) and guard < 64:
        guard += 1
        src = uniq[i % len(uniq)]
        rnd = i // len(uniq)                       # 第几轮衍生：1,1,1,2,2,2…
        mag = min(0.60, 0.34 + 0.20 * (rnd - 1))   # 幅度随轮次加大，越往后越拉得开
        t = -mag if (rnd % 2 == 1) else mag        # 奇数轮压暗、偶数轮提亮
        cand = _shade_hex(src, t)
        if cand.upper() in {o.upper() for o in out}:   # 罕见撞色（近黑/近白饱和）再反向补一记
            cand = _shade_hex(src, -t if t else 0.5)
        out.append(cand)
        i += 1
    return out[:max(1, n)]


def _ink_for(hexstr, dark="1A2230", light="FFFFFF"):
    """按填充色亮度自动取"墨色"：亮底(鎏金/铜橙/亮绿/亮青等强调色)用深墨、暗底(深蓝/深绿等)用白墨——
    保证压在任意强调色块上的字始终读得清。阈值偏低(110)＝暖系中间色(铜橙/绿)也归亮底用深墨（更"标牌质感"、
    与用户审美一致）；只有真正偏深的强调色才翻白。解析异常一律退深墨（深墨在多数强调色上都安全）。"""
    try:
        s = hexstr.lstrip("#")
        r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
        return dark if (0.299 * r + 0.587 * g + 0.114 * b) >= 110 else light
    except Exception:  # noqa: BLE001
        return dark


def _theme_from_rgb(rgb):
    """由"整套代表色"(r,g,b) 派生本套"深色底/面板"两档（同色系、深色、彩度适中）——全套统一一个色系，
    让遮罩/卡片等图层都与背景图同色系，不再绿底配蓝卡（§2.3 由图取色）。取不到则回默认深蓝。返回 (dark_hex, panel_hex)。"""
    if not rgb:
        return NAVY, NAVY_HI
    try:
        import colorsys

        r, g, b = rgb
        h, s, _v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
        s = max(0.34, min(s, 0.6))  # 彩度收进适中区间，避免太灰或太艳

        def hx(val):
            rr, gg, bb = colorsys.hsv_to_rgb(h, s, val)
            return "%02X%02X%02X" % (int(rr * 255), int(gg * 255), int(bb * 255))

        return hx(0.17), hx(0.27)  # 深色底(遮罩) / 略亮面板(卡片)
    except Exception:  # noqa: BLE001
        return NAVY, NAVY_HI


_BRAND_KW_RE = re.compile(
    r"品牌色|品牌主色|品牌颜色|主色调|主色|主题色|主题颜色|企业色|企业主色|VI\s*色|vi\s*色|brand\s*colou?r|brand",
    re.I,
)


def _brand_color_from_style(style):
    """从 style 文本识别用户点名的「品牌主色」十六进制（F8-1 品牌色）：
    `#RRGGBB`（带 # 即认——# 本身是强颜色信号）；裸 `RRGGBB` 须伴「品牌色/主色/主题色」等字样、且**含至少一个数字**才认
    （防把『facade/decade』等纯字母英文词、或正文偶发 6 位串误当颜色）。返回 (r,g,b) 或 None（交回默认/命名主题，零回归）。"""
    s = style or ""
    hexs = None
    mm = re.search(r"#([0-9A-Fa-f]{6})\b", s)
    if mm:
        hexs = mm.group(1)
    elif _BRAND_KW_RE.search(s):
        for cand in re.findall(r"\b([0-9A-Fa-f]{6})\b", s):
            if re.search(r"\d", cand):  # 裸串须含数字，免纯字母英文词误判
                hexs = cand
                break
    if not hexs:
        return None
    try:
        return (int(hexs[0:2], 16), int(hexs[2:4], 16), int(hexs[4:6], 16))
    except ValueError:
        return None


def _hex_rgb(h):
    """'#RRGGBB' / 'RRGGBB'（带不带 # 都认，大小写均可）→ (r,g,b)；认不出回 None。
    供模块 E 品牌主色令牌(brand_hex)派生色板用；与 _brand_color_from_style 同口径但**直取一个已规范的 hex**。"""
    if not h:
        return None
    s = str(h).strip().lstrip("#")
    if len(s) != 6:
        return None
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return None


def _brand_palette(rgb, light: bool):
    """由用户点名的「品牌主色」(r,g,b) 派生一整套 9 键色板（F8-1）：品牌色作**强调色**（标题强调条/高亮/序号/图标/
    图表首系列），背景/卡片/文字按深浅两种取向各配同色系中性色——整套＝「你家品牌色」的专属配色。与命名主题/_DARK/_LIGHT
    **同构（9 键齐全）**，套进同一套排版函数即整图层跟随；坐标/母版/降级逻辑分毫不碰。取不到色 → None（交回默认主题，零回归）。"""
    if not rgb:
        return None
    try:
        import colorsys

        r, g, b = rgb
        h, s, v = colorsys.rgb_to_hsv(r / 255.0, g / 255.0, b / 255.0)

        def hx(hh, ss, vv):
            rr, gg, bb = colorsys.hsv_to_rgb(hh % 1.0, max(0.0, min(ss, 1.0)), max(0.0, min(vv, 1.0)))
            return "%02X%02X%02X" % (int(rr * 255 + 0.5), int(gg * 255 + 0.5), int(bb * 255 + 0.5))

        acc_s = max(0.5, min(s, 0.92))  # 强调色彩度收进鲜明区间（太灰的品牌色提点饱和，保证打得出对比）
        if light:
            accent = hx(h, acc_s, min(max(v, 0.5), 0.8))  # 浅底上的强调：略压暗，白底上够清楚
            accent2 = hx(h, min(acc_s + 0.06, 0.95), max(v * 0.62, 0.4))
            return {
                "bg": hx(h, 0.05, 0.985), "bg2": "FFFFFF",  # 极浅品牌调白底 + 纯白亮面
                "title": hx(h, 0.5, 0.17), "body": hx(h, 0.28, 0.34),
                "accent": accent, "accent2": accent2, "dim": hx(h, 0.14, 0.48),  # 辅助字压暗到白底可读(对比≈4.6~5)、仍浅于 body 分层（原 v=0.62 白底仅 2.9~3.3 看不清）
                "card": "FFFFFF", "card_border": hx(h, 0.16, 0.9),
            }
        accent = hx(h, acc_s, max(min(v + 0.1, 0.92), 0.7))  # 深底上的强调：提亮，亮眼
        accent2 = hx(h, min(acc_s + 0.04, 0.9), max(v * 0.6, 0.4))
        return {
            "bg": hx(h, 0.42, 0.12), "bg2": hx(h, 0.4, 0.19),  # 品牌调极深底 + 略亮面板
            "title": "FFFFFF", "body": "FFFFFF",  # 深底正文/辅助一律纯白（用户 2026-07-03：品牌调淡白 C5D0E6 之类在深底上看不清）
            "accent": accent, "accent2": accent2, "dim": "FFFFFF",
            "card": hx(h, 0.4, 0.19), "card_border": accent,
        }
    except Exception:  # noqa: BLE001
        return None

# ── 版式测量族（2026-08-22 从 pptxgen.py 等价拆出·第二刀）：版面常量（页宽/边距/字号/卡片参数）+
# 纯测量函数（行高估算/卡片高度/居中带宽/标签字号适配/圆形容字/侧图明暗）——纯函数零状态、逐字节未动。 ──
from .pptparse import _disp_len  # noqa: F401  族内测量引用（pptparse 已无状态独立）
SZ_BODY = 18


# 画幅与网格（§3.2，16:9，单位 EMU）。提为模块常量：排版与"换行行数估算/拆页"共用同一几何，保证一致。
SLIDE_W = 12192000


SLIDE_H = 6858000


MARGIN_X = int(SLIDE_W * 0.08)  # 左右安全边距 8%


MARGIN_Y = int(SLIDE_H * 0.07)  # 上下安全边距 7%


_EMU_PER_PT = 12700


# 底部「收口小结」文本框的版面几何（#333/#334）——**渲染画它**与**反读老 PPT 认它**共用同一处，绝不各写一份走偏（#620）。
#   反读兜底路靠这套**精确盒子**把底部收口小结从正文里认出来、还原回 pg["takeaway"]；正文卡片的盒子与它差着十万八千里，绝不误伤。
_TK_BOX_H = 330000       # 收口小结框高


_TK_BOX_GAP = 120000     # 框底距页脚分隔线的呼吸空隙（#334：原贴着页脚仅 20000≈0.5mm → 拉开约 3.3mm 两行清爽分开）


_TK_FOOT_UP = 250000     # 页脚分隔线距下安全边距（与页脚同口径）


def _takeaway_box(W, H):
    """底部收口小结文本框的 (left, top, width, height)（EMU）。渲染时画它、反读时认它——同一处出数、永不走样。"""
    left = MARGIN_X + 200000
    top = H - MARGIN_Y - _TK_FOOT_UP - _TK_BOX_GAP - _TK_BOX_H
    width = W - 2 * MARGIN_X - 400000
    return left, top, width, _TK_BOX_H


def _chars_per_line(sz: int) -> float:
    """正文区一行可容纳的"显示长度"单位数：版心宽(pt) ÷ 字号，再留 8% 余量（§8 行宽估算）。"""
    body_w_pt = (SLIDE_W - 2 * MARGIN_X) / _EMU_PER_PT
    return max(8.0, (body_w_pt / sz) * 0.92)


def _lines_at(text: str, sz: int, width_emu: int, *, min_cpl: float = 6.0) -> int:
    """在给定文字框宽度下，一条文本会换行成几行（按显示长度 ÷ 该宽度每行字数估算，留 8% 余量）。
    min_cpl＝"每行至少按几字"的下限（默认 6，给正文/卡片这类**较宽**的框留裕度、避免边缘抖动）；
    圆/环/瓣等**窄框**必须传更小的下限（如 1.0）才不会谎报"一行装得下"——用户 2026-07-02 issue5 根因：
    6.0 的下限对只有 ~50pt 宽的小圆虚高（真实约 3 字/行却按 6 字算），把 2~3 行谎报成 1 行→字号"该缩没缩"→
    文字冒出圆弧。窄框走 _fit_label 会传 min_cpl=1.0 取真实行数，据此缩字号/截断，确保绝不溢出形状。"""
    import math

    w_pt = max(40.0, width_emu / _EMU_PER_PT)
    cpl = max(min_cpl, (w_pt / sz) * 0.92)
    return max(1, math.ceil(_disp_len(text) / cpl))


def _est_lines(text: str, sz: int = SZ_BODY, extra: float = 0.0) -> int:
    """（旧）整幅版心宽度下的换行行数估算，保留兼容。"""
    import math

    return max(1, math.ceil((_disp_len(text) + extra) / _chars_per_line(sz)))


CARD_BADGE_ZONE = 780000  # 卡内徽标 + 左右内边距占的宽（文字区宽 = 卡宽 - 此）


CARD_LINE_H = 300000      # 卡内每行高（含行距，EMU）


CARD_PAD = 320000         # 卡片上下内边距合计（EMU）


CARD_MIN_H = 600000       # 最小卡高（容下徽标）


def _card_h(text: str, col_w: int) -> int:
    """一条要点做成卡片所需的高度：按它在"该卡文字区宽度"下的换行行数 × 行高 + 内边距，最小容下徽标。
    这是"文字背景框大小随文字长度匹配、文字多就框高、绝不溢出"的核心（用户 2026-06-11 明确要求）。"""
    text_w = max(820000, col_w - CARD_BADGE_ZONE)
    lines = _lines_at(text, SZ_BODY, text_w)
    return max(CARD_MIN_H, lines * CARD_LINE_H + CARD_PAD)


def _center_band(y: int, h: int, content_h: int, *, pad_frac: float = 0.10, min_frac: float = 0.5):
    """内容稀疏时把「卡片/面板的高度」收紧到 *内容 + 适度上下留白* 并在版心内垂直居中，
    避免大卡片内部大片空荡（用户 2026-06-25 明令：内容少时卡片自动收紧 / 居中、不留大片空白）。
    内容接近撑满版心时则**原样返回整条版心**——稠密页零回归、绝不改动既有满版观感。
    入参 content_h＝该版式内容的自然高度估算；返回收紧并居中后的 (面板起始 y, 面板高)。"""
    if content_h <= 0 or h <= 0 or content_h >= h:
        return y, h
    want = min(h, content_h + int(h * pad_frac) * 2)   # 想要的高 = 内容 + 上下留白
    want = max(want, int(h * min_frac))                # 但别收得过小、保持版面分量（半版起步）
    if want >= h:
        return y, h
    return y + max(0, (h - want) // 2), want            # 余下空间留作上下居中边距


def _fit_label(label: str, box_w: int, box_h: int, *, fmax: int = 15, fmin: int = 11):
    """把一段标签塞进给定文字框：先在 [fmin, fmax] 内缩字号求合身；到最小字号仍装不下就**截断加省略号**，
    直到装得下——两条铁律缺一不可（用户 2026-07-02 明令）：①绝不让文字溢出形状；②绝不把字号无限缩小到看不清
    （故设可读下限 fmin，触底改截断而不是继续缩字号）。返回 (字号 fsz, 实际要显示的文本 lab)。
    注意：真正的长文本应在上层走「短标记入形状 + 全文落底部图例」的路子不丢数据（见 _diagram_item）；
    这里的截断只是**最后一道兜底安全网**，正常内容根本触不到。"""
    lab = (label or "").strip()
    fsz = fmax
    # 窄框（圆/环/瓣）必须按**真实**每行字数折行（min_cpl=1.0），否则 6.0 的下限会谎报"一行装得下"→字号该缩没缩→冒出形状。
    while fsz > fmin and _lines_at(lab, fsz, box_w, min_cpl=1.0) * int(fsz * 1.3 * _EMU_PER_PT) > box_h:
        fsz -= 1
    max_lines = max(1, box_h // int(fsz * 1.3 * _EMU_PER_PT))
    if lab and _lines_at(lab, fsz, box_w, min_cpl=1.0) > max_lines:   # 到可读下限仍超框 → 截断加省略号，绝不溢出、绝不再缩
        while len(lab) > 1 and _lines_at(lab + "…", fsz, box_w, min_cpl=1.0) > max_lines:
            lab = lab[:-1]
        lab = lab + "…"
    return fsz, lab


def _circle_text_fit(label: str, diameter: int, *, fmax: int = 15, fmin: int = 11):
    """把一段标签安稳塞进「圆形节点」内——圆在偏离圆心的行处会被圆弧切窄，多行文字若按整条直径折行
    必然溢出圆弧（中心辐射/循环图的节点圆就栽在这上：6~10 字标签折成 2~3 行后冲出圆边）。
    故按圆的「内接安全区」折行：可用宽≈0.82×直径（既容得下 4 字单行、又不贴圆弧），
    可用高≈0.56×直径（该宽度处的弦高），据此折行并自适应缩字号（用户 2026-06-25 明令：文字别冒出形状）；
    到可读下限 fmin(=11) 仍装不下就截断加省略号（用户 2026-07-02：绝不把字号无限缩小到看不清）——
    确保标签整体落在圆内、绝不溢出圆弧、又始终读得清。返回 (文字框宽 inner_w, 字号 fsz, 实际显示文本 lab)；
    调用方仍用整圆直径作框高 + 垂直居中即可。"""
    inner_w = max(1, int(diameter * 0.82))
    budget_h = max(1, int(diameter * 0.56))
    fsz, lab = _fit_label(label, inner_w, budget_h, fmax=fmax, fmin=fmin)
    return inner_w, fsz, lab


def _calm_side(data: bytes):
    """看配图**左右两半哪半更"干净平整"**（亮度方差低＝越平、越适合压文字），返回更宜放卡片那半：
    'left' / 'right'；两半相差不大则返回 None（让版式轮换决定左右、维持变化）。
    用途：背景与排版相互呼应——卡片落在配图干净的一侧、主体留在另一侧露出来（用户诉求B）。
    纯读图判断、失败安全返回 None（绝不因判断失败影响出图）。"""
    try:
        import io as _io

        from PIL import Image, ImageStat

        im = Image.open(_io.BytesIO(data)).convert("L").resize((64, 36))
        w, h = im.size
        ls = ImageStat.Stat(im.crop((0, 0, w // 2, h))).stddev[0]
        rs = ImageStat.Stat(im.crop((w // 2, 0, w, h))).stddev[0]
        if max(ls, rs) < 1.0:
            return None
        if ls > rs * 1.18:   # 左半更"花"（方差大）→ 卡片放右半（更平整、压文字更清晰）
            return "right"
        if rs > ls * 1.18:   # 右半更"花" → 卡片放左半
            return "left"
        return None           # 两半差不多 → 不覆盖轮换、保持左右交替的变化
    except Exception:
        return None


def _img_darkness(data: bytes) -> float:
    """背景图**暗度** d∈[0,1]（0=很亮、1=很暗）：缩略灰度均值反推（暗度＝1−平均亮度）。
    用途：用户 2026-06-26 定调"背景图颜色越深，透明度越高"——据此动态调遮罩/填充的不透明度
    （越暗→落在各自透明带里更透的一端）。纯读图、缺 PIL/失败安全返回 0.5（中性，绝不因判断失败影响出图）。"""
    if not data:
        return 0.5
    try:
        import io as _io

        from PIL import Image, ImageStat

        im = Image.open(_io.BytesIO(data)).convert("L")
        im.thumbnail((48, 48))
        # 用 ImageStat 取灰度均值——稳定且面向未来（Image.getdata() 在 Pillow 14 会移除）。
        lum = (ImageStat.Stat(im).mean[0]) / 255.0   # 平均亮度 0..1
        return max(0.0, min(1.0, 1.0 - lum))         # 暗度＝1−亮度
    except Exception:
        return 0.5
