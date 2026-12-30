"""2026-09-24 自检 T03 / T02：看日志的两件事——
read_file 直接读最后几行（lines="-200"）；search_files 只搜最近改过的文件（since / until）、按正则找（regex=true）。"""
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # 先 tools：fileread 与 tools 互相引用，反过来先导 fileread 会循环导入
from owlagent_engine import agentcompress, fileread


class _TmpRoot(unittest.TestCase):
    def setUp(self):
        agentcompress.configure_limits({})  # 页长回到默认（跑过对话循环的测试会留中等窗口）
        self.tmp = Path(tempfile.mkdtemp(prefix="owlagent-tail-"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp)

    def tearDown(self):
        import shutil

        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, name, data):
        p = self.tmp / name
        p.write_bytes(data if isinstance(data, bytes) else data.encode("utf-8"))
        return p


class TestReadTail(_TmpRoot):
    # 三种换行混着用 + 末尾带换行：与正数行段同一口径数行（\r\n、\r、\n 各算一个行尾）
    MIXED = "line1\r\nline2\nline3\rline4\r\nline5\nline6\nline7\r\nline8\nline9\nline10\n"

    def test_last_n_lines_with_real_line_numbers(self):
        p = self.write("app.log", self.MIXED)
        out = tools.tool_read_file({"path": str(p), "lines": "-3"})
        self.assertIn("第 8-10 行（共 10 行", out)
        for ln in ("8: line8", "9: line9", "10: line10"):
            self.assertIn(ln, out)
        self.assertNotIn("7: line7", out)
        # 与正数读同一段逐行一致（行号口径同一个）
        fwd = tools.tool_read_file({"path": str(p), "lines": "8-10"})
        for ln in ("8: line8", "9: line9", "10: line10"):
            self.assertIn(ln, fwd)

    def test_window_and_more_than_file(self):
        p = self.write("a.txt", self.MIXED)
        out = tools.tool_read_file({"path": str(p), "lines": "-5--3"})
        self.assertIn("第 6-8 行", out)
        self.assertIn("6: line6", out)
        self.assertNotIn("9: line9", out)
        whole = tools.tool_read_file({"path": str(p), "lines": "-500"})
        self.assertIn("第 1-10 行（共 10 行", whole, "要的比全文还多＝整份给")

    def test_over_one_page_gives_latest_and_says_how_to_go_back(self):
        p = self.write("big.log", "".join("row %03d %s\n" % (i, "x" * 20) for i in range(1, 101)))
        with mock.patch.object(fileread, "_page", return_value=200):
            out = tools.tool_read_file({"path": str(p), "lines": "-50"})
        self.assertIn("100: row 100", out, "先给最靠近末尾的")
        self.assertNotIn("51: row 051", out, "一页放不下的早先几行这次不给")
        self.assertIn('更早的接着读用 lines="51-', out, "写明更早的那段怎么接着读——一行也不会够不着")

    def test_bad_syntax_and_empty(self):
        p = self.write("e.txt", "")
        self.assertIn("空文件", tools.tool_read_file({"path": str(p), "lines": "-3"}))
        q = self.write("f.txt", "a\nb\n")
        self.assertIn("前一个数大", tools.tool_read_file({"path": str(q), "lines": "-2--5"}))
        self.assertIn("看最后几行给「-200」", tools.tool_read_file({"path": str(q), "lines": "末尾3"}))

    def test_huge_file_path_reads_from_the_end(self):
        # 把「超大文件」门槛压到 0：走从尾巴倒着找行首的那条路，结果与正向读逐行一致
        p = self.write("huge.log", self.MIXED)
        with mock.patch.object(tools, "_LINES_COUNT_TOTAL_CAP", 0):
            out = tools.tool_read_file({"path": str(p), "lines": "-4"})
        self.assertIn("倒数第 4-1 行", out)
        for ln in ("倒数4: line7", "倒数3: line8", "倒数2: line9", "倒数1: line10"):
            self.assertIn(ln, out)
        with mock.patch.object(tools, "_LINES_COUNT_TOTAL_CAP", 0):
            allof = tools.tool_read_file({"path": str(p), "lines": "-99"})
        self.assertIn("全文共 10 行", allof, "倒着读到了文件头就如实报总行数")
        self.assertIn("倒数10: line1", allof)
        self.assertIn("倒数8: line3", allof, "单独的 \\r 也算行尾")

    def test_huge_path_crlf_split_across_blocks_and_chinese(self):
        # \r\n 恰好跨在 64KB 块边界上（\r 在前一块末尾、\n 在后一块开头）：仍认成一个行尾
        data = b"A\r\n" + b"y" * 65535
        p = self.write("edge.log", data)
        with mock.patch.object(tools, "_LINES_COUNT_TOTAL_CAP", 0), mock.patch.object(fileread, "_page", return_value=100000):
            out = tools.tool_read_file({"path": str(p), "lines": "-2"})
        self.assertIn("全文共 2 行", out)
        self.assertIn("倒数2: A", out)
        g = self.write("gbk.log", "第一行\n错误：连接超时\n最后一行\n".encode("gb18030"))
        with mock.patch.object(tools, "_LINES_COUNT_TOTAL_CAP", 0):
            gout = tools.tool_read_file({"path": str(g), "lines": "-2"})
        self.assertIn("倒数2: 错误：连接超时", gout, "中文 GBK 日志倒着读也不乱码")

    def test_utf16_goes_forward_even_when_huge(self):
        p = self.write("u16.log", "甲\r\n乙\r\n丙\r\n".encode("utf-16"))
        with mock.patch.object(tools, "_LINES_COUNT_TOTAL_CAP", 0):
            out = tools.tool_read_file({"path": str(p), "lines": "-2"})
        self.assertIn("第 2-3 行（共 3 行", out, "UTF-16 的行尾字节会混进字符里，不能倒着按字节找——照正向读")
        self.assertIn("3: 丙", out)


