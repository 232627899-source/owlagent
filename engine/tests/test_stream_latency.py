"""The CLI streams ordinary text immediately and emits done once, after the final answer."""
import unittest
from unittest.mock import patch

from owlagent_engine import agentturn, agentusage, cli_chat, prompt, tools


class StreamLatency(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)

    def collect(self, batches, fast=True):
        events, live = [], []
        rounds = iter(batches)

        def run(*_):
            chunks = next(rounds)
            view = []
            live.append(view)
            for c in chunks:
                yield {"type": "text", "text": c}
                yield {"type": "usage", "model": "local"}
                view.append(self.output(events))
            yield {"type": "done", "test_round": len(live)}

        req = {
            "messages": [{"role": "user", "content": "请核对两项信息"}],
            "providers": [{"type": "openai-compatible", "baseURL": "http://127.0.0.1", "model": "m", "apiKey": "k"}],
            "fastLane": fast,
        }
        with patch.object(cli_chat, "_emit", events.append), patch.object(cli_chat, "_cli_run_agent", run), \
                patch("owlagent_engine.cli._wire_capability_contexts"), patch("owlagent_engine.cli.run_agent", run):
            cli_chat._reset_chat_round_state()
            cli_chat.run_chat_payload(req)
        self.assertEqual([e["type"] for e in events].count("done"), 1)
        self.assertEqual(events[-1], {"type": "done", "test_round": len(batches)})
        self.assertEqual([e["type"] for e in events].count("usage"), sum(map(len, batches)))
        return live, events

    @staticmethod
    def output(events):
        return "".join(e["text"] for e in events if e["type"] == "delta")

    def test_direct_answer_does_not_wait_for_done(self):
        for fast in (True, False):
            live, events = self.collect([["好", "的，", "编号", " A", " < 5", "。", "根据"]], fast)
            self.assertEqual(live[0][0], "好")
            self.assertEqual(live[0][-1], "好的，编号 A < 5。")
            self.assertEqual(self.output(events), "好的，编号 A < 5。根据")

    def test_split_phrases_and_punctuation(self):
        s = "甲。根据资料显示，乙。从资料中看出:丙。综上所述；丁。根据实际资料显示。"
        for fast in (True, False):
            live, events = self.collect([list(s)], fast)
            self.assertEqual(self.output(events), prompt.strip_forbidden(s)[0])
            for word in prompt.FORBIDDEN_STRIP:
                self.assertNotIn(word, live[0][-1])

    def test_upgrade_discards_only_provisional_text(self):
        for marker in (prompt.FAST_LANE_ESCALATION_MARK + "。", '<tool_call>{"name":"read","arguments":{}}</tool_call>'):
            live, events = self.collect([list("检查中。" + marker), ["已核对，编号", "正确。"]])
            self.assertEqual(live[0][-1], "检查中。")
            resets = [i for i, e in enumerate(events) if e["type"] == "turn_reset"]
            self.assertEqual(len(resets), 1)
            self.assertEqual(self.output(events[resets[0]:]), "已核对，编号正确。")

    def test_example_and_unfinished_prefix_survive(self):
        for answer in ("示例：使用 <tool_call> 表示开头。", "请解释这条需要完整", "前缀 <|tool_calls_section_begin|"):
            _, events = self.collect([list(answer)])
            self.assertEqual(self.output(events), answer)

    def test_no_tool_identifiers_and_translation_are_streamed(self):
        with patch.dict(agentturn._ZH, {"on": True}):
            hold = agentturn.NarrationHold(has_tools=False)
            self.assertEqual(hold.feed("QA-"), "QA-")
            self.assertEqual(hold.start_block(), "")
            self.assertEqual(hold.feed("The reading"), "The reading")
            self.assertEqual(hold.finish(False), "")
            tools_hold = agentturn.NarrationHold(has_tools=True)
            self.assertEqual(tools_hold.feed("Let me check."), "")
            self.assertEqual(tools_hold.finish(True), "")
            long = agentturn.NarrationHold()
            self.assertEqual(long.feed("Let me check.\n"), "")
            self.assertIn("Let me check.", long.feed("s" * 601))

    def test_prior_tool_usage_does_not_reach_new_conversation(self):
        agentusage.note_tool("previous-round", 45, True)
        _, events = self.collect([["新一轮回答"]])
        self.assertFalse(any(e.get("tools_only") for e in events))
        self.assertEqual(agentusage.drain_tools(), [])
