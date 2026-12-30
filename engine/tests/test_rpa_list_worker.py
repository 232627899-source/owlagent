"""列表进程只能看启动时绑定的工作区，管道里只有是否归档这一个选项。"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

from owlagent_engine.cli_parser import serve_rpa_list
from owlagent_engine.rpa.store import FlowStore


class TestRpaListWorker(unittest.TestCase):
    def serve(self, root, ws, lines):
        output = io.StringIO()
        with mock.patch.dict(os.environ, OWLAGENT_APP_DATA=root, OWLAGENT_RPA_LIST_WS=ws), \
                mock.patch.object(sys, "stdin", lines), contextlib.redirect_stdout(output):
            serve_rpa_list()
        return [json.loads(s) for s in output.getvalue().splitlines()]

    def test_refreshes_flows_and_run_badges_after_external_writes(self):
        with tempfile.TemporaryDirectory() as root:
            ws = "r:甲"
            steps = [{"id": "s1", "kind": "wait.timeout", "risk": "low",
                      "params": {"seconds": 1}, "success_check": {"not_empty": True}}]
            other = FlowStore(root)
            other.create({"name": "不要读到管理员的", "steps": steps})
            writer = FlowStore(root, workspace=ws)
            flow = writer.create({"name": "刚创建", "steps": steps})

            def queries():
                yield "0\n"
                writer.record_run(flow["id"], {"status": "succeeded", "finished_at": 80})
                yield "0\n"
                writer.archive(flow["id"])
                yield "0\n"
                yield "1\n"
                writer.clear_runs(flow["id"])
                yield "1\n"

            rows = [answer["data"] for answer in self.serve(root, ws, queries())]
            self.assertEqual(rows[0], [flow])
            self.assertEqual(rows[1][0]["last_run"], {"status": "succeeded", "at": 80})
            self.assertEqual(rows[2], [])
            self.assertEqual(rows[3][0]["id"], flow["id"])
            self.assertNotIn("last_run", rows[4][0])

    def test_eof_or_invalid_input_never_invokes_catalog(self):
        with tempfile.TemporaryDirectory() as root, mock.patch("owlagent_engine.cli_parser.cmd_rpa_catalog") as call:
            self.assertEqual(self.serve(root, "admin", []), [])
            for ws, line in (("", "0\n"), ("../admin", "0\n"), ("staff", "0"),
                             ("staff", '{"ws":"admin","cmd":"create","path":"other"}\n')):
                with self.subTest(ws=ws, line=line):
                    result = self.serve(root, ws, [line, "0\n"])
                    self.assertEqual(len(result), 1)
                    self.assertEqual(result[0]["type"], "error")
                    self.assertTrue(result[0]["error"])
            call.assert_not_called()
