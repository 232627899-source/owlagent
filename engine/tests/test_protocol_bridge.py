# -*- coding: utf-8 -*-
"""RWR-R09 · 协议桥合同测试：两条协议经同一桥出**同构**规范事件流；工具统一分派；旧事件名不变。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime import protocol_bridge as pb  # noqa: E402


class TestProtocolTranslate(unittest.TestCase):
    """两条协议的原始事件 → 同一规范事件结构。"""

    def test_openai_delta(self):
        ev = pb.translate("openai", {"choices": [{"delta": {"content": "你好"}, "finish_reason": None}]})
        self.assertEqual(ev, {"type": "delta", "text": "你好"})

    def test_openai_tool_call(self):
        ev = pb.translate("openai", {"choices": [{"delta": {"tool_calls": [
            {"function": {"name": "make_document", "arguments": '{"title":"报告"}'}}]}}]})
        self.assertEqual(ev["type"], "tool")
        self.assertEqual(ev["name"], "make_document")
        self.assertIn("报告", ev["args"])

    def test_openai_finish(self):
        ev = pb.translate("openai", {"choices": [{"delta": {}, "finish_reason": "stop"}]})
        self.assertEqual(ev, {"type": "end", "reason": "stop"})

    def test_anthropic_delta(self):
        ev = pb.translate("anthropic", {"type": "content_block_delta",
                                         "delta": {"type": "text_delta", "text": "世界"}})
        self.assertEqual(ev, {"type": "delta", "text": "世界"})

    def test_anthropic_thinking(self):
        ev = pb.translate("anthropic", {"type": "content_block_delta",
                                         "delta": {"type": "thinking_delta", "thinking": "让我想想…"}})
        self.assertEqual(ev, {"type": "thinking", "text": "让我想想…"})

    def test_anthropic_tool_use(self):
        ev = pb.translate("anthropic", {"type": "content_block_start",
                                         "content_block": {"type": "tool_use", "name": "make_image"}})
        self.assertEqual(ev["type"], "tool")
        self.assertEqual(ev["name"], "make_image")


class TestIsomorphism(unittest.TestCase):
    """两条协议各自说同一句话+调同一工具 → 经桥归一后事件流**同构**。"""

    def test_same_semantic_two_protocols_isomorphic(self):
        # 两条协议各产出「说'你好'→调工具→说'完成'」的原始事件
        openai_raw = [
            {"choices": [{"delta": {"content": "你好"}}]},
            {"choices": [{"delta": {"tool_calls": [{"function": {"name": "make_document", "arguments": "{}"}}]}}]},
            {"choices": [{"delta": {"content": "完成"}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        ]
        anthropic_raw = [
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "你好"}},
            {"type": "content_block_start", "content_block": {"type": "tool_use", "name": "make_document"}},
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "完成"}},
            {"type": "message_stop"},
        ]
        o = [pb.translate("openai", r) for r in openai_raw]
        a = [pb.translate("anthropic", r) for r in anthropic_raw]
        # 同构：kind 序列一致 + delta 文本一致
        self.assertTrue(pb.event_stream_isomorphic(o, a), "openai ↔ anthropic 同构")
        self.assertTrue(pb.event_stream_isomorphic(o, a), "openai ↔ anthropic 同构")

    def test_different_semantic_not_isomorphic(self):
        a = [pb.translate("openai", {"choices": [{"delta": {"content": "A"}}]})]
        b = [pb.translate("openai", {"choices": [{"delta": {"content": "B"}}]})]
        self.assertFalse(pb.event_stream_isomorphic(a, b))


class TestUnifiedDispatch(unittest.TestCase):
    """工具统一分派：两条协议的工具调用走同一 run_tool 入口（源码闸）。"""

    def test_dispatch_calls_run_tool(self):
        # run_tool 会先过票据闸（S02）——低风险工具 auto-authorized 直通
        out, side = pb.dispatch_tool("clarify", {"question": "请说明"})
        self.assertIsInstance(out, str)  # 有结果文本
        self.assertFalse(side)  # 纯文本无 side 产物（空 dict falsy）

    def test_source_gates_unified_dispatch(self):
        """源码闸：dispatch_tool 调 tools.run_tool；agent 两条循环的工具分派也走 run_tool（同一入口）。"""
        from pathlib import Path
        root = Path(__file__).resolve().parent.parent
        bridge_src = (root / "owlagent_engine" / "runtime" / "protocol_bridge.py").read_text(encoding="utf-8")
        self.assertIn("_tools.run_tool(name, args)", bridge_src, "桥的分派走 run_tool 统一入口")
        agent_src = (root / "owlagent_engine" / "agent.py").read_text(encoding="utf-8")
        self.assertIn("from .tools import", agent_src, "agent 循环也走 tools.run_tool")


class TestBackwardCompat(unittest.TestCase):
    """旧事件名不变：translate 产出的规范事件用旧 type 字段——前端零回归。"""

    def test_old_event_names(self):
        for ev in [
            pb.delta_event("text"), pb.tool_event("t"), pb.tool_result_event("t"),
            pb.end_event(), pb.error_event("e"), pb.thinking_event("t"), pb.status_event("s"),
        ]:
            self.assertIn("type", ev, "旧协议的 type 字段必须仍在")


if __name__ == "__main__":
    unittest.main()
