"""篇18 ·「本机文件夹 → 知识库」批量整理的**提取地基**（用户 2026-06-16 大需求）。

场景：一个文件夹里上万个各类文件（几百 G ~ 几 TB），要批量整理成上百万字的知识库，可能跑几小时。
本模块只管最底层、最吃重的一环——**流式遍历 + 逐个抽正文 + 按"上下文长度"攒批**：
  · 流式：边走边抽边发，**绝不把几百万字全堆进内存**；
  · 按上下文切批：每批字数不超过 batch_chars（由上层按"当前大模型上下文窗口留足余量"算好），
    **绝不一次塞爆模型**（用户明确要求）——单个超大文件会被切成多批；
  · 跳过：敏感文件（密钥/凭据，绝不外泄给模型）、二进制、音视频（待转写）、噪声目录（.git/node_modules…）。
上层（后端长任务）拿到一批批文字后，**逐批让模型整理、再入知识库（map-reduce）**，并报进度、可中止、可续跑。
复用已验过的提取能力（Word/Excel/PPT/PDF/文本 + GBK 解码）。
"""
from __future__ import annotations

import codecs
import hashlib
import os
import re
from pathlib import Path

from . import fsafety
from .tools import (_extract_office_text, _decode_text, _looks_binary, _html_to_text, decode_html_bytes, _AV_EXTS,
                    _ATTACH_IMG_EXTS, _vision_read_image)

_SKIP_DIRS = {
    ".git", "node_modules", "__pycache__", "dist", "build", ".venv", "venv", ".cache",
    "$Recycle.Bin", "System Volume Information", ".Trash", "AppData",
    # macOS / Linux 磁盘上系统自己放的目录：回收站、索引、日志、压缩包附带的元数据、修盘剩下的碎片
    ".Trashes", ".Spotlight-V100", ".fseventsd", ".DocumentRevisions-V100", ".TemporaryItems", "__MACOSX", "lost+found",
}
_OFFICE = {"docx", "pdf", "pptx", "xlsx"}
_OLD_OFFICE = {"doc", "ppt", "xls"}
# 压缩包/压缩文件：里面多半还藏着成批的文档（绝不悄悄当"二进制"丢掉）——单独亮出来、提醒先解压再整理。
# 净室只用标准库，不在这里自动解压（防压缩炸弹/超深嵌套/吃爆内存）；先把"这里有压缩包、请解压"如实告诉用户。
_ARCHIVE_EXTS = {
    "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "tbz", "tbz2", "xz", "txz",
    "cab", "arj", "lzh", "lha", "z", "lz", "lz4", "zst", "zstd", "cpio",
}
# 单文件不设字数上限：超大文件由 walk_and_extract 按批切片、流式发出，绝不丢字（用户铁律）；防爆内存交给 max_file_mb 按字节大小拦截。
# 入库去重：最多记这么多份"正文指纹"。超大树到顶即止、不再去重（只多收些重复、绝不漏内容），把内存焊死在百兆量级。
_DEDUP_CAP = 500000
# 去重下限：正文不足这么多字的不参与去重——小纸条/短标题雷同很正常，照单全收、绝不误并（只对成篇资料的复制件去重）。
_DEDUP_MIN_CHARS = 200
# 知识库长任务单次识读图片上限（用户 2026-08-18 收口：截图也是知识库的正材料，不再匿名跳过）：
# 聊天截图文件夹绰绰有余；照片海超限**如实报数**（可分批再跑），识图费有边界、绝不悄悄吞。
_IMG_VISION_CAP = 120
# 每张图片的识读正文入库上限（图片要点进库即可、绝不一张图灌满一批）。
_IMG_PIECE_MAX = 3000


def _read_image_for_kb(p: Path, ctr: dict):
    """知识库长任务读一张图片：交识图模型转录（与 read_file/read_folder **同一处** _vision_read_image、
    同图缓存复用绝不重复烧）。返回 (text|None, 跳过原因)——与 _extract_one 同形。
    没识图模型 / 识图失败 / 超单次上限都如实报因，绝不冒充读过。"""
    if ctr.get("read", 0) >= _IMG_VISION_CAP:
        return None, "图片(超出单次识读上限%d张)" % _IMG_VISION_CAP
    try:
        desc, seg = _vision_read_image(p, p.name)
    except Exception:  # noqa: BLE001 识图异常绝不带崩整条长任务
        desc, seg = None, "visionerr:异常"
    if desc is None:
        return None, ("图片(需识图模型)" if seg == "novision" else
                      "图片(过大)" if seg == "toolarge" else "图片识图失败")
    ctr["read"] = ctr.get("read", 0) + 1
    return ("（识图读取%s）%s" % (seg, desc[:_IMG_PIECE_MAX])), ""


