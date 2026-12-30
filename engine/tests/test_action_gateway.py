# -*- coding: utf-8 -*-
"""RWR-T10 · 标准动作网关合同测试：所有工具调用走统一入口；先策略后分派；回执完整；拒绝在分派前。"""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.tooling import action_gateway as ag  # noqa: E402
from owlagent_engine import tools  # noqa: E402


class TestActionGateway(unittest.TestCase):
    def setUp(self):
        # 每个测试前清票据/许可状态
        from owlagent_engine.runtime import tool_authorization as ta
        from owlagent_engine.tooling import policy as cp
        ta.set_auth(None)
        cp.set_permit(None)

    def _fake_run_tool(self, name, args):
        """替身工具：只回文本、不真跑（防网络/磁盘副作用）。"""
        return (f"FAKE_RESULT({name}): {args}", {})

    def test_normal_dispatch_full_lifecycle(self):
        """正常调用：declared→dispatched→observed，带回执四要素（参数摘要/结果摘要/耗时/动作名）。"""
        c = ag.execute_action("web_search", {"query": "AI 行业趋势"}, run_tool_fn=self._fake_run_tool, mcp_tools={})
        self.assertEqual(c["state"], "observed")
        self.assertEqual(c["action"], "web_search")
        self.assertIn("AI", c["args_digest"])
        self.assertIn("FAKE_RESULT", c["result_digest"])
        self.assertGreaterEqual(c["elapsed_ms"], 0)
        self.assertTrue(ag.format_receipt(c).startswith("[observed] web_search"))

    def test_rejected_before_dispatch_on_not_found(self):
        """不存在的工具 → rejected(not_found)，替身**绝没被调**（分派前拒绝）。"""
        calls = []
        def spy(name, args):
            calls.append(name)
            return ("should not reach", {})
        c = ag.execute_action("nonexistent_tool_xyz", {}, run_tool_fn=spy, mcp_tools={})
        self.assertEqual(c["state"], "rejected")
        self.assertEqual(c["reject_reason"], ag.REJECT_NOT_FOUND)
        self.assertEqual(calls, [], "工具实现绝没被执行")
        self.assertIn("不存在", c["result_digest"])

    def test_high_risk_rejected_without_ticket_when_enforced(self):
        """高风险工具（run_command）＋enforce 开＋无票 → rejected(auth_missing)，替身绝没被调。"""
        from owlagent_engine.runtime import tool_authorization as ta
        ta.set_auth("run-gw", [], auto_low_risk=True, enforce=True)
        calls = []
        def spy(name, args):
            calls.append(name)
            return ("should not reach", {})
        c = ag.execute_action("run_command", {"command": "echo x"}, run_tool_fn=spy, mcp_tools={})
        self.assertEqual(c["state"], "rejected")
        self.assertEqual(c["reject_reason"], ag.REJECT_AUTH_MISSING)
        self.assertEqual(calls, [])

    def test_args_digest_deminimized(self):
        """参数摘要只留前 200 字——绝不把全文塞进回执。"""
        long_args = {"data": "x" * 1000}
        c = ag.execute_action("web_search", long_args, run_tool_fn=self._fake_run_tool, mcp_tools={})
        self.assertLessEqual(len(c["args_digest"]), 220, "摘要有界")

    def test_side_products_marked(self):
        """工具产出 side 产物（file/video/image/plans）→ 回执标 [+类型]。"""
        def fake_with_side(name, args):
            return ("视频已生成", {"video": {"b64": "Zg==", "mime": "video/mp4"}})
        c = ag.execute_action("make_video", {"prompt": "test"}, run_tool_fn=fake_with_side, mcp_tools={})
        self.assertIn("[+video]", c["result_digest"])

    def test_receipt_format(self):
        """回执格式化：一行·含状态/动作/耗时/摘要。"""
        c = ag.execute_action("clarify", {"question": "q"}, run_tool_fn=self._fake_run_tool, mcp_tools={})
        r = ag.format_receipt(c)
        self.assertIn("[observed]", r)
        self.assertIn("clarify", r)
        self.assertIn("ms", r)

    def test_mcp_tools_go_through_gateway(self):
        """MCP 动态工具也走同一 Gateway（mcp_tools 参数注入即覆盖）。"""
        c = ag.execute_action("mcp_custom_tool", {"x": 1}, run_tool_fn=self._fake_run_tool,
                              mcp_tools={"mcp_custom_tool": {"server": "test"}})
        self.assertEqual(c["state"], "observed")
        self.assertIn("FAKE_RESULT", c["result_digest"])

    def test_source_gate_unified_entry(self):
        """源码闸：agent 的对话循环 + 事件归一层 + Gateway 都走 run_tool 统一入口。"""
        root = Path(__file__).resolve().parent.parent
        gw_src = (root / "owlagent_engine" / "tooling" / "action_gateway.py").read_text(encoding="utf-8")
        self.assertIn("run_tool_fn", gw_src, "Gateway 以 run_tool 为执行函数")
        bridge_src = (root / "owlagent_engine" / "runtime" / "protocol_bridge.py").read_text(encoding="utf-8")
        self.assertIn("_tools.run_tool(name, args)", bridge_src, "事件归一层的分派走 run_tool")


