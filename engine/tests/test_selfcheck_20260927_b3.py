# -*- coding: utf-8 -*-
"""9/27 两份自检报告第三批（引擎）：
  ① RPA「打开网页并读正文」真兑现：打开后顺带读出页面文字；下一步拿到整段回执（步骤记录照旧只留前 200 字）；
     等待 / 校验步冲不掉 ${page_text}；核对失败点明核对的是什么、「常见原因」按失败那一步的类型说（本机 F-08 / 云端 F-20）；
  ② 读文件认文件头：扩展名和内容对不上时按真实类型读、回执注明；PDF 的英文原始报错换成人话（本机 F-09）；
  ③ 搜文件跳过 git 工作副本（子模块照搜）、context 超上限写明按几行给（本机 F-07）；
  ④ 联网搜索：只收自然结果栏、手机版 / 电脑版同一页并条、末尾写明结果从哪来用了多久、限定词没对上 / 问政策没有官方来源时如实提醒；
     网页开头的字节序标记不进正文（云端 F-08 / F-19、本机 F-16）；
  ⑤ 子代理：冒充交付的句子（「请在上方下载卡片查看」）删掉并点名、开头英文过程话删掉，正文别的一字不动（本机 F-03）。"""
import http.server
import io
import json
import os
import shutil
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from owlagent_engine import tools  # 先导 tools（真实加载顺序）
from owlagent_engine import attachops, delegate, fileread, webtools
from owlagent_engine.rpa import actions, runner
from owlagent_engine import rpatools


def _text(out):
    return out.get("text", "") if isinstance(out, dict) else out


# ───────────────────────────── ① RPA ─────────────────────────────
def _serve_browser(page_text):
    class _H(http.server.BaseHTTPRequestHandler):
        def _json(self, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):  # noqa: N802
            if self.path.startswith("/api/browser/text"):
                self._json({"ok": True, "text": page_text})
            else:
                self.send_response(404)
                self.end_headers()

        def do_POST(self):  # noqa: N802
            self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
            if self.path.startswith("/api/browser/navigate"):
                self._json({"ok": True, "url": "https://example.org/price", "title": "饲料报价"})
            else:
                self._json({"ok": True})

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class TestBrowserOpenAndRead(unittest.TestCase):
    def _open(self, page_text, **extra):
        srv = _serve_browser(page_text)
        saved = {k: os.environ.get(k) for k in ("OWLAGENT_INTERNAL_TOKEN", "OWLAGENT_PORT")}
        delays = tools._BROWSER_READ_RETRY_DELAYS
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t"
        os.environ["OWLAGENT_PORT"] = str(srv.server_address[1])
        tools._BROWSER_READ_RETRY_DELAYS = (0.0,)
        try:
            return tools.tool_browser(dict({"action": "open", "url": "https://example.org/price"}, **extra))
        finally:
            tools._BROWSER_READ_RETRY_DELAYS = delays
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            srv.shutdown()
            srv.server_close()

    def test_open_with_read_returns_page_text(self):
        out = self._open("饲料报价表\n玉米 2650 元/吨", read=True)
        self.assertTrue(out.startswith("已打开：饲料报价（https://example.org/price）。\n\n"), out[:60])
        self.assertIn("饲料报价表\n玉米 2650 元/吨", out)
        self.assertIn("〖以下为读取到的网页内容", out, "页面正文照旧夹在资料边界里")

    def test_open_without_read_is_byte_identical(self):
        self.assertEqual(self._open("随便"), "已打开：饲料报价（https://example.org/price）。接着可 action=read 读正文、action=scroll 翻页。")

    def test_open_with_read_but_blank_page_still_counts_as_opened(self):
        out = self._open("", read=True)
        self.assertTrue(out.startswith("已打开：饲料报价（https://example.org/price）。"))
        self.assertIn("暂时没读到文字", out)
        self.assertIsInstance(out, str, "读不到字不算打开失败")


