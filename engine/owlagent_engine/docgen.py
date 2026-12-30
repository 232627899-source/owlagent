"""文档生成：Markdown → python-docx 排版的 .docx（Word）字节。

python-docx 负责文档包、图片、页眉页脚与超链接关系；目录域、PAGE 域和整页背景锚点
使用它的 XML 接口补齐。目录真实页码由 LibreOffice + Poppler 量出后回写。

支持的 Markdown 子集（足够做纪要/报告/整理稿）：
  # / ## / ###（标题，进目录）、普通段落、- / * / 1.（项目符号/编号列表）、
  | 表格 |、> 引用、--- 分隔线、行内 **粗体** *斜体* `代码`。
其余记号按纯文本处理（绝不报错、绝不丢内容）。

对外只暴露 `markdown_to_docx(title, md) -> bytes`。
"""

from __future__ import annotations

import base64
import io
import os
import re
import math
import time
import shutil
import tempfile
import unicodedata

from . import docformat as _dfmt  # 文档格式（记忆面板「文档格式」页签下发；未启用＝全走出厂版式·零回归）
from . import docimages  # T128·四格式嵌图的单一真源（模块级只依赖标准库，不成环）

# 默认字体（用户 2026-07-30 明令：用户没指定时默认思源黑体 Light；开源 SIL OFL 可商用、随包内置字体文件）。
# 同时铺到 ascii/hAnsi/eastAsia/cs，确保中英文都用它。
FONT = "Noto Sans SC Light"

# 标题层级配色（对齐用户范本排版的"深藏蓝 → 中蓝 → 暖金"三色梯度）：原先各级标题同一抹藏青蓝、
# 多级目录读起来一片平、层次分不清；范本是一级深、二级中、三级金，层级一眼分明、整篇更像正式出版物。
# 一级与整篇大标题沿用既有品牌藏青蓝（与 PDF/Excel/PPT 同色，全产品一个调子），二三级才渐变到蓝、金。
H1_COLOR = "1F3864"  # 深藏青蓝（一级标题 / 整篇大标题，与全产品品牌色一致）
H2_COLOR = "1E4A92"  # 中蓝（二级标题）
H3_COLOR = "C8951A"  # 暖金（三级标题，点缀提亮、与蓝色拉开层次）
# 正文墨色：用柔和深墨而非刺眼纯黑——与本引擎 PDF 生成器同色（pdfgen.INK=(32,36,44)=#20242C），
# 范本正文亦用近似深墨(#2F343F)。同一份内容导成 Word / PDF 墨色一致，整篇更柔和耐读、更显精致。
BODY_INK = "20242C"

# —— 模块 E·品牌出稿令牌（品牌字体/页眉 LOGO/页脚品牌线/装饰色 + §7.5 来源水印）——
# Word 文字色独立：只读文档格式或显式覆盖，不随品牌配色变化；Excel 装饰配色保持原行为。
# 「落点单一」：由 make_document 出稿入口从 brandstyle.doc_tokens() 取来、在调 markdown_to_docx/markdown_to_xlsx 前一次性
# 装好（_apply_doc_brand），其它路径（聊天存档 archive_to_docx 等）一律复位为默认。缺省＝下列常量＝品牌未启用＝
# **逐字节零回归**（绝不误染普通出稿）。引擎每条消息一个进程、无并发，模块级状态安全；每次入口都重设，多次出稿互不串。
_ACTIVE_FONT = FONT          # 东亚(中文)字体
_ACTIVE_FONT_LATIN = None    # 西文字体：None＝跟随 _ACTIVE_FONT（即默认全套 FONT）
_ACTIVE_TITLE_HEX = H1_COLOR # 品牌装饰主色：Word 表头底/引用条/标题分隔线、Excel 标题条
_ACTIVE_H2_HEX = H2_COLOR    # 品牌二级色：Excel 表头与斑马纹；Word 文字不读这个品牌色槽
_ACTIVE_H3_HEX = H3_COLOR    # 品牌三级色（共用装配保留；Word 文字不读这个品牌色槽）
_ACTIVE_WORD_H1_HEX = H1_COLOR # Word 大标题/一级标题/列表记号/链接/页脚文字；不跟随品牌配色
_ACTIVE_WORD_H2_HEX = H2_COLOR # Word 二级标题文字；由文档格式或显式覆盖决定
_ACTIVE_WORD_H3_HEX = H3_COLOR # Word 三级标题文字；由文档格式或显式覆盖决定
# 是否真套了「品牌色」（doc_tokens 带 title_hex 时为真）。Word 文字使用上面的独立色槽；
# Excel 既有三蓝(1F4E79/2E75B6/D6E4F0)与本档默认值**不同**，必须靠此旗：关→保留 Excel 既有蓝（逐字节零回归），
# 开→才换成品牌色派生。只在「品牌色生效」时改 Excel 配色，绝不因水印/字体单独开就误改 Excel 既有蓝。
_ACTIVE_BRAND_COLORS = False
_ACTIVE_LOGO = None          # 页眉 LOGO 原图字节（PNG/JPEG）；None＝不放页眉
_ACTIVE_FOOTER_LINE = None   # 页脚品牌线（取 voice/tone）；None＝只保留原页码
_ACTIVE_WATERMARK = None     # 来源水印 {text,position,opacity}；None＝无水印（默认关→零回归）

# —— T128·正文嵌图：本份 .docx 的图片部件台账 ——
# 生命周期＝一次 markdown_to_docx / archive_to_docx 装配（入口清零，绝不让上一份的图漏进这一份）。
_DOC_MEDIA: list = []        # [(rid, "word/media/imageN.ext", bytes, ext)]：按出场顺序，一张图一个部件
_DOC_MEDIA_SEEN: dict = {}   # 字节摘要 -> rid：同一张图在一份文档里只落一个 media 部件，多处引用共用（不让 .docx 白白变大）
_DOC_MEDIA_N = [0]           # 图片出场序号（docPr id 用，必须逐个不同）
# C1-C·正文真超链接：与图片**共用同一个 rId 序号盒子**。
# 两族各起一套计数必然撞号（图片从 rId5 起、链接也从 rId5 起）→ 产出一份 Word 判「需要修复」的坏包。
_DOC_LINKS: list = []        # [(rid, url)]：按出场顺序，一个外部地址一个关系
_DOC_LINKS_SEEN: dict = {}   # url -> rid：同一地址在一份文档里只落一个关系
_DOC_REL_N = [4]             # 已占用到 rId4（rId1 样式 / rId2 设置 / rId3 页脚 / rId4 页眉），正文关系从 rId5 起


def _next_rid() -> str:
    """正文关系的下一个 rId（图片与超链接同一个盒子取号，绝不相撞）。"""
    _DOC_REL_N[0] += 1
    return "rId%d" % _DOC_REL_N[0]


def _reset_doc_media() -> None:
    """每份文档装配前清零图片/超链接部件台账（与 _reset_doc_brand 同样的「落点单一」纪律）。"""
    _DOC_MEDIA.clear()
    _DOC_MEDIA_SEEN.clear()
    _DOC_MEDIA_N[0] = 0
    _DOC_LINKS.clear()
    _DOC_LINKS_SEEN.clear()
    _DOC_REL_N[0] = 4


def _i_tag() -> str:
    """斜体标记：文档格式开了「禁倾斜」就返回空串（《示例机器人文档程序》的硬规矩：Word/Excel 一律不带斜体）。"""
    return "" if _dfmt.value("noItalic", False) else "<w:i/>"


_LAYOUT_COMPACT = 0


def _sz(key: str, fallback: float) -> int:
    """字号：文档格式里的 pt → OOXML 半磅（w:sz）；没启用/脏值就用原常量（零回归）。"""
    try:
        value = float(_dfmt.value(key, fallback))
        if key == "sizeBody" and _LAYOUT_COMPACT:
            value = max(9.5, value - 0.5 * _LAYOUT_COMPACT)
        return max(1, int(round(value * 2)))
    except (TypeError, ValueError):
        return max(1, int(round(fallback * 2)))


def _ok_hex(h):
    """规整成 6 位大写十六进制（不带 #）；认不出回 None。doc_tokens 已去 #，这里再兜一层防脏值带崩出稿。"""
    if not h:
        return None
    s = str(h).strip().lstrip("#").upper()
    if len(s) == 6 and all(c in "0123456789ABCDEF" for c in s):
        return s
    return None


def _img_size(b: bytes):
    """读 PNG/JPEG 像素宽高（纯标准库 struct）；认不出回 None。供页眉 LOGO 等比缩放用（绝不拉伸变形，守品牌禁用项）。"""
    import struct
    try:
        if b[:8] == b"\x89PNG\r\n\x1a\n":  # PNG：IHDR 取宽高
            w, h = struct.unpack(">II", b[16:24])
            if w and h:
                return int(w), int(h)
        if b[:2] == b"\xff\xd8":  # JPEG：扫描 SOF 段取宽高
            i, n = 2, len(b)
            while i + 9 < n:
                if b[i] != 0xFF:
                    i += 1
                    continue
                marker = b[i + 1]
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    h, w = struct.unpack(">HH", b[i + 5:i + 9])
                    if w and h:
                        return int(w), int(h)
                if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                seglen = struct.unpack(">H", b[i + 2:i + 4])[0]
                i += 2 + seglen
    except Exception:  # noqa: BLE001
        pass
    return None


def _brand_rfonts(with_cs: bool = True) -> str:
    """当前品牌字体的 <w:rFonts> 片段：中文(eastAsia[/cs])走中文字体，西文(ascii/hAnsi)走西文字体（没配西文则同中文）。
    默认（未启用品牌）＝四槽全 FONT，与原 docDefaults 逐字节一致（零回归）。with_cs=False 用于原本不含 cs 的页脚 run。"""
    zh = _ACTIVE_FONT
    latin = _ACTIVE_FONT_LATIN or zh
    cs = f' w:cs="{zh}"' if with_cs else ""
    return f'<w:rFonts w:ascii="{latin}" w:hAnsi="{latin}" w:eastAsia="{zh}"{cs}/>'


def _set_doc_brand(*, font_zh=None, font_en=None, title_hex=None, h2_hex=None, h3_hex=None,
                   logo=None, footer_line=None, watermark=None) -> None:
    """装配品牌字体与装饰色，并把 Word 文字色独立复位，避免品牌令牌改变文字颜色。"""
    global _ACTIVE_FONT, _ACTIVE_FONT_LATIN, _ACTIVE_TITLE_HEX, _ACTIVE_H2_HEX, _ACTIVE_H3_HEX
    global _ACTIVE_WORD_H1_HEX, _ACTIVE_WORD_H2_HEX, _ACTIVE_WORD_H3_HEX
    global _ACTIVE_LOGO, _ACTIVE_FOOTER_LINE, _ACTIVE_WATERMARK, _ACTIVE_BRAND_COLORS
    _ACTIVE_FONT = (font_zh or "").strip() or FONT
    _ACTIVE_FONT_LATIN = (font_en or "").strip() or None
    _ACTIVE_TITLE_HEX = _ok_hex(title_hex) or H1_COLOR
    _ACTIVE_H2_HEX = _ok_hex(h2_hex) or H2_COLOR
    _ACTIVE_H3_HEX = _ok_hex(h3_hex) or H3_COLOR
    _ACTIVE_WORD_H1_HEX = H1_COLOR
    _ACTIVE_WORD_H2_HEX = H2_COLOR
    _ACTIVE_WORD_H3_HEX = H3_COLOR
    _ACTIVE_BRAND_COLORS = bool(_ok_hex(title_hex))  # 只要下发了合法品牌主色就算「品牌色生效」（Excel 才换配色）
    _ACTIVE_LOGO = bytes(logo) if (isinstance(logo, (bytes, bytearray)) and len(logo) >= 64) else None
    fl = (footer_line or "").strip()
    _ACTIVE_FOOTER_LINE = fl[:120] or None
    _ACTIVE_WATERMARK = watermark if (isinstance(watermark, dict) and (str(watermark.get("text") or "")).strip()) else None


def _reset_doc_brand() -> None:
    """复位为默认（聊天存档等非品牌出稿、及每次出稿入口前调用，绝不让品牌泄漏到不该染的产出）。"""
    _set_doc_brand()


