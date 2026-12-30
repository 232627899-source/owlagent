# -*- coding: utf-8 -*-
"""门禁：做 PPT 时「每页一句收口小结」必须是**默认规范**、绝不能被写成可选（用户 2026-07-09 亲遇：
「之前每页 PPT 都有一句话总结当页内容，现在怎么没有了？」）。

病根：收口小结这套能力（_parse_outline 解析『小结：X』→ 底部居中渲染）一直都在、也全测过（见 test_pptxgen
里 test_takeaway_*），#333 的原始设计更是把它**定为「每页底部一句话收口」的默认规范**。可 build_system_prompt
下发给模型的做 PPT 指导却把它写成「锦上添花、非必填……纯列举或数据页可不写」——模型照着「非必填」就大多数页
都偷懒不写，于是用户看到的成品每页都没有了。修法＝把这条指导从「可选」抬回「每个内容页默认必写」，与 #333
的设计意图和用户的硬要求对齐。

这张门禁离线、确定、零副作用：只读 build_system_prompt() 拼出来的真 system 文本，断言这条规范在场、且那个
让模型偷懒的「可不写」口子已被堵死（断言的是稳定关键短语、不锁整段措辞，留足润色空间）。
"""
import unittest

from owlagent_engine import ppt_icons
from owlagent_engine.prompt import build_system_prompt


class TestPptSummaryGuidanceInSystemPrompt(unittest.TestCase):
    def setUp(self):
        # 用真正的拼装入口取系统文本（做 PPT 指导在 TOOL_GUIDE 里、被 build_system_prompt 收进 system）。
        self.sys = build_system_prompt(model="any-model")

    # 前置：做 PPT 指导 + 收口小结的语法本身确实在系统提示里（改坏了这个就更别谈默认必写）
    def test_ppt_summary_syntax_present(self):
        self.assertIn("make_document", self.sys, "系统提示应有做文件（含 PPT）的指导")
        self.assertIn("小结：", self.sys, "应保留收口小结的写法『小结：X』（也认金句／一句话／要义／takeaway）")

    # 【核心】每个内容页默认都要写一句收口小结——#333 的原始设计＝「每页底部一句话收口·默认规范」，
    #   用户 2026-07-09 重申。绝不能再写成「可选」，否则模型多数页都不写。
    def test_per_page_summary_is_mandatory_default(self):
        self.assertIn(
            "每一页内容页都要写一句", self.sys,
            "做 PPT 指导必须明确『每个内容页都要写一句收口小结』（默认必写、别漏页）",
        )
        self.assertIn(
            "每页 PPT 都要有一句话总结当页内容", self.sys,
            "应保留用户这条硬要求的原话，防被后来人再软化成可选",
        )

    # 【回归闸】那个让模型偷懒漏页的「可不写」口子绝不能再回潮——它正是本次 bug 的根因。
    def test_summary_not_framed_as_skippable(self):
        self.assertNotIn(
            "纯列举或数据页可不写", self.sys,
            "别再给『可不写』的口子——那会让模型多数页都不写收口小结（用户 2026-07-09 亲遇的根因）",
        )


class TestPptIconVocabularyParity(unittest.TestCase):
    """门禁：做 PPT 指导教给模型的图标词表，必须覆盖『PPT 在线编辑』选择器提供的**每一个语义图标**
    （_ICONS 去掉纯几何的中性标记族）——否则用户在在线编辑里能挑的某个语义图标，模型做 PPT 时却从不会用，
    两边就不对齐（用户：制作 PPT 内置的图标，在线编辑里要有；在线编辑能挑的，制作 PPT 也要能点）。

    单一真源：直接拿 `ppt_icons._ICONS` 逐个核对做 PPT 词表——将来往 `_ICONS` 加了新语义图标却忘了教模型，
    这张门禁立刻变红，杜绝那份手写图标清单和真实图标集悄悄漂移。中性标记（dot/ring/square/hexagon/triangle）
    是纯几何填充符、由引擎在「同页多条都没语义匹配」时自动轮换，不该教模型硬点，故排除、并反向断言其不在词表里。
    """

    def setUp(self):
        self.sys = build_system_prompt(model="any-model")
        # 只在「做 PPT · 给要点配图标」这一段词表里找，避免和系统提示别处的英文词偶然撞名而假通过。
        start = self.sys.find("给每条要点配一个贴意思的图标")
        end = self.sys.find("关键数据做成数字卡", start)
        self.assertGreater(start, -1, "系统提示里应有『给每条要点配图标』这段做 PPT 指导")
        self.assertGreater(end, start, "图标指导段之后应紧接『关键数据做成数字卡』段")
        self.block = self.sys[start:end]

    # 【核心·红先行】在线编辑选择器给的每个语义图标，做 PPT 指导都得教模型（否则两边不对齐）
    def test_every_semantic_icon_is_taught(self):
        semantic = [n for n in ppt_icons._ICONS if n not in ppt_icons._NEUTRAL_MARKERS]
        missing = [n for n in semantic if n not in self.block]
        self.assertEqual(
            missing, [],
            "这些语义图标『在线编辑』选择器有、但做 PPT 指导没教模型，两边不对齐：%s" % missing,
        )

    # 【边界闸】纯几何中性标记不该塞进给模型的词表——它们无语义、由引擎自动填充，教了反招模型乱点
    def test_neutral_markers_not_pushed_to_model(self):
        for n in ("ring", "square", "hexagon", "triangle"):
            self.assertNotIn(
                n, self.block,
                "中性标记 %s 是纯几何填充符、由引擎自动轮换，不该教模型主动点" % n,
            )


class TestPptTitleNoSerialNumberGuidance(unittest.TestCase):
    """门禁：做 PPT 指导必须明确『页标题里绝不自己加数字编号』（用户 2026-07-10：标题被加成
    「66 02 确定第一期试点」这种叠号——一会重号、二删一页得改一串号）。引擎已在解析处兜底剥净，但也要
    从源头告诉模型别加，两头一起断（§5g 从源头不引入）。只断稳定关键短语、不锁整段措辞。"""

    def setUp(self):
        self.sys = build_system_prompt(model="any-model")

    def test_title_no_number_rule_present(self):
        self.assertIn("页标题", self.sys, "做 PPT 指导应提到『页标题』这件事")
        self.assertIn("绝不要自己加数字编号", self.sys,
                      "必须明确『页标题绝不要自己加数字编号』（用户 2026-07-10 明令）")

    def test_title_no_number_reasons_present(self):
        # 两条理由都要在（防后来人把这条软化成可有可无）：会重号 + 删页要改一串号。
        self.assertIn("66 02", self.sys, "应保留『66 02』这个真机叠号的例子，讲清为何不能自己编号")
        self.assertIn("容易重号", self.sys, "理由一：手动编号容易重号")
        self.assertIn("后面每一页的编号都得跟着改", self.sys, "理由二：删/调一页后要改后面一串编号")


if __name__ == "__main__":
    unittest.main()