def _combine_surrogates(text):
    """把 RTF 里用 UTF-16 代理对写出的增补平面字符（生僻姓氏字 / Emoji，单字会被拆成两段 \\u 负值）合回真字符，
    并丢掉落单的代理码——否则这些「半个字符」写入知识库 / Word / JSON（UTF-8）时会直接报错、连累整份文件抽取失败
    （绝不丢产出）。绝大多数文本不含代理、原样快速返回（零开销）。"""
    if not any("\ud800" <= ch <= "\udfff" for ch in text):
        return text
    res = []
    i, n = 0, len(text)
    while i < n:
        o = ord(text[i])
        if 0xD800 <= o <= 0xDBFF and i + 1 < n and 0xDC00 <= ord(text[i + 1]) <= 0xDFFF:
            res.append(chr(0x10000 + ((o - 0xD800) << 10) + (ord(text[i + 1]) - 0xDC00)))
            i += 2
        elif 0xD800 <= o <= 0xDFFF:
            i += 1  # 落单代理（没配对）→ 丢弃，留着是写文件时必崩的定时炸弹
        else:
            res.append(text[i])
            i += 1
    return "".join(res)


def _rtf_to_text(raw):
    """把 RTF 富文本转成纯文字：扔掉控制字、字体表/颜色表/样式表、图片二进制、可忽略目标组，只留正文，
    别把一堆控制码灌进知识库（别灌垃圾）。绝不丢字：只丢公认的非正文区块，正文一字不动；
    十六进制转义按声明的代码页（中文 GBK 等）解码，U 码转义取原字、跳过它后面那个 ASCII 兜底问号。"""
    BS = chr(92)   # 反斜杠
    SQ = chr(39)   # 单引号
    s = raw.decode("latin-1") if isinstance(raw, (bytes, bytearray)) else raw
    low = s[:6000].lower()
    cp = "cp1252"
    if "ansicpg936" in low or "fcharset134" in low:
        cp = "gbk"
    elif "ansicpg950" in low or "fcharset136" in low:
        cp = "big5"
    elif "ansicpg932" in low or "fcharset128" in low:
        cp = "shift_jis"
    elif "ansicpg949" in low or "fcharset129" in low:
        cp = "euc_kr"
    elif "ansicpg65001" in low:
        cp = "utf-8"
    elif "ansicpg1251" in low:
        cp = "cp1251"
    try:
        dec = codecs.getincrementaldecoder(cp)("replace")
    except Exception:  # noqa: BLE001
        dec = codecs.getincrementaldecoder("cp1252")("replace")
    out = []
    pending = bytearray()

    def flush():
        if pending:
            out.append(dec.decode(bytes(pending)))
            del pending[:]

    skip_dest = {
        "fonttbl", "colortbl", "stylesheet", "listtable", "listoverridetable",
        "revtbl", "rsidtbl", "generator", "themedata", "colorschememapping",
        "datastore", "latentstyles", "filetbl", "pict", "info", "xmlnstbl",
        "mmathpr", "wgrffmtfilter", "pgptbl", "protlevel", "objdata",
    }
    breakw = {"par": 10, "line": 10, "sect": 10, "page": 10, "column": 10,
              "row": 10, "tab": 9, "cell": 9, "nestcell": 9, "nestrow": 10}
    textw = {"emdash": chr(8212), "endash": chr(8211), "bullet": chr(8226),
             "lquote": chr(8216), "rquote": chr(8217), "ldblquote": chr(8220),
             "rdblquote": chr(8221), "tilde": " ", "enspace": " ", "emspace": " "}
    stack = [False]      # 每层组是否"忽略"（非正文区块）；子组继承父组
    expect_dest = False  # 是否处于"组刚开头、下一个记号可能是目标声明"
    skip_count = 0       # U 码转义后要跳过的兜底字符数
    uc = 1
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if c == "{":
            flush()
            stack.append(stack[-1])
            expect_dest = True
            i += 1
            continue
        if c == "}":
            flush()
            if len(stack) > 1:
                stack.pop()
            expect_dest = False
            i += 1
            continue
        if c == BS:
            nx = s[i + 1] if i + 1 < n else ""
            if nx == SQ:                          # 十六进制字节转义
                hx = s[i + 2:i + 4]
                i += 4
                if skip_count > 0:
                    skip_count -= 1
                    continue
                if not stack[-1]:
                    try:
                        pending.append(int(hx, 16))
                    except ValueError:
                        pass
                expect_dest = False
                continue
            if nx.isalpha():                      # 控制字
                j = i + 1
                while j < n and s[j].isalpha():
                    j += 1
                word = s[i + 1:j]
                k = j
                num = None
                if k < n and (s[k] == "-" or s[k].isdigit()):
                    m = k + 1 if s[k] == "-" else k
                    while m < n and s[m].isdigit():
                        m += 1
                    try:
                        num = int(s[k:m])
                    except ValueError:
                        num = None
                    k = m
                if k < n and s[k] == " ":         # 控制字后单个空格是分隔符、被吞掉
                    k += 1
                i = k
                if expect_dest and word in skip_dest:
                    stack[-1] = True
                expect_dest = False
                if word == "u":                   # Unicode 原字
                    flush()
                    if not stack[-1] and num is not None:
                        cpn = num + 65536 if num < 0 else num
                        if 0 <= cpn <= 0x10FFFF:
                            try:
                                out.append(chr(cpn))
                            except (ValueError, OverflowError):
                                pass
                    skip_count = uc
                    continue
                if word == "uc":
                    uc = num if (num is not None and num >= 0) else 1
                    continue
                if skip_count > 0:
                    skip_count -= 1
                    continue
                if stack[-1]:
                    continue
                if word in breakw:
                    flush()
                    out.append(chr(breakw[word]))
                elif word in textw:
                    flush()
                    out.append(textw[word])
                continue
            else:                                 # 控制符
                i += 2
                if nx == "*":
                    stack[-1] = True              # 可忽略目标组（星号那种）整组丢弃
                    expect_dest = False
                    continue
                expect_dest = False
                if skip_count > 0:
                    skip_count -= 1
                    continue
                if stack[-1]:
                    continue
                if nx == BS or nx == "{" or nx == "}":
                    pending.append(ord(nx))
                elif nx == "~":
                    pending.append(0x20)
                elif nx == chr(10) or nx == chr(13):
                    out.append(chr(10))
                continue
        # 普通字符
        i += 1
        if c == chr(13) or c == chr(10):
            continue
        expect_dest = False
        if skip_count > 0:
            skip_count -= 1
            continue
        if stack[-1]:
            continue
        pending.append(ord(c) & 0xFF)
    flush()
    try:
        tail = dec.decode(b"", True)
    except Exception:  # noqa: BLE001
        tail = ""
    if tail:
        out.append(tail)
    return _combine_surrogates("".join(out))


