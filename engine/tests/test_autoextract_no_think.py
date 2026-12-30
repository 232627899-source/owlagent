# -*- coding: utf-8 -*-
"""每轮结束后的「自动记忆提取」不拿思考过程当对话（2026-09-26 云端自检：助手话里原样带着 <think> 英文推理，
回顾里挤占篇幅、还可能把推理当成事实抽进长期记忆）。钉死：助手话里的思考块剥掉再进回顾（成对的、没闭合的都剥），
用户的话一个字不动；只剩思考的助手话整条不进回顾。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import autoextract  # noqa: E402


class TestAutoExtractSkipsThinking(unittest.TestCase):
    def test_assistant_thinking_is_stripped_before_the_recap(self):
        t = autoextract.build_transcript([
            {"role": "user", "content": "王总下周三来访，帮我记一下"},
            {"role": "assistant", "content": "<think>Let me start by understanding the task.</think>好的，已记下：王总下周三来访。"},
        ])
        self.assertIn("好的，已记下：王总下周三来访", t)
        self.assertNotIn("Let me start", t)
        self.assertNotIn("<think>", t)

    def test_unclosed_thinking_and_thinking_only_replies(self):
        t = autoextract.build_transcript([
            {"role": "user", "content": "在吗"},
            {"role": "assistant", "content": "<think>still thinking about it"},
        ])
        self.assertNotIn("still thinking", t)
        self.assertNotIn("助手：", t, "只剩思考的助手话整条不进回顾")

    def test_user_words_are_never_touched(self):
        t = autoextract.build_transcript([{"role": "user", "content": "标签 <think>x</think> 是什么意思"}])
        self.assertIn("<think>x</think>", t)


if __name__ == "__main__":
    unittest.main()