class TestRpaCarriesFullPage(unittest.TestCase):
    LONG = "页头导航" * 60 + "\n饲料报价表\n玉米 2650 元/吨"  # 关键词在第 240 字之后

    def _flow(self, *steps):
        return {"id": "f1", "name": "核对报价", "steps": list(steps)}

    def _nav(self):
        return {"id": "s1", "kind": "browser.navigate", "risk": "low", "params": {"url": "https://example.org/price"},
                "success_check": {"not_empty": True}, "on_error": "abort"}

    def test_navigate_asks_browser_to_read(self):
        tool, args = actions.resolve_node(self._nav())
        self.assertEqual((tool, args.get("action"), args.get("read")), ("browser", "open", True))

    def test_next_step_gets_the_whole_page_and_record_stays_short(self):
        calls = []

        def fake(name, args):
            calls.append((name, args))
            return self.LONG, {}

        flow = self._flow(self._nav(), {"id": "s2", "kind": "assert.text", "risk": "low", "params": {"expected": "饲料报价表"},
                                        "success_check": {"not_empty": True}, "on_error": "abort"})
        r = runner.run_flow(flow, run_tool_fn=fake)
        self.assertEqual(r.status, "succeeded", r.steps)
        self.assertLessEqual(len(r.steps[0].get("detail", "")), 200, "步骤记录照旧只留前 200 字")
        self.assertNotIn("output", r.steps[0], "整段回执不进运行账")

    def test_page_text_survives_waits(self):
        flow = self._flow(
            self._nav(),
            {"id": "s2", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.01}, "success_check": {"not_empty": True}},
            {"id": "s3", "kind": "assert.text", "risk": "low", "params": {"expected": "玉米 2650", "actual": "${page_text}"},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        )
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: (self.LONG, {}))
        self.assertEqual(r.status, "succeeded", r.steps)

    def test_assert_after_wait_explains_what_it_compared(self):
        flow = self._flow(
            self._nav(),
            {"id": "s2", "kind": "wait.timeout", "risk": "low", "params": {"seconds": 0.01}, "success_check": {"not_empty": True}},
            {"id": "s3", "kind": "assert.state", "risk": "low", "params": {"expected": "饲料报价"},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        )
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: (self.LONG, {}))
        self.assertEqual(r.status, "failed")
        detail = r.steps[-1]["detail"]
        self.assertIn("没写 actual，核对的是上一步的回执", detail)
        self.assertIn("${page_text}", detail)
        receipt = rpatools._rpa_run_receipt(r, flow)
        self.assertIn("核对的对象不对", receipt)
        self.assertNotIn("定位器失效", receipt, "核对步失败不再把人引去查定位器")

    def test_explicit_actual_failure_says_nothing_extra(self):
        r = runner._exec_builtin({"kind": "assert.text", "params": {"expected": "甲", "actual": "乙"}}, {"last_output": "x"})
        self.assertEqual(r["detail"], "校验失败：期望「甲」实际「乙」")

    def test_fail_hint_by_kind(self):
        self.assertIn("定位器失效", rpatools._rpa_fail_hint([{"kind": "browser.click", "status": "failed"}]))
        self.assertIn("等的条件一直没满足", rpatools._rpa_fail_hint([{"kind": "wait.condition", "status": "failed"}]))


# ───────────────────────────── ② 读文件认文件头 ─────────────────────────────
class TestSniffRealType(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_sniff_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        tools._READ_SERVED.clear()

    def tearDown(self):
        tools._READ_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _docx(self, name, text):
        import docx

        d = docx.Document()
        d.add_paragraph(text)
        p = Path(self.tmp, name)
        d.save(str(p))
        return p

    def test_word_named_pdf_is_read_as_word(self):
        self._docx("报价单.pdf", "这是 Word 里的正文：玉米 2650 元")
        out = _text(tools.tool_read_file({"path": "报价单.pdf"}))
        self.assertIn("玉米 2650 元", out)
        self.assertIn("扩展名是 .pdf，按文件头看其实是Word 文档", out)

    def test_zip_named_txt_lists_contents(self):
        p = Path(self.tmp, "资料.txt")
        with zipfile.ZipFile(p, "w") as z:
            z.writestr("清单.csv", "a,b\n")
        out = _text(tools.tool_read_file({"path": "资料.txt"}))
        self.assertIn("扩展名是 .txt，按文件头看其实是压缩包", out)
        self.assertIn("清单.csv", out)

    def test_png_named_txt_goes_to_image_reading(self):
        Path(self.tmp, "截图.txt").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64)
        out = _text(tools.tool_read_file({"path": "截图.txt"}))
        self.assertNotIn("二进制文件", out, "不再一句「二进制、不便读取」打发")
        self.assertIn("图片", out)

    def test_matching_extension_unchanged(self):
        self._docx("正常.docx", "正常的正文")
        out = _text(tools.tool_read_file({"path": "正常.docx"}))
        self.assertIn("正常的正文", out)
        self.assertNotIn("按文件头看其实是", out)
        self.assertIsNone(fileread._sniff_real_ext(Path(self.tmp, "正常.docx"), "docm"), "带宏的变体算同一家")

    def test_pdf_errors_in_plain_chinese(self):
        for msg in ("No /Root object! - Is this really a PDF?", "EOF marker not found"):
            cn = attachops._office_err_cn(Exception(msg))
            self.assertIn("不是一份完整的 PDF", cn)
            self.assertNotIn("Root", cn)


