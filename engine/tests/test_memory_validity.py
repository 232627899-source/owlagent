# -*- coding: utf-8 -*-
"""门禁：记忆的「时效 / 情境」（2026-09-21·用户「很多信息是及时性的……不能张冠李戴」）——引擎侧三处契约：

  · remember 工具多了三个可选参数 validity（durable / situational / temporal）、topic、valid_until，模型面是蛇形 valid_until；
  · **蛇形→驼峰（valid_until → validUntil）的映射只在 memory_event 这一处做一次**，事件面只有驼峰——后端五路消费方只认驼峰，
    哪路悄悄各做一遍映射都会出现「网页端能带时效、某个通道悄悄丢掉」的隐形回归；
  · 缺省逐字节零回归：不给这三样，事件里绝不凭空冒出键；脏枚举一律丢；topic / validUntil 各有封顶；
  · 后台自动提炼（autoextract）的候选形状与 memory_event **逐字节一致**（锚点法），并兼容模型写成蛇形 valid_until。
  · 到期原话（「本周内」「下周五前」）在引擎里**原样透传**——解析在后端、认不出绝不编日期；引擎绝不替模型算日期。

全程离线、确定、无模型无网络无子进程。
"""
import unittest

from owlagent_engine import autoextract
from owlagent_engine import tools


class TestRememberSchema(unittest.TestCase):
    def test_three_params_exposed_with_enum(self):
        props = tools.TOOLS["remember"]["parameters"]["properties"]
        for k in ("validity", "topic", "valid_until"):
            self.assertIn(k, props, f"remember 缺参数 {k}")
            self.assertTrue(props[k].get("description"), f"{k} 要有说明（模型不知道的能力等于不存在）")
        self.assertEqual(props["validity"].get("enum"), ["durable", "situational", "temporal"])
        desc = tools.TOOLS["remember"]["description"]
        for word in ("validity", "situational", "temporal", "topic", "valid_until"):
            self.assertIn(word, desc, "描述里要教模型什么时候用哪一档")
        self.assertIn("分不清", desc, "保守口径（分不清填一事一议）要写进描述")


class TestMemoryEventValidity(unittest.TestCase):
    def test_snake_to_camel_only_here(self):
        ev = tools.memory_event(
            "remember",
            {"kind": "fact", "text": "张总这单要蓝色主色", "validity": "situational", "topic": "张总这单", "valid_until": "本周内"},
        )
        self.assertEqual(ev["validity"], "situational")
        self.assertEqual(ev["topic"], "张总这单")
        self.assertEqual(ev["validUntil"], "本周内", "到期原话原样透传（解析在后端）")
        self.assertNotIn("valid_until", ev, "事件面只有驼峰")

    def test_bare_remember_byte_identical(self):
        ev = tools.memory_event("remember", {"kind": "preference", "text": "喜欢暖蓝紫配色"})
        self.assertEqual(ev, {"kind": "preference", "text": "喜欢暖蓝紫配色", "important": False})
        for k in ("validity", "topic", "validUntil", "valid_until"):
            self.assertNotIn(k, ev)

    def test_bad_validity_dropped_others_kept(self):
        for bad in ("永久", "DURABLE", "", None, 1, "situationa"):
            ev = tools.memory_event("remember", {"kind": "fact", "text": "x", "validity": bad, "topic": "t"})
            self.assertNotIn("validity", ev, f"脏枚举 {bad!r} 不进事件")
            self.assertEqual(ev.get("topic"), "t", "topic 不受 validity 脏值连累")
        for good in ("durable", "situational", "temporal"):
            self.assertEqual(tools.memory_event("remember", {"kind": "fact", "text": "x", "validity": good})["validity"], good)

    def test_caps_and_blank(self):
        ev = tools.memory_event("remember", {"kind": "fact", "text": "x", "topic": "甲" * 100, "valid_until": "乙" * 100})
        self.assertEqual(len(ev["topic"]), 60)
        self.assertEqual(len(ev["validUntil"]), 40)
        ev = tools.memory_event("remember", {"kind": "fact", "text": "x", "topic": "   ", "valid_until": ""})
        self.assertNotIn("topic", ev)
        self.assertNotIn("validUntil", ev)

    def test_json_string_arguments(self):
        ev = tools.memory_event("remember", '{"kind":"fact","text":"月底前交付","validity":"temporal","valid_until":"月底"}')
        self.assertEqual(ev["validity"], "temporal")
        self.assertEqual(ev["validUntil"], "月底")


class TestAutoextractValidity(unittest.TestCase):
    def test_shape_equals_memory_event(self):
        ev = tools.memory_event(
            "remember",
            {"kind": "fact", "text": "李经理这批货要加急", "validity": "situational", "topic": "李经理这批货", "valid_until": "下周五前"},
        )
        cand = autoextract._normalize_candidate(
            {"kind": "fact", "text": "李经理这批货要加急", "validity": "situational", "topic": "李经理这批货", "validUntil": "下周五前"}
        )
        self.assertEqual(cand, ev, "自动提炼候选与 remember 事件形状逐字节一致")

    def test_snake_alias_and_bad_enum(self):
        cand = autoextract._normalize_candidate({"kind": "fact", "text": "x", "validity": "temporal", "valid_until": "本周内"})
        self.assertEqual(cand["validUntil"], "本周内", "模型写成蛇形也认")
        self.assertNotIn("valid_until", cand)
        cand = autoextract._normalize_candidate({"kind": "fact", "text": "x", "validity": "forever", "topic": "t" * 100})
        self.assertNotIn("validity", cand)
        self.assertEqual(len(cand["topic"]), 60)

    def test_minimal_unchanged(self):
        cand = autoextract._normalize_candidate({"kind": "fact", "text": "用户主营外贸"})
        self.assertEqual(set(cand.keys()), {"kind", "text", "important"})

    def test_prompt_asks_for_validity(self):
        system, user = autoextract._build_prompts("用户：张总这单要蓝色")
        prompt = system + "\n" + user
        for word in ("validity", "situational", "temporal", "topic", "validUntil"):
            self.assertIn(word, prompt, "提炼提示要让模型分时效")


if __name__ == "__main__":
    unittest.main()
