# -*- coding: utf-8 -*-
"""P1-16：三协议工具结果必须保留真实成败，Run 内成功副作用不得跨模型重放。"""
import json
import os
import tempfile
import unittest
from unittest import mock

from owlagent_engine import agent, agentturn
from owlagent_engine.execution_state import ToolOutcome, run_scope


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


def _openai_calls(calls):
    lines = []
    for i, (name, arguments) in enumerate(calls):
        lines.append(_data({"choices": [{
            "delta": {"tool_calls": [{
                "index": i,
                "id": f"call_{i}",
                "type": "function",
                "function": {"name": name, "arguments": arguments},
            }]},
            "finish_reason": "tool_calls" if i == len(calls) - 1 else None,
        }]}))
    lines.append(b"data: [DONE]\n\n")
    return _FakeResp(lines)


def _openai_text(text="完成"):
    return _FakeResp([
        _data({"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]}),
        b"data: [DONE]\n\n",
    ])


def _anthropic_calls(calls):
    lines = []
    for i, (name, arguments) in enumerate(calls):
        lines += _event("content_block_start", {
            "index": i,
            "content_block": {"type": "tool_use", "id": f"tool_{i}", "name": name},
        })
        lines += _event("content_block_delta", {
            "index": i,
            "delta": {"type": "input_json_delta", "partial_json": arguments},
        })
    lines += _event("message_stop", {})
    return _FakeResp(lines)


def _anthropic_text(text="完成"):
    return _FakeResp(
        _event("content_block_start", {"index": 0, "content_block": {"type": "text"}})
        + _event("content_block_delta", {
            "index": 0, "delta": {"type": "text_delta", "text": text},
        })
        + _event("message_stop", {})
    )


class TestProtocolToolOutcome(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="owl-tool-outcome-")
        self.env = mock.patch.dict(os.environ, {
            "OWLAGENT_APP_DATA": os.path.join(self.tmp.name, "app"),
            "OWLAGENT_FS_ROOT": self.tmp.name,
        }, clear=False)
        self.env.start()
        agentturn.reset()

    def tearDown(self):
        agentturn.reset()
        self.env.stop()
        self.tmp.cleanup()

    def _run_protocol(self, protocol, side):
        calls = [("write_file", '{"path":"denied.md","content":"MUST_NOT_LAND","append":true}')]
        if protocol == "openai":
            streams = [_openai_calls(calls), _openai_text()]
            patcher = mock.patch.object(agent, "open_with_param_fallback", side_effect=streams)
            provider = {"type": "openai", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "m"}
            loop = lambda: agent._loop_openai(provider, "sys", [])
        else:
            streams = [_anthropic_calls(calls), _anthropic_text()]
            patcher = mock.patch.object(agent, "_anthropic_send", side_effect=streams)
            provider = {"type": "anthropic", "baseURL": "http://stub.invalid/v1", "apiKey": "k", "model": "m"}
            loop = lambda: agent._loop_anthropic(provider, "sys", [])
        bad_side = dict(side)
        bad_side["file"] = {"name": "must-not-emit.txt", "b64": "AA==", "mime": "text/plain"}
        with patcher, mock.patch.object(agent, "run_tool", return_value=("工具未执行", bad_side)):
            events = list(loop())
        return events

    def test_refusal_and_error_never_emit_files_or_success_handoff(self):
        for protocol in ("openai", "anthropic"):
            for key in ("refused", "error"):
                with self.subTest(protocol=protocol, key=key):
                    agentturn.reset()
                    events = self._run_protocol(protocol, {key: True})
                    self.assertFalse(any(e.get("type") in ("file", "files_changed") for e in events),
                                     f"{protocol}/{key} 不得发文件成功事件：{events}")
                    log = agentturn.work_log_text()
                    self.assertIn("未成功", log)
                    self.assertNotIn("每一步**都已经成功执行完毕**", log)

    def test_receipt_scope_is_run_and_workspace_bound(self):
        args = {"path": "a.md", "content": "X", "append": True}
        with run_scope(workspace=self.tmp.name, run_id="run-a") as scope:
            key = scope.receipt_key("write_file", args)
            scope.save_successful_receipt(key, ToolOutcome.from_result(("已写入", {})))
            scope.note_handoff()
            self.assertTrue(scope.successful_receipt(key).reused)
        with run_scope(workspace=self.tmp.name, run_id="run-b") as other_run:
            self.assertIsNone(other_run.successful_receipt(other_run.receipt_key("write_file", args)))
        other_workspace = os.path.join(self.tmp.name, "other")
        with run_scope(workspace=other_workspace, run_id="run-c") as other_root:
            self.assertIsNone(other_root.successful_receipt(other_root.receipt_key("write_file", args)))

    def test_confirm_is_structurally_not_success(self):
        outcome = ToolOutcome.from_result(("等待确认", {"confirm": {"action": "write"}}))
        self.assertEqual(outcome.status, "pending_confirmation")
        self.assertFalse(outcome.succeeded)

    def test_cross_provider_repeated_append_uses_receipt_but_batch_arguments_still_run(self):
        args_same_a = '{"path":"a.md","content":"X","append":true}'
        args_same_b = '{"append":true,"content":"X","path":"a.md"}'
        args_other = '{"path":"b.md","content":"Y","append":true}'
        providers = [
            {"type": "openai", "baseURL": "http://a.invalid/v1", "apiKey": "k", "model": "a"},
            {"type": "openai", "baseURL": "http://b.invalid/v1", "apiKey": "t", "model": "b"},
        ]
        streams = [
            _openai_calls([("write_file", args_same_a)]),
            RuntimeError("primary failed after successful tool"),
            _openai_calls([("write_file", args_same_b), ("write_file", args_other)]),
            _openai_text("已完成"),
        ]
        executed = []

        def fake_tool(name, arguments):
            args = json.loads(arguments) if isinstance(arguments, str) else dict(arguments)
            executed.append((name, args["path"], args["content"]))
            return f"已追加 {args['path']}：{args['content']}", {}

        with mock.patch.object(agent, "open_with_param_fallback", side_effect=streams), \
                mock.patch.object(agent, "run_tool", side_effect=fake_tool):
            events = list(agent.run_agent(providers, [{"role": "user", "content": "追加两批材料"}]))
        self.assertEqual(executed, [
            ("write_file", "a.md", "X"),
            ("write_file", "b.md", "Y"),
        ], f"同一成功回执只能执行一次，不同参数必须照常执行：{executed}; events={events}")
        self.assertEqual(events[-1].get("type"), "done")
        self.assertFalse(any(e.get("type") == "error" for e in events))

    def test_receipt_is_for_handoff_replay_only_and_only_once_per_hop(self):
        # 2026-11-20 真机：改对了输入再原样重试，拿回来的是上一次的原文（用时 0.0 秒）。回执复用只管「换模型接手后的重放」。
        args = {"action": "pack", "pack": "X", "pack_step": "film"}
        with run_scope(workspace=self.tmp.name, run_id="run-repeat") as scope:
            key = scope.receipt_key("showcase_animation", args)
            scope.save_successful_receipt(key, ToolOutcome.from_result(("第一次的结果", {})))
            self.assertIsNone(scope.successful_receipt(key), "同一家模型自己再调一次，必须真执行，不许拿旧回执顶")
            scope.note_handoff()
            first = scope.successful_receipt(key)
            self.assertTrue(first is not None and first.reused and first.receipt == "第一次的结果", "换模型接手后的重放才复用")
            self.assertIsNone(scope.successful_receipt(key), "接手的那家重放过一次以后再调，同样是有意为之，要真执行")
            scope.save_successful_receipt(key, ToolOutcome.from_result(("接手后真做的结果", {})))
            scope.note_handoff()
            self.assertEqual(scope.successful_receipt(key).receipt, "接手后真做的结果", "再交棒时复用的是最近一次真做的结果")

    def test_same_model_repeating_an_identical_call_executes_it_again(self):
        same = '{"command":"run-the-tests"}'
        streams = [
            _openai_calls([("run_command", same)]),
            _openai_calls([("run_command", same)]),
            _openai_calls([("run_command", same)]),
            _openai_text("跑完了"),
        ]
        results = iter(["第 1 次：通过", "第 2 次：有 1 条失败", "第 3 次：通过"])
        executed = []

        def fake_tool(name, arguments):
            text = next(results)
            executed.append(text)
            return text, {}

        provider = [{"type": "openai", "baseURL": "http://a.invalid/v1", "apiKey": "k", "model": "a"}]
        with mock.patch.object(agent, "open_with_param_fallback", side_effect=streams), \
                mock.patch.object(agent, "run_tool", side_effect=fake_tool):
            events = list(agent.run_agent(provider, [{"role": "user", "content": "改完再跑一遍"}]))
        self.assertEqual(len(executed), 3, f"同样的命令调了三次就要真跑三次：{executed}; events={events}")
        summaries = [e.get("summary") for e in events if e.get("type") == "tool_result"]
        self.assertTrue(any("有 1 条失败" in str(s) for s in summaries), f"第二次的真实结果必须回到模型手里，不能被第一次的「通过」盖住：{summaries}")
        self.assertEqual(events[-1].get("type"), "done")


if __name__ == "__main__":
    unittest.main()
