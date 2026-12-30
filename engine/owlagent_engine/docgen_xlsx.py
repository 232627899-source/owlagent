# -*- coding: utf-8 -*-
"""
docgen_xlsx —— 文档生成·Excel 子族（2026-08-27 从 docgen.py 等价拆出）：
Markdown → openpyxl 排版的 .xlsx：章节解析（_parse_xlsx_sections）、
公式白名单安全闸（_safe_formula·恶意公式一律只当纯文本）、数值/百分比/千分位真格式（_as_number·可求和求平均做图表）、
样式表/条件行/列宽/冻结/筛选/页眉页脚品牌线，入口 markdown_to_xlsx(title, md, brand, overrides)。
共享件（品牌令牌/脱记号/表格行解析等）在**模块级** from .docgen import——docgen 在自己底部才 import 本模块，
那时它的共享件已全部定义，故不成环；但反过来说，**外部一律先 import docgen、别直接 import 本模块**
（直接进会撞半初始化的环）；本模块的符号 docgen 底部已原样再导出，从那儿取即可。
"""
from __future__ import annotations

import io
import re
import math
import zipfile
import unicodedata

from .docgen import (  # 共享件——docgen 底部才 import 本模块·那时全部已定义·无环
    _apply_doc_brand, _apply_doc_overrides, _apply_doc_format_fonts, _ok_hex, _demark, _esc,
    _split_table_row, _normalize_rows, _is_table_sep, _title_and_body, _footer_watermark_hex, H2_COLOR,
    _INLINE, _LINK,
)
from . import docimages  # T128·四格式嵌图的单一真源（只依赖标准库，不成环）
from . import docgen as _G  # _ACTIVE_* 品牌令牌是 docgen 的**可变模块级全局**（_apply_doc_brand 原地改那边）——
                             # from-import 拿的是静态副本会读不到改动，故运行期一律经 _G._ACTIVE_* 读（单一真相）

def _col_letter(n: int) -> str:
    """0 基列号 → Excel 列名（0→A,1→B,…,25→Z,26→AA）。"""
    s = ""
    n += 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        s = chr(65 + rem) + s
    return s


def _disp_w(s: str) -> int:
    """字符串显示宽度（中文/全角算 2，其它算 1）——用于估列宽、估换行行数。"""
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in str(s))


def _tint_hex(hex6: str, ratio: float) -> str:
    """把 6 位 hex 向白色混合 ratio（0~1，越大越浅）→ 6 位大写 hex。Excel 斑马纹浅底从品牌主色派生（同色系更和谐）。"""
    s = _ok_hex(hex6) or H2_COLOR
    out = []
    for i in (0, 2, 4):
        c = int(s[i:i + 2], 16)
        out.append(min(max(int(round(c + (255 - c) * ratio)), 0), 255))
    return "%02X%02X%02X" % (out[0], out[1], out[2])


# 样式表（对齐用户样板）：标题条(深蓝白字大)、副标题(灰小)、表头(蓝白粗居中带框)、
# 数据(斑马纹 浅蓝/白、带框、自动换行、垂直居中；长文本左对齐、短内容居中)。s 序号见各 cellXf。
# 模块 E·§7.3：字体跟随 _G._ACTIVE_FONT（默认＝FONT，零回归）；品牌色生效时标题条/表头/斑马底换品牌色派生
# （否则保留既有三蓝 1F4E79/2E75B6/D6E4F0，**逐字节零回归**——Excel 既有蓝与本档令牌默认值不同，故靠 _G._ACTIVE_BRAND_COLORS 旗判）。
def _xlsx_styles() -> str:
    fn = _G._ACTIVE_FONT  # 默认＝FONT（零回归）；品牌启用＝品牌中文字体（Excel 单 name 槽，以中文字体为准）
    if _G._ACTIVE_BRAND_COLORS:
        bar, hdr, zebra = _G._ACTIVE_TITLE_HEX, _G._ACTIVE_H2_HEX, _tint_hex(_G._ACTIVE_H2_HEX, 0.82)
    else:
        bar, hdr, zebra = "1F4E79", "2E75B6", "D6E4F0"  # 既有 Excel 默认三蓝（逐字节零回归）
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        # 自定义数字格式 164＝0.##%（百分比格显示与原文一致：38%→38%、38.5%→38.5%，绝不多出小数位）
        # 165~169＝千分位（按原文小数位数精确配档）：「1,200,000」写成数值 1200000 但显示仍是「1,200,000」；
        # 「1,234.5」配 #,##0.0（绝不用 #,##0.00 把它显示成 1,234.50——凭空多一位＝显示变形，与 164 同一条红线）。
        '<numFmts count="6">'
        '<numFmt numFmtId="164" formatCode="0.##%"/>'
        '<numFmt numFmtId="165" formatCode="#,##0"/>'
        '<numFmt numFmtId="166" formatCode="#,##0.0"/>'
        '<numFmt numFmtId="167" formatCode="#,##0.00"/>'
        '<numFmt numFmtId="168" formatCode="#,##0.000"/>'
        '<numFmt numFmtId="169" formatCode="#,##0.0000"/>'
        "</numFmts>"
        '<fonts count="4">'
        f'<font><sz val="11"/><name val="{fn}"/></font>'
        f'<font><b/><sz val="16"/><color rgb="FFFFFFFF"/><name val="{fn}"/></font>'
        f'<font><sz val="9"/><color rgb="FF808080"/><name val="{fn}"/></font>'
        f'<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="{fn}"/></font>'
        "</fonts>"
        '<fills count="5">'
        '<fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill>'
        f'<fill><patternFill patternType="solid"><fgColor rgb="FF{bar}"/></patternFill></fill>'
        f'<fill><patternFill patternType="solid"><fgColor rgb="FF{hdr}"/></patternFill></fill>'
        f'<fill><patternFill patternType="solid"><fgColor rgb="FF{zebra}"/></patternFill></fill>'
        "</fills>"
        '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
        '<border>'
        '<left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right>'
        '<top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom>'
        "<diagonal/></border></borders>"
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="22">'
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'  # 0 默认
        '<xf fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'  # 1 标题条
        '<xf fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'  # 2 副标题
        '<xf fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'  # 3 表头
        '<xf fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'  # 4 数据·斑马·居中
        '<xf fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'  # 5 数据·白·居中
        '<xf fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>'  # 6 数据·斑马·左
        '<xf fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>'  # 7 数据·白·左
        '<xf fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 8 数据·斑马·右(纯数字列)
        '<xf fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 9 数据·白·右(纯数字列)
        '<xf numFmtId="164" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 10 数据·斑马·右·百分比(0.##%)
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 11 数据·白·右·百分比(0.##%)
        # 12~21 千分位十档（斑马/白 × 小数 0~4 位·见 _THOU_STYLE）：**只在末尾追加**，绝不重排 0~11
        # ——8/9/10/11 是散在 _build_sheet / _PCT_STYLE 里的硬编码索引，动一下就是全盘回归。
        '<xf numFmtId="165" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 12 斑马·千分位(#,##0)
        '<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 13 白·千分位(#,##0)
        '<xf numFmtId="166" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 14 斑马·千分位(#,##0.0)
        '<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 15 白·千分位(#,##0.0)
        '<xf numFmtId="167" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 16 斑马·千分位(#,##0.00)
        '<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 17 白·千分位(#,##0.00)
        '<xf numFmtId="168" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 18 斑马·千分位(#,##0.000)
        '<xf numFmtId="168" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 19 白·千分位(#,##0.000)
        '<xf numFmtId="169" fontId="0" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 20 斑马·千分位(#,##0.0000)
        '<xf numFmtId="169" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>'  # 21 白·千分位(#,##0.0000)
        "</cellXfs>"
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        "</styleSheet>"
    )