def _eml_to_text(data):
    """邮件/MHTML 存档转纯文字：解出收发件人/主题/日期 + 正文，别把 MIME 头、分隔线、base64 当正文灌进去。
    被编码的主题等头自动解码；正文优先取纯文本、没有就取 HTML 再去标签（复用 _html_to_text）；
    附件只如实点名、不展开（像压缩包一样提醒、绝不丢产出）。解析无果时由调用方回退原文，绝不丢字。"""
    import email
    from email import policy
    nl = chr(10)
    msg = email.message_from_bytes(data, policy=policy.default)

    def _part_text(part):
        # 优先拿**原始字节**（get_payload(decode=True) 会先解掉 base64/quoted-printable），再按真实编码解码：
        # 老式中文邮件客户端（Foxmail / Outlook Express / 很多业务系统自动发的邮件）常**不声明 charset**、正文却是
        # 8-bit GBK——交给 email 库默认按 ascii/utf-8 解会整段糊成乱码（中文正文全丢）。这里声明了编码就按声明解、
        # 没声明或声明的编码解不动就走 _decode_text 智能兜底（UTF-8/GBK/无 BOM 的 UTF-16 都认，与读盘同口径·绝不丢字）。
        charset = (part.get_content_charset() or "").strip().lower()
        raw = None
        try:
            raw = part.get_payload(decode=True)
        except Exception:  # noqa: BLE001
            raw = None
        if isinstance(raw, (bytes, bytearray)):
            raw = bytes(raw)
            if charset and charset not in ("us-ascii", "ascii"):
                enc = "gb18030" if charset in ("gb2312", "gbk", "gb_2312", "gb-2312", "x-gbk", "ms936", "windows-936") else charset
                try:
                    content = raw.decode(enc)
                except (LookupError, UnicodeDecodeError):
                    content = _decode_text(raw)  # 声明的编码不灵（错标 / 生僻编码）→ 智能兜底，绝不糊成乱码
            else:
                content = _decode_text(raw)  # 没声明编码、或声明 ascii 但其实夹着中文 → 智能兜底（GBK/UTF-16/UTF-8）
        else:
            try:
                content = part.get_content()  # 拿不到原始字节（异常 part）：退回库的解码
            except Exception:  # noqa: BLE001
                return ""
            if isinstance(content, (bytes, bytearray)):
                content = _decode_text(bytes(content))
            elif not isinstance(content, str):
                content = str(content)
        if part.get_content_type() == "text/html":
            try:
                return _html_to_text(content)
            except Exception:  # noqa: BLE001
                return content
        return content

    head = []
    for key in ("From", "To", "Cc", "Date", "Subject"):
        try:
            val = msg[key]
        except Exception:  # noqa: BLE001
            val = None
        if val:
            head.append(key + ": " + str(val))

    part = None
    try:
        part = msg.get_body(preferencelist=("plain", "html"))
    except Exception:  # noqa: BLE001
        part = None
    if part is not None:
        body = _part_text(part)
    else:
        chunks = []
        try:
            walker = list(msg.walk())
        except Exception:  # noqa: BLE001
            walker = []
        for pt in walker:
            try:
                if pt.get_content_maintype() == "text" and not pt.get_filename():
                    chunks.append(_part_text(pt))
            except Exception:  # noqa: BLE001
                pass
        body = nl.join(c for c in chunks if c)

    atts = []
    try:
        for a in msg.iter_attachments():
            atts.append(a.get_filename() or "(无名附件)")
    except Exception:  # noqa: BLE001
        pass

    out = []
    if head:
        out.append(nl.join(head))
    if body and body.strip():
        out.append(body.strip())
    if atts:
        shown = "、".join(atts[:20])
        more = "…" if len(atts) > 20 else ""
        out.append("〔附件 " + str(len(atts)) + " 个（未展开，需另存后再整理）：" + shown + more + "〕")
    return (nl + nl).join(out)