def _apply_doc_brand(tok) -> None:
    """装配品牌令牌；配色只进装饰与 Excel 色槽，Word 文字色由独立槽承载。"""
    if not tok:
        _reset_doc_brand()
        return
    _set_doc_brand(
        font_zh=tok.get("font_zh"), font_en=tok.get("font_en"),
        title_hex=tok.get("title_hex"), h2_hex=tok.get("accent_hex"), h3_hex=tok.get("gold_hex"),
        logo=tok.get("logo"), footer_line=tok.get("footer_line"), watermark=tok.get("watermark"),
    )


def _apply_doc_format_fonts(brand) -> None:
    """文档格式里的字体：仅当**品牌风格没配字体**时生效（品牌＞文档格式＞出厂）。
    与管理员出厂覆盖同一优先级规则——绝不抢用户此刻在品牌页签里明确选的字体。"""
    global _ACTIVE_FONT, _ACTIVE_FONT_LATIN
    if not _dfmt.active():
        return
    if isinstance(brand, dict) and (brand.get("font_zh") or "").strip():
        return
    zh = str(_dfmt.value("fontZh", "") or "").strip()
    en = str(_dfmt.value("fontEn", "") or "").strip()
    if zh:
        _ACTIVE_FONT = zh
    if en:
        _ACTIVE_FONT_LATIN = en


def _apply_doc_format_logo(brand) -> None:
    """文档格式的页眉 LOGO：品牌令牌没给 LOGO 时，用文档格式随负载带来的那张（页签里「页眉 LOGO」）。
    这样品牌主题关着、只要文档格式开着，页眉照样有 LOGO（与页签上看到的缩略图一致）。"""
    global _ACTIVE_LOGO
    if _ACTIVE_LOGO is not None or not _dfmt.active():
        return
    b = brand if isinstance(brand, dict) else {}
    if b.get("logo"):
        return
    b64 = str(_dfmt.section("header").get("logoB64") or "")
    if not b64:
        return
    try:
        data = base64.b64decode(b64)
    except Exception:  # noqa: BLE001 坏 base64 → 不放 LOGO，其余照常
        return
    if data and len(data) >= 64:
        _ACTIVE_LOGO = data


def _apply_doc_format_colors(brand) -> None:
    """Word 文字色只读文档格式与默认设置，不读品牌色；品牌装饰色仍保留。"""
    global _ACTIVE_TITLE_HEX, _ACTIVE_H2_HEX, _ACTIVE_H3_HEX
    global _ACTIVE_WORD_H1_HEX, _ACTIVE_WORD_H2_HEX, _ACTIVE_WORD_H3_HEX
    if not _dfmt.active():
        return
    b = brand if isinstance(brand, dict) else {}
    hd = _dfmt.section("headings")

    def _hx(v):
        s = str(v or "").strip().lstrip("#").upper()
        return s if len(s) == 6 and all(c in "0123456789ABCDEF" for c in s) else ""

    c1, c2, c3 = _hx(hd.get("h1")), _hx(hd.get("h2")), _hx(hd.get("h3"))
    if c1:
        _ACTIVE_WORD_H1_HEX = c1
        if not b.get("title_hex"):
            _ACTIVE_TITLE_HEX = c1
    if c2:
        _ACTIVE_WORD_H2_HEX = c2
        if not b.get("accent_hex"):
            _ACTIVE_H2_HEX = c2
    if c3:
        _ACTIVE_WORD_H3_HEX = c3
        if not b.get("gold_hex"):
            _ACTIVE_H3_HEX = c3


def _apply_doc_overrides(brand, ov) -> None:
    """叠加管理员字体与装饰色覆盖；Word 文字色独立覆盖，不被品牌配色抢占。"""
    global _ACTIVE_FONT, _ACTIVE_TITLE_HEX, _ACTIVE_H2_HEX, _ACTIVE_H3_HEX
    global _ACTIVE_WORD_H1_HEX, _ACTIVE_WORD_H2_HEX, _ACTIVE_WORD_H3_HEX
    if not isinstance(ov, dict) or not ov:
        return
    b = brand if isinstance(brand, dict) else {}
    # 默认中文字体：品牌没配字体时才用管理员覆盖字体（Word / Excel 同一 _ACTIVE_FONT；PPT 字体在 tools.py 另行兜底）。
    if not (b.get("font_zh") or "").strip():
        f = str(ov.get("font") or "").strip()
        if f:
            _ACTIVE_FONT = f
    # Word 文字色始终接受显式覆盖；装饰色仍保持品牌＞覆盖＞出厂。绝不翻 _ACTIVE_BRAND_COLORS 旗。
    h = _ok_hex(ov.get("word_h1"))
    if h:
        _ACTIVE_WORD_H1_HEX = h
        if not b.get("title_hex"):
            _ACTIVE_TITLE_HEX = h
    h = _ok_hex(ov.get("word_h2"))
    if h:
        _ACTIVE_WORD_H2_HEX = h
        if not b.get("accent_hex"):
            _ACTIVE_H2_HEX = h
    h = _ok_hex(ov.get("word_h3"))
    if h:
        _ACTIVE_WORD_H3_HEX = h
        if not b.get("gold_hex"):
            _ACTIVE_H3_HEX = h


# XML 1.0 不允许的字符，哪怕只夹进一个，整份 .docx/.xlsx 就报废。三类一并剔除：
# ①C0 控制符（除 制表\t/换行\n/回车\r 外）：XML 非法、Word/Excel 判"文件已损坏"打不开。常见来源是从 PDF/旧文档/
#   转写抽出的正文夹着换页符 \x0c、空字符 \x00、响铃 \x07 等。
# ②孤立代理项 \ud800-\udfff：Python3 里合法 emoji 是单个码点(≥U+10000)、决不落在代理区，故凡落在该区的必是上游
#   解码残留的"半个代理"——留着会让 .encode("utf-8") 直接抛 UnicodeEncodeError、整份文档生成当场崩溃、用户拿不到产出。
# ③BMP 末两个非字符 U+FFFE / U+FFFF：XML 1.0 文法把它们排除在合法字符外（其余非字符如
#   U+FDD0–U+FDEF、补充面 U+1FFFE 等文法仍允许，不剔以免误删正文）。常见来源是抓取/识别残留或字节序记号错位。
# 转义前一并剔除，保证生成的文档一定打得开（净室·绝不把用户产出整份废掉）。
_XML_ILLEGAL = re.compile("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\ud800-\\udfff\\ufffe\\uffff]")


def _esc(s: str) -> str:
    s = _XML_ILLEGAL.sub("", s)
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


# —— 行内格式：[文字](链接) / ~~删除~~ / **粗体** / *斜体* / `代码` → 一串 run（w:r）——
# 链接放最前（其文字里可能含 * 等，先整体切出再处理）；删除线次之；其余沿用。
# 图片的 alt **允许为空**（`![](位置)` 是最常见的写法，重排把原件的图带回来时发的也是这个形状）；
# 链接的文字仍必须非空（`[]()` 没有意义，放行只会把它当链接渲成一个空 run）。
# 不放行空 alt 的代价实测过：表格单元格里的 `![](原图1)` 会被当普通文字整串印出来，图直接丢。
_INLINE = re.compile(r"(!\[[^\]]*\]\((?:[^()\s]+|\([^()\s]*\))*\)|\[[^\]]+?\]\((?:[^()\s]+|\([^()\s]*\))*\)|~~.+?~~|\*\*\*(?!\s).+?(?<!\s)\*\*\*|\*\*(?!\s).+?(?<!\s)\*\*|\*(?!\s).+?(?<!\s)\*|`.+?`)")
_LINK = re.compile(r"^!?\[([^\]]+?)\]\((\S+?)\)$")
# 能建成**真外部关系**的地址。原来只认 http(s)，别的分支只落文字、**地址整串丢掉**——
# 一份带 `mailto:` 的文档走一趟重排，产出里连搜都搜不到那个邮箱（2026-09-06 复核实测）。
# 那是丢数据，不是「版式带不走」，所以把 mailto/tel/ftp(s)/sftp 一并补成真链接（能力只增不减）。
# javascript:/vbscript:/data:/file: 一律**不**建关系、照旧只落文字：安全红线只能加强不能放松。
_EXTERNAL_LINK_SCHEME = re.compile(r"^(?:https?://|ftps?://|sftp://|mailto:|tel:)", re.I)


def _demark(s: str) -> str:
    """链接文字内部去掉行内强调记号，避免记号外露；借用 _INLINE（含 flanking
    守卫）切分，故带空格的星号（如 A * B）按字面保留，不被当作斜体。"""
    out = []
    for part in _INLINE.split(s):
        if not part:
            continue
        if part.startswith("~~") and part.endswith("~~") and len(part) >= 4:
            out.append(_demark(part[2:-2]))
        elif part.startswith("***") and part.endswith("***") and len(part) >= 7 and not part[3].isspace() and not part[-4].isspace():
            out.append(_demark(part[3:-3]))
        elif part.startswith("**") and part.endswith("**") and len(part) >= 4:
            out.append(_demark(part[2:-2]))
        elif part.startswith("*") and part.endswith("*") and len(part) >= 2:
            out.append(_demark(part[1:-1]))
        elif part.startswith("`") and part.endswith("`") and len(part) >= 2:
            out.append(part[1:-1])
        else:
            out.append(part)
    return "".join(out)


def _runs(text: str, color: str = None, force_bold: bool = False, force_italic: bool = False, force_strike: bool = False) -> str:
    """把一行文本（可能含行内记号）渲染成若干 <w:r>。空文本给一个空 run，保持段落存在。
    color：可选字体色(如表头白字)。force_bold：整段强制加粗（如表头），但**仍照常解析行内记号**——
    不必把整格塞进 **…** 再重解析（那样格里若含 [链接]/*斜体*/`代码`、或落单的 * / 空格子，记号会泄成原文或错乱）。"""
    if not text:
        rpr = []
        if force_bold:
            rpr.append("<w:b/>")
        if force_italic:
            _it = _i_tag()
            if _it:
                rpr.append(_it)
        if force_strike:
            rpr.append("<w:strike/>")
        bpr = f"<w:rPr>{''.join(rpr)}</w:rPr>" if rpr else ""
        return f'<w:r>{bpr}<w:t xml:space="preserve"></w:t></w:r>'
    out: list[str] = []
    for part in _INLINE.split(text):
        if not part:
            continue
        # 链接 [文字](url)：文字渲成藏青蓝+下划线(像链接)；URL 是真链接且文字里没带，则括号附上(去 http(s)://)，
        # 这样不再露出原始 [..](..) 语法、又不丢来源（Word 真超链接需管理 rels、较重，这里走稳妥的"文字+(域名)"）。
        # T128·行内图片 `![说明](位置)`：取得到就真嵌一张图（版心宽以内等比缩），取不到就落下去
        # 走既有链接分支渲成「文字（域名）」——逐字节零回归，绝不吞行。
        if part.startswith("!["):
            _im = docimages.IMG_INLINE_RE.fullmatch(part)
            if _im is not None:
                _drw = _image_run(_im.group(2), _im.group(1))
                if _drw:
                    out.append(_drw)
                    continue
        lm = _LINK.match(part)
        if lm:
            ltext, lurl = _demark(lm.group(1)), lm.group(2)
            lc = color or _ACTIVE_WORD_H1_HEX
            emph = ("<w:b/>" if force_bold else "") + (_i_tag() if force_italic else "") + ("<w:strike/>" if force_strike else "")
            run = (
                f'<w:r><w:rPr><w:color w:val="{lc}"/>{emph}<w:u w:val="single"/></w:rPr>'
                f'<w:t xml:space="preserve">{_esc(ltext)}</w:t></w:r>'
            )
            # C1-C：外部地址一律渲成**真超链接**（w:hyperlink + rels 的 TargetMode="External"），点得开。
            # 真链接在手就不再补「（域名）」那个尾巴——那个尾巴当初正是「做不了真链接、又不想丢来源」的替代品，
            # 来源已经带在关系里，再补一遍就成了噪声。文档内锚点/相对路径照旧走原来那条路，逐字不变。
            if _EXTERNAL_LINK_SCHEME.match(lurl):
                rid = _DOC_LINKS_SEEN.get(lurl)
                if rid is None:
                    rid = _next_rid()
                    _DOC_LINKS.append((rid, lurl))
                    _DOC_LINKS_SEEN[lurl] = rid
                out.append(f'<w:hyperlink r:id="{rid}">{run}</w:hyperlink>')
                continue
            out.append(run)   # 非 http(s)（文档内锚点/相对路径等）：与改动前逐字一致，不补域名尾巴
            continue
        # 强调可嵌套（如 **粗 *斜* 句**、**外 `码` 中**）：剥一层记号后对内层递归，
        # 内层的 *斜* / `码` 继续解析，既不漏记号、又叠加内外格式（§5d 不露记号）。
        if part.startswith("~~") and part.endswith("~~") and len(part) >= 4:
            out.append(_runs(part[2:-2], color, force_bold, force_italic, True))
            continue
        if part.startswith("***") and part.endswith("***") and len(part) >= 7 and not part[3].isspace() and not part[-4].isspace():
            out.append(_runs(part[3:-3], color, True, True, force_strike))
            continue
        if part.startswith("**") and part.endswith("**") and len(part) >= 4:
            out.append(_runs(part[2:-2], color, True, force_italic, force_strike))
            continue
        if part.startswith("*") and part.endswith("*") and len(part) >= 2:
            out.append(_runs(part[1:-1], color, force_bold, True, force_strike))
            continue
        code = part.startswith("`") and part.endswith("`") and len(part) >= 2
        if code:
            part = part[1:-1]
        rpr = []
        if color:
            rpr.append(f'<w:color w:val="{color}"/>')
        if force_bold:
            rpr.append("<w:b/>")
        if force_italic:
            _it = _i_tag()
            if _it:
                rpr.append(_it)
        if code:
            # 行内代码：等宽 Consolas + 浅灰底纹（与代码块同款 F2F2F2），让 `代码` 在正文里一眼可辨、不再淹没。
            rpr.append('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>')
            rpr.append('<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>')
        if force_strike:
            rpr.append("<w:strike/>")
        rpr_xml = f"<w:rPr>{''.join(rpr)}</w:rPr>" if rpr else ""
        out.append(f'<w:r>{rpr_xml}<w:t xml:space="preserve">{_esc(part)}</w:t></w:r>')
    return "".join(out)


