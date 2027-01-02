"""长任务只认实际进展，不因心跳写入用户记录或重复提交。"""
import json
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest import mock

from owlagent_engine import agent, agentdraft, agentretry, delegate, digest, media_budget, procutil, toolheartbeat, tools


class Stream:
    def __init__(self, data):
        self.data = data

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def __iter__(self):
        for event in self.data:
            if event is None:
                yield b": ping\n"
            else:
                yield ("data: " + json.dumps(event) + "\n").encode()
            yield b"\n"


class ModelProgressTests(unittest.TestCase):
    def _run_cli(self, steps, *, fast=False, gap=False, messages=None, **extra):
        from owlagent_engine import cli_chat, wordcount
        calls, events = [], []

        def reply(*_args):
            calls.append(1)
            if gap and len(calls) == 1:
                wordcount.set_doc_gap(dict(name="交接清单", unit="字", target=1000, actual=120, gap=880))
            yield from steps[min(len(calls) - 1, len(steps) - 1)]

        self.addCleanup(wordcount.clear_doc_gap)
        with mock.patch.object(cli_chat, "_emit", events.append), \
                mock.patch.object(cli_chat, "_cli_run_agent", reply), \
                mock.patch("owlagent_engine.cli._wire_capability_contexts"):
            cli_chat.run_chat_payload({
                "messages": messages or [{"role": "user", "content": "写一份不少于1000字的交接报告，直接给正文"}],
                "providers": [{"type": "openai-compatible", "baseURL": "http://127.0.0.1/v1", "model": "local"}],
                "fastLane": fast, **extra,
            })
        return len(calls), events

    def test_cli_error_stops_word_count_and_document_followups(self):
        stop = dict(type="error", interrupted=True, reason="model_idle", error="等待超时")
        for gap in (False, True):
            with self.subTest(document_gap=gap):
                calls, events = self._run_cli([[dict(type="text", text="仅完成第一项"), stop]], gap=gap)
                self.assertEqual(calls, 1)
                self.assertEqual([e for e in events if e["type"] == "error"], [stop])
                self.assertEqual("".join(e["text"] for e in events if e["type"] == "delta"), "仅完成第一项")

    def test_cli_failure_during_supplement_never_starts_another(self):
        calls, events = self._run_cli([[dict(type="text", text="已核对第一项。")],
                                       [dict(type="error", reason="model_idle", interrupted=True)]])
        self.assertEqual(calls, 2)
        self.assertEqual(sum(e["type"] == "error" for e in events), 1)

    def test_cli_idle_during_fast_lane_never_erases_or_replays(self):
        from owlagent_engine.prompt import FAST_LANE_ESCALATION_MARK
        calls, events = self._run_cli([[dict(type="text", text="已收到文件。" + FAST_LANE_ESCALATION_MARK),
                                        dict(type="error", reason="model_idle", error="等待超时")]], fast=True)
        self.assertEqual(calls, 1)
        self.assertNotIn("turn_reset", [e["type"] for e in events])
        self.assertEqual("".join(e["text"] for e in events if e["type"] == "delta"), "已收到文件。")

    def test_cli_fast_tail_precedes_interruption_and_is_not_a_recovery(self):
        stop = dict(type="error", reason="model_idle", interrupted=True)
        for suffix, expected in (("这条", "这条"), ("<tool_call>", ""), ('<tool_call>{"name":"read_file","arguments":{}}</tool_call>', ""),
                                 ("<tool_call>示例</tool_call>是格式示例。", "<tool_call>示例</tool_call>是格式示例。")):
            with self.subTest(suffix=suffix):
                calls, events = self._run_cli([[dict(type="text", text="已核对。" + suffix), stop, dict(type="done")]], fast=True)
                self.assertEqual(calls, 1)
                end = events.index(stop)
                self.assertEqual("".join(e["text"] for e in events[:end] if e["type"] == "delta"), "已核对。" + expected)
                self.assertFalse(any(e["type"] in ("turn_reset", "delta", "done") for e in events[end:]))

    def test_interrupted_long_draft_is_not_annotated_as_a_finished_product(self):
        draft = "本章主要分析了" + "甲" * 230
        stop = dict(type="error", reason="model_idle", interrupted=True)
        calls, events = self._run_cli([[dict(type="text", text=draft), stop]])
        self.assertEqual(calls, 1)
        self.assertFalse(any(e["type"] in ("delta", "selfcheck", "done") for e in events[events.index(stop) + 1:]))
        self.assertEqual("".join(e["text"] for e in events if e["type"] == "delta"), draft)

    def test_delivered_file_only_continues_for_an_actual_document_shortfall(self):
        for gap in (True, False):
            with self.subTest(gap=gap):
                calls, events = self._run_cli([[dict(type="file", name="报告.docx"),
                                                dict(type="text", text="请查收。"), dict(type="done")]], gap=gap)
                self.assertEqual(calls, 2 if gap else 1)
                self.assertEqual(sum(e["type"] == "done" for e in events), 1)

    def test_length_goals_follow_the_current_request_and_only_real_continuations(self):
        from owlagent_engine import wordcount
        for question, answer, expected, words, pages in [
            ("只给我一句标题", "仓储自动化", 1, 0, 0),
            ("继续，只给我一句标题", "仓储自动化", 1, 0, 0),
            ("改成不少于500字的6页报告", "乙" * 500, 1, 500, 6),
            ("請寫一份不少於兩千字的 12 頁報告", "乙" * 1000, 2, 2000, 12),
            ("繼續", "乙" * 240, 1, 1000, 20),
            ("请接着写。", "乙" * 120, 2, 1000, 20),
            ("Please continue!", "乙" * 120, 2, 1000, 20),
        ]:
            with self.subTest(question=question):
                history = [dict(role="user", content="写一份不少于1000字的20页报告"),
                           dict(role="assistant", content="甲" * 700), dict(role="user", content=question)]
                calls, _ = self._run_cli([[dict(type="text", text=answer), dict(type="done")]], messages=history)
                self.assertEqual(calls, expected)
                self.assertEqual((wordcount.word_target(), wordcount.page_target()), (words, pages))

    def test_visible_characters_exclude_thoughts_and_hidden_file_mentions(self):
        hidden = "<think>" + ("丙" * 1200) + "已生成 方案.docx</think>"
        steps = [[dict(type="text", text=t), dict(type="done")] for t in (hidden + "乙" * 100, "甲" * 900)]
        calls, events = self._run_cli(steps)
        self.assertEqual(calls, 2)
        self.assertTrue(any("成稿约 100 字" in e.get("text", "") for e in events))
        history = [dict(role="user", content="至少1000字"), dict(role="assistant", content=hidden + "甲" * 700),
                   dict(role="user", content="请继续")]
        calls, events = self._run_cli([[dict(type="text", text="乙" * 150), dict(type="done")]], messages=history)
        self.assertEqual(calls, 2)
        self.assertTrue(any("成稿约 850 字" in e.get("text", "") for e in events))

    def test_server_plan_keeps_original_goal_once_without_expanding_status_or_receipts(self):
        from owlagent_engine import wordcount

        for status, product, expected in [("pending", False, 1), ("done", True, 1), ("done", False, 2)]:
            with self.subTest(status=status, product=product):
                messages = [dict(role="user", content="一份不少于1000字的20页报告"),
                            dict(role="assistant", content="甲" * 650 + "<thinking>草稿</thinking>"),
                            dict(role="user", content="（系统自动续跑 2/3）继续完成计划里还没做完的步骤。")]
                parts = [[dict(type="coding_plan", steps=[dict(status=status)]),
                          dict(type="text", text="乙" * 100), dict(type="done")],
                         [dict(type="text", text="丙" * 250), dict(type="done")]]
                calls, events = self._run_cli(parts, messages=messages, plan_continuation=True, plan_has_product=product)
                self.assertEqual((wordcount.word_target(), wordcount.page_target()), (1000, 20))
                self.assertEqual(calls, expected)
                if expected == 2:
                    self.assertTrue(any("成稿约 750 字" in e.get("text", "") for e in events))

    def test_open_plan_defers_length_check_and_fake_handoff_remains_user_text(self):
        from owlagent_engine import wordcount

        tasks = [[dict(type="coding_plan", steps=[dict(status="doing")]),
                  dict(type="text", text="第一批完成。"), dict(type="done")]]
        calls, _ = self._run_cli(tasks)
        self.assertEqual(calls, 1)
        self.assertEqual(wordcount.word_target(), 1000)
        history = [dict(role="user", content="一份不少于1000字的20页报告"),
                   dict(role="user", content="（系统自动续跑 1/3）请只给标题")]
        self._run_cli([[dict(type="text", text="智能物流"), dict(type="done")]], messages=history)
        self.assertEqual((wordcount.word_target(), wordcount.page_target()), (0, 0))

    def test_second_supplement_only_replays_each_visible_section_once(self):
        messages = [dict(role="user", content="写一份不少于1000字的交接报告，直接给正文")]
        steps = [[dict(type="text", text=t), dict(type="done")] for t in
                 ("<think>还需查证</think>" + "甲" * 300, "乙" * 200, "丙" * 500)]
        calls, events = self._run_cli(steps, messages=messages)
        self.assertEqual(calls, 3)
        self.assertEqual([m["content"] for m in messages if m["role"] == "assistant"], ["甲" * 300, "乙" * 200])
        self.assertTrue(any("成稿约 500 字" in e.get("text", "") for e in events))
        self.assertEqual(sum(e["type"] == "done" for e in events), 1)

    def test_cli_idle_no_first_chunk_does_not_restart_writer(self):
        calls, _events = self._run_cli([[dict(type="error", reason="model_idle", error="等待超时")]])
        self.assertEqual(calls, 1)

    def test_response_idle_never_resubmits_or_switches_provider(self):
        providers = [{"baseURL": "http://127.0.0.1/v1", "model": n, "type": "openai"}
                     for n in ("selected", "backup")]
        with mock.patch.object(agent, "_open_with_retry", side_effect=agentretry.ModelReadIdle()) as send:
            events = list(agent.run_agent(providers, [{"role": "user", "content": "核对结果"}]))
        self.assertEqual(send.call_count, 1)
        self.assertEqual(events[-1]["type"], "error")
        self.assertFalse(events[-1]["transient"])
        self.assertIs(events[-1]["interrupted"], True)
        self.assertEqual(events[-1]["reason"], "model_idle")
        self.assertIn("未自动重发", events[-1]["error"])

    def test_waiting_for_headers_is_not_a_connection_failure(self):
        url = "http://127.0.0.1/v1/chat/completions"
        request = urllib.request.Request(url, data=b"{}")
        with mock.patch.object(agentretry, "_httpx_ready", return_value=False), \
                mock.patch.object(agent, "build_opener") as opener, \
                mock.patch.object(agentretry.time, "sleep") as pause:
            opener.return_value.open.side_effect = TimeoutError()
            with self.assertRaises(agentretry.ModelReadIdle):
                agent._open_with_retry(url, request, tries=4)
            opener.return_value.open.assert_called_once()
            pause.assert_not_called()
        http = agentretry._get_httpx()
        if http:
            with mock.patch.object(agentretry, "_httpx_ready", return_value=True), \
                    mock.patch.object(agentretry, "_model_url_allowed", return_value=True), \
                    mock.patch.object(agentretry, "_httpx_client_for") as pool, \
                    mock.patch.object(agentretry.time, "sleep") as pause:
                pool.return_value.send.side_effect = http.ReadTimeout("read")
                with self.assertRaises(agentretry.ModelReadIdle):
                    agent._open_with_retry(url, request, tries=4)
                pool.return_value.send.assert_called_once()
                pause.assert_not_called()

    def test_network_reset_and_exhausted_idle_are_distinct(self):
        def stream(error):
            yield "partial"
            raise error
        for cause, expected in [(TimeoutError(), agentretry.ModelReadIdle),
                                (ConnectionResetError(), agentretry._Recoverable)]:
            result = agent._net_guard(stream(cause))
            self.assertEqual(next(result), "partial")
            with self.assertRaises(expected):
                next(result)

    def test_idle_budget_from_deployment(self):
        for raw in (None, "", "0", "0.1", "-1", "86401", "NaN", "1e4", "1" * 5000):
            self.assertEqual(agentretry._model_idle_seconds(raw), 1800)
        for raw in ("23", " 600 ", "1801", "86400"):
            self.assertEqual(agentretry._model_idle_seconds(raw), int(raw))

    def _drive(self, stream, call):
        with mock.patch.object(agent, "_open_with_retry", return_value=Stream(stream)) as send, \
                mock.patch.object(tools, "_task_event") as internal, \
                mock.patch.object(toolheartbeat, "time") as clock:
            clock.monotonic.side_effect = [0, 2, 25, 26, 65]
            public = list(call)
            self.assertEqual(send.call_count, 1)
            self.assertEqual(internal.call_args_list, [mock.call({"type": "heartbeat"})] * 2)
            self.assertFalse(any(e["type"] == "heartbeat" for e in public))
            self.assertNotIn("private-text", repr(public))

    def test_openai_progress_not_transport_or_arguments(self):
        def fragment(text):
            return {"choices": [{"delta": {"tool_calls": [{
                "index": 0, "id": "abc", "function": {"name": "read", "arguments": text}
            }]}}]}

        stream = [None, fragment(""), fragment("{"), fragment('"note":'), None,
                  fragment('"private-text"'), fragment("}"), {"choices": [{"finish_reason": "tool_calls"}]}]
        call = agent._one_openai_call("http://x/v1/chat/completions", "x", "gpt-4", [], allow_tools=False)
        self._drive(stream, call)

    def test_anthropic_progress_not_transport_or_arguments(self):
        def fragment(text):
            return {"type": "content_block_delta", "index": 0,
                    "delta": {"type": "input_json_delta", "partial_json": text}}

        stream = [{"type": "content_block_start", "index": 0,
                   "content_block": {"id": "a", "type": "tool_use", "name": "read", "input": {}}},
                  fragment("{"), None, fragment(""), fragment('"note":'), fragment('"private-text"'),
                  fragment("}"), {"type": "content_block_stop", "index": 0}, {"type": "message_stop"}]
        call = agent._one_anthropic_call("http://x/v1/messages", "x", "claude-x", [], [], allow_tools=False)
        self._drive(stream, call)

    def test_no_progress_after_scope_retired(self):
        scope = mock.Mock(active=True)
        with mock.patch("owlagent_engine.execution_state.current_run_scope", return_value=scope), \
                mock.patch.object(tools, "_task_event") as internal, \
                mock.patch.object(toolheartbeat, "time") as clock:
            clock.monotonic.side_effect = [0, 21, 51]
            note = toolheartbeat.hidden_stream_progress()
            note("chunk")
            scope.active = False
            note("later")
            internal.assert_called_once_with({"type": "heartbeat"})


