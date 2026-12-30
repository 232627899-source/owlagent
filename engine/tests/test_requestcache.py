import json
import unittest

from owlagent_engine.anthropic_chat import apply_cache_breakpoints, build_system, drop_cache_breakpoints
from owlagent_engine.execution_state import run_scope
from owlagent_engine.requestcache import request_bytes


def history():
    return [{"role": "user", "content": '行\n\\“中”"\t🦉' * 110} for _ in range(8)]


class RequestCacheTest(unittest.TestCase):
    def check(self, payload):
        self.assertEqual(payload, json.loads(request_bytes(payload)))

    def test_same_prefix_changed_tail_and_tools(self):
        data = {"messages": history(), "model": "a"}
        with run_scope() as scope:
            self.check(data)
            first = scope.request_prefix
            self.assertIsNotNone(first)
            data["messages"].append({"role": "tool", "content": "x", "tool_call_id": "1"})
            data.update(model="b", tools=[{"name": "check"}], stream=True)
            self.check(data)
            data["messages"][-1]["content"] = "y"
            self.check(data)
            self.assertIs(scope.request_prefix, first)
            with run_scope() as other:
                self.assertIsNone(other.request_prefix)
                self.check(data)
                self.assertIsNot(other.request_prefix, first)
        self.assertIsNone(scope.request_prefix)
        self.assertIsNone(other.request_prefix)

    def test_short_conversation_long_document_and_tool_followups(self):
        # The history can be large even at the very first tool call.
        for blocks in (False, True):
            messages = [{"role": "system", "content": "要求" * 500},
                        {"role": "user", "content": "传感器读数" * 8000}]
            if blocks:
                messages[1]["content"] = [{"type": "text", "text": messages[1]["content"]}]
            data = {"model": "m", "messages": messages, "stream": True}
            if blocks:
                data["system"] = "规则"
            with run_scope() as scope:
                self.check_bytes(data)
                first = scope.request_prefix
                self.assertIsNotNone(first)
                messages.append({"role": "tool", "tool_call_id": "1", "content": "结果"})
                self.check_bytes(data)
                self.assertIs(scope.request_prefix, first)
                messages[0] = {"content": "要求" * 500, "role": "system"}
                self.check_bytes(data)
                self.assertIsNone(scope.request_prefix)

    def test_changes_never_replay_previous_text(self):
        data = {"messages": history()}
        with run_scope():
            self.check(data)
            data["messages"][3]["content"] = "latest"
            self.check(data)
            data["messages"][6]["role"] = "assistant"
            self.check(data)
            del data["messages"][6:]
            self.check(data)
            data["messages"][1]["content"] = [{"type": "text", "text": "details"}]
            self.check(data)
            data["messages"][1]["content"][0]["text"] = "other"
            self.check(data)

    def test_short_huge_and_structured_requests(self):
        self.check({"messages": history()})
        with run_scope() as scope:
            for text in ("x", "a" * 90000, [{"type": "text", "text": "x" * 5000}]):
                self.check({"messages": [{"role": "user", "content": text}] * 6})
                self.assertIsNone(scope.request_prefix)

    def check_bytes(self, payload):
        expected = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf8")
        self.assertEqual(request_bytes(payload), expected)

    def test_block_history_reused_with_rolling_breakpoints_and_dynamic_tool_calls(self):
        messages = []
        for i in range(14):
            messages.extend([
                {"role": "user", "content": [{"type": "text", "text": "任务%s" % i * 145},
                                             {"type": "text", "text": '附件 "🦉"\\\n'}]},
                {"role": "assistant", "content": "完成"},
            ])
        payload = {"model": "m", "system": build_system("常驻", "动态"),
                   "messages": messages, "stream": True, "tools": [{"name": "f"}]}
        with run_scope() as scope:
            req = apply_cache_breakpoints(payload)
            self.check_bytes(req)
            first = scope.request_prefix
            self.assertIsNotNone(first)
            self.assertNotIn(b"cache_control", first[1])
            for i in range(4):
                messages.extend([
                    {"role": "assistant", "content": [{"type": "tool_use", "id": str(i), "name": "f", "input": {}}]},
                    {"role": "user", "content": [{"type": "tool_result", "tool_use_id": str(i), "content": str(i)}]},
                ])
                req = apply_cache_breakpoints(payload)
                self.check_bytes(req)
                self.assertIs(scope.request_prefix, first)
            req["system"][1]["text"] = "更新"
            req["tools"].append({"name": "追加工具"})
            self.assertTrue(drop_cache_breakpoints(req))
            self.check_bytes(req)
            self.assertIs(scope.request_prefix, first)
            req["messages"][0]["content"][1]["text"] = "更正附件"
            self.check_bytes(req)
            self.assertIsNot(scope.request_prefix, first)
            req["messages"][0]["content"].reverse()
            self.check_bytes(req)
            req["messages"][0]["content"][0]["cache_control"] = {"type": "ephemeral"}
            self.check_bytes(req)
            self.assertIsNone(scope.request_prefix)

    def test_dynamic_blocks_never_cached_as_plain_text(self):
        messages = [{"role": "user", "content": [{"type": "text", "text": "中" * 5000}]}] + history()
        payload = {"system": [], "messages": messages}
        with run_scope() as scope:
            self.check_bytes(payload)
            self.assertIsNotNone(scope.request_prefix)
            for block in [
                {"type": "image", "source": {"data": "bytes"}},
                {"type": "document", "source": {"data": "pdf"}},
                {"type": "text", "text": "用户补充", "extra": "keep"},
                {"type": "tool_result", "content": "已完成"},
                {"type": "text", "text": "超" * 513000},
                {"text": "字段顺序", "type": "text"},
            ]:
                messages[0]["content"].append(block)
                self.check_bytes(payload)
                self.assertIsNone(scope.request_prefix)
                messages[0]["content"].pop()
                self.check_bytes(payload)
                self.assertIsNotNone(scope.request_prefix)