# —— T128·正文嵌图 ——
_EMU_PER_TWIP = 635          # 1 twip = 635 EMU
_EMU_PER_PX = 9525           # 96 DPI：1 px = 9525 EMU
_BODY_W_EMU = (11906 - 1440 - 1440) * _EMU_PER_TWIP   # 版心宽默认（与 _assemble_docx 的 pgSz/pgMar 同一把尺）


def _body_w_emu() -> int:
    """当前版心宽（EMU）：文档格式改了页边距时，正文嵌图要按**新的**版心等比缩放，绝不溢出页面。"""
    _l, _r = _pg_margins()[2], _pg_margins()[3]
    return (11906 - _l - _r) * _EMU_PER_TWIP


def _image_run(ref: str, alt: str = "") -> str:
    """正文图片 → 一个 <w:r><w:drawing>…</w:drawing></w:r>。pool 里没这张图（取不到）→ 返回空串，由调用方落回文字。

    机制与页眉 LOGO 完全同源（word/media 部件 + document.xml.rels 关系 + [Content_Types] 的 Default 扩展名），
    尺寸**等比缩到版心宽、只缩不放、绝不裁切**——图是内容，裁了就是丢数据（铁律 0）。
    alt 写进 descr（Word 的「替换文字」），既是无障碍信息、也让 alt 不白写。"""
    a = docimages.pool_get(ref)
    if a is None:
        return ""
    cx, cy = docimages.fit_scale(a.px_w * _EMU_PER_PX, a.px_h * _EMU_PER_PX, _body_w_emu())
    dig = a.digest
    rid = _DOC_MEDIA_SEEN.get(dig)
    if rid is None:
        idx = len(_DOC_MEDIA) + 1        # 媒体文件名另有自己的序号（image1/image2…），与 rId 各计各的
        rid = _next_rid()                # 与超链接共用一个号盒子：只有一处发号，撞号从根上不可能
        _DOC_MEDIA.append((rid, "word/media/image%d.%s" % (idx, a.ext), a.data, a.ext))
        _DOC_MEDIA_SEEN[dig] = rid
    _DOC_MEDIA_N[0] += 1
    n = _DOC_MEDIA_N[0]
    name = _esc((alt or "").strip() or ("图片%d" % n))
    A = "http://schemas.openxmlformats.org/drawingml/2006"
    docimages.note_embedded()
    return (
        '<w:r><w:drawing>'
        f'<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="{cx}" cy="{cy}"/>'
        '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
        f'<wp:docPr id="{100 + n}" name="图片{n}" descr="{name}"/>'
        '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
        f'<a:graphic><a:graphicData uri="{A}/picture">'
        f'<pic:pic><pic:nvPicPr><pic:cNvPr id="{100 + n}" name="图片{n}" descr="{name}"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
        f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
        '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
    )


def _image_para(ref: str, alt: str = "") -> str:
    """独立成行的 `![说明](位置)` → 居中的图片段落；取不到 → 空串（调用方落回原文字，绝不吞行）。"""
    r = _image_run(ref, alt)
    if not r:
        return ""
    return f'<w:p><w:pPr><w:jc w:val="center"/></w:pPr>{r}</w:p>'


def _image_bytes_run(data: bytes, width_emu: int = 1440000) -> str:
    """任意 PNG/JPEG 字节 → 居中的内联图片 run（等比缩到指定宽度、只缩不放、不裁）。认不出/坏图 → 空串。"""
    if not data:
        return ""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        ext = "png"
    elif data[:2] == b"\xff\xd8":
        ext = "jpeg"
    else:
        return ""
    sz = _img_size(data)
    cx = int(width_emu)
    cy = int(round(cx * sz[1] / sz[0])) if (sz and sz[0]) else int(cx * 0.4)
    idx = len(_DOC_MEDIA) + 1
    rid = _next_rid()
    _DOC_MEDIA.append((rid, "word/media/image%d.%s" % (idx, ext), data, ext))
    _DOC_MEDIA_N[0] += 1
    n = _DOC_MEDIA_N[0]
    A = "http://schemas.openxmlformats.org/drawingml/2006"
    return (
        '<w:r><w:drawing>'
        f'<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="{cx}" cy="{cy}"/>'
        '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
        f'<wp:docPr id="{100 + n}" name="图片{n}"/>'
        '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
        f'<a:graphic><a:graphicData uri="{A}/picture">'
        f'<pic:pic><pic:nvPicPr><pic:cNvPr id="{100 + n}" name="图片{n}"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
        f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
        '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
    )


def _brand_logo_run(width_emu: int = 1440000) -> str:
    """封面用的品牌 LOGO：居中、等比缩到指定宽度、只缩不放（不裁不拉伸）。没 LOGO / 坏图 → 空串。"""
    return _image_bytes_run(_ACTIVE_LOGO, width_emu) if _ACTIVE_LOGO else ""


def _cover_block(title: str, subtitle: str = "", date_on: bool = True, company: str = "") -> str:
    """封面页（文档格式）——**照品牌模板那一页排**：顶部留白 → 黑色大标题（27pt）→ 副标题 →
    封面图案（独立配置移除后回退页眉 LOGO）→ 日期 → 分页。

    刻意不做「黑色底纹色块」：模板封面本来就是白底 + 图案 + 黑字，没有色块（用户 2026-10-17 指出）。"""
    font = _brand_rfonts()
    out: list[str] = ['<w:p><w:pPr><w:spacing w:before="1400"/></w:pPr></w:p>']
    # 大标题：与模板 Title 样式一致（27pt、加粗、近黑、居中）
    out.append(
        '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="200"/></w:pPr>'
        f'<w:r><w:rPr>{font}<w:b/><w:color w:val="{_ACTIVE_WORD_H1_HEX}"/><w:sz w:val="54"/><w:szCs w:val="54"/></w:rPr>'
        f'<w:t xml:space="preserve">{_esc(title)}</w:t></w:r></w:p>'
    )
    if subtitle:
        out.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="0"/></w:pPr>'
            f'<w:r><w:rPr>{font}<w:color w:val="595959"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>'
            f'<w:t xml:space="preserve">{_esc(subtitle)}</w:t></w:r></w:p>'
        )
    # 封面图案：默认用随包 seed 的那枚图形（模板封面同款）；没配就退回品牌 LOGO。
    _cov = _dfmt.section("cover")
    _pic = None
    _b64 = str(_cov.get("imageB64") or "")
    if _b64:
        try:
            _pic = base64.b64decode(_b64)
        except Exception:  # noqa: BLE001 坏 base64 → 退回品牌 LOGO
            _pic = None
    _run = _image_bytes_run(_pic, 2160000) if _pic else _brand_logo_run(1800000)  # 6cm / 5cm 宽
    if _run:
        out.append(f'<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="1600" w:after="0"/></w:pPr>{_run}</w:p>')
    # 落款：模板封面底部是公司名（如「无锡示例机器人有限公司」）；用户在页签里填了就照排。
    if company:
        out.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="1200" w:after="0"/></w:pPr>'
            f'<w:r><w:rPr>{font}<w:color w:val="404040"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>'
            f'<w:t xml:space="preserve">{_esc(company)}</w:t></w:r></w:p>'
        )
    if date_on:
        _today = time.strftime("%Y年%m月%d日")
        out.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="240"/></w:pPr>'
            f'<w:r><w:rPr>{font}<w:color w:val="808080"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>'
            f'<w:t xml:space="preserve">{_today}</w:t></w:r></w:p>'
        )
    return "".join(out)  # 分页由紧随其后的目录标题承载（pageBreakBefore），不留空段/不推空白页


def _heading(text: str, level: int) -> str:
    """标题段落：用内置 Heading 样式（带 outline 级别）——目录(TOC)正是靠它识别各级标题。"""
    style = f"Heading{min(max(level, 1), 3)}"
    return f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr>{_runs(text)}</w:p>'


def _para(text: str) -> str:
    # 文档格式模式下：以「：」收尾的引子段与下一段连排（keepNext），避免「下面三点：」落在页脚、
    # 列表翻到下一页——模板正是这么排的。关着＝原样（逐字节零回归）。
    if _dfmt.active() and text.rstrip().endswith(("：", ":")):
        return f'<w:p><w:pPr><w:keepNext/></w:pPr>{_runs(text)}</w:p>'
    return f"<w:p>{_runs(text)}</w:p>"


def _chart_as_table(spec) -> str:
    """★docs-ppt-20：PPT 的 ```chart 块在 Word 里的等价物是一张数据表（图表在 Word 里无法可编辑渲染，表格是信息不丢的等价承载）。
    只搬信息不假装成图：表头=标题+系列名，首列=类别，其后逐列数值；解析形状见 pptxchart._parse_chart_spec。"""
    cats = spec.get("cats") or []
    series = spec.get("series") or []
    title = (spec.get("title") or "").strip()
    header = ["类别"] + [str(s[0] or f"系列{ix + 1}") for ix, s in enumerate(series)]
    rows = [header]
    for ci, cat in enumerate(cats):
        row = [str(cat)]
        for _name, vals in series:
            v = vals[ci] if ci < len(vals) else ""
            row.append("" if v == "" else str(v))
        rows.append(row)
    out = []
    if title:
        out.append(_para(f"【图表】{title}"))  # 图表标题如实现成一段（不丢）
    out.append(_table(_normalize_rows(rows, len(header))))
    return "".join(out)


def _list_item(text: str, marker: str, level: int = 0) -> str:
    """列表项：文本前缀 marker（• / ◦ / ▪ / 1.）实现，缩进一点更像列表（不引 numbering.xml 的复杂度）。
    level：嵌套层级（0=顶层）——每深一级再左缩进一点，保留 AI 给的"要点→子要点"层次（用户 2026-06-15：原来嵌套被拍平到同一级）。
    marker 加粗并使用 Word 独立标题色，与同级标题一致；不随品牌装饰色变化，正文保持默认墨色。"""
    # 模板 numbering.xml：一级 left=720/hanging=360，逐级 +720。文档格式模式下照此缩进（关着＝原 420/240，零回归）。
    _lvl = max(0, level)
    if _dfmt.active():
        left = 720 + _lvl * 720
        ppr = f'<w:pPr><w:ind w:left="{left}" w:hanging="360"/><w:spacing w:after="60"/></w:pPr>'
    else:
        left = 420 + _lvl * 360
        ppr = f'<w:pPr><w:ind w:left="{left}" w:hanging="240"/><w:spacing w:after="60"/></w:pPr>'
    mk = f'<w:r><w:rPr><w:b/><w:color w:val="{_ACTIVE_WORD_H1_HEX}"/></w:rPr><w:t xml:space="preserve">{_esc(marker)} </w:t></w:r>'
    return f'<w:p>{ppr}{mk}{_runs(text)}</w:p>'