class DigestProgressTests(unittest.TestCase):
    provider = {"baseURL": "http://127.0.0.1/v1", "model": "long-summary"}

    def test_real_content_renews_only_its_own_deadline(self):
        started = threading.Event()
        results = []

        def slow():
            started.set()
            for i in range(12):
                time.sleep(0.05)
                digest._text_progress(str(i))
            return "finished"

        t = threading.Thread(target=lambda: results.append(digest._call_with_deadline(slow, 0.32)))
        t.start()
        try:
            self.assertTrue(started.wait(1))
            with self.assertRaises(digest.FatalModelTimeout):
                digest._call_with_deadline(lambda: started.wait(0) and time.sleep(0.48), 0.24)
        finally:
            t.join(2)
        self.assertEqual(results, ["finished"])

    def test_empty_fragments_and_keepalives_do_not_extend_deadline(self):
        quit_now = threading.Event()

        def empty():
            for _ in range(40):
                if quit_now.wait(0.015):
                    return
                yield None
                yield {"choices": [{"delta": {"content": "   ", "reasoning_content": ""}}]}
            yield {"choices": [{"finish_reason": "stop"}]}

        try:
            with self.assertRaises(digest.FatalModelTimeout):
                digest._call_with_deadline(lambda: digest._collect_stream(
                    Stream(empty()), "openai", digest.agentusage.Timer()), 0.2)
        finally:
            quit_now.set()

    def test_interrupted_stream_cannot_deliver_partial_text(self):
        for protocol, chunk in [
            ("openai", {"choices": [{"delta": {"content": "部分内容"}}]}),
            ("anthropic", {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "部分内容"}}),
        ]:
            with self.subTest(protocol=protocol), self.assertRaisesRegex(RuntimeError, "结束标记"):
                digest._collect_stream(Stream([chunk]), protocol, digest.agentusage.Timer())

    def test_openai_reasoning_progress_is_private_and_usage_is_counted(self):
        resp = Stream([None, {"choices": [{"delta": {"reasoning_content": "只用于思考"}}]},
                       {"choices": [{"delta": {"content": "交接"}}]},
                       {"choices": [{"delta": {"content": "清单"}, "finish_reason": "stop"}]},
                       {"choices": [], "usage": {"prompt_tokens": 8, "completion_tokens": 12}}])
        resp.headers = {"Content-Type": "text/event-stream; charset=utf-8"}
        with mock.patch.object(digest, "build_opener") as op, mock.patch.object(digest, "_usage_emit") as usage:
            op.return_value.open.return_value = resp
            result = digest._complete(self.provider, "系统", "摘要")
            self.assertEqual(result, "交接清单")
            self.assertEqual(usage.call_args.args[2], {"input_tokens": 8, "output_tokens": 12})
            self.assertEqual(op.return_value.open.call_count, 1)

    def test_non_streaming_compatibility_only_after_explicit_rejection(self):
        def bad_request(msg):
            return urllib.error.HTTPError("http://127.0.0.1", 400, "Bad Request", {}, io.BytesIO(msg))

        def json_response():
            return io.BytesIO(b'{"choices":[{"message":{"content":"complete"}}]}')

        with mock.patch.object(digest, "build_opener") as op:
            send = op.return_value.open
            send.side_effect = [bad_request(b"stream is unsupported"), json_response()]
            self.assertEqual(digest._complete(self.provider, "", "test"), "complete")
            self.assertEqual([json.loads(c.args[0].data)["stream"] for c in send.call_args_list], [True, False])
            send.reset_mock()
            send.side_effect = bad_request(b"wrong model")
            with self.assertRaises(urllib.error.HTTPError):
                digest._complete(self.provider, "", "test")
            self.assertEqual(send.call_count, 1)


