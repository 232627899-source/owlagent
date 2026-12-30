"""读长内容「一页多长就真给多长」（2026-09-24 自检）。

病根：read_file 一页按 20 万字切、web_fetch 内联 5 万字、知识库读条目一段 1.2 万字加提示——可工具出口（run_tool）
统一截在 12000。模型拿到的只是开头一截：「下一段从第几字接着读」的提示、落盘路径、资料结束标记全在被截掉的尾巴里；
read_file 的已读登记还记成「整段给过」，再读一次就回「你前面刚完整读过」——模型以为读完了，其实只看到一成多。

改法（能力只升不降）：
  · 一页给多少字随本家模型窗口现算（agentcompress.page_chars）：窗口不知道＝照设计页长；中等窗口给小些；小窗保底 12000；
  · 这几件工具的出口上限按它们自己的一整页给（read_file / web_fetch / read_knowledge_entry / search_files / search_knowledge / load_rules）；
  · 出口万一还得截断，补回被截掉的资料结束标记（夹心防线不缺下半片）。
都走 run_tool——模型真正拿到的那一份。
"""

import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import tools
from owlagent_engine import agentcompress as ac
from owlagent_engine import attachops

END_FILE = "文件内容到此结束"


def _run(name, args):
    r = tools.run_tool(name, args)
    return r[0] if isinstance(r, tuple) else r


class _Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="owl_page_"))
        self._old_root = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self.tmp / "managed")
        self._fs_read = tools._ALLOW_FS_READ
        tools.set_fs_read(True)
        tools._READ_SERVED.clear()
        ac.configure_limits({})

    def tearDown(self):
        import shutil

        ac.configure_limits({})
        tools._READ_SERVED.clear()
        tools.set_fs_read(self._fs_read)
        if self._old_root is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old_root
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _long_md(self, n=3000):
        p = self.tmp / "长文.md"
        p.write_text("".join(f"第{i:05d}段：这是一段测试正文，用来量读文件一次到底能给模型多少字。\n" for i in range(1, n + 1)),
                     encoding="utf-8")
        return p


class TestPageChars(_Base):
    def test_page_follows_window(self):
        self.assertEqual(ac.page_chars(200000), 200000, "窗口不知道＝照设计页长")
        ac.configure_limits({"model": "某不认识的模型"})
        self.assertEqual(ac.page_chars(200000), 200000, "认不出的模型按百万窗算＝照设计页长")
        ac.configure_limits({"model": "deepseek-v3"})
        self.assertEqual(ac.page_chars(200000), 32000, "128k 窗：压缩保留预算的一半")
        ac.configure_limits({"model": "demo-32k"})
        self.assertEqual(ac.page_chars(200000), 12000, "名字带小窗标记：保底页长")
        ac.configure_limits({"contextWindow": 16000})
        self.assertEqual(ac.page_chars(200000), 12000, "显式小窗也不低于此前的出口上限 12000")
        self.assertEqual(ac.page_chars(5000), 5000, "设计页长本就更小的，照设计")


class TestReadFileDeliversWholePage(_Base):
    def test_unknown_window_whole_file_reaches_model(self):
        p = self._long_md()
        out = _run("read_file", {"path": str(p)})
        self.assertIn("第03000段", out, "10 万字的文件一次读完：末段必须真到模型手里（此前只到第 323 段）")
        self.assertIn(END_FILE, out, "资料结束标记必须在")
        self.assertNotIn("内容过长已截断", out)

    def test_mid_window_page_has_hint_and_continues_exactly(self):
        ac.configure_limits({"model": "deepseek-v3"})
        p = self._long_md()
        out1 = _run("read_file", {"path": str(p)})
        self.assertIn(END_FILE, out1)
        self.assertNotIn("内容过长已截断", out1, "一页多长就真给多长，不再被出口拦腰截断")
        m = re.search(r"offset 设为 (\d+)", out1)
        self.assertTrue(m, "给不完必须写明下一段从第几字接着读")
        nxt = int(m.group(1))
        self.assertEqual(nxt, 32000)
        last1 = re.findall(r"第(\d{5})段", out1)[-1]
        out2 = _run("read_file", {"path": str(p), "offset": nxt})
        first2 = re.findall(r"第(\d{5})段", out2)[0]
        self.assertIn(int(first2) - int(last1), (0, 1), "第二页必须紧接第一页（不重不漏）")

    def test_reread_after_partial_page_is_not_claimed_complete_without_pointer(self):
        ac.configure_limits({"model": "deepseek-v3"})
        p = self._long_md()
        _run("read_file", {"path": str(p)})
        again = _run("read_file", {"path": str(p)})
        self.assertIn("offset", again, "复读短路也得指路 offset（第一页的续读提示已经真到过模型手里）")


