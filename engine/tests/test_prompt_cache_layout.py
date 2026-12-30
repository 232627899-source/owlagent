# -*- coding: utf-8 -*-
"""提示缓存布局（2026-09-15 优化盘点第二批）：每轮都可能变的内容一律排在缓存断点之后。

真坑：「专属技能」块由后端按**本轮用户原话**召回（换个问题就可能召回另几条），此前却放在稳定段——
Claude 通道的 system 缓存断点落在稳定段末尾，技能一变，前面四万多字的稳定段就得整段重建缓存（还多付一份写入价）；
其余通道吃拼好的整段、服务端按前缀缓存，同理只能命中到技能块之前。
改法只挪位置、不改内容：技能块整段移到易变段最前（仍在人设之后、记忆之前），模型看到的字一个不少。
"""
import unittest

from owlagent_engine import prompt

PERSONA = "你是科宏的销售助理，回答简洁专业。"
SKILL_A = "【周报】先列本周三件事，再写下周计划。"
SKILL_B = "【报价】先确认数量与交期，再给阶梯价。"
MEDIA = "【编程可用的多模态模型】生图：示例模型"


class TestPromptCacheLayout(unittest.TestCase):
    def _parts(self, **kw):
        base = {"caller_system": PERSONA, "model": "m1", "media_block": MEDIA}
        base.update(kw)
        return prompt.build_system_prompt_parts(**base)

    def test_stable_part_byte_identical_across_turn_varying_inputs(self):
        s1, v1 = self._parts(skills_block=SKILL_A, memory_block="用户姓王", image_tier="strong",
                             conversation_files=[{"name": "周报.docx"}])
        s2, v2 = self._parts(skills_block=SKILL_B, memory_block="用户姓李", image_tier="weak",
                             conversation_files=[{"name": "报价.xlsx"}])
        s3, _ = self._parts()
        self.assertEqual(s1, s2, "换了技能 / 记忆 / 生图档位 / 本对话文件，稳定段必须逐字节不变（缓存前缀才复用得上）")
        self.assertEqual(s1, s3, "带不带技能块，稳定段都必须逐字节不变")
        for s in (SKILL_A, SKILL_B, "用户姓王", "周报.docx"):
            self.assertNotIn(s, s1, "每轮会变的内容绝不许进稳定段：" + s)
        self.assertIn(SKILL_A, v1)
        self.assertIn(SKILL_B, v2)

    def test_expert_conclusion_goes_to_volatile_part(self):
        """专家模式「答前思考结论」每轮都不同（2026-09-21）：必须在易变段——稳定段逐字节不变；仍紧贴人设之后、技能之前。"""
        s1, v1 = self._parts(skills_block=SKILL_A, expert_block="【答前思考结论】先查库存再报价。")
        s2, v2 = self._parts(skills_block=SKILL_A, expert_block="【答前思考结论】这单先谈账期。")
        s3, _ = self._parts(skills_block=SKILL_A)
        self.assertEqual(s1, s2, "结论换了，稳定段必须逐字节不变")
        self.assertEqual(s1, s3, "带不带结论，稳定段都必须逐字节不变")
        self.assertNotIn("答前思考结论", s1)
        self.assertIn("先查库存再报价", v1)
        self.assertIn("这单先谈账期", v2)
        full = prompt.build_system_prompt(caller_system=PERSONA, skills_block=SKILL_A, model="m1", expert_block="【答前思考结论】先查库存再报价。")
        self.assertLess(full.index(PERSONA), full.index("先查库存再报价"), "结论在人设之后")
        self.assertLess(full.index("先查库存再报价"), full.index(SKILL_A), "结论在技能之前（与挪出前的阅读次序一致）")
        self.assertEqual(full.count("先查库存再报价"), 1)

    def test_semi_static_blocks_stay_in_stable_part(self):
        s, v = self._parts(skills_block=SKILL_A)
        self.assertIn(PERSONA, s, "人设跨轮不变：留在稳定段（缓存照样复用）")
        self.assertIn(MEDIA, s, "多模态清单跨轮不变：留在稳定段")
        self.assertIn(prompt.TOOL_GUIDE, s, "工具指南留在稳定段")
        self.assertNotIn(PERSONA, v)

    def test_full_prompt_keeps_skills_once_in_order(self):
        full = prompt.build_system_prompt(caller_system=PERSONA, skills_block=SKILL_A, memory_block="用户姓王", model="m1")
        self.assertEqual(full.count(SKILL_A), 1, "技能正文只出现一次（挪位置不是复制一份）")
        self.assertIn("【你的专属技能】", full, "技能块的引导语原样保留")
        self.assertLess(full.index(prompt.IDENTITY), full.index(PERSONA))
        self.assertLess(full.index(PERSONA), full.index(SKILL_A), "技能在人设之后")
        self.assertLess(full.index(SKILL_A), full.index("用户姓王"), "技能在记忆之前")

    def test_full_prompt_equals_joined_parts(self):
        kw = {"caller_system": PERSONA, "skills_block": SKILL_B, "memory_block": "用户姓李", "model": "m2"}
        parts = prompt.build_system_prompt_parts(**kw)
        full = prompt.build_system_prompt(**kw)
        # 时钟行按分钟变：两次调用跨分钟边界时允许重取一次
        if full != prompt.join_system_parts(parts):
            parts = prompt.build_system_prompt_parts(**kw)
            full = prompt.build_system_prompt(**kw)
        self.assertEqual(full, prompt.join_system_parts(parts), "整段＝两段按原次序拼回（其余通道与 Claude 通道看到的是同一份内容）")

    def test_blank_skills_block_adds_nothing(self):
        s, v = self._parts(skills_block="   \n  ")
        # 应答协议里本就提到「【你的专属技能】」这个名字（叫模型答前先看它），所以只认技能块自己的引导语
        self.assertNotIn("用户为你定义了以下可复用技能", s + v, "空白技能块不注入引导语")


if __name__ == "__main__":
    unittest.main()