# ───────────────────────────── ③ 搜文件跳过工作副本 ─────────────────────────────
class TestSearchSkipsWorktrees(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_search_wt_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self.tmp})
        self._env.start()
        files = {
            "engine/真源.py": "不便读取文字\n",
            "wt-甲/engine/真源.py": "不便读取文字\n",
            "vendor-sub/lib.py": "不便读取文字\n",
        }
        for rel, text in files.items():
            p = Path(self.tmp, rel)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        Path(self.tmp, "wt-甲", ".git").write_text("gitdir: D:/x/owlagent/.git/worktrees/wt-甲\n", encoding="utf-8")
        Path(self.tmp, "vendor-sub", ".git").write_text("gitdir: ../.git/modules/vendor-sub\n", encoding="utf-8")
        tools._SEARCH_SERVED.clear()

    def tearDown(self):
        tools._SEARCH_SERVED.clear()
        self._env.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_worktree_copies_skipped_and_named_submodule_kept(self):
        out = _text(tools.tool_search_files({"query": "不便读取文字", "path": self.tmp}))
        self.assertIn("engine", out)
        self.assertIn("lib.py", out, "子模块是别的项目，照搜")
        self.assertIn("已略过 1 份代码工作副本：wt-甲", out)
        self.assertNotIn("wt-甲" + os.sep + "engine", out)

    def test_include_all_searches_copies_too(self):
        out = _text(tools.tool_search_files({"query": "不便读取文字", "path": self.tmp, "include_all": True}))
        self.assertIn("wt-甲", out)
        self.assertNotIn("已略过 1 份代码工作副本", out)

    def test_context_over_limit_is_told(self):
        out = _text(tools.tool_search_files({"query": "不便读取文字", "path": self.tmp, "context": 25}))
        self.assertIn("最多带 10 行，你要的 25 行已按 10 行给", out)


# ───────────────────────────── ④ 联网搜索 / 网页抓取 ─────────────────────────────
BING_WITH_CARD = """<html><body>
<div class="b_entityTP"><h2><a href="https://baike.example.com/yumi">玉米_百科</a></h2></div>
<ol id="b_results">
<li class="b_algo"><h2><a href="https://www.feed.example.com/news/1">今日豆粕玉米行情</a></h2><div class="b_caption"><p>玉米 豆粕 今日报价……</p></div></li>
<li class="b_algo"><h2><a href="https://m.feed.example.com/news/1">今日豆粕玉米行情（手机版）</a></h2><div class="b_caption"><p>玉米 豆粕 今日报价……</p></div></li>
</ol></body></html>"""


class TestWebSearch(unittest.TestCase):
    def test_parser_keeps_only_organic_results_when_it_can(self):
        p = tools._BingResultParser()
        p.feed(BING_WITH_CARD)
        p.flush()
        self.assertEqual(len(p.results), 3, "全收那一份照旧（认不出自然结果栏时用它）")
        self.assertEqual([r["url"] for r in p.algo_results], ["https://www.feed.example.com/news/1", "https://m.feed.example.com/news/1"])
        self.assertNotIn("_algo", p.results[0])

    def test_mobile_and_desktop_same_page_merge(self):
        merged = webtools._merge_reposts([
            {"url": "https://www.feed.example.com/news/1", "title": "甲", "snippet": "一"},
            {"url": "https://m.feed.example.com/news/1/", "title": "乙", "snippet": "二"},
            {"url": "https://www.feed.example.com/news/2", "title": "丙", "snippet": "三"},
        ])
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[0][1], ["https://m.feed.example.com/news/1/"], "手机版链接挂在电脑版那条下面、一条不丢")

    def test_notes_say_source_and_warn_on_unrelated_results(self):
        rs = [{"url": "https://baike.example.com/yumi", "title": "玉米_百科", "snippet": "玉米是一种作物"}]
        notes = webtools._search_notes("玉米 豆粕 行情 今日报价", rs, "bing_cn", 1.23, False)
        self.assertIn("〔这批结果来自：国内直连的搜索引擎 · 用时 1.2 秒〕", notes)
        self.assertIn("几乎只对上了查询里的一个词", notes)
        ok = [{"url": "https://a.example/x", "title": "玉米 豆粕 行情", "snippet": "今日报价"}]
        self.assertNotIn("几乎只对上", webtools._search_notes("玉米 豆粕 行情 今日报价", ok, "bing_cn", 0.5, False))
        fb = webtools._search_notes("随便", ok, "bing_cn", 0.5, True)
        self.assertIn("后备引擎", fb)

    def test_policy_query_without_gov_source_hints_site(self):
        rs = [{"url": "https://news.example.com/a", "title": "水产饲料政策解读", "snippet": ""}]
        self.assertIn("site:gov.cn", webtools._search_notes("2026 水产饲料 政策", rs, "bing_cn", 1, False))
        gov = [{"url": "https://www.moa.gov.cn/a", "title": "通知", "snippet": ""}]
        self.assertNotIn("site:gov.cn", webtools._search_notes("2026 水产饲料 政策", gov, "bing_cn", 1, False))

    def test_tool_web_search_appends_source_line(self):
        def fake(q, timeout=12):
            return [{"url": "https://a.example/x", "title": "标题", "snippet": "摘要"}]

        with mock.patch.object(tools, "_web_search_engines", return_value=[("bing_cn", fake)]):
            out = tools.tool_web_search({"query": "随便搜"})
        self.assertIn("〔这批结果来自：国内直连的搜索引擎 · 用时", out)
        tools.pop_pending_sources()


