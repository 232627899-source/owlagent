# -*- coding: utf-8 -*-
"""老版 Excel（.xls）能读了（2026-09-26 本机自检：老 .xls 只会叫用户另存为新格式）。不加组件：外壳复用读老版 Word 的那一个。钉死：
① 读出来与 .xlsx 同一个样子：每张表「# 表名」、每行「R真实行号｜a,b,c」；数字 / 百分比 / 日期 / 带时间的日期 / 真假值写法一致；
   格内换行压成空格；中间空行不占行号（行号是真的）；超长文字（被拆进好几段续写记录）一个字不少；
② 公式只取缓存的结果（数 / 文字 / 真假 / 错误值）；整数压缩写法、一行多格、除以 100 的写法都读对；
③ 加了打开密码、比 Excel 97 还老：如实说读不了、请另存；残缺的文件不卡死；
④ 真走读文件：模型拿到的就是这张表。
（样本 tests/fixtures/legacy_sample.xls 由通用的老版表格写法生成；读法另与业界常用的读取器逐格对照过——真实表格 669 格、随机 40 份 12476 格全一致。）
"""
import os
import struct
import unittest
from unittest import mock

from owlagent_engine import tools  # 先载 tools（attachops 与它互引）
from owlagent_engine import attachops, xlsbin

FIX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "legacy_sample.xls")


def _rec(typ, data=b""):
    return struct.pack("<HH", typ, len(data)) + data


def _bof(dt, ver=0x0600):
    return _rec(0x0809, struct.pack("<HH", ver, dt) + b"\x00" * 12)


def _cell(row, col, xf=0):
    return struct.pack("<HHH", row, col, xf)


def _workbook(sheet_records, globals_extra=b""):
    """造一份最小工作簿记录流：全局段（一个格式记录、一张工作表的目录项）+ 一张表。"""
    xf = _rec(0x00E0, struct.pack("<HH", 0, 0) + b"\x00" * 16)
    name = "表一".encode("utf-16-le")

    def head(off):
        return _bof(0x0005) + globals_extra + xf + _rec(0x0085, struct.pack("<IBB", off, 0, 0) + bytes([2, 1]) + name) + _rec(0x000A)

    off = len(head(0))
    return head(off) + _bof(0x0010) + b"".join(sheet_records) + _rec(0x000A)


