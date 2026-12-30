# -*- coding: utf-8 -*-
"""生图保真（T24·2026-09-03《升级优化方案》P1·真机痛点「产品图不要变形」当日 4+ 次）：
点名产品/实物/招牌类主体 → 硬性保真子句；其余出图零影响。"""
import io
import unittest


class TestImageFidelity(unittest.TestCase):
    def test_product_gets_clause(self):
        from owlagent_engine.mediatools import image_fidelity_clause
        self.assertIn("不变形", image_fidelity_clause("给我们的产品灭火器拍张宣传图"))
        self.assertIn("逐字一致", image_fidelity_clause("做一张咖啡店门头招牌设计"))
        self.assertIn("不凭空增删部件", image_fidelity_clause("设计这款礼盒的包装"))

    def test_non_product_zero_impact(self):
        from owlagent_engine.mediatools import image_fidelity_clause
        self.assertEqual(image_fidelity_clause("画一只在月光下的猫"), "", "普通创意图零影响")
        self.assertEqual(image_fidelity_clause(""), "")

    def test_wired_into_make_image(self):
        with io.open("owlagent_engine/mediatools.py", encoding="utf-8") as source:
            src = source.read()
        self.assertIn("image_fidelity_clause(prompt)", src, "保句子句必须接进 tool_make_image 组装链")


if __name__ == "__main__":
    unittest.main()
