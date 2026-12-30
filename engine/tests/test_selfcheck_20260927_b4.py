# -*- coding: utf-8 -*-
"""9/27 两份自检报告第四批（引擎侧）：
  ① 干活中途查知识库：「电话呢」这类短追问带上本轮上一次查的话（本机 F-15），回执写明按什么查的；换一轮就不带；
  ② 按小节读：回执写明本节到此结束、下一节叫什么；本节没读完写明本节多少字；不按小节读的续读提示逐字节照旧（云端 F-13）；
  ③ 跑命令常见报错配一句人话（找不到文件 / 没有这个命令 / 没有权限）；认不出的一个字不加（本机 F-20）；
  ④ 计划回执写明哪一步是系统追加的；交付对账表里比来源多出来的不再劝「补齐」（本机 F-20）。"""
import http.server
import json
import os
import threading
import unittest

from owlagent_engine import tools  # 先导 tools（真实加载顺序）
from owlagent_engine import cmdtools, kbsearch


def _serve(handler_state):
    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0) or 0)) or b"{}")
            handler_state["calls"].append((self.path, body))
            out = handler_state["reply"](self.path, body)
            data = json.dumps(out).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class _KbBase(unittest.TestCase):
    def setUp(self):
        self.state = {"calls": [], "reply": lambda p, b: {}}
        self.srv = _serve(self.state)
        self._saved = {k: os.environ.get(k) for k in ("OWLAGENT_INTERNAL_TOKEN", "OWLAGENT_PORT")}
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "t"
        os.environ["OWLAGENT_PORT"] = str(self.srv.server_address[1])
        self._grant = kbsearch._KB_GRANT
        kbsearch.set_kb_grant("grant-1")
        kbsearch._LAST_QUERY.update(grant="", q="")

    def tearDown(self):
        kbsearch.set_kb_grant(self._grant)
        kbsearch._LAST_QUERY.update(grant="", q="")
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.srv.shutdown()
        self.srv.server_close()


class TestShortFollowUp(_KbBase):
    def _reply(self, path, body):
        q = body.get("query")
        prev = body.get("prev")
        used = (prev + " " + q) if prev and len(q) <= 6 else q
        out = {"block": "〔资料〕" + used, "items": [{"entryId": "e1", "ref": "星槐集团知识库", "source": "kb-own"}], "truncated": False}
        if used != q:
            out["expanded"] = used
        return out

    def test_follow_up_carries_previous_query_and_says_so(self):
        self.state["reply"] = self._reply
        first = tools.tool_search_knowledge({"query": "星槐集团总部在哪"})
        self.assertNotIn("prev", self.state["calls"][0][1], "第一问没有上一句")
        self.assertNotIn("按「", first)
        second = tools.tool_search_knowledge({"query": "电话呢"})
        self.assertEqual(self.state["calls"][1][1].get("prev"), "星槐集团总部在哪")
        self.assertTrue(second.startswith("（这句很短，已连着本轮上一次查的话，按「星槐集团总部在哪 电话呢」查的）"), second[:60])

    def test_new_round_does_not_carry_over(self):
        self.state["reply"] = self._reply
        tools.tool_search_knowledge({"query": "星槐集团总部在哪"})
        kbsearch.set_kb_grant("grant-2")  # 新一轮：检索票换了
        tools.tool_search_knowledge({"query": "电话呢"})
        self.assertNotIn("prev", self.state["calls"][1][1])

    def test_nothing_found_uses_expanded_query_in_message(self):
        self.state["reply"] = lambda p, b: {"block": "", "items": [], "expanded": "星槐集团总部在哪 邮箱呢"} if b.get("prev") else {"block": "x", "items": [{"entryId": "e"}]}
        tools.tool_search_knowledge({"query": "星槐集团总部在哪"})
        out = tools.tool_search_knowledge({"query": "邮箱呢"})
        self.assertIn("没有查到与「星槐集团总部在哪 邮箱呢」相关的资料", out)


class TestSectionTail(_KbBase):
    def _read(self, reply):
        self.state["reply"] = lambda p, b: reply
        return tools.tool_read_knowledge_entry({"entry_id": "e1", "heading": "开场白"})

    def test_section_end_named(self):
        out = self._read({"title": "话术库", "total": 5000, "offset": 20, "text": "## 开场白\n正文", "next": 1620,
                          "heading": {"found": True, "byHeading": True, "title": "开场白"},
                          "section": {"chars": 1600, "ended": True, "nextTitle": "异议处理"}})
        self.assertIn("本节到此结束，共 1600 字；下一节是「异议处理」", out)
        self.assertIn("heading=「异议处理」", out)

    def test_section_not_finished(self):
        out = self._read({"title": "话术库", "total": 50000, "offset": 20, "text": "正文", "next": 12020,
                          "heading": {"found": True, "byHeading": True, "title": "开场白"}, "section": {"chars": 30000, "ended": False}})
        self.assertIn("offset=12020)——本节共 30000 字，这一段还没读完）", out)

    def test_plain_read_tail_unchanged(self):
        self.state["reply"] = lambda p, b: {"title": "话术库", "total": 50000, "offset": 0, "text": "正文", "next": 12000}
        out = tools.tool_read_knowledge_entry({"entry_id": "e1"})
        self.assertTrue(out.endswith("（后面还有：要接着读就再调一次 read_knowledge_entry(entry_id=e1, offset=12000)）"), out[-80:])


