# -*- coding: utf-8 -*-
"""门禁：Claude 通道（Anthropic Messages）把「扩展思考」(thinking_delta) 实时包进 <think> 流给前端展示。

真机病根（用户 2026-06-27「深度思考过程又不见了，刚刚还有的」）：同样问问题，有的对话能看到「深度思考过程」
卡片、有的看不到——根因＝两条模型通道只有 openai 兼容通道把推理实时吐成 <think>，而 Claude 通道此前
拿到 thinking_delta 只「累计回灌」、一个字都不吐给前端，于是这条通道的对话永远没有思考卡片。

这张门禁钉死修复后的契约（与 openai 通道一致、思考过程让用户看见）：
  ① 扩展思考增量被包进 <think>…</think> **实时**吐给前端（「深度思考」卡片据此边想边显示）；
  ② 思考**绝不**混进返回正文（text_parts）—— 回历史的助手正文只含真正答案；
  ③ 顺序正确：先 <think> 包思考、正文块开始时闭合 </think>，再逐字吐答案；
  ④ 思考块（含签名）仍**原样保留在 assistant_blocks 里回灌**（带工具续问的硬约束，绝不因展示而丢签名）；
  ⑤ 思考后直接进工具调用（无正文）也会先闭合 <think>，绝不把后文吞进思考块；
  ⑥ 流结束时思考块还开着（只想没答）会补闭合，绝不留半个开标签；
  ⑦ 不回归：纯 text（不开思考）的轻档对话一字不差，绝不平白多出 <think>。
"""
import json
import unittest

from owlagent_engine import agent


class _FakeResp:
    """假响应：可作 `with` 上下文、可迭代逐行吐 SSE 字节——替掉真网络连接。"""

    def __init__(self, lines):
        self._lines = list(lines)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        return iter(self._lines)


def _sse(events):
    """把 [(event_type, data_obj)] 编成 Anthropic 风格的 SSE 字节行（event: / data: / 空行三行一组）。"""
    lines = []
    for etype, obj in events:
        o = dict(obj)
        o.setdefault("type", etype)
        lines.append(("event: " + etype + "\n").encode("utf-8"))
        lines.append(("data: " + json.dumps(o, ensure_ascii=False) + "\n").encode("utf-8"))
        lines.append(b"\n")
    return lines


def _drive(events):
    """脚本化 SSE 驱动一次 _one_anthropic_call（不连网），回 (吐给前端的事件列表, (正文, 工具调用, 回灌块))。"""
    orig = agent._open_with_retry
    agent._open_with_retry = lambda url, req, **kw: _FakeResp(_sse(events))
    try:
        gen = agent._one_anthropic_call(
            "http://x/v1/messages", "tok", "claude-sonnet-4",
            [{"type": "text", "text": "sys"}], [], allow_tools=True, effort="high",
        )
        out, ret = [], None
        try:
            while True:
                out.append(next(gen))
        except StopIteration as e:
            ret = e.value
    finally:
        agent._open_with_retry = orig
    return out, ret