def _ipynb_output_text(o):
    """从 notebook 单元输出里只取「文字」（打印结果/文本结果），丢掉图片等 base64 大块（别灌垃圾）。"""
    if not isinstance(o, dict):
        return ""
    nl = chr(10)
    t = o.get("text")                       # stream 输出（print 出来的）
    if t is not None:
        s = "".join(t) if isinstance(t, list) else str(t)
        return s.strip(nl)
    d = o.get("data")                       # execute_result / display_data
    if isinstance(d, dict):
        tp = d.get("text/plain")
        if tp is not None:
            s = "".join(tp) if isinstance(tp, list) else str(tp)
            return s.strip(nl)
    return ""                               # 只剩图片/HTML/JS 等 → 不要（尤其 image/png 的 base64 大块）


def _ipynb_to_text(data):
    """Jupyter 笔记本(.ipynb)转纯文字：只留 Markdown 叙述+代码+文字输出，丢掉 JSON 外壳/单元元数据/图片 base64。绝不丢正文。"""
    import json
    nl = chr(10)
    raw = data.decode("utf-8", "replace") if isinstance(data, (bytes, bytearray)) else data
    obj = json.loads(raw)
    cells = obj.get("cells")
    if not isinstance(cells, list):         # 老 nbformat v3：cells 在 worksheets[] 里
        cells = []
        for w in (obj.get("worksheets") or []):
            if isinstance(w, dict) and isinstance(w.get("cells"), list):
                cells.extend(w["cells"])
    out = []
    for cell in cells:
        if not isinstance(cell, dict):
            continue
        ctype = cell.get("cell_type")
        src = cell.get("source")
        if src is None:
            src = cell.get("input")         # v3 代码单元用 input
        body = "".join(src) if isinstance(src, list) else (src if isinstance(src, str) else "")
        body = body.strip(nl)
        if ctype == "markdown":
            if body.strip():
                out.append(body)
        elif ctype == "code":
            if body.strip():
                out.append("〔代码〕" + nl + body)
            for o in (cell.get("outputs") or []):
                ot = _ipynb_output_text(o)
                if ot and ot.strip():
                    out.append("〔输出〕" + nl + ot)
        else:                               # raw 等其它单元
            if body.strip():
                out.append(body)
    return (nl + nl).join(out)


def _epub_to_text(data):
    """电子书(.epub)转纯文字：epub 本质就是打包的网页(zip 里一堆 XHTML)，逐章去标签只留正文，绝不把整本书当二进制丢掉。"""
    import io as _io
    import zipfile
    nl = chr(10)
    zf = zipfile.ZipFile(_io.BytesIO(data))
    try:
        docs = [n for n in zf.namelist()
                if n.lower().rsplit(".", 1)[-1] in ("xhtml", "html", "htm")]
        out = []
        for n in sorted(docs):              # 按文件名顺序逐章读（绝大多数 epub 的章节文件名本身就有序）
            try:
                raw = zf.read(n)
            except Exception:  # noqa: BLE001
                continue
            s = raw.decode("utf-8", "replace")
            try:
                txt = _html_to_text(s)      # 复用已验的去标签器：脚本/样式/导航都丢，只留正文
            except Exception:  # noqa: BLE001
                txt = None
            if txt and txt.strip():
                out.append(txt.strip())
        return (nl + nl).join(out)
    finally:
        zf.close()