class TestCommandErrorNotes(unittest.TestCase):
    def test_common_errors_get_a_plain_sentence(self):
        cases = [
            ("", "python: can't open file 'D:\\\\x\\\\a.py': [Errno 2] No such file or directory", "找不到命令里写的某个文件或目录"),
            ("", "'ffmpegx' 不是内部或外部命令，也不是可运行的程序", "这台电脑上没有这个命令"),
            ("", "PermissionError: [Errno 13] Permission denied: 'out.xlsx'", "没有权限"),
        ]
        for out, err, want in cases:
            notes = cmdtools._cmd_err_notes(out, err)
            self.assertEqual(len(notes), 1, err)
            self.assertIn(want, notes[0][0])
        self.assertEqual(cmdtools._cmd_err_notes("ok", "SyntaxError: invalid syntax"), [], "认不出的一个字不加")


class TestCommandErrorWiring(unittest.TestCase):
    """真跑一条不存在的命令：回执与终端卡都带上那句人话（接线在跑命令的出口，不只是那张对照表）。"""

    def setUp(self):
        import tempfile
        from unittest import mock

        self._tmp = tempfile.mkdtemp(prefix="oa_b4_cmd_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()
        self._old = (tools._LAST_CWD, dict(tools._LAST_CWD_BY_ROOT))
        tools._LAST_CWD = ""
        tools._LAST_CWD_BY_ROOT.clear()

    def tearDown(self):
        import shutil

        tools._LAST_CWD = self._old[0]
        tools._LAST_CWD_BY_ROOT.clear()
        tools._LAST_CWD_BY_ROOT.update(self._old[1])
        self._env.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_missing_command_explained_in_receipt_and_card(self):
        out = tools._run_shell("owl_no_such_cmd_zz9", {})
        text, ev = out["text"], (out.get("side") or {}).get("shell") or {}
        self.assertIn("这台电脑上没有这个命令", text)
        self.assertIn("这台电脑上没有这个命令", ev.get("hint", ""))
        ok = tools._run_shell("exit 0", {})
        self.assertNotIn("hint", (ok.get("side") or {}).get("shell") or {}, "成功的命令不带说明")


class TestPlanAndReconcileReceipts(unittest.TestCase):
    def setUp(self):
        import tempfile
        from unittest import mock

        self._plan = list(tools._CODING_PLAN or [])
        tools._CODING_PLAN = []
        self._tmp = tempfile.mkdtemp(prefix="oa_b4_plan_")
        self._env = mock.patch.dict(os.environ, {"OWLAGENT_FS_ROOT": self._tmp})
        self._env.start()

    def tearDown(self):
        import shutil

        tools._CODING_PLAN = self._plan
        self._env.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_plan_receipt_names_the_appended_step(self):
        out = tools.tool_coding_plan({"action": "set", "kind": "office", "steps": ["整理资料", "出一份 Word"]})
        self.assertIn("计划已挂出（3 步", out)
        self.assertIn("你列了 2 步，系统在最后追加了一步「校验成果", out)
        tools._CODING_PLAN = []
        out2 = tools.tool_coding_plan({"action": "set", "kind": "office", "steps": ["整理资料", "出一份 Word", "读回核对成品"]})
        self.assertNotIn("系统在最后追加", out2)

    def test_more_rows_than_sources_is_not_called_missing(self):
        hint, pref = tools._USER_FORMAT_HINT, tools._DELIVERY_PREF
        tools._USER_FORMAT_HINT = None
        tools._DELIVERY_PREF = None
        try:
            table = "| 公司 | 手机 |\n| --- | --- |\n" + "".join("| 公司%d | 138%08d |\n" % (i, i) for i in range(45))
            out = tools.tool_make_document({"title": "线索表", "format": "xlsx", "content": table, "source_count": 16})
        finally:
            tools._USER_FORMAT_HINT, tools._DELIVERY_PREF = hint, pref
        text = out["text"] if isinstance(out, dict) else out
        self.assertIn("来源 16 条 → 表内 45 行·**多出 29 行**", text)
        self.assertIn("一对多展开", text)
        self.assertNotIn("补齐后再出一次", text)


class TestDryRunNoDoublePeriod(unittest.TestCase):
    """试运行回执里几条拒绝原因拼在一起时不再出现「。。」（本机 F-17：改图试运行回执结尾双句号）。"""

    def test_blockers_joined_without_double_period(self):
        old = tools._IMAGE_GEN
        tools._IMAGE_GEN = {"type": "openai", "baseURL": "https://api.minimaxi.com/v1", "apiKey": "k", "model": "image-01"}
        try:
            out = tools.paid_dry_run("edit_image", {"prompt": "换个背景"})
        finally:
            tools._IMAGE_GEN = old
        text = out if isinstance(out, str) else str(out.get("text", ""))
        self.assertIn("按现在的配置真调会被当场拒掉", text)
        self.assertNotIn("。。", text)


if __name__ == "__main__":
    unittest.main()