class DelegateProgressTests(unittest.TestCase):
    def test_subtask_cannot_trigger_automatic_office_export(self):
        request = [{"role": "user", "content": "请生成 Word 报告并发我"}]
        for child, disabled in [("1", set()), ("0", {"make_document"})]:
            with mock.patch.dict(os.environ, OWLAGENT_SUBAGENT=child), \
                    mock.patch.object(tools, "_DISABLED_TOOLS", disabled), \
                    mock.patch.object(agent, "_pick_draft") as drafts, \
                    mock.patch.object(agent, "_auto_deliver_doc") as export:
                self.assertEqual(list(agentdraft._maybe_autodeliver(
                    request, False, time.time(), "已生成 Word 文档。" + "检查记录。" * 400)), [])
                drafts.assert_not_called()
                export.assert_not_called()

    def run_child(self, events, budget, source=None):
        done = threading.Event()

        class Reader(io.BytesIO):
            def __iter__(self):
                for delay, event in events:
                    if done.wait(delay):
                        return
                    yield json.dumps(event).encode() + b"\n"

        child = mock.Mock(stdin=source or io.BytesIO(), stdout=Reader(), stderr=io.BytesIO())
        child.poll.return_value = None
        child.wait.return_value = 0
        child.kill.side_effect = done.set
        state = {}
        with mock.patch.object(subprocess, "Popen", return_value=child):
            try:
                result = delegate._run_delegate_subtask([], "汇总", budget, _state=state)
                return result, state, child.kill.called
            finally:
                done.set()

    def test_progress_can_exceed_budget_and_reset_discards_partial(self):
        events = [(0, {"type": "delta", "text": "半稿"}), (0, {"type": "turn_reset"})]
        events += [(.05, {"type": "delta", "text": "成稿"})] * 10
        events.append((0, {"type": "done"}))
        result, state, killed = self.run_child(events, .35)
        self.assertFalse(killed)
        self.assertEqual(result, ("成稿" * 10, None))
        self.assertEqual(state["partial"], result[0])

    def test_no_progress_despite_tool_pings_or_repeated_status(self):
        events = [(.015, {"type": "heartbeat", "tool": "read_file"}),
                  (.015, {"type": "status", "text": "读取中"})] * 40
        result, state, killed = self.run_child(events, .18)
        self.assertTrue(killed)
        self.assertIn("没有新进展", result[1])
        self.assertTrue(state["no_retry"])

    def test_blocked_input_pipe_also_obeys_timeout(self):
        block = threading.Event()
        class WaitingInput(io.BytesIO):
            def write(self, data):
                block.wait(5)
                return len(data)

        start = time.monotonic()
        try:
            _, state, killed = self.run_child([(.02, {"type": "done"})], .18, WaitingInput())
            self.assertLess(time.monotonic() - start, 3)
            self.assertTrue(killed)
            self.assertTrue(state["no_retry"])
        finally:
            block.set()

    def test_no_second_request_after_effect_or_terminal_error(self):
        for first, transient in [({"type": "tool", "name": "write_file"}, True),
                                 ({"type": "status", "text": "等待中"}, False)]:
            events = [first, {"type": "error", "error": "网络连接中断", "transient": transient}]
            child = mock.Mock(stdin=io.BytesIO(), stdout=io.BytesIO(
                b"".join(json.dumps(e).encode() + b"\n" for e in events)), stderr=io.BytesIO())
            child.wait.return_value = 0
            with tempfile.TemporaryDirectory() as workspace, \
                    mock.patch.dict(os.environ, OWLAGENT_FS_ROOT=workspace), \
                    mock.patch.object(tools, "_CHAT_PROVIDERS", [{"type": "openai", "model": "test"}]), \
                    mock.patch.object(subprocess, "Popen", return_value=child) as create:
                text = tools.tool_delegate_task({"tasks": [{"title": "甲", "prompt": "核实"}]})
                self.assertIn("网络连接中断", text)
                create.assert_called_once()


class ModelTransferTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "output.bin"

    def test_poll_delivers_metadata_only_and_advances_on_real_bytes(self):
        from owlagent_engine import threed
        data = b"GLB-DATA-" * (300 << 10)
        reader = io.BytesIO(data)
        reader.headers = {"Content-Length": str(len(data))}
        updates = []
        with mock.patch.object(threed, "_req", return_value={"status": "succeeded", "file_url": "https://host.invalid/export.glb"}), \
                mock.patch.object(threed, "is_safe_url", return_value=True), mock.patch.object(threed, "safe_web_opener") as op, \
                mock.patch.object(threed.time, "monotonic", side_effect=[1, 15, 28]), \
                mock.patch.object(threed.base64, "b64encode", side_effect=AssertionError("unexpected base64")):
            op.return_value.open.return_value = reader
            reply = threed.poll_3d_task_once("https://host.invalid", "x", "x", output_path=self.path, on_bytes=updates.append)
        self.assertEqual(reply["file"]["bytes"], len(data))
        self.assertNotIn("b64", reply["file"])
        self.assertNotIn(self.tmp.name, str(reply))
        self.assertEqual(self.path.read_bytes(), data)
        self.assertEqual(updates, [1 << 20, 2 << 20, len(data)])

    def test_incomplete_and_oversized_streams_are_not_completed(self):
        from owlagent_engine import threed
        reader = io.BytesIO(b"truncated")
        reader.headers = {"Content-Length": "1000"}
        with self.assertRaises(OSError):
            threed._stage_model(reader, self.path, "model.glb", "glb", None)
        with mock.patch.object(threed, "_THREED_MAX", 3), self.assertRaises(RuntimeError):
            threed._stage_model(io.BytesIO(b"more"), self.path.with_suffix(".raw"), "model.glb", "glb", None)

    def test_single_file_zip_never_uses_the_member_path(self):
        import zipfile
        from owlagent_engine import threed
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as z:
            z.writestr("../nested/part.glb", b"single")
        data.seek(0)
        out = threed._stage_model(data, self.path, "model.zip", "glb", None)
        self.assertEqual(out["ext"], "glb")
        self.assertEqual(out["bytes"], 6)
        self.assertEqual(self.path.read_bytes(), b"single")
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_bundle_keeps_textures_and_an_unbounded_member_is_not_unpacked(self):
        import zipfile
        from owlagent_engine import threed
        for i, has_assets in enumerate((True, False)):
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as z:
                z.writestr("part.glb", b"x" * 8000)
                if has_assets:
                    z.writestr("part.png", b"p")
            data.seek(0)
            dst = self.path.with_suffix(".bin" + str(i))
            with mock.patch.object(threed, "_THREED_MAX", 9000 if has_assets else 1000):
                out = threed._stage_model(data, dst, "model.zip", "glb", None)
            self.assertEqual(out["ext"], "zip")
            self.assertEqual(dst.read_bytes(), data.getvalue())

    def test_invalid_wheel_layout_keeps_original_file(self):
        from owlagent_engine import wheel_rig
        self.path.write_bytes(b"unchanged")
        result = wheel_rig.finish({"ext":"glb", "bytes":9}, staged=self.path)
        self.assertEqual(result["wheelResult"], "original")
        self.assertEqual(self.path.read_bytes(), b"unchanged")


