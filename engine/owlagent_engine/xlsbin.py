# -*- coding: utf-8 -*-
"""老版 Excel（.xls·Excel 97-2003 的二进制格式）读成表格（2026-09-26 本机自检：老 .xls 只能叫用户另存为新格式）。

不加任何组件：外壳（复合文档）复用 docbin._Ole——老版 Word 早已在用、防畸形文件卡死的那一个；这里只解里面的工作簿记录：
  文字（共享字符串表 / 行内文字，含跨段续写）、数字（整数压缩写法 / 双精度 / 一行多格）、公式的缓存结果（数 / 文字 / 真假 / 错误）、
  日期（按单元格格式认，1900 / 1904 两种起点）、百分比格式；每张工作表（图表页、宏页跳过）按真实行列排好。
加了打开密码的、比 Excel 97 还老的格式如实说读不了（交回上层照旧提示另存）；解析中途出意外同样交回上层，绝不编内容。
"""
import datetime as _dt
import re
import struct

from .docbin import _Ole

# 内置日期 / 时间格式编号（含中日韩那几组）与内置百分比格式
_DATE_FMT_IDS = set(range(14, 23)) | set(range(27, 37)) | {45, 46, 47} | set(range(50, 59))
_BUILTIN_FMTS = {9: "0%", 10: "0.00%"}
_CODEPAGES = {936: "gbk", 950: "big5", 932: "cp932", 949: "cp949", 1250: "cp1250", 1251: "cp1251", 1252: "cp1252", 10000: "mac_roman"}


class XlsError(Exception):
    """读不了（加了密码 / 太老的格式 / 不是工作簿）：message 是给人看的原因。"""


def _u16(b, o):
    return struct.unpack_from("<H", b, o)[0]


def _u32(b, o):
    return struct.unpack_from("<I", b, o)[0]


def _rk(v):
    """RK 压缩数：低两位＝「除以 100」「整数」两个标志。"""
    if v & 2:
        n = v >> 2
        if n & 0x20000000:
            n -= 0x40000000
        val = float(n)
    else:
        val = struct.unpack("<d", struct.pack("<II", 0, v & 0xFFFFFFFC))[0]
    return val / 100 if v & 1 else val