class TestLegacyXls(unittest.TestCase):
    def test_reads_like_xlsx(self):
        t = attachops._extract_office_text(FIX, "xls", rownums=True)
        lines = t.split("\n")
        self.assertIn("# 工作表「库存」（第 1 张，共 2 张）", lines, "带行号的读法写明是工作表、第几张（改表时 sheet 填它·2026-09-27 F-08）")
        self.assertIn("R1｜名称,数量,单价,入库日期,占比,在售,备注", lines)
        self.assertIn("R2｜鲈鱼,120,38.5,2022-11-09,12.50%,True,华东区 第二批", lines, "整数不带 .0、百分比、日期、格内换行压成空格")
        self.assertIn("R3｜草鱼,-3,0.1,2023-04-30 14:05:00,100.00%,False", lines, "带时间的日期、行尾空格去掉")
        self.assertIn("R4｜鲫鱼,1234567890,2.75,1999-12-31,0.05%,True,ok", lines)
        self.assertIn("# 工作表「备注」（第 2 张，共 2 张）", lines)
        self.assertIn("R5｜,第五行第二列", lines, "中间空行不占行号：行号是真的")
        long_line = next(ln for ln in lines if ln.startswith("R7｜"))
        self.assertEqual(long_line, "R7｜" + "示例水产档案" * 1500, "被拆进好几段续写记录的长文字一个字不少")

    def test_without_row_numbers(self):
        t = attachops._extract_office_text(FIX, "xls")
        self.assertIn("\n鲈鱼,120,38.5,2022-11-09,12.50%,True,华东区 第二批\n", t)
        self.assertNotIn("R2｜", t)
        self.assertIn("# 库存", t.split("\n"), "不带行号的出口（知识库整理 / 附件抽字）照旧只写表名")

    def test_formula_results_and_compact_numbers(self):
        rk_int = (42 << 2) | 2                                   # 整数 42
        rk_div100 = (1234 << 2) | 2 | 1                          # 12.34（整数再除以 100）
        rk_float = struct.unpack("<II", struct.pack("<d", 3.5))[1] & 0xFFFFFFFC  # 小数 3.5（只存高 32 位）
        recs = [
            _rec(0x027E, _cell(0, 0) + struct.pack("<I", rk_int)),
            _rec(0x027E, _cell(0, 1) + struct.pack("<I", rk_div100)),
            _rec(0x027E, _cell(0, 2) + struct.pack("<I", rk_float)),
            _rec(0x00BD, struct.pack("<HH", 1, 0) + struct.pack("<HI", 0, rk_int) + struct.pack("<HI", 0, rk_div100) + struct.pack("<H", 1)),
            _rec(0x0006, _cell(2, 0) + struct.pack("<d", 7.25) + b"\x00" * 6),
            _rec(0x0006, _cell(2, 1) + bytes([0, 0, 0, 0, 0, 0, 0xFF, 0xFF]) + b"\x00" * 6),
            _rec(0x0207, struct.pack("<HB", 2, 1) + "合计".encode("utf-16-le")),
            _rec(0x0006, _cell(2, 2) + bytes([1, 0, 1, 0, 0, 0, 0xFF, 0xFF]) + b"\x00" * 6),
            _rec(0x0006, _cell(2, 3) + bytes([2, 0, 0x07, 0, 0, 0, 0xFF, 0xFF]) + b"\x00" * 6),
        ]
        [(name, table)] = xlsbin.read_workbook_stream(_workbook(recs))
        self.assertEqual(name, "表一")
        vals = {r: [v for v, _f in row] for r, row in table}
        self.assertEqual(vals[1], [42, 12.34, 3.5])
        self.assertEqual(vals[2], [42, 12.34], "一行连续多格")
        self.assertEqual(vals[3], [7.25, "合计", True, "#DIV/0!"], "公式只取缓存结果：数 / 文字 / 真假 / 错误值")

    def test_honest_when_it_cannot_be_read(self):
        with self.assertRaises(xlsbin.XlsError) as cm:
            xlsbin.read_workbook_stream(_bof(0x0005) + _rec(0x002F, b"\x01\x00") + _rec(0x000A))
        self.assertIn("加了打开密码", str(cm.exception))
        with self.assertRaises(xlsbin.XlsError) as cm2:
            xlsbin.read_workbook_stream(_rec(0x0409, struct.pack("<HH", 0x0400, 0x0005)))
        self.assertIn("还老", str(cm2.exception))
        self.assertEqual(xlsbin.read_workbook_stream(_bof(0x0005) + b"\x85\x00\xff"), [], "残缺的记录：读到哪算哪，不卡死、不抛飞")

    def test_password_message_reaches_the_reader(self):
        stream = _bof(0x0005) + _rec(0x002F, b"\x01\x00") + _rec(0x000A)
        orig = xlsbin._Ole
        try:
            class _FakeOle:
                def __init__(self, raw):
                    pass

                def read_stream(self, name):
                    return stream if name == "Workbook" else None

            xlsbin._Ole = _FakeOle
            msg = attachops._xls_text(b"\xd0\xcf\x11\xe0" + b"\x00" * 100)
        finally:
            xlsbin._Ole = orig
        self.assertEqual(msg, "（这份 .xls 读不了：这份表格加了打开密码——请用表格软件打开后另存为 .xlsx 再给我）")

    def test_read_file_gets_the_table(self):
        old = tools._ALLOW_FS_READ
        hints = list(tools._EXPLORE_HINTS)
        tools.set_fs_read(True)
        try:
            # 读文件顺带「同步进展档案」：同一进程里前面的测试若留下了编程计划，会按刚读的路径把档案写进 fixtures 目录
            #   （2026-09-27 第三份自检那批又露出来一次）——这条只验读表，档案同步一律隔开
            with mock.patch.object(tools, "_progress_flush", lambda *a, **k: None):
                out = tools.run_tool("read_file", {"path": FIX})
        finally:
            tools.set_fs_read(old)
            # 读过的路径会记成「项目根线索」：不复位的话，同一进程里后面挂编程计划的测试会把进展档案写进 fixtures 目录
            #   （2026-09-27 分片换邻居露出：tests/fixtures 里凭空多了一份「项目进展.md」）
            tools._EXPLORE_HINTS[:] = hints
        out = out[0] if isinstance(out, tuple) else out
        self.assertIn("鲈鱼,120,38.5,2022-11-09,12.50%,True,华东区 第二批", out)
        self.assertNotIn("另存为", out)


if __name__ == "__main__":
    unittest.main()
