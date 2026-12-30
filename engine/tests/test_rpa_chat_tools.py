# -*- coding: utf-8 -*-
"""RPA 对话接面合同测试（四件套之四：工具真跑）：四个对话工具 + 运行历史。
铁律：未授权的内层动作（浏览器/命令等）那一步如实失败并写进回执，绝不伪造成功；
生成流程非法 DSL 被拒并给指引；运行历史落盘可查、损坏不丢新记录。"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import agentreceipts, progressops, rpatools, tools  # noqa: E402
from owlagent_engine.execution_state import ToolOutcome  # noqa: E402
from owlagent_engine.rpa import runner as rpa_runner, store as rpa_store  # noqa: E402


def _steps_ok():
    return [
        {"id": "s1", "kind": "assert.text", "risk": "low",
         "params": {"expected": "OK", "actual": "${msg}"},
         "success_check": {"not_empty": True}, "on_error": "abort"},
    ]


def _steps_browser():
    return [
        {"id": "s1", "kind": "browser.navigate", "risk": "low",
         "params": {"url": "https://example.com"},
         "success_check": {"not_empty": True}, "on_error": "abort"},
    ]


class _TmpDataRoot:
    """临时数据根（OWLAGENT_APP_DATA）——工具的 FlowStore 跟着它走，绝不碰真实数据。"""

    def __init__(self):
        import os
        self.d = tempfile.mkdtemp(prefix="oa_rpa_chat_")
        self._old = os.environ.get("OWLAGENT_APP_DATA")
        os.environ["OWLAGENT_APP_DATA"] = self.d

    def __enter__(self):
        return self

    def __exit__(self, *a):
        import os
        import shutil
        if self._old is None:
            os.environ.pop("OWLAGENT_APP_DATA", None)
        else:
            os.environ["OWLAGENT_APP_DATA"] = self._old
        shutil.rmtree(self.d, ignore_errors=True)


class TestRpaChatTools(unittest.TestCase):
    def setUp(self):
        self.ctx = _TmpDataRoot()
        self.ctx.__enter__()
        self.st = rpa_store.FlowStore(self.ctx.d)
        self.st.create({"name": "端到端校验", "risk_level": "low", "steps": _steps_ok()})

    def tearDown(self):
        self.ctx.__exit__(None, None, None)

    def test_files_reach_the_chat_and_not_the_record(self):
        """对话里跑流程做好的文件：随回执交给对话出下载卡片；运行记录里只留名字。"""
        made = [{"type": "file", "name": "报价.docx", "mime": "m", "ext": "docx", "b64": "RklMRQ=="}, {"type": "image", "mime": "image/png", "b64": "SU1H"},
                {"type": "video", "mime": "video/mp4", "b64": "VklE"}]
        done = {"status": "succeeded", "detail": "做好了", "outputs": made}
        with mock.patch.object(rpa_runner, "execute_step", return_value=done):
            flow = self.st.create({"name": "出文件", "risk_level": "low", "steps": [
                {"id": "a", "kind": "plugin.call", "risk": "low", "params": {"tool": "make_document", "args": {}}, "success_check": {"not_empty": True}, "on_error": "abort"}]})
            out = rpatools.tool_rpa_run_flow({"flow": flow["id"]})
        self.assertTrue(out["text"].startswith("全部成功"), out["text"])
        self.assertEqual([(f["name"], f["ext"], f["b64"]) for f in out["side"]["files"]], [("报价.docx", "docx", "RklMRQ=="), ("视频.mp4", "mp4", "VklE")])
        self.assertEqual(out["side"]["images"], [{"mime": "image/png", "b64": "SU1H"}])
        [step] = self.st.last_runs(flow["id"])[-1]["steps"]
        self.assertEqual([(o["type"], "b64" in o) for o in step["outputs"]], [("file", False), ("image", False), ("video", False)])

    def _run_making_a_file(self, *more):
        """第一步做出一个文件，后面接 more 里的步骤回执。"""
        made = {"status": "succeeded", "detail": "做好了", "outputs": [{"type": "file", "name": "报价.docx", "mime": "m", "ext": "docx", "b64": "RklMRQ=="}]}
        steps = [{"id": "s%d" % i, "kind": "plugin.call", "risk": "low", "params": {"tool": "make_document", "args": {}},
                  "success_check": {"not_empty": True}, "on_error": "abort"} for i in range(1 + len(more))]
        flow = self.st.create({"name": "出文件%d" % len(more), "risk_level": "low", "steps": steps})
        with mock.patch.object(rpa_runner, "execute_step", side_effect=[made, *more]):
            return flow["id"], rpatools.tool_rpa_run_flow({"flow": flow["id"]})

    def test_a_failed_command_does_not_take_the_files_away(self):
        """后面一步命令出错，前面做好的文件照样交给对话；命令自己出错仍然算失败。"""
        said = "$ dir 成品\n（工作目录 C:\\x，退出码 1）"
        _fid, out = self._run_making_a_file({"status": "failed", "detail": said})
        self.assertTrue(out["text"].startswith("失败"), out["text"])
        outcome = ToolOutcome.from_result((out["text"], out["side"]), progressops._tool_failed_receipt)
        self.assertEqual([f["name"] for f in agentreceipts._outcome_event_side(outcome)["files"]], ["报价.docx"])
        self.assertTrue(progressops._tool_failed_receipt(said, {}))

    def test_history_that_cannot_be_written(self):
        """运行记录写不进去：流程已经跑完了，照实说，文件照样交；不能说成执行出错，让用户再跑一遍。"""
        real, tries = rpa_store.FlowStore._save_runs, []

        def busy(times, error):
            def save(f, runs):
                tries.append(1)
                if len(tries) <= times:
                    raise error
                return real(f, runs)
            return mock.patch.object(rpa_store.FlowStore, "_save_runs", staticmethod(save))
        with mock.patch.object(rpa_store.time, "sleep"), busy(4, PermissionError(13, "拒绝访问")):
            fid, out = self._run_making_a_file()
        self.assertNotIn("没有保存下来", out["text"])
        self.assertEqual(self.st.last_runs(fid)[-1]["status"], "succeeded", "Windows 上一时被占着，等一下就写进去了")
        self.st.delete(fid)
        tries.clear()
        with mock.patch.object(rpa_store.time, "sleep"), busy(99, OSError(28, "磁盘满了")):
            _fid, out = self._run_making_a_file()
        self.assertTrue(out["text"].startswith("全部成功"), out["text"])
        self.assertIn("运行记录没有保存下来", out["text"])
        self.assertEqual(len(out["side"]["files"]), 1)

    # ── 注册与能力可见化 ──
    def test_four_tools_registered_and_visible(self):
        for n in ("rpa_list_flows", "rpa_run_flow", "rpa_generate_flow", "rpa_analyze_failure"):
            self.assertIn(n, tools.TOOLS)
            self.assertTrue(tools.TOOLS[n]["description"], f"{n} 必须带模型可读的用法说明")
        names_openai = [s["function"]["name"] for s in tools.tool_specs_openai()]
        names_resp = [s["name"] for s in tools.tool_specs_responses()]
        for n in ("rpa_list_flows", "rpa_run_flow", "rpa_generate_flow", "rpa_analyze_failure"):
            self.assertIn(n, names_openai, f"{n} 必须进 openai 工具清单（模型不知道＝能力不存在）")
            self.assertIn(n, names_resp, f"{n} 必须进 responses 工具清单")

    # ── rpa_list_flows ──
    def test_list_empty_guides_creation(self):
        for f in self.st.list_all():
            self.st.delete(f["id"])
        out = tools.run_tool("rpa_list_flows", {})
        self.assertIn("还没有任何 RPA 流程", out[0])
        self.assertIn("rpa_generate_flow", out[0])  # 引导下一步

    def test_list_shows_flow_and_last_run(self):
        out = tools.run_tool("rpa_list_flows", {})
        self.assertIn("端到端校验", out[0])
        self.assertIn("还没跑过", out[0])

    # ── rpa_run_flow ──
    def test_run_by_name_with_variables(self):
        out = tools.run_tool("rpa_run_flow", {"flow": "端到端校验", "variables": {"msg": "处理 OK 完成"}})
        self.assertIn("全部成功", out[0])
        # 运行历史落了账
        flow_id = self.st.list_all()[0]["id"]
        runs = self.st.last_runs(flow_id, n=5)
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["status"], "succeeded")

    def test_run_failure_recorded_and_analyzable(self):
        out = tools.run_tool("rpa_run_flow", {"flow": "端到端校验", "variables": {"msg": "这次没有期望词"}})
        self.assertIn("失败", out[0])
        flow_id = self.st.list_all()[0]["id"]
        run = self.st.last_failed_run(flow_id)
        self.assertIsNotNone(run)
        # 失败账能被分析工具取回
        out2 = tools.run_tool("rpa_analyze_failure", {"flow": "端到端校验"})
        self.assertIn("校验", out2[0])
        self.assertIn("分析失败原因", out2[0])

    def test_run_missing_flow_honest(self):
        out = tools.run_tool("rpa_run_flow", {"flow": "不存在的流程"})
        self.assertIn("没找到", out[0])

    def test_run_inner_unauthorized_action_fails_honestly(self):
        """安全门禁：流程里带浏览器步骤而权限未开时——那一步被拒、如实失败，绝不伪造成功。"""
        self.st.create({"name": "要开浏览器的流程", "risk_level": "low", "steps": _steps_browser()})
        out = tools.run_tool("rpa_run_flow", {"flow": "要开浏览器的流程"})
        self.assertIn("失败", out[0])

    def test_run_archived_refused(self):
        flow = self.st.list_all()[0]
        for target in ("testing", "review", "published", "disabled", "archived"):
            self.st.transition(flow["id"], target)
        out = tools.run_tool("rpa_run_flow", {"flow": "端到端校验"})
        self.assertIn("已归档", out[0])

    def test_run_waiting_approval_reported(self):
        flow = {
            "name": "带审批的流程", "risk_level": "high",
            "steps": [
                {"id": "a1", "kind": "approval.request", "risk": "high",
                 "params": {}, "idempotency_key": "approve-${date}",
                 "success_check": {"not_empty": True}, "on_error": "wait_human"},
                {"id": "s1", "kind": "shell.exec", "risk": "high",
                 "params": {"command": "echo hi"}, "idempotency_key": "k-${date}",
                 "success_check": {"not_empty": True}, "on_error": "abort"},
            ],
        }
        self.st.create(flow)
        out = tools.run_tool("rpa_run_flow", {"flow": "带审批的流程"})
        self.assertIn("暂停等待人工", out[0])
        self.assertIn("面板", out[0])  # 引导用户去面板处理

    # ── rpa_generate_flow ──
    def test_generate_draft_saved(self):
        out = tools.run_tool("rpa_generate_flow", {
            "name": "竞品采集草稿",
            "steps": [
                {"id": "s1", "kind": "loop.forEach", "risk": "low",
                 "params": {"list": ["https://a.com"], "var": "url"},
                 "success_check": {"not_empty": True}, "on_error": "abort"},
                {"id": "s2", "kind": "browser.navigate", "risk": "low",
                 "params": {"url": "${url}"},
                 "success_check": {"not_empty": True}, "on_error": "skip"},
            ]})
        self.assertIn("已保存", out[0])
        self.assertIn("草稿", out[0])  # 状态说中文（2026-09-23·LANG-01：回执里不再念 draft 这类英文枚举）
        self.assertNotIn("draft", out[0])
        names = [f["name"] for f in self.st.list_all()]
        self.assertIn("竞品采集草稿", names)

    def test_generate_invalid_dsl_rejected_with_guidance(self):
        out = tools.run_tool("rpa_generate_flow", {
            "name": "非法流程",
            "steps": [{"id": "s1", "kind": "not.a.kind", "risk": "low", "params": {}}]})
        self.assertIn("没通过校验", out[0])
        self.assertIn("合法节点类型", out[0])  # 给修复指引
        names = [f["name"] for f in self.st.list_all()]
        self.assertNotIn("非法流程", names)

    def test_generate_high_risk_requires_idempotency(self):
        out = tools.run_tool("rpa_generate_flow", {
            "name": "高风险无幂等键",
            "steps": [{"id": "s1", "kind": "shell.exec", "risk": "high", "params": {"command": "echo"}}]})
        self.assertIn("没通过校验", out[0])

    def test_generate_missing_steps_rejected(self):
        self.assertIn("必须提供", tools.run_tool("rpa_generate_flow", {"name": "没步骤"})[0])

    # ── rpa_analyze_failure ──
    def test_analyze_no_runs_honest(self):
        out = tools.run_tool("rpa_analyze_failure", {"flow": "端到端校验"})
        self.assertIn("还没有运行记录", out[0])

    def test_analyze_after_success_honest(self):
        tools.run_tool("rpa_run_flow", {"flow": "端到端校验", "variables": {"msg": "OK"}})
        out = tools.run_tool("rpa_analyze_failure", {"flow": "端到端校验"})
        self.assertIn("成功的", out[0])

    def test_analyze_autofinds_failed_flow(self):
        self.st.create({"name": "另一个流程", "risk_level": "low",
                        "steps": [{"id": "s1", "kind": "assert.text", "risk": "low",
                                   "params": {"expected": "成功", "actual": "失败"},
                                   "success_check": {"not_empty": True}, "on_error": "abort"}]})
        # 不指定流程 → 自动找到有失败账的那个
        tools.run_tool("rpa_run_flow", {"flow": "另一个流程"})
        out = tools.run_tool("rpa_analyze_failure", {})
        self.assertIn("另一个流程", out[0])


class TestRunHistory(unittest.TestCase):
    def setUp(self):
        self.ctx = _TmpDataRoot()
        self.ctx.__enter__()
        self.st = rpa_store.FlowStore(self.ctx.d)
        self.flow = self.st.create({"name": "历史流程", "risk_level": "low", "steps": _steps_ok()})

    def tearDown(self):
        self.ctx.__exit__(None, None, None)

    def test_record_and_bounded_keep(self):
        for i in range(25):
            self.st.record_run(self.flow["id"], {"status": "succeeded", "steps": [], "i": i})
        runs = self.st.last_runs(self.flow["id"], n=50)
        self.assertEqual(len(runs), self.st.RUNS_KEEP)  # 只保最近 N 条
        self.assertEqual(runs[-1]["i"], 24)
        self.assertEqual(runs[0]["i"], 24 - self.st.RUNS_KEEP + 1)

    def test_last_failed_run(self):
        self.st.record_run(self.flow["id"], {"status": "succeeded", "steps": []})
        self.assertIsNone(self.st.last_failed_run(self.flow["id"]))
        self.st.record_run(self.flow["id"], {"status": "failed", "steps": [], "error": "页面超时"})
        run = self.st.last_failed_run(self.flow["id"])
        self.assertEqual(run["error"], "页面超时")

    def test_corrupted_history_reopens_clean(self):
        from owlagent_engine.rpa.store import FlowStore
        f = FlowStore(self.ctx.d)._runs_file(self.flow["id"])
        f.write_text("{损坏的JSON", encoding="utf-8")
        n = self.st.record_run(self.flow["id"], {"status": "succeeded", "steps": []})
        self.assertEqual(n, 1)  # 损坏重开新账，新记录不丢
        self.assertEqual(self.st.last_runs(self.flow["id"])[0]["status"], "succeeded")

    def test_missing_history_returns_empty(self):
        self.assertEqual(self.st.last_runs("rpa_nope"), [])
        self.assertIsNone(self.st.last_failed_run("rpa_nope"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
