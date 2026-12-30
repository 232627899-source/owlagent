# -*- coding: utf-8 -*-
"""知识库收编三件套行为测试：直调真跑全文提交、事件回执与中止保留。"""
import unittest

from owlagent_engine import tools


class TestKbTrioBehavior(unittest.TestCase):
    def test_add_to_knowledge_emits_event(self):
        """单条入库：返回 side.kb_add 事件（后端据此真落库）+ 人话回执。"""
        r = tools.tool_add_to_knowledge({"title": "测试条目", "content": "这是内容"})
        self.assertIsInstance(r, dict)
        self.assertIn("knowledge", r.get("side", {}), "必须带 knowledge 事件（后端消费它落库）")
        self.assertEqual(r["side"]["knowledge"].get("title"), "测试条目")
        self.assertTrue(r.get("text"), "必须有人话回执")

    def test_add_to_knowledge_preserves_full_text_for_backend_chunks(self):
        """超长正文不再由引擎截尾；全文随事件交后端分块，回执不谎称已完成分块。"""
        cap = tools._KB_CONTENT_MAX
        content = "x" * (cap + 500) + "末尾哨兵"
        r = tools.tool_add_to_knowledge({"title": "长文", "content": content})
        self.assertIn("knowledge", r.get("side", {}))
        sent = r["side"]["knowledge"].get("content", "")
        self.assertEqual(sent, content, "引擎必须全文提交，不能在上游静默截断")
        self.assertTrue(sent.endswith("末尾哨兵"))
        self.assertIn("后端分块", r.get("text", ""), "回执如实说明由后端分块")
        self.assertNotIn("截到", r.get("text", ""))

    def test_add_to_knowledge_empty_safe(self):
        """空标题/空内容不炸（回执如实，绝不抛）。"""
        r = tools.tool_add_to_knowledge({})
        self.assertIsInstance(r, dict)
        self.assertTrue(r.get("text") or r.get("side") is not None)

    def test_cancel_knowledge_task_returns_event(self):
        """中止：回执说明已入库内容保留 + side.kbtask_cancel 事件（面板据此停任务·断点续跑）。"""
        r = tools.tool_cancel_knowledge_task({})
        self.assertIn("kbtask_cancel", r.get("side", {}))
        self.assertIn("保留", r.get("text", ""), "回执必须如实说已入库内容保留")


if __name__ == "__main__":
    unittest.main()
