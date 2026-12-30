# -*- coding: utf-8 -*-
"""读文件找不到时给出名字最像的几个（2026-09-26·会话日志：AI 按名字读自己前面做的「……项目策划.txt」，真身是同名 .pptx，
只得到一句「没找到这个文件」）。钉死：同名不同扩展名排最前；相似的也列；不相干的不列；密钥类文件绝不列；
仍如实说「没找到」并带失败信号——只给线索，绝不替它改读别的文件。"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402


def _text(out):
    if isinstance(out, dict):
        return out.get("text", ""), (out.get("side") or {})
    return out, {}


class TestReadMissingHint(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="oa_read_hint_")
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = self._tmp
        tools._UPLOADED_FILES.clear()
        d = Path(self._tmp)
        (d / "工业清洁机器人项目策划.pptx").write_bytes(b"PK")
        (d / "工业清洁机器人项目策划书.txt").write_text("另一份", encoding="utf-8")  # 字面更像、但主名不同：得排在同名 .pptx 后面
        (d / "报价单2026.xlsx").write_bytes(b"PK")
        (d / "sub").mkdir()
        (d / "sub" / "客户来访纪要.docx").write_bytes(b"PK")
        (d / ".env").write_text("K=V", encoding="utf-8")

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_same_stem_other_extension_is_suggested_first(self):
        text, side = _text(tools.tool_read_file({"path": "工业清洁机器人项目策划.txt"}))
        self.assertIn("没找到这个文件", text)
        self.assertTrue(side.get("error"), "仍是失败信号（RPA 判失败靠它）")
        self.assertIn("名字最像的有", text)
        first = text.split("名字最像的有：", 1)[1]
        self.assertTrue(first.startswith("「") and "工业清洁机器人项目策划.pptx" in first.split("、")[0])

    def test_similar_name_in_subfolder_is_listed(self):
        text, _ = _text(tools.tool_read_file({"path": "客户来访纪要.doc"}))
        self.assertIn("客户来访纪要.docx", text)

    def test_unrelated_name_gets_no_guess(self):
        text, _ = _text(tools.tool_read_file({"path": "完全不相干的名字.md"}))
        self.assertIn("没找到这个文件", text)
        self.assertNotIn("名字最像的有", text)

    def test_secret_files_are_never_suggested(self):
        text, _ = _text(tools.tool_read_file({"path": ".envx"}))
        self.assertNotIn(".env」", text)


if __name__ == "__main__":
    unittest.main()