def _sanitize_sheet_name(name: str, used: set) -> str:
    """Excel sheet 名：去非法字符 :\\/?*[]、合并多余空格、**去首尾撇号 '**（Excel 不允许名字以撇号开头/结尾，
    否则打开时弹"已修复部分内容"、像坏文件）、≤31 字、去重。
    注意：Excel 判断 sheet 名是否重名**不区分大小写**（Sales / SALES / sales 视为同名），
    重名会让 Excel 报"已修复部分内容"、像坏文件 → 去重必须按小写比对（返回值保留原大小写用于显示）。"""
    s = re.sub(r'[:\\/?*\[\]]', " ", name or "")
    s = re.sub(r"\s+", " ", s).strip().strip("'").strip()  # 合并空白(非法字符替换后易留连续空格) + 去首尾撇号
    s = s[:31].strip().strip("'").strip() or "表格"          # 截断后末尾可能又露出撇号/空格 → 再清一次
    base = s
    n = 2
    while s.lower() in used:                                # 大小写不敏感去重（Excel 视 Sales/SALES 为同名）
        suf = f" ({n})"
        s = (base[: 31 - len(suf)].strip().strip("'").strip() or "表") + suf
        n += 1
    used.add(s.lower())
    return s


def _parse_xlsx_sections(doc_title: str, md: str) -> list[dict]:
    """把 Markdown 解析成若干"段"——每个 Markdown 表格一段（标题/副标题/表头/数据行）。
    内容多、分类多（多个表格、或每个 ## 分类带一张表）时，每段对应一个子表(sheet)。"""
    lines = (md or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    sections: list[dict] = []
    cur_title = (doc_title or "").strip() or "表格"
    cur_sub = ""
    doc_sub = ""  # 文档级副标题（首个标题前的那句，如"整理时间…"）——给没有自己副标题的子表继承
    seen_heading = False
    i, n = 0, len(lines)
    in_code = False
    # 防丢内容：``` 代码围栏必须成对才"吞"其间内容；落单/奇数个（未闭合或杂散的 ```）一律不进代码态——
    # 否则前面已有表格(sections 非空、跳过兜底)、后面又被一个杂散 ``` 整段跳过的表/内容会被静默丢光
    # （与 docx/pdf/ppt 同源的数据丢失，§5d 绝不丢产出）。
    _honor_fences = (sum(1 for _ln in lines if _ln.strip().startswith("```")) % 2 == 0)
    while i < n:
        s = lines[i].strip()
        if s.startswith("```"):
            if _honor_fences:
                in_code = not in_code
            i += 1
            continue
        if in_code or not s:
            i += 1
            continue
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            cur_title, cur_sub, seen_heading = m.group(2).strip(), "", True
            i += 1
            continue
        nxt = lines[i + 1] if i + 1 < n else ""
        # 表格：表头含竖线 + 下一行是分隔行。带边框沿用原判定；无边框（a | b / --- | ---）也认，无边框时要求分隔行含竖线（同 _md_to_blocks）。
        if "|" in s and _is_table_sep(nxt) and (s.startswith("|") or "|" in nxt):
            bordered = s.startswith("|")
            header = _split_table_row(lines[i])
            ncol = max(len(header), len(_split_table_row(nxt)))
            i += 2
            rows = []
            while i < n and lines[i].strip() and (
                lines[i].strip().startswith("|") if bordered else "|" in lines[i]
            ):
                rows.append(_split_table_row(lines[i]))
                i += 1
            header = _normalize_rows([header], ncol)[0]
            rows = _normalize_rows(rows, ncol)
            sections.append(
                {"title": cur_title, "subtitle": cur_sub or doc_sub, "header": header, "rows": rows}
            )
            cur_sub = ""
            continue
        # 表前的普通一句话 → 当副标题（如"整理时间：… ｜ 来源：…"）；首个标题前的留作文档级副标题。
        if not cur_sub:
            cur_sub = s
        if not seen_heading and not doc_sub:
            doc_sub = s
        i += 1
    # 没有任何表格 → 退化：把内容整理进表，至少不丢、不报错（模型把"做Excel"的内容给成了要点/段落时的兜底）。
    if not sections:
        # 退化兜底也绝不丢标题文字与分组：保留 #/##/### 标题（去记号后）当成内容行、按原顺序排在其各自段落前——
        # 旧版 `not startswith('#')` 直接把标题行整条滤掉，多标题时只有最后一个标题侥幸当了表名、其余标题文字全丢，
        # 各段数据还被揉成一坨分不清归属（华东/华北销售揉一起认不出谁是谁）→ 撞 §5d「绝不丢产出」。
        fb_title = (doc_title or "").strip() or "表格"   # 表名用文档标题，标题行下沉成内容行，互不顶替、不重复
        raw: list[str] = []
        for _ln in lines:
            _s = _ln.strip()
            if not _s:
                continue
            _hm = re.match(r"^#{1,6}\s+(.*)$", _s)
            if _hm:
                _ht = _hm.group(1).strip()
                if _ht:
                    raw.append(_ht)
            else:
                raw.append(_s)
        # ① 去掉行首 markdown 列表记号（- * + / 1. ），别让 "- " 残留进单元格
        cleaned = [re.sub(r"^(?:[-*+]|\d+[.)])\s+", "", ln) for ln in raw]
        # ② 若多数行是"标签：值"形式 → 拆成两列(项目/内容)，更像正经表格；否则单列照放
        pairs, kv = [], 0
        for ln in cleaned:
            mkv = re.match(r"^(.{1,24}?)\s*[:：]\s*(.+)$", ln)
            if mkv:
                kv += 1
                pairs.append([mkv.group(1).strip(), mkv.group(2).strip()])
            else:
                pairs.append([ln])
        if cleaned and kv >= max(2, (len(cleaned) + 1) // 2):
            rows = [(p if len(p) == 2 else [p[0], ""]) for p in pairs]
            sections.append({"title": fb_title, "subtitle": "", "header": ["项目", "内容"], "rows": rows})
        else:
            sections.append({"title": fb_title, "subtitle": "", "header": None, "rows": [[c] for c in cleaned] or [[""]]})
    return sections


def _cell(ref: str, style: int, val: str) -> str:
    return f'<c r="{ref}" s="{style}" t="inlineStr"><is><t xml:space="preserve">{_esc(str(val))}</t></is></c>'


# ============== 可计算 Excel（2026-08-14·办公交付物质量）：数值格 + 公式格 ==============
# 此前所有单元格一律 inlineStr 文本——求和/平均值在 Excel 里全算不了，「销售汇总表」的合计行是死的。
# 现做两类可计算格子，同时死守「不阉割数据」与「防公式注入」两条红线：
#   ① 数值格：仅当列已是「真数值列」（numeric_cols 判定：全列纯数字样式、且**列里没混 ≥11 位长号**）才转，
#      转的是严格形（"1234"/"-3"/"12.5"/"38%"）**＋规范千分位形**（"1,200,000" 转成数值 1200000 但配 #,##0
#      显示仍带逗号）——"007"/"+5"/"1,2,3"/有效数字超 15 位、以及手机号所在列照旧纯文本，
#      显示逐字符不变、前导零不丢、长号不进科学计数、长数不丢精度。
#   ② 公式格：=SUM(A1:A5) 这类写成真公式 + fullCalcOnLoad（打开即算）；
#      **严格白名单**——函数名必须在安全清单、字符不得含 ! | [ ] @ ` { } # 及控制符，
#      抓取/注入混进的 "=cmd|'/c xxx" / "=1+EXEC(...)" 这类公式注入一律回落纯文本（伤不了人）。
_FORMULA_UNSAFE = re.compile(r"[!\|\[\]@`{}#\\\x00-\x1f]")
_SAFE_FUNCS = {
    "SUM", "AVERAGE", "MAX", "MIN", "COUNT", "COUNTA", "COUNTBLANK", "IF", "IFERROR", "IFS",
    "SUMIF", "SUMIFS", "COUNTIF", "COUNTIFS", "AVERAGEIF", "AVERAGEIFS", "ROUND", "ROUNDUP",
    "ROUNDDOWN", "ABS", "MEDIAN", "MODE", "STDEV", "STDEVP", "VAR", "VARP", "RANK", "LARGE",
    "SMALL", "PRODUCT", "POWER", "SQRT", "MOD", "INT", "TRUNC", "SUBTOTAL", "CONCAT",
    "CONCATENATE", "LEFT", "RIGHT", "MID", "LEN", "TRIM", "UPPER", "LOWER", "TEXT", "DATE",
    "YEAR", "MONTH", "DAY", "TODAY", "NOW", "VLOOKUP", "HLOOKUP", "XLOOKUP", "INDEX", "MATCH",
    "AND", "OR", "NOT", "ISNUMBER", "ISTEXT", "ISBLANK", "EDATE", "EOMONTH", "DATEDIF", "WEEKDAY",
}
# —— 端点能不能「钳进区间」，按函数分档（**故意与 _SAFE_FUNCS 挨着放**，别让两处漂开）——
# 重排往返时，抽取器会并掉「读回整行全是 None」的行。落到**被引用的那一列**上，读回是空的格有两类：
#   · **真的空着**（表格软件里也没有值）——本档分档说的就是它：区间端点若正落在这样一格上，
#     回填往区间**里面**钳一格（filewrite._dest_row_lookup），钳得安不安全按下面的函数分档；
#   · **没存过算好结果的公式格**——data_only 读回也是 None，可它在表格软件里其实**有值**。
#     这一类**根本不走分档**：不管端点钳没钳、不管函数吃不吃空格，只要引用圈到了它就会少算
#     （实测 `=SUM(B2:B4)` 那一格在区间正中间、两端都精确、根本没走钳位，照旧 60→40；
#     AVERAGE 20→15、MAX 30→20、COUNT 3→2 全中）。所以它在上游就被判据⑥
#     filewrite._covers_blocked_formula_cell 按「圈到就整条不填」拦掉了。
#     判据⑥ 的禁区按**格**划、且装的不只是「整行被并掉」的那种——行还留着、只有那一格读回是空
#     （它自己那条公式又没能回填）的同样在内。所以在**抽取器给得出公式格坐标**的前提下，
#     走到下面这张表的钳位，面对的才是被引用列上真的空着的格，「钳完值等价」这句话对它才立得住。
#     给不出坐标时这个前提不成立（那时只剩「=…」原文表那点覆盖面，没有原文的形态漏在外面）——
#     见 docextract 的 formula_dropped_cells / formula_live_cells 出参说明，别把它当成无条件成立。
# 钳一格安不安全，取决于这条公式里出现的函数：
#   · 下面这批要么是**忽略空格**的区间聚合（SUM/AVERAGE/MAX/MIN/COUNT/PRODUCT/MEDIAN/LARGE/SMALL…
#     空格根本不参与运算），要么压根不吃区间、只包一层标量运算（ROUND/ABS/IFERROR…）——
#     钳完算出的数与原件逐字一致，放行；
#   · **不在这批里的一律不许钳**：COUNTBLANK 数的就是空格、COUNTA/SUBTOTAL 结果随区间长度变，
#     INDEX/MATCH/查找匹配那族看的是**位次**，少一格就整体前移一位——这类只要在公式里出现一个，
#     两个端点就必须精确落在留存行上、**且区间里一行都不许被丢掉**（长度原样保住），
#     否则判搬不了、退回按值落（原件那个对的数照旧显示）。
#     光管端点是不够的：空行落在**区间中间**时两端都还精确，区间却短了一行——2026-09-06 实测
#     `=COUNTBLANK(B2:B4)` 会算出 0（原件是 1）、`=INDEX(B2:B4,3)` 直接 #REF!（原件是 20）。
# 唯一读者是 filewrite._clamp_allowed（那边的注释反向指回这里）。
_CLAMP_SAFE_FUNCS = {
    "SUM", "AVERAGE", "MAX", "MIN", "COUNT", "PRODUCT", "MEDIAN", "MODE",
    "STDEV", "STDEVP", "VAR", "VARP", "LARGE", "SMALL",
    "ROUND", "ROUNDUP", "ROUNDDOWN", "ABS", "SQRT", "POWER", "INT", "TRUNC", "MOD", "IFERROR",
}
_STRICT_NUM_RE = re.compile(r"^-?(0|[1-9]\d*)(\.\d+)?$")
_STRICT_PCT_RE = re.compile(r"^-?(0|[1-9]\d*)(\.\d+)?%$")
# 千分位形态（**严格三位一组**）："1,234"/"-1,234,567.89" 认；"1,2,3"/"1234,"/"+1,234"/"0,123" 一律不认——
# 只有真正规范的分组才去逗号转数值，歪形态照旧留文本（显示逐字符不变＝绝不损数据）。
_THOU_NUM_RE = re.compile(r"^-?\d{1,3}(,\d{3})+(\.\d+)?$")
_THOU_MAX_DECIMALS = 4   # 165~169 只备了 0~4 位小数的显示格；再多的照旧留文本（＝改动前的行为，不算弱化）
_MAX_SIG_DIGITS = 15     # IEEE754 双精度能精确表示的十进制有效位（2^53≈9.007e15）——超了写进 <v> 就被四舍五入


def _too_precise(t: str) -> bool:
    """有效数字超 15 位＝写进 <v> 必被 Excel 四舍五入（真丢数据）→ 留文本。
    列级「≥11 位长号」那道闸挡不住带千分位的超长数（"1,234,567,890,123,456"），这里兜住。"""
    return len(re.sub(r"\D", "", t).lstrip("0")) > _MAX_SIG_DIGITS


def _num_form(s: str):
    """数字形态判定的**唯一真源**（生成侧 _as_number 与就地编辑侧 docedit_ops 共用同一把尺）：
    → (去千分位后的规范文本, kind)；kind ∈ {"num", "pct", "thou0".."thou4"}；不是数字形态返回 None。
    前导零 "007" / 正号 "+5" / 歪千分位 "1,2,3" / 有效数字超 15 位，一律 None（留文本，绝不损数据）。"""
    s = str(s).strip()
    if _STRICT_NUM_RE.match(s):
        return None if _too_precise(s) else (s, "num")
    if _STRICT_PCT_RE.match(s):
        return None if _too_precise(s) else (s[:-1], "pct")
    if _THOU_NUM_RE.match(s):
        canon = s.replace(",", "")
        if not _STRICT_NUM_RE.match(canon) or _too_precise(canon):
            return None                       # "0,123"→"0123" 前导零：不认
        k = len(canon.split(".", 1)[1]) if "." in canon else 0
        if k > _THOU_MAX_DECIMALS:
            return None                       # 没有位数相符的显示格档 → 照旧留文本，绝不换档变形
        return canon, f"thou{k}"
    return None


def _safe_formula(s: str):
    """单元格文本若是**安全公式**则返回公式体（不含 = 号），否则 None（调用方按纯文本写）。
    白名单两道闸：危险字符一律拒（! | [ ] @ ` { } # 控制符——DDE/外部引用/数组公式全在这族里）；
    每个函数调用名必须在 _SAFE_FUNCS（HYPERLINK/WEBSERVICE/INDIRECT 等钓鱼·间接寻址函数天然被排）。"""
    s = str(s).strip()
    if not s.startswith("=") or len(s) < 4 or len(s) > 300:
        return None
    body = s[1:]
    if _FORMULA_UNSAFE.search(body):
        return None
    for fn in re.findall(r"([A-Za-z_][A-Za-z0-9_.]*)\s*\(", body):
        if fn.upper() not in _SAFE_FUNCS:
            return None
    # 必须含函数调用或单元格引用——否则 "=abc" 这种会变成 #NAME? 错误格，不如当文本
    if not re.search(r"[A-Za-z_][A-Za-z0-9_.]*\s*\(", body) and not re.search(r"\$?[A-Za-z]{1,3}\$?\d+", body):
        return None
    return body


def _as_number(s: str):
    """数字形态 → (写入 <v> 的文本, 样式 kind)；否则 None（保持文本格）。
    kind："num"＝常规数值 / "pct"＝百分比（配 164 格） / "thou{k}"＝千分位（配 165+k 格，k＝原文小数位数）。
    认：无逗号严格形（"1234"/"-3"/"12.5"/"38%"）+ **规范千分位形**（"1,200,000"/"-1,234.50"）；
    不认（留文本）：前导零 "007"、正号 "+5"、歪千分位 "1,2,3"、有效数字超 15 位（写 <v> 会丢精度）。
    **手机号/长编号不在这里挡**——由 _build_sheet 的列级 numeric_cols 统一挡（同一逻辑只留一处真源）。"""
    f = _num_form(s)
    if f is None:
        return None
    canon, kind = f
    if kind == "pct":
        return repr(float(canon) / 100.0), "pct"  # 38% → 0.38（配百分比格式，显示仍是 38%）
    return canon, kind  # 原文进 <v>：不经 float 往返，精度一毫不丢


# 百分比格的样式映射：右对齐斑马/白底 → 对应的百分比格式版（样式 10/11，见 _xlsx_styles）
_PCT_STYLE = {8: 10, 9: 11}
# 千分位格的样式映射：(右对齐斑马/白底, 小数位数 k) → 样式 12~21（见 _xlsx_styles 末尾追加的十档）
_THOU_STYLE = {(8, k): 12 + 2 * k for k in range(_THOU_MAX_DECIMALS + 1)}
_THOU_STYLE.update({(9, k): 13 + 2 * k for k in range(_THOU_MAX_DECIMALS + 1)})


def _data_cell(ref: str, style: int, val: str, numeric_col: bool) -> str:
    """数据格发射器：安全公式 → 真公式格；数字形态（仅真数值列）→ 数值格；其余 → 文本格（零回归）。"""
    s = str(val)
    f = _safe_formula(s)
    if f is not None:
        return f'<c r="{ref}" s="{style}"><f>{_esc(f)}</f></c>'  # 无 <v>：workbook 带 fullCalcOnLoad，打开即算
    if numeric_col:
        num = _as_number(s)
        if num is not None:
            v, kind = num
            if kind == "pct":
                st = _PCT_STYLE.get(style, style)
            elif kind.startswith("thou"):
                st = _THOU_STYLE.get((style, int(kind[4:])))
                if st is None:  # 配不到千分位格宁可留文本——绝不让「1,200,000」显示成「1200000」
                    return _cell(ref, style, val)
            else:
                st = style
            return f'<c r="{ref}" s="{st}"><v>{v}</v></c>'
    return _cell(ref, style, val)


def _demark_cell(s: str) -> str:
    """Excel 单元格是纯文本（无富文本 run）：把行内记号清干净、链接转成『文字（域名）』，
    与 Word/PDF/PPT 同口径——不露记号、又不丢来源。绝大多数格子无记号，直接原样返回（省开销）。"""
    s = str(s)
    if not s or not any(c in s for c in "*`[~"):
        return s
    out: list[str] = []
    for part in _INLINE.split(s):
        if not part:
            continue
        lm = _LINK.match(part)
        if lm:
            ltext, lurl = _demark(lm.group(1)), lm.group(2)
            disp = re.sub(r"^https?://", "", lurl)
            if lurl.lower().startswith(("http://", "https://")) and disp not in ltext and lurl not in ltext:
                out.append(ltext + "（" + disp + "）")
            else:
                out.append(ltext)
            continue
        if part.startswith("~~") and part.endswith("~~") and len(part) >= 4:
            out.append(part[2:-2])
        elif part.startswith("***") and part.endswith("***") and len(part) >= 7 and not part[3].isspace() and not part[-4].isspace():
            out.append(part[3:-3])
        elif part.startswith("**") and part.endswith("**") and len(part) >= 4:
            out.append(part[2:-2])
        elif part.startswith("*") and part.endswith("*") and len(part) >= 2:
            out.append(part[1:-1])
        elif part.startswith("`") and part.endswith("`") and len(part) >= 2:
            out.append(part[1:-1])
        else:
            out.append(part)
    return "".join(out)


# 纯数字样式（含千分位/小数/正负号/百分号）：用于判定"数字列"以右对齐。不含字母/汉字/单位的才算。
_NUM_RE = re.compile(r"^[+\-]?\d[\d,]*(\.\d+)?%?$")
# "标识"类长数字串（手机号/编号/订单号：清一色 ≥7 位纯数字、无千分位/小数/符号）——是身份标识、不是可比大小的金额，
# 当文本居中、不按金额右对齐（免得同表里"手机号"列右对齐、"座机"列带横杠居中，两列电话对不齐显乱）。
# 本条**只管对齐**；"这一列能不能转数值"看下面的 _LONG_ID_RE。
_ID_NUM_RE = re.compile(r"^\d{7,}$")
# 长号（≥11 位纯数字：手机号 11 / 银行卡 16-19 / 身份证 18）——一列里只要**混进一个**，整列就不转数值：
# ① 它们是身份标识不是金额；② Excel「常规」格式在 11 位以上转科学计数（1.38E+10）＝一打开就显示即损。
# 与 _ID_NUM_RE 分工：那条管「清一色长号列不右对齐」（视觉），这条管「混了长号的列不转数值」（数据）。
_LONG_ID_RE = re.compile(r"^\d{11,}$")


def _hf_esc(s: str) -> str:
    """Excel 页眉/页脚文本里字面量 & 须写成 &&（否则被当格式码引导符）。XML 转义留给外层 _esc 统一处理。"""
    return str(s).replace("&", "&&")


def _xlsx_header_footer() -> str:
    """模块 E·§7.3/§7.5：Excel 原生页脚——品牌线（居中·品牌色）+ 来源水印（按位置·浅灰）。
    两者皆无→空串（不写 headerFooter 元素＝逐字节零回归）。用 Excel 格式码：&L/&C/&R 分区、&"字体"、&NN 字号、&KRRGGBB 颜色。"""
    if not (_G._ACTIVE_FOOTER_LINE or _G._ACTIVE_WATERMARK):
        return ""
    fn = _G._ACTIVE_FONT
    sec = {"L": "", "C": "", "R": ""}
    if _G._ACTIVE_FOOTER_LINE:
        sec["C"] = f'&"{fn}"&9&K{_G._ACTIVE_TITLE_HEX}{_hf_esc(_G._ACTIVE_FOOTER_LINE)}'  # 页脚品牌线·居中·品牌主色
    if _G._ACTIVE_WATERMARK:
        text = str(_G._ACTIVE_WATERMARK.get("text") or "").strip()[:60]
        pos = str(_G._ACTIVE_WATERMARK.get("position") or "br")
        slot = "L" if pos in ("tl", "bl") else ("C" if pos == "center" else "R")
        if sec[slot]:  # 该区已被品牌线占（如都居中）→ 让到右侧/左侧，绝不叠字
            slot = "R" if not sec["R"] else "L"
        wm_hex = _footer_watermark_hex(_G._ACTIVE_WATERMARK.get("opacity"))
        sec[slot] = f'&"{fn}"&8&K{wm_hex}{_hf_esc(text)}'  # 来源水印·浅灰小字
    odd = "".join(f"&{code}{sec[code]}" for code in ("L", "C", "R") if sec[code])
    return f"<headerFooter><oddFooter>{_esc(odd)}</oddFooter></headerFooter>"


def section_header_row(section: dict) -> int:
    """这一段渲染成 sheet 时，**表头会落在第几行**（1 基）——标题条、副标题各先占一行。

    给「重排往返把原件公式写回去」用：原件里表头在第 1 行，产出里表头被标题条挤到了第 2 行，
    `=SUM(B2:B3)` 照抄过去就指到表头那一行、算出一个**错数**（原件本来是对的计算结果值，
    换成错公式＝能力倒退）。调用方拿这个差值把公式里的行号整体平移。
    与 _build_sheet 的落行规则同一处真源；test_docgen 里有一条用例把两者钉在一起，防以后各改各的。"""
    n = 0
    if _demark_cell(section.get("title") or "").strip():
        n += 1
    if _demark_cell(section.get("subtitle") or "").strip():
        n += 1
    return n + 1


def cell_looks_numeric(v) -> bool:
    """这一格「长得像个能参与计算的数」吗——列级判定里那一句的**唯一真源**（section_layout 里就调它）。
    纯数字样式（含千分位/百分号）或安全公式都算：公式格无论所在列是文本还是数值都会被写成真 `<f>`，
    照样算得出数，所以它跟数字一样会往 SUM 里贡献值。回填侧要判「这一列本来就是文本、搬过去也不损数」
    时必须用同一把尺，别在那边另抄一份。"""
    s = str(v).strip()
    return bool(_NUM_RE.match(s) or _safe_formula(s))


def section_layout(section: dict):
    """一段渲染成 sheet 时的**列布局真源** → (header, rows, ncols, pic_cells, col_w, left_cols, right_cols, numeric_cols)。

    header/rows 都已清过行内记号（_demark_cell）、有图的格已清空；列序号一律 0 基。
    _build_sheet 与「重排往返把原件公式写回去」（filewrite._apply_formula_backfill）共用这一处：
    **哪几列会被写成数值列，决定了搬过去的 `=SUM(B2:B9)` 到底算得出数还是恒等于 0**——
    表格上方多一行报表大标题、或金额列里混进一格「暂无」，整列就会被写成文本、SUM 得 0，
    这时回填是净损失（退回按值落反而显示正确）。两边各判各的迟早漂开，所以只留这一处真源。"""
    header = section.get("header")
    rows = section.get("rows") or []
    # 单元格按行内 markdown 清记号（**粗**/*斜*/`码`/~~删~~/[文字](链接)）→ 干净人话；
    # 在此一次性清洗，列宽/数字列右对齐/行高判定也都看清洗后的文本（如 **38%** 能认成数字列右对齐）。
    # T128·嵌图：**必须赶在 _demark_cell 之前**扫原始格值——demark 会把 `![图](a.png)` 洗成「图」，
    # 洗完就再也认不出这是一张图了。取得到图的格：图锚定在这一格、格文本清空；取不到的格照旧留文字（零回归）。
    pic_cells: dict = {}
    for _ri, _r in enumerate(rows):
        for _ci, _v in enumerate(_r):
            _m = docimages.IMG_LINE_RE.match(str(_v).strip())
            _a = docimages.pool_get(_m.group(2)) if _m is not None else None
            if _a is not None:
                pic_cells[(_ri, _ci)] = (_a, (_m.group(1) or "").strip())
    if header:
        header = [_demark_cell(x) for x in header]
    rows = [[_demark_cell(x) for x in r] for r in rows]
    for _ri, _ci in pic_cells:  # rows 已是新列表（上一行推导），改这里不会写脏调用方的 section
        if _ri < len(rows) and _ci < len(rows[_ri]):
            rows[_ri][_ci] = ""
    ncols = max([len(header or [])] + [len(r) for r in rows] + [1])

    # 列宽：按各列内容显示宽度估算（中文算 2），夹在 [8, 52]；最长那列后面会左对齐。
    col_w = []
    for c in range(ncols):
        mx = 0
        if header and c < len(header):
            mx = max(mx, _disp_w(header[c]))
        for r in rows:
            if c < len(r):
                mx = max(mx, max((_disp_w(seg) for seg in str(r[c]).split("\n")), default=0))
        col_w.append(min(max(mx + 3, 8), 52))
    for _c in {c for _r, c in pic_cells}:  # T128：有图的列拉宽，免得图被挤成一条（没图时这层循环空转·零回归）
        if _c < len(col_w):
            col_w[_c] = max(col_w[_c], 34)
    left_cols = {c for c, w in enumerate(col_w) if w >= 28}  # 宽列（长文本）左对齐，其余居中
    # 纯数字列右对齐（金额/数量/百分比等）：位数对齐、更专业易比对。
    # **对齐**与**可转数值**是两件事，两个集合各管各的：
    #   right_cols   —— 管视觉：纯数字样式列右对齐（口径与行为逐像素零回归）
    #   numeric_cols —— 管数据：在 right_cols 基础上再摘掉「混有 ≥11 位长号」的列（手机号/卡号/身份证），
    #                   免得整列转成数值后走科学计数、丢标识语义。前导零/正号/歪千分位由 _as_number 逐格挡。
    right_cols = set()
    col_vals: dict[int, list[str]] = {}
    for c in range(ncols):
        vals = [str(r[c]).strip() for r in rows if c < len(r) and str(r[c]).strip()]
        col_vals[c] = vals
        if not (vals and all(cell_looks_numeric(v) for v in vals)):  # 该列有数据、且非空格全是纯数字样式/安全公式
            continue
        if all(_ID_NUM_RE.match(v) for v in vals):  # 清一色 ≥7 位纯数字＝手机号/编号等标识列 → 当文本居中、不右对齐
            continue
        right_cols.add(c)  # 真·金额/数量/百分比列 → 右对齐，位数对齐更专业易比对
    right_cols -= left_cols  # 宽文本列保持左对齐（数字列一般不宽，这步几乎不触发，仅防冲突）
    numeric_cols = {c for c in right_cols if not any(_LONG_ID_RE.match(v) for v in col_vals.get(c, ()))}
    return header, rows, ncols, pic_cells, col_w, left_cols, right_cols, numeric_cols


def section_numeric_cols(section: dict) -> set:
    """这一段在产出里，哪几列会被写成**数值列**（0 基列序号）——见 section_layout 的注释。
    重排回填拿它判「引用涉及的列会不会被写成文本」；判定与 _build_sheet 同出一处，绝不另抄。"""
    return section_layout(section)[7]


def _build_sheet(section: dict) -> str:
    """把一段渲染成一个 sheet 的 worksheet xml（标题条+副标题+表头+斑马数据，列宽/冻结/合并/行高俱全）。"""
    header, rows, ncols, pic_cells, col_w, left_cols, right_cols, numeric_cols = section_layout(section)
    title = _demark_cell(section.get("title") or "").strip()
    subtitle = _demark_cell(section.get("subtitle") or "").strip()
    last_col = _col_letter(ncols - 1)

    body_rows: list[str] = []
    merges: list[str] = []
    text_num_refs: list[tuple[int, int]] = []  # 「留成文本、但长得像数字」的格坐标（列, 行）——供 ignoredErrors 精确压绿三角
    pics_out: list = []  # T128：本表要锚的图（0 基行列 + 缩好的像素尺寸），交给 markdown_to_xlsx 拼 drawing 部件
    rownum = 0

    def add_merged(text: str, style: int, height: float) -> None:
        nonlocal rownum
        rownum += 1
        cells = [_cell(f"{_col_letter(c)}{rownum}", style, text if c == 0 else "") for c in range(ncols)]
        body_rows.append(f'<row r="{rownum}" ht="{height}" customHeight="1">{"".join(cells)}</row>')
        if ncols > 1:
            merges.append(f'<mergeCell ref="A{rownum}:{last_col}{rownum}"/>')

    if title:
        add_merged(title, 1, 40)
    if subtitle:
        add_merged(subtitle, 2, 22)
    header_row_num = 0
    if header:
        rownum += 1
        header_row_num = rownum
        cells = [_cell(f"{_col_letter(c)}{rownum}", 3, header[c] if c < len(header) else "") for c in range(ncols)]
        body_rows.append(f'<row r="{rownum}" ht="28" customHeight="1">{"".join(cells)}</row>')
    # 数据行：斑马纹 + 估算行高（按最高单元格的换行数）
    for di, r in enumerate(rows):
        rownum += 1
        zebra = di % 2 == 0  # 第一条数据用浅蓝
        max_lines = 1
        cells = []
        for c in range(ncols):
            val = r[c] if c < len(r) else ""
            if c in right_cols:
                style = 8 if zebra else 9  # 纯数字列右对齐
            elif c in left_cols:
                style = 6 if zebra else 7  # 宽文本列左对齐
            else:
                style = 4 if zebra else 5  # 其余居中
            cx = _data_cell(f"{_col_letter(c)}{rownum}", style, val, numeric_col=(c in numeric_cols))
            # 只有「留成文本、却长得像数字」的格才需要压绿三角——以**真实发射的 XML** 为准收集，绝不另起一套推断
            if 't="inlineStr"' in cx and _NUM_RE.match(str(val).strip()):
                text_num_refs.append((c, rownum))
            cells.append(cx)
            usable = max(col_w[c] - 2, 6)
            cell_lines = sum(max(1, math.ceil(_disp_w(seg) / usable)) for seg in str(val).split("\n"))
            max_lines = max(max_lines, cell_lines)
        ht = min(max(max_lines * 16 + 8, 24), 240)
        # T128：本行有图 → 图等比缩进「列宽 × 200px」的框里（只缩不放、绝不裁切），行高随之放开（1px≈0.75pt）。
        for _ci in range(ncols):
            _pa = pic_cells.get((di, _ci))
            if _pa is None:
                continue
            _asset, _alt = _pa
            _cw_px = int(max(col_w[_ci], 8) * 7 + 5)  # Excel 列宽单位 → 像素的常用换算
            _pw, _ph = docimages.fit_scale(_asset.px_w, _asset.px_h, _cw_px, 200)
            pics_out.append({"row": rownum - 1, "col": _ci, "asset": _asset, "alt": _alt, "px_w": _pw, "px_h": _ph})
            ht = max(ht, round(_ph * 0.75 + 6, 1))
            docimages.note_embedded()
        body_rows.append(f'<row r="{rownum}" ht="{ht}" customHeight="1">{"".join(cells)}</row>')

    cols_xml = "<cols>" + "".join(
        f'<col min="{c + 1}" max="{c + 1}" width="{round(col_w[c], 1)}" customWidth="1"/>' for c in range(ncols)
    ) + "</cols>"
    # 冻结：标题/副标题/表头之上都冻住，数据滚动时表头常驻。
    freeze_rows = header_row_num or rownum  # 有表头冻到表头，否则不冻数据
    pane = ""
    if header_row_num:
        pane = (
            f'<pane ySplit="{freeze_rows}" topLeftCell="A{freeze_rows + 1}" activePane="bottomLeft" state="frozen"/>'
            '<selection pane="bottomLeft"/>'
        )
    merge_xml = f'<mergeCells count="{len(merges)}">{"".join(merges)}</mergeCells>' if merges else ""
    # 模块 E·页脚品牌线/来源水印（原生 headerFooter）。OOXML 次序：mergeCells → headerFooter → ignoredErrors，错序 Excel 判损坏。
    headerfooter_xml = _xlsx_header_footer()
    # 自动筛选：表头行挂上筛选/排序下拉，长线索表可按列筛（如只看有手机号的一类）或排序（如按城市）。
    # OOXML 子元素次序硬性要求 sheetData → autoFilter → mergeCells，错序 Excel 会判文件损坏；
    # 仅"有表头且至少一行数据"时才挂（纯标题表不挂无意义的空筛选）。
    autofilter_xml = ""
    if header_row_num and rownum > header_row_num:
        autofilter_xml = f'<autoFilter ref="A{header_row_num}:{last_col}{rownum}"/>'
    # 去掉"数字存成文本"的绿三角警告：手机号/前导零/歪千分位这些**有意留成文本**的格并非误录入，
    # 用 ignoredErrors 消掉提示，免得线索表里成百上千个手机号格全挂绿三角、显得满屏是错。
    # 现只列**真的留成文本、且长得像数字**的格（真数值格不再被整片覆盖），坐标按列合并成连续区间；
    # 碎片过多（极端交错表）退回整片覆盖——宁可多盖也绝不让绿三角回潮。
    # 该元素在 OOXML 里排在 mergeCells 之后（置末尾）。
    ignored_xml = ""
    if text_num_refs and rownum > 0:
        by_col: dict[int, list[int]] = {}
        for c, r in text_num_refs:
            by_col.setdefault(c, []).append(r)
        toks: list[str] = []
        for c in sorted(by_col):
            rs = sorted(set(by_col[c]))
            letter = _col_letter(c)
            i = 0
            while i < len(rs):  # 同列连续行号并成一个区间，sqref 短而准
                j = i
                while j + 1 < len(rs) and rs[j + 1] == rs[j] + 1:
                    j += 1
                toks.append(f"{letter}{rs[i]}" if i == j else f"{letter}{rs[i]}:{letter}{rs[j]}")
                i = j + 1
        sq = f"A1:{last_col}{rownum}" if len(toks) > 200 else " ".join(toks)
        ignored_xml = (
            "<ignoredErrors>"
            f'<ignoredError sqref="{sq}" numberStoredAsText="1"/>'
            "</ignoredErrors>"
        )
    # T128·嵌图：把锚点清单挂回 section（**不改 _build_sheet 签名**——docgen 底部原样再导出、测试直引它）；
    # OOXML 里 <drawing> 排在 ignoredErrors **之后**（次序错 Excel 判文件损坏），worksheet 根还要多一个 xmlns:r。
    # 没图时下面两个都是空串 → worksheet xml 逐字节零回归。
    section["_pics"] = pics_out
    drawing_xml = '<drawing r:id="rId1"/>' if pics_out else ""
    ns_r = ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' if pics_out else ""
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"{ns_r}>'
        f'<sheetViews><sheetView workbookViewId="0">{pane}</sheetView></sheetViews>'
        '<sheetFormatPr defaultRowHeight="16"/>'
        f"{cols_xml}<sheetData>{''.join(body_rows)}</sheetData>{autofilter_xml}{merge_xml}{headerfooter_xml}{ignored_xml}{drawing_xml}</worksheet>"
    )


_XDR_NS = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_EMU_PER_PX = 9525  # 96 DPI


def _build_xlsx_drawings(sections: list) -> tuple:
    """T128·把各 sheet 的图片锚点清单（_build_sheet 挂在 section["_pics"] 上）拼成 OOXML 绘图部件。

    返回 (draw_parts, media_files, exts)：
      draw_parts —— [(sheet 序号1基, drawing xml, drawing rels xml)]，只有真有图的 sheet 才有一条；
      media_files —— [("xl/media/imageN.ext", bytes)]，**整本工作簿同一张图只落一份**（按字节摘要去重）；
      exts —— 用到的图片扩展名集合（供 [Content_Types] 补 Default）。
    用 oneCellAnchor（锚定到某一格、尺寸固定）——图跟着那一格走，插行删列都不跑位，也绝不被拉伸变形。"""
    draw_parts: list = []
    media_files: list = []
    media_seen: dict = {}
    exts: set = set()
    for si, sec in enumerate(sections, start=1):
        pics = (sec or {}).get("_pics") or []
        if not pics:
            continue
        anchors: list = []
        rel_items: list = []
        for k, p in enumerate(pics, start=1):
            a = p["asset"]
            dig = a.digest
            nm = media_seen.get(dig)
            if nm is None:
                nm = "image%d.%s" % (len(media_seen) + 1, a.ext)
                media_seen[dig] = nm
                media_files.append(("xl/media/" + nm, a.data))
            exts.add(a.ext)
            rid = "rId%d" % k
            rel_items.append(
                f'<Relationship Id="{rid}" Type="{_R_NS}/image" Target="../media/{nm}"/>'
            )
            cx = int(p["px_w"]) * _EMU_PER_PX
            cy = int(p["px_h"]) * _EMU_PER_PX
            descr = _esc(p.get("alt") or "")
            anchors.append(
                "<xdr:oneCellAnchor>"
                f'<xdr:from><xdr:col>{int(p["col"])}</xdr:col><xdr:colOff>19050</xdr:colOff>'
                f'<xdr:row>{int(p["row"])}</xdr:row><xdr:rowOff>19050</xdr:rowOff></xdr:from>'
                f'<xdr:ext cx="{cx}" cy="{cy}"/>'
                "<xdr:pic><xdr:nvPicPr>"
                f'<xdr:cNvPr id="{k}" name="图片{k}" descr="{descr}"/><xdr:cNvPicPr/></xdr:nvPicPr>'
                f'<xdr:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>'
                f'<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
                '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>'
                "<xdr:clientData/></xdr:oneCellAnchor>"
            )
        dxml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            f'<xdr:wsDr xmlns:xdr="{_XDR_NS}" xmlns:a="{_A_NS}" xmlns:r="{_R_NS}">'
            + "".join(anchors)
            + "</xdr:wsDr>"
        )
        drels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + "".join(rel_items)
            + "</Relationships>"
        )
        draw_parts.append((si, dxml, drels))
    return draw_parts, media_files, exts


