# -*- coding: utf-8 -*-
"""RWR-R13 · 输入投影、压缩与预算合同测试：预算内不压缩·超预算从最老压起·最近轮永远全文·压缩不阉割。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine.runtime.input_projection import (  # noqa: E402
    estimate_tokens, estimate_messages_tokens, TokenBudget,
    project, fits_budget, _summarize_messages,
)


class TestTokenEstimator(unittest.TestCase):
    def test_cjk_and_english(self):
        self.assertEqual(estimate_tokens(""), 0)
        self.assertGreater(estimate_tokens("你好世界"), 0)
        self.assertGreater(estimate_tokens("Hello world"), 0)
        # CJK 应比同长度英文估得更多（1:1 vs ~0.35:1）
        self.assertGreater(estimate_tokens("一二三四五"), estimate_tokens("abcde"))

    def test_messages_with_role_overhead(self):
        msgs = [{"role": "user", "content": "hi"}]
        self.assertGreater(estimate_messages_tokens(msgs), estimate_tokens("hi"), "含 role 结构开销")


class TestTokenBudget(unittest.TestCase):
    def test_default_allocation(self):
        b = TokenBudget(total=128_000)
        self.assertEqual(b.system + b.tools + b.current + b.history, b.total, "份额之和＝总额")
        self.assertGreater(b.history, b.system, "历史占大头")
        self.assertGreater(b.history, 89_000, "128k 时历史应占 70%+（89,600）")


class TestProjection(unittest.TestCase):
    def _make_messages(self, n, content_len=200):
        """造 n 条消息（user/assistant 交替，每条 content_len 字中文）。"""
        msgs = []
        for i in range(n):
            role = "user" if i % 2 == 0 else "assistant"
            msgs.append({"role": role, "content": f"这是第{i}条消息。" + "很长的内容" * (content_len // 5)})
        return msgs

    def test_within_budget_no_compression(self):
        """预算内：全部保留（不压缩）。"""
        msgs = self._make_messages(6, 50)  # 很短
        result = project(msgs, budget=TokenBudget(total=128_000))
        self.assertEqual(result["compressed_count"], 0, "预算内不压缩")
        self.assertEqual(result["projected_count"], 6, "全部保留")
        self.assertEqual(result["compression_ratio"], 1.0)

    def test_over_budget_compress_oldest_keep_recent(self):
        """超预算：最老的压缩成摘要，最近 K 条**永远全文**。"""
        msgs = self._make_messages(50, 200)  # 50 条长消息，肯定超
        result = project(msgs, budget=TokenBudget(total=4_000), keep_recent=6)
        self.assertGreater(result["compressed_count"], 0, "有旧消息被压缩")
        self.assertEqual(result["projected_count"], 7, "摘要 1 条 + 最近 6 条")
        self.assertLess(result["estimated_tokens"], 4_000, "投影后在预算内")
        self.assertLess(result["compression_ratio"], 0.5, "压缩比 < 0.5")
        # 最近 6 条的原文必须在投影里
        projected_contents = [m.get("content") or "" for m in result["projected"]]
        for orig in msgs[-6:]:
            self.assertTrue(any(orig["content"][:50] in pc for pc in projected_contents),
                            f"最近消息「{orig['content'][:20]}…」必须在投影中")
        # 摘要标记存在
        self.assertIn("更早对话摘要", result["dropped_older_summary"])

    def test_compression_not_deletion(self):
        """压缩不阉割：完整历史仍在（原 messages 不动），只是投影做了摘要。"""
        msgs = self._make_messages(20, 100)
        original_count = len(msgs)
        result = project(msgs, budget=TokenBudget(total=2_000))
        self.assertEqual(len(msgs), original_count, "原列表长度不变")
        self.assertGreater(result["original_count"], result["projected_count"], "投影比原少（压缩了）")

    def test_empty_messages(self):
        result = project([])
        self.assertEqual(result["projected"], [])
        self.assertEqual(result["estimated_tokens"], 0)

    def test_recent_only_no_older(self):
        """消息数 < keep_recent：没有更早的要压缩，全部保留。"""
        msgs = self._make_messages(4)
        result = project(msgs, budget=TokenBudget(total=128_000), keep_recent=6)
        self.assertEqual(result["compressed_count"], 0)
        self.assertEqual(result["projected_count"], 4)

    def test_fits_budget(self):
        msgs = self._make_messages(4, 50)
        ok, total = fits_budget(msgs, TokenBudget(total=128_000), system_tokens=500, tool_tokens=1000)
        self.assertTrue(ok)
        self.assertGreater(total, 1500)


class TestSummarize(unittest.TestCase):
    def test_summary_bounded(self):
        msgs = [{"role": "user", "content": f"消息{i}：" + "内容" * 50} for i in range(20)]
        summary = _summarize_messages(msgs, max_tokens=150)
        # 摘要有界
        self.assertLess(estimate_tokens(summary), 200)
        self.assertIn("更早对话摘要", summary)
        self.assertIn("[user]", summary)


if __name__ == "__main__":
    unittest.main()