class TestSearchFilters(_TmpRoot):
    def test_since_only_recent_files(self):
        old = self.write("old.log", "ERROR 旧的\n")
        self.write("new.log", "ERROR 新的\n")
        t = time.time() - 3 * 86400
        os.utime(old, (t, t))
        out = tools.tool_search_files({"query": "ERROR", "path": ".", "since": "24h"})
        self.assertIn("new.log", out)
        self.assertNotIn("old.log", out)
        self.assertIn("按改动时间没搜的有 1 个", out, "如实说筛掉了几个")
        out2 = tools.tool_search_files({"query": "ERROR", "path": ".", "until": "2天"})
        self.assertIn("old.log", out2)
        self.assertNotIn("new.log", out2)

    def test_absolute_date_and_bad_time(self):
        p = self.write("d.log", "WARN 盘满\n")
        ts = time.mktime(time.strptime("2026-09-20 10:00", "%Y-%m-%d %H:%M"))
        os.utime(p, (ts, ts))
        self.assertIn("d.log", tools.tool_search_files({"query": "WARN", "path": ".", "since": "2026-09-20", "until": "2026-09-20"}),
                      "只写日期：since 从当天零点、until 到当天最后一刻")
        self.assertIn("没搜到", tools.tool_search_files({"query": "WARN", "path": ".", "since": "2026-09-21"}))
        self.assertIn("时间写法认不出", tools.tool_search_files({"query": "WARN", "path": ".", "since": "上周三"}))
        self.assertIn("比 until 还晚", tools.tool_search_files({"query": "WARN", "path": ".", "since": "1h", "until": "3天"}))

    def test_regex_finds_mobile_numbers(self):
        self.write("leads.txt", "张总 13812345678\n座机 0510-1234567\n编号 12345678901\n")
        out = tools.tool_search_files({"query": r"1[3-9]\d{9}", "path": ".", "regex": True})
        self.assertIn("正则「", out)
        self.assertIn("13812345678", out)
        self.assertNotIn("0510-1234567", out)
        self.assertNotIn("12345678901", out, "1 后面跟 2 不是手机号")

    def test_risky_or_broken_regex_is_refused_with_advice(self):
        self.write("x.txt", "aaaa\n")
        risky = tools.tool_search_files({"query": "(a+)+$", "path": ".", "regex": True})
        self.assertIn("可能让匹配卡住", risky)
        self.assertIn("{1,5}", risky, "给出能用的改法")
        self.assertIn("正则写法有误", tools.tool_search_files({"query": "([", "path": ".", "regex": True}))
        for ok in (r"(\d{1,3}\.){3}\d{1,3}", r"ERROR|WARN", r".*timeout.*ms", r"[^,]+,\d+"):
            self.assertFalse(fileread._regex_risky(ok), ok)
        for bad in (r"(a+)+", r"(\w+\s?)*x", r"(ab|cd)+z", r"(a*){20}"):
            self.assertTrue(fileread._regex_risky(bad), bad)

    def test_plain_search_unchanged_and_not_confused_with_regex(self):
        self.write("n.txt", "a.b 与 axb\n")
        plain = tools.tool_search_files({"query": "a.b", "path": "."})
        self.assertTrue(plain.startswith("【搜「a.b」｜共命中 1 个文件、1 处"), plain[:60])
        # 同目录同词、目录没变：普通搜索复搜会短路；换成正则不许被当成同一次搜索短路掉
        rx = tools.tool_search_files({"query": "a.b", "path": ".", "regex": True})
        self.assertNotIn("刚在这个目录完整搜过", rx)
        self.assertIn("正则「a.b」", rx)
        again = tools.tool_search_files({"query": "a.b", "path": "."})
        self.assertIn("刚在这个目录完整搜过", again, "普通搜索的复搜短路照旧")


if __name__ == "__main__":
    unittest.main()
