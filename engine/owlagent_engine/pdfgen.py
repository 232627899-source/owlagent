"""PDF 生成（用户 2026-06-13：要"直接生成 PDF"的能力）。

净室路线：不引第三方 PDF 库，用 **PIL 把每页排版渲染成图**（中文用系统字体微软雅黑，
绝不出"方框"），再用 stdlib 把页图拼成一个最小、合规的 PDF（每页一张 JPEG 图 XObject）。
中文渲染交给 PIL、确定可靠，彻底规避"中文变方框"（用户明确顾虑）。
2026-09-23 起每页再叠一层**隐形真文字**（渲染模式 3·看不见、不改一个像素）：画面照旧是那张图，
PDF 里的字却能选中、复制、搜索，AI 出完读回核对也读得到（此前纯图片版，自己出的 PDF 自己读不回字）。
文字层做不出来（缺字体 / 缺库 / 任何异常）就照旧出纯图片版，出 PDF 这件事本身绝不因此失败。支持标题、各级小标题、段落、有序/无序列表、
引用、分割线、表格、代码块，自动分页、页脚页码。缺 PIL 时抛错（由上层回退/提示）。
"""
from __future__ import annotations

import io
import os
import re

from .docgen import _is_table_sep, _INLINE, _LINK, _demark, _normalize_rows  # markdown 表格分隔行判定/行内记号与链接正则/剥强调记号/表格行对齐（与 docgen 同一逻辑只留一处·2026-08-25 归一）
from . import docimages  # T128·四格式嵌图的单一真源（图片正则与取好的图都从这儿拿，绝不各写一份）

# —— 版面参数（A4 @ 150 DPI）——
DPI = 150
PAGE_W = int(round(8.27 * DPI))   # 1240
PAGE_H = int(round(11.69 * DPI))  # 1754
MARGIN = int(round(0.85 * DPI))   # 128
CONTENT_W = PAGE_W - 2 * MARGIN   # 984
FOOTER_H = 48

# —— 配色（与产品"温暖的智能"暖蓝紫基调呼应，文档以专业清晰为先）——
INK = (32, 36, 44)
SUBINK = (96, 102, 116)
ACCENT = (95, 92, 215)
RULE = (222, 224, 232)
TH_BG = (244, 245, 250)
CODE_BG = (244, 245, 248)
QUOTE_BAR = (200, 202, 214)

# —— 字号（px @150dpi；1pt≈2.083px）——
SZ_TITLE = 46
SZ_H = {1: 34, 2: 28, 3: 24, 4: 22, 5: 21, 6: 21}
SZ_BODY = 22
LINE = 1.55  # 行距倍数

# —— 模块 E·品牌出稿令牌（开发文档 §7.3 出文档「套品牌色」+ §7.5 来源水印「页脚/角标文本」）——
# 「落点单一」：由 make_document 出稿入口经 markdown_to_pdf(brand=...) 一次性装配；缺省＝下列默认＝品牌未启用＝
# **逐字节零回归**（同一份内容渲染像素一致→JPEG 一致→PDF 一致）。引擎每条消息一个进程、无并发，模块级状态安全；
# _Pager 在 __init__ 处快照本状态，整篇渲染期一致；不传品牌则与既往逐字节零回归（绝不误染普通出稿/幻灯版另走其入口）。
_ACTIVE_HEAD = INK          # 标题/大标题/一二级标题色（品牌深色 title_hex），默认正文墨（零回归）
_ACTIVE_ACCENT = ACCENT     # 强调色：标题细线 / 三级及以下标题 / 项目符号（品牌主色 accent_hex），默认暖蓝紫
_ACTIVE_FOOTER_LINE = None  # 页脚品牌线（取 voice/tone）；None＝不加（零回归）
_ACTIVE_WATERMARK = None    # 来源水印 {text,position,opacity}；None＝无（默认关→零回归）


def _hex_rgb(h):
    """'#RRGGBB' / 'RRGGBB' → (r,g,b)；认不出回 None（绝不让脏色值带崩出稿）。"""
    if not h:
        return None
    s = str(h).strip().lstrip("#")
    if len(s) == 6 and all(c in "0123456789abcdefABCDEF" for c in s):
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    return None


def _wm_gray(op):
    """来源水印透明度(0.04~0.6) → 浅灰 RGB（PIL 文本无真 alpha，§7.5「浅色文本」用浅灰近似：越淡越浅）。"""
    try:
        op = float(op)
    except (TypeError, ValueError):
        op = 0.12
    op = min(max(op, 0.04), 0.6)
    g = min(max(int(round(210 - op * 150)), 120), 210)
    return (g, g, g)


def _set_doc_brand(*, head=None, accent=None, footer_line=None, watermark=None):
    """出稿入口一次性装配 PDF 品牌令牌（落点单一）。任一项缺省即回该项默认（逐字节零回归）。"""
    global _ACTIVE_HEAD, _ACTIVE_ACCENT, _ACTIVE_FOOTER_LINE, _ACTIVE_WATERMARK
    _ACTIVE_HEAD = head if (isinstance(head, tuple) and len(head) == 3) else INK
    _ACTIVE_ACCENT = accent if (isinstance(accent, tuple) and len(accent) == 3) else ACCENT
    fl = (footer_line or "").strip()
    _ACTIVE_FOOTER_LINE = fl[:120] or None
    _ACTIVE_WATERMARK = watermark if (isinstance(watermark, dict) and (str(watermark.get("text") or "")).strip()) else None


def _reset_doc_brand():
    """复位为默认（每次 PDF 出稿入口前调用、及非品牌出稿，绝不让品牌泄漏到不该染的产出）。"""
    _set_doc_brand()


def _apply_doc_brand(tok):
    """把 brandstyle.doc_tokens() 一份令牌装配进 PDF 出稿；None（品牌/水印全关）→ 复位默认（零回归）。
    映射：title_hex→标题/大标题色(head)、accent_hex→强调色(细线/小标题/项目符号)；footer_line/watermark 直传。"""
    if not tok:
        _reset_doc_brand()
        return
    _set_doc_brand(
        head=_hex_rgb(tok.get("title_hex")),
        accent=_hex_rgb(tok.get("accent_hex")),
        footer_line=tok.get("footer_line"),
        watermark=tok.get("watermark"),
    )


# 已知含中文/CJK 字形的字体文件名特征——供"命名字体全缺失时兜底扫描"用：优先挑真能渲中文的，
# 绝不随手抓个纯西文字体（如 Arial）害中文变方框（用户明确顾虑"绝不方框"）。
_CJK_FONT_HINT = re.compile(
    r"msyh|msjh|simsun|nsimsun|simhei|simkai|simfang|simli|deng|yahei|jhenghei|"
    r"song|hei|kai|fang|ming|liu|gothic|mincho|"
    r"malgun|gulim|batang|dotum|gungsuh|yugoth|meiryo|"
    r"noto.*(cjk|sc|tc|jp|kr|hk)|sourcehan|"
    r"微软雅黑|宋|黑|楷|仿|圆|隶",
    re.I,
)


def _pick_font_file(names):
    """从一批字体文件名里挑最可能含中文字形的：**优先文件名像 CJK 字体的**（绝不抓纯西文字体出方框），
    实在没有 CJK 特征再退任意一个（至少西文/数字不缺、比返回 None 强）。纯函数、便于离线自验。"""
    fonts = sorted(n for n in names if n.lower().endswith((".ttc", ".ttf", ".otf")))
    for n in fonts:
        if _CJK_FONT_HINT.search(n):
            return n
    return fonts[0] if fonts else None