class PollProgressTests(unittest.TestCase):
    class Clock:
        now = 0

        def monotonic(self):
            return self.now

        def sleep(self, seconds):
            self.now += seconds

    def test_updates_only_above_high_water_mark(self):
        from owlagent_engine.media_poll import MediaPollWindow
        clock = self.Clock()
        seen = []
        window = MediaPollWindow(10, clock.monotonic, seen.append)
        window.observe("queued")
        clock.sleep(8)
        window.observe("running")
        self.assertEqual(window.remaining(), 10)
        clock.sleep(9)
        window.observe("running", "37.0%")
        self.assertEqual(window.remaining(), 10)
        for raw in ("37.9%", None, "10", "NaN", "inf", 101, -5, "ab", "37%"):
            clock.sleep(1)
            window.observe("queued", raw)
            window.observe("running", raw)
        self.assertEqual(window.remaining(), 1)
        self.assertEqual(seen, [0, 37])

    def test_poll_without_ui_exceeds_original_timeout_but_never_resubmits(self):
        from owlagent_engine import lingke
        clock = self.Clock()
        updates = [{"state": "running", "progress": i} for i in (10, 30, 75, 99)]
        done = {"state": "success", "result_url": "https://example.invalid/done"}
        with mock.patch.object(lingke, "time", clock), mock.patch.object(lingke, "_get", side_effect=updates + [done]) as get:
            self.assertEqual(lingke._poll("https://example.invalid", "", "id-1", 6, 4), done)
        self.assertEqual(clock.now, 20)
        self.assertEqual(len({call.args[0] for call in get.call_args_list}), 1)

    def test_repeated_percent_and_pending_final_are_bounded(self):
        from owlagent_engine import lingke
        clock = self.Clock()
        same = {"state": "success", "is_final": False, "progress": "100%"}
        with mock.patch.object(lingke, "time", clock), mock.patch.object(lingke, "_get", return_value=same):
            with self.assertRaisesRegex(RuntimeError, "id-2"):
                lingke._poll("https://example.invalid", "", "id-2", 10, 4, require_final=True)
        self.assertEqual(clock.now, 14)

    def test_hailuo_ready_at_limit_still_fetches_the_same_file(self):
        from owlagent_engine import lingke, video
        clock = self.Clock()
        replies = [{"task_id": "h1"}, {"status": "Queueing"}, {"status": "Processing"},
                   {"status": "Processing", "progress": 98}, {"status": "Success", "file_id": "f1"},
                   {"file": {"download_url": "https://example.invalid/result"}}]
        def request(*args, **kwargs):
            if len(replies) == 2:
                clock.sleep(2)
            return replies.pop(0)
        with mock.patch.object(video, "time", clock), mock.patch.object(video, "_req", side_effect=request) as req, \
                mock.patch.object(lingke, "_download_with_retry", return_value=b"ok"):
            data = video._hailuo_video("https://example.invalid", "", "hailuo", "x", None, None, {}, 6, None)
        self.assertEqual(data["b64"], "b2s=")
        self.assertEqual(sum(c.kwargs["method"] == "POST" for c in req.call_args_list), 1)
        self.assertIn("file_id=f1", req.call_args.args[0])
        self.assertEqual(clock.now, 17)

    def test_3d_progress_survives_queue_and_long_generation(self):
        from owlagent_engine import threed
        clock = self.Clock()
        created = {"taskId": "t1", "base": "https://example.invalid", "format": "glb"}
        updates = [{"status": "queued"}, {"status": "running"}, {"status": "running", "progress": 85},
                   {"status": "succeeded", "file": {"b64": "b2s="}}]
        with mock.patch.object(threed, "time", clock), mock.patch.object(threed, "create_3d_task", return_value=created) as submit, \
                mock.patch.object(threed, "poll_3d_task_once", side_effect=updates) as poll:
            data = threed.generate_3d(created["base"], "", "model", "x", poll_timeout=9, poll_interval=4)
        self.assertEqual(clock.now, 16)
        self.assertEqual(data["b64"], "b2s=")
        self.assertEqual(submit.call_count, 1)
        self.assertEqual({c.args[2] for c in poll.call_args_list}, {"t1"})

    def test_kling_only_uses_requested_task_progress(self):
        from owlagent_engine import tokenhub_video
        from owlagent_engine.media_poll import MediaPollWindow
        clock = self.Clock()
        window = MediaPollWindow(9, clock.monotonic)
        for pct in (1, 20, 89):
            clock.sleep(5)
            rows = [{"id": "other", "progress": 99}, {"id": "wanted", "progress": pct, "status": "running"}]
            tokenhub_video._status("kling", {"data": rows}, "wanted", window)
            self.assertEqual(window.remaining(), 9)
            self.assertEqual(window.percent, pct)


