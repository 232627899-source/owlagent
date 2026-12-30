# -*- coding: utf-8 -*-
"""P1-15：模型流与子代理只有取得正常终态才算完成；半截正文不得冒充成功。"""
import io
import json
import subprocess
import tempfile
import unittest
from unittest import mock

from owlagent_engine import agent, delegate, tools


class _FakeResp:
    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def __iter__(self):
        return iter(self._lines)


def _data(obj):
    return ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


def _event(etype, obj):
    data = dict(obj)
    data.setdefault("type", etype)
    return [
        ("event: " + etype + "\n").encode("utf-8"),
        _data(data),
        b"\n",
    ]


class TestProtocolTerminalContract(unittest.TestCase):
    def setUp(self):
        self._open = mock.patch.object(agent, "_open_with_retry")
        self.fake_open = self._open.start()

    def tearDown(self):
        self._open.stop()

    def test_openai_half_then_clean_eof_is_recoverable(self):
        self.fake_open.return_value = _FakeResp([
            _data({"choices": [{"delta": {"content": "HALF"}, "finish_reason": None}]}),
        ])
        state = {}
        with self.assertRaises(agent._Recoverable):
            list(agent._one_openai_call(
                "http://stub.invalid/v1/chat/completions", "k", "m", [], allow_tools=False, _state=state))
        self.assertEqual(state.get("partial"), "HALF", "已吐出的半截仍可留底续写")
        self.assertFalse(state.get("done_seen", False))

    def test_openai_valid_finish_reason_is_a_terminal_without_done(self):
        self.fake_open.return_value = _FakeResp([
            _data({"choices": [{"delta": {"content": "完整"}, "finish_reason": "stop"}]}),
        ])
        gen = agent._one_openai_call(
            "http://stub.invalid/v1/chat/completions", "k", "m", [], allow_tools=False, _state={})
        events = []
        with self.assertRaises(StopIteration) as stopped:
            while True:
                events.append(next(gen))
        self.assertEqual(stopped.exception.value, ("完整", []))
        self.assertEqual("".join(e.get("text", "") for e in events if e.get("type") == "text"), "完整")

    def test_anthropic_half_then_clean_eof_is_recoverable(self):
        lines = []
        lines += _event("content_block_start", {"index": 0, "content_block": {"type": "text"}})
        lines += _event("content_block_delta", {
            "index": 0, "delta": {"type": "text_delta", "text": "HALF"},
        })
        self.fake_open.return_value = _FakeResp(lines)
        state = {}
        with self.assertRaises(agent._Recoverable):
            list(agent._one_anthropic_call(
                "http://stub.invalid/v1/messages", "t", "claude-x", [], [], _state=state))
        self.assertEqual(state.get("partial"), "HALF")
        self.assertFalse(state.get("done_seen", False))

    def test_fragmented_arguments_and_usage_only_tail(self):
        def piece(index, text):
            return {"index": index, "id": str(index), "function": {"name": "lookup", "arguments": text}}

        fragments = [[piece(1, '{"q":"乙'), piece(0, '{"q":"甲')], [piece(0, '"}'), piece(1, '"}')]]
        self.fake_open.return_value = _FakeResp([
            _data(None),
            *[_data({"choices": [{"delta": {"tool_calls": group}}]}) for group in fragments],
            _data({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
            _data({"choices": [], "usage": {"completion_tokens": 7}}),
        ])
        gen = agent._one_openai_call("http://stub.invalid/v1/chat/completions", "k", "m", [], tool_specs=[])
        usage = []
        with self.assertRaises(StopIteration) as stopped:
            while True:
                ev = next(gen)
                if ev["type"] == "usage":
                    usage.append(ev["output_tokens"])
        self.assertEqual(usage, [7])
        self.assertEqual([v["arguments"] for v in stopped.exception.value[1]], ['{"q":"甲"}', '{"q":"乙"}'])

    def test_partial_preserved_after_read_error_and_cancel(self):
        for protocol in ("openai", "anthropic"):
            for cancel in (True, False):
                def chunks():
                    if protocol == "anthropic":
                        yield from _event("content_block_start", {"index": 0, "content_block": {"type": "text"}})
                    for value in ("段一", "段二"):
                        if protocol == "anthropic":
                            yield from _event("content_block_delta", {
                                "index": 0, "delta": {"type": "text_delta", "text": value}})
                        else:
                            yield _data({"choices": [{"delta": {"content": value}}]})
                    raise ConnectionResetError("simulated reset")

                with self.subTest(protocol=protocol, cancel=cancel):
                    self.fake_open.return_value = _FakeResp(chunks())
                    state = {"partial": "已有内容"}
                    if protocol == "openai":
                        stream = agent._one_openai_call("http://stub.invalid", "k", "m", [], False, _state=state)
                    else:
                        stream = agent._one_anthropic_call("http://stub.invalid", "k", "m", [], [], False, _state=state)
                    self.assertEqual(next(stream), {"type": "text", "text": "段一"})
                    self.assertTrue(state["answered"])
                    if cancel:
                        stream.close()
                    else:
                        self.assertEqual(next(stream), {"type": "text", "text": "段二"})
                        with self.assertRaises(agent._Recoverable):
                            next(stream)
                    self.assertEqual(state["partial"], "已有内容段一" if cancel else "已有内容段一段二")

    def test_anthropic_rebuilds_signed_thinking_and_tool_json(self):
        lines = []
        for index, kind, deltas in (
            (0, "thinking", [("thinking", "思"), ("thinking", "考"), ("signature", "A"), ("signature", "B")]),
            (1, "tool_use", [("partial_json", '{"n":'), ("partial_json", '123}')]),
        ):
            lines += _event("content_block_start", {"index": index, "content_block": {
                "type": kind, "id": "id", "name": "lookup"}})
            for key, value in deltas:
                event = "input_json_delta" if key == "partial_json" else key + "_delta"
                lines += _event("content_block_delta", {"index": index, "delta": {"type": event, key: value}})
        lines += _event("message_stop", {})
        self.fake_open.return_value = _FakeResp(lines)
        stream = agent._one_anthropic_call("http://stub.invalid", "k", "m", [], [], tool_specs=[])
        with self.assertRaises(StopIteration) as stopped:
            while True:
                next(stream)
        text, calls, blocks = stopped.exception.value
        self.assertEqual(text, "")
        self.assertEqual(calls[0]["arguments"], '{"n":123}')
        self.assertEqual(blocks, [{"type": "thinking", "thinking": "思考", "signature": "AB"},
                                 {"type": "tool_use", "name": "lookup", "id": "id", "input": {"n": 123}}])


class _Child:
    def __init__(self, events, exit_code=0):
        self.stdin = io.BytesIO()
        self.stdout = io.BytesIO(b"".join(
            json.dumps(ev, ensure_ascii=False).encode("utf-8") + b"\n" for ev in events))
        self.stderr = io.BytesIO(b"")
        self.exit_code = exit_code
        self.killed = False

    def kill(self):
        self.killed = True
        self.exit_code = -9

    def poll(self):
        return self.exit_code

    def wait(self, timeout=None):
        return self.exit_code


def _child_events(*events):
    return list(events)


class TestDelegateTerminalContract(unittest.TestCase):
    def test_delta_error_eof_returns_error_not_half_as_success(self):
        child = _Child(_child_events(
            {"type": "delta", "text": "HALF"},
            {"type": "error", "error": "连接中断"},
        ))
        with mock.patch.object(subprocess, "Popen", return_value=child):
            text, err = delegate._run_delegate_subtask(
                [{"type": "openai", "baseURL": "http://t", "model": "m"}], "任务", 60)
        self.assertIsNone(text, "error 必须优先于已收到的半截正文")
        self.assertIn("连接中断", err)

    def test_done_with_nonzero_exit_is_not_success(self):
        child = _Child(_child_events(
            {"type": "delta", "text": "HALF"},
            {"type": "done"},
        ), exit_code=7)
        with mock.patch.object(subprocess, "Popen", return_value=child):
            text, err = delegate._run_delegate_subtask(
                [{"type": "openai", "baseURL": "http://t", "model": "m"}], "任务", 60)
        self.assertIsNone(text)
        self.assertIn("7", err)

    def test_delta_error_eof_retries_exactly_once(self):
        children = [
            _Child(_child_events(
                {"type": "delta", "text": "HALF"},
                {"type": "error", "error": "连接中断"},
            )),
            _Child(_child_events(
                {"type": "delta", "text": "重试后的完整成品"},
                {"type": "done"},
            )),
        ]
        providers = [{"type": "openai", "baseURL": "http://t", "model": "m"}]
        # 上一次验收留存的成功中间稿会触发断点恢复，绕过本用例要验证的重试。
        with tempfile.TemporaryDirectory() as workspace, mock.patch.dict("os.environ", OWLAGENT_FS_ROOT=workspace), \
                mock.patch.object(tools, "_CHAT_PROVIDERS", providers), \
                mock.patch.object(subprocess, "Popen", side_effect=children) as popen:
            out = tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "做甲"}]})
        self.assertEqual(popen.call_count, 2, "失败次必须恰好自动重试一次")
        self.assertIn("1 个成功", out)
        self.assertIn("重试后的完整成品", out)
        self.assertNotIn("HALF", out, "失败次的半截不得混入成功成品")


if __name__ == "__main__":
    unittest.main()
