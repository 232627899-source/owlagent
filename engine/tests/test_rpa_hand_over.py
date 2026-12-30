# -*- coding: utf-8 -*-
"""流程做好的文件：做完一步就写进交接目录，步骤行和结果行只带文件名；写不进去要说原因；复用上次结果的不重复交。
收文件的那一头在后端 rpa/outbox.ts，用例是 apps/backend/test/unit/rpa-run-output.test.ts。"""
import base64
import builtins
import errno
import json
import re
import threading
import unittest
from unittest import mock

from owlagent_engine import cli_parser, tools
from tests.test_rpa_resume_secret import _Case, _type_step

BIG = b"x" * 3_000_000


class TestHandOver(_Case):
    def setUp(self):
        super().setUp()
        self.fid = self.make(steps=[_type_step("甲", "one"), _type_step("乙", "two")])
        self.made = {"one": [{"type": "file", "name": "报价.pptx", "ext": "pptx", "mime": "m", "b64": base64.b64encode(BIG).decode()}]}

    def _execute(self, node, run_tool_fn=None):
        return {"status": "succeeded", "detail": "做好了", "outputs": self.made.get(node["id"], [])} if node["id"] in self.made else super()._execute(node)

    def run_flow(self):
        """返回 (各步骤行, 最后的结果)。"""
        done = self.rpa("run", id=self.fid)["data"]
        lines = [json.loads(x) for x in self.out.splitlines()]
        return [e["step"] for e in lines if e["type"] == "step"], done

    def box(self):
        d = self.root / "rpa" / "logs" / "outputs"
        return {p.name: p.read_bytes() for p in d.iterdir()} if d.exists() else {}

    def test_file_is_on_disk_before_the_step_is_reported(self):
        at_report = []
        real = cli_parser._rpa_emit

        def emit(obj):
            if obj["type"] == "step" and obj["step"].get("outputs"):
                at_report.append(self.box())
            real(obj)
        with mock.patch.object(cli_parser, "_rpa_emit", emit):
            steps, done = self.run_flow()
        [out] = steps[0]["outputs"]
        self.assertRegex(out["handoff"], re.compile(r"\A[0-9a-f]{32}\Z"))
        self.assertEqual({k: out[k] for k in ("type", "name", "ext", "mime")}, {"type": "file", "name": "报价.pptx", "ext": "pptx", "mime": "m"})
        self.assertEqual(at_report, [{out["handoff"]: BIG}], "报出这一步时文件已经写好：这之后引擎随时可能被结束")
        self.assertEqual(done["steps"][0]["outputs"], [out], "跑完的结果里是同一个文件名")
        self.assertLess(len(self.out), 10_000, "文件内容不能出现在输出里")
        # 随机 run_id 可能含有 b64 这三个字符。逐层核对字段名，并防止文件内容被换名存入日志。
        def check_fields(obj):
            self.assertNotIn("b64", obj.keys(), "日志中不能保存 b64 字段")

        inline = base64.b64encode(BIG).decode()
        logs = list((self.root / "rpa").rglob("*.json"))
        self.assertTrue(logs, "没有可检查的流程记录")
        for path in logs:
            with self.subTest(log=path.name):
                raw = path.read_text(encoding="utf-8")
                json.loads(raw, object_hook=check_fields)
                self.assertFalse(inline in raw, "日志中不能保存文件内容")

    def test_cannot_write(self):
        real = builtins.open

        def full(path, *a, **k):
            if "outputs" in str(path):
                real(path, *a, **k).close()
                raise OSError(errno.ENOSPC, "No space left on device")
            return real(path, *a, **k)
        with mock.patch.object(builtins, "open", full):
            steps, done = self.run_flow()
        [out] = steps[0]["outputs"]
        self.assertNotIn("handoff", out)
        self.assertRegex(out["lost"], "写文件没成功：No space left")
        self.assertEqual(done["status"], "succeeded", "这一步的活做完了，后面的照跑")
        self.assertEqual(self.box(), {}, "写了一半的不留着占地方")

    def test_reused_receipt_has_nothing_to_hand_over(self):
        self.made = {"one": [{"type": "file", "name": "上次的.docx"}]}
        steps, _done = self.run_flow()
        self.assertEqual(steps[0]["outputs"], [{"type": "file", "name": "上次的.docx"}])
        self.assertEqual(self.box(), {})


class TestStepTrial(_Case):
    def test_long_step_keeps_reporting(self):
        """单步试跑也要报心跳：不报的话，生成图片、视频的步骤会被后端当成卡死。"""
        def step(node, run_tool_fn=None):
            tools.set_task_event.call_args.args[0]({"type": "heartbeat"})  # 引擎接上的那个出口
            return {"status": "succeeded", "detail": "好了"}
        self._execute = step
        self.rpa("run-step", step=_type_step("甲"))
        self.assertEqual([json.loads(x)["type"] for x in self.out.splitlines()], ["heartbeat", "result"])


class TestOneWritePerLine(unittest.TestCase):
    def test_lines_never_mix(self):
        """心跳在另一个线程里报。一行分两次写（先内容后换行）会和别的行搅在一起，后端就读不出结果。"""
        writes = []
        out = mock.Mock(write=writes.append)
        with mock.patch("sys.stdout", out):
            both = [threading.Thread(target=cli_parser._rpa_emit, args=({"type": t},)) for t in ("step", "heartbeat")]
            for t in both:
                t.start()
            for t in both:
                t.join()
        self.assertEqual(sorted(w for w in writes if w), ['{"type": "heartbeat"}\n', '{"type": "step"}\n'])


if __name__ == "__main__":
    unittest.main()
