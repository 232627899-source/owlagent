# -*- coding: utf-8 -*-
"""门禁（#438 Part C·用户 2026-07-05）：管理员「插件页编辑工具」的**安全参数覆盖**真正落进成品，
且**没调过时逐字节零回归**（用户铁律：出厂设置我调好了的，绝不能改坏）。

钉死三段：
  1) tooloverrides 纯函数：类型 / 范围校验（脏值一律回出厂）、未注入＝全出厂。
  2) docgen 生成器消费：字体 / Word 标题配色随 overrides 落进 styles.xml；overrides 为空＝与默认逐字节一致；
     品牌 ＞ 管理员覆盖 ＞ 出厂（品牌在时压过覆盖）；Excel 只吃字体、配色不被覆盖误改（守出厂三蓝）。
  3) make_document 端到端：经 tools.set_overrides 注入 → tool_make_document → 成品真带覆盖；不注入＝零回归。
  4) make_image：出图风格追加语拼接、弱模型提示词上限可调（夹在安全区间）。

纯 stdlib unittest（引擎 zero-dep），全程离线、不连模型。docgen 是纯标准库，渲染无需三方库。
跑法（engine/ 目录下）：python -m unittest tests.test_tool_overrides -v
"""
import io
import os
import sys
import unittest
import zipfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import tooloverrides  # noqa: E402
from owlagent_engine import docgen  # noqa: E402
from owlagent_engine import tools  # noqa: E402
from owlagent_engine import brandstyle  # noqa: E402

# 覆盖用的**非默认**字体/配色，与各出厂默认全不撞色——一出现即证覆盖真生效，无歧义。
# 出厂默认：Word 标题 1F3864/1E4A92/C8951A、正文墨 20242C、字体「微软雅黑 Light」；Excel 三蓝 1F4E79/2E75B6/D6E4F0。
_OV_FONT = "鸿蒙黑体 HarmonyOS"
_OV_H1 = "7A1FA2"  # 紫（与默认藏青蓝不撞）
_OV_H2 = "0F8A8A"  # 青
_OV_H3 = "E85D00"  # 橙
_DOC_OV_CFG = {"make_document": {"font": _OV_FONT, "word": {"h1": _OV_H1, "h2": _OV_H2, "h3": _OV_H3}}}


def _zip_parts(data: bytes) -> dict:
    z = zipfile.ZipFile(io.BytesIO(data))
    return {n: z.read(n) for n in z.namelist()}


class TestOverridesPureFunctions(unittest.TestCase):
    """tooloverrides 取值：类型/范围校验、未注入=全出厂（脏值绝不落进成品）。"""

    def tearDown(self):
        tooloverrides.set_overrides(None)

    def test_unset_returns_factory(self):
        tooloverrides.set_overrides(None)
        self.assertEqual(tooloverrides.doc_overrides(), {})
        self.assertEqual(tooloverrides.image_style_suffix(), "")
        self.assertFalse(hasattr(tooloverrides, "image_weak_prompt_max"), "字数上限档位已随 2026-09-01 明令撤销（1000 字压缩闸整体删除）")

    def test_non_dict_is_ignored(self):
        for bad in ("x", 3, [1, 2], None, True):
            tooloverrides.set_overrides(bad)
            self.assertEqual(tooloverrides.doc_overrides(), {}, f"非 dict={bad!r} 应回全出厂")

    def test_doc_overrides_valid_and_dirty(self):
        tooloverrides.set_overrides(_DOC_OV_CFG)
        ov = tooloverrides.doc_overrides()
        self.assertEqual(ov, {"font": _OV_FONT, "word_h1": _OV_H1, "word_h2": _OV_H2, "word_h3": _OV_H3})
        # 脏色 / 缺色只丢脏的那项，好的仍留（宽进严出）。
        tooloverrides.set_overrides({"make_document": {"font": "  ", "word": {"h1": "#zzz", "h2": _OV_H2, "h3": 123}}})
        self.assertEqual(tooloverrides.doc_overrides(), {"word_h2": _OV_H2}, "只应留合法的 h2；空字体/脏 h1/非串 h3 全丢")

    def test_doc_font_accepts_hash_hex_normalized(self):
        tooloverrides.set_overrides({"make_document": {"word": {"h1": "#7a1fa2"}}})
        self.assertEqual(tooloverrides.doc_overrides(), {"word_h1": "7A1FA2"}, "带#/小写都认、规整成 6 位大写")

    def test_image_style_suffix(self):
        tooloverrides.set_overrides({"make_image": {"style_suffix": "  统一走高端极简风、留白充足  "}})
        self.assertEqual(tooloverrides.image_style_suffix(), "统一走高端极简风、留白充足")
        tooloverrides.set_overrides({"make_image": {"style_suffix": "字" * 5000}})
        self.assertEqual(len(tooloverrides.image_style_suffix()), 2000, "追加语夹到 2000 字以内")
        tooloverrides.set_overrides({"make_image": {"style_suffix": 123}})
        self.assertEqual(tooloverrides.image_style_suffix(), "", "非串→空串")

    def test_weak_prompt_max_knob_removed(self):
        """2026-09-01 明令：1000 字压缩闸整体删除——档位函数不再存在；存量配置里的 weak_prompt_max 键被静默忽略（不炸）。"""
        self.assertFalse(hasattr(tooloverrides, "image_weak_prompt_max"))
        tooloverrides.set_overrides({"make_image": {"weak_prompt_max": 1500, "style_suffix": "好"}})
        self.assertEqual(tooloverrides.image_style_suffix(), "好", "残留 weak_prompt_max 键不影响其他档位")


