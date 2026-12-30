# -*- coding: utf-8 -*-
"""P1-18：致命模型超时必须关闭响应、丢弃晚期 usage 并穿透到退 75。"""
import contextlib
import io
import json
import threading
import unittest
from unittest import mock

from owlagent_engine import agent, cli, cli_chat, digest, tools


def _data(obj):
    return ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


def _event(etype, obj):
    data = dict(obj)
    data.setdefault("type", etype)
    return [("event: " + etype + "\n").encode("utf-8"), _data(data), b"\n"]


class _BlockingResp:
    def __init__(self, *, body=b"", lines=()):
        self.body = body
        self.lines = list(lines)
        self.closed_count = 0
        self.closed = threading.Event()
        self.read_started = threading.Event()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()
        return False

    def close(self):
        self.closed_count += 1
        self.closed.set()

    def read(self):
        self.read_started.set()
        self.closed.wait(2)
        return self.body

    def __iter__(self):
        self.read_started.set()
        self.closed.wait(2)
        return iter(self.lines)


class _Opener:
    def __init__(self, resp):
        self.resp = resp

    def open(self, req, timeout=None):
        return self.resp


class TestDeadlineResourceContract(unittest.TestCase):
    def test_all_protocols_close_response_and_drop_late_usage(self):
        for protocol in ("openai", "anthropic"):
            with self.subTest(protocol=protocol):
                events = []
                worker_done = threading.Event()
                provider = {
                    "type": protocol if protocol != "openai" else "openai-compatible",
                    "baseURL": "http://stub.invalid/v1",
                    "apiKey": "k",
                    "model": "m",
                }
                if protocol == "openai":
                    resp = _BlockingResp(body=json.dumps({
                        "choices": [{"message": {"content": "late"}}],
                        "usage": {"prompt_tokens": 3, "completion_tokens": 2},
                    }).encode("utf-8"))
                    complete = lambda: digest._complete_openai(provider, "sys", "user", 5)
                    patcher = mock.patch.object(digest, "build_opener", return_value=_Opener(resp))
                else:
                    provider["type"] = "anthropic"
                    resp = _BlockingResp(lines=(
                        _event("message_start", {"message": {"usage": {"input_tokens": 3}}})
                        + _event("content_block_delta", {
                            "index": 0, "delta": {"type": "text_delta", "text": "late"},
                        })
                        + _event("message_delta", {"usage": {"output_tokens": 2}})
                        + _event("message_stop", {})
                    ))
                    complete = lambda: digest._complete_anthropic(provider, "sys", "user", 5)
                    patcher = mock.patch.object(digest, "build_opener", return_value=_Opener(resp))

                def call():
                    try:
                        return complete()
                    finally:
                        worker_done.set()

                with patcher, mock.patch.object(tools, "_task_event", side_effect=events.append):
                    with self.assertRaises(digest.FatalModelTimeout):
                        digest._call_with_deadline(call, deadline_s=0.02)
                self.assertGreater(resp.closed_count, 0, "超时必须实际关闭响应，而不是只停止等待")
                self.assertTrue(worker_done.wait(1), "假响应关闭后工作线程必须能够收尾")
                self.assertEqual(events, [], f"{protocol} 关闭后不得再发晚期 usage：{events}")


class TestFatalPropagationContract(unittest.TestCase):
    def tearDown(self):
        tools.set_chat_providers(None)
        tools.set_task_event(None)
        tools.set_task_progress(None)
        agent.set_retry_event_hook(None)

    @staticmethod
    def providers():
        return [
            {"type": "openai", "baseURL": "http://bad.invalid", "model": "bad", "apiKey": "k"},
            {"type": "openai", "baseURL": "http://good.invalid", "model": "good", "apiKey": "k"},
        ]

    def test_moa_expert_and_tool_fallbacks_preserve_fatal_but_not_ordinary_errors(self):
        providers = self.providers()

        def fatal(provider, *_args, **_kwargs):
            if provider["model"] == "bad":
                raise digest.FatalModelTimeout("fatal timeout")
            return "可用回答"

        with mock.patch.object(digest, "_complete", side_effect=fatal):
            with self.assertRaises(digest.FatalModelTimeout):
                tools._moa_consult(providers, "问题", 0)
            active = {"moa": False, "deep": True, "providers": [providers[0]],
                      "synthProvider": None, "temp_moa": False, "temp_deep": False}
            with self.assertRaises(digest.FatalModelTimeout):
                list(tools.run_expert_thinking(active, [{"role": "user", "content": "深想"}]))
            tools.set_chat_providers(providers)
            with self.assertRaises(digest.FatalModelTimeout):
                tools.run_tool("consult_models", {"question": "问题"})

        def ordinary(provider, *_args, **_kwargs):
            if provider["model"] == "bad":
                raise RuntimeError("ordinary network failure")
            return "备用模型回答"

        with mock.patch.object(digest, "_complete", side_effect=ordinary):
            result = tools._moa_consult(providers, "问题", 0)
            self.assertTrue(result["single"])
            self.assertIn("备用模型回答", result["text"])
            self.assertEqual(digest._summarize(providers, "sys", "user"), "备用模型回答")

    def test_summarize_fatal_never_switches_to_backup(self):
        providers = self.providers()
        calls = []

        def fatal(provider, *_args, **_kwargs):
            calls.append(provider["model"])
            if provider["model"] == "bad":
                raise digest.FatalModelTimeout("fatal timeout")
            return "不应使用"

        with mock.patch.object(digest, "_complete", side_effect=fatal):
            with self.assertRaises(digest.FatalModelTimeout):
                digest._summarize(providers, "sys", "user")
        self.assertEqual(calls, ["bad"])

    def test_chat_preprocess_and_main_loop_fatal_both_exit_75(self):
        for mode in ("condense", "agent"):
            with self.subTest(mode=mode):
                req = {
                    "providers": [{"type": "openai", "baseURL": "http://stub.invalid", "model": "m"}],
                    "messages": [{"role": "user", "content": "你好"}],
                }

                def fatal_agent(*_args):
                    if mode == "agent":
                        raise digest.FatalModelTimeout("agent fatal")
                    return iter(())

                buf = io.StringIO()
                with mock.patch.object(cli, "_wire_capability_contexts", lambda *args, **kwargs: None), \
                        mock.patch.object(cli, "run_agent", side_effect=fatal_agent), \
                        mock.patch.object(digest, "condense_media",
                                          side_effect=digest.FatalModelTimeout("condense fatal") if mode == "condense" else None), \
                        mock.patch("owlagent_engine.imagedesc.describe_images_for_textonly", return_value=0), \
                        contextlib.redirect_stdout(buf):
                    with self.assertRaises(SystemExit) as stopped:
                        cli_chat.run_chat_payload(req)
                self.assertEqual(stopped.exception.code, 75)
                events = [json.loads(line) for line in buf.getvalue().splitlines() if line.strip()]
                self.assertTrue(any(e.get("type") == "recoverable_restart" for e in events), events)


if __name__ == "__main__":
    unittest.main()