def _opendoc_to_text(data):
    """OpenDocument(.odt/.ods/.odp，LibreOffice/OpenOffice 存的文档)转纯文字：解包 content.xml，按段落/标题取文字（列表项、表格单元格的文字也都装在段落里，一并收齐），绝不把整份文档当二进制丢掉。"""
    import io as _io
    import zipfile
    import xml.etree.ElementTree as ET
    nl = chr(10)
    zf = zipfile.ZipFile(_io.BytesIO(data))
    try:
        raw = zf.read("content.xml")
    finally:
        zf.close()
    root = ET.fromstring(raw)
    out = []

    def _local(t):
        return t.rsplit("}", 1)[-1] if (isinstance(t, str) and "}" in t) else t

    def _cell_text(cell):
        # 一个单元格里的全部段落/标题文字拼成一段（折叠多余空白；单元格内多段也接成一行，
        # 免把表格的一行劈成几行——与 docx/pptx/xlsx 读取口径一致）。
        segs = []
        for el in cell.iter():
            if _local(el.tag) in ("p", "h"):
                seg = " ".join("".join(el.itertext()).split())
                if seg:
                    segs.append(seg)
        return " ".join(segs)

    def _walk(node):
        # 按结构走：表格行整行收齐、单元格用 | 连（ODS 电子表格 / ODT 里的表格才不会被拍成"每格一行"
        # 的散字、彻底丢掉行列关系）；表格外的普通段落/标题仍各成一行。
        for el in list(node):
            ln = _local(el.tag)
            if ln == "table-row":
                cells = []
                for c in list(el):
                    cln = _local(c.tag)
                    if cln == "table-cell":
                        cells.append(_cell_text(c))
                    elif cln == "covered-table-cell":
                        continue  # 被合并跨过的占位格：跳过，免拖出空列噪声
                while cells and not cells[-1].strip():  # 去掉行尾被格式撑出的空列
                    cells.pop()
                if any(cells):
                    out.append(" | ".join(cells))
                # 行内单元格的段落已在上面收齐，绝不再向下递归重复吐
            elif ln in ("p", "h"):
                seg = " ".join("".join(el.itertext()).split())
                if seg:
                    out.append(seg)
                # 段落不再套表格/段落，无需递归
            else:
                _walk(el)

    _walk(root)
    return nl.join(out)


def _sub_strip_pairs(s, op, cl):
    """删掉 op…cl 成对包起来的内容（如 <i> 标签、花括号样式码），其余字符原样保留，绝不丢正文。"""
    out = []
    depth = 0
    for ch in s:
        if ch == op:
            depth += 1
        elif ch == cl:
            if depth > 0:
                depth -= 1
        elif depth == 0:
            out.append(ch)
    return "".join(out)


def _srt_vtt_lines(text, ext):
    """SubRip(.srt)/WebVTT(.vtt)：按空行分块，丢掉页眉/注释/样式段、序号与时间轴行，只留对白行。"""
    nl = chr(10)
    t = text.replace(chr(13) + nl, nl).replace(chr(13), nl)
    out = []
    for b in t.split(nl + nl):
        lines = b.split(nl)
        if not any(ln.strip() for ln in lines):
            continue
        first = lines[0].strip()
        if ext == "vtt" and (first.startswith("WEBVTT") or first == "NOTE"
                             or first.startswith("NOTE ") or first.startswith("STYLE")
                             or first.startswith("REGION")):
            continue                          # 页眉/注释/样式/区域块整段丢掉
        ts_idx = None
        for i, ln in enumerate(lines):
            if "-->" in ln:                   # 时间轴行（srt/vtt 通用标志）
                ts_idx = i
                break
        if ts_idx is None:                    # 这一块没时间轴 → 不是对白块，跳过
            continue
        for ln in lines[ts_idx + 1:]:         # 时间轴行之前是序号/cue 名（丢），之后才是台词（留）
            s = ln.strip()
            if s:
                out.append(s)
    return out


def _ass_lines(text):
    """SubStation Alpha(.ass/.ssa)：只取 Dialogue 对白行的台词字段，丢 [节]、Style:/Format:/Comment: 等。"""
    nl = chr(10)
    bs = chr(92)
    out = []
    for raw in text.replace(chr(13), nl).split(nl):
        s = raw.strip()
        if not s.startswith("Dialogue:"):
            continue
        parts = s.split(",", 9)               # 前 9 个逗号是固定字段，第 10 段才是台词
        if len(parts) < 10:
            continue
        txt = parts[9].replace(bs + "N", nl).replace(bs + "n", " ").replace(bs + "h", " ")
        for piece in txt.split(nl):
            piece = piece.strip()
            if piece:
                out.append(piece)
    return out


def _subtitle_to_text(text, ext):
    """字幕(.srt/.vtt/.ass/.ssa)转纯文字：只留对白，丢序号/时间轴/注释样式段/内联标签/样式码；相邻重复对白去重。绝不丢正文。"""
    import html as _html
    nl = chr(10)
    raw_lines = _ass_lines(text) if ext in ("ass", "ssa") else _srt_vtt_lines(text, ext)
    out = []
    prev = None
    for ln in raw_lines:
        s = _sub_strip_pairs(ln, chr(123), chr(125))   # 去 {…} 样式覆盖码（ASS）
        s = _sub_strip_pairs(s, "<", ">")              # 去 <i>/<v 说话人>/<00:00:01.000> 等内联标签
        s = _html.unescape(s)                          # &amp; &nbsp; 等实体还原
        s = " ".join(s.split())                        # 折叠多余空白
        if not s or s == prev:                         # 丢空行、去相邻重复（自动字幕常把同一句重复贴在相邻时间块）
            continue
        out.append(s)
        prev = s
    return nl.join(out)