class TestDocgenOverrideWiring(unittest.TestCase):
    """docgen 生成器：字体/Word 标题配色随 overrides 落进 styles.xml；空覆盖＝逐字节零回归。"""

    _MD = "# 报告\n\n## 章一\n正文一段。\n\n### 小节\n- 甲\n- 乙\n"
    _TBL = "## 维度\n| 维度 | A | B |\n| --- | --- | --- |\n| 成本 | 低 | 高 |\n"

    def tearDown(self):
        docgen._reset_doc_brand()

    def _docx_styles(self, **kw):
        return _zip_parts(docgen.markdown_to_docx("报告", self._MD, **kw))["word/styles.xml"].decode("utf-8")

    def _doc_ov(self):
        return {"font": _OV_FONT, "word_h1": _OV_H1, "word_h2": _OV_H2, "word_h3": _OV_H3}

    def test_override_colors_and_font_land_in_word(self):
        st = self._docx_styles(overrides=self._doc_ov())
        self.assertIn(f'w:val="{_OV_H1}"', st, "覆盖一级标题色未落进 Word")
        self.assertIn(f'w:val="{_OV_H2}"', st, "覆盖二级标题色未落进 Word")
        self.assertIn(f'w:val="{_OV_H3}"', st, "覆盖三级标题色未落进 Word")
        self.assertIn(_OV_FONT, st, "覆盖字体未落进 Word")

    def test_zero_regression_empty_and_none(self):
        base = self._docx_styles()
        empty = self._docx_styles(overrides={})
        none = self._docx_styles(overrides=None)
        self.assertEqual(base, empty, "overrides={} 应与不传逐字节一致（零回归）")
        self.assertEqual(base, none, "overrides=None 应与不传逐字节一致（零回归）")
        self.assertIn('w:val="1F3864"', base, "默认一级标题色应在")
        self.assertNotIn(f'w:val="{_OV_H1}"', base, "没覆盖却出现覆盖色——泄漏")
        self.assertIn(docgen.FONT, base, "默认字体应在")
        self.assertNotIn(_OV_FONT, base, "没覆盖却换了字体——泄漏")

    def test_no_leak_across_calls(self):
        # 先出一份带覆盖的，再出一份不带的：第二份必须与从未覆盖过逐字节一致（模块级状态不残留）。
        self._docx_styles(overrides=self._doc_ov())
        after = self._docx_styles()
        fresh = self._docx_styles()
        self.assertEqual(after, fresh)
        self.assertNotIn(_OV_H1, after, "上一份的覆盖色泄漏到了下一份")
        self.assertNotIn(_OV_FONT, after, "上一份的覆盖字体泄漏到了下一份")

    def test_word_text_override_ignores_brand_palette_but_not_brand_font(self):
        brand = {"font_zh": "思源黑体", "title_hex": "0E5A2F", "accent_hex": "1E8E4A", "gold_hex": "C8A21E"}
        st = self._docx_styles(brand=brand, overrides=self._doc_ov())
        self.assertIn(f'w:val="{_OV_H1}"', st, "Word 标题文字应采用显式覆盖色")
        self.assertNotIn('w:val="0E5A2F"', st, "品牌色不该染 Word 标题文字")
        self.assertIn('w:color="0E5A2F"', st, "品牌装饰色应保留")
        self.assertIn("思源黑体", st, "品牌字体应在")
        self.assertNotIn(_OV_FONT, st, "覆盖字体不该压过品牌字体")

    def test_excel_takes_font_only_not_colors(self):
        # Excel：字体吃覆盖；但配色仍守出厂三蓝（覆盖色不翻 _ACTIVE_BRAND_COLORS 旗，绝不误改 Excel）。
        st = _zip_parts(docgen.markdown_to_xlsx("表", self._TBL, overrides=self._doc_ov()))["xl/styles.xml"].decode("utf-8")
        self.assertIn(_OV_FONT, st, "覆盖字体应落进 Excel")
        self.assertIn("FF1F4E79", st, "Excel 出厂三蓝应仍在（覆盖色不动 Excel 配色）")
        self.assertNotIn(f"FF{_OV_H1}", st, "覆盖的 Word 标题色不该染到 Excel")


