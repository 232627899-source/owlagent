# -*- coding: utf-8 -*-
"""读老版二进制 Office 文档（主力是 Word 的 .doc / OLE2 复合文档）抽出正文文字。

用户 2026-06-25 真机：上传「公司简介.doc」让 AI 读，AI 却说"没找到这个文件"——根因＝
老版 .doc 是 **OLE2 复合二进制格式**（不是 .docx 那种 zip+xml），引擎原先压根不读它：附件
抽不出文字 → 模型拿不到内容 → 改去当成磁盘文件 read_file → 找不到 → 死路。用户看到的就是
"明明上传了文件，说找不到"。

这里用**纯标准库**(struct/codecs)实现两件事：
  ① 一个最小的 OLE2/CFBF 复合文档读取器（把其中的命名流读成字节，如 WordDocument / 1Table）；
  ② Word .doc 正文抽取：FIB → 片段表(piece table) → 按 CP1252 / UTF-16LE 解码各片段并拼接；
     结构化解析失败时退一步做"可读文本打捞"（fcMin..fcMac，主要救 Word6/95），尽量别让一份 .doc
     一个字都读不出来。只抽文字（老 .doc 的内嵌图走 escher/blip 太复杂、本版不取）。

净室红线：**只读不写、不连外网**；任何畸形 / 超大 / 加密 / 非 OLE2 的输入都**安全返回**
（None 或打捞文本），绝不抛、绝不卡死——所有链路跟随都有步数上限、所有偏移都做边界检查。
"""
import codecs
import re
import struct

_OLE_SIG = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
_MAXREG = 0xFFFFFFFA  # 合法常规扇区号上限；>= 此值的都是特殊标记(ENDOFCHAIN/FREE/FAT/DIFAT)


def sniff_utf16_no_bom(data):
    """嗅探"无 BOM 的 UTF-16"文本：不少 .NET（Encoding.Unicode）/Java（UTF_16LE）/CRM 导出、以及 Word 存的网页，
    按 UTF-16LE/BE 存却**不带 BOM**，字节里成对夹着 NUL（ASCII 字符的高字节）。返回应当使用的编码名
    （"utf-16-le"/"utf-16-be"），判不出就返回 None（中文密集且 ASCII 极少的 UTF-16 结构上探不出、退给后续兜底）。
    极度保守、两关都过才认：① NUL 必须高度集中在某一奇偶位（字节序的结构信号）；② 按该字节序试解码后
    乱码率（替换符/控制符/C1/非字符）必须极低。宁可漏判（退回后续 GBK/UTF-8 兜底）也绝不把真二进制误当文本灌乱码——
    经 100 万随机二进制 + 各类真实文件魔数模糊测试零误报。本模块与 tools 共用这一处实现（同一逻辑只留一处）。"""
    n = len(data)
    if n < 64:  # 太短（不足 32 个码元）无法稳妥判断字节序——不冒险
        return None
    sample = data[: 8192 if n > 8192 else (n - (n % 2))]
    if not sample or b"\x00" not in sample:
        return None  # 没有 NUL 就不是含 ASCII 的 UTF-16（ASCII/UTF-8/GBK 都不含裸 NUL）
    even_nul = odd_nul = 0
    for i, b in enumerate(sample):
        if b == 0:
            if i % 2 == 0:
                even_nul += 1  # 偶数下标 → BE 的高字节
            else:
                odd_nul += 1   # 奇数下标 → LE 的高字节
    total_nul = even_nul + odd_nul
    pairs = len(sample) // 2
    if total_nul == 0 or pairs == 0:
        return None
    if odd_nul >= even_nul:
        side, codec = odd_nul, "utf-16-le"
    else:
        side, codec = even_nul, "utf-16-be"
    if side / total_nul < 0.95:        # NUL 必须几乎全压在同一奇偶位
        return None
    if side / pairs < 0.35:            # NUL 太稀疏，不像以 ASCII/拉丁为主的 UTF-16 文本
        return None
    try:
        text = data.decode(codec)
    except Exception:  # noqa: BLE001
        return None
    if not text:
        return None
    bad = 0
    for ch in text:
        o = ord(ch)
        if ch == "�" or o < 9 or (13 < o < 32) or (0x7F <= o <= 0x9F) \
                or (0xFDD0 <= o <= 0xFDEF) or (o & 0xFFFE) == 0xFFFE:
            bad += 1
    if bad / len(text) > 0.005:
        return None
    return codec


