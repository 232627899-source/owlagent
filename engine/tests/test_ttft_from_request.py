# -*- coding: utf-8 -*-
"""首字计时从发请求起算、工具轮也打点（2026-09-26 本机自检 F-04：响应头到了才开始计——先回头再吐字的中转站全记成 0，
纯工具轮没有首字）。钉死：两条协议里，接口先慢 0.25 秒才回头、随后立刻吐字 → 首字 ≥ 0.2 秒（不再是 0）；
纯工具调用的一轮首字有值。"""
import json
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import agent, agentusage  # noqa: E402


class _FakeResp:
    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def __iter__(self):
        for blk in self._lines:
            for ln in blk.split(chr(10).encode()):
                yield ln + chr(10).encode()

    def read(self):
        return b"".join(self._lines)


def _sse(obj, event=None):
    head = ("event: " + event + "\n") if event else ""
    return (head + "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


def _usage(gen):
    out = []
    while True:
        try:
            out.append(next(gen))
        except StopIteration:
            break
    return [e for e in out if e.get("type") == "usage"][0]


def _slow(lines, wait=0.25):
    def fake_open(url, req, **kw):
        time.sleep(wait)  # 连接 + 排队 + 预填充：响应头迟迟才到
        return _FakeResp(lines)
    return fake_open


class TestTtftFromRequest(unittest.TestCase):
    def setUp(self):
        agentusage.reset_no_usage()
        self._orig = agent._open_with_retry

    def tearDown(self):
        agent._open_with_retry = self._orig
        agentusage.reset_no_usage()

    def test_openai_counts_the_wait_before_the_headers(self):
        agent._open_with_retry = _slow([_sse({"choices": [{"delta": {"content": "你好"}}]}), b"data: [DONE]\n\n"])
        u = _usage(agent._one_openai_call("https://x.invalid/v1/chat/completions", "k", "m", [{"role": "user", "content": "hi"}], allow_tools=False))
        self.assertGreaterEqual(u["ttft_ms"], 200)

    def test_openai_tool_only_round_has_a_first_token_time(self):
        agent._open_with_retry = _slow([_sse({"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": "c1", "type": "function", "function": {"name": "list_dir", "arguments": "{}"}}]}}]}), b"data: [DONE]\n\n"], 0.05)
        u = _usage(agent._one_openai_call("https://x.invalid/v1/chat/completions", "k", "m", [{"role": "user", "content": "hi"}], allow_tools=True))
        self.assertIsNotNone(u["ttft_ms"])

    def test_anthropic_counts_the_wait_and_tool_blocks(self):
        agent._open_with_retry = _slow([
            _sse({"type": "message_start", "message": {"usage": {"input_tokens": 3}}}, "message_start"),
            _sse({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "t1", "name": "list_dir", "input": {}}}, "content_block_start"),
            _sse({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{}"}}, "content_block_delta"),
            _sse({"type": "content_block_stop", "index": 0}, "content_block_stop"),
            _sse({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}}, "message_delta"),
            _sse({"type": "message_stop"}, "message_stop"),
        ])
        u = _usage(agent._one_anthropic_call("https://x.invalid/v1/messages", "tok", "claude-x", [{"type": "text", "text": "sys"}],
                                             [{"role": "user", "content": "hi"}], allow_tools=False))
        self.assertGreaterEqual(u["ttft_ms"], 200)


if __name__ == "__main__":
    unittest.main()
