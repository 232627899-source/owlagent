"""常驻进程协议、工作区隔离与异常退出。"""
import io
import os
import sys
import unittest
from unittest.mock import patch

from owlagent_engine import cli_chat


class TestServeRecovery(unittest.TestCase):
    def test_bad_request_then_valid_request(self):
        stream = io.StringIO(
            'null\n["x"]\n0\n{bad\n'
            '{"_env":{"OWLAGENT_FS_ROOT":"fixture-a"}}\n'
            '{"value":2}\n'
        )
        roots, events = [], []

        def process(req):
            roots.append(os.getenv("OWLAGENT_FS_ROOT"))
            if not req.get("value"):
                raise RuntimeError("single round failure")

        with patch.dict(os.environ), patch.object(sys, "stdin", stream), \
                patch.object(cli_chat, "_emit", events.append), \
                patch.object(cli_chat, "run_chat_payload", process):
            cli_chat.cmd_chat_serve(None)

        self.assertEqual(roots, ["fixture-a", None])
        self.assertEqual([e["type"] for e in events], ["worker_ready"] + ["error", "job_done"] * 5 + ["job_done"])

    def test_fatal_exit_must_not_advertise_an_idle_worker(self):
        events = []
        with patch.object(sys, "stdin", io.StringIO("{}\n{}\n")), \
                patch.object(cli_chat, "_emit", events.append), \
                patch.object(cli_chat, "run_chat_payload", side_effect=SystemExit(75)) as run, \
                self.assertRaises(SystemExit) as stopped:
            cli_chat.cmd_chat_serve(None)

        self.assertEqual(stopped.exception.code, 75)
        self.assertEqual(run.call_count, 1)
        self.assertEqual(events, [{"type": "worker_ready"}])
