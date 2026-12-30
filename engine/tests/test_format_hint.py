# -*- coding: utf-8 -*-
"""用户明确要的文件格式识别（用户 2026-08-03 真机坑：「每一个表格做成excel，不是表格的做成word文档」
的任务清单里有「参观接待PPT」一项，旧全文搜 ppt 的逻辑把 34 个文件全强制成 pptx——表格全做成了 PPT）。
新口径：只认指令性说法（做成/转成/导出/生成/出/要/做/整理成 + 格式名）；混合批量/没明确 → None 不强制。"""
import unittest

from owlagent_engine import tools

_HIS_MSG = """帮我把以下每一个表格做成excel，不是表格的做成word文档单独做好一个一个做好发我：销售标准工具包
运营端
• 渠道线索登记表；
• 询盘初筛表；
品牌与设计端
• 公司介绍PDF；
• 产品手册；
• 参观接待PPT；
• 统一报价单模板。"""


class TestDetectUserFormatHint(unittest.TestCase):
    def test_mixed_batch_not_forced(self):
        # 他的原话：excel+word 混合批量、清单里还有 PDF/PPT 条目 → 绝不按一种格式强压全部
        self.assertIsNone(tools.detect_user_format_hint(_HIS_MSG))

    def test_single_format_instructions(self):
        self.assertEqual(tools.detect_user_format_hint("帮我把这份资料做成PPT发我"), "pptx")
        self.assertEqual(tools.detect_user_format_hint("整理成word文档"), "docx")
        self.assertEqual(tools.detect_user_format_hint("把这些数据做成excel表格"), "xlsx")
        self.assertEqual(tools.detect_user_format_hint("导出pdf给我"), "pdf")

    def test_content_words_alone_not_instructions(self):
        # 条目里出现格式名、但没有指令动词 → 不算用户明确要（防「参观接待PPT」误判）
        self.assertIsNone(tools.detect_user_format_hint("参观接待PPT；公司介绍PDF；产品手册"))
        self.assertIsNone(tools.detect_user_format_hint(""))

    def test_mixed_two_formats_not_forced(self):
        self.assertIsNone(tools.detect_user_format_hint("一半做成PPT，一半做成word"))

    def test_tabular_title_sentinel_and_prompt_rule(self):
        """表格类格式哨兵（用户 2026-08-03「我没让做PPT呀」后续·双保险）：
        ①make_document 里标题是登记/统计/清单/看板这类却给 pptx → 回执必须带「格式哨兵」提醒该用 xlsx；
        ②系统提示词必须明令「表格类用户没明说 PPT 就一律 xlsx」。"""
        import inspect
        from owlagent_engine import prompt as _prompt
        src = inspect.getsource(tools.tool_make_document)
        self.assertIn("格式哨兵", src, "表格类标题给了 pptx 必须有格式哨兵提醒")
        self.assertIn("_tabular_note", src, "哨兵提醒必须接进回执")
        psrc = inspect.getsource(_prompt)
        self.assertIn("表格类内容", psrc, "提示词必须有表格类→xlsx 明令")
        self.assertIn("绝不做成 pptx", psrc)


if __name__ == "__main__":
    unittest.main()
