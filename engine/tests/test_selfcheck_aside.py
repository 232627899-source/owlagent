# -*- coding: utf-8 -*-
"""套话清理的自查说明在外部通道只进网页端记录（2026-09-26 云端微信截图：回复末尾那句
「（自查：已就地清掉「根据资料显示」等 1 种套话（正文实义内容一字未删）。）」发给了微信那头——那头可能是客户）。钉死：
① 负载带 selfcheck_note:'aside'（只有外部通道带）：「已清掉几种套话」那半句不写进正文，单独发一条 selfcheck 事件；
② 「还有几处表达按你的口径不该出现、要我改写说一声」那半句是在问主人，照旧写在正文里；
③ 不带这个开关（网页对话 / 定时任务 / 群聊 / 对外接口）：整句与原先逐字相同，也不发这条事件；
④ 套话照样就地清掉（正文里没有「根据资料显示」）。
"""
import unittest
from unittest import mock

from owlagent_engine import tools  # 先载 tools：expertthink 与它互引
from owlagent_engine import cli_chat

PROVIDERS = [{"type": "openai-compatible", "baseURL": "http://x", "model": "m", "apiKey": "k"}]
ANSWER = "根据资料显示，" + "示例县的水产养殖以池塘养殖为主，近三年产量稳步上升，龙头企业带动周边农户共同发展。" * 6


class TestSelfcheckAside(unittest.TestCase):
    def tearDown(self):
        tools.set_fast_lane(False)

    def _run(self, extra=None, memory=None):
        events = []

        def fake_run_agent(providers, messages, caller_system, mem, skills):
            yield {"type": "text", "text": ANSWER}

        req = {"messages": [{"role": "user", "content": "介绍一下示例水产"}], "providers": PROVIDERS}
        if memory:
            req["memory"] = memory
        req.update(extra or {})
        with mock.patch.object(cli_chat, "_emit", lambda ev: events.append(ev)), \
             mock.patch.object(cli_chat, "_cli_run_agent", side_effect=fake_run_agent), \
             mock.patch("owlagent_engine.cli._wire_capability_contexts"), \
             mock.patch("owlagent_engine.cli.run_agent", side_effect=fake_run_agent):
            cli_chat.run_chat_payload(req)
        text = "".join(e.get("text", "") for e in events if e.get("type") == "delta")
        return text, [e for e in events if e.get("type") == "selfcheck"]

    def test_channel_moves_the_note_aside(self):
        text, notes = self._run({"selfcheck_note": "aside"})
        self.assertNotIn("根据资料显示", text, "套话照样就地清掉")
        self.assertNotIn("自查", text, "这句不进发给对方的正文")
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["text"], "自查：已就地清掉 「根据资料显示」 等 1 种套话（正文实义内容一字未删）")

    def test_without_the_flag_nothing_changes(self):
        text, notes = self._run()
        self.assertEqual(notes, [])
        self.assertTrue(text.endswith("\n\n（自查：已就地清掉 「根据资料显示」 等 1 种套话（正文实义内容一字未删）。）"), text[-80:])

    def test_the_question_to_the_owner_stays_in_the_answer(self):
        mem = "【交付口径】写给我的东西里不要「龙头企业」这类说辞。"
        text, notes = self._run({"selfcheck_note": "aside"}, memory=mem)
        self.assertEqual(len(notes), 1)
        self.assertIn("（自查：仍有 「龙头企业」", text, "问主人要不要改写的那半句照旧在正文里")
        self.assertNotIn("已就地清掉", text)


if __name__ == "__main__":
    unittest.main()
