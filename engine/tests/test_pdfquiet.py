# -*- coding: utf-8 -*-
"""门禁：pdfminer 良性 FontBBox 警告降噪（2026-08-30 真机日志审计：7 天 1863 条 WARN 刷屏）。

pdfminer.pdffont._parse_bbox 对「字体描述符缺 FontBBox」log.warning（CJK PDF 常态、一页好几个字体），
经引擎 stderr → 后端逐行记 WARN，把真告警淹了。pdfminer 自身优雅降级（bbox 取零、解析继续）＝纯噪声。

这张门禁钉三件事：
  ① hush() 后 pdfminer logger 级别＝ERROR（warning 不再走 stderr）；
  ② 绝不吞真错误——pdfminer 的 error 级日志照常能出、解析异常照常抛；
  ③ 接线：cli.main 必须调 pdfquiet.hush（漏接线＝降噪失效，读码门禁钉死）。
"""
import logging
import unittest


class TestPdfQuiet(unittest.TestCase):
    def test_hush_sets_pdfminer_error_level(self):
        from owlagent_engine import pdfquiet
        pdfquiet.hush()
        self.assertEqual(logging.getLogger("pdfminer").getEffectiveLevel(), logging.ERROR)

    def test_hush_silences_warning_not_error(self):
        # warning 级被压掉、error 级照常能出（降噪≠吞错）
        import io
        from owlagent_engine import pdfquiet
        pdfquiet.hush()
        lg = logging.getLogger("pdfminer")
        self.assertFalse(lg.isEnabledFor(logging.WARNING), "WARNING 级必须被压掉")
        self.assertTrue(lg.isEnabledFor(logging.ERROR), "ERROR 级必须照常放行")

    def test_hush_idempotent_and_not_touching_root(self):
        # 幂等：调多少次都一样；且绝不动根 logger 配置（只调 pdfminer 自己）
        from owlagent_engine import pdfquiet
        root_before = logging.getLogger().getEffectiveLevel()
        other_before = logging.getLogger("some_other_lib").getEffectiveLevel()
        pdfquiet.hush()
        pdfquiet.hush()
        self.assertEqual(logging.getLogger("pdfminer").getEffectiveLevel(), logging.ERROR)
        self.assertEqual(logging.getLogger().getEffectiveLevel(), root_before, "根 logger 不许被动")
        self.assertEqual(logging.getLogger("some_other_lib").getEffectiveLevel(), other_before, "别的 logger 不许被动")

    def test_cli_main_wires_hush(self):
        # 读码门禁：cli.main 漏调 hush ＝ 降噪整体失效（引擎每条消息一个新进程，必须在进程入口置位）
        import inspect
        from owlagent_engine import cli
        src = inspect.getsource(cli.main)
        self.assertIn("pdfquiet", src, "cli.main 必须接线 pdfquiet.hush()")
        self.assertIn("hush", src)


if __name__ == "__main__":
    unittest.main()
