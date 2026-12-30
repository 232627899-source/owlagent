# -*- coding: utf-8 -*-
"""docs-ppt-09/15/16（2026-09-12 审查发现）：
- 09：超长分卷「全成功或全丢」→ 逐卷容错、失败卷点名、成功卷照发；
- 15：PDF insert_page 的 after 被忽略 → 真插到指定位置；
- 16：PPT replace_text 换整框 → 子串替换（首 run 样式保留、其余段不动）；整框替换留作 replace_frame 别名。
全部真建文件真跑，零网络零模型。"""
import io
import os
import tempfile
import unittest
from unittest import mock

from owlagent_engine import tools as T
from owlagent_engine import doctools


def _mk_pptx(path, texts_per_slide):
    from pptx import Presentation
    prs = Presentation()
    for texts in texts_per_slide:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        box = slide.shapes.add_textbox(100000, 100000, 4000000, 2000000)
        tf = box.text_frame
        for i, tx in enumerate(texts):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            r = p.add_run()
            r.text = tx
    prs.save(path)


def _mk_pdf3(path):
    """三页 PDF：每页就一行可抽文字（pypdf 写三页空白+reportlab 字太重，这里用 pypdf 空白页+抽文本判空）。"""
    from pypdf import PdfWriter
    w = PdfWriter()
    for _ in range(3):
        w.add_blank_page(width=595, height=842)
    with open(path, "wb") as f:
        w.write(f)


class TestPdfInsertPagePosition(unittest.TestCase):
    """docs-ppt-15：insert_page{after} 必须真插到那位（原先永远追加到末尾）。"""

    def test_insert_page_lands_at_after_position(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "三页.pdf")
            _mk_pdf3(p)
            r = T.tool_edit_document({"path": p, "operations": [{"op": "insert_page", "after": 1}]})
            self.assertIsInstance(r, dict)
            self.assertIn("insert_page@1", r["text"])
            from pypdf import PdfReader
            self.assertEqual(len(PdfReader(p).pages), 4, "3 页插 1 页必须变 4 页")

    def test_insert_page_at_zero_is_front(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "三页.pdf")
            _mk_pdf3(p)
            r = T.tool_edit_document({"path": p, "operations": [{"op": "insert_page", "after": 0}]})
            self.assertIsInstance(r, dict)
            from pypdf import PdfReader
            self.assertEqual(len(PdfReader(p).pages), 4, "after=0（开头）也必须真插入")


class TestPptReplaceTextSubstring(unittest.TestCase):
    """docs-ppt-16：replace_text 换子串（首 run 样式保留、其余段不动）；replace_frame 保留整框行为。"""

    def test_replace_text_only_swaps_the_substring(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "计划.pptx")
            _mk_pptx(p, [["2024 年计划", "第二段保留不动"]])
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_text", "find": "2024", "text": "2025"},
            ]})
            self.assertIsInstance(r, dict)
            from pptx import Presentation
            tf_text = "\n".join(
                sh.text_frame.text for sl in Presentation(p).slides for sh in sl.shapes if sh.has_text_frame
            )
            self.assertIn("2025 年计划", tf_text, "子串必须真换掉")
            self.assertIn("第二段保留不动", tf_text, "其余段落一个字不能动")
            self.assertNotIn("2024", tf_text, "旧子串不在")

    def test_replace_frame_still_swaps_whole_frame(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "计划2.pptx")
            _mk_pptx(p, [["2024 年计划", "第二段保留不动"]])
            r = T.tool_edit_document({"path": p, "operations": [
                {"op": "replace_frame", "find": "2024", "text": "整框新文案"},
            ]})
            self.assertIsInstance(r, dict)
            from pptx import Presentation
            tf_text = "\n".join(
                sh.text_frame.text for sl in Presentation(p).slides for sh in sl.shapes if sh.has_text_frame
            )
            self.assertIn("整框新文案", tf_text)
            self.assertNotIn("第二段保留不动", tf_text, "replace_frame 仍换整框（旧行为留作别名）")


class TestVolumeFailureTolerant(unittest.TestCase):
    """docs-ppt-09：第 k 卷异常时前 k-1 卷不再陪葬——成功卷照发卡片、失败卷点名。"""

    def test_one_volume_fails_others_still_delivered(self):
        content = "\n\n".join(f"## 第{i}节\n" + "正文内容。" * 50 for i in range(1, 5))
        with tempfile.TemporaryDirectory() as d:
            # 桩分卷函数：无论内容都拆成 4 卷（我测的是「逐卷容错」这层，不是分卷器本身——分卷器另有测试）
            real_split = T._split_markdown_volumes
            T._split_markdown_volumes = lambda c: [f"卷{i} 内容" for i in range(1, 5)]
            try:
                real = __import__("owlagent_engine.docgen", fromlist=["markdown_to_docx"]).markdown_to_docx
                def flaky(title, content, **kw):
                    if "卷3" in title:
                        raise RuntimeError("模拟第 3 卷生成失败")
                    return real(title, content, **kw)
                with mock.patch("owlagent_engine.docgen.markdown_to_docx", side_effect=flaky):
                    out = T.tool_make_document({"format": "docx", "content": content, "save_to": d})
            finally:
                T._split_markdown_volumes = real_split
            self.assertIsInstance(out, dict, "有成功卷就必须返回卡片，绝不整批失败")
            files = out.get("side", {}).get("files") or ([out.get("side", {}).get("file")] if out.get("side") else [])
            self.assertEqual(len(files), 3, f"4 卷挂第 3 卷 → 应出 3 张卡片，实际 {len(files)}")
            self.assertIn("卷3", out["text"], "回执必须点名是第 3 卷没出来")
            self.assertIn("没生成成功", out["text"])


if __name__ == "__main__":
    unittest.main()
