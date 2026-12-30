# -*- coding: utf-8 -*-
"""交付物里不混模型的「内心独白」（2026-09-26·会话日志里真见过）：有的模型把想的过程用 <think>…</think> 直接写进正文——
① 提炼（很多资料整理成一份、长文压缩）的结果会被做成文档交给人；② 看图（截图描述、扫描件识字）的结果会进文档或回给模型；
③ 「要 Word 却只回了文字」时自动转 Word 的那份草稿（8/26 那份开头就是「<think>现在我已经标记第2步为失败…」）。
三个出口统一剥掉思考块（与后端各出口 core/text-clean 同一口径）；只剩思考、没有正文＝空（照旧按「没返回内容」如实处理，绝不把独白当正文交出去）。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import agentdraft  # noqa: E402
from owlagent_engine import digest  # noqa: E402

_PROVIDER = {"type": "openai-compatible", "baseURL": "https://example.invalid/v1", "model": "m"}


class TestDigestExits(unittest.TestCase):
    def setUp(self):
        self._o = (digest._complete_openai, digest._vision_openai)

    def tearDown(self):
        digest._complete_openai, digest._vision_openai = self._o

    def test_summary_drops_inline_think(self):
        digest._complete_openai = lambda *a, **k: "<think>先想想怎么归纳这三份资料</think>\n## 要点\n- 交付 60 天"
        self.assertEqual(digest._complete(_PROVIDER, "s", "u"), "## 要点\n- 交付 60 天")

    def test_think_only_counts_as_empty_not_as_content(self):
        digest._complete_openai = lambda *a, **k: "<think>还没想完就被截断了……"
        self.assertEqual(digest._complete(_PROVIDER, "s", "u"), "")

    def test_plain_text_untouched(self):
        digest._complete_openai = lambda *a, **k: "正文一字不改：<b>加粗</b> 与 think 这个词本身"
        self.assertEqual(digest._complete(_PROVIDER, "s", "u"), "正文一字不改：<b>加粗</b> 与 think 这个词本身")

    def test_vision_drops_inline_think(self):
        digest._vision_openai = lambda *a, **k: "<think>The user wants me to describe the screen.</think>页面上有「提交」按钮"
        self.assertEqual(digest._vision_complete(_PROVIDER, "s", "u", ["data:image/png;base64,AA"]), "页面上有「提交」按钮")


class TestAutoDeliverDraft(unittest.TestCase):
    def test_draft_file_has_no_think_and_think_does_not_count_toward_length(self):
        body = "# 方案\n\n## 一、背景\n\n" + "- 要点说明文字\n" * 200
        with tempfile.TemporaryDirectory() as d:
            old = os.environ.get("OWLAGENT_FS_ROOT")
            os.environ["OWLAGENT_FS_ROOT"] = d
            try:
                p = agentdraft._final_text_as_draft("<think>现在我已经标记第2步为失败，接着写正文</think>\n" + body)
                self.assertTrue(p)
                saved = Path(p).read_text(encoding="utf-8")
                self.assertNotIn("think", saved)
                self.assertNotIn("标记第2步为失败", saved)
                self.assertTrue(saved.startswith("# 方案"))
                # 只有思考够长、正文很短 → 不当成一份文档
                self.assertIsNone(agentdraft._final_text_as_draft("<think>" + "想" * 3000 + "</think>\n## 短\n- 一条"))
            finally:
                if old is None:
                    os.environ.pop("OWLAGENT_FS_ROOT", None)
                else:
                    os.environ["OWLAGENT_FS_ROOT"] = old


if __name__ == "__main__":
    unittest.main()