class TestGatewayShadowObserve(unittest.TestCase):
    """旁路观察（迁移模式①·2026-08-22 用户明令启动路线图）：影子判定只读不消费、两段式时序正确、
    「网关更严」留痕告警、「在产更严」只计数、任何异常不连累生产。"""

    def setUp(self):
        from owlagent_engine.runtime import tool_authorization as ta
        from owlagent_engine.tooling import policy as cp
        self._ta = ta
        self._cp = cp
        ta.set_auth(None)
        cp.set_permit(None)
        ag.shadow_reset()

    def tearDown(self):
        self._ta.set_auth(None)
        self._cp.set_permit(None)
        ag.shadow_reset()

    def _ticket(self, tid="t1", tool="run_command", scope=None):
        import time as _t
        return {"id": tid, "digest": "d" + tid.ljust(31, "x"), "tool": tool, "scope": scope,
                "expires_at": _t.time() + 600, "run_id": "run-1"}

    def test_peek_never_consumes_ticket(self):
        """peek 与 authorize 同一评估逻辑，但绝不消费票据、绝不写正式审计。"""
        ta = self._ta
        ta.set_auth("run-1", [self._ticket()], auto_low_risk=True, enforce=True)
        audit_len = len(ta.audit_trail())
        ok, _, _ = ta.peek("run_command", "echo hi")
        self.assertTrue(ok, "有有效票据 peek 应判放行")
        ok2, _, _ = ta.peek("run_command", "echo hi")
        self.assertTrue(ok2, "peek 再判仍放行（没消费）")
        self.assertEqual(len(ta.audit_trail()), audit_len, "peek 绝不写正式审计")
        ok3, _, _ = ta.authorize("run_command", "echo hi")
        self.assertTrue(ok3, "peek 之后 authorize 仍成功（票据没被影子消耗）")
        ok4, reason, _ = ta.authorize("run_command", "echo hi")
        self.assertFalse(ok4, "票据一次性：真消费后第二次必须拒（防重放口径不变）")

    def test_shadow_two_phase_no_false_divergence(self):
        """两段式时序：影子判定在真实消费**之前**——有票真执行后不再误报 divergence。"""
        ta = self._ta
        ta.set_auth("run-1", [self._ticket()], auto_low_risk=True, enforce=True)
        would = ag.shadow_decide("run_command", {"command": "echo hi"})
        self.assertEqual(would, "", "有票时影子判定应放行")
        ok, _, _ = ta.authorize("run_command", "echo hi")  # 真实链消费票据
        self.assertTrue(ok)
        ag.shadow_compare("run_command", {"command": "echo hi"}, would, real_refused=False)
        rep = ag.shadow_report()
        self.assertEqual(rep["would_reject"], 0, "真实消费后绝不误报「网关更严」")
        self.assertEqual(rep["observed"], 1)

    def test_shadow_both_reject_no_divergence(self):
        """无票：在产拒、影子也判拒——无 divergence（一致）。"""
        self._ta.set_auth("run-1", [], auto_low_risk=True, enforce=True)
        would = ag.shadow_decide("run_command", {"command": "echo hi"})
        self.assertEqual(would, ag.REJECT_AUTH_MISSING)
        ag.shadow_compare("run_command", {"command": "echo hi"}, would, real_refused=True)
        self.assertEqual(ag.shadow_report()["would_reject"], 0, "双方都拒＝一致·不留痕")

    def test_shadow_stricter_divergence_logged(self):
        """许可启用段更严（fs 根外写）：影子判拒、在产放行 → 留痕（切换前评审依据）。"""
        import tempfile
        root = tempfile.mkdtemp(prefix="oa_shadow_")
        self._cp.set_permit({"expires_at": 9999999999, "fs": {"enabled": True, "roots": [root], "actions": ["read", "write"]}})
        would = ag.shadow_decide("write_file", {"path": "D:/elsewhere/x.txt"})
        self.assertEqual(would, ag.REJECT_CAP_DENIED, "fs 许可启用且根外写 → 影子判拒")
        ag.shadow_compare("write_file", {"path": "D:/elsewhere/x.txt"}, would, real_refused=False)
        rep = ag.shadow_report()
        self.assertEqual(rep["would_reject"], 1, "「网关更严」必须留痕")
        self.assertEqual(rep["log"][0]["would"], ag.REJECT_CAP_DENIED)

    def test_run_tool_wrapper_shadows_without_changing_behavior(self):
        """run_tool 公开入口：行为逐字节不变（返回原样）+ 影子台账真记账。"""
        import tempfile, os
        tmp = tempfile.mkdtemp(prefix="oa_shadowwrap_")
        os.environ["OWLAGENT_FS_ROOT"] = tmp
        try:
            from owlagent_engine import tools as t2
            t2.set_fs_write(True)
            t2.set_attended(True)
            out = t2.run_tool("write_file", {"path": os.path.join(tmp, "a.txt"), "content": "hi"})
            self.assertTrue(isinstance(out, tuple) and "a.txt" in str(out[0]) or out, "返回原样（行为不变）")
            self.assertGreaterEqual(ag.shadow_report()["observed"], 1, "影子台账必须记上这一轮")
        finally:
            os.environ.pop("OWLAGENT_FS_ROOT", None)


if __name__ == "__main__":
    unittest.main()