def _find_font(bold: bool = False):
    """找中文字体路径。**优先随包内置的思源黑体**（Light 正文 / Bold 粗体，用户 2026-07-30 明令默认字体＝
    思源黑体 Light；开源 SIL OFL 可商用、不依赖用户系统装没装——覆盖仓库/安装包/前端产物三类布局），
    都找不到再退回系统微软雅黑等（优先挑含中文字形的，绝不抓纯西文字体出方框）。"""
    here = os.path.dirname(os.path.abspath(__file__))
    bundled = [
        os.path.join(here, "..", "..", "本地多模态", "engines", "fonts"),
        os.path.join(here, "..", "..", "app", "本地多模态", "engines", "fonts"),
        os.path.join(here, "..", "..", "apps", "frontend", "dist", "fonts"),   # 安装包布局（app/apps/frontend/dist/fonts）
        os.path.join(here, "..", "..", "apps", "frontend", "public", "fonts"),  # 仓库源码布局
    ]
    # 新包只放一份可变 TrueType，旧包的独立 Bold 仍优先。
    want = ("NotoSansSC-Light.ttf", "NotoSansSC-Regular.ttf")
    if bold:
        want = ("NotoSansSC-Bold.ttf", *want)
    for d in bundled:
        for fn in want:
            p = os.path.join(d, fn)
            if os.path.isfile(p):
                return os.path.normpath(p)
    cands = (
        [r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\msyh.ttc"]
        if bold
        else [r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\msyhl.ttc", r"C:\Windows\Fonts\simhei.ttf"]
    )
    cands += [r"C:\Windows\Fonts\simsun.ttc", r"C:\Windows\Fonts\Deng.ttf", r"C:\Windows\Fonts\simhei.ttf"]
    for p in cands:
        if os.path.exists(p):
            return p
    fdir = r"C:\Windows\Fonts"
    if os.path.isdir(fdir):
        pick = _pick_font_file(os.listdir(fdir))
        if pick:
            return os.path.join(fdir, pick)
    return None


def _document_fonts():
    """文档与幻灯片各自在本次渲染内缓存字体。同一字号的不同字重不能共用可变实例。"""
    from PIL import ImageFont

    regular = _find_font(False)
    if not regular:
        raise RuntimeError("系统没有可用中文字体，无法生成 PDF")
    heavy = _find_font(True) or regular
    cache = {}

    def font(size, bold=False):
        key = (size, bold)
        if key not in cache:
            path = heavy if bold else regular
            try:
                face = ImageFont.truetype(path, size)
            except OSError:
                if path == regular:
                    raise
                path = regular
                face = ImageFont.truetype(path, size)
            if os.path.basename(path) in ("NotoSansSC-Light.ttf", "NotoSansSC-Bold.ttf"):
                # 两份文件的默认轴都是 100。按文件名加载不会自动选择 300 / 700。
                try:
                    axes = face.get_variation_axes()
                    weight = 700 if bold else 300
                    if len(axes) == 1 and axes[0]["minimum"] <= weight <= axes[0]["maximum"]:
                        face.set_variation_by_axes([weight])
                except (AttributeError, OSError, ValueError):
                    pass  # 兼容旧包静态字体和不支持可变字体的 FreeType。
            cache[key] = face
        return cache[key]

    return font


# —— 行内记号：[文字](链接) / ~~删除~~ / **粗** / *斜（仅去记号）* / `代码`，拆成 (text, bold) 段 ——


def _runs(text: str, force_bold: bool = False):
    out = []
    for part in _INLINE.split(text or ""):
        if not part:
            continue
        # 链接 [文字](url)：PIL 版式是纯文字（无超链接），渲成"文字（域名）"——不丢来源、又不露原始 [..](..) 语法。
        lm = _LINK.match(part)
        if lm:
            ltext, lurl = _demark(lm.group(1)), lm.group(2)
            disp = re.sub(r"^https?://", "", lurl)
            if lurl.lower().startswith(("http://", "https://")) and disp not in ltext and lurl not in ltext:
                out.append((ltext + "（" + disp + "）", force_bold))
            else:
                out.append((ltext, force_bold))
            continue
        # 强调可嵌套（如 **粗 *斜* 句**、**外 `码` 中**）：剥一层后递归内层，既不漏记号又叠加加粗；
        # PIL 版无斜体/删除线，故 *斜*、~~删~~ 仅去记号、沿用外层加粗，`码` 按字面保留。
        if part.startswith("~~") and part.endswith("~~") and len(part) >= 4:
            out.extend(_runs(part[2:-2], force_bold))
        elif part.startswith("***") and part.endswith("***") and len(part) >= 7 and not part[3].isspace() and not part[-4].isspace():
            out.extend(_runs(part[3:-3], True))
        elif part.startswith("**") and part.endswith("**") and len(part) >= 4:
            out.extend(_runs(part[2:-2], True))
        elif part.startswith("*") and part.endswith("*") and len(part) >= 2:
            out.extend(_runs(part[1:-1], force_bold))
        elif part.startswith("`") and part.endswith("`") and len(part) >= 2:
            out.append((part[1:-1], force_bold))
        else:
            out.append((part, force_bold))
    return out or [("", force_bold)]


def _split_row(line: str):
    bs = chr(92)  # 反斜杠常量（不在源码里直接写转义符，免编辑层二次转义）
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith(bs + "|"):  # 收尾竖线是表格边框才去；转义的字面竖线得留
        s = s[:-1]
    # 按"未转义的竖线"切列，切完把转义竖线还原成字面竖线：与 Word/Excel 同口径，单元格内字面竖线要转义书写、非分隔符；
    # 旧实现一律按竖线切，会把一格拆两格、整行错位、还漏个转义反斜杠（§5d 绝不丢数据 / 不露记号）。
    return [c.replace(bs + "|", "|").strip() for c in re.split("(?<!" + bs + bs + ")" + "[|]", s)]


# 策略：① 常用 emoji → 该字体有的等义单色符号（保住含义，如 ✅→✓、⚠️→※、📈→↗）；
#       ② 变体选择符/零宽连接/键帽/肤色等隐形修饰字符去掉（它们本身也会渲成方框，如 ⚠️ 会渲成 □□）；
#       ③ 其余表情码点（基本都在星形面 U+1F000–U+1FAFF：🚀😀🎯🔥💡📊… 渲不出又无对口符号）→ 去掉。
# 仅 PDF 路径处理；Word/PPT 用系统字体、emoji 正常显示，保持不变。
_EMOJI_SUBST = {
    "✅": "√", "✔️": "√", "✔": "√", "☑️": "√", "✓": "√",
    "❌": "×", "✖️": "×", "✖": "×", "❎": "×", "✗": "×", "✘": "×",
    "⭐": "★", "🌟": "★", "✨": "★",
    "⚠️": "※", "⚠": "※",
    "📈": "↗", "📉": "↘",
    "➡️": "→", "⬅️": "←", "⬆️": "↑", "⬇️": "↓", "▶️": "▶", "◀️": "◀",
    "🔴": "●", "🟠": "●", "🟡": "●", "🟢": "●", "🔵": "●", "🟣": "●", "🟤": "●", "⚫": "●", "⚪": "○",
    "🔺": "▲", "🔻": "▼", "🔹": "◆", "🔸": "◆",
}
# 隐形修饰符：变体选择符 FE0E/FE0F、零宽连接 200D、键帽 20E3、肤色 1F3FB–1F3FF——本身也会渲成方框，去掉。
_EMOJI_STRIP = re.compile(
    "[" + chr(0xFE0E) + chr(0xFE0F) + chr(0x200D) + chr(0x20E3) + "\U0001F3FB-\U0001F3FF]"
)
_EMOJI_ASTRAL = re.compile("[\U0001F000-\U0001FAFF]")
# 渲染前要剔除的三类字符（与 docgen 同口径）：①C0 控制符（除 制表\t/换行\n/回车\r 外）：微软雅黑没字形、PIL 渲成方框；
# 常见来源是从 PDF/旧文档/转写抽出的正文夹着换页符 \x0c、空字符 \x00 等。②孤立代理项 \ud800-\udfff：Python3 里合法
# emoji 是单个码点(≥U+10000)、决不落在代理区，凡落该区必是上游解码残留的"半个代理"——PIL 渲不出会留方框，去掉（PDF 这边是"防方框"）。
# ③BMP 末两个非字符 U+FFFE / U+FFFF：XML 1.0 文法禁止、微软雅黑也无字形会渲成方框，一并去掉（与 docx/xlsx/pptx 同口径）。
_PDF_CTRL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def _deemoji_for_pdf(s: str) -> str:
    """把 emoji 与控制字符处理成微软雅黑渲得出的字形，绝不留"方框"（净室·仅 PDF 路径）。"""
    for k, v in _EMOJI_SUBST.items():
        if k in s:
            s = s.replace(k, v)
    s = _EMOJI_STRIP.sub("", s)  # 去隐形修饰符（变体选择符/ZWJ/键帽/肤色），它们也会渲成方框
    s = _EMOJI_ASTRAL.sub("", s)  # 星形面表情码点：渲不出、又无对口符号 → 去掉（不留方框）
    s = _PDF_CTRL.sub("", s)  # 控制字符（\x0c 换页符等）也会渲成方框 → 去掉；保留 \t\n\r 不破坏 Markdown 结构
    return s


def _parse_blocks(md: str):
    """Markdown → 块列表（与 docgen 同口径：标题/列表/表格/引用/分割线/代码/段落）。"""
    # PDF 用的微软雅黑没有 ☐/☑ 字形（会渲成缺字方块、勾选与否还分不清）；换成它有的字形：
    # □(空框)=待办、√(对勾)=已完成。仅 PDF 路径替换（Word/PPT 的系统字体有 ☐/☑、保持不变）。
    md = _deemoji_for_pdf((md or "").replace("☑", "√").replace("☐", "□"))
    lines = md.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks = []
    i, n = 0, len(lines)
    in_code, code_buf = False, []
    fence_lang = ""  # docs-ppt-20：当前代码围栏的语言（```chart 要转成数据表块，不渲成等宽代码）
    # 防丢内容 / 防毁版式：``` 代码围栏必须**成对**才认；落单 / 奇数个（未闭合，或正文里偶提一次 ``` ）一律不进代码态——
    # 否则一个杂散 ``` 会把它之后的整篇正文都当代码缓冲、最后摊成一个等宽代码块：表格塌成字面 | a | b | 文字、
    # 标题塌成 # 字样、列表塌成 - 字样，整段版式尽毁。与 Word(_md_to_blocks) / PPT / Excel 同口径（㊹/㊴/㊵）：
    # 成对才吞其间内容，落单则让后文照常解析（§5d 绝不丢产出，且不毁版式）。
    _honor_fences = (sum(1 for _ln in lines if _ln.strip().startswith("```")) % 2 == 0)
    while i < n:
        line = lines[i]
        s = line.strip()
        if s.startswith("```"):
            if _honor_fences:
                if in_code:
                    # ★docs-ppt-20（2026-09-12）：```chart 块在 PDF 里转成数据表块（信息不丢）；
                    #   解析不出有效系列 → 原样代码块兜底（一个字不丢）。
                    if fence_lang == "chart":
                        spec = None
                        try:
                            from . import pptxgen as _pptxgen  # noqa: F401 先经它把 pptxchart 完整装载（直引 pptxchart 在孤立导入顺序下会撞循环初始化，静默退化不可接受）
                            from . import pptxchart
                            spec = pptxchart._parse_chart_spec("\n".join(code_buf))
                        except Exception:  # noqa: BLE001
                            spec = None
                        if spec and spec.get("series"):
                            cats = spec.get("cats") or []
                            series = spec.get("series") or []
                            header = ["类别"] + [str(sx[0] or f"系列{ix + 1}") for ix, sx in enumerate(series)]
                            rows = [header]
                            for ci, cat in enumerate(cats):
                                row = [str(cat)]
                                for _name, vals in series:
                                    row.append(str(vals[ci]) if ci < len(vals) else "")
                                rows.append(row)
                            title = (spec.get("title") or "").strip()
                            if title:
                                blocks.append({"t": "p", "text": f"【图表】{title}"})
                            blocks.append({"t": "table", "rows": _normalize_rows(rows, len(header))})
                        else:
                            blocks.append({"t": "code", "lines": code_buf})
                    else:
                        blocks.append({"t": "code", "lines": code_buf})
                    code_buf, in_code = [], False
                else:
                    in_code = True
                    fence_lang = s[3:].strip().lower()  # docs-ppt-20：记下围栏语言
            i += 1  # 不论成对与否，``` 记号行本身都丢掉（不渲成字面 ``` ）
            continue
        if in_code:
            code_buf.append(line)
            i += 1
            continue
        if not s:
            i += 1
            continue
        if re.fullmatch(r"(---+|\*\*\*+|___+)", s):
            blocks.append({"t": "hr"})
            i += 1
            continue
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            blocks.append({"t": "h", "level": len(m.group(1)), "text": m.group(2).strip()})
            i += 1
            continue
        nxt = lines[i + 1] if i + 1 < n else ""
        # 表格：表头含竖线 + 下一行是分隔行。带边框沿用原判定；无边框（a | b / --- | ---）也认，无边框时要求分隔行含竖线（同 _md_to_blocks）。
        if "|" in s and _is_table_sep(nxt) and (s.startswith("|") or "|" in nxt):
            bordered = s.startswith("|")
            header = _split_row(lines[i])
            ncol = max(len(header), len(_split_row(nxt)))  # 列数以表头/分隔行为准（取大者）
            rows = [header]
            i += 2
            while i < n and lines[i].strip() and (
                lines[i].strip().startswith("|") if bordered else "|" in lines[i]
            ):
                rows.append(_split_row(lines[i]))
                i += 1
            blocks.append({"t": "table", "rows": _normalize_rows(rows, ncol)})
            continue
        if s.startswith(">"):
            blocks.append({"t": "quote", "text": s.lstrip(">").strip()})
            i += 1
            continue
        # ★docs-ppt-20（2026-09-12）：PPT 方言在 PDF 里的口径与 Word 一致——
        #   「版式：/布局：」行是排版指令 → 丢弃；「小结：/金句：/一句话：/要义：/takeaway:」→ 渲成引用块。
        if re.match(r"^(版式|布局)[:：]", s):
            i += 1
            continue
        mq = re.match(r"^(小结|金句|一句话|要义|takeaway)[:：]\s*(.*)$", s, re.I)
        if mq:
            qt = mq.group(2).strip()
            if qt:
                blocks.append({"t": "quote", "text": "小结：" + qt})
            i += 1
            continue
        _lvl = min((len(line) - len(line.lstrip())) // 2, 3)  # 行首缩进→嵌套层级（约 2 空格一级）
        m = re.match(r"^(\d+)[.)]\s+(.*)$", s)
        if m:
            blocks.append({"t": "li", "marker": m.group(1) + ".", "text": m.group(2).strip(), "level": _lvl})
            i += 1
            continue
        m = re.match(r"^[-*+]\s+(.*)$", s)
        if m:
            item_text = m.group(1).strip()
            # ★docs-ppt-20：数字卡方言「数值｜说明」→ 数值加粗、说明不丢（PDF 行内 **粗** 由既有行内记号渲染）。
            mstat = re.match(r"^([^\s｜]{1,24})\s*｜\s*(.+)$", item_text)
            if mstat:
                item_text = f"**{mstat.group(1)}**　{mstat.group(2)}"
            blocks.append({"t": "li", "marker": ("•", "◦", "▪")[min(_lvl, 2)], "text": item_text, "level": _lvl})
            i += 1
            continue
        # T128·独立成行的图片 `![说明](位置)`：成一个 image 块，渲染时整幅贴进版心（等比缩、不裁切、放不下自动换页）。
        # 只认**已经取到图**的（出稿入口 resolve_all 预解析过）；没取到的照旧当普通段落走文字，绝不吞行。
        if s.startswith("!["):
            _im = docimages.IMG_LINE_RE.match(s)
            if _im is not None and docimages.pool_get(_im.group(2)) is not None:
                blocks.append({"t": "image", "ref": _im.group(2).strip(), "alt": (_im.group(1) or "").strip()})
                i += 1
                continue
        blocks.append({"t": "para", "text": s})
        i += 1
    if in_code and any(c.strip() for c in code_buf):  # 兜底防丢（最后一道防线）：成对围栏已在上面正常闭合、落单围栏因不成对而压根没进代码态（见 _honor_fences），故此处常态下不触发；仅当文末仍意外停在代码态（如代码块内容里本身含 ``` 把奇偶数搅乱）才把缓冲补成一个代码块——绝不因缺一个收尾记号就把后面整段正文悄悄丢掉（用户铁律：绝不丢产出）。仅当真有内容才补，免得凭空多个空代码块。
        blocks.append({"t": "code", "lines": code_buf})
    return blocks


# 行头禁则（避头）：句读/收尾/右括号/右引号/单位符号等，不该被折到行首独占一格。
# 折行时若下一个排版单元是这些标点，就把上一行末字与它一并挤到下一行（零溢出，见 _Pager.wrap）。
_NO_LINE_START = set("。．，、；：！？）」』】》〉〕｝〗·…％℃°′″”’")
# 行尾禁则（避尾）：起始标点（左括号/左引号）不该独占行尾——折行时把它随下一行一起挪下去（同守零溢出）。
_NO_LINE_END = set("（「『【《〈〔｛〖〘〚“‘")


def _tokenize(text: str):
    """把一段文本切成排版单元：CJK/标点逐字成单元，连续 ASCII 词（含尾随空格）成单元——
    便于按宽度折行（中文逐字断、英文整词断）。"""
    toks = []
    buf = ""
    for ch in text:
        if ord(ch) < 128 and ch != " ":
            buf += ch
        else:
            if buf:
                toks.append(buf)
                buf = ""
            toks.append(ch)  # 空格或非 ASCII（中文）
    if buf:
        toks.append(buf)
    return toks


class _TextRecorder:
    """包一层 PIL 画布：照常画（像素一个不变），顺手记下每次写了什么字、写在哪、多大——供 PDF 叠隐形真文字层。
    每条记录：(x, 基线 y, 文字, 字号, 实际画出的宽)，单位都是页图像素。记不下就不记，绝不影响画页面。"""

    __slots__ = ("_d", "_runs")

    def __init__(self, draw, runs):
        self._d = draw
        self._runs = runs

    def text(self, xy, text, fill=None, font=None, *args, **kwargs):
        self._d.text(xy, text, fill, font, *args, **kwargs)
        try:
            s = "" if text is None else str(text)
            if s.strip() and font is not None and "\n" not in s and not kwargs.get("anchor"):
                ascent = font.getmetrics()[0]
                self._runs.append((float(xy[0]), float(xy[1]) + ascent, s, float(font.size),
                                   float(self._d.textlength(s, font=font))))
        except Exception:  # noqa: BLE001
            pass

    def __getattr__(self, name):
        return getattr(self._d, name)


class _Pager:
    def __init__(self, title: str):
        from PIL import Image, ImageDraw  # noqa

        self._Image, self._ImageDraw = Image, ImageDraw
        self.title = (title or "").strip()
        # 模块 E：在此**快照**品牌出稿令牌，整篇渲染期一致（默认＝INK/ACCENT/无 → 逐字节零回归）。
        self._head = _ACTIVE_HEAD
        self._accent = _ACTIVE_ACCENT
        self._footer_line = _ACTIVE_FOOTER_LINE
        _wm = _ACTIVE_WATERMARK
        self._wm_text = (str(_wm.get("text") or "").strip()[:60]) if _wm else None
        self._wm_pos = (str(_wm.get("position") or "br")) if _wm else "br"
        self._wm_rgb = _wm_gray(_wm.get("opacity")) if _wm else None
        self.font = _document_fonts()
        self.pages = []
        self.runs = []  # 与 pages 一一对应：每页画了哪些字（隐形文字层用）
        self.rules = []  # 与 pages 一一对应：每页表格的框线（页图底下垫同位置的矢量线，读回时据此还原行列）
        self._new_page()

    def _new_page(self):
        img = self._Image.new("RGB", (PAGE_W, PAGE_H), (255, 255, 255))
        self.img = img
        self.runs.append([])
        self.rules.append([])
        self.d = _TextRecorder(self._ImageDraw.Draw(img), self.runs[-1])
        self.y = MARGIN
        self.pages.append(img)
        self._page_started = True

    def _footer(self, idx, total):
        d = self.d
        y = PAGE_H - FOOTER_H + 6
        d.line([(MARGIN, y), (PAGE_W - MARGIN, y)], fill=RULE, width=1)
        f = self.font(15)
        # 左：文档标题；右：页码
        if self.title:
            d.text((MARGIN, y + 10), self.title[:40], font=f, fill=SUBINK)
        s = f"{idx} / {total}"
        w = d.textlength(s, font=f)
        d.text((PAGE_W - MARGIN - w, y + 10), s, font=f, fill=SUBINK)
        # —— 模块 E·§7.3 页脚品牌线（取 voice/tone）：居中、品牌主色小字，排在页脚分隔线上方的留白带里（不与标题/页码挤）。
        if self._footer_line:
            blf = self.font(14)
            blw = d.textlength(self._footer_line, font=blf)
            d.text(((PAGE_W - blw) // 2, PAGE_H - FOOTER_H - 38), self._footer_line, font=blf, fill=self._head)
        # —— 模块 E·§7.5 来源水印（默认关；开则浅色页脚/角标文本）：按 position 落到对应角，浅灰、绝不喧宾夺主。
        if self._wm_text:
            wf = self.font(14)
            ww = d.textlength(self._wm_text, font=wf)
            pos = self._wm_pos
            wx = (MARGIN if pos in ("tl", "bl") else
                  (PAGE_W - MARGIN - ww if pos in ("tr", "br") else (PAGE_W - ww) // 2))
            wy = (MARGIN // 2) if pos in ("tl", "tr") else (PAGE_H - FOOTER_H - 20)
            d.text((wx, wy), self._wm_text, font=wf, fill=self._wm_rgb)

    def ensure(self, h):
        if self.y + h > PAGE_H - MARGIN - FOOTER_H:
            self._new_page()

    def text_w(self, s, font):
        return self.d.textlength(s, font=font)

    def wrap(self, runs, font, max_w):
        return _wrap_runs(self.d, runs, font, max_w, self.font(font.size, bold=True))

    def wrap_plain(self, s, font, max_w):
        """把一行纯文本（如代码行）折成多行：短行原样返回；超长行**逐字硬断**铺到多行——
        绝不截断丢内容、也绝不冲出右边距（代码行不许阉割，长行该换行就换行）。"""
        if not s:
            return [""]
        if self.text_w(s, font) <= max_w:
            return [s]
        out, piece, pw = [], "", 0.0
        for ch in s:
            cw = self.text_w(ch, font)
            if piece and pw + cw > max_w:
                out.append(piece)
                piece, pw = "", 0.0
            piece += ch
            pw += cw
        if piece:
            out.append(piece)
        return out or [""]

    def draw_line(self, x, y, segs, font, fill, bold_font=None):
        return _draw_segs(self.d, x, y, segs, font, bold_font or font, fill)

    def para(self, runs, size=SZ_BODY, fill=INK, x0=None, indent=0, gap_after=10, bold_all=False, bold=False):
        x0 = MARGIN if x0 is None else x0
        font = self.font(size, bold=bold or bold_all)
        bfont = self.font(size, bold=True)
        max_w = PAGE_W - MARGIN - (x0 + indent)
        lh = int(size * LINE)
        for segs in self.wrap(runs, font, max_w):
            self.ensure(lh)
            self.draw_line(x0 + indent, self.y, segs, font, fill, bfont)
            self.y += lh
        self.y += gap_after

    def render(self, blocks):
        # 大标题
        if self.title:
            self.ensure(int(SZ_TITLE * 1.4))
            tf = self.font(SZ_TITLE, bold=True)
            for segs in self.wrap([(self.title, True)], tf, CONTENT_W):
                self.draw_line(MARGIN, self.y, segs, tf, self._head, tf)
                self.y += int(SZ_TITLE * 1.25)
            # 标题下一条暖蓝紫细线（品牌启用时＝品牌主色）
            self.d.line([(MARGIN, self.y + 2), (MARGIN + 120, self.y + 2)], fill=self._accent, width=3)
            self.y += 28

        for b in blocks:
            t = b["t"]
            if t == "h":
                lv = b["level"]
                size = SZ_H.get(lv, 21)
                self.y += 12 if lv <= 2 else 6
                self.para(_runs(b["text"]), size=size, fill=(self._accent if lv >= 3 else self._head), gap_after=8, bold=True)
            elif t == "para":
                self.para(_runs(b["text"]), gap_after=12)
            elif t == "li":
                marker = b["marker"]
                pad = min(b.get("level", 0), 3) * 24  # 每深一级再缩进，保留"要点→子要点"层次（level 0 即原样）
                mf = self.font(SZ_BODY, bold=False)
                mw = self.text_w(marker + " ", mf)
                # 画 marker（项目符号用暖蓝紫），正文挂悬缩进
                font = self.font(SZ_BODY)
                lh = int(SZ_BODY * LINE)
                lines = self.wrap(_runs(b["text"]), font, PAGE_W - MARGIN - (MARGIN + 28 + pad + mw))
                for k, segs in enumerate(lines):
                    self.ensure(lh)
                    if k == 0:
                        self.d.text((MARGIN + 28 + pad, self.y), marker, font=mf, fill=self._accent if marker == "•" else SUBINK)
                    self.draw_line(MARGIN + 28 + pad + mw, self.y, segs, font, INK, self.font(SZ_BODY, bold=True))
                    self.y += lh
                self.y += 4
            elif t == "quote":
                font = self.font(SZ_BODY)
                lh = int(SZ_BODY * LINE)
                lines = self.wrap(_runs(b["text"]), font, PAGE_W - MARGIN - (MARGIN + 26))
                top = self.y
                for segs in lines:
                    self.ensure(lh)
                    if self.y == MARGIN:
                        top = self.y
                    self.draw_line(MARGIN + 26, self.y, segs, font, SUBINK, self.font(SZ_BODY, bold=True))
                    self.y += lh
                self.d.rectangle([MARGIN, top, MARGIN + 5, self.y - int(SZ_BODY * (LINE - 1))], fill=QUOTE_BAR)
                self.y += 12
            elif t == "hr":
                self.ensure(20)
                self.d.line([(MARGIN, self.y + 8), (PAGE_W - MARGIN, self.y + 8)], fill=RULE, width=2)
                self.y += 24
            elif t == "code":
                font = self.font(SZ_BODY - 3)
                lh = int((SZ_BODY - 3) * 1.5)
                pad = 12
                code_w = PAGE_W - 2 * MARGIN - 2 * pad  # 代码区可用文字宽度
                for cl in b["lines"] or [""]:
                    for piece in self.wrap_plain(cl, font, code_w):  # 长行折行铺到多行，不再 [:200] 截断（绝不阉割代码）
                        self.ensure(lh + pad)
                        self.d.rectangle([MARGIN, self.y - 2, PAGE_W - MARGIN, self.y + lh], fill=CODE_BG)
                        self.d.text((MARGIN + pad, self.y + 2), piece, font=font, fill=(70, 76, 92))
                        self.y += lh
                self.y += 12
            elif t == "image":
                self._image(b.get("ref") or "", b.get("alt") or "")
            elif t == "table":
                self._table(b["rows"])
        # 页脚
        total = len(self.pages)
        for idx, img in enumerate(self.pages, start=1):
            self.img, self.d = img, _TextRecorder(self._ImageDraw.Draw(img), self.runs[idx - 1])
            self._footer(idx, total)

    def _image(self, ref, alt):
        """T128·正文配图：等比缩到版心宽；比整页可用高还高就再按整页高缩——**绝不裁切、绝不变形、绝不放大**。
        本页放不下就先换页，整幅落在下一页（不硬塞半张）。取不到图（正常不会走到）→ 落回 alt 文字，绝不吞块。"""
        a = docimages.pool_get(ref)
        if a is None:
            if alt:
                self.para([(alt, False)], gap_after=12)
            return
        avail_h = PAGE_H - 2 * MARGIN - FOOTER_H          # 整页可用高
        w, h = docimages.fit_scale(a.px_w, a.px_h, CONTENT_W, avail_h)
        self.ensure(h + 14)                               # 放不下 → 自动新起一页；换页后 self.img 已经换过
        try:
            im = self._Image.open(io.BytesIO(a.data)).convert("RGB").resize((w, h), self._Image.LANCZOS)
            self.img.paste(im, (MARGIN + (CONTENT_W - w) // 2, self.y))   # 居中
        except Exception:  # noqa: BLE001 单张图渲不出来绝不带崩整份 PDF
            if alt:
                self.para([(alt, False)], gap_after=12)
            return
        self.y += h + 14
        docimages.note_embedded()

    def _table(self, rows):
        if not rows:
            return
        ncols = max(len(r) for r in rows)
        rows = [r + [""] * (ncols - len(r)) for r in rows]
        col_w = CONTENT_W // ncols
        font = self.font(SZ_BODY - 2)
        bfont = self.font(SZ_BODY - 2, bold=True)
        lh = int((SZ_BODY - 2) * 1.4)
        cellpad = 10

        def layout_row(cells, is_header):
            face = bfont if is_header else font
            lines = [self.wrap(_runs(cell), face, col_w - 2 * cellpad) for cell in cells]
            return lines, max(map(len, lines), default=0) * lh + 2 * cellpad

        def draw_row(layout, is_header):
            lines, rh = layout
            y0 = self.y
            if is_header:
                self.d.rectangle([MARGIN, y0, MARGIN + CONTENT_W, y0 + rh], fill=TH_BG)
            x = MARGIN
            for ci in range(ncols):
                cf = bfont if is_header else font
                cellfill = INK if is_header else (50, 56, 66)
                ls = lines[ci]
                ty = y0 + cellpad
                for segs in ls:
                    self.draw_line(x + cellpad, ty, segs, cf, cellfill, bfont)
                    ty += lh
                x += col_w
            self.d.rectangle([MARGIN, y0, MARGIN + CONTENT_W, y0 + rh], outline=RULE, width=1)
            for ci in range(1, ncols):
                gx = MARGIN + ci * col_w
                self.d.line([(gx, y0), (gx, y0 + rh)], fill=RULE, width=1)
            # 同样的框线也记一份（2026-09-26 自检 F-08）：出 PDF 时垫在页图底下，读回时按它把这张表还原成行列
            x1 = MARGIN + CONTENT_W
            self.rules[-1].extend([(MARGIN, y0, x1, y0), (MARGIN, y0 + rh, x1, y0 + rh), (MARGIN, y0, MARGIN, y0 + rh), (x1, y0, x1, y0 + rh)]
                                  + [(MARGIN + ci * col_w, y0, MARGIN + ci * col_w, y0 + rh) for ci in range(1, ncols)])
            self.y = y0 + rh

        header = layout_row(rows[0], True)
        for ri, cells in enumerate(rows):
            y_before = self.y
            layout = layout_row(cells, False) if ri else header
            self.ensure(layout[1])
            # 跨页（ensure 触发换页、y 回到页顶）→ 先在新页顶重绘表头，长表翻页也认得清各列（与 Word 的 tblHeader 同口径）。
            if ri > 0 and self.y < y_before:
                draw_row(header, True)
            draw_row(layout, ri == 0)
        self.y += 14


_TEXT_LAYER_FONT = "OwlPdfTextLayer"


def _text_layer_font():
    """隐形文字层用的字体：与画页面同一份（优先随包开源思源黑体），按进程注册一次。取不到 → None。"""
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    if _TEXT_LAYER_FONT in pdfmetrics.getRegisteredFontNames():
        return _TEXT_LAYER_FONT
    path = _find_font(False)
    if not path:
        return None
    kw = {"subfontIndex": 0} if path.lower().endswith(".ttc") else {}
    pdfmetrics.registerFont(TTFont(_TEXT_LAYER_FONT, path, **kw))
    return _TEXT_LAYER_FONT


def _merge_runs(runs):
    """同一行、字号相同、首尾相接（缝隙不超过约大半个字宽）的相邻片段并成一整行——正文是逐字画的，不并的话每个字各成一段：
    有的读法读成一字一行、选中也一顿一顿。片段之间隔着明显空隙（被跳过没记的空格）就补一个空格。只剩空白的片段丢掉。"""
    out = []
    for x, y, s, size, w in runs:
        if out:
            px, py, ps, psize, pw = out[-1]
            gap = x - (px + pw)
            if abs(y - py) < 0.5 and abs(size - psize) < 0.01 and -0.5 <= gap <= size * 0.8:
                sep = " " if gap > size * 0.12 and not ps.endswith(" ") and not s.startswith(" ") else ""  # 中文字体的空格约 0.2 个字宽
                out[-1] = (px, py, ps + sep + s, psize, (x + w) - px)
                continue
        out.append((x, y, s, size, w))
    return [r for r in out if r[2].strip()]


def _build_pdf_text_layer(pages, page_pt, texts, title="", rules=None):
    """页图铺满整页 + 每行字对应位置叠一层隐形真文字（3 Tr）：宽度按实际画出的宽横向缩放对齐，选中框落在字上。
    rules（与 pages 一一对应的表格框线·页图像素）：先画成矢量线、再铺页图盖住——看上去一模一样，读回时据此把表格还原成行列。
    invariant=1：同样内容两次输出逐字节一致（不写时间戳、不带随机编号）。"""
    from reportlab import rl_config
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfgen import canvas

    fname = _text_layer_font()
    if not fname:
        raise RuntimeError("没有可嵌入的中文字体")
    pt_w, pt_h = page_pt
    buf = io.BytesIO()
    a85 = rl_config.useA85
    rl_config.useA85 = 0  # 只在这次生成期间关：页图原样按 JPEG 存（开着会把二进制转成文本编码、体积多四分之一）
    try:
        c = canvas.Canvas(buf, pagesize=(pt_w, pt_h), invariant=1)
        if title:
            c.setTitle(title)
        c.setCreator("OwlAgent（图片版页面 + 隐形文字层）")
        for pi, (img, runs) in enumerate(zip(pages, texts)):
            bio = io.BytesIO()
            img.save(bio, "JPEG", quality=86)
            kx = pt_w / float(img.size[0])
            ky = pt_h / float(img.size[1])
            page_rules = (rules[pi] if rules and pi < len(rules) else None) or ()
            if page_rules:  # 表格框线垫在页图底下（被图盖住、看不见）
                c.setLineWidth(0.5)
                for rx0, ry0, rx1, ry1 in page_rules:
                    c.line(rx0 * kx, pt_h - ry0 * ky, rx1 * kx, pt_h - ry1 * ky)
            c.drawImage(ImageReader(io.BytesIO(bio.getvalue())), 0, 0, width=pt_w, height=pt_h)
            for x, base_y, s, size_px, w_px in _merge_runs(runs):
                size = size_px * ky
                if size <= 0:
                    continue
                t = c.beginText()
                t.setTextRenderMode(3)
                t.setFont(fname, size)
                t.setTextOrigin(x * kx, pt_h - base_y * ky)
                natural = pdfmetrics.stringWidth(s, fname, size)
                if natural > 0 and w_px > 0:
                    t.setHorizScale(max(50.0, min(200.0, w_px * kx / natural * 100.0)))
                t.textOut(s)
                c.drawText(t)
            c.showPage()
        c.save()
    finally:
        rl_config.useA85 = a85
    return buf.getvalue()


def _build_pdf(pages, page_pt=(595.32, 841.92), texts=None, title="", rules=None) -> bytes:
    """把页图列表拼成 PDF（每页一张 JPEG 图铺满整页）。page_pt：页面尺寸（pt），默认 A4，幻灯版传 16:9。
    texts（与 pages 一一对应的「这页画了哪些字」）给了 → 叠隐形真文字层（见 _build_pdf_text_layer）；
    做不出来就落到下面的纯图片版（原样·逐字节不变）。"""
    if texts is not None and len(texts) == len(pages):
        try:
            return _build_pdf_text_layer(pages, page_pt, texts, title, rules)
        except Exception:  # noqa: BLE001 文字层是锦上添花：做不出来照旧出纯图片版
            pass
    PT_W, PT_H = page_pt
    objects = []

    def new_obj(content: bytes) -> int:
        objects.append(content)
        return len(objects)

    catalog_num = new_obj(b"")  # 1
    pages_num = new_obj(b"")    # 2
    kids = []
    for img in pages:
        bio = io.BytesIO()
        img.save(bio, "JPEG", quality=86)
        jpg = bio.getvalue()
        w, h = img.size
        img_num = new_obj(
            (
                b"<< /Type /XObject /Subtype /Image /Width %d /Height %d "
                b"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n"
                % (w, h, len(jpg))
            )
            + jpg
            + b"\nendstream"
        )
        content = b"q %.2f 0 0 %.2f 0 0 cm /Im0 Do Q" % (PT_W, PT_H)
        cont_num = new_obj(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
        page_num = new_obj(
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %.2f %.2f] "
            b"/Resources << /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_num, PT_W, PT_H, img_num, cont_num)
        )
        kids.append(page_num)

    objects[catalog_num - 1] = b"<< /Type /Catalog /Pages %d 0 R >>" % pages_num
    kids_str = b" ".join(b"%d 0 R" % k for k in kids)
    objects[pages_num - 1] = b"<< /Type /Pages /Count %d /Kids [%s] >>" % (len(kids), kids_str)

    out = io.BytesIO()
    out.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0] * (len(objects) + 1)
    for i, obj in enumerate(objects, start=1):
        offsets[i] = out.tell()
        out.write(b"%d 0 obj\n" % i)
        out.write(obj)
        out.write(b"\nendobj\n")
    xref_pos = out.tell()
    out.write(b"xref\n0 %d\n" % (len(objects) + 1))
    out.write(b"0000000000 65535 f \n")
    for i in range(1, len(objects) + 1):
        out.write(b"%010d 00000 n \n" % offsets[i])
    out.write(
        b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF"
        % (len(objects) + 1, catalog_num, xref_pos)
    )
    return out.getvalue()


def markdown_to_pdf(title: str, md: str, brand=None) -> bytes:
    """Markdown 成品内容 → PDF 字节（图片版页面，中文用系统字体渲染，绝不方框）。
    brand：模块 E·出稿入口下传的 brandstyle.doc_tokens() 令牌；None＝品牌未启用＝**逐字节零回归**（§7.3 落点单一）。"""
    _apply_doc_brand(brand)  # 落点单一：每次出稿前一次性装配/复位（None→复位默认，绝不让上份品牌泄漏）
    # 与 Word 同口径：大标题与正文去重——没传 title 就把正文首个「# 标题」提为大标题；
    # 传了 title 且与正文首个标题同名则移除正文那个，防"大标题 + 同名一级标题"在 PDF 里重复出现两次。
    from .docgen import _title_and_body
    # T128·一次性预解析：取得到的图原样留着并进 pool，取不到的就地改写成回退文字并记进回执台账（渲染层零 I/O）
    md, _pool = docimages.resolve_all(md or "")
    docimages.set_pool(_pool)
    title, md = _title_and_body(title, md)
    title = _deemoji_for_pdf(title or "")  # 标题不经 _parse_blocks → 单独去 emoji，封面/页眉页脚也绝不出方框
    blocks = _parse_blocks(md or "")
    pager = _Pager(title or "")
    pager.render(blocks)
    return _build_pdf(pager.pages, texts=pager.runs, title=title or "", rules=pager.rules)


# —— 幻灯版 PDF（用户 2026-06-13：要"PPT 转 PDF"，但不许依赖 LibreOffice，得随包自足）——
# 净室自足：同样 PIL 渲染、stdlib 拼 PDF，但每页是 **16:9 幻灯页**（封面 + 每个 #/## 一页、要点大字排版），
# 看起来就是"幻灯片版 PDF"（而非 A4 文档），随包 Python+PIL 即可，换电脑/给同事都不用装任何东西。
_S_W, _S_H = 1600, 900          # 16:9 渲染像素
_S_MX = 120                     # 左右页边距
_S_PT = (720.0, 405.0)          # PDF 页（pt）：16:9


def _wrap_runs(draw, runs, font, max_w, bold_font=None):
    """折行（含超长不可断串逐字硬断）；返回多行，每行 [(tok,bold)]。文档和幻灯片按实际绘制的字重测宽。"""
    lines, cur, cur_w = [], [], 0.0
    bold_font = bold_font or font
    for text, bold in runs:
        face = bold_font if bold else font
        for tok in _tokenize(text):
            w = draw.textlength(tok, font=face)
            if w > max_w:
                if cur:
                    lines.append(cur)
                    cur, cur_w = [], 0.0
                piece, pw = "", 0.0
                for ch in tok:
                    cw = draw.textlength(ch, font=face)
                    if piece and pw + cw > max_w:
                        lines.append([(piece, bold)])
                        piece, pw = "", 0.0
                    piece += ch
                    pw += cw
                if piece:
                    cur, cur_w = [(piece, bold)], pw
                continue
            if cur and cur_w + w > max_w:
                placed = False
                # 避头（行头禁则）：把"行尾禁则标点串 + 前一正常字"整组挪到下一行，
                # 使行首是正常字符（连续 ）。/」。不残留）；逐位回退、严守零溢出。
                if tok in _NO_LINE_START and len(cur) >= 2:
                    gw, cut, s = 0.0, -1, len(cur)
                    while s - 1 >= 1:
                        s -= 1
                        cw = draw.textlength(cur[s][0], font=bold_font if cur[s][1] else font)
                        if gw + cw + w > max_w:
                            break
                        gw += cw
                        if cur[s][0] not in _NO_LINE_START:
                            cut = s
                            break
                    if cut >= 1:
                        grp = cur[cut:]
                        del cur[cut:]
                        lines.append(cur)
                        cur, cur_w = grp, gw
                        placed = True
                if not placed:
                    # 避尾（行尾禁则）：行末起始标点随下一行一起挪下去，同守零溢出。
                    lw = draw.textlength(cur[-1][0], font=bold_font if cur[-1][1] else font)
                    carry = cur.pop() if (len(cur) >= 2 and cur[-1][0] in _NO_LINE_END
                                          and lw + w <= max_w) else None
                    lines.append(cur)
                    cur, cur_w = ([carry], lw) if carry else ([], 0.0)
                    if tok == " ":
                        continue
            cur.append((tok, bold))
            cur_w += w
    if cur:
        lines.append(cur)
    return lines or [[("", False)]]


def _draw_segs(draw, x, y, segs, font, bfont, fill):
    for tok, bold in segs:
        face = bfont if bold else font
        draw.text((x, y), tok, font=face, fill=fill)
        x += draw.textlength(tok, font=face)
    return x


def _extract_pptx_slides(pptx_bytes: bytes):
    """从 .pptx 字节里逐页抽取「标题 + 要点」（净室·只用 stdlib zip/xml）。
    启发式：每页最大字号那条＝标题；字号 >1300（百分之一点）且非最大的＝要点；
    更小的（~1100，页脚/页码）丢掉。供"把已有 PPT 真转 PDF"用——用的是文件本体、不靠模型回忆内容。"""
    import io as _io
    import re as _re
    import zipfile as _zip
    from xml.etree import ElementTree as _ET

    A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
    z = _zip.ZipFile(_io.BytesIO(pptx_bytes))
    names = sorted(
        [n for n in z.namelist() if _re.match(r"ppt/slides/slide\d+\.xml$", n)],
        key=lambda x: int(_re.search(r"(\d+)", x).group()),
    )
    slides = []
    for sn in names:
        try:
            root = _ET.fromstring(z.read(sn))
        except Exception:
            continue
        paras = []
        for p in root.iter(A + "p"):
            txt = "".join(t.text or "" for t in p.iter(A + "t")).strip()
            if not txt:
                continue
            sz = 0
            for rpr in p.iter(A + "rPr"):
                if rpr.get("sz"):
                    try:
                        sz = max(sz, int(rpr.get("sz")))
                    except ValueError:
                        pass
            paras.append((sz, txt))
        if not paras:
            continue
        maxsz = max(s for s, _ in paras)
        title = " ".join(t for s, t in paras if s == maxsz)
        lines = [t for s, t in paras if s != maxsz and s > 1300]
        slides.append({"title": title, "lines": lines})
    return slides


def pptx_to_slides_pdf(pptx_bytes: bytes) -> bytes:
    """把**已有 .pptx 文件本体**真转成幻灯版 PDF（抽文字 → 幻灯版渲染）。随包自足、无 LibreOffice。"""
    slides = _extract_pptx_slides(pptx_bytes)
    if not slides:
        raise RuntimeError("这个 PPT 里没读到可转换的文字内容")
    doc_title = slides[0]["title"] if slides else "演示文稿"
    parts = []
    for s in slides:
        parts.append("## " + (s["title"] or ""))
        for ln in s["lines"]:
            parts.append("- " + ln)
    return markdown_to_slides_pdf(doc_title, "\n".join(parts))


def markdown_to_slides_pdf(title: str, md: str) -> bytes:
    """Markdown 成品内容 → **幻灯版 PDF**（16:9，封面 + 逐节成页、要点大字），随包自足、无外部依赖。"""
    from PIL import Image, ImageDraw  # noqa

    font = _document_fonts()

    # 清单 [ ]/[x] → 复选框符号（与 docx/pptx/文档版PDF 一致；幻灯版 PDF 不经 _title_and_body，故这里单独处理）。
    from .docgen import _checkboxify

    md = _checkboxify(md or "")
    # T128·一次性预解析（幻灯版同款，卡片没提但不补就会静默丢图）：取得到的图进 pool，取不到的改写成文字。
    md, _pool = docimages.resolve_all(md or "")
    docimages.set_pool(_pool)
    # 把块按"#/## 起一页"切成若干幻灯。
    blocks = _parse_blocks(md or "")
    slides, cur = [], None
    for b in blocks:
        if b["t"] == "h" and b.get("level", 1) <= 2:
            cur = {"title": b["text"], "blocks": []}
            slides.append(cur)
        else:
            if cur is None:
                cur = {"title": "", "blocks": []}
                slides.append(cur)
            cur["blocks"].append(b)

    doc_title = (title or "").strip() or (slides[0]["title"] if slides else "演示文稿")
    doc_title = _deemoji_for_pdf(doc_title)  # 标题不经 _parse_blocks → 单独去 emoji（封面/页脚标题也绝不出方框）
    # 去掉"只有标题、且标题就是封面大标题"的空页（# 大标题已在封面，免得多出一张空页）。
    slides = [s for s in slides if s["blocks"] or (s["title"].strip() and s["title"].strip() != doc_title)]
    pages = []
    title = doc_title

    # 封面页：暖蓝紫渐变带 + 居中大标题。
    cover = Image.new("RGB", (_S_W, _S_H), (250, 250, 253))
    runs_all = [[]]  # 与 pages 一一对应：每页画了哪些字（隐形文字层用）
    cd = _TextRecorder(ImageDraw.Draw(cover), runs_all[0])
    for y in range(_S_H):  # 自上而下淡淡的暖蓝紫渐变
        t = y / _S_H
        cd.line([(0, y), (_S_W, y)], fill=(int(248 - 14 * t), int(248 - 12 * t), int(253 - 4 * t)))
    cd.rectangle([0, 0, _S_W, 18], fill=ACCENT)
    cd.rectangle([0, _S_H - 18, _S_W, _S_H], fill=ACCENT)
    tf = font(78, True)
    tlines = _wrap_runs(cd, [(title, True)], tf, _S_W - 2 * _S_MX)
    th = len(tlines) * int(78 * 1.3)
    ty = (_S_H - th) // 2
    for segs in tlines:
        lw = sum(cd.textlength(t, font=tf) for t, _ in segs)
        _draw_segs(cd, (_S_W - lw) // 2, ty, segs, tf, tf, INK)
        ty += int(78 * 1.3)
    cd.line([(_S_W // 2 - 70, ty + 6), (_S_W // 2 + 70, ty + 6)], fill=ACCENT, width=4)
    pages.append(cover)

    # 正文幻灯：左侧暖蓝紫竖条 + 标题 + 要点/段落（大字）。
    # 一页放不下就接着开一页（2026-09-23）：标题照旧、不加「（续）」（与 PPT 同一条规矩）。此前超出一页的内容直接不画了——
    #   一个小节 20 条要点只留下前 10 条、回执照说「已生成」；放不下的图也被丢掉。现在每一行画之前先看放不放得下，
    #   放不下先换页；图在本页剩的地方会被压得太小就整张挪到下一页。页码等所有页排完再统一编（第几页 / 共几页）。
    body = []  # 正文页 (img, d)：页码最后统一画
    bottom = _S_H - 90

    def _new_slide(sl_title):
        img = Image.new("RGB", (_S_W, _S_H), (255, 255, 255))
        runs_all.append([])
        d = _TextRecorder(ImageDraw.Draw(img), runs_all[-1])
        d.rectangle([0, 0, 20, _S_H], fill=ACCENT)
        y = 96
        if sl_title:
            htf = font(54, True)
            for segs in _wrap_runs(d, _runs(sl_title), htf, _S_W - _S_MX - 60):
                _draw_segs(d, _S_MX, y, segs, htf, htf, INK)
                y += int(54 * 1.25)
            d.line([(_S_MX, y + 4), (_S_MX + 110, y + 4)], fill=ACCENT, width=5)
            y += 48
        pages.append(img)
        body.append((img, d))
        return img, d, y

    bf = font(34)
    bfb = font(34, True)
    for sl in slides:
        img, d, y = _new_slide(sl["title"])
        top = y  # 本页正文起点：页首那一行不管多高都照画（绝不无限换页）

        def _room(lh):
            nonlocal img, d, y, top
            if y + lh > bottom and y > top:
                img, d, y = _new_slide(sl["title"])
                top = y

        for b in sl["blocks"]:
            t = b["t"]
            if t in ("para", "li"):
                indent = _S_MX + 44
                lh = int(34 * 1.5)
                for k, segs in enumerate(_wrap_runs(d, _runs(b["text"]), bf, _S_W - indent - 80, bfb)):
                    _room(lh)
                    if k == 0:
                        d.text((_S_MX, y + 2), "›", font=font(34, True), fill=ACCENT)  # 项目符号
                    _draw_segs(d, indent, y, segs, bf, bfb, (44, 50, 62))
                    y += lh
                y += 12
            elif t == "h":
                shf = font(38, True)
                lh = int(38 * 1.4)
                for segs in _wrap_runs(d, _runs(b["text"]), shf, _S_W - _S_MX - 60):
                    _room(lh)
                    _draw_segs(d, _S_MX, y, segs, shf, shf, ACCENT)
                    y += lh
                y += 6
            elif t == "image":
                # T128·幻灯版配图：整幅等比放进本页剩余空间（绝不裁切、绝不放大）；剩的地方会把它压到换页后
                #   六成以下的大小，就整张挪到下一页放（绝不硬塞、也绝不丢图）。
                _a = docimages.pool_get(b.get("ref") or "")
                if _a is not None:
                    _w, _h = docimages.fit_scale(_a.px_w, _a.px_h, _S_W - 2 * _S_MX, _S_H - y - 110)
                    _wf, _hf = docimages.fit_scale(_a.px_w, _a.px_h, _S_W - 2 * _S_MX, _S_H - top - 110)
                    if y > top and (_h <= 40 or _h < _hf * 0.6):
                        img, d, y = _new_slide(sl["title"])
                        top = y
                        _w, _h = _wf, _hf
                    if _h > 40:
                        try:
                            _im = Image.open(io.BytesIO(_a.data)).convert("RGB").resize((_w, _h), Image.LANCZOS)
                            img.paste(_im, (_S_MX + (_S_W - 2 * _S_MX - _w) // 2, y))
                            y += _h + 16
                            docimages.note_embedded()
                        except Exception:  # noqa: BLE001 单张图渲不出来绝不带崩整份 PDF
                            pass
            elif t == "table":
                # 幻灯里表格简化为"每行一条"（中点分隔、表头加粗），避免挤；详尽网格表更适合文档版。
                lh = int(34 * 1.45)
                for ri, row in enumerate(b["rows"]):
                    line = " · ".join(c for c in row if c.strip())
                    runs = _runs(line)
                    if ri == 0:  # 表头行加粗，凸显结构
                        runs = [(t_, True) for (t_, _b) in runs]
                    for segs in _wrap_runs(d, runs, bf, _S_W - _S_MX - 80, bfb):
                        _room(lh)
                        _draw_segs(d, _S_MX + 44, y, segs, bf, bfb, (44, 50, 62))
                        y += lh
                y += 10
    # 页脚页码：所有页排完再统一编
    ff = font(22)
    total = len(body)
    for i, (img, d) in enumerate(body, start=1):
        s = f"{i} / {total}"
        d.text((_S_W - _S_MX - d.textlength(s, font=ff), _S_H - 56), s, font=ff, fill=SUBINK)
        if title:
            d.text((_S_MX, _S_H - 56), title[:36], font=ff, fill=SUBINK)
    return _build_pdf(pages, _S_PT, texts=runs_all, title=title or "")
