# -*- coding: utf-8 -*-
"""门禁（用户 2026-07-01）：做 PPT 时用户**没主动要求**人物国别，背景图/配图里凡出现人物**默认中国人**、绝不默认冒外国人；
用户**主动**写了外国/某国籍/某族裔 → 尊重他、不强制。

被测：ppt_assets 三个提示词构造器 _bg_prompt / _illus_prompt / _illus_prompt_custom，及公开入口 background()/illustration()
（桩替真生图、只抓传给模型的 prompt）。全程离线、纯 stdlib unittest。跑法（engine/ 目录下）：
    python -m unittest tests.test_ppt_people_default -v
钉住：
  · style 为空 / 只写视觉风格(实拍/电影/插画/线稿/自定义) / 只写"日式·美式·北欧·欧美风"等**纯风格**词 →
      提示词必含"中国人(Chinese/East Asian)"子句；
  · style 主动点名外国**人**（外国人/欧美面孔/白人/black people/western people…）→ 提示词**不含**该子句（尊重用户）；
  · 四种视觉风格 + custom 五条路径都覆盖；公开入口 background()/illustration() 真把子句带进最终 prompt；
  · 子句拼接不产生双逗号（空/非空两态都规整）。
"""
import os
import sys
import unittest

# 让本测试无论怎么调起都能 import 到引擎包（把 engine/ 放进 sys.path）。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from owlagent_engine import ppt_assets  # noqa: E402

_ZH = "Chinese"
_EA = "East Asian"


def _has_cn(prompt: str) -> bool:
    """判定提示词是否带上了"默认中国人"子句（同时含 Chinese 与 East Asian 两个标记）。"""
    return _ZH in prompt and _EA in prompt


class TestPptPeopleDefaultChinese(unittest.TestCase):
    # —— 默认（用户没主动指定国别）：三个构造器 + 四种视觉风格 + custom 都要带"中国人"子句 ——
    def test_bg_prompt_empty_style_defaults_chinese(self):
        p = ppt_assets._bg_prompt("cover", None, theme="团队协作")
        self.assertTrue(_has_cn(p), p)

    def test_bg_prompt_photo_style_defaults_chinese(self):
        p = ppt_assets._bg_prompt("content", "实拍真人", theme="销售团队", zone="left")
        self.assertTrue(_has_cn(p), p)

    def test_illus_prompt_empty_style_defaults_chinese(self):
        p = ppt_assets._illus_prompt("客户服务现场", None)
        self.assertTrue(_has_cn(p), p)

    def test_illus_prompt_all_four_styles_default_chinese(self):
        # 空＝实拍(photo)默认；这四个关键词分别命中 photo/cinematic/illustration/lineart
        # （极简/简约已删除、就当不存在：其"默认中国人"由下面的 custom 用例「日式极简/美式简约」覆盖）
        for hint in ("实拍", "电影感", "插画", "线稿"):
            p = ppt_assets._illus_prompt("团队成长", hint)
            self.assertTrue(_has_cn(p), "%s -> %s" % (hint, p))

    def test_illus_prompt_custom_style_defaults_chinese(self):
        # "中式雅致" 不在五类关键词里 → 走 custom 路径，同样默认中国人
        self.assertEqual(ppt_assets._image_style_key("中式雅致"), "custom")
        p = ppt_assets._illus_prompt("品牌故事", "中式雅致")
        self.assertTrue(_has_cn(p), p)

    def test_aesthetic_region_words_still_chinese(self):
        # "日式/美式/北欧/欧美风" 是**风格**词、不是要外国**人** → 仍默认中国人（不被误判成外国人请求）
        for hint in ("日式极简", "美式简约", "北欧风", "欧美风格"):
            pb = ppt_assets._bg_prompt("content", hint, theme="产品展示")
            pi = ppt_assets._illus_prompt("产品展示", hint)
            self.assertTrue(_has_cn(pb), "%s bg -> %s" % (hint, pb))
            self.assertTrue(_has_cn(pi), "%s illus -> %s" % (hint, pi))

    # —— 用户主动点名外国人：不加中国人子句（尊重用户明确要求）——
    def test_bg_prompt_foreign_people_no_clause(self):
        for hint in ("配图用外国人", "欧美面孔", "老外", "画白人", "black people in the office"):
            p = ppt_assets._bg_prompt("content", hint, theme="国际市场")
            self.assertNotIn(_ZH, p, "%s -> %s" % (hint, p))

    def test_illus_prompt_foreign_people_no_clause(self):
        for hint in ("外国人", "欧美模特", "多种族团队", "western people"):
            p = ppt_assets._illus_prompt("国际团队", hint)
            self.assertNotIn(_ZH, p, "%s -> %s" % (hint, p))

    def test_illus_prompt_custom_foreign_no_clause(self):
        # custom 风格 + 外国人 → custom 路径也不加中国人子句
        hint = "异域面孔 复古油画质感"
        self.assertEqual(ppt_assets._image_style_key(hint), "custom")
        p = ppt_assets._illus_prompt("异域风情", hint)
        self.assertNotIn(_ZH, p, p)

    # —— 拼接规整：空/非空两态都不产生双逗号 ——
    def test_no_double_comma(self):
        for hint in (None, "实拍", "配图用外国人"):
            pb = ppt_assets._bg_prompt("content", hint, theme="主题")
            pi = ppt_assets._illus_prompt("主题", hint)
            self.assertNotIn(", ,", pb, pb)
            self.assertNotIn(", ,", pi, pi)

    # —— 公开入口真把子句带进最终 prompt（不只是内部函数）——
    def test_public_entrypoints_carry_clause(self):
        captured = {}
        orig_gen = ppt_assets._generate
        orig_ctx = ppt_assets._CTX
        ppt_assets._CTX = {"baseURL": "http://stub", "model": "m"}  # 让 available()/入口判活

        def fake_gen(prompt, timeout=180):
            captured["p"] = prompt
            return b"\x89PNG\r\n\x1a\n" + b"0" * 9000  # 足够大 → 当成功图

        ppt_assets._generate = fake_gen
        try:
            ppt_assets.background("cover", None, tries=1, theme="团队")
            self.assertIn(_ZH, captured.get("p", ""))
            captured.clear()
            ppt_assets.illustration("客户案例", None, tries=1)
            self.assertIn(_ZH, captured.get("p", ""))
            # 主动外国人：公开入口也不带子句
            captured.clear()
            ppt_assets.illustration("国际团队", "外国人", tries=1)
            self.assertNotIn(_ZH, captured.get("p", ""))
        finally:
            ppt_assets._generate = orig_gen
            ppt_assets._CTX = orig_ctx


if __name__ == "__main__":
    unittest.main()