class TestAnthropicReasoning(unittest.TestCase):
    def _texts(self, events):
        return "".join(e["text"] for e in events if e.get("type") == "text")

    # ①②③④ 思考→答案：思考被 <think> 包住实时吐、答案随后；正文只含答案；思考块（含签名）仍回灌。
    def test_thinking_then_answer_streams_and_keeps_block_for_refeed(self):
        events = [
            ("content_block_start", {"index": 0, "content_block": {"type": "thinking"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "用户问天气，"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "我得想想。"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "signature_delta", "signature": "SIG123"}}),
            ("content_block_start", {"index": 1, "content_block": {"type": "text"}}),
            ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "今天"}}),
            ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "晴。"}}),
            ("message_stop", {}),
        ]
        out, (text, tool_calls, blocks) = _drive(events)
        streamed = self._texts(out)

        # ①③ 思考实时吐、被 <think> 包住、答案在闭合之后
        self.assertEqual(streamed, "<think>用户问天气，我得想想。</think>今天晴。", repr(streamed))
        self.assertTrue(streamed.startswith("<think>"))
        self.assertLess(streamed.index("</think>"), streamed.index("晴"))

        # ② 返回正文只含答案、绝不含思考与 <think> 标签
        self.assertEqual(text, "今天晴。", repr(text))
        self.assertNotIn("<think>", text)
        self.assertNotIn("用户问天气", text)
        self.assertEqual(tool_calls, [])

        # ④ 思考块（含签名）仍原样保留在回灌块里——带工具续问的硬约束，绝不因展示而丢签名
        think_blocks = [b for b in blocks if b.get("type") == "thinking"]
        self.assertEqual(len(think_blocks), 1, "思考块应原样保留回灌：" + repr(blocks))
        self.assertEqual(think_blocks[0]["thinking"], "用户问天气，我得想想。")
        self.assertEqual(think_blocks[0]["signature"], "SIG123")

    # ⑤ 思考后直接进工具调用（无正文）：闭合 <think>，绝不把后文吞进思考块。
    def test_thinking_then_tool_use_closes_think(self):
        events = [
            ("content_block_start", {"index": 0, "content_block": {"type": "thinking"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "该查天气"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "signature_delta", "signature": "S"}}),
            ("content_block_start", {"index": 1, "content_block": {"type": "tool_use", "id": "t1", "name": "web_search"}}),
            ("content_block_delta", {"index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"q\":\"天气\"}"}}),
            ("message_stop", {}),
        ]
        out, (text, tool_calls, _blocks) = _drive(events)
        streamed = self._texts(out)
        self.assertEqual(streamed, "<think>该查天气</think>", "思考后进工具应闭合思考块、不再多吐别的")
        self.assertEqual(text, "")
        self.assertEqual(len(tool_calls), 1)
        self.assertEqual(tool_calls[0]["name"], "web_search")

    # 交错扩展思考（Claude「interleaved thinking」：想—答—又想—再调工具，一轮里多个思考块）：
    #   每段思考各自 <think> 包好实时显示、答案夹在中间；返回正文只含答案；**两段思考块都原样保留回灌**（各带签名）。
    def test_interleaved_thinking_blocks_each_streamed_and_all_refed(self):
        events = [
            ("content_block_start", {"index": 0, "content_block": {"type": "thinking"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "先想第一步"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "signature_delta", "signature": "S1"}}),
            ("content_block_start", {"index": 1, "content_block": {"type": "text"}}),
            ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "阶段答案。"}}),
            ("content_block_start", {"index": 2, "content_block": {"type": "thinking"}}),
            ("content_block_delta", {"index": 2, "delta": {"type": "thinking_delta", "thinking": "再想下一步"}}),
            ("content_block_delta", {"index": 2, "delta": {"type": "signature_delta", "signature": "S2"}}),
            ("content_block_start", {"index": 3, "content_block": {"type": "tool_use", "id": "t1", "name": "web_search"}}),
            ("content_block_delta", {"index": 3, "delta": {"type": "input_json_delta", "partial_json": "{\"q\":\"x\"}"}}),
            ("message_stop", {}),
        ]
        out, (text, tool_calls, blocks) = _drive(events)
        streamed = self._texts(out)
        # 两段思考各自闭合成块、答案夹在中间——第二段思考绝不被吞进答案、也绝不让思考块跨过答案不闭合
        self.assertEqual(
            streamed, "<think>先想第一步</think>阶段答案。<think>再想下一步</think>", repr(streamed)
        )
        self.assertEqual(text, "阶段答案。", "返回正文只含答案、不含任何一段思考")
        self.assertEqual(len(tool_calls), 1)
        self.assertEqual(tool_calls[0]["name"], "web_search")
        # 两段思考块都原样保留回灌、各带各的签名（带工具续问的硬约束，绝不因展示而丢任何一段）
        think_blocks = [b for b in blocks if b.get("type") == "thinking"]
        self.assertEqual(len(think_blocks), 2, "两段思考都应回灌：" + repr(blocks))
        self.assertEqual(think_blocks[0]["thinking"], "先想第一步")
        self.assertEqual(think_blocks[0]["signature"], "S1")
        self.assertEqual(think_blocks[1]["thinking"], "再想下一步")
        self.assertEqual(think_blocks[1]["signature"], "S2")

    # ⑥ 流结束时思考块还开着（只想没答）：补闭合，绝不留半个开标签。
    def test_unclosed_think_is_closed_at_stream_end(self):
        events = [
            ("content_block_start", {"index": 0, "content_block": {"type": "thinking"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "想了半天没结论"}}),
            ("message_stop", {}),
        ]
        out, (text, _tc, _blocks) = _drive(events)
        streamed = self._texts(out)
        self.assertEqual(streamed, "<think>想了半天没结论</think>", "流结束时未闭合的思考块应被补上 </think>")
        self.assertEqual(text, "")

    # ⑦ 不回归：纯 text（不开思考）逐字一致、绝不平白多出 <think>。
    def test_plain_text_no_spurious_think(self):
        events = [
            ("content_block_start", {"index": 0, "content_block": {"type": "text"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "你好"}}),
            ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "，用户。"}}),
            ("message_stop", {}),
        ]
        out, (text, _tc, _blocks) = _drive(events)
        streamed = self._texts(out)
        self.assertEqual(streamed, "你好，用户。", "不开思考时不该多出任何 <think>")
        self.assertNotIn("<think>", streamed)
        self.assertEqual(text, "你好，用户。")

    # 不回归：redacted_thinking（加密思考块）不开 <think>（无法明文展示），但仍原样回灌。
    def test_redacted_thinking_not_streamed_but_refed(self):
        events = [
            ("content_block_start", {"index": 0, "content_block": {"type": "redacted_thinking", "data": "ENC"}}),
            ("content_block_start", {"index": 1, "content_block": {"type": "text"}}),
            ("content_block_delta", {"index": 1, "delta": {"type": "text_delta", "text": "好的。"}}),
            ("message_stop", {}),
        ]
        out, (text, _tc, blocks) = _drive(events)
        streamed = self._texts(out)
        self.assertEqual(streamed, "好的。", "加密思考块不该吐出任何 <think>")
        self.assertNotIn("<think>", streamed)
        red = [b for b in blocks if b.get("type") == "redacted_thinking"]
        self.assertEqual(len(red), 1, "加密思考块应原样回灌")
        self.assertEqual(red[0]["data"], "ENC")


if __name__ == "__main__":
    unittest.main()
