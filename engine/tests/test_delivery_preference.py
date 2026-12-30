# -*- coding: utf-8 -*-
"""门禁：T127 交付偏好·默认成文件 + 默认交付位置（2026-09-05《升级方案 v6》W12）。

用户说过一次「以后长文都给我做成 Word 并存桌面」，这条口径就该记在**这个工作区**上、以后自动照办——
后端把它渲成记忆块里固定一行，引擎在 prompt.parse_delivery_preference **一处**解析，
提示词层（默认成文件的规矩）与兜底层（doctools 回执首次提示 / agentdraft 收尾兜底）同吃这一份，绝不各写一份正则。

这张门禁盯死四条**最容易被改坏**的不变式：
  ① 没设过偏好的用户，提示词里**一个字都不能多**（零回归）——新块只在记忆块真带【交付偏好】行时才出现；
  ② 快通道不注这块（那边压根不暴露工具，指使模型调 make_document 只会换回一句「做不到」）；
  ③ 边界必须在场：短答/闲聊绝不出文件、用户当轮明说的格式与位置永远优先、他说只想在对话里看就照常直出正文
     （**铁律 0**：默认成文件绝不能变成「只能成文件」）；
  ④ 「首次才提示怎么取消」由后端的 ·首次 标记说了算，引擎自己不记状态（纯函数、可离线测、常驻进程不跨轮串档）。
全程离线、零网络、零子进程。
"""
import io
import re
import unittest
from pathlib import Path

from owlagent_engine import tools  # 必须先导 tools（doctools 只能经它再导出，直导会撞环形 import）
from owlagent_engine import doctools, prompt

_LINE = "【交付偏好】默认成 docx·存桌面（原话：以后长产出默认自动出文件：成 Word（docx）并存桌面）"
_LINE_FIRST = "【交付偏好】默认成 docx·存桌面·首次（原话：以后长产出默认自动出文件：成 Word（docx）并存桌面）"


class TestParseDeliveryPreference(unittest.TestCase):
    def test_parse_line(self):
        self.assertEqual(prompt.parse_delivery_preference(_LINE), {"format": "docx", "location": "desktop", "first": False})
        self.assertIs(prompt.parse_delivery_preference(_LINE_FIRST)["first"], True)

    def test_parse_all_locations_and_formats(self):
        for cn, en in (("存桌面", "desktop"), ("存交付文件夹", "folder"), ("只给下载", "download")):
            line = "【交付偏好】默认成 pdf·%s（原话：x）" % cn
            self.assertEqual(prompt.parse_delivery_preference(line)["location"], en)
        for fmt in ("docx", "pdf", "pptx", "xlsx"):
            line = "【交付偏好】默认成 %s·存桌面（原话：x）" % fmt
            self.assertEqual(prompt.parse_delivery_preference(line)["format"], fmt)

    def test_parse_none(self):
        self.assertIsNone(prompt.parse_delivery_preference(None))
        self.assertIsNone(prompt.parse_delivery_preference(""))
        self.assertIsNone(prompt.parse_delivery_preference("用户偏好：\n- 喜欢暖色"))


class TestPromptBlock(unittest.TestCase):
    def test_rule_present_when_pref(self):
        s = prompt.build_system_prompt(memory_block="用户偏好：\n- 喜欢暖色\n\n" + _LINE)
        self.assertIn("【交付偏好·默认成文件】", s)
        self.assertIn('make_document(format="docx"', s)
        self.assertIn('save_to="桌面"', s)
        self.assertIn("绝不出文件", s, "短答/闲聊边界必须在场")
        self.assertIn("永远优先", s, "用户当轮明说的格式/位置优先必须在场")
        self.assertIn("自动出文件", s, "撤销关键词（forget 的 query）必须写明")

    def test_byte_identical_without_pref(self):
        """没设过偏好 → 提示词里一个字都不多（老用户零回归）。"""
        s = prompt.build_system_prompt(memory_block="用户偏好：\n- 喜欢暖色")
        self.assertNotIn("【交付偏好·默认成文件】", s)
        base = prompt.build_system_prompt(memory_block=None)
        self.assertEqual(len(s) - len(base), len("【已知的长期记忆】\n用户偏好：\n- 喜欢暖色") + 2,
                         "多出来的只有记忆块本身那一段（外加两个换行），绝无第二块")

    def test_old_rule_untouched(self):
        """**铁律 0**：既有「只想在对话里看内容就直接输出正文」那条规矩一个字都不许删。"""
        for mb in (None, _LINE):
            s = prompt.build_system_prompt(memory_block=mb)
            self.assertIn("若用户只是想在对话里看内容、并没要文件，就直接把成品正文输出即可", s)

    def test_first_hint_only_when_first(self):
        self.assertIn("本轮是第一次", prompt.build_system_prompt(memory_block=_LINE_FIRST))
        self.assertIn("以后别自动出文件", prompt.build_system_prompt(memory_block=_LINE_FIRST))
        self.assertNotIn("本轮是第一次", prompt.build_system_prompt(memory_block=_LINE))

    def test_fast_lane_no_delivery_block(self):
        """快通道不暴露工具 → 绝不指使模型调一个它够不着的 make_document。"""
        self.assertNotIn("【交付偏好·默认成文件】", prompt.build_system_prompt(memory_block=_LINE_FIRST, fast_lane=True))