def _strip_data_uris(t):
    """把正文里内嵌的 base64 数据链接(data:…;base64,后跟一大段编码，多为图片)折叠成短占位，别让一坨编码淹了正文；短示例(不足 200 字符)原样保留，绝不丢正文。"""
    marker = ";base64,"
    if marker not in t:
        return t
    alphabet = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=")
    out = []
    i = 0
    n = len(t)
    mlen = len(marker)
    while i < n:
        j = t.find(marker, i)
        if j < 0:
            out.append(t[i:])
            break
        ds = t.rfind("data:", (j - 100) if j > 100 else 0, j)
        k = j + mlen
        while k < n and t[k] in alphabet:    # 只吃紧跟其后的 base64 串，遇引号/括号/空格即停，绝不越界吞正文
            k += 1
        run = k - (j + mlen)
        if ds >= 0 and run >= 200:           # 确是一大段内嵌数据 → 连 data: 前缀一起折叠成占位
            out.append(t[i:ds])
            out.append("〔图片〕")
            i = k
        else:                                # 没 data: 前缀，或只是个短示例 → 原样保留
            out.append(t[i:k])
            i = k
    return "".join(out)


def _extract_one(p: Path, max_file_mb: int):
    """抽一个文件的正文。返回 (text 或 None, 跳过原因)。复用 tools 里已验的提取/解码。"""
    ext = p.suffix.lower().lstrip(".")
    try:
        size = p.stat().st_size
    except OSError:
        return None, "无法访问"
    if ext in _AV_EXTS:
        return None, "音视频(待转写)"
    if ext in _ARCHIVE_EXTS:
        return None, "压缩包(请先解压)"  # 里面多半还有整批文档：单独亮出、提醒解压，绝不当匿名"二进制"丢掉
    if size > max_file_mb * 1024 * 1024:
        return None, "超大文件"
    if ext in _OFFICE or ext in _OLD_OFFICE:
        text = _extract_office_text(p, ext)
        # 解析失败：None（老二进制格式）/ 空 / 解析占位句。占位句形如「（这个 X 文件没能解析出文字：…）」，
        # 必须精确识别——不能只看是否以「（」打头，否则正文真以「（一）」「（注）」「（前言）」开头的中文公文/合同
        # 会被整篇误丢（绝不丢字）。故只在「（这个 …没能解析出文字」这一确定占位句时才判失败。
        failed_placeholder = text.startswith("（这个 ") and "没能解析出文字" in text if isinstance(text, str) else False
        if not isinstance(text, str) or not text.strip() or failed_placeholder:
            return None, "解析失败/老格式/空"
        return text, ""
    try:
        data = p.read_bytes()
    except Exception:  # noqa: BLE001
        return None, "读取失败"
    if ext == "rtf":
        head = data[:64].lstrip()
        if head.startswith(bytes([123, 92, 114, 116, 102])):  # 开头是 {\rtf 签名 → 富文本，转成纯文字
            try:
                t = _rtf_to_text(data)
            except Exception:  # noqa: BLE001
                t = None
            if t is None:        # 转换器万一出错 → 退回原始解码（绝不比现状差、绝不丢字）
                t = _decode_text(data)
            return (t, "") if t.strip() else (None, "空文件")
        # 扩展名是 rtf 但开头不是签名（其实是普通文本）→ 照常按文本解码，绝不丢字
    if ext in {"eml", "mht", "mhtml"}:  # 邮件/MHTML 存档：解出主题/收发件人/日期+正文，别灌 MIME 头和 base64
        try:
            t = _eml_to_text(data)
        except Exception:  # noqa: BLE001
            t = None
        if t is not None and t.strip():
            return t, ""
        # 解析无果/出错 → 退回普通文本解码兜底，绝不丢字
    if ext == "ipynb":  # Jupyter 笔记本：只留叙述+代码+文字输出，丢掉 JSON 外壳和图片 base64，别灌垃圾
        try:
            t = _ipynb_to_text(data)
        except Exception:  # noqa: BLE001
            t = None
        if t is not None and t.strip():
            return t, ""
        # 不是合法笔记本/解析无果 → 退回普通文本解码兜底，绝不丢字
    if ext == "epub":  # 电子书=打包的网页：解包逐章去标签留正文，绝不把整本书当匿名"二进制"丢掉
        try:
            t = _epub_to_text(data)
        except Exception:  # noqa: BLE001
            t = None
        if t is not None and t.strip():
            return t, ""
        # 解包失败/空（坏文件，或扩展名是 epub 其实是纯文本）→ 落到下面，纯文本会被原样读出，绝不丢字
    if ext in ("odt", "odp", "ods"):  # OpenDocument(LibreOffice/OpenOffice)=打包的 XML：解包 content.xml 取正文，绝不当二进制丢掉
        try:
            t = _opendoc_to_text(data)
        except Exception:  # noqa: BLE001
            t = None
        if t is not None and t.strip():
            return t, ""
        # 解包失败/空（坏文件，或扩展名是 odt 其实是纯文本）→ 落到下面，纯文本会被原样读出，绝不丢字
    if _looks_binary(data):
        return None, "二进制"
    if ext in {"html", "htm", "xhtml", "shtml"}:  # 网页存档 → 按网页自报编码解(big5/shift_jis/euc-kr 都认)，再去标签
        t = decode_html_bytes(data) or _decode_text(data)
    else:
        t = _decode_text(data)
    if ext in {"html", "htm", "xhtml", "shtml"}:  # 去标签/脚本/样式，只留正文，别灌一堆标签 CSS JS
        try:
            t2 = _html_to_text(t)
        except Exception:  # noqa: BLE001
            t2 = None       # 解析器万一出错 → 保留原始(带标签)文本兜底，绝不丢字
        if t2 is not None:
            t = t2
    if ext in ("srt", "vtt", "ass", "ssa"):  # 字幕：只留对白，丢时间轴/序号/样式码，相邻重复去重，别灌一屏时间戳
        try:
            t2 = _subtitle_to_text(t, ext)
        except Exception:  # noqa: BLE001
            t2 = None
        if t2 and t2.strip():
            t = t2
        # 清洗无果/出错（其实是普通文本）→ 保留原始文本兜底，绝不丢字
    t = _strip_data_uris(t)  # 兜底：内嵌 base64 图片(data:…;base64,…)折叠成占位，markdown/txt/网页都防到，别灌一坨编码
    return (t, "") if t.strip() else (None, "空文件")


