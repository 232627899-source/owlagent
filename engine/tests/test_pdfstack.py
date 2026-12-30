# -*- coding: utf-8 -*-
"""门禁：PDF 栈全量迁出 PyMuPDF(AGPL-3.0)（用户 2026-07-21「就没有别的能替换 PyMuPDF 的吗」→ 全量迁栈）。

产品采用非商业使用许可，需保留现有 PDF 依赖边界——**引擎源码任何角落都不许再 import fitz / 再提 PyMuPDF 依赖**：
  · 只读（抽文字/页数/span/扫描判定）→ pdfminer.six（MIT）
  · 渲染（扫描页转位图）→ pypdfium2（Apache-2.0/BSD·Google PDFium）
  · 写中文（译文覆盖页/位图页）→ reportlab（BSD·TTF 自动子集化）
  · 页面拼装/合并 → pypdf（BSD-3）
谁日后把 fitz 引回来（哪怕一行 import），这条当场红灯——AGPL 风险就此根除、绝不回潮。
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

ENGINE = Path(__file__).resolve().parent.parent / "owlagent_engine"


class TestPdfStackCompliance(unittest.TestCase):
    def test_engine_source_has_zero_fitz_imports(self):
        offenders = []
        for py in ENGINE.rglob("*.py"):
            src = py.read_text(encoding="utf-8")
            if re.search(r"(?m)^\s*(import fitz|from fitz|import pymupdf|from pymupdf)", src):
                offenders.append(py.name)
            if "ensure_fitz" in src or "pdfdeps" in src:
                offenders.append(py.name + "(按需安装守卫残留)")
        self.assertEqual(offenders, [], f"引擎里还有 PyMuPDF 依赖残留：{offenders}")

    def test_stack_uses_permissive_libs(self):
        tl = (ENGINE / "pdftranslate.py").read_text(encoding="utf-8")
        self.assertIn("pdfminer", tl)
        self.assertIn("reportlab", tl)
        self.assertIn("pypdf", tl)
        self.assertIn("strip_text_from_content", tl, "就地翻译必须走内容流抹字（pdflayout 底座）")
        oc = (ENGINE / "pdfocr.py").read_text(encoding="utf-8")
        self.assertIn("pypdfium2", oc)
        self.assertIn("PIL", oc)
        self.assertIn("reportlab", oc)
        lay = (ENGINE / "pdflayout.py").read_text(encoding="utf-8")
        self.assertIn("def strip_text_from_content", lay)
        self.assertIn("def extract_spans", lay)
        self.assertIn("def page_layout_info", lay)

    def test_read_paths_use_pdfminer(self):
        # 2026-08-24 附件丰富化族拆出 attachops.py（_extract_pdf_text/_pdf_page_count 随迁）——合并读 tools.py+attachops.py。
        src = (ENGINE / "tools.py").read_text(encoding="utf-8") + (ENGINE / "attachops.py").read_text(encoding="utf-8")
        self.assertIn("from pdfminer.high_level import extract_text", src)
        self.assertIn("from pdfminer.pdfpage import PDFPage", src)

    def test_permissive_libs_importable(self):
        """迁移栈四件套在本环境真可用（少一个，PDF 功能就会瘸）。"""
        import pdfminer  # noqa: F401
        import pypdf  # noqa: F401
        import pypdfium2  # noqa: F401
        import reportlab  # noqa: F401


if __name__ == "__main__":
    unittest.main()
