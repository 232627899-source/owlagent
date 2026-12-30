# -*- coding: utf-8 -*-
"""RWR-S02 · 工具授权票据门禁（引擎侧）：六类越权/重放全部**调用前拒绝、工具实现绝不执行**；
合法票据只能成功消费一次；票据值绝不进日志/审计。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime import tool_authorization as ta  # noqa: E402


def _ticket(tid="t1", tool="run_command", scope=None, ttl=600, run_id="run-1", digest=None):
    return {
        "id": tid,
        "digest": digest or ("d" + tid.ljust(31, "x")),
        "tool": tool,
        "scope": scope,
        "expires_at": 9999999999 if ttl is None else __import__("time").time() + ttl,
        "run_id": run_id,
    }


class TestToolAuthorization(unittest.TestCase):
    def setUp(self):
        ta.set_auth("run-1", [_ticket()], auto_low_risk=True)
        self.executed = []
        # 工具实现替身：只有 authorize 放行才允许执行（分派层的合同）
        def dispatch(tool, scope):
            ok, reason, _ = ta.authorize(tool, scope)
            if not ok:
                return ("rejected", reason)
            self.executed.append((tool, scope))
            return ("executed", None)

        self.dispatch = dispatch

    def test_six_rejections_before_dispatch(self):
        # ①缺票据
        r = self.dispatch("delete_file", "D:/x/a.txt")
        self.assertEqual(r[0], "rejected")
        self.assertEqual(self.executed, [])
        # ②过期
        ta.set_auth("run-1", [_ticket(tid="t-old", ttl=-1)])
        self.assertEqual(self.dispatch("run_command", "npm test")[0], "rejected")
        # ③工具不匹配（票是 run_command 的，拿来调 write_file）
        ta.set_auth("run-1", [_ticket(tid="t-run", tool="run_command")])
        self.assertEqual(self.dispatch("write_file", "D:/y.txt")[0], "rejected")
        # ④范围扩大（票只授权 D:/x/ 前缀，请求写 D:/other/）
        ta.set_auth("run-1", [_ticket(tid="t-scope", scope="D:/x")])
        self.assertEqual(self.dispatch("run_command", "del D:/other/z.txt")[0], "rejected")
        # ⑤重复消费（同一张票第二次用）
        ta.set_auth("run-1", [_ticket(tid="t-once", scope=None)])
        self.assertEqual(self.dispatch("run_command", "echo hi")[0], "executed")
        self.assertEqual(self.dispatch("run_command", "echo hi")[0], "rejected", "重放必须拒")
        # ⑥Run 已取消（票据被吊销后再用）
        ta.set_auth("run-1", [_ticket(tid="t-cx")])
        ta.invalidate_run("run-1")
        self.assertEqual(self.dispatch("run_command", "echo hi")[0], "rejected")
        self.assertEqual(self.executed, [("run_command", "echo hi")], "全程只有合法那次真的执行了")

    def test_valid_ticket_consumed_exactly_once_and_scope_respected(self):
        ta.set_auth("run-1", [_ticket(tid="t-ok", tool="write_file", scope="D:/proj")])
        ok1 = ta.authorize("write_file", "D:/proj/a.js")
        ok2 = ta.authorize("write_file", "D:/proj/b.js")
        self.assertTrue(ok1[0])
        self.assertFalse(ok2[0], "一张票只够一次调用")

    def test_low_risk_auto_authorized_with_record(self):
        ok, _, dec = ta.authorize("web_search", None)
        self.assertTrue(ok)
        self.assertEqual(dec["decision"], "auto-authorized")
        self.assertIn({"tool": "web_search", "decision": "auto-authorized", "basis": "low-risk-policy"}, ta.audit_trail())

    def test_run_binding_mismatch_rejected(self):
        ta.set_auth("run-1", [_ticket(tid="t-r2", run_id="run-OTHER")])
        self.assertFalse(ta.authorize("run_command", None)[0])

    def test_ticket_value_never_in_audit(self):
        secret = "TOPSECRET-TICKET-VALUE"
        ta.set_auth("run-1", [], auto_low_risk=False)
        ta.verify_and_consume(secret, "run_command")
        trail = str(ta.audit_trail())
        self.assertNotIn(secret, trail)
        ta.set_auth("run-1", [_ticket(tid="t-v", digest=ta.digest_of(secret))])
        self.assertTrue(ta.verify_and_consume(secret, "run_command")[0])
        self.assertNotIn(secret, str(ta.audit_trail()), "消费成功后审计也只留 id 摘要")

    def test_high_risk_set_covers_external_side_effect_tools(self):
        for t in ("run_command", "delete_file", "operate_computer", "browser"):
            self.assertIn(t, ta.HIGH_RISK_TOOLS, t)




class TestDispatchGateWiring(unittest.TestCase):
    """接线闸：run_tool 在分派前过票据闸（enforce 开·无票 → 拒绝且工具实现未执行）；cli 注入合同在源码里钉死。"""

    def test_run_tool_rejects_high_risk_without_ticket_when_enforced(self):
        from owlagent_engine import tools
        from owlagent_engine.runtime import tool_authorization as ta2

        ta2.set_auth("run-gate", [], auto_low_risk=True, enforce=True)
        out = tools.run_tool("run_command", {"command": "echo should-never-run"})
        msg = out[0] if isinstance(out, tuple) else str(out)
        self.assertIn("授权", msg)
        self.assertNotIn("should-never-run", msg, "工具实现绝没被执行（没有命令输出回显）")

    def test_policy_exception_defaults_to_deny_when_enforced(self):
        """2026-08-22（升级方案 4.4「策略异常可被吞并后继续执行」核验属实·收口）：enforce 已开、authorize
        自身抛异常 → **默认拒绝**（吞异常放行＝安全闸形同虚设）；工具实现绝没执行、带 refused 侧标记。"""
        from owlagent_engine import tools
        from owlagent_engine.runtime import tool_authorization as ta2

        ta2.set_auth("run-exc", [], auto_low_risk=True, enforce=True)
        orig = ta2.authorize

        def _boom(*a, **k):
            raise RuntimeError("策略组件崩溃模拟")

        ta2.authorize = _boom
        try:
            out = tools.run_tool("run_command", {"command": "echo should-never-run"})
        finally:
            ta2.authorize = orig
            ta2.set_auth(None)
        msg = out[0] if isinstance(out, tuple) else str(out)
        side = out[1] if isinstance(out, tuple) else {}
        self.assertIn("安全校验组件异常", msg, "策略异常必须默认拒、如实告知")
        self.assertTrue(side.get("refused"), "策略异常拒绝必须带 refused 侧标记")
        self.assertNotIn("should-never-run", msg, "工具实现绝没被执行")

    def test_policy_exception_enforce_off_unaffected(self):
        """零回归对照：enforce 未开时授权闸本就不介入——authorize 抛异常也绝不改变既有行为
        （run_command 照常落到既有确认闸，不出现新拒绝文案）。"""
        from owlagent_engine import tools
        from owlagent_engine.runtime import tool_authorization as ta2

        ta2.set_auth("run-exc2", [], auto_low_risk=True, enforce=False)
        orig = ta2.authorize

        def _boom(*a, **k):
            raise RuntimeError("策略组件崩溃模拟")

        ta2.authorize = _boom
        shell_snap, att_snap = tools._ALLOW_SHELL, tools._ATTENDED
        tools.set_shell(True)
        tools.set_attended(True)
        try:
            out = tools.run_tool("run_command", {"command": "echo enforce-off-normal-path"})
        finally:
            ta2.authorize = orig
            ta2.set_auth(None)
            tools.set_shell(shell_snap)
            tools.set_attended(att_snap)
        msg = out[0] if isinstance(out, tuple) else str(out)
        self.assertNotIn("安全校验组件异常", msg, "enforce 未开：异常不介入、既有行为逐字节不变")

    def test_source_gates(self):
        from pathlib import Path
        root = Path(__file__).resolve().parent.parent
        tools_src = (root / "owlagent_engine" / "tools.py").read_text(encoding="utf-8")
        self.assertIn("_ta.authorize(name, _ta.scope_of(name, arguments))", tools_src, "run_tool 必须在分派前过闸")
        cli_src = (root / "owlagent_engine" / "cli.py").read_text(encoding="utf-8") + (root / "owlagent_engine" / "cli_chat.py").read_text(encoding="utf-8")  # 2026-08-23 cmd_chat 拆出——合并读
        self.assertIn('req.get("toolAuth")', cli_src, "cli 必须读 payload.toolAuth 注入票据")
        self.assertIn("_ta.set_auth(", cli_src)


    def test_scope_no_bare_prefix_append(self):
        """BUG-02：票面范围「dir」绝不能放行「dir && del …」（裸前缀追加已删）；
        目录级票面（以 / 结尾）的子路径仍放行。"""
        from owlagent_engine.runtime import tool_authorization as ta
        self.assertFalse(ta._scope_ok("dir", "dir C:/ && del /q D:/"), "裸前缀追加必须拒")
        self.assertTrue(ta._scope_ok("dir", "dir"), "精确相同放行")
        self.assertTrue(ta._scope_ok("D:/资料/", "D:/资料/a.txt"), "目录票面子路径放行")
        self.assertFalse(ta._scope_ok("D:/资料", "D:/资料库/a.txt"), "非目录票面的前缀邻居必拒（资料 ≠ 资料库）")

    def test_ms_expires_at_normalized(self):
        """BUG-02：后端毫秒签发的 expires_at 归一为秒——过期票不再被当有效。"""
        import time as _t
        from owlagent_engine.runtime import tool_authorization as ta
        expired_ms = int((_t.time() - 5) * 1000)
        ta.set_auth("r1", tickets=[{"id": "t1", "digest": "x", "tool": "run_command",
                                    "scope": None, "expires_at": expired_ms, "run_id": "r1"}])
        ta._state["enforce"] = True
        ok, reason, _d = ta.authorize("run_command", "dir")
        self.assertFalse(ok, "毫秒签发的已过期票必须拒")
        ta.set_auth(None)  # 清场


if __name__ == "__main__":
    unittest.main()
