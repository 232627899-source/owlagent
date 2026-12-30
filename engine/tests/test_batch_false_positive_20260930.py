# -*- coding: utf-8 -*-
"""F-10（2026-09-30 本机自检·高危）：假催办三道防线的行为测试。
真机事故：整份 9000 字自检提示词被「深挖版·第 2.5 版」认成「要 5 张图」，收尾时收到
「【系统对账】目标 5 张、还差 5 张、立刻接着做」的催办——对话里从没登记过批量出图任务。
防线：①序号剥除认小数；②超长文本（>400 字）里数量短语/批量暗语须靠近图片语境；
③催办附「目标认自哪一句」+ 认错不硬凑的诚实条款。真实批量（95 张海报）判定逐字节不变。"""
import unittest

from owlagent_engine import tools  # noqa: F401 先加载工具总表（环形导入惯例）
from owlagent_engine import brandstyle
from owlagent_engine import agentdraft


def _msg(text):
    return [{"role": "user", "content": text}]


PROMPT_LIKE = (
    "# 任务：OwlAgent 全面自检（深挖版·第 2.5 版）\n\n你是跑在 OwlAgent 里的大模型（本轮含海报设计类场景的检查）。\n"
    + "各类场景说明与操作要求文字，逐项写清楚测试口径与证据留存方式。\n" * 60
    + "先挂一个步骤计划，按第六节逐项打勾，全部做完再收尾。\n收尾时把本轮建过的东西列出来。"
)


class TestOrdinalDecimalNotCounted(unittest.TestCase):
    """① 小数版本号是序号，不是数量。"""

    def test_decimal_version_not_counted(self):
        for s in ("深挖版·第 2.5 版", "这是第 2.5 版提示词", "升级到第 3.1 版"):
            self.assertEqual(brandstyle._parse_img_count(s), 0, s)

    def test_integer_ordinal_still_stripped(self):
        self.assertEqual(brandstyle._parse_img_count("把第 3 张海报重画"), 0)

    def test_plain_count_still_counted(self):
        self.assertEqual(brandstyle._parse_img_count("设计95张海报"), 95)


class TestLongTextProximity(unittest.TestCase):
    """② 超长文本里，数量短语 / 批量暗语须靠近图片语境。"""

    def test_prompt_like_long_text_zero(self):
        n, src = brandstyle.batch_target_with_source(_msg(PROMPT_LIKE))
        self.assertEqual(n, 0)
        self.assertEqual(src, "")

    def test_stray_count_far_from_image_words_zero(self):
        filler = "本节描述实现思路与验收标准，逐条说明清楚，不涉及具体数量。\n"
        txt = "海报设计任务书：本季物料风格说明。" + filler * 60 + "附注：规格一共 3 版。"
        self.assertTrue(brandstyle.is_design_image(txt), "夹具须真进设计类判定，否则测不到防线")
        self.assertEqual(brandstyle._parse_img_count(txt), 0)

    def test_stray_count_far_from_image_words_target_zero(self):
        filler = "本节描述实现思路与验收标准，逐条说明清楚，不涉及具体数量。\n"
        txt = "海报设计任务书：本季物料风格说明。" + filler * 60 + "附注：规格一共 3 版。"
        self.assertEqual(brandstyle.batch_target_from_messages(_msg(txt)), 0)

    def test_stray_cue_far_from_image_words_zero(self):
        filler = "本节描述实现思路与验收标准，逐条说明清楚，不涉及具体数量。\n"
        txt = "海报设计任务书：本季物料风格说明。" + filler * 60 + "附注：全部做完后归档。"
        self.assertTrue(brandstyle.is_design_image(txt), "夹具须真进设计类判定，否则测不到防线")
        self.assertEqual(brandstyle.batch_target_from_messages(_msg(txt)), 0)

    def test_genuine_long_batch_kept(self):
        txt = ("本季物料需求说明，风格参照往年：各类细节要求。" * 60
               + "海报和易拉宝都要。数量一共 95 张，下周三交。")
        self.assertEqual(brandstyle.batch_target_from_messages(_msg(txt)), 95)

    def test_genuine_long_all_cue_kept(self):
        txt = "本季物料需求说明，风格参照往年：" + "各类细节要求。" * 60 + "海报和易拉宝都要，把这些全部设计出来。"
        self.assertEqual(brandstyle.batch_target_from_messages(_msg(txt)), -1)

    def test_short_texts_unchanged(self):
        self.assertEqual(brandstyle.batch_target_from_messages(_msg("帮我设计95张海报，统一风格")), 95)
        self.assertEqual(brandstyle.batch_target_from_messages(_msg("把这批海报全部设计出来")), -1)
        self.assertEqual(brandstyle.batch_target_from_messages(_msg("画一只猫")), 0)

    def test_amendment_still_works(self):
        msgs = _msg("帮我设计10张海报") + _msg("再加5张")
        self.assertEqual(brandstyle.batch_target_from_messages(msgs), 15)


class TestProvenance(unittest.TestCase):
    """③ 出处句的存与取。"""

    def tearDown(self):
        brandstyle.set_batch_target(0)

    def test_with_source_returns_sentence(self):
        n, src = brandstyle.batch_target_with_source(_msg("帮我设计95张海报，统一风格"))
        self.assertEqual(n, 95)
        self.assertIn("95张海报", src)

    def test_set_get_roundtrip_and_clean(self):
        brandstyle.set_batch_target(5, "深挖版·第 2.5 版")
        self.assertEqual(brandstyle.batch_target(), 5)
        self.assertEqual(brandstyle.batch_target_src(), "深挖版·第 2.5 版")
        brandstyle.set_batch_target(0)
        self.assertEqual(brandstyle.batch_target_src(), "")

    def test_src_newlines_flattened(self):
        brandstyle.set_batch_target(3, "第一行\n第二行")
        self.assertEqual(brandstyle.batch_target_src(), "第一行 第二行")


class TestNudgeCarriesProvenance(unittest.TestCase):
    """对账催办附出处 + 诚实条款；没有出处时催词不变（零回归）。"""

    def setUp(self):
        brandstyle.set_batch_target(0)

    def tearDown(self):
        brandstyle.set_batch_target(0)

    def _run(self):
        state = {"stalls": []}
        return agentdraft._batch_cont_step(state, 5, 0, 0, 0)

    def test_nudge_appends_source_and_honesty(self):
        brandstyle.set_batch_target(5, "深挖版·第 2.5 版")
        go, nudge, note, status = self._run()
        self.assertTrue(go)
        self.assertIn("认自用户消息里的", nudge)
        self.assertIn("第 2.5 版", nudge)
        self.assertIn("别为凑数硬生成", nudge)

    def test_nudge_unchanged_without_source(self):
        brandstyle.set_batch_target(5, "")
        go, nudge, note, status = self._run()
        self.assertTrue(go)
        self.assertNotIn("认自用户消息里的", nudge)
        self.assertIn("【系统对账】", nudge)

    def test_non_batch_zero_regression(self):
        go, nudge, note, status = agentdraft._batch_cont_step({"stalls": []}, 0, 3, 0, 0)
        self.assertFalse(go)
        self.assertEqual(nudge, "")


if __name__ == "__main__":
    unittest.main()