class TestSetterRoundtrip(unittest.TestCase):
    def tearDown(self):
        tools.set_delivery_preference(None)  # 绝不污染别的用例（模块级全局）

    def test_roundtrip_and_reset(self):
        tools.set_delivery_preference({"format": "docx", "location": "desktop", "first": True})
        self.assertEqual(tools.delivery_preference()["format"], "docx")
        tools.set_delivery_preference(None)
        self.assertIsNone(tools.delivery_preference())

    def test_dirty_value_not_stored(self):
        for bad in ({"format": "txt"}, {"location": "desktop"}, "docx", 42, {}):
            tools.set_delivery_preference(bad)
            self.assertIsNone(tools.delivery_preference(), "脏值绝不落半截偏好：%r" % (bad,))

    def test_round_reset_clears_it(self):
        """常驻工作进程逐轮重置必须清它——不清就是把 A 用户的「默认存桌面」漏给 B 用户（跨用户串档）。"""
        tools.set_delivery_preference({"format": "docx", "location": "desktop", "first": False})
        tools.reset_round_state()
        self.assertIsNone(tools.delivery_preference())


class TestMakeDocumentReceipt(unittest.TestCase):
    """回执首次提示：只在【后端说这是第一次】且【用户当轮没自己点格式】时附。"""

    def setUp(self):
        tools.set_user_format_hint(None)

    def tearDown(self):
        tools.set_delivery_preference(None)
        tools.set_user_format_hint(None)

    def _receipt(self):
        r = doctools.tool_make_document({"format": "docx", "title": "品牌定位", "content": "# 品牌定位\n\n这是正文段落，写得完整。"})
        self.assertIsInstance(r, dict, "文件必须照出（回执是 dict 且带 side.file）")
        self.assertIn("file", r["side"])
        return r["text"]

    def test_hint_on_first(self):
        tools.set_delivery_preference({"format": "docx", "location": "desktop", "first": True})
        self.assertIn("已按你的交付偏好自动生成", self._receipt())

    def test_no_hint_when_not_first(self):
        tools.set_delivery_preference({"format": "docx", "location": "desktop", "first": False})
        self.assertNotIn("已按你的交付偏好自动生成", self._receipt())

    def test_no_hint_when_user_named_format(self):
        tools.set_delivery_preference({"format": "docx", "location": "desktop", "first": True})
        tools.set_user_format_hint("docx")  # 用户当轮自己点了名 → 不是「按偏好自动出的」，别乱邀功
        self.assertNotIn("已按你的交付偏好自动生成", self._receipt())


class TestOutlineOnlyNote(unittest.TestCase):
    """T121·「整理成 Word」却只给了目录/清单 → 软提醒（**文件照出、绝不拒绝**）。"""

    def tearDown(self):
        tools.set_user_format_hint(None)

    def test_outline_shaped_content_gets_note(self):
        tools.set_user_format_hint("docx")
        content = "\n".join(["# 总纲", "## 一、市场", "## 二、产品", "- 要点甲", "- 要点乙", "1. 第一步", "2. 第二步"])
        r = doctools.tool_make_document({"format": "docx", "title": "规划", "content": content})
        self.assertIsInstance(r, dict)
        self.assertIn("file", r["side"], "文件必须照出（不拒绝、不换成一句提示）")
        self.assertIn("更像一份目录/清单", r["text"])

    def test_real_body_no_note(self):
        tools.set_user_format_hint("docx")
        content = "# 规划\n\n这一节把市场结构讲清楚，逐条说明依据与做法。\n\n这一节讲产品定位，给出可落地的动作。\n\n收尾一段。"
        r = doctools.tool_make_document({"format": "docx", "title": "规划", "content": content})
        self.assertNotIn("更像一份目录/清单", r["text"], "有正文段落的成品绝不误报")


class TestWiringGuards(unittest.TestCase):
    """源码守卫（防改 A 漏 B）：偏好必须从 payload.memory 接进引擎，且逐轮重置里登记在册。"""

    def _src(self, name):
        with io.open(Path(__file__).resolve().parent.parent / "owlagent_engine" / name, encoding="utf-8") as f:
            return f.read()

    def test_cli_chat_wires_preference(self):
        src = self._src("cli_chat.py")
        self.assertIn("set_delivery_preference(_parse_dp(req.get(\"memory\")))", src,
                      "cli_chat 必须把记忆块里的交付偏好接进引擎（否则整条链全空转）")

    def test_round_reset_registers_it(self):
        src = self._src("roundreset.py")
        self.assertTrue(re.search(r"_t\._DELIVERY_PREF\s*=\s*None", src),
                        "逐轮重置必须登记 _DELIVERY_PREF（常驻进程跨用户串档隐患）")

    def test_single_regex_source(self):
        """解析正则只许有一处（prompt.py）——cli_chat / doctools / agentdraft 都经它读，绝不各写一份。"""
        for name in ("cli_chat.py", "doctools.py", "agentdraft.py"):
            self.assertNotIn("【交付偏好】默认成", self._src(name), "%s 不许自己写第二份解析正则" % name)


if __name__ == "__main__":
    unittest.main()