class _Chunks:
    """共享字符串表可能被拆进好几段续写记录：按字节顺序读下去；字符数据跨段时，新段开头多一个「宽窄」标志字节。"""

    def __init__(self, chunks):
        self.c, self.i, self.p = chunks, 0, 0

    def _need(self):
        while self.i < len(self.c) and self.p >= len(self.c[self.i]):
            self.i, self.p = self.i + 1, 0
        if self.i >= len(self.c):
            raise EOFError

    def byte(self):
        self._need()
        b = self.c[self.i][self.p]
        self.p += 1
        return b

    def u16(self):
        return self.byte() | (self.byte() << 8)

    def u32(self):
        return self.u16() | (self.u16() << 16)

    def skip(self, n):
        while n > 0:
            self._need()
            take = min(n, len(self.c[self.i]) - self.p)
            self.p += take
            n -= take

    def chars(self, cch, high):
        out = []
        while cch > 0:
            if self.i >= len(self.c):
                raise EOFError
            buf = self.c[self.i]
            if self.p >= len(buf):
                self.i, self.p = self.i + 1, 0
                if self.i >= len(self.c):
                    raise EOFError
                high = self.c[self.i][0] & 1
                self.p = 1
                continue
            width = 2 if high else 1
            take = min(cch, (len(buf) - self.p) // width)
            if take <= 0:
                self.p = len(buf)
                continue
            seg = buf[self.p:self.p + take * width]
            out.append(seg.decode("utf-16-le", "replace") if high else seg.decode("latin-1"))
            self.p += take * width
            cch -= take
        return "".join(out)


def _sst(chunks):
    """共享字符串表 → 字符串列表（读到哪算哪：段落残缺时前面读到的一条不丢）。"""
    r = _Chunks(chunks)
    out = []
    try:
        r.skip(8)  # 总引用数、去重后条数
        while True:
            cch = r.u16()
            flags = r.byte()
            runs = r.u16() if flags & 0x08 else 0
            ext = r.u32() if flags & 0x04 else 0
            out.append(r.chars(cch, flags & 1))
            r.skip(4 * runs + ext)
    except EOFError:
        pass
    return out


def _xlstr(data, off, biff8, enc, lenbytes=2):
    """记录里一段文字 → (文字, 下一个偏移)。BIFF8 带宽窄标志；更老的 BIFF5 是按代码页的单字节文字。"""
    if lenbytes == 2:
        cch, off = _u16(data, off), off + 2
    else:
        cch, off = data[off], off + 1
    if not biff8:
        return data[off:off + cch].decode(enc, "replace"), off + cch
    flags = data[off]
    off += 1
    runs = ext = 0
    if flags & 0x08:
        runs, off = _u16(data, off), off + 2
    if flags & 0x04:
        ext, off = _u32(data, off), off + 4
    if flags & 0x01:
        s, off = data[off:off + 2 * cch].decode("utf-16-le", "replace"), off + 2 * cch
    else:
        s, off = data[off:off + cch].decode("latin-1"), off + cch
    return s, off + 4 * runs + ext


def _is_date_fmt(fid, fmt):
    if fid in _DATE_FMT_IDS:
        return True
    if not fmt:
        return False
    s = re.sub(r'\[[^\]]*\]|"[^"]*"|\\.|_.|\*.', "", fmt)
    return bool(re.search(r"[ymdhs年月日时分秒]", s, re.I)) and not re.search(r"[#0?]", s)


def _to_date(v, mode1904):
    base = _dt.datetime(1904, 1, 1) if mode1904 else _dt.datetime(1899, 12, 30)
    try:
        d = base + _dt.timedelta(days=v)
    except (OverflowError, ValueError):
        return v
    return d.replace(microsecond=0) if d.microsecond < 500000 else (d + _dt.timedelta(seconds=1)).replace(microsecond=0)


def read_xls(raw):
    """整份 .xls 的字节 → [(工作表名, [(行号, [(值, 格式串或 None), …]), …]), …]；行号从 1 起、只含有内容的行。
    值是 str / int / float / bool / datetime；错误值写成「#DIV/0!」这类表格里看得到的样子。读不了抛 XlsError。"""
    ole = _Ole(raw)
    stream = ole.read_stream("Workbook") or ole.read_stream("Book")
    if not stream:
        raise XlsError("里面没有工作簿数据（可能不是表格文件）")
    return read_workbook_stream(stream)


def read_workbook_stream(stream):
    """工作簿记录流 → 同 read_xls 的返回；外壳已拆好（测试可直接喂构造出来的记录）。"""
    recs = []
    pos, n = 0, len(stream)
    while pos + 4 <= n:
        typ, ln = struct.unpack_from("<HH", stream, pos)
        recs.append((typ, pos, stream[pos + 4:pos + 4 + ln]))
        pos += 4 + ln
    if not recs or recs[0][0] not in (0x0809, 0x0409, 0x0209, 0x0009):
        raise XlsError("开头不是工作簿记录")
    ver = _u16(recs[0][2], 0) if len(recs[0][2]) >= 2 else 0
    if recs[0][0] != 0x0809 or ver not in (0x0500, 0x0600):
        raise XlsError("这是比 Excel 97 还老的表格格式")
    biff8 = ver == 0x0600
    enc, mode1904 = "cp1252", False
    formats, xf_fmt, sheets, sst = dict(_BUILTIN_FMTS), [], [], []
    sst_chunks = None
    by_pos = {p: k for k, (_t, p, _d) in enumerate(recs)}
    for k, (typ, _p, d) in enumerate(recs):  # 全局段：读到第一个 EOF 为止
        if typ == 0x000A:
            break
        if typ == 0x002F:
            raise XlsError("这份表格加了打开密码")
        if typ == 0x0042 and len(d) >= 2:
            enc = _CODEPAGES.get(_u16(d, 0), enc)
        elif typ == 0x0022 and len(d) >= 2:
            mode1904 = _u16(d, 0) == 1
        elif typ == 0x041E and len(d) >= 3:
            formats[_u16(d, 0)] = _xlstr(d, 2, biff8, enc, 2 if biff8 else 1)[0]
        elif typ == 0x00E0 and len(d) >= 4:
            xf_fmt.append(_u16(d, 2))
        elif typ == 0x0085 and len(d) >= 7:
            name = _xlstr(d, 6, biff8, enc, 1)[0]
            if d[5] == 0:  # 0＝工作表（图表页 / 宏页跳过）
                sheets.append((name, _u32(d, 0)))
        elif typ == 0x00FC:
            sst_chunks = [d]
        elif typ == 0x003C and sst_chunks is not None and recs[k - 1][0] in (0x00FC, 0x003C):
            sst_chunks.append(d)
        if typ not in (0x00FC, 0x003C):
            if sst_chunks is not None and not sst:
                sst = _sst(sst_chunks)
    if sst_chunks is not None and not sst:
        sst = _sst(sst_chunks)

    def fmt_of(xf):
        fid = xf_fmt[xf] if 0 <= xf < len(xf_fmt) else 0
        return fid, formats.get(fid)

    def num(xf, v):
        fid, f = fmt_of(xf)
        if _is_date_fmt(fid, f):
            return _to_date(v, mode1904), None
        if v == int(v) and abs(v) < 1e15:
            v = int(v)
        return v, f

    errs = {0x00: "#NULL!", 0x07: "#DIV/0!", 0x0F: "#VALUE!", 0x17: "#REF!", 0x1D: "#NAME?", 0x24: "#NUM!", 0x2A: "#N/A"}
    out = []
    for name, bof in sheets:
        k = by_pos.get(bof)
        if k is None:
            continue
        cells, pending = {}, None
        for typ, _p, d in recs[k + 1:]:
            if typ == 0x000A:
                break
            if typ in (0x00FD, 0x0204, 0x0203, 0x027E, 0x0006, 0x0205, 0x00D6) and len(d) < 6:
                continue
            if typ == 0x00FD and len(d) >= 10:  # 共享字符串表里的文字
                i = _u32(d, 6)
                cells[(_u16(d, 0), _u16(d, 2))] = (sst[i] if i < len(sst) else "", None)
            elif typ in (0x0204, 0x00D6):  # 行内文字
                cells[(_u16(d, 0), _u16(d, 2))] = (_xlstr(d, 6, biff8, enc)[0], None)
            elif typ == 0x0203 and len(d) >= 14:  # 双精度数
                cells[(_u16(d, 0), _u16(d, 2))] = num(_u16(d, 4), struct.unpack_from("<d", d, 6)[0])
            elif typ == 0x027E and len(d) >= 10:  # 压缩整数 / 小数
                cells[(_u16(d, 0), _u16(d, 2))] = num(_u16(d, 4), _rk(_u32(d, 6)))
            elif typ == 0x00BD and len(d) >= 6:  # 一行连续多格
                row, c0 = _u16(d, 0), _u16(d, 2)
                for j in range((len(d) - 6) // 6):
                    o = 4 + 6 * j
                    cells[(row, c0 + j)] = num(_u16(d, o), _rk(_u32(d, o + 2)))
            elif typ == 0x0205 and len(d) >= 8:  # 真假 / 错误值
                v, is_err = d[6], d[7]
                cells[(_u16(d, 0), _u16(d, 2))] = ((errs.get(v, "#ERR") if is_err else bool(v)), None)
            elif typ == 0x0006 and len(d) >= 14:  # 公式：只取缓存的结果
                key, xf, res = (_u16(d, 0), _u16(d, 2)), _u16(d, 4), d[6:14]
                pending = None
                if res[6:8] == b"\xff\xff":
                    kind = res[0]
                    if kind == 0:
                        pending = key  # 文字结果在紧跟的一条字符串记录里
                    elif kind == 1:
                        cells[key] = (bool(res[2]), None)
                    elif kind == 2:
                        cells[key] = (errs.get(res[2], "#ERR"), None)
                    else:
                        cells[key] = ("", None)
                else:
                    cells[key] = num(xf, struct.unpack("<d", res)[0])
            elif typ == 0x0207 and pending is not None:
                cells[pending] = (_xlstr(d, 0, biff8, enc)[0], None)
                pending = None
        rows = {}
        for (r, c), v in cells.items():
            if v[0] == "" or v[0] is None:
                continue
            rows.setdefault(r, {})[c] = v
        table = []
        for r in sorted(rows):
            cols = rows[r]
            table.append((r + 1, [cols.get(c, (None, None)) for c in range(max(cols) + 1)]))
        out.append((name, table))
    return out