def decode_text_bytes(raw):
    """把"其实是纯文本"的字节智能解码成文字（GBK/UTF-8/UTF-16 都认）。解不出返回 None。"""
    if not raw:
        return None
    if raw[:3] == b"\xef\xbb\xbf":
        try:
            return raw[3:].decode("utf-8")
        except Exception:  # noqa: BLE001
            pass
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        try:
            return raw.decode("utf-16")
        except Exception:  # noqa: BLE001
            pass
    enc16 = sniff_utf16_no_bom(raw)  # 无 BOM 的 UTF-16（Word 网页常存成 UTF-16）：先认端序再解
    if enc16:
        try:
            return raw.decode(enc16, "replace")
        except Exception:  # noqa: BLE001
            pass
    for enc in ("utf-8", "gb18030", "utf-16", "latin-1"):  # gb18030 是 gbk/gb2312 的超集（中文友好）
        try:
            return raw.decode(enc)
        except Exception:  # noqa: BLE001
            continue
    return None


def _looks_texty(sample):
    """判断一段字节是否"像可读文本"（用于把伪装成 .doc 的纯文本认出来）：解码后可打印/中文占比高、控制字符极少。"""
    if not sample:
        return False
    t = None
    for enc in ("utf-8", "gb18030"):
        for trim in (0, 1, 2, 3):  # 采样末尾可能切断了多字节字符(GBK 双字节)→ 削掉末 1~3 字节再试，别误判成非文本
            try:
                t = sample[:len(sample) - trim].decode(enc) if trim else sample.decode(enc)
                break
            except Exception:  # noqa: BLE001
                t = None
        if t is not None:
            break
    if t is None:
        return False
    if not t.strip():
        return False
    bad = sum(1 for ch in t if ord(ch) < 0x20 and ch not in "\r\n\t")
    return bad <= max(1, len(t) // 50)  # 控制字符 < 2% 才算文本（二进制会有大量控制字节）


def sniff_format(head):
    """按文件**真实字节**判断格式（扩展名常说谎：RTF/HTML/zip/纯文本被存成 .doc 太常见）。
    返回 'ole2'|'zip'|'pdf'|'rtf'|'html'|'text'|'unknown'。"""
    if not head:
        return "unknown"
    if head[:8] == _OLE_SIG:
        return "ole2"
    if head[:2] == b"PK":
        return "zip"
    if head[:4] == b"%PDF":
        return "pdf"
    # UTF-16（BOM 或无 BOM 的 ASCII 交错 0x00）：Word 常把网页/纯文本存成 UTF-16 .doc。先解出来按内容判 html / text。
    if head[:2] in (b"\xff\xfe", b"\xfe\xff") or sniff_utf16_no_bom(head):
        u16 = decode_text_bytes(head)
        if u16 and u16.strip():
            low = u16.lstrip()[:1024].lower()
            if low[:5] == "<html" or low[:9] == "<!doctype" or "<html" in low or "mime-version" in low:
                return "html"
            return "text"
    h = head.lstrip()[:1024]
    if h[:5] == b"{\\rtf":
        return "rtf"
    low = h.lower()
    if (low[:5] == b"<html" or low[:9] == b"<!doctype" or b"<html" in low
            or low.startswith(b"mime-version") or b"content-type: text/html" in low):
        return "html"
    if _looks_texty(head[:1024]):
        return "text"
    return "unknown"


# RTF 里这些"目的地(destination)"的内容不是正文（字体表/颜色表/样式表/图片/文档信息等）→ 整组丢弃。
_RTF_SKIP_DEST = {
    "fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "operator",
    "themedata", "colorschememapping", "datastore", "latentstyles", "listtable",
    "listoverridetable", "rsidtbl", "generator", "xmlnstbl", "wgrffmtfilter",
    "mmath", "formula", "fldinst", "filetbl", "revtbl", "protusertbl", "userprops",
}


_RTF_CP = {  # \ansicpgN → Python 解码器（CJK 用超集更稳：936→gb18030 涵盖 gbk 全部）
    "936": "gb18030", "950": "big5", "949": "cp949", "1361": "cp949",
    "932": "cp932", "1200": "utf-16-le", "65001": "utf-8",
}


def rtf_to_text(raw):
    """把 RTF（含"被存成 .doc 的 RTF"）抽成纯文本。非 RTF / 抽不出返回 None。

    处理：分组与可忽略目的地({\\*…}、fonttbl/stylesheet/pict 等整组丢)、\\uN Unicode、\\'XX 当前代码页字节、
    \\par/\\line/\\cell/\\tab 等转换行/制表、控制符 \\\\ \\{ \\}。**关键：连续的 \\'XX 字节要攒成一段一起按代码页
    解码**（中文 GBK 是双字节，逐字节解会全成乱码），够稳地把正文捞出来（非全功能 RTF 渲染）。"""
    if not raw or raw[:64].lstrip()[:5] != b"{\\rtf":
        return None
    s = raw.decode("latin-1", "replace")  # RTF 以 ASCII 为骨架；非 ASCII 走 \\'XX/\\uN
    m = re.search(r"\\ansicpg(\d+)", s[:4096])
    cpnum = m.group(1) if m else "1252"
    dec_cp = _RTF_CP.get(cpnum, "cp" + cpnum)
    try:
        codecs.lookup(dec_cp)
    except Exception:  # noqa: BLE001
        dec_cp = "cp1252"
    out = []
    pending = bytearray()  # 攒"连续 \\'XX 原始字节"，遇到别的输出前整段解码（中文双字节关键）

    def flush():
        if pending:
            out.append(bytes(pending).decode(dec_cp, "replace"))
            del pending[:]

    i, n = 0, len(s)
    ucskip = 1
    cur_skip = False
    group_stack = []
    guard = 0
    while i < n and guard < 40_000_000:
        guard += 1
        c = s[i]
        if c == "{":
            flush()
            group_stack.append(cur_skip)
            i += 1
        elif c == "}":
            flush()
            if group_stack:
                cur_skip = group_stack.pop()
            i += 1
        elif c == "\\":
            if i + 1 < n and s[i + 1].isalpha():
                j = i + 1
                while j < n and s[j].isalpha():
                    j += 1
                word = s[i + 1:j]
                param = None
                k = j
                if k < n and (s[k] == "-" or s[k].isdigit()):
                    p0 = k
                    if s[k] == "-":
                        k += 1
                    while k < n and s[k].isdigit():
                        k += 1
                    try:
                        param = int(s[p0:k])
                    except ValueError:
                        param = None
                if k < n and s[k] == " ":
                    k += 1
                i = k
                if word == "u" and param is not None:
                    flush()
                    if not cur_skip:
                        cpch = param if param >= 0 else 65536 + param
                        try:
                            out.append(chr(cpch))
                        except Exception:  # noqa: BLE001
                            pass
                    sk = 0
                    while sk < ucskip and i < n:
                        if s[i] == "\\" and s[i + 1:i + 2] == "'":
                            i += 4
                        elif s[i] in "{}":
                            break
                        else:
                            i += 1
                        sk += 1
                elif word == "uc":
                    ucskip = param if param is not None else 1
                elif word in ("par", "line", "sect", "row", "pard", "lbr"):
                    if not cur_skip and word != "pard":
                        flush()
                        out.append("\n")
                elif word in ("cell", "tab", "nestcell"):
                    if not cur_skip:
                        flush()
                        out.append("\t")
                elif word in _RTF_SKIP_DEST:
                    flush()
                    cur_skip = True
            elif s[i + 1:i + 2] == "'":
                hx = s[i + 2:i + 4]
                i += 4
                if not cur_skip:
                    try:
                        pending.append(int(hx, 16))  # 攒着，连续多字节一起解（别逐字节解中文）
                    except ValueError:
                        pass
            else:
                sym = s[i + 1] if i + 1 < n else ""
                i += 2
                if sym == "*":
                    flush()
                    cur_skip = True  # \* → 可忽略目的地
                elif sym in "\\{}":
                    if not cur_skip:
                        flush()
                        out.append(sym)
                elif sym == "~":
                    if not cur_skip:
                        flush()
                        out.append(" ")
        else:
            if not cur_skip and c not in "\r\n":
                flush()
                out.append(c)
            i += 1
    flush()
    return _tidy_lines("".join(out))


# 网页里声明自身编码的两种写法都含 charset=：
#   <meta charset="big5">  /  <meta http-equiv="Content-Type" content="text/html; charset=big5">
# 这些 meta 标签是纯 ASCII、就在文件开头几 KB 里，按 latin-1 扫得出。
_HTML_META_CHARSET = re.compile(br'<meta\b[^>]*charset\s*=\s*["\']?\s*([a-z0-9._\-]+)', re.I)
_XML_ENC_DECL = re.compile(br'<\?xml\b[^>]*encoding\s*=\s*["\']([a-z0-9._\-]+)', re.I)
_GB_CHARSET_ALIASES = {"gb2312", "gbk", "gb_2312", "gb-2312", "x-gbk", "ms936", "windows-936"}


def _sniff_html_charset(raw):
    """从 HTML/XHTML 字节开头读出它自己声明的编码名（big5/shift_jis/euc-kr 等）。读不出返回 None。"""
    head = raw[:4096]
    m = _HTML_META_CHARSET.search(head) or _XML_ENC_DECL.search(head)
    if not m:
        return None
    try:
        return m.group(1).decode("ascii", "ignore").strip().lower()
    except Exception:  # noqa: BLE001
        return None


def decode_html_bytes(raw):
    """按网页自己声明的编码解码 HTML 字节（big5 繁体 / shift_jis 日文 / euc-kr 韩文 等都认）。

    为什么单独一支：decode_text_bytes 的兜底是 gb18030，而 gb18030 几乎能"吃下"任何字节序列——
    一份 big5/shift_jis/euc-kr 的网页用 gb18030 解会**看似成功、实则满屏乱码**（绝不灌乱码给模型）。
    浏览器的标准做法就是认 <meta charset>，这里照做：先按声明的编码解，解不出再退回智能解码。
    BOM / 无 BOM 的 UTF-16（字节本身已无歧义）直接交给 decode_text_bytes。解不出返回 None。"""
    if not raw:
        return None
    # 字节自带明确编码信号（BOM 或交错 0x00 的 UTF-16）→ 无需看 meta，交给通用解码
    if raw[:3] == b"\xef\xbb\xbf" or raw[:2] in (b"\xff\xfe", b"\xfe\xff") or sniff_utf16_no_bom(raw):
        return decode_text_bytes(raw)
    declared = _sniff_html_charset(raw)
    if declared:
        if declared in ("utf-8", "utf8", "ascii", "us-ascii") or declared in _GB_CHARSET_ALIASES:
            return decode_text_bytes(raw)  # 这些 decode_text_bytes 本就解得对（utf-8 优先、gb18030 兜底）
        try:
            codecs.lookup(declared)        # 生僻/错填的编码名直接放弃声明、走智能兜底，绝不抛
        except LookupError:
            return decode_text_bytes(raw)
        try:
            return raw.decode(declared)    # 按网页声明的真编码解（big5/shift_jis/euc-kr…）
        except (LookupError, UnicodeDecodeError):
            return decode_text_bytes(raw)  # 声明与内容不符 → 退回智能兜底，绝不糊成乱码
    return decode_text_bytes(raw)


def html_to_text(raw):
    """把 HTML / MHT（含"被存成 .doc 的网页"）抽成纯文本。抽不出返回 None。"""
    s = decode_html_bytes(raw)
    if s is None:
        s = raw.decode("latin-1", "replace")
    if "=\n" in s or "=\r\n" in s:  # MHT 常见 quoted-printable 软换行
        s = re.sub(r"=\r?\n", "", s)
        s = re.sub(r"=([0-9A-Fa-f]{2})", lambda mm: _qp_byte(mm.group(1)), s)
    s = re.sub(r"(?is)<!--.*?-->", " ", s)               # 注释（含 Word 条件注释里整块 <xml> 设置）
    s = re.sub(r"(?is)<head[^>]*>.*?</head>", " ", s)     # 头部（标题/meta/样式/Office 设置）
    s = re.sub(r"(?is)<(script|style|xml)[^>]*>.*?</\1>", " ", s)
    s = re.sub(r"(?i)<\s*br[^>]*>", "\n", s)
    s = re.sub(r"(?i)</\s*(p|div|h[1-6]|li|tr|table|ul|ol)\s*>", "\n", s)
    s = re.sub(r"(?s)<[^>]+>", "", s)
    import html as _html
    s = _html.unescape(s)
    return _tidy_lines(s)


def _qp_byte(hx):
    try:
        return bytes([int(hx, 16)]).decode("latin-1")
    except Exception:  # noqa: BLE001
        return ""


def _tidy_lines(txt):
    """规整：行尾去空白、合并多余空行。空白返回 None。"""
    if not txt:
        return None
    lines = [ln.rstrip() for ln in txt.replace("\r", "\n").split("\n")]
    res = []
    blank = 0
    for ln in lines:
        if not ln.strip():
            blank += 1
            if blank <= 1:
                res.append("")
        else:
            blank = 0
            res.append(ln)
    out = "\n".join(res).strip()
    return out or None


class _Ole:
    """最小 OLE2/CFBF 复合文档读取器：把命名流(stream)读成字节。只读、有界、绝不抛飞。"""

    def __init__(self, data):
        if len(data) < 512 or data[:8] != _OLE_SIG:
            raise ValueError("not an OLE2 compound file")
        self.data = data
        self.sector_shift = struct.unpack_from("<H", data, 0x1E)[0]
        self.mini_shift = struct.unpack_from("<H", data, 0x20)[0]
        self.sector_size = (1 << self.sector_shift) if 7 <= self.sector_shift <= 16 else 512
        self.mini_size = (1 << self.mini_shift) if 4 <= self.mini_shift <= 12 else 64
        self.num_fat = struct.unpack_from("<I", data, 0x2C)[0]
        self.dir_start = struct.unpack_from("<I", data, 0x30)[0]
        self.mini_cutoff = struct.unpack_from("<I", data, 0x38)[0] or 4096
        self.minifat_start = struct.unpack_from("<I", data, 0x3C)[0]
        self.num_minifat = struct.unpack_from("<I", data, 0x40)[0]
        self.difat_start = struct.unpack_from("<I", data, 0x44)[0]
        self.num_difat = struct.unpack_from("<I", data, 0x48)[0]
        self._max_sectors = max(1, len(data) // max(1, self.sector_size)) + 8
        self._load_fat()
        self._load_directory()
        self._load_minifat_and_ministream()

    def _read_sector(self, sid):
        off = (sid + 1) * self.sector_size
        return self.data[off:off + self.sector_size]

    def _load_fat(self):
        per = self.sector_size // 4
        # DIFAT：头里前 109 个 FAT 扇区号 + 可能的 DIFAT 扇区链
        fat_sectors = []
        for i in range(109):
            v = struct.unpack_from("<I", self.data, 0x4C + i * 4)[0]
            if v <= _MAXREG:
                fat_sectors.append(v)
        # DIFAT 扇区链：步数只由文件真实扇区数 + 查环决定，绝不拿头里的 num_difat 当上限——
        # 那是文件里可被填成天文数字(0xFFFFFFFF)的字段，一个自指/成环的 DIFAT 扇区就能让本循环
        # 空转数十亿次(实测 1KB 畸形文件即可卡十几小时)。与 _chain 同一套：seen 查环 + 物理扇区数封顶。
        sid = self.difat_start
        seen = set()
        while sid <= _MAXREG and len(seen) <= self._max_sectors:
            if sid in seen:
                break
            seen.add(sid)
            sec = self._read_sector(sid)
            if len(sec) < self.sector_size:
                break
            for i in range(per - 1):
                v = struct.unpack_from("<I", sec, i * 4)[0]
                if v <= _MAXREG:
                    fat_sectors.append(v)
            sid = struct.unpack_from("<I", sec, (per - 1) * 4)[0]
        # 拼出完整 FAT
        fat = []
        for s in fat_sectors:
            sec = self._read_sector(s)
            if len(sec) < self.sector_size:
                sec = sec + b"\x00" * (self.sector_size - len(sec))
            for i in range(per):
                fat.append(struct.unpack_from("<I", sec, i * 4)[0])
        self.fat = fat

    def _chain(self, start, fat, cap):
        """跟随分配表 fat 从 start 起取扇区号链；有步数上限、查环、防越界。"""
        out = []
        seen = set()
        sid = start
        n = 0
        while sid <= _MAXREG and n <= cap:
            if sid in seen or sid >= len(fat):
                if sid < len(fat) or not out:
                    if sid in seen:
                        break
                out.append(sid)
                break
            seen.add(sid)
            out.append(sid)
            sid = fat[sid]
            n += 1
        return out

    def _read_chain_main(self, start, size):
        chain = self._chain(start, self.fat, self._max_sectors)
        buf = bytearray()
        for s in chain:
            buf += self._read_sector(s)
            if size is not None and len(buf) >= size:
                break
        return bytes(buf[:size]) if size is not None else bytes(buf)

    def _load_directory(self):
        raw = self._read_chain_main(self.dir_start, None)
        entries = []
        for off in range(0, len(raw) - 127, 128):
            typ = raw[off + 0x42]
            if typ not in (1, 2, 5):
                entries.append(None)
                continue
            nlen = struct.unpack_from("<H", raw, off + 0x40)[0]
            name = ""
            if 2 <= nlen <= 64:
                name = raw[off:off + nlen - 2].decode("utf-16-le", "replace")
            start = struct.unpack_from("<I", raw, off + 0x74)[0]
            sz = struct.unpack_from("<I", raw, off + 0x78)[0]
            entries.append({"name": name, "type": typ, "start": start, "size": sz})
        self.dir = entries

    def _load_minifat_and_ministream(self):
        minifat = []
        if self.minifat_start <= _MAXREG:
            raw = self._read_chain_main(self.minifat_start, self.num_minifat * self.sector_size)
            for i in range(0, len(raw) - 3, 4):
                minifat.append(struct.unpack_from("<I", raw, i)[0])
        self.minifat = minifat
        self.ministream = b""
        for e in self.dir:
            if e and e["type"] == 5:  # 根条目：其流即"迷你流"容器（从主 FAT 读）
                self.ministream = self._read_chain_main(e["start"], e["size"])
                break

    def read_stream(self, name):
        ent = None
        for e in self.dir:
            if e and e["type"] == 2 and e["name"] == name:
                ent = e
                break
        if not ent:
            return None
        size = ent["size"]
        if size >= self.mini_cutoff:
            return self._read_chain_main(ent["start"], size)
        chain = self._chain(ent["start"], self.minifat, len(self.minifat) + 8)
        buf = bytearray()
        for sid in chain:
            o = sid * self.mini_size
            buf += self.ministream[o:o + self.mini_size]
            if len(buf) >= size:
                break
        return bytes(buf[:size])


def _clean_word_text(s):
    """把 Word 片段拼出的原始字符流清成可读文字：段落/换行规整、丢字段代码与控制字符。"""
    out = []
    in_field_inst = False
    for ch in s:
        o = ord(ch)
        if o == 0x13:        # 字段开始 → 进"字段指令"，丢弃直到 0x14
            in_field_inst = True
            continue
        if o == 0x14:        # 字段分隔 → 之后是字段"结果"，保留
            in_field_inst = False
            continue
        if o == 0x15:        # 字段结束
            in_field_inst = False
            continue
        if in_field_inst:    # 字段指令本身（HYPERLINK/PAGE/REF…）整段丢
            continue
        if o in (0x0D, 0x07, 0x0B, 0x0C):  # 段落结束/单元格结束/手动换行/分页 → 换行
            out.append("\n")
        elif o == 0x09:                     # 制表符保留
            out.append("\t")
        elif o == 0x1E:                     # 不间断连字符
            out.append("-")
        elif o == 0xA0:                     # 不间断空格
            out.append(" ")
        elif o < 0x20:                      # 其余控制字符（含可选连字符0x1F/脚注0x02/批注等）丢
            continue
        else:
            out.append(ch)
    txt = "".join(out)
    lines = [ln.rstrip() for ln in txt.split("\n")]
    res = []
    blank = 0
    for ln in lines:
        if not ln.strip():
            blank += 1
            if blank <= 1:
                res.append("")
        else:
            blank = 0
            res.append(ln)
    return "\n".join(res).strip()


def _extract_via_piece_table(wd, tbl):
    """用 FIB 的 fcClx → 片段表(piece table) 精确抽正文。失败/无内容返回 None。"""
    if len(wd) < 0x200 or struct.unpack_from("<H", wd, 0)[0] != 0xA5EC:
        return None
    flags = struct.unpack_from("<H", wd, 0x0A)[0]
    if flags & 0x0100:  # fEncrypted：加密文档，不硬解
        return None
    if not tbl:
        return None
    fc_clx = struct.unpack_from("<I", wd, 0x01A2)[0]
    lcb_clx = struct.unpack_from("<I", wd, 0x01A6)[0]
    if lcb_clx == 0 or lcb_clx > 64 * 1024 * 1024 or fc_clx + lcb_clx > len(tbl):
        return None
    clx = tbl[fc_clx:fc_clx + lcb_clx]
    # clx = 若干 Prc(0x01 打头) + 一个 Pcdt(0x02 打头)；跳过 Prc 找 Pcdt
    i = 0
    pcdt = None
    guard = 0
    while i < len(clx) and guard < 100000:
        guard += 1
        t = clx[i]
        if t == 0x01:
            if i + 3 > len(clx):
                break
            cb = struct.unpack_from("<H", clx, i + 1)[0]
            i += 3 + cb
        elif t == 0x02:
            if i + 5 > len(clx):
                break
            lcb = struct.unpack_from("<I", clx, i + 1)[0]
            pcdt = clx[i + 5:i + 5 + lcb]
            break
        else:
            break
    if not pcdt or len(pcdt) < 4 + 12:
        return None
    npieces = (len(pcdt) - 4) // 12
    if npieces <= 0:
        return None
    cps = [struct.unpack_from("<I", pcdt, k * 4)[0] for k in range(npieces + 1)]
    pcd_base = (npieces + 1) * 4
    parts = []
    for k in range(npieces):
        cch = cps[k + 1] - cps[k]
        if cch <= 0 or cch > 64 * 1024 * 1024:
            continue
        fc_raw = struct.unpack_from("<I", pcdt, pcd_base + k * 8 + 2)[0]
        compressed = bool(fc_raw & 0x40000000)
        fc = fc_raw & 0x3FFFFFFF
        if compressed:                         # 1 字节/字符 CP1252，真实偏移 = fc/2
            seg = wd[fc // 2: fc // 2 + cch]
            parts.append(seg.decode("cp1252", "replace"))
        else:                                  # 2 字节/字符 UTF-16LE
            seg = wd[fc: fc + cch * 2]
            parts.append(seg.decode("utf-16-le", "replace"))
    cleaned = _clean_word_text("".join(parts))
    return cleaned or None


def _salvage_text(wd):
    """打捞兜底：结构化抽取失败时，从 WordDocument 流 fcMin..fcMac 段捞文字（主要救 Word6/95）。"""
    if len(wd) < 0x20:
        return None
    fc_min = struct.unpack_from("<I", wd, 0x18)[0]
    fc_mac = struct.unpack_from("<I", wd, 0x1C)[0]
    if not (0 < fc_min < fc_mac <= len(wd)) or (fc_mac - fc_min) > 64 * 1024 * 1024:
        return None  # Word97+ 这两个字段为保留值/0 → 不盲扫整流（会捞出大量二进制垃圾），交回上层报"读不出"
    seg = wd[fc_min:fc_mac]
    t = _clean_word_text(seg.decode("cp1252", "replace"))
    return t or None


def extract_doc_text(raw_bytes):
    """从老版二进制 Word .doc（OLE2）抽出正文文字。

    读不出 / 加密 / 非 .doc / 畸形 → None（绝不抛、绝不编造内容；上层据此给"请另存为 .docx"诚实提示）。"""
    if not raw_bytes or len(raw_bytes) < 512 or raw_bytes[:8] != _OLE_SIG:
        return None
    try:
        ole = _Ole(raw_bytes)
        wd = ole.read_stream("WordDocument")
    except Exception:  # noqa: BLE001
        return None
    if not wd or len(wd) < 0x0C:
        return None
    # 选表流：FIB flags bit 9 (fWhichTblStm) 决定 1Table / 0Table
    try:
        flags = struct.unpack_from("<H", wd, 0x0A)[0]
        tname = "1Table" if (flags & 0x0200) else "0Table"
        tbl = ole.read_stream(tname) or ole.read_stream("0Table" if tname == "1Table" else "1Table")
    except Exception:  # noqa: BLE001
        tbl = None
    try:
        txt = _extract_via_piece_table(wd, tbl)
    except Exception:  # noqa: BLE001
        txt = None
    if txt and txt.strip():
        return txt
    try:
        sv = _salvage_text(wd)
    except Exception:  # noqa: BLE001
        sv = None
    return sv if (sv and sv.strip()) else None