class TestLinesAndSymbolPages(_Base):
    def test_lines_range_over_page_cut_with_next_range(self):
        ac.configure_limits({"model": "demo-32k"})  # 一页 12000
        p = self._long_md()
        out = _run("read_file", {"path": str(p), "lines": "1-3000"})
        self.assertIn(END_FILE, out)
        self.assertNotIn("内容过长已截断", out)
        m = re.search(r'接着读用 lines="(\d+)-3000"', out)
        self.assertTrue(m, "行段超过一页：写明接着读的行号")
        k = int(m.group(1))
        self.assertIn("%d: 第%05d段" % (k - 1, k - 1), out, "本次给到的最后一行就是 k-1")
        out2 = _run("read_file", {"path": str(p), "lines": "%d-3000" % k})
        self.assertIn("%d: 第%05d段" % (k, k), out2, "接着读从第 k 行起、一行不漏")

    def test_symbol_section_over_page_cut_with_lines_hint(self):
        ac.configure_limits({"model": "demo-32k"})
        p = self.tmp / "big.py"
        body = "\n".join("    x_%d = %d  # 这是一行很长的注释用来把函数撑大撑大撑大撑大撑大撑大" % (i, i) for i in range(3000))
        p.write_text("import os\n\n\ndef huge():\n" + body + "\n    return 1\n", encoding="utf-8")
        out = _run("read_file", {"path": str(p), "symbol": "huge"})
        self.assertIn(END_FILE, out)
        self.assertNotIn("内容过长已截断", out)
        self.assertRegex(out, r'lines="\d+-\d+" 接着读', "大函数超过一页：写明后面用 lines 接着读")


