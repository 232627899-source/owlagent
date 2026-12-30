# -*- coding: utf-8 -*-
"""做 PPT / Word 时标题不再被误剪、大标题不再出现两次、文件名不再「.txt.txt」（2026-09-27 本机自检 F-10）。钉死：
① PPT 封面与 Word / PDF 共用同一个去格式后缀的函数：「产品演示」「自检-测试演示」原样；「季度汇报PPT」「季度汇报 PPT」「年度总结幻灯片」去掉尾巴；
   标题末尾自带的扩展名（".txt"）去掉；
② title 与正文第一个「# 标题」只差空白、连字符、全半角时算同一个——正文那个去掉，大标题只出现一次（PPT 也不多出一页）；
③ make_document 出 txt 时标题带了 .txt，文件名只有一个 .txt。"""
import io
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402  先载 tools
from owlagent_engine import docgen as G  # noqa: E402


class TestStripNoise(unittest.TestCase):
    def test_keeps_normal_titles(self):
        for t in ("自检-测试演示", "产品演示", "功能演示", "现场演示", "Excel使用手册", "需求文档"):
            self.assertEqual(G._strip_title_format_noise(t), t, t)

    def test_strips_real_format_tails(self):
        cases = {
            "季度汇报PPT": "季度汇报",
            "季度汇报 PPT": "季度汇报",
            "季度汇报-PPT": "季度汇报",
            "年度总结幻灯片": "年度总结",
            "方案的演示文稿": "方案",
            "自检 临时&特殊(名).txt": "自检 临时&特殊(名)",
            "周报.md": "周报",
        }
        for src, want in cases.items():
            self.assertEqual(G._strip_title_format_noise(src), want, src)


class TestSameTitleDedupe(unittest.TestCase):
    def test_title_and_first_heading_differing_only_by_punctuation_are_one(self):
        for title, head in (("自检-测试文档", "自检测试文档"), ("自检 测试文档", "自检测试文档"), ("ＡＢＣ报告", "ABC报告"),
                            ("季度汇报PPT", "季度汇报")):
            t, md = G._title_and_body(title, f"# {head}\n\n正文第一段")
            self.assertNotIn(f"# {head}", md, f"{title} / {head}：正文那个大标题去掉")
            self.assertIn("正文第一段", md)

    def test_different_titles_are_both_kept(self):
        t, md = G._title_and_body("年度总结", "# 第一章 市场回顾\n\n正文")
        self.assertIn("# 第一章 市场回顾", md, "真不一样的标题一个不删")

    def test_pptx_cover_keeps_the_title_and_no_extra_slide(self):
        from pptx import Presentation

        from owlagent_engine import pptxgen

        data = pptxgen.markdown_to_pptx("自检-测试演示", "# 自检测试演示\n\n## 第一节\n- 要点一\n- 要点二\n\n## 第二节\n- 要点三", with_images=False)
        prs = Presentation(io.BytesIO(data))
        texts = [" ".join(sh.text_frame.text for sh in s.shapes if sh.has_text_frame) for s in prs.slides]
        self.assertIn("自检-测试演示", texts[0], "封面标题原样")
        self.assertFalse(any("自检测试演示" in t for t in texts[1:]), "不多出一页「自检测试演示」")


class TestTxtNameHasOneExtension(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="oa_title_")
        self._env = {k: os.environ.get(k) for k in ("OWLAGENT_FS_ROOT", "OWLAGENT_APP_DATA")}
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        os.environ["OWLAGENT_APP_DATA"] = self.tmp

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_title_with_txt_gives_one_txt(self):
        out = tools.run_tool("make_document", {"content": "正文", "format": "txt", "title": "自检 临时&特殊(名).txt"})
        side = out[1] if isinstance(out, tuple) else {}
        self.assertEqual(side["file"]["name"], "自检 临时&特殊(名)")
        self.assertEqual(side["file"]["ext"], "txt")


if __name__ == "__main__":
    unittest.main()