class TestWebFetchBom(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="owlagent-bom-")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()
        self._orig = (tools._safe_web_opener, tools.is_safe_url)
        tools.is_safe_url = lambda u: True

    def tearDown(self):
        tools._safe_web_opener, tools.is_safe_url = self._orig
        tools.pop_pending_sources()
        self._env.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_leading_bom_not_in_text(self):
        html = chr(0xFEFF) + "<html><body><p>正文一段。</p></body></html>"

        class _Resp(io.BytesIO):
            headers = {"Content-Type": "text/html; charset=utf-8"}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class _Opener:
            def open(self, req, timeout=None):
                return _Resp(html.encode("utf-8"))

        tools._safe_web_opener = lambda u: _Opener()
        out = tools.tool_web_fetch({"url": "https://example.org/bom"})
        self.assertNotIn(chr(0xFEFF), out)
        self.assertEqual(out, tools._wrap_external("正文一段。", "网页"))


# ───────────────────────────── ⑤ 子代理 ─────────────────────────────
class TestSubtaskScrub(unittest.TestCase):
    def test_fake_delivery_sentence_removed_rest_untouched(self):
        text = "## 结论\n该文件已发布，要求各地落实。\n共三处错别字。文档已生成（Word），请在上方下载卡片查看。"
        out, n_fake, n_eng = delegate._scrub_subtask_text(text)
        self.assertEqual((n_fake, n_eng), (1, 0))
        self.assertIn("该文件已发布，要求各地落实。", out, "正文里讲事实的句子不碰")
        self.assertIn("共三处错别字。", out)
        self.assertNotIn("下载卡片", out)

    def test_leading_english_process_line_removed_only_for_chinese_body(self):
        text = "Two file names have typos, so I'll read the closest matching files.\n\n## 结果\n读到三份文件。"
        out, n_fake, n_eng = delegate._scrub_subtask_text(text)
        self.assertEqual((n_fake, n_eng), (0, 1))
        self.assertTrue(out.startswith("## 结果"))
        en = "Let me summarize the findings.\nThe market grew 5% this year."
        self.assertEqual(delegate._scrub_subtask_text(en), (en, 0, 0), "正文本就是英文：一个字不动")

    def test_delegate_receipt_names_the_scrubbed_subtask(self):
        old = tools._CHAT_PROVIDERS
        tools._CHAT_PROVIDERS = [{"type": "openai", "baseURL": "http://test", "apiKey": "k", "model": "m"}]

        def fake_run(providers, prompt, timeout, on_status=None, workspace=None, **_):
            return ("## 要点\n三处错别字。文档已生成（Word），请在上方下载卡片查看。", None)

        try:
            with mock.patch.object(tools, "_run_delegate_subtask", side_effect=fake_run):
                out = tools.tool_delegate_task({"tasks": [{"title": "错别字", "prompt": "找错别字"}]})
        finally:
            tools._CHAT_PROVIDERS = old
        self.assertIn("三处错别字。", out)
        self.assertNotIn("下载卡片", out)
        self.assertIn("子任务「错别字」自称生成了文件", out)


if __name__ == "__main__":
    unittest.main()
