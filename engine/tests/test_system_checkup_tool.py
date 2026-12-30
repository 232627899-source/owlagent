# -*- coding: utf-8 -*-
"""系统体检工具（2026-09-27·自检提示词第二版）——引擎这一侧：
① 只有后端下发了体检的票（只给管理员）才出现在工具清单里；每轮重设，上一轮的票带不进这一轮；
② 调后端时带内部令牌与票、带本轮作业号；后端回的文字原样交给模型；后端拒绝 / 连不上都如实说；
③ 技能引用的判句与后端同一份语料（建技能那一刻引擎查、体检时后端查）。"""
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

from owlagent_engine import tools  # noqa: F401  先导 tools（真实加载顺序）
from owlagent_engine import checkuptool, roundreset, sidetools

_CORPUS = os.path.join(os.path.dirname(__file__), "fixtures", "skill_foreign_refs_corpus.json")
_KIND_WORDS = {"tools": "别家的工具名", "unknown": "这里没有的工具", "ordinal": "这类编号", "place": "这类相对位置", "path": "找不到的路径"}


def _names():
    return [s["function"]["name"] for s in tools.tool_specs_openai()]


class TestGate(unittest.TestCase):
    def tearDown(self):
        checkuptool.set_checkup_grant(None)

    def test_only_with_grant_and_reset_each_round(self):
        checkuptool.set_checkup_grant(None)
        self.assertNotIn("system_checkup", _names(), "没票（非管理员 / 外部通道 / 定时任务 / 子代理）就不出现")
        checkuptool.set_checkup_grant("g" * 48)
        self.assertIn("system_checkup", _names())
        roundreset.reset_round_state()
        self.assertNotIn("system_checkup", _names(), "上一轮（管理员）的票带不进这一轮")

    def test_schema_teaches_parts(self):
        spec = tools.TOOLS["system_checkup"]
        self.assertFalse(spec["side_effect"])
        self.assertEqual(spec["parameters"]["properties"]["part"]["enum"], ["all", "version", "health", "logs", "sessions", "models", "data"])
        for w in ("只读", "管理员", "最近修了什么", "按约定只计数不展开"):
            self.assertIn(w, spec["description"])


class _Handler(BaseHTTPRequestHandler):
    seen = {}
    status = 200
    body = {"text": "【运行状况】已就绪"}

    def do_POST(self):  # noqa: N802
        n = int(self.headers.get("content-length") or 0)
        _Handler.seen = {"path": self.path, "token": self.headers.get("x-owlagent-internal"), "body": json.loads(self.rfile.read(n) or b"{}")}
        data = json.dumps(_Handler.body, ensure_ascii=False).encode("utf-8")
        self.send_response(_Handler.status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


class TestCall(unittest.TestCase):
    def setUp(self):
        self.srv = HTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.env = mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": "tok-test", "OWLAGENT_PORT": str(self.srv.server_address[1])})
        self.env.start()
        self._job = tools._JOB_ID
        tools._JOB_ID = "JOB-1"
        checkuptool.set_checkup_grant("g" * 48)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.env.stop()
        tools._JOB_ID = self._job
        checkuptool.set_checkup_grant(None)
        _Handler.status, _Handler.body = 200, {"text": "【运行状况】已就绪"}

    def test_passes_token_grant_job_and_returns_text(self):
        out, side = tools.run_tool("system_checkup", {"part": "health", "days": 99})
        self.assertEqual(out, "【运行状况】已就绪")
        self.assertEqual(side, {})
        self.assertEqual(_Handler.seen["path"], "/api/selfcheck-internal/checkup")
        self.assertEqual(_Handler.seen["token"], "tok-test")
        self.assertEqual(_Handler.seen["body"], {"grant": "g" * 48, "part": "health", "days": 14, "jobId": "JOB-1"})

    def test_refusal_and_no_token_said_plainly(self):
        _Handler.status, _Handler.body = 403, {"error": "系统体检只给管理员用"}
        out, _ = tools.run_tool("system_checkup", {})
        self.assertIn("后端回了 403：系统体检只给管理员用", out)
        with mock.patch.dict(os.environ, {"OWLAGENT_INTERNAL_TOKEN": ""}):
            out2 = checkuptool.tool_system_checkup({})
        self.assertIn("用不了", out2)
        self.assertIn("运行日志", out2, "给出替代办法")


class TestForeignRefsCorpus(unittest.TestCase):
    def test_same_corpus_as_backend(self):
        with open(_CORPUS, encoding="utf-8") as f:
            cases = json.load(f)["cases"]
        self.assertGreaterEqual(len(cases), 5)
        for c in cases:
            joined = "；".join(sidetools.skill_foreign_refs(c["text"]))
            got = [k for k, w in _KIND_WORDS.items() if w in joined]
            self.assertEqual(got, c["kinds"], c["text"])


if __name__ == "__main__":
    unittest.main()
