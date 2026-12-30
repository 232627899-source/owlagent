# -*- coding: utf-8 -*-
"""门禁：记忆六·严格遗忘（说忘真忘）——引擎侧 forget 工具 + memory_forget 事件契约。

需求/开发文档第三章「记忆·遗忘」：用户明确说「别再记着 X / 忘掉 X」时，模型必须调用 forget 工具，
引擎据此发出 `{type:'memory_forget', query}` 事件，后端**真删**匹配记忆并留「已遗忘」墓碑（后端 store 侧另有门禁）。

这条同样是**跨语言、跨五路消费方**的隐蔽契约，必须钉死在源头：
  · **事件字段名恒为 query**：与后端 memory.forget(query) 逐字对齐；哪天有人把它改叫 text/content，
    五路消费方（网页 chat/jobs + 个人微信 + 钉钉 + 飞书 + 企微）就会集体读空、"说忘却没删"，外面完全看不出来。
  · **空 query 不产事件**：模型没给要忘的对象时绝不发空事件（后端对空 query 也返回空 removed、不留墓碑）。
  · **与 remember/update_profile 互斥**：forget 绝不能被误当记忆写入/画像更新，反之亦然（三条事件源各管各）。

全程离线、确定、无模型无网络无子进程——forget_event 是纯函数。
"""
import json
import unittest

from owlagent_engine import tools


class TestMemoryForget(unittest.TestCase):
    def test_forget_event_returns_query(self):
        """forget 调用 → 事件 {query}，字段名恒为 query（与后端 memory.forget 对齐）。"""
        ev = tools.forget_event("forget", {"query": "我的住址"})
        self.assertEqual(ev, {"query": "我的住址"})

    def test_forget_event_tolerates_text_alias(self):
        """模型偶尔沿用 remember 形状把要忘的放进 text → 也认（兜底），仍归一到 query。"""
        ev = tools.forget_event("forget", {"text": "报价偏好"})
        self.assertEqual(ev, {"query": "报价偏好"})
        # query 优先于 text（两个都给时以 query 为准）
        ev2 = tools.forget_event("forget", {"query": "甲", "text": "乙"})
        self.assertEqual(ev2["query"], "甲")

    def test_empty_query_returns_none(self):
        """query 为空/纯空白 → None（空遗忘零动作，不产事件、后端也不会留空墓碑）。"""
        self.assertIsNone(tools.forget_event("forget", {"query": "   "}))
        self.assertIsNone(tools.forget_event("forget", {}))
        self.assertIsNone(tools.forget_event("forget", {"text": ""}))

    def test_non_forget_returns_none(self):
        """不是 forget 工具（remember / update_profile / web_search 等）→ None，绝不误产遗忘事件。"""
        self.assertIsNone(tools.forget_event("remember", {"query": "x"}))
        self.assertIsNone(tools.forget_event("update_profile", {"text": "画像"}))
        self.assertIsNone(tools.forget_event("web_search", {"query": "x"}))

    def test_forget_is_mutually_exclusive_with_memory_and_profile(self):
        """三条事件源互斥：forget 不被误当记忆写入/画像更新；remember/update_profile 也不被误当遗忘。"""
        self.assertIsNone(tools.memory_event("forget", {"query": "住址"}))
        self.assertIsNone(tools.profile_event("forget", {"query": "住址"}))
        self.assertIsNone(tools.forget_event("remember", {"kind": "fact", "text": "x"}))
        self.assertIsNone(tools.forget_event("update_profile", {"text": "画像"}))

    def test_query_is_length_capped(self):
        """query 限 300：超长安全截断，不把巨串塞给后端匹配。"""
        ev = tools.forget_event("forget", {"query": "忘" * 500})
        self.assertEqual(len(ev["query"]), 300)

    def test_json_string_arguments_are_parsed(self):
        """arguments 以 JSON 字符串传入（部分模型如此）也能解析出 query。"""
        ev = tools.forget_event("forget", json.dumps({"query": "关于李总的事"}))
        self.assertEqual(ev["query"], "关于李总的事")

    def test_bad_arguments_return_none(self):
        """arguments 非 dict / 坏 JSON → None（绝不抛异常、绝不误产事件）。"""
        self.assertIsNone(tools.forget_event("forget", "{坏 json"))
        self.assertIsNone(tools.forget_event("forget", 123))
        self.assertIsNone(tools.forget_event("forget", None))

    def test_tool_forget_receipt(self):
        """tool_forget 回执：有 query → 明确「不再记着、不再引用」；无 query → 诚实说没指明。绝不假装保留。"""
        r = tools.tool_forget({"query": "我的住址"})
        self.assertIn("不再", r)
        self.assertIsInstance(r, str)
        r2 = tools.tool_forget({})
        self.assertIn("没有指明", r2)

    def test_forget_tool_registered_with_flag(self):
        """forget 工具已注册进工具表，带 forget:True 事件旗标 + query 参数（循环据旗标发 memory_forget）。"""
        spec = tools.TOOLS.get("forget")
        self.assertIsInstance(spec, dict)
        self.assertIs(spec.get("forget"), True)
        self.assertIs(spec.get("execute"), tools.tool_forget)
        self.assertIn("query", spec["parameters"]["properties"])
        self.assertIn("query", spec["parameters"]["required"])


if __name__ == "__main__":
    unittest.main()
