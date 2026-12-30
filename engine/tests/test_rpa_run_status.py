# -*- coding: utf-8 -*-
"""rpa_run_status（RPA 运行汇总·只读）合同测试（2026-08-18）。
门禁：①纯只读——调用前后运行账/流程库逐字节不变，绝不落任何新记录；
②权限默认关——gated: rpa_status 未开时既不进工具清单、直接调也被拒；开了才可用；
③回执含真数据——流程名/成败/耗时/失败原因摘要都从运行账真算，空账如实说。"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402
from owlagent_engine.rpa import store as rpa_store  # noqa: E402


class _TmpDataRoot:
    def __init__(self):
        import os
        self.d = tempfile.mkdtemp(prefix="oa_rpa_status_")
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


class TestRpaRunStatus(unittest.TestCase):
    def setUp(self):
        self.ctx = _TmpDataRoot()
        self.ctx.__enter__()
        self._old_gate = tools._ALLOW_RPA_STATUS
        tools.set_rpa_status(True)  # 大多数用例在「已授权」下测；权限用例自己改
        self.st = rpa_store.FlowStore(self.ctx.d)
        f = self.st.create({"name": "竞品采集", "risk_level": "low", "steps": [
            {"id": "s1", "kind": "assert.text", "risk": "low",
             "params": {"expected": "OK", "actual": "${msg}"},
             "success_check": {"not_empty": True}, "on_error": "abort"}]})
        self.flow_id = f["id"]
        import time
        now = int(time.time() * 1000)
        self.st.record_run(self.flow_id, {"status": "succeeded", "started_at": now - 60000,
                                          "finished_at": now - 50000, "duration_ms": 10000,
                                          "step_count": 3, "steps": []})
        self.st.record_run(self.flow_id, {"status": "failed", "started_at": now, "finished_at": now,
                                          "duration_ms": 2000, "step_count": 1, "steps": [],
                                          "error": "第 2 步 browser.click 定位器失效：元素没找到（页面可能改版了）"})

    def tearDown(self):
        tools.set_rpa_status(self._old_gate)
        self.ctx.__exit__(None, None, None)

    def _snapshot(self):
        return sorted((str(p.relative_to(self.ctx.d)), p.read_bytes())
                      for p in Path(self.ctx.d).rglob("*") if p.is_file())

    # ── 只读铁律：调用前后盘上逐字节不变 ──
    def test_readonly_no_side_effect(self):
        before = self._snapshot()
        tools.run_tool("rpa_run_status", {})
        tools.run_tool("rpa_run_status", {"flow": "竞品采集", "n": 5})
        self.assertEqual(before, self._snapshot(), "rpa_run_status 必须纯只读：不落账、不改流程库")
        # 运行账条数也没变（绝不顺手记一笔）
        self.assertEqual(len(self.st.last_runs(self.flow_id, n=50)), 2)

    # ── 回执含真数据 ──
    def test_receipt_contains_real_data(self):
        out = tools.run_tool("rpa_run_status", {})
        text = out[0]
        self.assertIn("竞品采集", text)
        self.assertIn("成功 1 次", text)
        self.assertIn("失败", text)
        self.assertIn("定位器失效", text)   # 失败原因摘要真带出来
        self.assertIn("秒", text)            # 耗时
        self.assertIn("rpa_analyze_failure", text)  # 下一步指引

    def test_flow_filter(self):
        out = tools.run_tool("rpa_run_status", {"flow": "不存在的流程"})
        self.assertIn("没找到", out[0])
        self.assertIn("rpa_list_flows", out[0])

    def test_empty_ledger_honest(self):
        self.st.clear_runs(self.flow_id)
        out = tools.run_tool("rpa_run_status", {})
        self.assertIn("还没有任何 RPA 流程运行记录", out[0])

    # ── 权限默认关（gated: rpa_status）──
    def test_gate_default_off(self):
        tools.set_rpa_status(False)
        spec = tools.TOOLS["rpa_run_status"]
        self.assertEqual(spec.get("gated"), "rpa_status")
        self.assertFalse(tools._gate_ok(spec), "默认（未授权）绝不能暴露给模型")
        self.assertIn("rpa_run_status", tools.TOOLS)
        names_openai = [s["function"]["name"] for s in tools.tool_specs_openai()]
        self.assertNotIn("rpa_run_status", names_openai, "未授权不进工具清单（模型不知道＝不存在）")
        names_resp = [s["name"] for s in tools.tool_specs_responses()]
        self.assertNotIn("rpa_run_status", names_resp)
        # 直接调也被拒（执行层收口）
        out = tools.run_tool("rpa_run_status", {})
        self.assertIn("未授权", out[0] + str(out[1:]))

    def test_gate_on_exposes_everywhere(self):
        tools.set_rpa_status(True)
        names_openai = [s["function"]["name"] for s in tools.tool_specs_openai()]
        names_resp = [s["name"] for s in tools.tool_specs_responses()]
        self.assertIn("rpa_run_status", names_openai)
        self.assertIn("rpa_run_status", names_resp)
        # 描述里写清触发说法（model-first：模型不知道＝不存在）
        self.assertIn("流程跑得怎么样", tools.TOOLS["rpa_run_status"]["description"])
        self.assertIn("上次采集成功没", tools.TOOLS["rpa_run_status"]["description"])

    # ── 只写不读的能力一概没有：参数里没有也不接受任何写动作 ──
    def test_no_write_params(self):
        props = tools.TOOLS["rpa_run_status"]["parameters"]["properties"]
        self.assertEqual(set(props), {"flow", "n"}, "只读工具只许 flow/n 两个参数")


if __name__ == "__main__":
    unittest.main()