def _xlsx_footer_slots():
    slots = []
    if _G._ACTIVE_FOOTER_LINE:
        slots.append(("C", _G._ACTIVE_FOOTER_LINE, 9, _G._ACTIVE_TITLE_HEX))
    if _G._ACTIVE_WATERMARK:
        text = str(_G._ACTIVE_WATERMARK.get("text") or "").strip()[:60]
        pos = str(_G._ACTIVE_WATERMARK.get("position") or "br")
        slot = "L" if pos in ("tl", "bl") else ("C" if pos == "center" else "R")
        used = {item[0] for item in slots}
        if slot in used:
            slot = "R" if "R" not in used else "L"
        slots.append((slot, text, 8, _footer_watermark_hex(_G._ACTIVE_WATERMARK.get("opacity"))))
    return slots


def _write_xlsx_sheet(ws, section: dict) -> None:
    from openpyxl.drawing.xdr import XDRPositiveSize2D
    from openpyxl.drawing.image import Image
    from openpyxl.drawing.spreadsheet_drawing import AnchorMarker, OneCellAnchor, SpreadsheetDrawing
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    header, rows, ncols, pic_cells, col_w, left_cols, right_cols, numeric_cols = section_layout(section)
    title = _demark_cell(section.get("title") or "").strip()
    subtitle = _demark_cell(section.get("subtitle") or "").strip()
    last_col = _col_letter(ncols - 1)
    if _G._ACTIVE_BRAND_COLORS:
        bar, hdr, zebra_hex = _G._ACTIVE_TITLE_HEX, _G._ACTIVE_H2_HEX, _tint_hex(_G._ACTIVE_H2_HEX, 0.82)
    else:
        bar, hdr, zebra_hex = "1F4E79", "2E75B6", "D6E4F0"
    white_fill = PatternFill("solid", fgColor="FFFFFFFF")
    zebra_fill = PatternFill("solid", fgColor="FF" + zebra_hex)
    border_side = Side(style="thin", color="FFBFBFBF")
    border = Border(left=border_side, right=border_side, top=border_side, bottom=border_side)
    base_font = Font(name=_G._ACTIVE_FONT, size=11, color="FF20242C")
    title_font = Font(name=_G._ACTIVE_FONT, size=16, bold=True, color="FFFFFFFF")
    subtitle_font = Font(name=_G._ACTIVE_FONT, size=9, color="FF808080")
    header_font = Font(name=_G._ACTIVE_FONT, size=11, bold=True, color="FFFFFFFF")
    rownum = 0
    text_num_refs: list[tuple[int, int]] = []
    pics_out: list = []
    section["_xlsx_style_ids"] = {}

    def add_merged(text: str, kind: str, height: float) -> None:
        nonlocal rownum
        rownum += 1
        cell = ws.cell(rownum, 1, text)
        cell.data_type = "s"
        section["_xlsx_style_ids"][cell.coordinate] = 1 if kind == "title" else 2
        cell.fill = PatternFill("solid", fgColor="FF" + bar) if kind == "title" else white_fill
        cell.font = title_font if kind == "title" else subtitle_font
        cell.alignment = Alignment(horizontal="center", vertical="center")
        if kind == "title":
            cell.border = border
        ws.row_dimensions[rownum].height = height
        if ncols > 1:
            ws.merge_cells(start_row=rownum, start_column=1, end_row=rownum, end_column=ncols)

    if title:
        add_merged(title, "title", 40)
    if subtitle:
        add_merged(subtitle, "subtitle", 22)
    header_row_num = 0
    if header:
        rownum += 1
        header_row_num = rownum
        ws.row_dimensions[rownum].height = 28
        for c in range(ncols):
            cell = ws.cell(rownum, c + 1, header[c] if c < len(header) else "")
            cell.data_type = "s"
            section["_xlsx_style_ids"][cell.coordinate] = 3
            cell.fill = PatternFill("solid", fgColor="FF" + hdr)
            cell.font = header_font
            cell.border = border
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

    for di, row in enumerate(rows):
        rownum += 1
        zebra = di % 2 == 0
        max_lines = 1
        for c in range(ncols):
            val = row[c] if c < len(row) else ""
            cell = ws.cell(rownum, c + 1)
            cell.fill = zebra_fill if zebra else white_fill
            cell.font = base_font
            cell.border = border
            align = "right" if c in right_cols else ("left" if c in left_cols else "center")
            cell.alignment = Alignment(horizontal=align, vertical="center", wrap_text=True)
            if c in right_cols:
                cell_style = 8 if zebra else 9
            elif c in left_cols:
                cell_style = 6 if zebra else 7
            else:
                cell_style = 4 if zebra else 5
            formula = _safe_formula(val)
            if formula is not None:
                cell.value = "=" + formula
            elif c in numeric_cols:
                number = _as_number(val)
                if number is not None:
                    raw, kind = number
                    if kind == "pct":
                        cell.value = float(raw)
                        cell.number_format = "0.##%"
                        cell_style = _PCT_STYLE.get(cell_style, cell_style)
                    else:
                        cell.value = raw
                        cell.data_type = "n"
                        if kind.startswith("thou"):
                            decimals = int(kind[4:])
                            cell.number_format = "#,##0" + ("." + "0" * decimals if decimals else "")
                            cell_style = _THOU_STYLE.get((cell_style, decimals), cell_style)
                else:
                    cell.value = str(val)
            else:
                cell.value = str(val)
            section["_xlsx_style_ids"][cell.coordinate] = cell_style
            if cell.data_type == "f" and formula is None:
                cell.data_type = "s"
            if cell.data_type == "s" and _NUM_RE.match(str(val).strip()):
                text_num_refs.append((c, rownum))
            usable = max(col_w[c] - 2, 6)
            cell_lines = sum(max(1, math.ceil(_disp_w(seg) / usable)) for seg in str(val).split("\n"))
            max_lines = max(max_lines, cell_lines)
        height = min(max(max_lines * 16 + 8, 24), 240)
        for ci in range(ncols):
            pair = pic_cells.get((di, ci))
            if pair is None:
                continue
            asset, alt = pair
            width_px = int(max(col_w[ci], 8) * 7 + 5)
            width, height_px = docimages.fit_scale(asset.px_w, asset.px_h, width_px, 200)
            pics_out.append({"row": rownum - 1, "col": ci, "asset": asset, "alt": alt, "px_w": width, "px_h": height_px})
            image = Image(io.BytesIO(asset.data))
            anchor = OneCellAnchor(
                _from=AnchorMarker(col=ci, colOff=19050, row=rownum - 1, rowOff=19050),
                ext=XDRPositiveSize2D(cx=width * 9525, cy=height_px * 9525),
            )
            pic = SpreadsheetDrawing()._picture_frame(len(ws._images) + 1)
            pic.nvPicPr.cNvPr.name = "图片%d" % (len(ws._images) + 1)
            pic.nvPicPr.cNvPr.descr = alt
            anchor.pic = pic
            image.anchor = anchor
            ws.add_image(image)
            height = max(height, round(height_px * 0.75 + 6, 1))
            docimages.note_embedded()
        ws.row_dimensions[rownum].height = height

    for c, width in enumerate(col_w):
        ws.column_dimensions[_col_letter(c)].width = round(width, 1)
    if header_row_num:
        ws.freeze_panes = "A%d" % (header_row_num + 1)
        if rownum > header_row_num:
            ws.auto_filter.ref = "A%d:%s%d" % (header_row_num, last_col, rownum)
    for slot, text, size, color in _xlsx_footer_slots():
        item = getattr(ws.oddFooter, {"L": "left", "C": "center", "R": "right"}[slot])
        item.text = text
        item.size = size
        item.font = _G._ACTIVE_FONT
        item.color = color
    by_col: dict[int, list[int]] = {}
    for c, r in text_num_refs:
        by_col.setdefault(c, []).append(r)
    tokens: list[str] = []
    for c in sorted(by_col):
        rs = sorted(set(by_col[c]))
        letter = _col_letter(c)
        i = 0
        while i < len(rs):
            j = i
            while j + 1 < len(rs) and rs[j + 1] == rs[j] + 1:
                j += 1
            tokens.append(f"{letter}{rs[i]}" if i == j else f"{letter}{rs[i]}:{letter}{rs[j]}")
            i = j + 1
    section["_ignored_sqref"] = f"A1:{last_col}{rownum}" if len(tokens) > 200 else " ".join(tokens)
    section["_pics"] = pics_out