_TABLE_GAP = '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr></w:p>'


def _table_widths(rows, count):
    """中西文混排按可视宽度分列。长段落允许折行，短参数尽量保持在一行。"""
    weights = [4.0] * count
    for row in rows:
        for i, cell in enumerate(row):
            for line in _demark_cell(cell).splitlines():
                width = sum(1 if unicodedata.east_asian_width(c) in "WF" else 0.55 for c in line)
                weights[i] = max(weights[i], min(28, width) + 2)
    total = sum(weights)
    widths = [int(5000 * w / total) for w in weights]
    widths[weights.index(max(weights))] += 5000 - sum(widths)
    return widths


def _table(rows: list[list[str]]) -> str:
    borders = (
        "<w:tblBorders>"
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>'
        "</w:tblBorders>"
    )
    # 文档格式模式＝模板的表格：浅灰细线（BFBFBF）、表头只加粗不铺色块、固定列宽、行不跨页断开。
    _plain = _dfmt.active()
    _layout = '<w:tblLayout w:type="fixed"/>' if _plain else ""
    _cellmar = (
        # 模板正文表格（lib.make_table）的单元格内边距：上下 0、左右 80（样式里虽写 80，表格自身的直接格式覆盖成 0）
        '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="80" w:type="dxa"/>'
        '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar>'
        if _plain else ""
    )
    tbl_pr = f'<w:tblPr><w:tblW w:w="5000" w:type="pct"/>{borders}{_layout}{_cellmar}</w:tblPr>'
    ncols = max(1, max((len(r) for r in rows), default=1))
    widths = None if _plain else _table_widths(rows, ncols)
    grid_widths = [9360 // ncols] * ncols if _plain else [round(9360 * x / 5000) for x in widths]
    grid = "<w:tblGrid>" + "".join(f'<w:gridCol w:w="{x}"/>' for x in grid_widths) + "</w:tblGrid>"
    out = [f"<w:tbl>{tbl_pr}{grid}"]
    for i, row in enumerate(rows):
        cells = []
        # 表头行加底纹 + 加粗，突出重点。
        shd = f'<w:shd w:val="clear" w:fill="{_ACTIVE_TITLE_HEX}"/>' if (i == 0 and not _plain) else ""  # 表头品牌色底 + 白字（模板版式下不铺色块）
        for j, cell in enumerate(row):
            keep = "<w:keepNext/>" if i == 0 else ""
            _cp = (
                # 固定行距＝字号×1.32（与程序 forms_lib.exact_line 同一公式）：WPS/Word/LibreOffice 排出来一样高。
                f'<w:pPr><w:spacing w:before="40" w:after="40" w:line="{int(round((_sz("sizeBody", 10.5) or 10.5) * 20 * 1.32))}" w:lineRule="exact"/></w:pPr>'
                if _plain
                else f'<w:pPr>{keep}<w:spacing w:before="50" w:after="50" w:line="276" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr>'
            )
            inner = (
                f"<w:p>{_cp}{_runs(cell, force_bold=True) if (i == 0 and _plain) else _runs(cell, color='FFFFFF', force_bold=True) if i == 0 else _runs(cell)}</w:p>"
            )
            width = '<w:tcW w:w="0" w:type="auto"/>' if _plain else f'<w:tcW w:w="{widths[j]}" w:type="pct"/>'
            cells.append(f'<w:tc><w:tcPr>{width}{shd}</w:tcPr>{inner}</w:tc>')
        header = "<w:tblHeader/>" if i == 0 else ""
        trpr = f"<w:trPr><w:cantSplit/>{header}</w:trPr>"
        out.append(f"<w:tr>{trpr}{''.join(cells)}</w:tr>")
    out.append("</w:tbl>")
    out.append(_TABLE_GAP)
    return "".join(out)


def _split_table_row(line: str) -> list[str]:
    bs = chr(92)  # 反斜杠常量（不在源码里直接写转义符，免编辑层二次转义）
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith(bs + "|"):  # 收尾竖线是表格边框才去；转义的字面竖线得留
        s = s[:-1]
    # 按"未转义的竖线"切列，切完把转义竖线还原成字面竖线：GFM 里单元格内的字面竖线要转义书写、并非列分隔符；
    # 旧实现一律按竖线切，会把一格拆两格、整行错位、还漏个转义反斜杠（§5d 绝不丢数据 / 不露记号）。
    return [c.replace(bs + "|", "|").strip() for c in re.split("(?<!" + bs + bs + ")" + "[|]", s)]


def _normalize_rows(rows, ncol):
    """把表格各行对齐到 ncol 列：少了补空、多了把溢出单元格**并进最后一列**（绝不丢数据）。
    AI 偶发"不规整表格"——某行单元格里夹了 | 把一格拆成两格、或多写/少写列——否则整张表会被撑出
    "幽灵空列"（表头几个空格、数据错位）。对齐后干净；正常表格各行列数本就一致，等同不变。"""
    if ncol < 1:
        ncol = 1
    out = []
    for r in rows:
        if len(r) > ncol:
            r = r[: ncol - 1] + [" ".join(c for c in r[ncol - 1:] if c.strip())]
        elif len(r) < ncol:
            r = r + [""] * (ncol - len(r))
        out.append(r)
    return out


def _is_table_sep(line: str) -> bool:
    s = line.strip().strip("|")
    return bool(s) and all(ch in "-:| " for ch in s) and "-" in s


def _md_split(md: str) -> list:
    """统一的 Markdown 行拆分（换行归一 + split）——2026-10-18 审查 P2-4：正文与标题清单原先各拆一遍。"""
    return (md or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")


def _fences_balanced(lines: list) -> bool:
    """``` 围栏是否成对（与正文渲染同一判据的唯一实现——P2-4 前这里写了两份，漂移就会目录与正文不一致）。"""
    return sum(1 for _ln in lines if _ln.strip().startswith("```")) % 2 == 0


def _md_to_blocks(md: str, lines: list = None) -> str:
    """把 Markdown 文本解析成 <w:body> 内的一串块级 XML（不含标题页/目录）。"""
    lines = _md_split(md) if lines is None else lines
    body: list[str] = []
    i, n = 0, len(lines)
    in_code = False
    code_buf: list[str] = []
    fence_lang = ""  # docs-ppt-20：当前代码围栏的语言（```chart 要转成数据表，不渲成代码字）
    # 防丢内容 / 防毁版式：``` 代码围栏必须**成对**才认；落单 / 奇数个（未闭合，或正文里偶提一次 ``` ）一律不进代码态——
    # 否则一个杂散 ``` 会把它之后的整篇正文都当代码缓冲、最后摊成灰底等宽的一坨：表格塌成字面 | a | b | 文字、标题塌成 # 字样、
    # 列表塌成 - 字样，整段版式尽毁。与 PPT(_parse_outline) / Excel(_parse_xlsx_sections) 同口径（㊴/㊵）：
    # 成对才吞其间内容，落单则让后文照常解析（§5d 绝不丢产出，且不毁版式）。
    _honor_fences = _fences_balanced(lines)
    while i < n:
        line = lines[i]
        stripped = line.strip()

        if stripped.startswith("```"):
            if _honor_fences:
                if in_code:
                    # ★docs-ppt-20（2026-09-12）：```chart 块在 Word 里不渲成灰底代码字——解析成数据表；
                    #   解析不出有效系列就退回原样代码渲染（一个字不丢）。
                    if fence_lang == "chart":
                        spec = None
                        try:
                            from . import pptxgen as _pptxgen  # noqa: F401 先经它把 pptxchart 完整装载（直引 pptxchart 在孤立导入顺序下会撞循环初始化，静默退化不可接受）
                            from . import pptxchart
                            spec = pptxchart._parse_chart_spec("\n".join(code_buf))
                        except Exception:  # noqa: BLE001 解析失败退回代码渲染兜底
                            spec = None
                        if spec and spec.get("series"):
                            body.append(_chart_as_table(spec))
                        else:
                            for cl in code_buf:
                                body.append(
                                    '<w:p><w:pPr><w:shd w:val="clear" w:fill="F2F2F2"/></w:pPr>'
                                    '<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>'
                                    f'<w:t xml:space="preserve">{_esc(cl)}</w:t></w:r></w:p>'
                                )
                    else:
                        for cl in code_buf:
                            body.append(
                                '<w:p><w:pPr><w:shd w:val="clear" w:fill="F2F2F2"/></w:pPr>'
                                '<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>'
                                f'<w:t xml:space="preserve">{_esc(cl)}</w:t></w:r></w:p>'
                            )
                    code_buf, in_code = [], False
                else:
                    in_code = True
                    fence_lang = stripped[3:].strip().lower()  # ★docs-ppt-20：记下围栏语言（chart 要转表）
            i += 1  # 不论成对与否，``` 记号行本身都丢掉（不渲成字面 ``` ）
            continue
        if in_code:
            code_buf.append(line)
            i += 1
            continue

        if not stripped:
            i += 1
            continue

        if re.fullmatch(r"(---+|\*\*\*+|___+)", stripped):
            body.append('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CCCCCC"/></w:pBdr></w:pPr></w:p>')
            i += 1
            continue

        m = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if m:
            body.append(_heading(m.group(2).strip(), len(m.group(1))))
            i += 1
            continue

        nxt = lines[i + 1] if i + 1 < n else ""
        # 表格：表头行含竖线、下一行是分隔行。带边框 | a | b | 沿用原判定；无边框 a | b（GFM 合法、无首尾竖线）也认——
        # 但无边框时要求分隔行本身也含竖线，免把"散文里夹 | 的句子 + 紧跟的 --- 横线"误判成表（散文横线一般不含竖线）。
        if "|" in stripped and _is_table_sep(nxt) and (stripped.startswith("|") or "|" in nxt):
            bordered = stripped.startswith("|")
            ncol = max(len(_split_table_row(lines[i])), len(_split_table_row(nxt)))
            rows = [_split_table_row(lines[i])]
            i += 2
            while i < n and lines[i].strip() and (
                lines[i].strip().startswith("|") if bordered else "|" in lines[i]
            ):
                rows.append(_split_table_row(lines[i]))
                i += 1
            body.append(_table(_normalize_rows(rows, ncol)))
            continue

        if stripped.startswith(">"):
            # 连续多行引用合并成「一个」品牌 callout 方块（藏青蓝左条 + 淡蓝底），而不是每行各自一条灰边框、断成几截——
            # 简报里的"关键结论/重点提示"用 > 标注时，整段当一个醒目的高亮块跳出来。schema 顺序：pBdr→shd→spacing→ind。
            qlines: list[str] = []
            while i < n and lines[i].strip().startswith(">"):
                qlines.append(lines[i].strip().lstrip(">").strip())
                i += 1
            inner_parts: list[str] = []
            for qi, q in enumerate(qlines):
                if qi > 0:
                    inner_parts.append("<w:r><w:br/></w:r>")
                inner_parts.append(_runs(q))
            body.append(
                "<w:p><w:pPr>"
                f'<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="{_ACTIVE_TITLE_HEX}"/></w:pBdr>'
                '<w:shd w:val="clear" w:fill="EEF3FA"/>'
                '<w:spacing w:before="60" w:after="60"/>'
                '<w:ind w:left="360" w:right="200"/>'
                "</w:pPr>"
                f"{''.join(inner_parts)}</w:p>"
            )
            continue

        # ★docs-ppt-20（2026-09-12 审查发现）：PPT 专用方言在转成 Word/PDF 时不能原样漏成正文——
        #   「版式：X」「布局：X」行是 PPT 排版指令，在 Word 里直接丢弃（它不是内容）；
        if re.match(r"^(版式|布局)[:：]", stripped):
            i += 1
            continue
        #   「小结：X」「金句：X」「一句话：X」「要义：X」「takeaway:X」行是 PPT 每页的收口点睛——在 Word 里渲成醒目引用块（内容一字不丢）。
        mq = re.match(r"^(小结|金句|一句话|要义|takeaway)[:：]\s*(.*)$", stripped, re.I)
        if mq:
            qtxt = mq.group(2).strip()
            if qtxt:
                body.append(
                    "<w:p><w:pPr>"
                    f'<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="{_ACTIVE_TITLE_HEX}"/></w:pBdr>'
                    '<w:shd w:val="clear" w:fill="EEF3FA"/>'
                    '<w:spacing w:before="60" w:after="60"/>'
                    '<w:ind w:left="360" w:right="200"/>'
                    "</w:pPr>"
                    f"{_runs('小结：' + qtxt)}</w:p>"
                )
            i += 1
            continue

        # 嵌套层级：按行首缩进推算（约 2 空格一级，最多 3 级）——保留 AI 给的"要点→子要点"层次。
        indent = len(line) - len(line.lstrip())
        level = min(indent // 2, 3)

        m = re.match(r"^(\d+)[.)]\s+(.*)$", stripped)
        if m:
            body.append(_list_item(m.group(2).strip(), f"{m.group(1)}.", level))
            i += 1
            continue

        m = re.match(r"^[-*+]\s+(.*)$", stripped)
        if m:
            sub_marker = ("•", "◦", "▪")[min(level, 2)]  # 逐级换记号，层次更清楚
            item_text = m.group(1).strip()
            # ★docs-ppt-20：PPT 数字卡方言「数值｜说明」在 Word 里渲成「加粗数值 + 说明」——数值是主角、说明不丢。
            mstat = re.match(r"^([^\s｜]{1,24})\s*｜\s*(.+)$", item_text)
            if mstat:
                left = 420 + max(0, level) * 360
                ppr = f'<w:pPr><w:ind w:left="{left}" w:hanging="240"/><w:spacing w:after="60"/></w:pPr>'
                mk = f'<w:r><w:rPr><w:b/><w:color w:val="{_ACTIVE_WORD_H1_HEX}"/></w:rPr><w:t xml:space="preserve">{_esc(sub_marker)} </w:t></w:r>'
                num_run = f'<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">{_esc(mstat.group(1))}</w:t></w:r>'
                note_run = _runs("　" + mstat.group(2))
                body.append(f"<w:p>{ppr}{mk}{num_run}{note_run}</w:p>")
            else:
                body.append(_list_item(item_text, sub_marker, level))
            i += 1
            continue

        # T128·独立成行的图片 `![说明](位置)`：整幅居中嵌进正文（等比缩到版心宽、不裁切）。
        # 取不到的图在出稿入口（resolve_all）就已经被改写成文字，正常走不到这里；真走到了也只是照旧落段，绝不吞行。
        if stripped.startswith("!["):
            _im = docimages.IMG_LINE_RE.match(stripped)
            if _im is not None:
                _xml = _image_para(_im.group(2), _im.group(1))
                if _xml:
                    body.append(_xml)
                    i += 1
                    continue

        body.append(_para(stripped))
        i += 1

    if in_code and any(cl.strip() for cl in code_buf):  # 兜底防丢（最后一道防线）：成对围栏已在上面正常闭合、落单围栏因不成对而压根没进代码态（见 _honor_fences），故此处常态下不触发；仅当文末仍意外停在代码态（如代码块内容里本身含 ``` 把奇偶数搅乱）才把缓冲补落上——绝不因缺一个收尾记号就把后面整段正文悄悄丢掉（用户铁律：绝不丢产出）。仅当真有内容才补，免得凭空多个空段。
        for cl in code_buf:
            body.append(
                '<w:p><w:pPr><w:shd w:val="clear" w:fill="F2F2F2"/></w:pPr>'
                '<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>'
                f'<w:t xml:space="preserve">{_esc(cl)}</w:t></w:r></w:p>'
            )

    # 表与表之间需要隔段，末表后的隔段却可能被挤到只有页码的空白页。
    if body and body[-1].endswith("</w:tbl>" + _TABLE_GAP):
        body[-1] = body[-1].removesuffix(_TABLE_GAP)
    return "".join(body) if body else _para("")


def _has_headings(md: str) -> bool:
    return bool(re.search(r"^\s*#{1,6}\s+\S", md or "", re.M))


def _extract_headings(md: str, lines: list = None) -> list[tuple[int, str]]:
    """从正文抽出 1~3 级标题（# / ## / ###），供目录"缓存结果"用。跳过代码块里的 #。返回 [(级别, 文本)]。"""
    out: list[tuple[int, str]] = []
    lines = _md_split(md) if lines is None else lines
    # 必须与主渲染（_parse_blocks）同口径：``` 围栏成对才认。落单/奇数个 ``` 一律不进代码态——
    # 否则一个杂散 ``` 之后的标题会被这里当成"代码"跳过，目录缓存就漏掉这些标题，
    # 而正文（主渲染因 honor 不进代码态）其实照常渲染了它们 → 目录与正文不一致、缓存目录还是半白（撞用户"绝不丢"）。
    _honor_fences = _fences_balanced(lines)
    in_code = False
    for line in lines:
        s = line.strip()
        if s.startswith("```"):
            if _honor_fences:
                in_code = not in_code
            continue
        if in_code:
            continue
        m = re.match(r"^(#{1,3})\s+(.+)$", s)
        if m:
            out.append((len(m.group(1)), m.group(2).strip()))
    return out


def _toc_block(
    headings: list[tuple[int, str]] | None = None,
    title: str = "目录",
    levels: int = 3,
    break_before: bool = False,
    pages: dict[str, int] | None = None,
) -> str:
    from .docgen_xlsx import _demark_cell  # 运行期读（定义在 xlsx 子族·拆分时归属那边）
    """目录：标题 + TOC 域。配合 settings.xml 的 updateFields，Word 打开时自动用真页码刷新目录。
    关键：TOC 域的**缓存结果**（separate→end 之间，即"还没更新域时显示什么"）填入**各级标题清单**——
    这样在 WPS / LibreOffice / 手机 / Word 未更新域 等任何阅读器里，目录都**立刻可见、不再空白**
    （旧版只放一句"请右键更新域"，于是首页几乎全白）；Word 更新域后照样换成带页码的真目录。"""
    title = (
        f'<w:p><w:pPr>{"<w:pageBreakBefore/>" if break_before else ""}<w:spacing w:after="120"/><w:jc w:val="center"/></w:pPr>'
        f'<w:r><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr><w:t xml:space="preserve">{_esc(title)}</w:t></w:r></w:p>'
    )
    begin = (
        '<w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r>'
        f'<w:r><w:instrText xml:space="preserve"> TOC \\o "1-{levels}" \\h \\z \\u </w:instrText></w:r>'
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
    )
    end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
    if headings:
        # 每条目录**单独一段**（左对齐 + 按级缩进）：正文默认两端对齐，若把多条塞进一段用 <w:br/> 分行，
        # 短行会被"两端对齐"拉成「一 、 产 品 概 览」那种字距大开的怪样子（LibreOffice/部分阅读器都这样）。
        min_lvl = min(l for l, _ in headings)
        paras = []
        for i, (lvl, text) in enumerate(headings):
            ind = (lvl - min_lvl) * 420
            # 目录条目去行内记号：与正文标题(_heading→_runs)同口径，避免 **重点**、[看板](…) 等记号漏进目录
            label = _demark_cell(text)
            lead = begin if i == 0 else ""
            if _dfmt.active():
                # 文档格式模式：套 TOC1/2/3 样式——行距写进**样式本身**，WPS/Word 更新目录后不会突然变长；
                # 样式里还带右对齐点线制表位，Word 填的页码会贴着右边距对齐。
                _sty = f'<w:pStyle w:val="TOC{min(max(lvl - min_lvl + 1, 1), 3)}"/>'
                _ppr = f'<w:pPr>{_sty}</w:pPr>'
            else:
                # 行距照模板：目录条目固定 14pt（line exact 280）、段后 0，条目不再被 1.3 倍行距撑开。
                _ppr = (
                    f'<w:pPr><w:spacing w:before="0" w:after="0" w:line="280" w:lineRule="exact"/>'
                    f'<w:ind w:left="{ind}"/><w:jc w:val="left"/></w:pPr>'
                )
            # 自动量到的页码：制表位（TOC 样式里是右对齐点线）→ 页码，跟程序里「目录页码」一个样子。
            _pg = (pages or {}).get(text)
            _num = f'<w:r><w:tab/></w:r><w:r><w:t>{int(_pg)}</w:t></w:r>' if _pg else ""
            paras.append(f'<w:p>{_ppr}{lead}<w:r><w:t xml:space="preserve">{_esc(label)}</w:t></w:r>{_num}</w:p>')
        paras.append(f'<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>{end}</w:p>')
        return title + "".join(paras)
    # 没有标题可列时，回退原提示（单段即可，不必分段）
    hint = (
        '<w:r><w:rPr>' + _i_tag() + '<w:color w:val="808080"/></w:rPr>'
        '<w:t xml:space="preserve">（打开文档后，若目录未自动生成，请右键此处选择"更新域"。）</w:t></w:r>'
    )
    return title + f'<w:p><w:pPr><w:jc w:val="left"/></w:pPr>{begin}{hint}{end}</w:p>'  # 分页由正文首段承载（_lead_page_break），不留空白页


def _find_soffice() -> str | None:
    from .office_runtime import find_soffice

    return find_soffice(required=False)


def _map_headings_to_pages(pages: list, headings: list, toc_title: str = "目录") -> dict:
    """纯逻辑（2026-10-18 审查 P2-5 拆出，便于打桩测试）：把「每页的文字行」映成 {标题: 第几页}。

    契约：pages 传进来时**已去掉空白**（_docx_page_map 抽完字就归一）；标题一侧的空格由本函数自己归一。

    · 目录页本身也印着标题文字 → 先找到印「目录」的那一页，从它**下一页**开始找；
    · **少一条就整份不填**（返回 {}）——宁可不填，也不写错页码。"""
    _key_title = re.sub(r"\s+", "", toc_title or "目录")
    start = 0
    for i, lines in enumerate(pages):
        if _key_title and _key_title in lines:
            start = i + 1
            break
    out: dict = {}
    cur = start
    for _lvl, text in headings:
        key = re.sub(r"\s+", "", _demark_cell(text))
        if not key:
            return {}
        hit = 0
        for i in range(cur, len(pages)):
            if key in pages[i]:  # 标题独占一行 → 整行相等
                hit = i + 1
                cur = i
                break
        if not hit:
            return {}  # 少一条就整份不填
        out[text] = hit
    return out


def _docx_page_map(data: bytes, headings: list[tuple[int, str]], toc_title: str = "目录") -> dict[str, int]:
    """用 LibreOffice + Poppler 量出标题的真实页码；缺一条就不回填。"""
    if not _find_soffice() or not headings:
        return {}
    from . import office_runtime as office

    tmp = tempfile.mkdtemp(prefix="owl-toc-")
    try:
        src = os.path.join(tmp, "a.docx")
        with open(src, "wb") as f:
            f.write(data)
        try:
            pdf = office.convert_to_pdf(src, tmp, timeout=90)
            office.pdf_info(pdf)
            pages = [[re.sub(r"\s+", "", line) for line in page] for page in office.pdf_text_pages(pdf)]
        except Exception:  # noqa: BLE001
            return {}
        return _map_headings_to_pages(pages, headings, toc_title)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _lead_page_break(content: str) -> str:
    """让正文从新的一页开始——用**段前分页属性 `pageBreakBefore`**（加在正文第一段上），不是单独的空段或断页 run。
    教训（用户 2026-06-16 端到端实测 8 页报告复现）：单独空段 / 行内断页 run 都会"额外推进一页"——
    当目录较长撑满首页、正文首段本就溢到次页时，再推进就把正文推到第三页、**中间多出一张空白页**。
    `pageBreakBefore` 只表示"本段须落在新页起始"，若它本就落到新页则不再额外推进，故无论目录长短都不留空白页。
    OOXML 次序：pageBreakBefore 应在 pStyle 之后——标题段 pPr 形如 <w:pStyle/>，插在 </w:pPr> 前即合规。"""
    pbb = "<w:pageBreakBefore/>"
    if content.startswith("<w:p><w:pPr>"):  # 标题/列表项（有 pPr）：插在 </w:pPr> 前（pStyle 之后，合规）
        k = content.find("</w:pPr>")
        return content[:k] + pbb + content[k:]
    if content.startswith("<w:p>"):  # 普通段落（无 pPr）：补一个带段前分页的 pPr
        return "<w:p><w:pPr>" + pbb + "</w:pPr>" + content[len("<w:p>"):]
    return content  # 表格等开头：不强制分页（避免空段；表格紧随目录也可接受）


def _styles_xml() -> str:
    def heading(style_id: str, name: str, lvl: int, sz: int, color: str, before: int, after: int, line: int = 0) -> str:
        # 各级标题：颜色按层级渐变（见 H1/H2/H3_COLOR），段前/段后间距也随级递减——
        # 一级标题给足留白、像章首；越往下越紧凑，整篇有清晰的视觉节奏（对齐范本排版）。
        _ln = f' w:line="{line}" w:lineRule="auto"' if line else ""
        return (
            f'<w:style w:type="paragraph" w:styleId="{style_id}"><w:name w:val="{name}"/>'
            '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'
            f'<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="{before}" w:after="{after}"{_ln}/><w:outlineLvl w:val="{lvl}"/></w:pPr>'
            f'<w:rPr><w:b/><w:color w:val="{color}"/><w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/></w:rPr></w:style>'
        )

    # 文档格式（记忆面板「文档格式」页签）：正文/标题字号、行距、段后、首行缩进——未启用时全部回落到原常量
    # （10.5pt / 16·14·12pt / 1.3 倍 / 段后 6pt / 不缩进），产出与改动前逐字节一致。
    _body_sz = _sz("sizeBody", 10.5)
    try:
        _line = int(round(max(1.0, float(_dfmt.value("lineSpacing", 1.3)) - 0.1 * _LAYOUT_COMPACT) * 240))
    except (TypeError, ValueError):
        _line = 312
    try:
        _after = int(round(max(0.0, float(_dfmt.value("spaceAfter", 6)) - _LAYOUT_COMPACT) * 20))
    except (TypeError, ValueError):
        _after = 120
    try:
        _ind_chars = int(round(float(_dfmt.value("firstLineIndent", 0)) * 100))
    except (TypeError, ValueError):
        _ind_chars = 0
    _ind_xml = f'<w:ind w:firstLineChars="{_ind_chars}"/>' if _ind_chars > 0 else ""
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        # 全局默认：字体（品牌/文档格式/出厂）、正文字号、柔和深墨(#20242C，与 PDF 同色、非刺眼纯黑)、
        # 行距、段后间距、首行缩进、正文两端对齐（对齐范本，中文版面更齐整）。
        "<w:docDefaults><w:rPrDefault><w:rPr>"
        f'{_brand_rfonts()}'
        f'<w:color w:val="{BODY_INK}"/><w:sz w:val="{_body_sz}"/><w:szCs w:val="{_body_sz}"/>'
        '<w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>'
        f'<w:pPrDefault><w:pPr><w:spacing w:after="{_after}" w:line="{_line}" w:lineRule="auto"/>{_ind_xml}<w:jc w:val="both"/></w:pPr></w:pPrDefault>'
        "</w:docDefaults>"
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
        # 整篇大标题：居中加粗藏青蓝，**下方一条同色细线**——与 PDF 封面标题下的细线、范本标题块的分隔线同款，
        # 把标题与下文（目录/正文）利落分开，更像正式封面（pBdr.bottom 须排在 spacing/jc 之前，合 OOXML 次序）。
        # 文档格式模式：大标题照模板 Title（27pt、无下划线细分隔条、行距 1.1）；关着＝原样式（带分隔线、22pt）。
        + (
            '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>'
            '<w:pPr><w:spacing w:after="240" w:line="264" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>'
            f'<w:rPr><w:b/><w:color w:val="{_ACTIVE_WORD_H1_HEX}"/><w:sz w:val="54"/><w:szCs w:val="54"/></w:rPr></w:style>'
            if _dfmt.active()
            else '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>'
            f'<w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="6" w:color="{_ACTIVE_TITLE_HEX}"/></w:pBdr>'
            '<w:spacing w:after="240"/><w:jc w:val="center"/></w:pPr>'
            f'<w:rPr><w:b/><w:color w:val="{_ACTIVE_WORD_H1_HEX}"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>'
        )
        # 文档格式启用时：标题段前/行距照模板（320/320/160、1.1 倍、段后 0）；关着＝原常量（逐字节零回归）。
        + (
            heading("Heading1", "heading 1", 0, _sz("sizeH1", 16), _ACTIVE_WORD_H1_HEX, 320, 0, 264)
            + heading("Heading2", "heading 2", 1, _sz("sizeH2", 14), _ACTIVE_WORD_H2_HEX, 320, 0, 264)
            + heading("Heading3", "heading 3", 2, _sz("sizeH3", 12), _ACTIVE_WORD_H3_HEX, 160, 0, 264)
            if _dfmt.active()
            else heading("Heading1", "heading 1", 0, _sz("sizeH1", 16), _ACTIVE_WORD_H1_HEX, 360, 160)
            + heading("Heading2", "heading 2", 1, _sz("sizeH2", 14), _ACTIVE_WORD_H2_HEX, 280, 120)
            + heading("Heading3", "heading 3", 2, _sz("sizeH3", 12), _ACTIVE_WORD_H3_HEX, 200, 90)
        )
        + _toc_styles()
        + "</w:styles>"
    )


def _toc_styles() -> str:
    """目录样式 TOC1/TOC2/TOC3（只在文档格式模式下加）：行距写进**样式本身**（WPS 更新目录后不会变长），
    并带一条右对齐点线制表位——Word 更新目录填页码时，页码会贴着右边距对齐。"""
    if not _dfmt.active():
        return ""
    _l, _r = _pg_margins()[2], _pg_margins()[3]
    pos = max(2000, 11906 - _l - _r)
    out = []
    for i in range(3):
        ind = 420 * i
        ind_xml = f'<w:ind w:left="{ind}"/>' if ind else ""
        out.append(
            f'<w:style w:type="paragraph" w:styleId="TOC{i + 1}"><w:name w:val="toc {i + 1}"/>'
            '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'
            f'<w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="{pos}"/></w:tabs>'
            f'<w:spacing w:before="0" w:after="0" w:line="280" w:lineRule="exact"/>{ind_xml}</w:pPr>'
            f'<w:rPr><w:sz w:val="{_sz("sizeBody", 10.5)}"/><w:szCs w:val="{_sz("sizeBody", 10.5)}"/></w:rPr></w:style>'
        )
    return "".join(out)


def _checkboxify(md: str) -> str:
    """把列表项开头的 [ ]/[x] 转成复选框符号 ☐/☑——让生成的 Word/PPT/PDF 里"清单/待办"显示成
    真复选框，而不是扎眼的字面量「[ ]」「[x]」。幂等（已是符号的不再动）；无方括号则早退、非清单行原样。
    放在 _title_and_body 里：docx/xlsx/pdf(文档版)/pptx 都经它，一处生效全覆盖（幻灯版 PDF 另在其入口处理）。"""
    if "[" not in (md or ""):
        return md or ""
    out = []
    for line in (md or "").split("\n"):
        m = re.match(r"^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]\s+(.*)$", line)
        if m:
            box = "☑" if m.group(2).lower() == "x" else "☐"  # ☑ / ☐
            out.append(m.group(1) + box + " " + m.group(3))
        else:
            out.append(line)
    return "\n".join(out)


# 标题里去掉模型常带的"文件格式"噪声后缀——"做个XX的Word文档"别让大标题真写成"…Word文档"（封面/页眉显得业余）。
# 格式词前可一并吃掉的连接符：分隔符/顿号 + 连接的「的·之」——**连它一起剥**，免得留下"计划的""预算之"这种断尾。
_FMT_LEAD = r"[\s·\-—_、:：的之]"
# 保守：① 明确的格式短语(Word文档/演示文稿/电子表格…)即便无分隔也去，但前面若有「的/之/分隔」要**一并吃掉**
#   （"计划的Word文档"→"计划"，不留"计划的"）；② 单个格式词(Word/PDF/Excel/演示…)须前面有分隔或"的/之"才去
#   （防误伤词中字）——这样"需求文档/产品演示/数据表格/Excel使用手册"等正常标题分毫不动。与 PPT 封面同口径(四格式统一)。
#   ③ 英文格式词紧跟在汉字后面（"季度汇报PPT"）本身就是分界，照去；④ 标题末尾带的文件扩展名（".txt"）去掉（2026-09-27 本机自检
#   F-10：PPT 封面另用一套「零分隔也剪」的口径，把「自检-测试演示」剪成「自检-测试」；现两处共用本函数、口径真统一）。
#   ⑤ 单独一个「演示」不剪（2026-09-27 本机自检 F-12：「年度-演示」「新品-演示」是用户自己的标题，剪掉就少了字）——
#   只剪明确的格式名（PPT / PDF / Word / Excel / 演示文稿 / 幻灯片）。
_TITLE_FMT_NOISE = re.compile(
    r"(?:"
    rf"{_FMT_LEAD}*(?:Word\s*文档|演示文稿|演示文档|电子表格|Excel\s*表格|PDF\s*文档|幻灯片)"
    rf"|{_FMT_LEAD}+(?:Word|docx|PDF|PPTX?|Excel|xlsx|slides?)"
    r"|(?<=[\u4e00-\u9fff])(?:Word|docx|PDF|PPTX?|Excel|xlsx|slides?)"
    r"|\.(?:txt|md|markdown|csv|json|ya?ml|html?|docx|xlsx|pptx|pdf)"
    r")[\s)）。.]*$",
    re.I,
)


def _strip_title_format_noise(t: str) -> str:
    t2 = _TITLE_FMT_NOISE.sub("", t).strip(" -—·、:：")
    return t2 if len(t2) >= 2 else t  # 去后太短(疑似误伤) → 保留原标题


def _same_title(a: str, b: str) -> bool:
    """两个标题是不是同一个：去掉空白、连字符 / 间隔号 / 下划线等标点，全角半角统一、大小写不计（2026-09-27 本机自检 F-10：
    title「自检-测试文档」与正文「# 自检测试文档」只差一个连字符，大标题出现两次、PPT 还多出一页）。"""
    import unicodedata

    def norm(s):
        s = unicodedata.normalize("NFKC", s or "").lower()
        return re.sub(r"[\s\-—–_·・、,，.。:：;；!！?？'\"“”‘’()（）\[\]【】《》<>]+", "", s)

    na, nb = norm(a), norm(b)
    return bool(na) and na == nb


def _title_and_body(title: str, md: str) -> tuple[str, str]:
    """统一确定整篇大标题并与正文去重，返回 (title, md)：
    没传 title 且首行是「# 一级标题」→ 提为大标题并从正文移除；
    传了 title 且与正文首个标题同名 → 移除正文那个（防大标题出现两次）。
    末尾再去掉"文件格式"噪声后缀（Word文档/演示文稿/PDF… 见 _strip_title_format_noise）。"""
    md = _checkboxify(md or "")
    title = (title or "").strip()
    m = re.search(r"^[ \t]*(#{1,6})[ \t]+(.+?)[ \t]*$", md, re.M)
    if m:
        first = m.group(2).strip()
        if not title and len(m.group(1)) == 1:
            title = first
            md = md[: m.start()] + md[m.end():]
        elif title and (_same_title(first, title) or _same_title(first, _strip_title_format_noise(title))):
            md = md[: m.start()] + md[m.end():]
    title = _strip_title_format_noise(title)
    return title, md


def _plain_body(title: str, md: str) -> str:
    """纯文本正文：整篇大标题 + 正文**每行原样**落成一个段落，**绝不解析 Markdown**。
    抓取的评论 / 长列表这类「内容本身就是大白文字」的产出用它——避免评论里的 * # | ` > - 等被误当排版语法：
    轻则 ** ~~ ` 被当成加粗 / 删除线 / 代码吃掉字符，重则某条评论以 # | - 开头就被劫持成标题 / 表格 / 列表，整份 Word 走形。"""
    parts: list[str] = []
    if title and title.strip():
        parts.append(f'<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{_runs(title.strip())}</w:p>')
    for line in (md or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        parts.append(f'<w:p><w:r><w:t xml:space="preserve">{_esc(line)}</w:t></w:r></w:p>')
    return "".join(parts)


def _set_new_office_properties(props, title: str) -> None:
    """只用于新建文件，避免带出 Office 库模板自带的作者和日期。"""
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).replace(tzinfo=None, microsecond=0)
    props.title = (title or "").strip()[:120]
    props.author = props.last_modified_by = "OwlAgent"
    props.comments = ""
    props.created = props.modified = now


def markdown_to_docx(title: str, md: str, plain: bool = False, brand=None, overrides=None, compact: int = 0) -> bytes:
    """把 Markdown 转成排版规整的 .docx 字节。

    版式：**整篇大标题 → 目录 → 正文**（用户要求大标题排在目录上面）。
    没传显式标题时，自动把正文里第一处「# 一级标题」提为整篇大标题（并从正文移除，避免重复 / 避免它进目录）。
    plain=True：正文**按纯文本原样落段、不解析 Markdown**（抓取评论 / 长列表等大白文字产出用，避免内容里的记号被误当排版语法）。
    brand：品牌字体、LOGO、页脚与装饰色令牌；Word 文字颜色不随品牌配色变化，None＝复位默认。
    overrides：#438 Part C·管理员在插件页调过的 make_document 安全覆盖（字体 / Word 标题配色）；None / 空＝出厂＝逐字节零回归。
    compact：页数超出目标时的两轮紧凑排版（0/1/2），只调密度，不删内容、不压到 9.5pt 以下。
    """
    global _LAYOUT_COMPACT
    _LAYOUT_COMPACT = max(0, min(2, int(compact or 0)))
    _apply_doc_brand(brand)  # 落点单一：每次出稿前一次性装配/复位品牌令牌，绝不让上一份的品牌泄漏到这份
    _apply_doc_overrides(brand, overrides)  # 字体与装饰色保持原优先级；Word 文字色独立接受显式覆盖
    _apply_doc_format_fonts(brand)  # 文档格式的字体：品牌没配字体时才生效（品牌＞文档格式＞出厂）
    _apply_doc_format_logo(brand)  # 页眉 LOGO：品牌没给时用文档格式带的那张
    _apply_doc_format_colors(brand)  # Word 文字色只读文档格式；品牌装饰色不被覆盖
    _reset_doc_media()  # T128：本份文档的图片部件清零（绝不让上一份的图漏进这一份）
    # 只有非 plain 分支才建目录；这里先置默认，后面对「自动补页码」的判断才不会碰到未定义变量（plain 路径）。
    _toc_xml = ""
    _headings: list[tuple[int, str]] = []
    _toc: dict = {}
    _head_xml = ""
    content = ""
    if plain:
        body_xml = _plain_body(title, md)   # plain＝逐行原样、不解析 Markdown → 图片语法照字面渲染（既定铁律，零回归）
    else:
        # T128·一次性预解析：取得到的图原样留着并进 pool，取不到的**就地改写成回退文字**并记进回执台账。
        # 于是下面的渲染层零 I/O、不可能渲出空图（跨分卷共用同一份缓存与台账）。
        md, _pool = docimages.resolve_all(md)
        docimages.set_pool(_pool)
        title, md = _title_and_body(title, md)
        parts: list[str] = []
        _cover = _dfmt.section("cover")
        _cover_on = bool(_cover.get("enabled")) and bool(title and title.strip())
        if _cover_on:
            # 封面页（文档格式）：独立封面 LOGO + 居中大标题 + 副标题 + 日期，末尾分页；目录从第二页起。
            parts.append(_cover_block(
                title.strip(),
                str(_cover.get("subtitle") or "").strip(),
                _cover.get("date") is not False,
                str(_cover.get("company") or "").strip(),
            ))
        elif title and title.strip():
            parts.append(f'<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{_runs(title.strip())}</w:p>')
        _md_lines = _md_split(md)  # P2-4：正文与标题清单共用这一份行数组，不再各拆一遍
        content = _md_to_blocks(md, _md_lines)
        _toc = _dfmt.section("toc")
        _toc_on = _toc.get("enabled", True) if _toc else True
        _toc_levels = int(_toc.get("levels", 3)) if _toc else 3
        _toc_title = (str(_toc.get("title") or "目录")) if _toc else "目录"
        _headings = _extract_headings(md, _md_lines) if _toc_on else []
        _toc_xml = ""
        if _headings:
            # 目录：缓存结果填入真实标题清单，任何阅读器都立刻可见；标题与收录级数可被「文档格式」改（默认仍是 1-3 级）
            # 有封面时，目录标题带「段前分页」：封面之后直接翻页，不留空段（模板/程序都是这么排的）。
            _toc_xml = _toc_block(_headings, _toc_title, _toc_levels, break_before=_cover_on)
            content = _lead_page_break(content)      # 把"另起一页"并入正文首段，目录再长也不多出空白页
        elif _cover_on:
            # 有封面但没目录：封面之后同样得翻页，否则正文会挤在封面页上（封面已不再自带分页段）。
            content = _lead_page_break(content)
        _head_xml = "".join(parts)
        body_xml = _head_xml + _toc_xml + content

    data = _assemble_docx(body_xml, title=title)
    # 自动补目录页码（新默认配置开启，用户可关闭）：先出文档 → 用 LibreOffice 转一次 PDF 量出每个标题在第几页 →
    # 再把页码写回目录重出一份。量不全（标题被换行/找不到）或本机没有 LibreOffice → 原样返回、绝不猜页码。
    if _toc_xml and _headings and _toc.get("autoPages") is True:
        _pages = _docx_page_map(data, _headings, _toc_title)
        if _pages and len(_pages) == len(_headings):
            _toc2 = _toc_block(_headings, _toc_title, _toc_levels, break_before=_cover_on, pages=_pages)
            data = _assemble_docx(_head_xml + _toc2 + content, title=title)
    _LAYOUT_COMPACT = 0
    return data


def _footer_watermark_hex(op: float) -> str:
    """来源水印透明度(0.04~0.6) → 页脚浅灰文字色：越淡越浅。Word 文本无真 alpha，§7.5「浅色页脚文本」即用浅灰近似。"""
    try:
        op = float(op)
    except (TypeError, ValueError):
        op = 0.12
    op = min(max(op, 0.04), 0.6)
    g = min(max(int(round(210 - op * 150)), 120), 210)
    return "%02X%02X%02X" % (g, g, g)


def _build_header_logo():
    """页眉部件：品牌 LOGO（品牌风格）+ 页眉文字（文档格式）+ 整页背景图（文档格式）。

    三者都没有 → 返回全空（与改动前逐字节一致·零回归）。有背景图时，它放在页眉里、以 `behindDoc` 锚定到整页
    （Word 的页面背景就是这么做：图片在 header 部件、浮在正文下面、随每页重复），不挡字、不影响打印。
    返回 (header_ref, extra_doc_rel, extra_ct_default, extra_ct_override, files[(name,data)])。"""
    logo = _ACTIVE_LOGO
    hdr = _dfmt.section("header")
    hdr_text = str(hdr.get("text") or "").strip()[:60]
    hdr_align = hdr.get("align") if hdr.get("align") in ("left", "center", "right") else "left"
    bg = _dfmt.section("background")
    bg_img = None
    if _dfmt.active() and bg.get("enabled") and bg.get("imageB64"):
        try:
            bg_img = base64.b64decode(bg["imageB64"])
        except Exception:  # noqa: BLE001 坏 base64 → 不放背景图，其余照常
            bg_img = None
    if bg_img and not (bg_img[:8] == b"\x89PNG\r\n\x1a\n" or bg_img[:2] == b"\xff\xd8"):
        bg_img = None  # 只认 PNG/JPEG（别让一张坏图把整份 .docx 弄废）
    if not logo and not hdr_text and not bg_img:
        return "", "", "", "", []

    A = "http://schemas.openxmlformats.org/drawingml/2006"
    rels: list[str] = []
    files: list[tuple[str, object]] = []
    ct_map: dict[str, str] = {}

    def _add_image(data: bytes, base: str, name: str | None = None):
        """把一张图登记进 header1.xml.rels + media 部件；返回 (rId, ext) 或 (None, None)。"""
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            ext, ct = "png", "image/png"
        elif data[:2] == b"\xff\xd8":
            ext, ct = "jpeg", "image/jpeg"
        else:
            return None, None
        n = len(rels) + 1
        rid = f"rId{n}"
        name = name or f"{base}{n}.{ext}"
        rels.append(
            f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{name}"/>'
        )
        files.append((f"word/media/{name}", data))
        ct_map[ext] = ct
        return rid, ext

    def _pic_body(rid: str, cx: int, cy: int, pid: int, name: str) -> str:
        """<pic:pic> 公共骨架（内联图与背景锚点共用）。"""
        return (
            f'<a:graphic><a:graphicData uri="{A}/picture">'
            f'<pic:pic><pic:nvPicPr><pic:cNvPr id="{pid}" name="{name}"/><pic:cNvPicPr/></pic:nvPicPr>'
            f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
            f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
            '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
            "</a:graphicData></a:graphic>"
        )

    runs: list[str] = []
    # ① 整页背景图：锚到页面左上角、铺满 A4（11906×16838 twip），behindDoc 让它浮在正文下面。
    if bg_img:
        rid, _ext = _add_image(bg_img, "header_bg")
        if rid:
            cx = 11906 * 635
            cy = 16838 * 635
            runs.append(
                "<w:r><w:drawing>"
                '<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="0" '
                'behindDoc="1" locked="1" layoutInCell="1" allowOverlap="1">'
                '<wp:simplePos x="0" y="0"/>'
                '<wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH>'
                '<wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>'
                f'<wp:extent cx="{cx}" cy="{cy}"/>'
                '<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>'
                '<wp:docPr id="90" name="页面背景"/><wp:cNvGraphicFramePr/>'
                + _pic_body(rid, cx, cy, 90, "页面背景")
                + "</wp:anchor></w:drawing></w:r>"
            )
    # ② 页眉 LOGO（等比缩放、绝不拉伸）
    logo_rid = None
    if logo:
        # LOGO 部件名沿用老命名 logo.{ext}（不因新增背景图而改名，老产出逐字节不变）
        _lext = "png" if logo[:8] == b"\x89PNG\r\n\x1a\n" else "jpeg"
        logo_rid, _ext = _add_image(logo, "logo", f"logo.{_lext}")
        if logo_rid:
            # 文档格式模式：0.8cm（模板页眉 LOGO 实测）；否则保持原 0.6cm（老产出逐字节不变）。
            cy = 288000 if _dfmt.active() else 216000
            sz = _img_size(logo)
            if sz and sz[1]:
                w, h = sz
                cx = int(round(cy * w / h))
                if cx > 1620000:  # 宽超 ~4.5cm → 以宽为准等比缩（长 LOGO 也不溢出、不变形）
                    cx = 1620000
                    cy = int(round(cx * h / w)) if w else cy
            else:
                cx = cy
            runs.append(
                "<w:r><w:drawing>"
                f'<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="{cx}" cy="{cy}"/>'
                '<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="LOGO"/>'
                '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
                + _pic_body(logo_rid, cx, cy, 1, "LOGO")
                + "</wp:inline></w:drawing></w:r>"
            )
    # ③ 页眉文字（与 LOGO 并存时靠右：LOGO 左、文字右）
    ppr = ""
    text_run = ""
    if hdr_text:
        _l, _r = _pg_margins()[2], _pg_margins()[3]
        usable = max(2000, 11906 - _l - _r)
        if logo_rid:
            ppr = f'<w:pPr><w:tabs><w:tab w:val="right" w:pos="{usable}"/></w:tabs></w:pPr>'
            text_run = "<w:r><w:tab/></w:r>"
        else:
            ppr = f'<w:pPr><w:jc w:val="{hdr_align}"/></w:pPr>'
        text_run += (
            f'<w:r><w:rPr>{_brand_rfonts()}<w:color w:val="808080"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>'
            f'<w:t xml:space="preserve">{_esc(hdr_text)}</w:t></w:r>'
        )

    header_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
        f'xmlns:wp="{A}/wordprocessingDrawing" xmlns:a="{A}/main" xmlns:pic="{A}/picture">'
        f'<w:p>{ppr}' + "".join(runs) + text_run + "</w:p></w:hdr>"
    )
    header_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(rels)
        + "</Relationships>"
    )
    header_ref = '<w:headerReference w:type="default" r:id="rId4"/>'
    extra_doc_rel = '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
    extra_ct_default = "".join(f'<Default Extension="{e}" ContentType="{c}"/>' for e, c in sorted(ct_map.items()))
    extra_ct_override = '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
    files = [("word/header1.xml", header_xml), ("word/_rels/header1.xml.rels", header_rels)] + files
    return header_ref, extra_doc_rel, extra_ct_default, extra_ct_override, files