class TestMakeDocumentOverrideEndToEnd(unittest.TestCase):
    """端到端：tooloverrides.set_overrides 注入 → tool_make_document → 成品真带覆盖；不注入＝零回归。"""

    _MD = "# 季度报告\n\n## 概览\n正文一段。\n\n### 要点\n- 甲\n- 乙\n"

    def setUp(self):
        brandstyle.set_brand_style(None)
        tooloverrides.set_overrides(None)
        tools.set_user_format_hint(None)

    def tearDown(self):
        brandstyle.set_brand_style(None)
        tooloverrides.set_overrides(None)
        tools.set_user_format_hint(None)

    def _styles(self, res, part):
        import base64
        side = res["side"]
        ev = side["file"] if "file" in side else side["files"][0]
        return _zip_parts(base64.b64decode(ev["b64"]))[part].decode("utf-8")

    def test_docx_carries_override(self):
        tooloverrides.set_overrides(_DOC_OV_CFG)
        res = tools.tool_make_document({"format": "docx", "title": "季度报告", "content": self._MD})
        self.assertIsInstance(res, dict, res)
        st = self._styles(res, "word/styles.xml")
        self.assertIn(f'w:val="{_OV_H1}"', st, "覆盖标题色未端到端下传到 markdown_to_docx")
        self.assertIn(_OV_FONT, st, "覆盖字体未端到端下传")

    def test_docx_zero_regression_when_unset(self):
        res = tools.tool_make_document({"format": "docx", "title": "普通文档", "content": self._MD})
        st = self._styles(res, "word/styles.xml")
        self.assertIn('w:val="1F3864"', st, "默认标题色应在（零回归）")
        self.assertNotIn(f'w:val="{_OV_H1}"', st, "没注入却出现覆盖色——泄漏")
        self.assertNotIn(_OV_FONT, st, "没注入却换了字体——泄漏")


class TestMakeImageOverride(unittest.TestCase):
    """make_image：出图风格追加语拼接（accessor 已在纯函数段钉死；字数上限档位已随 2026-09-01 明令撤销（压缩闸整体删除）。"""

    def tearDown(self):
        tooloverrides.set_overrides(None)

    def test_no_truncation_entrypoint_remains(self):
        """2026-09-01 明令撤销压缩闸后：截断入口函数已删除（钉死）；存量配置里残留的 weak_prompt_max 键被忽略、不炸。"""
        tooloverrides.set_overrides({"make_image": {"weak_prompt_max": 200}})
        self.assertFalse(hasattr(tools, "_clamp_weak_prompt"), "压缩函数已删除，任何配置都不再截断提示词")

    def test_strong_never_clamped_even_with_override(self):
        p = "内容。" * 3000
        tooloverrides.set_overrides({"make_image": {"weak_prompt_max": 500}})
        # 压缩闸已删：强档弱档都不截（截断入口已不存在）——钉死入口不存在即永不截断
        self.assertFalse(hasattr(tools, "_clamp_weak_prompt"))


if __name__ == "__main__":
    unittest.main()