def _literal_xml_unicode(xml: str) -> str:
    def replace(match):
        return chr(int(match.group(1) or match.group(2), 16 if match.group(1) else 10))
    return re.sub(r"&#(?:x([0-9A-Fa-f]+)|([0-9]+));", replace, xml)


def _xlsx_cell_style_patch(xml: str, style_ids: dict) -> str:
    from xml.etree import ElementTree as ET

    ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    ET.register_namespace("", ns)
    ET.register_namespace("r", "http://schemas.openxmlformats.org/officeDocument/2006/relationships")
    root = ET.fromstring(xml)
    for cell in root.iter(f"{{{ns}}}c"):
        style = style_ids.get(cell.get("r"))
        if style is not None:
            cell.set("s", str(style))
        if cell.get("t") == "n":
            del cell.attrib["t"]
    return ET.tostring(root, encoding="unicode")


def _xlsx_ignored_patch(data: bytes, sections: list) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as source, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            body = source.read(info.filename)
            if info.filename.endswith((".xml", ".rels")):
                xml = _literal_xml_unicode(body.decode("utf-8"))
                if info.filename == "xl/styles.xml":
                    xml = _xlsx_styles()
                match = re.fullmatch(r"xl/worksheets/sheet(\d+)\.xml", info.filename)
                if match:
                    if "<drawing" in xml:
                        xml = re.sub(r'<drawing xmlns:r="[^"]+"\s+r:id=', '<drawing r:id=', xml)
                        if 'xmlns:r=' not in xml.split('>', 1)[0]:
                            xml = xml.replace('<worksheet ', '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ', 1)
                    index = int(match.group(1)) - 1
                    xml = _xlsx_cell_style_patch(xml, sections[index].get("_xlsx_style_ids") or {})
                    sqref = sections[index].get("_ignored_sqref") if index < len(sections) else ""
                    if sqref:
                        addition = f'<ignoredErrors><ignoredError sqref="{sqref}" numberStoredAsText="1"/></ignoredErrors>'
                        if "<drawing" in xml:
                            xml = xml.replace("<drawing", addition + "<drawing", 1)
                        else:
                            xml = xml.replace("</worksheet>", addition + "</worksheet>", 1)
                body = xml.encode("utf-8")
            target.writestr(info, body)
    return out.getvalue()


def markdown_to_xlsx(title: str, md: str, brand=None, overrides=None) -> bytes:
    """用 openpyxl 生成带安全公式、数字格式、样式与图片的 Excel 工作簿。"""
    from openpyxl import Workbook

    _apply_doc_brand(brand)
    _apply_doc_overrides(brand, overrides)
    _apply_doc_format_fonts(brand)
    md, pool = docimages.resolve_all(md)
    docimages.set_pool(pool)
    title, md = _title_and_body(title, md)
    sections = _parse_xlsx_sections(title, md)
    wb = Workbook()
    wb.remove(wb.active)
    wb.properties.title = (title or "").strip()[:120]
    wb.properties.creator = "OwlAgent"
    wb.properties.lastModifiedBy = "OwlAgent"
    wb.calculation.fullCalcOnLoad = True
    used: set = set()
    for index, section in enumerate(sections, 1):
        name = _sanitize_sheet_name(section.get("title") or f"表{index}", used)
        _write_xlsx_sheet(wb.create_sheet(name), section)
    buf = io.BytesIO()
    wb.save(buf)
    return _xlsx_ignored_patch(buf.getvalue(), sections)