def _pg_margins() -> tuple[int, int, int, int]:
    """页边距（上/下/左/右·twip）：文档格式里按厘米配，未启用＝原来的 1440（2.54cm，逐字节零回归）。"""
    pg = _dfmt.section("page")
    if not pg:
        return (1440, 1440, 1440, 1440)

    def _tw(v):
        try:
            return max(283, min(3402, int(round(float(v) * 567))))  # 0.5cm–6cm 再兜一层（引擎侧自保）
        except (TypeError, ValueError):
            return 1440

    values = (_tw(pg.get("top")), _tw(pg.get("bottom")), _tw(pg.get("left")), _tw(pg.get("right")))
    if _LAYOUT_COMPACT:
        values = tuple(max(720, value - 200 * _LAYOUT_COMPACT) for value in values)
    return values


def _assemble_docx(body_xml: str, title: str = "") -> bytes:
    """用 python-docx 装配文档与资源关系；高级目录域和背景锚点仍使用受控 XML。"""
    from docx import Document
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    from docx.oxml import parse_xml

    _header_ref, _extra_doc_rel, _extra_ct_default, _extra_ct_override, header_files = _build_header_logo()
    header_xml = next((data for name, data in header_files if name == "word/header1.xml"), "")
    header_rels = next((data for name, data in header_files if name == "word/_rels/header1.xml.rels"), "")
    has_header = bool(header_xml)
    header_ref = '<w:headerReference w:type="default" r:id="__HEADER_RID__"/>' if has_header else ""
    _A = "http://schemas.openxmlformats.org/drawingml/2006"
    img_ns = (
        f' xmlns:wp="{_A}/wordprocessingDrawing" xmlns:a="{_A}/main" xmlns:pic="{_A}/picture"'
    ) if _DOC_MEDIA else ""
    _bgs = _dfmt.section("background")
    _bg_color = ""
    if _bgs.get("enabled"):
        _bg_color = str(_bgs.get("color") or "").strip().lstrip("#").upper()
        if len(_bg_color) != 6 or any(c not in "0123456789ABCDEF" for c in _bg_color):
            _bg_color = ""
    _bg_xml = f'<w:background w:color="{_bg_color}"/>' if _bg_color else ""
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        f'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"{img_ns}>'
        f"{_bg_xml}<w:body>{body_xml}"
        f'<w:sectPr>{header_ref}'
        + ('<w:headerReference w:type="first" r:id="__HEADER_RID__"/>' if (_dfmt.section("cover").get("enabled") and has_header) else "")
        + '<w:footerReference w:type="default" r:id="__FOOTER_RID__"/>'
        + ("<w:titlePg/>" if _dfmt.section("cover").get("enabled") else "")
        + '<w:pgSz w:w="11906" w:h="16838"/>'
        f'<w:pgMar w:top="{_pg_margins()[0]}" w:right="{_pg_margins()[3]}" w:bottom="{_pg_margins()[1]}" w:left="{_pg_margins()[2]}" w:header="720" w:footer="720" w:gutter="0"/>'
        "</w:sectPr></w:body></w:document>"
    )
    ff = _brand_rfonts(with_cs=False)
    foot_paras: list[str] = []
    if _ACTIVE_FOOTER_LINE:
        foot_paras.append(
            '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="0"/></w:pPr>'
            f'<w:r><w:rPr>{ff}<w:color w:val="{_ACTIVE_WORD_H1_HEX}"/><w:sz w:val="16"/></w:rPr>'
            f'<w:t xml:space="preserve">{_esc(_ACTIVE_FOOTER_LINE)}</w:t></w:r></w:p>'
        )
    _fcfg = _dfmt.section("footer")
    _ftext = str(_fcfg.get("text") or "").strip()[:60]
    _show_pn = _fcfg.get("pageNumber", True) if _fcfg else True
    if _ftext:
        foot_paras.append(
            '<w:p><w:pPr><w:jc w:val="left"/><w:spacing w:after="0"/></w:pPr>'
            f'<w:r><w:rPr>{ff}<w:color w:val="808080"/><w:sz w:val="16"/></w:rPr>'
            f'<w:t xml:space="preserve">{_esc(_ftext)}</w:t></w:r></w:p>'
        )
    if _show_pn:
        foot_paras.append(
            '<w:p><w:pPr><w:jc w:val="center"/></w:pPr>'
            f'<w:r><w:rPr>{ff}<w:color w:val="808080"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">第 </w:t></w:r>'
            f'<w:fldSimple w:instr=" PAGE "><w:r><w:rPr>{ff}<w:color w:val="808080"/><w:sz w:val="18"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>'
            f'<w:r><w:rPr>{ff}<w:color w:val="808080"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve"> 页</w:t></w:r>'
            '</w:p>'
        )
    if _ACTIVE_WATERMARK:
        _wt = _esc(str(_ACTIVE_WATERMARK.get("text") or "").strip()[:60])
        _pos = str(_ACTIVE_WATERMARK.get("position") or "br")
        _jc = "left" if _pos in ("tl", "bl") else ("center" if _pos == "center" else "right")
        _wm_hex = _footer_watermark_hex(_ACTIVE_WATERMARK.get("opacity"))
        foot_paras.append(
            f'<w:p><w:pPr><w:jc w:val="{_jc}"/><w:spacing w:before="0"/></w:pPr>'
            f'<w:r><w:rPr>{ff}<w:color w:val="{_wm_hex}"/><w:sz w:val="16"/></w:rPr>'
            f'<w:t xml:space="preserve">{_wt}</w:t></w:r></w:p>'
        )
    footer_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + "".join(foot_paras) +
        '</w:ftr>'
    )
    settings_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + ("<w:displayBackgroundShape/>" if _bg_xml else "")
        + '<w:defaultTabStop w:val="720"/>'
        + '<w:updateFields w:val="true"/>'
        + '<w:compat><w:compatSetting w:name="compatibilityMode"'
        ' w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>'
        + '<w:themeFontLang w:val="en-US" w:eastAsia="zh-CN"/>'
        + '</w:settings>'
    )

    doc = Document()
    cover_on = bool(_dfmt.section("cover").get("enabled"))
    section = doc.sections[0]
    section.different_first_page_header_footer = cover_on
    section.footer.is_linked_to_previous = False
    if cover_on:
        section.first_page_footer.is_linked_to_previous = False
    if has_header:
        section.header.is_linked_to_previous = False
        if cover_on:
            section.first_page_header.is_linked_to_previous = True

    def rel_id(part) -> str:
        for rel in doc.part.rels.values():
            if rel.target_part is part:
                return rel.rId
        raise RuntimeError("python-docx 没有建立文档资源关系")

    def replace_children(part, xml: str) -> None:
        source = parse_xml(xml.encode("utf-8"))
        target = part._element
        for child in list(target):
            target.remove(child)
        for child in list(source):
            target.append(child)

    document_xml = document_xml.replace("__FOOTER_RID__", rel_id(section.footer.part))
    if has_header:
        from docx.opc.packuri import PackURI

        document_xml = document_xml.replace("__HEADER_RID__", rel_id(section.header.part))
        header_rids = {}
        for match in re.finditer(r'Id="(rId\d+)"[^>]*Target="media/([^"]+)"', header_rels):
            old_rid, media_name = match.groups()
            data = next((blob for name, blob in header_files if name == "word/media/" + media_name), None)
            if data is None:
                continue
            new_rid, _image = section.header.part.get_or_add_image(io.BytesIO(data))
            section.header.part.rels[new_rid].target_part.partname = PackURI("/word/media/" + media_name)
            header_rids[old_rid] = new_rid
        header_xml = re.sub(r'r:embed="(rId\d+)"', lambda m: f'r:embed="{header_rids.get(m.group(1), m.group(1))}"', header_xml)
        replace_children(section.header.part, header_xml)
    replace_children(section.footer.part, footer_xml)
    replace_children(doc.styles, _styles_xml())
    replace_children(doc.settings, settings_xml)
    image_rids = {}
    for old_rid, _name, data, _ext in _DOC_MEDIA:
        image_rids[old_rid], _image = doc.part.get_or_add_image(io.BytesIO(data))
    document_xml = re.sub(r'r:embed="(rId\d+)"', lambda m: f'r:embed="{image_rids.get(m.group(1), m.group(1))}"', document_xml)
    link_rids = {old_rid: doc.part.relate_to(url, RT.HYPERLINK, is_external=True) for old_rid, url in _DOC_LINKS}
    document_xml = re.sub(r'r:id="(rId\d+)"', lambda m: f'r:id="{link_rids.get(m.group(1), m.group(1))}"', document_xml)
    root = parse_xml(document_xml.encode("utf-8"))
    doc._element = root
    doc.part._element = root
    _set_new_office_properties(doc.core_properties, title)
    app_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"'
        ' xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
        "<Application>OwlAgent</Application></Properties>"
    )
    for part in doc.part.package.parts:
        if part.content_type == "application/vnd.openxmlformats-officedocument.extended-properties+xml":
            part._blob = app_xml.encode("utf-8")
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def archive_to_docx(title: str, sections: list[tuple[str, list[str]]]) -> bytes:
    """聊天存档专用：整篇大标题 + 目录 + 各「会话」一节（小标题进目录，正文逐行**原样**落段）。

    sections：[(会话小标题, [正文行, ...]), ...]。正文行**绝不解析 Markdown**（聊天原文里常含
    * # | ` > - 等记号，按字面渲染才忠实），但会话小标题用真 Heading 样式——于是目录(TOC)能逐会话导航。
    与 markdown_to_docx 共用 _assemble_docx：同一套字体 / 页脚页码 / 目录自动刷新。"""
    _reset_doc_brand()  # 聊天存档非「出稿」：一律复位默认，绝不误染品牌（§7.3 落点单一·只在 make_document 出稿区间套品牌）
    _reset_doc_media()  # T128：图片部件清零（存档逐行原样、本就不嵌图，这里只防上一份的图漏进来）
    parts: list[str] = []
    if title and title.strip():
        parts.append(f'<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>{_runs(title.strip())}</w:p>')
    headings = [(2, name) for name, _ in sections if name]
    if headings:
        parts.append(_toc_block(headings))
    first_content = True
    for name, lines in sections:
        blocks: list[str] = []
        if name:
            blocks.append(_heading(name, 2))
        for line in lines:
            blocks.append(
                f'<w:p><w:r><w:t xml:space="preserve">{_esc(line)}</w:t></w:r></w:p>'
            )
        chunk = "".join(blocks) or _para("")
        if first_content and headings:
            chunk = _lead_page_break(chunk)  # 正文从新页起，目录再长也不留空白页
            first_content = False
        parts.append(chunk)
    return _assemble_docx("".join(parts), title=title)


# ============================ Excel (.xlsx) ============================

from .docgen_xlsx import markdown_to_xlsx, _demark_cell, _parse_xlsx_sections, _build_sheet, _safe_formula, _as_number, _num_form, _LONG_ID_RE, _col_letter, _sanitize_sheet_name, _tint_hex, section_header_row, section_layout, section_numeric_cols, cell_looks_numeric, _CLAMP_SAFE_FUNCS  # noqa: F401  原样再导出（测试直引·消费方面不变）  原样再导出（消费方 from docgen import markdown_to_xlsx 零改动·2026-08-27 拆出）
