# -*- coding: utf-8 -*-
"""门禁：记忆一·分类语义与三段式（需求/开发文档第三章「记忆」）——remember 工具产出的记忆回写事件里，
可选带上 category(feedback/project/reference) / rationale(缘由) / appliesWhen(适用时机)，供后端注入时拼成
「【分类】正文（因为…，在…时适用）」的可读句、便于模型据此推理边界。

为什么非钉不可——这是一条**跨语言、跨五路消费方**的隐蔽契约：
  · **蛇形→驼峰的映射只允许在 memory_event 这一处做一次**：模型面（工具 schema）用 applies_when（蛇形，符合其它参数习惯），
    事件面统一成 appliesWhen（驼峰，与后端 add() 的 MemoryExtra 字段名逐字对齐）。一旦哪天有人把映射挪到某个通道消费方里各做一遍，
    就会出现「网页端能带上适用时机、某个通道悄悄丢掉」的错位回归——外面完全看不出来。这张门禁把「事件里必须是 appliesWhen、
    绝不能是 applies_when」钉死在源头。
  · **缺省必须逐字节零回归**：模型不给这些字段时，事件里绝不能凭空冒出 category/rationale/appliesWhen 键（否则老用户的记忆平白多出空标签）。
  · **脏值不落库**：category 只认三个合法枚举，别的字符串一律丢弃（不给后端塞脏分类）。

全程离线、确定、无模型无网络无子进程——memory_event 是纯函数。
"""
import json
import unittest

from owlagent_engine import tools


class TestMemoryClassify(unittest.TestCase):
    def test_full_classification_maps_snake_to_camel(self):
        """给全三段：category/rationale/applies_when → 事件带 category/rationale/**appliesWhen(驼峰)**，绝不出现蛇形 applies_when。"""
        ev = tools.memory_event(
            "remember",
            {
                "kind": "fact",
                "text": "汇报要先结论后依据",
                "important": True,
                "category": "feedback",
                "rationale": "用户不看代码要产品语言",
                "applies_when": "日常业务汇报",
            },
        )
        self.assertIsInstance(ev, dict)
        self.assertEqual(ev["kind"], "fact")
        self.assertEqual(ev["text"], "汇报要先结论后依据")
        self.assertIs(ev["important"], True)
        self.assertEqual(ev["category"], "feedback")
        self.assertEqual(ev["rationale"], "用户不看代码要产品语言")
        # ★核心：映射只在此处做一次——事件面是驼峰 appliesWhen，绝不是蛇形 applies_when
        self.assertEqual(ev["appliesWhen"], "日常业务汇报")
        self.assertNotIn("applies_when", ev)

    def test_bare_remember_stays_byte_identical(self):
        """只给 kind+text（老用法）：事件里绝不凭空多出 category/rationale/appliesWhen（缺省逐字节零回归）。"""
        ev = tools.memory_event("remember", {"kind": "preference", "text": "喜欢暖蓝紫配色"})
        self.assertEqual(ev, {"kind": "preference", "text": "喜欢暖蓝紫配色", "important": False})
        self.assertNotIn("category", ev)
        self.assertNotIn("rationale", ev)
        self.assertNotIn("appliesWhen", ev)

    def test_illegal_category_is_dropped(self):
        """category 只认 feedback/project/reference 三个合法枚举，脏值一律不落进事件。"""
        for bad in ("random", "important", "反馈", "", "FEEDBACK", "fact"):
            ev = tools.memory_event("remember", {"kind": "fact", "text": "x", "category": bad})
            self.assertNotIn("category", ev, f"非法分类 {bad!r} 不应进事件")
        for good in ("feedback", "project", "reference", "delivery"):
            ev = tools.memory_event("remember", {"kind": "fact", "text": "x", "category": good})
            self.assertEqual(ev["category"], good)

    def test_non_remember_returns_none(self):
        """不是 remember 工具（web_search / update_profile 等）→ None，绝不误产记忆事件。"""
        self.assertIsNone(tools.memory_event("web_search", {"query": "x"}))
        self.assertIsNone(tools.memory_event("update_profile", {"text": "画像"}))

    def test_empty_text_returns_none(self):
        """text 为空/纯空白 → None（空记忆零动作，不产事件）。"""
        self.assertIsNone(tools.memory_event("remember", {"kind": "fact", "text": "   "}))
        self.assertIsNone(tools.memory_event("remember", {"kind": "fact"}))

    def test_clause_and_text_are_length_capped(self):
        """rationale/appliesWhen 各限 200、text 限 300：超长安全截断，不把巨串塞进注入块。"""
        ev = tools.memory_event(
            "remember",
            {
                "kind": "fact",
                "text": "字" * 500,
                "rationale": "因" * 500,
                "applies_when": "时" * 500,
            },
        )
        self.assertEqual(len(ev["text"]), 300)
        self.assertEqual(len(ev["rationale"]), 200)
        self.assertEqual(len(ev["appliesWhen"]), 200)

    def test_json_string_arguments_are_parsed(self):
        """arguments 以 JSON 字符串传入（部分模型如此）也能解析出分类字段。"""
        ev = tools.memory_event(
            "remember",
            json.dumps({"kind": "fact", "text": "报价要含税", "category": "project", "applies_when": "客户要报价"}),
        )
        self.assertEqual(ev["category"], "project")
        self.assertEqual(ev["appliesWhen"], "客户要报价")
        self.assertNotIn("applies_when", ev)

    def test_only_rationale_or_only_applies_when(self):
        """只给缘由、或只给适用时机（半段）也各自带上，互不牵连。"""
        ev1 = tools.memory_event("remember", {"kind": "fact", "text": "x", "rationale": "缘由甲"})
        self.assertEqual(ev1["rationale"], "缘由甲")
        self.assertNotIn("appliesWhen", ev1)
        ev2 = tools.memory_event("remember", {"kind": "fact", "text": "x", "applies_when": "时机乙"})
        self.assertEqual(ev2["appliesWhen"], "时机乙")
        self.assertNotIn("rationale", ev2)




class TestDeliveryCategory(unittest.TestCase):
    """T127·交付偏好：category=delivery 一律归 preference 桶，并带 format/location 两个结构化字段。"""

    def test_delivery_forced_into_preference_bucket(self):
        ev = tools.memory_event("remember", {"kind": "fact", "text": "以后长产出默认自动出文件：成 Word 并存桌面",
                                             "category": "delivery"})
        self.assertEqual(ev["kind"], "preference", "交付口径天然是偏好——模型误标 fact 也纠回来")
        self.assertEqual(ev["category"], "delivery")

    def test_structured_fields_carried(self):
        ev = tools.memory_event("remember", {"kind": "preference", "text": "以后自动出文件", "category": "delivery",
                                             "format": "docx", "location": "desktop"})
        self.assertEqual(ev["deliveryFormat"], "docx")
        self.assertEqual(ev["deliveryLocation"], "desktop")

    def test_dirty_structured_fields_dropped(self):
        ev = tools.memory_event("remember", {"kind": "preference", "text": "以后自动出文件", "category": "delivery",
                                             "format": "txt", "location": "cloud"})
        self.assertNotIn("deliveryFormat", ev, "非法格式不落事件")
        self.assertNotIn("deliveryLocation", ev, "非法位置不落事件")

    def test_fields_belong_to_delivery_only(self):
        ev = tools.memory_event("remember", {"kind": "fact", "text": "x", "category": "project", "format": "docx"})
        self.assertNotIn("deliveryFormat", ev, "非 delivery 分类绝不带交付字段（缺省零回归）")


if __name__ == "__main__":
    unittest.main()
