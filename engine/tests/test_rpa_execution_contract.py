# -*- coding: utf-8 -*-
"""P1-05：RPA 审批绑定、确认状态、首节点续跑与持久成功回执。"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

from owlagent_engine import cli, csafety, tools
from owlagent_engine.rpa import actions, runner, store
from tests.fixtures.rpa_cli_state import isolated_rpa_cli


def _high_node(node_id="danger", key="order-1"):
    return {
        "id": node_id,
        "kind": "file.write",
        "risk": "high",
        "idempotency_key": key,
        "params": {"path": "result.txt", "content": "once"},
        "success_check": {"not_empty": True},
        "on_error": "retry",
    }


def _low_node():
    return {
        "id": "first",
        "kind": "browser.navigate",
        "risk": "low",
        "params": {"url": "https://example.invalid"},
        "success_check": {"not_empty": True},
        "on_error": "retry",
    }


def _resume(result):
    approval = dict(result.approval or {})
    approval["approved"] = True
    return {
        "from_node": result.paused_node_index,
        "run_id": result.run_id,
        "variables": result.resume_vars,
        "approval": approval,
    }


class TestRpaExecutionContract(unittest.TestCase):
    def test_side_confirm_is_waiting_at_first_node_and_not_retried(self):
        calls = []

        def confirming(name, args):
            calls.append(name)
            return "需要用户确认，尚未执行", {"confirm": {"action": "write"}}

        direct = actions.execute_step(_low_node(), run_tool_fn=confirming)
        self.assertEqual(direct["status"], "waiting")
        calls.clear()
        flow = {"id": "confirm-flow", "name": "首节点确认", "steps": [_low_node()]}
        first = runner.run_flow(flow, run_tool_fn=confirming)
        self.assertEqual(first.status, "waiting")
        self.assertEqual(first.paused_node_index, 0)
        self.assertEqual(len(calls), 1, "side.confirm 不得按 not_empty 成功，也不得自动重试")
        self.assertEqual((first.approval or {}).get("node_id"), "first")

        second = runner.run_flow(
            flow,
            run_tool_fn=lambda name, args: (calls.append(name) or "已确认并执行", {}),
            resume=_resume(first),
        )
        self.assertEqual(second.status, "succeeded")
        self.assertTrue(second.resumed, "paused_node_index=0 也必须被当成有效续跑断点")
        self.assertEqual(len(calls), 2)

    def test_browser_http_failure_text_never_passes_not_empty(self):
        calls = []

        def browser_result(name, args):
            calls.append((name, args))
            if "dead" in str(args.get("url")):
                return "操控浏览器失败（HTTP 502）：打开网页失败", {}
            return "已打开网页", {}

        first = dict(_low_node(), id="first", params={"url": "http://dead.invalid"}, on_error="skip")
        second = dict(_low_node(), id="after", on_error="skip")
        result = runner.run_flow(
            {"id": "browser-http-failure", "name": "浏览器失败如实入账", "steps": [first, second]},
            run_tool_fn=browser_result,
        )
        self.assertEqual([step["status"] for step in result.steps], ["failed", "succeeded"])
        self.assertEqual(result.status, "failed", "后续步骤可以跳过失败继续，但整轮不得冒充成功")
        self.assertEqual(len(calls), 2, "失败策略仍为跳过一次，不重试、不阻断后续步骤")

    def test_high_risk_requires_exact_approval_and_reuses_persistent_receipt(self):
        calls = []
        flow = {"id": "high-flow", "name": "高危审批", "steps": [_high_node()]}
        with tempfile.TemporaryDirectory(prefix="owl-rpa-receipt-") as tmp:
            receipts = store.FlowStore(tmp)

            def execute(name, args):
                calls.append((name, args))
                return "写入成功", {}

            first = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts)
            self.assertEqual(first.status, "waiting")
            self.assertEqual(first.paused_node_index, 0)
            self.assertEqual(calls, [], "未审批时工具调用数必须为 0")
            self.assertEqual(first.approval["run_id"], first.run_id)
            self.assertEqual(first.approval["node_id"], "danger")
            self.assertEqual(first.approval["idempotency_key"], "order-1")
            receipts.record_run(flow["id"], first.to_dict())

            forged = _resume(first)
            forged["run_id"] = "another-run"
            forged["approval"]["run_id"] = "another-run"
            rejected = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts, resume=forged)
            self.assertEqual(rejected.status, "failed")
            self.assertEqual(calls, [], "换 Run 的审批不得放行")

            second = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts, resume=_resume(first))
            self.assertEqual(second.status, "succeeded")
            self.assertEqual(len(calls), 1, "批准后只执行一次")

            third = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts)
            self.assertEqual(third.status, "succeeded")
            self.assertTrue(third.steps[0].get("reused"))
            self.assertEqual(len(calls), 1, "同流程同节点同幂等键必须复用持久成功回执")

    def test_explicit_approval_binds_the_following_high_risk_node(self):
        approval = {
            "id": "approve", "kind": "approval.request", "risk": "low",
            "params": {"reason": "确认写入"}, "success_check": {"not_empty": True},
            "on_error": "abort",
        }
        flow = {"id": "explicit-flow", "name": "显式审批", "steps": [approval, _high_node()]}
        calls = []
        with tempfile.TemporaryDirectory(prefix="owl-rpa-explicit-") as tmp:
            receipts = store.FlowStore(tmp)
            first = runner.run_flow(flow, run_tool_fn=lambda n, a: calls.append(n) or "ok", receipt_store=receipts)
            self.assertEqual(first.status, "waiting")
            self.assertEqual(first.paused_node_index, 1)
            self.assertEqual(first.approval["node_id"], "danger")
            self.assertEqual(calls, [])
            second = runner.run_flow(
                flow, run_tool_fn=lambda n, a: calls.append(n) or "ok",
                receipt_store=receipts, resume=_resume(first),
            )
            self.assertEqual(second.status, "succeeded")
            self.assertEqual(len(calls), 1)

    def test_corrupt_receipt_fails_closed_without_executing(self):
        flow = {"id": "corrupt-receipt", "name": "损坏回执", "steps": [_high_node()]}
        calls = []
        with tempfile.TemporaryDirectory(prefix="owl-rpa-corrupt-") as tmp:
            receipts = store.FlowStore(tmp)
            receipts._receipts_file(flow["id"], create=True).write_text("{损坏", encoding="utf-8")
            result = runner.run_flow(
                flow, run_tool_fn=lambda n, a: calls.append(n) or "不应执行", receipt_store=receipts)
            self.assertEqual(result.status, "failed")
            self.assertIn("禁止自动重放", result.error)
            self.assertEqual(calls, [])

    def test_unknown_high_risk_result_needs_verification_and_is_not_replayed(self):
        node = _high_node()
        node["success_check"] = {"contains": "不会出现的确认文本"}
        flow = {"id": "unknown-flow", "name": "未知结果", "steps": [node]}
        calls = []
        with tempfile.TemporaryDirectory(prefix="owl-rpa-unknown-") as tmp:
            receipts = store.FlowStore(tmp)

            def execute(name, args):
                calls.append(name)
                return "请求已发出，但业务结果未知", {}

            pending_approval = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts)
            self.assertEqual(pending_approval.status, "waiting")
            self.assertEqual(calls, [])
            first = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts,
                                    resume=_resume(pending_approval))
            self.assertEqual(first.status, "waiting")
            self.assertEqual(first.unverified, 1)
            self.assertEqual(first.paused_node_index, 1)
            self.assertEqual(len(calls), 1)
            receipts.record_run(flow["id"], first.to_dict())
            self.assertEqual(receipts.verify_pending(flow["id"], "confirm")["steps"], 1)
            second = runner.run_flow(flow, run_tool_fn=execute, receipt_store=receipts, resume=_resume(first))
            self.assertEqual(second.status, "succeeded")
            self.assertEqual(len(calls), 1, "人工核对后续跑不得重新执行结果未知的副作用")


class TestRpaCliApprovalContract(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="owl-rpa-cli-contract-")

    def tearDown(self):
        self.tmp.cleanup()

    def invoke(self, subcommand, req, execute):
        events = []
        buf = io.StringIO()
        setters = (
            "set_browser", "set_fs_read", "set_fs_write", "set_shell", "set_operate",
            "set_operate_act", "set_disabled_tools", "set_attended", "set_task_event",
        )
        # 一次性 CLI 共用测试进程。保留真实的无人值守切换和急停轮次，退出时恢复调用前的状态。
        with tempfile.TemporaryDirectory(prefix="owl-rpa-cli-io-") as io_tmp, \
                isolated_rpa_cli(), \
                mock.patch.dict(os.environ, {
                    "OWLAGENT_APP_DATA": self.tmp.name,
                    "OWLAGENT_DATA_ROOTS": io_tmp,
                    "OWLAGENT_FS_ROOT": io_tmp,
                    "OWLAGENT_PUBLIC_MODE": "",
                }, clear=False), \
                mock.patch.object(cli, "_wire_capability_contexts", lambda *args, **kwargs: None), \
                mock.patch.multiple(tools, **{name: mock.DEFAULT for name in setters}), \
                mock.patch.object(runner, "execute_step", side_effect=execute), \
                mock.patch.object(sys, "stdin", io.StringIO(json.dumps(req, ensure_ascii=False))), \
                contextlib.redirect_stdout(buf):
            ns = cli.build_parser().parse_args(["rpa", subcommand])
            ns.func(ns)
        events = [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]
        self.assertTrue(events)
        last = events[-1]
        return last.get("data") if last.get("type") == "result" else last

    @staticmethod
    def succeeded_step(node, run_tool_fn=None):
        return {"status": "succeeded", "detail": "执行成功", "output": "执行成功"}

    def test_run_step_cannot_bypass_approval_and_reuses_same_key(self):
        calls = []

        def execute(node, run_tool_fn=None):
            calls.append(node["id"])
            return self.succeeded_step(node)

        req = {"step": _high_node(), "allow_fs_read": True, "allow_fs_write": True}
        first = self.invoke("run-step", req, execute)
        self.assertEqual(first["status"], "waiting")
        self.assertEqual(first["paused_node_index"], 0)
        self.assertEqual(calls, [])
        second = self.invoke("run-step", {**req, "resume": True}, execute)
        self.assertEqual(second["status"], "succeeded", second)
        self.assertEqual(calls, ["danger"])
        third = self.invoke("run-step", req, execute)
        self.assertEqual(third["status"], "succeeded", third)
        self.assertTrue(third.get("reused"))
        self.assertEqual(calls, ["danger"])

    def test_run_cli_accepts_zero_resume_index(self):
        flow = store.FlowStore(self.tmp.name).create({"name": "CLI 首节点审批", "steps": [_high_node()]})
        calls = []

        def execute(node, run_tool_fn=None):
            self.assertTrue(tools._UNATTENDED)
            self.assertEqual(csafety._STOP["round"], flow["id"])
            calls.append(node["id"])
            return self.succeeded_step(node)

        before = tools._UNATTENDED, dict(csafety._STOP)
        req = {"id": flow["id"], "allow_fs_read": True, "allow_fs_write": True}
        first = self.invoke("run", req, execute)
        self.assertEqual(first["status"], "waiting")
        self.assertEqual(first["paused_node_index"], 0)
        self.assertEqual(calls, [])
        self.assertEqual((tools._UNATTENDED, csafety._STOP), before)
        second = self.invoke("run", {**req, "resume": True}, execute)
        self.assertEqual((tools._UNATTENDED, csafety._STOP), before)
        self.assertEqual(second["status"], "succeeded", second)
        self.assertEqual(calls, ["danger"])


if __name__ == "__main__":
    unittest.main()
