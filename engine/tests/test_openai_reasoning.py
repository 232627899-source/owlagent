# -*- coding: utf-8 -*-
"""门禁：openai 兼容通道接住推理模型的「思考过程」(delta.reasoning_content)，绝不再「空着思考中卡死」。

真机病根（用户 2026-06-27 反复踩）：问一个问题 → 气泡一直停在「思考中…」一个字不出 → 等不及按停止 →
「此回复没有可显示的内容」。根因＝DeepSeek-R1 这类推理模型把「想的过程」放在 SSE 的 **reasoning_content**
字段、真正答案才放 content；而 `_one_openai_call` 此前只读 content，于是整个思考阶段引擎一个字都不吐，
前端只能空着「思考中…」，长思考时就像卡死。

这张门禁钉死修复后的契约：
  ① 推理增量被包进 <think>…</think> **实时**吐给前端（前端「深度思考」卡片据此边想边显示，不再空等）；
  ② 推理**绝不**混进返回正文（text_parts）—— 回历史 / 喂回模型的助手消息只含真正答案（符合 R1「别把推理回灌」）；
  ③ 顺序正确：先 <think> 包整段推理、答案到来时立刻闭合 </think>，再逐字吐答案；
  ④ 推理后直接进工具调用（没有正文）也会先闭合 <think>，绝不把后文吞进思考块；
  ⑤ 流结束时思考块还开着（只想没答，少见）会补闭合，绝不留半个开标签；
  ⑥ 历史里的 <think>…</think>（含落单开/闭标签）在拼下一轮请求时被剥掉，绝不回灌模型；
  ⑦ 不回归：纯 content（无 reasoning_content）的普通模型一字不差，绝不平白多出 <think>。
"""
import unittest

from owlagent_engine import agent
from tests.test_000_suite_guard import fresh_plan_state  # noqa: E402


def _sse(obj_line):
    """把一段 SSE 文本行编成字节（_one_openai_call 按 data: 前缀、utf-8 解码逐行读）。"""
    return (obj_line + "\n").encode("utf-8")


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


def _drive(sse_lines):
    """脚本化 SSE 驱动一次 _one_openai_call（不连网），回 (吐给前端的事件列表, (返回正文, 工具调用))。"""
    orig = agent._open_with_retry
    agent._open_with_retry = lambda url, req, **kw: _FakeResp(sse_lines)
    try:
        gen = agent._one_openai_call("http://x/v1/chat/completions", "k", "deepseek-r1", [], allow_tools=False)
        events, ret = [], None
        try:
            while True:
                events.append(next(gen))
        except StopIteration as e:
            ret = e.value
    finally:
        agent._open_with_retry = orig
    return events, ret


