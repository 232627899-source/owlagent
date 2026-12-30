# -*- coding: utf-8 -*-
"""门禁：loop.while 真实现（黑盒报告 BUG-15 复证·2026-08-20）。

复证发现 loop.while 是全 DSL 唯一没有真实现的 kind——白名单收、预览文案承诺「反复执行
（带安全上限）」，运行时却只打「控制流节点」假成功标记、一轮都不跑（断头路）。
本文件钉死修复后的行为：
① 真按条件循环：每轮跑完按最新 ${last_output} 重判，条件不成立即正常出循环；
② 三道护栏：迭代上限（默认 10·写死顶 100）＋超时（默认 60s·写死顶 300s）＋全局 max_steps 闸，
   触顶如实入账「强制停循环（防失控死循环）」，绝不静默空转；
③ 脏参数（非数字/超界）DSL 校验当场拒，运行时脏值回落默认；
④ 与 loop.forEach 同语义：吞掉其后所有同级步骤当循环体；循环体内人工暂停如实 waiting；
⑤ 续跑闸同步：含 loop.while 的流程暂停后拒续跑（CLI 全链真驱动）。
全程隔离 OWLAGENT_APP_DATA 在临时目录，绝不碰 ~/.owlagent 真实数据。
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import cli  # noqa: E402
from owlagent_engine.rpa import runner, dsl, dryrun  # noqa: E402
from tests.fixtures.rpa_cli_state import isolated_rpa_cli  # noqa: E402


def _while_step(params, on_error="abort"):
    return {"id": "w1", "kind": "loop.while", "risk": "low",
            "params": params, "success_check": {"not_empty": True}, "on_error": on_error}


def _wait_body():
    return {"id": "b1", "kind": "wait.timeout", "risk": "low",
            "params": {"seconds": 0}, "success_check": {"not_empty": True}, "on_error": "retry"}


class TestLoopWhileRunner(unittest.TestCase):
    def test_really_loops_and_exits_on_condition(self):
        """真循环：假工具前两次回「进行中」、第三次回「已完成」——not_contains 条件第三轮后不再成立，
        正常出循环且轮数如实入账（不是假成功标记）。"""
        calls = []

        def fake_tool(name, args):
            calls.append(name)
            return ("已完成" if len(calls) >= 3 else "进行中", {})

        flow = {"name": "条件循环流程", "steps": [
            _while_step({"check": "not_contains", "value": "完成"}),
            {"id": "t1", "kind": "shell.exec", "risk": "low",
             "params": {"command": "x"}, "success_check": {"not_empty": True}, "on_error": "retry"},
        ]}
        r = runner.run_flow(flow, run_tool_fn=fake_tool)
        self.assertEqual(r.status, "succeeded")
        self.assertEqual(len(calls), 3, "循环体真跑了 3 轮（条件第三次后才不成立）")
        w = next(s for s in r.steps if s["kind"] == "loop.while")
        self.assertEqual(w["status"], "succeeded")
        self.assertIn("执行 3 轮", w["detail"])
        self.assertIn("正常出循环", w["detail"])
        self.assertNotIn("控制流节点", w["detail"], "绝不再退成假成功标记")

    def test_iteration_cap_stops_dead_loop(self):
        """死循环护栏：条件永远成立 → 撞迭代上限强制停，账上如实写明（绝不空转到天荒地老）。"""
        flow = {"name": "死循环流程", "steps": [
            _while_step({"actual": "永远成立", "check": "not_empty", "max_iterations": 3}),
            _wait_body(),
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r.status, "succeeded")
        w = next(s for s in r.steps if s["kind"] == "loop.while")
        self.assertIn("已达安全上限 3 轮", w["detail"])
        self.assertIn("防失控死循环", w["detail"])
        body_runs = [s for s in r.steps if s["id"] == "b1"]
        self.assertEqual(len(body_runs), 3, "循环体恰跑 3 轮就被上限拦住")

    def test_default_cap_is_ten(self):
        """不显式给上限 → 默认 10 轮强制停。"""
        flow = {"name": "默认上限流程", "steps": [
            _while_step({"actual": "恒真", "check": "not_empty"}),
            _wait_body(),
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        w = next(s for s in r.steps if s["kind"] == "loop.while")
        self.assertIn("执行 10 轮", w["detail"])
        self.assertIn("防失控死循环", w["detail"])

    def test_hard_cap_clamps_excessive_values(self):
        """运行时兜底：max_iterations 超写死上限（100）被夹回——即便绕过校验手改了库也失控不了。"""
        flow = {"name": "夹上限流程", "steps": [
            _while_step({"actual": "恒真", "check": "not_empty", "max_iterations": 99999}),
            _wait_body(),
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}), max_steps=5000)
        w = next(s for s in r.steps if s["kind"] == "loop.while")
        self.assertIn("已达安全上限 100 轮", w["detail"])

    def test_zero_rounds_when_condition_false_at_start(self):
        """条件一开始就不成立 → 一轮不跑、如实记账，循环体绝不执行。"""
        flow = {"name": "零轮流程", "steps": [
            _while_step({"check": "not_empty"}),  # 起步没有 last_output → 不成立
            _wait_body(),
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r.status, "succeeded")
        w = next(s for s in r.steps if s["kind"] == "loop.while")
        self.assertIn("执行 0 轮", w["detail"])
        self.assertIn("条件一开始就不成立", w["detail"])
        self.assertFalse(any(s["id"] == "b1" for s in r.steps), "循环体一步都没跑")

    def test_no_body_honest(self):
        """循环后面没有子步骤 → 如实说「未进入循环」，不假装循环过。"""
        flow = {"name": "空体流程", "steps": [_while_step({"actual": "恒真", "check": "not_empty"})]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        w = r.steps[0]
        self.assertIn("没有子步骤", w["detail"])

    def test_body_failure_abort_fails_run(self):
        """循环体失败 + abort → 整单失败（失败绝不假成功）。"""
        flow = {"name": "体内失败流程", "steps": [
            _while_step({"actual": "恒真", "check": "not_empty", "max_iterations": 5}, on_error="abort"),
            {"id": "t1", "kind": "shell.exec", "risk": "low", "params": {"command": "x"},
             "success_check": {"not_empty": True}, "on_error": "abort"},
        ]}
        def boom(name, args):
            raise RuntimeError("炸了")
        r = runner.run_flow(flow, run_tool_fn=boom)
        self.assertEqual(r.status, "failed")

    def test_waiting_inside_loop_propagates(self):
        """循环体内遇人工审批 → 整单如实 waiting（暂停语义穿透循环）。"""
        flow = {"name": "体内审批流程", "steps": [
            _while_step({"actual": "恒真", "check": "not_empty", "max_iterations": 5}),
            {"id": "ap1", "kind": "approval.request", "risk": "high",
             "params": {"reason": "确认一下"}, "success_check": {"not_empty": True},
             "on_error": "wait_human", "idempotency_key": "k1"},
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        self.assertEqual(r.status, "waiting")

    def test_dirty_params_fall_back_to_defaults(self):
        """运行时脏值（校验前的存量数据）回落默认上限——绝不因脏配置空转或跑飞。"""
        flow = {"name": "脏参流程", "steps": [
            _while_step({"actual": "恒真", "check": "not_empty",
                         "max_iterations": "不是数字", "timeout_seconds": "也不算数"}),
            _wait_body(),
        ]}
        r = runner.run_flow(flow, run_tool_fn=lambda n, a: ("ok", {}))
        w = next(s for s in r.steps if s["kind"] == "loop.while")
        self.assertIn("执行 10 轮", w["detail"], "脏 max_iterations 回落默认 10")


class TestLoopWhileDsl(unittest.TestCase):
    def _node(self, params):
        return _while_step(params)

    def test_valid_params_pass(self):
        self.assertTrue(dsl.validate_node(self._node({"check": "contains", "value": "x",
                                                      "max_iterations": 20, "timeout_seconds": 120})))

    def test_no_params_pass(self):
        self.assertTrue(dsl.validate_node(self._node({})))

    def test_non_numeric_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(self._node({"max_iterations": "abc"}))

    def test_zero_iteration_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(self._node({"max_iterations": 0}))

    def test_over_hard_cap_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(self._node({"max_iterations": 101}))
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(self._node({"timeout_seconds": 301}))

    def test_nan_rejected(self):
        with self.assertRaises(dsl.DslError):
            dsl.validate_node(self._node({"timeout_seconds": float("nan")}))


class TestLoopWhileDryRun(unittest.TestCase):
    def test_dryrun_shows_caps_and_body(self):
        """干跑：如实摊开「会按条件循环 + 上限多少 + 循环体有哪些」，绝不编造轮数。"""
        flow = {"name": "干跑循环流程", "steps": [
            _while_step({"actual": "x", "check": "not_empty", "max_iterations": 7}),
            _wait_body(),
        ]}
        rep = dryrun.dry_run(flow)
        w = next(s for s in rep["steps"] if s["kind"] == "loop.while")
        notes = "；".join(w["notes"])
        self.assertIn("最多 7 轮", notes)
        self.assertIn("视真跑结果而定", notes)
        self.assertTrue(any(s["id"] == "b1" for s in rep["steps"]), "循环体在干跑报告里摊开了")


class TestLoopWhileResumeGuard(unittest.TestCase):
    def test_resume_refused_for_while_flow(self):
        """续跑闸同步（CLI 全链真驱动）：含 loop.while 的流程审批暂停后点「继续执行」如实拒——
        循环内断点续跑语义不精确，绝不从老断点重放后续步骤（BUG-31 同口径）。"""
        with tempfile.TemporaryDirectory() as td:
            old_env = os.environ.get("OWLAGENT_APP_DATA")
            os.environ["OWLAGENT_APP_DATA"] = td
            try:
                def drive(sub, payload):
                    out = io.StringIO()
                    with isolated_rpa_cli(), mock.patch.object(sys, "stdin", io.StringIO(json.dumps(payload))), \
                            contextlib.redirect_stdout(out):
                        ns = cli.build_parser().parse_args(["rpa", sub])
                        ns.func(ns)
                    ev = json.loads(out.getvalue().strip().splitlines()[-1])
                    return (True, ev.get("data")) if ev.get("type") == "result" else (False, ev.get("error", ""))

                ok, flow = drive("create", {"name": "含条件循环的审批流程", "steps": [
                    {"id": "ap1", "kind": "approval.request", "risk": "high",
                     "params": {"reason": "放行"}, "success_check": {"not_empty": True},
                     "on_error": "wait_human", "idempotency_key": "k1"},
                    {"id": "w1", "kind": "loop.while", "risk": "low",
                     "params": {"actual": "恒真", "check": "not_empty", "max_iterations": 2},
                     "success_check": {"not_empty": True}, "on_error": "abort"},
                    {"id": "b1", "kind": "wait.timeout", "risk": "low",
                     "params": {"seconds": 0}, "success_check": {"not_empty": True}, "on_error": "retry"},
                ]})
                self.assertTrue(ok, flow)
                fid = flow["id"]
                ok, run1 = drive("run", {"id": fid})
                self.assertTrue(ok, run1)
                self.assertEqual(run1.get("status"), "waiting", "审批步真暂停")
                ok, err = drive("run", {"id": fid, "resume": True})
                self.assertFalse(ok)
                self.assertIn("循环", str(err))
                self.assertIn("暂不支持续跑", str(err))
            finally:
                if old_env is None:
                    os.environ.pop("OWLAGENT_APP_DATA", None)
                else:
                    os.environ["OWLAGENT_APP_DATA"] = old_env


if __name__ == "__main__":
    unittest.main()
