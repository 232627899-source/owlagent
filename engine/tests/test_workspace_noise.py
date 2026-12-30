# -*- coding: utf-8 -*-
"""工作区去噪（2026-09-23·自检方案 WS-01）。

实测病根：一个几乎空的对话工作区，根目录里堆着搜索结果文件；搜索还会命中「版本备份」里的旧版本、「_回收站」里删掉的文件，
以及以前的搜索结果本身（旧结果被当成新命中）。本组钉住：
  ① 搜索 / 列目录 / 家底清单默认略过系统文件夹（版本备份 / _回收站 / _搜索结果），回执如实点名略过了哪些；
  ② include_system=true 照样搜到、列出（能力一点不少，只是默认不混进来）；路径直接指到系统文件夹里面时照搜；
  ③ 搜索的完整结果落进 _搜索结果/ 子夹（仍一次一份、量再大也不丢），旧版落在根目录的结果文件搜索时跳过；
  ④ 同词复搜在受管根里真能短路（此前结果文件落在根本身，每搜一次目录指纹就变，短路从没生效过）。
"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402
from owlagent_engine import fsafety  # noqa: E402


class _Root(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="owl-ws-noise-"))
        self._old = os.environ.get("OWLAGENT_FS_ROOT")
        os.environ["OWLAGENT_FS_ROOT"] = str(self.root)
        tools._SEARCH_SERVED.clear()
        tools._READ_SERVED.clear()
        (self.root / "报告.md").write_text("第一版正文 NEEDLE_WS 现行\n", encoding="utf-8")
        (self.root / "版本备份").mkdir()
        (self.root / "版本备份" / "报告.md.20260901.bak").write_text("旧版正文 NEEDLE_WS 过时\n", encoding="utf-8")
        (self.root / "_回收站").mkdir()
        (self.root / "_回收站" / "20260902__草稿.md").write_text("删掉的草稿 NEEDLE_WS\n", encoding="utf-8")
        (self.root / "搜索结果_NEEDLE_WS_20260901_101010_ab12.md").write_text("- 第 1 行：NEEDLE_WS 旧结果\n", encoding="utf-8")

    def tearDown(self):
        if self._old is None:
            os.environ.pop("OWLAGENT_FS_ROOT", None)
        else:
            os.environ["OWLAGENT_FS_ROOT"] = self._old
        tools._SEARCH_SERVED.clear()
        tools._READ_SERVED.clear()
        shutil.rmtree(self.root, ignore_errors=True)


class TestSearchSkipsSystemDirs(_Root):
    def test_default_skips_backups_trash_and_old_results_with_honest_note(self):
        out = tools.tool_search_files({"query": "NEEDLE_WS", "path": "."})
        self.assertIn("报告.md", out)
        self.assertIn("共命中 1 个文件", out, "只命中现行文件；旧版本、回收站、旧搜索结果都不算")
        self.assertNotIn("过时", out)
        self.assertNotIn("删掉的草稿", out)
        self.assertNotIn("旧结果", out)
        self.assertIn("已略过系统文件夹：_回收站、版本备份", out, "略过了什么要如实点名")
        self.assertIn("include_system=true", out)

    def test_include_system_searches_everything(self):
        out = tools.tool_search_files({"query": "NEEDLE_WS", "path": ".", "include_system": True})
        self.assertIn("共命中 4 个文件", out, "带 include_system：系统文件夹和旧结果文件照搜（能力一点不少）")
        self.assertNotIn("已略过系统文件夹", out)

    def test_explicit_path_inside_system_dir_is_searched(self):
        out = tools.tool_search_files({"query": "NEEDLE_WS", "path": "版本备份"})
        self.assertIn("过时", out, "路径直接指到版本备份里面＝用户明说要看，照搜")

    def test_result_file_goes_into_subfolder_not_root(self):
        # 结果多（超过「直接回在回执里」的量）才另存文件——造一份 60 处命中的文件把它顶过去（2026-09-23 自检 B4）
        (self.root / "长名单.md").write_text("".join("第 %d 条 NEEDLE_WS\n" % i for i in range(60)), encoding="utf-8")
        tools.tool_search_files({"query": "NEEDLE_WS", "path": "."})
        roots = sorted(p.name for p in self.root.glob("搜索结果_*.md"))
        self.assertEqual(roots, ["搜索结果_NEEDLE_WS_20260901_101010_ab12.md"], "根目录不再新添搜索结果文件（只剩测试预置的那份旧的）")
        sub = list((self.root / fsafety.SEARCH_RESULTS_DIR).glob("搜索结果_*.md"))
        self.assertEqual(len(sub), 1, "完整结果仍是一次一份，落在 _搜索结果/ 子夹")
        self.assertIn("第一版正文", sub[0].read_text(encoding="utf-8"))

    def test_repeat_search_short_circuits_in_managed_root(self):
        tools.tool_search_files({"query": "NEEDLE_WS", "path": "."})
        again = tools.tool_search_files({"query": "NEEDLE_WS", "path": "."})
        self.assertIn("刚在这个目录完整搜过一遍", again, "结果文件落进被略过的子夹后，目录指纹不再因搜索本身而变，复搜短路生效")
        (self.root / "新文件.md").write_text("NEEDLE_WS 新写的\n", encoding="utf-8")
        third = tools.tool_search_files({"query": "NEEDLE_WS", "path": "."})
        self.assertIn("共命中 2 个文件", third, "目录真有变动就照常重搜，绝不误挡新结果")


class TestListDirHidesSystemDirs(_Root):
    def test_plain_listing_hides_with_note(self):
        out = tools.tool_list_dir({"path": "."})
        self.assertIn("报告.md", out)
        self.assertNotIn("📁 版本备份/", out)
        self.assertNotIn("📁 _回收站/", out)
        self.assertIn("另有系统文件夹没列：_回收站、版本备份", out)

    def test_include_system_lists_them(self):
        out = tools.tool_list_dir({"path": ".", "include_system": True})
        self.assertIn("📁 版本备份/", out)
        self.assertIn("📁 _回收站/", out)
        self.assertNotIn("另有系统文件夹没列", out)

    def test_only_system_dirs_is_not_reported_as_empty(self):
        d = self.root / "子项目"
        d.mkdir()
        (d / "版本备份").mkdir()
        out = tools.tool_list_dir({"path": "子项目"})
        self.assertIn("只有系统文件夹：版本备份", out, "别把「只有系统文件夹」说成「空的」")

    def test_deep_listing_folds_system_dirs(self):
        out = tools.tool_list_dir({"path": ".", "deep": True})
        self.assertIn("版本备份", out, "家底清单里系统文件夹进「已自动折叠」那一行（如实点名）")
        self.assertNotIn("报告.md.20260901.bak", out, "折叠：不展开里面的旧版本")
        tools._READ_SERVED.clear()
        out2 = tools.tool_list_dir({"path": ".", "deep": True, "include_system": True})
        self.assertIn("报告.md.20260901.bak", out2)


if __name__ == "__main__":
    unittest.main()