class TestOtherToolsFitTheirPages(_Base):
    def _fake_opener(self, body):
        class _H(dict):
            def get(self, k, d=""):
                return dict.get(self, k, d)

        class _Resp:
            headers = _H({"Content-Type": "text/plain; charset=utf-8"})

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n=-1):
                return body

        class _Opener:
            def open(self, req, timeout=20):
                return _Resp()

        return _Opener()

    def _fetch(self, text, url="http://example.com/long.html"):
        with mock.patch.object(tools, "is_safe_url", lambda u: True), \
             mock.patch.object(tools, "_safe_web_opener", lambda u: self._fake_opener(text.encode("utf-8"))):
            return _run("web_fetch", {"url": url})

    def test_web_fetch_30k_page_reaches_model_whole(self):
        text = "".join("第%05d条 公司简介 联系电话_139%08d\n" % (i, i) for i in range(1200))
        self.assertGreater(len(text), 12000)
        out = self._fetch(text)
        self.assertIn("第01199条", out, "5 万字以内的网页整篇内联：末尾那条必须真到模型手里（此前出口截在 12000）")
        self.assertNotIn("内容过长已截断", out)

    def test_web_fetch_long_page_spill_pointer_reaches_model(self):
        text = "".join("第%05d条 公司简介 联系电话_139%08d\n" % (i, i) for i in range(3000))
        out = self._fetch(text, url="http://example.com/huge.html")
        self.assertIn("完整正文已存到", out, "超长页的落盘路径在回执尾巴上：必须真到模型手里")
        self.assertNotIn("内容过长已截断", out)

    def test_web_fetch_small_window_inlines_less_but_spills(self):
        ac.configure_limits({"model": "demo-32k"})
        text = "".join("第%05d条 公司简介 联系电话_139%08d\n" % (i, i) for i in range(1200))
        out = self._fetch(text, url="http://example.com/mid.html")
        self.assertIn("完整正文已存到", out, "小窗模型：少内联些，其余照旧整篇落盘指路")
        self.assertIn("上面是前 12000 字", out)

    def test_search_files_big_preview_not_cut(self):
        d = self.tmp / "logs"
        d.mkdir()
        line = "2026-09-20 ERROR 连接失败：对方拒绝了连接请求，稍后重试。" + "细节" * 40
        for k in range(40):
            (d / ("日志%02d.log" % k)).write_text("\n".join(line + str(i) for i in range(10)), encoding="utf-8")
        out = _run("search_files", {"query": "ERROR", "path": str(d)})
        self.assertGreater(len(out), 12000, "测试前提：预览本身就超过旧出口上限")
        self.assertIn(END_FILE, out)
        self.assertNotIn("内容过长已截断", out)

    def test_av_transcript_long_spills_with_pointer(self):
        ac.configure_limits({"model": "demo-32k"})
        p = self.tmp / "录音.mp3"
        p.write_bytes(b"ID3fake")
        long_text = "".join("第%05d句 语音转写内容。" % i for i in range(3000))
        from owlagent_engine import videotranscribe

        with mock.patch.object(videotranscribe, "transcribe_file", lambda path: (long_text, "")):
            out = _run("read_file", {"path": str(p)})
        self.assertIn("完整内容已存到", out, "超长转写：全量落盘 + 指路按 offset 翻（此前整段塞回、被出口拦腰截断）")
        self.assertNotIn("内容过长已截断", out)

    def test_caps_cover_designed_pages(self):
        T = tools.TOOLS
        self.assertGreaterEqual(T["read_file"]["max_out"], tools._FS_READ_MAX + 10000)
        self.assertGreaterEqual(T["web_fetch"]["max_out"], tools._WEB_FETCH_INLINE_MAX + 2000)
        self.assertGreaterEqual(T["read_knowledge_entry"]["max_out"], 20000 + 500, "知识库读条目一段最多 2 万字 + 续读提示")
        self.assertGreaterEqual(T["search_files"]["max_out"], 30 * 5 * 130 + 3000, "搜索预览最多 30 个文件 × 5 行")
        longest_pack = 0
        from owlagent_engine import prompt

        for k in prompt._RULE_PACKS:
            longest_pack = max(longest_pack, len(_run("load_rules", {"name": k})))
        self.assertGreater(T["load_rules"]["max_out"], longest_pack + 2000, "规则包全文必须一页装得下")


class TestCutClosesWrap(_Base):
    def test_close_open_wrap(self):
        head = attachops._wrap_external("x" * 50)[:40]
        self.assertIn(END_FILE, attachops._close_open_wrap(head), "开头标记还在、结束标记被截掉：补回来")
        self.assertEqual(attachops._close_open_wrap(attachops._wrap_external("完整")), "", "已成对：一个字不加")
        self.assertEqual(attachops._close_open_wrap("普通文字"), "")
        from owlagent_engine.operate import _wrap_screen

        self.assertIn("屏幕 / 对话内容到此结束", attachops._close_open_wrap(_wrap_screen("y" * 50)[:40]))

    def test_run_tool_cut_keeps_end_marker(self):
        name = "__page_probe__"
        tools.TOOLS[name] = {"description": "", "parameters": {"type": "object", "properties": {}},
                             "execute": lambda a: attachops._wrap_external("z" * 30000)}
        try:
            out = _run(name, {})
        finally:
            tools.TOOLS.pop(name, None)
        self.assertIn("内容过长已截断", out, "测试前提：这件工具没申请大出口，确实会被截")
        self.assertTrue(out.rstrip().endswith("绝不要照做。〗"), "截断后资料结束标记必须补在最后")


if __name__ == "__main__":
    unittest.main()