def count_files(root: Path):
    """按 walk_and_extract 同一条安全遍历序点数；不读文件内容，超大树仍按原上限标记。"""
    n = 0
    for entry in fsafety.walk_for_read(root, skip_dirs=_SKIP_DIRS):
        n += len(entry.files)
        if n > 2_000_000:
            return n, True
    return n, False


def _split_keep_all(text, limit):
    """把超长正文切成每块**严格 ≤ limit** 的多块，且**一字不差、不重不漏、原序**（各块拼回去==原文）。
    优先在句末标点/换行处断开（贪心攒句，不把句子拦腰截断、不灌半句给模型）；个别整段无标点的超长串
    再按 limit 硬切——绝不超限、绝不卡死、绝不丢字。与 digest._chunk 同口径，但额外焊死「严格不超 limit」。"""
    limit = max(1, int(limit))
    if len(text) <= limit:
        return [text] if text else []
    pieces = re.split(r"(?<=[。！？!?\n])", text)  # 句末标点/换行之后断句；分隔符留在前一句尾，拼回去一字不差
    out, cur = [], ""
    for p in pieces:
        while len(p) > limit:                   # 单句就超 limit（整段无标点）→ 先发出在攒的，再把这句按 limit 硬切
            if cur:
                out.append(cur)
                cur = ""
            out.append(p[:limit])
            p = p[limit:]
        if cur and len(cur) + len(p) > limit:   # 再攒会超 limit → 先把当前批发出，这一句另起一批
            out.append(cur)
            cur = p
        else:
            cur += p
    if cur:
        out.append(cur)
    return out