class TestOpenAIReasoning(unittest.TestCase):
    def _texts(self, events):
        return "".join(e["text"] for e in events if e.get("type") == "text")

    # ①②③ 推理→答案：推理被 <think> 包住实时吐、答案随后；返回正文只含答案、不含推理。
    def test_reasoning_then_answer_streams_thinking_but_excludes_it_from_text(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning_content":"用户问"}}]}'),
            _sse('data: {"choices":[{"delta":{"reasoning_content":"今天天气，我得查一下"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"今天"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"晴。"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, tool_calls) = _drive(lines)
        streamed = self._texts(events)

        # ① 推理实时吐给前端、且被 <think> 包住（前端深度思考卡片据此展示）
        self.assertIn("用户问", streamed, "推理增量应实时吐给前端，不能被丢掉")
        self.assertIn("今天天气，我得查一下", streamed)
        self.assertIn("<think>", streamed, "推理应被 <think> 开标签包住")
        self.assertIn("</think>", streamed, "答案到来时应闭合 </think>")

        # ③ 顺序：<think> 在最前、</think> 在答案前
        self.assertTrue(streamed.startswith("<think>"), "应先开思考块再吐推理：" + repr(streamed))
        # 用「晴」定位答案（只在答案里出现；「今天」在推理里也有、不可用作定位锚点）
        self.assertLess(streamed.index("</think>"), streamed.index("晴"), "答案应在思考块闭合之后")
        # 整串拼起来就是 <think>推理</think>答案
        self.assertEqual(streamed, "<think>用户问今天天气，我得查一下</think>今天晴。", repr(streamed))

        # ② 返回正文（回历史/喂回模型）只含答案、绝不含推理与 <think> 标签
        self.assertEqual(text, "今天晴。", repr(text))
        self.assertNotIn("<think>", text)
        self.assertNotIn("用户问", text)
        self.assertEqual(tool_calls, [])

    # ④ 推理后直接进工具调用（无正文）：也先闭合 <think>，绝不把后文吞进思考块。
    def test_reasoning_then_tool_call_closes_think(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning_content":"该用搜索工具"}}]}'),
            _sse('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"web_search","arguments":"{\\"q\\":\\"x\\"}"}}]}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, tool_calls) = _drive(lines)
        streamed = self._texts(events)
        self.assertEqual(streamed, "<think>该用搜索工具</think>", "推理后进工具调用应闭合思考块、不再多吐别的")
        self.assertEqual(text, "", "无正文时返回正文应为空")
        self.assertEqual(len(tool_calls), 1)
        self.assertEqual(tool_calls[0]["name"], "web_search")

    # ⑤ 流结束时思考块还开着（只想没答）：补闭合，绝不留半个开标签。
    def test_unclosed_think_is_closed_at_stream_end(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning_content":"想了半天没结论"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, _tc) = _drive(lines)
        streamed = self._texts(events)
        self.assertEqual(streamed, "<think>想了半天没结论</think>", "流结束时未闭合的思考块应被补上 </think>")
        self.assertEqual(text, "")

    # ⑥ 历史里的 <think> 在拼下一轮请求时被剥掉、绝不回灌模型；落单标签也清。
    def test_history_assistant_think_is_stripped(self):
        history = [
            {"role": "user", "content": "今天天气？"},
            {"role": "assistant", "content": "<think>用户在问天气，我查一下</think>今天晴。"},
            {"role": "user", "content": "那明天呢？"},
        ]
        msgs = agent._openai_messages("系统词", history)
        asst = [m for m in msgs if m.get("role") == "assistant"]
        self.assertEqual(len(asst), 1)
        self.assertEqual(asst[0]["content"], "今天晴。", "助手历史里的思考块应被剥掉、绝不回灌")
        # 用户消息绝不动（即便里面真带 <think> 字样也按用户原话保留——只剥助手的）
        users = [m for m in msgs if m.get("role") == "user"]
        self.assertEqual(users[0]["content"], "今天天气？")
        self.assertEqual(users[1]["content"], "那明天呢？")

    def test_history_strip_handles_stray_tags(self):
        # 落单开标签（只开没闭，比如生成被中途停止）也要清干净
        history = [{"role": "assistant", "content": "答案在这<think>没说完的思考"}]
        msgs = agent._openai_messages("sys", history)
        self.assertEqual(msgs[-1]["content"], "答案在这")

    # ⑥' 口径门禁（改一处先摸全链）：个别模型/中转把推理内联成 <thinking>…</thinking>（带 ing 的长写法），
    #    引擎剥思考必须和前端 utils/markdown.ts、后端 core/text-clean.ts 的 stripThink 完全一致——两边都认 <thinking>，
    #    引擎若只认 <think>，这段思考就会被原样回灌模型（白吃 token、违背「别把推理喂回」），而展示/交付却剥了→口径打架。
    def test_strip_think_handles_thinking_long_form(self):
        # 成对 <thinking>…</thinking> 整段剥掉、只留答案
        self.assertEqual(agent._strip_think("<thinking>想想看</thinking>答案"), "答案")
        # 大小写不敏感（与前端/后端 /gi 一致）
        self.assertEqual(agent._strip_think("<Thinking>想想看</Thinking>答案"), "答案")
        # 落单开标签（只开没闭）连内容一起清
        self.assertEqual(agent._strip_think("答案在这<thinking>没说完"), "答案在这")
        # 残留落单闭标签只去标签
        self.assertEqual(agent._strip_think("答案</thinking>"), "答案")
        # 纯正文不含标签 → 一字不动
        self.assertEqual(agent._strip_think("你好，用户。"), "你好，用户。")

    def test_history_assistant_thinking_long_form_is_stripped(self):
        # 端到端：<thinking> 长写法的助手历史，拼下一轮请求时同样被剥、绝不回灌
        history = [
            {"role": "assistant", "content": "<thinking>用户在问天气</thinking>今天晴。"},
        ]
        msgs = agent._openai_messages("sys", history)
        asst = [m for m in msgs if m.get("role") == "assistant"]
        self.assertEqual(asst[-1]["content"], "今天晴。", "<thinking> 长写法的思考块也应被剥、绝不回灌")

    # ⑦ 不回归：纯 content 的普通模型逐字一致、绝不平白多出 <think>。
    def test_plain_content_model_unchanged_no_spurious_think(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"content":"你好"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"，用户。"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, _tc) = _drive(lines)
        streamed = self._texts(events)
        self.assertEqual(streamed, "你好，用户。", "无 reasoning_content 时不该多出任何 <think>")
        self.assertNotIn("<think>", streamed)
        self.assertEqual(text, "你好，用户。")

    # ⑧ 通用化（用户 2026-06-27「所有模型都要显示，以后新配置别的也别又不显示」）：
    #    用 reasoning 字段（OpenRouter 等聚合网关）而非 reasoning_content 的推理模型，照样实时显示思考。
    def test_reasoning_field_alias_streams_thinking(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning":"先想想，"}}]}'),
            _sse('data: {"choices":[{"delta":{"reasoning":"再回答。"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"好的。"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, _tc) = _drive(lines)
        streamed = self._texts(events)
        self.assertEqual(streamed, "<think>先想想，再回答。</think>好的。", repr(streamed))
        self.assertEqual(text, "好的。", "reasoning 字段同样不计入正文")
        self.assertNotIn("<think>", text)

    # ⑧ 通用化：个别网关把 reasoning 包成对象（{"text": ...}）——也能取出实时显示。
    def test_reasoning_object_form_streams_thinking(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning":{"text":"对象式推理"}}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"答案"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, _tc) = _drive(lines)
        streamed = self._texts(events)
        self.assertEqual(streamed, "<think>对象式推理</think>答案", repr(streamed))
        self.assertEqual(text, "答案")

    # ⑨ 交错（Qwen3 / GLM 思考档等「想—答—又想—再答」）：每段推理各自 <think> 包好实时显示，
    #    每段答案随后逐字吐；返回正文只把答案拼起来、绝不混进任何一段推理（前端把多段思考归一进一张卡片）。
    def test_interleaved_reasoning_and_answer(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning_content":"先想第一步"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"第一段答案。"}}]}'),
            _sse('data: {"choices":[{"delta":{"reasoning_content":"再想第二步"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"第二段答案。"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, tool_calls) = _drive(lines)
        streamed = self._texts(events)
        # 两段推理各自闭合成块、答案夹在中间——绝不把第二段推理吞进答案、也绝不让思考块跨过答案不闭合
        self.assertEqual(
            streamed,
            "<think>先想第一步</think>第一段答案。<think>再想第二步</think>第二段答案。",
            repr(streamed),
        )
        self.assertEqual(text, "第一段答案。第二段答案。", "返回正文只含两段答案、不含任何推理")
        self.assertNotIn("先想", text)
        self.assertNotIn("再想", text)
        self.assertEqual(tool_calls, [])

    # ⑩ 不回归 + 不冲突：少数模型（QwQ 等）把思考**直接当成普通 content** 内联成 <think>…</think> 文本发来，
    #    没有 reasoning_content 字段。引擎对这种正文一字不动地透传（既不再多包一层 <think>、也不在引擎侧剥）——
    #    剥离交付出口（后端 stripThink / 前端 extractThink，已全链覆盖），引擎只保证不破坏、不双重包裹。
    def test_literal_think_in_content_passes_through_without_double_wrap(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"content":"<think>我想想</think>"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"最终答案。"}}]}'),
            _sse("data: [DONE]"),
        ]
        events, (text, _tc) = _drive(lines)
        streamed = self._texts(events)
        # 原样透传：不出现「<think><think>」这种双重包裹，正文与流逐字一致
        self.assertEqual(streamed, "<think>我想想</think>最终答案。", repr(streamed))
        self.assertNotIn("<think><think>", streamed)
        self.assertEqual(text, "<think>我想想</think>最终答案。", "内联思考随正文原样透传，剥离交付出口处理")


class TestExtractReasoningDelta(unittest.TestCase):
    """字段族统一抽取：覆盖各家推理字段名/包法，普通 delta 一律 None（不回归）。"""

    def test_reasoning_content_str(self):
        self.assertEqual(agent._extract_reasoning_delta({"reasoning_content": "想"}), "想")

    def test_reasoning_str(self):
        self.assertEqual(agent._extract_reasoning_delta({"reasoning": "想"}), "想")

    def test_reasoning_content_takes_priority(self):
        # 两个都在时优先 reasoning_content（DeepSeek 原生字段，最权威）
        self.assertEqual(
            agent._extract_reasoning_delta({"reasoning_content": "A", "reasoning": "B"}), "A"
        )

    def test_object_form_text(self):
        self.assertEqual(agent._extract_reasoning_delta({"reasoning": {"text": "x"}}), "x")

    def test_object_form_content(self):
        self.assertEqual(agent._extract_reasoning_delta({"reasoning": {"content": "y"}}), "y")

    def test_plain_delta_returns_none(self):
        self.assertIsNone(agent._extract_reasoning_delta({"content": "正文"}))
        self.assertIsNone(agent._extract_reasoning_delta({}))
        self.assertIsNone(agent._extract_reasoning_delta(None))

    def test_empty_reasoning_is_none(self):
        self.assertIsNone(agent._extract_reasoning_delta({"reasoning_content": ""}))
        self.assertIsNone(agent._extract_reasoning_delta({"reasoning": {}}))


class TestRunAgentReasoningEndToEnd(unittest.TestCase):
    """端到端门禁：走**完整** run_agent → _run_one → _loop_openai → _one_openai_call 整条引擎管道
    （含系统提示拼装、上下文压缩、收尾兜底、done 收尾），确认深度思考不是只在最内层函数里对、
    而是真能从引擎出口流出来——此前所有推理门禁都只单测最内层 _one_openai_call，这条补整条链。
    病根复盘：用户反馈「深度思考时有时无」，根因之一就是只验了零件没验整机；这条把整机钉死。"""

    def setUp(self):
        fresh_plan_state(self)  # 整条主循环：挂着没做完的计划会接着干（多调一次模型），本条从空计划起

    def test_reasoning_survives_full_run_agent_pipeline(self):
        lines = [
            _sse('data: {"choices":[{"delta":{"reasoning_content":"先想想天气"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"今天"}}]}'),
            _sse('data: {"choices":[{"delta":{"content":"晴。"}}]}'),
            _sse("data: [DONE]"),
        ]
        orig = agent._open_with_retry
        agent._open_with_retry = lambda url, req, **kw: _FakeResp(lines)
        try:
            provider = {"type": "openai", "baseURL": "http://x/v1", "apiKey": "k", "model": "deepseek-r1"}
            events = list(agent.run_agent([provider], [{"role": "user", "content": "今天天气？"}]))
        finally:
            agent._open_with_retry = orig
        streamed = "".join(e["text"] for e in events if e.get("type") == "text")
        # 整条管道跑完：推理被 <think> 包住实时吐、答案随后——和单测最内层一字不差
        self.assertEqual(streamed, "<think>先想想天气</think>今天晴。", repr(streamed))
        # 整条链以 done 收尾（前端据此判一轮结束），且全程没冒错
        self.assertTrue(any(e.get("type") == "done" for e in events), "整条管道应以 done 收尾")
        self.assertFalse(any(e.get("type") == "error" for e in events), "正常推理不该出任何 error 事件")


if __name__ == "__main__":
    unittest.main()