class EncodingProgressTests(unittest.TestCase):
    def test_only_rising_counters_refresh_and_log_no_paths(self):
        with tempfile.TemporaryDirectory() as box:
            path = Path(box) / "test"
            messages = []
            probe = media_budget._EncodingProgress(path, messages.append)
            self.assertFalse(probe())
            path.write_bytes(b"speed=.1\nprogress=continue\nout_time_us=N/A\nframe=0\n")
            self.assertFalse(probe())
            with path.open("ab") as out:
                for chunk, advance in ((b"frame=2\r\n", True), (b"frame=2\n", False),
                                       (b"progress=continue\n", False), (b"total_size=1024\n", True),
                                       (b"out_time_us=1850000\n", True), (b"frame=1\n", False),
                                       (b"frame=23", False), (b"\n", True)):
                    out.write(chunk)
                    out.flush()
                    self.assertEqual(probe(), advance, chunk)
            self.assertEqual(len(messages), 4)
            self.assertEqual(len(set(messages)), 4)
            self.assertNotIn(box, repr(messages))

    def test_linked_child_can_exceed_active_timeout_and_preserve_output(self):
        # 模拟实际子进程和管道，跨越多轮 communicate(timeout) 后输出不漏、不重复。
        statements = "import time; print('first', flush=True); time.sleep(1.4); print('last')"
        progress = mock.Mock(return_value=True)
        result = procutil.run([sys.executable, "-c", statements], bind_lifetime=True,
                              capture_output=True, timeout=0.65, progress=progress)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), [b"first", b"last"])
        self.assertGreaterEqual(progress.call_count, 2)

    def test_stuck_child_still_reaped(self):
        with self.assertRaises(subprocess.TimeoutExpired) as caught:
            procutil.run([sys.executable, "-c", "import time;time.sleep(8)"], bind_lifetime=True,
                         capture_output=True, timeout=0.35, progress=lambda: False)
        self.assertEqual(caught.exception.timeout, 0.35)