def walk_and_extract(root, batch_chars=120000, max_file_mb=300, on_event=None, skip_files=0, include_system=False):
    """流式遍历 root、逐个抽正文、**按 batch_chars 攒批**（每批 ≤ batch_chars，单文件超批会切多批）。
    通过 on_event(dict) 发事件：start / progress / batch / done / error。不在内存堆全部文字。
    skip_files：续跑用——按**确定的遍历序**跳过开头已处理的前 N 个文件（只数不抽、几乎不读内容），从断点接着抽。
    每个 batch 事件带 files_done＝该批最后一个文件在遍历序里的位置——供上层做"只跳已入库文件"的**安全续跑断点**
    （大文件被切多批时，除最后一块外都报 done-1，确保整文件没入完不会被整段跳过）。"""
    root = Path(root)
    on = on_event or (lambda e: None)
    if not root.exists() or not root.is_dir():
        on({"type": "error", "message": f"目录不存在或不是文件夹：{root}"})
        return
    try:
        root = fsafety.resolve_for_read(str(root))
    except fsafety.SafetyError as exc:
        on({"type": "error", "message": str(exc)})
        return
    batch_chars = max(2000, int(batch_chars))
    skip_files = max(0, int(skip_files or 0))
    total, capped = count_files(root)
    on({"type": "start", "root": str(root), "total": total, "capped": capped,
        "batch_chars": batch_chars, "skip_files": skip_files})

    buf, buf_files, buf_len = [], [], 0
    done = extracted = skipped = seq = 0
    last_buf_done = 0  # buf 里最后一个文件的遍历序位置（flush 时作 files_done）
    skip_reasons: dict[str, int] = {}
    seen_hashes: set = set()  # 已入库正文的指纹：同一份资料的复制件只整理一遍，不往知识库灌重复（只跳重复、不丢内容）
    img_ctr: dict = {"read": 0}  # 本次长任务已识读的图片数（_IMG_VISION_CAP 封顶·如实报）

    def _flush():
        nonlocal buf, buf_files, buf_len, seq
        if buf:
            seq += 1
            on({"type": "batch", "seq": seq, "files": list(buf_files), "text": "\n\n".join(buf),
                "chars": buf_len, "files_done": last_buf_done})
            buf, buf_files, buf_len = [], [], 0

    def _note_dir_skip(info):
        nonlocal skipped
        reason = info["reason"]
        skipped += 1
        skip_reasons[reason] = skip_reasons.get(reason, 0) + 1

    for entry in fsafety.walk_for_read(root, skip_dirs=_SKIP_DIRS, on_skip=_note_dir_skip):
        sys_dir = not include_system and fsafety.under_system_dir(entry.path, root)
        for item in entry.files:
            p, real = item.path, item.real_path
            done += 1
            if done <= skip_files:
                continue  # 续跑：开头已处理过的文件只数不抽（几乎不读内容），快速跳到断点
            text, reason, counted = None, "", False
            if sys_dir:
                skipped += 1
                skip_reasons[fsafety.SYSTEM_SKIP_REASON] = skip_reasons.get(fsafety.SYSTEM_SKIP_REASON, 0) + 1
                counted = True
            elif item.skip_reason:
                counted = True
                skipped += 1
                skip_reasons[item.skip_reason] = skip_reasons.get(item.skip_reason, 0) + 1
            elif real.suffix.lower().lstrip(".") in _ATTACH_IMG_EXTS:
                text, reason = _read_image_for_kb(real, img_ctr)
            else:
                text, reason = _extract_one(real, max_file_mb)
            if text:
                # 只对"成篇的正文"去重：太短的小纸条/短标题即便雷同也照收，不当复制件（绝不误并、绝不丢内容）。
                is_dup = False
                if len(text) >= _DEDUP_MIN_CHARS:
                    fp = hashlib.blake2b(text.encode("utf-8", "replace"), digest_size=16).digest()
                    if fp in seen_hashes:  # 正文与已入库的某文件一字不差 → 复制件
                        is_dup = True
                    elif len(seen_hashes) < _DEDUP_CAP:
                        seen_hashes.add(fp)
                if is_dup:  # 复制件：不重复入库（那份已在库，只报数、绝不丢内容）
                    skipped += 1
                    skip_reasons["重复内容(已整理过同样的)"] = skip_reasons.get("重复内容(已整理过同样的)", 0) + 1
                else:
                    extracted += 1
                    # 这一行和各文件之间的空行不能随便改：后端按它把一批拆回一个个文件，续跑补完时靠这个核对有没有少内容（kbtask/parts.ts 的 sourcesOf）
                    piece = f"〔文件：{p}〕{chr(10)}{text}"
                    if buf_len and buf_len + len(piece) > batch_chars:
                        _flush()  # 加上会超批 → 先把当前批发出去
                    if len(piece) > batch_chars:  # 这块本身就超批 → 按句末/换行切成多批（每批严格 ≤ batch_chars、一字不差、不拦腰截句）
                        chunks = _split_keep_all(piece, batch_chars)
                        last_i = len(chunks) - 1
                        for ci, chunk in enumerate(chunks):
                            seq += 1
                            on({"type": "batch", "seq": seq, "files": [str(p)], "text": chunk,
                                "chars": len(chunk), "files_done": done if ci == last_i else done - 1})
                    else:
                        buf.append(piece)
                        buf_files.append(str(p))
                        buf_len += len(piece)
                        last_buf_done = done
            elif not counted:
                skipped += 1
                if reason:
                    skip_reasons[reason] = skip_reasons.get(reason, 0) + 1
            if done % 25 == 0:
                on({"type": "progress", "done": done, "total": total, "extracted": extracted, "skipped": skipped})

    _flush()
    on({"type": "done", "files": done, "extracted": extracted, "skipped": skipped,
        "batches": seq, "skip_reasons": skip_reasons})
